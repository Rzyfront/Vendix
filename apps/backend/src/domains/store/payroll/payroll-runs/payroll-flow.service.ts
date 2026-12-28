import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { resolveUvt } from '@common/services/uvt-resolver';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { PayrollCalculationService } from '../calculation/payroll-calculation.service';
import { describeLegalValuesGap } from '../calculation/payroll-legal-values';
import { PayrollRulesService } from '../calculation/payroll-rules.service';
import { NoveltiesService } from '../novelties/novelties.service';
import { PlanEmissionGateService } from '../../subscriptions/services/plan-emission-gate.service';
import {
  PAYROLL_PROVIDER,
  PayrollDianStatus,
  PayrollItemResult,
  PayrollProviderAdapter,
  PayrollProviderItem,
  PayrollProviderResponse,
} from '../providers/payroll-provider.interface';
import {
  DianPayrollProvider,
  PayrollPredecessor,
} from '../providers/dian-payroll/dian-payroll.provider';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  consumeApproval,
  enforceApproval,
  operationIsGoverned,
} from '../../workflows/gates/approval-gate';
import { AuditResource, AuditService } from '../../../../common/audit/audit.service';
import {
  LABOR_WITHHOLDING_CONCEPT_CODE,
  LABOR_WITHHOLDING_CONCEPT_NAME,
  hasLaborConceptName,
} from '../../withholding-tax/labor-withholding-concept.util';
import { voidEntryWithReversal } from '../../accounting/journal-entries/journal-entry-flow.service';
import { voidAdvanceDeductionCarries } from '../../accounting/auto-entries/advance-deduction-books.util';
import { livePayrollAccrualWhere } from '../../accounting/auto-entries/payroll-accrual.util';
import {
  MANUAL_ENTRY_NO_RETRY,
  closedMonthOfPendingEntry,
} from '../../accounting/auto-entries/closed-month-warning.util';
import { ensureFiscalMonthPeriodInTx } from '../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import {
  localDateString,
  resolveStoreTimezoneOrDefault,
} from '../../../../common/utils/store-timezone.util';

type PayrollStatus =
  | 'draft'
  | 'calculated'
  | 'approved'
  | 'sent'
  | 'accepted'
  | 'rejected'
  | 'paid'
  | 'cancelled';

const VALID_TRANSITIONS: Record<PayrollStatus, PayrollStatus[]> = {
  draft: ['calculated', 'cancelled'],
  calculated: ['approved', 'draft', 'cancelled'],
  approved: ['sent', 'paid', 'cancelled'],
  sent: ['accepted', 'rejected', 'paid'],
  accepted: ['paid'],
  rejected: ['draft'],
  paid: [],
  cancelled: [],
};

/** Marker in `payroll_runs.applied_rules`: labor withholdings already persisted. */
const WITHHOLDINGS_BOOKED_KEY = 'withholdings_booked';
/**
 * FQ3 r2 · P2-2: ids of the `withholding_calculations` rows the run booked, so
 * «Revertir aprobación» removes exactly those (the rows carry no run link).
 */
const WITHHOLDINGS_BOOKED_IDS_KEY = 'withholdings_booked_ids';
/**
 * QUI-1125 · DT-88: trail in `applied_rules` of the accountant's
 * «Regularizar retención» (who, when, cutoff, note).
 */
const WITHHOLDINGS_REGULARIZED_KEY = 'withholdings_regularized';

/**
 * QUI-1125 · DT-88: `platform_settings` row sealed ONCE by migration
 * `20270126090000_payroll_withholdings_tracking_cutoff` at deploy time
 * (`value.sealed_at` = now() of `migrate deploy`, ON CONFLICT DO NOTHING).
 * Runs approved before it were never booked their labor withholding.
 */
const PAYROLL_WITHHOLDINGS_CUTOFF_KEY = 'payroll_withholdings_tracking_from';

/**
 * QUI-1125: advisory-lock key (with the run id) serializing every booking of a
 * run's labor withholding: «Regularizar retención» and the booking on DIAN
 * acceptance / approval / payment (`persistAcceptedRunWithholdings`).
 * «Revertir aprobación» takes it too, so it removes every row booked so far.
 */
const PAYROLL_WITHHOLDINGS_REGULARIZE_LOCK_KEY = 471209;

/**
 * How long a send to the DIAN keeps the run taken without news. Every document
 * renews it, so only an interrupted send reaches the limit.
 */
const PAYROLL_SEND_CLAIM_TTL_MS = 10 * 60_000;

/** What the DIAN knows about one payment (`payroll_items.provider_response`). */
type StoredItemResult = PayrollItemResult & {
  /** Last accepted note: the document in force, which the next note cites. */
  last_adjustment?: {
    cune: string;
    document_number: string;
    generation_date: string;
    adjustment_type: '1' | '2';
  };
};

const dianStatusOf = (result: PayrollItemResult): PayrollDianStatus =>
  result.dian_status ?? (result.success ? 'accepted' : 'rejected');

/** Verdict of a whole run: what may still be in force weighs the most. */
const runDianStatus = (statuses: PayrollDianStatus[]): PayrollDianStatus => {
  if (statuses.every((status) => status === 'accepted')) return 'accepted';
  if (statuses.includes('pending')) return 'pending';
  return statuses.includes('rejected') ? 'rejected' : 'error';
};

/** Some document was accepted by the DIAN, or may have been. */
const hasLiveDianDocument = (run: { payroll_items?: any[] }): boolean =>
  (run.payroll_items ?? []).some((item) =>
    ['accepted', 'pending'].includes(item.dian_status),
  );

/** Statuses from which a run can still be marked as paid. */
const PAYROLL_PAYABLE_STATUSES: PayrollStatus[] = ['approved', 'sent', 'accepted'];

/** Statuses that owe no withholding: the approval is missing or was undone. */
const PAYROLL_UNAPPROVED_STATUSES: PayrollStatus[] = [
  'draft',
  'calculated',
  'cancelled',
];

/**
 * QUI-1125 · DT-88: statuses whose missing withholding can be regularized.
 * A run paid before the cutoff is included: regularizing only books its
 * withholding (no journal entry, no status change), so it reaches the
 * withholding declaration retroactively.
 */
export const PAYROLL_REGULARIZABLE_STATUSES: PayrollStatus[] = [
  ...PAYROLL_PAYABLE_STATUSES,
  'paid',
];

/**
 * QUI-1125 · DT-88: whether a run's labor withholding must be regularized.
 * `cutoff_unverifiable`: the run may need it but the sealed cutoff cannot be
 * read, so payment and regularization fail closed.
 */
type WithholdingsRegularizationState =
  | 'not_needed'
  | 'required'
  | 'cutoff_unverifiable';

/**
 * FQ3 r2 · P2-5: advisory-lock key (with the accounting entity id) that
 * serializes payroll approvals of one NIT, so two runs of the same period
 * cannot both pass the period+employee check at the same time.
 */
const PAYROLL_APPROVAL_PERIOD_LOCK_KEY = 471208;

/**
 * Same advisory-lock key `AutoEntryService.postPayrollAccrual` takes per run
 * (`PAYROLL_ACCRUAL_LOCK_KEY`). Not imported: that module is heavy. Reverting
 * takes it so an accrual still being booked cannot interleave.
 */
const PAYROLL_ACCRUAL_LOCK_KEY = 471207;

/**
 * Statuses of a run that already booked (or will book on DIAN acceptance)
 * the expense and the withholding of its employees for its period.
 */
const PAYROLL_BOOKING_STATUSES: PayrollStatus[] = [
  'approved',
  'sent',
  'accepted',
  'rejected',
  'paid',
];

/** Spanish status names used in user-facing error messages. */
const STATUS_LABELS_ES: Record<string, string> = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  sent: 'Enviada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  paid: 'Pagada',
  cancelled: 'Cancelada',
};

/** Where the store fixes the concept; the organization panel swaps it for its own. */
export const WITHHOLDING_CONCEPTS_PLACE_ES =
  'Contabilidad → Retenciones y declaraciones → Tipos de retención';

/** QUI-1417: what is missing, and where, when no labor concept can be used. */
const LABOR_CONCEPT_MISSING_ES = `Falta el concepto «${LABOR_WITHHOLDING_CONCEPT_NAME}»: créalo con ese mismo nombre, tipo «Retefuente» y aplica a «Otros», en ${WITHHOLDING_CONCEPTS_PLACE_ES}. El código es libre y la tasa no cambia lo ya retenido.`;
const LABOR_CONCEPT_AMBIGUOUS_ES = `Hay más de un concepto activo llamado «${LABOR_WITHHOLDING_CONCEPT_NAME}»: deja activo solo uno en ${WITHHOLDING_CONCEPTS_PLACE_ES}.`;
const laborConceptInactiveEs = (name: string) =>
  `El concepto «${name}» está inactivo: edítalo y actívalo en ${WITHHOLDING_CONCEPTS_PLACE_ES}.`;
const LABOR_WITHHOLDING_UNEXPECTED_ES =
  'Ocurrió un error al guardarla; si se repite, contacta a soporte.';

/** The declaration takes these rows by the day they are recorded. */
const WITHHOLDINGS_RETRY_ES =
  'Se vuelve a intentar al marcar la nómina como pagada y quedará en la declaración del mes en que se registre.';

/**
 * FQ3 r1 · P2-1: shown when the labor withholding could not be recorded for
 * the withholding declaration. It is retried when the run is marked as paid.
 */
const withholdingsPendingWarning = (problem: string) =>
  `La nómina quedó aprobada, pero su retención en la fuente no llegó a la declaración de retenciones. ${problem} ${WITHHOLDINGS_RETRY_ES}`;
/** QUI-1417: same, when it was the DIAN acceptance that should record it. */
const withholdingsPendingOnDianWarning = (problem: string) =>
  `La DIAN aceptó la nómina, pero su retención en la fuente no llegó a la declaración de retenciones. ${problem} ${WITHHOLDINGS_RETRY_ES}`;
/** QUI-1417: same, for a run sent before the cutoff: paying does not retry it. */
const withholdingsFailedOnDianWarning = (problem: string) =>
  `La DIAN aceptó la nómina, pero su retención en la fuente no llegó a la declaración de retenciones. ${problem} La retención de esta nómina debe sumarla tu contador al presentar la declaración.`;
/**
 * QUI-1417: accepted by DIAN before the tracking cutoff (or the cutoff cannot
 * be read): it may be recorded without the marker, so it is not repeated.
 */
const WITHHOLDINGS_UNVERIFIED_ON_PAY_ES =
  'La nómina quedó pagada, pero no pudimos confirmar que su retención en la fuente esté en la declaración de retenciones. Pide a tu contador que lo revise antes de presentarla.';
/** Nothing retries a paid run: the accountant adds it to the declaration. */
const withholdingsFailedOnPayWarning = (problem: string) =>
  `La nómina quedó pagada, pero su retención en la fuente sigue sin llegar a la declaración de retenciones. ${problem} La retención de esta nómina debe sumarla tu contador al presentar la declaración.`;

const PAYROLL_RUN_INCLUDE = {
  store: {
    select: { id: true, name: true },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  approved_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
};

const PAYROLL_RUN_DETAIL_INCLUDE = {
  ...PAYROLL_RUN_INCLUDE,
  payroll_items: {
    include: {
      employee: {
        select: {
          id: true,
          employee_code: true,
          first_name: true,
          last_name: true,
          document_type: true,
          document_number: true,
          position: true,
          department: true,
          cost_center: true,
          // The electronic payroll document states all four.
          hire_date: true,
          termination_date: true,
          contract_type: true,
          salary_type: true,
        },
      },
    },
  },
};

/** One payroll item as the electronic payroll provider receives it. */
const toProviderItem = (item: any): PayrollProviderItem => ({
  payroll_item_id: item.id,
  employee_id: item.employee.id,
  employee_code: item.employee.employee_code,
  document_type: item.employee.document_type,
  document_number: item.employee.document_number,
  first_name: item.employee.first_name,
  last_name: item.employee.last_name,
  hire_date: item.employee.hire_date,
  termination_date: item.employee.termination_date,
  contract_type: item.employee.contract_type,
  salary_type: item.employee.salary_type,
  base_salary: Number(item.base_salary),
  worked_days: item.worked_days,
  earnings: item.earnings,
  deductions: item.deductions,
  employer_costs: item.employer_costs,
  net_pay: Number(item.net_pay),
});

@Injectable()
export class PayrollFlowService {
  private readonly logger = new Logger(PayrollFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly calculation_service: PayrollCalculationService,
    private readonly payroll_rules_service: PayrollRulesService,
    private readonly event_emitter: EventEmitter2,
    @Inject(PAYROLL_PROVIDER)
    private readonly payroll_provider: PayrollProviderAdapter,
    private readonly dian_payroll_provider: DianPayrollProvider,
    private readonly novelties_service?: NoveltiesService,
    // QUI-680: el plan bloquea transmitir la nómina electrónica si no la
    // incluye. Opcional por los specs que construyen con `new` y contextos sin
    // `SubscriptionsModule`; sin él no se consulta el plan.
    @Optional()
    private readonly plan_emission_gate?: PlanEmissionGateService,
    // FQ3 r2 · P2-2: trail of «Revertir aprobación». Global module.
    @Optional()
    private readonly audit_service?: AuditService,
    // F1 · T1.3: fiscal_scope para el filtro por tienda (R7).
    @Optional()
    private readonly fiscalScope?: FiscalScopeService,
  ) {}

  /** F1 · T1.3 (R7): una corrida de otra tienda no se lee ni se mueve (404). */
  private async visibleRun(id: number): Promise<Prisma.payroll_runsWhereInput> {
    return withStoreVisibility(
      { id },
      'payroll_runs',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );
  }

  /**
   * QUI-680: transmitir la nómina electrónica exige un plan con la emisión
   * encendida (`electronic_emission_enabled`), llegue por donde llegue. Va
   * antes de cualquier transmisión o cambio de estado.
   */
  private async assertPlanIncludesPayroll(
    run: {
      organization_id: number | null;
      store_id: number | null;
    },
    document: 'payroll' | 'payroll_adjustment' = 'payroll',
  ): Promise<void> {
    // La corrida manda: una nómina de organización (`store_id` nulo) se juzga
    // con el plan de la organización, no con el de la tienda de la sesión. El
    // contexto solo suple una corrida sin organización.
    if (run.organization_id != null) {
      await this.plan_emission_gate?.assertIncludes(
        'payroll',
        {
          organization_id: run.organization_id,
          store_id: run.store_id ?? null,
        },
        { document },
      );
      return;
    }
    const context = RequestContextService.getContext();
    await this.plan_emission_gate?.assertIncludes(
      'payroll',
      {
        organization_id: context?.organization_id ?? null,
        store_id: run.store_id ?? context?.store_id ?? null,
      },
      { document },
    );
  }

  /**
   * F2-R9 (DT-4): después del plan, los datos. Transmitir a la DIAN exige la
   * habilitación de nómina electrónica activa (la misma regla de
   * `hasActivePayrollEnablement`, que también decide `can_transmit`). Código
   * existente `PAYROLL_PROVIDER_002` (412), con `pending` agregado (DT-3).
   * Una corrida sin entidad fiscal no se puede juzgar y sigue como hoy.
   */
  private async assertPayrollEnablementReady(run: {
    organization_id: number | null;
    store_id: number | null;
    accounting_entity_id?: number | null;
  }): Promise<void> {
    if (run.organization_id == null || run.accounting_entity_id == null) return;
    if (await this.hasActivePayrollEnablement(run)) return;
    throw new VendixHttpException(
      ErrorCodes.PAYROLL_PROVIDER_002,
      'Así no va a funcionar la emisión: falta la habilitación de nómina electrónica ante la DIAN. Complétala para poder transmitir la nómina; mientras tanto puedes aprobarla y marcarla pagada.',
      {
        family: 'payroll',
        ...(run.store_id != null && { store_id: run.store_id }),
        pending: [
          {
            key: 'dian.payroll_enablement',
            label: 'Habilitación de nómina electrónica',
            action_route: '/admin/invoicing/dian-config/payroll',
          },
        ],
        wizard_url: '/admin/fiscal/wizard',
      },
    );
  }

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async getPayrollRun(id: number) {
    const run = await this.prisma.payroll_runs.findFirst({
      where: await this.visibleRun(id),
      include: PAYROLL_RUN_DETAIL_INCLUDE,
    });

    if (!run) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_002);
    }

    return run;
  }

  private validateTransition(
    current_status: string,
    target_status: PayrollStatus,
  ): void {
    const valid_targets =
      VALID_TRANSITIONS[current_status as PayrollStatus] || [];
    if (!valid_targets.includes(target_status)) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        `La nómina está «${STATUS_LABELS_ES[current_status] ?? current_status}» y no puede pasar a «${STATUS_LABELS_ES[target_status] ?? target_status}». ` +
          (valid_targets.length
            ? `Desde ese estado puede pasar a: ${valid_targets.map((t) => `«${STATUS_LABELS_ES[t] ?? t}»`).join(', ')}.`
            : 'Ya no admite más cambios.'),
      );
    }
  }

  private isSending(run: {
    send_status?: string | null;
    updated_at?: Date | null;
  }): boolean {
    return (
      run.send_status === 'sending' &&
      run.updated_at != null &&
      Date.now() - new Date(run.updated_at).getTime() <
        PAYROLL_SEND_CLAIM_TTL_MS
    );
  }

  private assertNotSending(run: Parameters<typeof this.isSending>[0]): void {
    if (this.isSending(run)) throw this.alreadySending();
  }

  private alreadySending(): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.PAYROLL_STATUS_001,
      'Esta nómina se está enviando a la DIAN en este momento. Espera el resultado y recarga la página.',
    );
  }

  /**
   * Changes a run only if it is still as it was read and no send has taken it;
   * otherwise a payment and a send at the same time undo each other.
   */
  private async updateUnchangedRun(
    client: Pick<StorePrismaService, 'payroll_runs'> | Prisma.TransactionClient,
    run: { id: number; status: string },
    data: Prisma.payroll_runsUncheckedUpdateInput,
  ) {
    try {
      return await client.payroll_runs.update({
        where: {
          id: run.id,
          status: run.status as PayrollStatus,
          NOT: {
            send_status: 'sending',
            updated_at: { gte: new Date(Date.now() - PAYROLL_SEND_CLAIM_TTL_MS) },
          },
        },
        data,
        include: PAYROLL_RUN_DETAIL_INCLUDE,
      });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2025') throw error;
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La nómina cambió mientras tanto o se está enviando a la DIAN. Recarga la página.',
      );
    }
  }

  /**
   * Takes the run while `fn` talks to the DIAN: a double click or a second tab
   * cannot send the same documents twice. `fn` writes the final `send_status`;
   * with `release`, or if it fails, the previous one comes back.
   */
  private async withSendClaim<T>(
    run: { id: number; status: string; send_status?: string | null },
    fn: () => Promise<T>,
    release = false,
  ): Promise<T> {
    const claimed = await this.prisma.payroll_runs.updateMany({
      where: {
        id: run.id,
        status: run.status as PayrollStatus,
        OR: [
          { send_status: { not: 'sending' } },
          { updated_at: null },
          {
            updated_at: { lt: new Date(Date.now() - PAYROLL_SEND_CLAIM_TTL_MS) },
          },
        ],
      },
      data: { send_status: 'sending', updated_at: new Date() },
    });
    if (!claimed.count) throw this.alreadySending();

    let failed = true;
    try {
      const result = await fn();
      failed = false;
      return result;
    } finally {
      if (failed || release) {
        await this.prisma.payroll_runs.updateMany({
          where: { id: run.id, send_status: 'sending' },
          data: {
            send_status: (run.send_status === 'sending'
              ? 'sent_error'
              : (run.send_status ??
                'not_applicable')) as Prisma.payroll_runsUpdateManyMutationInput['send_status'],
          },
        });
      }
    }
  }

  /**
   * Sends the documents the DIAN has not accepted yet; an accepted one is never
   * sent again nor overwritten. Must run inside `withSendClaim`.
   */
  private async transmitPending(id: number, provider: PayrollProviderAdapter) {
    // Read again: another send may have just finished.
    const run = await this.getPayrollRun(id);
    const all_items: any[] = run.payroll_items || [];
    const accepted = all_items.filter((i) => i.dian_status === 'accepted');
    const pending = all_items.filter((i) => i.dian_status !== 'accepted');
    const unconfirmed = new Set<string>(
      pending
        .filter((i) => i.dian_status === 'pending')
        .map((i) => i.employee.document_number),
    );
    const items = pending.map(toProviderItem);

    const saved = new Set<string>();
    const response: PayrollProviderResponse = items.length
      ? await provider.sendPayroll({
          payroll_run_id: id,
          payroll_number: run.payroll_number,
          period_start: run.period_start,
          period_end: run.period_end,
          frequency: run.frequency,
          items,
          on_result: async (result) => {
            try {
              await this.persistPayrollItemDianResults(run, [result]);
              saved.add(result.employee_document);
              await this.prisma.payroll_runs.update({
                where: { id },
                data: {
                  updated_at: new Date(),
                  // With a CUNE the run can no longer be reverted.
                  ...(result.cune &&
                    ['accepted', 'pending'].includes(dianStatusOf(result)) && {
                      cune: result.cune,
                    }),
                },
              });
            } catch (error: any) {
              // Saved again below, with the whole answer.
              this.logger.error(
                `Payroll run #${id}: could not save a DIAN answer: ${error?.message}`,
              );
            }
          },
        })
      : { success: true, tracking_id: '' };

    const new_results: PayrollItemResult[] =
      response.raw_response?.results ??
      items.map((item) => ({
        employee_document: item.document_number,
        success: response.success,
        cune: response.cune,
        message: response.message,
      }));
    await this.persistPayrollItemDianResults(
      run,
      new_results.filter((result) => !saved.has(result.employee_document)),
    );

    const results: PayrollItemResult[] = [
      ...accepted.map((item) => ({
        ...(item.provider_response as StoredItemResult | null),
        employee_document: item.employee.document_number,
        success: true,
        cune: item.cune ?? undefined,
      })),
      ...new_results,
    ];
    const sent = results.filter((result) => result.success).length;
    // The run shows one document: an accepted one does not lose its place.
    const keeps_document =
      run.cune != null && accepted.some((item) => item.cune === run.cune);
    // A rejected document is not in force: its CUNE stays on the payment only,
    // or the run could be neither reverted nor corrected with a note.
    const live_cune = new_results.find(
      (result) =>
        result.cune && ['accepted', 'pending'].includes(dianStatusOf(result)),
    )?.cune;
    const answered = new Set(
      new_results
        .filter((result) => dianStatusOf(result) !== 'error')
        .map((result) => result.employee_document),
    );

    return {
      run,
      success: response.success,
      dian_status: runDianStatus(
        results.map((result) => {
          const status = dianStatusOf(result);
          // It did not go out now, but its earlier send is still unconfirmed.
          return status === 'error' &&
            unconfirmed.has(result.employee_document)
            ? 'pending'
            : status;
        }),
      ),
      results,
      sent,
      failed: results.length - sent,
      message: accepted.length
        ? `${sent} de ${results.length} documentos aceptados por la DIAN`
        : response.message,
      document: {
        provider_response: { ...response.raw_response, results } as any,
        cune: keeps_document
          ? run.cune
          : live_cune ||
            accepted[0]?.cune ||
            pending.find(
              (item) =>
                item.dian_status === 'pending' &&
                !answered.has(item.employee.document_number),
            )?.cune ||
            null,
        xml_document: keeps_document
          ? run.xml_document
          : response.xml_document || null,
      },
    };
  }

  private async persistPayrollItemDianResults(
    run: any,
    item_results: PayrollItemResult[],
  ) {
    const result_by_document = new Map(
      item_results.map((result) => [result.employee_document, result]),
    );

    await Promise.all(
      (run.payroll_items || []).map((item: any) => {
        const result = result_by_document.get(item.employee.document_number);
        if (!result || item.dian_status === 'accepted') return Promise.resolve();
        const dian_status = dianStatusOf(result);
        // This time it did not go out, but an earlier send is still
        // unconfirmed: its CUNE, number and date stay.
        if (dian_status === 'error' && item.dian_status === 'pending') {
          return this.prisma.payroll_items.update({
            where: { id: item.id },
            data: {
              provider_response: {
                ...item.provider_response,
                message: result.message,
              },
            },
          });
        }
        return this.prisma.payroll_items.update({
          where: { id: item.id },
          data: {
            send_status: result.success ? 'sent_ok' : 'sent_error',
            dian_status,
            accounting_status: result.success ? 'provisional' : 'blocked',
            cune: result.cune || null,
            provider_response: result as any,
            sent_at: new Date(),
            accepted_at: result.success ? new Date() : null,
            rejected_at: dian_status === 'rejected' ? new Date() : null,
          },
        });
      }),
    );
  }

  private buildCostCenterBreakdown(
    run: any,
  ): Record<string, { earnings: number; employer_costs: number }> {
    const cost_center_breakdown: Record<
      string,
      { earnings: number; employer_costs: number }
    > = {};

    for (const item of run.payroll_items || []) {
      const cost_center = item.employee?.cost_center || 'administrative';
      if (!cost_center_breakdown[cost_center]) {
        cost_center_breakdown[cost_center] = {
          earnings: 0,
          employer_costs: 0,
        };
      }
      cost_center_breakdown[cost_center].earnings += Number(
        item.total_earnings || 0,
      );
      cost_center_breakdown[cost_center].employer_costs += Number(
        item.total_employer_costs || 0,
      );
    }

    return cost_center_breakdown;
  }

  /**
   * P-FQ3.1 = A: the plan does not include electronic payroll
   * (`PLAN_MODULE_NOT_INCLUDED`). Fail-open: no gate, or any other error,
   * means the plan is not what stops the store.
   */
  private async isPayrollPlanBlocked(run: {
    organization_id: number | null;
    store_id: number | null;
  }): Promise<boolean> {
    if (!this.plan_emission_gate) return false;
    try {
      await this.assertPlanIncludesPayroll(run);
      return false;
    } catch (error) {
      return (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.PLAN_MODULE_NOT_INCLUDED.code
      );
    }
  }

  /**
   * FQ3 r1 · P1-2: the run's fiscal entity has an active DIAN electronic
   * payroll enablement. «Active» is the same rule the DIAN payroll provider
   * (and `FiscalProductionReadinessService.resolveOwnSoftwareConfig`) uses to
   * transmit: in production, `enabled` in the production environment; outside
   * production, `testing`/`test_set_passed`/`enabled`. Fail-open on a read
   * error: the store keeps today's behaviour (treated as transmitting).
   */
  private async hasActivePayrollEnablement(run: {
    organization_id: number | null;
    accounting_entity_id?: number | null;
  }): Promise<boolean> {
    if (run.organization_id == null || run.accounting_entity_id == null) {
      return false;
    }
    const production = process.env.NODE_ENV === 'production';
    try {
      const config = await this.prisma
        .withoutScope()
        .dian_configurations.findFirst({
          where: {
            organization_id: run.organization_id,
            accounting_entity_id: run.accounting_entity_id,
            configuration_type: 'payroll',
            operation_mode: 'own_software',
            enablement_status: {
              in: production
                ? ['enabled']
                : ['testing', 'test_set_passed', 'enabled'],
            },
            ...(production && { environment: 'production' }),
          },
          select: { id: true },
        });
      return config != null;
    } catch (error) {
      this.logger.warn(
        `Payroll run: could not read the DIAN payroll enablement; treated as transmitting. ${(error as Error).message}`,
      );
      return true;
    }
  }

  /**
   * DT-41 · FQ3 r1 P1-2: a store «transmits» electronic payroll only when its
   * plan includes it AND its DIAN payroll enablement is active. The SAME rule
   * decides the accrual on approval (backend) and «Marcar pagada» vs «Enviar»
   * (frontend, through `can_transmit` in every run response).
   */
  async canTransmitPayroll(run: {
    organization_id: number | null;
    store_id: number | null;
    accounting_entity_id?: number | null;
  }): Promise<boolean> {
    if (await this.isPayrollPlanBlocked(run)) return false;
    return this.hasActivePayrollEnablement(run);
  }

  /** Run response with the transmission criterion the screen must follow. */
  async withTransmission<
    T extends {
      organization_id: number | null;
      store_id: number | null;
      accounting_entity_id?: number | null;
    },
  >(
    run: T,
  ): Promise<
    T & {
      can_transmit: boolean;
      withholdings_regularization_required?: boolean;
      withholdings_pending?: boolean;
    }
  > {
    const can_transmit = await this.canTransmitPayroll(run);
    // QUI-1125: only runs with their items (detail) can be judged.
    const items = (run as any).payroll_items;
    if (!Array.isArray(items)) return { ...run, can_transmit };
    return {
      ...run,
      can_transmit,
      ...(await this.describeWithholdings(run as any, can_transmit)),
    };
  }

  /**
   * QUI-1125 · DT-88: the sealed withholding tracking cutoff, or null when it
   * is missing or cannot be read. Callers fail closed on null (the run is
   * blocked, never paid unchecked). Only a successful read is cached.
   */
  private withholdings_cutoff?: Date;
  private async getWithholdingsTrackingFrom(): Promise<Date | null> {
    if (this.withholdings_cutoff) return this.withholdings_cutoff;
    try {
      const row = await this.prisma
        .withoutScope()
        .platform_settings.findUnique({
          where: { key: PAYROLL_WITHHOLDINGS_CUTOFF_KEY },
          select: { value: true },
        });
      const raw = (row?.value as Record<string, unknown> | null)?.sealed_at;
      const sealed_at = typeof raw === 'string' ? new Date(raw) : null;
      if (!sealed_at || Number.isNaN(sealed_at.getTime())) {
        this.logger.error(
          `Payroll withholding cutoff '${PAYROLL_WITHHOLDINGS_CUTOFF_KEY}' is missing or invalid; runs that may need regularizing are blocked.`,
        );
        return null;
      }
      this.withholdings_cutoff = sealed_at;
      return sealed_at;
    } catch (error) {
      this.logger.error(
        `Payroll withholding cutoff could not be read; runs that may need regularizing are blocked. ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * QUI-1125 · DT-88 (Q2 = A): a run approved before the withholding tracking
   * cutoff whose labor withholding was never booked must be regularized by
   * the accountant (before it is paid, or retroactively when it was already
   * paid). Not affected: runs approved after the cutoff, runs already booked
   * (marker), runs DIAN accepted (booked on acceptance), runs without
   * retention and runs not approved. When the cutoff cannot be read, a run
   * that may need it is `cutoff_unverifiable` (fail closed).
   */
  async getWithholdingsRegularizationState(run: {
    status: string;
    approved_at?: Date | string | null;
    dian_status?: string | null;
    applied_rules?: unknown;
    payroll_items?: any[];
  }): Promise<WithholdingsRegularizationState> {
    if (!PAYROLL_REGULARIZABLE_STATUSES.includes(run.status as PayrollStatus)) {
      return 'not_needed';
    }
    const rules = (run.applied_rules as Record<string, unknown> | null) ?? {};
    if (rules[WITHHOLDINGS_BOOKED_KEY]) return 'not_needed';
    if (run.dian_status === 'accepted') return 'not_needed';
    const has_retention = (run.payroll_items ?? []).some(
      (item: any) => Number(item?.deductions?.retention || 0) > 0,
    );
    if (!has_retention) return 'not_needed';
    const cutoff = await this.getWithholdingsTrackingFrom();
    if (!cutoff) return 'cutoff_unverifiable';
    if (!run.approved_at) return 'required';
    return new Date(run.approved_at).getTime() < cutoff.getTime()
      ? 'required'
      : 'not_needed';
  }

  /**
   * Run-detail flags: {@link getWithholdingsRegularizationState} and, when the
   * run is not one of those, {@link hasPendingWithholdings}.
   */
  private async describeWithholdings(run: any, can_transmit: boolean) {
    const state = await this.getWithholdingsRegularizationState(run);
    return {
      withholdings_pending:
        state === 'not_needed' &&
        (await this.hasPendingWithholdings(run, can_transmit)),
      withholdings_regularization_required: state === 'required',
      withholdings_cutoff_unverifiable: state === 'cutoff_unverifiable',
    };
  }

  /**
   * QUI-1417: the run's withholding should already be recorded and it is not,
   * so the detail keeps saying it. Same rule as the retry on payment. A run
   * DIAN accepted before the cutoff (or with an unreadable one) proves nothing
   * without the marker, so it is not reported.
   */
  private async hasPendingWithholdings(
    run: any,
    can_transmit: boolean,
  ): Promise<boolean> {
    if (
      !PAYROLL_REGULARIZABLE_STATUSES.includes(run.status) ||
      !this.lacksBookedWithholdings(run)
    ) {
      return false;
    }
    return run.dian_status === 'accepted'
      ? this.wasSentAfterWithholdingsCutoff(run)
      : !can_transmit;
  }

  /** The run withheld from someone and carries no «already recorded» marker. */
  private lacksBookedWithholdings(run: any): boolean {
    return (
      !run.applied_rules?.[WITHHOLDINGS_BOOKED_KEY] &&
      (run.payroll_items || []).some(
        (item: any) => Number(item?.deductions?.retention || 0) > 0,
      )
    );
  }

  /** From the cutoff on, every booking made on DIAN acceptance stamps the marker. */
  private async wasSentAfterWithholdingsCutoff(run: any): Promise<boolean> {
    const cutoff = await this.getWithholdingsTrackingFrom();
    return !!cutoff && !!run.sent_at && new Date(run.sent_at) >= cutoff;
  }

  /** Refuses a run whose regularization state forbids paying/regularizing. */
  private assertWithholdingsCutoffVerifiable(
    state: WithholdingsRegularizationState,
  ) {
    if (state === 'cutoff_unverifiable') {
      throw new VendixHttpException(ErrorCodes.PAYROLL_WHT_REG_003);
    }
  }

  private emitPayrollDianAcceptedAccounting(run: any, user_id?: number) {
    // The accrual is booked once per run (`payroll.approved` + run id). When
    // the store already booked it on approval, DIAN acceptance adds nothing.
    if (run.accounting_entry_id) return;
    this.event_emitter.emit(
      'payroll.dian_accepted',
      this.buildAccrualPayload(run, user_id),
    );
  }

  private buildAccrualPayload(run: any, user_id?: number) {
    // B1: propagar `total_retention` (SUM de `payroll_items.deductions.retention`)
    // para que el asiento segregue la retefuente laboral en 236505.
    const total_retention = (run.payroll_items || []).reduce(
      (sum: number, item: any) =>
        sum + Number(item?.deductions?.retention || 0),
      0,
    );
    return {
      payroll_run_id: run.id,
      organization_id: run.organization_id,
      store_id: run.store_id ?? undefined,
      accounting_entity_id: run.accounting_entity_id ?? undefined,
      total_earnings: Number(run.total_earnings || 0),
      total_employer_costs: Number(run.total_employer_costs || 0),
      total_deductions: Number(run.total_deductions || 0),
      total_net_pay: Number(run.total_net_pay || 0),
      health_deduction: Number(run.health_deduction || 0),
      pension_deduction: Number(run.pension_deduction || 0),
      total_retention,
      approved_by: user_id ?? run.approved_by_user_id,
      cost_center_breakdown: this.buildCostCenterBreakdown(run),
    };
  }

  /**
   * Persists one withholding_calculations row (role='practiced',
   * withholding_type='retefuente') per payroll item with retention > 0, so the
   * labor retefuente reaches the withholding declaration (form 350) and the
   * exogenous formats.
   *
   * IDEMPOTENCY GUARANTEE: this method only runs when the run's dian_status
   * flips to 'accepted' for the first time (previous_dian_status !==
   * 'accepted'). Every emit point (send / sendToDian / getDianStatus) sets
   * dian_status='accepted' on success, so any later re-emission for the same
   * run (e.g. a getDianStatus poll after a successful send, or a repeated
   * sendToDian from 'paid') sees previous_dian_status === 'accepted' and
   * skips — no duplicate calculations are ever created.
   *
   * QUI-1125 · P2-1: the bookings and the marker are written in one
   * transaction under the same per-run advisory lock as «Regularizar
   * retención», re-reading the marker inside it, so a regularization and a
   * DIAN acceptance at the same time book the withholding only once.
   *
   * Failures are logged and swallowed: the DIAN acceptance already happened
   * and must never be rolled back because of a fiscal bookkeeping error.
   *
   * Returns null when nothing is left to record, or (QUI-1417) what prevented
   * it, in Spanish, for the notice.
   */
  private async persistAcceptedRunWithholdings(
    run: any,
    previous_dian_status: string | null | undefined,
  ): Promise<string | null> {
    if (previous_dian_status === 'accepted') return null;
    // Already booked (on approval for a store that does not transmit,
    // P-FQ3.1 = A, or regularized): the rows exist, do not repeat. The run's
    // own marker is the key — the accrual entry can exist without
    // withholdings (pay before DIAN) or be missing while withholdings exist
    // (accrual flow disabled).
    if (run.applied_rules?.[WITHHOLDINGS_BOOKED_KEY]) return null;
    const has_retention = (run.payroll_items || []).some(
      (item: any) => Number(item?.deductions?.retention || 0) > 0,
    );
    if (!has_retention) return null;

    try {
      await this.prisma.$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_WITHHOLDINGS_REGULARIZE_LOCK_KEY}::integer, ${run.id}::integer)`;
        const current = await tx.payroll_runs.findFirst({
          where: { id: run.id },
          select: { applied_rules: true, status: true },
        });
        // Its approval was reverted meanwhile: approving again books it.
        if (
          current &&
          PAYROLL_UNAPPROVED_STATUSES.includes(current.status as PayrollStatus)
        ) {
          return;
        }
        const current_rules =
          (current?.applied_rules as Record<string, unknown>) ??
          (run.applied_rules as Record<string, unknown>) ??
          {};
        // Booked meanwhile (regularized or another acceptance): nothing more.
        if (current_rules[WITHHOLDINGS_BOOKED_KEY]) return;

        const booked_ids = await this.bookRunWithholdings(tx, run);
        if (booked_ids === null) return;

        await tx.payroll_runs.update({
          where: { id: run.id },
          data: {
            applied_rules: {
              ...current_rules,
              [WITHHOLDINGS_BOOKED_KEY]: true,
              [WITHHOLDINGS_BOOKED_IDS_KEY]: booked_ids,
            } as any,
          },
        });
      });
      return null;
    } catch (error) {
      // Never revert the DIAN acceptance because of this side effect.
      this.logger.error(
        `Payroll run #${run.id}: failed to persist labor withholding calculations — ` +
          `they will be missing from the withholding declaration until backfilled. ${(error as Error).message}`,
        (error as Error).stack,
      );
      return error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.WHT_CONCEPT_NOT_FOUND.code
        ? error.message
        : LABOR_WITHHOLDING_UNEXPECTED_ES;
    }
  }

  /**
   * QUI-1417: books the withholding when DIAN accepts the run and returns the
   * notices for the person, if it could not. An already paid run, or one sent
   * before the tracking cutoff, has no later retry.
   */
  private async bookWithholdingsOnDianAcceptance(
    run: any,
    previous_dian_status: string | null | undefined,
  ): Promise<string[]> {
    const problem = await this.persistAcceptedRunWithholdings(
      run,
      previous_dian_status,
    );
    if (!problem) return [];
    if (run.status === 'paid') return [withholdingsFailedOnPayWarning(problem)];
    return [
      (await this.wasSentAfterWithholdingsCutoff(run))
        ? withholdingsPendingOnDianWarning(problem)
        : withholdingsFailedOnDianWarning(problem),
    ];
  }

  /**
   * Last attempt to book a run's withholding, when it is paid. Returns the
   * notice for the person, or null when nothing is pending.
   *
   * QUI-1417: a run DIAN accepted without the marker is retried only when it
   * was sent after the tracking cutoff: from then on every booking stamps the
   * marker, so its absence proves the withholding is missing. Before it, the
   * rows may exist unmarked and booking again would declare them twice.
   */
  private async bookPendingWithholdingsOnPay(
    run: any,
    can_transmit: boolean,
  ): Promise<string | null> {
    if (run.dian_status === 'accepted') {
      if (!this.lacksBookedWithholdings(run)) return null;
      if (!(await this.wasSentAfterWithholdingsCutoff(run))) {
        return WITHHOLDINGS_UNVERIFIED_ON_PAY_ES;
      }
    } else if (can_transmit) {
      return null; // booked when DIAN accepts it
    }
    const problem = await this.persistAcceptedRunWithholdings(run, null);
    return problem ? withholdingsFailedOnPayWarning(problem) : null;
  }

  /**
   * Creates the run's `withholding_calculations` rows through `client` (the
   * service or a transaction) and returns their ids; null when no item has
   * retention. Throws on failure; the caller stamps the run's marker.
   */
  private async bookRunWithholdings(
    client: any,
    run: any,
  ): Promise<number[] | null> {
    const items = (run.payroll_items || []).filter(
      (item: any) => Number(item.deductions?.retention || 0) > 0,
    );
    if (items.length === 0) return null;

    const year = new Date(run.period_start).getUTCFullYear();

    const concept = await this.resolveLaborConcept(client, run);

    // UVT of the period year, resolved by the same rule the calculation used.
    const uvt = await resolveUvt(client, {
      organization_id: run.organization_id,
      year,
      accounting_entity_id: run.accounting_entity_id ?? null,
    });

    const booked_ids: number[] = [];
    for (const item of items) {
      const retention = Number(item.deductions.retention);
      // Preferred source: the art. 383 ET detail persisted with the item
      // (progressive procedure 1) — base is the depurated taxable base and
      // the rate is the marginal rate of the applied bracket.
      const retention_details = item.deductions?.retention_details;
      let base: number;
      let rate: number;
      if (retention_details && Number(retention_details.base_depurada) > 0) {
        base = Number(retention_details.base_depurada);
        rate = Number(retention_details.marginal_rate);
      } else {
        // Legacy/historical runs (flat 1%): same base the retention was
        // computed on — the proportional salary (earnings.base_salary).
        base = Number(item.earnings?.base_salary || 0);
        rate =
          base > 0
            ? Math.round((retention / base) * 10000) / 10000
            : Number(concept.rate);
      }

      const created = await client.withholding_calculations.create({
        data: {
          organization_id: run.organization_id,
          store_id: run.store_id ?? null,
          accounting_entity_id: run.accounting_entity_id ?? null,
          invoice_id: null,
          supplier_id: null,
          customer_id: null,
          concept_id: concept.id,
          role: 'practiced',
          counterparty_type: 'employee',
          withholding_type: 'retefuente',
          base_amount: new Prisma.Decimal(base),
          withholding_rate: new Prisma.Decimal(rate),
          withholding_amount: new Prisma.Decimal(retention),
          uvt_value_used: new Prisma.Decimal(uvt?.value ?? 0),
          year,
        },
      });
      if (created?.id) booked_ids.push(created.id);
    }

    this.logger.log(
      `Payroll run #${run.id}: persisted ${items.length} labor withholding calculation(s) for year ${year}`,
    );
    return booked_ids;
  }

  /**
   * Labor concept of the run: the seeded code first (entity-specific, then the
   * organization default with accounting_entity_id=null). QUI-1417: without it,
   * the active retefuente concept created by hand with the name the notice
   * asks for. Two of them are never guessed. Throws saying what is missing.
   */
  private async resolveLaborConcept(client: any, run: any): Promise<any> {
    const seeded =
      (await client.withholding_concepts.findFirst({
        where: {
          organization_id: run.organization_id,
          accounting_entity_id: run.accounting_entity_id,
          code: LABOR_WITHHOLDING_CONCEPT_CODE,
          is_active: true,
        },
      })) ??
      (await client.withholding_concepts.findFirst({
        where: {
          organization_id: run.organization_id,
          accounting_entity_id: null,
          code: LABOR_WITHHOLDING_CONCEPT_CODE,
          is_active: true,
        },
      }));
    if (seeded) return seeded;

    const concepts: any[] = await client.withholding_concepts.findMany({
      where: {
        organization_id: run.organization_id,
        withholding_type: 'retefuente',
        OR: [
          { accounting_entity_id: run.accounting_entity_id ?? null },
          { accounting_entity_id: null },
        ],
      },
      orderBy: { id: 'asc' },
    });
    const named = concepts.filter((concept) =>
      hasLaborConceptName(concept.name),
    );
    const active = named.filter((concept) => concept.is_active);
    if (active.length === 1) return active[0];

    const inactive =
      concepts.find(
        (concept) =>
          concept.code === LABOR_WITHHOLDING_CONCEPT_CODE && !concept.is_active,
      ) ?? named.find((concept) => !concept.is_active);
    throw new VendixHttpException(
      ErrorCodes.WHT_CONCEPT_NOT_FOUND,
      active.length > 1
        ? LABOR_CONCEPT_AMBIGUOUS_ES
        : inactive
          ? laborConceptInactiveEs(inactive.name)
          : LABOR_CONCEPT_MISSING_ES,
    );
  }

  /** Read-only check shown before «Calcular»: figures of the period's year. */
  async getLegalValuesNotice(id: number): Promise<{ notice: string | null }> {
    const run = await this.getPayrollRun(id);
    const year = run.period_start.getUTCFullYear();
    const rules = await this.payroll_rules_service.getRulesForYear(
      year,
      run.store_id,
    );
    return { notice: describeLegalValuesGap(year, rules) };
  }

  /**
   * Calculate all employee payroll items for a run.
   * Transitions: draft -> calculated
   */
  async calculate(id: number) {
    const run = await this.getPayrollRun(id);
    this.validateTransition(run.status, 'calculated');

    // Resolve rules for the period year from DB (with defaults fallback)
    // The period is date-only (UTC midnight): January 1 must not read as the previous year.
    const year = run.period_start.getUTCFullYear();
    const rules = await this.payroll_rules_service.getRulesForYear(
      year,
      run.store_id,
    );

    const calculations = await this.calculation_service.calculateForRun(
      id,
      run.period_start,
      run.period_end,
      run.store_id,
      rules,
    );

    // Snapshot the rules used for this calculation (immutable audit trail)
    await this.prisma.payroll_runs.update({
      where: { id },
      data: { applied_rules: rules as any },
    });

    const updated = await this.prisma.payroll_runs.findFirst({
      where: { id },
      include: PAYROLL_RUN_DETAIL_INCLUDE,
    });

    this.event_emitter.emit('payroll.calculated', {
      payroll_run_id: id,
      store_id: run.store_id ?? undefined,
      employee_count: calculations.length,
    });

    this.logger.log(
      `Payroll run #${id} calculated: ${calculations.length} employees`,
    );

    return updated ? this.withTransmission(updated) : updated;
  }

  /**
   * Approve a calculated payroll run.
   * Transitions: calculated -> approved
   */
  async approve(id: number) {
    const run = await this.getPayrollRun(id);
    const context = this.getContext();

    this.validateTransition(run.status, 'approved');

    // Flujos P1.3: a governed payroll waits for its request (409 while
    // pending, from any route, "Procesar completo" included). An approval is
    // used once, with the write.
    const governed = await operationIsGoverned(
      this.prisma,
      'payroll_run.approve',
    );
    const requester =
      governed && context.user_id
        ? await this.prisma.users.findFirst({
            where: { id: context.user_id },
            select: { first_name: true, last_name: true },
          })
        : null;
    const gate = governed
      ? await enforceApproval(this.prisma, {
          operation: 'payroll_run.approve',
          entity_id: run.id,
          amount: Number(run.total_net_pay ?? 0),
          context: {
            payroll_run_id: run.id,
            payroll_number: run.payroll_number,
            total_net: run.total_net_pay,
            period_start: run.period_start,
            period_end: run.period_end,
            requested_by: requester
              ? `${requester.first_name ?? ''} ${requester.last_name ?? ''}`.trim()
              : null,
          },
        })
      : ({ status: 'free' } as const);

    const updated = await this.prisma.$transaction(async (tx) => {
      // FQ3 r2 · P2-5: one expense and one withholding per period+employee.
      await this.assertNoPeriodOverlap(tx, run);
      await consumeApproval(tx, gate);
      const approved = await tx.payroll_runs.update({
        where: { id },
        data: {
          status: 'approved',
          approved_by_user_id: context.user_id,
          approved_at: new Date(),
        },
        include: PAYROLL_RUN_DETAIL_INCLUDE,
      });
      // Flujos P1.1: payroll_run.approved in the same transaction
      await recordTriggerEvent(tx, 'payroll_run.approved', {
        store_id: approved.store_id ?? RequestContextService.getStoreId(),
        payroll_run_id: approved.id,
        payroll_number: approved.payroll_number,
        total_net: approved.total_net_pay,
        period_start: approved.period_start,
        period_end: approved.period_end,
      });
      return approved;
    });

    this.logger.log(`Payroll run #${id} approved by user #${context.user_id}`);

    // P-FQ3.1 = A: a store that does not transmit books expense + withholding now.
    const can_transmit = await this.canTransmitPayroll(updated);
    if (can_transmit) return { ...updated, can_transmit };

    const withholdings_problem = await this.persistAcceptedRunWithholdings(
      updated,
      null,
    );
    // FQ3 r1 · P1-1: WAIT for the accrual before answering. «Procesar
    // completo» pays as soon as approve answers; a fire-and-forget accrual
    // raced the payment (double accrual or a lost payment entry). The listener
    // swallows its own errors, so the approval never fails because of it.
    await this.event_emitter.emitAsync(
      'payroll.approved',
      this.buildAccrualPayload(updated, context.user_id),
    );

    const booked = await this.getPayrollRun(id);
    // QUI-1419: la causación va en el mes del período; si ya se cerró, se avisa.
    const closed_month = await closedMonthOfPendingEntry(this.prisma, {
      organization_id: updated.organization_id,
      source_type: 'payroll.approved',
      source_id: id,
    });
    const accounting_warnings = [
      ...(withholdings_problem ? [withholdingsPendingWarning(withholdings_problem)] : []),
      ...(closed_month
        ? [
            `La nómina quedó aprobada, pero ${closed_month} está cerrado en Contabilidad y su asiento quedó pendiente. ` +
              `Si se puede, reabre ese mes y pídele a Vex, o a Soporte (en Ayuda) si no tienes Vex, que reintente el asiento, o pide a tu contador que registre el gasto en un mes abierto. ${MANUAL_ENTRY_NO_RETRY}`,
          ]
        : []),
    ];
    return {
      ...booked,
      can_transmit,
      ...(await this.describeWithholdings(booked, can_transmit)),
      ...(accounting_warnings.length > 0 && { accounting_warnings }),
    };
  }

  /**
   * Send payroll to DIAN via the provider adapter.
   * Transitions: approved -> sent
   */
  async send(id: number) {
    const run = await this.getPayrollRun(id);
    await this.assertPlanIncludesPayroll(run);

    this.validateTransition(run.status, 'sent');

    return this.withSendClaim(run, () => this.sendClaimed(id));
  }

  private async sendClaimed(id: number) {
    const { run, success, dian_status, document } = await this.transmitPending(
      id,
      this.payroll_provider,
    );

    const updated = await this.prisma.payroll_runs.update({
      where: { id },
      data: {
        status: success ? 'sent' : 'approved',
        send_status: success ? 'sent_ok' : 'sent_error',
        dian_status,
        accounting_status: success ? 'provisional' : 'blocked',
        ...document,
        sent_at: success ? new Date() : null,
      },
      include: PAYROLL_RUN_DETAIL_INCLUDE,
    });

    this.logger.log(
      `Payroll run #${id} sent to provider: ${success ? 'OK' : 'FAILED'}`,
    );

    let accounting_warnings: string[] = [];
    if (success) {
      accounting_warnings = await this.bookWithholdingsOnDianAcceptance(
        updated,
        run.dian_status,
      );
      this.emitPayrollDianAcceptedAccounting(
        updated,
        RequestContextService.getContext()?.user_id,
      );
    }

    return {
      ...(await this.withTransmission(updated)),
      // `updated` was read before the booking: its marker is not there yet.
      ...(success && {
        withholdings_pending: accounting_warnings.length > 0,
      }),
      ...(accounting_warnings.length > 0 && { accounting_warnings }),
    };
  }

  /**
   * Mark payroll as paid.
   * Transitions: approved -> paid, accepted -> paid
   */
  async pay(id: number) {
    const run = await this.getPayrollRun(id);

    this.validateTransition(run.status, 'paid');
    this.assertNotSending(run);

    // QUI-1125 · DT-88 (Q2 = A): approved before the withholding tracking
    // cutoff and never booked → the accountant regularizes it first. When the
    // cutoff cannot be read, fail closed: the run is not paid unchecked.
    const regularization = await this.getWithholdingsRegularizationState(run);
    this.assertWithholdingsCutoffVerifiable(regularization);
    if (regularization === 'required') {
      throw new VendixHttpException(ErrorCodes.PAYROLL_WHT_REG_001);
    }

    // FQ3 r1 · P2-1: a store that does not transmit retries the withholdings
    // its approval could not book (or an approval from before this release).
    // The marker keeps it idempotent. QUI-1417: so does a run DIAN already
    // accepted whose withholding could not be booked then.
    const can_transmit = await this.canTransmitPayroll(run);
    const withholdings_warning = await this.bookPendingWithholdingsOnPay(
      run,
      can_transmit,
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      const paid = await this.updateUnchangedRun(tx, run, {
        status: 'paid',
        payment_date: new Date(),
      });
      // Flujos P1.1: payroll_run.paid in the same transaction
      await recordTriggerEvent(tx, 'payroll_run.paid', {
        store_id: paid.store_id ?? RequestContextService.getStoreId(),
        payroll_run_id: paid.id,
        payroll_number: paid.payroll_number,
        total_net: paid.total_net_pay,
      });
      return paid;
    });

    // QUI-1419: se espera el asiento para avisar si quedó pendiente por un mes cerrado.
    const payment_event = {
      payroll_run_id: id,
      organization_id: run.organization_id,
      store_id: run.store_id ?? undefined,
      user_id: this.getContext().user_id,
      payroll_items: (run.payroll_items ?? []).map((item: any) => ({
        payroll_item_id: item.id,
        employee_id: item.employee_id,
        cost_center: item.employee?.cost_center ?? 'administrative',
        // C4-followup: item.employee ya viene cargado por
        // PAYROLL_RUN_DETAIL_INCLUDE — sin lookup adicional.
        employee_name: item.employee
          ? `${item.employee.first_name} ${item.employee.last_name}`.trim()
          : undefined,
        employee_document: item.employee?.document_number ?? undefined,
        earnings: item.earnings,
        deductions: item.deductions,
        employer_costs: item.employer_costs,
        provisions: item.provisions,
        net_pay: Number(item.net_pay ?? 0),
      })),
    };
    try {
      await this.event_emitter.emitAsync('payroll.paid', payment_event);
    } catch (error) {
      this.logger.error(
        `Payroll run #${id}: a listener of its payment failed: ${(error as Error).message}`,
      );
    }

    this.logger.log(`Payroll run #${id} marked as paid`);

    const closed_month = await closedMonthOfPendingEntry(
      this.prisma,
      {
        organization_id: run.organization_id,
        source_type: 'payroll.paid',
        source_id: id,
      },
      'payroll.approved',
    );
    const accounting_warnings = [
      ...(withholdings_warning ? [withholdings_warning] : []),
      ...(closed_month
        ? [
            `La nómina quedó pagada, pero ${closed_month} está cerrado en Contabilidad y su asiento quedó pendiente. ` +
              `Si se puede, reabre ese mes y pídele a Vex, o a Soporte (en Ayuda) si no tienes Vex, que reintente los asientos pendientes de esta nómina, o pide a tu contador que lo registre en un mes abierto. ${MANUAL_ENTRY_NO_RETRY}`,
          ]
        : []),
    ];

    return {
      ...updated,
      can_transmit,
      ...(await this.describeWithholdings(updated, can_transmit)),
      ...(accounting_warnings.length > 0 && { accounting_warnings }),
    };
  }

  /**
   * QUI-1125 · DT-88 (Q2 = A): «Regularizar retención». Books, once, the labor
   * withholding of a run approved before the withholding tracking cutoff, so
   * it reaches the withholding declaration and the run can be paid (or, when
   * it was already paid, so it reaches it retroactively). Does not change the
   * run's status, its calculation or its accounting entries.
   *
   * Idempotent: the bookings and the run's marker are written in one
   * transaction under a per-run advisory lock; a repeated call (or two at the
   * same time) finds the marker and books nothing more. Leaves an audit trail
   * (`payroll_run.withholdings_regularized`) and the who/when in the run.
   */
  async regularizeWithholdings(id: number, note?: string) {
    const run = await this.getPayrollRun(id);
    const context = this.getContext();
    const applied_rules = (run.applied_rules as Record<string, any>) ?? {};

    const regularization = await this.getWithholdingsRegularizationState(run);
    this.assertWithholdingsCutoffVerifiable(regularization);
    if (regularization !== 'required') {
      // Already regularized: answer the same result, nothing is booked again.
      if (applied_rules[WITHHOLDINGS_REGULARIZED_KEY]) {
        return {
          ...(await this.withTransmission(run)),
          withholdings_regularized_now: false,
        };
      }
      throw new VendixHttpException(ErrorCodes.PAYROLL_WHT_REG_002);
    }

    const cutoff = await this.getWithholdingsTrackingFrom();
    const regularized = {
      at: new Date().toISOString(),
      by_user_id: context.user_id ?? null,
      tracking_from: cutoff?.toISOString() ?? null,
      note: note?.trim() || null,
    };

    let result: { booked_ids: number[]; booked_now: boolean };
    try {
      result = await this.prisma.$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_WITHHOLDINGS_REGULARIZE_LOCK_KEY}::integer, ${run.id}::integer)`;
        const current = await tx.payroll_runs.findFirst({
          where: { id: run.id },
          select: { applied_rules: true, status: true },
        });
        const current_rules =
          (current?.applied_rules as Record<string, any>) ?? {};
        // Another request booked it first (or the run is no longer payable).
        if (
          !current ||
          current_rules[WITHHOLDINGS_BOOKED_KEY] ||
          !PAYROLL_REGULARIZABLE_STATUSES.includes(
            current.status as PayrollStatus,
          )
        ) {
          return { booked_ids: [], booked_now: false };
        }
        const booked_ids =
          (await this.bookRunWithholdings(tx, {
            ...run,
            applied_rules: current_rules,
          })) ?? [];
        await tx.payroll_runs.update({
          where: { id: run.id },
          data: {
            applied_rules: {
              ...current_rules,
              [WITHHOLDINGS_BOOKED_KEY]: true,
              [WITHHOLDINGS_BOOKED_IDS_KEY]: booked_ids,
              [WITHHOLDINGS_REGULARIZED_KEY]: regularized,
            } as any,
          },
        });
        return { booked_ids, booked_now: true };
      });
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.WHT_CONCEPT_NOT_FOUND.code
      ) {
        throw new VendixHttpException(
          ErrorCodes.WHT_CONCEPT_NOT_FOUND,
          `No se pudo registrar la retención. ${error.message}`,
        );
      }
      throw error;
    }

    if (result.booked_now) {
      const total_retention = (run.payroll_items ?? []).reduce(
        (sum: number, item: any) =>
          sum + Number(item?.deductions?.retention || 0),
        0,
      );
      await this.audit_service?.logCustom(
        context.user_id!,
        'payroll_run.withholdings_regularized',
        AuditResource.CUSTOM,
        {
          payroll_run_id: run.id,
          payroll_number: run.payroll_number,
          store_id: run.store_id,
          approved_at: run.approved_at,
          tracking_from: regularized.tracking_from,
          note: regularized.note,
          withholding_calculation_ids: result.booked_ids,
          total_retention,
        },
        run.id,
      );
      this.logger.log(
        `Payroll run #${id}: labor withholding regularized by user #${context.user_id} ` +
          `(${result.booked_ids.length} withholding(s))`,
      );
    }

    const updated = await this.getPayrollRun(id);
    return {
      ...(await this.withTransmission(updated)),
      withholdings_regularized_now: result.booked_now,
    };
  }

  /**
   * An approved run of a store that does not transmit already booked its
   * expense and withholdings; cancelling it would leave them orphaned.
   */
  private assertNotBooked(run: {
    accounting_entry_id: number | null;
    applied_rules: unknown;
  }): void {
    const rules = run.applied_rules as Record<string, unknown> | null | undefined;
    if (!run.accounting_entry_id && !rules?.[WITHHOLDINGS_BOOKED_KEY]) return;
    throw new VendixHttpException(
      ErrorCodes.PAYROLL_STATUS_001,
      'Esta nómina ya tiene registros en contabilidad (su gasto, sus retenciones o ambos), por eso no se puede cancelar. Usa «Revertir aprobación», márcala como pagada o pide a tu contador que la anule con un ajuste contable.',
    );
  }

  /** QUI-1419: una causación que esperaba en la bandeja ya no corresponde. */
  private async dropPendingAccrual(
    tx: Pick<Prisma.TransactionClient, 'accounting_entry_failures'>,
    run: { id: number; organization_id: number },
  ): Promise<void> {
    await tx.accounting_entry_failures.updateMany({
      where: {
        organization_id: run.organization_id,
        source_type: 'payroll.approved',
        source_id: run.id,
        resolved_at: null,
      },
      data: { resolved_at: new Date() },
    });
  }

  /**
   * Cancel a payroll run.
   * Transitions: draft/calculated/approved -> cancelled
   */
  async cancel(id: number) {
    const run = await this.getPayrollRun(id);

    this.validateTransition(run.status, 'cancelled');
    this.assertNotSending(run);

    this.assertNotBooked(run);

    // A cancelled run takes no adjustment notes, and the payroll made instead
    // would declare the same month twice.
    if (hasLiveDianDocument(run)) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La DIAN ya aceptó pagos de esta nómina o falta que los confirme, por eso no se puede cancelar. Envía de nuevo lo que falta y, si hay que corregir un pago, usa una nota de ajuste.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Same locks, in the same order, as `revertApproval`. QUI-1419: the accrual
      // and its retry; either the entry is already booked (and the run is not
      // cancelled), or it leaves the tray with the run. QUI-1417: a withholding
      // being booked right now (a payment at the same time) finishes first and is
      // seen here; one that arrives later finds the run cancelled.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_ACCRUAL_LOCK_KEY}::integer, ${run.id}::integer)`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_WITHHOLDINGS_REGULARIZE_LOCK_KEY}::integer, ${run.id}::integer)`;
      const current = await tx.payroll_runs.findFirst({
        where: { id: run.id },
        select: { accounting_entry_id: true, applied_rules: true },
      });
      if (current) {
        // Like `revertApproval`: also by origin, for an entry whose link did not
        // reach the run.
        const accrual = current.accounting_entry_id
          ? null
          : await tx.accounting_entries.findFirst({
              where: livePayrollAccrualWhere(run.id),
              select: { id: true },
            });
        this.assertNotBooked({
          ...current,
          accounting_entry_id: current.accounting_entry_id ?? accrual?.id ?? null,
        });
      }

      const cancelled = await this.updateUnchangedRun(tx, run, { status: 'cancelled' });
      await this.dropPendingAccrual(tx, run);
      return cancelled;
    });

    // Release any novelties attached to this run back to pending so they
    // can be picked up by a future payroll run.
    await this.novelties_service?.releaseFromRun(id);

    // Give back the advance installments this run deducted (N-08).
    await this.calculation_service.revertAdvanceDeductions(id);

    this.logger.log(`Payroll run #${id} cancelled`);

    return this.withTransmission(updated);
  }

  /**
   * FQ3 r2 · P2-5 (L4: idempotency per period+employee+type). The expense and
   * the withholding are booked per run; two runs of the same period with the
   * same employee would book them twice. Approval is therefore refused while
   * another live run of the same NIT, with an overlapping period, already
   * holds one of this run's employees. Runs inside the caller's transaction,
   * under a per-NIT advisory lock, so two concurrent approvals serialize.
   */
  private async assertNoPeriodOverlap(tx: any, run: any) {
    const employee_ids = Array.from(
      new Set<number>(
        (run.payroll_items ?? []).map((item: any) => item.employee_id),
      ),
    );
    if (employee_ids.length === 0) return;

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_APPROVAL_PERIOD_LOCK_KEY}::integer, ${run.accounting_entity_id}::integer)`;

    const clashes: Array<{
      employee_id: number;
      employee?: { first_name: string; last_name: string } | null;
      payroll_run?: { payroll_number: string } | null;
    }> = await tx.payroll_items.findMany({
      where: {
        employee_id: { in: employee_ids },
        payroll_run_id: { not: run.id },
        payroll_run: {
          organization_id: run.organization_id,
          accounting_entity_id: run.accounting_entity_id,
          status: { in: PAYROLL_BOOKING_STATUSES },
          period_start: { lte: run.period_end },
          period_end: { gte: run.period_start },
        },
      },
      select: {
        employee_id: true,
        employee: { select: { first_name: true, last_name: true } },
        payroll_run: { select: { payroll_number: true } },
      },
    });
    if (clashes.length === 0) return;

    const detail = clashes
      .map((clash) => {
        const name = clash.employee
          ? `${clash.employee.first_name} ${clash.employee.last_name}`.trim()
          : `#${clash.employee_id}`;
        return `${name} (nómina ${clash.payroll_run?.payroll_number ?? '?'})`;
      })
      .join(', ');
    throw new VendixHttpException(
      ErrorCodes.PAYROLL_PERIOD_DUP_001,
      `No se puede aprobar: ${detail} ya ${clashes.length === 1 ? 'está' : 'están'} en otra nómina del mismo periodo (aprobada, enviada o pagada). ` +
        'Su gasto y su retención se registrarían dos veces. Quita a esos empleados de esta nómina o, si la otra se aprobó por error y no se ha pagado, revierte su aprobación.',
    );
  }

  /**
   * QUI-1419: la causación queda en el mes del período, así que su reversa va el
   * mismo día para que ese mes quede en cero. Si ya se cerró, va hoy y el mes
   * cerrado no cambia (misma regla de «Anular» un asiento, P-FQ6.2 B).
   */
  private async accrualReversalPlacement(
    tx: Prisma.TransactionClient,
    entry: {
      organization_id: number;
      accounting_entity_id: number;
      fiscal_period_id: number;
      entry_date: Date;
      fiscal_period: { status: string };
    },
    store_id: number | null,
  ): Promise<{ fiscal_period_id: number; entry_date: Date }> {
    const { organization_id, accounting_entity_id, fiscal_period_id, entry_date } = entry;
    if (entry.fiscal_period.status === 'open') return { fiscal_period_id, entry_date };

    const timezone = await resolveStoreTimezoneOrDefault(this.prisma, store_id);
    const today = new Date(localDateString(new Date(), timezone));
    const period = await ensureFiscalMonthPeriodInTx(tx, {
      organization_id,
      accounting_entity_id,
      year: today.getUTCFullYear(),
      month: today.getUTCMonth() + 1,
    });
    if (period.status !== 'open') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_REVERT_001,
        'El mes de esta nómina y el mes actual están cerrados en Contabilidad. Reabre uno de los dos y vuelve a revertir.',
      );
    }
    return { fiscal_period_id: period.id, entry_date: today };
  }

  /**
   * FQ3 r2 · P2-2: «Revertir aprobación». Undoes an approval made by mistake
   * while the run is still «Aprobada», unpaid and never transmitted to DIAN:
   * voids the accrual entry with a reversal entry (shared journal-entry
   * void), deletes the labor withholdings the approval booked, and returns
   * the run to «Calculada». The reversal entry and an audit record are the
   * trail. Transitions: approved -> calculated.
   */
  async revertApproval(id: number, reason?: string) {
    const run = await this.getPayrollRun(id);
    const context = this.getContext();

    if (run.status !== 'approved') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_REVERT_001,
        `Esta nómina está «${STATUS_LABELS_ES[run.status] ?? run.status}». Solo se revierte una nómina «Aprobada» que no se ha pagado ni transmitido a la DIAN.`,
      );
    }
    this.assertNotSending(run);
    if (
      run.cune ||
      run.dian_status === 'accepted' ||
      run.send_status === 'sent_ok' ||
      hasLiveDianDocument(run)
    ) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_REVERT_001,
        'Esta nómina ya se transmitió a la DIAN, por eso no se puede revertir. Corrígela con una nota de ajuste.',
      );
    }

    const result = await this.prisma.$transaction(async (tx: any) => {
      // Same lock the accrual takes per run: an accrual being booked right
      // now finishes before the revert reads it (or sees the run reverted).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_ACCRUAL_LOCK_KEY}::integer, ${run.id}::integer)`;
      // Same for the withholding: a payment booking it right now finishes
      // first, and the marker is read below, never from the earlier read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAYROLL_WITHHOLDINGS_REGULARIZE_LOCK_KEY}::integer, ${run.id}::integer)`;

      const current = await tx.payroll_runs.findFirst({
        where: { id: run.id },
        select: {
          status: true,
          accounting_entry_id: true,
          cune: true,
          payment_date: true,
          applied_rules: true,
        },
      });
      if (!current || current.status !== 'approved' || current.cune) {
        throw new VendixHttpException(
          ErrorCodes.PAYROLL_REVERT_001,
          'La nómina cambió de estado mientras la revertías (se pagó o se transmitió). Recarga la página.',
        );
      }

      const applied_rules =
        (current.applied_rules as Record<string, any>) ?? {};
      const withholding_ids: number[] = Array.isArray(
        applied_rules[WITHHOLDINGS_BOOKED_IDS_KEY],
      )
        ? applied_rules[WITHHOLDINGS_BOOKED_IDS_KEY]
        : [];
      if (
        applied_rules[WITHHOLDINGS_BOOKED_KEY] &&
        withholding_ids.length === 0 &&
        (run.payroll_items ?? []).some(
          (item: any) => Number(item?.deductions?.retention || 0) > 0,
        )
      ) {
        // Booked before the ids were kept: the rows cannot be told apart from
        // other runs' rows, so they are not deleted blindly.
        throw new VendixHttpException(
          ErrorCodes.PAYROLL_REVERT_001,
          'Las retenciones de esta nómina se registraron antes de que existiera la reversa y no se pueden identificar una por una. Pide a tu contador que la anule con un ajuste contable.',
        );
      }

      const entry = await tx.accounting_entries.findFirst({
        where: current.accounting_entry_id
          ? { id: current.accounting_entry_id }
          : livePayrollAccrualWhere(run.id),
        include: {
          accounting_entry_lines: true,
          fiscal_period: { select: { status: true } },
        },
      });
      let reversal: { id: number; entry_number: string } | null = null;
      if (entry && entry.status === 'posted') {
        const voided = await voidEntryWithReversal(
          tx,
          entry,
          { organization_id: run.organization_id, user_id: context.user_id },
          await this.accrualReversalPlacement(tx, entry, run.store_id),
        );
        reversal = {
          id: voided.reversal_entry.id,
          entry_number: voided.reversal_entry.entry_number,
        };
      }
      // QUI-1451: y los anticipos que esta nómina pasó de un libro a otro.
      await voidAdvanceDeductionCarries(
        tx,
        this.prisma.withoutScope(),
        {
          organization_id: run.organization_id,
          payroll_run_id: run.id,
          user_id: context.user_id,
        },
        (carry) => this.accrualReversalPlacement(tx, carry, run.store_id),
      );

      await this.dropPendingAccrual(tx, run);

      const deleted =
        withholding_ids.length > 0
          ? await tx.withholding_calculations.deleteMany({
              where: {
                id: { in: withholding_ids },
                organization_id: run.organization_id,
                counterparty_type: 'employee',
              },
            })
          : { count: 0 };

      const {
        [WITHHOLDINGS_BOOKED_KEY]: _booked,
        [WITHHOLDINGS_BOOKED_IDS_KEY]: _ids,
        ...rest_rules
      } = applied_rules;
      // A send that took the run meanwhile undoes the whole reversal.
      const reverted = await this.updateUnchangedRun(tx, run, {
        status: 'calculated',
        accounting_entry_id: null,
        approved_by_user_id: null,
        approved_at: null,
        applied_rules: rest_rules as any,
      });

      return {
        reverted,
        entry_id: entry?.id ?? null,
        reversal,
        withholding_ids,
        withholdings_deleted: deleted.count,
      };
    });

    await this.audit_service?.logCustom(
      context.user_id!,
      'payroll_run.approval_reverted',
      AuditResource.CUSTOM,
      {
        payroll_run_id: run.id,
        payroll_number: run.payroll_number,
        store_id: run.store_id,
        reason: reason?.trim() || null,
        approved_by_user_id: run.approved_by_user_id,
        approved_at: run.approved_at,
        voided_entry_id: result.entry_id,
        reversal_entry_id: result.reversal?.id ?? null,
        reversal_entry_number: result.reversal?.entry_number ?? null,
        withholding_calculation_ids: result.withholding_ids,
        withholdings_deleted: result.withholdings_deleted,
      },
      run.id,
    );

    this.logger.log(
      `Payroll run #${id} approval reverted by user #${context.user_id}: ` +
        `entry #${result.entry_id ?? '-'} voided (reversal ${result.reversal?.entry_number ?? '-'}), ` +
        `${result.withholdings_deleted} withholding(s) removed`,
    );

    return {
      ...(await this.withTransmission(result.reverted)),
      reversal_entry_number: result.reversal?.entry_number ?? null,
    };
  }

  /**
   * FQ3 · TQ3.6 (N-18): "Salario promedio" of the latest PERIOD, not the
   * accumulated net pay divided by today's headcount. The latest period is the
   * most recent `period_end` among live runs (not draft/rejected/cancelled);
   * every run ending that day counts. Average = net pay / employees paid.
   */
  async getLatestPeriodAverageSalary(): Promise<{
    avg_salary: number;
    period_start: Date | null;
    period_end: Date | null;
  }> {
    const live = ['calculated', 'approved', 'sent', 'accepted', 'paid'] as any[];
    const latest = await this.prisma.payroll_runs.findFirst({
      where: { status: { in: live } },
      orderBy: { period_end: 'desc' },
      select: { period_start: true, period_end: true },
    });
    if (!latest) return { avg_salary: 0, period_start: null, period_end: null };

    const runs = await this.prisma.payroll_runs.findMany({
      where: { status: { in: live }, period_end: latest.period_end },
      select: {
        total_net_pay: true,
        _count: { select: { payroll_items: true } },
      },
    });
    const net = runs.reduce((sum, r) => sum + Number(r.total_net_pay || 0), 0);
    const employees = runs.reduce((sum, r) => sum + r._count.payroll_items, 0);
    return {
      avg_salary: employees > 0 ? Math.round(net / employees) : 0,
      period_start: latest.period_start,
      period_end: latest.period_end,
    };
  }

  getValidTransitions(current_status: string): PayrollStatus[] {
    return VALID_TRANSITIONS[current_status as PayrollStatus] || [];
  }

  /**
   * Send payroll to DIAN using the DianPayrollProvider directly.
   * Only allowed when payroll run is in 'approved' or 'paid' status.
   * Processes each item individually — failures do not abort the batch — and
   * only the ones the DIAN has not accepted yet.
   */
  async sendToDian(id: number) {
    const run = await this.getPayrollRun(id);
    await this.assertPlanIncludesPayroll(run);

    // Only allow sending to DIAN from approved or paid status
    if (!['approved', 'paid'].includes(run.status)) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        `No se puede enviar a la DIAN una nómina «${STATUS_LABELS_ES[run.status] ?? run.status}». Debe estar «Aprobada» o «Pagada».`,
      );
    }
    // F2-R9: data after the plan; the run's own state answers first, as before.
    await this.assertPayrollEnablementReady(run);

    if (run.dian_status === 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La DIAN ya aceptó todos los documentos de esta nómina. Para corregir uno, usa una nota de ajuste.',
      );
    }
    if (!run.payroll_items?.length) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La nómina no tiene empleados calculados. Calcúlala primero.',
      );
    }

    return this.withSendClaim(run, () => this.sendToDianClaimed(id));
  }

  private async sendToDianClaimed(id: number) {
    // Send through the real provider (handles per-item errors internally)
    const {
      run,
      success,
      dian_status,
      results,
      sent,
      failed,
      message,
      document,
    } = await this.transmitPending(id, this.dian_payroll_provider);

    const updated = await this.prisma.payroll_runs.update({
      where: { id },
      data: {
        // Approved and with everything accepted, it moves on to 'sent'.
        status:
          run.status === 'approved' && success
            ? 'sent'
            : (run.status as PayrollStatus),
        send_status: success ? 'sent_ok' : 'sent_error',
        dian_status,
        accounting_status: success ? 'provisional' : 'blocked',
        ...document,
        sent_at: sent > 0 ? new Date() : null,
      },
      include: PAYROLL_RUN_DETAIL_INCLUDE,
    });

    this.logger.log(
      `Payroll run #${id} sent to DIAN: ${sent} sent, ${failed} failed`,
    );

    let accounting_warnings: string[] = [];
    if (success) {
      accounting_warnings = await this.bookWithholdingsOnDianAcceptance(
        updated,
        run.dian_status,
      );
      this.emitPayrollDianAcceptedAccounting(
        updated,
        RequestContextService.getContext()?.user_id,
      );
    }

    return {
      payroll_run: updated,
      dian_summary: {
        total_items: results.length,
        sent,
        failed,
        all_success: success,
        message,
        item_results: results,
      },
      ...(accounting_warnings.length > 0 && { accounting_warnings }),
    };
  }

  /**
   * Send a DSPNE Nota de Ajuste (tipo 103) for a specific payroll item.
   * References the CUNE of the original document that was accepted by DIAN.
   */
  async sendAdjustment(
    payroll_run_id: number,
    payroll_item_id: number,
    predecessor: PayrollPredecessor,
  ) {
    const run = await this.getPayrollRun(payroll_run_id);
    await this.assertPlanIncludesPayroll(run, 'payroll_adjustment');

    // Adjustment notes can only be sent for runs already sent/accepted/paid
    if (!['sent', 'accepted', 'paid'].includes(run.status)) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        `No se puede enviar una nota de ajuste desde una nómina «${STATUS_LABELS_ES[run.status] ?? run.status}». Debe estar «Enviada», «Aceptada» o «Pagada».`,
      );
    }
    // F2-R9: data after the plan and the run's state.
    await this.assertPayrollEnablementReady(run);

    return this.withSendClaim(
      run,
      () => this.sendAdjustmentClaimed(payroll_run_id, payroll_item_id, predecessor),
      true,
    );
  }

  private async sendAdjustmentClaimed(
    payroll_run_id: number,
    payroll_item_id: number,
    predecessor: PayrollPredecessor,
  ) {
    const run = await this.getPayrollRun(payroll_run_id);
    const item = (run.payroll_items || []).find(
      (i: any) => i.id === payroll_item_id,
    );

    if (!item) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_FIND_002,
        `Payroll item #${payroll_item_id} not found in run #${payroll_run_id}`,
      );
    }

    if (item.dian_status === 'pending') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La DIAN todavía no confirma el documento de este pago. Reenvía la nómina para consultarlo y luego haz la nota de ajuste.',
      );
    }
    if (item.dian_status !== 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'La DIAN no ha aceptado el documento de este pago, por eso no hay nada que ajustar. Envía la nómina a la DIAN primero.',
      );
    }

    // The note cites the document in force OF THIS PAYMENT: the last accepted
    // note, or the original. Another payment's CUNE would replace that one at
    // the DIAN with these amounts.
    const sent = item.provider_response as unknown as StoredItemResult | null;
    if (sent?.last_adjustment?.adjustment_type === '2') {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'Este pago ya se eliminó en la DIAN con una nota de ajuste, por eso no admite otra.',
      );
    }
    const original_cune = item.cune ?? sent?.cune;
    const cune = sent?.last_adjustment?.cune ?? original_cune;
    if (!cune || ![original_cune, cune].includes(predecessor.cune)) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        'El CUNE no es el del documento de este pago. Recarga la página y vuelve a abrir la nota de ajuste.',
      );
    }
    // Number and date are the ones it was sent with. Only documents accepted
    // before Vendix stored them use what the person typed.
    const current = sent?.last_adjustment ?? sent;
    predecessor = {
      ...predecessor,
      cune,
      document_number: current?.document_number ?? predecessor.document_number,
      generation_date: current?.generation_date ?? predecessor.generation_date,
    };

    const result = await this.dian_payroll_provider.sendAdjustment(
      toProviderItem(item),
      {
        payroll_run_id,
        payroll_number: run.payroll_number,
        period_start: run.period_start,
        period_end: run.period_end,
        frequency: run.frequency,
      },
      predecessor,
    );

    if (
      result.success &&
      result.cune &&
      result.document_number &&
      result.generation_date
    ) {
      await this.prisma.payroll_items.update({
        where: { id: item.id },
        data: {
          provider_response: {
            ...sent,
            last_adjustment: {
              cune: result.cune,
              document_number: result.document_number,
              generation_date: result.generation_date,
              adjustment_type:
                result.adjustment_type ?? predecessor.adjustment_type,
            },
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }

    this.logger.log(
      `Payroll adjustment for item #${payroll_item_id} in run #${payroll_run_id}: ${result.success ? 'OK' : 'FAILED'}`,
    );

    return {
      payroll_run_id,
      payroll_item_id,
      adjustment_result: result,
    };
  }

  /**
   * Check the DIAN status for a previously sent payroll run.
   * Uses the CUNE stored on the payroll run as the tracking ID.
   */
  async getDianStatus(id: number) {
    const run = await this.prisma.payroll_runs.findFirst({
      where: await this.visibleRun(id),
      include: PAYROLL_RUN_DETAIL_INCLUDE,
    });

    if (!run) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_002);
    }

    if (!run.cune) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_STATUS_001,
        run.dian_status === 'rejected'
          ? 'La DIAN rechazó esta nómina y no hay ningún documento por consultar. Corrige lo que indica el rechazo y vuelve a enviarla.'
          : 'Esta nómina todavía no se ha enviado a la DIAN, por eso no hay estado que consultar.',
      );
    }

    const status_response = await this.dian_payroll_provider.checkStatus(
      run.cune,
    );

    let accounting_warnings: string[] = [];
    // If status changed to accepted, update the payroll run. The screen asks on
    // its own: a run paid in the meantime must not go back to «Aceptada».
    if (
      status_response.status === 'accepted' &&
      run.status === 'sent' &&
      (
        await this.prisma.payroll_runs.updateMany({
          where: { id, status: 'sent' },
          data: {
            status: 'accepted',
            dian_status: 'accepted',
            accounting_status: 'provisional',
          },
        })
      ).count
    ) {
      const updated = await this.getPayrollRun(id);
      accounting_warnings = await this.bookWithholdingsOnDianAcceptance(
        updated,
        run.dian_status,
      );
      this.emitPayrollDianAcceptedAccounting(
        updated,
        RequestContextService.getContext()?.user_id,
      );
    }

    // Only a verdict of the DIAN rejects a run, and never one it had accepted.
    if (
      status_response.status === 'rejected' &&
      run.status === 'sent' &&
      run.dian_status !== 'accepted'
    ) {
      await this.prisma.payroll_runs.updateMany({
        where: { id, status: 'sent' },
        data: {
          status: 'rejected',
          dian_status: 'rejected',
          accounting_status: 'blocked',
        },
      });
    }

    return {
      payroll_run_id: id,
      payroll_number: run.payroll_number,
      current_status: run.status,
      dian_status: status_response,
      ...(accounting_warnings.length > 0 && { accounting_warnings }),
    };
  }
}
