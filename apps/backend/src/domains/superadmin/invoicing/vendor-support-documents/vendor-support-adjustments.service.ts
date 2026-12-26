import { createHash } from 'crypto';

import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';

import { PLATFORM_TIMEZONE } from '../../../../common/constants/platform-fiscal.constants';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import {
  localDateString,
  localTimeString,
} from '../../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  findClosedDeclarationsMissingAdjustment,
  findClosedDeclarationsOfSupportDocument,
} from '../../../fiscal-operations/services/platform-support-documents.util';
import {
  SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
  SupportAdjustmentAmounts,
  SupportDocumentStep,
  supportAdjustmentLines,
  supportDocumentEntryFilters,
} from '../../../store/accounting/auto-entries/support-document-entry';
import { DianDirectProvider } from '../../../store/invoicing/providers/dian-direct/dian-direct.provider';
import { findActiveResolution } from '../../../store/invoicing/utils/resolution-selection.util';
import {
  PreviewVendorSupportAdjustmentDto,
  SendVendorSupportAdjustmentDto,
} from './dto/vendor-support-adjustment.dto';
import {
  ADJUSTMENT_SOURCE_TYPE,
  AdjustmentRecord,
  applyAcceptedAdjustments,
  isAcceptedAdjustment,
  loadAdjustments,
} from './vendor-support-adjustment.records';
import {
  AdjustmentDraft,
  AdjustmentSnapshot,
  buildAdjustmentDraft,
  buildAdjustmentProviderData,
  documentWithholdings,
  remainingOf,
} from './vendor-support-adjustment.rules';
import { VendorSupportFiscalService } from './vendor-support-fiscal.service';
import {
  transmissionEnvironment,
  vendorSupportTransmissionOutcome,
} from './vendor-support-transmission-state';

const DOCUMENT_TYPE = 'support_adjustment_note' as const;

/** Pasado este tiempo, un asiento que falta ya no se está contabilizando. */
const POSTING_STALE_MS = 2 * 60 * 1000;

type Client = Pick<
  Prisma.TransactionClient,
  | 'vendor_support_documents'
  | 'fiscal_transmissions'
  | 'invoice_resolutions'
  | 'accounting_entries'
  | 'accounting_entry_lines'
>;
type Platform = { organization_id: number; accounting_entity_id: number };

const conflict = (message: string) =>
  new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, message);

/**
 * QUI-1381 — anula o corrige, con una nota de ajuste, un documento soporte que la
 * DIAN ya aceptó.
 *
 * La nota es una fila de `fiscal_transmissions` ligada al original y su copia va
 * en `fiscal_evidences`, como las notas crédito de la plataforma. Hay una sola
 * nota abierta por documento: rechazada, se corrige y se reenvía con el mismo
 * número. El documento y la contabilidad cambian solo cuando la DIAN la acepta.
 */
@Injectable()
export class VendorSupportAdjustmentsService {
  private readonly logger = new Logger(VendorSupportAdjustmentsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrgService: PlatformOrgService,
    private readonly fiscalService: VendorSupportFiscalService,
    private readonly dianProvider: DianDirectProvider,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /** Lo que queda del documento, sus notas y qué impide crear otra. */
  async overview(document_id: number) {
    const platform = await this.platformOrgService.requirePlatformContext();
    const client = this.prisma.withoutScope();
    const state = await this.load(client, document_id, platform);
    const { doc, notes, accepted, open } = state;
    const remaining = remainingOf(
      doc,
      accepted.map((note) => note.snapshot),
    );
    const entries = notes.length
      ? await client.accounting_entries.findMany({
          where: {
            organization_id: platform.organization_id,
            source_type: SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
            source_id: { in: notes.map((note) => note.id) },
          },
          select: { id: true, source_id: true, entry_date: true },
        })
      : [];
    return {
      version: this.version(state),
      is_test: state.is_test,
      document_number: state.original?.document_number ?? null,
      open_note_id: open?.id ?? null,
      blocked_reason: await this.blockedReason(client, state, platform),
      remaining: {
        ...remaining.amounts,
        lines: remaining.lines.map((line) => ({
          index: line.index,
          description: line.description,
          amount: line.original_base.toFixed(2),
          remaining: line.base.toFixed(2),
        })),
      },
      notes: await Promise.all(
        notes.map(async (note) => ({
          ...this.present(
            note,
            entries.find((entry) => entry.source_id === note.id) ?? null,
          ),
          /** Su mes ya se declaró sin ella: no resta en ninguna declaración. */
          missed_declarations:
            !state.is_test && ['accepted', 'uncertain'].includes(note.outcome)
              ? await findClosedDeclarationsMissingAdjustment(client, note)
              : [],
        })),
      ),
    };
  }

  /** Qué cambia si se envía. No guarda ni envía nada. */
  async preview(document_id: number, dto: PreviewVendorSupportAdjustmentDto) {
    const platform = await this.platformOrgService.requirePlatformContext();
    const client = this.prisma.withoutScope();
    const state = await this.load(client, document_id, platform);
    const blocked = await this.blockedReason(client, state, platform);
    if (blocked) throw conflict(blocked);

    const { doc, accepted } = state;
    const draft = this.draft(state, dto);
    const approval = await this.approvalEntry(client, doc);
    const paid = doc.status === 'paid';
    return {
      version: this.version(state),
      ...this.amounts(draft),
      withholdings: this.withholdings(draft),
      remaining: remainingOf(doc, [
        ...accepted.map((note) => note.snapshot),
        draft,
      ]).amounts,
      /** Ya se le pagó: el proveedor debe devolver este valor. */
      refund_due: paid && !state.is_test ? draft.net_amount : null,
      accounting: supportAdjustmentLines(
        approval?.lines ?? [],
        this.accountingAmounts(draft),
      ).map(({ role, line, debit, credit }) => ({
        account:
          role === 'counterpart' && paid
            ? 'Por cobrar al proveedor'
            : `${line.account.code} ${line.account.name}`,
        debit: debit.toFixed(2),
        credit: credit.toFixed(2),
      })),
      closed_declarations: await findClosedDeclarationsOfSupportDocument(
        client,
        doc,
        approval?.id ?? null,
      ),
    };
  }

  /** Crea la nota, o corrige la rechazada con su mismo número, y la envía. */
  async send(
    document_id: number,
    dto: SendVendorSupportAdjustmentDto,
    user_id: number | null,
  ) {
    const platform = await this.platformOrgService.requirePlatformContext();
    let number = '';
    const claimed = await this.prisma
      .withoutScope()
      .$transaction(async (tx) => {
        await this.lock(tx, document_id);
        const state = await this.load(tx, document_id, platform);
        const blocked = await this.blockedReason(tx, state, platform);
        if (blocked) throw conflict(blocked);
        if (dto.version !== this.version(state)) {
          throw conflict(
            'Este documento soporte cambió mientras lo revisabas. Revisa los valores y confirma otra vez.',
          );
        }
        const { doc, original, open, config } = state;
        const draft = this.draft(state, dto);
        const now = new Date();
        number =
          open?.row.document_number ?? (await this.allocateNumber(tx, platform));
        const snapshot: AdjustmentSnapshot = {
          kind: 'vendor_support_adjustment',
          ...draft,
          issue_date: localDateString(now, PLATFORM_TIMEZONE),
          provider_data: buildAdjustmentProviderData(
            this.fiscalService.buildProviderData(
              doc,
              original!.document_number,
            ),
            draft,
            {
              number,
              issue_date: localDateString(now, PLATFORM_TIMEZONE),
              issue_time: localTimeString(now, PLATFORM_TIMEZONE),
              original_number: original!.document_number,
              original_cuds: original!.cuds!,
            },
          ),
        };
        const metadata = snapshot as unknown as Prisma.InputJsonValue;
        const content_hash = this.hash(snapshot);
        const sent = {
          request_hash: this.hash(snapshot.provider_data),
          transmission_status: 'submitted' as const,
          dian_status: 'pending' as const,
          accounting_status: 'blocked' as const,
          dian_configuration_id: config!.id,
          provider_response: { environment: config!.environment },
          sent_at: now,
        };
        if (open) {
          await tx.fiscal_evidences.update({
            where: { id: open.evidence_id },
            data: { metadata, content_hash },
          });
          return tx.fiscal_transmissions.update({
            where: { id: open.id },
            data: {
              ...sent,
              retry_count: { increment: 1 },
              last_retry_at: now,
              error_code: null,
              error_message: null,
              rejected_at: null,
              // Los del intento rechazado no son los de este envío.
              cuds: null,
              tracking_id: null,
              qr_code: null,
              xml_document: null,
              updated_at: now,
            },
          });
        }
        const owner = {
          organization_id: platform.organization_id,
          store_id: null,
          accounting_entity_id: platform.accounting_entity_id,
          created_by_user_id: user_id,
        };
        const created = await tx.fiscal_transmissions.create({
          data: {
            ...sent,
            ...owner,
            document_type: DOCUMENT_TYPE,
            source_type: ADJUSTMENT_SOURCE_TYPE,
            source_id: doc.id,
            related_transmission_id: original!.id,
            document_number: number,
            idempotency_key: `${ADJUSTMENT_SOURCE_TYPE}:${doc.id}:${state.notes.length + 1}`,
          },
        });
        await tx.fiscal_evidences.create({
          data: {
            ...owner,
            fiscal_transmission_id: created.id,
            evidence_type: 'manual_support',
            content_hash,
            metadata,
          },
        });
        return created;
      })
      .catch((error) => {
        // Con el documento bloqueado, lo único que puede repetirse es el número.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          throw conflict(
            `El número ${number} ya se usó en otra nota de ajuste. Revisa la serie en «Resoluciones».`,
          );
        }
        throw error;
      });
    return this.deliver(document_id, claimed, false, user_id);
  }

  /**
   * Confirma una nota de la que la DIAN no dio respuesta clara: primero consulta
   * y, solo si no la tiene, reenvía exactamente lo mismo.
   */
  async confirm(document_id: number, note_id: number, user_id: number | null) {
    const platform = await this.platformOrgService.requirePlatformContext();
    const claimed = await this.prisma
      .withoutScope()
      .$transaction(async (tx) => {
        await this.lock(tx, document_id);
        const state = await this.load(tx, document_id, platform);
        const note = this.note(state.notes, note_id);
        if (note.outcome === 'in_progress') {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_SEND_IN_PROGRESS,
            'Esta nota de ajuste ya se está enviando a la DIAN.',
          );
        }
        if (note.outcome !== 'uncertain') {
          throw conflict('Esta nota de ajuste ya tiene respuesta de la DIAN.');
        }
        const problem = this.configProblem(state);
        if (problem) throw conflict(problem);
        await tx.fiscal_transmissions.update({
          where: { id: note.id },
          data: {
            transmission_status: 'submitted',
            dian_status: 'pending',
            retry_count: { increment: 1 },
            last_retry_at: new Date(),
            sent_at: new Date(),
            updated_at: new Date(),
          },
        });
        return note.row;
      });
    return this.deliver(document_id, claimed, true, user_id);
  }

  /**
   * Cierra una nota que la DIAN no tiene cuando no se va a corregir: si no,
   * frenaría el cierre del mes. Su número no se reutiliza y el documento sigue
   * igual.
   */
  async discard(document_id: number, note_id: number) {
    const platform = await this.platformOrgService.requirePlatformContext();
    await this.prisma.withoutScope().$transaction(async (tx) => {
      await this.lock(tx, document_id);
      const note = this.note(
        await loadAdjustments(tx, platform.organization_id, [document_id]),
        note_id,
      );
      if (note.outcome === 'cancelled') return;
      if (note.outcome !== 'rejected' && note.outcome !== 'failed') {
        throw conflict(
          'Solo se puede descartar una nota de ajuste que la DIAN rechazó o que no se envió.',
        );
      }
      await tx.fiscal_transmissions.update({
        where: { id: note.id },
        data: {
          transmission_status: 'cancelled',
          dian_status: 'not_applicable',
          updated_at: new Date(),
        },
      });
    });
    return this.overview(document_id);
  }

  /** Termina una nota aceptada cuyo asiento no alcanzó a registrarse. */
  async postEntry(document_id: number, note_id: number, user_id: number | null) {
    const { organization_id } =
      await this.platformOrgService.requirePlatformContext();
    const client = this.prisma.withoutScope();
    const note = this.note(
      await loadAdjustments(client, organization_id, [document_id]),
      note_id,
    );
    if (!isAcceptedAdjustment(note)) {
      throw conflict('La DIAN todavía no ha aceptado esta nota de ajuste.');
    }
    // Una reserva sobre `updated_at`: dos clics no crean dos asientos.
    const claimed = await client.fiscal_transmissions.updateMany({
      where: {
        id: note.id,
        updated_at: { lt: new Date(Date.now() - POSTING_STALE_MS) },
      },
      data: { updated_at: new Date() },
    });
    if (claimed.count === 1) {
      await this.settle(document_id, organization_id, user_id);
      if (!(await this.entryOf(organization_id, note.id))) {
        throw conflict(
          'No se pudo registrar en la contabilidad. Revisa que la contabilidad de Vendix esté activa y que el período actual esté abierto.',
        );
      }
    }
    return this.overview(document_id);
  }

  private async deliver(
    document_id: number,
    transmission: Prisma.fiscal_transmissionsGetPayload<object>,
    was_uncertain: boolean,
    user_id: number | null,
  ) {
    const [note] = (
      await loadAdjustments(
        this.prisma.withoutScope(),
        transmission.organization_id,
        [document_id],
      )
    ).filter((own) => own.id === transmission.id);
    await this.fiscalService.deliver(transmission, was_uncertain, () =>
      this.dianProvider.sendSupportAdjustmentNote(note.snapshot.provider_data),
    );
    // La respuesta de la DIAN ya quedó guardada: esto se puede repetir.
    try {
      await this.settle(document_id, transmission.organization_id, user_id);
    } catch (error) {
      this.logger.error(
        `Support adjustment transmission=${transmission.id} was not applied: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return this.overview(document_id);
  }

  /** Aplica al documento las notas aceptadas y registra los asientos que falten. */
  private async settle(
    document_id: number,
    organization_id: number,
    user_id: number | null,
  ): Promise<void> {
    const accepted = await this.prisma
      .withoutScope()
      .$transaction(async (tx) => {
        await this.lock(tx, document_id);
        const doc = await tx.vendor_support_documents.findFirst({
          where: { id: document_id, organization_id },
        });
        if (!doc) return [];
        await applyAcceptedAdjustments(tx, doc);
        return (await loadAdjustments(tx, organization_id, [doc.id])).filter(
          isAcceptedAdjustment,
        );
      });
    for (const note of accepted) {
      if (await this.entryOf(organization_id, note.id)) continue;
      await this.eventEmitter.emitAsync(SUPPORT_ADJUSTMENT_ENTRY_SOURCE, {
        ...this.accountingAmounts(note.snapshot),
        adjustment_id: note.id,
        document_id,
        organization_id,
        note_number: note.row.document_number,
        issue_date: note.snapshot.issue_date,
        paid: note.snapshot.applied?.paid ?? false,
        user_id: user_id ?? undefined,
      });
    }
  }

  private entryOf(organization_id: number, note_id: number) {
    return this.prisma.withoutScope().accounting_entries.findFirst({
      where: {
        organization_id,
        source_type: SUPPORT_ADJUSTMENT_ENTRY_SOURCE,
        source_id: note_id,
      },
      select: { id: true },
    });
  }

  /** El envío del documento toma el mismo candado: nunca se cruzan. */
  private async lock(tx: Prisma.TransactionClient, document_id: number) {
    await tx.$executeRaw`SELECT id FROM vendor_support_documents WHERE id = ${document_id} FOR UPDATE`;
  }

  private async load(client: Client, document_id: number, platform: Platform) {
    const { organization_id } = platform;
    const doc = await client.vendor_support_documents.findFirst({
      where: { id: document_id, organization_id },
    });
    if (!doc) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró el documento soporte.',
      );
    }
    const original = await client.fiscal_transmissions.findFirst({
      where: {
        organization_id,
        source_type: 'vendor_support_document',
        source_id: document_id,
      },
      orderBy: { created_at: 'desc' },
    });
    const is_test =
      vendorSupportTransmissionOutcome(original) === 'accepted_test';
    const notes = await loadAdjustments(client, organization_id, [document_id]);
    const settings = await this.fiscalService.getSettings();
    const config =
      settings.is_enabled && settings.dian_configuration_id
        ? await this.fiscalService.getActiveConfig(settings)
        : null;
    return {
      doc,
      original,
      is_test,
      config,
      notes,
      accepted: notes.filter(
        (note) => note.outcome === (is_test ? 'accepted_test' : 'accepted'),
      ),
      open:
        notes.find(
          (note) =>
            !['accepted', 'accepted_test', 'cancelled'].includes(note.outcome),
        ) ?? null,
    };
  }

  /** Por qué no se puede crear o corregir una nota; `null` si se puede. */
  private async blockedReason(
    client: Client,
    state: Awaited<ReturnType<VendorSupportAdjustmentsService['load']>>,
    platform: Platform,
  ): Promise<string | null> {
    const { doc, original, open, accepted } = state;
    if (doc.status === 'void') return 'Este documento soporte ya está anulado.';
    const outcome = vendorSupportTransmissionOutcome(original);
    if (
      (outcome !== 'accepted' && outcome !== 'accepted_test') ||
      !original?.cuds ||
      (doc.status !== 'approved' && doc.status !== 'paid')
    ) {
      return 'La nota de ajuste es para documentos soporte que la DIAN ya aceptó.';
    }
    if (open?.outcome === 'in_progress') {
      return 'Hay una nota de ajuste enviándose a la DIAN. Espera el resultado.';
    }
    if (open?.outcome === 'uncertain') {
      return 'No sabemos si la DIAN recibió la última nota de ajuste. Confírmala antes de hacer otra.';
    }
    if (
      remainingOf(
        doc,
        accepted.map((note) => note.snapshot),
      ).is_zero
    ) {
      return 'A este documento soporte ya no le queda valor por ajustar.';
    }
    if (!state.is_test && !(await this.isPosted(client, doc))) {
      return 'Primero contabiliza este documento soporte: la nota reversa ese asiento.';
    }
    const problem = this.configProblem(state);
    if (problem) return problem;
    if (!open && !(await this.series(client, platform))) {
      return 'Falta la numeración de las notas de ajuste. Crea la serie «Nota de ajuste al documento soporte» en la pestaña «Resoluciones».';
    }
    return null;
  }

  /** La nota va al mismo ambiente donde la DIAN tiene el original. */
  private configProblem({
    config,
    original,
  }: Awaited<
    ReturnType<VendorSupportAdjustmentsService['load']>
  >): string | null {
    if (!config) {
      return 'Activa el envío de documentos soporte en «Configuración de Emisión».';
    }
    const environment = transmissionEnvironment(original) ?? 'production';
    if (config.environment === environment) return null;
    return environment === 'production'
      ? 'Este documento soporte está en producción. Cambia el ambiente a producción para enviar su nota de ajuste.'
      : 'Este documento soporte es una prueba de Sandbox. Cambia el ambiente a pruebas para enviar su nota de ajuste.';
  }

  private series(client: Client, platform: Platform) {
    return findActiveResolution(client, {
      accounting_entity_id: platform.accounting_entity_id,
      document_type: DOCUMENT_TYPE,
      now: new Date(),
    });
  }

  /** Mismo candado y mismo suelo de rango que las demás series de notas. */
  private async allocateNumber(
    tx: Prisma.TransactionClient,
    platform: Platform,
  ): Promise<string> {
    const key = `invoice_resolution:${platform.accounting_entity_id}:${DOCUMENT_TYPE}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    // Se relee con el candado puesto: otra nota pudo tomar el número.
    const series = await this.series(tx, platform);
    const next = Math.max(series.current_number + 1, series.range_from);
    if (next > series.range_to) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_RESOLUTION_EXHAUSTED,
        'La serie de notas de ajuste ya no tiene números disponibles. Crea otra en «Resoluciones».',
      );
    }
    await tx.invoice_resolutions.update({
      where: { id: series.id },
      data: { current_number: next },
    });
    return `${series.prefix}${next}`;
  }

  private draft(
    state: Awaited<ReturnType<VendorSupportAdjustmentsService['load']>>,
    dto: PreviewVendorSupportAdjustmentDto,
  ): AdjustmentDraft {
    const { doc, original, accepted } = state;
    // La tarifa que ya se declaró en el original, también en los anteriores.
    const [tax] = this.fiscalService.buildProviderData(
      doc,
      original!.document_number,
    ).taxes;
    return buildAdjustmentDraft(
      doc,
      accepted.map((note) => note.snapshot),
      dto,
      tax?.tax_rate ?? 0,
    );
  }

  /** Si algo de esto cambia, lo que la persona revisó ya no es lo que se envía. */
  private version({
    doc,
    accepted,
    open,
  }: Awaited<ReturnType<VendorSupportAdjustmentsService['load']>>): string {
    return [
      doc.status,
      accepted.length,
      open?.id ?? 0,
      open?.row.retry_count ?? 0,
    ].join(':');
  }

  private async isPosted(
    client: Client,
    doc: { id: number; organization_id: number; status: string; total: Prisma.Decimal },
  ): Promise<boolean> {
    const steps: SupportDocumentStep[] =
      doc.status === 'paid' ? ['approved', 'paid'] : ['approved'];
    for (const step of steps) {
      if (!(await this.entry(client, doc, step))) return false;
    }
    return true;
  }

  private async entry(
    client: Client,
    doc: { id: number; organization_id: number; total: Prisma.Decimal },
    step: SupportDocumentStep,
  ) {
    for (const origin of supportDocumentEntryFilters(doc, step)) {
      const entry = await client.accounting_entries.findFirst({
        where: {
          organization_id: doc.organization_id,
          status: { not: 'voided' },
          ...origin,
        },
        select: { id: true },
      });
      if (entry) return entry;
    }
    return null;
  }

  private async approvalEntry(
    client: Client,
    doc: { id: number; organization_id: number; total: Prisma.Decimal },
  ) {
    const entry = await this.entry(client, doc, 'approved');
    if (!entry) return null;
    const lines = await client.accounting_entry_lines.findMany({
      where: { entry_id: entry.id },
      select: {
        description: true,
        debit_amount: true,
        credit_amount: true,
        account: { select: { code: true, name: true } },
      },
      orderBy: { id: 'asc' },
    });
    return { id: entry.id, lines };
  }

  private note(notes: AdjustmentRecord[], note_id: number): AdjustmentRecord {
    const note = notes.find((own) => own.id === note_id);
    if (!note) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró la nota de ajuste.',
      );
    }
    return note;
  }

  private accountingAmounts(draft: AdjustmentDraft): SupportAdjustmentAmounts {
    return {
      subtotal: Number(draft.subtotal),
      tax_amount: Number(draft.tax_amount),
      withholdings: draft.withholdings.map((line) => line.amount),
    };
  }

  private amounts(draft: AdjustmentDraft) {
    const { subtotal, tax_amount, total, withholding_amount, net_amount } =
      draft;
    return { subtotal, tax_amount, total, withholding_amount, net_amount };
  }

  private withholdings(draft: AdjustmentDraft) {
    return documentWithholdings(draft)
      .filter((line) => line.amount > 0)
      .map((line) => ({
        name: line.name ?? line.concept_code,
        amount: line.amount.toFixed(2),
      }));
  }

  private present(
    note: AdjustmentRecord,
    entry: { id: number; entry_date: Date } | null,
  ) {
    const { row, snapshot, outcome } = note;
    const stale =
      Date.now() - (row.updated_at?.getTime() ?? 0) >= POSTING_STALE_MS;
    const entry_missing = outcome === 'accepted' && !entry;
    const entry_date = entry?.entry_date.toISOString().slice(0, 10) ?? null;
    return {
      id: note.id,
      document_number: row.document_number,
      outcome,
      error_message: row.error_message,
      cuds: row.cuds,
      accepted_at: row.accepted_at,
      type: snapshot.type,
      concept_code: snapshot.concept_code,
      reason: snapshot.reason,
      issue_date: snapshot.issue_date,
      lines: snapshot.lines.map(({ index, base }) => ({ index, amount: base })),
      ...this.amounts(snapshot),
      withholdings: this.withholdings(snapshot),
      refund_due: snapshot.applied?.paid ? snapshot.net_amount : null,
      entry_missing,
      can_post_entry: entry_missing && stale,
      /** Su mes ya estaba cerrado: el asiento quedó en otro. */
      moved_entry_date:
        entry_date?.slice(0, 7) === snapshot.issue_date.slice(0, 7)
          ? null
          : entry_date,
    };
  }

  private hash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }
}
