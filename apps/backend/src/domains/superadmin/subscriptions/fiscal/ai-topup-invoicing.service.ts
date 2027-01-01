import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Prisma, ai_topup_invoices } from '@prisma/client';

import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PLATFORM_TIMEZONE } from '@common/constants/platform-fiscal.constants';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { localDateString } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { DIAN_CREDIT_NOTE_CONCEPTS } from '../../../store/invoicing/providers/dian-direct/constants/dian-note-concepts';
import {
  AI_TOPUP_INVOICE_DUE_EVENT,
  AI_TOPUP_INVOICING_SETTINGS_KEY,
  AI_TOPUP_REWARD_METHOD,
  AI_TOPUP_VAT_TREATMENTS,
  AiTopupVatTreatment,
} from '../../../store/subscriptions/config/ai-topup.config';
import { AiTopupInvoiceQueueService } from '../../../store/subscriptions/services/ai-topup-invoice-queue.service';
import { SubscriptionBillingProfileService } from '../../../store/subscriptions/services/subscription-billing-profile.service';
import { ACQUIRER_DATA_LABELS } from '../../../store/subscriptions/types/acquirer-fiscal-data';
import {
  SUBSCRIPTION_VAT_EXCLUSION_NOTE,
  resolveSubscriptionPaymentMeans,
} from '../../../store/subscriptions/types/subscription-invoice-fiscal.contract';
import { isInconclusiveDianResponse } from '../../invoicing/vendor-support-documents/vendor-support-transmission-state';
import type { CreatePlatformInvoiceDto } from './dto/subscription-fiscal.dto';
import { PlatformCreditNotesService } from './platform-credit-notes.service';
import { PlatformDeliveryService } from './platform-delivery.service';
import {
  PlatformInvoicePaymentsService,
  centsToString,
  toCents,
} from './platform-invoice-payments.service';
import { PlatformInvoicePdfService } from './platform-invoice-pdf.service';
import { SubscriptionFiscalService } from './subscription-fiscal.service';

const BATCH = 20;
/** Longer than a DIAN round trip: nobody else takes the row meanwhile. */
const LEASE_MS = 10 * 60 * 1000;
const FIRST_RETRY_MS = 5 * 60 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
/** From this failure on, a person is told; the retries go on. */
const ALERT_AT_ATTEMPT = 5;
/** Booking the payment and the email are given up after this many tries. */
const FOLLOW_UP_ATTEMPTS = 5;
/** States with work left to do. */
const WORKABLE = ['pending', 'issued', 'credit_pending'];
/** Actor of what the system does by itself. */
const SYSTEM_ACTOR = 0;

/** Without the signed XML, which weighs hundreds of KB. */
const TRANSMISSION_SELECT = {
  id: true,
  organization_id: true,
  document_number: true,
  idempotency_key: true,
  transmission_status: true,
  dian_status: true,
  provider_response: true,
  error_message: true,
} satisfies Prisma.fiscal_transmissionsSelect;
type Transmission = Prisma.fiscal_transmissionsGetPayload<{ select: typeof TRANSMISSION_SELECT }>;

/** `uncertain`: the DIAN may have it, so only the same number can be resent. */
type Verdict = 'accepted' | 'rejected' | 'uncertain';

/** Nothing to retry until a person looks at it. */
class NeedsAttention extends Error {}

export type AiTopupInvoiceListView = 'undecided' | 'attention' | 'all';

const TOPUP_SELECT = {
  id: true,
  amount: true,
  reference: true,
  state: true,
  purchased_at: true,
  metadata: true,
  store: { select: { id: true, name: true, organization_id: true } },
} satisfies Prisma.store_ai_topupsSelect;
type Topup = Prisma.store_ai_topupsGetPayload<{ select: typeof TOPUP_SELECT }>;

/**
 * QUI-1502 — issues the electronic invoice of each AI top-up and, if the
 * payment is returned, its credit note.
 *
 *  - One top-up, one invoice: the row is unique, a lease keeps two runs apart
 *    and the document carries the key `ai_topup:<id>`, unique at the platform.
 *  - A DIAN failure never touches the top-up. The same number is resent, each
 *    time later, until the DIAN answers. Only a real rejection stops it.
 *  - Nothing is sent unless the platform invoices in production: development
 *    and tests never reach the DIAN. The switch holds back new invoices; what
 *    already took a number is still confirmed, booked, emailed and credited.
 */
@Injectable()
export class AiTopupInvoicingService {
  private readonly logger = new Logger(AiTopupInvoicingService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly queue: AiTopupInvoiceQueueService,
    private readonly billingProfile: SubscriptionBillingProfileService,
    private readonly fiscal: SubscriptionFiscalService,
    private readonly notes: PlatformCreditNotesService,
    private readonly payments: PlatformInvoicePaymentsService,
    private readonly delivery: PlatformDeliveryService,
    private readonly pdf: PlatformInvoicePdfService,
    private readonly audit: AuditService,
    private readonly alerts: PlatformAlertService,
  ) {}

  // ── Work ──────────────────────────────────────────────────────────

  @OnEvent(AI_TOPUP_INVOICE_DUE_EVENT, { async: true })
  async onDue({ topupId }: { topupId: number }): Promise<void> {
    try {
      const row = await this.prisma.ai_topup_invoices.findUnique({
        where: { topup_id: topupId },
      });
      if (row) await this.process(row.id);
    } catch (error) {
      // The cron takes it from here.
      this.logger.error(`AI_TOPUP_INVOICE topupId=${topupId}: ${this.messageOf(error)}`);
    }
  }

  /** Cron entry point. Returns how many rows it worked on. */
  async processDue(now: Date = new Date()): Promise<number> {
    const held = await this.heldBack();
    if (!held) return 0;
    const due = await this.prisma.ai_topup_invoices.findMany({
      where: this.claimable(now, held),
      orderBy: { next_attempt_at: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    let worked = 0;
    for (const { id } of due) {
      if (await this.process(id)) worked += 1;
    }
    return worked;
  }

  /**
   * Rows that wait for the switch: the ones without a document yet. Once there
   * is one, the DIAN may have it, so it is finished with the switch off too.
   * `null`: Vendix is not invoicing in production and nothing moves.
   */
  private async heldBack(): Promise<number[] | null> {
    if (!(await this.billingProfile.platformInvoicingLive())) return null;
    if ((await this.queue.getSettings()).enabled) return [];
    const pending = await this.prisma.ai_topup_invoices.findMany({ where: { state: 'pending' } });
    const documents = await this.invoicesOf(pending);
    return pending.filter((row) => !documents.has(row.id)).map((row) => row.id);
  }

  private claimable(now: Date, held: number[]): Prisma.ai_topup_invoicesWhereInput {
    return {
      id: { notIn: held },
      state: { in: WORKABLE },
      next_attempt_at: { lte: now },
      OR: [{ locked_until: null }, { locked_until: { lt: now } }],
    };
  }

  async process(id: number): Promise<boolean> {
    const held = await this.heldBack();
    if (!held || held.includes(id)) return false;
    const now = new Date();
    const claimed = await this.prisma.ai_topup_invoices.updateMany({
      where: { ...this.claimable(now, held), id },
      data: {
        locked_until: new Date(now.getTime() + LEASE_MS),
        attempts: { increment: 1 },
        updated_at: now,
      },
    });
    if (claimed.count === 0) return false;
    const row = await this.prisma.ai_topup_invoices.findUniqueOrThrow({ where: { id } });
    const topup = await this.prisma.store_ai_topups.findUniqueOrThrow({
      where: { id: row.topup_id },
      select: TOPUP_SELECT,
    });

    try {
      if (row.state === 'pending') await this.issue(row, topup);
      else if (row.state === 'issued') await this.followUp(row, topup);
      else await this.credit(row, topup);
    } catch (error) {
      await this.failed(row, topup, error);
    } finally {
      await this.prisma.ai_topup_invoices.update({
        where: { id },
        data: { locked_until: null },
      });
    }
    // Returned while it was being issued: the note does not wait for the cron.
    const after = await this.prisma.ai_topup_invoices.findUniqueOrThrow({ where: { id } });
    if (row.state !== after.state && after.next_attempt_at && after.next_attempt_at <= new Date()) {
      await this.process(id);
    }
    return true;
  }

  private async issue(row: ai_topup_invoices, topup: Topup): Promise<void> {
    const invoice = (await this.findInvoice(row)) ?? (await this.createInvoice(row, topup));
    await this.settleInvoice(row, invoice);
    await this.move(row, 'issued', new Date());
  }

  /** Books the payment and emails the invoice, once each. */
  private async followUp(row: ai_topup_invoices, topup: Topup): Promise<void> {
    const invoice = await this.findInvoice(row);
    if (!invoice) throw new Error('No se encontró la factura emitida.');
    // Neither waits for the other: a failed entry must not hold the email back.
    const failures: unknown[] = [];
    for (const step of [this.registerPayment, this.deliver]) {
      await step.call(this, row, topup, invoice).catch((error) => failures.push(error));
    }
    if (failures.length > 0) throw failures[0];
    await this.move(row, 'issued', null);
  }

  private async deliver(
    row: ai_topup_invoices,
    topup: Topup,
    invoice: Transmission,
  ): Promise<void> {
    if (row.delivered_at) return;
    const org = await this.prisma.organizations.findUnique({
      where: { id: topup.store.organization_id },
      select: { email: true },
    });
    await this.delivery.deliverInvoice(invoice.id, org?.email, SYSTEM_ACTOR);
    await this.save(row.id, { delivered_at: new Date() });
  }

  private async credit(row: ai_topup_invoices, topup: Topup): Promise<void> {
    let invoice = await this.findInvoice(row);
    if (invoice && this.verdict(invoice) === 'uncertain') {
      // The DIAN may have it: it has to be settled before it can be undone.
      invoice = await this.resendInvoice(invoice);
      if (this.verdict(invoice) === 'uncertain') throw new Error(this.reasonOf(invoice));
    }
    if (!invoice || (await this.retire(invoice))) {
      await this.move(row, 'cancelled', null);
      return;
    }
    // Resent by someone else this very moment: its answer decides.
    if (this.verdict(invoice) === 'rejected') throw new Error(this.reasonOf(invoice));
    await this.save(row.id, { transmission_id: invoice.id });
    // The money is already back with the store, whatever the DIAN says of the
    // note; and the note does not wait for the entries of that money.
    const unbooked = await this.bookReturn(row, topup, invoice).then(
      () => null,
      (error: unknown) => {
        this.logger.warn(
          `AI_TOPUP_RETURN_UNBOOKED topupId=${topup.id}: ${this.messageOf(error)}`,
        );
        return { error };
      },
    );

    const noteId = await this.creditNote(topup, invoice);
    await this.save(row.id, { credit_note_id: noteId });
    const note = await this.loadTransmission(noteId);
    const verdict = this.verdict(note);
    if (verdict === 'rejected') throw new NeedsAttention(this.reasonOf(note));
    if (verdict === 'uncertain') throw new Error(this.reasonOf(note));
    // A note started by hand may be for a part only.
    const { credit_balance } = await this.notes.getNotesOverview(invoice.id);
    if (toCents(credit_balance) > 0) throw this.partlyCredited(invoice);
    if (unbooked) throw unbooked.error;
    await this.move(row, 'credited', null);
  }

  /** The payment that came in and its way back out. */
  private async bookReturn(
    row: ai_topup_invoices,
    topup: Topup,
    invoice: Transmission,
  ): Promise<void> {
    await this.registerPayment(row, topup, invoice);
    await this.inPlatform(invoice, () =>
      this.payments.registerRefund(invoice.id, this.returnedOn(topup), null),
    );
  }

  private partlyCredited(invoice: Transmission): NeedsAttention {
    return new NeedsAttention(
      `La factura ${invoice.document_number} ya tiene una nota crédito parcial. Acredita el resto desde Facturación.`,
    );
  }

  // ── Documents ─────────────────────────────────────────────────────

  private keyOf(row: ai_topup_invoices): string {
    const suffix = row.emission > 1 ? `:${row.emission}` : '';
    return `ai_topup:${row.topup_id}${suffix}`;
  }

  /** By its key and not by the saved id: that one may not have been written. */
  private findInvoice(row: ai_topup_invoices): Promise<Transmission | null> {
    return this.prisma.fiscal_transmissions.findFirst({
      where: {
        source_type: 'platform_invoice',
        document_type: 'sales_invoice',
        idempotency_key: this.keyOf(row),
      },
      select: TRANSMISSION_SELECT,
    });
  }

  /** The same for several rows, by the id of the row. */
  private async invoicesOf(rows: ai_topup_invoices[]): Promise<Map<number, Transmission>> {
    if (rows.length === 0) return new Map();
    const found = await this.prisma.fiscal_transmissions.findMany({
      where: {
        source_type: 'platform_invoice',
        document_type: 'sales_invoice',
        idempotency_key: { in: rows.map((row) => this.keyOf(row)) },
      },
      select: TRANSMISSION_SELECT,
    });
    const byKey = new Map(found.map((t) => [t.idempotency_key, t] as const));
    return new Map(
      rows.flatMap((row) => {
        const invoice = byKey.get(this.keyOf(row));
        return invoice ? [[row.id, invoice] as const] : [];
      }),
    );
  }

  /** Whether what is left to do is to issue a new invoice, or a new number. */
  private isNewInvoice(state: string | undefined, found: Transmission | null): boolean {
    if (state === 'attention') return !found || this.verdict(found) === 'rejected';
    return state === 'pending' && !found;
  }

  private loadTransmission(id: number): Promise<Transmission> {
    return this.prisma.fiscal_transmissions.findUniqueOrThrow({
      where: { id },
      select: TRANSMISSION_SELECT,
    });
  }

  private async createInvoice(row: ai_topup_invoices, topup: Topup): Promise<Transmission> {
    const { customer, missing } = await this.fiscal.organizationAsCustomer(
      topup.store.organization_id,
    );
    if (!customer) {
      const names = missing.map((m) => ACQUIRER_DATA_LABELS[m] ?? m).join(', ');
      throw new Error(`Faltan datos de facturación de la tienda: ${names}.`);
    }
    const vat = AI_TOPUP_VAT_TREATMENTS.find((v) => v === row.vat);
    if (!vat) throw new Error('Falta escoger el IVA de las recargas.');
    if (!(await this.canCharge(vat))) {
      throw new Error(
        'Vendix ya no figura como responsable de IVA, así que esta factura no puede salir con IVA del 19 %. Cambia el IVA de las recargas y pulsa «Reintentar».',
      );
    }
    try {
      await this.fiscal.createPlatformInvoice(this.invoiceOf(topup, customer, vat), {
        idempotencyKey: this.keyOf(row),
        // Software sold as a service: same income account as the plans.
        revenueMappingKey: 'saas_revenue.revenue',
      });
    } catch (error) {
      // With a number already taken, what counts is what the DIAN may have.
      const started = await this.findInvoice(row);
      if (started) return started;
      throw error;
    }
    const created = await this.findInvoice(row);
    if (!created) throw new Error('No se encontró la factura recién creada.');
    return created;
  }

  private async canCharge(vat: string): Promise<boolean> {
    return vat !== 'included_19' || (await this.fiscal.platformIsVatResponsible());
  }

  private invoiceOf(
    topup: Topup,
    customer: CreatePlatformInvoiceDto['customer'],
    vat: AiTopupVatTreatment,
  ): CreatePlatformInvoiceDto {
    const trace = `Recarga de IA. Referencia de pago ${topup.reference}.`;
    return {
      customer,
      items: [
        {
          description: 'Recarga de tokens de inteligencia artificial de Vendix',
          quantity: 1,
          // The published price is the total: the rail takes the VAT out of it.
          unit_price: Number(topup.amount),
          taxes:
            vat === 'included_19' ? [{ tax_type: 'IVA', rate: 0.19, is_inclusive: true }] : [],
        },
      ],
      payment_form: '1',
      payment_means_code: resolveSubscriptionPaymentMeans('wompi'),
      notes: vat === 'excluded' ? `${trace} ${SUBSCRIPTION_VAT_EXCLUSION_NOTE}` : trace,
    };
  }

  private verdict(t: Transmission): Verdict {
    if (t.transmission_status === 'accepted') return 'accepted';
    if (t.transmission_status === 'cancelled') return 'rejected';
    // `provider_response` holds the `provider_data` of the DIAN's answer.
    return t.transmission_status === 'rejected' &&
      !isInconclusiveDianResponse(t.provider_response)
      ? 'rejected'
      : 'uncertain';
  }

  /**
   * Gives up a rejected number, so that nobody can resend it from Facturación
   * once another one replaces it. False when it is not rejected (any more).
   */
  private async retire(invoice: Transmission): Promise<boolean> {
    if (this.verdict(invoice) !== 'rejected') return false;
    if (invoice.transmission_status === 'cancelled') return true;
    const { count } = await this.prisma.fiscal_transmissions.updateMany({
      where: { id: invoice.id, transmission_status: 'rejected' },
      data: { transmission_status: 'cancelled', updated_at: new Date() },
    });
    return count === 1;
  }

  /** Ends with an accepted invoice, or throws what is left to do. */
  private async settleInvoice(row: ai_topup_invoices, found: Transmission): Promise<void> {
    await this.save(row.id, { transmission_id: found.id });
    // The first send already happened in this same run.
    const isNew = row.transmission_id !== found.id;
    const invoice =
      !isNew && this.verdict(found) === 'uncertain' ? await this.resendInvoice(found) : found;
    const verdict = this.verdict(invoice);
    if (verdict === 'rejected') throw new NeedsAttention(this.reasonOf(invoice));
    if (verdict === 'uncertain') throw new Error(this.reasonOf(invoice));
  }

  private async resendInvoice(invoice: Transmission): Promise<Transmission> {
    try {
      await this.fiscal.resendPlatformTransmission(invoice.id);
    } catch (error) {
      this.logger.warn(
        `AI_TOPUP_INVOICE_RESEND transmission=${invoice.id}: ${this.messageOf(error)}`,
      );
    }
    return this.loadTransmission(invoice.id);
  }

  /** The note that leaves the invoice at zero: the one started, or a new one. */
  private async creditNote(topup: Topup, invoice: Transmission): Promise<number> {
    const existing = await this.prisma.fiscal_transmissions.findMany({
      where: { related_transmission_id: invoice.id, document_type: 'credit_note' },
      orderBy: { id: 'desc' },
      select: { id: true, dian_status: true },
    });
    const { credit_balance } = await this.notes.getNotesOverview(invoice.id);
    const balance = Number(credit_balance);
    // Rejected notes give their value back to the balance; the others keep it.
    const unfinished =
      existing.find((n) => !['accepted', 'rejected'].includes(n.dian_status)) ??
      (balance > 0 ? existing.find((n) => n.dian_status === 'rejected') : undefined);
    if (unfinished) {
      await this.fiscal.resendPlatformNote(unfinished.id).catch((error) => {
        this.logger.warn(`AI_TOPUP_NOTE_RESEND note=${unfinished.id}: ${this.messageOf(error)}`);
      });
      return unfinished.id;
    }
    const accepted = existing.find((n) => n.dian_status === 'accepted');
    if (balance === 0 && accepted) return accepted.id;
    if (accepted) throw this.partlyCredited(invoice);
    const note = await this.notes.createCreditNote(
      {
        related_invoice_id: invoice.id,
        note_concept_code: DIAN_CREDIT_NOTE_CONCEPTS.INVOICE_VOID,
        reason: 'Devolución del pago de la recarga de IA',
        request_key: `ai_topup:${topup.id}`,
      },
      SYSTEM_ACTOR,
    );
    return note.transmission_id;
  }

  /** The top-up was paid before being invoiced: without this it looks unpaid. */
  private async registerPayment(
    row: ai_topup_invoices,
    topup: Topup,
    invoice: Transmission,
  ): Promise<void> {
    if (row.payment_registered_at) return;
    // Saved in a run that was cut short before it reached the books.
    await this.inPlatform(invoice, () => this.payments.bookUnbooked(invoice.id));
    const known = await this.payments.listPayments(invoice.id);
    // Someone may have registered it by hand, with another reference or in part.
    const registered = known.reduce((sum, p) => sum + toCents(p.amount), 0);
    const missing = toCents(topup.amount) - registered;
    if (missing > 0) {
      await this.inPlatform(invoice, () =>
        this.payments.registerPayment(
          invoice.id,
          {
            amount: Number(centsToString(missing)),
            paid_at: localDateString(topup.purchased_at ?? new Date(), PLATFORM_TIMEZONE),
            payment_method: 'wompi',
            reference: topup.reference,
            notes: 'Pago por Wompi de una recarga de IA',
          },
          null,
          { bookInOpenMonth: true },
        ),
      );
    }
    await this.save(row.id, { payment_registered_at: new Date() });
  }

  /** Civil day the payment was returned, as `AiTopupService.reverse` noted it. */
  private returnedOn(topup: Topup): string {
    const metadata = topup.metadata as { reversal?: { reversed_at?: string } } | null;
    const at = new Date(metadata?.reversal?.reversed_at ?? NaN);
    return localDateString(Number.isNaN(at.getTime()) ? new Date() : at, PLATFORM_TIMEZONE);
  }

  /**
   * With Vendix as the tenant: this runs inside the request of the store that
   * buys, or of nobody, and accounting looks its accounts up by that context.
   */
  private inPlatform<T>(invoice: Transmission, work: () => Promise<T>): Promise<T> {
    return RequestContextService.runIsolated(
      {
        organization_id: invoice.organization_id,
        store_id: undefined,
        user_id: RequestContextService.getUserId(),
        is_super_admin: true,
        is_owner: false,
        roles: ['super_admin'],
        permissions: [],
        app_type: 'VENDIX_ADMIN',
      },
      work,
    );
  }

  // ── Row ───────────────────────────────────────────────────────────

  private async save(id: number, data: Prisma.ai_topup_invoicesUpdateInput): Promise<void> {
    await this.prisma.ai_topup_invoices.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
    });
  }

  /** Conditional on the state it leaves: a return in the meantime wins. */
  private async move(
    row: ai_topup_invoices,
    state: string,
    next_attempt_at: Date | null,
  ): Promise<void> {
    await this.prisma.ai_topup_invoices.updateMany({
      where: { id: row.id, state: row.state },
      data: { state, next_attempt_at, attempts: 0, last_error: null, updated_at: new Date() },
    });
  }

  private async failed(row: ai_topup_invoices, topup: Topup, error: unknown): Promise<void> {
    const message = this.messageOf(error).slice(0, 500);
    const stopped = error instanceof NeedsAttention;
    const abandoned = row.state === 'issued' && row.attempts >= FOLLOW_UP_ATTEMPTS;
    const wait = Math.min(FIRST_RETRY_MS * 2 ** (row.attempts - 1), MAX_RETRY_MS);
    await this.prisma.ai_topup_invoices.updateMany({
      where: { id: row.id, state: row.state },
      data: {
        ...(stopped && {
          state: row.state === 'credit_pending' ? 'credit_attention' : 'attention',
        }),
        next_attempt_at: stopped || abandoned ? null : new Date(Date.now() + wait),
        last_error: message,
        updated_at: new Date(),
      },
    });
    this.logger.warn(
      `AI_TOPUP_INVOICE_FAILED topupId=${row.topup_id} state=${row.state} attempt=${row.attempts}: ${message}`,
    );
    if (stopped || row.attempts === ALERT_AT_ATTEMPT) this.alert(row, topup, message, stopped);
  }

  private alert(
    row: ai_topup_invoices,
    topup: Topup,
    message: string,
    stopped: boolean,
  ): void {
    const subject =
      row.state === 'credit_pending'
        ? 'La nota crédito'
        : row.state === 'issued'
          ? 'El registro del pago o el envío de la factura'
          : 'La factura';
    this.alerts.capture({
      source: 'fiscal',
      process: 'Factura de recargas de IA',
      errorType: stopped ? 'ai_topup_invoice_rejected' : 'ai_topup_invoice_delayed',
      severity: stopped ? 'critical' : 'warning',
      title: `${subject} de la recarga de IA #${topup.id} ${stopped ? 'necesita revisión' : 'no ha podido salir'}`,
      message,
      details: { 'Recarga (id)': topup.id },
      organizationId: topup.store.organization_id,
      storeId: topup.store.id,
      groupKey: `ai_topup_invoice|${topup.id}|${row.state}`,
    });
  }

  private reasonOf(t: Transmission): string {
    return t.error_message ?? `La DIAN no ha confirmado el documento ${t.document_number}.`;
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  // ── Super admin ───────────────────────────────────────────────────

  async getSwitch() {
    const [settings, live, vat_responsible] = await Promise.all([
      this.queue.getSettings(),
      this.billingProfile.platformInvoicingLive(),
      this.fiscal.platformIsVatResponsible(),
    ]);
    return { ...settings, live, vat_responsible };
  }

  async updateSwitch(
    input: { enabled: boolean; vat?: AiTopupVatTreatment | null },
    userId: number | null,
  ) {
    const before = await this.queue.getSettings();
    const vat = input.vat ?? before.vat;
    if (input.enabled && !vat) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_011,
        'Escoge si las recargas llevan IVA antes de encender la facturación.',
      );
    }
    if (input.enabled && vat && !(await this.canCharge(vat))) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_011,
        'Vendix no figura como responsable de IVA en su identidad fiscal, así que no puede facturar con IVA del 19 %.',
      );
    }
    const value = { enabled: input.enabled, vat };
    await this.prisma.platform_settings.upsert({
      where: { key: AI_TOPUP_INVOICING_SETTINGS_KEY },
      create: { key: AI_TOPUP_INVOICING_SETTINGS_KEY, value },
      update: { value, updated_at: new Date() },
    });
    await this.log(userId, 'platform_settings', undefined, before, value);
    return this.getSwitch();
  }

  async list(view: AiTopupInvoiceListView, page: number, limit: number) {
    // Held back by the switch: nothing moves them until a person acts.
    const held = view === 'attention' ? await this.heldBack() : [];
    const where: Prisma.store_ai_topupsWhereInput =
      view === 'undecided'
        ? { state: 'paid', payment_method: { not: AI_TOPUP_REWARD_METHOD }, invoice: { is: null } }
        : view === 'attention'
          ? {
              invoice: {
                is: {
                  OR: [
                    { state: { in: ['attention', 'credit_attention'] } },
                    // Given up: the invoice is out, its payment or email is not.
                    { state: 'issued', next_attempt_at: null, last_error: { not: null } },
                    // Still retried, but long enough for a person to know.
                    {
                      state: { in: ['pending', 'credit_pending'] },
                      attempts: { gte: ALERT_AT_ATTEMPT },
                    },
                    held ? { id: { in: held } } : { state: { in: ['pending', 'credit_pending'] } },
                  ],
                },
              },
            }
          : { invoice: { isNot: null } };
    const [rows, total] = await Promise.all([
      this.prisma.store_ai_topups.findMany({
        where,
        orderBy: [{ purchased_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: { ...TOPUP_SELECT, invoice: true },
      }),
      this.prisma.store_ai_topups.count({ where }),
    ]);
    const [views, documents] = await Promise.all([
      this.queue.viewsFor(rows.map((r) => r.id)),
      this.invoicesOf(rows.flatMap((r) => (r.invoice ? [r.invoice] : []))),
    ]);
    const items = rows.map((r) => ({
      topup_id: r.id,
      store_name: r.store.name,
      amount: Number(r.amount),
      purchased_at: r.purchased_at,
      state: r.invoice?.state ?? null,
      last_error: r.invoice?.last_error ?? null,
      // Only these need the switch to go on.
      is_new_invoice: this.isNewInvoice(
        r.invoice?.state,
        documents.get(r.invoice?.id ?? 0) ?? null,
      ),
      invoice_number: views.get(r.id)?.number ?? null,
      credit_note_number: views.get(r.id)?.credit_note_number ?? null,
    }));
    return { items, total };
  }

  /** A paid top-up without an invoice: issue it, or leave it without one. */
  async decide(
    topupId: number,
    decision: 'invoice' | 'skip',
    userId: number | null,
  ): Promise<void> {
    if (decision === 'invoice') await this.requireOn();
    const vat = decision === 'invoice' ? (await this.queue.getSettings()).vat : null;
    const now = new Date();
    const state = decision === 'invoice' ? 'pending' : 'skipped';
    const data = {
      state,
      vat,
      next_attempt_at: decision === 'invoice' ? now : null,
      decided_by_user_id: userId,
      decided_at: now,
    };
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Same lock as a return, so it cannot slip in between.
      await tx.$queryRaw`SELECT id FROM store_ai_topups WHERE id = ${topupId} FOR UPDATE`;
      const topup = await tx.store_ai_topups.findUnique({
        where: { id: topupId },
        select: { state: true, payment_method: true, invoice: { select: { state: true } } },
      });
      if (!topup) throw new VendixHttpException(ErrorCodes.AI_TOPUP_002);
      if (topup.payment_method === AI_TOPUP_REWARD_METHOD) {
        throw new VendixHttpException(
          ErrorCodes.AI_TOPUP_012,
          'Esta recarga fue una recompensa: no se cobró y no lleva factura.',
        );
      }
      const undecided = !topup.invoice || topup.invoice.state === 'skipped';
      if (topup.state !== 'paid' || !undecided) {
        throw new VendixHttpException(
          ErrorCodes.AI_TOPUP_012,
          'Esta recarga ya se decidió o su pago fue devuelto. Actualiza la lista.',
        );
      }
      await tx.ai_topup_invoices.upsert({
        where: { topup_id: topupId },
        create: { topup_id: topupId, ...data },
        update: { ...data, updated_at: now },
      });
    });
    await this.log(userId, 'ai_topup_invoices', topupId, null, { decision });
    if (decision === 'invoice') this.queue.announce(topupId);
  }

  /**
   * Tries again now. A rejected invoice is issued anew, with the current data
   * of the store: the rejected number never became an invoice. If it was resent
   * from Facturación meanwhile, that same one goes on: never a second one, and
   * without needing the switch. The VAT stays the one of the sale, unless Vendix
   * can no longer charge it.
   */
  async retry(topupId: number, userId: number | null): Promise<void> {
    const row = await this.prisma.ai_topup_invoices.findUnique({ where: { topup_id: topupId } });
    const found = row ? await this.findInvoice(row) : null;
    const isNewInvoice = this.isNewInvoice(row?.state, found);
    await this.requireOn(isNewInvoice);
    const now = new Date();
    const anew = isNewInvoice && found !== null && (await this.retire(found));
    const newVat =
      (anew || (isNewInvoice && !found)) && row?.vat && !(await this.canCharge(row.vat))
        ? { vat: (await this.queue.getSettings()).vat }
        : {};
    const next = { ...newVat, attempts: 0, next_attempt_at: now, updated_at: now };
    const change: Prisma.ai_topup_invoicesUpdateManyMutationInput | null =
      row?.state === 'attention'
        ? {
            ...next,
            state: 'pending',
            ...(anew && { emission: { increment: 1 } }),
            last_error: null,
          }
        : row?.state === 'credit_attention'
          ? { ...next, state: 'credit_pending', last_error: null }
          : row?.state === 'pending' ||
              row?.state === 'credit_pending' ||
              (row?.state === 'issued' && row.last_error)
            ? next
            : null;
    const { count } =
      row && change
        ? await this.prisma.ai_topup_invoices.updateMany({
            where: { id: row.id, state: row.state },
            data: change,
          })
        : { count: 0 };
    if (count === 0) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_012,
        'Esta factura ya no está pendiente. Actualiza la lista.',
      );
    }
    await this.log(userId, 'ai_topup_invoices', topupId, { state: row!.state }, { retry: true, ...newVat });
    this.queue.announce(topupId);
  }

  private async requireOn(isNewInvoice = true): Promise<void> {
    const [live, { enabled }] = await Promise.all([
      this.billingProfile.platformInvoicingLive(),
      this.queue.getSettings(),
    ]);
    if (live && (enabled || !isNewInvoice)) return;
    throw new VendixHttpException(
      ErrorCodes.AI_TOPUP_011,
      isNewInvoice
        ? 'La facturación de recargas está apagada, o la de Vendix no está en producción.'
        : 'La facturación de Vendix no está en producción.',
    );
  }

  private async log(
    userId: number | null,
    resource: string,
    resourceId: number | undefined,
    oldValues: unknown,
    newValues: unknown,
  ): Promise<void> {
    await this.audit.log({
      userId: userId ?? undefined,
      action: 'UPDATE',
      resource,
      resourceId,
      oldValues,
      newValues,
      metadata: { source: 'ai-topup-invoicing' },
    } as Parameters<AuditService['log']>[0]);
  }

  // ── Store ─────────────────────────────────────────────────────────

  /** PDF of the invoice (or credit note) of a top-up of THIS store. */
  async pdfForStore(
    storeId: number,
    topupId: number,
    document: 'invoice' | 'credit_note',
  ): Promise<{ buffer: Buffer; filename: string }> {
    const row = await this.prisma.ai_topup_invoices.findFirst({
      where: { topup_id: topupId, topup: { is: { store_id: storeId } } },
    });
    const id = document === 'invoice' ? row?.transmission_id : row?.credit_note_id;
    const transmission = id ? await this.loadTransmission(id) : null;
    if (!transmission || transmission.dian_status !== 'accepted') {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_002,
        'Esta recarga todavía no tiene ese documento.',
      );
    }
    return {
      buffer: await this.pdf.previewPdf(transmission.id),
      filename: `${transmission.document_number}.pdf`,
    };
  }
}
