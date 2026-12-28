import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalGateService } from '../../../../common/services/fiscal-gate.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AutoEntryService, type RefundPayoutPart } from './auto-entry.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { buildManualRefundFiscalPayload } from './manual-refund-accounting.util';
import type { ReturnedChargeSale } from '../../payments/utils/returned-charge-sale.util';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import {
  SUFFERED_WITHHOLDING_SELECT,
  buildWithholdingReversalLines,
} from '../../orders/order-flow/utils/withholding-reversal-lines.util';

export const MANUAL_REFUND_DELIVERY_KEY = 'manual_refund_delivery_v1';
export const MANUAL_REFUND_DELIVERY_SOURCE = 'manual_refund.delivery';

export interface ManualRefundDeliveryPayload {
  version: 1;
  refund_id: number;
  order_id: number;
  store_id: number;
  organization_id: number;
  /** `null`: lo pidió una automatización, sin persona. */
  user_id: number | null;
  payout_channel: 'cash' | 'bank_transfer' | 'store_credit' | 'gateway';
  prior_refund_ids: number[];
  /**
   * QUI-1397 — reembolso de un cobro sin productos: su desglose, calculado al
   * completarlo. La fila no lo dice, y después el pedido puede cambiar.
   */
  returned_charge?: ReturnedChargeSale;
  /**
   * QUI-1397 — esa devolución ya se había asentado como deuda y alguien la dejó como
   * descuento después. No mueve dinero: solo pasa de `before` a `after`. `before: null`:
   * una devolución vieja que no guardó su desglose; se lee de su asiento.
   */
  discounted?: { before: ReturnedChargeSale | null; after: ReturnedChargeSale };
  /**
   * QUI-1398 — solo los intereses de una venta a crédito que se decidieron en esta
   * devolución: los devueltos en dinero (`refunded`, por sus canales) y los que dejaron
   * de deberse. Los productos llevan su asiento de siempre.
   */
  interest?: { refunded: number; payouts: RefundPayoutPart[] };
}

/**
 * A semantic outbox on the existing unresolved-accounting table. It also carries the
 * refunds the gateway confirmed right away without products (QUI-1397).
 */
@Injectable()
export class ManualRefundDeliveryService {
  private readonly logger = new Logger(ManualRefundDeliveryService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly autoEntry: AutoEntryService,
    private readonly failures: AccountingEntryFailureService,
    private readonly fiscalGate: FiscalGateService,
  ) {}

  /** Re-enqueue stranded rows after a crash between the business commit and dispatch. */
  @Interval(60_000)
  async enqueueStranded(): Promise<void> {
    const rows = await this.prisma.withoutScope().accounting_entry_failures.findMany({
      where: { handler_key: MANUAL_REFUND_DELIVERY_KEY, resolved_at: null,
        attempt_count: { lte: 2 },
        NOT: { error_message: { startsWith: 'SKIPPED' } } },
      select: { id: true }, take: 50, orderBy: { created_at: 'asc' },
    });
    for (const row of rows) {
      try { await this.enqueue(row.id); }
      catch (error) { this.logger.error(`Could not enqueue refund delivery #${row.id}: ${error}`); }
    }
  }

  async enqueue(failureId: number): Promise<void> {
    await this.failures.enqueueRetry(
      failureId,
      'system:reembolsos-manuales',
    );
  }

  async deliver(failureId: number): Promise<void> {
    try {
      const earlier = await this.post(failureId);
      if (!earlier.length) return;
      for (const id of earlier) {
        // Si falla, deja su propio motivo en su fila.
        await this.deliver(id).catch((error) =>
          this.logger.error(`Refund delivery #${id} must be posted before #${failureId}: ${error}`));
      }
      if ((await this.post(failureId)).length) {
        throw new Error(
          'Falta el asiento de una devolución anterior de la misma orden. Corrige esa primero: este sale después.',
        );
      }
    } catch (error) {
      await this.failures.recordAttempt(failureId, error as Error);
      throw error;
    }
  }

  /**
   * QUI-1397 — la devolución que cierra la venta también cierra lo que las anteriores
   * dejaron por cobrar: necesita sus asientos. Devuelve las entregas que siguen pendientes.
   */
  private async earlierPending(
    tx: Prisma.TransactionClient,
    payload: ManualRefundDeliveryPayload,
  ): Promise<number[]> {
    const discounted = !!payload.discounted;
    if (!discounted && !payload.returned_charge?.uncollected) return [];
    // Un descuento posterior sale después del asiento de su propia devolución.
    const refund_ids = discounted ? [payload.refund_id] : payload.prior_refund_ids;
    if (!refund_ids.length) return [];
    const rows = await tx.accounting_entry_failures.findMany({
      where: {
        handler_key: MANUAL_REFUND_DELIVERY_KEY, resolved_at: null,
        organization_id: payload.organization_id, store_id: payload.store_id,
        source_id: { in: refund_ids },
      },
      select: { id: true, event_payload: true },
      orderBy: { id: 'asc' },
    });
    return rows
      .filter((row) =>
        (row.event_payload as unknown as ManualRefundDeliveryPayload).returned_charge?.left_debt)
      .map((row) => row.id);
  }

  /** Asienta la devolución. Si antes van otras, no asienta nada y devuelve sus entregas. */
  private async post(failureId: number): Promise<number[]> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      // PostgreSQL row lock serializes queue, manual retry, and request dispatch.
      // Journal creation and resolved_at share this transaction: no false ack.
      const locked = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM accounting_entry_failures WHERE id = ${failureId} FOR UPDATE`;
      if (locked.length !== 1) return [];
      const row = await tx.accounting_entry_failures.findFirst({
        where: { id: failureId, handler_key: MANUAL_REFUND_DELIVERY_KEY },
      });
      if (!row || row.resolved_at) return [];
      const payload = row.event_payload as unknown as ManualRefundDeliveryPayload;
      if (payload.version !== 1 || payload.refund_id !== row.source_id ||
          payload.organization_id !== row.organization_id || payload.store_id !== row.store_id ||
          payload.prior_refund_ids.some((id) => !Number.isInteger(id) || id === payload.refund_id)) {
        throw new Error(`Invalid semantic refund delivery #${failureId}`);
      }
      const order = await tx.orders.findFirst({
        where: { id: payload.order_id, store_id: payload.store_id,
          stores: { organization_id: payload.organization_id } },
        select: {
          grand_total: true, tip_amount: true, tax_amount: true, shipping_cost: true,
          shipping_tax_amount: true, shipping_tax_type: true,
          order_items: { select: { order_item_taxes: {
            select: { tax_type: true, tax_amount: true },
          } } },
        },
      });
      const refundSelect = {
        id: true, amount: true, withholding_reversed: true, subtotal_refund: true, tax_refund: true, shipping_refund: true, notes: true, gateway_response: true,
        refund_items: { select: { tax_amount: true, order_items: {
          select: { order_item_taxes: { select: { tax_type: true, tax_amount: true } } },
        } } },
      } as const;
      const refund = await tx.refunds.findFirst({
        where: { id: payload.refund_id, order_id: payload.order_id, state: 'completed' },
        select: refundSelect,
      });
      if (!order || !refund) throw new Error(`Refund #${payload.refund_id} is not a completed in-scope refund`);
      const prior = payload.prior_refund_ids.length
        ? await tx.refunds.findMany({
            where: { id: { in: payload.prior_refund_ids }, order_id: payload.order_id, state: 'completed' },
            select: refundSelect,
          }) : [];
      if (prior.length !== payload.prior_refund_ids.length) {
        throw new Error(`Refund #${payload.refund_id} prior snapshot is incomplete`);
      }
      if (payload.interest) return this.postInterest(tx, failureId, payload, payload.interest);
      if (payload.discounted) return this.postDiscount(tx, failureId, payload, payload.discounted);
      const charge = payload.returned_charge;
      const fiscal = charge
        ? {
            amount: charge.amount,
            subtotal: charge.subtotal,
            tax_amount: charge.tax_amount,
            tax_breakdown: charge.tax_breakdown,
            shipping: charge.shipping,
            tip_amount: charge.tip_amount,
            returned_charge: charge,
          }
        : buildManualRefundFiscalPayload(order, refund, prior);
      if (fiscal.amount <= 0) {
        // QUI-1311 — nada de lo devuelto se había asentado: no hay qué reversar.
        await tx.accounting_entry_failures.update({ where: { id: failureId },
          data: { resolved_at: new Date(), error_message: 'DELIVERED: refunded money was never booked' } });
        return [];
      }
      // QUI-576 (regla A) — `refunds.amount` es el valor documental; el
      // dinero que salió es `amount − withholding_reversed` y la retención
      // sufrida se reversa contra la 1355xx (mismas líneas por concepto que
      // la devolución ordinaria). Sin retención el payload es el histórico.
      const reversedCents = new Prisma.Decimal(refund.withholding_reversed ?? 0)
        .times(100).toDecimalPlaces(0).toNumber();
      let withholdingPayload: { amount: number; withholding_reversal: WithholdingLine[] } | null = null;
      if (reversedCents > 0) {
        const priorReversedCents = prior.reduce(
          (sum, row) => sum + new Prisma.Decimal(row.withholding_reversed ?? 0)
            .times(100).toDecimalPlaces(0).toNumber(),
          0,
        );
        const rows = await tx.withholding_calculations.findMany({
          where: { order_id: payload.order_id, role: 'suffered' },
          select: SUFFERED_WITHHOLDING_SELECT,
          orderBy: { id: 'asc' },
        });
        withholdingPayload = {
          amount: new Prisma.Decimal(fiscal.amount).minus(reversedCents / 100).toDecimalPlaces(2).toNumber(),
          withholding_reversal: buildWithholdingReversalLines(rows, priorReversedCents, reversedCents),
        };
      }
      if (!(await this.fiscalGate.isSubflowEnabled(payload.organization_id, payload.store_id, 'returns'))) {
        await tx.accounting_entry_failures.update({ where: { id: failureId },
          data: { error_message: 'SKIPPED_FLOW_DISABLED: returns accounting subflow is inactive' } });
        return [];
      }
      const earlier = await this.earlierPending(tx, payload);
      if (earlier.length) return earlier;
      const entry = await RequestContextService.run({
        is_super_admin: false, is_owner: false, store_id: payload.store_id,
        organization_id: payload.organization_id, user_id: payload.user_id ?? undefined,
        request_id: `manual-refund-delivery-${failureId}`,
      }, () => this.autoEntry.onRefundCompleted({
        refund_id: payload.refund_id,
        order_id: payload.order_id,
        organization_id: payload.organization_id,
        store_id: payload.store_id,
        user_id: payload.user_id ?? undefined,
        refund_method: payload.payout_channel,
        effective_channel: payload.payout_channel,
        ...fiscal,
        ...(withholdingPayload ?? {}),
      }, tx));
      if (!entry) {
        await tx.accounting_entry_failures.update({ where: { id: failureId },
          data: { error_message: 'SKIPPED_NO_ENTRY: fiscal gate or mapping did not post a journal' } });
        return [];
      }
      if ('skipped' in entry && entry.skipped && entry.reason !== 'sale_reversal_already_posted_by_credit_note') {
        throw new Error(`Unrecognized refund accounting skip for #${payload.refund_id}`);
      }
      await tx.accounting_entry_failures.update({ where: { id: failureId },
        data: { resolved_at: new Date(), error_message: 'DELIVERED: journal posted or covered by posted credit note' } });
      return [];
    }, { timeout: 30_000 });
  }

  /** QUI-1398 — saca de la contabilidad los intereses que se quitaron o se devolvieron. */
  private async postInterest(
    tx: Prisma.TransactionClient,
    failureId: number,
    payload: ManualRefundDeliveryPayload,
    interest: NonNullable<ManualRefundDeliveryPayload['interest']>,
  ): Promise<number[]> {
    const { organization_id, store_id, refund_id, order_id } = payload;
    if (!(await this.fiscalGate.isSubflowEnabled(organization_id, store_id, 'credit_sales'))) {
      await tx.accounting_entry_failures.update({ where: { id: failureId },
        data: { error_message: 'SKIPPED_FLOW_DISABLED: credit sales accounting subflow is inactive' } });
      return [];
    }
    const user_id = payload.user_id ?? undefined;
    const entry = await RequestContextService.run({
      is_super_admin: false, is_owner: false, store_id, organization_id, user_id,
      request_id: `manual-refund-delivery-${failureId}`,
    }, async () => {
      // Repetirlo no asienta nada otra vez: los dos se comparan con lo que ya está en libros.
      await this.autoEntry.syncCreditSaleInterest({ order_id, organization_id, store_id, user_id });
      return this.autoEntry.onReturnedInterest({
        refund_id, order_id, organization_id, store_id, user_id,
        amount: interest.refunded, payouts: interest.payouts,
      }, tx);
    });
    await tx.accounting_entry_failures.update({ where: { id: failureId },
      data: entry || !(interest.refunded > 0)
        ? { resolved_at: new Date(), error_message: 'DELIVERED: returned interest posted' }
        : { error_message: 'SKIPPED_NO_ENTRY: fiscal gate or mapping did not post a journal' } });
    return [];
  }

  /** QUI-1397 — asienta que una devolución ya registrada quedó como descuento. */
  private async postDiscount(
    tx: Prisma.TransactionClient,
    failureId: number,
    payload: ManualRefundDeliveryPayload,
    { before, after }: NonNullable<ManualRefundDeliveryPayload['discounted']>,
  ): Promise<number[]> {
    const { organization_id, store_id, refund_id, order_id } = payload;
    if (!(await this.fiscalGate.isSubflowEnabled(organization_id, store_id, 'returns'))) {
      await tx.accounting_entry_failures.update({ where: { id: failureId },
        data: { error_message: 'SKIPPED_FLOW_DISABLED: returns accounting subflow is inactive' } });
      return [];
    }
    const earlier = await this.earlierPending(tx, payload);
    if (earlier.length) return earlier;
    const user_id = payload.user_id ?? undefined;
    const entry = await RequestContextService.run({
      is_super_admin: false, is_owner: false, store_id, organization_id, user_id,
      request_id: `manual-refund-delivery-${failureId}`,
    }, () => this.autoEntry.onReturnedMoneyDiscounted(
      { refund_id, order_id, organization_id, store_id, user_id, before, after }, tx,
    ));
    await tx.accounting_entry_failures.update({ where: { id: failureId },
      data: entry
        ? { resolved_at: new Date(), error_message: 'DELIVERED: discount posted' }
        : { error_message: 'SKIPPED_NO_ENTRY: fiscal gate or mapping did not post a journal' } });
    return [];
  }
}
