import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PLATFORM_TIMEZONE } from '../../../../common/constants/platform-fiscal.constants';
import { localDateString } from '../../../../common/utils/store-timezone.util';
import { findClosedPeriodCovering } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import {
  PlatformInvoicePaymentMethod,
  RegisterPlatformInvoicePaymentDto,
} from './dto/subscription-fiscal.dto';

export const PLATFORM_INVOICE_PAYMENT_KIND = 'platform_invoice_payment';
export const PLATFORM_INVOICE_PAYMENT_EVENT = 'platform_invoice.payment_received';
/** The money of a registered payment went back to who paid it. */
export const PLATFORM_INVOICE_REFUND_EVENT = 'platform_invoice.payment_refunded';

/** `wompi` is written only by the system: it is not an option of the form. */
export type PlatformInvoiceCollectionMethod = PlatformInvoicePaymentMethod | 'wompi';

export type PlatformInvoiceState = 'accepted' | 'rejected' | 'pending' | 'error';
export type PlatformCollectionStatus = 'paid' | 'partial' | 'pending' | 'overdue' | 'refunded';

export interface PlatformInvoicePayment {
  id: number;
  amount: string;
  paid_at: string;
  payment_method: PlatformInvoiceCollectionMethod;
  reference: string | null;
  notes: string | null;
  journal_entry_id: number | null;
  /** Civil day its money went back to who paid it (YYYY-MM-DD). */
  refunded_at: string | null;
  created_at: string;
}

export interface PlatformInvoicePaymentReceivedEvent {
  organization_id: number;
  accounting_entity_id: number;
  evidence_id: number;
  transmission_id: number;
  document_number: string;
  amount: number;
  payment_method: PlatformInvoiceCollectionMethod;
  /** Civil day the movement is booked on (YYYY-MM-DD). */
  paid_at: string;
  reference?: string | null;
  user_id?: number | null;
}

/** Importe monetario a centavos enteros (nunca se comparan floats). */
export function toCents(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function centsToString(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Estado DIAN derivado de la transmisión; lo desconocido es 'pending'. */
export function derivePlatformInvoiceState(
  dianStatus?: string | null,
  transmissionStatus?: string | null,
): PlatformInvoiceState {
  const values = [dianStatus, transmissionStatus];
  if (values.includes('accepted')) return 'accepted';
  if (values.includes('rejected')) return 'rejected';
  if (values.includes('error')) return 'error';
  return 'pending';
}

/**
 * Estado de cobranza. `null` si la factura no está aceptada. Fechas date-only
 * (YYYY-MM-DD) comparadas como texto, sin instantes.
 */
export function computeCollectionStatus(args: {
  state: PlatformInvoiceState;
  totalCents: number;
  paidCents: number;
  /** Paid and returned: neither collected nor owed. */
  refundedCents?: number;
  dueDate: string | null;
  today: string;
}): PlatformCollectionStatus | null {
  if (args.state !== 'accepted') return null;
  const refunded = args.refundedCents ?? 0;
  const balance = Math.max(0, args.totalCents - args.paidCents - refunded);
  if (balance === 0) return refunded > 0 && args.paidCents === 0 ? 'refunded' : 'paid';
  if (args.dueDate && args.today > args.dueDate) return 'overdue';
  return args.paidCents > 0 ? 'partial' : 'pending';
}

export function platformToday(): string {
  return localDateString(new Date(), PLATFORM_TIMEZONE);
}

export function normalizeDueDate(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return localDateString(value, PLATFORM_TIMEZONE);
  }
  return null;
}

@Injectable()
export class PlatformInvoicePaymentsService {
  private readonly logger = new Logger(PlatformInvoicePaymentsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private mapPayment(row: any): PlatformInvoicePayment {
    const m = (row.metadata ?? {}) as Record<string, any>;
    return {
      id: row.id,
      amount: centsToString(toCents(m.amount)),
      paid_at: String(m.paid_at ?? ''),
      payment_method: m.payment_method,
      reference: m.reference ?? null,
      notes: m.notes ?? null,
      journal_entry_id: m.journal_entry_id ?? null,
      refunded_at: m.refunded_at ?? null,
      created_at:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at ?? ''),
    };
  }

  private async readPayments(
    client: any,
    transmissionId: number,
  ): Promise<PlatformInvoicePayment[]> {
    const rows = await client.fiscal_evidences.findMany({
      where: {
        fiscal_transmission_id: transmissionId,
        evidence_type: 'payment_receipt',
      },
      orderBy: { id: 'desc' },
    });
    return (rows as any[])
      .filter((r) => r?.metadata?.kind === PLATFORM_INVOICE_PAYMENT_KIND)
      .map((r) => this.mapPayment(r));
  }

  /** Pagos registrados, el más reciente primero. */
  async listPayments(transmissionId: number): Promise<PlatformInvoicePayment[]> {
    return this.readPayments(this.prisma.withoutScope(), transmissionId);
  }

  /**
   * Cartera de una factura: amount_paid / balance_due / collection_status /
   * payments. Los importes se suman en centavos.
   */
  async summarize(args: {
    transmissionId: number;
    total: unknown;
    dueDate: string | null;
    state: PlatformInvoiceState;
  }): Promise<{
    amount_paid: string;
    balance_due: string;
    collection_status: PlatformCollectionStatus | null;
    payments: PlatformInvoicePayment[];
  }> {
    const payments = await this.listPayments(args.transmissionId);
    return this.buildSummary(payments, args);
  }

  /**
   * Cartera en lote para el listado: una sola consulta de evidencias para
   * todas las transmisiones. Las que no son `platform_invoice` no tienen cartera.
   */
  async collectionForTransmissions(
    rows: Array<{
      id: number;
      source_type?: string | null;
      dian_status?: string | null;
      transmission_status?: string | null;
    }>,
  ): Promise<
    Map<
      number,
      {
        total: string;
        amount_paid: string;
        balance_due: string;
        due_date: string | null;
        collection_status: PlatformCollectionStatus | null;
      }
    >
  > {
    const result = new Map<number, any>();
    const invoices = rows.filter((r) => r.source_type === 'platform_invoice');
    if (invoices.length === 0) return result;

    const evidences = await this.prisma.withoutScope().fiscal_evidences.findMany({
      where: {
        fiscal_transmission_id: { in: invoices.map((r) => r.id) },
        evidence_type: { in: ['manual_support', 'payment_receipt'] },
      },
      orderBy: { id: 'asc' },
      select: {
        fiscal_transmission_id: true,
        evidence_type: true,
        metadata: true,
      },
    });

    const snapshots = new Map<number, Record<string, any>>();
    const paid = new Map<number, number>();
    const refunded = new Map<number, number>();
    for (const e of evidences as any[]) {
      const tid = e.fiscal_transmission_id as number;
      const m = (e.metadata ?? {}) as Record<string, any>;
      if (e.evidence_type === 'manual_support') {
        // El más reciente gana (orden asc → se sobrescribe).
        if (m.kind === 'platform_invoice_snapshot') snapshots.set(tid, m);
      } else if (m.kind === PLATFORM_INVOICE_PAYMENT_KIND) {
        const sums = m.refunded_at ? refunded : paid;
        sums.set(tid, (sums.get(tid) ?? 0) + toCents(m.amount));
      }
    }

    const today = platformToday();
    for (const r of invoices) {
      const snap = snapshots.get(r.id);
      const totalCents = toCents(snap?.totals?.total ?? 0);
      const paidCents = paid.get(r.id) ?? 0;
      const refundedCents = refunded.get(r.id) ?? 0;
      const dueDate = normalizeDueDate(snap?.due_date);
      const state = derivePlatformInvoiceState(r.dian_status, r.transmission_status);
      result.set(r.id, {
        total: centsToString(totalCents),
        amount_paid: centsToString(paidCents),
        balance_due: centsToString(Math.max(0, totalCents - paidCents - refundedCents)),
        due_date: dueDate,
        collection_status: computeCollectionStatus({
          state,
          totalCents,
          paidCents,
          refundedCents,
          dueDate,
          today,
        }),
      });
    }
    return result;
  }

  private buildSummary(
    payments: PlatformInvoicePayment[],
    args: { total: unknown; dueDate: string | null; state: PlatformInvoiceState },
  ) {
    const totalCents = toCents(args.total);
    const sum = (list: PlatformInvoicePayment[]) =>
      list.reduce((acc, p) => acc + toCents(p.amount), 0);
    const paidCents = sum(payments.filter((p) => !p.refunded_at));
    const refundedCents = sum(payments.filter((p) => p.refunded_at));
    return {
      amount_paid: centsToString(paidCents),
      balance_due: centsToString(Math.max(0, totalCents - paidCents - refundedCents)),
      collection_status: computeCollectionStatus({
        state: args.state,
        totalCents,
        paidCents,
        refundedCents,
        dueDate: args.dueDate,
        today: platformToday(),
      }),
      payments,
    };
  }

  /**
   * Registra un cobro. La evidencia se crea en una transacción con la fila de
   * la transmisión bloqueada (dos cobros simultáneos no pueden exceder el
   * saldo); el evento contable sale DESPUÉS del commit.
   */
  async registerPayment(
    transmissionId: number,
    dto: Omit<RegisterPlatformInvoicePaymentDto, 'payment_method'> & {
      payment_method: PlatformInvoiceCollectionMethod;
    },
    userId: number | null,
    options: {
      /** The system books an old payment: if its month is closed, it goes in today's. */
      bookInOpenMonth?: boolean;
    } = {},
  ): Promise<PlatformInvoicePayment> {
    this.assertCivilDate(dto.paid_at);
    const amountCents = toCents(dto.amount);
    if (amountCents <= 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'El monto del pago debe ser mayor que cero.',
      );
    }

    const created = await this.prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM fiscal_transmissions WHERE id = ${transmissionId} FOR UPDATE`;

      const transmission = await tx.fiscal_transmissions.findFirst({
        where: { id: transmissionId, source_type: 'platform_invoice' },
        select: {
          id: true,
          organization_id: true,
          accounting_entity_id: true,
          document_number: true,
          dian_status: true,
          transmission_status: true,
        },
      });
      if (!transmission) {
        throw new VendixHttpException(
          ErrorCodes.SYS_NOT_FOUND_001,
          'Factura de plataforma no encontrada.',
        );
      }
      const state = derivePlatformInvoiceState(
        transmission.dian_status,
        transmission.transmission_status,
      );
      if (state !== 'accepted') {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Solo se pueden registrar pagos sobre facturas aceptadas por la DIAN.',
        );
      }

      const snapshot = await tx.fiscal_evidences.findFirst({
        where: {
          fiscal_transmission_id: transmission.id,
          evidence_type: 'manual_support',
        },
        orderBy: { created_at: 'desc' },
        select: { metadata: true },
      });
      const totalCents = toCents(
        (snapshot?.metadata as any)?.totals?.total ?? 0,
      );
      const payments = await this.readPayments(tx, transmission.id);
      const paidCents = payments.reduce((acc, p) => acc + toCents(p.amount), 0);
      const balanceCents = Math.max(0, totalCents - paidCents);
      if (amountCents > balanceCents) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          `El pago (${centsToString(amountCents)}) supera el saldo pendiente (${centsToString(balanceCents)}).`,
        );
      }

      // Asked before saving: if it fails, there is no payment left half booked.
      const bookedOn = options.bookInOpenMonth
        ? await this.openBookingDay(tx, transmission, dto.paid_at)
        : dto.paid_at;

      const evidence = await tx.fiscal_evidences.create({
        data: {
          organization_id: transmission.organization_id,
          store_id: null,
          accounting_entity_id: transmission.accounting_entity_id,
          fiscal_transmission_id: transmission.id,
          evidence_type: 'payment_receipt',
          storage_key: null,
          content_hash: null,
          created_by_user_id: userId,
          metadata: {
            kind: PLATFORM_INVOICE_PAYMENT_KIND,
            amount: Number(centsToString(amountCents)),
            paid_at: dto.paid_at,
            payment_method: dto.payment_method,
            reference: dto.reference ?? null,
            notes: dto.notes ?? null,
            journal_entry_id: null,
            registered_by_user_id: userId,
          },
        },
      });
      return { evidence, transmission, bookedOn };
    });

    return this.bookPayment(created.evidence, created.transmission, created.bookedOn);
  }

  /**
   * Books the payments the SYSTEM saved and could not announce, because it was
   * cut short in between. Those typed by a person are left as they are. Asking
   * twice is harmless: the entry belongs to the evidence of the payment.
   */
  async bookUnbooked(transmissionId: number): Promise<void> {
    const db = this.prisma.withoutScope();
    const rows = await db.fiscal_evidences.findMany({
      where: { fiscal_transmission_id: transmissionId, evidence_type: 'payment_receipt' },
      orderBy: { id: 'asc' },
    });
    const unbooked = (rows as any[]).filter(
      ({ metadata: m }) =>
        m?.kind === PLATFORM_INVOICE_PAYMENT_KIND &&
        m.payment_method === 'wompi' &&
        !m.journal_entry_id,
    );
    if (unbooked.length === 0) return;
    const transmission = await db.fiscal_transmissions.findUniqueOrThrow({
      where: { id: transmissionId },
      select: {
        id: true,
        organization_id: true,
        accounting_entity_id: true,
        document_number: true,
      },
    });
    for (const evidence of unbooked) {
      const bookedOn = await this.openBookingDay(db, transmission, evidence.metadata.paid_at);
      await this.bookPayment(evidence, transmission, bookedOn);
    }
  }

  /** Announces a saved payment and links its entry to it. */
  private async bookPayment(
    evidence: any,
    transmission: {
      id: number;
      organization_id: number;
      accounting_entity_id: number;
      document_number: string;
    },
    bookedOn: string,
  ): Promise<PlatformInvoicePayment> {
    const paid = evidence.metadata as Record<string, any>;
    const entry = await this.book(PLATFORM_INVOICE_PAYMENT_EVENT, {
      organization_id: transmission.organization_id,
      accounting_entity_id: transmission.accounting_entity_id,
      evidence_id: evidence.id,
      transmission_id: transmission.id,
      document_number: transmission.document_number,
      amount: Number(centsToString(toCents(paid.amount))),
      payment_method: paid.payment_method,
      paid_at: bookedOn,
      reference: paid.reference ?? null,
      user_id: paid.registered_by_user_id ?? null,
    });
    const metadata = { ...paid, journal_entry_id: entry?.id ?? null };
    if (entry) {
      await this.prisma.withoutScope().fiscal_evidences.update({
        where: { id: evidence.id },
        data: { metadata },
      });
    }
    return this.mapPayment({ ...evidence, metadata });
  }

  /**
   * All the money of an invoice was returned: takes each registered payment out
   * of where it came in and leaves the receivable open again, for the credit
   * note to close. It does not touch the income: the note does. Once per
   * payment, because the entry belongs to the evidence of the payment.
   */
  async registerRefund(
    transmissionId: number,
    refundedAt: string,
    userId: number | null,
  ): Promise<void> {
    this.assertCivilDate(refundedAt);
    const db = this.prisma.withoutScope();
    const rows = await db.fiscal_evidences.findMany({
      where: { fiscal_transmission_id: transmissionId, evidence_type: 'payment_receipt' },
      orderBy: { id: 'asc' },
    });
    const payments = (rows as any[]).filter(
      (r) => r?.metadata?.kind === PLATFORM_INVOICE_PAYMENT_KIND,
    );
    if (payments.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'El pago devuelto no está registrado en la factura.',
      );
    }
    const pending = payments.filter((r) => !r.metadata.refunded_at);
    if (pending.length === 0) return;
    const transmission = await db.fiscal_transmissions.findUniqueOrThrow({
      where: { id: transmissionId },
      select: { organization_id: true, accounting_entity_id: true, document_number: true },
    });
    const bookedOn = await this.openBookingDay(db, transmission, refundedAt);

    for (const evidence of pending) {
      const paid = evidence.metadata as Record<string, any>;
      const entry = await this.book(PLATFORM_INVOICE_REFUND_EVENT, {
        organization_id: transmission.organization_id,
        accounting_entity_id: transmission.accounting_entity_id,
        evidence_id: evidence.id,
        transmission_id: transmissionId,
        document_number: transmission.document_number,
        amount: Number(centsToString(toCents(paid.amount))),
        payment_method: paid.payment_method,
        paid_at: bookedOn,
        reference: paid.reference ?? null,
        user_id: userId,
      });
      await db.fiscal_evidences.update({
        where: { id: evidence.id },
        data: {
          metadata: {
            ...paid,
            refunded_at: refundedAt,
            refund_journal_entry_id: entry?.id ?? null,
          },
        },
      });
    }
  }

  /** That day, or today when accounting already closed its month or year. */
  private async openBookingDay(
    client: Parameters<typeof findClosedPeriodCovering>[0],
    transmission: { organization_id: number; accounting_entity_id: number },
    day: string,
  ): Promise<string> {
    const closed = await findClosedPeriodCovering(client, {
      organization_id: transmission.organization_id,
      accounting_entity_id: transmission.accounting_entity_id,
      date: new Date(`${day}T00:00:00.000Z`),
    });
    return closed ? platformToday() : day;
  }

  /** Announces the movement and waits for its entry. A failure stays in the tray. */
  private async book(
    name: string,
    event: PlatformInvoicePaymentReceivedEvent,
  ): Promise<{ id: number } | null> {
    try {
      await this.eventEmitter.emitAsync(name, event);
    } catch (error: any) {
      this.logger.error(
        `${name} failed for evidence #${event.evidence_id}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
    const entry = await this.waitForAutoEntry(event.organization_id, name, event.evidence_id);
    if (!entry) {
      this.logger.warn(
        `Evidence #${event.evidence_id} registered but no accounting entry found for ${name}; listener may have skipped (fiscal gate disabled or mapping missing).`,
      );
    }
    return entry;
  }

  private assertCivilDate(value: string): void {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
    const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    const valid =
      !!m &&
      !!d &&
      d.getUTCFullYear() === +m[1] &&
      d.getUTCMonth() === +m[2] - 1 &&
      d.getUTCDate() === +m[3];
    if (!valid) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'paid_at no es una fecha válida (YYYY-MM-DD).',
      );
    }
  }

  private async waitForAutoEntry(
    organization_id: number,
    source_type: string,
    source_id: number,
  ): Promise<{ id: number } | null> {
    const maxAttempts = 4;
    const delayMs = 250;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const entry = await this.prisma.withoutScope().accounting_entries.findFirst({
        where: { organization_id, source_type, source_id },
        select: { id: true },
        orderBy: { id: 'desc' },
      });
      if (entry) return entry;
      if (attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return null;
  }
}
