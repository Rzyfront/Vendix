import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { FinancialSplitErrors } from 'src/common/errors/financial-split-error-codes';
import { ErrorCodes } from 'src/common/errors/error-codes';
import { VendixHttpException } from 'src/common/errors/vendix-http.exception';
import {
  CANCELABLE_ORDER_STATES,
  FULFILLED_PAYMENT_CANCELABLE_STATES,
  PAYMENT_CANCELABLE_STATES,
  SETTLED_PAYMENT_STATES,
  getOrderCancellationPolicy,
  hasNonDirectSettledPayment,
  OrderCancellationSnapshot,
} from './order-cancellation-policy.util';
import type { KitchenMode } from '../../settings/interfaces/store-settings.interface';
import type { DeliverDishesPolicy } from '../../settings/utils/dispatch-kitchen-policy.util';
import { isFinancialSplitSettled } from '../shared/financial-split-policy';
import {
  RETAINED_TOLERANCE,
  hasUntraceableAbono,
  hasPendingRefund,
  continuesInNewOrder,
  isEmptiedOrder,
  retainedMoney,
  returnedRefunds,
} from '../shared/emptied-order.util';
import {
  getSettledOrderAmount,
  getPaidTowardSale,
  getReturnedChargesAmount,
  isOrderFullyPaid,
  getCompletedRefundAmount,
  refundedBeforeDelivery,
} from '../../payments/services/payment-validator.service';
import type { ReplacementInvoiceBlock } from '../utils/invoice-lock.util';
import type { refundedOnCancelledLines } from '../shared/refund-cancelled-lines.util';
import { isAwaitedTablePayment } from '../../payment-validation/awaited-transfer.util';
import { unbookedPaymentAmount } from '../../payments/utils/payment-sale-share.util';
import { routeUndeliveredAmount } from '../../payments/utils/route-undelivered-payment.util';

/**
 * order-truth-and-invoice-tz plan — Step 1.
 *
 * Single source of truth for "what can this order/item do right now". Every
 * predicate here is PURE and SYNCHRONOUS: it takes a snapshot the caller
 * already loaded (or resolved asynchronously ahead of time, e.g. an invoice
 * or kitchen-ticket lookup) and returns a verdict — it never re-queries.
 * `OrderFlowService.getAvailableActions` (the read path) and every endpoint
 * guard in `OrderFlowService`/`OrderFlowController` (the write path) must
 * call the SAME predicate, so a `getAvailableActions` response can never
 * advertise an action its own endpoint would then reject, and no endpoint
 * can reject an action the response called `enabled: true`.
 *
 * Final order-level action code list (Step 1b — `getAvailableActions`):
 * `pay`, `credit_payment`, `confirm_payment`, `cancel_payment`, `edit_order`,
 * `assign_shipping`, `dispatch_order`, `manual_ship`, `ready_for_pickup`,
 * `ship_with_tracking`, `direct_deliver`, `mark_delivered`, `confirm_delivery`
 * (also serves the web's `finish` button), `refund`, `cancel`, `reactivate`,
 * `fast_track`. Item-level codes (unchanged, see `ITEM_ACTION_PREDICATES`):
 * `deliver`, `cancel`, `reverse_delivered`, `resend`.
 */

export interface OrderActionResult {
  enabled: boolean;
  reason?: string;
}

/** Structural snapshot for order-level predicates. A superset of
 * `OrderCancellationSnapshot` (which `canCancel`/`canCancelPayment` delegate
 * to for the stock/table/invoice-aware blockers) plus the fields the newer
 * rules need. Async facts the predicates cannot resolve themselves (an
 * invoice lookup, a kitchen-ticket count) are passed in already-resolved;
 * `undefined` always means "not checked by the caller", never "false". */
export interface OrderActionSnapshot extends OrderCancellationSnapshot {
  active_financial_split_id?: number | null;
  grand_total?: Prisma.Decimal | number | string | null;
  /** `orders.tip_amount`: without it a returned charge is not recognized
   * (`returnedCharges`). */
  tip_amount?: Prisma.Decimal | number | string | null;
  /** Persisted `orders.remaining_balance` and `orders.payment_form`; used by
   * {@link getUnpaidBalanceForFinish}. Absent means "not loaded" (permissive). */
  remaining_balance?: Prisma.Decimal | number | string | null;
  payment_form?: string | null;
  /** Persisted `orders.total_paid`; read by {@link isCreditSaleWithAbono}. */
  total_paid?: Prisma.Decimal | number | string | null;
  payments?: ReadonlyArray<
    NonNullable<OrderCancellationSnapshot['payments']>[number] & {
      id?: number;
      paid_at?: Date | string | null;
      amount?: Prisma.Decimal | number | string;
      /** QUI-576: retención sufrida que saldó el pago (`payments.withheld_amount`).
       * Lo saldado por el pago es `amount + withheld_amount`. */
      withheld_amount: Prisma.Decimal | number | string;
      gateway_response?: unknown;
      receipt_uploaded_at?: Date | string | null;
    }
  >;
  refunds?: ReadonlyArray<{
    state?: string | null;
    amount?: Prisma.Decimal | number | string;
    payment_id?: number | null;
    subtotal_refund?: Prisma.Decimal | number | string | null;
    tax_refund?: Prisma.Decimal | number | string | null;
    shipping_refund?: Prisma.Decimal | number | string | null;
    notes?: string | null;
    order_effect?: string | null;
    order_discount_amount?: Prisma.Decimal | number | string | null;
    interest_kept_owed?: Prisma.Decimal | number | string | null;
    refund_items?: Parameters<typeof refundedOnCancelledLines>[0][number]['refund_items'];
  }>;
  /** Hotel folio of the order, when loaded (its life cycle belongs to Hotelería). */
  lodging_folio?: { id: number } | null;
  shipping_method_id?: number | null;
  delivery_type?: string | null;
  /** Resolved shipping-method type for the assigned method, when any
   * (`pickup` vs anything else) — `getAvailableActions` already loads this
   * to decide between `ready_for_pickup`/`ship_with_tracking`; passed in so
   * this stays a pure, non-requerying function. */
  shipping_method_type?: string | null;
  /** Resolved by the caller (async `invoices` lookup) — mirrors
   * `OrderFlowService.findBlockingSalesInvoiceForPaymentCancel`. */
  hasIssuedSalesInvoice?: boolean;
  /** Resolved by the caller (`isOrderInvoiceLocked`) — same rule as
   * `assertOrderNotInvoiceLocked`; read by `canRefund` before delivery. */
  invoiceLocked?: boolean;
  /** QUI-1311 — resuelto por el llamador (`findReopenInvoiceBlock`): factura
   * que impide volver a abrir una orden sin ítems activos. */
  reopenInvoiceBlock?: 'issued' | 'draft' | null;
  /** QUI-1341 — resuelto por el llamador (`findReplacementInvoiceBlock`) solo en
   * una venta a crédito sin ítems activos. */
  replacementInvoiceBlock?: ReplacementInvoiceBlock | null;
  /** QUI-1311 — orden en la que ya siguió (`findOrderLinks`). */
  continues_in?: { id: number } | null;
  /** QUI-1311 — resuelto por el llamador (`hasOpenServiceSession`). */
  openServiceSession?: boolean;
  /** Resolved by the caller (async `kitchen_ticket_items` lookup) — mirrors
   * `OrderFlowService.hasPendingKitchenItems`. */
  hasPendingKitchen?: boolean;
  /** Resolved by the caller (`hasLiveDepositAdvance`) — the order holds a deposit advance not yet recognized;
   * refunding it from Órdenes would return the money twice (mirrors `RefundFlowService.previewRefund`). */
  hasLiveDepositAdvance?: boolean;
}

type ReactivationSnapshot = Pick<
  OrderActionSnapshot,
  'state' | 'lodging_folio' | 'payment_form' | 'continues_in'
>;

/** Roles are free-form strings from `RequestContextService.getRoles()` /
 * `@Roles()` — the codebase mixes case (`'owner'`/`'OWNER'`), so every check
 * here is case-insensitive. */
export interface OrderActionRoleContext {
  roles?: ReadonlyArray<string> | null;
}

function hasRole(roles: ReadonlyArray<string> | null | undefined, ...wanted: string[]): boolean {
  if (!roles || roles.length === 0) return false;
  const normalized = roles.map((r) => r.toLowerCase());
  return wanted.some((w) => normalized.includes(w.toLowerCase()));
}

function isOwnerOrAdmin(ctx: OrderActionRoleContext): boolean {
  return hasRole(ctx.roles, 'owner', 'admin');
}

function hasSettledPayment(order: { payments?: ReadonlyArray<{ state: string }> | null }): boolean {
  return (order.payments ?? []).some((p) => SETTLED_PAYMENT_STATES.has(p.state));
}

/**
 * QUI-1210 — credit sale (`payment_form === '2'`) that already received an
 * abono. Without one, cancelling a line also lowers the balance, the
 * installments and the receivable (`lowerCreditDebtInTx`). With one it is
 * rejected: the money already received has to be returned first.
 *
 * An abono taken in Cuentas por Cobrar leaves no `payments` row, only
 * `orders.total_paid` (QUI-979), so both facts count.
 */
export function isCreditSaleWithAbono(
  order: {
    payment_form?: string | null;
    payments?: ReadonlyArray<{ state: string }> | null;
    total_paid?: Prisma.Decimal | number | string | null;
  },
): boolean {
  if (order.payment_form !== '2') return false;
  return hasSettledPayment(order) || Number(order.total_paid ?? 0) > 0;
}

function isFinancialSplitLocked(order: OrderActionSnapshot): boolean {
  return !!order.active_financial_split_id;
}

/** `isOrderFullyPaid`/`getSettledOrderAmount` (`payment-validator.service`)
 * take a narrower `{grand_total, payments, refunds}` shape than this file's
 * richer `OrderActionSnapshot`. Adapt rather than cast — keeps this the one
 * place that has to know both shapes. */
function toSettlementSnapshot(
  order: Pick<OrderActionSnapshot, 'grand_total' | 'tip_amount' | 'payments' | 'refunds'>,
) {
  return {
    grand_total: order.grand_total,
    tip_amount: order.tip_amount,
    payments: (order.payments ?? []).map((p) => ({
      id: p.id,
      state: p.state,
      amount: p.amount ?? 0,
      withheld_amount: p.withheld_amount ?? 0,
      gateway_response: p.gateway_response,
    })),
    refunds: (order.refunds ?? []).map((r) => ({
      state: r.state ?? '',
      amount: r.amount ?? 0,
      payment_id: r.payment_id,
      subtotal_refund: r.subtotal_refund,
      tax_refund: r.tax_refund,
      shipping_refund: r.shipping_refund,
      order_effect: r.order_effect,
      order_discount_amount: r.order_discount_amount,
      refund_items: r.refund_items,
    })),
  };
}

/** Mirrors `OrderFlowService.payOrder`'s pre-claim state whitelist
 * (`['draft', 'created', 'shipped', 'pending_payment', 'delivered',
 * 'finished']`) — `processing` is intentionally excluded: no endpoint today
 * accepts a direct pay while an order is `processing` (it either already
 * paid on the way in, or moves through `confirm_payment`/credit instead). */
const PAYABLE_STATES = new Set([
  'draft', 'created', 'pending_payment', 'shipped', 'delivered', 'finished',
]);

/**
 * `pay` — B1b (order-truth-and-invoice-tz plan). Widens the historical
 * `created`/`pending_payment`-only surface to also cover `shipped` (the
 * central parity bug this step fixes: `payOrder` already accepted a
 * `shipped` charge, `getAvailableActions` never advertised it) and keeps
 * `delivered`/`finished` payable when not yet fully settled. A `pay` on a
 * `delivered` order settles money only — it does NOT finalize the order
 * (see `OrderFlowService.payOrder`'s delivered branch); `confirm_delivery`
 * is the separate action that finishes it.
 */
export function canPay(order: OrderActionSnapshot): OrderActionResult {
  if (!PAYABLE_STATES.has(order.state)) {
    return { enabled: false };
  }
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (isOrderFullyPaid(toSettlementSnapshot(order))) {
    return { enabled: false, reason: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code };
  }
  // QUI-1488 — la mesa ya espera una transferencia: cobrarla aquí sería cobrar dos veces.
  if ((order.payments ?? []).some(isAwaitedTablePayment)) {
    return { enabled: false, reason: ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001.code };
  }
  // Con dinero recibido y sin saldo no hay qué cobrar (p. ej. la ruta condonó lo
  // no entregado). Misma regla de saldo que «Finalizar»; `payOrder` es más
  // estrecho: solo rechaza por esto si una ruta condonó algo.
  if (
    (order.state === 'delivered' || order.state === 'finished') &&
    order.payment_form !== '2' &&
    order.remaining_balance != null &&
    (order.payments ?? []).some((p) => p.state === 'succeeded' || p.state === 'captured') &&
    !(getUnpaidBalanceForFinish(order) > 0.01)
  ) {
    return { enabled: false, reason: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code };
  }
  return { enabled: true };
}

/**
 * `cancel_payment` — B4 (release-855) / B1b (order-truth-and-invoice-tz
 * plan):
 *  - `finished` — HARD reject (`ORD_PAYMENT_CANCEL_FINISHED_001`): once an
 *    order is finalized, use a refund instead.
 *  - `shipped`/`delivered` (`FULFILLED_PAYMENT_CANCELABLE_STATES`) — money-
 *    only reversal: requires a settled payment, every settled leg must be a
 *    DIRECT method (never a processor/gateway one — that needs a real
 *    reversal), and no sales invoice already issued to DIAN.
 *  - `pending_payment`/`processing` — owner rule: cancelling the PAYMENT is
 *    NOT blocked by committed/consumed stock (that blocker is exclusive to
 *    cancelling the ORDER). Only a non-direct settled leg
 *    (`ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001`) or an issued sales invoice
 *    (`ORD_PAYMENT_CANCEL_INVOICED_001`) blocks it — the exact checks
 *    `OrderFlowService.cancelPayment` runs for these states.
 *  - Any active financial split locks this action regardless of state
 *    (economic mutations must cancel the allocation first).
 */
export function canCancelPayment(order: OrderActionSnapshot): OrderActionResult {
  if (order.state === 'finished') {
    return { enabled: false, reason: ErrorCodes.ORD_PAYMENT_CANCEL_FINISHED_001.code };
  }
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (FULFILLED_PAYMENT_CANCELABLE_STATES.has(order.state)) {
    if (!hasSettledPayment(order)) return { enabled: false };
    if (hasNonDirectSettledPayment(order.payments)) {
      return { enabled: false, reason: ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001.code };
    }
    if (order.hasIssuedSalesInvoice) {
      return { enabled: false, reason: ErrorCodes.ORD_PAYMENT_CANCEL_INVOICED_001.code };
    }
    return { enabled: true };
  }
  if (PAYMENT_CANCELABLE_STATES.has(order.state)) {
    if (hasNonDirectSettledPayment(order.payments)) {
      return { enabled: false, reason: ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001.code };
    }
    if (order.hasIssuedSalesInvoice) {
      return { enabled: false, reason: ErrorCodes.ORD_PAYMENT_CANCEL_INVOICED_001.code };
    }
    return { enabled: true };
  }
  return { enabled: false };
}

/** `cancel_payment` requires owner/admin at the endpoint (`RolesGuard` +
 * `@Roles('owner','admin','OWNER','ADMIN')`); mirrored here so a caller can
 * decide the same way without re-deriving the role list. */
export function canCancelPaymentAsRole(
  order: OrderActionSnapshot,
  ctx: OrderActionRoleContext,
): OrderActionResult {
  // `roles` unset means the caller didn't resolve them (e.g. a list view
  // that never intended to gate on role) — stay permissive and let the
  // state/payment predicate decide; `RolesGuard` is still the real
  // enforcement point at the HTTP layer.
  if (ctx.roles && !isOwnerOrAdmin(ctx)) {
    return { enabled: false, reason: 'FORBIDDEN' };
  }
  return canCancelPayment(order);
}

/** `refund` — the single source of truth for which states may be refunded.
 * `refund-flow.service.ts` imports this array directly (its local
 * `REFUNDABLE_STATES` const was a second, hand-synced copy of the exact same
 * two values before B1b — the classic parity-gap shape this plan step
 * removes). `getAvailableActions` previously only advertised `refund` for
 * `delivered`, never `finished`, even though the refund endpoint and the
 * web's own `hasRefundableBalance` treat them identically — parity fix. */
/** QUI-1210 (decisión de Rafael, 13-dic) — un ítem cobrado se reembolsa desde
 * el detalle de la orden aunque la orden todavía no esté entregada ni
 * finalizada. En estos estados el reembolso exige la orden pagada por
 * completo y cancela, en la misma transacción, las líneas no entregadas que
 * reembolsa (`RefundFlowService.createRefund`). `draft` queda fuera: las
 * cuentas abiertas de mesa y estación se cobran y devuelven por su flujo. */
export const PRE_DELIVERY_REFUNDABLE_ORDER_STATES: ReadonlyArray<string> = [
  'created',
  'pending_payment',
  'processing',
  'shipped',
  'pending_delivery',
];
const PRE_DELIVERY_REFUNDABLE_STATES = new Set(PRE_DELIVERY_REFUNDABLE_ORDER_STATES);
export const REFUNDABLE_ORDER_STATES: ReadonlyArray<string> = [
  'delivered',
  'finished',
  ...PRE_DELIVERY_REFUNDABLE_ORDER_STATES,
];
const REFUNDABLE_STATES = new Set(REFUNDABLE_ORDER_STATES);

export function isPreDeliveryRefundState(state: string | null | undefined): boolean {
  return state != null && PRE_DELIVERY_REFUNDABLE_STATES.has(state);
}

/** Same text as the refund preview/creation guard (`LIVE_ADVANCE_REFUND_MESSAGE` in refund-flow.service.ts). */
export const LIVE_DEPOSIT_ADVANCE_REFUND_REASON =
  'La orden tiene el anticipo de una reserva o de una atención: devuélvelo desde la reserva (Agenda) o desde la atención (Estaciones) para no devolverlo dos veces.';

export function canRefund(order: OrderActionSnapshot): OrderActionResult {
  if (!REFUNDABLE_STATES.has(order.state)) return { enabled: false };
  if (order.hasLiveDepositAdvance) return { enabled: false, reason: LIVE_DEPOSIT_ADVANCE_REFUND_REASON };
  if (isPreDeliveryRefundState(order.state)) {
    if (!hasSettledPayment(order)) return { enabled: false };
    if (!isOrderFullyPaid(toSettlementSnapshot(order))) {
      return { enabled: false, reason: ErrorCodes.REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001.code };
    }
    // The refund cancels the undelivered lines; an invoiced order corrects
    // its lines with a credit note (server: ORD_INVOICED_LOCKED_001).
    if (order.invoiceLocked) {
      return { enabled: false, reason: ErrorCodes.ORD_INVOICED_LOCKED_001.code };
    }
    if (isFinancialSplitLocked(order)) {
      return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
    }
  }
  return { enabled: true };
}

/** `cancel` — thin re-export of `getOrderCancellationPolicy` so callers have
 * one predicate surface; the stock/table/invoice-aware blocker logic still
 * lives in `order-cancellation-policy.util.ts` (owned by the pre-existing
 * B-series work), not duplicated here. */
export function canCancel(order: OrderActionSnapshot): OrderActionResult {
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  // QUI-1311 — fuera de los estados cancelables de siempre, la orden vaciada de
  // un hotel la cierra Hotelería y un crédito con abonos devueltos solo en
  // parte no permite saber cuánto resta de cada abono.
  if (isEmptiedOrder(order)) {
    const blocker = getEmptiedCancelBlocker(order);
    if (blocker) return { enabled: false, reason: blocker };
  }
  const policy = getOrderCancellationPolicy(order);
  return policy.can_cancel
    ? { enabled: true }
    : { enabled: false, ...(policy.reason_code ? { reason: policy.reason_code } : {}) };
}

/** QUI-1311 — bloqueos propios de cancelar una orden sin ítems activos; los
 * comparten `canCancel` y `OrderFlowService.cancelOrder`. */
export function getEmptiedCancelBlocker(
  order: OrderActionSnapshot,
): 'ORD_RESERVATION_LOCKED_001' | 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' | null {
  if (order.lodging_folio) return 'ORD_RESERVATION_LOCKED_001';
  // Si ya se devolvió todo no hay nada que repartir: se puede cancelar.
  return returnedRefunds(order).length > 0 &&
    isCreditSaleWithAbono(order) &&
    hasUntraceableAbono(order) &&
    retainedMoney(order).gt(RETAINED_TOLERANCE)
    ? 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001'
    : null;
}

/** `confirm_payment` — un clic que confirma el cobro de la orden completa; con
 * cuentas independientes activas el único cobro válido es por cuenta. */
export function canConfirmPayment(order: OrderActionSnapshot): OrderActionResult {
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  return { enabled: true };
}

/** `assign_shipping` — a method may be assigned whenever the order has none
 * yet and isn't a direct-delivery order (mirrors the untouched
 * `getAvailableActions` condition of the same name). */
export function canAssignShipping(order: OrderActionSnapshot): OrderActionResult {
  const hasMethod = !!order.shipping_method_id;
  const isDirectDelivery = order.delivery_type === 'direct_delivery';
  return { enabled: !hasMethod && !isDirectDelivery };
}

/**
 * QUI-1160 — order whose total is exactly $0 (a "Sin costo" service, a 100 %
 * coupon): there is nothing to collect, so it closes without a payment method.
 * QUI-1307: «Procesar orden completa» and «Finalizar Orden» use it for any
 * line type (a product with a 100 % coupon too).
 * An unloaded `grand_total` is NOT zero: unknown never unlocks the free path.
 */
export function isZeroTotalOrder(order: {
  grand_total?: Prisma.Decimal | number | string | null;
}): boolean {
  return isZeroAmount(order.grand_total);
}

/**
 * QUI-1160 (PR #1683 P2-4) — every live line of the order is a service. An
 * order with no live lines, a line without a product, or any product line
 * (physical, prepared, manufactured…) is not service-only. Unloaded lines
 * count as not service-only: unknown never unlocks the free path.
 */
export function isServiceOnlyOrder(order: {
  order_items?: Array<{
    cancelled_at?: Date | string | null;
    products?: { product_type?: string | null } | null;
  }> | null;
}): boolean {
  const live = (order.order_items ?? []).filter((item) => item.cancelled_at == null);
  return live.length > 0 && live.every((item) => item.products?.product_type === 'service');
}

/**
 * QUI-1160 (PR #1683 P2-4) — a $0 order made only of services («Sin costo»
 * services, or a service with a 100 % coupon). Only these skip the
 * payment-timeout cancel (`payment-timeout-cleanup.job.ts`, same rule in SQL).
 * QUI-1307: closing a $0 order from the order detail («Procesar completa»,
 * «Finalizar Orden») no longer needs service-only lines — see
 * {@link isZeroTotalOrder} and {@link isZeroTotalFinishCandidate}.
 */
export function isZeroTotalServiceOrder(order: {
  grand_total?: Prisma.Decimal | number | string | null;
  order_items?: Array<{
    cancelled_at?: Date | string | null;
    products?: { product_type?: string | null } | null;
  }> | null;
}): boolean {
  return isZeroTotalOrder(order) && isServiceOnlyOrder(order);
}

/**
 * QUI-1160 — order with no value at all (a "Sin costo" service): $0 total, $0
 * subtotal and no discount. It produces no electronic invoice. A 100 % coupon
 * is NOT valueless (it carries subtotal and discount), but since QUI-1161 it
 * has no invoice either: `createFromOrder` excludes its $0 lines. Any amount
 * not loaded counts as value.
 */
export function isValuelessOrder(order: {
  grand_total?: Prisma.Decimal | number | string | null;
  subtotal_amount?: Prisma.Decimal | number | string | null;
  discount_amount?: Prisma.Decimal | number | string | null;
}): boolean {
  return (
    isZeroAmount(order.grand_total) &&
    isZeroAmount(order.subtotal_amount) &&
    isZeroAmount(order.discount_amount)
  );
}

/**
 * QUI-1307 — states from which a $0 order closes with «Finalizar Orden»
 * without a payment: the POS draft («Guardar orden») and the created order.
 * `pending_payment` keeps its own confirm/pay actions.
 */
export const ZERO_TOTAL_FINISH_STATES: ReadonlyArray<string> = ['draft', 'created'];

/**
 * QUI-1307 — a $0 order (100 % coupon, «Sin costo» service) in `draft` or
 * `created`: there is nothing to collect, so it offers «Finalizar Orden»
 * (`confirm_delivery`) and `OrderFlowService.confirmDelivery` closes it
 * without a payment. A home delivery keeps its dispatch flow (same rule as
 * `confirm_delivery` in `processing`) and an order with no live line has
 * nothing to finish. An unloaded total is never $0.
 */
export function isZeroTotalFinishCandidate(order: {
  state: string;
  grand_total?: Prisma.Decimal | number | string | null;
  delivery_type?: string | null;
  order_items?: ReadonlyArray<{ cancelled_at?: Date | string | null }> | null;
}): boolean {
  if (!ZERO_TOTAL_FINISH_STATES.includes(order.state)) return false;
  if (order.delivery_type === 'home_delivery') return false;
  if (!isZeroTotalOrder(order)) return false;
  return hasLiveOrderLine(order);
}

/**
 * QUI-1307 — the order still has a line that was not cancelled. A $0 order
 * whose lines were all cancelled has nothing to close: neither «Finalizar
 * Orden» ({@link isZeroTotalFinishCandidate}) nor «Procesar orden completa»
 * takes the uncharged path, and its coupon use is not recorded. Unloaded
 * lines count as none: unknown never unlocks the free path.
 */
export function hasLiveOrderLine(order: {
  order_items?: ReadonlyArray<{ cancelled_at?: Date | string | null }> | null;
}): boolean {
  return (order.order_items ?? []).some((item) => item.cancelled_at == null);
}

/**
 * QUI-1307 — `confirm_delivery` of a $0 order in `draft`/`created` (see
 * {@link isZeroTotalFinishCandidate}). Same blockers as
 * {@link canConfirmDelivery}: an active financial split and dishes still in
 * the kitchen. There is no balance to check: the total is $0.
 */
export function canFinishZeroTotalOrder(
  order: OrderActionSnapshot & { delivery_type?: string | null },
): OrderActionResult {
  if (!isZeroTotalFinishCandidate(order)) return { enabled: false };
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (order.hasPendingKitchen) {
    return { enabled: false, reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS' };
  }
  return { enabled: true };
}

function isZeroAmount(
  value: Prisma.Decimal | number | string | null | undefined,
): boolean {
  if (value === undefined || value === null) return false;
  const amount = Number(value);
  return Number.isFinite(amount) && Math.round(amount * 100) === 0;
}

/**
 * Unpaid balance that blocks finishing an order (`ORD_FINISH_UNPAID_BALANCE_001`).
 * Single predicate shared by the write guard (`OrderFlowService.updateOrderState`)
 * and the read path (`canConfirmDelivery` / `getAvailableActions`).
 *
 * Returns 0 (never blocks) when:
 *  - the order is a credit sale (`payment_form === '2'`, same predicate as
 *    `registerCreditPayment`; its balance is collected through CxC), or
 *  - `grand_total` is absent or not > 0 (coupon 100 %, not loaded), or
 *  - an override says the balance settles in this very write.
 *
 * Expression (confirmed against the code): `remaining_balance` is only
 * reliable once a payment exists. Checkout persists `remaining_balance =
 * grand_total` for COD/WhatsApp, but POS orders are born with the schema
 * default 0 while their payment is still `pending`. So:
 *  - no settled payment (succeeded/captured/partially_refunded/refunded):
 *    balance = grand_total - 0 = grand_total;
 *  - otherwise balance = remaining_balance, forced to 0 when the settled sum
 *    already covers grand_total (stale-balance safety), with the same rule as
 *    `canPay` (`getPaidTowardSale`);
 *  - a charge returned without its products is owed again even if
 *    remaining_balance did not follow it. Only that part: the rest of the
 *    column may have been written off on purpose (route «solo lo entregado»).
 * `resultingRemaining` (the `remaining_balance` the same write persists, e.g.
 * payOrder's `settledBalanceMetadata`) takes precedence over everything: the
 * guard judges the RESULTING balance, not the previous one.
 */
export function getUnpaidBalanceForFinish(
  order: Pick<
    OrderActionSnapshot,
    | 'grand_total' | 'tip_amount' | 'remaining_balance' | 'payment_form'
    | 'active_financial_split_id' | 'payments' | 'refunds'
  >,
  resultingRemaining?: Prisma.Decimal | number | string | null,
): number {
  if (order.payment_form === '2') return 0;
  if (order.grand_total === undefined || order.grand_total === null) return 0;
  // Lo que una ruta no entregó y salió del pago pendiente ya no se debe.
  const grand = new Prisma.Decimal(order.grand_total)
    .minus(routeUndeliveredAmount(order.payments))
    .toNumber();
  if (!(grand > 0)) return 0;
  if (resultingRemaining !== undefined && resultingRemaining !== null) {
    return Math.max(0, Number(resultingRemaining));
  }
  if (!hasSettledPayment(order)) return grand;
  const settlement = toSettlementSnapshot(order);
  const owed = grand - getPaidTowardSale(settlement).toNumber();
  const { tolerance } = refundedBeforeDelivery(settlement.refunds);
  if (owed <= Math.max(tolerance, 0.01)) return 0;
  // A split check is charged by account, never from the order.
  const returned = order.active_financial_split_id
    ? 0
    : getReturnedChargesAmount(settlement).toNumber();
  return Math.max(Number(order.remaining_balance ?? 0), Math.min(returned, owed), 0);
}

/**
 * QUI-1311 — orden sin ítems activos que no se puede finalizar, solo cancelar:
 *   · venta a crédito: cancelar es lo que anula la deuda;
 *   · con dinero que entró sin venta que asentar: cancelar es lo que lo devuelve.
 * Finalizarla la dejaría así y sin salida. La comparten «Finalizar», «Procesar
 * orden completa» y el cambio de estado.
 */
export function isEmptiedOnlyCancelable(order: {
  state: string;
  payment_form?: string | null;
  order_items?: Parameters<typeof isEmptiedOrder>[0]['order_items'];
  payments?: ReadonlyArray<{ state: string; amount?: unknown; gateway_response?: unknown }> | null;
}): boolean {
  if (!isEmptiedOrder(order)) return false;
  return (
    order.payment_form === '2' ||
    (order.payments ?? []).some(
      (p) =>
        SETTLED_PAYMENT_STATES.has(p.state) &&
        p.state !== 'refunded' &&
        unbookedPaymentAmount(p) > 0,
    )
  );
}

/** `confirm_delivery` — accepts `delivered`/`processing` (mirrors
 * `OrderFlowService.confirmDelivery`'s transition guard). `hasPendingKitchen`
 * is optional: when the caller does not resolve it (to avoid an extra query
 * on every list/read), this stays permissive — exactly today's behavior —
 * and the endpoint's own kitchen guard remains the authority. */
export function canConfirmDelivery(order: OrderActionSnapshot): OrderActionResult {
  if (order.state !== 'delivered' && order.state !== 'processing') {
    return { enabled: false };
  }
  if (isEmptiedOnlyCancelable(order)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_NO_ITEMS_001.code };
  }
  // Reparto financiero activo: solo se puede cerrar cuando todas las cuentas
  // estan pagadas (cierre de ciclo de vida, no mutacion de dinero).
  if (isFinancialSplitLocked(order) && !isFinancialSplitSettled(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (order.hasPendingKitchen) {
    return { enabled: false, reason: 'ORDER_HAS_PENDING_KITCHEN_ITEMS' };
  }
  // Mirror of the `updateOrderState` finish guard: an order with an unpaid
  // (non-credit) balance cannot be finished; `pay` is the offered action.
  if (getUnpaidBalanceForFinish(order) > 0.01) {
    return { enabled: false, reason: ErrorCodes.ORD_FINISH_UNPAID_BALANCE_001.code };
  }
  return { enabled: true };
}

/** `edit_order` — POS navigation-only action (no dedicated write endpoint to
 * mirror; `editOrderInPos()` just routes to `/admin/pos?editOrder=id`). Gate
 * mirrors the web's `isPrivilegedUser()` + state switch (`draft`/`created`
 * only) + the split filter applied to the whole action list at the end of
 * `availableActions`. */
const EDITABLE_ORDER_STATES = new Set(['draft', 'created']);
export function canEditOrder(
  order: OrderActionSnapshot,
  ctx: OrderActionRoleContext,
): OrderActionResult {
  const reopening = isEmptiedReopen(order);
  if (!EDITABLE_ORDER_STATES.has(order.state) && !reopening) return { enabled: false };
  if (!isOwnerOrAdmin(ctx)) return { enabled: false, reason: 'FORBIDDEN' };
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  // QUI-1259 — mirrors the guard of both order editors (`PUT /items`, `PUT /editor`).
  if (isCreditSaleWithAbono(order)) {
    return { enabled: false, reason: ErrorCodes.ORD_EDIT_CREDIT_PAID_001.code };
  }
  return reopening ? canReopenEmptiedOrder(order) : { enabled: true };
}

/**
 * QUI-1311 — orden sin ítems activos que no se edita tal como está: ya salió de
 * `draft`/`created` (se vuelve a abrir), sigue en otra (`continuesInNewOrder`) o
 * es a crédito, que en cualquier estado solo se cancela (R1).
 */
export function isEmptiedReopen(order: OrderActionSnapshot): boolean {
  return (
    isEmptiedOrder(order) &&
    (order.payment_form === '2' ||
      !EDITABLE_ORDER_STATES.has(order.state) ||
      continuesInNewOrder(order.payments))
  );
}

/**
 * QUI-1311 — las dos salidas de una orden sin ítems activos en los estados que
 * no las ofrecen por sí mismos. Las usan los dos armadores de
 * `available_actions`, así el detalle y el endpoint dicen lo mismo.
 */
export function pushEmptiedOrderExits(
  actions: Array<{ code: string; label_key: string } & OrderActionResult>,
  order: OrderActionSnapshot,
  ctx: OrderActionRoleContext,
): void {
  if (!isEmptiedOrder(order)) return;
  if (!EDITABLE_ORDER_STATES.has(order.state)) {
    actions.push({
      code: 'edit_order',
      label_key: 'ORD_ACTION_EDIT_ORDER',
      ...canEditOrder(order, ctx),
    });
  }
  if (order.payment_form === '2') {
    actions.push({
      code: 'replace_credit_sale',
      label_key: 'ORD_ACTION_REPLACE_CREDIT_SALE',
      ...canReplaceCreditSale(order),
    });
  }
  if (!(CANCELABLE_ORDER_STATES as ReadonlyArray<string>).includes(order.state)) {
    actions.push({ code: 'cancel', label_key: 'ORD_ACTION_CANCEL', ...canCancel(order) });
  }
}

/** Reglas para seguir vendiendo desde una orden vaciada, en ella o en una
 * nueva; las comparten el botón «Modificar» y `OrderItemChangesService`. */
export function canReopenEmptiedOrder(order: OrderActionSnapshot): OrderActionResult {
  if (order.lodging_folio) {
    return { enabled: false, reason: ErrorCodes.ORD_RESERVATION_LOCKED_001.code };
  }
  // La deuda, las cuotas y el asiento de una venta a crédito no siguen al total
  // nuevo: el cliente quedaría debiendo otro valor. Cancelar sí los anula.
  if (order.payment_form === '2') {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_CREDIT_001.code };
  }
  if (order.continues_in) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_CONTINUED_001.code };
  }
  if (hasPendingRefund(order.refunds)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_REFUND_PENDING_001.code };
  }
  // El dinero que sigue en la tienda se devuelve primero: nunca pasa a la nueva.
  if (retainedMoney(order).gt(RETAINED_TOLERANCE)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_MONEY_RETAINED_001.code };
  }
  // Con dinero o un cobro en línea la venta sigue en otra orden: la factura y la remisión de esta
  // se quedan con ella.
  if (continuesInNewOrder(order.payments)) {
    // La atención abierta seguiría apuntando a esta orden y cobraría sin lo nuevo.
    return order.openServiceSession
      ? { enabled: false, reason: ErrorCodes.ORD_EMPTIED_SERVICE_SESSION_001.code }
      : { enabled: true };
  }
  if (order.reopenInvoiceBlock === 'issued') {
    return { enabled: false, reason: ErrorCodes.ORD_INVOICED_LOCKED_001.code };
  }
  if (order.reopenInvoiceBlock === 'draft') {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_DRAFT_INVOICE_001.code };
  }
  if (order.undeliveredDispatchNote) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_DISPATCH_PENDING_001.code };
  }
  return { enabled: true };
}

/**
 * QUI-1341 — «Hacer venta nueva para este cliente» en una venta a crédito sin
 * ítems activos. La deuda registrada no se reescribe: se hace otra venta y esta
 * se cancela por la vía de siempre, que anula deuda y cuotas y devuelve los
 * abonos. Por eso exige lo mismo que cancelarla, más que no tenga factura
 * vigente. La comparten el botón y `CreditSaleReplacementService`.
 */
export function canReplaceCreditSale(order: OrderActionSnapshot): OrderActionResult {
  if (order.payment_form !== '2' || !isEmptiedOrder(order)) {
    return { enabled: false, reason: ErrorCodes.ORD_REPLACE_NOT_AVAILABLE_001.code };
  }
  if (order.continues_in) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_CONTINUED_001.code };
  }
  if (order.replacementInvoiceBlock === 'issued') {
    return { enabled: false, reason: ErrorCodes.ORD_INVOICED_LOCKED_001.code };
  }
  if (order.replacementInvoiceBlock === 'not_creditable') {
    return { enabled: false, reason: ErrorCodes.ORD_REPLACE_INVOICE_001.code };
  }
  if (order.replacementInvoiceBlock === 'draft') {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_DRAFT_INVOICE_001.code };
  }
  if (order.openServiceSession) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_SERVICE_SESSION_001.code };
  }
  if (hasPendingRefund(order.refunds)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_REFUND_PENDING_001.code };
  }
  if (order.undeliveredDispatchNote) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_DISPATCH_PENDING_001.code };
  }
  return canCancel(order);
}

/** `reactivate` — mirrors `OrderFlowService.reactivateOrder`'s guards:
 * `ORD_STATUS_001` unless `state === 'cancelled'`, and QUI-1063
 * `ORD_RESERVATION_LOCKED_001` when the order is the folio of a hotel
 * reservation (its life cycle belongs to the reservation). `lodging_folio`
 * `undefined` means "not loaded" (permissive), same convention as the rest. */
export function canReactivate(order: ReactivationSnapshot): OrderActionResult {
  if (order.state !== 'cancelled') return { enabled: false };
  // QUI-1341 — reemplazada por otra venta: reactivarla reviviría la deuda anulada.
  if (order.payment_form === '2' && order.continues_in) {
    return { enabled: false, reason: ErrorCodes.ORD_REACTIVATE_REPLACED_001.code };
  }
  if (order.lodging_folio) {
    return { enabled: false, reason: ErrorCodes.ORD_RESERVATION_LOCKED_001.code };
  }
  return { enabled: true };
}

/** `reactivate` now requires owner/admin — the endpoint gained the same
 * `RolesGuard` + `@Roles('owner','admin','OWNER','ADMIN')` as `cancel_payment`
 * (reactivating a cancelled order is an equally privileged reversal). Mirrors
 * `canCancelPaymentAsRole`'s exact permissive-when-unresolved pattern: a
 * caller that never resolved `ctx.roles` stays gated only by state —
 * `RolesGuard` remains the real enforcement point at the HTTP layer. */
export function canReactivateAsRole(
  order: ReactivationSnapshot,
  ctx: OrderActionRoleContext,
): OrderActionResult {
  if (ctx.roles && !isOwnerOrAdmin(ctx)) {
    return { enabled: false, reason: 'FORBIDDEN' };
  }
  return canReactivate(order);
}

/** `fast_track` — mirrors `OrderFlowService.fastTrackOrder`'s pre-flight
 * guards, in the SAME order it throws them: terminal state, then the
 * shipping-required-for-flow gate. `hasOrderItems` is resolved by the caller
 * (mirrors the web's `canFastTrack`'s `order_items.length > 0`). */
export interface FastTrackSnapshot {
  state: string;
  /** Reparto financiero: sin saldar mantiene fast_track bloqueado; saldado lo
   * habilita (el cobro se omite, solo avanza el ciclo de vida). */
  active_financial_split_id?: number | null;
  grand_total?: Prisma.Decimal | number | string | null;
  payments?: ReadonlyArray<{
    state: string;
    amount?: Prisma.Decimal | number | string;
    withheld_amount: Prisma.Decimal | number | string;
    gateway_response?: unknown;
  }>;
  refunds?: ReadonlyArray<{ state?: string | null; amount?: Prisma.Decimal | number | string }>;
  delivery_type?: string | null;
  shipping_method_id?: number | null;
  hasOrderItems?: boolean;
  payment_form?: string | null;
  order_items?: Parameters<typeof isEmptiedOrder>[0]['order_items'];
}
const FAST_TRACK_TERMINAL_STATES = new Set(['finished', 'cancelled', 'refunded']);
/** Mirrors `OrderFlowService`'s `SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES`
 * (fast-track's widened rule — pickup/dine_in orders never need a shipping
 * method, same as direct_delivery already didn't). Keep this literal set in
 * sync with that one; it isn't exported from the service. */
const FAST_TRACK_SHIPPING_EXEMPT_DELIVERY_TYPES = new Set(['pickup', 'direct_delivery', 'dine_in']);
export function canFastTrack(order: FastTrackSnapshot): OrderActionResult {
  if (FAST_TRACK_TERMINAL_STATES.has(order.state)) {
    return { enabled: false, reason: ErrorCodes.ORD_FAST_TRACK_INVALID_STATE_001.code };
  }
  if (isEmptiedOnlyCancelable(order)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_NO_ITEMS_001.code };
  }
  if (
    (!order.delivery_type || !FAST_TRACK_SHIPPING_EXEMPT_DELIVERY_TYPES.has(order.delivery_type)) &&
    !order.shipping_method_id
  ) {
    return { enabled: false, reason: ErrorCodes.ORD_SHIP_REQUIRED_FOR_FLOW_001.code };
  }
  if (order.active_financial_split_id && !isFinancialSplitSettled(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (!order.hasOrderItems) return { enabled: false };
  return { enabled: true };
}

/** `credit_payment` — mirrors `OrderFlowService.registerCreditPayment`'s own
 * guards (`payment_form !== '2'` / `remaining_balance <= 0` → 400), narrowed
 * to the two states the web actually offers the button in:
 * `pending_payment` (any credit order — a fresh credit sale always owes its
 * full balance) and `finished` (only once `remaining_balance > 0.01`, same
 * threshold the web uses to hide it once the last installment lands). */
export interface CreditPaymentSnapshot {
  state: string;
  payment_form?: string | null;
  remaining_balance?: Prisma.Decimal | number | string | null;
  order_items?: OrderActionSnapshot['order_items'];
}
export function canCreditPayment(
  order: CreditPaymentSnapshot & { active_financial_split_id?: number | null },
): OrderActionResult {
  if (order.payment_form !== '2') return { enabled: false };
  if (order.active_financial_split_id) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  // QUI-1311 — abonar una orden sin ítems la finalizaría con el dinero adentro.
  if (isEmptiedOrder(order)) {
    return { enabled: false, reason: ErrorCodes.ORD_EMPTIED_NO_ITEMS_001.code };
  }
  if (order.state === 'pending_payment') return { enabled: true };
  if (order.state === 'finished') {
    return { enabled: Number(order.remaining_balance ?? 0) > 0.01 };
  }
  return { enabled: false };
}

/** Fase 2 paso 6 (pos-draft-without-cash-session-plan) — en `pending_payment`
 * no-crédito con pago manual pendiente O saldo parcial (`remaining_balance >
 * 0`), el personal REGISTRA por `flow/pay` (`code: 'pay'`, la web lo rotula
 * "Registrar Pago") en vez de `confirm_payment`: `confirmPayment` rechaza al
 * personal en ese caso (`ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001`) y solo el
 * webhook confirma. Booleano de enrutamiento, no `OrderActionResult`: la fila
 * `pay` resultante sigue usando `...canPay(snapshot)` (gate de split y de
 * ya-pagado), igual que la rama `draft`/`created`.
 *
 * La detección manual es espejo byte-por-byte de
 * `isManualConfirmationPending` (`order-flow.service.ts`) — no se importa
 * porque el servicio importa este archivo (ciclo). Misma regla fail-closed:
 * sin método resoluble no clasifica. */
export interface ManualRegistrationSnapshot {
  state: string;
  remaining_balance?: Prisma.Decimal | number | string | null;
  payments?: ReadonlyArray<{
    state?: string | null;
    store_payment_method?: {
      system_payment_method?: {
        processing_mode?: string | null;
        type?: string | null;
      } | null;
    } | null;
  }>;
}
export function requiresPaymentRegistration(order: ManualRegistrationSnapshot): boolean {
  if (order.state !== 'pending_payment') return false;
  if (Number(order.remaining_balance ?? 0) > 0) return true;
  return (order.payments ?? []).some((payment) => {
    if (!payment || payment.state !== 'pending') return false;
    const system = payment.store_payment_method?.system_payment_method;
    if (!system || system.processing_mode === 'ON_DELIVERY') return false;
    return !['wallet', 'wompi', 'addi'].includes(system.type ?? '');
  });
}

// ---------------------------------------------------------------------------
// Dispatch/fulfillment flow — `dispatch_order` / `manual_ship` /
// `direct_deliver` / the `pending_payment`-side of `ready_for_pickup`.
//
// Pure mirror of the web's `isKitchenOrder` / `requiresDispatchFlow` /
// `canOfferDispatch` / `canGenerateRemision` computeds
// (order-details-page.component.ts). `isKitchenOrder` is an ASYNC fact the
// caller resolves (any order_item ever fired to the kitchen — a
// `kitchen_ticket_items` row exists for it, regardless of its current
// status); this file stays pure/synchronous.
//
// `processing`'s pre-existing `ready_for_pickup`/`ship_with_tracking` split
// (keyed off the ASSIGNED shipping method's `type` column) is a different,
// older signal and is intentionally left untouched in
// `OrderFlowService.getAvailableActions` — these new predicates are
// ADDITIVE, not a replacement.
// ---------------------------------------------------------------------------

export interface DispatchFlowSnapshot {
  state: string;
  delivery_type?: string | null;
  isKitchenOrder?: boolean;
  /** At least one fired line has not been handed off by KDS. */
  hasPendingKitchen?: boolean;
  /**
   * Lo mismo, visto por «Despachar»: el despacho puede entregar platos él mismo
   * (`kitchenDispatchBlocker`). Solo lo lee `canDispatchOrder`; sin él vale
   * `hasPendingKitchen`.
   */
  hasKitchenBlockingDispatch?: boolean;
}

export interface KitchenHandoffLine {
  cancelled_at?: Date | null;
  skip_kds?: boolean | null;
  products?: { product_type?: string | null } | null;
  kitchen_ticket_items?: ReadonlyArray<{ status: string }>;
  /** Order-item snapshot name, used only to build the `cancelled_ticket`
   * human message. Optional so existing call sites that never selected it
   * keep compiling — falls back to a generic label. */
  product_name?: string | null;
}

export interface KitchenHandoffContext {
  /** Whether the owning store currently has the `restaurant` industry
   * enabled (`storeIsRestaurant(store.industries)`). Gates ONLY the
   * "never fired" branch below — a line that already has a real kitchen
   * ticket (any status) always keeps blocking regardless of the store's
   * CURRENT industry flag, because a real kitchen ticket is historical
   * fact, not a config toggle. Defaults to `true` (today's behavior) when
   * a caller does not resolve it. */
  isRestaurant?: boolean;
}

export type KitchenHandoffReason = 'pending' | 'cancelled_ticket';

export interface KitchenHandoffBlocker {
  reason: KitchenHandoffReason;
  itemName: string;
}

/** H3 fix (kitchen hand-off gate regression): the whole-order dispatch/
 * deliver/finish/remisión guard used to fire unconditionally the moment a
 * `product_type='prepared'` line had no kitchen ticket, even for a store
 * that no longer has the `restaurant` industry enabled — a store that
 * dropped the industry but kept legacy `prepared`/`skip_kds:false` catalog
 * rows could never ship/deliver/finish/remisionar those orders again, `force`
 * included (the guard runs before any `force` check). Fix: the "never
 * fired" branch below only blocks when the store IS a restaurant; once a
 * real kitchen ticket exists for the line, its latest status is authoritative
 * independent of the store's current industry flag (a real ticket already
 * happened — turning the industry off after the fact does not un-fire it).
 *
 * Second, independent fix: a ticket whose latest status is `cancelled` used
 * to block with the same generic reason as a merely pending one. That is
 * indistinguishable to the operator (a KDS-cancelled ticket is a dead end —
 * resending or cancelling the item are the only ways out, not "wait for the
 * kitchen"). This now reports a distinct `cancelled_ticket` reason with the
 * item name so callers can render the specific message.
 *
 * Returns the FIRST blocking line found (order-scan order), or `null` when
 * nothing blocks. `hasKitchenLinesAwaitingHandoff` below is a boolean-only
 * wrapper kept for existing callers that only need the yes/no signal. */
export function kitchenHandoffBlocker(
  items: ReadonlyArray<KitchenHandoffLine>,
  ctx: KitchenHandoffContext = {},
): KitchenHandoffBlocker | null {
  const isRestaurant = ctx.isRestaurant ?? true;
  for (const item of items) {
    if (item.cancelled_at) continue;
    const latestTicketStatus = item.kitchen_ticket_items?.[0]?.status;
    if (latestTicketStatus != null) {
      // QUI-761 — an `expired` row (business day closed without delivery) is
      // terminal: it no longer holds the order back, so it can be finished.
      if (latestTicketStatus === 'delivered' || latestTicketStatus === 'expired') continue;
      const itemName = item.product_name || 'este producto';
      if (latestTicketStatus === 'cancelled') {
        return { reason: 'cancelled_ticket', itemName };
      }
      return { reason: 'pending', itemName };
    }
    if (isRestaurant && item.products?.product_type === 'prepared' && item.skip_kds !== true) {
      return { reason: 'pending', itemName: item.product_name || 'este producto' };
    }
  }
  return null;
}

/** Human message for the `cancelled_ticket` reason — the one case that needs
 * wording distinct from the error entry's generic `devMessage`. `pending`
 * keeps using the entry's own default message (`undefined` here means "no
 * override"). Centralized so `order-flow.service.ts` and
 * `dispatch-notes.service.ts` don't hand-duplicate the copy. */
export function describeKitchenHandoffBlocker(
  blocker: KitchenHandoffBlocker,
): string | undefined {
  if (blocker.reason === 'cancelled_ticket') {
    return `El plato "${blocker.itemName}" tiene su comanda cancelada en cocina: reenvíala a cocina o cancela el ítem antes de despachar.`;
  }
  return undefined;
}

/** A prepared line must reach the KDS hand-off before a whole-order dispatch.
 * A stocked prepared line explicitly sold with skip_kds bypasses the kitchen
 * only while it has no ticket. Once a ticket exists its latest status is
 * authoritative, even if skip_kds was subsequently changed. Boolean wrapper
 * over `kitchenHandoffBlocker` — see it for the restaurant-gating and
 * cancelled-ticket-reason rules. `ctx` is optional and defaults to
 * `{ isRestaurant: true }`, matching this function's historic (pre-H3-fix)
 * behavior for any caller that has not been updated to resolve the flag. */
export function hasKitchenLinesAwaitingHandoff(
  items: ReadonlyArray<KitchenHandoffLine>,
  ctx: KitchenHandoffContext = {},
): boolean {
  return kitchenHandoffBlocker(items, ctx) !== null;
}

const DELIVERED_BY_DISPATCH: Record<DeliverDishesPolicy, readonly string[]> = {
  off: [],
  ready: ['ready'],
  all: ['pending', 'in_preparation', 'ready'],
};

/** ¿El despacho entrega este plato? Manda su última fila de cocina. */
export function isDeliveredByDispatch(
  item: KitchenHandoffLine,
  policy: DeliverDishesPolicy,
): boolean {
  const status = item.kitchen_ticket_items?.[0]?.status;
  return !item.cancelled_at && status != null && DELIVERED_BY_DISPATCH[policy].includes(status);
}

export interface KitchenDispatchBlocker extends KitchenHandoffBlocker {
  /** Platos que frenan, para nombrarlos todos. `not_sent`: sin comanda. */
  dishes: Array<{ order_item_id: number | null; name: string; status: string }>;
}

/**
 * Compuerta de cocina SOLO para despachar: `kitchenHandoffBlocker` sobre lo que
 * el despacho no entrega por su cuenta. Con `off` es idéntica a ella. Un plato
 * que nunca se envió frena siempre: todavía no descontó sus insumos.
 */
export function kitchenDispatchBlocker(
  items: ReadonlyArray<KitchenHandoffLine & { id?: number }>,
  ctx: KitchenHandoffContext & { deliverDishes: DeliverDishesPolicy },
): KitchenDispatchBlocker | null {
  const held = items.filter((item) => !isDeliveredByDispatch(item, ctx.deliverDishes));
  const blocker = kitchenHandoffBlocker(held, ctx);
  if (!blocker) return null;
  const dishes = held
    .filter((item) => kitchenHandoffBlocker([item], ctx) !== null)
    .map((item) => ({
      order_item_id: item.id ?? null,
      name: item.product_name || 'este producto',
      status: item.kitchen_ticket_items?.[0]?.status ?? 'not_sent',
    }));
  return { ...blocker, dishes };
}

/** Error de la compuerta. Con el ajuste apagado, el mismo mensaje de siempre. */
export function kitchenDispatchError(
  blocker: KitchenDispatchBlocker,
  policy: DeliverDishesPolicy,
): VendixHttpException {
  const names = (wanted: (status: string) => boolean) =>
    blocker.dishes
      .filter((dish) => wanted(dish.status))
      .map((dish) => dish.name)
      .join(', ');
  const notSent = names((status) => status === 'not_sent');
  const notReady = names((status) => status !== 'not_sent' && status !== 'cancelled');
  const message =
    describeKitchenHandoffBlocker(blocker) ??
    (policy === 'off'
      ? undefined
      : [
          notReady && `Falta que la cocina marque listo: ${notReady}.`,
          notSent && `Falta enviar a cocina: ${notSent}.`,
        ]
          .filter(Boolean)
          .join(' '));
  return new VendixHttpException(ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS, message, {
    dishes: blocker.dishes,
  });
}

function normalizedDeliveryType(order: DispatchFlowSnapshot): string {
  return order.delivery_type || 'direct_delivery';
}
function requiresDispatchFlow(order: DispatchFlowSnapshot): boolean {
  return normalizedDeliveryType(order) === 'home_delivery';
}
function canOfferDispatchFlow(order: DispatchFlowSnapshot): boolean {
  return requiresDispatchFlow(order) || !!order.isKitchenOrder;
}
function canGenerateRemisionFlow(order: DispatchFlowSnapshot): boolean {
  if (normalizedDeliveryType(order) === 'direct_delivery') return false;
  return !order.isKitchenOrder || requiresDispatchFlow(order);
}
const DISPATCHABLE_ORDER_STATES = new Set(['pending_payment', 'processing']);

/** `dispatch_order` — the unified con/sin-remisión chooser button. Valid in
 * both `pending_payment` (dispatch before payment confirms/collects) and
 * `processing` (standard post-payment dispatch). */
export function canDispatchOrder(order: DispatchFlowSnapshot): OrderActionResult {
  if (!DISPATCHABLE_ORDER_STATES.has(order.state)) return { enabled: false };
  if (order.hasKitchenBlockingDispatch ?? order.hasPendingKitchen) return { enabled: false, reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code };
  return { enabled: canOfferDispatchFlow(order) && canGenerateRemisionFlow(order) };
}

/**
 * QUI-1460 — «Enviar» del listado: la misma regla de `dispatch_order`, y además
 * que quede algo por enviar (`createFromOrder` rechaza una orden ya remitida
 * por completo). La hoja la calcula de la fila: ninguna consulta extra.
 */
export function canSendFromList(
  order: Omit<DispatchFlowSnapshot, 'isKitchenOrder' | 'hasPendingKitchen'> & {
    dispatch_fulfillment?: string | null;
    order_items?: ReadonlyArray<KitchenHandoffLine> | null;
  },
  ctx: KitchenHandoffContext & { deliverDishes?: DeliverDishesPolicy },
): boolean {
  if (order.dispatch_fulfillment === 'full') return false;
  const items = order.order_items ?? [];
  return canDispatchOrder({
    state: order.state,
    delivery_type: order.delivery_type,
    isKitchenOrder: items.some((item) => (item.kitchen_ticket_items ?? []).length > 0),
    hasPendingKitchen:
      kitchenDispatchBlocker(items, { ...ctx, deliverDishes: ctx.deliverDishes ?? 'off' }) !== null,
  }).enabled;
}

/** `manual_ship` — `pending_payment` only: a shipping/direct-delivery/other
 * order that can offer dispatch but cannot generate a remisión (a kitchen
 * order not going home) ships directly instead of through the wizard. */
export function canManualShip(order: DispatchFlowSnapshot): OrderActionResult {
  if (order.state !== 'pending_payment') return { enabled: false };
  if (order.hasPendingKitchen) return { enabled: false, reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code };
  const delivery = normalizedDeliveryType(order);
  const isShippingDelivery =
    delivery === 'home_delivery' || delivery === 'direct_delivery' || delivery === 'other';
  return {
    enabled: canOfferDispatchFlow(order) && !canGenerateRemisionFlow(order) && isShippingDelivery,
  };
}

/** `ready_for_pickup` (pending_payment side) — a `pickup` order in
 * `pending_payment` always falls through to this fallback: `canGenerateRemisionFlow`
 * is structurally false for `pickup` whenever `isKitchenOrder` is true (so
 * `dispatch_order` never fires) and `isShippingDelivery` excludes `pickup` (so
 * `manual_ship` never fires either) — leaving this the only remaining option
 * for every pickup order, independent of kitchen status. Mirrors the web's
 * unconditional `else if (isPickup)` branch. Shares its action CODE with
 * `processing`'s pre-existing method-type-keyed `ready_for_pickup` (see file
 * header) — same label, two different eligibility rules per state. */
export function canReadyForPickupBeforePayment(order: DispatchFlowSnapshot): OrderActionResult {
  if (order.state !== 'pending_payment') return { enabled: false };
  if (order.hasPendingKitchen) return { enabled: false, reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code };
  return { enabled: normalizedDeliveryType(order) === 'pickup' };
}

/** `direct_deliver` — `processing` only, `pickup` only: the counter hand-off
 * for a kitchen order that needed dispatch handling (fired to the kitchen)
 * but will never generate a remisión (it isn't going home) — same
 * offer-without-remisión shape as `canManualShip`, just scoped to
 * `processing`/`pickup` instead of `pending_payment`. Self-caught fix
 * (order-truth-and-invoice-tz plan, test-writing pass): the original draft
 * ANDed with `canGenerateRemisionFlow` (same formula as `canDispatchOrder`),
 * which is structurally `false` for every kitchen `pickup` order — the ONLY
 * case `getAvailableActions` ever pushes this row for (see the
 * `offersDispatchFlow` gate in the `processing` branch) — so the action was
 * permanently disabled the one time it was ever shown. */
export function canDirectDeliver(order: DispatchFlowSnapshot): OrderActionResult {
  if (order.state !== 'processing') return { enabled: false };
  if (order.hasPendingKitchen) return { enabled: false, reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code };
  if (normalizedDeliveryType(order) !== 'pickup') return { enabled: false };
  return { enabled: canOfferDispatchFlow(order) && !canGenerateRemisionFlow(order) };
}

/** `collect_payment` — restores the web's removed `ship` button ("Pasar a
 * Cobro", commit cbebc40db8f). `pay` is structurally excluded from
 * `processing` (see `PAYABLE_STATES` above — `payOrder`'s own atomic claim
 * only accepts `draft`/`created`/`shipped`/`pending_payment`/`delivered`/
 * `finished` as the order's PRE-claim state, never `processing`), so a
 * `processing` order with NO dispatch/fulfillment flow at all —
 * `!canOfferDispatchFlow` (same formula `dispatch_order`/`direct_deliver`
 * use: not `home_delivery` AND never fired to the kitchen) — has no other
 * surface to reach `shipped` (where `pay` opens back up) than `shipOrder`.
 * Business rule from the owner: it must ALWAYS be possible to register a
 * payment on a non-finished order. Same split-lock gate as `canPay`. */
export function canCollectViaShip(
  order: OrderActionSnapshot & DispatchFlowSnapshot,
): OrderActionResult {
  if (order.state !== 'processing') return { enabled: false };
  if (canOfferDispatchFlow(order)) return { enabled: false };
  if (isFinancialSplitLocked(order)) {
    return { enabled: false, reason: FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED.code };
  }
  if (isOrderFullyPaid(toSettlementSnapshot(order))) {
    return { enabled: false, reason: ErrorCodes.ORD_PAY_ALREADY_PAID_001.code };
  }
  return { enabled: true };
}

// ---------------------------------------------------------------------------
// Item-level predicates
// ---------------------------------------------------------------------------

export interface OrderItemActionSnapshot {
  order_state: string;
  item_type?: string | null;
  product_type?: string | null;
  skip_kds?: boolean | null;
  /** QUI-999: where the line is fulfilled (`kds` | `stock` | `production`);
   * NULL for a legacy line. */
  fulfillment_destination?: string | null;
  delivered_at?: Date | string | null;
  cancelled_at?: Date | string | null;
  /** Latest (most recent) kitchen-ticket-item status for this order item,
   * when it was ever fired — mirrors `deliverOrderItem`'s
   * `kitchen_ticket_items[0].status` read. `undefined` for an item never
   * fired (a plain retail line). */
  latestKitchenStatus?: string | null;
  /** Whether the order has ANY settled payment — mirrors
   * `cancelOrderItem`'s `TABLE_SESSION_ITEM_NOT_REMOVABLE` guard. */
  orderHasSettledPayment?: boolean;
  /** QUI-1440 — resolved with `ordinaryCharge`: `false` = the account still has a
   * balance, so a delivered line is cancelled despite deposits or partial
   * payments. Unresolved means `true` (any payment blocks). */
  orderChargedInFull?: boolean;
  /** QUI-1210 — resolved by the caller: cancelling this line would leave the
   * net paid amount above the order total that remains. Only an order-detail
   * cancel tolerates a partial payment, and only while this is `false`.
   * Unresolved means `true` (historic behavior: any payment blocks). */
  cancelLeavesOrderOverpaid?: boolean;
  /** QUI-1210 — resolved with `isCreditSaleWithAbono`: the line of a credit
   * sale with an abono is neither cancelled nor has its delivery reversed
   * (`ORD_ITEM_CANCEL_CREDIT_PAID_001`). */
  creditSaleWithAbono?: boolean;
  /** QUI-1440 — open account of a hotel guest: its delivered lines are managed
   * from Hotelería (`assertNotLodgingFolioOrder`). */
  lodging_folio?: { id: number } | null;
  /** H3 fix — same restaurant gate as `kitchenHandoffBlocker`: only required
   * when the caller resolves it AND the line has no kitchen ticket yet.
   * Defaults to `true` (historic behavior) when unresolved. */
  isRestaurant?: boolean;
  /** Modo cocina de la tienda. `physical`: sin KDS, un plato con ticket
   * `pending`/`in_preparation` es entregable. Ausente/`virtual`: exige `ready`. */
  kitchen_mode?: KitchenMode;
  /** The order has a current sales document (`validated|sent|accepted|
   * rejected`): lines are frozen, corrections go through a credit note —
   * mirrors `assertOrderNotInvoiceLocked` (`ORD_INVOICED_LOCKED_001`). */
  invoiceLocked?: boolean;
}

const ITEM_UNDELIVERABLE_ORDER_STATES = new Set(['cancelled', 'refunded']);

/** `deliver` (item) — mirrors `OrderFlowService.deliverOrderItem`:
 *  - a `prepared` item needs its latest kitchen-ticket-item `ready`.
 *  - QUI-761 P2-1 (Rafael, option B): a latest row `expired` is deliverable
 *    like `ready` (order and table/tab), even though the kitchen never
 *    marked it ready; the KDS row stays `expired`.
 *  - B1b NEW: the order itself must not be `cancelled`/`refunded` — voided
 *    money/inventory should never be able to mark a line "delivered" after
 *    the fact.
 */
export function canDeliverItem(item: OrderItemActionSnapshot): OrderActionResult {
  if (ITEM_UNDELIVERABLE_ORDER_STATES.has(item.order_state)) {
    return { enabled: false, reason: ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE.code };
  }
  if (item.delivered_at) {
    // Idempotent per `deliverOrderItem` — already delivered reads as done,
    // not as blocked.
    return { enabled: true };
  }
  // `order_items.item_type` is normally `physical` even for a prepared
  // product. A stock-backed plate explicitly marked skip_kds may bypass the
  // kitchen only if it has no ticket; an existing ticket always wins. H3 fix:
  // the "no ticket yet" requirement (`item_type`/`product_type==='prepared'`)
  // only applies to a restaurant store — a store that dropped the industry
  // but kept legacy prepared/skip_kds:false catalog rows must still be able
  // to deliver them. A line that already has a real ticket keeps requiring
  // `ready` regardless of the store's current industry flag.
  const isRestaurant = item.isRestaurant ?? true;
  // QUI-999: the KDS does not manage a line sent to stock or to production, nor
  // a legacy line explicitly marked `skip_kds`; it follows the non-KDS rule
  // even when it persists `item_type: 'prepared'` (tables, item changes).
  const notKdsManaged =
    item.fulfillment_destination === 'stock' ||
    item.fulfillment_destination === 'production' ||
    (item.fulfillment_destination == null && item.skip_kds === true);
  const requiresKitchen =
    item.latestKitchenStatus != null ||
    (isRestaurant &&
      !notKdsManaged &&
      (item.item_type === 'prepared' || (item.product_type === 'prepared' && !item.skip_kds)));
  const physicalDeliverable =
    item.kitchen_mode === 'physical' &&
    (item.latestKitchenStatus === 'pending' ||
      item.latestKitchenStatus === 'in_preparation');
  // QUI-761 P2-1 (decisión de Rafael, opción B) — `expired` (business day
  // closed without delivery) is deliverable from the order like `ready`: the
  // kitchen can no longer mark it ready, so the waiter's delivery is the fact
  // that closes the line. Accepted consequence: the dish ends delivered even
  // though the kitchen never marked it ready. Resend and cancel stay available.
  const kitchenHandedOff =
    item.latestKitchenStatus === 'ready' || item.latestKitchenStatus === 'expired';
  if (requiresKitchen && !kitchenHandedOff && !physicalDeliverable) {
    return { enabled: false, reason: ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE.code };
  }
  return { enabled: true };
}

/** `cancel` (item) — mirrors `OrderFlowService.cancelOrderItem`'s top-level
 * guards (order state + settlement + already-delivered). Fired-kitchen
 * disposition (reuse/waste) is a service-side branch, not a policy gate. */
export function canCancelItem(item: OrderItemActionSnapshot): OrderActionResult {
  if (['finished', 'cancelled', 'refunded'].includes(item.order_state)) {
    return { enabled: false, reason: 'ORD_ITEM_CANCEL_STATE_001' };
  }
  if (item.creditSaleWithAbono) {
    return { enabled: false, reason: ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001.code };
  }
  if (item.orderHasSettledPayment && (item.cancelLeavesOrderOverpaid ?? true)) {
    return { enabled: false, reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' };
  }
  if (item.invoiceLocked) {
    return { enabled: false, reason: 'ORD_INVOICED_LOCKED_001' };
  }
  if (item.delivered_at) {
    return { enabled: false, reason: 'ITEM_ALREADY_DELIVERED' };
  }
  return { enabled: true };
}

/** QUI-1210 — net paid (settled − completed refunds) left above the order
 * total once `lineGross` (the line's total with tax) leaves the order. Used
 * for `cancelLeavesOrderOverpaid` (read path) and, with `lineGross = 0` on
 * the recalculated order, by `cancelOrderItem` inside its transaction. */
export function orderOverpaidAfterRemoving(
  order: Pick<OrderActionSnapshot, 'grand_total' | 'payments' | 'refunds'>,
  lineGross: number,
): boolean {
  const settlement = toSettlementSnapshot(order as OrderActionSnapshot);
  const netPaid = getSettledOrderAmount(settlement).minus(getCompletedRefundAmount(settlement));
  const remaining = Number(order.grand_total ?? 0) - lineGross;
  return netPaid.toNumber() > remaining + 0.01;
}

/**
 * QUI-1440 — lo que ya se cobró de los productos. Un anticipo de reserva o de
 * estación sin aplicar (`liveAdvanceIds`) sigue siendo del cliente: no los paga.
 * `charged_in_full` = lo que sale se devuelve con Reembolso, no se cancela.
 * `routeWriteOff`: una ruta quitó del saldo lo que no entregó (`ROUTE_WRITE_OFF_WHERE`).
 * El total no bajó, así que ya no dice cuánto se debe y recalcular desde las líneas
 * revive esa deuda: con dinero recibido, lo entregado se reembolsa.
 */
export function ordinaryCharge(
  order: Pick<OrderActionSnapshot, 'grand_total' | 'tip_amount' | 'payments' | 'refunds'>,
  liveAdvanceIds: ReadonlyArray<number> = [],
  routeWriteOff = false,
): { paid: number; charged_in_full: boolean } {
  const live = new Set(liveAdvanceIds);
  const payments = (order.payments ?? []).filter((p) => p.id == null || !live.has(p.id));
  const paid = getPaidTowardSale(toSettlementSnapshot({ ...order, payments })).toNumber();
  return {
    paid,
    charged_in_full:
      order.grand_total == null ||
      (hasSettledPayment({ payments }) &&
        (routeWriteOff || paid >= Number(order.grand_total) - 0.01)),
  };
}

/** QUI-1440 — lo que una ruta condonó por no entregado, para contarlo dentro de la lectura de la orden. */
export const ROUTE_WRITE_OFF_WHERE = {
  event_type: 'balance_adjusted',
  amount: { gt: 0 },
} satisfies Prisma.order_eventsWhereInput;

/** `reverse_delivered` (item) — mirrors
 * `OrderFlowService.cancelDeliveredOrderItem`. */
export function canReverseDeliveredItem(item: OrderItemActionSnapshot): OrderActionResult {
  if (['cancelled', 'refunded', 'finished'].includes(item.order_state)) {
    return { enabled: false, reason: 'ORD_ITEM_CANCEL_STATE_001' };
  }
  if (item.lodging_folio && item.order_state === 'draft') {
    return { enabled: false, reason: 'ORD_RESERVATION_LOCKED_001' };
  }
  if (item.cancelled_at) {
    return { enabled: false, reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' };
  }
  if (item.creditSaleWithAbono) {
    return { enabled: false, reason: ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001.code };
  }
  if (item.orderHasSettledPayment && item.orderChargedInFull !== false) {
    return { enabled: false, reason: 'ORD_ITEM_CANCEL_PAID_001' };
  }
  if (item.invoiceLocked) {
    return { enabled: false, reason: 'ORD_INVOICED_LOCKED_001' };
  }
  if (!item.delivered_at) {
    return { enabled: false, reason: 'TABLE_SESSION_ITEM_NOT_REMOVABLE' };
  }
  return { enabled: true };
}

/** `resend` (item, KDS) — self-contained mirror of the frontend's
 * `canResendOrderItem` (`can-resend.ts`), which in turn mirrors the real
 * gate in `KitchenFireService.resendOrderItems`
 * (`KITCHEN_FIRE_NOT_RESENDABLE`). That controller/service pair lives
 * outside this step's file scope, so this predicate is a read-only parity
 * mirror, not a shared import — keep it in sync if the KDS resend rule
 * changes. */
export function canResendItem(item: OrderItemActionSnapshot): OrderActionResult {
  if (item.item_type !== 'prepared') return { enabled: false };
  if (!item.latestKitchenStatus) return { enabled: false };
  // QUI-761 r4 P1-1 — the service fact vetoes, not only the KDS row: with
  // option B a line delivered by the waiter keeps its KDS row `expired`, so
  // `delivered_at` is the only proof the customer already has the dish.
  // Exception: the post-cancel remake (only reachable on a `cancelled`
  // order, gated by its persisted decision in `resendOrderItems`).
  if (item.delivered_at != null && item.order_state !== 'cancelled') {
    return { enabled: false, reason: 'KITCHEN_FIRE_NOT_RESENDABLE' };
  }
  // QUI-761 P3-5 — resending a line whose latest row is `expired` and that
  // was NOT delivered is allowed on purpose: it is the recovery path for a
  // dish whose business day closed without delivery (the waiter may also
  // deliver it directly, P2-1). The resend creates a new ticket; the expired
  // row stays as history. Rows `delivered`/`cancelled` veto too.
  if (['delivered', 'cancelled'].includes(item.latestKitchenStatus)) {
    return { enabled: false, reason: 'KITCHEN_FIRE_NOT_RESENDABLE' };
  }
  return { enabled: true };
}

export const ITEM_ACTION_PREDICATES = {
  deliver: canDeliverItem,
  cancel: canCancelItem,
  reverse_delivered: canReverseDeliveredItem,
  resend: canResendItem,
} as const;

export function computeItemActions(
  item: OrderItemActionSnapshot,
): Array<{ code: keyof typeof ITEM_ACTION_PREDICATES } & OrderActionResult> {
  return (Object.keys(ITEM_ACTION_PREDICATES) as Array<keyof typeof ITEM_ACTION_PREDICATES>).map(
    (code) => ({ code, ...ITEM_ACTION_PREDICATES[code](item) }),
  );
}

// ---------------------------------------------------------------------------
// computeOrderActions — pure, reusable by other callers (e.g. `orders
// .service.ts`) without re-querying. This intentionally returns the SUBSET
// of actions whose eligibility depends only on the snapshot fields above; it
// mirrors (but does not replace) `OrderFlowService.getAvailableActions`,
// which still owns state-specific labels, `assign_shipping`/
// `ready_for_pickup`/`ship_with_tracking` branching and the final response
// shape for the HTTP surface.
// ---------------------------------------------------------------------------

export interface ComputedOrderAction extends OrderActionResult {
  code: 'pay' | 'cancel_payment' | 'cancel' | 'refund' | 'assign_shipping' | 'confirm_delivery';
}

export function computeOrderActions(
  order: OrderActionSnapshot,
  ctx: OrderActionRoleContext = {},
): ComputedOrderAction[] {
  return [
    { code: 'pay', ...canPay(order) },
    { code: 'cancel_payment', ...canCancelPaymentAsRole(order, ctx) },
    { code: 'cancel', ...canCancel(order) },
    { code: 'refund', ...canRefund(order) },
    { code: 'assign_shipping', ...canAssignShipping(order) },
    { code: 'confirm_delivery', ...canConfirmDelivery(order) },
  ];
}

/**
 * QUI-920: Canonical fingerprint for a single pending order row.
 * Consistent across SessionsService, OrdersBulkService, and OrderFlowService.
 */
export function computePendingOrderFingerprint(
  order: {
    id: number;
    state: string;
    remaining_balance?: Prisma.Decimal | number | string | null;
  },
  version: string | null,
): string {
  const balance = Number(order.remaining_balance ?? 0);
  return createHash('sha256')
    .update(`${order.id}:${order.state}:${balance.toFixed(2)}:${version ?? ''}`)
    .digest('hex');
}

/**
 * QUI-920: Canonical global session fingerprint across all pending orders in a cash session.
 * Consistent across SessionsService.getPendingOrders and SessionsService.closeSession.
 */
export function computePendingSessionFingerprint(
  orders: Array<{
    id: number;
    state: string;
    remaining_balance?: Prisma.Decimal | number | string | null;
    updated_at?: Date | string | null;
  }>,
): string {
  const hash = createHash('sha256');
  for (const order of orders) {
    const balance = Number(order.remaining_balance ?? 0);
    const version =
      order.updated_at instanceof Date
        ? order.updated_at.toISOString()
        : typeof order.updated_at === 'string'
          ? order.updated_at
          : '';
    hash.update(`${order.id}:${order.state}:${balance.toFixed(2)}:${version}\n`);
  }
  return hash.digest('hex');
}

