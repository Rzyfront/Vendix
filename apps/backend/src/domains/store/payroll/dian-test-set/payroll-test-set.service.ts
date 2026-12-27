import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { dian_configurations, Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';

import { emitFiscalOnboardingTransition } from '@common/constants/fiscal-onboarding-events';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { withJobOrigin } from '@common/queue/job-origin';
import {
  DEFAULT_STORE_TIMEZONE,
  localDateString,
} from '@common/utils/store-timezone.util';

import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { DianConfigService } from '../../invoicing/dian-config/dian-config.service';
import { testSetPending } from '../../invoicing/dian-config/dian-test.service';
import { assertOwnTestSetId } from '../../invoicing/dian-config/test-set/test-set-id.guard';
import {
  DianPayrollProvider,
  PayrollTestSession,
} from '../providers/dian-payroll/dian-payroll.provider';
import { buildFictionalPayroll } from './payroll-test-set-documents';
import {
  countPayrollTestSet,
  isPayrollSetApproved,
  isPayrollTestSetComplete,
  isStalled,
  planPayrollTestDocuments,
  PlannedPayrollTestDocument,
  readDocumentVerdict,
  readSetVerdict,
  startPayrollTestRun,
} from './payroll-test-set-plan';
import {
  PAYROLL_TEST_SET_DEFAULTS,
  PAYROLL_TEST_SET_QUEUE,
  PayrollTestDocumentRecord,
  PayrollTestSetJob,
  PayrollTestSetSettings,
  PayrollTestSetState,
} from './payroll-test-set.types';

const PAYROLL_CONFIG_ROUTE = '/admin/invoicing/dian-config/payroll';
const POLL_INTERVAL_MS = 5_000;
/** Queries per wait: about one minute after sending, one when only checking. */
const POLLS_AFTER_SENDING = 12;
const POLLS_WHEN_CHECKING = 1;

const SET_REJECTED =
  'La DIAN cerró este set de pruebas como rechazado. En el portal de la DIAN reinicia el set, copia el nuevo TestSetId en los datos y vuelve a enviar.';
const AWAITING_PORTAL =
  'La DIAN aceptó todos los documentos que pediste. Entra al portal de la DIAN: si la nómina electrónica ya aparece «Habilitado», confírmalo aquí. Si el portal pide más documentos, cambia las cantidades y envía lo que falta.';
const SET_ACCEPTED_WITHOUT_PAYROLLS =
  'La DIAN responde que este set ya está aceptado, pero no ha aceptado ninguna nómina enviada desde aquí. Compara el TestSetId con el de nómina en el portal de la DIAN: puede ser el de otro documento. Si el portal ya muestra la nómina electrónica como «Habilitado», confírmalo aquí.';
const STALLED =
  'La DIAN lleva más de seis horas sin responder por algunos documentos. Puedes volver a enviar: saldrán otros con números nuevos.';

class SetNoLongerOpenError extends VendixHttpException {
  constructor(config_id: number) {
    super(
      ErrorCodes.DIAN_TEST_SET_006,
      'La configuración de la nómina electrónica cambió mientras tanto. Recarga la página.',
      { dian_configuration_id: config_id },
    );
  }
}

/**
 * Test set of the ELECTRONIC PAYROLL. Own queue, own documents and own
 * consecutive: it never reaches the invoice test set, reads no resolution and
 * creates no payroll run, payment or accounting entry.
 *
 * Only the worker (`advance`) writes the state, one job per configuration at a
 * time, so a check can never overwrite a send.
 */
@Injectable()
export class PayrollTestSetService {
  private readonly logger = new Logger(PayrollTestSetService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dian_config: DianConfigService,
    private readonly provider: DianPayrollProvider,
    private readonly events: EventEmitter2,
    @InjectQueue(PAYROLL_TEST_SET_QUEUE)
    private readonly queue: Queue<PayrollTestSetJob>,
  ) {}

  /** Everything the guide shows. Writes nothing and never calls the DIAN. */
  async getView(config_id: number) {
    const config = await this.requirePayrollConfig(config_id);
    const state = this.readState(config);
    const passed = this.isClosed(config);
    const enabled =
      config.environment === 'production' &&
      config.enablement_status === 'enabled';
    const confirmed_by_person = passed && Boolean(state?.portal_confirmation);

    return {
      dian_configuration_id: config.id,
      environment: config.environment,
      enablement_status: config.enablement_status,
      requirements: this.pendingRequirements(config),
      defaults: PAYROLL_TEST_SET_DEFAULTS,
      running: await this.isRunning(config_id),
      run: state && {
        // Another TestSetId was saved after these documents were sent.
        outdated: !passed && state.test_set_id !== config.test_set_id,
        required_payrolls: state.required_payrolls,
        required_adjustments: state.required_adjustments,
        payroll_prefix: state.payroll_prefix,
        adjustment_prefix: state.adjustment_prefix,
        next_number: state.last_number + 1,
        ...countPayrollTestSet(state),
        waiting: state.auto_continue && !passed,
        set_verdict: state.set_verdict,
        awaiting_portal: !passed && this.awaitsPortal(config, state),
        stop_reason: state.stop_reason,
        executed_at: state.executed_at,
        checked_at: state.checked_at,
        documents: state.documents
          .map((d) => ({
            number: d.number,
            kind: d.kind,
            adjustment: d.adjustment ?? null,
            predecessor: d.predecessor ?? null,
            status: d.status,
            sent_at: d.sent_at ?? null,
            messages: d.messages,
          }))
          .reverse(),
      },
      activation: {
        passed,
        enabled,
        missing: passed && !enabled ? await this.missingToActivate(config_id) : [],
        // Approved on the word of a person: it can be undone.
        confirmed_by_person,
        // Undoing it does not reach whoever inherited it.
        inherited_by_others: confirmed_by_person && (await this.hasHeirs(config_id)),
      },
    };
  }

  /** Sends what the set still needs, with fictional data. */
  async requestSend(config_id: number, settings: PayrollTestSetSettings) {
    const config = await this.requireOpenSet(config_id);
    if (settings.payroll_prefix === settings.adjustment_prefix) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Las nóminas y las notas de ajuste de prueba necesitan prefijos distintos.',
      );
    }
    const state = this.readState(config);
    if (
      state?.set_verdict === 'rejected' &&
      state.test_set_id === config.test_set_id
    ) {
      throw new VendixHttpException(ErrorCodes.DIAN_TEST_SET_004, SET_REJECTED);
    }
    const pending = this.pendingRequirements(config);
    if (pending.length) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_010,
        `Todavía no se puede enviar el set de pruebas de nómina. Falta: ${pending
          .map((p) => (p.detail ? `${p.label} (${p.detail})` : p.label))
          .join(', ')}.`,
        { pending },
      );
    }
    await assertOwnTestSetId(this.prisma, config);
    await this.assertNotRunning(config_id);
    await this.enqueue(config_id, settings);
    return this.getView(config_id);
  }

  /** Asks the DIAN again for the documents without an answer. */
  async requestCheck(config_id: number) {
    const config = await this.requireOpenSet(config_id);
    if (!this.readState(config)) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_004,
        'Todavía no se ha enviado el set de pruebas de nómina.',
      );
    }
    await this.enqueue(config_id);
    return this.getView(config_id);
  }

  /**
   * The person confirms that the DIAN portal shows «Habilitado». Needed because
   * accepted documents alone do not prove the whole set was approved.
   */
  async confirmPortalApproval(config_id: number) {
    const config = await this.requireOpenSet(config_id);
    const state = this.readState(config);
    if (!state || !this.awaitsPortal(config, state)) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_004,
        'Todavía no se puede confirmar: primero la DIAN debe aceptar todas las nóminas y notas de ajuste del set.',
      );
    }
    await this.assertNotRunning(config_id);
    state.portal_confirmation = {
      user_id: RequestContextService.getContext()?.user_id ?? null,
      confirmed_at: new Date().toISOString(),
    };
    await this.approve(config, state);
    return this.getView(config_id);
  }

  /** Undoes a confirmation made by mistake, before anything real is accepted. */
  async reopen(config_id: number) {
    const config = await this.requirePayrollConfig(config_id);
    const state = this.readState(config);
    if (!this.isClosed(config) || !state?.portal_confirmation) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_006,
        'Solo se puede reabrir un set que una persona confirmó a mano.',
      );
    }
    const real = await this.prisma.withoutScope().dian_audit_logs.findFirst({
      where: {
        dian_configuration_id: config.id,
        action: { in: ['send_payroll', 'send_payroll_adjustment'] },
        status: 'success',
        created_at: { gte: new Date(state.portal_confirmation.confirmed_at) },
      },
      select: { id: true },
    });
    if (real) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_006,
        'La DIAN ya aceptó nóminas reales con esta configuración: la habilitación es válida y no se puede reabrir.',
      );
    }
    if (await this.hasUnconfirmedPayroll(config)) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_006,
        'Hay nóminas reales que la DIAN todavía no confirma. Reenvíalas para saber si las aceptó y después reabre el set.',
      );
    }

    const {
      portal_confirmation: _confirmation,
      success: _success,
      dian_response: _response,
      ...open
    } = state;
    this.stop(open, this.portalReason(open));
    await this.prisma.withoutScope().dian_configurations.update({
      where: { id: config.id },
      data: {
        environment: 'test',
        enablement_status: 'testing',
        enabled_at: null,
        enablement_evidence: Prisma.DbNull,
        last_test_result: open as unknown as Prisma.InputJsonValue,
      },
    });
    return this.getView(config_id);
  }

  /** Another configuration, maybe of another account, runs on this enablement. */
  private async hasHeirs(config_id: number): Promise<boolean> {
    const heir = await this.prisma.withoutScope().dian_configurations.findFirst({
      where: {
        enablement_inherited_from_id: config_id,
        enablement_status: { in: ['test_set_passed', 'enabled'] },
      },
      select: { id: true },
    });
    return heir !== null;
  }

  /**
   * A real payroll went out and nobody knows yet if the DIAN accepted it: a
   * payment «Sin confirmar», or a public API document with CUNE and no verdict.
   */
  private async hasUnconfirmedPayroll(
    config: dian_configurations,
  ): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const { organization_id, accounting_entity_id, store_id } = config;
    const payment = await db.payroll_items.findFirst({
      where: { accounting_entity_id, dian_status: 'pending' },
      select: { id: true },
    });
    if (payment) return true;
    const api_document = await db.api_v1_payroll_documents.findFirst({
      where: {
        organization_id,
        ...(store_id && { store_id }),
        environment: 'live',
        status: 'error',
        cune: { not: null },
      },
      select: { id: true },
    });
    return Boolean(api_document);
  }

  /**
   * The store rail never writes the row of an organization with a single NIT:
   * it turns on or off the payroll of every store, with the organization's own
   * permission.
   */
  async assertStoreOwned(config_id: number): Promise<void> {
    const config = await this.requirePayrollConfig(config_id);
    if (config.store_id !== null) return;
    throw new VendixHttpException(
      ErrorCodes.AUTH_PERM_001,
      'El NIT de esta tienda lo lleva la organización. La nómina electrónica se administra desde el panel de la organización.',
    );
  }

  /** Queues one job; while it lives, another one for the same row is ignored. */
  async enqueue(
    config_id: number,
    settings?: PayrollTestSetSettings,
  ): Promise<void> {
    const context = RequestContextService.getContext();
    const payload: PayrollTestSetJob = {
      config_id,
      ...(settings && { settings }),
      context: {
        store_id: context?.store_id,
        organization_id: context?.organization_id,
        user_id: context?.user_id,
        is_super_admin: context?.is_super_admin,
        is_owner: context?.is_owner,
        request_id: context?.request_id ?? `queue-${randomUUID()}`,
      },
    };
    await this.queue.add(
      'run',
      withJobOrigin(payload, 'http:nomina/set-de-pruebas-dian'),
      {
        deduplication: { id: `config-${config_id}` },
        // No retry: each attempt would send other documents to the DIAN.
        attempts: 1,
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 50 },
      },
    );
  }

  /** Worker: asks, sends what is missing and closes the set when it passes. */
  async advance(job: Pick<PayrollTestSetJob, 'config_id' | 'settings'>) {
    const config: dian_configurations | null = await this.prisma
      .withoutScope()
      .dian_configurations.findFirst({
        where: { id: job.config_id, configuration_type: 'payroll' },
      });
    if (
      !config?.test_set_id ||
      config.environment !== 'test' ||
      this.isClosed(config)
    ) {
      return;
    }

    let state = this.readState(config);
    if (job.settings) {
      state = startPayrollTestRun(
        config.last_test_result,
        config.test_set_id,
        job.settings,
      );
    }
    if (!state || state.test_set_id !== config.test_set_id) return;

    try {
      await this.sendAndWait(config, state, Boolean(job.settings));
    } catch (error: any) {
      // Enabled by inheritance or moved to another TestSetId meanwhile: that
      // newer state rules, and nothing else is written or sent.
      if (error instanceof SetNoLongerOpenError) {
        this.logger.warn(
          `Set de pruebas de nómina config=${config.id}: la configuración cambió durante el envío`,
        );
        return;
      }
      this.logger.error(
        `Set de pruebas de nómina config=${config.id} falló: ${error?.message}`,
        error?.stack,
      );
      this.stop(
        state,
        error instanceof VendixHttpException
          ? error.message
          : 'Vendix no pudo completar el envío. Revisa los datos del software, el certificado y tus datos fiscales (NIT y dirección), y vuelve a enviar. Si se repite, escribe a soporte.',
      );
      await this.save(config.id, state).catch((failure: any) =>
        this.logger.warn(failure?.message),
      );
      throw error;
    }
  }

  private async sendAndWait(
    config: dian_configurations,
    state: PayrollTestSetState,
    person_sent: boolean,
  ): Promise<void> {
    // A process that died in the middle of a send left no proof of the answer.
    for (const document of state.documents) {
      if (document.status !== 'sending') continue;
      document.status = 'send_error';
      document.messages = ['El envío se interrumpió antes de recibir respuesta.'];
      if (!person_sent) this.stop(state, 'El envío se interrumpió. Vuelve a enviar.');
    }
    await this.save(config.id, state);

    // Again here: the TestSetId may have been repeated after queueing.
    await assertOwnTestSetId(this.prisma, config);
    const session = await this.provider.openTestSession(config);
    let polls = person_sent ? POLLS_AFTER_SENDING : POLLS_WHEN_CHECKING;

    // Every turn accepts documents or leaves, so it always ends; the limit only
    // keeps a mistake here from sending documents forever.
    for (let turn = 0; turn < 250; turn++) {
      await this.poll(config.id, session, state, polls);
      polls = POLLS_AFTER_SENDING;

      if (isPayrollSetApproved(state)) {
        await this.approve(config, state);
        return;
      }
      const now = Date.now();
      const current = state.documents.filter((d) => d.run === state.run);
      if (state.set_verdict === 'rejected') {
        this.stop(state, SET_REJECTED);
      } else if (state.set_verdict === 'accepted') {
        this.stop(state, SET_ACCEPTED_WITHOUT_PAYROLLS);
      } else if (current.some((d) => d.status === 'rejected')) {
        this.stop(
          state,
          'La DIAN rechazó documentos. Corrige lo que indica cada uno y vuelve a enviar: solo salen los que faltan.',
        );
      } else if (current.some((d) => isStalled(d, now))) {
        this.stop(state, STALLED);
      } else if (isPayrollTestSetComplete(state)) {
        this.stop(state, AWAITING_PORTAL);
      }
      await this.save(config.id, state);

      const waiting = state.documents.some(
        (d) => d.status === 'pending' && !isStalled(d, now),
      );
      if (!state.auto_continue || waiting) return;

      const plan = planPayrollTestDocuments(state);
      if (!plan.length) return;
      for (const planned of plan) {
        if (!(await this.sendOne(config, session, state, planned))) return;
      }
    }
  }

  /** Asks for every document without a verdict, up to `attempts` times. */
  private async poll(
    config_id: number,
    session: PayrollTestSession,
    state: PayrollTestSetState,
    attempts: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const pending = state.documents.filter((d) => d.status === 'pending');
      if (!pending.length) return;
      if (attempt > 0) await this.sleep(POLL_INTERVAL_MS);
      for (const document of pending) {
        const response = await session.getStatus(document.zip_key!);
        const verdict = readDocumentVerdict(response);
        const set_verdict = readSetVerdict(response, state.test_set_id);
        if (set_verdict) state.set_verdict = set_verdict;
        if (verdict) Object.assign(document, verdict);
      }
      state.checked_at = new Date().toISOString();
      await this.save(config_id, state);
    }
  }

  /** `false` when the document did not get in: the run stops there. */
  private async sendOne(
    config: dian_configurations,
    session: PayrollTestSession,
    state: PayrollTestSetState,
    planned: PlannedPayrollTestDocument,
  ): Promise<boolean> {
    const prefix =
      planned.kind === 'payroll' ? state.payroll_prefix : state.adjustment_prefix;
    const consecutive = state.last_number + 1;
    const document: PayrollTestDocumentRecord = {
      ...planned,
      number: `${prefix}${consecutive}`,
      consecutive,
      run: state.run,
      status: 'sending',
      messages: [],
    };
    // The number is spent before sending: whatever happens, it is not reused.
    state.last_number = consecutive;
    state.documents.push(document);
    state.executed_at = new Date().toISOString();
    await this.save(config.id, state);

    const predecessor = state.documents.find(
      (d) => d.number === planned.predecessor && d.status === 'accepted',
    );
    const prepared = await session
      .prepare({
        prefix,
        consecutive: String(consecutive),
        data: buildFictionalPayroll(planned.employee, {
          today: localDateString(new Date(), DEFAULT_STORE_TIMEZONE),
          location: session.location,
          correction: planned.adjustment === 'replace',
        }),
        ...(predecessor && {
          predecessor: {
            cune: predecessor.cune!,
            document_number: predecessor.number,
            generation_date: predecessor.issue_date!,
            adjustment_type: planned.adjustment === 'delete' ? '2' : '1',
          },
        }),
      })
      .catch((error: unknown) => {
        // It never left; `advance` saves this together with the reason.
        document.status = 'send_error';
        document.messages = ['Vendix no pudo preparar el documento. No se envió.'];
        throw error;
      });
    document.cune = prepared.cune;
    document.issue_date = prepared.generation_date;

    const response = await session.send(prepared);
    document.sent_at = new Date().toISOString();
    if (response.zip_key) {
      document.status = 'pending';
      document.zip_key = response.zip_key;
      await this.save(config.id, state);
      return true;
    }

    document.status = 'send_error';
    document.messages = response.error_messages?.length
      ? response.error_messages.slice(0, 10)
      : [response.status_message || 'La DIAN no recibió el documento.'];
    state.set_verdict =
      readSetVerdict(response, state.test_set_id) ?? state.set_verdict;
    if (isPayrollSetApproved(state)) {
      await this.approve(config, state);
      return false;
    }
    this.stop(
      state,
      state.set_verdict === 'rejected'
        ? SET_REJECTED
        : state.set_verdict === 'accepted'
          ? SET_ACCEPTED_WITHOUT_PAYROLLS
          : 'La DIAN no recibió un documento. Revisa el motivo y vuelve a enviar.',
    );
    await this.save(config.id, state);
    return false;
  }

  /** The set passed: keeps the proof and turns electronic payroll on. */
  private async approve(
    config: dian_configurations,
    state: PayrollTestSetState,
  ): Promise<void> {
    const { accepted_payrolls, accepted_adjustments } = countPayrollTestSet(state);
    state.auto_continue = false;
    state.stop_reason = null;
    state.success = true;
    state.dian_response = {
      success: true,
      status_code: '00',
      status_message: `${state.portal_confirmation ? 'Habilitación confirmada en el portal de la DIAN' : 'Set de pruebas de nómina aceptado'}: ${accepted_payrolls} nóminas y ${accepted_adjustments} notas de ajuste aceptadas.`,
    };
    const { history: _history, ...evidence } = state;
    await this.updateOpenSet(config.id, state, {
      enablement_evidence: evidence as unknown as Prisma.InputJsonValue,
      enablement_status: 'test_set_passed',
    });
    emitFiscalOnboardingTransition(this.events, {
      event_type: 'test_set_passed',
      organization_id: config.organization_id,
      store_id: config.store_id,
      accounting_entity_id: config.accounting_entity_id,
      dian_configuration_id: config.id,
      configuration_type: config.configuration_type,
      payload: { via: 'payroll_test_set', test_set_id: state.test_set_id },
    });

    try {
      await this.dian_config.promoteToProduction(config.id);
    } catch (error: any) {
      // The approval stands; the guide lists what is missing and has a button.
      this.logger.warn(
        `Nómina electrónica config=${config.id}: set aprobado, sin activar todavía: ${error?.message}`,
      );
    }
  }

  private stop(state: PayrollTestSetState, reason: string): void {
    state.auto_continue = false;
    state.stop_reason = reason;
  }

  private save(id: number, state: PayrollTestSetState): Promise<void> {
    return this.updateOpenSet(id, state, { enablement_status: 'testing' });
  }

  /** Writes only while the set is open and still the one of these documents. */
  private async updateOpenSet(
    id: number,
    state: PayrollTestSetState,
    data: Prisma.dian_configurationsUpdateManyMutationInput,
  ): Promise<void> {
    const { count } = await this.prisma
      .withoutScope()
      .dian_configurations.updateMany({
        where: {
          id,
          environment: 'test',
          test_set_id: state.test_set_id,
          enablement_status: { notIn: ['test_set_passed', 'enabled'] },
        },
        data: {
          ...data,
          last_test_result: state as unknown as Prisma.InputJsonValue,
        },
      });
    if (!count) throw new SetNoLongerOpenError(id);
  }

  private portalReason(state: PayrollTestSetState): string {
    return state.set_verdict === 'accepted'
      ? SET_ACCEPTED_WITHOUT_PAYROLLS
      : AWAITING_PORTAL;
  }

  /**
   * Only the portal can tell: everything asked was accepted and the DIAN said
   * nothing about the set, or it gave the set as accepted without our payrolls.
   */
  private awaitsPortal(
    config: { test_set_id: string | null },
    state: PayrollTestSetState,
  ): boolean {
    return (
      state.test_set_id === config.test_set_id &&
      (state.set_verdict === 'accepted' ||
        (state.set_verdict === null && isPayrollTestSetComplete(state)))
    );
  }

  private async assertNotRunning(config_id: number): Promise<void> {
    if (!(await this.isRunning(config_id))) return;
    throw new VendixHttpException(
      ErrorCodes.DIAN_TEST_SET_002,
      'El set de pruebas de nómina ya se está enviando. Espera el resultado.',
      { dian_configuration_id: config_id },
    );
  }

  private async missingToActivate(config_id: number) {
    const readiness = await this.dian_config.getProductionReadiness(config_id);
    return readiness.checks
      .filter((check) => readiness.missing.includes(check.key))
      .map(({ key, label }) => ({ key, label }));
  }

  private async isRunning(config_id: number): Promise<boolean> {
    const jobs = await this.queue.getJobs(['waiting', 'active']);
    return jobs.some((job) => job?.data?.config_id === config_id);
  }

  private isClosed(config: { enablement_status: string }): boolean {
    return ['test_set_passed', 'enabled'].includes(config.enablement_status);
  }

  private readState(config: {
    last_test_result?: unknown;
  }): PayrollTestSetState | null {
    const state = config.last_test_result as PayrollTestSetState | null;
    return state?.kind === 'payroll' ? state : null;
  }

  private pendingRequirements(config: Parameters<typeof testSetPending>[0]) {
    return testSetPending(config).map((item) => ({
      ...item,
      action_route: PAYROLL_CONFIG_ROUTE,
    }));
  }

  /**
   * `getConfigById` resolves the row inside the tenant of the request, which is
   * what authorizes every rail; the organization is compared again because an
   * absent store would otherwise drop out of that filter.
   */
  private async requirePayrollConfig(
    config_id: number,
  ): Promise<dian_configurations> {
    const visible = await this.dian_config.getConfigById(config_id);
    // That read hides the certificate; the requirements need the whole row.
    const config: dian_configurations | null = await this.prisma
      .withoutScope()
      .dian_configurations.findFirst({
        where: { id: visible.id, configuration_type: 'payroll' },
      });
    if (
      !config ||
      config.organization_id !==
        RequestContextService.getContext()?.organization_id
    ) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CONFIG_001,
        'No existe esa configuración de nómina electrónica.',
      );
    }
    return config;
  }

  private async requireOpenSet(config_id: number) {
    const config = await this.requirePayrollConfig(config_id);
    if (config.environment !== 'test' || this.isClosed(config)) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_006,
        'La DIAN ya aprobó la nómina electrónica de esta configuración: no hay que enviar más pruebas.',
        {
          dian_configuration_id: config_id,
          enablement_status: config.enablement_status,
        },
      );
    }
    return config;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
