import { COUNTER_SALE_WHERE, isCounterSale, type SaleLaneOrder } from '../shared/sale-lane.util';
import { currentCollectorUserId } from '../../sellers/payment-collector.util';
import { chargeSavedOrderWithSeller, readSellerCodePolicy } from '../../sellers/pos-seller.util';
import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../dispatch-notes/utils/return-replacement.util';
import {
  LEFT_TO_DISPATCH_LINE_SELECT,
  LEFT_TO_DISPATCH_NOTE_SELECT,
  linesLeftToDispatch,
} from '../../dispatch-notes/utils/pending-order-lines.util';
import { assertNoLiveDepositAdvance as assertNoLiveDepositAdvanceOf, hasLiveDepositAdvance, liveDepositAdvanceIds } from './utils/deposit-advance-guard.util';
import { ORDER_ITEM_CANCELLED_EVENT, OrderItemCancelledEvent } from './order-item-cancelled.event';
import { isDepositAdvancePayment } from '../../service-deposits/deposit-advance-payment.util';
import {
  PRODUCTION_SALE_CANCELLED_EVENT,
  requestProductionSaleSync,
  type ProductionSaleCancelledOutcome,
} from '../../production/production-sale-sync';
import { findProductionOrderForLine } from '../../production/production-order-pairing.util';
import { assertComboRestockSupported } from './utils/combo-restock.util';
import { assertNotLodgingFolioOrder } from '../shared/lodging-folio-policy';
import { activeStopWhere } from '../../dispatch-routes/utils/active-stop';
import {
  loadReturnRefunds,
  manualPartId,
  refundsByReturn,
  returnDebtCents,
} from '../../dispatch-routes/undelivered-returns/undelivered-return-money.util';
import {
  assertNoActiveFinancialSplit,
  isFinancialSplitSettled,
} from '../shared/financial-split-policy';
import { isCouponExhausted, isPendingDigitalCharge, isPendingOnDelivery } from '../shared/pending-charge-block.util';
import {
  PaymentRemainder,
  RETAINED_TOLERANCE,
  continuationDeliveryType,
  findOrderLinks,
  hasPendingRefund,
  isEmptiedOrder,
  isLineClosed,
  remaindersByPayment,
  retainedMoney,
  returnedRefunds,
} from '../shared/emptied-order.util';
import { lockOrderLifecycle } from './order-lifecycle-lock.util';
import { unitsNeverOut, withReturnedUnits } from '../../inventory/shared/helpers/partially-dispatched-lines.helper';
import { restockAtSoldCost, restockLeafAtCost } from '../../inventory/shared/helpers/restock-at-sold-cost.helper';
import {
  ORDER_ITEM_RESTOCK_COST_EVENT,
  type OrderItemRestockCostEvent,
} from '../shared/refund-restock-cost.event';
import {
  assertCreditSaleTakesPayments,
  assertNotCancelledCreditSale,
} from './credit-sale-closed.util';
import { tableLineSentOrDelivered } from '../../tables/utils/table-line-remove-block.util';
import { serviceBudgetBlocks } from '../utils/service-budget-cap.util';
import { lineConsumesOwnStock } from '../utils/resolve-line-destination.util';
import { loadComboLeaves, type ComboLeaf } from '../../inventory/shared/helpers/combo-availability.helper';
import {
  getCancellationBlocker,
  SETTLED_PAYMENT_STATES,
  CANCELABLE_ORDER_STATES,
  hasNonDirectSettledPayment,
  FULFILLED_PAYMENT_CANCELABLE_STATES,
  PAYMENT_CANCELABLE_STATES,
} from './order-cancellation-policy.util';
import {
  canPay,
  canConfirmPayment,
  canCancelPayment,
  canCancelPaymentAsRole,
  canRefund,
  REFUNDABLE_ORDER_STATES,
  isPreDeliveryRefundState,
  isCreditSaleWithAbono,
  orderOverpaidAfterRemoving,
  ordinaryCharge,
  ROUTE_WRITE_OFF_WHERE,
  canCancel,
  canAssignShipping,
  canConfirmDelivery,
  canDeliverItem,
  canEditOrder,
  getEmptiedCancelBlocker,
  isEmptiedOnlyCancelable,
  pushEmptiedOrderExits,
  canReactivateAsRole,
  canFastTrack,
  canCreditPayment,
  requiresPaymentRegistration,
  canDispatchOrder,
  canManualShip,
  canReadyForPickupBeforePayment,
  canDirectDeliver,
  canCollectViaShip,
  hasKitchenLinesAwaitingHandoff,
  kitchenDispatchBlocker,
  computePendingOrderFingerprint,
  describeKitchenHandoffBlocker,
  kitchenHandoffBlocker,
  getUnpaidBalanceForFinish,
  isValuelessOrder,
  isZeroTotalOrder,
  isZeroTotalFinishCandidate,
  hasLiveOrderLine,
  canFinishZeroTotalOrder,
  OrderActionSnapshot,
} from './order-action-policy.util';
import { findZeroTotalDraftOwner } from './utils/zero-total-draft-owner.util';
import {
  OrderDeliverySyncDirection,
  resolveOrderDeliverySync,
} from './order-delivery-sync.util';
import {
  ORDER_BALANCE_CHANGED_EVENT,
  ORDER_ITEMS_CHANGED_EVENT,
  ORDER_PAYMENTS_CHANGED_EVENT,
  OrderSseService,
} from '../services/order-sse.service';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { assertCanConfirmTablePayments } from '../../payments/utils/payment-confirm-permission.util';
import { ModuleRef } from '@nestjs/core';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import {
  assertOrderNotInvoiceLocked,
  findReopenInvoiceBlock,
  findReplacementInvoiceBlock,
  isOrderInvoiceLocked,
} from '../utils/invoice-lock.util';
import { hasUndeliveredDispatchNote } from '../utils/undelivered-dispatch-note.util';
import { hasOpenServiceSession } from '../utils/open-service-session.util';
import { findUncreditedInvoices } from '../utils/uncredited-invoices.util';
import { nextPosOrderNumber } from '../utils/pos-order-number.util';
import { Prisma, order_delivery_type_enum, order_state_enum, payment_methods_type_enum, payments_state_enum } from '@prisma/client';
import { createHash } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import {
  assertTipAllowed,
  percentageTipAmount,
  resolveTip,
  resolveTipPolicy,
} from '@common/utils/tip.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { markPaymentApplied } from 'src/common/errors/mark-payment-applied.util';
import type { ErrorCodeEntry } from 'src/common/errors/error-codes';
import { FinancialSplitErrors } from 'src/common/errors/financial-split-error-codes';
import {
  PayOrderDto,
  PaymentType,
  ShipOrderDto,
  DeliverOrderDto,
  CancelOrderDto,
  CancelPaymentDto,
  FastTrackOrderDto,
  ReactivateOrderDto,
} from './dto';
import { SettingsService } from '../../settings/settings.service';
import {
  DEFAULT_ECOMMERCE_AUTO_EMIT,
  DEFAULT_POS_AUTO_EMIT,
} from '../../settings/interfaces/store-settings.interface';
import {
  POS_SALE_COMPLETED_EVENT,
  PosSaleCompletedEvent,
} from '../../invoicing/pos/pos-sale-completed.event';
import { isPresentialPosSale } from '../../invoicing/pos/presential-pos-sale';
import { UNLINKED_SALE_NOTES_PREFIX } from '../../cash-registers/sessions/session-refunds.util';
import { SessionsService } from '../../cash-registers/sessions/sessions.service';
import {
  MovementsService,
  ORDER_CANCELLED_MOVEMENT_REFERENCE,
  actorFallbackNote,
  type SaleActor,
} from '../../cash-registers/movements/movements.service';
import {
  API_REVERSIBLE_REFUND_PROCESSORS,
  CASH_PAYMENT_TYPES,
} from './services/refund-channel.util';
import {
  OPEN_GATEWAY_REFUND_STATES,
  paymentFullyReturned,
  RETURNED_PAYMENT_REFUND_SELECT,
} from '../../payments/utils/gateway-refund-claim.util';
import { shouldRecordCashMovement } from '../../cash-registers/movements/cash-movement-policy.util';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import {
  DELIVERED_STOCK_COST_EVENTS,
  DELIVERED_STOCK_COST_KEY,
  deliveredStockCostOf,
} from '../../inventory/shared/helpers/delivered-stock-cost.helper';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import {
  StockValidatorService,
  type InsufficientStockItem,
} from '../../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';
import { runStockBatch, stockBatchOf } from '../../inventory/shared/helpers/stock-batch.helper';
import type { StoreSettings } from '../../settings/interfaces/store-settings.interface';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { stripBookingMarker } from '@common/utils/booking-note-marker.util';
import { OrderEtaService } from '../services/order-eta.service';
import {
  ITEM_DELIVERY_NOTE,
  SPLIT_ACCOUNTS_SALE_NOTE,
} from '../shared/booked-sale-cost.util';
import { addReturnedCosts, returnedTotal, type CostExit } from '../shared/cost-exit';
import {
  returnedLeafCost,
  returnedParts,
  type ReturnedPart,
} from '../shared/returned-parts.util';
import {
  restockedDecisionUnits,
  restockStockLineAddons,
} from '../../kitchen-fire/addon-return';
import { requestAutoDelivery, type AutoDeliveryTrigger } from '../../kitchen-fire/auto-delivery.util';
import { KitchenFireService } from '../../kitchen-fire/kitchen-fire.service';
import { DELIVERY_REOPENED_ACTION } from '../../kitchen-fire/kds-delivery.util';
import { resolveKitchenMode } from '../../kitchen-fire/kitchen-mode.util';
import { loadDeliverDishesPolicy } from '../../settings/utils/dispatch-kitchen-policy.util';
import {
  autoFireSourceOf,
  autoFiresSource,
  correctPaperLineInTx,
  queueCorrectionInTx,
  requestKitchenAutoFire,
  requestKitchenPrint,
  unsentDishesWhere,
} from '../../kitchen-fire/kitchen-auto-fire.util';
import {
  KitchenDetailChanges,
  queueDetailCorrectionsInTx,
  visibleNote,
  writeItemNoteInTx,
} from '../../kitchen-fire/kitchen-detail-correction.util';
import { kitchenTicketStatusTimes } from '../../kitchen-fire/kitchen-ticket-times.util';
import { kitchenCorrectionDocumentId } from '../../kitchen-fire/kitchen-correction-document.util';
import { loadKitchenPaper, type KitchenPaper } from '../../kitchen-fire/kitchen-paper.util';
import {
  PARTIAL_DISPOSITION_ACTION,
  proportionalPartialLeaves,
} from '../../kitchen-fire/partial-disposition.util';
import {
  partialCancelBlockReason,
  splitLineForPartialCancel,
  type PartialCancelSplit,
} from './utils/partial-cancel.util';
import {
  closeSupersededKitchenRows,
  findLinesAwaitingKitchenDelivery,
} from '../../kitchen-fire/kitchen-superseded-rows.util';
import { deriveDeliveryType } from '../../shipping/shipping-derivation.util';
import { ShippingTaxService } from '../../shipping/services/shipping-tax.service';
import { ShippingCalculatorService } from '../../shipping/shipping-calculator.service';
import { shippingQuoteItemsOf } from '../../shipping/shipping-quote-items.util';
import {
  EMPTY_SHIPPING_TAX,
  prorateShippingTaxRefundCents,
  type ShippingTaxSnapshot,
} from '../../shipping/utils/shipping-tax.util';
import {
  AuditService,
  AuditResource,
} from '@common/audit/audit.service';
import { COMPLETED_REFUNDS_NET_SELECT, REFUND_ITEMS_NET_SELECT } from '../shared/refund-cancelled-lines.util';
import { REFUND_LEDGER_STATES } from './services/refund-calculation.service';
import {
  RefundFlowService,
  type CancellationLegRefundResult,
  type CancellationPendingLeg,
  type CancellationRefundOutcome,
} from './services/refund-flow.service';
import {
  forgivenByRoute,
  getCompletedRefundAmount,
  getPaidTowardSale,
  getSettledOrderAmount,
  isOrderFullyPaid,
} from '../../payments/services/payment-validator.service';
import {
  paymentWithheldDecimal,
  settledPaymentDecimal,
} from '../../payments/utils/payment-settled-amount.util';
import {
  normalizePaymentLegs,
  type NormalizedLeg,
  type PaymentLegMethodInfo,
} from '../../payments/utils/payment-legs.util';
import {
  linesInCreditSale,
  partialUnitsInCreditSale,
  stillOwedCancellations,
  pendingRefundConcepts,
  splitRefundByPending,
  tipInCreditSale,
  totalsAfterRefund,
  type SoldLine,
} from '../shared/cancellation-refund-split.util';
import {
  buildTaxBreakdown,
  scaleBreakdownToTotal,
} from '../../../../common/interfaces/tax-breakdown.interface';
import { isAddiReturnAsking } from '../../payments/utils/addi-attempt.util';
import { bookEmptiedOrderPayment } from '../../payments/utils/emptied-order-payment.util';
import { PaymentError, LEGACY_TO_NEW } from '../../payments/utils/payment-errors';
import {
  buildCreditPaymentLegs,
  CREDIT_DISCARD_SOURCE,
  CREDIT_EXPIRED_SOURCE,
  CREDIT_ONLINE_PENDING_STATES,
  belongsToSale,
  creditMoneyCents,
  creditPendingSurplus,
  creditUnappliedAmount,
  customerCreditAmount,
  isLateUnappliedPayment,
  LATE_APPROVAL_REASON,
  wasCreditOnlineApproved,
  fromCents,
  pendingCreditOnlineCents,
  readCreditOnlineLeg,
  readCreditOnlineNextStep,
  sumLegCents,
  SURPLUS_ABONO_REFERENCE,
  toCents,
  type CreditLegMethod,
  type CreditOnlineLegMarker,
  type CreditPaymentLeg,
} from '../../payments/utils/credit-payment-legs.util';
import {
  assertWithinCreditBalance,
  givenBackCents,
  syncOrderBalanceFromPayments,
  withCreditReceivable,
} from '../../payments/utils/order-balance-sync.util';
import { syncPendingDeliveryCharge } from '../shared/returned-money.util';
import type { PaymentResult } from '../../payments/interfaces';
import type { TableSessionsService } from '../../tables/table-sessions.service';
import type { KeptCouponResult, OpenOrderCoupon } from '../../promotions/open-order-promotion.service';
import { WalletBalanceService } from '../../wallet/services/wallet-balance.service';
import { PaymentGatewayService } from '../../payments/services/payment-gateway.service';
import { OrderHistoryService } from '../order-history/order-history.service';
import type { ItemDeliveryOrigin, OrderEventSource } from '../order-history/order-history.types';
import {
  prorateWithholdingLines,
  resolvePaymentReceivedSaleFields,
  readRecognizedSale,
  withRecognizedSale,
  type PaymentReceivedSaleFields,
} from '../../payments/utils/payment-sale-share.util';
import {
  BOOKED_SALE_CORRECTED,
  type BookedSale,
  type BookedSaleCorrectedEvent,
  correctBookedSale,
  readBookedSale,
} from '../../payments/utils/booked-sale-correction.util';
import { resolveDispatchPaymentSale } from './utils/dispatch-payment-sale.util';
import {
  routeUndeliveredAmount,
  routeUndeliveredEntries,
} from '../../payments/utils/route-undelivered-payment.util';
import {
  CARD_TERMINAL_DUE_ORDER_SELECT,
  resolveCardTerminalDue,
} from '../../dispatch-routes/utils/card-terminal-due';
import {
  chargedTipField,
  resolveChargedTips,
  tipRemovedByVoid,
} from '../../payments/utils/payment-charged-tip.util';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { resolvePaymentInvoiceBranch } from '../../accounting/auto-entries/payment-invoice-branch.util';
import { buildOrderSaleTaxPayload } from '../../payments/utils/order-sale-tax-payload.util';
import { totalRefundedTipCents } from './utils/refund-tip.util';
import { buildPaymentReceivedEvents } from '../../payments/utils/payment-received-event.util';
import { resolveOrderLineTaxTotal, roundMoney2 } from '../../taxes/utils/final-price.util';
import {
  WithholdingFlowService,
  type WithholdingResolution,
} from '../../withholding-tax/withholding-flow.service';
import { mergeStoreSettingsWithDefaults } from '../../settings/defaults/default-store-settings';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { releaseOrderPromotionUsage } from '../../promotions/promotion-usage.util';
import { isUnpaidAddiOrder, releaseOrderCouponUse, retakeOrderCouponUse } from '../../coupons/coupon-usage.util';
import {
  claimLoyaltyRewardInTx,
  releaseCancelledLoyaltyRewardInTx,
  releaseLoyaltyRewardInTx,
} from '../../loyalty/rewards/loyalty-reward-claim.util';
import { OrderLineBookingsService } from '../../reservations/order-line-bookings.service';
import { resolveTransferVerification } from '../../payment-validation/transfer-verification.settings';
import {
  closedReportPayload,
  evidenceFromReport,
  isReportedAtTable,
  isReportedPayment,
  matchReportsToLegs,
  reportedMark,
  settleReportsWithPayments,
  type ReportEvidence,
} from '../../reported-payments/reported-payment.util';
import {
  awaitingBankAmount,
  cancelRejectedAwaitedTransfers,
  isAwaitedTablePayment,
  isAwaitingBank,
  isRejectedAwaitedTransfer,
  withBankRejection,
} from '../../payment-validation/awaited-transfer.util';

type OrderState = order_state_enum;

/** QUI-1287 — intento de abono: clave con alcance de orden y huella de sus montos. */
interface CreditPaymentAttempt {
  key: string;
  fingerprint: string;
}

/** Deshace la transacción de un abono repetido cuyo primer envío ya guardó. */
class CreditPaymentReplay extends Error {
  constructor(readonly payment: { gateway_response?: unknown }) {
    super('credit payment already registered');
  }
}

/**
 * B07/B11 — `_flow_metadata.finish_pending_after_payment`: the money is firm
 * but the closing step after it failed on infrastructure. `pay_finish` is a
 * `flow/pay` whose `processing → finished` write failed; `table_settlement` is
 * a staff-confirmed table payment whose settlement failed; `paid_by_cancel`
 * (QUI-1440) is a sale left fully paid by cancelling a delivered product: it is
 * written BEFORE closing, in the transaction that decides it. Consumed by
 * `OrderFlowService.resumeFinishPendingAfterPayment` (immediately and from
 * `FinishPendingSweepJob`); cleared to `null` once resolved.
 */
export interface FinishPendingAfterPaymentMarker {
  kind: 'pay_finish' | 'table_settlement' | 'paid_by_cancel';
  at: string;
  /** `paid_by_cancel` — someone is closing the sale since this moment. */
  claimed_at?: string;
  payment_ids: number[];
  user_id: number | null;
  settled_balance?: { total_paid: number; remaining_balance: number };
  void_marker_ids?: number[];
  deferred_cash_signal_id?: number | null;
  from_state?: string | null;
  error: string;
  /** R3 #2 — failed sweep retries so far; escalated at FINISH_PENDING_MAX_ATTEMPTS. */
  attempts?: number;
  last_error?: string;
}

/** R3 #2 — sweep retries (one per ≥5 min tick, ~1 h) before the order is
 * taken off the sweep and left for manual review. */
export const FINISH_PENDING_MAX_ATTEMPTS = 12;

/** QUI-1440 — un cobro o un cierre más viejo que esto ya no está en curso. */
const SALE_CLOSE_WINDOW_MS = 2 * 60_000;
/** Cuenta que nadie ha cobrado del todo: el cierre la toma como la toma un cobro. */
const UNSOLD_ORDER_STATES: ReadonlySet<string> = new Set(['draft', 'created', 'pending_payment']);
/** Venta en curso: pagada, conserva su estado o sigue hacia `finished`. */
const ONGOING_SALE_STATES: ReadonlySet<string> = new Set(['processing', 'shipped', 'delivered']);

type CashSessionFinishSelection = {
  id: number;
  version: string;
  fingerprint: string;
};
type DraftReservationKey = {
  productId: number;
  variantId: number | undefined;
  locationId: number;
  /** Stock units THIS claim added on top of whatever was already reserved
   * for the order/identity. Bounds `compensateClaimedDraftPayment`'s release
   * so a failed payment never releases an older reservation on the order
   * (docs/plans/no-overselling-stock-guard-plan.md step 4). */
  quantity: number;
};

export type OrderItemCancellationType =
  | 'before_fire'
  | 'after_fire_waste'
  | 'after_fire_reused';

/** Motivo por el que una línea no se puede cancelar (sin lanzar). */
export interface OrderItemCancelBlock {
  code: ErrorCodeEntry;
  message: string;
  /** `delivered` se evalúa antes del motivo; `cancellation_type` después. */
  phase?: 'delivered' | 'cancellation_type';
  /** Razón de la guarda de orden (pagada / estado terminal); la usan quienes reescriben el mensaje. */
  reason?: 'paid' | 'terminal_state';
}

const ORDER_ITEM_CANCEL_SELECT = {
  id: true,
  product_id: true,
  product_variant_id: true,
  quantity: true,
  stock_units_consumed: true,
  product_name: true,
  inventory_consumed_at_fire: true,
  inventory_committed: true,
  addons_consumed_at: true,
  fulfillment_destination: true,
  products: { select: { product_type: true, is_combo: true } },
  cancelled_at: true,
  // 1060 paso 1 — el guard de entregado vive acá (el select debe
  // traerlo; sin él la guarda sería ciega).
  delivered_at: true,
  kitchen_ticket_items: {
    orderBy: { id: 'desc' },
    select: {
      id: true,
      status: true,
      kitchen_ticket_id: true,
      is_delivery_only: true,
      kitchen_ticket: {
        select: { id: true, status: true },
      },
    },
  },
} satisfies Prisma.order_itemsSelect;

export type OrderItemCancelRow = Prisma.order_itemsGetPayload<{
  select: typeof ORDER_ITEM_CANCEL_SELECT;
}>;

/** Resultado tipado de `classifyOrderItemCancellation`. */
export interface OrderItemCancelClassification {
  orderItem: OrderItemCancelRow;
  alreadyCancelled: boolean;
  wasFired: boolean;
  preparedFired: boolean;
  ticketId: number | null;
  ticketStatus: string | null;
  latestKitchenItemStatus: string | null;
  /** Última fila `kitchen_ticket_items` (id desc, [0]). */
  latestKitchenItem: OrderItemCancelRow['kitchen_ticket_items'][number] | null;
  isPendingTicket: boolean;
  resolvedType: OrderItemCancellationType | null;
  requiresCancellationType: boolean;
  blocked: OrderItemCancelBlock | null;
}

/** QUI-1440 — permiso para cancelar lo que el cliente ya recibió. */
const CANCEL_DELIVERED_PERMISSION = 'store:orders:order_flow:cancel_delivered';

/** QUI-1440 — qué se hace con lo pagado que queda por encima del nuevo total. */
export type CancelSurplusMethod = 'cash' | 'bank_transfer' | 'store_credit';

export interface CancelDeliveredOptions {
  /** Unidades a cancelar; ausente o ≥ la cantidad = línea entera. */
  quantity?: number;
  /** Cantidad de la línea que vio la persona. */
  expectedQuantity?: number;
  /** Decisión sobre el sobrante, con el valor que vio la persona. */
  surplus?: { method: CancelSurplusMethod; amount: number };
  /** La persona ya vio que el cupón de la mesa deja de aplicar y siguió. */
  acceptCouponLoss?: boolean;
}

/** Lo que salió como sobrante, con lo que «Devolver dinero» avisa de cada pago devuelto. */
export interface ReturnedSurplus {
  amount: number;
  method: CancelSurplusMethod;
  refunds: Array<{
    amount: number;
    /** `false`: el saldo no entró a la billetera del cliente. */
    wallet_credited?: boolean;
    /** `pending`: la salida todavía no está en la caja. */
    cash_movement?: { status: string };
  }>;
}

/** Cómo quedaría la cuenta sin el producto entregado. */
export interface CancelDeliveredPreview {
  subtotal: number;
  tax: number;
  tip: number;
  new_total: number;
  coupon: KeptCouponResult | null;
}

/** Lleva el resultado de la vista previa y deshace la transacción. */
class CancelPreviewReady extends Error {
  constructor(readonly preview: CancelDeliveredPreview) {
    super('cancel preview');
  }
}

/** La cancelación dejaría un sobrante: deshace la transacción para decidir. */
class CancelLeavesSurplusError extends Error {
  constructor(
    readonly surplus: number,
    readonly newTotal: number,
    readonly paid: number,
    readonly hasLiveAdvance: boolean,
    /** Queda un descuento de toda la orden que ningún producto tiene repartido. */
    readonly unsharedDiscount: boolean,
  ) {
    super('cancel leaves a surplus');
  }
}

/** Importes de la línea que necesita una cancelación parcial. */
const PARTIAL_CANCEL_LINE_SELECT = {
  quantity: true,
  unit_price: true,
  price_unit_quantity: true,
  total_price: true,
  discount_amount: true,
  tax_rate: true,
  tax_amount_item: true,
  stock_units_consumed: true,
  weight: true,
  refunded_qty: true,
  product_id: true,
  product_variant_id: true,
  inventory_committed: true,
  inventory_consumed_at_fire: true,
  order_item_taxes: { select: { id: true, tax_amount: true, tax_rate: true } },
  order_item_options: { select: { scope: true } },
} satisfies Prisma.order_itemsSelect;

type PartialCancelRow = Prisma.order_itemsGetPayload<{ select: typeof PARTIAL_CANCEL_LINE_SELECT }>;

/** Lo que contabilidad necesita saber de una venta a crédito que bajó. */
interface CreditReducedOrder {
  id: number;
  order_number?: string | null;
  store_id: number;
  stores?: { organization_id?: number | null } | null;
}

/** Efectos post-commit de `cancelOrderItemInTx`. */
export interface OrderItemCancelEffects {
  orderId: number;
  orderItemId: number;
  storeId: number;
  organizationId: number;
  alreadyCancelled: boolean;
  resolvedType: OrderItemCancellationType | null;
  wasFired: boolean;
  cancelledTicketId: number | null;
  updatedTicketId: number | null;
  preparedDisposition: 'reuse' | 'waste' | null;
  preparedLeaves: ConsumedLeafDisposition[];
  preparedStockAfterCommit: Array<() => void>;
  /** QUI-1333 — cancelación parcial: unidades antes y canceladas. */
  partial?: { quantityBefore: number; quantityCancelled: number };
  /**
   * QUI-1333 — comandas ya impresas que piden una hoja de corrección:
   * `document_id` del formato `kitchen_ticket` (`kitchenCorrectionDocumentId`),
   * con el ítem afectado y las unidades canceladas ESTA vez.
   */
  correctionDocumentIds?: string[];
  /** QUI-1484 — la corrección quedó en la cola de comandas del servidor. */
  printsCentrally?: boolean;
  /** QUI-1507 — línea que no se prepara en un restaurante: pudo salir en una hoja. */
  maybeOnPaper?: boolean;
  /** QUI-1333 — audit de la disposición parcial (origen de su asiento). */
  partialDispositionId?: number;
  /**
   * QUI-1333 — tickets de filas superadas por un reenvío (QUI-892) que
   * siguen vivas en el KDS y también bajaron su cantidad: reciben SSE.
   */
  supersededUpdatedTicketIds?: number[];
  /** Venta a crédito cuya deuda bajó; contabilidad se entera después del commit. */
  creditReduced?: CreditReducedOrder;
  /** QUI-1333 — la línea cambió antes de aplicar la petición: nada se escribió. */
  stale?: boolean;
}

export type ConsumedLeafDisposition = {
  product_id: number;
  product_variant_id: number | null;
  location_id: number | null;
  quantity: number;
  unit_cost: number;
  total_cost: number;
  unknown_cost: boolean;
};

/**
 * Máquina de estados de la orden. Se EXPORTA (QUI-599) para que el dry-run del
 * carril masivo pueda decir de antemano si una transición será canónica o
 * forzada, sin duplicar el mapa — una copia en el servicio de bulk se
 * desincronizaría en cuanto se abriera una arista nueva aquí.
 *
 * Solo lectura para los consumidores externos: la autoridad sobre las aristas
 * sigue siendo este archivo.
 */
export const VALID_TRANSITIONS: Record<OrderState, OrderState[]> = {
  draft: ['created', 'cancelled'],
  created: ['pending_payment', 'processing', 'finished', 'cancelled'],
  pending_payment: ['processing', 'finished', 'cancelled'],
  processing: ['shipped', 'delivered', 'finished', 'cancelled'],
  shipped: ['delivered'],
  // 'processing' pertenece SOLO a revertKitchenOrderDelivery (puente KDS).
  // El PATCH genérico no puede usarla como transición legal: necesita forzado
  // explícito con motivo del operador y auditoría forced:true.
  delivered: ['finished', 'refunded', 'processing'],
  finished: ['refunded'],
  cancelled: ['pending_payment', 'created', 'processing'],
  refunded: [],
  // Bug 7: estado intermedio post-cobro con envío a domicilio + platos.
  // Sólo avanza a shipped (Despachar) o delivered (Marcar entregado).
  // Finalizar va por PATCH /store/orders/:id?state=finished (atajo).
  pending_delivery: ['shipped', 'delivered'],
};

const CANCELABLE_STATES: OrderState[] = [...CANCELABLE_ORDER_STATES];
/** Tipos de método tratados como efectivo al anular (`cash`, `cash_on_delivery`). */
const CASH_METHOD_ENUM_VALUES: payment_methods_type_enum[] = Object.values(
  payment_methods_type_enum,
).filter((type) => CASH_PAYMENT_TYPES.has(type));
const REFUNDABLE_STATES: OrderState[] = ['delivered', 'finished'];

/**
 * Estados desde los que `confirmDelivery` cierra la orden (`delivered` y el
 * `processing` de restaurante pagado en cocina). Antes era un literal local
 * del método y `orders.tools.ts` lo espejaba para el preview de O-23; ahora
 * vive aquí —única fuente— y la tool lo importa (paso 15).
 */
export const FINISHABLE_STATES: OrderState[] = ['delivered', 'processing'];

// Una mesa se consume en el local: dine_in, pickup y direct_delivery no
// requieren despacho. Mantener esta lista alineada con la del detalle de orden.
const SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES = new Set<order_delivery_type_enum>([
  order_delivery_type_enum.pickup,
  order_delivery_type_enum.direct_delivery,
  order_delivery_type_enum.dine_in,
]);

/**
 * Resultado del puente de cocina (KDS → orden).
 *
 * Los listeners SSE deciden con `transitioned`, NO con el `state` devuelto:
 * un no-op idempotente devuelve la fila tal cual (p.ej. una orden que ya
 * estaba en `delivered`), y chequear solo `order.state` emitiría un
 * `status_changed` fantasma con un `old_state` inventado. `previousState` es
 * el estado real observado antes de intentar la transición — el listener lo
 * usa como `old_state` sin literales hardcodeados.
 */
export interface KitchenBridgeResult {
  order: any;
  transitioned: boolean;
  previousState: order_state_enum | null;
}

/** Una orden con algo despachado que todavía puede ponerse al día. La enviada con algo por salir tampoco se cierra sola. */
const AWAITING_DISPATCH_STATES: order_state_enum[] = ['processing', 'pending_payment', 'shipped'];
/**
 * Lo que ya salió de la tienda. Una remisión confirmada que espera repartidor, o
 * en una planilla sin despachar, sigue en la tienda: la pone al día su salida.
 */
export const SENT_NOTE_WHERE: Prisma.dispatch_notesWhereInput = {
  OR: [
    { status: { in: ['delivered', 'invoiced'] } },
    {
      status: 'confirmed',
      NOT: {
        OR: [
          { order: { dispatch_pool_at: { not: null }, claimed_by_carrier_user_id: null } },
          { dispatch_route_stops: { some: { ...activeStopWhere(), route: { status: 'draft' } } } },
          // Su última parada se liberó o la rechazaron: volvió a la tienda.
          { dispatch_route_stops: { some: {}, none: activeStopWhere() } },
        ],
      },
    },
  ],
};
/** Lo contrario: remisiones vigentes de la orden que siguen en la tienda. */
export const IN_STORE_NOTE_WHERE: Prisma.dispatch_notesWhereInput = {
  status: { in: ['draft', 'confirmed'] },
  ...NOT_ANNEXED_REPLACEMENT_WHERE,
  NOT: SENT_NOTE_WHERE,
};

/**
 * Monotonic reconciliation ladder for `reconcileOrderFromDispatch`.
 *
 * The COD lifecycle advances a linked order only forward along this exact path:
 *   pending_payment → processing → shipped → delivered → finished
 *
 * Every consecutive edge here is a real edge in {@link VALID_TRANSITIONS}
 * (pending_payment→processing, processing→shipped, shipped→delivered,
 * delivered→finished), so walking rung-by-rung never produces an invalid
 * transition. States NOT on this ladder (draft/created/cancelled/refunded) are
 * never advanced by the reconciler. `indexOf` gives each rung its rank; the
 * reconciler computes `finalRank = max(currentRank, cappedTargetRank)` so it
 * can only move up, never back.
 */
const RECONCILE_LADDER: OrderState[] = [
  'pending_payment',
  'processing',
  'shipped',
  'delivered',
  'finished',
];

/** COD describes timing, not the eventual tender. Stripe/gateway cards are
 * not physical datáfono payments; the seeded voucher method is. */
export function isActualCodTender(method: { type?: string | null; processing_mode?: string | null } | null | undefined): boolean {
  if (!method || method.processing_mode === 'ON_DELIVERY') return false;
  return ['cash', 'bank_transfer', 'voucher'].includes(method.type ?? '') ||
    (method.type === 'card' && method.processing_mode === 'DIRECT');
}

/**
 * Fase 2 paso 5 — pago `pending` de confirmación MANUAL: todo lo que NO es
 * `wallet`/`wompi` ni contra entrega (`ON_DELIVERY`). Es el pago que el
 * checkout online deja pendiente (`bank_transfer`, `voucher`, tarjeta manual…)
 * y que el personal REGISTRA por `flow/pay` en vez de confirmar con un clic
 * (el paso 6 lo rechaza en `confirmPayment` con
 * `ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001`; el webhook sigue confirmando).
 *
 * Fail-closed: sin método resoluble no se clasifica (nunca se anula lo que no
 * se puede verificar). Criterio hermano de `MANUAL_METHODS` en
 * `table-sessions.service.ts` (confirmación de mesa que sí escribe en caja),
 * pero inclusivo por tipo: lo que no es billetera/pasarela/contraentrega es
 * manual.
 */
export function isManualConfirmationPending(
  payment: {
    state?: string | null;
    store_payment_method?: {
      system_payment_method?: {
        type?: string | null;
        processing_mode?: string | null;
      } | null;
    } | null;
  } | null | undefined,
): boolean {
  if (!payment || payment.state !== 'pending') return false;
  const system = payment.store_payment_method?.system_payment_method;
  if (!system || system.processing_mode === 'ON_DELIVERY') return false;
  return !['wallet', 'wompi', 'addi'].includes(system.type ?? '');
}

/**
 * QUI-1406 — Vendix le está pidiendo a Addi que cancele una compra de este pedido: hasta
 * que responda, ese dinero no paga nada y el pedido no se vuelve a abrir.
 */
function assertNotReturningAddi(order: { payments?: ReadonlyArray<{ gateway_response?: unknown }> }): void {
  if (isAddiReturnAsking(order.payments)) {
    throw new VendixHttpException(ErrorCodes.PAY_ADDI_RETURNING_001);
  }
}

/** Pagos pendientes que dejan de esperarse cuando la venta queda pagada: contra entrega y manuales. */
function settlementPendingIds(
  payments: ReadonlyArray<
    { id: number; state?: string | null } & NonNullable<Parameters<typeof isManualConfirmationPending>[0]>
  > | null | undefined,
): number[] {
  return (payments ?? [])
    .filter((payment) =>
      (payment.state === 'pending' &&
        payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY') ||
      isManualConfirmationPending(payment),
    )
    .map((payment) => payment.id);
}

/** Solo el mostrador cierra al pagarse; con envío o recogida falta entregar. */
function requiresFulfillmentAfterCharge(deliveryType: string | null | undefined): boolean {
  return deliveryType !== 'direct_delivery' && deliveryType !== 'other';
}

/** La orden hay que despacharla y nadie eligió cómo: no se cobra (`ORD_SHIP_CHARGE_001`). */
function lacksShippingMethod(
  order: {
    delivery_type?: order_delivery_type_enum | null;
    shipping_method_id?: number | null;
    order_items?: ReadonlyArray<{ products?: { product_type?: string | null } | null }> | null;
  } | null | undefined,
): boolean {
  if (order?.shipping_method_id != null) return false;
  if (order?.delivery_type && SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES.has(order.delivery_type)) return false;
  return (order?.order_items ?? []).some((item) => !item.products || item.products.product_type !== 'service');
}

/** QUI-1351 — pago manual pendiente que pidió el comensal desde su mesa. */
function isPendingTablePayment(
  payment: Parameters<typeof isManualConfirmationPending>[0] & {
    gateway_response?: unknown;
  },
): boolean {
  const origin = payment?.gateway_response as { table_session_id?: number } | null;
  return origin?.table_session_id != null && isManualConfirmationPending(payment);
}

type ReservationGroup = {
  product_id: number;
  product_variant_id: number | undefined;
  demand: number; // total stock units this order needs reserved
  product_name: string;
};

/**
 * `commitCouponUseForOrder` rechazó porque el cupón ya no tiene usos: agotado
 * al leerlo, o agotado por otro cobro entre la lectura y el incremento.
 */
function isCouponOutOfUses(error: unknown): boolean {
  if (!(error instanceof VendixHttpException)) return false;
  if (error.errorCode !== ErrorCodes.ORD_EDIT_COUPON_COMMIT_001.code) return false;
  const stage = (error.getResponse() as { details?: { stage?: string } })
    .details?.stage;
  return stage === 'commit_coupon_exhausted' || stage === 'commit_coupon_race';
}

/**
 * Abono de Cartera cuyo dinero ya se devolvió al cancelar la venta: su fila sigue
 * en la cuenta de una venta reactivada, pero ya no está abonado. Que la pasarela
 * repita la aprobación de ese pago no lo vuelve a abonar.
 */
function returnedAbonoFilter(
  payments: ReadonlyArray<{ id: number; state: string; gateway_response?: unknown }>,
): (row: { payment_id: number | null; refunds?: { state: string } | null }) => boolean {
  const voidedIds = new Set(
    payments
      .filter(
        (payment) =>
          ['cancelled', 'failed'].includes(payment.state) || isLateUnappliedPayment(payment),
      )
      .map((payment) => payment.id),
  );
  return (row) =>
    (row.refunds != null && !['failed', 'cancelled'].includes(row.refunds.state)) ||
    (row.payment_id != null && voidedIds.has(row.payment_id));
}

/** Venta a crédito: esta cancelación sí bajó la deuda (ver `stillOwedCancellations`). */
function creditDebtMark(order: { payment_form?: string | null }): { debt_lowered?: true } {
  return order?.payment_form === '2' ? { debt_lowered: true } : {};
}

/**
 * Lo que sale de una cuota sale de su valor y de su capital. Si su capital no
 * alcanza, `carried` pasa a la cuota anterior: esa cambia capital por el interés
 * que se quedó sin cuota. Así el capital del plan baja justo lo cancelado y el
 * interés pactado se conserva.
 */
function loweredInstallment(
  row: { amount: unknown; capital_amount: unknown; interest_amount: unknown },
  off: number,
  carried: number,
) {
  const capital = Math.max(toCents(row.capital_amount), 0);
  const fromCapital = Math.min(off + carried, capital);
  return {
    data: {
      amount: fromCents(Math.max(toCents(row.amount) - off, 0)),
      capital_amount: fromCents(capital - fromCapital),
      interest_amount: fromCents(
        Math.max(toCents(row.interest_amount) - (off - fromCapital), 0),
      ),
    },
    carried: off + carried - fromCapital,
  };
}

/**
 * QUI-1349 — cancelling a dish overwrites its kitchen status, and `ready_at`
 * belongs to the whole ticket: the history keeps that this dish was ready.
 */
function kitchenReadyMark(status: string | null | undefined): { kitchen_ready?: true } {
  return status === 'ready' ? { kitchen_ready: true } : {};
}

/**
 * Códigos de medio de pago de la planilla → tipo del catálogo de medios. La
 * tarjeta en ruta se cobra con «Datáfono» (`voucher`); `card` es Stripe.
 */
const ROUTE_PAYMENT_METHOD_TYPES: Record<string, payment_methods_type_enum> = {
  cash: 'cash',
  transfer: 'bank_transfer',
  card: 'voucher',
};

/** Lo que dejó registrado `applyDispatchCodPayment`. */
export type DispatchCodPaymentResult =
  | { payment_id: number; already_registered: true }
  | {
      payment_id: number;
      already_registered: false;
      order_id: number;
      order_number: string;
      /** Dinero aplicado a la orden. */
      amount: number;
      /** Retención del cliente aplicada a la orden. */
      withheld: number;
      /** Porción de la venta que asienta este recaudo (`null` = sin reparto). */
      sale: PaymentReceivedSaleFields | null;
    };

/** Lo que una nota crédito lleva de una devolución de ruta (QUI-1383). */
interface ReturnNotePart {
  /** `own` = la nota de esa devolución; `manual` = hecha a mano, con otras cosas. */
  kind: 'own' | 'manual';
  id: number;
  /** Su lugar en `loadReturnRefunds`. */
  partId: number;
  amount: Prisma.Decimal;
  invoiceNumber: string | null;
  returnId: number;
  orderId: number | null;
}

@Injectable()
export class OrderFlowService {
  private readonly logger = new Logger(OrderFlowService.name);

  /**
   * D9 (QUI-1192): post-commit signal that a line of this order was cancelled,
   * so the screens showing the account (station attention) follow it live.
   * Never fails the already-committed cancellation.
   */
  private announceItemCancelled(event: OrderItemCancelledEvent): void {
    try {
      this.eventEmitter?.emit?.(ORDER_ITEM_CANCELLED_EVENT, event);
    } catch (error) {
      this.logger.warn(
        `order.item_cancelled notice failed for order #${event.order_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly settingsService: SettingsService,
    private readonly sessionsService: SessionsService,
    private readonly movementsService: MovementsService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly orderEtaService: OrderEtaService,
    private readonly orderStockCommit: OrderStockCommitService,
    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · audit emission for the pay flow.
    // `payment.attempt` / `payment.succeeded` / `payment.failed` ride this
    // service so the timeline reflects exactly what happened to the cash /
    // state machine. Injected (not global lookup) so the constructor stays
    // the single source of truth for what the service depends on.
    private readonly auditService: AuditService,
    // Seam `cancelOrderItem` (item-scope): cancela el ticket KDS en `pending`
    // in-tx + emite su SSE post-commit vía este servicio. `@Optional()` para
    // no romper las construcciones manuales de 9 args de los specs
    // históricos (ts-jest typecheckea); en prod el provider siempre resuelve
    // vía `KitchenFireModule` (ver `order-flow.module.ts`). Si alguna vez
    // llega `undefined`, `cancelOrderItem` falla fuerte (500 explícito),
    // nunca salta el KDS en silencio.
    @Optional() private readonly kitchenFireService?: KitchenFireService,
    // Copia del impuesto del envío al asignar método + tarifa en `shipOrder`.
    // `@Optional()` por la misma razón que arriba (specs con construcción
    // manual). Sin servicio ⇒ copia vacía (envío sin impuesto), nunca falla.
    @Optional() private readonly shippingTaxService?: ShippingTaxService,
    private readonly moduleRef?: ModuleRef,
    @Optional() private readonly refundFlowService?: RefundFlowService,
    @Optional() private readonly autoEntryService?: AutoEntryService,
    // SSE `order.payment_updated` en `confirmPayment` (pago en vivo guest).
    // `@Optional()` por la misma razón que arriba (specs con construcción
    // manual). En prod siempre resuelve vía `forwardRef(() => OrdersModule)`
    // en `order-flow.module.ts` — mismo patrón que los listeners KDS.
    @Optional() private readonly orderSse?: OrderSseService,
    // Plan order-truth-and-invoice-tz — Paso 6. Único escritor de
    // `order_events` (ver `OrderHistoryModule`). `@Optional()` por la misma
    // razón que el resto de dependencias tardías: no romper las specs
    // históricas que construyen el servicio a mano con una lista corta de
    // args. Cuando no resuelve (specs), cada llamada usa `?.record(...)` y
    // se vuelve un no-op silencioso — nunca lanza y nunca cambia el
    // resultado del flujo (regla del plan). En prod siempre resuelve vía
    // `OrderHistoryModule` (ver `order-flow.module.ts`).
    @Optional() private readonly orderHistoryService?: OrderHistoryService,
    // docs/plans/no-overselling-stock-guard-plan.md step 4 —
    // `promoteDraftToCreated`'s strict guard. `@Optional()` + trailing
    // position for the same reason as the deps above: ~20 positional `new
    // OrderFlowService(...)` constructions in order-flow.service.spec.ts /
    // order-flow-forced-state.spec.ts must not break. In prod always
    // resolves (`orders.module.ts` provides `StockValidatorService`
    // directly). When undefined (legacy specs), the strict pre-check is a
    // no-op and `reserveStock`'s own `validate_availability` still enforces
    // the hard floor per identity.
    @Optional() private readonly stockValidator?: StockValidatorService,
    @Optional() private readonly sellableStockAllocator?: SellableStockAllocator,
    // Plan PLAN-pago-multimetodo-fixes paso 1 — objetivo 4: `createLegPayments`
    // valida `bank_account_id` con el mismo gateway que usa el POS
    // (`payments.service.ts:5275/5544`) antes de persistir el tramo.
    // `forwardRef` porque `PaymentsModule` ya declara `forwardRef(() =>
    // OrderFlowModule)` (payments.module.ts) — ciclo existente, mismo patrón
    // que `RefundFlowService.paymentGatewayService`
    // (order-flow/services/refund-flow.service.ts:149). `@Optional()` +
    // posición final por la misma razón que el resto de dependencias
    // tardías: no romper las ~20 construcciones posicionales de los specs
    // históricos. Sin resolver (specs), un tramo con `bank_account_id`
    // rechaza fail-closed en vez de confiar en el id crudo del navegador.
    @Optional()
    @Inject(forwardRef(() => PaymentGatewayService))
    private readonly paymentGatewayService?: PaymentGatewayService,
    // Paso 4 (unificación del cálculo de envío —
    // `vendix-shipping-distance-pricing`) — `shipOrder` cotiza la tarifa con
    // el mismo cálculo único que orders/payments (umbral de envío gratis,
    // costo por unidad/peso y distancia) en vez del atajo
    // `chargeForRate(base_cost)`, que los ignoraba todos. `@Optional()` +
    // posición final por la misma razón que el resto de dependencias
    // tardías: no romper las ~20 construcciones posicionales de los specs
    // históricos. Sin resolver (specs, o tarifa fuera de las opciones
    // calculadas) `shipOrder` cae al atajo histórico.
    @Optional() private readonly shippingCalculatorService?: ShippingCalculatorService,
    // Plan PLAN-pago-multimetodo-pendientes paso 2 — `payment.received` para
    // cobros directos de `payOrder`/`confirmPayment` reconoce retención
    // sufrida igual que el POS (`payments.service.ts`).
    // `@Optional()` + posición final por la misma razón que el resto de
    // dependencias tardías: no romper las ~20 construcciones posicionales de
    // los specs históricos. Sin resolver, `emitLegPaymentReceivedEvents`
    // degrada a retención vacía (`logger.warn`), nunca falla el cobro.
    @Optional() private readonly withholdingFlow?: WithholdingFlowService,
    // QUI-1089 (P1-1): cancelar la orden cancela sus reservas activas y
    // libera estación/profesional en la misma transacción. Posición final.
    @Optional() private readonly orderLineBookings?: OrderLineBookingsService,
    // QUI-1287: débito de Wallet en la misma transacción del abono a crédito.
    // Posición final, como las demás dependencias tardías.
    @Optional() private readonly walletBalanceService?: WalletBalanceService,
  ) {}

  /**
   * Plan order-truth-and-invoice-tz — mapea el `opts.source` interno de
   * `updateOrderState` (string libre, usado también para el payload del
   * evento `order.status_changed`) al `OrderEventSource` cerrado de
   * `order_events`. Los callers HTTP no pasan `source` — `record` ya
   * resuelve 'http'/'system' por su cuenta a partir del contexto de
   * petición. Los que sí lo pasan son puentes no-HTTP: el bridge KDS
   * (`kitchen_bridge`) y el job de auto-finalización (`job`).
   */
  private mapUpdateStateSource(source?: string): OrderEventSource | undefined {
    if (source === 'kitchen_bridge' || source === 'listener') return 'listener';
    if (source === 'job') return 'job';
    if (source === 'webhook') return 'webhook';
    return undefined;
  }

  /**
   * The fire transaction is the source of truth; never restock the sold dish.
   *
   * H2 — `ticketId` scopes the `inventory_transactions` lookup to the ONE
   * kitchen ticket that owns this disposition. A resend/remake reconsumes
   * the SAME `order_item_id` under a NEW ticket, so an unscoped lookup would
   * return every fire's consumption, not just this one's. `ticketId` is
   * `null` only for legacy/edge rows with no resolvable kitchen ticket, in
   * which case this falls back to the previous (unscoped) behavior — never
   * worse than before.
   */
  private async disposeConsumedPreparedLeaves(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
    organizationId: number,
    disposition: 'reuse' | 'waste',
    reason: string,
    afterCommit: Array<() => void>,
    ticketId: number | null = null,
    /** QUI-1419 — de qué salidas es lo que vuelve; en `exits` se suma su costo. */
    returned?: { parts: readonly ReturnedPart[]; exits: CostExit[] },
  ): Promise<ConsumedLeafDisposition[]> {
    // H2 — idempotency keyed by (order_item_id, ticket_id), NOT
    // order_item_id alone: a second ticket for the same dish (remake/resend)
    // must not be swallowed by the first ticket's already-recorded audit row.
    const priorDisposition = await tx.audit_logs.findFirst({
      where: {
        // `resource` primero: el índice es `[resource, resource_id, created_at]`.
        // Sin él se recorre toda la auditoría y vence la transacción.
        resource: AuditResource.ORDERS,
        resource_id: orderId,
        action: 'order_item.prepared_disposition',
        AND: ticketId != null
          ? [
              { metadata: { path: ['order_item_id'], equals: orderItemId } },
              { metadata: { path: ['ticket_id'], equals: ticketId } },
            ]
          : [{ metadata: { path: ['order_item_id'], equals: orderItemId } }],
      },
      select: { id: true },
    });
    if (priorDisposition) return [];
    // Defensive: some callers wire a partial/stub `kitchenFireService` (older
    // test doubles, edge DI paths) that lacks the new method — fall back
    // instead of throwing, same as the `ticketId == null` case.
    const consumed = ticketId != null && typeof this.kitchenFireService?.findTicketConsumedLeaves === 'function'
      ? await this.kitchenFireService.findTicketConsumedLeaves(tx, ticketId, orderItemId)
      : await tx.inventory_transactions.findMany({
          where: { order_item_id: orderItemId, quantity_change: { lt: 0 } },
          select: {
            id: true, product_id: true, product_variant_id: true,
            quantity_change: true, unit_cost: true, total_cost: true,
          },
        });
    // QUI-1402 — los insumos de lo que ya volvió en una devolución no vuelven otra vez.
    const back = disposition === 'reuse'
      ? await restockedDecisionUnits(tx, orderItemId, REFUND_LEDGER_STATES)
      : 0;
    const sold = back > 0
      ? (await tx.order_items.findUniqueOrThrow({
          where: { id: orderItemId }, select: { quantity: true },
        })).quantity
      : 0;
    const left = back > 0 ? Math.max(0, 1 - back / sold) : 1;
    const leaves: ConsumedLeafDisposition[] = [];
    for (const ct of consumed) {
      const consumedQuantity = Math.abs(ct.quantity_change);
      const quantity = left === 1 ? consumedQuantity : Math.round(consumedQuantity * left);
      if (left < 1 && quantity === 0) continue;
      const locationId = disposition === 'reuse'
        ? await this.stockLevelManager.getDefaultLocationForProduct(
            ct.product_id, ct.product_variant_id ?? undefined, tx,
          )
        : null;
      let totalCost = Number(ct.total_cost ?? 0) * (left === 1 ? 1 : quantity / consumedQuantity);
      let unitCost = Number(ct.unit_cost ?? (quantity > 0 ? totalCost / quantity : 0));
      if (returned) {
        ({ unitCost, totalCost } = await this.addReturnedLeafInTx(tx, returned, ct, {
          quantity, unitCost, totalCost,
        }));
      }
      const leaf: ConsumedLeafDisposition = {
        product_id: ct.product_id,
        product_variant_id: ct.product_variant_id,
        location_id: locationId,
        quantity,
        unit_cost: unitCost,
        total_cost: totalCost,
        unknown_cost: ct.total_cost == null || totalCost <= 0,
      };
      if (disposition === 'reuse') {
        await this.returnConsumedLeafToStockInTx(tx, {
          productId: ct.product_id,
          variantId: ct.product_variant_id,
          locationId: locationId!,
          quantity,
          unitCost,
          organizationId,
          reason: `REUSO-INSUMO: orden #${orderId} ítem #${orderItemId} (${reason})`,
          afterCommit,
        });
      }
      leaves.push(leaf);
    }
    return leaves;
  }

  /** QUI-1419 — costo con que vuelve un insumo según de qué salidas es; lo suma a cada una. */
  private async addReturnedLeafInTx(
    tx: Prisma.TransactionClient,
    { parts, exits }: { parts: readonly ReturnedPart[]; exits: CostExit[] },
    leaf: { product_id: number; product_variant_id: number | null },
    sold: { quantity: number; unitCost: number; totalCost: number },
  ): Promise<{ unitCost: number; totalCost: number }> {
    let { unitCost, totalCost } = sold;
    const back_cost = await returnedLeafCost(tx, parts, leaf, unitCost);
    // De la venta sola: el mismo costo de siempre.
    if (!parts.every((part) => part.is_sale)) {
      unitCost = back_cost.unit_cost;
      totalCost = unitCost * sold.quantity;
    }
    addReturnedCosts(
      exits,
      parts.map((part) => part.exit),
      back_cost.by_part.map((cost) => (unitCost > 0 ? (totalCost * cost) / unitCost : 0)),
    );
    return { unitCost, totalCost };
  }

  /**
   * Devuelve al stock un insumo consumido por un plato que se reutiliza, a su
   * costo histórico. Compartido por la disposición completa y la parcial
   * (QUI-1333).
   */
  private async returnConsumedLeafToStockInTx(
    tx: Prisma.TransactionClient,
    p: {
      productId: number;
      variantId: number | null;
      locationId: number;
      quantity: number;
      unitCost: number;
      organizationId: number;
      reason: string;
      afterCommit: Array<() => void>;
    },
  ): Promise<void> {
    await restockLeafAtCost(tx, this.stockLevelManager, p.organizationId, p.unitCost, {
      product_id: p.productId,
      variant_id: p.variantId ?? undefined,
      location_id: p.locationId,
      quantity_change: p.quantity,
      reason: p.reason,
      source_module: 'order_item_cancellation',
      create_movement: true,
      validate_availability: false,
      // Keep an existing negative ingredient balance when restoring just
      // this item's consumed units; the default floor would mint stock.
      allow_negative: true,
      afterCommit: p.afterCommit,
    });
  }

  private async postPreparedDispositionAfterCommit(
    orderId: number,
    orderItemId: number,
    organizationId: number,
    storeId: number,
    disposition: 'reuse' | 'waste',
    leaves: ConsumedLeafDisposition[],
    /** QUI-1333 — audit de la disposición parcial (su propio origen contable). */
    partialDispositionId?: number,
    costExits?: CostExit[],
  ): Promise<void> {
    const totalCost = leaves.reduce((sum, leaf) => sum + leaf.total_cost, 0);
    if (totalCost <= 0) return; // Zero/unknown cost stays in the audit, not the ledger.
    if (!this.autoEntryService) {
      this.logger.error(`AutoEntryService no disponible: disposición de ítem #${orderItemId} requiere conciliación desde audit_logs`);
      return;
    }
    try {
      // createAutoEntry records disabled/missing-mapping skips and enqueues
      // active failures; neither may undo an already-committed cancellation.
      await this.autoEntryService.onPreparedDishDisposition({
        order_id: orderId,
        order_item_id: orderItemId,
        organization_id: organizationId,
        store_id: storeId,
        disposition,
        total_cost: totalCost,
        user_id: RequestContextService.getUserId() ?? undefined,
        ...(partialDispositionId != null ? { partial_disposition_id: partialDispositionId } : {}),
        ...(costExits ? { cost_exits: costExits } : {}),
      });
    } catch (error) {
      this.logger.error(
        `Reclasificación pendiente para ítem #${orderItemId}; auditar order_item.prepared_disposition: ${(error as Error).message}`,
      );
    }
  }

  /**
   * H4 — `ticketId` is persisted in the metadata so
   * `KitchenFireService.revertTicket` can recognize (and block reverting) a
   * cancelled ticket whose order_item already went through this disposition
   * path. Also feeds H2's (order_item_id, ticket_id) idempotency key.
   */
  private async auditPreparedDispositionInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
    organizationId: number,
    storeId: number,
    reason: string,
    disposition: 'reuse' | 'waste',
    leaves: ConsumedLeafDisposition[],
    ticketId: number | null = null,
  ): Promise<void> {
    const priorDisposition = await tx.audit_logs.findFirst({
      where: {
        // `resource` primero: el índice es `[resource, resource_id, created_at]`.
        // Sin él se recorre toda la auditoría y vence la transacción.
        resource: AuditResource.ORDERS,
        resource_id: orderId,
        action: 'order_item.prepared_disposition',
        AND: ticketId != null
          ? [
              { metadata: { path: ['order_item_id'], equals: orderItemId } },
              { metadata: { path: ['ticket_id'], equals: ticketId } },
            ]
          : [{ metadata: { path: ['order_item_id'], equals: orderItemId } }],
      },
      select: { id: true },
    });
    if (priorDisposition) return;
    const requestId = RequestContextService.getRequestId();
    await tx.audit_logs.create({
      data: {
        user_id: RequestContextService.getUserId() ?? null,
        organization_id: organizationId,
        store_id: storeId,
        action: 'order_item.prepared_disposition',
        resource: AuditResource.ORDERS,
        resource_id: orderId,
        request_id: requestId && requestId.length <= 100 ? requestId : null,
        metadata: {
          order_id: orderId, order_item_id: orderItemId, ticket_id: ticketId,
          reason, destination: disposition, leaves,
          consumed_cost: leaves.reduce((sum, leaf) => sum + leaf.total_cost, 0),
        } as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Read the canonical order shape used by the controller's pre-flight
   * gate (`payOrder`) and by every flow method below. Made public so the
   * `OrderFlowController` can re-read the freshest `state` after the row
   * lock in `promoteDraftToCreated` commits — that's how the FB-10
   * race-claim rejects concurrent second waves with 409.
   */
  async getOrder(orderId: number, client: Prisma.TransactionClient | StorePrismaService = this.prisma) {
    const order = await client.orders.findFirst({
      where: { id: orderId },
      include: {
        // `industries` added for the H3 fix — kitchen hand-off gates
        // (`assertKitchenReadyForWholeOrder`, `deliverOrderItem`) must know
        // whether THIS store is currently a restaurant before requiring a
        // never-fired prepared line to reach the kitchen.
        stores: { select: { id: true, name: true, store_code: true, organization_id: true, industries: true } },
        payments: {
          include: { store_payment_method: {
            select: { system_payment_method: {
              select: { type: true, processing_mode: true },
            } },
          } },
        },
        order_items: { include: { products: true, product_variants: true } },
        // Hotel folio draft: owned by Hotelería (`assertNotLodgingFolioOrder`).
        lodging_folio: { select: { id: true } },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }

    return order;
  }

  /**
   * QUI-1360 — `getOrder` for the pre-flight of `payOrder` and `fastTrackOrder`, with
   * the refunds that tell how much of each charge still pays the sale
   * (`getPaidTowardSale`). `payOrder` applies the same rule under its claim.
   */
  async getOrderForPayment(orderId: number) {
    const order = await this.getOrder(orderId);
    return { ...order, refunds: await this.completedRefundsOf(this.prisma, order) };
  }

  /** Completed refunds of the order for `getPaidTowardSale`; none without a settled payment. */
  private async completedRefundsOf(
    client: Pick<Prisma.TransactionClient, 'refunds'> | StorePrismaService,
    order: { id: number; payments?: ReadonlyArray<{ state: string }> },
  ) {
    if (!(order.payments ?? []).some((payment) => SETTLED_PAYMENT_STATES.has(payment.state))) return [];
    return (client as Prisma.TransactionClient).refunds.findMany({
      ...COMPLETED_REFUNDS_NET_SELECT,
      where: { ...COMPLETED_REFUNDS_NET_SELECT.where, order_id: order.id },
    });
  }

  /**
   * QUI-1440 — ¿la venta quedó pagada? La misma cuenta del cobro (`isOrderFullyPaid`), para
   * quien después la cierra o la factura: un abono con su sobrante devuelto sigue pagando lo
   * que no se devolvió. Si se devolvió todo el dinero ya no hay venta que cerrar ni facturar.
   */
  private isSalePaid(order: Parameters<typeof isOrderFullyPaid>[0] & { state: string }): boolean {
    if (order.state === 'cancelled' || order.state === 'refunded') return false;
    const received = (order.payments ?? []).filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state));
    if (new Prisma.Decimal(order.grand_total ?? 0).gt(0) && received.length > 0) {
      if (received.every((payment) => payment.state === 'refunded')) return false;
      const returned = getCompletedRefundAmount(order);
      if (returned.gt(0) && getSettledOrderAmount(order).lte(returned)) return false;
    }
    return isOrderFullyPaid(order);
  }

  /**
   * QUI-1458 — la misma respuesta para quien solo tiene el número de la orden. A crédito,
   * también la saldan los abonos de Cuentas por cobrar (QUI-1360).
   */
  async isOrderSettled(
    orderId: number,
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<boolean> {
    const order = await client.orders.findFirst({
      where: { id: orderId },
      select: {
        state: true,
        payment_form: true,
        grand_total: true,
        tip_amount: true,
        total_paid: true,
        remaining_balance: true,
        payments: {
          select: {
            id: true, state: true, amount: true, withheld_amount: true, gateway_response: true,
          },
        },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
    return order != null && (this.isSalePaid(order) || this.isCreditSettled(order));
  }

  private isCreditSettled(order: {
    payment_form?: string | null;
    total_paid?: Prisma.Decimal | number | null;
    remaining_balance?: Prisma.Decimal | number | null;
  }): boolean {
    return (
      order.payment_form === '2' &&
      Number(order.total_paid ?? 0) > 0 &&
      Number(order.remaining_balance ?? 0) <= 0.01
    );
  }

  /**
   * Contexto de `update_order_status`: la proyección mínima para resolver la
   * transición (número, estado, saldo, cumplimiento). Devuelve `null` en vez
   * de lanzar para que la tool conteste `{error, next_step}` en español.
   * Misma proyección que la tool leía directa (paso 15). Lectura pura,
   * scopeada por tienda.
   */
  async findOrderForStatusTransitionForAgent(
    orderId: number,
  ): Promise<any> {
    return this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        state: true,
        remaining_balance: true,
        dispatch_fulfillment: true,
        payment_form: true,
        // QUI-1371 — `remaining_balance` solo no es el saldo (`orderBalanceDue`).
        grand_total: true,
        tip_amount: true,
        payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
  }

  private async assertUnsplitOrderAfterLock(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ): Promise<{ state: string }> {
    const locked = await lockOrderLifecycle(tx, orderId, storeId);
    const current = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { active_financial_split_id: true },
    });
    if (!current) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    assertNoActiveFinancialSplit(current);
    return locked;
  }

  /**
   * PR #1683 P2-1 (QUI-1160): the $0 fast-track (and, QUI-1307, «Finalizar
   * Orden» of a $0 draft) promotes a draft only when no other flow owns it: a
   * hotel folio, the bill of an open table or of a running service session
   * keeps its own closing flow. Same lookup as the read paths
   * ({@link findZeroTotalDraftOwner}).
   */
  private async assertZeroTotalDraftIsFree(order: {
    id: number;
    store_id: number;
    state: order_state_enum;
    lodging_folio?: { id: number } | null;
    service_session_id?: number | null;
  }): Promise<void> {
    const owner = await findZeroTotalDraftOwner(this.prisma, order);
    if (!owner) return;
    if (owner.kind === 'lodging_folio') {
      assertNotLodgingFolioOrder(order);
      return;
    }
    if (owner.kind === 'table_session') {
      throw new VendixHttpException(
        ErrorCodes.ORD_FAST_TRACK_INVALID_STATE_001,
        'Esta orden es la cuenta de una mesa abierta: ciérrala desde Mesas.',
        { table_session_id: owner.table_session_id },
      );
    }
    throw new VendixHttpException(
      ErrorCodes.ORD_FAST_TRACK_INVALID_STATE_001,
      'Esta orden es la cuenta de una sesión de servicio en curso: ciérrala desde la sesión.',
      { service_session_id: owner.service_session_id },
    );
  }

  private async assertNoOpenTableForDraft(
    order: {
      id: number;
      store_id: number;
      state: order_state_enum;
      lodging_folio?: { id: number } | null;
    },
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<void> {
    if (order.state !== 'draft') return;
    assertNotLodgingFolioOrder(order);
    const session = await client.table_sessions.findFirst({
      where: { order_id: order.id, store_id: order.store_id, closed_at: null },
      select: { id: true },
    });
    if (session) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CANCEL_OPEN_TABLE_001,
        undefined,
        { table_session_id: session.id },
      );
    }
  }

  /**
   * F2-guard — Restaurant Suite: an order must NEVER move to `finished`
   * while it still has kitchen items the cook has not handed off. "Pending"
   * means `kitchen_ticket_items.status NOT IN ('delivered','cancelled')`.
   *
   * Scope-safe: `kitchen_ticket_items` is registered in `StorePrismaService`
   * (auto-scoped through `kitchen_ticket.store_id`), so counting through the
   * `kitchen_ticket.order_id` relation never leaks across tenants. Accepts an
   * optional transaction client so callers inside a `$transaction` see their
   * own uncommitted writes.
   *
   * Returns `true` when at least one undelivered kitchen item exists. For
   * non-restaurant / non-fired orders the count is 0, so it returns `false`
   * and never blocks the normal retail/ecommerce finish path.
   */
  private async hasPendingKitchenItems(
    orderId: number,
    client: any = this.prisma,
  ): Promise<boolean> {
    // QUI-892: solo la última fila de cada línea no cancelada cuenta.
    return (await findLinesAwaitingKitchenDelivery(client, orderId)).length > 0;
  }

  /**
   * Devuelve el nombre de la primera línea NO cancelada cuya última fila
   * `kitchen_ticket_items` no está `delivered`/`cancelled`, o `null` si ninguna
   * bloquea. Las líneas sin filas de cocina (retail / skip_kds) no bloquean.
   */
  private async findLineAwaitingKitchenDelivery(
    orderId: number,
    client: any = this.prisma,
  ): Promise<string | null> {
    const lines = await findLinesAwaitingKitchenDelivery(client, orderId);
    return lines.length > 0 ? lines[0].product_name || 'este producto' : null;
  }

  /** Whole-order fulfillment is never allowed to use a retail line as a
   * shortcut around an un-fired or undelivered prepared line. Item-level
   * delivery has its own guard and remains available for retail lines.
   *
   * H3 fix: `isRestaurant` gates whether a never-fired prepared line blocks
   * at all (see `kitchenHandoffBlocker`) — a store that dropped the
   * `restaurant` industry but kept legacy prepared/skip_kds:false catalog
   * rows must still be able to ship/deliver/finish those orders. A line with
   * a REAL kitchen ticket keeps blocking regardless of the flag; a
   * `cancelled` ticket blocks with its own explanatory message instead of the
   * generic one. */
  private async assertKitchenReadyForWholeOrder(
    orderId: number,
    isRestaurant: boolean,
  ): Promise<void> {
    const items = await this.prisma.order_items.findMany({
      where: { order_id: orderId },
      select: {
        cancelled_at: true,
        skip_kds: true,
        product_name: true,
        products: { select: { product_type: true } },
        kitchen_ticket_items: {
          select: { status: true }, orderBy: { id: 'desc' }, take: 1,
        },
      },
    });
    const blocker = kitchenHandoffBlocker(items, { isRestaurant });
    if (blocker) {
      throw new VendixHttpException(
        ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
        describeKitchenHandoffBlocker(blocker),
      );
    }
  }

  private validateTransition(
    currentState: OrderState,
    targetState: OrderState,
    owner?: 'kitchen_bridge',
  ): void {
    // QUI-POS-E2E-R8-LIVE: idempotent no-op when the caller already
    // pre-claimed the order into the target state (the FB-10 race-claim
    // in `payOrder` transitions to `processing` BEFORE this validator
    // runs, so the subsequent `validateTransition(state, 'processing')`
    // is a no-op transition, not an error).
    if (currentState === targetState) {
      return;
    }
    if (currentState === 'delivered' && targetState === 'processing' && owner !== 'kitchen_bridge') {
      throw new VendixHttpException(ErrorCodes.ORD_DELIVERED_REVERSAL_OWNER_001);
    }
    const validTargets = VALID_TRANSITIONS[currentState];
    if (!validTargets.includes(targetState)) {
      throw new BadRequestException(
        `Invalid state transition: cannot change from '${currentState}' to '${targetState}'. ` +
          `Valid transitions from '${currentState}': [${validTargets.join(', ') || 'none'}]`,
      );
    }
  }

  /** Finaliza las órdenes elegibles de una sesión en una sola transacción.
   * No registra dinero ni entrega: sólo consume inventario pendiente y aplica
   * la transición canónica a `finished`. Los eventos se publican después del
   * commit, por lo que un fallo en cualquier orden revierte el lote completo. */
  async finishCashSessionOrders(input: {
    storeId: number;
    sessionId: number;
    selected: CashSessionFinishSelection[];
    expectedFingerprint: string;
    reason: string;
    actorId: number;
  }): Promise<{ finished: number; order_ids: number[]; idempotent: boolean }> {
    const { storeId, sessionId, selected } = input;
    if (
      !Number.isInteger(storeId) || storeId <= 0 ||
      !Number.isInteger(sessionId) || sessionId <= 0 ||
      !Number.isInteger(input.actorId) || input.actorId <= 0 ||
      !Array.isArray(selected) || selected.length < 1 || selected.length > 100 ||
      !input.expectedFingerprint || !input.reason?.trim() ||
      selected.some((row) =>
        !Number.isInteger(row?.id) || row.id <= 0 ||
        typeof row.version !== 'string' || !row.version ||
        typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint),
      ) || new Set(selected.map((row) => row.id)).size !== selected.length
    ) {
      throw new BadRequestException('La selección para finalizar las órdenes no es válida.');
    }

    const canonicalSelectionFingerprint = createHash('sha256')
      .update(`${sessionId}:${selected.map((row) => `${row.id}:${row.fingerprint}`).sort().join('|')}`)
      .digest('hex');
    if (canonicalSelectionFingerprint !== input.expectedFingerprint) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
    }

    const orderedSelection = [...selected].sort((a, b) => a.id - b.id);
    const stockEvents: Array<() => void> = [];
    const completedEvents: Array<{
      store_id: number;
      order_id: number;
      order_number: string;
      old_state: string;
      organization_id: number | null;
      total_cost: number;
      production_cogs?: Array<{ production_order_id: number; total_cost: number }>;
    }> = [];

    const result = await this.prisma.$transaction(async (tx) => {
      const sessionRows = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM cash_register_sessions
        WHERE id = ${sessionId} AND store_id = ${storeId}
          AND status = 'open' AND pending_orders_tracking_enabled = true
        FOR UPDATE
      `;
      if (!sessionRows.length) {
        throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
      }

      const ids = orderedSelection.map((row) => row.id);
      await tx.$queryRaw`
        SELECT id FROM orders
        WHERE store_id = ${storeId}
          AND origin_cash_session_id = ${sessionId}
          AND id IN (${Prisma.join(ids)})
          AND store_id = ${storeId}
          AND origin_cash_session_id = ${sessionId}
        ORDER BY id ASC
        FOR UPDATE
      `;
      const rows = await tx.orders.findMany({
        where: { id: { in: ids }, store_id: storeId, origin_cash_session_id: sessionId },
        orderBy: { id: 'asc' },
        include: {
          stores: { select: { id: true, organization_id: true, industries: true } },
          payments: {
            select: { state: true, amount: true, withheld_amount: true, gateway_response: true },
          },
          order_items: {
            include: {
              products: { select: { product_type: true, requires_serial_numbers: true } },
              product_variants: { select: { track_inventory_override: true } },
              kitchen_ticket_items: {
                orderBy: { id: 'desc' }, take: 1, select: { status: true },
              },
            },
          },
        },
      });
      if (rows.length !== ids.length) {
        throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
      }

      const allFinished = rows.every((row: any) => row.state === 'finished');
      if (allFinished) {
        return { finished: 0, order_ids: ids, idempotent: true };
      }
      if (rows.some((row: any) => row.state === 'finished')) {
        throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
      }

      // Prevalidar todo el lote antes del primer efecto de inventario.
      for (const row of rows as any[]) {
        const selectedRow = orderedSelection.find((item) => item.id === row.id)!;
        const version = row.updated_at?.toISOString() ?? null;
        const balance = Number(row.remaining_balance ?? 0);
        const rowFingerprint = computePendingOrderFingerprint(row, version);
        if (
          row.origin_cash_session_id !== sessionId ||
          selectedRow.version !== version || selectedRow.fingerprint !== rowFingerprint ||
          !((VALID_TRANSITIONS[row.state as OrderState] ?? []).includes('finished')) ||
          ['finished', 'delivered', 'cancelled', 'refunded'].includes(row.state)
        ) {
          throw new VendixHttpException(ErrorCodes.CASH_SESSION_EXPECTED_STALE_001);
        }
        // QUI-1311 — este cierre no pasa por `updateOrderState`: misma regla aquí.
        if (isEmptiedOnlyCancelable(row)) {
          throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001, undefined, {
            order_id: row.id,
          });
        }
        const unpaid = Math.max(balance, getUnpaidBalanceForFinish(row));
        if (unpaid > 0.01) {
          throw new VendixHttpException(ErrorCodes.ORD_FINISH_UNPAID_BALANCE_001, undefined, {
            order_id: row.id,
            remaining_balance: Math.round(unpaid * 100) / 100,
          });
        }
        const blocker = kitchenHandoffBlocker(row.order_items, {
          isRestaurant: storeIsRestaurant(row.stores?.industries),
        });
        if (blocker) {
          throw new VendixHttpException(
            ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
            describeKitchenHandoffBlocker(blocker),
          );
        }
        if (row.shipping_method_id != null && row.state !== 'delivered') {
          throw new BadRequestException('El envío asignado aún no está confirmado como entregado.');
        }
      }

      for (const row of rows as any[]) {
        const previousState = row.state as OrderState;
        const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(storeId, tx);
        const allowOversell = inventoryPolicy?.allowOversell === true;
        const warnings: InsufficientStockItem[] = [];
        const commit = await this.orderStockCommit.commitOrderDelivery(
          row.id,
          {
            movementType: 'sale',
            blockOnInsufficient: !allowOversell,
            allowNegativeOnShortfall: allowOversell,
            onShortfall: allowOversell ? (item) => warnings.push({ ...item, kind: 'product' }) : undefined,
            consumeSerials: true,
            reason: 'Order completed from cash session close',
            afterCommit: stockEvents,
            userId: input.actorId,
          },
          tx,
        );
        const now = new Date();
        const updated = await tx.orders.update({
          where: { id: row.id },
          data: { state: 'finished', completed_at: now, updated_at: now },
        });
        await this.orderHistoryService?.record(tx, {
          orderId: row.id,
          storeId,
          organizationId: row.stores?.organization_id ?? null,
          type: 'state_changed',
          fromState: previousState,
          toState: 'finished',
          source: 'http',
          actorUserId: input.actorId,
          payload: {
            reason: input.reason.trim(),
            session_id: sessionId,
            source: 'cash_session_close',
          },
        });
        completedEvents.push({
          store_id: storeId,
          order_id: row.id,
          order_number: row.order_number,
          old_state: previousState,
          organization_id: row.stores?.organization_id ?? null,
          total_cost: commit.totalCost,
          production_cogs: commit.productionCogs,
        });
      }
      return { finished: rows.length, order_ids: ids, idempotent: false };
    }, { timeout: 20000 });

    if (!result.idempotent) {
      for (const publish of stockEvents) {
        try { publish(); } catch (error) {
          this.logger.warn(`Stock committed; notification failed: ${(error as Error).message}`);
        }
      }
      for (const event of completedEvents) {
        this.eventEmitter.emit('order.status_changed', {
          store_id: event.store_id,
          order_id: event.order_id,
          order_number: event.order_number,
          old_state: event.old_state,
          new_state: 'finished',
          source: 'cash_session_close',
        });
        this.emitDeliveryCogs({
          order_id: event.order_id,
          order_number: event.order_number,
          organization_id: event.organization_id,
          store_id: event.store_id,
          user_id: input.actorId,
          commit: { totalCost: event.total_cost, productionCogs: event.production_cogs },
        });
      }
    }
    return result;
  }

  /**
   * Fusiona un parche dentro de `internal_notes._flow_metadata` SIN tocar
   * `orders.state` — ese sigue siendo territorio exclusivo de
   * {@link updateOrderState}.
   *
   * `orders` no tiene columnas para la traza del flujo, así que la metadata
   * vive como JSON en `internal_notes` con la forma
   * `{ _flow_metadata, notes }` que escribe `updateOrderState`. Este helper
   * respeta ese contrato en los tres casos: JSON con metadata previa (fusiona),
   * JSON sin ella (arranca la metadata y preserva `notes`) y texto plano de un
   * operador (lo mueve a `notes` en vez de perderlo).
   */
  private async appendFlowMetadata(
    orderId: number,
    patch: Record<string, any>,
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<void> {
    const current = await client.orders.findUnique({
      where: { id: orderId },
      select: { internal_notes: true },
    });

    let flow: Record<string, any> = {};
    let notes = '';

    if (current?.internal_notes) {
      try {
        const parsed = JSON.parse(current.internal_notes);
        flow = parsed?._flow_metadata ?? {};
        notes = parsed?.notes ?? '';
      } catch {
        // Nota en texto plano escrita a mano: se conserva como nota.
        notes = current.internal_notes;
      }
    }

    await client.orders.update({
      where: { id: orderId },
      data: {
        internal_notes: JSON.stringify({
          _flow_metadata: { ...flow, ...patch },
          notes,
        }),
        updated_at: new Date(),
        // R3 #6 — indexable twin of the open B07 marker: the sweep filters
        // by this column instead of a LIKE over `internal_notes`.
        ...('finish_pending_after_payment' in patch
          ? { finish_pending_at: patch.finish_pending_after_payment ? new Date() : null }
          : {}),
      } as Prisma.ordersUpdateInput,
    });
  }

  /**
   * COGS of a delivery commit. The stock lines go in `order.completed` (keyed
   * by the order); the `production` lines go in `production.sale_cogs` (keyed
   * by the production order). A direct POS sale with a production line already
   * posted `order.completed` at the till (S22: it stays open until delivered),
   * so folding the production cost into a second `order.completed` would be
   * dropped as a duplicate and that cost would never reach the books.
   */
  private emitDeliveryCogs(input: {
    order_id: number;
    order_number: string;
    organization_id: number | null | undefined;
    store_id: number;
    user_id: number | null | undefined;
    commit: {
      totalCost: number;
      productionCogs?: Array<{ production_order_id: number; total_cost: number }>;
    };
  }): void {
    const productionCogs = input.commit.productionCogs ?? [];
    const productionTotal = productionCogs.reduce((sum, p) => sum + p.total_cost, 0);
    // Without production cost the commit total goes out untouched (as before
    // production existed); only the subtraction is rounded.
    const orderCost =
      productionCogs.length === 0
        ? input.commit.totalCost
        : Number((input.commit.totalCost - productionTotal).toFixed(4));
    if (orderCost > 0) {
      this.eventEmitter.emit('order.completed', {
        order_id: input.order_id,
        order_number: input.order_number,
        organization_id: input.organization_id,
        store_id: input.store_id,
        total_cost: orderCost,
        user_id: input.user_id,
      });
    }
    for (const production of productionCogs) {
      if (production.total_cost <= 0) continue;
      this.eventEmitter.emit('production.sale_cogs', {
        organization_id: input.organization_id,
        store_id: input.store_id,
        order_id: input.order_id,
        production_order_id: production.production_order_id,
        total_cost: production.total_cost,
        user_id: input.user_id,
      });
    }
  }

  private async updateOrderState(
    orderId: number,
    newState: OrderState,
    metadata: Record<string, any> = {},
    opts?: {
      source?: string;
      deliveredReversalOwner?: 'forced';
      /** `reactivateOrder`: the only writer that takes a credit sale out of
       * `cancelled`, because it also restores its debt (QUI-1361). */
      creditReactivation?: boolean;
      /** `payOrder` pre-claims the row into `processing` before this write;
       * the history must show the state the user actually saw (the
       * pre-claim one), not the transient claim. */
      historyFromState?: OrderState | null;
      /**
       * Run inside the caller's open transaction instead of opening a new one
       * (`reactivateOrder`). The reads and the state write use `tx`, and the
       * `order.status_changed` event is pushed to `afterCommit` for the caller
       * to publish once its transaction commits. Only for states that do not
       * move inventory: `finished`/`delivered` own their commit transaction.
       */
      inTx?: { tx: Prisma.TransactionClient; afterCommit: Array<() => void> };
      /**
       * Runs inside the SAME transaction as the state write and its
       * `state_changed`, right after them (`forceOrderState` writes its trace
       * and `state_forced` here). If it throws, the state write rolls back.
       */
      afterStateWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
      /** QUI-1458: «Entregas automáticas» movió la orden, y con qué aviso. */
      autoDelivery?: AutoDeliveryTrigger;
      /** Lo que el historial dice de este cambio de estado (QUI-1489). */
      historyPayload?: Prisma.InputJsonObject;
    },
  ) {
    if (opts?.inTx && (newState === 'finished' || newState === 'delivered')) {
      throw new Error(
        `updateOrderState: '${newState}' commits inventory in its own transaction; inTx is not supported`,
      );
    }
    const db = opts?.inTx?.tx ?? this.prisma;

    // Filter out non-schema fields and store them in internal_notes as JSON metadata
    const schemaFields: Record<string, any> = {
      state: newState,
      updated_at: new Date(),
    };

    // Map some common fields to existing schema columns
    if (metadata.paid_at || metadata.finished_at) {
      schemaFields.completed_at =
        metadata.paid_at || metadata.finished_at || new Date();
    }
    if (metadata.placed_at) {
      schemaFields.placed_at = metadata.placed_at;
    }
    if (metadata.total_paid !== undefined) {
      schemaFields.total_paid = metadata.total_paid;
    }
    if (metadata.remaining_balance !== undefined) {
      schemaFields.remaining_balance = metadata.remaining_balance;
    }

    // Store additional metadata as JSON in internal_notes
    const metadataKeys = Object.keys(metadata).filter(
      (k) => !['paid_at', 'finished_at', 'placed_at', 'total_paid', 'remaining_balance'].includes(k),
    );

    if (metadataKeys.length > 0) {
      const currentOrder = await db.orders.findUnique({
        where: { id: orderId },
        select: { internal_notes: true },
      });

      let existingMetadata: Record<string, any> = {};
      if (currentOrder?.internal_notes) {
        try {
          // Try to parse existing notes as JSON metadata
          const parsed = JSON.parse(currentOrder.internal_notes);
          if (parsed._flow_metadata) {
            existingMetadata = parsed._flow_metadata;
          }
        } catch {
          // Not JSON, keep as is
          existingMetadata = { original_notes: currentOrder.internal_notes };
        }
      }

      const flowMetadata = {
        ...existingMetadata,
        ...metadataKeys.reduce(
          (acc, key) => ({ ...acc, [key]: metadata[key] }),
          {},
        ),
      };

      schemaFields.internal_notes = JSON.stringify({
        _flow_metadata: flowMetadata,
        notes: existingMetadata.original_notes || '',
      });
    }

    const previous_order = await db.orders.findUnique({
      where: { id: orderId },
      select: {
        state: true,
        store_id: true,
        order_number: true,
        grand_total: true,
        tip_amount: true,
        remaining_balance: true,
        payment_form: true,
        active_financial_split_id: true,
        payments: {
          select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
        },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
        stores: { select: { organization_id: true } },
      },
    });
    const previousOrganizationId = previous_order?.stores?.organization_id ?? null;
    const historySource = this.mapUpdateStateSource(opts?.source);

    // QUI-1361 — un crédito cancelado solo vuelve por `reactivateOrder`. Se mira
    // otra vez con la orden bloqueada: alguien pudo cancelarla mientras tanto.
    const guardsCreditCancellation =
      previous_order?.payment_form === '2' &&
      newState !== 'cancelled' &&
      !opts?.creditReactivation;
    if (guardsCreditCancellation) assertNotCancelledCreditSale(previous_order);
    const assertStillNotCancelled = async (tx: Prisma.TransactionClient) => {
      if (!guardsCreditCancellation || !previous_order) return;
      const { state } = await lockOrderLifecycle(tx, orderId, previous_order.store_id);
      assertNotCancelledCreditSale({ state, payment_form: '2' });
    };

    // R4 — una orden NUNCA pasa a `finished` con una línea viva (no cancelada)
    // cuya última fila de cocina no esté `delivered`/`cancelled`. Cubre todos
    // los caminos (finish explícito, forceOrderState, fast-track, cobro,
    // reconciliación). Los cierres automáticos ya lo pre-chequean y saltan en
    // silencio; acá se falla fuerte para el resto.
    if (newState === 'finished') {
      if (previous_order && isEmptiedOnlyCancelable(previous_order)) {
        throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001);
      }
      const blockedLine = await this.findLineAwaitingKitchenDelivery(orderId);
      if (blockedLine) {
        throw new VendixHttpException(
          ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
          `La orden tiene platos sin entregar en cocina ("${blockedLine}"). Entrégalos o cancélalos antes de finalizar.`,
        );
      }

      // Guard único de saldo: nunca `finished` con saldo por cobrar (salvo
      // ventas a crédito). Se evalúa el saldo RESULTANTE: si esta misma
      // escritura persiste `remaining_balance` (payOrder →
      // `settledBalanceMetadata`), manda ese valor y no el previo. Ver
      // `getUnpaidBalanceForFinish` para la expresión exacta.
      if (previous_order) {
        const unpaid = getUnpaidBalanceForFinish(
          previous_order,
          metadata.remaining_balance,
        );
        if (unpaid > 0.01) {
          throw new VendixHttpException(
            ErrorCodes.ORD_FINISH_UNPAID_BALANCE_001,
            undefined,
            {
              order_id: orderId,
              remaining_balance: Math.round(unpaid * 100) / 100,
            },
          );
        }
      }
    }

    if (
      previous_order?.state === 'delivered' &&
      newState === 'processing' &&
      opts?.source !== 'kitchen_bridge' &&
      opts?.deliveredReversalOwner !== 'forced'
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_DELIVERED_REVERSAL_OWNER_001);
    }

    // `finished` AND `delivered` mutate inventory (docs/plans/
    // no-overselling-stock-guard-plan.md step 5: consume on delivery, not
    // only on finish — `deliverOrder`, `markKitchenOrderDelivered` and
    // `forceOrderState('delivered')` all funnel through this method). Route
    // the stock deduction through the canonical OrderStockCommitService and
    // make the commit + state write ATOMIC: the deduction runs FIRST inside
    // the same $transaction, so if it throws (INV_STOCK_002 /
    // SERIAL_REQUIRED_001) the state write is rolled back and the order
    // stays in its previous state. All the skip rules (service /
    // !track_inventory / consumed-at-fire / already-committed /
    // restaurant-prepared-pending-fire) live inside the canonical service —
    // they are NOT replicated here. `commitOrderDelivery`'s per-item
    // `inventory_committed` claim makes running it again from `finished`
    // (after an order already committed at `delivered`) an idempotent no-op:
    // no double deduction. Side-effect events are emitted only AFTER the
    // transaction commits (never on rollback).
    if (newState === 'finished' || newState === 'delivered') {
      // QUI-1489: dos cierres a la vez (a mano, solo, o la tarea de entregadas) son
      // uno: el segundo no encuentra la fila y no repite historial ni avisos. El
      // cobro no entra aquí, porque en esta misma escritura guarda su saldo.
      const finishesOnce =
        newState === 'finished' &&
        previous_order != null &&
        previous_order.state !== 'finished' &&
        metadata.paid_at === undefined &&
        metadata.total_paid === undefined &&
        metadata.remaining_balance === undefined;
      // QUI-1489: la entrega automática solo avanza una orden que sigue en `processing`;
      // si la finalizaron mientras tanto, «Entregada» no la pisa.
      const advancesFromProcessing = newState === 'delivered' && opts?.source === 'kitchen_bridge';
      const closingInclude = {
        stores: { select: { id: true, name: true, store_code: true, organization_id: true } },
        order_items: { include: { products: true, product_variants: true } },
        payments: true,
      } satisfies Prisma.ordersInclude;
      const stockEvents: Array<() => void> = [];
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive to
      // the response, only when the store's "Permitir sobreventa" switch
      // accepted a real shortfall during this commit.
      const stockWarnings: InsufficientStockItem[] = [];
      try {
        const { updated_order, commit } = await this.prisma.$transaction(
          async (tx) => {
            await assertStillNotCancelled(tx);
            const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(
              previous_order?.store_id as number,
              tx,
            );
            const allowOversell = inventoryPolicy?.allowOversell === true;
            const commit = await this.orderStockCommit.commitOrderDelivery(
              orderId,
              {
                movementType: 'sale',
                blockOnInsufficient: !allowOversell,
                allowNegativeOnShortfall: allowOversell,
                onShortfall: allowOversell
                  ? (item) => stockWarnings.push({ ...item, kind: 'product' })
                  : undefined,
                consumeSerials: true,
                reason:
                  newState === 'finished' ? 'Order completed' : 'Order delivered',
                afterCommit: stockEvents,
                userId: RequestContextService.getUserId(),
              },
              tx,
            );

            const updated_order = await tx.orders.update({
              where: {
                id: orderId,
                ...(finishesOnce ? { state: { not: 'finished' as const } } : {}),
                ...(advancesFromProcessing ? { state: 'processing' as const } : {}),
              },
              data: schemaFields,
              include: closingInclude,
            });

            const history = await this.orderHistoryService?.record(tx, {
              orderId,
              storeId: updated_order.store_id,
              organizationId:
                updated_order.stores?.organization_id ?? previousOrganizationId,
              type: 'state_changed',
              fromState: opts?.historyFromState ?? previous_order?.state,
              toState: newState,
              source: historySource,
              ...(opts?.historyPayload ? { payload: opts.historyPayload } : {}),
            });

            // Flujos P1.1: order.status_changed in the same transaction
            // A no-op write (same state) has no history row and is no transition.
            if (history !== null) {
              await recordTriggerEvent(tx, 'order.status_changed', {
                store_id: updated_order.store_id,
                order_id: orderId,
                order_number: previous_order?.order_number ?? '',
                from_state: opts?.historyFromState ?? previous_order?.state,
                to_state: newState,
                grand_total: updated_order.grand_total,
                transition_id: history?.id,
              });
            }

            await opts?.afterStateWrite?.(tx);

            return { updated_order, commit };
          },
          // Multi-line + serial commits do more work per line than a plain
          // state write; widen the interactive-transaction budget.
          { timeout: 20000 },
        );

        for (const publish of stockEvents) {
          try { publish(); } catch (error) {
            this.logger.warn(`Stock committed; notification failed: ${(error as Error).message}`);
          }
        }
        // Emitted only after a successful commit → never fires on rollback.
        this.eventEmitter.emit('order.status_changed', {
          store_id: updated_order.store_id,
          order_id: orderId,
          order_number: previous_order?.order_number || '',
          old_state: previous_order?.state || '',
          new_state: newState,
          ...(opts?.source ? { source: opts.source } : {}),
          ...(opts?.autoDelivery ? { auto_delivery: opts.autoDelivery } : {}),
        });

        this.emitDeliveryCogs({
          order_id: orderId,
          order_number: previous_order?.order_number || '',
          organization_id: updated_order.stores?.organization_id,
          store_id: updated_order.store_id,
          user_id: RequestContextService.getUserId(),
          commit,
        });

        return stockWarnings.length > 0
          ? { ...updated_order, stock_warnings: stockWarnings }
          : updated_order;
      } catch (error) {
        // The commit failed → the state write was rolled back with it, so the
        // order is still in its previous state. Business rules
        // (INV_STOCK_002 / SERIAL_REQUIRED_001) MUST propagate so the finish
        // fails loudly instead of silently completing without deducting
        // stock/serials. Genuine infra errors also propagate (the order was
        // NOT finished, so reporting success would be a lie).
        if (finishesOnce && (error as { code?: string })?.code === 'P2025') {
          const current = await this.prisma.orders.findFirst({
            where: { id: orderId, state: 'finished' },
            include: closingInclude,
          });
          if (current) return current;
        }
        // No es un fallo: `syncOrderDeliveryFromItems` lo resuelve como «sin cambios».
        if (advancesFromProcessing && (error as { code?: string })?.code === 'P2025') throw error;
        if (error instanceof VendixHttpException) {
          throw error;
        }
        this.logger.error(
          `Failed to ${newState === 'finished' ? 'finish' : 'deliver'} order #${orderId}: ${error.message}`,
        );
        throw error;
      }
    }

    // All other states: no inventory mutation. Flujos P1.1: the state write,
    // its history row and the workflow event commit together.
    const writeState = async (tx: Prisma.TransactionClient) => {
      await assertStillNotCancelled(tx);
      const written = await tx.orders.update({
        where: { id: orderId },
        data: schemaFields,
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: { include: { products: true, product_variants: true } },
          payments: true,
        },
      });

      const history = await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: written.store_id,
        organizationId: previousOrganizationId,
        type: 'state_changed',
        fromState: opts?.historyFromState ?? previous_order?.state,
        toState: newState,
        source: historySource,
      });

      // Flujos P1.1: order.status_changed in the same transaction
      // A no-op write (same state) has no history row and is no transition.
      if (history !== null) {
        await recordTriggerEvent(tx, 'order.status_changed', {
          store_id: written.store_id,
          order_id: orderId,
          order_number: previous_order?.order_number ?? '',
          from_state: opts?.historyFromState ?? previous_order?.state,
          to_state: newState,
          grand_total: written.grand_total,
          transition_id: history?.id,
        });
      }

      await opts?.afterStateWrite?.(tx);

      return written;
    };
    const updated_order = opts?.inTx
      ? await writeState(opts.inTx.tx)
      : await this.prisma.$transaction(writeState);

    const emitStatusChanged = () =>
      this.eventEmitter.emit('order.status_changed', {
        store_id: updated_order.store_id,
        order_id: orderId,
        order_number: previous_order?.order_number || '',
        old_state: previous_order?.state || '',
        new_state: newState,
        ...(opts?.source ? { source: opts.source } : {}),
      });
    // Inside the caller's tx the event waits for that tx to commit.
    if (opts?.inTx) opts.inTx.afterCommit.push(emitStatusChanged);
    else emitStatusChanged();

    return updated_order;
  }

  /**
   * Single source of truth for "what stock does this draft order still need
   * reserved". Shared by `promoteDraftToCreated` and
   * `assertSplitSourceSettleable` so the pre-check can never diverge.
   * Excludes services, untracked lines, lines consumed at fire, delivered
   * (`inventory_committed`) or cancelled lines, and kitchen dishes.
   *
   * `productionCompleted` (reactivation only): a `production` line whose
   * finished goods already exist is deducted at delivery, so it does reserve.
   */
  private collectDraftReservationDemand(
    order: any,
    isRestaurant: boolean,
    productionCompleted?: (item: any) => boolean,
  ): ReservationGroup[] {
    const groups = new Map<string, ReservationGroup>();

    for (const item of order.order_items) {
      const product = item.products;
      if (!product || product.product_type === 'service') continue;

      const effectiveTracking =
        item.product_variants?.track_inventory_override ??
        product.track_inventory ??
        false;
      if (!effectiveTracking) continue;

      if (item.inventory_consumed_at_fire === true) continue;

      // BUG 1 (no-overselling-stock-guard-plan.md, 2026-09-26): una línea
      // ya ENTREGADA (`inventory_committed=true`, su stock ya se descontó
      // en `commitOrderLines` y la reserva que la cubría ya fue consumida)
      // o CANCELADA (`cancelled_at`, su reserva ya fue liberada) no tiene
      // nada pendiente que reclamar. Re-demandarla aquí duplicaba stock
      // que ya salió o que nunca se iba a vender.
      if (item.inventory_committed === true || item.cancelled_at != null) {
        continue;
      }

      const isKitchenDish =
        isRestaurant && product.product_type === 'prepared' && !item.skip_kds;
      if (isKitchenDish) continue;

      // QUI-999: a `production` line never demands its own stock; its
      // production order moves it.
      if (!lineConsumesOwnStock(item) && !productionCompleted?.(item)) continue;

      const variantId = item.product_variant_id ?? undefined;
      const key = `${item.product_id}-${variantId ?? 'null'}`;
      const qty = item.stock_units_consumed ?? item.quantity;
      const productName = item.product_variants?.name
        ? `${product.name} - ${item.product_variants.name}`
        : product.name;

      const existing = groups.get(key);
      if (existing) {
        existing.demand += qty;
      } else {
        groups.set(key, {
          product_id: item.product_id,
          product_variant_id: variantId,
          demand: qty,
          product_name: productName,
        });
      }
    }
    return Array.from(groups.values());
  }

  /**
   * QUI-1365 — tracked products a combo line still needs reserved (reactivation
   * outside restaurants). Same units the sale reserves and delivery consumes.
   */
  private collectComboReservationDemand(
    item: {
      quantity: number;
      stock_units_consumed: number | null;
      cancelled_at: Date | null;
      inventory_committed: boolean;
      inventory_consumed_at_fire: boolean;
    },
    leaves: ComboLeaf[],
  ): ReservationGroup[] {
    if (item.cancelled_at != null || item.inventory_committed || item.inventory_consumed_at_fire) {
      return [];
    }
    const combos = Number(item.stock_units_consumed ?? item.quantity);
    return leaves
      .filter((leaf) => leaf.track_inventory)
      .map((leaf) => ({
        product_id: leaf.product_id,
        product_variant_id: undefined,
        demand: Math.ceil(leaf.quantity * combos - 1e-9),
        product_name: leaf.name,
      }))
      .filter((group) => group.demand > 0);
  }

  /**
   * QUI-1365 — a combo line sold outside restaurants reserves the products it
   * includes, so cancelling units of it must give those back. Reservations are
   * kept per order, not per line: only what the other live lines of the order
   * no longer need is released, so a combo that never reserved (or was already
   * deducted) cannot take the reservation of a sibling line. Call it before the
   * line is rewritten; `unitsAfter` is 0 when the whole line goes.
   */
  async releaseComboLineReservationsInTx(
    tx: any,
    params: {
      storeId: number;
      orderId: number;
      orderItemId: number;
      comboProductId: number;
      unitsBefore: number;
      unitsAfter: number;
    },
  ): Promise<void> {
    const { storeId, orderId, orderItemId, comboProductId } = params;
    const ownLeaves = (await loadComboLeaves(tx, storeId, [comboProductId])).get(comboProductId);
    if (!ownLeaves) return;
    const demandOf = (leaves: ComboLeaf[], units: number) =>
      this.collectComboReservationDemand(
        {
          quantity: units,
          stock_units_consumed: null,
          cancelled_at: null,
          inventory_committed: false,
          inventory_consumed_at_fire: false,
        },
        leaves,
      );
    const before = demandOf(ownLeaves, params.unitsBefore);
    if (before.length === 0) return;

    const siblings = await tx.order_items.findMany({
      where: { order_id: orderId, id: { not: orderItemId }, cancelled_at: null },
      include: {
        products: {
          select: {
            id: true,
            name: true,
            track_inventory: true,
            product_type: true,
            is_combo: true,
          },
        },
        product_variants: {
          select: { id: true, name: true, track_inventory_override: true },
        },
      },
    });
    const siblingLeaves = await loadComboLeaves(
      tx,
      storeId,
      siblings.flatMap((item: any) => (item.products?.is_combo === true ? [item.product_id] : [])),
    );
    // Units of each included product that must stay reserved.
    const needed = new Map<number, number>();
    const keep = (groups: ReservationGroup[]) => {
      for (const group of groups) {
        if (group.product_variant_id != null) continue;
        needed.set(group.product_id, (needed.get(group.product_id) ?? 0) + group.demand);
      }
    };
    if (params.unitsAfter > 0) keep(demandOf(ownLeaves, params.unitsAfter));
    for (const item of siblings) {
      const leaves = siblingLeaves.get(item.product_id);
      keep(
        leaves
          ? this.collectComboReservationDemand(item, leaves)
          : this.collectDraftReservationDemand({ order_items: [item] }, false, () => true),
      );
    }

    for (const part of before) {
      const held = await tx.stock_reservations.aggregate({
        where: {
          reserved_for_type: 'order',
          reserved_for_id: orderId,
          product_id: part.product_id,
          product_variant_id: null,
          status: 'active',
        },
        _sum: { quantity: true },
      });
      const surplus = Math.min(
        part.demand,
        Number(held._sum.quantity ?? 0) - (needed.get(part.product_id) ?? 0),
      );
      if (surplus <= 0) continue;
      await this.stockLevelManager.releaseReservationQuantity(
        'order',
        orderId,
        part.product_id,
        undefined,
        surplus,
        'cancelled',
        tx,
      );
    }
  }

  /**
   * Pre-check for the LAST open account of a split table order: validates the
   * stock that `promoteDraftToCreated` will reserve when settling, so the
   * payment is rejected (409 INV_STOCK_INSUFFICIENT_LINES) before any money
   * is received. No-op when the order is not in `draft`.
   */
  async assertSplitSourceSettleable(
    orderId: number,
    storeId: number,
    tx: any,
  ): Promise<void> {
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      include: {
        stores: { select: { industries: true } },
        order_items: {
          include: {
            products: {
              select: {
                id: true,
                name: true,
                track_inventory: true,
                product_type: true,
              },
            },
            product_variants: {
              select: { id: true, name: true, track_inventory_override: true },
            },
          },
        },
      },
    });
    if (!order || order.state !== 'draft') return;

    const isRestaurant = storeIsRestaurant((order as any).stores?.industries);
    const groups = this.collectDraftReservationDemand(order, isRestaurant);
    if (groups.length === 0) return;

    const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(
      storeId,
      tx,
    );
    const allowOversell = inventoryPolicy?.allowOversell === true;
    await this.stockValidator?.assertLinesAvailable(
      groups.map((g) => ({
        product_id: g.product_id,
        product_variant_id: g.product_variant_id ?? null,
        quantity: g.demand,
        product_name: g.product_name,
      })),
      { orderId, tx, allowOversell },
    );
  }

  /**
   * Reserve stock for a draft promotion, without releasing payOrder's claim.
   *
   * Table/POS drafts can be born without a stock reservation. Reserve each
   * tracked, non-service item before charging. The standalone table/split
   * path transitions draft -> created; payOrder has already claimed the row
   * as processing and must keep that state until the charge completes.
   *
   * IDEMPOTENT: if the row is not in the expected state it returns false, and
   * each item is skipped when an active order reservation already exists.
   *
   * Reservation is NON-BLOCKING (`validate_availability = false`): the table
   * flow must never refuse a payment because of stock, matching POS semantics.
   * Items already consumed at fire (`inventory_consumed_at_fire`) pass
   * `skip_reservation = true`; the manager does no further stock mutation.
   */
  private async promoteDraftToCreated(
    orderId: number,
    storeId: number,
    alreadyClaimedForPayment = false,
    createdForPayment?: DraftReservationKey[],
  ): Promise<boolean> {
    // QUI-POS-E2E-R8-LIVE: FB-10 double-click race. 10 concurrent flow/pay
    // calls previously produced 8 succeeded payments on a $100 order ($800
    // overcharge) because the original flow read state then mutated state
    // in two separate statements: (1) reservation loop ran inside a $tx but
    // the state change ran AFTER commit through `updateOrderState`, so every
    // concurrent caller saw state='draft' and proceeded. Fix: take a row
    // lock with `SELECT ... FOR UPDATE` AT THE TOP of the same transaction
    // that performs the reservation AND the state change. Concurrent
    // promoteDraftToCreated calls for the same order_id serialize on the
    // row lock; the second wave sees state != 'draft' and bails. The state
    // is updated inside the same tx so the lock covers the full claim
    // window.
    const createdInTransaction: DraftReservationKey[] = [];
    const promoted = await this.prisma.$transaction(
      (tx) => runStockBatch(tx, async () => {
        // 1) Lock the order row + read its state under the lock.
        const locked = await tx.$queryRaw<
          Array<{ id: number; state: OrderState }>
        >`SELECT id, state FROM orders WHERE id = ${orderId} AND store_id = ${storeId} FOR UPDATE`;

        if (!locked.length) {
          throw new NotFoundException(`Order #${orderId} not found`);
        }

        // IDEMPOTENT: if another concurrent caller already promoted this
        // order, bail without touching reservations. The FOR UPDATE lock
        // guarantees we observe the latest committed state. We return
        // `false` so `payOrder` knows WE did not win the claim and must
        // bail with `state_not_payable` instead of inserting a duplicate
        // payment.
        // payOrder already owns the atomic draft -> processing claim. Its
        // reservation must run under that claim WITHOUT resetting the state
        // to created: doing so would let a second flow/pay claim and charge.
        const expectedState = alreadyClaimedForPayment ? 'processing' : 'draft';
        if (locked[0].state !== expectedState) {
          return false;
        }

        // 2) Load order items + products for the reservation loop. Use `tx`
        // so the read is part of the same locked transaction.
        const order = await tx.orders.findFirst({
          where: { id: orderId, store_id: storeId },
          include: {
            stores: { select: { industries: true } },
            order_items: {
              include: {
                products: {
                  select: {
                    id: true,
                    name: true,
                    track_inventory: true,
                    product_type: true,
                  },
                },
                product_variants: {
                  select: { id: true, name: true, track_inventory_override: true },
                },
              },
            },
          },
        });

        if (!order) {
          throw new NotFoundException(`Order #${orderId} not found`);
        }

        const userId = RequestContextService.getUserId();
        const isRestaurant = storeIsRestaurant((order as any).stores?.industries);

        // 3) Reserve stock. The lock is held for the entire loop.
        //
        // docs/plans/no-overselling-stock-guard-plan.md step 4 (reverses
        // QUI-557): the previous dedup only checked whether ANY active
        // reservation existed for (order, product, variant) — when two
        // sibling lines shared the same product/variant, the first line's
        // check found nothing and reserved its quantity; the second line's
        // check then found the FIRST line's row and skipped its OWN quantity
        // entirely, silently under-reserving the order. Fix: aggregate
        // demand per (product_id, product_variant_id) across every sibling
        // line, subtract what is ALREADY actively reserved for this order
        // under that identity, and reserve only the resulting DIFFERENCE.
        //
        // Kitchen dishes (`isRestaurant && product_type==='prepared' &&
        // !skip_kds`) are excluded: their ingredients are validated/consumed
        // at fire by kitchen-fire.service.ts, never by their own
        // finished-good stock. Lines already `inventory_consumed_at_fire`
        // are excluded too — their stock was already deducted, not reserved.
        const groups = this.collectDraftReservationDemand(order, isRestaurant);

        if (groups.length > 0) {
          stockBatchOf(tx)?.hint(
            groups.map((g) => ({
              product_id: g.product_id,
              product_variant_id: g.product_variant_id,
            })),
          );
          // Strict guard (reverses QUI-557): a draft/table order is only
          // payable when the order's TOTAL demand per identity is covered by
          // sellable stock plus its own already-reserved quantity. Throws
          // `INV_STOCK_INSUFFICIENT_LINES` naming every short product in one
          // shot — must run BEFORE any reservation write in this loop and
          // BEFORE `payOrder` writes a payment row (the caller's try/catch
          // around this call wraps and rethrows as a typed 409 without
          // inserting anything).
          // docs/plans/no-overselling-stock-guard-plan.md step 9 — a store
          // with "Permitir sobreventa" active does not block this claim on a
          // shortfall; it logs a warning and reserves the full demand anyway
          // (allow_negative_available), same contract as the other seams.
          const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(
            storeId,
            tx,
          );
          const allowOversell = inventoryPolicy?.allowOversell === true;
          await this.stockValidator?.assertLinesAvailable(
            groups.map((g) => ({
              product_id: g.product_id,
              product_variant_id: g.product_variant_id ?? null,
              quantity: g.demand,
              product_name: g.product_name,
            })),
            { orderId, tx, allowOversell },
          );

          // One read for the whole order: groups never share an identity, so
          // what one of them reserves cannot change what another already had.
          const alreadyReserved = new Map<string, number>();
          for (const row of await tx.stock_reservations.findMany({
            where: {
              reserved_for_type: 'order',
              reserved_for_id: orderId,
              status: 'active',
            },
            select: { product_id: true, product_variant_id: true, quantity: true },
          })) {
            const key = `${row.product_id}:${row.product_variant_id ?? 'base'}`;
            alreadyReserved.set(
              key,
              (alreadyReserved.get(key) ?? 0) + Number(row.quantity ?? 0),
            );
          }
          for (const group of groups) {
            const toReserve =
              group.demand -
              (alreadyReserved.get(
                `${group.product_id}:${group.product_variant_id ?? 'base'}`,
              ) ?? 0);
            if (toReserve <= 0) continue;

            const allocation = await this.sellableStockAllocator?.allocateForLine(
              storeId, group.product_id, group.product_variant_id,
              toReserve, [], tx, { orderId },
            );
            if (allocation && allocation.shortfall > 0 && !allowOversell) {
              throw new VendixHttpException(
                ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
                `Stock insuficiente para ${group.product_name}: requiere ${toReserve}, disponible ${allocation.available}.`,
                { items: [{
                  product_id: group.product_id,
                  product_variant_id: group.product_variant_id ?? null,
                  product_name: group.product_name,
                  kind: 'product',
                  requested: toReserve,
                  available: allocation.available,
                }] },
              );
            }
            if (allocation && allocation.shortfall > 0 && allowOversell) {
              this.logger.warn(
                `Sobreventa permitida — ${group.product_name}: requiere ${toReserve}, disponible ${allocation.available}.`,
              );
            }
            // Legacy direct-construction specs do not inject the allocator;
            // Nest production always resolves it from OrderStockCommitModule.
            const slices = allocation
              ? (allocation.shortfall > 0 && allowOversell
                  ? this.sellableStockAllocator!.absorbShortfall(
                      allocation,
                      allocation.slices[0]?.location_id ??
                        allocation.restricted_location_ids?.[0] ??
                        (await this.stockLevelManager.getDefaultLocationForProduct(
                          group.product_id, group.product_variant_id, tx,
                        )),
                    )
                  : allocation.slices)
              : [{
                  location_id: await this.stockLevelManager.getDefaultLocationForProduct(
                    group.product_id, group.product_variant_id, tx,
                  ),
                  quantity: toReserve,
                }];
            for (const slice of slices) {
              await this.stockLevelManager.reserveStock(
                group.product_id,
                group.product_variant_id,
                slice.location_id,
                slice.quantity,
                'order',
                orderId,
                userId,
                !allowOversell,
                tx,
                undefined,
                false,
                undefined, // quantity already expressed in stock units
                allowOversell,
              );
              createdInTransaction.push({
                productId: group.product_id,
                variantId: group.product_variant_id,
                locationId: slice.location_id,
                quantity: slice.quantity,
              });
            }
          }
        }

        // 4) Standalone table/split promotion changes state under the lock.
        // Payment promotion only reserves: the processing claim must remain
        // intact so a second payOrder cannot claim the same order.
        if (!alreadyClaimedForPayment) {
          this.validateTransition('draft', 'created');
          await tx.orders.update({
            where: { id: orderId },
            data: { state: 'created', updated_at: new Date() },
          });
        }
        return true;
      }),
      { timeout: 30_000 },
    );

    if (!promoted) return false;
    createdForPayment?.push(...createdInTransaction);

    // 5) Flow metadata is best effort after the reservation commits. In the
    // payment path, append without changing processing back to created.
    try {
      const metadata = {
        promoted_from_draft: true,
        promoted_at: new Date(),
      };
      if (alreadyClaimedForPayment) {
        await this.appendFlowMetadata(orderId, metadata);
      } else {
        await this.updateOrderState(orderId, 'created', metadata);
      }
    } catch (metaErr) {
      this.logger.warn(
        `[promoteDraftToCreated metadata failed] order=${orderId}: ${(metaErr as Error).message}`,
      );
    }

    this.logger.log(
      `Order #${orderId} promoted from draft${alreadyClaimedForPayment ? ' under payment claim' : ' to created'}`,
    );
    return true;
  }

  /**
   * Facturar a crédito una orden guardada sin cobrar (POS «Guardar»): la saca
   * de `draft` a `created` con la MISMA reserva de stock que el cobro, para que
   * una orden facturada nunca quede sin existencias apartadas. Idempotente: si
   * ya no es `draft` devuelve `false` y no toca nada.
   */
  async promoteDraftForCreditInvoicing(
    orderId: number,
    storeId: number,
  ): Promise<boolean> {
    return this.promoteDraftToCreated(orderId, storeId);
  }

  /**
   * QUI-1284 — `payOrder` cuando el POS envía un código de vendedor: la orden
   * guardada que no tenía vendedor queda a nombre del dueño del código.
   */
  async payOrderWithSeller(orderId: number, dto: PayOrderDto, sellerCode: string) {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return chargeSavedOrderWithSeller(
      this.prisma,
      {
        storeId,
        orderId,
        policy: readSellerCodePolicy(await this.settingsService.getSettings()),
        sellerCode,
      },
      () => this.payOrder(orderId, dto, { allowCodPromise: true }),
      (error) =>
        this.logger.error(`Seller not saved on order ${orderId}: ${String(error)}`),
    );
  }

  /**
   * QUI-1458 — cobrar una orden guardada confirma la venta, igual que en
   * `POST /store/payments/pos`: lo que no se prepara queda entregado aunque
   * falten platos en cocina. En una mesa, solo lo que esperaba confirmación
   * (QR). «Procesar orden completa» no avisa: ella misma entrega todo enseguida.
   */
  private requestAutoDeliveryAfterCharge(
    order: { id: number; store_id: number },
    options: { strictKitchenPending?: boolean } | undefined,
    settings: unknown,
  ): void {
    if (options?.strictKitchenPending) return;
    requestAutoDelivery(this.eventEmitter, {
      store_id: order.store_id,
      order_id: order.id,
      trigger: 'added',
      whole_order: true,
      ...(settings ? { settings } : {}),
    });
  }

  /**
   * QUI-1484 — con «Enviar a cocina al pedir», lo que se cobra o queda contra
   * entrega desde Órdenes va solo a cocina. Se pide aquí y no por
   * `order.status_changed`: ese aviso sale con el estado del reclamo
   * (`processing`), no con el de antes de cobrar. «Procesar orden completa»
   * (`strictKitchenPending`) entrega todo enseguida y no lo pide.
   */
  private requestKitchenAfterCharge(
    order: SaleLaneOrder & { id: number; store_id: number; service_session_id?: number | null },
    options: { strictKitchenPending?: boolean } | undefined,
  ): void {
    const source = autoFireSourceOf(order);
    if (!source || options?.strictKitchenPending || order.service_session_id != null) return;
    requestKitchenAutoFire(this.eventEmitter, {
      store_id: order.store_id,
      order_id: order.id,
      source,
    });
  }

  /**
   * ¿Falta enviar platos que van a salir solos a cocina? Cobrada, la orden queda
   * en `processing` hasta que la cocina los entregue, igual que con platos ya
   * enviados: cerrada no se podrían enviar.
   */
  private async awaitsKitchenAutoFire(
    order: SaleLaneOrder & {
      id: number;
      service_session_id?: number | null;
      stores?: { industries?: unknown } | null;
    },
    options: { strictKitchenPending?: boolean } | undefined,
    settings: unknown,
  ): Promise<boolean> {
    const source = autoFireSourceOf(order);
    if (!source || options?.strictKitchenPending || order.service_session_id != null) return false;
    const restaurant = (settings as { restaurant?: unknown } | null | undefined)?.restaurant;
    if (!autoFiresSource(restaurant, source)) return false;
    if (!storeIsRestaurant((order as any).stores?.industries)) return false;
    // Una mesa o un programado no salen por aquí: tienen su propio momento.
    const unsent = await this.prisma.order_items.count({
      where: {
        ...unsentDishesWhere(order.id),
        orders: { fulfillment_schedule: { is: null }, table_sessions: { none: {} } },
      },
    });
    return unsent > 0;
  }

  /**
   * Pay an order from POS (created state)
   * - Direct payment: goes to finished
   * - Online payment: goes to pending_payment
   *
   * Round 1 MAJOR #11: cada rechazo de negocio por CONFLICTO DE ESTADO
   * (estado ilegal, método desconocido, falta de stock del finish, cocina
   * pendiente, etc.) se traduce a `ORD_FLOW_PAYMENT_FAILED_001` con el
   * código tipado original en `details.cause_code`. El cliente ve un
   * 409 con un único código de superficie (`ORD_FLOW_PAYMENT_FAILED_001`)
   * y el `cause_code` lo mapea a la causa real para soporte y la UI.
   *
   * PLAN-pago-multimetodo-pendientes paso 3: esto NO aplica a un rechazo de
   * VALIDACIÓN de payload (Σ de tramos ≠ total, método no directo, más de
   * un tramo en efectivo, monto recibido menor al tramo en efectivo, cuenta
   * bancaria inválida/ajena) — esos ya vienen tipados de
   * `normalizePaymentLegs`/`resolveAndValidateBankAccount` y se relanzan tal
   * cual: 400 con su propio `error_code` (`PAY_MULTI_TENDER_*`,
   * `PAY_INVALID_AMOUNT_001`, `PAY_VALIDATE_001`), nunca el 409 genérico.
   */
  async payOrder(
    orderId: number,
    dto: PayOrderDto,
    options?: {
      strictKitchenPending?: boolean;
      deferFinish?: boolean;
      /** «Registrar Pago» de un domicilio: contra entrega deja la orden por cobrar. */
      allowCodPromise?: boolean;
    },
  ) {
    // B23 — reintento con una clave ya usada por un pago `succeeded` de ESTA
    // orden: se devuelve el estado actual, sin tocar caja ni crear otro pago.
    const idempotencyKey = this.buildPayIdempotencyKey(orderId, dto.idempotency_key);
    if (idempotencyKey) {
      const prior = await this.prisma.payments.findFirst({
        where: {
          financial_idempotency_key: idempotencyKey,
          order_id: orderId,
          state: 'succeeded',
        },
        select: { id: true, transaction_id: true, gateway_response: true },
      });
      if (prior) {
        const gatewayResponse = (prior.gateway_response ?? {}) as Record<string, any>;
        return {
          order: await this.getOrder(orderId),
          payment: {
            transaction_id: prior.transaction_id as string,
            change: Number(gatewayResponse.change ?? 0),
          },
          idempotent_replay: true,
        };
      }
    }

    // Gate único de caja: con el switch activo, quien cobra debe tener SU
    // sesión abierta. Primero que todo — antes del claim de estado — para no
    // dejar la orden varada en `processing` cuando se rechaza.
    // Los ajustes de la tienda se leen una vez para todo este cobro.
    const chargeSettings = await this.settingsService?.getSettings?.();
    await this.sessionsService.assertSessionForSales(
      RequestContextService.getUserId(),
      chargeSettings,
    );

    // A.2 CP-facturacion-fixes — charge-time shipping gate (ADR-02). Creation stays
    // open (whatsapp/assisted orders choose the method later), but a physical order
    // that needs dispatch cannot be CHARGED without a shipping method: assign it
    // first, then charge. Read-only and placed BEFORE the state claim, so rejection
    // touches nothing; a concurrent assignment races toward a retryable error, never
    // toward a shippyless charge. La mesa (`dine_in`), `direct_delivery` y
    // `pickup` no requieren despacho; services-only carts have no physical items.
    // NOTE: checkout's extra
    // `requires_shipping === false` carve-out is skipped here — it is not a Prisma
    // column (hydrated cart object only), and `product_type !== 'service'` covers it.
    let requestedAtTable = false;
    {
      const probe = await this.prisma.orders.findFirst({
        where: { id: orderId },
        select: {
          active_financial_split_id: true,
          delivery_type: true,
          shipping_method_id: true,
          lodging_folio: { select: { id: true } },
          order_items: {
            select: {
              products: { select: { product_type: true } },
            },
          },
          payments: {
            where: { state: 'pending' },
            select: {
              state: true,
              gateway_response: true,
              store_payment_method: {
                select: {
                  system_payment_method: {
                    select: { type: true, processing_mode: true },
                  },
                },
              },
            },
          },
        },
      });
      if (probe) {
        assertNoActiveFinancialSplit(probe);
        assertNotLodgingFolioOrder(probe);
        // QUI-1351 — «Registrar pago» confirma en sitio el pago manual pendiente:
        // si lo pidió el comensal desde la mesa, vale la misma regla que confirmar.
        requestedAtTable = (probe.payments ?? []).some(isPendingTablePayment);
        // QUI-1519: lo que avisó un mesero también lo registra caja.
        if (requestedAtTable || (probe.payments ?? []).some(isReportedPayment)) assertCanConfirmTablePayments();
      }
      if (lacksShippingMethod(probe)) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_CHARGE_001);
      }
    }

    // QUI-1488 — la transferencia que pidió el comensal espera al banco también desde
    // aquí: es la misma confirmación de la mesa. «Procesar orden completa» cobra y
    // verifica después, como en las demás ventas.
    const chargesNow = !!options?.strictKitchenPending || !!options?.deferFinish;
    if (requestedAtTable && !chargesNow) {
      const requested = await this.dinerTransferToAwait(
        dto, await this.getOrderForPayment(orderId), chargeSettings,
      );
      if (requested) return this.awaitDinerTransfer(orderId, requested, dto);
    }

    // QUI-POS-E2E-R8-LIVE: FB-10 double-click race (v2 — atomic state claim).
    //
    // The state-claim inside `promoteDraftToCreated` correctly rejects
    // concurrent promotes, BUT callers who read state='created' AFTER
    // the winner committed skip the if-block entirely and still reach
    // the payment-insert path. v1's `updateMany` that only touched
    // `updated_at` did not actually serialize because the state filter
    // kept matching for every concurrent caller (state never changed).
    //
    // Fix v2: at the TOP of payOrder, atomically transition the order
    // into `processing` via `updateMany` with the pre-charge state
    // filter. PostgreSQL serializes UPDATE statements on the same row
    // (row-level lock) — the second wave blocks until the first
    // commits, then re-evaluates the WHERE and sees state='processing'
    // (not in the IN clause), so count=0 and we bail with 409
    // ORD_FLOW_PAYMENT_FAILED_001. No data is persisted when count=0.
    //
    // `processing` is also the legitimate next state for online payments,
    // so we end every successful charge either in `finished` (direct) or
    // `pending_payment`/`processing` (online) — the same state machine
    // already in use. Direct path mutates back via the existing
    // `updateOrderState` calls below; online stays in processing until
    // the gateway callback lands.
    //
    // 1060 paso 3 — capturar el estado previo al claim (lectura read-only):
    // si el finish falla tras el claim, la orden se restaura a este estado
    // en vez de quedar varada en `processing`. El pago compensado con su
    // motivo se conserva.
    const preClaimRow = await this.prisma.orders
      .findFirst({ where: { id: orderId }, select: { state: true, payment_form: true } });
    const preClaimState = (preClaimRow?.state as OrderState | undefined) ?? null;
    // B8/B4 — `delivered`/`finished` sólo son cobrables si todavía deben (COD
    // huérfana, pago anulado por `cancelPayment`, cobro devuelto): el mismo saldo
    // que bloquea «Finalizar», así una ruta que condonó lo no entregado no se
    // vuelve a cobrar. Una orden ya pagada
    // en esos estados conserva el contrato previo: 409 tipado sin tocar el
    // estado (doble submit, reintentos de red).
    if (preClaimState === 'delivered' || preClaimState === 'finished') {
      // Guardia de crédito — ANTES del claim de estado (que mueve la orden a
      // `processing`): una venta a crédito (`payment_form === '2'`, ver
      // `registerCreditPayment`) que ya salió/terminó no puede cobrarse de
      // contado por este método. Hacerlo dejaría la CxC/cuotas de crédito
      // abiertas mientras la orden queda marcada como pagada de contado. NO
      // se toca `pending_payment` (comportamiento preexistente, fuera de
      // alcance): esta guardia sólo aplica a `delivered`/`finished`.
      if (preClaimRow?.payment_form === '2') {
        throw new VendixHttpException(ErrorCodes.ORD_PAY_CREDIT_ORDER_001, undefined, {
          order_id: orderId,
          state: preClaimState,
        });
      }
      const settledCount = await this.prisma.payments.count({
        where: { order_id: orderId, state: { in: ['succeeded', 'captured'] } },
      });
      if (settledCount > 0 && !(getUnpaidBalanceForFinish(await this.getOrderForPayment(orderId)) > 0.01)) {
        throw this.wrapPaymentFailure('state_not_payable', {
          message: `Cannot pay order in state '${preClaimState}': it already has a settled payment.`,
          state: preClaimState,
          reason: 'already_settled',
        });
      }
    }
    // B8/B4 — `delivered`/`finished` also claimable: an ecommerce COD order
    // can reach `delivered`/`finished` with its balance still outstanding
    // (see checkout.service.ts ON_DELIVERY fix), and `cancelPayment` can send
    // a fully-delivered order back through here to be re-charged after
    // voiding its legs. The `isOrderFullyPaid` guard right after the claim
    // (below) is what actually rejects a double-charge on an order that is
    // ALREADY settled — widening this list only makes the row claimable; it
    // does not by itself let an already-paid order be charged again.
    const claim = await this.prisma.orders.updateMany({
      where: {
        id: orderId,
        state: {
          in: [
            'draft',
            'created',
            'shipped',
            'pending_payment',
            'delivered',
            'finished',
          ],
        },
      },
      data: { state: 'processing', updated_at: new Date() },
    });
    if (claim.count === 0) {
      throw this.wrapPaymentFailure('state_not_payable', {
        message: `Cannot pay order: another concurrent charge already claimed it.`,
        state: 'unknown',
        reason: 'lost_pay_order_claim_race',
      });
    }

    const draftReservations: DraftReservationKey[] = [];
    let draftStoreId: number | null = null;
    let paymentPersisted = false;
    let paymentCompensated = false;
    // Ya se devolvió la orden: otra caja puede haberla tomado, no se devuelve dos veces.
    let claimRestored = false;
    // QUI-1488 — total y propina de una orden que ya espera una transferencia.
    let awaitedTotals: Prisma.ordersUncheckedUpdateManyInput | null = null;
    const restoreAwaitedTotals = async (): Promise<void> => {
      if (!awaitedTotals) return;
      await this.prisma.orders.updateMany({
        where: { id: orderId, state: 'processing' },
        data: { ...awaitedTotals, updated_at: new Date() },
      });
    };
    try {
    let order = await this.getOrder(orderId);
    draftStoreId = order.store_id;

    if (order.service_session_id != null) {
      const budget = await this.prisma.service_budgets.findFirst({
        where: { store_id: order.store_id, session_id: order.service_session_id },
        orderBy: { version: 'desc' },
        select: { amount: true, currency: true, is_system: true },
      });
      const authorizedTotal = new Prisma.Decimal(order.grand_total).minus(
        order.tip_amount ?? 0,
      );
      if (serviceBudgetBlocks(budget, order.currency, authorizedTotal)) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_BUDGET_001,
          'No se puede cobrar: el total de la orden supera el presupuesto vigente o su moneda no coincide.',
          { order_id: orderId, service_session_id: order.service_session_id },
        );
      }
    }

    // QUI-1169 r1: the consumable deposit still held for the station session is
    // paid money, discounted from the balance on every channel (session page,
    // Órdenes, POS). r3: here it is only PREVIEWED (read-only; same
    // SERVICE_DEPOSIT_010/002 rejections); it is applied right before the
    // tenders are created, after the cash session, tenders and amounts were
    // validated, so a rejected charge never leaves the deposit applied.
    const heldDepositToApply =
      order.service_session_id != null
        ? await this.previewServiceSessionHeldDeposit(orderId)
        : 0;

    // The winning state claim serializes flow/pay attempts. Re-read settled
    // payments AFTER it, before draft reservation or any new payment row.
    // Same rule as `canPay`: what was returned no longer pays the sale.
    const completedRefunds = await this.completedRefundsOf(this.prisma, order);
    const settledAmount = getPaidTowardSale({ ...order, refunds: completedRefunds })
      .plus(heldDepositToApply);
    // Lo que la ruta condonó por no entregado no se cobra: se paga el mismo saldo
    // que muestran el detalle y Vex.
    const owedAmount = new Prisma.Decimal(order.grand_total).minus(settledAmount);
    const forgivenAmount = ['shipped', 'delivered', 'finished'].includes(preClaimState ?? '')
      ? await forgivenByRoute(this.prisma, { ...order, refunds: completedRefunds }, owedAmount)
      : new Prisma.Decimal(0);
    if (
      isOrderFullyPaid({ ...order, refunds: completedRefunds }, settledAmount) ||
      (forgivenAmount.gt(0) && owedAmount.minus(forgivenAmount).lte(0.01))
    ) {
      if (preClaimState && preClaimState !== 'draft') {
        await this.prisma.orders.updateMany({
          where: { id: orderId, state: 'processing' },
          data: { state: preClaimState, updated_at: new Date() },
        });
      }
      throw new VendixHttpException(ErrorCodes.ORD_PAY_ALREADY_PAID_001);
    }

    // QUI-1492 — el premio se aparta antes de reservar inventario, guardar el pago o
    // llamar a la pasarela. Si no se puede, la orden queda como estaba.
    if (order.coupon_id) {
      await this.prisma.$transaction((tx) =>
        claimLoyaltyRewardInTx(tx, {
          coupon_id: order.coupon_id!,
          order_id: orderId,
          settled: false,
          confirmed: preClaimState !== 'draft' && preClaimState !== 'created',
          unless_returned: true,
        }),
      );
    }

    // QUI-1488 — los pagos de la mesa que esperan al banco, leídos con la orden ya
    // tomada: otro cobro, con cualquier medio, se los cobraría dos veces al cliente.
    if ((order.payments ?? []).some(isAwaitedTablePayment)) {
      throw new VendixHttpException(ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001);
    }

    // El comensal la pidió mientras se tomaba la orden: se confirma como arriba.
    if (!chargesNow && (await this.dinerTransferToAwait(dto, order, chargeSettings))) {
      throw new VendixHttpException(
        ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001,
        'Un comensal acaba de pedir pagar por transferencia. Actualiza la orden y vuelve a registrar el pago.',
      );
    }

    // A reserved wallet/Wompi payment must be resumed through its payment id,
    // not by creating another pending row (or paying directly while the
    // provider may still confirm the first one). The claim serializes this
    // check with competing flow/pay calls; the outer catch restores the
    // pre-claim state when rejecting it.
    const activeDigitalReservation = preClaimState === 'pending_payment'
      ? (order.payments ?? []).find((payment) =>
          payment.state === 'pending' &&
          ['wallet', 'wompi', 'addi'].includes(
            payment.store_payment_method?.system_payment_method?.type ?? '',
          ),
        )
      : undefined;
    if (activeDigitalReservation) {
      throw this.wrapPaymentFailure('digital_payment_pending', {
        order_id: orderId,
        payment_id: activeDigitalReservation.id,
      });
    }

    // CP-POS-MODAL-SCOPE-001 / Phase C.4 — defense in depth: edit→pay without
    // customer is only allowed when the POS escape hatch is on
    // (`pos.allow_anonymous_sales=true`). Otherwise the cashier must
    // Actualizar (PUT /editor) with a customer selected before Cobrar.
    if (order.customer_id == null) {
      const settings = await this.prisma.store_settings.findFirst({
        where: { store_id: order.store_id ?? -1 },
        select: { settings: true },
      });
      // Read with the defaults, as SettingsService and the panel do: a store whose `pos`
      // section lacks the key opens anonymous tables, stations and POS sales, so its
      // payment cannot be the one place that reads the absent key as "disabled".
      const pos = mergeStoreSettingsWithDefaults(settings?.settings).pos;
      const allowAnonymous = pos?.allow_anonymous_sales === true;
      // QUI-737 (B.4) — una orden por alias (customer_id null + customer_alias
      // poblado) es otra venta legítima de "sin cliente formal": avanzar cuando
      // el flag POS `allow_alias_sales` está activo y la orden trae alias.
      const allowAlias = pos?.allow_alias_sales === true;
      const hasAlias = !!(order as any).customer_alias;
      if (!allowAnonymous && !(allowAlias && hasAlias)) {
        // Roll back the state claim we just did so the order returns to its
        // pre-attempt state and the cashier can fix the customer field.
        try {
          await this.prisma.orders.updateMany({
            where: { id: orderId, state: 'processing' },
            data: {
              state: (order.state as any) ?? 'created',
              updated_at: new Date(),
            },
          });
        } catch {
          /* swallow — surface the user-facing error anyway */
        }
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_PAY_NOT_ALLOWED_001,
        );
      }
    }

    // The post-claim reload is always processing. The pre-claim state tells us
    // whether this winning payment owns a draft's missing stock reservation.
    // Keep the order in processing throughout the charge; only the standalone
    // table/split path physically transitions draft -> created.
    if (preClaimState === 'draft') {
      try {
        // QUI-POS-E2E-R8-LIVE: FB-10 double-click race. promoteDraftToCreated
        // returns `false` when another concurrent caller already won the
        // FOR UPDATE claim and changed the state. Without this check, every
        // concurrent flow/pay would still pass `allowedPayStates` below
        // (because `order` was reloaded to 'created' by the winner) and
        // insert duplicate payment rows. Reject the second wave here with
        // the same `state_not_payable` shape every other terminal-order
        // attempt produces.
        const didPromote = await this.promoteDraftToCreated(
          orderId,
          order.store_id,
          true,
          draftReservations,
        );
        if (!didPromote) {
          throw this.wrapPaymentFailure('state_not_payable', {
            message: `Cannot pay order: another concurrent charge already claimed the draft promotion.`,
            state: 'draft',
            reason: 'lost_promotion_claim_race',
          });
        }
        // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 BLOCKER B3.
        // Emit `order.promoted_to_created` AFTER the promotion commits.
        // Carries the reservation count so a SIEM rule can flag a
        // promotion that committed without ANY reservation (e.g. a
        // service-only table order where the loop ran zero times).
        const reservationCount = await this.prisma.stock_reservations.count({
          where: {
            reserved_for_type: 'order',
            reserved_for_id: orderId,
            status: 'active',
          },
        });
        try {
          await this.auditService.logCustom(
            (RequestContextService.getUserId() ?? 0) as number,
            'order.promoted_to_created',
            AuditResource.ORDERS,
            {
              request_id:
                RequestContextService.getRequestId() ?? null,
              store_id: order.store_id ?? null,
              order_id: orderId,
              customer_id: order.customer_id ?? null,
              reservation_count: reservationCount,
            },
            orderId,
          );
        } catch (auditErr) {
          // Audit is observability, never blocks the commit.
          this.logger.warn(
            `[order.promoted_to_created audit failed] order=${orderId}: ${(auditErr as Error).message}`,
          );
        }
      } catch (err) {
        // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 BLOCKER B3.
        // `order.draft_promotion_failed` row carries the typed
        // error_code and the failing stage so a support operator can
        // triage without having to dig through nested wraps. We swallow
        // audit failures the same way the success path does.
        try {
          await this.auditService.logCustom(
            (RequestContextService.getUserId() ?? 0) as number,
            'order.draft_promotion_failed',
            AuditResource.ORDERS,
            {
              request_id:
                RequestContextService.getRequestId() ?? null,
              store_id: order.store_id ?? null,
              order_id: orderId,
              customer_id: order.customer_id ?? null,
              error_code:
                (err as any)?.errorCode ?? (err as any)?.code ?? 'n/a',
              error_stage:
                (err as any)?.stage ??
                (err as any)?.details?.stage ??
                'draft_promote_failed',
              error_message:
                err instanceof Error ? err.message : String(err),
            },
            orderId,
          );
        } catch (auditErr) {
          this.logger.warn(
            `[order.draft_promotion_failed audit failed] order=${orderId}: ${(auditErr as Error).message}`,
          );
        }
        throw this.wrapPaymentFailure('draft_promote_failed', err);
      }
      // Reload while the payment claim remains processing. The promotion only
      // reserves stock and touches the header: lines and payments are the ones
      // read under the claim.
      const promotedHeader = await this.prisma.orders.findFirst({
        where: { id: orderId },
      });
      if (!promotedHeader) throw new NotFoundException(`Order #${orderId} not found`);
      order = { ...order, ...promotedHeader };
    }

    const allowedPayStates: OrderState[] = ['created', 'shipped', 'processing'];
    if (!allowedPayStates.includes(order.state as OrderState)) {
      // QUI-POS-E2E-R8-LIVE: if we just claimed the order into `processing`
      // for the race-claim above but the rest of payOrder then decides the
      // order is not pay-able (e.g. an unknown state we never expected),
      // restore the prior state so the cashier can retry. We do a best-
      // effort transition back; if it fails, the operator will see the
      // order stuck in `processing` and can flip it manually.
      if (preClaimState !== 'draft') {
        try {
          await this.prisma.orders.update({
            where: { id: orderId },
            data: { state: 'created', updated_at: new Date() },
          });
        } catch (rollbackErr) {
          this.logger.error(
            `[payOrder claim rollback failed] order=${orderId}: ${(rollbackErr as Error).message}`,
          );
        }
      }
      throw this.wrapPaymentFailure('state_not_payable', {
        message: `Cannot pay order in state '${order.state}'. Order must be in 'created', 'shipped' or 'processing' state.`,
        state: order.state,
      });
    }

    const paymentMethod = await this.prisma.store_payment_methods.findFirst({
      where: { id: dto.store_payment_method_id },
      include: { system_payment_method: true },
    });

    if (!paymentMethod) {
      throw this.wrapPaymentFailure('payment_method_not_found', {
        store_payment_method_id: dto.store_payment_method_id,
      });
    }

    // QUI-1406: only Addi's notice says that a payment with Addi was made.
    if (paymentMethod.system_payment_method?.type === 'addi') {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_ONLINE_ONLY_001);
    }

    const isCodSettlement = (order.payments ?? []).some((payment) =>
      payment.state === 'pending' &&
      payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY',
    );
    if (isCodSettlement && dto.payment_type !== PaymentType.DIRECT) {
      throw new VendixHttpException(
        ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
        'Al confirmar un pago contra entrega selecciona el medio recibido: efectivo, transferencia o datáfono.',
      );
    }

    if (
      preClaimState === 'pending_payment' &&
      dto.payment_type === PaymentType.ONLINE &&
      ['wallet', 'wompi'].includes(paymentMethod.system_payment_method?.type ?? '')
    ) {
      const existingPending = (order.payments ?? []).find((payment) => payment.state === 'pending');
      if (existingPending) {
        throw this.wrapPaymentFailure('payment_pending', {
          order_id: orderId,
          payment_id: existingPending.id,
        });
      }
    }

    // Cobro multimétodo de contado — guarda upfront: `payments[]` sólo se
    // acepta con `payment_type: 'direct'`. Va AQUÍ (y no en cada rama) porque
    // la rama shipped ignora `payment_type`: sin esta guarda, un
    // shipped+online+tramos cobraría de contado un pago de pasarela. Se lanza
    // SIN envolver para que la superficie sea 400
    // `PAY_MULTI_TENDER_METHOD_NOT_ALLOWED` (no el 409 genérico del wrap).
    if (
      dto.payment_type === PaymentType.ONLINE &&
      Array.isArray(dto.payments) &&
      dto.payments.length > 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
        'El cobro multimétodo de contado sólo se acepta con payment_type direct.',
        { payment_type: dto.payment_type, legs: dto.payments.length },
      );
    }

    // -- Propina (T3) ------------------------------------------------------
    // El cobro desde el detalle de orden acepta propina igual que el POS y el
    // cierre de mesa. La resolucion vive en `resolveTip`
    // (common/utils/tip.util.ts), compartida con
    // `PaymentsService.applyPosPaymentToTableSession`: dos implementaciones de
    // la misma regla divergen, y una propina que se calcula distinto segun por
    // donde cobro el operador es un descuadre que nadie ve hasta la
    // conciliacion.
    //
    // Convencion heredada del POS: la propina es ADITIVA al `grand_total` y
    // queda FUERA de `subtotal_amount` y `tax_amount` -- no es ingreso ni base
    // gravable. Se persiste aparte en `orders.tip_amount` y la contabilidad la
    // reconoce como pasivo custodio (propinas por pagar).
    //
    // Se persiste ANTES de cualquier cargo y `order` se recarga, para que los
    // TRES sitios de cobro de abajo lean un `grand_total` ya con la propina
    // incluida. Tocarlos uno por uno es como se consigue que dos de los tres
    // cobren la cifra correcta.
    const roundTipMoney = (value: number) =>
      Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
    if (dto.tip_amount != null || dto.tip_type != null) {
      // E.6: the percentage base is gross products, before discounts and
      // excluding shipping or any previously persisted tip.
      const grossProductsBase = roundTipMoney(
        Number(order.subtotal_amount || 0) + Number(order.tax_amount || 0),
      );
      if (dto.tip_amount || dto.tip_value) {
        const tipSettings = chargeSettings;
        assertTipAllowed(
          dto,
          resolveTipPolicy(
            (tipSettings as any)?.pos?.tips,
            storeIsRestaurant((order as any).stores?.industries),
          ),
          grossProductsBase,
          roundTipMoney,
        );
      }
      const incomingTip = resolveTip(
        dto,
        grossProductsBase,
        roundTipMoney,
      );
      // Una propina sobre un abono de credito descuadra el plan de cuotas ya
      // calculado: el `grand_total` subiria DESPUES de que las cuotas fijaron
      // sus montos, y la ultima cuota quedaria corta sin que nada avise. Se
      // rechaza en voz alta; ignorar el campo en silencio es peor.
      if (incomingTip.amount > 0 && dto.installment_id != null) {
        if (preClaimState !== 'draft') {
          try {
            await this.prisma.orders.update({
              where: { id: orderId },
              data: { state: 'created', updated_at: new Date() },
            });
          } catch (rollbackErr) {
            this.logger.error(
              `[payOrder tip rollback failed] order=${orderId}: ${(rollbackErr as Error).message}`,
            );
          }
        }
        throw this.wrapPaymentFailure('tip_not_allowed_on_installment', {
          message:
            'No se puede registrar propina en el abono de una cuota: alteraria el plan de cuotas ya calculado.',
          order_id: orderId,
          installment_id: dto.installment_id,
          tip_amount: incomingTip.amount,
        });
      }
      // Idempotente: `grand_total` ya incluye cualquier propina persistida en
      // un intento anterior, asi que se descuenta antes de sumar la nueva. Sin
      // esto, un reintento tras un cargo fallido cobra la propina dos veces.
      const previousTip = Number((order as any).tip_amount || 0);
      const baseTotal = roundTipMoney(
        Number(order.grand_total || 0) - previousTip,
      );
      const newGrandTotal = roundTipMoney(baseTotal + incomingTip.amount);
      if (
        incomingTip.amount !== previousTip ||
        newGrandTotal !== Number(order.grand_total || 0)
      ) {
        // Si este cobro no entra, la transferencia en espera debe seguir cubriendo el total.
        if ((order.payments ?? []).some(isAwaitingBank)) {
          awaitedTotals = {
            tip_amount: order.tip_amount,
            tip_type: order.tip_type,
            tip_value: order.tip_value,
            tip_waiter_id: order.tip_waiter_id,
            grand_total: order.grand_total,
          };
        }
        await this.prisma.orders.update({
          where: { id: orderId },
          data: {
            tip_amount: incomingTip.amount,
            tip_type: incomingTip.type,
            tip_value: incomingTip.value,
            tip_waiter_id: dto.tip_waiter_id ?? null,
            grand_total: newGrandTotal,
            updated_at: new Date(),
          },
        });
        order = await this.getOrder(orderId); // recarga: grand_total con propina
      }
    }

    // Existing partial abonos remain valid; charge only the outstanding
    // balance, including any tip just persisted above.
    // QUI-1376 — lo que una ruta no entregó ya salió del pago pendiente. También
    // deja `balance_adjusted`, que `forgivenAmount` ya suma: se resta una sola vez.
    const routeUndelivered = routeUndeliveredAmount(order.payments);
    const owedTotal = new Prisma.Decimal(order.grand_total)
      .minus(Prisma.Decimal.max(forgivenAmount, routeUndelivered));
    const amountToCharge = owedTotal.minus(settledAmount).toNumber();
    if (
      options?.allowCodPromise &&
      !dto.payments?.length &&
      paymentMethod.system_payment_method?.processing_mode === 'ON_DELIVERY' &&
      order.delivery_type === 'home_delivery' &&
      order.payment_form !== '2' &&
      order.service_session_id == null &&
      (preClaimState === 'draft' || preClaimState === 'created') &&
      !(order.payments ?? []).some((payment) => payment.state === 'pending') &&
      amountToCharge > 0
    ) {
      const promised = await this.registerCodPromise(orderId, {
        storePaymentMethodId: paymentMethod.id,
        amount: amountToCharge,
        totalPaid: settledAmount.toNumber(),
        currency: order.currency,
        fromState: preClaimState,
      });
      paymentPersisted = true;
      this.requestKitchenAfterCharge(order, options);
      return promised;
    }
    const paidBalance = owedTotal.toNumber();
    const settledBalanceMetadata = {
      total_paid: paidBalance,
      remaining_balance: 0,
    };
    // Fase 2 paso 5 — `flow/pay` sobre una orden con pago manual pendiente lo
    // CONFIRMA en sitio (ver `confirmInPlaceMarker`); el marcador contra
    // entrega se anula (`cancelled`) y se crea el pago real. En ambos casos
    // nunca quedan dos pagos que sumen doble.
    const manualPendingPayments = (order.payments ?? []).filter((payment) =>
      isManualConfirmationPending(payment),
    );
    const isManualSettlement = manualPendingPayments.length > 0;
    // QUI-1519: cada tramo que caja confirma toma el aviso de su mismo método, con su
    // comprobante. Lo que avisaron con otro método no se convierte: se anula.
    // El que Pagos rechazó no respalda nada: también se anula.
    const reports = manualPendingPayments.filter(
      (payment) => isReportedPayment(payment) && !isRejectedAwaitedTransfer(payment),
    );
    const reportsByLeg: Array<ReportEvidence | null> = matchReportsToLegs<ReportEvidence>(
      reports,
      dto.payments?.length
        ? dto.payments
        : [{ store_payment_method_id: dto.store_payment_method_id, amount: dto.amount ?? amountToCharge }],
    );
    // Origen para `gateway_response.metadata`/`payment_registered`: COD manda
    // (compatibilidad histórica) cuando hay ambos marcadores; sin COD, manual.
    // Sin marcadores no se usa (el bloque de metadata no se escribe).
    const settlementOrigin = isCodSettlement
      ? 'cash_on_delivery'
      : 'manual_confirmation';
    // Comprobante del pago manual anulado → metadata del pago real. Gana el
    // primer marcador (el checkout crea uno por orden); sólo viaja si al menos
    // un campo trae valor.
    const firstManualMarker =
      reportsByLeg[0] ?? manualPendingPayments.find((payment) => !isReportedPayment(payment));
    const settlementReceipt =
      firstManualMarker &&
      (firstManualMarker.receipt_s3_key != null ||
        firstManualMarker.receipt_uploaded_at != null ||
        firstManualMarker.bank_account_id != null)
        ? {
            receipt_s3_key: firstManualMarker.receipt_s3_key ?? null,
            receipt_uploaded_at: firstManualMarker.receipt_uploaded_at ?? null,
            bank_account_id: firstManualMarker.bank_account_id ?? null,
          }
        : null;
    // Registrar pago sobre un pago online MANUAL pendiente (transferencia con
    // comprobante, voucher…): el primer tramo CONFIRMA esa misma fila en vez
    // de anularla y crear otra — el pago que el cliente hizo online es el que
    // se registra. Sólo contra entrega (`ON_DELIVERY`) conserva el
    // anular+crear histórico: su marcador no es un pago, es una promesa.
    const confirmInPlaceMarker =
      !isCodSettlement && firstManualMarker ? firstManualMarker : null;
    // Un parcial no cierra los avisos que todavía no se registran.
    const keepsOtherReports =
      dto.amount != null &&
      preClaimState === 'pending_payment' &&
      Math.round(Number(dto.amount) * 100) < Math.round(amountToCharge * 100);
    // QUI-1519: el aviso que Pagos rechazó no respalda nada; al cobrar queda anulado
    // como los demás marcadores pendientes.
    const rejectedReportIds = manualPendingPayments
      .filter((payment) => isRejectedAwaitedTransfer(payment))
      .map((payment) => payment.id);
    const settlementPendingPaymentIds = [
      ...new Set([...settlementPendingIds(order.payments), ...rejectedReportIds]),
    ].filter(
      (id) =>
        !keepsOtherReports ||
        !reports.some((report) => report.id === id) ||
        reportsByLeg.some((report) => report?.id === id),
    );
    const markerIdsToVoid = confirmInPlaceMarker
      ? settlementPendingPaymentIds.filter((id) => id !== confirmInPlaceMarker.id)
      : settlementPendingPaymentIds;
    const paymentHistoryCtx = {
      storeId: order.store_id,
      organizationId: order.stores?.organization_id,
      settlementPendingPaymentIds,
      settlementOrigin,
      settlementReceipt,
      confirmInPlacePayment: confirmInPlaceMarker,
      reportsByLeg,
      settings: chargeSettings,
      deferCashMovementUntilFinish:
        !!confirmInPlaceMarker && order.delivery_type === 'direct_delivery',
      deferCashSignalRequired: false,
      deferredCashSessionId: null as number | null,
      deferredCashSignalId: null as number | null,
      deferredCashReadyState: null as 'finished' | 'delivered' | null,
      deferredCashCompensationState: preClaimState,
      paymentMethodTypes: {} as Record<number, string>,
      paymentMethodModes: {} as Record<number, string | null>,
      routeUndelivered: routeUndelivered.gt(0),
      financialIdempotencyKey: this.buildPayIdempotencyKey(orderId, dto.idempotency_key),
    };
    // El cupón se consume con los tramos ya guardados: si lo rechaza, se
    // compensan y la orden vuelve a su estado («la orden NO queda pagada»).
    const commitCouponOrCompensate = async (
      legPayments: Parameters<OrderFlowService['cancelLegPayments']>[0],
    ): Promise<void> => {
      try {
        await this.commitCouponUseForOrder(orderId);
      } catch (error) {
        await this.cancelLegPayments(legPayments, 'coupon_commit_blocked');
        paymentCompensated = true;
        // El borrador lo reabre el catch externo (libera además sus reservas).
        if (preClaimState !== 'draft') {
          // Antes del estado: solo se devuelve mientras la orden sigue tomada.
          try {
            await restoreAwaitedTotals();
          } catch (totalsError) {
            this.logger.error(
              `[flow/pay coupon totals] order=${orderId}: ${(totalsError as Error)?.message ?? totalsError}`,
            );
          }
          await this.restorePreClaimState(orderId, preClaimState);
          claimRestored = true;
        }
        try {
          await this.cancelDeferredCashSignalAfterRestore(
            order.store_id, orderId, legPayments, paymentHistoryCtx, preClaimState,
          );
        } catch (signalError) {
          this.logger.error(
            `[flow/pay coupon deferred cash signal] order=${orderId}: ${(signalError as Error)?.message ?? signalError}`,
          );
        }
        throw error;
      }
    };
    // Fase 2 paso 5 — carril "registrar pago": SÓLO aquí `dto.amount` define lo
    // cobrado. Cubre el marcador manual y los parciales siguientes (el primer
    // registro ya anuló el marcador, así que `pending_payment` + abonos
    // `succeeded` también es carril). Fuera del carril `amount` se ignora como
    // siempre. Comparación en centavos enteros, igual que
    // `normalizePaymentLegs`.
    const toChargeCents = (value: number) =>
      Math.round(Number(value || 0) * 100);
    // Mismo predicado que la acción "Registrar pago" (`requiresPaymentRegistration`):
    // una orden WhatsApp/contra entrega en `pending_payment` con
    // `remaining_balance > 0` es carril, así que el parcial que manda el modal
    // se respeta en vez de cobrar el saldo completo en silencio. Se evalúa con
    // el estado PREVIO al claim (la orden recargada ya está en `processing`).
    const isManualLane =
      isManualSettlement ||
      (preClaimState === 'pending_payment' &&
        (settledAmount.gt(0) ||
          requiresPaymentRegistration({
            state: preClaimState,
            remaining_balance: (order as any).remaining_balance,
            payments: order.payments,
          })));
    const isChargeAmountLane =
      isManualLane && dto.payment_type === PaymentType.DIRECT;
    let chargeAmount = amountToCharge;
    if (isChargeAmountLane && dto.amount != null) {
      chargeAmount = Number(dto.amount);
      // Total $0 (cupón 100 %): registrar 0 sobre saldo 0 es válido.
      if (
        !Number.isFinite(chargeAmount) ||
        toChargeCents(chargeAmount) < 0 ||
        (toChargeCents(chargeAmount) === 0 && toChargeCents(amountToCharge) > 0)
      ) {
        throw new VendixHttpException(
          ErrorCodes.PAY_INVALID_AMOUNT_001,
          'El monto a cobrar debe ser mayor a cero.',
          { amount: dto.amount },
        );
      }
      // Lo cobrado nunca supera el saldo, en ningún método: el "de más" en
      // efectivo entra por `amount_received` y sale como vuelto (`change`).
      if (toChargeCents(chargeAmount) > toChargeCents(amountToCharge)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_INVALID_AMOUNT_001,
          'El monto a cobrar no puede superar el saldo pendiente.',
          { amount: dto.amount, outstanding_balance: amountToCharge },
        );
      }
    }
    // El Punto de Venta pide el total del carrito: con parte de un abono devuelta la
    // tienda conserva dinero y el cliente pagaría de más. El detalle no manda `amount`.
    if (
      !isChargeAmountLane &&
      dto.amount != null &&
      toChargeCents(dto.amount) > toChargeCents(amountToCharge) &&
      (order.payments ?? []).some((payment) => payment.state === 'partially_refunded')
    ) {
      throw new VendixHttpException(
        ErrorCodes.POS_DRAFT_DUPLICATE_ORDER_001,
        `La orden ${order.order_number ?? `#${orderId}`} tiene un abono devuelto en parte. Cobra lo que falta desde el detalle de la orden.`,
      );
    }
    // Parcial = monto explícito menor al saldo. Vive en `pending_payment` (la
    // orden "permanece" ahí) y en una orden ya enviada que se paga con datáfono
    // al entregar: una remisión rechazada no se cobra, y su valor queda de saldo
    // para cuando vuelva a salir (QUI-1376). En cualquier otro estado se rechaza
    // en voz alta en vez de cobrar de más en silencio.
    const allowsPartialAmount =
      preClaimState === 'pending_payment' ||
      (preClaimState === 'shipped' &&
        !isCodSettlement &&
        order.payment_form !== '2' &&
        firstManualMarker?.store_payment_method?.system_payment_method?.type ===
          'voucher');
    const wantsPartialAmount =
      isChargeAmountLane &&
      dto.amount != null &&
      toChargeCents(chargeAmount) < toChargeCents(amountToCharge);
    if (wantsPartialAmount && !allowsPartialAmount) {
      throw new VendixHttpException(
        ErrorCodes.PAY_PARTIAL_NOT_ALLOWED_001,
        undefined,
        {
          order_id: orderId,
          pre_claim_state: preClaimState,
          amount: dto.amount,
        },
      );
    }
    const isPartialCharge = wantsPartialAmount;
    paymentHistoryCtx.deferCashSignalRequired =
      paymentHistoryCtx.deferCashMovementUntilFinish && !isPartialCharge;
    paymentHistoryCtx.deferredCashReadyState = paymentHistoryCtx.deferCashSignalRequired
      ? preClaimState === 'delivered' ? 'delivered' : 'finished'
      : null;
    // Lo que el normalizador debe cuadrar: el parcial, o el saldo exacto (sin
    // polvo flotante de `dto.amount`) cuando se salda.
    const payableAmount = isPartialCharge ? chargeAmount : amountToCharge;

    // Cobro multimétodo de contado — normalización única (escalar → 1 tramo).
    // Sólo en los carriles que cobran de inmediato (shipped/direct): el carril
    // online crea un pago `pending` y admite pasarela, así que no normaliza.
    // El escalar reutiliza el `paymentMethod` ya cargado (sin `findMany`
    // extra); con `payments[]` los métodos se cargan por `id IN (...)` bajo
    // el scope de tienda. PLAN-pago-multimetodo-pendientes paso 3 — el
    // contrato de la app móvil distingue las dos superficies: un payload
    // inválido (montos, método no permitido, Σ≠total) es un rechazo de
    // VALIDACIÓN y sale como 400 con su propio `error_code`
    // (`PAY_MULTI_TENDER_*`/`PAY_INVALID_AMOUNT_001`), tal cual lo tipa el
    // normalizador — ya NO se envuelve. Sólo un conflicto de ESTADO del
    // flujo (orden no cobrable, cocina pendiente, finish bloqueado, etc.)
    // sigue siendo 409 `ORD_FLOW_PAYMENT_FAILED_001` con la causa tipada en
    // `details.cause_code`.
    const isPreClaimDeliveredOrFinished =
      preClaimState === 'delivered' || preClaimState === 'finished';
    const isImmediateCharge =
      preClaimState === 'shipped' ||
      isPreClaimDeliveredOrFinished ||
      dto.payment_type === PaymentType.DIRECT;
    let legs: NormalizedLeg[] = [];
    let change = 0;
    let legMethodTypes: Record<number, string> = {};
    const legMethodModes: Record<number, string | null> = {};
    if (isImmediateCharge) {
      const requestedLegs = Array.isArray(dto.payments) ? dto.payments : [];
      let methodsById: Record<number, PaymentLegMethodInfo>;
      if (requestedLegs.length > 0) {
        const legMethodIds = [
          ...new Set(requestedLegs.map((leg) => leg.store_payment_method_id)),
        ];
        const legRows = await this.prisma.store_payment_methods.findMany({
          where: { id: { in: legMethodIds } },
          include: { system_payment_method: true },
        });
        if (isCodSettlement && legRows.some((row) => !isActualCodTender(row.system_payment_method))) {
          throw new VendixHttpException(
            ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
            'Contra entrega solo admite el método realmente recibido: efectivo, transferencia o datáfono.',
          );
        }
        methodsById = {};
        for (const row of legRows) {
          methodsById[row.id] = {
            type: row?.system_payment_method?.type ?? '',
            processing_mode:
              row?.system_payment_method?.processing_mode ?? null,
            // Plan PLAN-pago-multimetodo-fixes paso 2 — mismo fallback que
            // ya usa la respuesta del POS (payments.service.ts ~2088):
            // nombre visible de la tienda, luego el del sistema, nunca vacío.
            display_name:
              (row as any)?.display_name ||
              row?.system_payment_method?.display_name ||
              'Unknown',
            // PR #858 hallazgo 1 — etiqueta CONTABLE, separada de la de UI:
            // `payment.received` la lleva como `payment_method` y
            // `resolveCashBankKey` elige Caja/Bancos con ella. Un efectivo
            // que la tienda renombró «Caja» no debe caer en Bancos. Misma
            // fuente que el POS (`payments.service.ts` ~1880).
            accounting_method:
              row?.system_payment_method?.display_name || 'Unknown',
          };
        }
      } else {
        if (isCodSettlement && !isActualCodTender(paymentMethod.system_payment_method)) {
          throw new VendixHttpException(
            ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
            'Contra entrega solo admite el método realmente recibido: efectivo, transferencia o datáfono.',
          );
        }
        methodsById = {
          [dto.store_payment_method_id]: {
            type: paymentMethod.system_payment_method?.type ?? '',
            processing_mode:
              paymentMethod.system_payment_method?.processing_mode ?? null,
            display_name:
              (paymentMethod as any)?.display_name ||
              paymentMethod.system_payment_method?.display_name ||
              'Unknown',
            accounting_method:
              paymentMethod.system_payment_method?.display_name || 'Unknown',
          },
        };
      }
      for (const [id, info] of Object.entries(methodsById)) {
        legMethodTypes[Number(id)] = info.type;
        legMethodModes[Number(id)] = info.processing_mode ?? null;
      }
      try {
        const normalized = normalizePaymentLegs(
          dto,
          payableAmount,
          methodsById,
        );
        legs = normalized.legs;
        change = normalized.change;
      } catch (err) {
        // PLAN-pago-multimetodo-pendientes paso 3 — el normalizador ya tipa
        // el rechazo (`PAY_MULTI_TENDER_SUM_MISMATCH`,
        // `PAY_MULTI_TENDER_METHOD_NOT_ALLOWED`,
        // `PAY_MULTI_TENDER_MULTIPLE_CASH`, `PAY_INVALID_AMOUNT_001`, …): es
        // un rechazo de VALIDACIÓN de payload, no un conflicto de estado del
        // flujo. Se relanza tal cual SIN envolver para que la superficie sea
        // 400 con su propio `error_code` — mismo criterio que la guarda
        // `payment_type: 'online' + payments[]` de arriba (~:1537). Sólo un
        // error no tipado (infra) cae al 409 genérico de `wrapPaymentFailure`.
        if (err instanceof VendixHttpException) {
          throw err;
        }
        throw this.wrapPaymentFailure('multi_tender_legs', err as Error);
      }
    }

    // Fase 2 paso 5 — pago PARCIAL del carril manual (`amount` < saldo, orden
    // en `pending_payment`): registra los pagos `succeeded`, actualiza
    // `total_paid`/`remaining_balance` y restaura el claim, SIN transición de
    // estado (nada de `updateOrderState`: sin consumo de stock, sin factura,
    // sin ETA, sin proyección a mesa; el cupón se consume al saldar). La acción
    // "Registrar pago" sigue disponible para el saldo (paso 6).
    Object.assign(paymentHistoryCtx.paymentMethodTypes, legMethodTypes);
    Object.assign(paymentHistoryCtx.paymentMethodModes, legMethodModes);

    // QUI-1169 r3: every validation that can reject this charge has passed.
    // The tenders resolve the open cash session inside their transaction, so it
    // is checked here first with the same rule; only then is the previewed
    // deposit applied (its own transaction) and the order reloaded.
    if (heldDepositToApply > 0) {
      if (!confirmInPlaceMarker && legs.some((leg) => Number(leg.amount) > 0)) {
        await this.resolveCashSessionForSale(chargeSettings);
      }
      const appliedDeposit = await this.applyServiceSessionHeldDeposit(orderId);
      if (Math.round(appliedDeposit * 100) !== Math.round(heldDepositToApply * 100)) {
        throw this.wrapPaymentFailure('service_deposit_changed', {
          message: 'El anticipo de la atención cambió durante el cobro. Vuelve a intentarlo.',
          order_id: orderId,
          expected: heldDepositToApply,
          applied: appliedDeposit,
        });
      }
      order = await this.getOrder(orderId);
    }

    // QUI-1488 — «Esperar la confirmación»: la transferencia queda pendiente, como un
    // pago en línea, y la venta espera a que Pagos la verifique.
    const awaitedLeg = this.transferToAwait({
      dto, legs, legMethodTypes, order, preClaimState, manualPendingPayments,
      settings: chargeSettings,
      excluded: isPartialCharge || isCodSettlement || !!options?.strictKitchenPending || !!options?.deferFinish,
    });
    if (awaitedLeg) {
      const paidLegs = legs.filter((leg) => leg !== awaitedLeg);
      // QUI-1519: cada tramo hereda el comprobante de su aviso; los avisos se cierran
      // cuando la transferencia ya quedó esperando.
      const awaitedReport = reportsByLeg[legs.indexOf(awaitedLeg)] ?? null;
      const reportIds = reports.map((report) => report.id);
      const accounts = await this.resolveLegBankAccounts([awaitedLeg], order.store_id);
      const legPayments = paidLegs.length
        ? await this.createLegPayments(orderId, order.currency, paidLegs, change, {
            ...paymentHistoryCtx,
            confirmInPlacePayment: null,
            settlementReceipt: null,
            reportsByLeg: paidLegs.map((leg) => reportsByLeg[legs.indexOf(leg)] ?? null),
            deferCashMovementUntilFinish: false,
            deferCashSignalRequired: false,
            deferredCashReadyState: null,
          })
        : [];
      paymentPersisted = legPayments.length > 0;
      const transactionId = await this.generateTransactionId();
      const awaitedMetadata = {
        total_paid: settledAmount
          .plus(paidLegs.reduce((sum, leg) => sum + Number(leg.amount), 0))
          .toNumber(),
        remaining_balance: Number(awaitedLeg.amount),
      };
      let pendingPayment: { id: number };
      try {
        await cancelRejectedAwaitedTransfers(
          this.prisma as unknown as Prisma.TransactionClient,
          this.orderHistoryService,
          { id: orderId, store_id: order.store_id, organization_id: order.stores?.organization_id },
          manualPendingPayments,
        );
        pendingPayment = await this.prisma.payments.create({
          data: {
            order_id: orderId,
            store_payment_method_id: awaitedLeg.store_payment_method_id,
            bank_account_id: accounts.get(awaitedLeg) ?? null,
            amount: awaitedLeg.amount,
            currency: order.currency,
            state: 'pending',
            collected_by_user_id: currentCollectorUserId(),
            transaction_id: transactionId,
            gateway_reference: awaitedLeg.payment_reference ?? awaitedReport?.gateway_reference ?? null,
            gateway_response: { payment_type: 'direct', metadata: { awaiting_bank: true } },
            ...(awaitedReport?.receipt_s3_key
              ? {
                  receipt_s3_key: awaitedReport.receipt_s3_key,
                  receipt_uploaded_at: awaitedReport.receipt_uploaded_at ?? null,
                }
              : {}),
          },
          select: { id: true },
        });
        await this.voidSettlementPendingMarkers(reportIds);
        if (preClaimState === 'pending_payment') {
          await this.prisma.orders.update({
            where: { id: orderId },
            data: { ...awaitedMetadata, updated_at: new Date() },
          });
          await this.restorePreClaimState(orderId, preClaimState);
        } else {
          await this.updateOrderState(orderId, 'pending_payment', awaitedMetadata, {
            historyFromState: preClaimState,
          });
        }
      } catch (error) {
        // Nada quedó esperando: se devuelve lo cobrado en los otros medios y se reabre la orden.
        await this.prisma.payments.updateMany({
          where: { order_id: orderId, transaction_id: transactionId, state: 'pending' },
          data: { state: 'cancelled', updated_at: new Date() },
        });
        // Los avisos siguen por registrar.
        if (reportIds.length) {
          await this.prisma.payments.updateMany({
            where: { id: { in: reportIds }, order_id: orderId, state: 'cancelled' },
            data: { state: 'pending', updated_at: new Date() },
          });
        }
        if (legPayments.length) {
          await this.cancelLegPayments(legPayments, 'awaiting_transfer_blocked');
          paymentCompensated = true;
        }
        throw error;
      }
      paymentPersisted = true;
      paymentCompensated = false;
      await this.recordClosedReports(
        order,
        reports.map((report) => {
          const leg = legs[reportsByLeg.findIndex((taken) => taken?.id === report.id)];
          const registeredAs =
            leg === awaitedLeg ? pendingPayment.id : (legPayments[paidLegs.indexOf(leg)]?.payment.id ?? null);
          return { report, registeredAs };
        }),
      );
      if (legPayments.length) await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);
      this.eventEmitter.emit('payment.awaiting_transfer', { store_id: order.store_id, payment_id: pendingPayment.id });
      this.logger.log(`Order #${orderId} waits for the bank to confirm payment #${pendingPayment.id}`);
      return {
        order: await this.getOrder(orderId),
        payment: { id: pendingPayment.id, transaction_id: transactionId, change },
        awaiting_transfer: true,
      };
    }

    if (isPartialCharge) {
      const legPayments = await this.createLegPayments(
        orderId,
        order.currency,
        legs,
        change,
        paymentHistoryCtx,
      );
      paymentPersisted = true;

      const partialBalanceMetadata = {
        total_paid: settledAmount.plus(chargeAmount).toNumber(),
        remaining_balance: new Prisma.Decimal(amountToCharge)
          .minus(chargeAmount)
          .toNumber(),
      };
      try {
        await this.prisma.orders.update({
          where: { id: orderId },
          data: { ...partialBalanceMetadata, updated_at: new Date() },
        });
      } catch (e) {
        // Mismo contrato que las demás ramas: si el saldo no persiste, los
        // tramos se compensan y la orden vuelve a su estado previo.
        await this.cancelLegPayments(legPayments, 'partial_balance_blocked');
        paymentCompensated = true;
        await this.restorePreClaimState(orderId, preClaimState);
        throw this.wrapPaymentFailure(
          'partial_balance_blocked',
          { order_id: orderId },
          (e as any)?.errorCode ?? 'n/a',
        );
      }
      // El claim movió `pending_payment` → `processing`: devolverla a su
      // estado, donde espera el resto del saldo.
      await this.restorePreClaimState(orderId, preClaimState);
      await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

      this.logger.log(
        `Order #${orderId} partial payment registered (${partialBalanceMetadata.total_paid} of ${paidBalance}); remaining ${partialBalanceMetadata.remaining_balance}`,
      );

      // Movimiento de caja por tramo, neto de vuelto (`leg.amount`).

      // Un `payment.received` por tramo (el asiento resuelve su rama
      // con/sin factura; la retención se prorratea a la porción de este
      // cobro). Sin `emitPosSaleCompletedIfFullyPaid`: un abono no cierra
      // la venta.
      await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

      const updatedOrder = await this.prisma.orders.findFirst({
        where: { id: orderId },
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: { include: { products: true, product_variants: true } },
          payments: true,
        },
      });

      return {
        order: updatedOrder,
        ...this.buildLeggedPaymentResponse(legPayments, change),
      };
    }

    // Shipped orders: register payment without changing state
    if (preClaimState === 'shipped') {
      // Multimétodo: una fila `succeeded` por tramo (el escalar es 1 tramo).
      // El `if` falsy de efectivo + `amount_received_short` vivían aquí: la
      // validación ahora es la del normalizador (ver bloque de arriba).
      const legPayments = await this.createLegPayments(
        orderId,
        order.currency,
        legs,
        change,
        paymentHistoryCtx,
      );
      paymentPersisted = true;

      // Round 1 MAJOR #13 — cupón en `flow/pay` (shipped):
      // si la orden trae `coupon_id` y no existe `coupon_uses` aún,
      // crea la fila + incrementa `current_uses` UNA vez. Va antes de mover
      // estado y marcadores para poder compensar.
      await commitCouponOrCompensate(legPayments);

      // The claim temporarily moved shipped -> processing. Restore its
      // logistics state and persist the settled balance with the payment.
      await this.updateOrderState(orderId, 'shipped', settledBalanceMetadata, { historyFromState: preClaimState });
      await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

      const updatedOrder = await this.prisma.orders.findFirst({
        where: { id: orderId },
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: { include: { products: true, product_variants: true } },
          payments: true,
        },
      });

      this.logger.log(`Order #${orderId} payment registered while shipped`);

      // Record cash register movement per leg (non-blocking)

      // Compute and persist ETA
      await this.computeAndPersistEta(orderId, new Date(), chargeSettings);

      // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received` por
      // tramo, SÓLO en el camino de éxito (el `updateOrderState` de arriba ya
      // terminó bien).
      await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

      // Contra entrega de una orden POS: el pago de este cobro la deja saldada.
      await this.emitPosSaleCompletedIfFullyPaid(
        orderId, 'pay_order.shipped', 'presential', chargeSettings,
      );
      // La proyección a mesa es first-wins e idempotente (`markSessionPaid`
      // reclama con `paid_at IS NULL`): un solo llamado con el primer tramo
      // basta y conserva el comportamiento escalar.
      await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);

      return {
        order: updatedOrder,
        ...this.buildLeggedPaymentResponse(legPayments, change),
      };
    }

    // B1b (order-truth-and-invoice-tz plan) — `delivered` orders settle
    // money ONLY. The goods already left; finishing (stock commit,
    // `order.completed`, the POS invoice) is a SEPARATE, explicit action
    // (`confirm_delivery`/`finishOrder`), not a side effect of collecting a
    // payment. Mirrors the `shipped` branch above (register the legs without
    // driving the state machine through `validateTransition`) but, unlike
    // `shipped`, deliberately does NOT call `emitPosSaleCompletedIfFullyPaid`
    // here — invoicing a `delivered` payment now would emit before the sale
    // is actually closed; the finalize step is what has to trigger it.
    if (preClaimState === 'delivered') {
      const legPayments = await this.createLegPayments(
        orderId,
        order.currency,
        legs,
        change,
        paymentHistoryCtx,
      );
      paymentPersisted = true;

      await commitCouponOrCompensate(legPayments);

      let updatedOrder;
      try {
        updatedOrder = await this.updateOrderState(orderId, 'delivered', {
          paid_at: new Date(),
          ...settledBalanceMetadata,
        }, { historyFromState: preClaimState });
      } catch (e) {
        // Same contract as every other branch: a state-write failure after
        // the legs were created compensates instead of leaving them orphaned.
        await this.cancelLegPayments(legPayments, 'finish_blocked');
        paymentCompensated = true;
        await this.restorePreClaimState(orderId, preClaimState);
        await this.cancelDeferredCashSignalAfterRestore(
          order.store_id, orderId, legPayments, paymentHistoryCtx, preClaimState,
        );
        throw this.wrapPaymentFailure(
          'finish_blocked',
          { order_id: orderId },
          (e as any)?.errorCode ?? 'n/a',
        );
      }

      if (paymentHistoryCtx.deferCashMovementUntilFinish) {
        await this.recordDeferredLegCashMovements(order.store_id, orderId, legPayments, paymentHistoryCtx);
      }

      // Void the settlement pending marker(s) (COD o manual) so they never
      // count as a second, parallel settlement of the same order
      // (analytics/cash-register dedupe by `payments.state`, not by count).
      await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

      this.logger.log(
        `Order #${orderId} payment registered while delivered (settled, awaiting finalize)`,
      );

      // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received` por
      // tramo, SÓLO en el camino de éxito (el `updateOrderState` de arriba ya
      // terminó bien). A diferencia de `shipped`/`finished`, esta rama no
      // llama a `emitPosSaleCompletedIfFullyPaid` (la venta aún no se cierra
      // aquí), pero el pago SÍ existe y debe reconocer su caja/banco.
      await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

      // cod-auto-invoicing S2 — orden ya entregada que termina de cobrarse:
      // se factura ahora (después del asiento del pago, nunca en paralelo).
      await this.emitDeliveredOrderInvoiceIfReady(orderId, 'pay_order.delivered');

      await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);

      return {
        order: updatedOrder,
        ...this.buildLeggedPaymentResponse(legPayments, change),
      };
    }

    // B8/B4 — `finished` orders without a succeeded payment: an ecommerce
    // COD order whose `payment.pending` marker never got replaced (checkout
    // persisted `remaining_balance = grand_total`, see checkout.service.ts
    // ON_DELIVERY fix). `isOrderFullyPaid` above already rejected any order
    // that is genuinely settled, so reaching here means this charge is
    // legitimate. Unchanged by B1b: a `finished` order that receives its
    // orphaned payment simply keeps its state.
    if (preClaimState === 'finished') {
      const legPayments = await this.createLegPayments(
        orderId,
        order.currency,
        legs,
        change,
        paymentHistoryCtx,
      );
      paymentPersisted = true;

      await commitCouponOrCompensate(legPayments);

      let updatedOrder;
      let paymentFinishPending = false;
      try {
        updatedOrder = await this.updateOrderState(orderId, 'finished', {
          paid_at: new Date(),
          finished_at: new Date(),
          ...settledBalanceMetadata,
        }, { historyFromState: preClaimState });
      } catch (e) {
        // Mismo contrato que el cobro directo: el finish falló tras crear los
        // tramos → se compensan y la orden vuelve a su estado previo.
        await this.cancelLegPayments(legPayments, 'finish_blocked');
        paymentCompensated = true;
        await this.restorePreClaimState(orderId, preClaimState);
        await this.cancelDeferredCashSignalAfterRestore(
          order.store_id, orderId, legPayments, paymentHistoryCtx, preClaimState,
        );
        throw this.wrapPaymentFailure(
          'finish_blocked',
          { order_id: orderId },
          (e as any)?.errorCode ?? 'n/a',
        );
      }

      if (paymentHistoryCtx.deferCashMovementUntilFinish) {
        await this.recordDeferredLegCashMovements(order.store_id, orderId, legPayments, paymentHistoryCtx);
      }

      // Void the settlement pending marker(s) (COD o manual) so they never
      // count as a second, parallel settlement of the same order
      // (analytics/cash-register dedupe by `payments.state`, not by count).
      await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

      this.logger.log(
        `Order #${orderId} payment registered while finished (orphaned/COD) -> finished`,
      );

      // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received` por
      // tramo, SÓLO en el camino de éxito (el `updateOrderState` de arriba ya
      // terminó bien).
      await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

      await this.emitPosSaleCompletedIfFullyPaid(
        orderId,
        `pay_order.${preClaimState}`,
        'presential',
        chargeSettings,
      );
      await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);

      return {
        order: updatedOrder,
        ...this.buildLeggedPaymentResponse(legPayments, change),
      };
    }

    if (dto.payment_type === PaymentType.DIRECT) {
      // Direct payment (cash, card at POS) - goes straight to finished.
      // Multimétodo: una fila `succeeded` por tramo (el escalar es 1 tramo).
      // El `if` falsy de efectivo + `amount_received_short` vivían aquí: la
      // validación ahora es la del normalizador (ver bloque de arriba).
      const legPayments = await this.createLegPayments(
        orderId,
        order.currency,
        legs,
        change,
        paymentHistoryCtx,
      );
      paymentPersisted = true;

      // Round 1 MAJOR #13 — cupón en `flow/pay` (direct):
      // consume una vez si la orden aún no tiene `coupon_uses` para este cupón.
      await commitCouponOrCompensate(legPayments);

      // Only auto-finish for direct_delivery (POS) or other (no shipping method).
      // Orders with home_delivery or pickup need fulfillment stages.
      const requiresFulfillment =
        options?.deferFinish === true ||
        requiresFulfillmentAfterCharge(order.delivery_type);

      if (requiresFulfillment) {
        this.validateTransition(order.state as OrderState, 'processing');
        const updatedOrder = await this.updateOrderState(
          orderId,
          'processing',
          {
            paid_at: new Date(),
            ...settledBalanceMetadata,
          },
          { historyFromState: preClaimState },
        );
        await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

        this.logger.log(
          `Order #${orderId} paid directly, moved to processing (requires fulfillment)`,
        );

        // Record cash register movement per leg (non-blocking)

        // Compute and persist ETA
        await this.computeAndPersistEta(orderId, new Date(), chargeSettings);

        // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received`
        // por tramo, SÓLO en el camino de éxito.
        await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

        await this.emitPosSaleCompletedIfFullyPaid(
          orderId,
          'pay_order.processing',
          'presential',
          chargeSettings,
        );
        await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);
        this.requestAutoDeliveryAfterCharge(order, options, chargeSettings);
        this.requestKitchenAfterCharge(order, options);

        return {
          order: updatedOrder,
          ...this.buildLeggedPaymentResponse(legPayments, change),
        };
      }

      // F2-guard (fast-track "other vía"): a direct_delivery/other order
      // whose kitchen has not handed off every fired item cannot go
      // straight to `finished` from this branch. B13: from the normal
      // "pagar" call (order detail / `/flow/pay`), that used to CANCEL the
      // just-created payment and fail the whole charge — the cashier saw a
      // rejected sale for a plate that was already in the kitchen. The
      // fixed behavior keeps the payment and lands the order in
      // `processing` (paid, pending delivery), same shape as the
      // `requiresFulfillment` branch above; the kitchen keeps owning
      // delivery through the normal `deliverOrderItem`/`confirmDelivery`
      // path once it hands the items off.
      //
      // `fastTrackOrder` reaches this same branch (not via
      // `confirmDelivery`) and its one-shot state machine (pay → ship →
      // deliver → finish, see ~5410) DOES depend on the previous
      // throw-and-abort: without it, a `processing` order with kitchen
      // items still pending would fall into fastTrackOrder's
      // `current.state === 'processing'` step and get auto-`shipOrder`'d
      // and auto-delivered, bypassing the kitchen entirely (the exact
      // double-discount/bypass risk B13 is fixing, just moved one level
      // up). So `fastTrackOrder` opts into the OLD strict behavior via
      // `options.strictKitchenPending`, preserving its existing contract;
      // only the direct "pagar" call gets the new lenient one.
      if (
        (await this.hasPendingKitchenItems(orderId)) ||
        (await this.awaitsKitchenAutoFire(order, options, chargeSettings))
      ) {
        if (options?.strictKitchenPending) {
          // Los pagos `succeeded` ya están creados arriba. Los cancelamos TODOS
          // con el mismo motivo para mantener la regla "un payment por intento
          // de cobro" y propagamos como `ORD_FLOW_PAYMENT_FAILED_001` con el
          // código tipado original como causa.
          await this.cancelLegPayments(legPayments, 'kitchen_items_pending');
          paymentCompensated = true;
          // El claim del inicio ya movió la orden a `processing`. Sin restaurar,
          // queda varada en `processing` con el pago anulado: ni cobrable (el
          // claim sólo acepta draft/created/shipped/pending_payment) ni cerrable.
          if (preClaimState !== 'draft') {
            await this.restorePreClaimState(orderId, preClaimState);
          }
          await this.cancelDeferredCashSignalAfterRestore(
            order.store_id, orderId, legPayments, paymentHistoryCtx, preClaimState,
          );
          throw this.wrapPaymentFailure(
            'kitchen_pending',
            { order_id: orderId },
            ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code,
          );
        }

        this.validateTransition(order.state as OrderState, 'processing');
        const updatedOrder = await this.updateOrderState(
          orderId,
          'processing',
          {
            paid_at: new Date(),
            ...settledBalanceMetadata,
          },
          { historyFromState: preClaimState },
        );
        await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));

        this.logger.log(
          `Order #${orderId} paid directly with pending kitchen items, moved to processing`,
        );

        await this.computeAndPersistEta(orderId, new Date(), chargeSettings);
        // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received`
        // por tramo, SÓLO en el camino de éxito.
        await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);
        await this.emitPosSaleCompletedIfFullyPaid(
          orderId,
          'pay_order.processing_kitchen_pending',
          'presential',
          chargeSettings,
        );
        await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);
        this.requestAutoDeliveryAfterCharge(order, options, chargeSettings);
        this.requestKitchenAfterCharge(order, options);

        return {
          order: updatedOrder,
          ...this.buildLeggedPaymentResponse(legPayments, change),
        };
      }

      this.validateTransition(order.state as OrderState, 'finished');
      // The succeeded payment was created above, BEFORE the finish. If the
      // finish is blocked by insufficient stock (INV_STOCK_002) or missing
      // serials (SERIAL_REQUIRED_001), the order stays 'created' and that
      // payment would be orphaned. Business rule (confirmed): keep + compensate
      // — cancel the payment (preserving the audit trail) and propagate the 409.
      // NOTE: the pending-kitchen guard above compensates the same way — it
      // cancels the payment (cancellation_reason 'kitchen_items_pending') and
      // restores the pre-claim state before throwing; this block covers the
      // finish throw.
      let updatedOrder;
      let paymentFinishPending = false;
      try {
        updatedOrder = await this.updateOrderState(orderId, 'finished', {
          paid_at: new Date(),
          finished_at: new Date(),
          ...settledBalanceMetadata,
        }, { historyFromState: preClaimState });
        await this.closeSettlementMarkers(order, markerIdsToVoid, legPayments.map(({ payment }) => payment));
      } catch (e) {
        if (e instanceof VendixHttpException) {
          await this.cancelLegPayments(
            legPayments,
            'finish_blocked_insufficient_stock',
          );
          paymentCompensated = true;
          // 1060 paso 3 — el finish falló tras el claim: restaurar el estado
          // previo al claim para no dejar la orden varada en `processing`
          // (el pago compensado con motivo se conserva arriba).
          if (preClaimState !== 'draft') {
            await this.restorePreClaimState(orderId, preClaimState);
          }
          await this.cancelDeferredCashSignalAfterRestore(
            order.store_id, orderId, legPayments, paymentHistoryCtx, preClaimState,
          );
          // Round 1 MAJOR #11: el código de superficie que ve el caller es
          // SIEMPRE `ORD_FLOW_PAYMENT_FAILED_001`. El código tipado original
          // (p.ej. `INV_STOCK_002` / `SERIAL_REQUIRED_001`) viaja en
          // `details.cause_code` para que la UI y soporte puedan pivotar.
          throw this.wrapPaymentFailure('finish_blocked', e);
        }
        // B07 — error de infraestructura (no Vendix): el pago y su `sale` ya
        // están firmes. NO se restaura el estado ni se relanza como fallo (eso
        // invitaba a cobrar otra vez): la orden queda en `processing` con el
        // marcador `finish_pending_after_payment` y se responde "pago
        // registrado, cierre pendiente". El pago es real, así que se emiten
        // sus eventos como en el camino de éxito. El marcador lleva todo lo
        // que el cierre necesita para repetirse sin el request:
        // `resumeFinishPendingAfterPayment` lo consume (un intento inmediato
        // acá abajo y `FinishPendingSweepJob` después) y, al cerrar, escribe
        // el `sale` diferido de la confirmación en sitio.
        this.logger.error(
          `[flow/pay finish_blocked_infra] order=${orderId}: pago registrado, cierre pendiente: ${(e as Error)?.message ?? 'unknown'}`,
          (e as Error)?.stack,
        );
        paymentFinishPending = true;
        const finishPendingMarker: FinishPendingAfterPaymentMarker = {
          kind: 'pay_finish',
          at: new Date().toISOString(),
          payment_ids: legPayments.map(({ payment }) => payment.id),
          user_id: RequestContextService.getUserId() ?? null,
          settled_balance: settledBalanceMetadata,
          void_marker_ids: markerIdsToVoid,
          deferred_cash_signal_id: paymentHistoryCtx.deferredCashSignalId,
          from_state: preClaimState,
          error: (e as Error)?.message ?? 'unknown',
        };
        let markerWritten = true;
        try {
          await this.appendFlowMetadata(orderId, {
            finish_pending_after_payment: finishPendingMarker,
          });
        } catch (markerError) {
          markerWritten = false;
          this.logger.error(
            `[flow/pay finish_pending marker failed] order=${orderId}: ${(markerError as Error)?.message ?? markerError}`,
          );
        }
        try {
          await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);
        } catch (eventError) {
          this.logger.error(
            `[flow/pay finish_pending events failed] order=${orderId}: ${(eventError as Error)?.message ?? eventError}`,
          );
        }
        // Un intento inmediato: un deadlock o un corte de conexión suele ser
        // transitorio. Si cierra, la venta queda completa (incluido el `sale`
        // diferido) y la respuesta deja de decir "cierre pendiente".
        // R3 #3 — sin marcador persistido el reintento usa el de memoria; si
        // tampoco cierra, la escritura del marcador se reintenta diferida
        // para que el barrido tenga qué consumir (nunca `processing` huérfana).
        try {
          paymentFinishPending =
            (await (markerWritten
              ? this.resumeFinishPendingAfterPayment(orderId)
              : this.resumeFinishPendingAfterPayment(orderId, finishPendingMarker))) !==
            'resolved';
        } catch (resumeError) {
          this.logger.error(
            `[flow/pay finish_pending immediate retry failed] order=${orderId}: ${(resumeError as Error)?.message ?? resumeError}`,
          );
        }
        if (paymentFinishPending && !markerWritten) {
          this.scheduleFinishPendingMarkerRetry(orderId, finishPendingMarker);
        }
        try {
          updatedOrder = await this.getOrder(orderId);
        } catch {
          updatedOrder = { id: orderId, state: 'processing' };
        }
        if (!paymentFinishPending) {
          return {
            order: updatedOrder,
            ...this.buildLeggedPaymentResponse(legPayments, change),
          };
        }
      }

      if (paymentFinishPending) {
        return {
          order: updatedOrder,
          ...this.buildLeggedPaymentResponse(legPayments, change),
          finish_pending: true,
          message: 'Pago registrado; el cierre de la venta quedó pendiente. No vuelvas a cobrar.',
        };
      }

      if (paymentHistoryCtx.deferCashMovementUntilFinish) {
        await this.recordDeferredLegCashMovements(order.store_id, orderId, legPayments, paymentHistoryCtx);
      }

      this.logger.log(`Order #${orderId} paid directly and finished`);

      // Record cash register movement per leg (non-blocking)

      // Compute and persist ETA
      await this.computeAndPersistEta(orderId, new Date(), chargeSettings);

      // PLAN-pago-multimetodo-pendientes paso 2 — un `payment.received` por
      // tramo, SÓLO en el camino de éxito (el `updateOrderState` de arriba ya
      // terminó bien; las ramas compensadas arriba (`finish_blocked*`,
      // `kitchen_items_pending`) ya salieron por `throw` y nunca llegan acá).
      await this.emitLegPaymentReceivedEvents(orderId, order, legPayments);

      await this.emitPosSaleCompletedIfFullyPaid(
        orderId, 'pay_order.finished', 'presential', chargeSettings,
      );
      await this.projectPaidOrderToTable(orderId, legPayments[0].payment.id);
      this.requestAutoDeliveryAfterCharge(order, options, chargeSettings);

      return {
        order: updatedOrder,
        ...this.buildLeggedPaymentResponse(legPayments, change),
      };
    } else {
      // Online payment - goes to pending_payment
      const isReservedDigitalPayment = ['wallet', 'wompi'].includes(
        paymentMethod.system_payment_method?.type ?? '',
      );
      // `order.state` is the transient processing claim, not the business
      // state the cashier paid from. Validate the real edge BEFORE creating
      // a pending row, so a rejected transition cannot strand a reservation.
      this.validateTransition(
        preClaimState === 'draft'
          ? 'created'
          : ((preClaimState ?? order.state) as OrderState),
        'pending_payment',
      );
      const transactionId = await this.generateTransactionId();

      const pendingPayment = await this.prisma.payments.create({
        data: {
          order_id: orderId,
          store_payment_method_id: dto.store_payment_method_id,
          amount: amountToCharge,
          currency: order.currency,
          state: 'pending',
          collected_by_user_id: currentCollectorUserId(),
          transaction_id: transactionId,
          // The gateway owns the eventual reference. A client-provided value
          // must not masquerade as a confirmed provider transaction.
          gateway_reference: isReservedDigitalPayment
            ? null
            : dto.payment_reference ?? null,
          gateway_response: {
            payment_type: 'online',
          },
        },
      });
      paymentPersisted = true;

      let updatedOrder;
      try {
        updatedOrder = await this.updateOrderState(
          orderId,
          'pending_payment',
          {},
          { historyFromState: preClaimState },
        );
      } catch (error) {
        // No processor has run yet. Cancel the one reserved digital row and
        // reopen the claimed order atomically, including any draft stock
        // reservation. If compensation fails, keep the claim/pending row
        // fail-closed instead of allowing a second active reservation.
        if (isReservedDigitalPayment) {
          try {
            await this.compensateUnprocessedDigitalReservation(
              orderId,
              order.store_id,
              pendingPayment.id,
              preClaimState,
              draftReservations,
            );
          } catch (compensationError) {
            this.logger.error(
              `[flow/pay digital reservation compensation failed] order=${orderId} payment=${pendingPayment.id}: ${(compensationError as Error).message}`,
            );
          }
        }
        throw error;
      }

      this.logger.log(
        `Order #${orderId} moved to pending_payment for online payment`,
      );
      return {
        order: updatedOrder,
        payment: isReservedDigitalPayment
          ? { id: pendingPayment.id, transaction_id: transactionId }
          : { transaction_id: transactionId },
      };
    }
    } catch (error) {
      // A persisted succeeded/pending payment owns its claim, even if a later
      // projection fails. A pre-payment failure must reopen every claimed
      // state, not only draft: otherwise an invalid payment method strands a
      // created order in processing with zero payments (and allows finishing).
      if (!claimRestored && (!paymentPersisted || paymentCompensated)) {
        try {
          if (preClaimState === 'draft' && draftStoreId != null) {
            await this.compensateClaimedDraftPayment(
              orderId,
              draftStoreId,
              draftReservations,
            );
          } else {
            await restoreAwaitedTotals();
            await this.restorePreClaimState(orderId, preClaimState);
          }
        } catch (compensationError) {
          // The transaction rolls back the releases too. Keep processing
          // claimed (no retry/double charge) and preserve the original error.
          this.logger.error(
            `[payOrder claim compensation failed] order=${orderId}: ${(compensationError as Error).message}`,
          );
        }
      }
      throw error;
    }
  }

  /**
   * QUI-1169 r1: applies the consumable deposit held for the order's station
   * session (`ServiceSessionsService.applyHeldDepositOnCharge`, the single
   * routine). Resolved lazily: ServiceSessionsService injects this service.
   * Returns the amount applied (0 when nothing was held).
   */
  /** QUI-1169 r3: read-only amount `applyServiceSessionHeldDeposit` would apply now. */
  async previewServiceSessionHeldDeposit(orderId: number): Promise<number> {
    if (!this.moduleRef) return 0;
    const { ServiceSessionsService: ServiceSessionsToken } = require('../../service-sessions/service-sessions.service') as typeof import('../../service-sessions/service-sessions.service');
    const serviceSessions = this.moduleRef.get(ServiceSessionsToken, { strict: false });
    const { applicable } = await serviceSessions.previewHeldDepositOnCharge(orderId);
    return applicable;
  }

  private async applyServiceSessionHeldDeposit(orderId: number): Promise<number> {
    if (!this.moduleRef) return 0;
    const { ServiceSessionsService: ServiceSessionsToken } = require('../../service-sessions/service-sessions.service') as typeof import('../../service-sessions/service-sessions.service');
    const serviceSessions = this.moduleRef.get(ServiceSessionsToken, { strict: false });
    const { applied } = await serviceSessions.applyHeldDepositOnCharge(orderId);
    return applied;
  }

  /** Resolved lazily (provider cycle); null in service-only specs without Nest. */
  private resolveTableSessions(): TableSessionsService | null {
    if (!this.moduleRef) return null;
    const { TableSessionsService: TableSessionsToken } = require('../../tables/table-sessions.service') as typeof import('../../tables/table-sessions.service');
    return this.moduleRef.get(TableSessionsToken, { strict: false });
  }

  /** A projection error is reported after the payment has committed; it must
   * never enter the charge/finish compensation path. The error says whether THIS
   * call collected (`details.payment_applied`), so the screen still prints its ticket. */
  private async projectPaidOrderToTable(orderId: number, paymentId: number | null, paymentApplied = true): Promise<void> {
    // Resolve lazily: TableSessionsService itself injects OrderFlowService, so
    // constructor injection here would create a provider (and CJS) cycle.
    // Legacy service-only specs construct this class without Nest's ModuleRef.
    try {
      const tableSessionsService = this.resolveTableSessions();
      if (!tableSessionsService) return;
      const projection = await tableSessionsService.projectOrderPaymentToTableSession(orderId, paymentId);
      // QUI-1343 — charged again after voiding a payment: `paid_at` was already
      // set, so the projection stays silent, but the other devices must see it.
      const storeId = RequestContextService.getStoreId();
      if (projection?.alreadyPaid && storeId) {
        tableSessionsService.emitSessionPaid(storeId, projection.sessionId, orderId, paymentId ?? undefined);
      }
    } catch (error) {
      this.logger.error(
        `[flow/pay table projection failed] order=${orderId} payment=${paymentId}: ${(error as Error)?.message ?? String(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new VendixHttpException(
        ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001,
        undefined,
        paymentApplied ? { payment_applied: true } : undefined,
      );
    }
  }

  /**
   * Confirm payment for an order in pending_payment or shipped state.
   * - pending_payment → processing (standard flow)
   * - shipped → shipped (payment confirmed, no state change — logistics already advanced)
   * Called from webhook handlers or manually by admin
   */
  /** Trusted settlement of the ONE physical source. No new payment is created.
   * Tables retain their KDS lifecycle/manual close; ordinary POS orders use
   * existing reservation + idempotent stock-commit services exactly once.
   */
  async settleFinancialSplitSource(orderId: number, actorUserId?: number): Promise<void> {
    return this.settlePaidSource(orderId, actorUserId, true);
  }

  /** B11: the same settlement for a table order paid through staff
   * confirmation (no financial split). Idempotent; a no-op unless the order is
   * fully paid and backed by a table session. */
  async settlePaidTableOrder(orderId: number, actorUserId?: number): Promise<void> {
    return this.settlePaidSource(orderId, actorUserId, false);
  }

  /**
   * Retained booking deposit (S17 `retain`): the `RSV-<booking>` order is born
   * finished and paid with the deposit wallet. Run the POS invoice emitter on
   * it like any paid presential sale; idempotent (an issued invoice is skipped).
   */
  async invoicePaidReservationFeeOrder(orderId: number): Promise<void> {
    await this.emitPosSaleCompletedIfFullyPaid(orderId, 'reservation_fee.retained');
  }

  /**
   * Rental order of a booking paid through its payment request (S1/S15, D6).
   * It has no checkout draft invoice, so once fully paid the POS emitter
   * issues it whatever its channel (see the `booking_rental` lane).
   */
  async invoicePaidBookingRentalOrder(orderId: number): Promise<void> {
    await this.emitPosSaleCompletedIfFullyPaid(orderId, 'booking_rental.paid', 'booking_rental');
  }

  /**
   * Station session settlement seam: once the deposit is applied and the
   * order of a `service_sessions` row is fully paid, promote it like any
   * paid POS order and run the invoice emitter (`invoicing.pos.auto_emit`).
   * Idempotent; a no-op for an order that is not backed by a session. With
   * a balance still open the cashier collects through the normal order
   * payment flow, which already triggers invoicing.
   */
  async settlePaidServiceSessionOrder(orderId: number, actorUserId?: number): Promise<void> {
    const order = await this.getOrder(orderId);
    if (order.service_session_id == null) return;
    await this.settlePaidSource(orderId, actorUserId, false, true);
    await this.emitPosSaleCompletedIfFullyPaid(orderId, 'service_session.settled');
  }

  /**
   * B07/B11 — consumer of `finish_pending_after_payment`. Repeats the closing
   * step that failed after the money was taken, never the charge itself:
   * - `pay_finish`: `processing → finished` with the settled balance, voids
   *   the settlement markers, and writes the deferred `sale` of an in-place
   *   confirmation (its close guard is already reserved).
   * - `table_settlement`: the idempotent `settlePaidTableOrder`.
   * - `paid_by_cancel`: {@link closeSalePaidByCancel}.
   * Runs as the cashier who charged. Returns `skipped` when there is no open
   * marker; a cancelled/refunded order resolves the marker without acting.
   * `waiting`: someone else is charging or closing it right now; the marker
   * stays for the next sweep.
   */
  async resumeFinishPendingAfterPayment(
    orderId: number,
    /** R3 #3 — the marker whose write failed; used only when none is persisted. */
    unpersistedMarker?: FinishPendingAfterPaymentMarker,
  ): Promise<'resolved' | 'skipped' | 'waiting'> {
    const order = await this.getOrder(orderId);
    const marker =
      this.readFinishPendingMarker(order.internal_notes) ?? unpersistedMarker ?? null;
    if (!marker) return 'skipped';
    const resume = async () => {
      const result =
        marker.kind === 'paid_by_cancel'
          ? await this.closeSalePaidByCancel(orderId, order.store_id)
          : await this.applyFinishPendingAfterPayment(orderId, order.state, marker);
      // QUI-1458: la venta quedó pagada aquí, con o sin un cobro nuevo. La mesa avisa al saldarse.
      if (result === 'resolved' && marker.kind !== 'table_settlement') {
        requestAutoDelivery(this.eventEmitter, {
          store_id: order.store_id,
          order_id: orderId,
          trigger: 'added',
          whole_order: true,
          only_if_paid: true,
        });
      }
      return result;
    };
    const context = RequestContextService.getContext();
    if (marker.user_id && context?.user_id !== marker.user_id) {
      return RequestContextService.runIsolated(
        { is_super_admin: false, is_owner: false, ...context, user_id: marker.user_id },
        resume,
      );
    }
    return resume();
  }

  /**
   * QUI-1440 — ¿la venta quedó pagada completa sin que un cobro la cerrara? `null` si no: debe,
   * no tiene pagos, vale $0, quedó sin productos, es a crédito, está dividida, es la cuenta de
   * un huésped, le queda un anticipo por liquidar o su mesa o atención sigue abierta (ahí
   * todavía se puede agregar). Lo pagado es lo mismo que mira la cancelación para el sobrante.
   */
  private async readSaleReadyToClose(
    client: Prisma.TransactionClient,
    orderId: number,
    state: string,
  ): Promise<{ total_paid: number } | null> {
    if (!UNSOLD_ORDER_STATES.has(state) && !ONGOING_SALE_STATES.has(state)) return null;
    const order = await client.orders.findFirst({
      where: { id: orderId },
      select: {
        payment_form: true,
        active_financial_split_id: true,
        lodging_folio: { select: { id: true } },
        order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
      },
    });
    if (
      !order ||
      order.payment_form === '2' ||
      order.active_financial_split_id != null ||
      order.lodging_folio ||
      isEmptiedOrder({ state, order_items: order.order_items })
    ) {
      return null;
    }
    const { paid, total, has_live_advance } = await this.readOrdinaryCharge(client, orderId);
    if (has_live_advance || !(total > 0) || !(paid > 0) || toCents(total) - toCents(paid) > 1) {
      return null;
    }
    if (await this.findOpenTableInTx(client, orderId)) return null;
    if (await hasOpenServiceSession(client as unknown as StorePrismaService, orderId)) return null;
    return { total_paid: paid };
  }

  /**
   * QUI-1440 — deja la marca de cierre en la MISMA transacción que dejó pagada la venta (al
   * cancelar) o que cerró su mesa o su atención: si después algo falla, la repara
   * `FinishPendingSweepJob`. `true` = el llamador cierra la venta después de confirmar, con
   * {@link closeMarkedSale}. Quien cierra una mesa bloquea la orden antes que la sesión.
   */
  async markSaleReadyToCloseInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number },
    options: { from: 'item_cancel'; state_before: string } | { from: 'account_close' },
  ): Promise<boolean> {
    const { state } = await lockOrderLifecycle(tx, order.id, order.store_id);
    // Al cerrar la cuenta, una venta que ya pasó por su cobro conserva su propio cierre.
    if (options.from === 'account_close' && !UNSOLD_ORDER_STATES.has(state)) return false;
    if (!(await this.readSaleReadyToClose(tx, order.id, state))) return false;
    const current = await tx.orders.findUnique({
      where: { id: order.id },
      select: { internal_notes: true },
    });
    const pending = this.readFinishPendingMarker(current?.internal_notes);
    if (pending) return pending.kind === 'paid_by_cancel';
    const marker: FinishPendingAfterPaymentMarker = {
      kind: 'paid_by_cancel',
      at: new Date().toISOString(),
      payment_ids: [],
      user_id: RequestContextService.getUserId() ?? null,
      // Si un cobro la tomó mientras se cancelaba, el estado de verdad es el de antes.
      from_state: options.from === 'item_cancel' && state === 'processing' ? options.state_before : state,
      error: '',
    };
    await this.appendFlowMetadata(order.id, { finish_pending_after_payment: marker }, tx);
    return true;
  }

  /** Cierra la venta marcada por {@link markSaleReadyToCloseInTx}. Nunca lanza: la marca queda. */
  async closeMarkedSale(orderId: number): Promise<void> {
    try {
      await this.resumeFinishPendingAfterPayment(orderId);
    } catch (error) {
      this.logger.error(
        `[paid_by_cancel] order=${orderId} not closed, left for the sweep: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * QUI-1440 — cierra una venta que quedó pagada sin un cobro nuevo, con los pasos del último
   * cobro (`payOrder`): toma la orden bajo su candado, reserva lo que falte del borrador, usa el
   * cupón y termina en {@link finishResumedPayOrder}. Solo uno la toma; los demás ven `claimed_at`
   * o la marca ya resuelta. Si falla, la orden vuelve a su estado y la marca queda.
   */
  private async closeSalePaidByCancel(
    orderId: number,
    storeId: number,
  ): Promise<'resolved' | 'skipped' | 'waiting'> {
    const inProgress = (since: Date | string | null | undefined) =>
      since != null && Date.now() - new Date(since).getTime() < SALE_CLOSE_WINDOW_MS;
    const claim = await this.prisma.$transaction(async (tx) => {
      const { state } = await lockOrderLifecycle(tx, orderId, storeId);
      const row = await tx.orders.findUnique({
        where: { id: orderId },
        select: { internal_notes: true, updated_at: true },
      });
      const marker = this.readFinishPendingMarker(row?.internal_notes);
      if (marker?.kind !== 'paid_by_cancel') return 'skipped' as const;
      if (inProgress(marker.claimed_at)) return 'waiting' as const;
      // `payOrder` deja la orden en `processing` mientras cobra.
      if (
        !marker.claimed_at && state === 'processing' && marker.from_state !== 'processing' &&
        inProgress(row?.updated_at)
      ) {
        return 'waiting' as const;
      }
      // Un cierre cortado después de escribir el estado: solo faltan sus avisos.
      const closed =
        marker.claimed_at != null &&
        (state === 'finished' || (state === 'delivered' && marker.from_state !== 'delivered'));
      const sale = closed ? null : await this.readSaleReadyToClose(tx, orderId, state);
      if (!closed && !sale) {
        await this.appendFlowMetadata(orderId, { finish_pending_after_payment: null }, tx);
        return 'resolved' as const;
      }
      const from = (marker.claimed_at ? marker.from_state : state) as OrderState;
      const claimed = { ...marker, from_state: from, claimed_at: new Date().toISOString() };
      await this.appendFlowMetadata(orderId, { finish_pending_after_payment: claimed }, tx);
      if (UNSOLD_ORDER_STATES.has(state)) {
        await tx.orders.update({
          where: { id: orderId },
          data: { state: 'processing', updated_at: new Date() },
        });
      }
      return { from, closed, marker: claimed, total_paid: sale?.total_paid ?? 0 };
    }, { timeout: 20_000, maxWait: 5_000 });
    if (typeof claim === 'string') return claim as 'resolved' | 'skipped' | 'waiting';

    const reservations: DraftReservationKey[] = [];
    try {
      if (!claim.closed) {
        if (
          claim.from === 'draft' &&
          !(await this.promoteDraftToCreated(orderId, storeId, true, reservations))
        ) {
          throw new Error(`Sale close claim lost: order=${orderId}`);
        }
        await this.commitCouponUseForOrder(orderId);
      }
      const order = await this.getOrder(orderId);
      // QUI-1488: la transferencia de la mesa que espera al banco no se anula: el dinero puede
      // llegar, y en Pagos se verifica o se rechaza.
      const marker = {
        ...claim.marker,
        void_marker_ids: settlementPendingIds(
          order.payments.filter((payment) => !isAwaitedTablePayment(payment)),
        ),
      };
      let target: 'finished' | 'processing' | null = null;
      if (!claim.closed && order.state === 'processing') {
        target =
          requiresFulfillmentAfterCharge(order.delivery_type) ||
          (await this.hasPendingKitchenItems(orderId))
            ? 'processing'
            : 'finished';
      }
      await this.finishResumedPayOrder(
        orderId, marker, { total_paid: claim.total_paid, remaining_balance: 0 }, target,
      );
      // Con todo entregado, la venta pagada avanza a «Entregada», como al entregar el último.
      if (target === 'processing') await this.syncOrderDeliveryAfterItemChange(orderId, 'advance');
      await this.emitDeliveredOrderInvoiceIfReady(orderId, 'paid_by_cancel', true);
      await this.appendFlowMetadata(orderId, {
        finish_pending_after_payment: null,
        finish_pending_resolved: {
          at: new Date().toISOString(),
          kind: marker.kind,
          state: (await this.getOrder(orderId)).state,
        },
      });
    } catch (error) {
      await this.releaseSaleCloseClaim(orderId, storeId, claim.marker, claim.from, reservations);
      throw error;
    }
    this.logger.log(`[paid_by_cancel] order=${orderId} closed from ${claim.from}`);
    return 'resolved';
  }

  /** El cierre falló: la orden vuelve a su estado y la marca queda libre para reintentar. */
  private async releaseSaleCloseClaim(
    orderId: number,
    storeId: number,
    marker: FinishPendingAfterPaymentMarker,
    from: OrderState,
    reservations: DraftReservationKey[],
  ): Promise<void> {
    try {
      if (from === 'draft') {
        await this.compensateClaimedDraftPayment(orderId, storeId, reservations);
      } else if (UNSOLD_ORDER_STATES.has(from)) {
        await this.restorePreClaimState(orderId, from);
      }
      // Si ya quedó cerrada conserva `claimed_at`: al reintentar solo faltan los avisos.
      if ((await this.getOrder(orderId)).state !== from) return;
      await this.appendFlowMetadata(orderId, {
        finish_pending_after_payment: { ...marker, claimed_at: undefined },
      });
    } catch (error) {
      this.logger.error(
        `[paid_by_cancel] order=${orderId} claim not released: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  private async applyFinishPendingAfterPayment(
    orderId: number,
    state: string,
    marker: FinishPendingAfterPaymentMarker,
  ): Promise<'resolved'> {
    let outcome: 'finished' | 'balance_due' | undefined;
    let liveBalance: { total_paid: number; remaining_balance: number } | undefined;
    if (marker.kind === 'table_settlement') {
      await this.settlePaidTableOrder(orderId, marker.user_id ?? undefined);
    } else if (state === 'processing') {
      // R3 #1 — the balance frozen in the marker may be stale: within the
      // window the order can be edited up (B22) or refunded. The finish is
      // judged with the live payments, never with `marker.settled_balance`.
      liveBalance = await this.computeLiveSettledBalance(orderId);
      if (liveBalance.remaining_balance > 0.01) {
        // Money still owed: the order stays `processing` with its real
        // balance so the cashier sees "cobrar". The deferred `sale` stays in
        // its outbox until that later finish (it waits for `ready_state`).
        await this.prisma.orders.update({
          where: { id: orderId },
          data: { ...liveBalance, updated_at: new Date() },
        });
        outcome = 'balance_due';
        this.logger.warn(
          `[finish_pending] order=${orderId} not finished: live balance ${liveBalance.remaining_balance} due (marker froze ${marker.settled_balance?.remaining_balance ?? 'n/a'})`,
        );
      } else {
        await this.finishResumedPayOrder(orderId, marker, liveBalance);
        outcome = 'finished';
      }
    }

    if (marker.kind === 'pay_finish' && marker.deferred_cash_signal_id != null) {
      // The same delivery the 60 s outbox retries; doing it now keeps the
      // drawer in step with the finish. A failure here stays queued there.
      try {
        await this.movementsService.deliverDeferredSaleCashMovement(
          marker.deferred_cash_signal_id,
        );
      } catch (error) {
        this.logger.warn(
          `[finish_pending] deferred sale movement #${marker.deferred_cash_signal_id} still queued for order=${orderId}: ${(error as Error)?.message ?? error}`,
        );
      }
    }

    await this.appendFlowMetadata(orderId, {
      finish_pending_after_payment: null,
      finish_pending_resolved: {
        at: new Date().toISOString(),
        kind: marker.kind,
        state: (await this.getOrder(orderId)).state,
        ...(outcome ? { outcome } : {}),
        ...(outcome === 'balance_due' ? { remaining_balance: liveBalance!.remaining_balance } : {}),
      },
    });
    this.logger.log(`[finish_pending] order=${orderId} ${marker.kind} resolved`);
    return 'resolved';
  }

  /** Closing step of a paid sale: `processing → finished` with the live balance.
   * `paid_by_cancel` may leave it in `processing` (dishes or shipping pending) or
   * keep its state (`null`: shipped, delivered), like `payOrder`. */
  private async finishResumedPayOrder(
    orderId: number,
    marker: FinishPendingAfterPaymentMarker,
    liveBalance: { total_paid: number; remaining_balance: number },
    target: 'finished' | 'processing' | null = 'finished',
  ): Promise<void> {
    const paidByCancel = marker.kind === 'paid_by_cancel';
    const finishedAt = new Date();
    if (target === 'finished') this.validateTransition('processing', 'finished');
    if (target === 'finished' || (target && marker.from_state !== target)) {
      await this.updateOrderState(
        orderId,
        target,
        {
          paid_at: finishedAt,
          ...(target === 'finished' ? { finished_at: finishedAt } : {}),
          ...liveBalance,
        },
        { historyFromState: (marker.from_state as OrderState | null) ?? null },
      );
    }
    if (marker.void_marker_ids?.length) {
      const order = await this.getOrder(orderId);
      await this.closeSettlementMarkers(
        order,
        marker.void_marker_ids,
        order.payments.filter((payment) => marker.payment_ids.includes(payment.id)),
      );
    }
    if (marker.from_state !== 'delivered') await this.computeAndPersistEta(orderId, finishedAt);
    if (paidByCancel) {
      // El domicilio y la tienda en línea facturan al entregarse: lo decide quien llama.
      await this.emitPosSaleCompletedIfFullyPaid(orderId, 'paid_by_cancel', 'presential', undefined, true);
    } else {
      await this.emitPosSaleCompletedIfFullyPaid(orderId, 'pay_order.finish_resumed');
    }
    if (marker.payment_ids[0] != null) {
      await this.projectPaidOrderToTable(orderId, marker.payment_ids[0], false);
    }
  }

  /** R3 #1 — balance from the live rows: Σ settled payments − Σ completed
   * refunds (same net as B22's `assertTotalNotBelowPaid`) against the current
   * `grand_total`. */
  private async computeLiveSettledBalance(
    orderId: number,
  ): Promise<{ total_paid: number; remaining_balance: number }> {
    const order = await this.getOrder(orderId);
    const gross = (order.payments ?? [])
      .filter((p) => SETTLED_PAYMENT_STATES.has(p.state))
      // QUI-576 — lo SALDADO (neto + retención sufrida). `refunds.amount` es el
      // valor documental (bruto), así que se resta contra lo saldado.
      .reduce((sum, p) => sum.plus(settledPaymentDecimal(p)), new Prisma.Decimal(0));
    const refunds = await this.prisma.refunds.findMany({
      where: { order_id: orderId, state: 'completed' },
      select: { amount: true },
    });
    const refunded = refunds.reduce(
      (sum, r) => sum.plus(new Prisma.Decimal(r.amount ?? 0)),
      new Prisma.Decimal(0),
    );
    const net = Prisma.Decimal.max(gross.minus(refunded), 0);
    const remaining = Prisma.Decimal.max(new Prisma.Decimal(order.grand_total ?? 0).minus(net), 0);
    return { total_paid: net.toNumber(), remaining_balance: remaining.toNumber() };
  }

  /**
   * R3 #2 — a sweep retry of `resumeFinishPendingAfterPayment` failed. Counts
   * it on the marker; at `FINISH_PENDING_MAX_ATTEMPTS` the marker is closed
   * into `finish_pending_review` (internal note: the money is firm, the close
   * is not), audited and logged, so the order leaves the sweep instead of
   * being retried forever.
   */
  async recordFinishPendingFailure(
    orderId: number,
    error: unknown,
  ): Promise<'retry' | 'escalated'> {
    const order = await this.getOrder(orderId);
    const marker = this.readFinishPendingMarker(order.internal_notes);
    if (!marker) return 'retry';
    const attempts = (marker.attempts ?? 0) + 1;
    const last_error = (error as Error)?.message ?? String(error);
    if (attempts < FINISH_PENDING_MAX_ATTEMPTS) {
      await this.appendFlowMetadata(orderId, {
        finish_pending_after_payment: { ...marker, attempts, last_error },
      });
      return 'retry';
    }
    const review = { ...marker, attempts, last_error, escalated_at: new Date().toISOString() };
    await this.appendFlowMetadata(orderId, {
      finish_pending_after_payment: null,
      finish_pending_review: review,
    });
    this.logger.error(
      `[finish_pending] order=${orderId} ${marker.kind} escalated to manual review after ${attempts} failed retries: ${last_error}`,
    );
    try {
      await this.auditService.log({
        userId: marker.user_id ?? undefined,
        action: 'order.finish_pending.escalated',
        resource: AuditResource.ORDERS,
        resourceId: orderId,
        metadata: review,
      });
    } catch (auditError) {
      this.logger.error(
        `[finish_pending] order=${orderId} escalation audit failed: ${(auditError as Error)?.message ?? auditError}`,
      );
    }
    return 'escalated';
  }

  /** R3 #3 — delays of the deferred marker write after the request's failed. */
  static readonly FINISH_PENDING_MARKER_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

  /**
   * R3 #3 — the marker write failed and the immediate close did not resolve:
   * retries the write off the request (same store/user context) so the sweep
   * gets a consumer. Exhausted, logs the full marker as ORPHAN for manual
   * recovery. Never throws.
   */
  private scheduleFinishPendingMarkerRetry(
    orderId: number,
    marker: FinishPendingAfterPaymentMarker,
    attempt = 0,
  ): void {
    const delays = OrderFlowService.FINISH_PENDING_MARKER_RETRY_DELAYS_MS;
    if (attempt >= delays.length) {
      this.logger.error(
        `[finish_pending ORPHAN] order=${orderId} stays processing without marker after ${delays.length} deferred writes; recover manually: ${JSON.stringify(marker)}`,
      );
      return;
    }
    const timer = setTimeout(() => {
      void this.appendFlowMetadata(orderId, { finish_pending_after_payment: marker })
        .then(() =>
          this.logger.warn(
            `[finish_pending] order=${orderId} marker written on deferred attempt ${attempt + 1}`,
          ),
        )
        .catch((error) => {
          this.logger.error(
            `[finish_pending] order=${orderId} deferred marker write ${attempt + 1} failed: ${(error as Error)?.message ?? error}`,
          );
          this.scheduleFinishPendingMarkerRetry(orderId, marker, attempt + 1);
        });
    }, delays[attempt]);
    timer.unref?.();
  }

  /** B11 — leaves the B07 marker on an order whose money is firm but whose
   * closing step failed outside `payOrder` (table staff confirmation), so
   * `FinishPendingSweepJob` repeats it. */
  async markFinishPendingAfterPayment(
    orderId: number,
    marker: Omit<FinishPendingAfterPaymentMarker, 'at'>,
  ): Promise<void> {
    await this.appendFlowMetadata(orderId, {
      finish_pending_after_payment: { ...marker, at: new Date().toISOString() },
    });
  }

  private readFinishPendingMarker(
    internalNotes: string | null | undefined,
  ): FinishPendingAfterPaymentMarker | null {
    if (!internalNotes) return null;
    try {
      const marker = JSON.parse(internalNotes)?._flow_metadata
        ?.finish_pending_after_payment;
      return marker && typeof marker === 'object' && Array.isArray(marker.payment_ids)
        ? { kind: 'pay_finish', ...marker }
        : null;
    } catch {
      return null;
    }
  }

  private async settlePaidSource(orderId: number, actorUserId: number | undefined, requireSplit: boolean, serviceSession = false): Promise<void> {
    const context = RequestContextService.getContext();
    if (actorUserId && context?.user_id !== actorUserId) {
      return RequestContextService.runIsolated({ ...context!, user_id: actorUserId },
        () => this.settlePaidSource(orderId, actorUserId, requireSplit, serviceSession));
    }
    const order = await this.getOrderForPayment(orderId);
    if (['cancelled', 'refunded'].includes(order.state)) return;
    if (requireSplit && !order.active_financial_split_id) return;
    // QUI-1360: a crédito, los abonos de Cuentas por cobrar también la saldan.
    if (!this.isSalePaid(order) && !this.isCreditSettled(order)) return;
    const table = await this.prisma.table_sessions.findFirst({ where: { order_id: orderId, store_id: order.store_id }, select: { id: true } });
    if (!requireSplit && !table && !serviceSession) return;
    if (order.state === 'draft') {
      if (table) {
        // Mesa: la promocion draft->created reserva solo lineas NO consumidas
        // al fire (`inventory_consumed_at_fire`) ni platos de cocina, y no
        // re-dispara KDS. Si la reserva falla se relanza: el caller no marca
        // los efectos del pago y /split/reconcile reintenta el cierre.
        try {
          await this.promoteDraftToCreated(orderId, order.store_id);
        } catch (err) {
          this.logger.error(
            `[settleFinancialSplitSource] promote failed for table order=${orderId}: ${(err as Error).message}`,
          );
          throw err;
        }
      } else {
        await this.promoteDraftToCreated(orderId, order.store_id);
      }
    }
    await this.prisma.orders.updateMany({
      where: { id: orderId, store_id: order.store_id, state: { in: ['created', 'pending_payment'] }, active_financial_split_id: order.active_financial_split_id },
      data: { state: 'processing', updated_at: new Date() },
    });
    // Mesa: la sesion sigue abierta (cierre manual) y el stock de platos ya se
    // consumio al fire; NO se ejecuta el commit direct_delivery. La orden queda
    // en `processing` lista para finalizar.
    if (table) {
      // QUI-1458: cobrar confirma lo que el comensal pidió por QR.
      this.requestAutoDeliveryAfterCharge(order, undefined, undefined);
      return;
    }
    const current = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: order.store_id },
      include: { order_items: { include: { products: { select: { requires_serial_numbers: true } } } } },
    });
    if (current && isCounterSale(current) && current.delivery_type === 'direct_delivery' &&
        !current.order_items.some((line) => line.products?.requires_serial_numbers)) {
      // docs/plans/no-overselling-stock-guard-plan.md step 5 (reverses
      // QUI-557): a financial-split source order is a real sale closing out
      // — it must block on insufficient stock like every other delivery
      // commit, not silently oversell with a floor of 0.
      // Step 9: unless the store's "Permitir sobreventa" switch is active,
      // in which case it logs and lets the commit go through negative.
      const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(order.store_id);
      const allowOversell = inventoryPolicy?.allowOversell === true;
      await this.orderStockCommit.commitOrderDelivery(orderId, {
        movementType: 'sale',
        blockOnInsufficient: !allowOversell,
        allowNegativeOnShortfall: allowOversell,
        onShortfall: allowOversell
          ? (item) => this.logger.warn(
              `Sobreventa permitida — orden #${orderId} split source, ${item.product_name}: requiere ${item.requested}, disponible ${item.available}.`,
            )
          : undefined,
        consumeSerials: true,
        reason: SPLIT_ACCOUNTS_SALE_NOTE, userId: actorUserId ?? context?.user_id,
      });
    }
    // QUI-1458: después de descontar, para que la entrega encuentre la línea ya descontada.
    this.requestAutoDeliveryAfterCharge(order, undefined, undefined);
    // QUI-1484: pagada por cuentas, igual que cobrada de una vez. Repetir la
    // conciliación no duplica: solo se envía lo que falta.
    this.requestKitchenAfterCharge(order, undefined);
  }

  /**
   * Confirma el pago pendiente de una orden.
   *
   * QUI-1197 (módulo Pagos): `paymentId` confirma ESE pago exacto (debe estar
   * `pending` en esta orden; si no, `PAYVAL_PAYMENT_NOT_PENDING`) y
   * `manualValidation` permite confirmar un pago de confirmación manual
   * (transferencia con comprobante) que una persona con
   * `store:payments:validate` ya verificó. Sin estas opciones el
   * comportamiento es el de siempre. `automatic` (QUI-1449) es esa misma
   * validación hecha por el asistente: sin persona no hay sesión de caja propia
   * y `guard` vuelve a comprobar todo DENTRO de la transacción, con la orden y
   * sus pagos bloqueados; si lanza, no se confirma nada. El resto del flujo (historial, cupón,
   * saldo, `payment.received` → contabilidad/cartera/notificaciones, venta
   * POS, `order.status_changed`) es el mismo para todos los llamadores.
   */
  async confirmPayment(
    orderId: number,
    opts?: {
      source?: OrderEventSource;
      paymentId?: number;
      manualValidation?: boolean;
      automatic?: { guard: (tx: Prisma.TransactionClient) => Promise<void> };
      /** QUI-1489 — lo que queda anotado en la misma transacción del cobro. No puede lanzar. */
      onConfirmed?: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ) {
    const initial = await this.getOrder(orderId);
    assertNoActiveFinancialSplit(initial);
    // QUI-1488: el pago por QR que esperaba al banco se confirma en su mesa, como
    // cuando lo confirma el mesero: puede ser parcial y la cuenta sigue abierta.
    const atTable = opts?.manualValidation
      ? initial.payments.find(
          (payment) =>
            payment.id === opts.paymentId && (isAwaitedTablePayment(payment) || isReportedAtTable(payment)),
        )
      : undefined;
    if (atTable) {
      const tableSessions = this.resolveTableSessions();
      if (!tableSessions) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      const confirmed = await tableSessions.confirmBankVerifiedPayment(orderId, atTable.id, {
        automatic: opts?.automatic,
        onConfirmed: opts?.onConfirmed,
      });
      // La cuenta de la mesa sigue abierta: confirmar este pago no factura.
      return {
        ...(await this.getOrder(orderId)),
        // `false`: el mesero lo confirmó a la vez, y su equipo ya sacó el ticket.
        payment_confirmation_applied: !(
          'payment_confirmation_applied' in confirmed && confirmed.payment_confirmation_applied === false
        ),
        invoice: false as const,
      };
    }
    // QUI-1197: validar una transferencia desde Pagos es cobrar como en
    // «Registrar pago»: mismo gate único de caja (con el switch activo, quien
    // valida debe tener SU sesión abierta), antes de cualquier claim.
    if (opts?.manualValidation && !opts.automatic) {
      await this.sessionsService.assertSessionForSales(RequestContextService.getUserId());
    }
    const afterCommit: Array<() => Promise<void>> = [];
    const result = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, initial.store_id);
      const order = await this.getOrder(orderId, tx);
      // QUI-1519: el aviso de una orden guardada se valida como la que ya espera el pago.
      const reportedOnSaved =
        order.state === 'created' &&
        !!opts?.manualValidation &&
        order.payments.some((payment) => payment.id === opts.paymentId && isReportedPayment(payment));
      // Igual que «Registrar pago»: sin método de envío, un domicilio no se cobra.
      if (reportedOnSaved && lacksShippingMethod(order)) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_CHARGE_001);
      }
      if (!['pending_payment', 'shipped'].includes(order.state) && !reportedOnSaved) {
        return {
          order,
          applied: false,
          previousState: order.state,
          confirmedPaymentId: null as number | null,
          emptiedBooking: null as Awaited<ReturnType<typeof bookEmptiedOrderPayment>>,
        };
      }
      // QUI-1360: el webhook ya dejó recibido el pago que aprobó la pasarela.
      // Cualquier otro pago pendiente (una transferencia que pidió el comensal)
      // sigue sin recibirse: aquí nunca se confirma.
      const fromGateway = opts?.source === 'webhook';
      let emptiedBooking: Awaited<ReturnType<typeof bookEmptiedOrderPayment>> = null;
      const pendingPayment = opts?.paymentId != null
        ? order.payments.find((p) => p.id === opts.paymentId && p.state === 'pending')
        : fromGateway
          ? undefined
          : order.payments.find((p) => p.state === 'pending');
      if (opts?.paymentId != null && !pendingPayment) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      // QUI-1197 (revisión ronda 3, P3-1/P3-3): validar desde Pagos re-chequea
      // BAJO el bloqueo de la orden lo que Pagos verificó antes de llamar:
      // - la transferencia salda la orden y no hay otro pago manual por
      //   confirmar (pudo aparecer entre el chequeo y este commit);
      // - el pago no fue rechazado desde su último comprobante (un rechazo
      //   concurrente toma el mismo bloqueo y deja `payment_rejected`).
      if (opts?.manualValidation && pendingPayment) {
        const otherManualPending = order.payments.some(
          (payment) => payment.id !== pendingPayment.id && isManualConfirmationPending(payment),
        );
        const refunds = await this.completedRefundsOf(tx, order);
        const unpaid = getUnpaidBalanceForFinish({ ...order, refunds });
        if (otherManualPending || Number(pendingPayment.amount) < unpaid - 0.01) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_PARTIAL_PAYMENT, undefined, {
            remaining_balance: Math.round(unpaid * 100) / 100,
            payment_amount: Number(pendingPayment.amount),
          });
        }
        if (await this.rejectedSinceLastReceipt(tx, orderId, pendingPayment)) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
        }
      }
      // QUI-1360: una venta a crédito que la pasarela ya saldó no espera por los
      // cobros que quedaron pendientes (otro comensal con su pago en línea abierto).
      const settledCredit = fromGateway && order.payment_form === '2';
      if (!settledCredit && order.payments.some(isPendingOnDelivery)) {
        throw new BadRequestException(
          'El pago contra entrega aún no se ha recibido. Selecciona el método real (efectivo, transferencia o datáfono) en Registrar Pago.',
        );
      }
      // A reserved wallet/Wompi charge is not proof of money received.
      // Only its ledger settlement or provider webhook may change the payment
      // to succeeded; the generic staff confirmation must never bypass them.
      if (!settledCredit && order.payments.some(isPendingDigitalCharge)) {
        throw new BadRequestException(
          'Este cobro digital está pendiente de confirmación del monedero o la pasarela.',
        );
      }
      // QUI-1406: same for Addi, which leaves no `payment_type`.
      if (opts?.source !== 'webhook') assertNotReturningAddi(order);
      if (opts?.source !== 'webhook' && order.payments.some((payment) =>
        payment.state === 'pending' &&
        payment.store_payment_method?.system_payment_method?.type === 'addi')) {
        throw new BadRequestException('Este pago está esperando la respuesta de Addi.');
      }
      // Fase 2 paso 6 — un pago `pending` de confirmación manual no se
      // confirma con un clic: el personal lo REGISTRA por `flow/pay` (monto +
      // método recibidos, con vuelto o saldo). Solo el webhook confirma.
      // Después de los guards de ON_DELIVERY/digital: no cambia su precedencia.
      if (
        opts?.source !== 'webhook' &&
        !opts?.manualValidation &&
        order.payments.some((payment) => isManualConfirmationPending(payment))
      ) {
        throw new VendixHttpException(ErrorCodes.ORD_MANUAL_PAYMENT_REQUIRES_REGISTER_001);
      }
      // Una orden SIN pago `pending` por confirmar y con saldo abierto no
      // puede pasar a `processing` con un clic del personal: no hay dinero que
      // asentar y el estado mentiría (total_paid 0, sin caja ni asiento). El
      // personal debe REGISTRAR el cobro por `flow/pay`. Exentos: el webhook,
      // la orden ya saldada y la venta a crédito (`payment_form === '2'`).
      if (opts?.source !== 'webhook' && !pendingPayment && order.payment_form !== '2') {
        const refunds = await this.completedRefundsOf(tx, order);
        if (!isOrderFullyPaid({ ...order, refunds })) {
          throw new VendixHttpException(ErrorCodes.ORD_CONFIRM_PAYMENT_NO_PAYMENT_001);
        }
      }
      // QUI-1360: Cartera pudo recibir abonos después de pedirse este pago.
      if (pendingPayment) {
        assertWithinCreditBalance(
          await withCreditReceivable(tx, order),
          order.payments,
          settledPaymentDecimal(pendingPayment).toNumber(),
        );
      }
      if (pendingPayment && opts?.automatic) await opts.automatic.guard(tx);
      if (pendingPayment) {
        const collectorId = currentCollectorUserId();
        const flipped = await tx.payments.updateMany({
          where: { id: pendingPayment.id, state: 'pending' },
          data: {
            state: 'succeeded',
            paid_at: new Date(),
            updated_at: new Date(),
            // QUI-1284: quien confirma que recibió el dinero. El webhook no es
            // una persona y conserva a quien inició el cobro, si lo hubo.
            ...(opts?.source !== 'webhook' && collectorId != null
              ? { collected_by_user_id: collectorId }
              : {}),
          },
        });
        // QUI-1197: con un pago explícito, perder la carrera (otro request ya
        // lo confirmó o anuló) aborta la transacción en vez de seguir.
        if (opts?.paymentId != null && flipped.count !== 1) {
          throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
        }
        // QUI-1311 — transferencia validada con la orden ya sin ítems.
        if (opts?.source !== 'webhook' && flipped.count === 1 && isEmptiedOrder(order)) {
          emptiedBooking = await bookEmptiedOrderPayment(tx, this.prisma as any, {
            id: pendingPayment.id,
            order_id: orderId,
            amount: Number(pendingPayment.amount),
            gateway_response: pendingPayment.gateway_response,
          });
        }
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          type: 'payment_registered',
          paymentId: pendingPayment.id,
          amount: pendingPayment.amount.toString(),
          source: opts?.source,
        });
      }
      if (pendingPayment) await opts?.onConfirmed?.(tx);
      await this.commitCouponUseForOrder(orderId, tx, afterCommit);

      // B8 (release-855): checkout now persists `remaining_balance =
      // grand_total` up front (it used to default to 0, silently). This
      // must settle the balance here too, or a confirmed online/gateway
      // payment would leave the order permanently reading "still owes the
      // full total". Recompute from `order.payments` (loaded before this
      // transaction) plus the leg just flipped above — same settled-states
      // definition as `payOrder`'s `settledBalanceMetadata`.
      if (order.payment_form === '2') {
        // QUI-1360: a crédito también cuentan los abonos de Cuentas por cobrar.
        await syncOrderBalanceFromPayments(tx, orderId);
      } else {
        const settledAfterConfirm = getPaidTowardSale({
          ...order,
          payments: order.payments.map((payment) =>
            payment.id === pendingPayment?.id
              ? { ...payment, state: 'succeeded' as const }
              : payment,
          ),
          refunds: await this.completedRefundsOf(tx, order),
        });
        const remainingAfterConfirm = Prisma.Decimal.max(
          new Prisma.Decimal(order.grand_total).minus(settledAfterConfirm),
          new Prisma.Decimal(0),
        );
        await tx.orders.updateMany({
          where: { id: orderId, store_id: order.store_id },
          data: {
            total_paid: settledAfterConfirm.toNumber(),
            remaining_balance: remainingAfterConfirm.toNumber(),
          },
        });
      }

      if (order.state === 'pending_payment' || reportedOnSaved) {
        const claim = await tx.orders.updateMany({
          where: { id: orderId, store_id: order.store_id, state: order.state },
          data: { state: 'processing', completed_at: new Date(), updated_at: new Date() },
        });
        if (claim.count !== 1) throw new BadRequestException('La orden cambió durante la confirmación.');
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          type: 'state_changed',
          fromState: order.state,
          toState: 'processing',
          source: opts?.source,
        });
      }
      return {
        order: await this.getOrder(orderId, tx),
        applied: true,
        previousState: order.state,
        // PLAN-pago-multimetodo-pendientes paso 2 — id del pago que ESTA
        // llamada confirmó (pending → succeeded), para emitir su
        // `payment.received` después del commit. `null` cuando la orden ya
        // no traía un pago `pending` (no-op de re-confirmación).
        confirmedPaymentId: pendingPayment?.id ?? null,
        emptiedBooking,
      };
    });

    // A gateway callback and the staff confirm endpoint both land here. The
    // payment is already committed; only a fully settled order may mark its
    // open table session paid. On replay, a processing order can repair a
    // missed projection, but a legitimately closed table must stay closed.
    let projectionError: unknown;
    const settledPayments = result.order.payments.filter((payment) =>
      ['succeeded', 'captured'].includes(payment.state),
    );
    if (
      settledPayments.length > 0 &&
      (result.applied || ['processing', 'shipped'].includes(result.order.state))
    ) {
      try {
        const paid = result.order.payment_form === '2'
          ? Number(result.order.remaining_balance ?? 0) <= 0.01
          : this.isSalePaid({
              ...result.order,
              refunds: await this.completedRefundsOf(this.prisma, result.order),
            });
        const openSession = paid && (result.applied || await this.prisma.table_sessions.findFirst({
          where: { order_id: orderId, store_id: result.order.store_id, closed_at: null },
          select: { id: true },
        }));
        if (openSession) {
          const paymentId = settledPayments.reduce((latest, payment) =>
            payment.id > latest.id ? payment : latest,
          ).id;
          // Cobró esta llamada, o la pasarela que la originó; una orden ya saldada, no.
          const collected = result.confirmedPaymentId != null || (result.applied && opts?.source === 'webhook');
          await this.projectPaidOrderToTable(orderId, paymentId, collected);
        }
      } catch (error) {
        // Do not hide a committed payment or skip its remaining post-commit
        // notifications. Surface ERR-33 after those effects have run.
        projectionError = error instanceof VendixHttpException
          ? error
          : new VendixHttpException(ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001);
        // El pago ya se confirmó aquí: la pantalla saca su ticket aunque falle este paso.
        if (result.confirmedPaymentId != null) markPaymentApplied(projectionError);
      }
    }
    for (const effect of afterCommit) await effect();

    // PLAN-pago-multimetodo-pendientes paso 2 — `payment.received` para el
    // pago que ESTA llamada confirmó (pending → succeeded).
    //
    // DESVIACIÓN reportada: se omite a propósito cuando `opts?.source ===
    // 'webhook'`. `WebhookHandlerService.updatePaymentStatus` YA emite
    // `payment.received` para el mismo pago vía `emitPaymentReceivedAccounting`
    // ANTES de llamar a `confirmPayment(orderId, { source: 'webhook' })`
    // (ver `webhook-handler.service.ts` ~250-320): emitir aquí también
    // duplicaría el evento para todo pago confirmado por pasarela. El
    // dedupe de `AutoEntryService` (clave `source_type`+`source_id`) sólo
    // detecta y descarta el duplicado — no lo previene — y está documentado
    // como sensible a condiciones de carrera; evitar la doble emisión es más
    // conservador y respeta la regla del plan ("todo cobro directo succeeded
    // reconoce su caja/banco EXACTAMENTE una vez"). El llamador de planta
    // (`POST flow/confirm-payment`, `order-flow.controller.ts`) no pasa
    // `opts`, así que sigue recibiendo el evento normalmente.
    if (
      result.applied &&
      result.confirmedPaymentId != null &&
      opts?.source !== 'webhook'
    ) {
      try {
        const confirmedPayment = result.order.payments.find(
          (p: any) => p.id === result.confirmedPaymentId,
        );
        if (confirmedPayment) {
          const methodRow = await this.prisma.store_payment_methods.findFirst({
            where: { id: confirmedPayment.store_payment_method_id },
            select: {
              system_payment_method: { select: { display_name: true } },
            },
          });
          // PR #858 hallazgo 1 — este tramo sólo alimenta `payment.received`
          // (no hay respuesta con nombre visible): va la etiqueta CONTABLE
          // del sistema, nunca el nombre renombrable de la tienda.
          const accounting_method =
            methodRow?.system_payment_method?.display_name || 'Unknown';
          const received = Number(confirmedPayment.amount);
          const booked = result.emptiedBooking?.booked ?? received;
          const sale_share =
            result.emptiedBooking?.sale ??
            (await resolvePaymentReceivedSaleFields(this.prisma, {
              order_id: orderId,
              payment_id: confirmedPayment.id,
              amount: received,
            }));
          await this.emitLegPaymentReceivedEvents(orderId, result.order, [
            {
              payment: {
                ...confirmedPayment,
                sale_share,
                ...(booked !== received ? { received_amount: received } : {}),
                ...(result.emptiedBooking ? { emptied_order: true } : {}),
              },
              leg: {
                amount: booked,
                accounting_method,
              } as unknown as NormalizedLeg,
            },
          ], opts?.manualValidation === true);
        }
      } catch (error) {
        // Mismo contrato que `emitLegPaymentReceivedEvents`: nunca convertir
        // un pago ya confirmado en un error HTTP.
        this.logger.error(
          `[confirmPayment payment.received failed] order=${orderId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // Después del commit: el pago online quedó `succeeded`. Sólo si la
    // confirmación se aplicó — un no-op (orden ya confirmada o cancelada) no es
    // una venta nueva que facturar.
    if (result.applied) {
      await this.emitPosSaleCompletedIfFullyPaid(orderId, 'confirm_payment');
    }
    // QUI-1488: la venta de la caja que esperaba al banco se entrega ahora, no al cobrarla.
    if (
      result.applied &&
      result.order.payments.some(
        (payment) =>
          payment.id === result.confirmedPaymentId &&
          ((payment.gateway_response as { metadata?: { awaiting_bank?: boolean } } | null)?.metadata?.awaiting_bank === true ||
            result.previousState === 'created'),
      )
    ) {
      this.requestAutoDeliveryAfterCharge(result.order, undefined, undefined);
    }
    if (result.applied && (result.previousState === 'pending_payment' || result.previousState === 'created')) {
      this.eventEmitter.emit('order.status_changed', {
        store_id: result.order.store_id, order_id: orderId,
        order_number: result.order.order_number,
        old_state: result.previousState, new_state: 'processing',
      });
      // QUI-1484 — lo de caja se pide aquí: el oyente de ese aviso solo atiende
      // la tienda en línea y el chat.
      if (autoFireSourceOf(result.order) === 'counter') {
        this.requestKitchenAfterCharge(result.order, undefined);
      }
    }
    // Pago en vivo guest (`/pedido/:token`): tras el commit, y sólo si se
    // aplicó — un no-op no cambió ningún pago y sería ruido. Va antes del
    // `throw projectionError`: el pago commiteó y el SSE no debe perderse
    // por un fallo de proyección de mesa.
    if (result.applied) {
      const payments = result.order.payments.map((payment) => ({
        payment_id: payment.id,
        state: payment.state,
        has_receipt: payment.receipt_s3_key != null,
      }));
      if (this.orderSse) {
        try {
          this.orderSse.pushOrderEvent(
            result.order.store_id,
            orderId,
            'order.payment_updated',
            { payments },
          );
          this.logger.debug(
            `[flow/confirmPayment payment_updated] order=${orderId} payments=${payments.length}`,
          );
        } catch (error) {
          // Post-commit: el pago ya commiteó; un fallo del bus SSE jamás
          // debe convertirse en 500. Warn, nunca throw (simétrico a la
          // rama else).
          this.logger.warn(
            `[flow/confirmPayment payment_updated] SSE falló; omitido order=${orderId} err=${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        // Sólo en specs con construcción manual; en prod siempre resuelve.
        // Warn, nunca throw: el pago ya commiteó y un 500 aquí mentiría.
        this.logger.warn(
          `[flow/confirmPayment payment_updated] OrderSseService sin resolver; SSE omitido order=${orderId}`,
        );
      }
    }
    if (projectionError) throw projectionError;
    // Explicit result for callbacks: a no-op on a cancelled order is NOT a
    // successful confirmation. Existing HTTP callers still receive an order.
    return {
      ...result.order,
      payment_confirmation_applied: result.applied,
      // `false`: la orden avanzó, pero el dinero ya estaba («Addi me la pagó»). Sin cobro no hay ticket.
      payment_collected: result.confirmedPaymentId != null,
    };
  }

  /**
   * B4 (release-855) — the same "does this order have an electronic sales
   * invoice already on its way to/accepted by DIAN" question `orders.service
   * .ts:loadOrderInvoiceFacts` (`activeSalesInvoice`) answers, duplicated here (not imported)
   * because `OrdersService` already depends on `OrderFlowService`
   * (`forceOrderState`) — importing it back would create a circular
   * provider dependency. `draft` is the only status that still allows a
   * local payment cancellation; anything transmitted (`validated`/`sent`/
   * `accepted`) or `rejected` (DIAN bounced it, but it was still submitted)
   * must go through a credit note instead.
   */
  private async findBlockingSalesInvoiceForPaymentCancel(
    orderId: number,
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<{ id: number; status: string } | null> {
    const activeInvoice = await client.invoices.findFirst({
      where: {
        order_id: orderId,
        invoice_type: 'sales_invoice',
        status: { notIn: ['voided', 'cancelled'] },
      },
      select: { id: true, status: true },
      orderBy: { id: 'desc' },
    });
    return activeInvoice && activeInvoice.status !== 'draft' ? activeInvoice : null;
  }

  private async assertNoIssuedSalesInvoiceForPaymentCancel(
    orderId: number,
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<void> {
    const blockingInvoice = await this.findBlockingSalesInvoiceForPaymentCancel(
      orderId,
      client,
    );
    if (blockingInvoice) {
      throw new VendixHttpException(
        ErrorCodes.ORD_PAYMENT_CANCEL_INVOICED_001,
        undefined,
        { order_id: orderId, invoice_id: blockingInvoice.id, invoice_status: blockingInvoice.status },
      );
    }
  }

  /**
   * QUI-1197: ¿el pago ya fue rechazado desde Pagos después de su último
   * comprobante? Se llama bajo `lockOrderLifecycle`, el mismo bloqueo que
   * toman validar y rechazar, así que ve el rechazo de una carrera.
   */
  private async rejectedSinceLastReceipt(
    tx: Prisma.TransactionClient,
    orderId: number,
    payment: { id: number; receipt_uploaded_at?: Date | null },
  ): Promise<boolean> {
    const lastRejection = await tx.order_events.findFirst({
      where: { order_id: orderId, payment_id: payment.id, event_type: 'payment_rejected' },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    if (!lastRejection) return false;
    const receiptAt = payment.receipt_uploaded_at ?? null;
    return !receiptAt || new Date(receiptAt).getTime() <= new Date(lastRejection.created_at).getTime();
  }

  /**
   * QUI-1197 (módulo Pagos) — rechaza el comprobante de un pago manual
   * pendiente de una orden en `pending_payment`.
   *
   * El pago NO cambia (sigue `pending`: el cliente puede subir otro
   * comprobante) y la orden sigue en `pending_payment`. El stock no se toca
   * (regla vigente: queda reservado hasta que el job de pagos vencidos lo
   * libere). Deja `payment_rejected` en el historial de la orden y, tras el
   * commit, emite `payment.rejected` para avisar al cliente.
   */
  async rejectManualPayment(orderId: number, paymentId: number, reason: string) {
    const initial = await this.getOrder(orderId);
    const afterCommit: Array<() => void> = [];
    const result = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, initial.store_id);
      const order = await this.getOrder(orderId, tx);
      const payment = order.payments.find((p) => p.id === paymentId);
      // QUI-1488: el pago del comensal que espera al banco se rechaza con la mesa abierta.
      const atTable =
        !!payment &&
        (isAwaitedTablePayment(payment) || isReportedPayment(payment)) &&
        !['cancelled', 'refunded'].includes(order.state);
      if (order.state !== 'pending_payment' && !atTable) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_ORDER_NOT_PENDING_PAYMENT);
      }
      if (!payment || !isManualConfirmationPending(payment)) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      // Revisión ronda 4 (P2-2): un segundo rechazo concurrente (doble clic,
      // dos personas) toma este mismo bloqueo y ve el primero: un solo
      // `payment_rejected` y un solo aviso al cliente por comprobante.
      if (await this.rejectedSinceLastReceipt(tx, orderId, payment)) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id,
        type: 'payment_rejected',
        paymentId: payment.id,
        amount: payment.amount.toString(),
        payload: { reason },
        source: 'http',
      });
      // QUI-1488: la venta deja de esperar al banco y se puede volver a cobrar.
      // QUI-1519: el aviso queda marcado, para que nadie lo registre como recibido.
      if (isAwaitingBank(payment) || isReportedPayment(payment)) {
        await tx.payments.update({
          where: { id: payment.id },
          data: { gateway_response: withBankRejection(payment.gateway_response, new Date()) },
        });
      }
      afterCommit.push(() =>
        this.eventEmitter.emit('payment.rejected', {
          store_id: order.store_id,
          organization_id: order.stores?.organization_id,
          order_id: orderId,
          order_number: order.order_number,
          payment_id: payment.id,
          amount: Number(payment.amount),
          reason,
        }),
      );
      // La mesa abierta en otro equipo deja de mostrarlo «por verificar».
      if (atTable) {
        afterCommit.push(() =>
          this.eventEmitter.emit(ORDER_PAYMENTS_CHANGED_EVENT, { store_id: order.store_id, order_id: orderId }),
        );
      }
      return { order_id: orderId, payment_id: payment.id, order_state: order.state };
    });
    for (const emit of afterCommit) emit();
    return result;
  }

  /**
   * Abonos registered from Cuentas por Cobrar for this order that still hold.
   * They live only in `ar_payments` (`payment_id` null), never in `payments`.
   */
  private async sumReceivableAbonosInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number },
  ): Promise<Prisma.Decimal> {
    const abonos = await tx.ar_payments.findMany({
      where: {
        payment_id: null,
        accounts_receivable: {
          store_id: order.store_id,
          source_type: { in: ['credit_sale', 'order'] },
          source_id: order.id,
        },
        OR: [
          { refunds: { is: null } },
          { refunds: { is: { state: { in: ['failed', 'cancelled'] } } } },
        ],
      },
      select: { amount: true },
    });
    return abonos.reduce((sum, row) => sum.plus(row.amount), new Prisma.Decimal(0));
  }

  /**
   * QUI-1360 — lo que una venta a crédito sigue teniendo abonado después de
   * «Anular pago». Un pago con reembolso parcial no se anula: sigue abonado en
   * la orden y en las cuotas, igual que en Cuentas por cobrar. Se suma el
   * espejo de la cartera y, aparte, los pagos que se quedan y no lo tienen.
   * `receivableOnly` es la parte que entró por Cuentas por cobrar.
   */
  private async sumCreditStillPaidInTx(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      payments: Array<{ id: number; state: string; amount: unknown; gateway_response?: unknown }>;
    },
    voidedIds: number[],
  ): Promise<{ total: Prisma.Decimal; receivableOnly: Prisma.Decimal }> {
    const rows = await tx.ar_payments.findMany({
      where: {
        accounts_receivable: {
          store_id: order.store_id,
          source_type: { in: ['credit_sale', 'order'] },
          source_id: order.id,
        },
      },
      select: { payment_id: true, amount: true, refunds: { select: { state: true } } },
    });
    const isReturned = returnedAbonoFilter(order.payments);
    const isHeld = (row: (typeof rows)[number]) => !isReturned(row);
    const mirrored = new Set(rows.map((row) => row.payment_id));
    const sumRows = (kept: typeof rows) =>
      kept.reduce((sum, row) => sum + toCents(row.amount), 0);
    const mirroredCents = sumRows(
      rows.filter(
        (row) => isHeld(row) && (row.payment_id == null || !voidedIds.includes(row.payment_id)),
      ),
    );
    const loose = order.payments.filter(
      (payment) =>
        ['captured', 'partially_refunded', 'refunded'].includes(payment.state) &&
        !mirrored.has(payment.id),
    );
    const looseCents = loose.reduce((sum, payment) => sum + creditMoneyCents(payment), 0);
    // QUI-1397 — lo devuelto que el cliente volvió a deber ya no está abonado, y su
    // fila en Cuentas por cobrar conserva el abono completo.
    const counted = new Set([
      ...loose.map((payment) => payment.id),
      ...rows.filter((row) => isHeld(row)).map((row) => row.payment_id),
    ]);
    const givenBack = order.payments
      .filter((payment) => counted.has(payment.id) && !voidedIds.includes(payment.id))
      .reduce((sum, payment) => sum + givenBackCents(payment), 0);
    return {
      total: new Prisma.Decimal(fromCents(mirroredCents + looseCents - givenBack)),
      receivableOnly: new Prisma.Decimal(
        fromCents(sumRows(rows.filter((row) => row.payment_id == null && isHeld(row)))),
      ),
    };
  }

  /**
   * QUI-1287 — «Anular pago» quita los pagos vigentes de la orden: en las cuotas
   * solo queda abonado lo que entró por Cuentas por cobrar (y los pagos con
   * reembolso parcial, que no se anulan), que se asignó de la primera cuota en
   * adelante. Por eso se descuenta desde la última. Parte del estado de las
   * cuotas, así que repetirlo no cambia nada.
   */
  private async restoreInstallmentsAfterVoid(
    tx: Prisma.TransactionClient,
    orderId: number,
    receivableAbonos: Prisma.Decimal,
    voidedCents: number,
  ): Promise<void> {
    const installments = await tx.order_installments.findMany({
      where: {
        order_id: orderId,
        state: { in: ['pending', 'partial', 'overdue', 'paid', 'forgiven'] },
      },
    });
    // Nunca más de lo anulado: un pago con reembolso parcial sigue en sus cuotas.
    let excessCents = Math.min(
      installments.reduce((sum, row) => sum + toCents(row.amount_paid), 0) -
        toCents(receivableAbonos),
      voidedCents,
    );
    const lastFirst = [...installments].sort(
      (a, b) => b.installment_number - a.installment_number,
    );
    for (const row of lastFirst) {
      if (excessCents <= 0) break;
      const paidCents = toCents(row.amount_paid);
      const backCents = Math.min(paidCents, excessCents);
      if (backCents <= 0) continue;
      excessCents -= backCents;
      await tx.order_installments.update({
        where: { id: row.id },
        data: {
          amount_paid: fromCents(paidCents - backCents),
          remaining_balance: fromCents(toCents(row.remaining_balance) + backCents),
          state: paidCents > backCents ? 'partial' : 'pending',
          paid_at: null,
        },
      });
    }
  }

  /**
   * QUI-1287 — devuelve a Cuentas por cobrar lo que bajaron los pagos anulados.
   * `ar_payments` es el espejo del pago (que queda `cancelled` y en el historial
   * de la orden): se borra para que nadie lo cuente ni lo devuelva otra vez. La
   * repetición no encuentra filas y no hace nada. Corre bajo el bloqueo de la
   * orden, el mismo que toma `registerPayment`.
   */
  private async restoreReceivableAfterVoid(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number },
    paymentIds: number[],
  ): Promise<void> {
    const receivables = await tx.accounts_receivable.findMany({
      where: {
        source_id: order.id,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        status: { not: 'cancelled' },
      },
      include: { ar_payments: { orderBy: { payment_date: 'desc' } } },
    });
    for (const ar of receivables) {
      const voided = ar.ar_payments.filter(
        (row) => row.payment_id != null && paymentIds.includes(row.payment_id),
      );
      if (voided.length === 0) continue;
      const voidedIds = voided.map((row) => row.id);
      const backCents = voided.reduce((sum, row) => sum + toCents(row.amount), 0);
      const paidCents = Math.max(toCents(ar.paid_amount) - backCents, 0);
      const next = await tx.order_installments.findFirst({
        where: {
          order_id: order.id,
          state: { in: ['pending', 'partial', 'overdue'] },
        },
        orderBy: { installment_number: 'asc' },
      });
      await tx.ar_payments.deleteMany({
        where: { id: { in: voidedIds }, accounts_receivable_id: ar.id },
      });
      await tx.accounts_receivable.update({
        where: { id: ar.id },
        data: {
          paid_amount: fromCents(paidCents),
          balance: fromCents(toCents(ar.balance) + backCents),
          // Una cuenta castigada sigue castigada; el vencimiento lo pone el proceso diario.
          ...(ar.status === 'written_off'
            ? {}
            : { status: paidCents > 0 ? 'partial' : 'open' }),
          last_payment_date:
            ar.ar_payments.find((row) => !voidedIds.includes(row.id))
              ?.payment_date ?? null,
          ...(next ? { due_date: next.due_date } : {}),
          updated_at: new Date(),
        },
      });
    }
  }

  /** Venta de contado: lo que siguen pagando los cobros que «Anular pago» no toca. */
  private async sumKeptPaymentsInTx(
    tx: Prisma.TransactionClient,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    voidedIds: number[],
  ): Promise<Prisma.Decimal> {
    const payments = order.payments.map((payment) =>
      voidedIds.includes(payment.id) ? { ...payment, state: 'cancelled' as const } : payment,
    );
    const refunds = await this.completedRefundsOf(tx, { id: order.id, payments });
    return Prisma.Decimal.max(getPaidTowardSale({ ...order, payments, refunds }), 0);
  }

  /** Propina que se va con los pagos que «Anular pago» acaba de anular. */
  private async resolveTipRemovedByVoid(
    tx: Prisma.TransactionClient,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    voided: Array<{ id: number }>,
    abonos: Prisma.Decimal,
  ): Promise<Prisma.Decimal> {
    if (!new Prisma.Decimal(order.tip_amount ?? 0).gt(0)) return new Prisma.Decimal(0);
    const voidedIds = new Set(voided.map((payment) => payment.id));
    // Lo que sigue vigente: por ejemplo, un pago con una devolución parcial.
    const kept = order.payments.filter(
      (payment) => !voidedIds.has(payment.id) && SETTLED_PAYMENT_STATES.has(payment.state),
    );
    const refunds = kept.length > 0
      ? await tx.refunds.findMany({
          where: { order_id: order.id, state: { notIn: ['failed', 'cancelled'] } },
          select: {
            amount: true,
            subtotal_refund: true,
            tax_refund: true,
            shipping_refund: true,
            order_effect: true,
            refund_items: { select: { id: true } },
          },
          orderBy: { id: 'asc' },
        })
      : [];
    return tipRemovedByVoid({
      tip_amount: order.tip_amount,
      voided: order.payments.filter((payment) => voidedIds.has(payment.id)),
      kept,
      hasOtherMoney: abonos.gt(0),
      refunded_tip_cents: totalRefundedTipCents(refunds, order.tip_amount),
    });
  }

  /** Total y propina de la orden sin `removed`; la que quede es un monto fijo. */
  private totalsWithoutTip(
    order: { grand_total: Prisma.Decimal; tip_amount: Prisma.Decimal | null },
    removed: Prisma.Decimal,
  ) {
    const left = new Prisma.Decimal(order.tip_amount ?? 0).minus(removed);
    return {
      grand_total: new Prisma.Decimal(order.grand_total).minus(removed),
      tip_amount: left,
      ...(left.gt(0)
        ? { tip_type: 'fixed', tip_value: left }
        : { tip_type: null, tip_value: null, tip_waiter_id: null }),
    };
  }

  /**
   * Cancel payment of an order.
   * - `pending_payment`/`processing` -> `created`. Owner rule: «cancelar el
   *   pago» corrects a wrongly registered payment method so it can be
   *   re-registered; it is NOT blocked by committed/consumed stock (that
   *   blocker, `ORD_CANCEL_STOCK_COMMITTED_001`, belongs to cancelOrder
   *   only). Same guards as the fulfilled branch: direct-only settled legs
   *   and no issued sales invoice. Stock is untouched here, and re-paying
   *   never deducts twice: `payOrder` accepts `created` and funnels the
   *   finish through `commitOrderDelivery`, whose per-line atomic claim on
   *   `order_items.inventory_committed` skips lines already delivered
   *   (`deliverOrderItem`) or consumed at fire. `processing` cannot be kept
   *   as-is because the `payOrder` state claim does not admit it (that
   *   claim IS the double-click serializer), so `created` is the only
   *   re-chargeable target; `pending_payment` goes to `created` too since
   *   no payment is pending any more after the void.
   * - B4 (release-855) / B1b (order-truth-and-invoice-tz plan): `shipped`/
   *   `delivered` -> SAME state (never collapses `shipped` back to
   *   `created`, never collapses either back to `delivered` from `shipped`),
   *   ONLY when every settled payment is a direct method (cash/card/
   *   bank_transfer — never online/gateway) and there is no sales invoice
   *   already issued to DIAN. The order keeps its items/stock exactly as
   *   they are (goods already left); only money bookkeeping resets so
   *   `payOrder` can re-charge it. See
   *   `assertNoIssuedSalesInvoiceForPaymentCancel` and
   *   `hasNonDirectSettledPayment`.
   * - `finished` -> HARD REJECT (`ORD_PAYMENT_CANCEL_FINISHED_001`, B1b).
   *   Once an order is finalized a local payment void is no longer the
   *   right instrument; a refund is the only path back.
   * Privileged reverse transition — bypasses normal state machine.
   * Only admin/owner can perform this action.
   *
   * Accounting reversal: once the cancellation is persisted (after the
   * transaction commits, same as every other domain event this service
   * emits), this method fires `this.eventEmitter.emit('payment.voided', …)`
   * once per payment that was `succeeded` at cancel time — never for a
   * `pending` marker (a COD placeholder never posted an auto-entry, so
   * there is nothing to reverse). Payload contract (consumed by a dedicated
   * accounting listener, not owned by this file):
   * `{ store_id, organization_id, order_id, payment_id, amount,
   * payment_method, user_id, reason: 'payment_cancelled' }`. This method
   * only announces the reversal; it does not itself create the reversing
   * journal entry.
   */
  async cancelPayment(
    orderId: number,
    dto: CancelPaymentDto,
    cancelledBy: string,
  ) {
    const order = await this.getOrder(orderId);
    assertNoActiveFinancialSplit(order);

    // B1b — hard boundary: once finished, only a refund reverses money.
    if (order.state === 'finished') {
      throw new VendixHttpException(ErrorCodes.ORD_PAYMENT_CANCEL_FINISHED_001);
    }

    const isFulfilledCancel = FULFILLED_PAYMENT_CANCELABLE_STATES.has(
      order.state,
    );
    if (!['pending_payment', 'processing'].includes(order.state) && !isFulfilledCancel) {
      throw new BadRequestException(
        `Cannot cancel payment for order in state '${order.state}'. Order must be in 'pending_payment', 'processing', 'shipped' or 'delivered' state.`,
      );
    }

    // Cheap read-side guards before taking the lifecycle lock; re-checked
    // again inside the transaction against the freshly-locked row. Same
    // pair for every cancelable state (`canCancelPayment` mirrors it).
    // QUI-1194: a live deposit advance is released from its booking or attention, never voided as a payment.
    // Runs BEFORE the generic reversal check (which also flags advances) so the specific message is the one shown.
    await assertNoLiveDepositAdvanceOf(
      this.prisma,
      orderId,
      undefined,
      (order.payments ?? []) as Array<{ id: number; state?: string | null; transaction_id?: string | null }>,
      { includeRecognized: true },
    );
    if (hasNonDirectSettledPayment(order.payments)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
      );
    }
    await this.assertNoIssuedSalesInvoiceForPaymentCancel(orderId);

    // QUI-893 — gate único de caja ANTES de la tx: anular un pago que dejó su
    // `sale` en caja escribe el contra-movimiento en la sesión de quien anula.
    await this.assertCashSessionForCashOut(() =>
      this.paymentCancelTouchesCashDrawer(orderId, order.payments),
    );

    const tableSessions = this.resolveTableSessions();
    let unpaidTableSessionId: number | null = null;
    let cancelledPaymentIds: number[] = [];
    // Captured inside the transaction (fresh `payments` + their resolved
    // `store_payment_method.system_payment_method.type`) and emitted AFTER
    // commit — only the legs that were actually `succeeded` carry an
    // accounting entry to reverse.
    let voidedSucceededPayments: Array<{
      id: number;
      amount: number;
      payment_method: string | null;
    }> = [];
    await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, order.store_id);
      const freshOrder = await this.getOrder(orderId, tx);

      // Re-check under the lock: a concurrent request could have finished
      // the order between the read above and here.
      if (freshOrder.state === 'finished') {
        throw new VendixHttpException(ErrorCodes.ORD_PAYMENT_CANCEL_FINISHED_001);
      }

      const freshIsFulfilledCancel =
        FULFILLED_PAYMENT_CANCELABLE_STATES.has(freshOrder.state);
      if (
        !['pending_payment', 'processing'].includes(freshOrder.state) &&
        !freshIsFulfilledCancel
      ) {
        throw new BadRequestException('La orden cambió de estado; actualiza antes de anular el pago.');
      }

      // Re-run under the lock: a concurrent request could have changed the
      // payment mix or triggered invoicing between the read above and here.
      // No stock check: committed stock blocks cancelOrder, never the
      // payment cancel (owner rule, see docblock).
      if (hasNonDirectSettledPayment(freshOrder.payments)) {
        throw new VendixHttpException(
          ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
        );
      }
      await this.assertNoIssuedSalesInvoiceForPaymentCancel(orderId, tx);

      // (a) B4 — void EVERY succeeded/pending payment of the order, not just
      // the first match: with multi-tender (`payments[]`) a partial `.find`
      // left the other succeeded legs standing, which double-collects on
      // re-charge. `pending` also voids (e.g. a stale COD marker).
      const activePayments = freshOrder.payments.filter(
        (p) => p.state === 'succeeded' || p.state === 'pending',
      );
      if (activePayments.length === 0) {
        throw new BadRequestException('No active payment found for this order');
      }
      cancelledPaymentIds = activePayments.map((p) => p.id);
      voidedSucceededPayments = activePayments
        .filter((p) => p.state === 'succeeded')
        .map((p) => ({
          id: p.id,
          amount: Number(p.amount),
          payment_method:
            p.store_payment_method?.system_payment_method?.type ?? null,
        }));
      for (const activePayment of activePayments) {
        await tx.payments.update({
          where: { id: activePayment.id },
          data: {
            state: 'cancelled',
            updated_at: new Date(),
            gateway_response: {
              ...(typeof activePayment.gateway_response === 'object' &&
              activePayment.gateway_response !== null
                ? (activePayment.gateway_response as Record<string, any>)
                : {}),
              cancelled_by: cancelledBy,
              cancelled_at: new Date().toISOString(),
              cancellation_reason: dto.reason || 'Payment cancelled by admin',
            },
          },
        });
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: freshOrder.store_id,
          organizationId: freshOrder.stores?.organization_id,
          type: 'payment_cancelled',
          paymentId: activePayment.id,
          amount: activePayment.amount.toString(),
        });
      }

      // B4/B16 — la anulación devuelve a caja lo que el cobro registró como
      // venta, en la MISMA tx que anula el pago: una caída ya no deja el pago
      // anulado con el `sale` vivo (y "anular y volver a cobrar" no cuenta la
      // venta dos veces). Sesión cerrada → outbox durable dentro de la tx.
      await this.recordPaymentCompensationInTx(tx, cancelledPaymentIds, {
        referenceFor: () => 'payment_cancelled',
        dedupeFor: (paymentId) => `payment_cancelled:${paymentId}`,
        notesFor: (paymentId, oid) =>
          `Anulación del pago #${paymentId} de la orden #${oid}`,
        orphanScanOrderId: orderId,
      });

      // A Cuentas por Cobrar abono is not one of the payments voided here: the
      // customer still paid it, so it stays in the order totals. Wiping it
      // would also reopen the order for item edits (QUI-1259).
      // A crédito la deuda no es `grand_total`: puede llevar intereses o cuotas
      // condonadas. Lo pagado más lo pendiente es la deuda vigente.
      const isCreditOrder = freshOrder.payment_form === '2';
      const creditPaid = isCreditOrder
        ? await this.sumCreditStillPaidInTx(tx, freshOrder, cancelledPaymentIds)
        : null;
      const receivableAbonos = creditPaid
        ? new Prisma.Decimal(0)
        : await this.sumReceivableAbonosInTx(tx, freshOrder);
      // De contado también sigue pagado lo que no se anula: un cobro con
      // devolución parcial conserva el resto de su dinero (QUI-1360).
      const stillPaid =
        creditPaid?.total ??
        receivableAbonos.plus(
          await this.sumKeptPaymentsInTx(tx, freshOrder, cancelledPaymentIds),
        );
      // La propina se anula con su cobro. A crédito es parte de la deuda y de sus
      // cuotas, no del abono: anular un abono no la quita.
      const removedTip = isCreditOrder
        ? new Prisma.Decimal(0)
        : await this.resolveTipRemovedByVoid(tx, freshOrder, activePayments, receivableAbonos);
      const tipTotals = removedTip.gt(0)
        ? this.totalsWithoutTip(freshOrder, removedTip)
        : {};
      const owed =
        isCreditOrder && freshOrder.remaining_balance != null
          ? new Prisma.Decimal(freshOrder.total_paid ?? 0).plus(
              freshOrder.remaining_balance,
            )
          : new Prisma.Decimal(freshOrder.grand_total).minus(removedTip);
      // Anular el cobro no vuelve a cobrar lo que la ruta condonó. Lo que salió de
      // un pago con datáfono está en los dos registros: se resta una sola vez.
      const forgiven = isCreditOrder
        ? new Prisma.Decimal(0)
        : Prisma.Decimal.max(
            freshIsFulfilledCancel
              ? await forgivenByRoute(tx, { ...freshOrder, payments: [] }, owed.minus(stillPaid))
              : 0,
            routeUndeliveredAmount(freshOrder.payments),
          );
      const unpaidTotals = {
        ...tipTotals,
        total_paid: stillPaid,
        remaining_balance: Prisma.Decimal.max(owed.minus(stillPaid).minus(forgiven), 0),
      };
      if (creditPaid) {
        await this.restoreInstallmentsAfterVoid(
          tx,
          orderId,
          creditPaid.receivableOnly,
          activePayments
            .filter((p) => p.state === 'succeeded')
            .reduce((sum, p) => sum + creditMoneyCents(p), 0),
        );
        await this.restoreReceivableAfterVoid(tx, freshOrder, cancelledPaymentIds);
      }

      if (freshIsFulfilledCancel) {
        // B4/B1b — NOT `created`, and NOT collapsed to `delivered` either:
        // the goods already left (stock stays exactly as committed), so the
        // order stays in the SAME state it was in (`shipped` stays
        // `shipped`, `delivered` stays `delivered`) unpaid, and `payOrder`
        // re-charges it from there (see the widened claim above).
        await tx.orders.update({
          where: { id: orderId },
          data: {
            state: freshOrder.state,
            completed_at: null,
            ...unpaidTotals,
            updated_at: new Date(),
          },
        });
      } else {
        // Bypass state machine — revert order to 'created'. Every
        // succeeded/pending leg was just voided, so the money bookkeeping
        // resets too (same as the fulfilled branch): `registerCreditPayment`
        // and `applyDispatchCodPayment` add onto the stored `total_paid`, so
        // leaving the old value would double-count the next collection.
        await tx.orders.update({
          where: { id: orderId },
          data: {
            state: 'created',
            completed_at: null,
            ...unpaidTotals,
            updated_at: new Date(),
          },
        });
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: freshOrder.store_id,
          organizationId: freshOrder.stores?.organization_id,
          type: 'state_changed',
          fromState: freshOrder.state,
          toState: 'created',
        });
      }

      if (removedTip.gt(0)) {
        const from = new Prisma.Decimal(freshOrder.tip_amount ?? 0);
        const total = new Prisma.Decimal(freshOrder.grand_total);
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: freshOrder.store_id,
          organizationId: freshOrder.stores?.organization_id,
          type: 'order_updated',
          payload: {
            origin: 'payment_cancelled',
            changes: [
              { field: 'tip_amount', from: from.toNumber(), to: from.minus(removedTip).toNumber() },
              { field: 'grand_total', from: total.toNumber(), to: total.minus(removedTip).toNumber() },
            ],
          },
        });
      }

      // QUI-1362 — the open table is no longer paid. An abono that still covers
      // the whole order keeps it settled.
      if (tableSessions && unpaidTotals.remaining_balance.gt(0)) {
        unpaidTableSessionId = await tableSessions.clearSessionPaidMark(
          orderId,
          freshOrder.store_id,
          tx,
        );
      }
    });

    // Before `payment.voided`: that one makes the open screens re-read the order.
    if (unpaidTableSessionId != null) {
      tableSessions?.emitSessionPaymentVoided(
        order.store_id,
        unpaidTableSessionId,
        orderId,
      );
    }

    // Accounting reversal — one `payment.voided` per payment that was
    // `succeeded` (never for a voided `pending` marker; see docblock
    // above). Emitted after commit, same pattern as `order.shipped` etc.
    const organizationIdForVoidEvent = order.stores?.organization_id ?? null;
    if (organizationIdForVoidEvent && voidedSucceededPayments.length > 0) {
      const cancelingUserId = RequestContextService.getUserId() ?? null;
      for (const voided of voidedSucceededPayments) {
        this.eventEmitter.emit('payment.voided', {
          store_id: order.store_id,
          organization_id: organizationIdForVoidEvent,
          order_id: orderId,
          payment_id: voided.id,
          amount: voided.amount,
          payment_method: voided.payment_method,
          user_id: cancelingUserId,
          reason: 'payment_cancelled',
        });
      }
    }

    // Return updated order with all includes
    const updatedOrder = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        stores: { select: { id: true, name: true, store_code: true } },
        order_items: { include: { products: true, product_variants: true } },
        payments: true,
      },
    });

    this.logger.log(
      `Order #${orderId} payment cancelled by ${cancelledBy}: ${dto.reason || 'No reason provided'}`,
    );
    return updatedOrder;
  }

  /**
   * Paso 4 (unificación del cálculo de envío —
   * `vendix-shipping-distance-pricing`) — costo que dicta una tarifa para
   * ESTA orden en `shipOrder`, vía el mismo cálculo único que
   * `OrdersService.resolveExpectedRateCost` /
   * `PaymentsService.recalculatePosRateCost`
   * (`ShippingCalculatorService.quoteRateGross`): umbral de envío gratis,
   * costo por unidad/peso y precio por distancia sobre la dirección y las
   * líneas de la orden. `null` si no hay calculador, no hay dirección
   * resoluble o la tarifa no aparece entre las opciones calculadas (incluye
   * `carrier_calculated`) — el llamador cae entonces al atajo histórico
   * `chargeForRate(base_cost)` (paso 14).
   */
  private async resolveShipOrderRateCost(
    orderId: number,
    storeId: number,
    rateId: number,
  ): Promise<number | null> {
    if (!this.shippingCalculatorService) return null;

    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        store_id: true,
        stores: { select: { organization_id: true } },
        shipping_address_id: true,
        shipping_address_snapshot: true,
        order_items: {
          select: {
            product_id: true,
            quantity: true,
            total_price: true,
            weight: true,
            cancelled_at: true,
            order_item_taxes: { select: { tax_amount: true } },
            products: { select: { weight: true, product_type: true } },
          },
        },
      },
    });
    if (!order) return null;

    let address: {
      country_code?: string | null;
      address_line1?: string | null;
      state_province?: string | null;
      city?: string | null;
      postal_code?: string | null;
      latitude?: number | null;
      longitude?: number | null;
    } | null = null;
    if (order.shipping_address_id) {
      address = await this.prisma.addresses.findFirst({
        where: { id: order.shipping_address_id },
        select: {
          country_code: true,
          address_line1: true,
          state_province: true,
          city: true,
          postal_code: true,
          latitude: true,
          longitude: true,
        },
      });
    } else if (order.shipping_address_snapshot) {
      address = order.shipping_address_snapshot as any;
    }
    if (!address?.country_code) return null;

    const items = shippingQuoteItemsOf(order.order_items);

    try {
      return await this.shippingCalculatorService.quoteRateGross(
        storeId,
        rateId,
        items,
        {
          country_code: address.country_code,
          address_line1: address.address_line1 || undefined,
          state_province: address.state_province || undefined,
          city: address.city || undefined,
          postal_code: address.postal_code || undefined,
          latitude:
            address.latitude != null ? Number(address.latitude) : undefined,
          longitude:
            address.longitude != null ? Number(address.longitude) : undefined,
        },
      );
    } catch (error) {
      this.logger.warn(
        `shipOrder: no se pudo recalcular la tarifa de envío #${rateId}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  /**
   * Ship an order (processing -> shipped)
   *
   * `force` (ver {@link forceOrderState}) saltea las TRES precondiciones de
   * este método — el estado `processing`, la exigencia de método de envío y la
   * arista de la máquina de estados — y NADA más. El motivo por el que existe
   * el "modo manual" de la UI es justamente la segunda: una orden de retiro en
   * tienda sin `shipping_method_id` no puede marcarse enviada por el camino
   * estricto. Todo lo posterior (timestamps, `order.shipped`, logging) corre
   * idéntico, porque es este mismo código.
   */
  async shipOrder(
    orderId: number,
    dto: ShipOrderDto,
    force = false,
    opts: {
      allowExemptDeliveryTypes?: boolean;
      /** Ver `updateOrderState` — misma transacción que el cambio de estado. */
      afterStateWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
    } = {},
  ) {
    const order = await this.getOrder(orderId);

    if (!force && order.state !== 'processing') {
      throw new BadRequestException(
        `Cannot ship order in state '${order.state}'. Order must be in 'processing' state.`,
      );
    }

    // `allowExemptDeliveryTypes` widens the direct_delivery-only exemption to
    // the full `SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES` set (pickup/
    // direct_delivery/dine_in). ONLY `fastTrackOrder` passes it — every other
    // caller (manual ship endpoint, the auto-ship `force` path) keeps today's
    // direct_delivery-only behavior unchanged.
    const exemptFromShippingMethod =
      order.delivery_type === 'direct_delivery' ||
      !!(
        opts.allowExemptDeliveryTypes &&
        order.delivery_type &&
        SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES.has(order.delivery_type)
      );
    if (
      !force &&
      !exemptFromShippingMethod &&
      !order.shipping_method_id &&
      !dto.shipping_method_id
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_001);
    }

    await this.assertKitchenReadyForWholeOrder(
      orderId,
      storeIsRestaurant((order as any).stores?.industries),
    );

    if (!order.shipping_method_id && dto.shipping_method_id) {
      const method = await this.prisma.shipping_methods.findFirst({
        where: { id: dto.shipping_method_id, is_active: true },
      });
      if (!method) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_INVALID_METHOD_001);
      }

      const deliveryType = deriveDeliveryType(method.type);
      let shippingCost = 0;

      if (dto.shipping_rate_id) {
        const rate = await this.prisma.shipping_rates.findFirst({
          where: { id: dto.shipping_rate_id, is_active: true },
        });
        if (!rate || rate.shipping_method_id !== method.id) {
          throw new VendixHttpException(ErrorCodes.ORD_SHIP_RATE_MISMATCH_001);
        }
        // Paso 4 (unificación de envío) — se cotiza primero con el mismo
        // cálculo único que orders/payments (umbral de envío gratis, costo
        // por unidad/peso y distancia). `free` sigue cobrando 0 sin rutear
        // (regla de `vendix-shipping-distance-pricing`). Solo si eso no
        // resuelve nada (sin calculador, sin dirección resoluble en la
        // orden, o tarifa fuera de las opciones calculadas) cae al atajo
        // histórico (paso 14): BRUTO agregado vía `chargeForRate(base_cost)`,
        // o `base_cost` sin `chargeForRate` (dobles viejos de specs).
        if (rate.type === 'free') {
          shippingCost = 0;
        } else {
          const quoted = await this.resolveShipOrderRateCost(
            orderId,
            order.store_id,
            rate.id,
          );
          if (quoted != null) {
            shippingCost = quoted;
          } else {
            shippingCost = Number(rate.base_cost);
            if (
              this.shippingTaxService &&
              typeof this.shippingTaxService.chargeForRate === 'function'
            ) {
              shippingCost = (
                await this.shippingTaxService.chargeForRate(null, rate.id, shippingCost, {
                  store_id: order.store_id,
                })
              ).gross;
            }
          }
        }
      }

      // Orden ya cobrada (o con un cobro en curso): su `grand_total` y su
      // `shipping_cost` son los que el cliente pagó. Asignar el método NO
      // puede moverlos ni cambiar la copia fiscal. Si la tarifa elegida trae
      // otro costo ⇒ 400 explícito; si coincide ⇒ se liga método/tarifa y se
      // conservan costo y copia existentes.
      const chargedPayment = (order.payments ?? []).some(
        (p: { state?: string | null }) =>
          !!p?.state && p.state !== 'failed' && p.state !== 'cancelled',
      );
      // La señal es SOLO el arreglo `payments`: `orders` no tiene columna
      // `payment_status`.
      const orderIsCharged = chargedPayment;

      if (orderIsCharged) {
        const chargedShippingCents = Math.round(
          Number(order.shipping_cost ?? 0) * 100,
        );
        if (Math.round(shippingCost * 100) !== chargedShippingCents) {
          throw new VendixHttpException(
            ErrorCodes.ORD_SHIP_RATE_MISMATCH_001,
            'La orden ya tiene un cobro: el costo de la tarifa elegida no coincide con el envío cobrado',
            {
              order_id: orderId,
              charged_shipping_cost: chargedShippingCents / 100,
              rate_shipping_cost: shippingCost,
            },
          );
        }
        await this.prisma.orders.update({
          where: { id: orderId },
          data: {
            shipping_method_id: method.id,
            shipping_rate_id: dto.shipping_rate_id ?? null,
            delivery_type: deliveryType,
            updated_at: new Date(),
          },
        });
      } else {
        // Impuesto del envío: copia congelada de la tarifa (bruto, incluido
        // o agregado). Sin tarifa ⇒ copia vacía. El `grand_total` se
        // recalcula cambiando el costo anterior por el nuevo: el impuesto va
        // DENTRO del costo, así que no se suma aparte (orders.tax_amount no
        // lo incluye).
        const shippingTax: ShippingTaxSnapshot =
          dto.shipping_rate_id && this.shippingTaxService
            ? await this.shippingTaxService.snapshotForRate(
                null,
                dto.shipping_rate_id,
                shippingCost,
                { store_id: order.store_id },
              )
            : { ...EMPTY_SHIPPING_TAX };
        // Paso 14 — el modo viaja con la copia (modo de la tarifa cuando hay
        // impuesto, null si no). Se evalúa sobre el costo cobrado: el modo
        // vive en la fila de la tarifa, así que el precio no lo mueve.
        let shipTaxIsInclusive: boolean | null = null;
        if (shippingTax.shipping_tax_amount > 0 && dto.shipping_rate_id) {
          const mode_charge =
            this.shippingTaxService &&
            typeof this.shippingTaxService.chargeForRate === 'function'
              ? await this.shippingTaxService.chargeForRate(
                  null,
                  dto.shipping_rate_id,
                  shippingCost,
                  { store_id: order.store_id },
                )
              : null;
          shipTaxIsInclusive =
            mode_charge && mode_charge.applies
              ? mode_charge.reason === 'inclusive'
              : null;
        }
        const previousShippingCents = Math.round(
          Number(order.shipping_cost ?? 0) * 100,
        );
        const grandTotalCents =
          Math.round(Number(order.grand_total ?? 0) * 100) -
          previousShippingCents +
          Math.round(shippingCost * 100);

        await this.prisma.orders.update({
          where: { id: orderId },
          data: {
            shipping_method_id: method.id,
            shipping_rate_id: dto.shipping_rate_id ?? null,
            delivery_type: deliveryType,
            shipping_cost: shippingCost,
            ...shippingTax,
            shipping_tax_is_inclusive: shipTaxIsInclusive,
            grand_total: new Prisma.Decimal(grandTotalCents).div(100),
            updated_at: new Date(),
          },
        });
      }
    }

    if (!force) {
      this.validateTransition(order.state as OrderState, 'shipped');
    }
    const updatedOrder = await this.updateOrderState(
      orderId,
      'shipped',
      {
        shipped_at: new Date(),
        tracking_number: dto.tracking_number,
        carrier: dto.carrier,
        shipping_notes: dto.notes,
      },
      opts.afterStateWrite ? { afterStateWrite: opts.afterStateWrite } : undefined,
    );

    // P3.4: dedicated `order.shipped` event picked up by the
    // OrderAutoFulfillmentListener. For ORG-scope orders it auto-creates
    // and dispatches a transfer (central → fulfilling store) and consumes
    // the original reservation. For STORE-scope orders the listener no-ops.
    const orderForEvent = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        store_id: true,
        stores: { select: { organization_id: true } },
      },
    });
    if (orderForEvent?.stores?.organization_id) {
      this.eventEmitter.emit('order.shipped', {
        order_id: orderId,
        store_id: orderForEvent.store_id,
        organization_id: orderForEvent.stores.organization_id,
        user_id: RequestContextService.getUserId() ?? null,
      });
    }

    this.logger.log(`Order #${orderId} shipped`);
    return updatedOrder;
  }

  async getAvailableActions(orderId: number) {
    const order = await this.getOrder(orderId);

    const actions: Array<{
      code: string;
      label_key: string;
      enabled: boolean;
      reason?: string;
    }> = [];

    const state = order.state as OrderState;
    const deliveryType = order.delivery_type;
    const hasMethod = !!order.shipping_method_id;
    const isDirectDelivery = deliveryType === 'direct_delivery';
    const isPickupDelivery = (deliveryType || 'direct_delivery') === 'pickup';
    const requiresDispatch = deliveryType === 'home_delivery';
    // B1b (order-truth-and-invoice-tz plan) — an active financial split
    // locks every economic mutation (pay/credit_payment/edit_order) until
    // the split itself is cancelled; mirrors `assertNoActiveFinancialSplit`,
    // which every one of these endpoints already calls. `getAvailableActions`
    // never checked this before, so a split order could show `pay: true`
    // and then 409 at the endpoint — parity fix.
    const activeFinancialSplit = !!order.active_financial_split_id;

    // B1b — one extra small, order-scoped, indexed read for refund-aware
    // `isOrderFullyPaid` (`canPay`), plus a single `order_items` +
    // `kitchen_ticket_items` read that supplies BOTH the web's
    // `isKitchenOrder` signal (dispatch/`fast_track` predicates) and
    // `confirm_delivery`'s F2 pending-kitchen gate — replacing what would
    // otherwise be two separate queries. Cheap: this is a detail-page read
    // path, not a hot loop.
    const [refunds, itemsWithKitchen] = await Promise.all([
      this.prisma.refunds.findMany({
        where: { order_id: orderId },
        select: {
          ...COMPLETED_REFUNDS_NET_SELECT.select, notes: true,
        },
      }),
      this.prisma.order_items.findMany({
        where: { order_id: orderId },
        select: {
          cancelled_at: true,
          skip_kds: true,
          products: { select: { product_type: true } },
          kitchen_ticket_items: { select: { status: true }, orderBy: { id: 'desc' }, take: 1 },
        },
      }),
    ]);
    const isKitchenOrder = itemsWithKitchen.some((item) => item.kitchen_ticket_items.length > 0);
    // H3 fix: the same restaurant gate `assertKitchenReadyForWholeOrder`
    // enforces on write must back this READ-ONLY hint — otherwise a
    // non-restaurant store's legacy prepared/skip_kds:false line would
    // advertise `dispatch_order`/`ready_for_pickup`/`ship_with_tracking` as
    // `enabled: true` here while the endpoint kept rejecting it (parity gap
    // the file header explicitly forbids).
    const hasPendingKitchen = hasKitchenLinesAwaitingHandoff(itemsWithKitchen, {
      isRestaurant: storeIsRestaurant((order as any).stores?.industries),
    });
    // «Despachar» puede entregar platos por su cuenta; sin platos por entregar
    // no hace falta leer el ajuste.
    const hasKitchenBlockingDispatch =
      hasPendingKitchen &&
      kitchenDispatchBlocker(itemsWithKitchen, {
        isRestaurant: storeIsRestaurant((order as any).stores?.industries),
        deliverDishes: await loadDeliverDishesPolicy(this.prisma, order.store_id),
      }) !== null;
    const offersDispatchFlow = requiresDispatch || isKitchenOrder;

    const snapshot: OrderActionSnapshot & {
      delivery_type?: string | null;
      shipping_method_id?: number | null;
      payment_form?: string | null;
      isKitchenOrder?: boolean;
      hasKitchenBlockingDispatch?: boolean;
      hasOrderItems?: boolean;
      remaining_balance?: Prisma.Decimal | number | string | null;
    } = {
      ...order,
      refunds,
      hasPendingKitchen,
      hasKitchenBlockingDispatch,
      isKitchenOrder,
      hasOrderItems: (order.order_items ?? []).length > 0,
      // Only the refund predicate reads it: resolved for the refundable states alone.
      hasLiveDepositAdvance:
        REFUNDABLE_ORDER_STATES.includes(state)
          ? await hasLiveDepositAdvance(this.prisma, orderId, order.payments ?? [])
          : undefined,
      invoiceLocked: isPreDeliveryRefundState(state)
        ? await isOrderInvoiceLocked(this.prisma, orderId)
        : undefined,
      // QUI-1311 — solo los leen las dos salidas de una orden sin ítems activos.
      ...(isEmptiedOrder(order)
        ? {
            reopenInvoiceBlock: await findReopenInvoiceBlock(this.prisma, orderId),
            undeliveredDispatchNote: await hasUndeliveredDispatchNote(this.prisma, orderId),
            openServiceSession: await hasOpenServiceSession(this.prisma, orderId),
            ...(order.payment_form === '2'
              ? { replacementInvoiceBlock: await findReplacementInvoiceBlock(this.prisma, order) }
              : {}),
          }
        : {}),
      ...(isEmptiedOrder(order) || (state === 'cancelled' && order.payment_form === '2')
        ? { continues_in: (await findOrderLinks(this.prisma, orderId)).continues_in }
        : {}),
    };
    const roleCtx = { roles: RequestContextService.getRoles() };
    // QUI-1311 — sin ítems activos: «Modificar» y «Cancelar» en todo estado abierto.
    pushEmptiedOrderExits(actions, snapshot, roleCtx);

    // `draft` (POS counter orders before confirmation) behaves exactly like
    // `created` — mirrors the web's `case 'draft': case 'created':` fall-through.
    if (state === 'draft' || state === 'created') {
      actions.push({
        code: 'edit_order',
        label_key: 'ORD_ACTION_EDIT_ORDER',
        ...canEditOrder(snapshot, roleCtx),
      });
      actions.push({ code: 'pay', label_key: 'ORD_ACTION_PAY', ...canPay(snapshot) });
      if (!hasMethod && !isDirectDelivery) {
        actions.push({
          code: 'assign_shipping',
          label_key: 'ORD_ACTION_ASSIGN_SHIPPING',
          ...canAssignShipping(snapshot),
        });
      }
      actions.push({ code: 'cancel', label_key: 'ORD_ACTION_CANCEL', ...canCancel(snapshot) });
      // QUI-1307 — orden de $0 (cupón del 100 %): «Finalizar Orden» sin cobro.
      // No se ofrece si otro flujo gestiona el borrador (mesa abierta,
      // atención, folio de hotel): `confirmDelivery` lo rechazaría.
      if (
        isZeroTotalFinishCandidate(snapshot) &&
        !(await findZeroTotalDraftOwner(this.prisma, order))
      ) {
        actions.push({
          code: 'confirm_delivery',
          label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
          ...canFinishZeroTotalOrder(snapshot),
        });
      }
    }

    if (state === 'pending_payment') {
      const isCreditOrder = order.payment_form === '2';
      if (isCreditOrder) {
        actions.push({
          code: 'credit_payment',
          label_key: 'ORD_ACTION_CREDIT_PAYMENT',
          ...canCreditPayment(snapshot),
        });
      } else if (requiresPaymentRegistration(snapshot)) {
        // Fase 2 paso 6 — pago manual pendiente o saldo parcial: el personal
        // REGISTRA por `flow/pay`, no confirma con un clic.
        actions.push({ code: 'pay', label_key: 'ORD_ACTION_PAY', ...canPay(snapshot) });
      } else {
        actions.push({
          code: 'confirm_payment',
          label_key: 'ORD_ACTION_CONFIRM_PAYMENT',
          ...canConfirmPayment(snapshot),
        });
      }

      // `cancel_payment` here has always delegated to
      // `getOrderCancellationPolicy` (unchanged) — the only change is the
      // role gate `canCancelPaymentAsRole` now applies, matching the
      // `@Roles('owner','admin')` guard the `/cancel-payment` endpoint has
      // always enforced regardless of order state (STATE gap #2).
      actions.push({
        code: 'cancel_payment',
        label_key: 'ORD_ACTION_CANCEL_PAYMENT',
        ...canCancelPaymentAsRole(snapshot, roleCtx),
      });

      if (!hasMethod && !isDirectDelivery) {
        actions.push({
          code: 'assign_shipping',
          label_key: 'ORD_ACTION_ASSIGN_SHIPPING',
          ...canAssignShipping(snapshot),
        });
      }
      actions.push({ code: 'cancel', label_key: 'ORD_ACTION_CANCEL', ...canCancel(snapshot) });

      // Dispatch-before-payment trio (web: `dispatch-order` / `manual-ship` /
      // `manual-ready-pickup`, mutually exclusive by `delivery_type` — see
      // `order-action-policy.util.ts`'s dispatch-flow section). Only surfaced
      // at all when the order could plausibly offer one of the three — a
      // plain non-kitchen `direct_delivery`/mesa order shows none of them,
      // exactly like the web.
      if (requiresDispatch) {
        actions.push({
          code: 'dispatch_order',
          label_key: 'ORD_ACTION_DISPATCH_ORDER',
          ...canDispatchOrder(snapshot),
        });
      } else if (isPickupDelivery) {
        actions.push({
          code: 'ready_for_pickup',
          label_key: 'ORD_ACTION_READY_FOR_PICKUP',
          ...canReadyForPickupBeforePayment(snapshot),
        });
      } else if (offersDispatchFlow) {
        actions.push({
          code: 'manual_ship',
          label_key: 'ORD_ACTION_MANUAL_SHIP',
          ...canManualShip(snapshot),
        });
      }
    }

    if (state === 'processing') {
      if (!offersDispatchFlow && !hasMethod && !isDirectDelivery) {
        actions.push({
          code: 'assign_shipping',
          label_key: 'ORD_ACTION_ASSIGN_SHIPPING',
          ...canAssignShipping(snapshot),
        });
        actions.push({
          code: 'ready_for_pickup',
          label_key: 'ORD_ACTION_READY_FOR_PICKUP',
          enabled: false,
          reason: 'ORD_SHIP_REQUIRED_001',
        });
        actions.push({
          code: 'ship_with_tracking',
          label_key: 'ORD_ACTION_SHIP_WITH_TRACKING',
          enabled: false,
          reason: 'ORD_SHIP_REQUIRED_001',
        });
      } else if (!offersDispatchFlow && hasMethod) {
        const method = await this.prisma.shipping_methods.findFirst({
          where: { id: order.shipping_method_id },
          select: { type: true },
        });

        const methodType = method?.type;

        if (methodType === 'pickup') {
          actions.push({
            code: 'ready_for_pickup',
            label_key: 'ORD_ACTION_READY_FOR_PICKUP',
            enabled: !hasPendingKitchen,
            ...(hasPendingKitchen ? { reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code } : {}),
          });
        } else {
          actions.push({
            code: 'ship_with_tracking',
            label_key: 'ORD_ACTION_SHIP_WITH_TRACKING',
            enabled: !hasPendingKitchen,
            ...(hasPendingKitchen ? { reason: ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS.code } : {}),
          });
        }
      }

      // NOTE (order-truth-and-invoice-tz plan, Step 1): `mark_delivered` was
      // dropped from here — `deliverOrder` strictly requires `shipped`
      // (unless `force`), so a `processing` order can never actually accept
      // this action; the web never showed it either. Advertising it here
      // was a phantom action the endpoint would always reject.

      // B1b — additive dispatch pair (web: `dispatch-order` +, for a pickup
      // order in that same branch, `direct-deliver`). Independent of the
      // pre-existing `ready_for_pickup`/`ship_with_tracking` block above,
      // which is left untouched (different signal: the ASSIGNED method's
      // own `type`, not the kitchen/home-delivery fulfillment axis).
      if (offersDispatchFlow) {
        if (requiresDispatch) {
          actions.push({
            code: 'dispatch_order',
            label_key: 'ORD_ACTION_DISPATCH_ORDER',
            ...canDispatchOrder(snapshot),
          });
        }
        if (isPickupDelivery) {
          actions.push({
            code: 'direct_deliver',
            label_key: 'ORD_ACTION_DIRECT_DELIVER',
            ...canDirectDeliver(snapshot),
          });
        }
      } else {
        // Restores the web's removed `ship` button ("Pasar a Cobro", commit
        // cbebc40db8f) — see `canCollectViaShip`'s doc comment. Presence
        // mirrors the same `!offersDispatchFlow` gate the dispatch trio
        // above uses (same applicability semantics: only pushed when this
        // order has no dispatch/fulfillment flow at all).
        actions.push({
          code: 'collect_payment',
          label_key: 'ORD_ACTION_COLLECT_PAYMENT',
          ...canCollectViaShip(snapshot),
        });
      }

      // `confirm_delivery` also serves the web's `finish` button for a
      // kitchen order consumed in-store (mesa/mostrador/para-llevar) or a
      // paid order with no fulfillment left to dispatch — `canConfirmDelivery`
      // (F2-guard-aware) is the authority; a `home_delivery` order always
      // finishes through the dispatch flow instead, so it is skipped here
      // when dispatch applies, mirroring the web's mutual exclusion.
      if (!requiresDispatch) {
        actions.push({
          code: 'confirm_delivery',
          label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
          ...canConfirmDelivery(snapshot),
        });
      }

      // Parity fix (order-actions-parity spec): the web has ALWAYS shown
      // `cancel-payment` in `processing` (gated only by `isPrivilegedUser()`)
      // and objective 12 explicitly lists `processing` among the
      // `cancel_payment`-eligible states — `canCancelPayment` already
      // delegates to `getOrderCancellationPolicy` for this state (unchanged
      // policy), this method just never pushed the row.
      actions.push({
        code: 'cancel_payment',
        label_key: 'ORD_ACTION_CANCEL_PAYMENT',
        ...canCancelPaymentAsRole(snapshot, roleCtx),
      });

      actions.push({
        code: 'cancel',
        label_key: 'ORD_ACTION_CANCEL',
        ...canCancel(snapshot),
      });
    }

    if (state === 'shipped') {
      actions.push({
        code: 'mark_delivered',
        label_key: 'ORD_ACTION_MARK_DELIVERED',
        enabled: true,
      });
    }

    if (state === 'delivered') {
      actions.push({
        code: 'confirm_delivery',
        label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
        ...canConfirmDelivery(snapshot),
      });
    }

    if (state === 'cancelled') {
      // `reactivate` now requires owner/admin (same `RolesGuard` +
      // `@Roles` as `cancel_payment`) — see `canReactivateAsRole`.
      actions.push({
        code: 'reactivate',
        label_key: 'ORD_ACTION_REACTIVATE',
        ...canReactivateAsRole(snapshot, roleCtx),
      });
    }

    // B1b — `refund` is valid on `delivered` AND `finished` (mirrors
    // `refund-flow.service.ts`'s `REFUNDABLE_STATES` and the web's own
    // `hasRefundableBalance`, which already treat them identically). Only
    // advertising it for `delivered` was a parity gap: a `finished` order
    // could be refunded at the endpoint but the action never appeared here.
    // QUI-1210 S4.2 — also before delivery (`canRefund` asks for a fully paid order there).
    if (REFUNDABLE_ORDER_STATES.includes(state)) {
      actions.push({ code: 'refund', label_key: 'ORD_ACTION_REFUND', ...canRefund(snapshot) });
    }

    // B4 (release-855) / B1b (order-truth-and-invoice-tz plan) — `shipped`,
    // `delivered` and `finished` no longer imply "already paid" (a COD order
    // lands on `shipped`/`delivered` unpaid — see the widened claim in
    // `payOrder`) nor "cannot touch payment again". Money and fulfillment
    // are independent axes in these states, so `pay`/`cancel_payment` are
    // surfaced here on their own merits — see `FULFILLED_PAYMENT_CANCELABLE_STATES`.
    // `finished` is `pay`-eligible but NEVER `cancel_payment`-eligible: B1b
    // makes that a hard reject (`ORD_PAYMENT_CANCEL_FINISHED_001`) — a
    // refund is the only way to reverse money once an order is finalized.
    const isPayEligibleFulfilledState =
      state === 'shipped' || state === 'delivered' || state === 'finished';
    if (isPayEligibleFulfilledState) {
      const hasSettledPayment = (order.payments ?? []).some((p) =>
        SETTLED_PAYMENT_STATES.has(p.state),
      );
      // Guardia de crédito (mismo contrato que el precheck de `payOrder` —
      // NO se toca ese método; ver restricción del coordinador): una venta a
      // crédito no ofrece `pay` (cobro de contado) en estos tres estados —
      // el abono va por `credit_payment` / `registerCreditPayment`. Solo
      // sobre-escribe cuando `canPay` ya habría dicho `true`, preservando la
      // prioridad de motivo previa (ya-pagado/split ganan sobre crédito,
      // igual que el código anterior).
      const isCreditOrder = order.payment_form === '2';
      const payResult = canPay(snapshot);
      actions.push({
        code: 'pay',
        label_key: 'ORD_ACTION_PAY',
        ...(payResult.enabled && isCreditOrder
          ? { enabled: false, reason: ErrorCodes.ORD_PAY_CREDIT_ORDER_001.code }
          : payResult),
      });

      if (isCreditOrder && state === 'finished') {
        // Web only offers `credit-payment` for `finished` among these three
        // states (`shipped`/`delivered` credit orders fall through to the
        // disabled `pay` row above, same as the web's `!hasPaid` branch).
        actions.push({
          code: 'credit_payment',
          label_key: 'ORD_ACTION_CREDIT_PAYMENT',
          ...canCreditPayment(snapshot),
        });
      }

      // B4 row-presence rule preserved 1:1: `cancel_payment` is only
      // advertised at all once there is something settled to cancel.
      if (hasSettledPayment) {
        const hasIssuedSalesInvoice =
          state !== 'finished' &&
          (FULFILLED_PAYMENT_CANCELABLE_STATES.has(state) ||
            PAYMENT_CANCELABLE_STATES.has(state)) &&
          !hasNonDirectSettledPayment(order.payments)
            ? !!(await this.findBlockingSalesInvoiceForPaymentCancel(orderId))
            : undefined;
        actions.push({
          code: 'cancel_payment',
          label_key: 'ORD_ACTION_CANCEL_PAYMENT',
          ...canCancelPaymentAsRole({ ...snapshot, hasIssuedSalesInvoice }, roleCtx),
        });
      }
    }

    // fast_track — independent of the state switch above (mirrors the web's
    // standalone `canFastTrack()` checkbox, not part of its `availableActions`
    // array either).
    actions.push({
      code: 'fast_track',
      label_key: 'ORD_ACTION_FAST_TRACK',
      ...canFastTrack(snapshot),
    });

    // NOTE: `cancel` and `cancel_payment` above are already fully computed by
    // `canCancel`/`canCancelPaymentAsRole` (which delegate to
    // `getOrderCancellationPolicy` for the states that need it) — no further
    // post-processing pass is applied here. An earlier version of this
    // method re-ran the generic policy over the finished list as a final
    // step; that would have clobbered `cancel_payment`'s new role gate for
    // `pending_payment`/`processing` right back to the plain policy result.
    return actions;
  }

  /**
   * Deliver an order (shipped -> delivered)
   *
   * `force` (ver {@link forceOrderState}) saltea la precondición de estado
   * `shipped` y la arista de la máquina de estados. La escritura sigue pasando
   * por {@link updateOrderState}, que es lo que garantiza el timestamp, el
   * evento `order.status_changed` y la guarda de cocina.
   */
  async deliverOrder(
    orderId: number,
    dto: DeliverOrderDto,
    force = false,
    opts: {
      /** Ver `updateOrderState` — misma transacción que el cambio de estado. */
      afterStateWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
    } = {},
  ) {
    const order = await this.getOrder(orderId);

    if (!force && order.state !== 'shipped') {
      throw new BadRequestException(
        `Cannot deliver order in state '${order.state}'. Order must be in 'shipped' state.`,
      );
    }

    await this.assertKitchenReadyForWholeOrder(
      orderId,
      storeIsRestaurant((order as any).stores?.industries),
    );

    if (!force) {
      this.validateTransition(order.state as OrderState, 'delivered');
    }
    const updatedOrder = await this.updateOrderState(
      orderId,
      'delivered',
      {
        delivered_at: new Date(),
        delivery_notes: dto.delivery_notes,
        delivered_to: dto.delivered_to,
      },
      opts.afterStateWrite ? { afterStateWrite: opts.afterStateWrite } : undefined,
    );

    this.logger.log(`Order #${orderId} delivered`);
    // cod-auto-invoicing S2 — entregada y ya cobrada: se factura sola si la
    // tienda lo encendió. Nunca lanza.
    await this.emitDeliveredOrderInvoiceIfReady(orderId, 'deliver_order');
    return updatedOrder;
  }

  /**
   * Restaurant lifecycle bridge (KDS → order): when every kitchen ticket of a
   * paid restaurant order has been delivered, the order moves
   * `processing -> delivered`. Invoked by the orders listener that consumes
   * the `kitchen.order_all_delivered` event (already running inside the store
   * tenant context via StoreContextRunner).
   *
   * Idempotent and tolerant: it is a no-op when the order is not in
   * `processing` (e.g. it was already finished by the operator or auto-finish),
   * so duplicate / late events never throw.
   *
   * EXCEPCION DOMICILIO (`home_delivery`): entregar los platos NO es entregar
   * la orden. En un pedido a domicilio la cocina entrega al domiciliario, y la
   * entrega real al cliente la estampa el flujo de despacho (remision / ruta /
   * app de entrega). Si el puente moviera la orden a `delivered`, el detalle
   * perderia el boton "Despachar Orden" (solo quedan Finalizar/Reembolso en
   * `delivered`) y la remision ya no se podria generar (`createFromOrder`
   * exige `processing` o `pending_payment`). Por eso la orden a domicilio se
   * queda en `processing` con la cocina terminada, lista para despachar.
   *
   * La decisión vive en {@link syncOrderDeliveryFromItems} (regla única): con
   * la cocina terminada, la orden solo pasa a `delivered` si además TODOS sus
   * ítems activos están entregados (p.ej. una bebida sin cocina pendiente la
   * deja en `processing` hasta que se entregue desde el detalle).
   */
  async markKitchenOrderDelivered(
    orderId: number,
  ): Promise<KitchenBridgeResult> {
    return this.syncOrderDeliveryFromItems(orderId, 'advance', {
      kitchen_all_delivered: true,
    });
  }

  /**
   * Regla única "la orden refleja la entrega de sus ítems" (ver
   * `order-delivery-sync.util.ts`). La usan el puente de cocina
   * ({@link markKitchenOrderDelivered} / {@link revertKitchenOrderDelivery}),
   * la entrega por ítem ({@link deliverOrderItem}), la cancelación de un ítem
   * pendiente ({@link cancelOrderItem}) y la edición de líneas de la orden.
   *
   *   - `advance`: `processing -> delivered` cuando todos los ítems activos
   *     tienen `delivered_at` y la orden no es a domicilio.
   *   - `reopen`: `delivered -> processing` cuando algún ítem activo quedó sin
   *     entregar (arista de retroceso con dueño `kitchen_bridge`).
   *
   * Idempotente y tolerante: orden inexistente, en otro estado o ya coherente
   * → no-op con `transitioned: false` y el pre-estado real, para que quien
   * publique SSE decida por `transitioned` y no por `state`. El
   * `order.status_changed` sale con `source: 'kitchen_bridge'`: entregado no
   * es una alerta (el listener de notificaciones lo silencia).
   */
  async syncOrderDeliveryFromItems(
    orderId: number,
    direction: OrderDeliverySyncDirection,
    meta: Record<string, unknown> = {},
    autoDelivery?: AutoDeliveryTrigger,
  ): Promise<KitchenBridgeResult> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        state: true,
        delivery_type: true,
        order_number: true,
        store_id: true,
        // En la misma consulta: dice si hay despachos con los que ponerse al día.
        _count: { select: { dispatch_notes: { where: SENT_NOTE_WHERE } } },
      },
    });
    if (!order) {
      this.logger.debug(
        `Order #${orderId} not found — skipping delivery sync (${direction})`,
      );
      return { order: null, transitioned: false, previousState: null };
    }
    const previousState = order.state as order_state_enum;

    const items = await this.prisma.order_items.findMany({
      where: { order_id: orderId },
      select: { delivered_at: true, cancelled_at: true },
    });
    const target = resolveOrderDeliverySync({
      state: order.state,
      delivery_type: order.delivery_type,
      items,
      direction,
    });

    if (target == null) {
      this.logger.debug(
        `Order #${orderId} ('${order.state}', ${order.delivery_type ?? 'sin tipo'}) — delivery sync (${direction}) sin cambios`,
      );
      return { order, transitioned: false, previousState };
    }

    if (target === 'delivered') {
      this.validateTransition(previousState as OrderState, 'delivered');
      let updatedOrder: Awaited<ReturnType<OrderFlowService['updateOrderState']>>;
      try {
        updatedOrder = await this.updateOrderState(
          orderId,
          'delivered',
          { delivered_at: new Date(), all_items_delivered: true, ...meta },
          { source: 'kitchen_bridge', ...(autoDelivery ? { autoDelivery } : {}) },
        );
      } catch (error) {
        if ((error as { code?: string })?.code !== 'P2025') throw error;
        // QUI-1489: la orden dejó de estar en `processing` (p. ej. se finalizó al
        // validar su pago) entre la lectura de arriba y la escritura.
        const current = await this.prisma.orders.findFirst({
          where: { id: orderId },
          select: { id: true, state: true, delivery_type: true, order_number: true },
        });
        if (!current || current.state === previousState) throw error;
        this.logger.debug(`Order #${orderId} ya está en '${current.state}' — entrega sin cambios`);
        return { order: current, transitioned: false, previousState: current.state as order_state_enum };
      }
      this.logger.log(
        `Order #${orderId} moved to 'delivered' (all items delivered)`,
      );
      return { order: updatedOrder, transitioned: true, previousState };
    }

    this.validateTransition(
      previousState as OrderState,
      'processing',
      'kitchen_bridge',
    );
    const updatedOrder = await this.updateOrderState(
      orderId,
      'processing',
      { items_pending_delivery: true, ...meta },
      { source: 'kitchen_bridge' },
    );
    this.logger.log(
      `Order #${orderId} reverted to 'processing' (items pending delivery)`,
    );
    return { order: updatedOrder, transitioned: true, previousState };
  }

  /**
   * Evalúa la regla única después de un cambio por ítem ya commiteado.
   * Best-effort: el hecho del ítem ya quedó; si la transición falla (p.ej. el
   * commit de inventario de `delivered`), se registra y la orden se queda
   * donde estaba.
   *
   * No publica SSE por su cuenta: `updateOrderState` emite
   * `order.status_changed` tras el commit y `OrdersService.onOrderStatusChanged`
   * lo empuja al canal de la tienda. Publicar aquí también duplicaba el
   * evento (dos refrescos del detalle por una sola transición).
   */
  async syncOrderDeliveryAfterItemChange(
    orderId: number,
    direction: OrderDeliverySyncDirection,
    autoDelivery?: AutoDeliveryTrigger,
  ): Promise<void> {
    try {
      const { order, transitioned } = await (autoDelivery
        ? this.syncOrderDeliveryFromItems(orderId, direction, {}, autoDelivery)
        : this.syncOrderDeliveryFromItems(orderId, direction));
      // Misma regla que `reconcileIfNothingLeftToDispatch`, con lo ya leído: la
      // mayoría de las ventas no lleva remisión y no paga otra consulta.
      if (
        direction === 'advance' &&
        !transitioned &&
        AWAITING_DISPATCH_STATES.includes(order?.state) &&
        order._count?.dispatch_notes > 0
      ) {
        await this.reconcileOrderFromDispatch(orderId, order.store_id);
      }
    } catch (error) {
      this.logger.warn(
        `Delivery sync (${direction}) failed for order #${orderId}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * La orden espera a que salga todo lo suyo. Si lo que faltaba se canceló, se
   * reembolsó o se entregó a mano, ninguna otra remisión la moverá: se pone al
   * día aquí. Va después de guardar y nunca falla la acción que la llama.
   */
  async reconcileIfNothingLeftToDispatch(orderId: number): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: {
          id: orderId,
          state: { in: AWAITING_DISPATCH_STATES },
          dispatch_notes: { some: SENT_NOTE_WHERE },
        },
        select: { store_id: true },
      });
      if (order?.store_id) await this.reconcileOrderFromDispatch(orderId, order.store_id);
    } catch (error) {
      this.logger.warn(
        `Dispatch reconcile failed for order #${orderId}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Restaurant lifecycle bridge (KDS reversa → order): contrapartida de
   * {@link markKitchenOrderDelivered}. Cuando un ticket terminal se revierte
   * "un paso atrás" desde el KDS (delivered/cancelled → ready), la orden que
   * ya había sido movida a `delivered` por el puente de entrega debe volver a
   * `processing` para reabrir el flujo de cocina. Invocado por el listener que
   * consume `kitchen.order_delivery_reverted` (ya corriendo dentro del contexto
   * de tienda vía StoreContextRunner).
   *
   * Idempotente y tolerante: si la orden no existe, o su estado NO es
   * `delivered` (p.ej. ya fue finalizada, reembolsada, o nunca llegó a
   * delivered porque tenía otros tickets aún abiertos), es un no-op. Así, una
   * reversa que no corresponde a un retroceso real de la orden nunca lanza ni
   * fuerza una transición inválida. La arista delivered -> processing está
   * habilitada en VALID_TRANSITIONS exclusivamente para este puente.
   */

  /**
   * T9 / QUI-652 — Entrega de UN item a nivel de ORDEN.
   *
   * Seam canónico para estampar `delivered_at` + `delivered_by_user_id` en
   * una fila de `order_items`. Reemplaza la copia que vivía en
   * `TableSessionsService.markItemDelivered`, que solo servía cuando el item
   * vivía dentro de una cuenta de mesa. Una orden de POS, take-away o
   * domicilio no tiene `table_session_id` y antes no podía marcarse
   * entregada: este seam cubre ese hueco sin obligar al frontend a saltar
   * por la cuenta de mesa.
   *
   * Reglas (las tres son NO negociables; copiadas verbatim del método de
   * mesa):
   *
   *   1. IDEMPOTENCIA — si el item ya tiene `delivered_at`, se devuelve la
   *      vista de la orden tal cual. La primera entrega es la que ocurrió:
   *      un re-delivery NUNCA mueve la fecha hacia adelante.
   *   2. COMPUERTA DE COCINA — solo si `item_type === 'prepared'` se exige
   *      que `kitchen_ticket_items[0].status` sea `ready` (ordenadas desc
   *      por id, la primera fila es el estado vigente). Cualquier otro
   *      `item_type` (`physical`, combo sin preparar, etc.) se entrega
   *      directo: nunca pasa por cocina, no hay estado que esperar.
   *   3. MENSAJE DE ERROR — el code nuevo (`ORDER_ITEM_NOT_DELIVERABLE`,
   *      scope orden) lleva en su mensaje el nombre del plato y el estado
   *      actual de cocina. Sin nombre y sin estado, el mesero no sabe qué
   *      pasó.
   *
   * Scope multi-tenant: `StorePrismaService` filtra por la tienda del
   * contexto. La verificación de pertenencia se hace con un `updateMany`
   * cuya `where` exige `id: orderItemId AND order_id: orderId`: si el item
   * existe pero es de otra orden, el `updateMany` no toca filas y la
   * respuesta es 404 sin filtrar nada del otro tenant.
   *
   * Paso 2 sync cocina↔orden: DESPUÉS del stamp (incluido el caso
   * idempotente) propaga orden→cocina vía `syncKitchenOnOrderItemDelivered`
   * (última fila ready → delivered, cierre de ticket, puente
   * `kitchen.order_all_delivered`). Best-effort: nunca revierte el stamp.
   *
   * Devuelve la vista básica de la orden (misma forma que `getOrder`,
   * `shipOrder`, `markKitchenOrderDelivered`) para que el frontend
   * reemplace su estado sin una segunda llamada al detalle.
   */
  async deliverOrderItem(
    orderId: number,
    orderItemId: number,
    // QUI-1396: la mesa arma su propia vista; con `false` no se carga la orden.
    // QUI-1458: `automatic` = la hizo «Entregas automáticas»; queda en el
    // historial y en el KDS, y quien la pide avisa una sola vez al final.
    // `trigger` = qué la causó; los avisos al cliente dependen de eso.
    {
      returnOrder = true,
      automatic = false,
      trigger,
      from,
      stationName,
    }: {
      returnOrder?: boolean;
      automatic?: boolean;
      trigger?: AutoDeliveryTrigger;
      /** QUI-1505: desde qué pantalla se entregó; queda en el historial. */
      from?: ItemDeliveryOrigin;
      stationName?: string | null;
    } = {},
  ) {
    // 1. Orden debe existir en la tienda del contexto: 404 si no se encuentra
    //    o no pertenece al scope. Solo lo que usan las compuertas de abajo.
    const orderRead = this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        state: true,
        store_id: true,
        stores: { select: { organization_id: true, industries: true } },
      },
    });
    const itemRead = this.prisma.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: {
        id: true,
        order_id: true,
        product_name: true,
        item_type: true,
        skip_kds: true,
        products: { select: { product_type: true } },
        delivered_at: true,
        kitchen_ticket_items: {
          orderBy: { id: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            is_delivery_only: true,
            kitchen_ticket: { select: { kds: { select: { name: true } } } },
          },
        },
      },
    });
    const [order, item] = await Promise.all([orderRead, itemRead]);

    if (!order) {
      throw new NotFoundException(`Order #${orderId} not found`);
    }
    if (!item) {
      throw new NotFoundException(
        `Order item #${orderItemId} not found on order #${orderId}`,
      );
    }

    // 1b. B1b (order-truth-and-invoice-tz plan) — a `cancelled`/`refunded`
    // order can never accept a delivery stamp: the money/inventory behind
    // the line was already voided, so marking it "delivered" after the fact
    // would misrepresent what happened. `item_type: null` restricts this
    // call to ONLY the order-state axis of `canDeliverItem` (the shared
    // predicate — see `order-action-policy.util.ts` — also backs
    // `getItemActions`); the kitchen-readiness message below still owns its
    // own wording.
    const orderStateGate = canDeliverItem({
      order_state: order.state,
      delivered_at: null,
      item_type: null,
    });
    if (!orderStateGate.enabled) {
      throw new VendixHttpException(
        ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
        `No se puede marcar como entregado un ítem de una orden en estado '${order.state}'.`,
      );
    }

    // 2. Idempotencia del stamp: la primera entrega es la que ocurrió. El
    //    caso idempotente NO retorna antes de sincronizar — `delivered_at`
    //    se usa como punto de sincronización (reconcilia cocina abajo).
    const alreadyDelivered = item.delivered_at != null;
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — collected only
    // when the store's "Permitir sobreventa" switch is ON; additive to the
    // response, never present (nor an empty array) otherwise.
    const stockWarnings: InsufficientStockItem[] = [];
    let stamped = false;

    if (!alreadyDelivered) {
      // 3. The same item policy used by order detail gates the write. Do not
      // check item_type alone: prepared products persist as `physical` items.
      const kitchenStatus = item.kitchen_ticket_items[0]?.status ?? null;
      // Modo cocina fisico: sin KDS, se entrega desde pending/in_preparation.
      const kitchenMode = await resolveKitchenMode(
        this.prisma,
        (order as any).store_id,
      );
      const deliverySnapshot = {
        kitchen_mode: kitchenMode,
        order_state: order.state,
        item_type: item.item_type,
        product_type: item.products?.product_type,
        skip_kds: item.skip_kds,
        latestKitchenStatus: kitchenStatus,
        delivered_at: null,
        // H3 fix: a never-fired prepared line only requires the kitchen
        // hand-off when the store is CURRENTLY a restaurant (see
        // `canDeliverItem`/`kitchenHandoffBlocker`). A line with an actual
        // ticket keeps requiring `ready` either way.
        isRestaurant: storeIsRestaurant((order as any).stores?.industries),
      };
      const kitchenGate = canDeliverItem(deliverySnapshot);
      if (!kitchenGate.enabled) {
        // QUI-1366 — una bebida no «sale de cocina»: la despacha su estación.
        const row = item.kitchen_ticket_items[0];
        if (row?.is_delivery_only && (row.status === 'pending' || row.status === 'in_preparation')) {
          const station = row.kitchen_ticket?.kds?.name?.trim() || 'su estación';
          throw new VendixHttpException(
            ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
            `"${item.product_name}" todavía no está listo en ${station}. Podrás entregarlo cuando lo marquen «Listo» en esa pantalla.`,
          );
        }
        throw new VendixHttpException(
          ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
          `El plato "${item.product_name}" todavía no está listo (estado: ${kitchenStatus ?? 'sin enviar'}). Espera a que cocina lo marque como listo en el KDS antes de entregarlo.`,
        );
      }

      // 4. docs/plans/no-overselling-stock-guard-plan.md step 5 — consume
      //    THIS item's stock atomically with the delivery stamp.
      //    `commitOrderLines` runs FIRST inside the same tx; its own skip
      //    rules (untracked / service / already consumed at fire / already
      //    committed / restaurant prepared-pending-fire) decide whether
      //    there is anything to deduct. A shortfall throws INV_STOCK_002 and
      //    rolls back the stamp — `delivered_at` stays null. La `where` con
      //    `order_id: orderId` es la barrera de scope: si alguien intenta
      //    entregar el item de otra orden, el updateMany no toca filas.
      const now = new Date();
      const userId = RequestContextService.getUserId() ?? null;
      const stockEvents: Array<() => void> = [];

      await this.prisma.$transaction(async (tx) => {
        // QUI-1192 (review r8): the delivery serializes with the order
        // lifecycle (cancel, a station voiding its account) on the same row
        // lock; under it the order must still accept deliveries and the line
        // must still be live, so a void that won the race is never followed
        // by a delivery stamp and a void that lost it sees the delivery.
        // Lock order: order → payments (`lockOrderLifecycle`) → stock
        // (`commitOrderLines` below), the same as cancel and fire.
        const locked = await lockOrderLifecycle(tx, orderId, order.store_id);
        if (!canDeliverItem({ order_state: locked.state, delivered_at: null, item_type: null }).enabled) {
          throw new VendixHttpException(
            ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
            `No se puede marcar como entregado un ítem de una orden en estado '${locked.state}'.`,
          );
        }
        const live = await tx.order_items.findFirst({
          where: { id: orderItemId, order_id: orderId },
          select: {
            cancelled_at: true,
            delivered_at: true,
            kitchen_ticket_items: { orderBy: { id: 'desc' }, take: 1, select: { status: true } },
          },
        });
        if (!live || live.cancelled_at) {
          throw new VendixHttpException(
            ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
            `"${item.product_name}" se canceló; ya no se puede entregar.`,
          );
        }
        // QUI-1278: a concurrent tap (KDS and table, or two KDS screens) already
        // delivered it while this one waited on the lock: the first stamp and
        // its history entry stand; nothing else is written.
        if (live.delivered_at) return;
        // QUI-1458: cocina pudo deshacer el «Listo» desde la primera lectura.
        const liveKitchenStatus = live.kitchen_ticket_items[0]?.status ?? null;
        if (
          liveKitchenStatus !== kitchenStatus &&
          !canDeliverItem({ ...deliverySnapshot, latestKitchenStatus: liveKitchenStatus }).enabled
        ) {
          throw new VendixHttpException(
            ErrorCodes.ORDER_ITEM_NOT_DELIVERABLE,
            `"${item.product_name}" volvió a preparación; se podrá entregar cuando lo marquen «Listo».`,
          );
        }
        const policy = await this.stockValidator?.resolveInventoryPolicy(
          (order as any).store_id,
          tx,
        );
        const allowOversell = policy?.allowOversell === true;

        const commit = await this.orderStockCommit.commitOrderLines(orderId, [orderItemId], {
          blockOnInsufficient: !allowOversell,
          allowNegativeOnShortfall: allowOversell,
          onShortfall: allowOversell
            ? (shortfall) => {
                stockWarnings.push({
                  product_id: shortfall.product_id,
                  product_variant_id: shortfall.product_variant_id,
                  product_name: shortfall.product_name,
                  kind: 'product',
                  requested: shortfall.requested,
                  available: shortfall.available,
                });
              }
            : undefined,
          tx,
          userId: userId ?? undefined,
          reason: ITEM_DELIVERY_NOTE,
          afterCommit: stockEvents,
        });
        // QUI-1458 — aquí todavía no hay asiento: el costo queda en el historial
        // y `commitOrderDelivery` lo suma al costo de la venta. El de producción
        // se asienta por su orden de producción.
        const stockCost = commit?.productionCogs?.length ? 0 : (commit?.totalCost ?? 0);

        await tx.order_items.updateMany({
          where: { id: orderItemId, order_id: orderId },
          data: {
            delivered_at: now,
            delivered_by_user_id: userId,
            updated_at: now,
          },
        });

        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          type: 'item_delivered',
          orderItemId,
          actorUserId: userId,
          ...(automatic || from || stockCost > 0
            ? {
                payload: {
                  ...(automatic ? { automatic: true } : {}),
                  ...(from ? { from } : {}),
                  ...(stationName ? { station_name: stationName } : {}),
                  ...(stockCost > 0 ? { [DELIVERED_STOCK_COST_KEY]: stockCost } : {}),
                },
              }
            : {}),
        });
        stamped = true;
      });

      for (const publish of stockEvents) {
        try {
          publish();
        } catch (error) {
          this.logger.warn(
            `Stock committed; notification failed: ${(error as Error).message}`,
          );
        }
      }

      this.logger.log(
        `Order item #${orderItemId} of order #${orderId} delivered by user #${userId}`,
      );
    } else {
      this.logger.debug(
        `Order item #${orderItemId} of order #${orderId} already delivered — reconciling kitchen state`,
      );
    }

    // 5. Propagación orden→cocina (paso 2 sync cocina↔orden), best-effort
    //    post-commit: el stamp ya quedó, un fallo de cocina nunca lo revierte.
    await this.syncKitchenOnOrderItemDelivered(
      orderId,
      orderItemId,
      (order as any)?.store_id ?? null,
      automatic ? { automatic } : {},
    );

    // 5b. Regla única orden↔ítems: si con esta entrega quedaron entregados
    //     TODOS los ítems activos (mesa / mostrador / para recoger), la orden
    //     pasa a `delivered` aquí mismo, tenga o no platos de cocina. La
    //     respuesta de abajo ya trae el estado nuevo. Best-effort.
    await this.syncOrderDeliveryAfterItemChange(
      orderId,
      'advance',
      automatic ? trigger : undefined,
    );

    // 5c. QUI-1396 — lo que no pasó por cocina (o cuyo ticket ya no se mueve,
    //     como uno vencido) no tiene ticket que avise: el plano de mesas y el
    //     listado se enteran de la entrega por aquí.
    const ticketAnnounces = ['pending', 'in_preparation', 'ready'].includes(
      item.kitchen_ticket_items[0]?.status ?? '',
    );
    if (stamped && !ticketAnnounces && !automatic) {
      this.eventEmitter?.emit?.(ORDER_ITEMS_CHANGED_EVENT, {
        store_id: order.store_id,
        order_id: orderId,
      });
    }

    // 6. Devolver la vista de la orden actualizada (forma `getOrder`,
    //    igual que `shipOrder` / `markKitchenOrderDelivered`). `stock_warnings`
    //    se agrega SOLO si hubo sobreventa aceptada (step 9) — aditivo, nunca
    //    presente (ni como arreglo vacío) en el camino estricto de siempre.
    if (!returnOrder) return null;
    const updatedOrder = await this.getOrder(orderId);
    return stockWarnings.length > 0
      ? { ...updatedOrder, stock_warnings: stockWarnings }
      : updatedOrder;
  }

  /**
   * Paso 2 sync cocina↔orden — propagación orden→cocina. Contrapartida de
   * `KitchenFireService.markDelivered` (cocina→orden): cuando el mesero
   * entrega el plato desde la orden, la fila de cocina debe reflejarlo.
   *
   *   - Última fila `kitchen_ticket_items` del ítem en `ready` → `delivered`
   *     (SOLO esa fila por PK; jamás filas de otros ítems).
   *   - Si con eso TODAS las filas del ticket quedan terminales
   *     (`delivered`/`cancelled`), cierra el ticket (`delivered` si hay ≥1
   *     delivered). El estado de la ORDEN no se decide aquí: lo decide
   *     `deliverOrderItem` justo después con la regla única
   *     `syncOrderDeliveryFromItems` (todos los ítems activos entregados), sin
   *     pasar por el evento `kitchen.order_all_delivered` (evita una segunda
   *     evaluación concurrente de la misma orden).
   *   - Última fila en `pending`/`in_preparation` (re-disparo en cocina) o ya
   *     terminal → NO tocar. Sin filas → nada que hacer.
   *   - Excepción despacho (`fromDispatch`, C.2): la remisión entregada es el
   *     hecho físico — la orden manda aunque KDS siga `pending` — así que la
   *     fila vigente se proyecta a `delivered` sin exigir `ready` (el
   *     despacho gobierna el estado de la orden vía
   *     `reconcileOrderFromDispatch`).
   *   - Cada proyección (parcial o de cierre) emite `ticket.updated` con el
   *     ticket completo vía `KitchenFireService`, para que el tablero KDS
   *     abierto se actualice sin esperar un `ticket.delivered` que sería
   *     falso mientras otro plato del ticket sigue abierto.
   */
  private async syncKitchenOnOrderItemDelivered(
    orderId: number,
    orderItemId: number,
    storeId: number | null,
    options: { fromDispatch?: boolean; automatic?: boolean } = {},
  ): Promise<void> {
    // QUI-1458: el tablero muestra «Entregado automáticamente» en esa tarjeta.
    const announce = (ticketId: number) =>
      options.automatic
        ? this.kitchenFireService?.emitTicketUpdatedEvent(ticketId, { auto_delivered: true })
        : this.kitchenFireService?.emitTicketUpdatedEvent(ticketId);
    try {
      // La última fila manda (los re-disparos crean filas nuevas con mayor id).
      const latest = await this.prisma.kitchen_ticket_items.findFirst({
        where: { order_item_id: orderItemId },
        orderBy: { id: 'desc' },
        select: { id: true, status: true, kitchen_ticket_id: true },
      });
      if (!latest) {
        return;
      }
      // The waiter may hand off only a ready dish. QUI-761 P2-1: an `expired`
      // dish is also deliverable from the order (`canDeliverItem`), but its
      // KDS row stays `expired` (history of the closed business day): only
      // `delivered_at` is stamped on the line. A delivered remisión is
      // different: the customer already received the order, so the order-side
      // delivery fact wins even if KDS still says pending/in_preparation.
      // Modo cocina fisico: no hay tablero que marque `ready`; una fila
      // pending/in_preparation se cierra saltando `ready` (como fromDispatch)
      // pero SIN perder el puente all-delivered. Una fila cancelled no se toca.
      const physicalSkipsReady =
        !options.fromDispatch &&
        (latest.status === 'pending' || latest.status === 'in_preparation') &&
        storeId != null &&
        (await resolveKitchenMode(this.prisma, storeId)) === 'physical';
      if (
        latest.status === 'delivered' ||
        (!options.fromDispatch &&
          !physicalSkipsReady &&
          latest.status !== 'ready')
      ) {
        return;
      }

      await this.prisma.kitchen_ticket_items.update({
        where: { id: latest.id },
        data: { status: 'delivered', updated_at: new Date() },
      });

      // QUI-892: la nueva fila entregada cierra (solo estado) las filas viejas
      // de reenvíos previos para que su ticket pueda volverse terminal.
      // Best-effort aparte: si falla, el cierre del ticket vigente y el puente
      // all-delivered siguen corriendo.
      try {
        const closedTickets = await closeSupersededKitchenRows(this.prisma, [
          orderItemId,
        ]);
        for (const closedId of closedTickets) {
          if (closedId !== latest.kitchen_ticket_id) {
            await this.kitchenFireService?.emitTicketUpdatedEvent(closedId);
          }
        }
      } catch (e) {
        this.logger.warn(
          `QUI-892: no se pudieron cerrar filas superadas del item #${orderItemId}: ${(e as Error).message}`,
        );
      }

      const rows = await this.prisma.kitchen_ticket_items.findMany({
        where: { kitchen_ticket_id: latest.kitchen_ticket_id },
        select: { status: true },
      });
      const allTerminal =
        rows.length > 0 &&
        rows.every(
          (r) => r.status === 'delivered' || r.status === 'cancelled',
        );
      if (!allTerminal) {
        await announce(latest.kitchen_ticket_id);
        return;
      }

      const anyDelivered = rows.some((r) => r.status === 'delivered');
      await this.prisma.kitchen_tickets.update({
        where: { id: latest.kitchen_ticket_id },
        data: {
          status: anyDelivered ? 'delivered' : 'cancelled',
          ...kitchenTicketStatusTimes(anyDelivered ? 'delivered' : 'cancelled'),
          updated_at: new Date(),
        },
      });
      await announce(latest.kitchen_ticket_id);
      // El estado de la orden NO se toca aquí: `deliverOrderItem` aplica la
      // regla única `syncOrderDeliveryFromItems` tras este sync, y en despacho
      // (`fromDispatch`) lo gobierna `reconcileOrderFromDispatch`.
    } catch (e) {
      // Best-effort (mismo patrón que `markDelivered`): el stamp de
      // `delivered_at` ya hizo commit — se observa por logs, nunca revierte
      // la entrega ni rompe el contrato del endpoint.
      this.logger.warn(
        `Failed to sync kitchen on delivery of order item #${orderItemId} (order #${orderId}): ${
          (e as Error).message
        }`,
      );
    }
  }

  /**
   * Post-commit projection for a physically delivered remisión. Reconciles
   * every already-stamped line, not only new stamps, so a replay can heal a
   * previous best-effort KDS failure without changing the delivery timestamp.
   * The caller supplies an isolated store context and the explicit store id.
   */
  async reconcileKitchenAfterDispatch(
    orderId: number,
    storeId: number,
  ): Promise<void> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { id: true },
    });
    if (!order) return;

    const deliveredItems = await this.prisma.order_items.findMany({
      where: {
        order_id: orderId,
        delivered_at: { not: null },
        cancelled_at: null,
        kitchen_ticket_items: { some: {} },
      },
      select: { id: true },
    });
    for (const item of deliveredItems) {
      await this.syncKitchenOnOrderItemDelivered(
        orderId,
        item.id,
        storeId,
        { fromDispatch: true },
      );
    }
  }

  /**
   * Cancelación de ítem a NIVEL DE ORDEN (seam compartido).
   *
   * Mudado verbatim de `TableSessionsService.cancelOrderItem`: la mesa queda
   * como shim fino (sesión abierta + pertenencia a la cuenta) y TODA la regla
   * vive acá, igual que el precedente `deliverOrderItem`/`markItemDelivered`
   * (T9 / QUI-652). Cubre órdenes con mesa y sin mesa (POS, take-away,
   * domicilio, ecommerce).
   *
   * Reglas (única copia):
   *
   *   1. GUARDS — bloquea split activo, pago liquidado real o estado terminal
   *      (`finished`/`cancelled`/`refunded`) antes de modificar dinero/stock.
   *   2. MOTIVO obligatorio (mín 3 chars): el DTO lo exige (400 sin `reason`);
   *      la validación acá queda como defensa en profundidad para callers
   *      directos.
   *   3. KDS — si el ticket asociado está en `pending` se cancela in-tx (con
   *      relectura TOCTOU dentro del tx) y se emite `ticket.cancelled`
   *      post-commit. Si ya avanzó, la cancelación sigue como merma
   *      (`after_fire_waste`) sin tocar el ticket del cocinero.
   *   4. STOCK — reversión SOLO en la rama defensiva `before_fire` + fired
   *      (inconsistente por construcción; se defiende igual). En
   *      `after_fire_waste` NO se revierte: queda como merma.
   *   5. SOFT CANCEL + recálculo filtrando `cancelled_at IS NULL`.
   *   6. IDEMPOTENCIA — ítem ya cancelado devuelve la vista sin reescribir
   *      (`cancelled_at` queda fijo en la primera cancelación).
   *   7. 1060 paso 1 — ítem con `delivered_at != null` se rechaza con
   *      `ITEM_ALREADY_DELIVERED` (409) sin mutar nada; solo la reversa
   *      explícita (`cancelDeliveredOrderItem`) puede tocarlo.
   *
   * Scope multi-tenant: `getOrder` (404 si la orden no es de la tienda) +
   * `order_items.findFirst` con `order_id: orderId` (si el ítem es de otra
   * orden/tienda, 404 sin filtrar nada).
   *
   * Devuelve la vista básica de la orden (forma `getOrder`, igual que
   * `deliverOrderItem`) para que el frontend reemplace su estado.
   */
  /**
   * D.4 (F-001) — Re-deriva una propina porcentual sobre la base viva
   * (subtotal + impuesto de las líneas activas, misma base bruta de
   * E.6/`resolveTip`). La fija (o sin tipo) se respeta tal cual: retorna
   * null y el caller conserva el monto persistido. Solo corre en órdenes
   * abiertas (el cobro bloquea la cancelación antes), así que nunca toca
   * una propina ya cobrada. Redondeo idéntico al del cobro.
   */
  private rederivePercentageTip(
    order: { tip_type?: string | null; tip_value?: number | string | null },
    subtotal: number,
    tax: number,
  ): number | null {
    return percentageTipAmount(order, Number(subtotal || 0) + Number(tax || 0));
  }

  /** A COD marker is an unpaid amount to collect, not a settled receipt. */
  private async syncPendingCodAmountInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    payments: Array<{
      id: number;
      state: string;
      store_payment_method?: {
        system_payment_method?: { processing_mode?: string | null } | null;
      } | null;
    }>,
    grandTotal: number,
  ): Promise<void> {
    const ids = payments
      .filter((payment) =>
        payment.state === 'pending' &&
        payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY',
      )
      .map((payment) => payment.id);
    if (ids.length === 0) return;
    await tx.payments.updateMany({
      where: { id: { in: ids }, order_id: orderId, state: 'pending' },
      data: { amount: new Prisma.Decimal(grandTotal), updated_at: new Date() },
    });
  }

  /**
   * Edita `order_items.notes` de un ítem de CUALQUIER orden de la tienda y
   * copia la nota a sus `kitchen_ticket_items` en `pending` (lo que ya se
   * disparó a cocina y empezó a prepararse no se reescribe). Tras el commit
   * avisa por SSE a cada ticket afectado.
   *
   * QUI-1512 — si ya salió en la comanda física, sale su hoja de corrección.
   * `correction_document_ids` = las que imprime la pantalla que guardó.
   */
  async updateItemNotes(
    orderId: number,
    orderItemId: number,
    notes: string | null,
  ): Promise<{ id: number; notes: string | null; correction_document_ids?: string[] }> {
    const item = await this.prisma.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: { id: true, cancelled_at: true, notes: true },
    });
    if (!item) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_NOTES_NOT_FOUND_001,
        `Order item #${orderItemId} not found on order #${orderId}`,
      );
    }
    if (item.cancelled_at) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_NOTES_CANCELLED_001,
      );
    }

    // QUI-1152: the schedule the POS saved in the note (`[BOOKING:{...}]`) is
    // internal data. The person edits only their text; the schedule stays.
    const cleanNotes = stripBookingMarker(notes) ?? null;
    const before = visibleNote(item.notes);
    const { ticketIds, corrections } = await this.prisma.$transaction(async (tx) => ({
      ticketIds: await writeItemNoteInTx(tx, {
        order_id: orderId,
        order_item_id: orderItemId,
        current: item.notes,
        note: cleanNotes,
      }),
      corrections: await this.queueNoteCorrectionsInTx(tx, orderId, {
        lines:
          before === cleanNotes
            ? []
            : [{ order_item_id: orderItemId, note: { before, after: cleanNotes } }],
      }),
    }));

    for (const ticketId of ticketIds) {
      await this.kitchenFireService?.emitTicketUpdatedEvent(ticketId);
    }

    return {
      id: orderItemId,
      notes: cleanNotes,
      ...this.printNoteCorrections(orderId, corrections),
    };
  }

  /**
   * QUI-1512 — nota general de la orden, desde el detalle. No toca nada más. Se
   * puede cambiar salvo en una orden cancelada o reembolsada, igual que en
   * pantalla; `undefined` = no se pidió ningún cambio.
   */
  async updateOrderNotes(
    orderId: number,
    notes: string | null | undefined,
  ): Promise<{ id: number; notes: string | null; correction_document_ids?: string[] }> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, store_id: true, notes: true, state: true },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    const before = order.notes?.trim() || null;
    const after = notes === undefined ? before : notes?.trim() || null;
    if (order.state === 'cancelled' || order.state === 'refunded') {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_STATE_001,
        'No se puede cambiar la nota de una orden cancelada o reembolsada',
      );
    }
    if (before === after) return { id: orderId, notes: after };

    const corrections = await this.prisma.$transaction(async (tx) => {
      const snapshot = await this.orderHistoryService?.snapshot(tx, orderId);
      await tx.orders.update({
        where: { id: orderId },
        data: { notes: after, updated_at: new Date() },
      });
      await this.orderHistoryService?.recordChanges(tx, {
        orderId,
        storeId: order.store_id,
        organizationId: RequestContextService.getOrganizationId() ?? null,
        before: snapshot ?? null,
        origin: 'order_notes',
      });
      return this.queueNoteCorrectionsInTx(tx, orderId, {
        lines: [],
        order_note: { before, after },
      });
    });
    // Las pantallas de cocina abiertas muestran esta nota en cada ticket.
    for (const ticketId of (await this.kitchenFireService?.activeTicketIdsOfOrder(orderId)) ?? []) {
      await this.kitchenFireService?.emitTicketUpdatedEvent(ticketId);
    }
    return { id: orderId, notes: after, ...this.printNoteCorrections(orderId, corrections) };
  }

  private async queueNoteCorrectionsInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    changes: KitchenDetailChanges,
  ): Promise<Array<{ document_id: string; central: boolean }>> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return [];
    return queueDetailCorrectionsInTx(tx, {
      store_id,
      order_id: orderId,
      organization_id: RequestContextService.getOrganizationId(),
      changes,
      history: this.orderHistoryService,
      requested_by: RequestContextService.getUserId(),
    });
  }

  /** Después de guardar: avisa a la cola y deja las que imprime la pantalla. */
  private printNoteCorrections(
    orderId: number,
    corrections: Array<{ document_id: string; central: boolean }>,
  ): { correction_document_ids?: string[] } {
    const store_id = RequestContextService.getStoreId();
    if (store_id && corrections.some((c) => c.central)) {
      requestKitchenPrint(this.eventEmitter, { store_id, order_id: orderId });
    }
    const ids = corrections.filter((c) => !c.central).map((c) => c.document_id);
    return ids.length > 0 ? { correction_document_ids: ids } : {};
  }

  /**
   * Guarda de nivel orden para quitar/cancelar líneas: orden ya cobrada o en
   * estado terminal. Devuelve el bloqueo (sin lanzar) para que el preview de
   * "Modificar productos" sepa si cualquier línea de la orden es removible.
   * El orden de evaluación (pagada primero, luego terminal) es el histórico de
   * `cancelOrderItem`. Lee solo lo ya cargado en `order` (`payments`, `state`).
   */
  public getOrderItemCancelBlock(
    order: any,
    opts: { ignorePaid?: boolean } = {},
  ): OrderItemCancelBlock | null {
    const isPaid =
      !opts.ignorePaid &&
      order.payments?.some((payment: any) =>
        SETTLED_PAYMENT_STATES.has(payment.state),
      );
    if (isPaid) {
      return {
        code: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        message: 'No se puede cancelar un ítem de una orden ya cobrada',
        reason: 'paid',
      };
    }
    if (['finished', 'cancelled', 'refunded'].includes(order.state)) {
      return {
        code: ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        message: `No se puede cancelar un ítem en estado '${order.state}'`,
        reason: 'terminal_state',
      };
    }
    return null;
  }

  /**
   * Guardas transaccionales previas a cancelar líneas: bloquea la orden y
   * rechaza división financiera activa, estado terminal y pagos liquidados.
   * Las usa `cancelOrderItem` y debe invocarlas quien posea la tx antes de
   * llamar a `cancelOrderItemInTx`.
   */
  public async assertOrderItemsCancellableInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
    opts: { ignorePaid?: boolean } = {},
  ): Promise<void> {
    const lockedOrder = await this.assertUnsplitOrderAfterLock(tx, orderId, storeId);
    if (['finished', 'cancelled', 'refunded'].includes(lockedOrder.state)) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        `No se puede cancelar un ítem en estado '${lockedOrder.state}'`,
        { reason: 'terminal_state', state: lockedOrder.state },
      );
    }
    if (opts.ignorePaid) return;
    const settledPayment = await tx.payments.findFirst({
      where: {
        order_id: orderId,
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: { id: true },
    });
    if (settledPayment) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        'No se puede cancelar un ítem de una orden ya cobrada',
        { reason: 'paid' },
      );
    }
  }

  /**
   * Clasifica una línea para cancelarla: lee la línea y su estado en cocina y
   * aplica las reglas de negocio SIN lanzar (devuelve `blocked`). Solo lanza
   * 404 si la línea no pertenece a la orden. La validación del motivo NO va
   * aquí (es del caller). `client` puede ser tx o prisma; `order` tiene la
   * forma de `getOrder`.
   */
  public async classifyOrderItemCancellation(
    client: Prisma.TransactionClient | StorePrismaService,
    order: any,
    orderItemId: number,
    cancellationType?: OrderItemCancellationType,
  ): Promise<OrderItemCancelClassification> {
    const orderId: number = order.id;
    const orderItem = await (client as any).order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: ORDER_ITEM_CANCEL_SELECT,
    });
    if (!orderItem) {
      throw new NotFoundException(
        `Order item #${orderItemId} not found on order #${orderId}`,
      );
    }
    const item = orderItem as OrderItemCancelRow;
    const activeKti = item.kitchen_ticket_items?.[0] ?? null;
    const base = {
      orderItem: item,
      alreadyCancelled: false,
      wasFired: item.inventory_consumed_at_fire === true,
      preparedFired: false,
      ticketId: activeKti?.kitchen_ticket?.id ?? null,
      ticketStatus: activeKti?.kitchen_ticket?.status ?? null,
      latestKitchenItemStatus: activeKti?.status ?? null,
      latestKitchenItem: activeKti,
      isPendingTicket: false,
      resolvedType: null as OrderItemCancellationType | null,
      requiresCancellationType: false,
      blocked: null as OrderItemCancelBlock | null,
    };
    // Idempotencia: la primera cancelación es la que ocurrió.
    if (item.cancelled_at) return { ...base, alreadyCancelled: true };
    // 1060 paso 1 — entregado es hecho consumado (solo la reversa explícita
    // `cancelDeliveredOrderItem` puede tocarlo).
    if (item.delivered_at != null) {
      return {
        ...base,
        blocked: {
          code: ErrorCodes.ITEM_ALREADY_DELIVERED,
          message: `No se puede cancelar el ítem #${orderItemId}: ya fue entregado`,
          phase: 'delivered',
        },
      };
    }
    const wasFired = base.wasFired;
    const preparedFired = wasFired && item.products?.product_type === 'prepared';
    // QUI-761 — `expired` deliberately falls into the disposition branch, like
    // `in_preparation`/`ready`: an expired dish may have been cooked before the
    // business day closed, so staff choose whether to reuse or waste the
    // ingredients. Its KDS row still yields to `cancelled` via
    // `cancelLatestKitchenItemInTx`.
    const isPendingTicket = wasFired && base.ticketStatus === 'pending';
    const requiresCancellationType = preparedFired && !isPendingTicket;
    const result = { ...base, preparedFired, isPendingTicket, requiresCancellationType };
    if (requiresCancellationType && !cancellationType) {
      return {
        ...result,
        blocked: {
          code: ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          // QUI-761 — an expired dish never reached the customer: own wording.
          message:
            base.latestKitchenItemStatus === 'expired'
              ? 'El plato venció sin entregarse: elige reutilizar o desechar los insumos.'
              : 'El plato ya está en preparación o más avanzado: elige reutilizar los insumos o desecharlos antes de cancelar.',
          phase: 'cancellation_type',
        },
      };
    }
    const resolvedType: OrderItemCancellationType =
      preparedFired && isPendingTicket
        ? 'after_fire_reused'
        : cancellationType ?? (wasFired ? 'after_fire_waste' : 'before_fire');
    if (preparedFired && resolvedType === 'before_fire') {
      return {
        ...result,
        blocked: {
          code: ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          message: 'Un plato disparado no puede cancelarse como antes de cocina',
          phase: 'cancellation_type',
        },
      };
    }
    return { ...result, resolvedType };
  }

  /**
   * Aplica las guardas de la clasificación en el orden histórico de
   * `cancelOrderItem`: entregado, organización (platos preparados), motivo y
   * tipo de cancelación. Devuelve el `organizationId` a usar.
   */
  private assertClassificationCancellable(
    c: OrderItemCancelClassification,
    order: any,
    reason: string,
  ): number {
    if (c.blocked?.phase === 'delivered') {
      throw new VendixHttpException(c.blocked.code, c.blocked.message);
    }
    const orgRaw = Number(order.stores?.organization_id);
    if (c.preparedFired && (!Number.isInteger(orgRaw) || orgRaw <= 0)) {
      throw new InternalServerErrorException('La organización de la orden no está disponible para la reclasificación');
    }
    if (!reason || reason.trim().length < 3) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'Debes proporcionar un motivo de cancelación (mínimo 3 caracteres)',
      );
    }
    if (c.blocked) {
      throw new VendixHttpException(c.blocked.code, c.blocked.message);
    }
    return c.preparedFired ? orgRaw : Number.isInteger(orgRaw) && orgRaw > 0 ? orgRaw : 0;
  }

  async cancelOrderItem(
    orderId: number,
    orderItemId: number,
    reason: string,
    cancellationType?: OrderItemCancellationType,
    /** QUI-1210 S3.3 — only the order detail passes it: a partial payment
     * does not block while what was paid fits in the total that remains
     * (checked on the recalculated order, inside the transaction). Table and
     * station keep refusing any charged line. */
    opts: {
      allowPartialPayment?: boolean;
      /** QUI-1210 S2.4 — table: refuse, under the order lock, a line already
       * sent to the kitchen or delivered (the pre-read can race a fire). */
      rejectSentOrDeliveredMessage?: string;
      /** QUI-1333 — unidades a cancelar; ausente o ≥ la cantidad = línea entera. */
      quantity?: number;
      /** QUI-1333 — cantidad de la línea que vio el cliente (idempotencia). */
      expectedQuantity?: number;
    } = {},
  ) {
    const allowPartialPayment = opts.allowPartialPayment === true;
    // 1. Orden debe existir en la tienda del contexto. `getOrder` lanza 404
    //    si no la encuentra o no pertenece al scope.
    const order = await this.getOrder(orderId);
    assertNoActiveFinancialSplit(order);
    assertNotLodgingFolioOrder(order);

    // No `payment_status` column exists on orders. Settlement is evidenced by
    // the payment rows, just as in cancelDeliveredOrderItem (ADR-02).
    const orderBlock = this.getOrderItemCancelBlock(order, {
      ignorePaid: allowPartialPayment,
    });
    if (orderBlock) {
      throw new VendixHttpException(orderBlock.code, orderBlock.message);
    }
    if (isCreditSaleWithAbono(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001);
    }
    // Con factura electrónica vigente la línea queda congelada: nota crédito.
    await assertOrderNotInvoiceLocked(this.prisma, orderId);

    // 2. El ítem debe pertenecer a ESTA orden (barrera de scope: 404 sin
    //    filtrar nada de otra orden/tenant, igual que `deliverOrderItem`).
    const classification = await this.classifyOrderItemCancellation(
      this.prisma,
      { ...order, id: orderId },
      orderItemId,
      cancellationType,
    );

    // 3. Idempotencia: la primera cancelación es la que ocurrió.
    if (classification.alreadyCancelled) {
      return this.getOrder(orderId);
    }

    await this.assertMayCancelReopenedDelivery(this.prisma, orderId, [orderItemId]);

    // QUI-1333 — N < cantidad de la línea = cancelación parcial. La cantidad
    // que vio el cliente es obligatoria: si la línea ya cambió (doble clic u
    // otro equipo), no se cancela nada y se devuelve la orden actual.
    const partialUnits = this.resolvePartialCancelUnits(
      classification.orderItem.quantity,
      opts.quantity,
      opts.expectedQuantity,
    );
    if (partialUnits === 'stale') {
      return { ...(await this.getOrder(orderId)), item_cancel_stale: true as const };
    }

    // 3b/4. Entregado, organización, motivo y tipo de cancelación (mismo
    //    orden de guardas que siempre).
    this.assertClassificationCancellable(classification, order, reason);

    // El KDS es obligatorio para este seam (un ticket `pending` huérfano
    // dejaría al cocinero cocinando un plato cancelado). Falla fuerte si el
    // DI no lo cableó — nunca se salta en silencio.
    if (!this.kitchenFireService) {
      throw new InternalServerErrorException(
        'KitchenFireService no disponible en OrderFlowService (revisar imports de OrderFlowModule)',
      );
    }

    // Explicit budget (repo convention): the 5 s Prisma default expired in
    // rush hour, when restaurant cancellations take 7-11 s.
    const effects = await this.prisma.$transaction((tx) => runStockBatch(tx, async () => {
      await this.assertOrderItemsCancellableInTx(tx, orderId, order.store_id, {
        ignorePaid: allowPartialPayment,
      });
      await this.assertNoCreditAbono(tx, orderId, order.store_id);
      if (opts.rejectSentOrDeliveredMessage) {
        const line = await tx.order_items.findFirst({
          where: { id: orderItemId, order_id: orderId },
          select: {
            delivered_at: true,
            inventory_consumed_at_fire: true,
            kitchen_ticket_items: { select: { status: true, is_delivery_only: true } },
          },
        });
        // QUI-1278: a «Por entregar» row (pending or ready) is not a preparation; the table may remove it.
        if (line && tableLineSentOrDelivered(line)) {
          throw new VendixHttpException(
            ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
            opts.rejectSentOrDeliveredMessage,
          );
        }
      }
      const result = partialUnits != null
        ? await this.cancelOrderItemUnitsInTx(tx, {
            order: { ...order, id: orderId },
            orderItemId,
            units: partialUnits,
            expectedQuantity: opts.expectedQuantity!,
            reason,
            cancellationType,
          })
        : (await this.lineQuantityChangedInTx(tx, orderId, orderItemId, opts.expectedQuantity))
          ? this.noopCancelEffects(orderId, orderItemId, order.store_id)
          : await this.cancelOrderItemInTx(tx, {
              order: { ...order, id: orderId },
              orderItemId,
              reason,
              cancellationType,
              classification,
            });
      if (allowPartialPayment && !result.alreadyCancelled) {
        await this.assertNotOverpaidAfterItemCancelInTx(tx, orderId, result.partial != null);
      }
      // Sin un pago de la mesa pendiente no hay nada que esperar: no se vuelve a leer.
      if (!result.alreadyCancelled && (order.payments ?? []).some(isPendingTablePayment)) {
        await this.assertAwaitedTransfersStillFitInTx(tx, orderId);
      }
      return result;
    }), { timeout: 20_000, maxWait: 5_000 });

    if (effects.alreadyCancelled) {
      // QUI-1333 — petición vieja (doble clic u otro equipo): el cliente
      // avisa que no se canceló nada en vez de dar el éxito por hecho.
      return effects.stale
        ? { ...(await this.getOrder(orderId)), item_cancel_stale: true as const }
        : this.getOrder(orderId);
    }
    await this.runOrderItemCancelEffectsAfterCommit(
      orderId,
      orderItemId,
      order.store_id,
      effects,
    );

    // 5b. Regla única orden↔ítems: quitar la última línea pendiente puede
    //     dejar entregados todos los ítems activos → la orden pasa a
    //     `delivered` (solo desde `processing`, nunca a domicilio).
    await this.syncOrderDeliveryAfterItemChange(orderId, 'advance');
    // D9 (QUI-1192): post-commit signal for the screens that show this account (station attention).
    this.announceItemCancelled({
      store_id: order.store_id,
      order_id: orderId,
      order_item_id: orderItemId,
      ...(effects.partial ? { units_cancelled: effects.partial.quantityCancelled } : {}),
    });

    // 6. Devolver la vista de la orden actualizada (forma `getOrder`,
    //    igual que `deliverOrderItem`).
    const view = await this.getOrder(orderId);
    // QUI-1333 — comandas ya impresas cuya cantidad cambió: el equipo que
    // canceló imprime la comanda de corrección (la impresión es del navegador).
    return effects.correctionDocumentIds?.length
      ? { ...view, kitchen_correction_document_ids: effects.correctionDocumentIds }
      : view;
  }

  /**
   * QUI-1440 — deshacer la entrega en cocina no abre otra vía: un producto que el
   * cliente ya recibió lo cancela quien tiene el permiso, también después de
   * devolver su ticket (`KitchenFireService.revertTicket` deja la constancia).
   * Sin sesión con permisos (procesos internos) no aplica.
   */
  async assertMayCancelReopenedDelivery(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
    orderItemIds: number[],
  ): Promise<void> {
    const context = RequestContextService.getContext();
    if (!context?.permissions || context.is_super_admin) return;
    if (context.permissions.includes(CANCEL_DELIVERED_PERMISSION)) return;
    const reopened = await (client as Prisma.TransactionClient).audit_logs.findFirst({
      where: {
        resource: AuditResource.ORDERS,
        resource_id: orderId,
        action: DELIVERY_REOPENED_ACTION,
        OR: orderItemIds.map((id) => ({
          metadata: { path: ['order_item_ids'], array_contains: [id] },
        })),
      },
      select: { id: true },
    });
    if (reopened) throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_DELIVERED_PERM_001);
  }

  /**
   * QUI-1440 — cancelar la orden completa pide el mismo permiso que cancelar un producto ya
   * entregado cuando le queda alguno, platos de cocina incluidos.
   */
  private async assertMayCancelDeliveredLines(
    client: Prisma.TransactionClient | StorePrismaService,
    order: {
      id: number;
      order_items: ReadonlyArray<Parameters<typeof isLineClosed>[0] & { id: number; delivered_at: Date | null }>;
    },
  ): Promise<void> {
    const context = RequestContextService.getContext();
    if (!context?.permissions || context.is_super_admin) return;
    if (context.permissions.includes(CANCEL_DELIVERED_PERMISSION)) return;
    const active = (order.order_items ?? []).filter((line) => !isLineClosed(line));
    if (active.length === 0) return;
    if (active.some((line) => line.delivered_at)) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_DELIVERED_PERM_001);
    }
    await this.assertMayCancelReopenedDelivery(client, order.id, active.map((line) => line.id));
  }

  /**
   * QUI-1333 — decide si la cancelación es parcial. `null` = línea entera
   * (sin `quantity` o `quantity` ≥ cantidad: el flujo de siempre); número =
   * unidades a cancelar; `'stale'` = la línea ya no tiene la cantidad que vio
   * el cliente (doble clic): no se cancela nada. Una parcial sin
   * `expected_quantity` se rechaza: sin ella un reintento cancelaría de más.
   */
  private resolvePartialCancelUnits(
    lineQuantity: number,
    quantity: number | undefined,
    expectedQuantity: number | undefined,
  ): number | null | 'stale' {
    if (quantity == null) return null;
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_QTY_001,
        'La cantidad a cancelar debe ser un número entero mayor que cero',
      );
    }
    if (expectedQuantity != null && expectedQuantity !== lineQuantity) return 'stale';
    if (quantity >= lineQuantity) return null;
    if (expectedQuantity == null) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_QTY_001,
        'Para cancelar solo una parte de las unidades indica la cantidad actual del ítem (expected_quantity)',
      );
    }
    return quantity;
  }

  /**
   * QUI-1210 — a line of a credit sale with an abono does not leave the order
   * (`isCreditSaleWithAbono`). Call it with the `tx` that holds the order lock
   * (every abono takes it), so an abono registered since the pre-read blocks
   * too. Public: the kitchen checks it before writing its ticket.
   */
  async assertNoCreditAbono(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
    storeId: number,
    /** QUI-1259 — the order editors reject with their own message. */
    error: (typeof ErrorCodes)[keyof typeof ErrorCodes] = ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001,
  ): Promise<void> {
    const fresh = await client.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { payment_form: true, total_paid: true, payments: { select: { state: true } } },
    });
    if (fresh && isCreditSaleWithAbono(fresh)) {
      throw new VendixHttpException(error);
    }
  }

  /**
   * QUI-1210 S3.3 — after the line left the order (totals recalculated in the
   * same tx), what was paid net of completed refunds must still fit in the new
   * total: the deposit stays applied and no money has to go back. Otherwise
   * the whole cancel rolls back and the refund is the way out.
   */
  private async assertNotOverpaidAfterItemCancelInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    /** QUI-1333 — se cancelaron solo unidades: el mensaje habla de ellas. */
    partial = false,
  ): Promise<void> {
    const fresh = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        grand_total: true,
        payments: { select: { state: true, amount: true, withheld_amount: true } },
        refunds: { select: { state: true, amount: true } },
      },
    });
    if (fresh && orderOverpaidAfterRemoving(fresh as any, 0)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_PAID_001,
        partial
          ? 'Lo pagado supera el total que quedaría sin estas unidades: reembólsalas desde el detalle de la orden (si la orden tiene saldo pendiente, cóbralo primero).'
          : 'Lo pagado supera el total que quedaría sin este ítem: reembólsalo desde el detalle de la orden (si la orden tiene saldo pendiente, cóbralo primero).',
        { reason: 'overpaid_after_cancel' },
      );
    }
  }

  /**
   * QUI-1488 — lo que la mesa ya espera del banco debe seguir cabiendo en la cuenta:
   * si baja de ahí, una transferencia que sí llegó no se podría verificar.
   */
  async assertAwaitedTransfersStillFitInTx(tx: Prisma.TransactionClient, orderId: number): Promise<void> {
    const fresh = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        grand_total: true,
        payments: {
          select: {
            state: true, amount: true, withheld_amount: true, gateway_response: true, receipt_uploaded_at: true,
          },
        },
        refunds: { select: { state: true, amount: true } },
      },
    });
    const awaited = awaitingBankAmount((fresh?.payments ?? []).filter(isAwaitedTablePayment));
    if (!fresh || !(awaited > 0) || !orderOverpaidAfterRemoving(fresh as any, awaited)) return;
    throw new VendixHttpException(
      ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001,
      'Esta cuenta espera una transferencia que no cabría en el nuevo total. Verifícala o recházala en Pagos antes de quitar el producto.',
    );
  }

  /**
   * Núcleo transaccional de la cancelación de una línea (soft cancel):
   * cancela/actualiza la comanda KDS conservando histórico, dispone los
   * insumos de platos preparados, revierte consumo previo al disparo,
   * libera la reserva de la línea, marca `cancelled_at`, registra historial
   * y (salvo `skipTotalsRecalc`) recalcula los totales de la orden.
   *
   * IMPORTANTE: NO llama `assertUnsplitOrderAfterLock` ni valida
   * pago/estado terminal; quien posee la tx debe invocar antes
   * `assertOrderItemsCancellableInTx`. Si se omite `classification`, la
   * clasificación se relee con `tx`. Lanza `VendixHttpException` si la línea
   * está bloqueada. Con `skipTotalsRecalc` el caller recalcula una sola vez
   * al final (`recalcOrderTotalsFromActiveLinesInTx`). Los efectos
   * post-commit se ejecutan con `runOrderItemCancelEffectsAfterCommit`.
   */
  public async cancelOrderItemInTx(
    tx: Prisma.TransactionClient,
    params: {
      order: any;
      orderItemId: number;
      reason: string;
      cancellationType?: OrderItemCancellationType;
      skipTotalsRecalc?: boolean;
      /** The caller already released this line's reservation in the same tx
       * (a second release would take a sibling line's reservation). */
      reservationReleased?: boolean;
      /** The caller (a refund) already restocked or wrote off this line in the same tx. */
      stockHandled?: boolean;
      classification?: OrderItemCancelClassification;
    },
  ): Promise<OrderItemCancelEffects> {
    const { order, orderItemId, reason, cancellationType, skipTotalsRecalc } = params;
    const orderId: number = order.id;
    const classification =
      params.classification ??
      (await this.classifyOrderItemCancellation(tx, order, orderItemId, cancellationType));
    const effects: OrderItemCancelEffects = {
      orderId,
      orderItemId,
      storeId: order.store_id,
      organizationId: 0,
      alreadyCancelled: false,
      resolvedType: classification.resolvedType,
      wasFired: classification.wasFired,
      cancelledTicketId: null,
      updatedTicketId: null,
      preparedDisposition: null,
      preparedLeaves: [],
      preparedStockAfterCommit: [],
    };
    if (classification.alreadyCancelled) {
      return { ...effects, alreadyCancelled: true };
    }
    const preparedOrganizationId = this.assertClassificationCancellable(
      classification,
      order,
      reason,
    );
    effects.organizationId = preparedOrganizationId;
    const kds = this.kitchenFireService;
    if (!kds) {
      throw new InternalServerErrorException(
        'KitchenFireService no disponible en OrderFlowService (revisar imports de OrderFlowModule)',
      );
    }
    const resolvedType = classification.resolvedType as OrderItemCancellationType;
    effects.resolvedType = resolvedType;
    const {
      wasFired,
      preparedFired,
      isPendingTicket,
      ticketId,
      latestKitchenItem: activeKti,
    } = classification;
    let orderItem = classification.orderItem;

    if (params.classification) {
      // La clasificación se leyó antes del candado: mientras tanto otra persona
      // pudo cancelar la línea o entregarla (y sacarla del inventario).
      const freshItem = await tx.order_items.findFirst({
        where: { id: orderItemId, order_id: orderId },
        select: {
          cancelled_at: true,
          delivered_at: true,
          inventory_committed: true,
          addons_consumed_at: true,
        },
      });
      if (freshItem?.cancelled_at) {
        return { ...effects, alreadyCancelled: true };
      }
      if (freshItem?.delivered_at) {
        throw new VendixHttpException(
          ErrorCodes.ITEM_ALREADY_DELIVERED,
          `No se puede cancelar el ítem #${orderItemId}: ya fue entregado`,
        );
      }
      if (freshItem) {
        orderItem = {
          ...orderItem,
          inventory_committed: freshItem.inventory_committed,
          addons_consumed_at: freshItem.addons_consumed_at,
        };
      }
    }
    // Cancelar el ticket KDS SOLO si está en `pending`.
    if (isPendingTicket && ticketId != null) {
      // TOCTOU guard: el cocinero puede haber avanzado el ticket entre la
      // lectura y este tx. Releer y revalidar dentro del tx.
      const freshTicket = await tx.kitchen_tickets.findFirst({
        where: { id: ticketId },
        select: { status: true },
      });
      if (freshTicket && freshTicket.status === 'pending') {
        const result = await kds.cancelTicketItemInTx(tx, ticketId, orderItemId);
        if (result === 'cancelled') effects.cancelledTicketId = ticketId;
        else effects.updatedTicketId = ticketId;
      } else {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          'El ticket cambió de estado en cocina. Actualiza la orden y vuelve a elegir qué hacer con los insumos.',
        );
      }
      // Si el ticket ya no está pending al iniciar el tx, no lo
      // cancelamos pero la cancelación del ítem sigue adelante
      // (registrada como merma).
    }

    if (preparedFired && !isPendingTicket && ticketId != null &&
        (activeKti?.status === 'in_preparation' || activeKti?.status === 'ready')) {
      const result = await kds.cancelTicketItemInTx(tx, ticketId, orderItemId, activeKti.status);
      if (result === 'cancelled') effects.cancelledTicketId = ticketId;
      else effects.updatedTicketId = ticketId;
    }

    // Sincronía cancelado orden↔cocina: cualquier fila viva restante
    // (línea no `prepared`, ticket `delivered`, estado avanzado sin
    // disposición) queda `cancelled` en la misma tx.
    const kdsSync = await this.cancelLatestKitchenItemInTx(tx, orderId, orderItemId);
    if (kdsSync) {
      if (kdsSync.result === 'cancelled') effects.cancelledTicketId ??= kdsSync.ticketId;
      else effects.updatedTicketId ??= kdsSync.ticketId;
    }

    // Reversión de stock SOLO en before_fire (no fired). En
    // after_fire_waste NO se revierte — queda como merma.
    if (preparedFired) {
      effects.preparedDisposition = resolvedType === 'after_fire_reused' ? 'reuse' : 'waste';
      effects.preparedLeaves = await this.disposeConsumedPreparedLeaves(
        tx, orderId, orderItemId, preparedOrganizationId,
        effects.preparedDisposition, reason.trim(), effects.preparedStockAfterCommit, ticketId,
      );
      await this.auditPreparedDispositionInTx(
        tx, orderId, orderItemId, preparedOrganizationId,
        order.store_id, reason.trim(), effects.preparedDisposition, effects.preparedLeaves, ticketId,
      );
    } else if (resolvedType === 'before_fire' && wasFired) {
      // Esto no debería ocurrir (si `wasFired` es true, resolvedType
      // sería `after_fire_waste`), pero se defiende igual por si el
      // caller envía un type explícito inconsistente.
      const consumptionTxns = await tx.inventory_transactions.findMany({
        where: {
          order_item_id: orderItemId,
          quantity_change: { lt: 0 },
        },
        select: {
          product_id: true,
          product_variant_id: true,
          quantity_change: true,
        },
      });
      for (const ct of consumptionTxns) {
        const locationId =
          await this.stockLevelManager.getDefaultLocationForProduct(
            ct.product_id,
            ct.product_variant_id ?? undefined,
            tx,
          );
        await this.stockLevelManager.updateStock(
          {
            product_id: ct.product_id,
            variant_id: ct.product_variant_id ?? undefined,
            location_id: locationId,
            quantity_change: Math.abs(ct.quantity_change),
            movement_type: 'return',
            reason: 'Reversa cancelación ítem orden — antes de disparar',
            source_module: 'order_item_cancellation',
            // NO order_item_id: la reversa no debe crear un hijo que
            // apunte al order_item cancelado (FK onDelete: Restrict).
            create_movement: true,
            validate_availability: false,
          },
          tx,
        );
      }
    }

    // docs/plans/no-overselling-stock-guard-plan.md step 7 — an
    // undelivered, never-committed line's active stock reservation must
    // be released back to sellable, or the cancelled line keeps holding
    // stock hostage forever. Safe no-op when there is nothing to release:
    // untracked products, kitchen dishes excluded from Step 3/4's own
    // reservation (their reservation never existed — ingredients are
    // handled above via `disposeConsumedPreparedLeaves`), and lines whose
    // stock was already consumed/released by the branches above.
    const releaseQty = orderItem.stock_units_consumed ?? orderItem.quantity;
    if (!params.stockHandled && resolvedType !== 'after_fire_waste') {
      const { exits } = await this.returnReopenedLineStockInTx(tx, {
        orderId,
        line: orderItem,
        units: orderItem.quantity,
        stockUnits: releaseQty,
        reason: reason.trim(),
        afterCommit: effects.preparedStockAfterCommit,
      });
      if (exits.length > 0) {
        effects.preparedStockAfterCommit.push(() =>
          this.announceRestockedCost(order, orderItemId, exits),
        );
      }
    }
    // Lo que ya salió gastó su reserva: la que quede activa es de otra línea.
    if (
      !params.reservationReleased &&
      orderItem.product_id != null &&
      releaseQty > 0 &&
      !orderItem.inventory_committed &&
      !orderItem.inventory_consumed_at_fire
    ) {
      await this.stockLevelManager.releaseReservationQuantity(
        'order',
        orderId,
        orderItem.product_id,
        orderItem.product_variant_id ?? undefined,
        releaseQty,
        'cancelled',
        tx,
      );
    }
    if (
      orderItem.products?.is_combo === true &&
      orderItem.product_id != null &&
      !orderItem.inventory_committed
    ) {
      await this.releaseComboLineReservationsInTx(tx, {
        storeId: order.store_id,
        orderId,
        orderItemId,
        comboProductId: orderItem.product_id,
        unitsBefore: releaseQty,
        unitsAfter: 0,
      });
    }

    // Soft cancel: el ítem queda VISIBLE marcado como cancelado, pero
    // EXCLUIDO de los totales. Motivo + tipo contable persistidos para
    // auditoría y para que el KDS / detalle de orden los muestre.
    await tx.order_items.update({
      where: { id: orderItemId },
      data: {
        cancelled_at: new Date(),
        cancellation_reason: reason.trim(),
        cancellation_type: resolvedType,
        updated_at: new Date(),
      },
    });

    await this.orderHistoryService?.record(tx, {
      orderId,
      storeId: order.store_id,
      organizationId: order.stores?.organization_id,
      type: 'item_cancelled',
      orderItemId,
      payload: {
        reason: reason.trim(),
        cancellation_type: resolvedType,
        ...(skipTotalsRecalc ? {} : creditDebtMark(order)),
        ...kitchenReadyMark(activeKti?.status),
      },
    });

    // Recálculo excluyendo cancelados (`cancelled_at IS NULL`).
    //
    // F-082 (blocker, C.8): antes sumaba `tax_amount_item` SIN
    // multiplicador — ese campo no tiene una sola unidad (F-003: unos
    // escritores lo mandan por unidad, otros por línea), así que sumarlo
    // crudo subestima el impuesto bajo una convención y lo deja correcto
    // sólo por casualidad bajo la otra. `order_item_taxes.tax_amount` SÍ es
    // fiable: cada fila ya es el total de impuesto de esa línea tal como
    // se persistió al crear/cobrar la orden (`checkout.service.ts:1653`,
    // el carril POS), así que sumarla no requiere adivinar unidad.
    if (!skipTotalsRecalc) {
      const reduced = await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
        orderItemIds: [orderItemId],
      });
      if (reduced) effects.creditReduced = order;
    }
    if (
      (!activeKti || activeKti.is_delivery_only) &&
      storeIsRestaurant(order.stores?.industries)
    ) {
      effects.maybeOnPaper = true;
    }
    return effects;
  }

  /**
   * QUI-1458 — una línea sin entregar puede haber salido ya del inventario: su
   * «Listo» la entregó y alguien lo deshizo (`delivered_at` vuelve a null, pero
   * `inventory_committed` queda para no descontarla otra vez). Al cancelarla
   * vuelve lo que salió, bajo el candado de la orden y con la misma regla que
   * `cancelDeliveredOrderItem`. Solo si la sacó una entrega de esta orden: lo
   * que salió en una remisión lo devuelve la remisión.
   *
   * Llamar ANTES de cambiar la cantidad de la línea. QUI-1419: vuelve al costo
   * con el que salió. `pendingCost` es el que la venta todavía no asentó y deja
   * de ser suyo; `exits`, el ya asentado, que Contabilidad regresa.
   */
  private async returnReopenedLineStockInTx(
    tx: Prisma.TransactionClient,
    p: {
      orderId: number;
      line: Pick<
        OrderItemCancelRow,
        | 'id'
        | 'product_id'
        | 'product_variant_id'
        | 'product_name'
        | 'quantity'
        | 'stock_units_consumed'
        | 'inventory_committed'
        | 'inventory_consumed_at_fire'
        | 'addons_consumed_at'
        | 'fulfillment_destination'
        | 'products'
      >;
      /** Unidades vendidas que se cancelan y las de inventario que les corresponden. */
      units: number;
      stockUnits: number;
      reason: string;
      afterCommit: Array<() => void>;
    },
  ): Promise<{ pendingCost: number; exits: CostExit[]; restocked: boolean }> {
    const { orderId, line, units, stockUnits, reason, afterCommit } = p;
    const exits: CostExit[] = [];
    const nothing = { pendingCost: 0, exits, restocked: false };
    if (line.inventory_consumed_at_fire) return nothing;
    const productLeft = line.inventory_committed === true && line.product_id != null && stockUnits > 0;
    const addonsLeft = line.fulfillment_destination === 'stock' && line.addons_consumed_at != null;
    if (!productLeft && !addonsLeft) return nothing;
    const deliveries = await tx.order_events.findMany({
      where: {
        order_id: orderId,
        order_item_id: line.id,
        event_type: { in: [...DELIVERED_STOCK_COST_EVENTS] },
      },
      select: { event_type: true, payload: true },
    });
    if (!deliveries.some((event) => event.event_type === 'item_delivered')) return nothing;

    if (productLeft) await assertComboRestockSupported(tx, line);
    const parts = await returnedParts(tx, { ...line, order_id: orderId }, units);
    if (productLeft) {
      const locationId = await this.stockLevelManager.getDefaultLocationForProduct(
        line.product_id!,
        line.product_variant_id ?? undefined,
        tx,
      );
      const { costs } = await restockAtSoldCost(tx, this.stockLevelManager, parts, {
        product_id: line.product_id!,
        variant_id: line.product_variant_id ?? undefined,
        location_id: locationId,
        quantity_change: stockUnits,
        reason: `Cancelación de un producto cuya entrega se deshizo (${reason})`,
        source_module: 'order_item_cancellation',
        // NO order_item_id: ver `cancelDeliveredOrderItem` (FK Restrict).
        create_movement: true,
        validate_availability: false,
        // Vendido en negativo: se repone sobre el saldo real, sin inventar stock.
        allow_negative: true,
        afterCommit,
      });
      addReturnedCosts(exits, parts.map((part) => part.exit), costs);
    }
    if (addonsLeft) {
      await restockStockLineAddons(tx, this.stockLevelManager, {
        order_item_id: line.id,
        units,
        reason: `cancelación: ${reason}`,
        source_module: 'order_item_cancellation',
        user_id: RequestContextService.getUserId() ?? null,
        returned: { parts, exits },
        afterCommit,
      });
    }
    const pendingCost =
      exits.length === 0 && units > 0 && line.quantity > 0
        ? roundMoney2((deliveredStockCostOf(deliveries) * units) / line.quantity)
        : 0;
    return { pendingCost, exits, restocked: true };
  }

  /** QUI-1333 — efectos vacíos: nada se escribió (idempotencia). */
  private noopCancelEffects(
    orderId: number,
    orderItemId: number,
    storeId: number,
  ): OrderItemCancelEffects {
    return {
      orderId,
      orderItemId,
      storeId,
      organizationId: 0,
      alreadyCancelled: true,
      resolvedType: null,
      wasFired: false,
      cancelledTicketId: null,
      updatedTicketId: null,
      preparedDisposition: null,
      preparedLeaves: [],
      preparedStockAfterCommit: [],
      stale: true,
    };
  }

  /**
   * QUI-1333 — bajo el lock de la orden: ¿la línea viva ya no tiene la
   * cantidad que vio el cliente? (doble clic, otro equipo). Sin
   * `expectedQuantity` no hay nada que comparar.
   */
  private async lineQuantityChangedInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
    expectedQuantity: number | undefined,
  ): Promise<boolean> {
    if (expectedQuantity == null) return false;
    const line = await tx.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: { quantity: true, cancelled_at: true },
    });
    return line != null && line.cancelled_at == null && line.quantity !== expectedQuantity;
  }

  /**
   * QUI-1333 — núcleo transaccional de la cancelación PARCIAL (N de Q
   * unidades). La línea se reduce en sitio y conserva su id; las reglas son
   * las de `cancelOrderItemInTx` aplicadas solo a las unidades canceladas:
   *  - guardas: las mismas (`classifyOrderItemCancellation` +
   *    `assertClassificationCancellable`: entregado, motivo, reuso/merma);
   *  - cocina: la fila viva baja `quantity` y suma `cancelled_quantity`
   *    (el KDS muestra «−N canceladas»); SSE `ticket.updated` post-commit;
   *  - stock: sin consumo → se libera la reserva de las unidades canceladas;
   *    plato preparado disparado → reuso/merma de la parte proporcional de lo
   *    consumido por su ticket (audit `PARTIAL_DISPOSITION_ACTION`);
   *  - dinero: importes de línea repartidos (`splitLineForPartialCancel`) y
   *    totales de la orden con `recalcOrderTotalsAfterItemCancelInTx`;
   *  - historial: `item_cancelled` con `partial` y las cantidades.
   * Quien posee la tx debe invocar antes `assertOrderItemsCancellableInTx`.
   * Si la línea ya no tiene `expectedQuantity` unidades, no escribe nada.
   */
  public async cancelOrderItemUnitsInTx(
    tx: Prisma.TransactionClient,
    params: {
      order: any;
      orderItemId: number;
      units: number;
      expectedQuantity: number;
      reason: string;
      cancellationType?: OrderItemCancellationType;
    },
  ): Promise<OrderItemCancelEffects> {
    const { order, orderItemId, units, expectedQuantity, cancellationType } = params;
    const orderId: number = order.id;
    const reason = (params.reason ?? '').trim();
    const noop = this.noopCancelEffects(orderId, orderItemId, order.store_id);

    const classification = await this.classifyOrderItemCancellation(
      tx,
      order,
      orderItemId,
      cancellationType,
    );
    if (classification.alreadyCancelled) return noop;
    const line = await tx.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: PARTIAL_CANCEL_LINE_SELECT,
    });
    if (!line || line.quantity !== expectedQuantity) return noop;
    if (!(units >= 1 && units < line.quantity)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_QTY_001,
        `La cantidad a cancelar debe estar entre 1 y ${line.quantity - 1}`,
      );
    }

    const organizationId = this.assertClassificationCancellable(classification, order, reason);
    await this.assertPartialCancelAllowedInTx(tx, orderId, line, {
      preparedFired: classification.preparedFired,
      ticketId: classification.ticketId,
    });
    if (!this.kitchenFireService) {
      throw new InternalServerErrorException(
        'KitchenFireService no disponible en OrderFlowService (revisar imports de OrderFlowModule)',
      );
    }
    const resolvedType = classification.resolvedType as OrderItemCancellationType;
    const effects: OrderItemCancelEffects = {
      ...noop,
      organizationId,
      alreadyCancelled: false,
      resolvedType,
      wasFired: classification.wasFired,
      partial: { quantityBefore: line.quantity, quantityCancelled: units },
    };

    // Cocina: la fila viva sigue viva con menos unidades. Mismo orden de
    // locks que marcar un plato (ticket → ítem) y revalidación del estado
    // (TOCTOU): si cocina avanzó, la decisión de insumos quedó vieja.
    const kti = classification.latestKitchenItem;
    let ticketUnitsCancelled = 0;
    let ticketUnitsBefore = 0;
    if (kti && kti.status !== 'cancelled' && kti.status !== 'delivered') {
      // QUI-892 — un reenvío `remake_dish` deja viva la fila anterior (otro
      // ticket) hasta que la nueva se entrega (`closeSupersededKitchenRows`):
      // el KDS la sigue mostrando, así que también baja su cantidad. Solo
      // estado de cocina: los insumos se disponen sobre el ticket vigente
      // (`classification.ticketId`), como en la cancelación completa.
      const superseded = await tx.kitchen_ticket_items.findMany({
        where: {
          order_item_id: orderItemId,
          id: { lt: kti.id },
          status: { notIn: ['delivered', 'cancelled', 'expired'] },
        },
        select: { id: true, kitchen_ticket_id: true },
      });
      // Locks en orden de id (evita interbloqueos con otra cancelación).
      const lockIds = [
        ...new Set([kti.kitchen_ticket_id, ...superseded.map((r) => r.kitchen_ticket_id)]),
      ].sort((a, b) => a - b);
      for (const ticketId of lockIds) {
        await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${ticketId} FOR UPDATE`;
      }
      const fresh = await tx.kitchen_ticket_items.findFirst({
        where: { id: kti.id },
        select: { status: true, quantity: true },
      });
      if (!fresh || fresh.status !== kti.status) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          'El ticket cambió de estado en cocina. Actualiza la orden y vuelve a elegir qué hacer con los insumos.',
        );
      }
      const keepOnTicket = Math.max(1, fresh.quantity - units);
      ticketUnitsCancelled = fresh.quantity - keepOnTicket;
      ticketUnitsBefore = fresh.quantity;
      await tx.kitchen_ticket_items.update({
        where: { id: kti.id },
        data: {
          quantity: keepOnTicket,
          cancelled_quantity: { increment: ticketUnitsCancelled },
          updated_at: new Date(),
        },
      });
      effects.updatedTicketId = kti.kitchen_ticket_id;
      const supersededTickets = new Set<number>();
      for (const row of superseded) {
        const old = await tx.kitchen_ticket_items.findFirst({
          where: { id: row.id },
          select: { status: true, quantity: true },
        });
        if (!old || ['delivered', 'cancelled', 'expired'].includes(old.status)) continue;
        const keepOld = Math.max(1, old.quantity - units);
        if (keepOld === old.quantity) continue;
        await tx.kitchen_ticket_items.update({
          where: { id: row.id },
          data: {
            quantity: keepOld,
            cancelled_quantity: { increment: old.quantity - keepOld },
            updated_at: new Date(),
          },
        });
        supersededTickets.add(row.kitchen_ticket_id);
      }
      if (supersededTickets.size > 0) {
        effects.supersededUpdatedTicketIds = [...supersededTickets];
      }
    }

    // Insumos de un plato preparado ya disparado: misma regla que la línea
    // entera (pendiente = reuso automático; en preparación/listo = lo elegido),
    // sobre la parte proporcional de lo que consumió su ticket.
    if (classification.preparedFired) {
      effects.preparedDisposition = resolvedType === 'after_fire_reused' ? 'reuse' : 'waste';
      const disposed = await this.disposePartialConsumedPreparedLeavesInTx(tx, {
        orderId,
        orderItemId,
        organizationId,
        storeId: order.store_id,
        ticketId: classification.ticketId!,
        disposition: effects.preparedDisposition,
        reason,
        units,
        unitsBefore: line.quantity,
        afterCommit: effects.preparedStockAfterCommit,
      });
      effects.preparedLeaves = disposed.leaves;
      if (disposed.auditId != null) effects.partialDispositionId = disposed.auditId;
    }

    const { split, cancelledMoney } = this.splitCancelledUnits(line, units);
    // QUI-1458 — unidades que ya habían salido y se reabrieron: vuelven.
    const returned =
      resolvedType === 'after_fire_waste'
        ? null
        : await this.returnReopenedLineStockInTx(tx, {
            orderId,
            line: classification.orderItem,
            units,
            stockUnits: split.releaseStockUnits,
            reason,
            afterCommit: effects.preparedStockAfterCommit,
          });
    // Reserva de stock de las unidades canceladas (misma condición que la
    // línea entera: solo lo que no salió ni se consumió al disparar).
    if (
      line.product_id != null &&
      split.releaseStockUnits > 0 &&
      !line.inventory_committed &&
      !line.inventory_consumed_at_fire
    ) {
      await this.stockLevelManager.releaseReservationQuantity(
        'order',
        orderId,
        line.product_id,
        line.product_variant_id ?? undefined,
        split.releaseStockUnits,
        'cancelled',
        tx,
      );
    }
    if (
      classification.orderItem.products?.is_combo === true &&
      line.product_id != null &&
      !line.inventory_committed
    ) {
      await this.releaseComboLineReservationsInTx(tx, {
        storeId: order.store_id,
        orderId,
        orderItemId,
        comboProductId: line.product_id,
        unitsBefore: line.stock_units_consumed ?? line.quantity,
        unitsAfter: split.newStockUnits ?? split.keepUnits,
      });
    }

    // QUI-1507 — lo que ya salió en papel, antes de bajar la cantidad.
    // Una fila «Por entregar» del KDS no dice nada del papel (QUI-1518).
    const notADish = !kti || kti.is_delivery_only === true;
    const paper = notADish ? await loadKitchenPaper(tx, order.store_id, orderId) : null;
    await this.writeReducedLineInTx(tx, orderItemId, split);

    const event = await this.orderHistoryService?.record(tx, {
      orderId,
      storeId: order.store_id,
      organizationId: order.stores?.organization_id,
      type: 'item_cancelled',
      orderItemId,
      payload: {
        reason,
        cancellation_type: resolvedType,
        partial: true,
        product_name: classification.orderItem.product_name,
        quantity_before: line.quantity,
        quantity_cancelled: units,
        quantity_after: split.keepUnits,
        ...cancelledMoney,
        // Resta del costo guardado al entregar: el cierre asienta solo lo que queda.
        ...(returned && returned.pendingCost > 0
          ? { [DELIVERED_STOCK_COST_KEY]: -returned.pendingCost }
          : {}),
        // Volvieron al inventario: la siguiente cancelación por partes las descuenta.
        ...(returned?.restocked ? { restocked_after_undo: true } : {}),
        ...creditDebtMark(order),
        ...kitchenReadyMark(kti?.status),
      },
    });
    if (returned && returned.exits.length > 0) {
      effects.preparedStockAfterCommit.push(() =>
        this.announceRestockedCost(order, orderItemId, returned.exits, event?.id ?? null),
      );
    }

    const reduced = await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
      orderItemIds: [orderItemId],
      partialTax: cancelledMoney.tax_cancelled,
    });
    if (reduced) effects.creditReduced = order;

    // Comanda de corrección: cocina física (siempre en papel) o híbrida cuyo
    // ticket ya salió impreso, solo o a mano. Virtual solo ve el SSE. Una fila
    // «Por entregar» (`is_delivery_only`) no es un plato de cocina: solo se corrige
    // si salió en una hoja por el ajuste del papel.
    if (effects.updatedTicketId != null && !notADish) {
      const mode = await resolveKitchenMode(tx, order.store_id);
      let printed = mode === 'physical';
      if (mode === 'hybrid') {
        const ticket = await tx.kitchen_tickets.findFirst({
          where: { id: effects.updatedTicketId },
          select: { auto_printed_at: true, manual_printed_at: true },
        });
        printed = ticket?.auto_printed_at != null || ticket?.manual_printed_at != null;
      }
      // Solo el plato afectado y lo cancelado ahora, con «antes/quedan»
      // fijados al cancelar (no al imprimir): la hoja no se corre si entra
      // otra cancelación antes de imprimir.
      if (printed && kti && ticketUnitsCancelled > 0) {
        const documentId = kitchenCorrectionDocumentId(
          effects.updatedTicketId,
          kti.id,
          ticketUnitsCancelled,
          ticketUnitsBefore,
        );
        // QUI-1484 — si la comanda la sacó el servidor, la corrección sale por
        // la misma impresora; si no, la imprime el equipo que canceló.
        const central = await queueCorrectionInTx(tx, {
          store_id: order.store_id,
          order_id: orderId,
          ticket_id: effects.updatedTicketId,
          document_id: documentId,
          requested_by: RequestContextService.getUserId(),
        });
        if (central) effects.printsCentrally = true;
        else effects.correctionDocumentIds = [documentId];
      }
    } else if (notADish) {
      await this.correctPaperLine(tx, order, paper, orderItemId, split.keepUnits, effects);
    }
    return effects;
  }

  /**
   * QUI-1507 — la línea no se prepara pero ya salió en una
   * hoja. La corrección usa su id en negativo (`kitchen-paper.util.ts`).
   */
  private async correctPaperLine(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number },
    paper: KitchenPaper | null,
    orderItemId: number,
    keep: number,
    effects: Pick<OrderItemCancelEffects, 'correctionDocumentIds' | 'printsCentrally'>,
  ): Promise<void> {
    const correction = await correctPaperLineInTx(tx, {
      store_id: order.store_id,
      order_id: order.id,
      paper,
      order_item_id: orderItemId,
      keep,
      requested_by: RequestContextService.getUserId(),
    });
    if (!correction) return;
    if (correction.central) effects.printsCentrally = true;
    else effects.correctionDocumentIds = [correction.document_id];
  }

  /**
   * Promociones, cupones y descuentos con dinero dependen de la cantidad y la
   * parcial no los vuelve a cotizar: se bloquea (decisión de Rafael, r3). Un
   * cupón o promoción de $0 no mueve montos y no bloquea: mismo criterio
   * compartido que el frontend (`partial-cancel-discount.ts`).
   */
  private async assertPartialCancelAllowedInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    line: PartialCancelRow,
    kitchen: { preparedFired: boolean; ticketId: number | null },
  ): Promise<void> {
    const order = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        discount_amount: true,
        order_promotions: {
          where: { discount_amount: { gt: 0 } },
          select: { discount_amount: true },
        },
      },
    });
    const blockReason = partialCancelBlockReason(line, { ...kitchen, order });
    if (blockReason) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_001, blockReason);
    }
  }

  /**
   * QUI-1311 — la línea con las unidades que quedan y el dinero que sale (para el
   * reparto al cancelar la orden y para el impuesto de una venta a crédito).
   */
  private splitCancelledUnits(line: PartialCancelRow, units: number) {
    const split = splitLineForPartialCancel(line, units);
    return {
      split,
      cancelledMoney: {
        total_price_cancelled: roundMoney2(Number(line.total_price) - split.newTotalPrice),
        tax_cancelled: roundMoney2(
          resolveOrderLineTaxTotal(line) -
            resolveOrderLineTaxTotal({
              ...line,
              quantity: split.keepUnits,
              tax_amount_item: split.newTaxAmountItem ?? line.tax_amount_item,
              order_item_taxes: split.newTaxRows,
            }),
        ),
      },
    };
  }

  private async writeReducedLineInTx(
    tx: Prisma.TransactionClient,
    orderItemId: number,
    split: PartialCancelSplit,
  ): Promise<void> {
    await tx.order_items.update({
      where: { id: orderItemId },
      data: {
        quantity: split.keepUnits,
        total_price: new Prisma.Decimal(split.newTotalPrice),
        ...(split.newDiscount != null
          ? { discount_amount: new Prisma.Decimal(split.newDiscount) }
          : {}),
        ...(split.newStockUnits != null ? { stock_units_consumed: split.newStockUnits } : {}),
        ...(split.newTaxAmountItem != null
          ? { tax_amount_item: new Prisma.Decimal(split.newTaxAmountItem) }
          : {}),
        updated_at: new Date(),
      },
    });
    for (const row of split.newTaxRows) {
      await tx.order_item_taxes.update({
        where: { id: row.id },
        data: { tax_amount: new Prisma.Decimal(row.tax_amount) },
      });
    }
  }

  /**
   * QUI-1333 — reuso/merma de la parte proporcional (`units / unitsBefore`)
   * de lo que consumió el ticket del plato. `findTicketConsumedLeaves` ya
   * descuenta las disposiciones parciales previas, así que la cancelación de
   * la línea entera (orden, cocina o reembolso) dispone después solo el
   * resto. Deja el audit `PARTIAL_DISPOSITION_ACTION`, que es a la vez el
   * descuento de las lecturas siguientes.
   */
  private async disposePartialConsumedPreparedLeavesInTx(
    tx: Prisma.TransactionClient,
    p: {
      orderId: number;
      orderItemId: number;
      organizationId: number;
      storeId: number;
      ticketId: number;
      disposition: 'reuse' | 'waste';
      reason: string;
      units: number;
      unitsBefore: number;
      afterCommit: Array<() => void>;
      /** QUI-1419 — de qué salidas es lo que vuelve; en `exits` se suma su costo. */
      returned?: { parts: readonly ReturnedPart[]; exits: CostExit[] };
    },
  ): Promise<{ leaves: ConsumedLeafDisposition[]; auditId: number | null }> {
    const consumed = await this.kitchenFireService!.findTicketConsumedLeaves(
      tx,
      p.ticketId,
      p.orderItemId,
    );
    const portion = proportionalPartialLeaves(consumed, p.units, p.unitsBefore);
    if (portion.length === 0) return { leaves: [], auditId: null };
    const leaves: ConsumedLeafDisposition[] = [];
    for (const part of portion) {
      const locationId =
        p.disposition === 'reuse'
          ? await this.stockLevelManager.getDefaultLocationForProduct(
              part.product_id,
              part.product_variant_id ?? undefined,
              tx,
            )
          : null;
      const sold = {
        quantity: part.quantity, unitCost: part.unit_cost, totalCost: part.total_cost,
      };
      const { unitCost, totalCost } = p.returned
        ? await this.addReturnedLeafInTx(tx, p.returned, part, sold)
        : sold;
      if (p.disposition === 'reuse') {
        await this.returnConsumedLeafToStockInTx(tx, {
          productId: part.product_id,
          variantId: part.product_variant_id,
          locationId: locationId!,
          quantity: part.quantity,
          unitCost,
          organizationId: p.organizationId,
          reason: `REUSO-INSUMO: orden #${p.orderId} ítem #${p.orderItemId} (${p.units} de ${p.unitsBefore}, ${p.reason})`,
          afterCommit: p.afterCommit,
        });
      }
      leaves.push({
        product_id: part.product_id,
        product_variant_id: part.product_variant_id,
        location_id: locationId,
        quantity: part.quantity,
        unit_cost: unitCost,
        total_cost: totalCost,
        unknown_cost: part.unknown_cost,
      });
    }
    const requestId = RequestContextService.getRequestId();
    const audit = await tx.audit_logs.create({
      select: { id: true },
      data: {
        user_id: RequestContextService.getUserId() ?? null,
        organization_id: p.organizationId,
        store_id: p.storeId,
        action: PARTIAL_DISPOSITION_ACTION,
        resource: AuditResource.ORDERS,
        resource_id: p.orderId,
        request_id: requestId && requestId.length <= 100 ? requestId : null,
        metadata: {
          order_id: p.orderId,
          order_item_id: p.orderItemId,
          ticket_id: p.ticketId,
          reason: p.reason,
          destination: p.disposition,
          units_cancelled: p.units,
          units_before: p.unitsBefore,
          leaves,
          consumed_cost: leaves.reduce((sum, leaf) => sum + leaf.total_cost, 0),
        } as Prisma.InputJsonValue,
      },
    });
    return { leaves, auditId: audit?.id ?? null };
  }

  /**
   * Efectos posteriores al commit de `cancelOrderItemInTx`: publica stock de
   * insumos, registra la disposición de platos preparados y emite los SSE del
   * KDS. No hace nada si la línea ya estaba cancelada.
   */
  /**
   * QUI-1210 S4 — a refund of an order that is not delivered yet takes the
   * undelivered lines it refunds out of the order, inside the refund's own
   * transaction: the shared cancel core (KDS, reservation release, dish
   * disposition) runs per line and the totals are recalculated once, so the
   * line is never delivered nor committed afterwards. The money side stays in
   * `RefundFlowService.createRefund`. `order` has the `getOrder` shape, read
   * before the transaction. Returns the post-commit effects to run once the
   * refund committed.
   */
  public async cancelRefundedUndeliveredLinesInTx(
    tx: Prisma.TransactionClient,
    order: any,
    lines: ReadonlyArray<{
      orderItemId: number;
      cancellationType?: OrderItemCancellationType;
      /** Money returned for the line (net + tax) by the refund. */
      refundAmount?: number;
      /** The refund already released the line's reservation (write-off). */
      reservationReleased?: boolean;
      /** The refund's own inventory step already moved the line's stock. */
      stockHandled?: boolean;
    }>,
    reason: string,
  ): Promise<() => Promise<void>> {
    const orderId: number = order.id;
    const discountOverride = await this.resolveRefundedLinesDiscountInTx(tx, orderId, lines);
    const done: OrderItemCancelEffects[] = [];
    for (const line of lines) {
      done.push(
        await this.cancelOrderItemInTx(tx, {
          order,
          orderItemId: line.orderItemId,
          reason,
          cancellationType: line.cancellationType,
          skipTotalsRecalc: true,
          reservationReleased: line.reservationReleased,
          stockHandled: line.stockHandled,
        }),
      );
    }
    if (done.some((effects) => !effects.alreadyCancelled)) {
      // QUI-1293 — la propina cobrada no se re-deriva: el reembolso decide
      // aparte cuánta propina devuelve («Devolver propina») y lo deja como
      // residuo en su fila. Re-derivar la porcentual la descontaría dos veces
      // (techo del reembolso siguiente y reporte por mesero).
      await this.recalcOrderTotalsFromActiveLinesInTx(tx, order, orderId, {
        ...(discountOverride != null ? { discountOverride } : {}),
        keepTip: true,
      });
    }
    return async () => {
      const cancelled = done.filter((effects) => !effects.alreadyCancelled);
      for (const effects of cancelled) {
        await this.runOrderItemCancelEffectsAfterCommit(
          orderId,
          effects.orderItemId,
          order.store_id,
          effects,
        );
      }
      if (cancelled.length === 0) return;
      await this.syncOrderDeliveryAfterItemChange(orderId, 'advance');
      for (const effects of cancelled) {
        this.announceItemCancelled({
          store_id: order.store_id,
          order_id: orderId,
          order_item_id: effects.orderItemId,
          ...(effects.partial ? { units_cancelled: effects.partial.quantityCancelled } : {}),
        });
      }
    };
  }

  /**
   * QUI-1210 S4 — the order discount (header, after tax) is spread over the
   * lines, so a refunded line returns its gross minus its share. Keeping the
   * whole header discount after removing the line would leave the new total
   * below what the customer still paid. The share that left with the refund
   * (line gross − money returned) comes off the header discount, so
   * `new grand_total = old grand_total − refunded`. `null` = no change.
   */
  private async resolveRefundedLinesDiscountInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    lines: ReadonlyArray<{ orderItemId: number; refundAmount?: number }>,
  ): Promise<number | null> {
    const withAmount = lines.filter((line) => line.refundAmount != null);
    if (withAmount.length === 0) return null;
    const header = await tx.orders.findFirst({
      where: { id: orderId },
      select: { discount_amount: true },
    });
    const discount = Number(header?.discount_amount ?? 0);
    if (!(discount > 0)) return null;
    const rows = await tx.order_items.findMany({
      where: {
        id: { in: withAmount.map((line) => line.orderItemId) },
        order_id: orderId,
        cancelled_at: null,
      },
      select: {
        id: true,
        total_price: true,
        tax_amount_item: true,
        quantity: true,
        weight: true,
        price_unit_quantity: true,
        order_item_taxes: { select: { tax_amount: true } },
      },
    });
    let share = 0;
    for (const row of rows) {
      const refunded = Number(
        withAmount.find((line) => line.orderItemId === row.id)?.refundAmount ?? 0,
      );
      const gross = Number(row.total_price) + resolveOrderLineTaxTotal(row as any);
      share += Math.max(0, gross - refunded);
    }
    const next = Math.round(Math.max(0, discount - share) * 100) / 100;
    return next === discount ? null : next;
  }

  public async runOrderItemCancelEffectsAfterCommit(
    orderId: number,
    orderItemId: number,
    storeId: number,
    effects: OrderItemCancelEffects,
  ): Promise<void> {
    if (effects.alreadyCancelled) return;
    // QUI-1328 — el total ya cambió: el listado de órdenes y las cuentas de
    // Mesas lo releen, haya o no ticket de cocina de por medio.
    this.eventEmitter?.emit?.(ORDER_ITEMS_CHANGED_EVENT, {
      store_id: storeId,
      order_id: orderId,
    });
    if (effects.creditReduced) {
      this.announceCreditSaleReduced(effects.creditReduced);
    }
    const kds = this.kitchenFireService;
    for (const publish of effects.preparedStockAfterCommit) publish();
    if (effects.preparedDisposition) {
      await this.postPreparedDispositionAfterCommit(
        orderId, orderItemId, effects.organizationId, storeId,
        effects.preparedDisposition, effects.preparedLeaves,
        effects.partialDispositionId,
      );
    }

    // Post-commit: emitir `ticket.cancelled` SOLO si cancelamos un ticket
    // que efectivamente estaba en `pending`.
    if (effects.cancelledTicketId != null) {
      try {
        await kds?.emitTicketCancelledEvent(effects.cancelledTicketId);
      } catch (err) {
        this.logger.warn(
          `Failed to emit ticket.cancelled for ticket #${effects.cancelledTicketId}: ${
            (err as Error).message
          }`,
        );
      }
    }
    if (effects.updatedTicketId != null) {
      await kds?.emitTicketUpdatedEvent(effects.updatedTicketId);
    }
    if (effects.printsCentrally) {
      requestKitchenPrint(this.eventEmitter, { store_id: storeId, order_id: orderId });
    }
    if (effects.maybeOnPaper) {
      requestKitchenPrint(this.eventEmitter, {
        store_id: storeId,
        order_id: orderId,
        cancelled_on_paper: true,
      });
    }
    for (const ticketId of effects.supersededUpdatedTicketIds ?? []) {
      if (ticketId !== effects.updatedTicketId) await kds?.emitTicketUpdatedEvent(ticketId);
    }

    // QUI-995: the cancelled line shrinks the sale; the linked production order
    // (still a draft) follows its new quantity. Shared by every caller of this
    // seam (controller and table sessions), post-commit and never blocking.
    await requestProductionSaleSync(this.eventEmitter as any, this.logger, {
      order_id: orderId,
      store_id: storeId,
    });

    this.logger.log(
      `Order item cancelled: order=${orderId} item=${orderItemId} type=${effects.resolvedType} fired=${effects.wasFired} ticketCancelled=${effects.cancelledTicketId != null}`,
    );
  }

  /**
   * Recálculo de totales de la orden EXCLUYENDO ítems cancelados
   * (`cancelled_at IS NULL`). Compartido por `cancelOrderItem`,
   * `cancelDeliveredOrderItem` y `cancelItemsFromKitchenInTx`.
   *
   * F-082: suma `order_item_taxes.tax_amount` (fiable por línea), conserva
   * envío/propina/descuento y aplica clamp a 0. D.4 (F-001): la propina
   * porcentual se re-deriva sobre la base viva; la fija se respeta.
   *
   * `cancelled`: líneas que acaban de salir; con `partialTax`, solo unas unidades.
   * `true` = venta a crédito cuya deuda bajó y contabilidad debe enterarse.
   */
  private async recalcOrderTotalsAfterItemCancelInTx(
    tx: Prisma.TransactionClient,
    order: any,
    orderId: number,
    cancelled: { orderItemIds: number[]; partialTax?: number; delivered?: boolean },
  ): Promise<boolean> {
    const before =
      order?.payment_form === '2'
        ? await tx.orders.findFirst({
            where: { id: orderId },
            select: {
              grand_total: true,
              tip_amount: true,
              remaining_balance: true,
              total_with_interest: true,
              interest_rate: true,
            },
          })
        : null;
    // QUI-1492 — si salió el producto del premio, el cliente lo recupera.
    const tables = order?.coupon_id ? await this.openTableServiceInTx(tx, order, orderId) : null;
    const reward = order?.coupon_id
      ? await releaseCancelledLoyaltyRewardInTx(tx, {
          order_id: orderId,
          cancelled_item_ids: cancelled.partialTax == null ? cancelled.orderItemIds : [],
          requotes: tables != null,
        })
      : 'none';
    // El premio que se suelta se lleva su descuento: quedan los de los demás productos.
    // Cancelar solo unas unidades no se lleva la parte del descuento de la línea.
    const discountOverride =
      reward === 'released'
        ? await this.discountOfLiveLinesInTx(tx, orderId)
        : await this.discountWithoutCancelledLinesInTx(
            tx, order, orderId, cancelled.partialTax == null ? cancelled.orderItemIds : [],
            cancelled.delivered,
          );
    const after = await this.recalcOrderTotalsFromActiveLinesInTx(
      tx, order, orderId, discountOverride != null ? { discountOverride } : undefined,
    );
    // La mesa abierta recotiza aquí mismo: el premio puede pasar a otro producto igual.
    // Al cancelar lo entregado ya lo hace quien llama, con el sobrante.
    if (tables && reward !== 'none' && !cancelled.delivered) {
      await tables.repriceAccountInTx(tx, orderId);
      await syncOrderBalanceFromPayments(tx, orderId);
      const repriced = await tx.orders.findFirst({
        where: { id: orderId },
        select: { grand_total: true },
      });
      await this.syncPendingCodAmountInTx(
        tx, orderId, order.payments ?? [], Number(repriced?.grand_total ?? 0),
      );
    }
    if (!before) return false;
    return this.lowerCreditDebtInTx(tx, order, orderId, before, after, cancelled);
  }

  /**
   * Venta a crédito: lo que sale del total deja de deberse, en la misma
   * transacción, en la orden, en las cuotas pendientes (desde la última) y en
   * Cartera, con las mismas reglas que la nota crédito de una entrega parcial.
   * No toca cuotas pagadas ni abonos: con un abono la cancelación ya se rechazó.
   * El financiamiento no se recalcula, salvo que la orden quede en cero.
   * Lo que «Modificar» sumó al total sin sumarlo a la deuda sale primero: esa
   * parte nunca se debió, y restarla cobraría de menos por lo que queda.
   *
   * `credit_debt_reduced` deja constancia y es el documento del asiento: con
   * `true` el llamador avisa a contabilidad después del commit. Si la cuenta ya
   * se castigó, ese asiento sacó todo el saldo de la cartera: aquí queda en cero.
   */
  private async lowerCreditDebtInTx(
    tx: Prisma.TransactionClient,
    order: any,
    orderId: number,
    before: {
      grand_total: Prisma.Decimal;
      tip_amount: Prisma.Decimal | null;
      remaining_balance: Prisma.Decimal | null;
      total_with_interest: Prisma.Decimal | null;
      interest_rate: Prisma.Decimal | null;
    },
    after: { grandTotal: number; tip: number },
    cancelled: { orderItemIds: number[]; partialTax?: number },
  ): Promise<boolean> {
    const balanceCents = Math.max(toCents(before.remaining_balance), 0);
    const saleCents = toCents(before.grand_total) - toCents(after.grandTotal);
    if (balanceCents <= 0 || saleCents <= 0) return false;
    const receivable = await tx.accounts_receivable.findFirst({
      where: {
        source_id: orderId,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
      },
      select: { id: true, status: true, original_amount: true },
    });
    const cents =
      toCents(after.grandTotal) <= 0
        ? balanceCents
        : Math.min(
            saleCents - (await this.neverOwedCentsInTx(tx, orderId, before, receivable)),
            balanceCents,
          );
    if (cents <= 0) return false;

    await this.reduceInstallmentsInTx(tx, orderId, cents, { lowerPlan: true });
    await tx.orders.update({
      where: { id: orderId },
      data: {
        remaining_balance: fromCents(balanceCents - cents),
        ...(before.total_with_interest != null
          ? {
              total_with_interest: fromCents(
                Math.max(toCents(before.total_with_interest) - cents, 0),
              ),
            }
          : {}),
        updated_at: new Date(),
      },
    });
    // Sin cuenta por cobrar la venta a crédito todavía no se hizo.
    if (!receivable) return false;
    const next = await tx.order_installments.findFirst({
      where: { order_id: orderId, state: { in: ['pending', 'partial', 'overdue'] } },
      orderBy: { installment_number: 'asc' },
      select: { due_date: true },
    });
    await this.forgiveReceivableInTx(
      tx,
      { id: orderId, store_id: order.store_id },
      cents,
      next?.due_date ?? null,
      'Producto cancelado',
    );

    const lines = await tx.order_items.findMany({
      where: { id: { in: cancelled.orderItemIds }, order_id: orderId },
      select: {
        total_price: true,
        tax_amount_item: true,
        quantity: true,
        weight: true,
        price_unit_quantity: true,
        order_item_taxes: { select: { tax_amount: true, tax_type: true } },
      },
    });
    // Lo que sale de la contabilidad nunca pasa de la venta (el interés tiene su propio asiento).
    const writtenOff = receivable.status === 'written_off';
    const bookedCents = writtenOff ? 0 : Math.min(cents, saleCents);
    const share = (value: number) => Math.round((value * bookedCents) / saleCents);
    const tipCents = Math.min(
      share(Math.max(toCents(before.tip_amount) - toCents(after.tip), 0)),
      bookedCents,
    );
    const lineTaxCents = toCents(
      cancelled.partialTax ??
        lines.reduce((sum, line) => sum + resolveOrderLineTaxTotal(line as any), 0),
    );
    const taxCents = Math.min(share(lineTaxCents), bookedCents - tipCents);
    await this.orderHistoryService?.record(tx, {
      orderId,
      storeId: order.store_id,
      organizationId: order.stores?.organization_id ?? null,
      type: 'credit_debt_reduced',
      amount: fromCents(cents),
      payload: {
        order_item_ids: cancelled.orderItemIds,
        from_remaining_balance: fromCents(balanceCents),
        to_remaining_balance: fromCents(balanceCents - cents),
        sale_amount: fromCents(bookedCents),
        // La orden quedó en cero: de los libros sale todo lo que quede de la venta.
        ...(!writtenOff && toCents(after.grandTotal) <= 0 ? { closes_sale: true } : {}),
        tip_amount: fromCents(tipCents),
        tax_amount: fromCents(taxCents),
        tax_breakdown: scaleBreakdownToTotal(
          buildTaxBreakdown(lines.flatMap((line) => line.order_item_taxes ?? [])),
          fromCents(taxCents),
        ).map(({ tax_type, tax_amount }) => ({ tax_type, tax_amount })),
      },
    });
    return !writtenOff;
  }

  /**
   * Parte del total que nunca entró en la deuda: «Modificar» sube el total y no
   * toca el crédito. Se compara el total con el capital financiado, y no con el
   * saldo, porque una nota crédito o una cuota condonada bajan el saldo sin que
   * el total cambie. Sin cuotas (crédito libre) el capital es lo que se financió
   * al vender, sin su interés, menos lo ya cancelado. Solo se usa sin abonos.
   */
  private async neverOwedCentsInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    before: {
      grand_total: Prisma.Decimal;
      remaining_balance: Prisma.Decimal | null;
      total_with_interest: Prisma.Decimal | null;
      interest_rate: Prisma.Decimal | null;
    },
    receivable: { original_amount: Prisma.Decimal } | null,
  ): Promise<number> {
    const totalCents = toCents(before.grand_total);
    const plan = await tx.order_installments.findMany({
      where: { order_id: orderId },
      select: { capital_amount: true },
    });
    if (plan.length > 0) {
      const capital = plan.reduce((sum, row) => sum + toCents(row.capital_amount), 0);
      return Math.max(totalCents - capital, 0);
    }
    const reductions = await tx.order_events.findMany({
      where: { order_id: orderId, event_type: 'credit_debt_reduced' },
      select: { amount: true },
    });
    const lowered = reductions.reduce((sum, row) => sum + toCents(row.amount), 0);
    const financed = receivable
      ? toCents(receivable.original_amount)
      : toCents(before.remaining_balance) + lowered;
    const rate = before.total_with_interest != null ? Number(before.interest_rate ?? 0) : 0;
    const capital = Math.round(financed / (1 + rate));
    const neverOwed = Math.max(totalCents - (capital - lowered), 0);
    // La orden guarda la tasa con cuatro decimales y al vender se cobró con la completa:
    // una diferencia que cabe en ese redondeo sí se debe (hasta $50 por millón).
    const rateRounding = rate > 0 ? Math.ceil(capital * 0.00005) + 1 : 0;
    return neverOwed <= rateRounding ? 0 : neverOwed;
  }

  /** Después del commit: la contabilidad saca de la venta lo que se canceló. */
  private announceCreditSaleReduced(order: CreditReducedOrder): void {
    this.eventEmitter?.emit?.('credit_sale.reduced', {
      order_id: order.id,
      order_number: order.order_number,
      organization_id: order.stores?.organization_id,
      store_id: order.store_id,
      user_id: RequestContextService.getUserId(),
    });
  }

  /**
   * QUI-1397 — con dinero devuelto como descuento, cada línea guarda su parte en
   * `discount_amount` (`forgiveReturnedMoney`). La línea cancelada se lleva la suya:
   * dejarla en el encabezado cobraría de menos por las que quedan. `null` = sin cambio.
   * QUI-1440 — al cancelar lo entregado sale siempre: el total nuevo decide el sobrante.
   */
  private async discountWithoutCancelledLinesInTx(
    tx: Prisma.TransactionClient,
    order: any,
    orderId: number,
    cancelledItemIds: number[],
    delivered = false,
  ): Promise<number | null> {
    if (cancelledItemIds.length === 0) return null;
    if (!delivered) {
      const refunds = await this.completedRefundsOf(tx, { id: orderId, payments: order?.payments });
      if (!refunds.some((refund) => Number(refund.order_discount_amount ?? 0) > 0)) return null;
    }
    const [header, lines] = await Promise.all([
      tx.orders.findFirst({ where: { id: orderId }, select: { discount_amount: true } }),
      tx.order_items.findMany({
        where: { id: { in: cancelledItemIds }, order_id: orderId },
        select: { discount_amount: true },
      }),
    ]);
    if (delivered && !lines.some((line) => Number(line.discount_amount ?? 0) > 0)) return null;
    const next = lines.reduce(
      (left, line) => left.minus(line.discount_amount ?? 0),
      new Prisma.Decimal(header?.discount_amount ?? 0),
    );
    return Prisma.Decimal.max(0, next).toDecimalPlaces(2).toNumber();
  }

  /** Lo que descuentan los productos que siguen en la orden. */
  private async discountOfLiveLinesInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<number> {
    const { _sum } = await tx.order_items.aggregate({
      where: { order_id: orderId, cancelled_at: null },
      _sum: { discount_amount: true },
    });
    return Number(_sum.discount_amount ?? 0);
  }

  /**
   * Recalcula subtotal/impuesto/total/saldo de la orden desde sus líneas
   * activas (`cancelled_at IS NULL`), conservando envío y propina fija y
   * re-derivando la propina porcentual. Con `opts.discountOverride` usa ese
   * descuento en lugar de `order.discount_amount` y lo persiste en
   * `orders.discount_amount`. Con `opts.keepTip` conserva también la propina
   * porcentual tal como se cobró (cancelación de líneas por reembolso,
   * QUI-1293). Debe ejecutarse dentro de la tx del caller.
   */
  public async recalcOrderTotalsFromActiveLinesInTx(
    tx: Prisma.TransactionClient,
    order: any,
    orderId: number,
    opts?: { discountOverride?: number; keepTip?: boolean },
  ): Promise<{ grandTotal: number; tip: number }> {
    const activeItems = await tx.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null },
      select: {
        total_price: true,
        // Líneas custom del POS (sin `order_item_taxes`): su impuesto vive en
        // `tax_amount_item` × unidades de línea (`resolveOrderLineTaxTotal`).
        tax_amount_item: true,
        quantity: true,
        weight: true,
        price_unit_quantity: true,
        order_item_taxes: { select: { tax_amount: true } },
      },
    });
    const subtotal = activeItems.reduce(
      (acc, it) => acc + Number(it.total_price),
      0,
    );
    // Fórmula canónica: con filas de desglose = Σ filas (idéntico a antes);
    // sin filas, `tax_amount_item` × unidades de línea.
    const tax = activeItems.reduce(
      (acc, it) => acc + resolveOrderLineTaxTotal(it as any),
      0,
    );
    const shippingCost = Number(order?.shipping_cost ?? 0);
    const rederivedTip = opts?.keepTip
      ? null
      : this.rederivePercentageTip(order, subtotal, tax);
    const tipAmount = rederivedTip ?? Number(order?.tip_amount ?? 0);
    const discountAmount =
      opts?.discountOverride != null
        ? Number(opts.discountOverride)
        : Number(order?.discount_amount ?? 0);
    const grandTotal = Math.max(
      0,
      subtotal + tax + shippingCost + tipAmount - discountAmount,
    );
    await tx.orders.update({
      where: { id: orderId },
      data: {
        subtotal_amount: new Prisma.Decimal(subtotal),
        tax_amount: new Prisma.Decimal(tax),
        grand_total: new Prisma.Decimal(grandTotal),
        // El saldo debe seguir el total vivo; un COD pending no es un abono.
        // El saldo de crédito sigue perteneciendo al plan de cuotas.
        ...(order?.payment_form !== '2'
          ? {
              remaining_balance: Prisma.Decimal.max(
                0,
                new Prisma.Decimal(grandTotal)
                  .toDecimalPlaces(2)
                  .minus(
                    getPaidTowardSale({
                      ...order,
                      refunds: await this.completedRefundsOf(tx, { id: orderId, payments: order?.payments }),
                    }),
                  ),
              ).toDecimalPlaces(2),
            }
          : {}),
        ...(rederivedTip != null
          ? { tip_amount: new Prisma.Decimal(rederivedTip) }
          : {}),
        ...(order?.service_session_id != null
          ? { service_version: { increment: 1 } }
          : {}),
        ...(opts?.discountOverride != null
          ? { discount_amount: new Prisma.Decimal(discountAmount) }
          : {}),
        updated_at: new Date(),
      },
    });
    await this.syncPendingCodAmountInTx(tx, orderId, order?.payments ?? [], grandTotal);
    return { grandTotal, tip: tipAmount };
  }

  /**
   * Sincronía cancelado orden↔cocina (regla del dueño): toda cancelación de
   * una línea del lado orden deja su ÚLTIMA fila `kitchen_ticket_items` en
   * `cancelled`, sea cual sea su estado (pending, in_preparation, ready,
   * `expired` y también `delivered`), dentro de la misma tx del llamador.
   * QUI-761 — `expired` cede aquí a propósito: es terminal para el KDS (sus
   * transiciones, el refund y el cierre de filas superadas no lo tocan), pero
   * cancelar la línea u orden lo pasa a `cancelled` como a cualquier fila
   * viva; la disposición reuse/waste la elige el personal (puede haberse
   * cocinado antes del cierre).
   *
   * `KitchenFireService.cancelTicketItemInTx` rechaza `delivered`, así que
   * acá se escribe directo la fila por PK y se recalcula el encabezado con la
   * misma regla: todas las filas `cancelled` → ticket `cancelled`; todas
   * terminales con al menos una `delivered` → ticket `delivered`; en otro
   * caso el ticket no cambia (SSE `updated`). Idempotente: si la fila ya
   * está `cancelled` (p. ej. la rama pending/avanzada ya la canceló) no hace
   * nada. NO toca inventario (la disposición reuse/waste vive en el llamador)
   * ni emite SSE (el llamador emite post-commit).
   */
  private async cancelLatestKitchenItemInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
  ): Promise<{ ticketId: number; result: 'cancelled' | 'updated' } | null> {
    const latest = await tx.kitchen_ticket_items.findFirst({
      where: { order_item_id: orderItemId, kitchen_ticket: { order_id: orderId } },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        status: true,
        kitchen_ticket_id: true,
        kitchen_ticket: { select: { status: true } },
      },
    });
    if (!latest || latest.status === 'cancelled') return null;
    await tx.kitchen_ticket_items.update({
      where: { id: latest.id },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    const rows = await tx.kitchen_ticket_items.findMany({
      where: { kitchen_ticket_id: latest.kitchen_ticket_id },
      select: { status: true },
    });
    const allCancelled = rows.every((r) => r.status === 'cancelled');
    if (allCancelled) {
      await tx.kitchen_tickets.update({
        where: { id: latest.kitchen_ticket_id },
        data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
      });
      return { ticketId: latest.kitchen_ticket_id, result: 'cancelled' };
    }
    const allTerminal = rows.every(
      (r) => r.status === 'cancelled' || r.status === 'delivered',
    );
    if (allTerminal) {
      await tx.kitchen_tickets.update({
        where: { id: latest.kitchen_ticket_id },
        data: {
          status: 'delivered',
          // Si ya estaba entregado, su hora de entrega no se mueve.
          ...(latest.kitchen_ticket?.status !== 'delivered' &&
            kitchenTicketStatusTimes('delivered')),
          updated_at: new Date(),
        },
      });
    }
    return { ticketId: latest.kitchen_ticket_id, result: 'updated' };
  }

  /**
   * Predicado "orden cobrada" para cancelar ítems desde cocina: existe un pago
   * registrado (no cancelado/fallido), la misma regla (`SETTLED_PAYMENT_STATES`)
   * que usa `cancelOrderItem` dentro y fuera de la tx.
   */
  async isOrderPaidForKitchenCancel(
    orderId: number,
    client?: any,
  ): Promise<boolean> {
    const db: any = client ?? this.prisma;
    const settled = await db.payments.findFirst({
      where: {
        order_id: orderId,
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: { id: true },
    });
    return settled != null;
  }

  /**
   * Seam para KitchenFireService (cancelación iniciada en cocina): dentro de
   * la tx del llamador marca las líneas como canceladas del lado orden
   * (`after_fire_reused` si `disposition='reuse'`, `after_fire_waste` si
   * `'waste'`), recalcula totales igual que `cancelOrderItem` y registra el
   * `item_cancelled` con `source: 'kitchen'`. NO toca inventario ni tickets:
   * cocina ya hizo ambas cosas. Lanza el mismo error de `cancelOrderItem` si
   * la orden ya está cobrada o en estado terminal. Devuelve lo que el llamador
   * debe ejecutar después del commit, si hay algo.
   */
  async cancelItemsFromKitchenInTx(
    tx: Prisma.TransactionClient,
    params: {
      orderId: number;
      orderItemIds: number[];
      disposition: 'reuse' | 'waste';
      reason: string;
      ticketId: number;
      wasPending: boolean;
      /** Lines whose dish was already ready when its ticket was cancelled. */
      readyOrderItemIds?: number[];
    },
  ): Promise<(() => void) | void> {
    const { orderId, disposition, ticketId, wasPending } = params;
    const reason = (params.reason ?? '').trim();
    const ids = [...new Set(params.orderItemIds.filter((id) => Number.isInteger(id)))];
    if (ids.length === 0) return;
    if (reason.length < 3) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'Debes proporcionar un motivo de cancelación (mínimo 3 caracteres)',
      );
    }
    const order = await this.getOrder(orderId, tx);
    assertNoActiveFinancialSplit(order);
    if (['finished', 'cancelled', 'refunded'].includes(order.state)) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        `No se puede cancelar un ítem en estado '${order.state}'`,
      );
    }
    if (isCreditSaleWithAbono(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001);
    }
    if (await this.isOrderPaidForKitchenCancel(orderId, tx)) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        'No se puede cancelar un ítem de una orden ya cobrada',
      );
    }
    const cancellationType: 'after_fire_reused' | 'after_fire_waste' =
      disposition === 'reuse' ? 'after_fire_reused' : 'after_fire_waste';
    const active = await tx.order_items.findMany({
      where: { id: { in: ids }, order_id: orderId, cancelled_at: null },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        product_name: true,
        quantity: true,
        stock_units_consumed: true,
        inventory_committed: true,
        inventory_consumed_at_fire: true,
        addons_consumed_at: true,
        fulfillment_destination: true,
        products: { select: { product_type: true, is_combo: true } },
      },
    });
    if (active.length === 0) return;
    await this.assertMayCancelReopenedDelivery(tx, orderId, active.map((item) => item.id));
    // QUI-1458 — cocina ya dispuso los insumos de sus platos; aquí vuelve solo
    // lo que una entrega deshecha había sacado como producto.
    const stockAfterCommit: Array<() => void> = [];
    if (disposition === 'reuse') {
      for (const line of active) {
        const { exits } = await this.returnReopenedLineStockInTx(tx, {
          orderId,
          line,
          units: line.quantity,
          stockUnits: line.stock_units_consumed ?? line.quantity,
          reason,
          afterCommit: stockAfterCommit,
        });
        if (exits.length > 0) {
          stockAfterCommit.push(() => this.announceRestockedCost(order, line.id, exits));
        }
      }
    }
    const now = new Date();
    await tx.order_items.updateMany({
      where: { id: { in: active.map((i) => i.id) }, order_id: orderId },
      data: {
        cancelled_at: now,
        cancellation_reason: reason,
        cancellation_type: cancellationType,
        updated_at: now,
      },
    });
    for (const item of active) {
      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id,
        type: 'item_cancelled',
        orderItemId: item.id,
        payload: {
          reason,
          cancellation_type: cancellationType,
          source: 'kitchen',
          ticket_id: ticketId,
          was_pending: wasPending,
          ...creditDebtMark(order),
          ...kitchenReadyMark(params.readyOrderItemIds?.includes(item.id) ? 'ready' : null),
        },
      });
    }
    const reduced = await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
      orderItemIds: active.map((item) => item.id),
    });
    if ((order.payments ?? []).some(isPendingTablePayment)) {
      await this.assertAwaitedTransfersStillFitInTx(tx, orderId);
    }
    if (reduced || stockAfterCommit.length > 0) {
      return () => {
        for (const publish of stockAfterCommit) publish();
        if (reduced) this.announceCreditSaleReduced(order);
      };
    }
  }

  /**
   * Reversa de entrega a NIVEL DE ÍTEM (1060 paso 2 — único camino para
   * cancelar un ítem ya entregado; el seam `cancelOrderItem` lo rechaza
   * con `ITEM_ALREADY_DELIVERED`).
   *
   * Reglas:
   *   1. GUARDS — espejo del seam: bloquea si la orden está cobrada del todo
   *      (QUI-1440: con saldo por pagar, los abonos no impiden), si es una
   *      venta a crédito con abonos (QUI-1210) o si está en estado terminal
   *      (`finished`/`cancelled`/`refunded`).
   *   2. MOTIVO obligatorio (mín 3) + DESTINO obligatorio (`restock` |
   *      `waste`): el DTO lo exige (400/422 sin ellos); la validación acá
   *      queda como defensa en profundidad para callers directos.
   *   3. IDEMPOTENCIA — ítem ya cancelado devuelve la vista sin reescribir.
   *   4. SOLO ENTREGADOS — sin `delivered_at` no hay entrega que reversar
   *      (409, sin mutar nada).
   *   5. DESTINO — `restock` devuelve las unidades al stock vía
   *      `stockLevelManager.updateStock` (`movement_type='return'`, sin
   *      `order_item_id` por la FK `Restrict`, igual que la reversa del
   *      seam); `waste` no toca stock: la merma queda auditada.
   *   6. SOFT CANCEL + recálculo filtrando `cancelled_at IS NULL` (mismo
   *      patrón F-082 del seam: conserva envío/propina; el descuento de la
   *      línea sale con ella).
   *   7. AUDITORÍA — fila `order_item.cancel_delivered` vía `AuditService`
   *      con usuario, motivo y destino (best-effort post-commit, igual que
   *      `order.promoted_to_created`: nunca revierte la reversa).
   *
   * Scope multi-tenant: `getOrder` (404 si la orden no es de la tienda) +
   * `order_items.findFirst` con `order_id: orderId` (404 sin filtrar nada).
   */
  async cancelDeliveredOrderItem(
    orderId: number,
    orderItemId: number,
    reason: string,
    destination: 'restock' | 'waste',
    opts: CancelDeliveredOptions = {},
  ) {
    // 1. Orden debe existir en la tienda del contexto; no recalcular una
    //    venta cobrada ni una orden terminal antes de abrir la transacción.
    const order = await this.getOrder(orderId);
    assertNoActiveFinancialSplit(order);
    assertNotLodgingFolioOrder(order);

    // Una orden reembolsada/cancelada ya es terminal: su estado debe explicar
    // el rechazo aunque conserve el pago histórico (incluido refunded).
    if (['cancelled', 'refunded'].includes(order.state)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_STATE_001,
        `No se puede cancelar un plato de una orden en estado '${order.state}'.`,
        { state: order.state },
      );
    }
    // Antes que «ya fue cobrada»: un crédito con abono todavía debe saldo. Una
    // orden finalizada conserva su propio rechazo, más abajo.
    if (order.state !== 'finished' && isCreditSaleWithAbono(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_CREDIT_PAID_001);
    }
    // QUI-1440 — un abono, un pago parcial o un anticipo por consumir no impiden
    // cancelar mientras quede saldo; lo ya pagado del todo se reembolsa.
    if (
      order.payments?.some((payment) => SETTLED_PAYMENT_STATES.has(payment.state)) &&
      (order.state === 'finished' ||
        order.grand_total == null ||
        (await this.readOrdinaryCharge(this.prisma, orderId)).charged_in_full)
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_PAID_001,
        'Esta orden ya fue cobrada. Usa Reembolso para devolver un plato.',
      );
    }
    if (order.state === 'finished') {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_STATE_001,
        `No se puede cancelar un plato de una orden en estado '${order.state}'.`,
        { state: order.state },
      );
    }
    await assertOrderNotInvoiceLocked(this.prisma, orderId);

    // 2. El ítem debe pertenecer a ESTA orden (barrera de scope: 404 sin
    //    filtrar nada de otra orden/tenant, igual que el seam).
    const orderItem = await this.prisma.order_items.findFirst({
      where: { id: orderItemId, order_id: orderId },
      select: {
        id: true,
        order_id: true,
        product_id: true,
        product_variant_id: true,
        product_name: true,
        quantity: true,
        stock_units_consumed: true,
        inventory_committed: true,
        delivered_at: true,
        cancelled_at: true,
        inventory_consumed_at_fire: true,
        fulfillment_destination: true,
        addons_consumed_at: true,
        products: { select: { product_type: true, is_combo: true } },
        // H2/H4 — needed to scope the ingredient-refund lookup and stamp
        // ticket_id on the disposition audit (see `disposeConsumedPreparedLeaves`
        // / `auditPreparedDispositionInTx`). Mirrors the select in `cancelOrderItem`.
        kitchen_ticket_items: {
          orderBy: { id: 'desc' },
          select: { kitchen_ticket_id: true, is_delivery_only: true },
        },
      },
    });

    if (!orderItem) {
      throw new NotFoundException(
        `Order item #${orderItemId} not found on order #${orderId}`,
      );
    }

    // QUI-1518 — sin preparación pudo salir en una hoja, vaya o no a la pantalla.
    const notADish = orderItem.kitchen_ticket_items.every((row) => row.is_delivery_only);
    // H2/H4 — most recent kitchen ticket this order item was fired under
    // (kitchen_ticket_items comes desc by id, [0] is the latest).
    const ticketId = orderItem.kitchen_ticket_items[0]?.kitchen_ticket_id ?? null;

    // 3. Idempotencia: la primera reversa es la que ocurrió.
    if (orderItem.cancelled_at) {
      return this.getOrder(orderId);
    }

    // 4. Motivo + destino obligatorios (defensa en profundidad; el DTO ya
    //    los exige).
    if (!reason || reason.trim().length < 3) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'Debes proporcionar un motivo de reversa (mínimo 3 caracteres)',
      );
    }
    if (destination !== 'restock' && destination !== 'waste') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        `Destino de reversa inválido: '${destination}'. Debe ser 'restock' o 'waste'`,
      );
    }

    // 5. Solo entregados: sin `delivered_at` no hay entrega que reversar.
    if (orderItem.delivered_at == null) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        `No se puede reversar la entrega del ítem #${orderItemId}: no está entregado`,
      );
    }

    const partialUnits = this.resolvePartialCancelUnits(
      orderItem.quantity, opts.quantity, opts.expectedQuantity,
    );
    if (partialUnits === 'stale') {
      return { ...(await this.getOrder(orderId)), item_cancel_stale: true as const };
    }

    // QUI-432: a retail combo deducted its components, not its own stock;
    // restocking them is not supported yet (rejected instead of a no-op).
    if (
      destination === 'restock' &&
      orderItem.products?.product_type !== 'prepared' &&
      orderItem.inventory_committed
    ) {
      await assertComboRestockSupported(this.prisma, orderItem);
    }

    const trimmedReason = reason.trim();
    const cancellationType =
      destination === 'restock' ? 'after_fire_reused' : 'after_fire_waste';
    const userId = RequestContextService.getUserId() ?? null;
    // A prepared product is never restocked as the sold dish, even when its
    // historical fire flag/consumption is absent (recipe-less or legacy row).
    const preparedDish = orderItem.products?.product_type === 'prepared';
    const preparedOrganizationId = preparedDish ? Number(order.stores?.organization_id) : 0;
    if (preparedDish && (!Number.isInteger(preparedOrganizationId) || preparedOrganizationId <= 0)) {
      throw new InternalServerErrorException('La organización de la orden no está disponible para la reclasificación');
    }
    let preparedLeaves: ConsumedLeafDisposition[] = [];
    let partialDispositionId: number | null = null;
    let preparedStockAfterCommit: Array<() => void> = [];
    let alreadyCancelledInTx = false;
    let staleInTx = false;
    let creditReduced = false;
    let saleCorrected: BookedSaleCorrectedEvent | 'unknown' | null = null;
    let closesSale = false;
    const restockedExits: CostExit[] = [];
    /** Evento de la cancelación por unidades: la llave del asiento de lo que volvió. */
    let restockEventId: number | null = null;
    let kdsCancelled: { ticketId: number; result: 'cancelled' | 'updated' } | null = null;
    let kdsReducedTickets: number[] = [];
    /** QUI-1507 — hoja de corrección de una bebida que «Entregas automáticas» ya entregó. */
    let paperEffects: Pick<OrderItemCancelEffects, 'correctionDocumentIds' | 'printsCentrally'> = {};

    const cancelLine = () => this.prisma.$transaction(async (tx) => {
      // Con sobrante corre dos veces: la primera se deshace completa.
      preparedStockAfterCommit = [];
      restockedExits.length = 0;
      restockEventId = null;
      closesSale = false;
      paperEffects = {};
      const lockedOrder = await this.assertUnsplitOrderAfterLock(tx, orderId, order.store_id);
      if (['cancelled', 'refunded', 'finished'].includes(lockedOrder.state)) {
        throw new VendixHttpException(
          ErrorCodes.ORD_ITEM_CANCEL_STATE_001,
          `No se puede cancelar un plato de una orden en estado '${lockedOrder.state}'.`,
          { state: lockedOrder.state },
        );
      }
      await this.assertNoCreditAbono(tx, orderId, order.store_id);
      const settledPayment = await tx.payments.findFirst({
        where: {
          order_id: orderId,
          state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
        },
        select: { id: true },
      });
      const charge = settledPayment ? await this.readOrdinaryCharge(tx, orderId) : null;
      if (charge?.charged_in_full) {
        throw new VendixHttpException(
          ErrorCodes.ORD_ITEM_CANCEL_PAID_001,
          'Esta orden ya fue cobrada. Usa Reembolso para devolver un plato.',
        );
      }
      // Otra vez con la orden bloqueada: pudo facturarse mientras se devolvía el sobrante.
      await assertOrderNotInvoiceLocked(tx as unknown as StorePrismaService, orderId);
      // QUI-1402 — lo que ya volvió o está pendiente por reponer no se reversa otra vez.
      const decided = await tx.order_return_decisions?.findFirst({
        where: {
          order_item_id: orderItemId,
          OR: [
            { replacement_status: 'pending' },
            {
              inventory_action: { not: 'no_return' },
              OR: [{ replacement_status: null }, { replacement_status: 'cancelled' }],
            },
          ],
        },
        select: { id: true },
      });
      if (decided) {
        throw new VendixHttpException(
          ErrorCodes.RET_DECISION_CHANGED_001,
          'Este producto ya tiene una devolución registrada. Revísala en el pedido.',
        );
      }
      // Dos personas a la vez: solo la primera cancela.
      const freshItem = await tx.order_items.findFirst({
        where: { id: orderItemId, order_id: orderId },
        select: {
          cancelled_at: true,
          delivered_at: true,
          addons_consumed_at: true,
          ...PARTIAL_CANCEL_LINE_SELECT,
        },
      });
      if (freshItem?.cancelled_at) {
        alreadyCancelledInTx = true;
        return;
      }
      if (freshItem?.delivered_at === null) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
          `No se puede reversar la entrega del ítem #${orderItemId}: no está entregado`,
        );
      }
      // Cantidades e inventario salen de la línea bloqueada: otra persona pudo cancelar
      // unidades después de la primera lectura.
      const line = { ...orderItem, ...freshItem };
      if (
        freshItem &&
        opts.expectedQuantity != null &&
        freshItem.quantity !== opts.expectedQuantity
      ) {
        staleInTx = true;
        return;
      }
      // La línea entera volvería completa al inventario, con lo ya reembolsado incluido.
      if (partialUnits == null && (freshItem?.refunded_qty ?? 0) > 0) {
        throw new VendixHttpException(
          ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_001,
          'Ya tiene unidades reembolsadas: gestiona el resto desde Reembolso',
        );
      }
      if (partialUnits != null && !freshItem) {
        throw new VendixHttpException(ErrorCodes.ORD_ITEM_PARTIAL_CANCEL_QTY_001);
      }
      const partial =
        partialUnits != null ? this.splitCancelledUnits(freshItem!, partialUnits) : null;
      if (partial) {
        await this.assertPartialCancelAllowedInTx(tx, orderId, freshItem!, {
          // Sin comanda y sin insumos gastados no hay nada que repartir: se puede.
          preparedFired:
            preparedDish &&
            !!(line.inventory_consumed_at_fire || line.inventory_committed),
          ticketId,
        });
        // La comanda baja igual que en la parcial normal, sin hoja nueva para cocina.
        if (ticketId != null) {
          kdsReducedTickets = await this.reduceDeliveredKitchenRowsInTx(
            tx, orderId, orderItemId, partialUnits!,
          );
        }
      }
      // Remitida en parte: lo que nunca salió de la tienda no vuelve, solo suelta su
      // apartado, también con «waste»: sigue en existencias.
      const cancelledUnits = partialUnits ?? Number(line.quantity);
      const inStoreUnits =
        !preparedDish && line.inventory_committed
          ? ((
              await unitsNeverOut(tx, {
                order_id: orderId,
                lines: [{ id: orderItemId, quantity: line.quantity, returning: cancelledUnits }],
              })
            ).get(orderItemId) ?? 0)
          : 0;
      // Sin la marca (remisión anulada) no hay nada afuera: tampoco vuelve nada.
      const unitsKeptInStore =
        !preparedDish && !line.inventory_committed ? cancelledUnits : inStoreUnits;
      // QUI-1419 — cada unidad vuelve al costo de la salida que la sacó.
      const parts =
        destination === 'restock'
          ? await returnedParts(tx, line, cancelledUnits - inStoreUnits || cancelledUnits)
          : [];
      /** Costo de lo que volvió, sin los platos: esos dejan su propia auditoría. */
      let returnedCost = 0;
      // Destino restock: devolver las unidades al stock. `waste` no toca
      // stock (la merma queda en la auditoría del paso 7).
      if (preparedDish && partial && ticketId != null) {
        const disposed = await this.disposePartialConsumedPreparedLeavesInTx(tx, {
          orderId,
          orderItemId,
          organizationId: preparedOrganizationId,
          storeId: order.store_id,
          ticketId,
          disposition: destination === 'restock' ? 'reuse' : 'waste',
          reason: trimmedReason,
          units: partialUnits!,
          unitsBefore: freshItem!.quantity,
          afterCommit: preparedStockAfterCommit,
          returned: destination === 'restock' ? { parts, exits: restockedExits } : undefined,
        });
        preparedLeaves = disposed.leaves;
        partialDispositionId = disposed.auditId;
      } else if (preparedDish && !partial) {
        preparedLeaves = await this.disposeConsumedPreparedLeaves(
          tx, orderId, orderItemId, preparedOrganizationId,
          destination === 'restock' ? 'reuse' : 'waste', trimmedReason,
          preparedStockAfterCommit, ticketId,
          destination === 'restock' ? { parts, exits: restockedExits } : undefined,
        );
        await this.auditPreparedDispositionInTx(
          tx, orderId, orderItemId, preparedOrganizationId, order.store_id,
          trimmedReason, destination === 'restock' ? 'reuse' : 'waste', preparedLeaves, ticketId,
        );
      } else if (!preparedDish && orderItem.product_id != null) {
        // docs/plans/no-overselling-stock-guard-plan.md step 7 — you only
        // return what you actually took out. Gate on `inventory_committed`
        // (was this line's stock ever really deducted?), not on
        // `delivered_at`/`quantity`: a delivered-but-never-committed line
        // (untracked product, or a legacy order delivered before this plan
        // shipped commit-on-delivery) never removed anything from on_hand —
        // adding stock back would fabricate units that were never taken.
        const unitsBefore = line.stock_units_consumed ?? line.quantity;
        const cancelledStock = partial ? partial.split.releaseStockUnits : unitsBefore;
        const inStoreStock =
          inStoreUnits > 0 ? Math.round((cancelledStock * inStoreUnits) / cancelledUnits) : 0;
        const releaseQty = line.inventory_committed ? inStoreStock : cancelledStock;
        const restockQty = cancelledStock - inStoreStock;
        if (line.inventory_committed) {
          if (destination === 'restock' && restockQty > 0) {
            const locationId =
              await this.stockLevelManager.getDefaultLocationForProduct(
                orderItem.product_id,
                orderItem.product_variant_id ?? undefined,
                tx,
              );
            // QUI-1419 — vuelve al costo con el que salió, con su capa de costo.
            const { cost, costs } = await restockAtSoldCost(
              tx,
              this.stockLevelManager,
              parts,
              {
                product_id: orderItem.product_id,
                variant_id: orderItem.product_variant_id ?? undefined,
                location_id: locationId,
                quantity_change: restockQty,
                reason: `Reversa entrega ítem orden — restock (${trimmedReason})`,
                source_module: 'order_item_cancel_delivered',
                // NO order_item_id: la reversa no debe crear un hijo que
                // apunte al order_item cancelado (FK onDelete: Restrict).
                create_movement: true,
                validate_availability: false,
                afterCommit: preparedStockAfterCommit,
              },
            );
            addReturnedCosts(restockedExits, parts.map((part) => part.exit), costs);
            returnedCost += cost;
          }
          // destination === 'waste': stock was already deducted at commit
          // and stays consumed (merma) — nothing to undo here.
        }
        if (releaseQty > 0) {
          // Never committed — nothing was deducted, only (maybe) reserved.
          // Release that reservation (regardless of destination) instead of
          // either inventing stock or leaving it held forever.
          await this.stockLevelManager.releaseReservationQuantity(
            'order',
            orderId,
            orderItem.product_id,
            orderItem.product_variant_id ?? undefined,
            releaseQty,
            'cancelled',
            tx,
          );
          if (orderItem.products?.is_combo === true) {
            await this.releaseComboLineReservationsInTx(tx, {
              storeId: order.store_id,
              orderId,
              orderItemId,
              comboProductId: orderItem.product_id,
              unitsBefore,
              unitsAfter: unitsBefore - releaseQty,
            });
          }
        }
      }

      // Las adiciones de una línea de mostrador salieron con la venta: si el
      // producto vuelve al inventario, ellas también. Solo si salieron con la
      // venta (línea de mostrador con adiciones ya descontadas).
      if (
        destination === 'restock' &&
        orderItem.fulfillment_destination === 'stock' &&
        line.addons_consumed_at != null
      ) {
        returnedCost += await restockStockLineAddons(tx, this.stockLevelManager, {
          order_item_id: orderItemId,
          units: partialUnits ?? Number(line.quantity),
          reason: `reversa de entrega: ${trimmedReason}`,
          source_module: 'order_item_cancel_delivered',
          user_id: userId,
          returned: { parts, exits: restockedExits },
          afterCommit: preparedStockAfterCommit,
        });
      }

      // Lo que los abonos ya asentaron, antes de que cambie la cuenta.
      const booked =
        charge && order.payment_form !== '2'
          ? await readBookedSale(tx, orderId, charge.live_advance_ids)
          : null;
      // El cupón que la mesa tiene descontado, antes de que la línea salga.
      const coupon = await this.readOpenAccountCouponInTx(tx, order);
      const settle = async () => {
        await this.settleAccountAfterDeliveredCancelInTx(
          tx, order, settledPayment != null, coupon, opts.acceptCouponLoss,
        ).catch(async (error: unknown) => {
          // QUI-1488 — si una transferencia en espera no cabe, se dice antes de devolver el sobrante.
          if (error instanceof CancelLeavesSurplusError) {
            await this.assertAwaitedTransfersStillFitInTx(tx, orderId);
          }
          throw error;
        });
        if ((order.payments ?? []).some(isPendingTablePayment)) {
          await this.assertAwaitedTransfersStillFitInTx(tx, orderId);
        }
      };
      // Pagada completa y sin mesa ni atención abierta: la venta se cierra al confirmar.
      const markSaleToClose = async () => {
        if (!charge) return;
        closesSale = await this.markSaleReadyToCloseInTx(tx, order, {
          from: 'item_cancel', state_before: order.state,
        });
      };

      if (partial) {
        // La línea sigue entregada con lo que el cliente conserva; el historial y
        // los reportes toman las unidades de este evento, como toda parcial.
        const paper =
          notADish && storeIsRestaurant((order as any).stores?.industries)
            ? await loadKitchenPaper(tx, order.store_id, orderId)
            : null;
        await this.writeReducedLineInTx(tx, orderItemId, partial.split);
        // Entregada a mano ya la tiene el cliente: no hay papel que corregir.
        if (paper?.autoDelivery) {
          await this.correctPaperLine(
            tx, { id: orderId, store_id: order.store_id }, paper, orderItemId,
            partial.split.keepUnits, paperEffects,
          );
        }
        // QUI-1458 — lo que la venta aún no asentó deja de ser suyo; lo asentado va en `exits`.
        const pendingCost = roundMoney2(returnedCost - returnedTotal(restockedExits));
        const event = await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          type: 'item_cancelled',
          orderItemId,
          actorUserId: userId,
          payload: {
            reason: trimmedReason,
            destination,
            delivered: true,
            cancellation_type: cancellationType,
            partial: true,
            product_name: orderItem.product_name,
            quantity_before: freshItem!.quantity,
            quantity_cancelled: partialUnits,
            quantity_after: partial.split.keepUnits,
            // Las que seguían en la tienda: el inventario no las cuenta como devueltas.
            ...(unitsKeptInStore > 0 ? { units_never_out: unitsKeptInStore } : {}),
            ...partial.cancelledMoney,
            ...(!preparedDish && pendingCost > 0
              ? { [DELIVERED_STOCK_COST_KEY]: -pendingCost }
              : {}),
            ...creditDebtMark(order),
          },
        });
        restockEventId = event?.id ?? null;
        creditReduced = await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
          orderItemIds: [orderItemId],
          partialTax: partial.cancelledMoney.tax_cancelled,
          delivered: true,
        });
        await settle();
        if (charge) saleCorrected = await this.correctBookedSaleInTx(tx, order, booked, event?.id);
        await markSaleToClose();
        return;
      }

      // Sincronía cancelado orden↔cocina: la fila KDS (incluso `delivered`)
      // queda `cancelled` en la misma tx. La disposición de inventario
      // (restock/waste) ya se resolvió arriba y no se duplica.
      kdsCancelled = await this.cancelLatestKitchenItemInTx(tx, orderId, orderItemId);

      // Soft cancel: el ítem queda VISIBLE marcado como cancelado, pero
      // EXCLUIDO de los totales. Motivo + destino persistidos para
      // auditoría y para que el detalle de orden los muestre.
      await tx.order_items.update({
        where: { id: orderItemId },
        data: {
          cancelled_at: new Date(),
          cancellation_reason: trimmedReason,
          cancellation_type: cancellationType,
          updated_at: new Date(),
        },
      });

      const event = await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id,
        type: 'item_delivery_reverted',
        orderItemId,
        actorUserId: userId,
        payload: { reason: trimmedReason, destination, ...creditDebtMark(order) },
      });

      // Recálculo excluyendo cancelados (`cancelled_at IS NULL`) — mismo
      // patrón F-082 del seam (conserva envío/propina, clamp 0). El descuento
      // guardado en la línea sale con ella.
      creditReduced = await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
        orderItemIds: [orderItemId],
        delivered: true,
      });
      await settle();
      if (charge) saleCorrected = await this.correctBookedSaleInTx(tx, order, booked, event?.id);
      await markSaleToClose();
      // Presupuesto explícito (convención del repo): el default de 5 s vencía
      // en hora pico, cuando la reversa de un plato con receta tarda 7-11 s.
    }, { timeout: 20_000, maxWait: 5_000 });

    let returnedSurplus: ReturnedSurplus | null = null;
    try {
      await cancelLine();
    } catch (error) {
      if (!(error instanceof CancelLeavesSurplusError)) throw error;
      returnedSurplus = await this.returnCancelSurplus(orderId, error, trimmedReason, opts.surplus);
      // El dinero ya salió y el pedido lo volvió a deber: ahora la cancelación cabe.
      await cancelLine().catch((failure: unknown) => {
        this.logger.error(
          `Order #${orderId} item #${orderItemId}: surplus returned but the line was not cancelled: ${(failure as Error).message}`,
        );
        throw new VendixHttpException(
          ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001,
          'El sobrante ya se devolvió, pero el producto no se pudo cancelar: el pedido lo debe de nuevo. Actualiza y vuelve a cancelar el producto.',
          { surplus_returned: true, returned_surplus: returnedSurplus },
        );
      });
    }

    // Aunque otra persona haya cambiado la línea entre medio, el sobrante ya salió: se dice.
    const returned = returnedSurplus ? { returned_surplus: returnedSurplus } : {};
    if (alreadyCancelledInTx) return { ...(await this.getOrder(orderId)), ...returned };
    if (staleInTx) {
      return { ...(await this.getOrder(orderId)), item_cancel_stale: true as const, ...returned };
    }
    if (creditReduced) this.announceCreditSaleReduced(order);
    const correction = saleCorrected as BookedSaleCorrectedEvent | 'unknown' | null;
    if (correction && correction !== 'unknown') {
      this.eventEmitter?.emit?.(BOOKED_SALE_CORRECTED, correction);
    }
    for (const publish of preparedStockAfterCommit) publish();
    if (preparedDish) {
      await this.postPreparedDispositionAfterCommit(
        orderId, orderItemId, preparedOrganizationId, order.store_id,
        destination === 'restock' ? 'reuse' : 'waste', preparedLeaves,
        partialDispositionId ?? undefined,
        destination === 'restock' ? restockedExits : undefined,
      );
    } else {
      this.announceRestockedCost(order, orderItemId, restockedExits, restockEventId);
    }
    // SSE post-commit del ticket afectado (cancelled si todo el ticket quedó
    // cancelado, updated en otro caso). Best-effort.
    const kdsSync = kdsCancelled as { ticketId: number; result: 'cancelled' | 'updated' } | null;
    if (kdsSync && this.kitchenFireService) {
      try {
        if (kdsSync.result === 'cancelled') {
          await this.kitchenFireService.emitTicketCancelledEvent(kdsSync.ticketId);
        } else {
          await this.kitchenFireService.emitTicketUpdatedEvent(kdsSync.ticketId);
        }
      } catch (err) {
        this.logger.warn(
          `Failed to emit KDS event for ticket #${kdsSync.ticketId}: ${(err as Error).message}`,
        );
      }
    }
    for (const reducedTicketId of kdsReducedTickets) {
      try {
        await this.kitchenFireService?.emitTicketUpdatedEvent(reducedTicketId);
      } catch (err) {
        this.logger.warn(
          `Failed to emit KDS event for ticket #${reducedTicketId}: ${(err as Error).message}`,
        );
      }
    }
    // QUI-995: como la cancelación normal, la producción en borrador sigue la cantidad nueva.
    await requestProductionSaleSync(this.eventEmitter as any, this.logger, {
      order_id: orderId,
      store_id: order.store_id,
    });
    // 7. Auditoría post-commit (best-effort, nunca revierte la reversa).
    if (!preparedDish) try {
      await this.auditService.logCustom(
        userId ?? 0,
        'order_item.cancel_delivered',
        AuditResource.ORDERS,
        {
          request_id: RequestContextService.getRequestId() ?? null,
          store_id: (order as any)?.store_id ?? null,
          order_id: orderId,
          order_item_id: orderItemId,
          reason: trimmedReason,
          destination,
          cancellation_type: cancellationType,
          ...(partialUnits != null ? { quantity_cancelled: partialUnits } : {}),
        },
        orderId,
      );
    } catch (auditErr) {
      this.logger.warn(
        `[cancelDeliveredOrderItem audit failed] order=${orderId} item=${orderItemId}: ${(auditErr as Error).message}`,
      );
    }

    this.logger.log(
      `Order item delivery reversed: order=${orderId} item=${orderItemId} destination=${destination}`,
    );
    // D9 (QUI-1192): post-commit signal for the screens that show this account (station attention).
    this.announceItemCancelled({
      store_id: order.store_id,
      order_id: orderId,
      order_item_id: orderItemId,
      ...(partialUnits != null ? { units_cancelled: partialUnits } : {}),
    });
    try {
      this.resolveTableSessions()?.announceAccountItemsChanged(order.store_id, orderId);
    } catch (error) {
      this.logger.warn(`Table notice failed for order #${orderId}: ${(error as Error).message}`);
    }
    if (partialUnits == null && (notADish || !kdsSync) && storeIsRestaurant((order as any).stores?.industries)) {
      requestKitchenPrint(this.eventEmitter, {
        store_id: order.store_id,
        order_id: orderId,
        cancelled_on_paper: true,
      });
    }
    if (paperEffects.printsCentrally) {
      requestKitchenPrint(this.eventEmitter, { store_id: order.store_id, order_id: orderId });
    }
    if (closesSale) await this.closeMarkedSale(orderId);
    // A domicilio, lo «entregado» en cocina podía ser lo único que faltaba por salir.
    await this.reconcileIfNothingLeftToDispatch(orderId);

    return {
      ...(await this.getOrder(orderId)),
      ...returned,
      // Lo ya asentado no se pudo comparar: quien cancela se entera, no solo el registro.
      ...(correction === 'unknown' && Number(order.tax_amount ?? 0) > 0
        ? { tax_review_needed: true as const }
        : {}),
      ...(paperEffects.correctionDocumentIds?.length
        ? { kitchen_correction_document_ids: paperEffects.correctionDocumentIds }
        : {}),
    };
  }

  /** QUI-1440 — lo cobrado de los productos, sin los anticipos que siguen por consumir. */
  private async readOrdinaryCharge(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
  ) {
    const order = await (client as Prisma.TransactionClient).orders.findFirst({
      where: { id: orderId },
      select: {
        grand_total: true,
        tip_amount: true,
        payments: {
          select: {
            id: true, state: true, amount: true, withheld_amount: true,
            transaction_id: true, gateway_response: true,
          },
        },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        _count: { select: { order_events: { where: ROUTE_WRITE_OFF_WHERE } } },
      },
    });
    const live = await liveDepositAdvanceIds(
      client as StorePrismaService, orderId, order?.payments ?? [],
    );
    return {
      ...ordinaryCharge(order ?? {}, live, (order?._count?.order_events ?? 0) > 0),
      total: Number(order?.grand_total ?? 0),
      has_live_advance: live.length > 0,
      live_advance_ids: live,
    };
  }

  /**
   * QUI-1440 — los abonos ya asentaron su parte del impuesto de la cuenta anterior. Con el
   * producto fuera, guarda lo que cada uno reconoce ahora y devuelve la diferencia para su
   * asiento. `null`: no hay nada que corregir. `'unknown'`: no se pudo comparar.
   */
  private async correctBookedSaleInTx(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      order_number?: string | null;
      payment_form?: string | null;
      stores?: { organization_id: number } | null;
    },
    booked: BookedSale | null,
    event_id: number | undefined,
  ): Promise<BookedSaleCorrectedEvent | 'unknown' | null> {
    if (order.payment_form === '2') return null;
    const organization_id = order.stores?.organization_id;
    const payments =
      booked && event_id != null && organization_id != null
        ? await correctBookedSale(tx, order.id, event_id, booked)
        : null;
    if (!payments) {
      this.logger.warn(
        `Order #${order.id}: the sale its payments booked could not be compared after cancelling a delivered item; review its taxes in accounting.`,
      );
      return 'unknown';
    }
    if (!payments.length) return null;
    return {
      event_id: event_id!,
      order_id: order.id,
      order_number: order.order_number,
      organization_id: organization_id!,
      store_id: order.store_id,
      user_id: RequestContextService.getUserId(),
      payments,
    };
  }

  /**
   * QUI-1440 — cómo quedaría la cuenta sin el producto entregado: hace las mismas cuentas de
   * la cancelación dentro de una transacción que siempre se deshace. No guarda nada.
   */
  async previewDeliveredCancel(orderId: number, orderItemId: number): Promise<CancelDeliveredPreview> {
    const order = await this.getOrder(orderId);
    assertNotLodgingFolioOrder(order);
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.assertUnsplitOrderAfterLock(tx, orderId, order.store_id);
        const line = await tx.order_items.findFirst({
          where: { id: orderItemId, order_id: orderId, cancelled_at: null },
          select: { id: true },
        });
        if (!line) {
          throw new NotFoundException(`Order item #${orderItemId} not found on order #${orderId}`);
        }
        const coupon = await this.readOpenAccountCouponInTx(tx, order);
        await tx.order_items.update({
          where: { id: orderItemId },
          data: { cancelled_at: new Date() },
        });
        await this.recalcOrderTotalsAfterItemCancelInTx(tx, order, orderId, {
          orderItemIds: [orderItemId],
          delivered: true,
        });
        const { coupon: kept } = await this.repriceOpenTableInTx(tx, order, coupon);
        const after = await tx.orders.findFirst({
          where: { id: orderId },
          select: { subtotal_amount: true, tax_amount: true, tip_amount: true, grand_total: true },
        });
        throw new CancelPreviewReady({
          subtotal: Number(after?.subtotal_amount ?? 0),
          tax: Number(after?.tax_amount ?? 0),
          tip: Number(after?.tip_amount ?? 0),
          new_total: Number(after?.grand_total ?? 0),
          coupon: kept,
        });
      }, { timeout: 20_000, maxWait: 5_000 });
    } catch (error) {
      if (error instanceof CancelPreviewReady) return error.preview;
      throw error;
    }
    throw new InternalServerErrorException('La vista previa no devolvió un resultado');
  }

  private findOpenTableInTx(tx: Prisma.TransactionClient, orderId: number) {
    return tx.table_sessions.findFirst({
      where: { order_id: orderId, closed_at: null },
      select: { id: true },
    });
  }

  /** Solo una mesa abierta recotiza: en las demás cuentas cada producto conserva su descuento. */
  private async openTableServiceInTx(
    tx: Prisma.TransactionClient,
    order: { payment_form?: string | null },
    orderId: number,
  ): Promise<TableSessionsService | null> {
    const tables = order.payment_form === '2' ? null : this.resolveTableSessions();
    return tables && (await this.findOpenTableInTx(tx, orderId)) ? tables : null;
  }

  private async readOpenAccountCouponInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; payment_form?: string | null },
  ): Promise<OpenOrderCoupon | null> {
    const tables = await this.openTableServiceInTx(tx, order, order.id);
    return tables ? tables.readAppliedCouponInTx(tx, order.id) : null;
  }

  private async repriceOpenTableInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; payment_form?: string | null },
    keepCoupon: OpenOrderCoupon | null,
  ): Promise<{ open: boolean; coupon: KeptCouponResult | null }> {
    const tables = await this.openTableServiceInTx(tx, order, order.id);
    if (!tables) return { open: false, coupon: null };
    return { open: true, coupon: await tables.repriceAccountInTx(tx, order.id, { keepCoupon }) };
  }

  /**
   * QUI-1440 — unidades entregadas que se cancelan: la fila vigente (también `delivered`) y las
   * que cocina todavía muestra quedan con lo que el cliente conserva. No cambia estados, no
   * imprime ni toca inventario. Devuelve los tickets que hay que refrescar.
   */
  private async reduceDeliveredKitchenRowsInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    orderItemId: number,
    units: number,
  ): Promise<number[]> {
    const where = { order_item_id: orderItemId, kitchen_ticket: { order_id: orderId } };
    const found = await tx.kitchen_ticket_items.findMany({
      where,
      select: { kitchen_ticket_id: true },
    });
    // Mismo orden de bloqueo que las demás cancelaciones: tickets por id, luego sus filas.
    const ticketIds = [...new Set(found.map((row) => row.kitchen_ticket_id))].sort((a, b) => a - b);
    for (const id of ticketIds) {
      await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${id} FOR UPDATE`;
    }
    const rows = await tx.kitchen_ticket_items.findMany({
      where,
      orderBy: { id: 'desc' },
      select: { id: true, status: true, quantity: true, kitchen_ticket_id: true },
    });
    const touched = new Set<number>();
    for (const [index, row] of rows.entries()) {
      const closed = ['delivered', 'cancelled', 'expired'].includes(row.status);
      if (row.status === 'cancelled' || (index > 0 && closed)) continue;
      const keep = Math.max(1, row.quantity - units);
      if (keep === row.quantity) continue;
      await tx.kitchen_ticket_items.update({
        where: { id: row.id },
        data: {
          quantity: keep,
          cancelled_quantity: { increment: row.quantity - keep },
          updated_at: new Date(),
        },
      });
      touched.add(row.kitchen_ticket_id);
    }
    return [...touched];
  }

  /**
   * QUI-1440 — con la línea ya fuera: la cuenta de una mesa abierta recotiza su
   * promoción y su cupón y, si lo pagado supera el nuevo total, se deshace todo para que la
   * persona decida. El anticipo sin consumir no es sobrante: lo resuelve la regla
   * de su estación al cerrar.
   */
  private async settleAccountAfterDeliveredCancelInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; payment_form?: string | null; payments?: ReadonlyArray<unknown> | null },
    has_payments: boolean,
    keepCoupon: OpenOrderCoupon | null,
    acceptCouponLoss = false,
  ): Promise<void> {
    if (order.payment_form === '2') return;
    const { open, coupon } = await this.repriceOpenTableInTx(tx, order, keepCoupon);
    if (coupon?.lost && !acceptCouponLoss) {
      // Se deshace todo: nadie pierde el descuento sin saberlo.
      const after = await tx.orders.findFirst({
        where: { id: order.id }, select: { grand_total: true },
      });
      throw new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_COUPON_001, undefined, {
        coupon, new_total: Number(after?.grand_total ?? 0),
      });
    }
    // El recálculo usó los pagos leídos antes del bloqueo: un abono pudo entrar (o anularse) en medio.
    if (open || has_payments || order.payments?.length) {
      await syncOrderBalanceFromPayments(tx, order.id);
    }
    if (!has_payments) return;
    await syncPendingDeliveryCharge(tx, order.id);
    const { paid, total, has_live_advance } = await this.readOrdinaryCharge(tx, order.id);
    const surplus = toCents(paid) - toCents(total);
    if (surplus > 1) {
      throw new CancelLeavesSurplusError(
        fromCents(surplus), total, paid, has_live_advance,
        await this.hasUnsharedDiscountInTx(tx, order.id),
      );
    }
    // Ya no se debe nada: tampoco queda un contra entrega por cobrar.
    if (surplus >= 0 && !has_live_advance) await this.voidCodPromisesInTx(tx, order.id);
  }

  /**
   * ¿Queda en la orden un descuento que no está en sus productos? Se conserva completo al
   * cancelar, así que el sobrante saldría inflado: no se devuelve dinero con ese valor.
   */
  private async hasUnsharedDiscountInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<boolean> {
    const order = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        discount_amount: true,
        order_items: { where: { cancelled_at: null }, select: { discount_amount: true } },
      },
    });
    const shared = (order?.order_items ?? []).reduce(
      (sum, line) => sum + toCents(line.discount_amount),
      0,
    );
    return toCents(order?.discount_amount) - shared > 1;
  }

  /**
   * QUI-1440 — devuelve lo pagado que no cabe en el nuevo total, antes de cancelar,
   * con el mismo camino de «Devolver dinero» (caja, billetera, asiento e historial):
   * el pedido vuelve a deber esa parte y la cancelación la quita. Si algo falla en
   * medio, la cuenta sigue cuadrada. Sin decisión, responde lo que hay que elegir.
   */
  private async returnCancelSurplus(
    orderId: number,
    found: CancelLeavesSurplusError,
    reason: string,
    decision: CancelDeliveredOptions['surplus'],
  ): Promise<ReturnedSurplus> {
    const details = { surplus: found.surplus, new_total: found.newTotal, paid: found.paid };
    const blocked = (message: string) =>
      new VendixHttpException(ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001, message, {
        ...details,
        methods: [],
      });
    if (found.hasLiveAdvance) {
      throw blocked(
        'Lo pagado supera el nuevo total y esta cuenta tiene un anticipo sin usar. En Estaciones, abre la atención y usa «Liquidar anticipo»; cuando la cuenta quede pagada, corrige este producto con Reembolso.',
      );
    }
    if (found.unsharedDiscount) {
      throw blocked(
        'Lo pagado supera el nuevo total y el pedido tiene un descuento general que no está repartido entre los productos: no se puede calcular cuánto devolver. Cobra el saldo y devuelve este producto con Reembolso.',
      );
    }
    if (!this.moduleRef) throw blocked(ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001.devMessage);
    const { ReturnedMoneyService: Token } = require('./services/returned-money.service') as typeof import('./services/returned-money.service');
    const money = this.moduleRef.get(Token, { strict: false });
    // La cuenta de una mesa o estación sigue en borrador: su sobrante también se resuelve.
    const openAccount = { openAccount: true };
    const options = await money.getOptions(orderId, openAccount);
    if (options.blocked_reason) throw blocked(options.blocked_reason);
    // Otra persona cobró o devolvió después de calcular el sobrante: ese valor ya no sirve.
    if (toCents(options.now.paid) !== toCents(found.paid)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001,
        'Lo pagado de esta cuenta cambió mientras cancelabas: no se devolvió dinero ni se canceló el producto. Confirma otra vez para ver el valor al día.',
      );
    }
    const methods = (options.payments[0]?.methods ?? []).filter(
      (method) => method.value !== 'original_payment',
    );
    if (!decision || toCents(decision.amount) !== toCents(found.surplus)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001,
        decision
          ? 'La cuenta cambió: revisa el nuevo sobrante y confirma otra vez.'
          : undefined,
        { ...details, methods },
      );
    }
    const userId = RequestContextService.getUserId();
    if (!userId) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);

    // Un abono puede no alcanzar: se devuelve de varios, del mayor al menor.
    let left = toCents(found.surplus);
    let paid = found.paid;
    const { method } = decision;
    const refunds: ReturnedSurplus['refunds'] = [];
    const returned = (): ReturnedSurplus => ({
      amount: fromCents(refunds.reduce((sum, row) => sum + toCents(row.amount), 0)),
      method,
      refunds,
    });
    for (const payment of [...options.payments].sort((a, b) => b.available - a.available)) {
      const cents = Math.min(left, toCents(payment.available));
      if (cents <= 0) continue;
      const result = await money.refund(
        orderId,
        {
          amount: fromCents(cents),
          payment_id: payment.id,
          refund_method: method,
          order_effect: 'owed',
          reason: `Sobrante al cancelar un producto: ${reason}`.slice(0, 500),
          expected_paid: paid,
        },
        { id: userId },
        undefined,
        openAccount,
      ).catch((failure: unknown) => {
        // Nada había salido: el motivo de siempre (caja cerrada, pago cambiado…).
        if (!refunds.length) throw failure;
        this.logger.error(
          `Order #${orderId}: surplus partly returned, ${fromCents(left)} left: ${(failure as Error).message}`,
        );
        throw new VendixHttpException(
          ErrorCodes.ORD_ITEM_CANCEL_SURPLUS_001,
          'Una parte del sobrante ya se devolvió, pero el resto no se pudo devolver y el producto no se canceló. Actualiza y vuelve a cancelarlo: solo se pedirá lo que falta.',
          { surplus_returned: true, returned_surplus: returned() },
        );
      });
      const notice = result as
        | (Partial<Omit<ReturnedSurplus['refunds'][number], 'amount'>> & { amount?: unknown })
        | undefined;
      refunds.push({
        amount: fromCents(cents),
        ...(notice?.wallet_credited === undefined ? {} : { wallet_credited: notice.wallet_credited }),
        ...(notice?.cash_movement ? { cash_movement: { status: notice.cash_movement.status } } : {}),
      });
      // Devolver un pago completo reversa también su retención: lo pagado baja por las dos.
      // La fila guardada (`amount`) ya trae ese valor.
      const lowered =
        notice?.amount == null ? cents : Math.max(cents, toCents(Number(notice.amount)));
      left -= lowered;
      paid = fromCents(toCents(paid) - lowered);
      if (left <= 0) break;
    }
    return returned();
  }

  /** QUI-1419 — avisa a Contabilidad el costo que volvió a la bodega; nunca tumba la reversa. */
  private announceRestockedCost(
    order: { id: number; order_number: string; store_id: number; stores?: { organization_id?: number | null } | null },
    order_item_id: number,
    cost_exits: CostExit[],
    /** QUI-1440 — cancelación por unidades: cada una es su propio asiento. */
    cancel_event_id: number | null = null,
  ): void {
    const total_cost = returnedTotal(cost_exits);
    const organization_id = order.stores?.organization_id;
    if (total_cost <= 0 || !organization_id) return;
    const event: OrderItemRestockCostEvent = {
      order_item_id,
      ...(cancel_event_id != null ? { cancel_event_id } : {}),
      order_id: order.id,
      order_number: order.order_number,
      organization_id,
      store_id: order.store_id,
      total_cost,
      cost_exits,
      restocked_at: new Date(),
      user_id: RequestContextService.getUserId() ?? undefined,
    };
    try {
      this.eventEmitter.emit(ORDER_ITEM_RESTOCK_COST_EVENT, event);
    } catch (error) {
      this.logger.error(
        `Order item #${order_item_id}: restocked cost ${total_cost} could not be announced: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Reversa del KDS → orden (ver el docblock de arriba). Delega en la regla
   * única {@link syncOrderDeliveryFromItems} con dirección `reopen`: la orden
   * `delivered` vuelve a `processing` cuando la reversa dejó algún ítem activo
   * sin entregar (el KDS limpia `delivered_at` de las líneas del ticket en la
   * misma transacción). No-op idempotente si no existe, no está `delivered` o
   * todos sus ítems siguen entregados.
   */
  async revertKitchenOrderDelivery(
    orderId: number,
  ): Promise<KitchenBridgeResult> {
    return this.syncOrderDeliveryFromItems(orderId, 'reopen', {
      kitchen_delivery_reverted: true,
    });
  }

  /**
   * Confirm delivery by customer (delivered -> finished).
   *
   * Also the "Finalizar Orden" path for restaurant POS orders: a paid
   * kitchen order sits in `processing` ("pagada / en cocina") and must be
   * finishable directly without first passing through `delivered`. Both
   * `delivered` and `processing` are therefore accepted here; the underlying
   * `processing -> finished` transition is enabled in VALID_TRANSITIONS.
   */
  async confirmDelivery(
    orderId: number,
    /** QUI-1489 — la finaliza sola la validación de su pago: qué dice el historial y
     * qué se comprueba y anota en la misma transacción (si lanza, nada cambia). */
    automatic?: {
      historyPayload: Prisma.InputJsonObject;
      afterStateWrite: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ) {
    let order = await this.getOrder(orderId);
    // QUI-1311 — se rechaza antes de mover la orden.
    if (isEmptiedOnlyCancelable(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001);
    }

    // QUI-1307 — «Finalizar Orden» de una orden de $0 (cupón del 100 %,
    // servicio «Sin costo») en `draft`/`created`: no hay nada que cobrar, así
    // que, pasadas las mismas guardas de abajo, se lleva a `processing` sin
    // pago y se finaliza con la transición de siempre (stock idempotente,
    // guarda de saldo). Una orden con saldo no entra aquí y conserva el 400.
    const zeroTotalFinish = isZeroTotalFinishCandidate(order);
    // QUI-1489 — un crédito saldado desde Cuentas por cobrar sigue en `created` o
    // `pending_payment`: se cierra desde ahí, como en `closeSettledCreditOrder`.
    const settledCredit = automatic != null && this.isCreditSettled(order);
    if (zeroTotalFinish) {
      assertNoActiveFinancialSplit(order);
    } else if (
      !(settledCredit && ['created', 'pending_payment'].includes(order.state)) &&
      !FINISHABLE_STATES.includes(order.state as OrderState)
    ) {
      throw new BadRequestException(
        `Cannot confirm delivery for order in state '${order.state}'. ` +
          `Order must be in one of: [${FINISHABLE_STATES.join(', ')}].`,
      );
    }

    // F2-guard (MANUAL finish): a cashier/operator cannot finish an order
    // that still has undelivered kitchen items. This is the explicit-action
    // path, so we THROW (the operator must wait for the kitchen or mark the
    // tickets delivered first). Automatic paths (credit payment, forgiveness,
    // POS payment, auto-finish job) handle this by NOT finishing instead.
    // QUI-892: solo la última fila de cada línea bloquea (reenvíos).
    const pendingKitchenItems = await findLinesAwaitingKitchenDelivery(
      this.prisma,
      orderId,
    );
    if (pendingKitchenItems.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
        undefined,
        {
          pending_items: pendingKitchenItems.map((item) => ({
            order_item_id: item.order_item_id,
            product_name: item.product_name,
            variant_label: item.variant_label,
            quantity: item.quantity,
            status: item.status,
          })),
        },
      );
    }

    await this.assertKitchenReadyForWholeOrder(
      orderId,
      storeIsRestaurant((order as any).stores?.industries),
    );

    if (zeroTotalFinish) {
      await this.advanceUnchargedOrderToProcessing(
        orderId,
        { zeroTotalGuards: true },
        [],
      );
      order = await this.getOrder(orderId);
    }

    this.validateTransition(order.state as OrderState, 'finished');
    // El abono de Cartera no pasó por la mesa: queda pagada antes de cerrar la orden.
    if (settledCredit) await this.projectPaidOrderToTable(orderId, null, false);
    const metadata = { finished_at: new Date() };
    const updatedOrder = await (automatic
      ? this.updateOrderState(orderId, 'finished', metadata, automatic)
      : this.updateOrderState(orderId, 'finished', metadata)
    ).catch(async (error: unknown) => {
      // QUI-1307 — la orden de $0 ya pasó a `processing` para cerrarse. Si el
      // cierre lo bloquea una regla (seriales, stock), vuelve a `created`, que
      // se puede editar, en vez de quedar varada en `processing`. El uso del
      // cupón queda registrado a nombre de esta orden: al reintentar no se
      // vuelve a contar (`commitCouponUseForOrder` es idempotente).
      if (zeroTotalFinish && error instanceof VendixHttpException) {
        await this.restorePreClaimState(orderId, 'created');
      }
      throw error;
    });

    this.logger.log(`Order #${orderId} delivery confirmed, order finished`);
    // QUI-1307 — toda orden de $0 que se cierra aquí deja el rastro de su
    // venta sin cobro, no solo la que entra como borrador: un cierre cortado
    // (serial pendiente en «Procesar orden completa», un error de la base) se
    // retoma con «Finalizar» desde `processing`/`delivered`.
    // `recognizeZeroTotalSale` se protege sola (sin valor, reparto, pagos) y
    // `onZeroTotalSale` no duplica el asiento.
    if (isZeroTotalOrder(order)) await this.recognizeZeroTotalSale(orderId);
    await this.emitDeliveredOrderInvoiceIfReady(orderId, 'confirm_delivery');
    return updatedOrder;
  }

  /**
   * Public finish entrypoint for callers that own their own lifecycle (e.g.
   * memberships — Caller D). Validates the transition to `finished`
   * (created / processing / delivered → finished are all valid) and delegates
   * to updateOrderState, which now deducts stock through the canonical
   * OrderStockCommitService and blocks on INV_STOCK_002 / SERIAL_REQUIRED_001.
   * For service products (memberships) the canonical service skips the
   * deduction automatically, so the order simply finishes. `meta` is merged
   * into the state-change metadata (persisted in internal_notes._flow_metadata).
   */
  async finishOrder(orderId: number, meta?: Record<string, any>) {
    const order = await this.getOrder(orderId);
    this.validateTransition(order.state as OrderState, 'finished');
    const updatedOrder = await this.updateOrderState(orderId, 'finished', {
      finished_at: new Date(),
      ...(meta ?? {}),
    });
    this.logger.log(`Order #${orderId} finished via finishOrder()`);
    return updatedOrder;
  }

  /**
   * SINGLE SOURCE OF TRUTH: reconcile an order's `state` from the current
   * state of its dispatch notes (order ↔ remisión unification).
   *
   * The COD / delivery lifecycle is driven by the remisiones linked to an
   * order: as notes are confirmed and delivered (in a route or standalone),
   * the order state must follow. This method DERIVES the target state from the
   * notes + balance + open-route context and walks the monotonic ladder
   * ({@link RECONCILE_LADDER}) up to it, calling {@link updateOrderState} for
   * each valid edge. It NEVER moves the order backward
   * (`finalRank = max(current, cappedTarget)`).
   *
   * MUST run POST-COMMIT: it does not receive a `tx` and must never be called
   * inside another interactive `$transaction` — `updateOrderState` opens its
   * own transaction for the `finished` stock commit and emits side-effect
   * events only after that commit. The caller is expected to establish the
   * store context (e.g. `StoreContextRunner.runInStoreContext`); every read
   * and write here is additionally pinned with an explicit `store_id` for
   * defense-in-depth tenant isolation.
   *
   * Derivation (all inputs scoped to `store_id`):
   *   - `delivery_type ∈ {direct_delivery, dine_in}` → NO-OP (these never
   *     reconcile from a remisión).
   *   - Current state NOT on the ladder (draft/created/cancelled/refunded)
   *     → NO-OP.
   *   - `N` = non-voided dispatch notes of the order. `|N| == 0` → NO-OP.
   *   - `fulfilled(n)` = status ∈ {delivered, invoiced}; `allFulfilled`,
   *     `anyFulfilled`. `anyDispatched` = status ∈ {confirmed, delivered,
   *     invoiced}. `balanceZero` = remaining_balance ≤ 0.01.
   *       · allFulfilled && balanceZero          → finished
   *       · allFulfilled && !balanceZero         → delivered
   *       · anyFulfilled && !allFulfilled        → shipped
   *       · !anyFulfilled && anyDispatched       → shipped
   *       · only drafts (none dispatched)        → NO-OP
   *   - Cap when an OPEN route (draft/dispatched/in_transit) still holds any of
   *     the notes: `on_close` → cap at `shipped`; `live` → cap at `delivered`.
   *     No open route → no cap.
   *   - Cap at `processing` while units are left to dispatch and the order is
   *     not `shipped` yet ({@link linesLeftToDispatch}), or while another
   *     remisión is still in the store ({@link IN_STORE_NOTE_WHERE}): a partial
   *     dispatch never ships or closes the order. One already `shipped` stays
   *     there: a person delivers or finishes it.
   *   - `note_voided`: a remisión was just voided. If a `shipped` order has units
   *     left to dispatch again, it goes back to the pre-dispatch floor, where it
   *     admits another remisión.
   *
   * Best-effort: any failure is logged and swallowed (never rethrown), mirroring
   * the dispatch-route COD listener — a reconciliation glitch must not break the
   * upstream settlement flow.
   */
  async reconcileOrderFromDispatch(
    order_id: number,
    store_id: number,
    options: { note_voided?: boolean } = {},
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id, store_id },
        select: {
          id: true,
          state: true,
          delivery_type: true,
          remaining_balance: true,
          order_items: {
            select: LEFT_TO_DISPATCH_LINE_SELECT,
            orderBy: { id: 'asc' },
          },
        },
      });

      if (!order) {
        this.logger.debug(
          `[reconcileOrderFromDispatch] order #${order_id} not found in store #${store_id} — NO-OP`,
        );
        return;
      }

      // Delivery types that never derive their state from a remisión.
      if (
        order.delivery_type === 'direct_delivery' ||
        order.delivery_type === 'dine_in'
      ) {
        return;
      }

      const currentState = order.state as OrderState;
      const currentRank = RECONCILE_LADDER.indexOf(currentState);
      if (currentRank === -1) {
        // draft / created / cancelled / refunded: not on the ladder.
        this.logger.debug(
          `[reconcileOrderFromDispatch] order #${order_id} in non-ladder state '${currentState}' — NO-OP`,
        );
        return;
      }

      // N = non-voided dispatch notes of this order (store-scoped).
      // QUI-1127 fase 2 — a replacement annexed to the order (shipped at $0
      // from a partial-delivery return) only shows in its detail: it never
      // holds or moves the order state.
      const notes = await this.prisma.dispatch_notes.findMany({
        where: {
          order_id,
          store_id,
          status: { not: 'voided' },
          ...NOT_ANNEXED_REPLACEMENT_WHERE,
        },
        select: LEFT_TO_DISPATCH_NOTE_SELECT,
      });
      const shippedRank = RECONCILE_LADDER.indexOf('shipped');
      const hasUnitsLeft =
        currentRank <= shippedRank &&
        linesLeftToDispatch(
          order.order_items,
          await withReturnedUnits(this.prisma, order_id, notes),
          order.delivery_type,
        ).length > 0;
      if (
        notes.length === 0 ||
        (options.note_voided && currentState === 'shipped' && hasUnitsLeft)
      ) {
        // Cero remisiones activas que respalden la orden. Si está en un peldaño
        // derivado-de-despacho (shipped/delivered/finished), la fuente-de-verdad
        // de despacho dice "no hay despacho" → revertir al piso pre-despacho.
        // Igual si se anula una de varias y lo suyo vuelve a quedar por remitir:
        // `createFromOrder` no admite una orden enviada, así que ahí se trababa.
        // Son los ÚNICOS casos donde el reconciliador retrocede, y sólo al anular
        // (las demás rutas entran con notes>0 y sin `note_voided`). Va
        // por updateOrderState directo (sin validateTransition) para no tener que
        // abrir 'shipped'→'processing' en VALID_TRANSITIONS. Idempotente: una
        // segunda corrida ve la orden ya en el piso (currentRank == floorRank) →
        // NO-OP.
        const balanceZero = Number(order.remaining_balance) <= 0.01;
        const floorState: OrderState = balanceZero
          ? 'processing'
          : 'pending_payment';
        const floorRank = RECONCILE_LADDER.indexOf(floorState);
        if (currentRank >= shippedRank && currentRank > floorRank) {
          await this.updateOrderState(
            order_id,
            floorState,
            {
              reverted_from_dispatch: true,
              reverted_at: new Date().toISOString(),
            },
            { source: 'listener' },
          );
          this.logger.log(
            `[reconcileOrderFromDispatch] order #${order_id} reverted '${currentState}' → '${floorState}' (${notes.length === 0 ? 'no active remisión' : 'units left to dispatch'}) (store #${store_id})`,
          );
        }
        return;
      }

      const isFulfilled = (s: string) => s === 'delivered' || s === 'invoiced';
      const isDispatched = (s: string) =>
        s === 'confirmed' || s === 'delivered' || s === 'invoiced';

      const allFulfilled = notes.every((n) => isFulfilled(n.status));
      const anyFulfilled = notes.some((n) => isFulfilled(n.status));
      const anyDispatched = notes.some((n) => isDispatched(n.status));
      const balanceZero = Number(order.remaining_balance) <= 0.01;

      let target: OrderState | null = null;
      if (allFulfilled && balanceZero) {
        // QUI-1311 — sin ítems activos la orden no se cierra sola.
        target = isEmptiedOrder(order) ? 'delivered' : 'finished';
      } else if (allFulfilled && !balanceZero) {
        target = 'delivered';
      } else if (anyFulfilled && !allFulfilled) {
        target = 'shipped';
      } else if (!anyFulfilled && anyDispatched) {
        target = 'shipped';
      } else {
        // Only drafts (nothing dispatched yet) → nothing to reconcile.
        return;
      }

      let cappedRank = RECONCILE_LADDER.indexOf(target);

      // Cap by mode only while an OPEN route still holds any of these notes.
      const openRouteStop = await this.prisma.dispatch_route_stops.findFirst({
        where: {
          dispatch_note_id: { in: notes.map((n) => n.id) },
          route: {
            store_id,
            status: { in: ['draft', 'dispatched', 'in_transit'] },
          },
        },
        select: { id: true },
      });

      if (openRouteStop) {
        const mode = await this.readOrderStateUpdateMode(store_id);
        const capRank =
          mode === 'live'
            ? RECONCILE_LADDER.indexOf('delivered')
            : RECONCILE_LADDER.indexOf('shipped');
        cappedRank = Math.min(cappedRank, capRank);
      }

      // Un despacho parcial no envía la orden: con unidades por remitir, o con una
      // remisión que sigue en la tienda, sigue en preparación y admite otra. La que
      // ya se marcó enviada tampoco se cierra sola con algo por salir: el cierre
      // descontaría mercancía que sigue en la tienda.
      if (currentState === 'shipped' && hasUnitsLeft) {
        cappedRank = currentRank;
      }
      if (
        currentRank < shippedRank &&
        (hasUnitsLeft ||
          (!allFulfilled &&
            (await this.prisma.dispatch_notes.count({
              where: { order_id, store_id, ...IN_STORE_NOTE_WHERE },
            })) > 0))
      ) {
        cappedRank = balanceZero
          ? RECONCILE_LADDER.indexOf('processing')
          : currentRank;
      }

      const finalRank = Math.max(currentRank, cappedRank);
      if (finalRank <= currentRank) {
        // Monotonic: never move backward and nothing new to advance.
        return;
      }

      // Walk the ladder rung-by-rung; every consecutive edge is valid.
      for (let rank = currentRank + 1; rank <= finalRank; rank++) {
        const from = RECONCILE_LADDER[rank - 1];
        const to = RECONCILE_LADDER[rank];
        this.validateTransition(from, to);
        await this.updateOrderState(
          order_id,
          to,
          {
            reconciled_from_dispatch: true,
            reconciled_at: new Date().toISOString(),
            ...(to === 'finished' ? { finished_at: new Date() } : {}),
          },
          { source: 'listener' },
        );
      }

      this.logger.log(
        `[reconcileOrderFromDispatch] order #${order_id} reconciled '${currentState}' → '${RECONCILE_LADDER[finalRank]}' (store #${store_id})`,
      );
      const reachedState = RECONCILE_LADDER[finalRank];
      if (reachedState === 'delivered' || reachedState === 'finished') {
        await this.emitDeliveredOrderInvoiceIfReady(order_id, 'dispatch_reconcile');
      }
    } catch (error) {
      // Best-effort mirror of the COD listener: never break the caller.
      this.logger.error(
        `[reconcileOrderFromDispatch] failed for order #${order_id} (store #${store_id}): ${
          (error as Error).message
        }`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Read the store's `dispatch.order_state_update_mode` in a tenant-safe,
   * decoupled way (accepts an explicit `store_id`, does NOT depend on the
   * request context — the reconciler may run post-commit outside a request).
   * Mirrors `RouteFlowService.getOrderStateUpdateMode`: `findFirst` (never
   * `findUnique`, which breaks under the scope merge) and defaults to the
   * legacy `'on_close'` when the key or the row is missing. A read failure must
   * NEVER break reconciliation, so it also falls back to `'on_close'`.
   */
  private async readOrderStateUpdateMode(
    store_id: number,
  ): Promise<'live' | 'on_close'> {
    try {
      const row = await this.prisma.store_settings.findFirst({
        where: { store_id },
        select: { settings: true },
      });
      const settings = (row?.settings ?? {}) as {
        dispatch?: { order_state_update_mode?: 'live' | 'on_close' };
      };
      return settings.dispatch?.order_state_update_mode === 'live'
        ? 'live'
        : 'on_close';
    } catch {
      return 'on_close';
    }
  }

  /**
   * Scales a retefuente/reteiva/reteica breakdown so it sums exactly to
   * `target` (cents). Identity when it already does; when `target` is smaller
   * (withholding capped to the balance) each part is scaled proportionally and
   * the rounding remainder goes to the largest part, so the accounting entry
   * always matches the amount applied to the order and the AR.
   */
  private scaleWithholdingBreakdown(
    breakdown: { retefuente?: number; reteiva?: number; reteica?: number } | undefined,
    target: number,
  ): { retefuente?: number; reteiva?: number; reteica?: number } {
    const keys = ['retefuente', 'reteiva', 'reteica'] as const;
    const parts = keys
      .map((k) => ({ k, v: Math.round(Number(breakdown?.[k] || 0) * 100) }))
      .filter((p) => p.v > 0);
    const targetCents = Math.round(target * 100);
    const sum = parts.reduce((a, p) => a + p.v, 0);
    if (parts.length === 0) return { retefuente: targetCents / 100 };
    const scaled = parts.map((p) => ({
      k: p.k,
      v: sum === targetCents ? p.v : Math.floor((p.v * targetCents) / sum),
    }));
    const diff = targetCents - scaled.reduce((a, p) => a + p.v, 0);
    if (diff !== 0) {
      scaled.sort((x, y) => y.v - x.v);
      scaled[0].v += diff;
    }
    const out: { retefuente?: number; reteiva?: number; reteica?: number } = {};
    for (const p of scaled) if (p.v > 0) out[p.k] = p.v / 100;
    return out;
  }

  /**
   * Shared COD payment helper (dispatch route AND standalone dispatch note).
   *
   * Extracted from `PaymentFromDispatchRouteListener.applyCodPayment` so both
   * the route-settlement bridge and the standalone dispatch-note flow clear a
   * COD balance the SAME way. It:
   *   1. Resolves the REAL `orders.id` from `dispatch_notes.order_id`. If the
   *      note has no linked order (legacy sales_order flow) it is a NO-OP.
   *   2. Is IDEMPOTENT by the parameterized correlation key
   *      (`gateway_reference`): the route uses `dispatch_route_stop:{stop_id}`,
   *      the standalone flow uses `dispatch_note:{dispatch_note_id}`. If a
   *      payment with that key already exists, it is a NO-OP.
   *   3. Records a `payments` row and decrements `orders.remaining_balance`
   *      (clamped at 0), mirroring `registerCreditPayment`.
   *
   * It DOES NOT transition `orders.state` (that is the reconciler's job) and
   * does NOT emit an extra `payment.received` event (avoids double accounting).
   * Every read/write is pinned with an explicit `store_id`.
   */
  async applyDispatchCodPayment(input: {
    storeId: number;
    dispatchNoteId: number;
    amount: number;
    correlationKey: string;
    stopId?: number;
    currency?: string;
    paymentMethod?: string;
    /**
     * Customer withholding (retención sufrida) declared on the route stop. It
     * settles that much of the balance on top of the money `amount`: a credit
     * sale also lowers its installments/AR, and any other order keeps it in
     * `payments.withheld_amount` (QUI-576), like the POS.
     */
    withholdingAmount?: number;
    withholdingBreakdown?: {
      retefuente?: number;
      reteiva?: number;
      reteica?: number;
    };
    /**
     * QUI-893 B3 — user who invoiced a standalone contra entrega remisión
     * (off-route). When present, the collection is a cash `sale` in that
     * user's open session, inside the payment tx. The route flow never sends
     * it: route cash enters at planilla close.
     */
    cashUserId?: number;
    /** QUI-1284 — persona que liquidó la parada o facturó la remisión. */
    collectedByUserId?: number | null;
    /**
     * Origen del `order_events`. Los dos llamadores reales son listeners
     * (`DispatchNoteEventsListener` y `PaymentFromDispatchRouteListener`),
     * así que el default es `'listener'`; un llamador HTTP futuro debe
     * pasarlo explícito.
     */
    source?: OrderEventSource;
    /**
     * Varias paradas guardadas juntas: las parciales que van después de esta.
     * Lo que ellas devolvieron no cambia la venta que asienta este pago.
     */
    laterPartialStopIds?: number[];
    /** Recibe los listeners en curso, para saber cuándo terminaron. */
    track?: (work: unknown) => void;
    /**
     * QUI-1376 — el servidor se reinició antes de terminar: si el pago ya está,
     * se repite lo que sigue a guardarlo y se devuelve completo.
     */
    resume?: boolean;
  }): Promise<DispatchCodPaymentResult | null> {
    // 1. Resolve the REAL COD order id from the dispatch note (store-scoped).
    const dispatchNote = await this.prisma.dispatch_notes.findFirst({
      where: { id: input.dispatchNoteId, store_id: input.storeId },
      select: { order_id: true },
    });

    const orderId = dispatchNote?.order_id ?? null;
    if (!orderId) {
      // Legacy sales_order flow (no COD order linked) — nothing to settle here.
      this.logger.debug(
        `[applyDispatchCodPayment] dispatch_note #${input.dispatchNoteId} has no order_id — NO-OP (${input.correlationKey})`,
      );
      return null;
    }

    // 2. Idempotency guard: bail if a payment for this correlation key exists.
    const existing = await this.prisma.payments.findFirst({
      where: { gateway_reference: input.correlationKey },
      select: { id: true },
    });
    if (existing && input.resume) {
      return this.resumeDispatchCodPayment(existing.id, orderId, input);
    }
    if (existing) {
      this.logger.debug(
        `[applyDispatchCodPayment] Payment already registered for ${input.correlationKey} (payment #${existing.id}) — NO-OP`,
      );
      return { payment_id: existing.id, already_registered: true };
    }

    // 3. Load the COD order (scope merges orders.store_id via direct field).
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: input.storeId },
      select: {
        id: true,
        currency: true,
        customer_id: true,
        order_number: true,
        payment_form: true,
        credit_type: true,
        active_financial_split_id: true,
        stores: { select: { organization_id: true } },
      },
    });
    if (!order) {
      this.logger.warn(
        `[applyDispatchCodPayment] COD order #${orderId} not found in store #${input.storeId} — skipped (${input.correlationKey})`,
      );
      return null;
    }
    // Cuenta dividida: el recaudo de despacho no cobra la orden principal.
    assertNoActiveFinancialSplit(order);

    const isCreditSale = order.payment_form === '2';
    // A credit sale is only settled by a ROUTE collection (stopId present). Any
    // other caller (e.g. `dispatch_note.invoiced`) must not fake a payment: the
    // debt stays in cartera. Exception (cod-auto-invoicing S6): a contra entrega
    // sale invoiced on credit before delivery keeps its (cancelled) ON_DELIVERY
    // promise, so the standalone remisión still collects it and settles the AR.
    if (input.stopId == null && !(await this.isStandaloneCodCollectable(order))) {
      this.logger.debug(
        `[applyDispatchCodPayment] credit order #${order.id} outside a route collection — NO-OP (${input.correlationKey})`,
      );
      return null;
    }
    if (
      !isCreditSale &&
      !(input.amount > 0) &&
      !(input.stopId != null && Number(input.withholdingAmount) > 0)
    ) {
      return null;
    }

    // 4. Record the payment row + decrement the balance, mirroring
    //    registerCreditPayment. payments has no store_id column (scoped via the
    //    orders relation), so order_id is sufficient for tenant isolation.
    //
    //    Plan order-truth-and-invoice-tz — payment row, balance and its
    //    `payment_registered` share ONE transaction: if any of the three
    //    fails, none persists (the event never outlives its payment). This
    //    helper never transitions `orders.state` (the reconciler does), so
    //    no `state_changed` is recorded here.
    const paymentMethod = input.paymentMethod ?? 'cash';
    // Credit sale (payment_form '2'): the collection also settles installments
    // (installments plan) and the receivable (AR), like `registerCreditPayment`
    // but WITHOUT the cash-session gate — route cash settles at planilla close.
    const isCreditOrder = isCreditSale;
    const settled = await this.prisma.$transaction(async (tx) => {
      // El saldo que manda es el bloqueado: un pago en línea aprobado mientras se
      // liquida la parada no se pierde. La llave se revisa otra vez con la orden
      // bloqueada para que dos avisos simultáneos no la rebajen dos veces.
      await tx.$queryRaw`
        SELECT id FROM orders
        WHERE id = ${order.id} AND store_id = ${input.storeId}
        FOR UPDATE
      `;
      const registered = await tx.payments.findFirst({
        where: { order_id: order.id, gateway_reference: input.correlationKey },
        select: { id: true },
      });
      if (registered) return null;
      const locked = await tx.orders.findFirst({
        where: { id: order.id, store_id: input.storeId },
        select: { total_paid: true, remaining_balance: true },
      });
      if (!locked) return null;
      const remaining = Number(locked.remaining_balance);

      let applied: number;
      let withholdingApplied = 0;
      let newRemaining: number;
      if (isCreditSale) {
        // Credit sale: the customer's withholding settles balance FIRST; the cash
        // is then capped to what is left (any excess stays as route cash
        // variance, like COD over-collection). Cash `applied` is the payment
        // amount; the balance drops by cash + withholding.
        withholdingApplied = Math.min(
          Math.max(Number(input.withholdingAmount || 0), 0),
          Math.max(remaining, 0),
        );
        applied = Math.min(
          Math.max(input.amount, 0),
          Math.max(remaining - withholdingApplied, 0),
        );
        newRemaining = Math.max(remaining - applied - withholdingApplied, 0);
        if (!(applied > 0) && !(withholdingApplied > 0)) return null;
      } else {
        // La retención que practicó el cliente también salda la orden: sin
        // ella quedaba debiendo para siempre lo que ya había retenido.
        withholdingApplied =
          input.stopId != null
            ? Math.min(
                Math.max(Number(input.withholdingAmount || 0), 0),
                Math.max(remaining, 0),
              )
            : 0;
        const owed = Math.round((remaining - withholdingApplied) * 100) / 100;
        applied = Math.min(input.amount, Math.max(owed, 0));
        newRemaining = Math.max(owed - input.amount, 0);
      }
      const newTotalPaid = Number(locked.total_paid) + applied;
      // `withheld_amount` es de los pagos de contado; el crédito lleva su
      // retención en la cartera.
      const withheld = isCreditSale ? 0 : withholdingApplied;
      const gatewayResponse = {
        payment_type:
          input.stopId != null ? 'dispatch_route' : 'dispatch_note',
        dispatch_note_id: input.dispatchNoteId,
        stop_id: input.stopId ?? null,
        payment_method: paymentMethod,
        collected_amount: input.amount,
        // De contado va en `withheld_amount`; a crédito solo queda aquí.
        ...(isCreditSale && withholdingApplied > 0
          ? { withholding_applied: withholdingApplied }
          : {}),
      };
      const storePaymentMethodId =
        input.stopId != null
          ? await this.resolveRoutePaymentMethodId(
              tx,
              input.storeId,
              paymentMethod,
            )
          : null;

      const payment = await tx.payments.create({
        data: {
          order_id: order.id,
          customer_id: order.customer_id ?? undefined,
          amount: applied,
          ...(withheld > 0 ? { withheld_amount: withheld } : {}),
          ...(storePaymentMethodId != null
            ? { store_payment_method_id: storePaymentMethodId }
            : {}),
          currency: input.currency ?? order.currency ?? 'COP',
          state: 'succeeded',
          gateway_reference: input.correlationKey,
          collected_by_user_id:
            input.collectedByUserId ?? input.cashUserId ?? null,
          paid_at: new Date(),
          gateway_response: gatewayResponse,
        },
      });

      // Qué parte de la venta (base, impuesto, flete, descuento) asienta este
      // recaudo; se guarda en el pago, como en el POS, para que otro cobro o
      // una devolución la descuenten tal cual.
      let sale: PaymentReceivedSaleFields | null = null;
      if (input.stopId != null && !isCreditSale) {
        try {
          sale = await resolveDispatchPaymentSale(tx, {
            order_id: order.id,
            payment_id: payment.id,
            settled: Math.round((applied + withheld) * 100) / 100,
            later_partial_stop_ids: input.laterPartialStopIds,
          });
        } catch (error) {
          this.logger.warn(
            `[applyDispatchCodPayment] order #${order.id}: no se pudo repartir la venta del recaudo (${input.correlationKey}): ${(error as Error).message}`,
          );
        }
        if (sale) {
          await tx.payments.update({
            where: { id: payment.id },
            data: { gateway_response: withRecognizedSale(gatewayResponse, sale) },
          });
        }
      }

      await tx.orders.updateMany({
        where: { id: order.id, store_id: input.storeId },
        data: {
          total_paid: Math.round(newTotalPaid * 100) / 100,
          remaining_balance: Math.round(newRemaining * 100) / 100,
        },
      });

      const replacedPromiseIds = await this.voidCodPromisesInTx(tx, order.id);

      if (isCreditOrder && order.credit_type === 'installments') {
        await this.allocateCreditPaymentToInstallments(
          tx,
          order.id,
          applied + withholdingApplied,
        );
      }

      if (input.cashUserId != null && input.stopId == null) {
        await this.recordStandaloneCodCashSale(tx, {
          storeId: input.storeId,
          userId: input.cashUserId,
          orderId: order.id,
          paymentId: payment.id,
          amount: applied,
          paymentMethod,
        });
      }

      await this.orderHistoryService?.record(tx, {
        orderId: order.id,
        storeId: input.storeId,
        organizationId: order.stores?.organization_id ?? null,
        type: 'payment_registered',
        paymentId: payment.id,
        amount: applied,
        source: input.source ?? 'listener',
        payload: {
          payment_method: paymentMethod,
          correlation_key: input.correlationKey,
          dispatch_note_id: input.dispatchNoteId,
          stop_id: input.stopId ?? null,
          ...(replacedPromiseIds.length
            ? {
                payment_origin: 'cash_on_delivery',
                original_pending_payment_ids: replacedPromiseIds,
              }
            : {}),
        },
      });
      return { paymentId: payment.id, applied, withholdingApplied, newRemaining, sale };
    });
    if (!settled) {
      this.logger.debug(
        `[applyDispatchCodPayment] nothing left to settle for ${input.correlationKey} — NO-OP`,
      );
      return null;
    }
    const { applied, withholdingApplied, newRemaining, sale } = settled;

    await this.announceDispatchCodPayment(
      order,
      { id: settled.paymentId, applied, withholdingApplied, newRemaining },
      input,
    );

    this.logger.log(
      `[applyDispatchCodPayment] COD order #${order.id} settled via ${input.correlationKey}: applied=${applied} remaining=${
        Math.round(newRemaining * 100) / 100
      }`,
    );
    return {
      payment_id: settled.paymentId,
      already_registered: false,
      order_id: order.id,
      order_number: order.order_number,
      amount: applied,
      withheld: withholdingApplied,
      sale,
    };
  }

  /** Lo que sigue a guardar un recaudo de despacho: cartera, saldo y factura. */
  private async announceDispatchCodPayment(
    order: {
      id: number;
      order_number: string;
      customer_id: number | null;
      payment_form: string | null;
      stores: { organization_id: number } | null;
    },
    payment: {
      id: number;
      applied: number;
      withholdingApplied: number;
      newRemaining: number;
    },
    input: {
      storeId: number;
      withholdingBreakdown?: {
        retefuente?: number;
        reteiva?: number;
        reteica?: number;
      };
      track?: (work: unknown) => void;
      resume?: boolean;
    },
  ): Promise<void> {
    // Post-commit: the AR listener applies the payment to the order's
    // receivable (same event `registerCreditPayment` emits). A repeated notice
    // carries `replayed`: each listener first looks for what it already did.
    if (order.payment_form === '2') {
      const payload = {
        credit_id: order.id,
        installment_id: 0,
        payment_id: payment.id,
        amount: payment.applied,
        store_id: input.storeId,
        organization_id: order.stores?.organization_id ?? null,
        credit_number: order.order_number,
        installment_number: 0,
        customer_id: order.customer_id,
        order_id: order.id,
        user_id: RequestContextService.getUserId(),
        // Withholding settled with this collection (route stop). Consumed by
        // the AR listener (AR drops by amount + W) and the accounting listener
        // (extra DR retención / CR CxC entry). Omitted when W = 0.
        ...(payment.withholdingApplied > 0
          ? {
              withholding_amount: payment.withholdingApplied,
              withholding_breakdown: this.scaleWithholdingBreakdown(
                input.withholdingBreakdown,
                payment.withholdingApplied,
              ),
            }
          : {}),
        ...(input.resume ? { replayed: true } : {}),
      };
      if (input.track && typeof this.eventEmitter.emitAsync === 'function') {
        input.track(
          this.eventEmitter.emitAsync('installment_payment.received', payload),
        );
      } else {
        this.eventEmitter.emit('installment_payment.received', payload);
      }
      return;
    }

    // QUI-1328 — de contado nadie más avisa que bajó el saldo: el listado de
    // órdenes lo relee. A crédito ya salió `installment_payment.received`.
    this.eventEmitter?.emit?.(ORDER_BALANCE_CHANGED_EVENT, {
      store_id: input.storeId,
      order_id: order.id,
    });
    // cod-auto-invoicing S2 — recaudo de contado de una orden ya entregada.
    if (payment.newRemaining <= 0) {
      await this.emitDeliveredOrderInvoiceIfReady(order.id, 'dispatch_cod_payment');
    }
  }

  /** El recaudo ya guardado, leído de su pago, con sus avisos repetidos. */
  private async resumeDispatchCodPayment(
    paymentId: number,
    orderId: number,
    input: Parameters<OrderFlowService['applyDispatchCodPayment']>[0],
  ): Promise<DispatchCodPaymentResult> {
    const [payment, order] = await Promise.all([
      this.prisma.payments.findFirst({
        where: { id: paymentId },
        select: {
          state: true,
          amount: true,
          withheld_amount: true,
          gateway_response: true,
        },
      }),
      this.prisma.orders.findFirst({
        where: { id: orderId, store_id: input.storeId },
        select: {
          id: true,
          customer_id: true,
          order_number: true,
          payment_form: true,
          remaining_balance: true,
          stores: { select: { organization_id: true } },
        },
      }),
    ]);
    // Anulado mientras tanto: ya no hay recaudo que avisar.
    if (!payment || !order || payment.state === 'cancelled') {
      return { payment_id: paymentId, already_registered: true };
    }
    const applied = Number(payment.amount);
    const withheld =
      order.payment_form === '2'
        ? Number(
            (payment.gateway_response as { withholding_applied?: number } | null)
              ?.withholding_applied ?? 0,
          )
        : Number(payment.withheld_amount ?? 0);
    await this.announceDispatchCodPayment(
      order,
      {
        id: paymentId,
        applied,
        withholdingApplied: withheld,
        newRemaining: Number(order.remaining_balance ?? 0),
      },
      input,
    );
    return {
      payment_id: paymentId,
      already_registered: false,
      order_id: order.id,
      order_number: order.order_number,
      amount: applied,
      withheld,
      sale: readRecognizedSale(
        payment.gateway_response,
        Math.round((applied + withheld) * 100) / 100,
      ),
    };
  }

  /**
   * El recaudo reemplaza la promesa contra entrega de la orden, como en
   * `payOrder`: el pago `pending` queda `cancelled` en la MISMA transacción.
   * Devuelve los que anuló; vacío si no había o ya se habían reemplazado.
   */
  private async voidCodPromisesInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<number[]> {
    const promises = await tx.payments.findMany({
      where: {
        order_id: orderId,
        state: 'pending',
        store_payment_method: {
          system_payment_method: { processing_mode: 'ON_DELIVERY' },
        },
      },
      select: { id: true },
    });
    const ids = promises.map((payment) => payment.id);
    await this.voidSettlementPendingMarkers(ids, tx);
    return ids;
  }

  /**
   * Medio de pago de la tienda que corresponde al código de la parada
   * (`cash`/`transfer`/`card`), para que el recaudo salga en los reportes por
   * medio de pago. Sin coincidencia queda sin asignar, como siempre.
   */
  private async resolveRoutePaymentMethodId(
    tx: Prisma.TransactionClient,
    storeId: number,
    code: string,
  ): Promise<number | null> {
    const type = ROUTE_PAYMENT_METHOD_TYPES[code];
    if (!type || !tx.store_payment_methods) return null;
    const method = await tx.store_payment_methods.findFirst({
      where: {
        store_id: storeId,
        state: 'enabled',
        system_payment_method: { type, processing_mode: { not: 'ON_DELIVERY' } },
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    return method?.id ?? null;
  }

  /**
   * QUI-1127 — partial route delivery collected «solo lo entregado»: the
   * undelivered value is not owed by the customer (those goods came back on
   * the customer-return remisión), so it leaves the order's open balance in
   * the SAME settle transaction, with an auditable `balance_adjusted` event.
   *
   * - Only `remaining_balance` drops; `total_paid` is untouched (no money
   *   moved) and so is `grand_total` (no fiscal document changes: the
   *   auto-invoice keeps requiring payments ≥ grand_total).
   * - Capped by the live balance (never negative). Returns the applied amount.
   * - Credit sales (payment_form '2') are skipped: their debt lives in cartera
   *   (AR/installments), which this adjustment must not desync.
   * - `tx` is the unscoped transaction client: every query filters store_id.
   */
  async writeOffUndeliveredBalanceInTx(
    tx: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      amount: number;
      userId?: number | null;
      payload: Prisma.InputJsonObject;
    },
  ): Promise<number> {
    if (!(input.amount > 0)) return 0;
    const order = await tx.orders.findFirst({
      where: { id: input.orderId, store_id: input.storeId },
      select: {
        id: true,
        remaining_balance: true,
        payment_form: true,
        stores: { select: { organization_id: true } },
      },
    });
    if (!order || order.payment_form === '2') return 0;

    const remainingCents = Math.round(Number(order.remaining_balance ?? 0) * 100);
    const appliedCents = Math.min(Math.round(input.amount * 100), remainingCents);
    if (appliedCents <= 0) return 0;
    const newRemaining = (remainingCents - appliedCents) / 100;
    const applied = appliedCents / 100;

    await tx.orders.updateMany({
      where: { id: order.id, store_id: input.storeId },
      data: { remaining_balance: newRemaining, updated_at: new Date() },
    });
    // Un abono ya cubría lo entregado: no habrá recaudo que reemplace la promesa.
    if (newRemaining === 0) await this.voidCodPromisesInTx(tx, order.id);
    await this.orderHistoryService?.record(tx, {
      orderId: order.id,
      storeId: input.storeId,
      organizationId: order.stores?.organization_id ?? null,
      type: 'balance_adjusted',
      amount: applied,
      source: 'http',
      actorUserId: input.userId ?? null,
      payload: {
        reason: 'partial_delivery_undelivered',
        from_remaining_balance: remainingCents / 100,
        to_remaining_balance: newRemaining,
        ...input.payload,
      },
    });
    this.logger.log(
      `[writeOffUndeliveredBalanceInTx] order #${order.id}: undelivered ${applied} removed from balance (${remainingCents / 100} → ${newRemaining})`,
    );
    return applied;
  }

  /**
   * QUI-1376 — what a route did not deliver leaves the pending datáfono payment
   * of the order, in the SAME settle transaction: «Registrar pago» then charges
   * only what the customer received. The payment keeps, per stop, what left it.
   * Returns what was discounted; 0 when nothing is pending anymore (it was paid
   * meanwhile) or the sale is on credit.
   */
  async discountPendingCardPaymentInTx(
    tx: Prisma.TransactionClient,
    input: {
      orderId: number;
      storeId: number;
      stopId: number;
      dispatchNoteId: number;
      amount: number;
      userId?: number | null;
      payload: Prisma.InputJsonObject;
    },
  ): Promise<number> {
    await lockOrderLifecycle(tx, input.orderId, input.storeId);
    const order = await tx.orders.findFirst({
      where: { id: input.orderId, store_id: input.storeId },
      select: {
        ...CARD_TERMINAL_DUE_ORDER_SELECT,
        payment_form: true,
        payments: {
          orderBy: { id: 'asc' },
          select: { id: true, ...CARD_TERMINAL_DUE_ORDER_SELECT.payments.select },
        },
        stores: { select: { organization_id: true } },
      },
    });
    if (!order || order.payment_form === '2') return 0;
    const dueCents = Math.round(resolveCardTerminalDue(order) * 100);
    const discountCents = Math.min(Math.round(input.amount * 100), dueCents);
    if (discountCents <= 0) return 0;
    const leftCents = dueCents - discountCents;
    const discounted = discountCents / 100;

    const pending = order.payments.filter(
      (payment) =>
        payment.state === 'pending' &&
        payment.store_payment_method?.system_payment_method?.type === 'voucher',
    );
    let toTake = discountCents;
    for (const [index, payment] of pending.entries()) {
      const cents = Math.round(Number(payment.amount) * 100);
      const take = Math.min(cents, toTake);
      toTake -= take;
      if (index > 0 && take === 0 && leftCents > 0) continue;
      const response = (payment.gateway_response ?? {}) as Prisma.JsonObject;
      await tx.payments.update({
        where: { id: payment.id },
        data: {
          amount: (cents - take) / 100,
          // An advance already covers what was delivered: nothing to charge.
          ...(leftCents === 0 ? { state: 'cancelled' as const } : {}),
          ...(index === 0
            ? {
                gateway_response: {
                  ...response,
                  route_undelivered: [
                    ...routeUndeliveredEntries(response),
                    {
                      stop_id: input.stopId,
                      dispatch_note_id: input.dispatchNoteId,
                      amount: discounted,
                    },
                  ],
                } as unknown as Prisma.InputJsonObject,
              }
            : {}),
          updated_at: new Date(),
        },
      });
    }
    await this.orderHistoryService?.record(tx, {
      orderId: input.orderId,
      storeId: input.storeId,
      organizationId: order.stores?.organization_id ?? null,
      type: 'balance_adjusted',
      paymentId: pending[0].id,
      amount: discounted,
      source: 'http',
      actorUserId: input.userId ?? null,
      payload: {
        reason: 'partial_delivery_undelivered_card',
        stop_id: input.stopId,
        dispatch_note_id: input.dispatchNoteId,
        from_card_due: dueCents / 100,
        to_card_due: leftCents / 100,
        ...input.payload,
      },
    });
    return discounted;
  }

  /**
   * A standalone remisión (no route stop) only collects a contra entrega
   * balance. A credit sale (payment_form '2') stays in cartera unless it was
   * a contra entrega invoiced on credit before delivery: its (cancelled)
   * ON_DELIVERY promise remains (cod-auto-invoicing S6).
   */
  async isStandaloneCodCollectable(order: {
    id: number;
    payment_form: string | null;
  }): Promise<boolean> {
    if (order.payment_form !== '2') return true;
    const onDeliveryPromise = await this.prisma.payments.findFirst({
      where: {
        order_id: order.id,
        store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
      },
      select: { id: true },
    });
    return onDeliveryPromise != null;
  }

  /**
   * QUI-893 B3 — gate of `DispatchNoteFlowService.invoice`. Invoicing a
   * contra entrega remisión with a balance that did NOT travel on a route
   * planilla collects that balance (see `dispatch_note.invoiced`), so the
   * invoicer needs an open drawer (CASH_SESSION_REQUIRED_001), checked before
   * the remisión changes state. Returns whether the invoice collects into the
   * invoicer's session. Route remisiones are unchanged: false, no gate.
   */
  async assertStandaloneCodInvoiceCashSession(input: {
    storeId: number;
    dispatchNoteId: number;
    userId: number | undefined;
  }): Promise<boolean> {
    const note = await this.prisma.dispatch_notes.findFirst({
      where: { id: input.dispatchNoteId, store_id: input.storeId },
      select: { order_id: true },
    });
    if (!note?.order_id) return false;
    const onRoute = await this.prisma.dispatch_route_stops.findFirst({
      where: { dispatch_note_id: input.dispatchNoteId, ...activeStopWhere() },
      select: { id: true },
    });
    if (onRoute) return false;
    const order = await this.prisma.orders.findFirst({
      where: { id: note.order_id, store_id: input.storeId },
      select: {
        id: true,
        state: true,
        remaining_balance: true,
        payment_form: true,
        active_financial_split_id: true,
      },
    });
    if (!order || !(Number(order.remaining_balance) > 0)) return false;
    if (!(await this.isStandaloneCodCollectable(order))) return false;
    // QUI-1361 — cancelar el crédito no anula su remisión: facturarla después
    // registraría un abono sobre una deuda que ya no existe.
    assertCreditSaleTakesPayments(
      order,
      'No se puede cobrar y cerrar la remisión: la venta a crédito está cancelada o reembolsada y ya no recibe pagos.',
    );
    // A split order is collected per account: `applyDispatchCodPayment` would
    // reject it AFTER the remisión closed (listener swallows it) and the user
    // would read «Saldo cobrado» with nothing collected. Block before any
    // state change so the remisión stays «Entregada».
    if (order.active_financial_split_id) {
      throw new VendixHttpException(
        FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED,
        'No se puede cobrar y cerrar la remisión: la orden tiene cuentas divididas. Cobra cada cuenta desde la orden o cancela el reparto.',
        { financial_split_id: order.active_financial_split_id },
      );
    }
    await this.sessionsService.assertSessionForSales(input.userId);
    return true;
  }

  /**
   * QUI-893 B3 — the off-route contra entrega collection is a `sale` in the
   * invoicer's open session, in the payment tx (linked by order and payment,
   * so `reversePaymentCashMovements` finds it). Cash register off: nothing.
   * A drawer closed since the invoice gate aborts the collection
   * (CASH_SESSION_REQUIRED_001) instead of leaving cash outside any drawer.
   */
  private async recordStandaloneCodCashSale(
    tx: Prisma.TransactionClient,
    input: {
      storeId: number;
      userId: number;
      orderId: number;
      paymentId: number;
      amount: number;
      paymentMethod: string;
    },
  ): Promise<void> {
    if (!(input.amount > 0)) return;
    const settings = await tx.store_settings.findUnique({
      where: { store_id: input.storeId },
      select: { settings: true },
    });
    const enabled = (
      settings?.settings as { pos?: { cash_register?: { enabled?: boolean } } } | null
    )?.pos?.cash_register?.enabled;
    if (!enabled) return;
    const session = await tx.cash_register_sessions.findFirst({
      where: { store_id: input.storeId, status: 'open', opened_by: input.userId },
      orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    }
    await this.movementsService.recordSaleMovement(
      session.id,
      {
        store_id: input.storeId,
        user_id: input.userId,
        amount: input.amount,
        payment_method: input.paymentMethod,
        order_id: input.orderId,
        payment_id: input.paymentId,
      },
      tx,
    );
  }

  /**
   * Cancel an order (from created, pending_payment, or processing).
   *
   * Concurrency-safe (BUG-3): the state guard is enforced by an ATOMIC
   * conditional UPDATE (claim-once pattern, mirrors
   * OrderStockCommitService:361) instead of a check-then-act read. Two
   * concurrent cancellations can both pass the cheap fast-path guard, but only
   * ONE wins the conditional UPDATE (count=1) and runs the one-shot effects
   * pipeline; the loser matches 0 rows and aborts with the SAME error, never
   * double-running the pipeline (double payment-cancel / double release / double
   * event). The claim + payment-cancel + metadata write share ONE
   * $transaction (pattern of reactivateOrder) so they commit atomically; the
   * order.status_changed event is emitted only AFTER commit with the REAL
   * previous state.
   *
   * `force` (ver {@link forceOrderState}) saltea las dos precondiciones de
   * estado — `CANCELABLE_STATES` y la arista de la máquina de estados — para
   * permitir cancelar desde estados avanzados (p. ej. una orden `delivered` que
   * el operador necesita anular). NO relaja la atomicidad: el claim conserva su
   * WHERE condicional, solo que anclado al estado leído en vez de a la lista
   * canónica, así que dos cancelaciones concurrentes siguen resolviéndose con
   * un único ganador y la cadena de efectos (cancelar pagos, liberar reservas,
   * emitir `order.status_changed`) sigue corriendo exactamente una vez.
   *
   * Ramificación KDS (platos preparados, espejo de {@link cancelOrderItem}):
   * los ítems `prepared` + disparados se clasifican por el estado latest del
   * ticket — `pending` se auto-cancela in-tx (con relectura TOCTOU) y
   * `in_preparation`/`ready`/`delivered` (o fired sin ticket pendiente)
   * exigen `dto.kitchenDisposition` (422 si falta): `reuse` revierte los
   * insumos consumidos al fire y `waste` los deja como merma. La decisión se
   * valida ANTES del claim para no dejar la orden en `cancelled` sin
   * decisión registrada. `force` aplica la misma ramificación.
   *
   * `options.keepGatewayFunds` (llamadores internos, nunca HTTP): las piernas
   * de pasarela no se reversan por API porque el dinero se queda en la tienda
   * (saldo a favor o retención de una reserva cancelada). Por defecto, igual
   * que siempre.
   *
   * `options.autoReleaseReason` (llamadores internos automáticos, nunca HTTP):
   * la cancelación no la pidió una persona (p. ej. pago rechazado por la
   * pasarela). Las reservas que libera quedan anotadas en el historial
   * (`bookings_auto_released`) para que un pago tardío las recupere; las que
   * cancela una persona nunca vuelven solas.
   *
   * `options.assertStillCancelable` (llamadores internos automáticos, nunca
   * HTTP): recibe la orden ya bloqueada, antes de cambiar nada. Si lanza, no se
   * cancela.
   */
  /**
   * Paquete estaciones (P2-1): the consumable deposit of a booking or an attention is a payment of its order
   * (`RSV-<id>-ADVANCE-n` / `SVC-<id>-ADVANCE-n`; QUI-1194: they carry the deposit's payment method and bank
   * account). While it is not recognized it still belongs to the deposit ledger: cancelling or refunding the
   * order from Órdenes would return that money through the method of the payment and again from the deposit. Those orders are cancelled from the booking or the
   * attention, where the deposit decision is taken. Only the Órdenes endpoint calls this guard.
   */
  async assertNoLiveDepositAdvance(orderId: number): Promise<void> {
    await assertNoLiveDepositAdvanceOf(this.prisma, orderId);
  }

  async cancelOrder(
    orderId: number,
    dto: CancelOrderDto,
    force = false,
    options: {
      keepGatewayFunds?: boolean;
      autoReleaseReason?: string;
      assertStillCancelable?: (
        order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
      ) => void;
      /** Runs inside the cancellation transaction, after the claim and the
       * cancel metadata (`forceOrderState` writes its trace and
       * `state_forced` here). If it throws, the cancellation rolls back. */
      afterStateWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
    } = {},
  ) {
    const order = await this.getOrder(orderId);
    assertNoActiveFinancialSplit(order);
    await this.assertNoOpenTableForDraft(order);
    let previousState = order.state as OrderState;

    const notCancelableError = () =>
      new VendixHttpException(
        ErrorCodes.ORD_STATUS_001,
        `Cannot cancel order in state '${previousState}'. ` +
          `Cancellation is only allowed from: [${CANCELABLE_STATES.join(', ')}]`,
        { state: previousState },
      );

    // QUI-1311 — orden sin ítems activos: se cancela desde cualquier estado
    // abierto, porque ya no queda mercancía que proteger, y devuelve solo el
    // dinero que siga en la tienda (`settlement.remainders`).
    const emptiedSettlement = await this.resolveEmptiedCancellation(order, this.prisma);
    const emptied = emptiedSettlement !== null;

    // Estados que el claim atómico acepta. Forzando es exactamente el estado
    // que acabamos de leer: sigue siendo un WHERE condicional (el perdedor de
    // una carrera encuentra 'cancelled' y no coincide), no un UPDATE ciego.
    let claimableStates: OrderState[] = force || emptied
      ? [previousState]
      : CANCELABLE_STATES;

    // Fast-path guard — clean error for the common (non-race) case without
    // opening a transaction. The authoritative guard is the atomic claim below.
    if (!force && !emptied && !CANCELABLE_STATES.includes(previousState)) {
      throw notCancelableError();
    }

    // State-machine edge check (cancelled is a valid target from every
    // CANCELABLE_STATE) — preserved from the original flow.
    if (!force && !emptied) {
      this.validateTransition(previousState, 'cancelled');
    }

    // Antes de cualquier efecto; se repite con la orden bloqueada. Lo que nadie puede
    // cancelar completo (mercancía ya entregada) conserva su propio mensaje.
    if (!emptied && getCancellationBlocker(order) !== 'ORD_CANCEL_STOCK_COMMITTED_001') {
      await this.assertMayCancelDeliveredLines(this.prisma, order);
    }

    // KDS pre-clasificación (ANTES del claim): un 422 por decisión faltante
    // no debe dejar la orden en 'cancelled' sin decisión registrada. Espejo
    // de `cancelOrderItem` §§4-5, pero a nivel orden: solo los ítems
    // `prepared` + disparados ramifican; los no disparados no se tocan y los
    // ya cancelados conservan su primera cancelación (idempotencia).
    const kitchenItems = await this.prisma.order_items.findMany({
      where: { order_id: orderId },
      select: {
        id: true,
        inventory_consumed_at_fire: true,
        cancelled_at: true,
        products: { select: { product_type: true } },
        kitchen_ticket_items: {
          orderBy: { id: 'desc' },
          select: {
            kitchen_ticket_id: true,
            kitchen_ticket: { select: { id: true, status: true } },
          },
        },
      },
    });
    const kitchenBranch = new Map<
      number,
      { branch: 'ignore' | 'pending' | 'advanced'; ticketId: number | null }
    >();
    let needsDisposition = false;
    let needsKds = false;
    for (const item of kitchenItems) {
      // QUI-1311 — en una orden vaciada cada plato ya se canceló o se devolvió
      // con su decisión de insumos: no se vuelven a reintegrar.
      const isPreparedFired =
        !emptied &&
        item.cancelled_at == null &&
        item.inventory_consumed_at_fire === true &&
        item.products?.product_type === 'prepared';
      if (!isPreparedFired) {
        kitchenBranch.set(item.id, { branch: 'ignore', ticketId: null });
        continue;
      }
      const latest = item.kitchen_ticket_items[0] ?? null;
      const ticketStatus = latest?.kitchen_ticket?.status ?? null;
      const ticketId =
        latest?.kitchen_ticket?.id ?? latest?.kitchen_ticket_id ?? null;
      if (ticketStatus === 'pending' && ticketId != null) {
        kitchenBranch.set(item.id, { branch: 'pending', ticketId });
        needsKds = true;
      } else {
        kitchenBranch.set(item.id, { branch: 'advanced', ticketId });
        needsDisposition = true;
      }
    }

    if (
      needsDisposition &&
      dto.kitchenDisposition !== 'reuse' &&
      dto.kitchenDisposition !== 'waste'
    ) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'La orden tiene platos ya avanzados en cocina: indica kitchenDisposition (reuse o waste) para cancelar',
      );
    }

    // El KDS es obligatorio solo si hay tickets `pending` que auto-cancelar
    // (un huérfano dejaría al cocinero cocinando un plato cancelado). Falla
    // fuerte si el DI no lo cableó — nunca se salta en silencio.
    const kds = this.kitchenFireService;
    if (needsKds && !kds) {
      throw new InternalServerErrorException(
        'KitchenFireService no disponible en OrderFlowService (revisar imports de OrderFlowModule)',
      );
    }

    // QUI-893 — gate único de caja ANTES de cualquier efecto (nota crédito,
    // claim): cancelar una venta cobrada en efectivo saca el billete del cajón
    // de quien cancela. Sin efectivo que devolver no se exige caja.
    // Espejo en memoria de `resolveCancelCashReversal` (pagos `succeeded` en
    // efectivo), sin la consulta: `getOrder` ya trae el método de cada pago.
    // QUI-893 r2: solo si ese efectivo entró al cajón (dejó su `sale`); un
    // cobro hecho con la caja apagada no saca nada del cajón al cancelar.
    await this.assertCashSessionForCancellation(
      orderId,
      emptiedSettlement?.payments ?? order.payments,
    );

    // cod-auto-invoicing S5 — nota crédito TOTAL confirmada por el operador,
    // ANTES del claim: el gate DIAN de la transacción exige la nota `accepted`.
    // Solo si nada más bloquea la cancelación (no emitir una nota fiscal para
    // una orden que igual no se va a cancelar). Si la DIAN no la acepta en
    // línea, el gate responde el 409 de siempre y la nota queda para reintento.
    if (dto.issueCreditNote === true) {
      const blocker = emptied ? null : getCancellationBlocker(order);
      if (blocker === null || blocker === 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001') {
        await this.resolveCancelPaymentLegs(
          emptiedSettlement ? this.emptiedLegsInput(order, emptiedSettlement) : order,
          this.prisma,
          emptiedSettlement?.remainders,
        );
        await this.issueCancellationCreditNotes(order, dto.reason);
      }
    }

    // Egreso de caja (PRE-LECTURA, fuera de la transacción — patrón
    // `settleStop`): cancelar una venta ya COBRADA EN EFECTIVO devuelve el
    // dinero al cliente, así que el billete sale del cajón y la sesión de caja
    // tiene que reflejarlo. Sin este egreso, el arqueo del cierre reporta un
    // faltante sin causa: `expected_cash_total` siguió contando la venta
    // (`computeCashSummary`, sessions.service.ts:740) que ya se devolvió.
    //
    // `createRefund` NO es reutilizable para esto: `CANCELABLE_STATES`
    // (created/pending_payment/processing) y `REFUNDABLE_STATES`
    // (delivered/finished) son conjuntos DISJUNTOS, así que la llamada moriría
    // en 400 antes de tocar caja.
    //
    // Se clasifica ANTES del claim (la transacción sólo persiste) y se escribe
    // DESPUÉS del commit: un egreso escrito dentro de la tx quedaría huérfano
    // si el claim perdiera la carrera o la rama KDS abortara con 422.
    let cashReversal: Awaited<ReturnType<OrderFlowService['resolveCancelCashReversal']>> = null;
    let cancellationRefund: Awaited<ReturnType<RefundFlowService['recordCancellationCashRefund']>> | null = null;
    // ADR-13: piernas no efectivo creadas en `processing` dentro del tx; se
    // completan después del commit.
    let nonCashRefunds: CancellationLegRefundResult[] = [];

    // Build cancel metadata exactly as updateOrderState would: `orders` has no
    // cancelled_at/cancellation_reason columns, so these + previous_state live
    // in internal_notes._flow_metadata (reactivateOrder reads previous_state
    // back). Merge with any pre-existing _flow_metadata.

    // CLAIM + payment-cancel + KDS/item branch + metadata write share ONE
    // transaction so they commit atomically (pattern of reactivateOrder).
    const cancelledTicketIds: number[] = [];
    // QUI-1089 r2 P2-4: bookings kept because they hold a deposit; the
    // response tells the operator to cancel them from Reservations.
    let keptBookingsWithDeposit: Array<{ id: number; booking_number: string }> = [];
    // QUI-1396 — sus mesas se avisan al plano después de guardar.
    let cancelledBookingIds: number[] = [];
    const updatedTicketIds: number[] = [];
    const preparedStockAfterCommit: Array<() => void> = [];
    const preparedDispositions: Array<{
      itemId: number;
      disposition: 'reuse' | 'waste';
      leaves: ConsumedLeafDisposition[];
    }> = [];
    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, order.store_id);
      const freshOrder = await this.getOrder(orderId, tx);
      await this.assertNoOpenTableForDraft(freshOrder, tx);
      options.assertStillCancelable?.(freshOrder);
      // ADR-12: la reversa pendiente ya no bloquea cancelOrder — cada pierna
      // recibida (`succeeded`/`captured`) no-efectivo deriva abajo a un
      // reembolso `requested` y el pago original queda como hecho histórico.
      // Solo el bloqueo de inventario/entrega sigue siendo fatal aquí;
      // `cancelPayment` exige piernas directas y sin factura emitida, pero
      // NUNCA lo bloquea el stock (regla del dueño).
      const settlement = await this.resolveEmptiedCancellation(freshOrder, tx);
      if ((settlement !== null) !== emptied) {
        previousState = freshOrder.state as OrderState;
        throw notCancelableError();
      }
      const cancelBlocker = settlement ? null : getCancellationBlocker(freshOrder);
      if (cancelBlocker !== null && cancelBlocker !== 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001') {
        throw new VendixHttpException(ErrorCodes[cancelBlocker]);
      }
      if (!settlement) await this.assertMayCancelDeliveredLines(tx, freshOrder);
      // Gate DIAN (antes de mutar): factura electrónica aceptada sin su nota
      // crédito aceptada bloquea con 409 tipado — precondición, no efecto.
      // QUI-1311 — sin ítems activos no bloquea (decisión de Rafael): avisa
      // cuánto queda sin nota crédito (`uncreditedInvoiceWarnings`).
      if (!settlement) {
        await this.assertNoBlockingFiscalInvoice(tx, orderId, freshOrder.store_id);
      }
      previousState = freshOrder.state as OrderState;
      claimableStates = force || emptied ? [previousState] : CANCELABLE_STATES;
      let existingMetadata: Record<string, any> = {};
      if (freshOrder.internal_notes) {
        try {
          const parsed = JSON.parse(freshOrder.internal_notes);
          if (parsed._flow_metadata) {
            existingMetadata = parsed._flow_metadata;
          }
        } catch {
          existingMetadata = { original_notes: freshOrder.internal_notes };
        }
      }
      // QUI-1406 — Addi no se pagó: el cliente conserva el carrito y su cupón.
      const releasesCoupon = isUnpaidAddiOrder(freshOrder.payments);
      const internal_notes = JSON.stringify({
        _flow_metadata: {
          ...existingMetadata,
          // Lo lee `reactivateOrder` para volver a gastar el cupón.
          coupon_use_released: releasesCoupon || undefined,
          cancelled_at: new Date(),
          cancellation_reason: dto.reason,
          // Persist the previous state so reactivateOrder() can restore it.
          previous_state: previousState,
        },
        notes: existingMetadata.original_notes || '',
      });
      const legs = await this.resolveCancelPaymentLegs(
        settlement ? this.emptiedLegsInput(freshOrder, settlement) : freshOrder,
        tx,
        settlement?.remainders,
      );
      // Totales con los que se reparte la devolución (envío, propina): los de
      // la orden, o solo lo que falta devolver si ya no tiene ítems activos.
      let refundTotals = settlement
        ? { ...freshOrder, ...settlement.refundTotals }
        : freshOrder;
      cashReversal = legs.cashReversal;
      const { nonCashLegs, nonCashIds } = legs;
      if (cashReversal) {
        if (!this.refundFlowService) {
          throw new InternalServerErrorException('RefundFlowService no disponible para documentar la devolución en efectivo');
        }
        cancellationRefund = await this.refundFlowService.recordCancellationCashRefund(
          tx, refundTotals, cashReversal.paymentIds, cashReversal.amount, dto.reason,
          cashReversal.withheld,
        );
        // Lo que ya devolvió el efectivo no se reparte otra vez en los demás pagos.
        refundTotals = totalsAfterRefund(refundTotals, cancellationRefund.breakdown);
      }
      // ADR-12: CxC fiada — anula el saldo no cobrado y convierte cada abono
      // real en pierna de reembolso. Los abonos cobrados por un pago que ya
      // genera pierna propia (o cash-out) no duplican: el pago manda.
      const coveredPaymentIds = new Set<number>([
        ...nonCashLegs.map((leg) => leg.payment_id),
        ...(cashReversal?.paymentIds ?? []),
        // QUI-1311 — vaciada: lo que resta de cada pago ya está en su pierna.
        ...(settlement ? freshOrder.payments.map((payment) => payment.id) : []),
      ]);
      const voidedLegs = await this.voidOrderCreditBalances(tx, freshOrder, dto.reason, coveredPaymentIds);
      // Si la orden vaciada ya tenía devoluciones, sus abonos ya se devolvieron
      // completos (`resolveEmptiedCancellation` bloquea el resto).
      const arLegs = settlement?.hasReturnedMoney ? [] : voidedLegs;
      const pendingLegs: CancellationPendingLeg[] = [
        ...nonCashLegs.map((leg) => ({
          payment_id: leg.payment_id,
          amount: leg.amount,
          withheld_amount: leg.withheld_amount,
          method_label: `pago #${leg.payment_id} (${leg.method_type ?? 'método desconocido'})`,
          method_type: leg.method_type,
          unbooked_amount: settlement?.unbooked.get(leg.payment_id),
          asks_gateway:
            options.keepGatewayFunds !== true &&
            (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(leg.method_type ?? ''),
        })),
        ...arLegs,
      ];
      if (pendingLegs.length > 0) {
        if (!this.refundFlowService) {
          throw new InternalServerErrorException('RefundFlowService no disponible para documentar los reembolsos pendientes de la cancelación');
        }
        nonCashRefunds = await this.refundFlowService.recordCancellationPendingRefunds(
          tx,
          refundTotals,
          pendingLegs,
          dto.reason,
          // QUI-576 — lo documental ya planeado (dinero + retención reversada).
          cashReversal ? cashReversal.amount.plus(cashReversal.withheld) : new Prisma.Decimal(0),
        );
      }
      // ATOMIC CLAIM — the conditional UPDATE is the source of truth that
      // serializes concurrent cancellations (double-click / retry). Only ONE
      // request flips the state out of CANCELABLE_STATES (count=1); a
      // concurrent request blocks on the row lock, re-evaluates the WHERE
      // (state is now 'cancelled' ∉ CANCELABLE_STATES) and matches 0 rows →
      // aborts here WITHOUT running the effects below.
      const claim = await tx.orders.updateMany({
        where: { id: orderId, state: { in: claimableStates } },
        data: { state: 'cancelled', updated_at: new Date() },
      });
      if (claim.count === 0) {
        throw notCancelableError();
      }

      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: freshOrder.store_id,
        organizationId: freshOrder.stores?.organization_id,
        type: 'state_changed',
        fromState: previousState,
        toState: 'cancelled',
      });

      // La venta no ocurrió: devuelve el uso de sus promociones para que no
      // agote el `usage_limit` (el historial en order_promotions se conserva).
      await releaseOrderPromotionUsage(tx, orderId);
      if (releasesCoupon) await releaseOrderCouponUse(tx, freshOrder);
      if (freshOrder.coupon_id) await releaseLoyaltyRewardInTx(tx, { order_id: orderId });

      // QUI-1089 (P1-1): la orden cancelada no deja reservas ocupando la
      // estación o al profesional. Una reserva con anticipo se conserva: su
      // dinero se liquida desde la reserva (`ReservationsService.cancel`).
      const bookingOutcome = await this.orderLineBookings?.cancelOrderBookings(tx, {
        storeId: freshOrder.store_id,
        orderId,
        skipWithDeposit: true,
        // QUI-1151: the bookings are cancelled with the order's own reason.
        cancelReason: dto.reason,
        orderNumber: freshOrder.order_number,
      });
      keptBookingsWithDeposit = bookingOutcome?.keptWithDeposit ?? [];
      cancelledBookingIds = bookingOutcome?.cancelled ?? [];
      if (options.autoReleaseReason && bookingOutcome?.cancelled.length) {
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: freshOrder.store_id,
          organizationId: freshOrder.stores?.organization_id,
          type: 'bookings_auto_released',
          source: 'system',
          payload: { booking_ids: bookingOutcome.cancelled, reason: options.autoReleaseReason },
        });
      }

      // Winner (ADR-13): cancel pending attempts plus EVERY received leg
      // (`succeeded`/`captured`) — the cash legs the cash-out just returned
      // and the non-cash legs whose `processing` refund was created above
      // (completed right after commit). Same SQL-verified sets, never the
      // include: a received row outside both sets would have thrown earlier.
      const returnedIds = new Set<number>([
        ...(cashReversal?.paymentIds ?? []),
        ...nonCashIds,
      ]);
      // QUI-1311 — si la orden vaciada ya tenía devoluciones, todos sus pagos
      // quedan `refunded`: un reembolso puede cubrir varios pagos y enlazar solo
      // el primero, así que anular otro dejaría su ingreso fuera de los reportes
      // con el reembolso todavía restando.
      const closesAsRefunded = (state: string) =>
        settlement?.hasReturnedMoney === true && SETTLED_PAYMENT_STATES.has(state);
      const activePayments = freshOrder.payments.filter(
        (p) =>
          p.state === 'pending' ||
          (closesAsRefunded(p.state) && belongsToSale(p) && (p.state !== 'refunded' || returnedIds.has(p.id))) ||
          ((p.state === 'succeeded' || p.state === 'captured') && returnedIds.has(p.id)),
      );
      for (const payment of activePayments) {
        await tx.payments.update({
          where: { id: payment.id },
          data: {
            // Con saldo a favor adentro el pago no está devuelto del todo.
            state: !closesAsRefunded(payment.state)
              ? 'cancelled'
              : customerCreditAmount(payment) > 0
                ? 'partially_refunded'
                : 'refunded',
            updated_at: new Date(),
          },
        });
      }
      if (settlement) {
        await this.closeRefundedLinesInTx(tx, freshOrder, dto.reason.trim());
      }

      // Ramificación KDS por ítem (espejo de `cancelOrderItem` in-tx):
      // - `pending` → cancela el ticket y devuelve el insumo aún sin usar.
      // - `advanced` → exige la decisión (422 aborta el tx y el claim hace
      //   rollback); `reuse` revierte cada consumo del ítem, `waste` no.
      for (const item of kitchenItems) {
        const meta = kitchenBranch.get(item.id);
        if (!meta || meta.branch === 'ignore') {
          continue;
        }

        if (meta.branch === 'pending' && meta.ticketId != null) {
          // TOCTOU guard: el cocinero pudo avanzar el ticket entre la
          // pre-lectura y este tx. Releer y revalidar dentro del tx.
          const freshTicket = await tx.kitchen_tickets.findFirst({
            where: { id: meta.ticketId },
            select: { status: true },
          });
          if (freshTicket && freshTicket.status === 'pending') {
            if (!kds) {
              throw new InternalServerErrorException(
                'KitchenFireService no disponible en OrderFlowService (revisar imports de OrderFlowModule)',
              );
            }
            const result = await kds.cancelTicketItemInTx(tx, meta.ticketId, item.id);
            if (result === 'cancelled') cancelledTicketIds.push(meta.ticketId);
            else updatedTicketIds.push(meta.ticketId);
            const leaves = await this.disposeConsumedPreparedLeaves(
              tx, orderId, item.id, Number(freshOrder.stores?.organization_id),
              'reuse', dto.reason.trim(), preparedStockAfterCommit, meta.ticketId,
            );
            await this.auditPreparedDispositionInTx(
              tx, orderId, item.id, Number(freshOrder.stores?.organization_id),
              freshOrder.store_id, dto.reason.trim(), 'reuse', leaves, meta.ticketId,
            );
            preparedDispositions.push({ itemId: item.id, disposition: 'reuse', leaves });
            await tx.order_items.update({
              where: { id: item.id },
              data: {
                cancelled_at: new Date(),
                cancellation_reason: dto.reason.trim(),
                cancellation_type: 'after_fire_reused',
                updated_at: new Date(),
              },
            });
            // Plan order-truth-and-invoice-tz — un `item_cancelled` por
            // ítem cancelado en cascada (mismo shape que `cancelOrderItem`
            // + `cascade: true`). El `state_changed` de la orden ya se
            // registró tras el claim; no se duplica.
            await this.orderHistoryService?.record(tx, {
              orderId,
              storeId: freshOrder.store_id,
              organizationId: freshOrder.stores?.organization_id,
              type: 'item_cancelled',
              orderItemId: item.id,
              payload: {
                reason: dto.reason.trim(),
                cancellation_type: 'after_fire_reused',
                cascade: true,
              },
            });
            continue;
          }
          // El ticket ya no está pending: cae a la rama avanzada (la
          // decisión ya se validó pre-claim; si falta, el 422 de abajo
          // aborta el tx y el claim hace rollback).
        }

        const disposition = dto.kitchenDisposition;
        if (disposition !== 'reuse' && disposition !== 'waste') {
          throw new VendixHttpException(
            ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
            'La orden tiene platos ya avanzados en cocina: indica kitchenDisposition (reuse o waste) para cancelar',
          );
        }
        const cancellationType =
          disposition === 'reuse' ? 'after_fire_reused' : 'after_fire_waste';

        let kitchenStatus: string | null = null;
        if (meta.ticketId != null) {
          const currentKdsItem = await tx.kitchen_ticket_items.findFirst({
            where: { kitchen_ticket_id: meta.ticketId, order_item_id: item.id },
            orderBy: { id: 'desc' },
            select: { status: true },
          });
          kitchenStatus = currentKdsItem?.status ?? null;
          if (currentKdsItem?.status === 'in_preparation' || currentKdsItem?.status === 'ready') {
            if (!kds) {
              throw new InternalServerErrorException('KitchenFireService no disponible para cancelar el plato en cocina');
            }
            const result = await kds.cancelTicketItemInTx(tx, meta.ticketId, item.id, currentKdsItem.status);
            if (result === 'cancelled') cancelledTicketIds.push(meta.ticketId);
            else updatedTicketIds.push(meta.ticketId);
          }
        }

        const leaves = await this.disposeConsumedPreparedLeaves(
          tx, orderId, item.id, Number(freshOrder.stores?.organization_id),
          disposition, dto.reason.trim(), preparedStockAfterCommit, meta.ticketId,
        );
        await this.auditPreparedDispositionInTx(
          tx, orderId, item.id, Number(freshOrder.stores?.organization_id),
          freshOrder.store_id, dto.reason.trim(), disposition, leaves, meta.ticketId,
        );
        preparedDispositions.push({ itemId: item.id, disposition, leaves });

        await tx.order_items.update({
          where: { id: item.id },
          data: {
            cancelled_at: new Date(),
            cancellation_reason: dto.reason.trim(),
            cancellation_type: cancellationType,
            updated_at: new Date(),
          },
        });
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId: freshOrder.store_id,
          organizationId: freshOrder.stores?.organization_id,
          type: 'item_cancelled',
          orderItemId: item.id,
          payload: {
            reason: dto.reason.trim(),
            cancellation_type: cancellationType,
            cascade: true,
            ...kitchenReadyMark(kitchenStatus),
          },
        });
      }

      // Sincronía cancelado orden↔cocina: con la orden cancelada NINGUNA fila
      // KDS puede seguir viva ni `delivered` (líneas no `prepared`, tickets ya
      // entregados, filas `expired` (QUI-761: ceden a `cancelled` como
      // cualquier fila viva, con la disposición que eligió el personal) y
      // cualquier fila que las ramas de arriba no cubrieran).
      // Los tickets con filas vivas pasan a `cancelled` y se emiten post-commit.
      const liveKdsRows = await tx.kitchen_ticket_items.findMany({
        where: {
          kitchen_ticket: { order_id: orderId },
          status: { not: 'cancelled' },
        },
        select: { kitchen_ticket_id: true },
      });
      if (liveKdsRows.length > 0) {
        const sweepTicketIds: number[] = [...new Set<number>(liveKdsRows.map((r) => r.kitchen_ticket_id as number))];
        await tx.kitchen_ticket_items.updateMany({
          where: { kitchen_ticket_id: { in: sweepTicketIds }, status: { not: 'cancelled' } },
          data: { status: 'cancelled', updated_at: new Date() },
        });
        await tx.kitchen_tickets.updateMany({
          where: { id: { in: sweepTicketIds }, status: { not: 'cancelled' } },
          data: { status: 'cancelled', ...kitchenTicketStatusTimes('cancelled'), updated_at: new Date() },
        });
        for (const id of sweepTicketIds) {
          if (!cancelledTicketIds.includes(id)) cancelledTicketIds.push(id);
        }
      }

      // Persist cancel metadata (state/updated_at were already set by the
      // claim) and return the fully-included order (same shape updateOrderState
      // returned).
      const cancelled = await tx.orders.update({
        where: { id: orderId },
        data: { internal_notes, updated_at: new Date() },
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: { include: { products: true, product_variants: true } },
          payments: true,
        },
      });
      await options.afterStateWrite?.(tx);
      return cancelled;
      // Explicit budget (repo convention): the 5 s Prisma default expired in
      // rush hour while cancelling a table order with fired dishes.
    }, { timeout: 20_000, maxWait: 5_000 });

    if (cancelledBookingIds.length > 0) {
      await this.orderLineBookings?.announceCancelledTables(cancelledBookingIds, this.prisma);
    }
    for (const publish of preparedStockAfterCommit) publish();
    for (const entry of preparedDispositions) {
      await this.postPreparedDispositionAfterCommit(
        orderId, entry.itemId, Number(order.stores?.organization_id),
        order.store_id, entry.disposition, entry.leaves,
      );
    }

    // Post-commit best-effort: `ticket.cancelled` por cada ticket KDS
    // auto-cancelado in-tx (espejo de `cancelOrderItem`; el helper ya es
    // best-effort interno, se envuelve igual por simetría).
    if (kds) {
      for (const ticketId of new Set(cancelledTicketIds)) {
        try {
          await kds.emitTicketCancelledEvent(ticketId);
        } catch (err) {
          this.logger.warn(
            `Failed to emit ticket.cancelled for ticket #${ticketId}: ${
              (err as Error).message
            }`,
          );
        }
      }
      for (const ticketId of new Set(updatedTicketIds)) {
        if (!cancelledTicketIds.includes(ticketId)) {
          await kds.emitTicketUpdatedEvent(ticketId);
        }
      }
    }

    // QUI-995: linked production orders follow the sale. Runs BEFORE the blanket
    // release below so a `waste` decision consumes its reservation first.
    const productionResults = await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      {
        order_id: orderId,
        store_id: order.store_id,
        disposition: dto.productionDisposition,
        dispositions: dto.productionDispositions,
        reason: dto.reason,
      },
      PRODUCTION_SALE_CANCELLED_EVENT,
    );
    // Orders whose write-off failed: their finished goods stay reserved (the
    // blanket release below would make them sellable again) and the response
    // warns the operator.
    const unadjusted = (
      (productionResults ?? []) as Array<ProductionSaleCancelledOutcome | undefined>
    ).flatMap((result) => result?.unadjusted ?? []);

    // Release reserved stock by reference — kept OUTSIDE the transaction and
    // best-effort (exactly as before): a release failure must never abort a
    // cancellation, and swallowing a DB error INSIDE a Postgres tx would poison
    // it (aborted-transaction). Runs exactly once because only the claim winner
    // reaches this point.
    try {
      if (unadjusted.length === 0) {
        await this.stockLevelManager.releaseReservationsByReference(
          'order',
          orderId,
          'cancelled',
        );
      } else {
        await this.releaseReservationsExceptUnadjusted(orderId, unadjusted);
      }
    } catch (error) {
      this.logger.warn(
        `Failed to release stock for cancelled order #${orderId}: ${error.message}`,
      );
    }

    // Emitted AFTER commit (never on rollback) with the REAL previous state,
    // mirroring updateOrderState's order.status_changed.
    this.eventEmitter.emit('order.status_changed', {
      store_id: updatedOrder.store_id,
      order_id: orderId,
      order_number: order.order_number,
      old_state: previousState,
      new_state: 'cancelled',
    });

    // Compensación post-commit: la orden ya está `cancelled`, así que el egreso
    // nunca queda colgado de una cancelación que hizo rollback.
    if (cashReversal) {
      const cashOutRecorded = await this.registerCancelCashOut(
        updatedOrder.store_id,
        orderId,
        order.order_number,
        dto.reason,
        cashReversal,
      );
      const committedRefund = cancellationRefund as Awaited<ReturnType<RefundFlowService['recordCancellationCashRefund']>> | null;
      if (committedRefund && cashOutRecorded) {
        try {
          await this.refundFlowService!.completeCancellationCashRefund(committedRefund.refund.id);
          await this.refundFlowService!.emitCancellationCashRefund(order, committedRefund);
        } catch (error) {
          this.logger.error(`Order #${orderId}: refund accounting event failed`, (error as Error).stack);
        }
      }
    }

    // ADR-13: las piernas no efectivo se reembolsan y cierran en el acto, tras
    // el commit. `completeCancellationNonCashRefunds` nunca lanza (loguea y
    // audita); el try/catch es cinturón extra para no romper la anulación.
    let gatewayLeft: CancellationRefundOutcome | null = null;
    if (nonCashRefunds.length > 0) {
      try {
        gatewayLeft = await this.refundFlowService!.completeCancellationNonCashRefunds(
          order,
          nonCashRefunds,
          { keepGatewayFunds: options.keepGatewayFunds === true },
        );
      } catch (error) {
        this.logger.error(
          `Order #${orderId}: non-cash cancellation refunds completion failed`,
          (error as Error).stack,
        );
      }
    }

    // QUI-1361: contabilidad reversa lo que quede de la venta. Va después de los
    // reembolsos de arriba, que reversan su propia parte.
    const creditOrganizationId =
      order.stores?.organization_id ?? RequestContextService.getOrganizationId();
    if (order.payment_form === '2' && creditOrganizationId) {
      this.eventEmitter.emit('credit_sale.voided', {
        order_id: orderId,
        order_number: order.order_number,
        organization_id: creditOrganizationId,
        store_id: order.store_id,
        user_id: RequestContextService.getUserId(),
      });
    }

    this.logger.log(
      `Order #${orderId} cancelled: ${dto.reason} ` +
        `(kitchenDisposition=${dto.kitchenDisposition ?? 'n/a'} ticketsCancelled=${cancelledTicketIds.length})`,
    );
    const warnings: string[] = [];
    const pesos = (value: number) =>
      `$${value.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
    if (gatewayLeft && gatewayLeft.manual_payout_total > 0) {
      const why = gatewayLeft.gateway_message?.trim().replace(/\.$/, '');
      warnings.push(
        `La venta se canceló, pero la pasarela no devolvió ${pesos(gatewayLeft.manual_payout_total)}${why ? ` (${why})` : ''}. ` +
          'En Historial de Reembolsos puedes pedírselo otra vez, o devolverlo por otro medio y cerrarlo ahí.',
      );
    }
    if (gatewayLeft?.customer_credit_total) {
      warnings.push(
        `La venta se canceló y falta devolverle al cliente ${pesos(gatewayLeft.customer_credit_total)} que se habían abonado con su saldo a favor. ` +
          'Devuélvelo y ciérralo en Historial de Reembolsos.',
      );
    }
    if (gatewayLeft && gatewayLeft.awaiting_gateway_total > 0) {
      warnings.push(
        `La venta se canceló, pero la pasarela todavía no confirma la devolución de ${pesos(gatewayLeft.awaiting_gateway_total)}. ` +
          'No lo devuelvas aún por otro medio: revísalo en Historial de Reembolsos.',
      );
    }
    if (unadjusted.length > 0) {
      const numbers = unadjusted
        .map((entry) => entry.order_number ?? `#${entry.production_order_id}`)
        .join(', ');
      warnings.push(
        `La venta se canceló, pero lo producido no se pudo ajustar. Ajústalo desde ${
          unadjusted.length === 1 ? 'la orden' : 'las órdenes'
        } de producción ${numbers}.`,
      );
    }
    if (emptied) warnings.push(...(await this.uncreditedInvoiceWarnings(order)));
    // QUI-1311 — el sobrante de un abono en línea no se devuelve con la venta:
    // ya está en los libros a favor del cliente. Se avisa para que no se pierda.
    const withCustomerCredit = emptied
      ? order.payments.filter(
          (payment) =>
            SETTLED_PAYMENT_STATES.has(payment.state) &&
            customerCreditAmount(payment) > 0 &&
            creditPendingSurplus(payment) > 0,
        )
      : [];
    // QUI-1360 — si el pago ya volvió completo, el cliente no conserva nada.
    const closedRefunds =
      withCustomerCredit.length > 0
        ? await this.prisma.refunds.findMany({
            where: { order_id: orderId, state: 'completed' },
            select: RETURNED_PAYMENT_REFUND_SELECT,
          })
        : [];
    const customerCreditCents = withCustomerCredit
      .filter((payment) => !paymentFullyReturned(payment, closedRefunds))
      .reduce((sum, payment) => sum + toCents(creditPendingSurplus(payment)), 0);
    if (customerCreditCents > 0) {
      warnings.push(
        `El cliente conserva $${fromCents(customerCreditCents).toLocaleString('es-CO', { maximumFractionDigits: 2 })} a favor: ` +
          'es lo que pagó de más en línea y no se devuelve al cancelar.',
      );
    }
    for (const booking of keptBookingsWithDeposit) {
      warnings.push(`La reserva ${booking.booking_number} tiene anticipo; cancélala desde Reservas.`);
    }
    if (keptBookingsWithDeposit.length > 0) {
      return {
        ...updatedOrder,
        warnings,
        kept_booking_ids: keptBookingsWithDeposit.map((booking) => booking.id),
      };
    }
    if (warnings.length > 0) {
      return { ...updatedOrder, warnings };
    }
    return updatedOrder;
  }

  /**
   * Blanket release of a cancelled sale's reservations that leaves untouched the
   * finished goods of the production orders whose write-off failed (S1): per
   * product+variant it releases the active total minus what those orders hold.
   */
  private async releaseReservationsExceptUnadjusted(
    orderId: number,
    unadjusted: ProductionSaleCancelledOutcome['unadjusted'],
  ): Promise<void> {
    const keyOf = (product_id: number, variant_id: number | null) =>
      `${product_id}:${variant_id ?? ''}`;
    const held = new Map<string, number>();
    for (const entry of unadjusted) {
      const key = keyOf(entry.product_id, entry.product_variant_id ?? null);
      held.set(key, (held.get(key) ?? 0) + entry.reserved_qty);
    }
    const reservations = await this.prisma.stock_reservations.findMany({
      where: { reserved_for_type: 'order', reserved_for_id: orderId, status: 'active' },
      select: { product_id: true, product_variant_id: true, quantity: true },
    });
    const totals = new Map<
      string,
      { product_id: number; variant_id: number | null; quantity: number }
    >();
    for (const r of reservations) {
      const variant_id = r.product_variant_id ?? null;
      const key = keyOf(r.product_id, variant_id);
      const current = totals.get(key);
      totals.set(key, {
        product_id: r.product_id,
        variant_id,
        quantity: (current?.quantity ?? 0) + r.quantity,
      });
    }
    for (const [key, total] of totals) {
      const quantity = total.quantity - (held.get(key) ?? 0);
      if (quantity <= 0) continue;
      await this.stockLevelManager.releaseReservationQuantity(
        'order',
        orderId,
        total.product_id,
        total.variant_id,
        quantity,
        'cancelled',
      );
    }
  }

  /**
   * QUI-1359 — a gateway refund that is still open keeps its payment `succeeded`:
   * cancelling now would register a second refund of the same money.
   */
  private async assertNoOpenGatewayRefund(
    payments: {
      id: number;
      state: string;
      store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
    }[],
    client: Prisma.TransactionClient | StorePrismaService,
  ): Promise<void> {
    const gatewayPaymentIds = payments
      .filter((payment) =>
        // Already voided by an earlier cancellation of a sale that was reactivated
        // (QUI-1361): its refund is pending, but cancelling adds no other.
        payment.state !== 'cancelled' &&
        (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(
          payment.store_payment_method?.system_payment_method?.type ?? '',
        ),
      )
      .map((payment) => payment.id);
    if (gatewayPaymentIds.length === 0) return;
    const open = await (client as Prisma.TransactionClient).refunds.findFirst({
      where: {
        payment_id: { in: gatewayPaymentIds },
        state: { in: OPEN_GATEWAY_REFUND_STATES },
      },
      select: { id: true },
    });
    if (open) {
      throw new VendixHttpException(ErrorCodes.ORD_CANCEL_GATEWAY_REFUND_001, undefined, {
        refund_id: open.id,
      });
    }
  }

  /**
   * QUI-1311 — dinero de una orden sin ítems activos que se va a cancelar.
   * `null` si la orden no está vaciada (la cancelación sigue su camino de
   * siempre). `payments` trae solo los pagos con algo por devolver, vistos como
   * `succeeded`: lo ya reembolsado no se devuelve dos veces.
   */
  private async resolveEmptiedCancellation(
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    client: Prisma.TransactionClient | StorePrismaService,
  ) {
    if (!isEmptiedOrder(order)) return null;
    const refunds = await client.refunds.findMany({
      where: { order_id: order.id },
      select: {
        state: true,
        amount: true,
        payment_id: true,
        refund_method: true,
        notes: true,
        gateway_response: true,
        withholding_reversed: true,
        interest_refund: true,
        subtotal_refund: true,
        shipping_refund: true,
        tax_refund: true,
        order_effect: true,
        order_discount_amount: true,
        refund_items: {
          select: { order_item_id: true, quantity: true, refund_amount: true, tax_amount: true },
        },
      },
      orderBy: { id: 'asc' },
    });
    if (hasPendingRefund(refunds)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_REFUND_PENDING_001);
    }
    if (await hasUndeliveredDispatchNote(client, order.id)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_DISPATCH_PENDING_001);
    }
    const returned = returnedRefunds({ payments: order.payments, refunds });
    const hasReturnedMoney = returned.length > 0;
    const blocker = getEmptiedCancelBlocker({ ...order, refunds });
    if (blocker) throw new VendixHttpException(ErrorCodes[blocker]);

    // Abonos recibidos en Cuentas por Cobrar: dinero sin fila en `payments`.
    const paymentIds = new Set(order.payments.map((payment) => payment.id));
    const receivables = await client.accounts_receivable.findMany({
      where: {
        source_id: order.id,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
      },
      select: { created_at: true, ar_payments: { select: { payment_id: true, amount: true } } },
    });
    const carteraAbonos = receivables
      .flatMap((receivable) => receivable.ar_payments)
      .filter((abono) => abono.payment_id == null || !paymentIds.has(abono.payment_id))
      .reduce((sum, abono) => sum.plus(abono.amount), new Prisma.Decimal(0));
    // Con una parte ya devuelta no se sabe cuánto resta de cada abono.
    if (
      hasReturnedMoney &&
      carteraAbonos.gt(0) &&
      retainedMoney({ payments: order.payments, refunds, cartera_abonos: carteraAbonos }).gt(
        RETAINED_TOLERANCE,
      )
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001);
    }

    const remainders = remaindersByPayment(order.payments, refunds);
    let retained = new Prisma.Decimal(0);
    // Dinero que entró sin asiento de venta (`PaymentRemainder.unbooked`): se
    // devuelve, pero no hay venta que reversar. El sobrante de un abono en línea
    // no llega aquí: `remaindersByPayment` ya lo dejó fuera (saldo a favor).
    const unbooked = new Map<number, Prisma.Decimal>();
    const payments = order.payments.flatMap((payment) => {
      const rest = remainders.get(payment.id);
      if (!rest) return [payment];
      // Solo retención sin dinero no es una salida: nada que devolver.
      if (rest.cash.lte(RETAINED_TOLERANCE)) return [];
      retained = retained.plus(rest.cash).plus(rest.withheld);
      if (rest.unbooked.gt(0)) unbooked.set(payment.id, rest.unbooked);
      return [{ ...payment, state: 'succeeded' as const }];
    });

    if (!hasReturnedMoney) retained = retained.plus(carteraAbonos);

    const settlement = { payments, remainders, hasReturnedMoney, unbooked };
    // Los conceptos (impuesto, envío, propina) solo se reparten sobre lo asentado.
    const booked = [...unbooked.values()].reduce((sum, value) => sum.minus(value), retained);
    // Crédito: lo abonado que resta pagó una parte de toda la venta.
    if (order.payment_form === '2' || (!hasReturnedMoney && carteraAbonos.gt(0))) {
      return {
        ...settlement,
        refundTotals: {
          ...(await this.creditAbonoRefundTotals(order, booked, client, receivables, returned)),
          retained_remainder: retained,
        },
      };
    }

    // Lo que resta es envío y luego propina; los productos ya se devolvieron.
    const shippingReturned = returned.reduce(
      (sum, r) => sum.plus(r.shipping_refund ?? 0),
      new Prisma.Decimal(0),
    );
    const shippingCost = new Prisma.Decimal(order.shipping_cost ?? 0);
    const shipping = Prisma.Decimal.min(
      Prisma.Decimal.max(shippingCost.minus(shippingReturned), 0),
      booked,
    );
    const tip = Prisma.Decimal.min(
      new Prisma.Decimal(order.tip_amount ?? 0),
      booked.minus(shipping),
    );
    return {
      ...settlement,
      refundTotals: {
        retained_remainder: retained,
        grand_total: booked,
        tax_amount: new Prisma.Decimal(0),
        shipping_cost: shipping,
        shipping_tax_amount: this.pendingShippingTax(order, returned, shipping),
        tip_amount: tip,
      },
    };
  }

  /**
   * Entrada de `resolveCancelPaymentLegs` para una orden vaciada. Su total ya no
   * incluye lo cobrado, así que el techo es el dinero que sigue en la tienda.
   */
  private emptiedLegsInput(
    order: { id: number; store_id: number },
    settlement: NonNullable<Awaited<ReturnType<OrderFlowService['resolveEmptiedCancellation']>>>,
  ) {
    return {
      id: order.id,
      store_id: order.store_id,
      grand_total: settlement.refundTotals.retained_remainder,
      payments: settlement.payments,
    };
  }

  /**
   * QUI-1311 — reparto de lo abonado a un crédito cuyas líneas se cancelaron
   * todas: en proporción a lo que falta por devolver de cada concepto (la venta
   * menos lo ya devuelto), sin lo quitado antes de esa venta. Los
   * totales de la orden ya no sirven porque quedaron sin productos.
   */
  private async creditAbonoRefundTotals(
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    retained: Prisma.Decimal,
    client: Prisma.TransactionClient | StorePrismaService,
    receivables: ReadonlyArray<{ created_at: Date }>,
    returned: ReturnType<typeof returnedRefunds>,
  ) {
    const lines = await client.order_items.findMany({
      where: { order_id: order.id },
      select: {
        id: true,
        cancelled_at: true,
        total_price: true,
        discount_amount: true,
        tax_amount_item: true,
        unit_price: true,
        tax_rate: true,
        quantity: true,
        weight: true,
        price_unit_quantity: true,
        order_item_taxes: { select: { id: true, tax_rate: true, tax_amount: true } },
      },
    });
    const events = await client.order_events.findMany({
      where: {
        order_id: order.id,
        event_type: { in: ['item_cancelled', 'item_updated', 'item_delivery_reverted'] },
      },
      select: { order_item_id: true, created_at: true, payload: true },
    });
    const owed = stillOwedCancellations<SoldLine>(lines, events);
    const sold = [
      ...linesInCreditSale<SoldLine>(owed.lines, receivables),
      ...partialUnitsInCreditSale(owed.lines, owed.events, receivables),
    ];
    const part = splitRefundByPending(
      retained,
      pendingRefundConcepts(
        { ...order, tip_amount: tipInCreditSale(order, sold, returned) },
        sold,
        returned,
      ),
    );
    return {
      grand_total: retained,
      tax_amount: part.tax,
      shipping_cost: part.shipping,
      shipping_tax_amount: this.pendingShippingTax(order, returned, part.shipping),
      tip_amount: part.tip,
    };
  }

  /** Impuesto incluido en el envío que se devuelve ahora; el último cierra al centavo. */
  private pendingShippingTax(
    order: { shipping_cost?: Prisma.Decimal | null; shipping_tax_amount?: Prisma.Decimal | null },
    returned: ReturnType<typeof returnedRefunds>,
    shipping: Prisma.Decimal,
  ): Prisma.Decimal {
    const cents = (value: Prisma.Decimal.Value | null | undefined) =>
      new Prisma.Decimal(value ?? 0).times(100).round().toNumber();
    return new Prisma.Decimal(
      prorateShippingTaxRefundCents(
        cents(order.shipping_cost),
        cents(order.shipping_tax_amount),
        returned.map((refund) => cents(refund.shipping_refund)),
        cents(shipping),
      ),
    ).div(100);
  }

  /**
   * QUI-1311 — cierra las líneas ya reembolsadas que seguían vigentes (se
   * devolvieron después de entregarlas) y recalcula la orden. Misma convención
   * del reembolso antes de la entrega: la línea sale del total y
   * `refundedOnCancelledLines` evita restarla dos veces. No toca inventario:
   * el reembolso ya decidió si volvía al stock.
   */
  private async closeRefundedLinesInTx(
    tx: Prisma.TransactionClient,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    reason: string,
  ): Promise<void> {
    const open = order.order_items.filter((item) => item.cancelled_at == null);
    if (open.length === 0) return;
    await tx.order_items.updateMany({
      where: { id: { in: open.map((item) => item.id) }, order_id: order.id, cancelled_at: null },
      data: { cancelled_at: new Date(), cancellation_reason: reason, updated_at: new Date() },
    });
    for (const item of open) {
      await this.orderHistoryService?.record(tx, {
        orderId: order.id,
        storeId: order.store_id,
        organizationId: order.stores?.organization_id,
        type: 'item_cancelled',
        orderItemId: item.id,
        payload: { reason, refunded: true, cascade: true },
      });
    }
    await this.recalcOrderTotalsFromActiveLinesInTx(tx, order, order.id, {
      discountOverride: 0,
      keepTip: true,
    });
  }

  /**
   * QUI-1311 — una orden sin ítems activos no recibe abonos ni condonaciones:
   * saldarla la finalizaría, sin salidas y con el dinero adentro.
   */
  private async assertNotEmptied(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
  ): Promise<void> {
    if (await this.isOrderEmptied(client, orderId)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001);
    }
  }

  private async isOrderEmptied(
    client: Prisma.TransactionClient | StorePrismaService,
    orderId: number,
  ): Promise<boolean> {
    const order = await client.orders.findFirst({
      where: { id: orderId },
      select: {
        state: true,
        order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
      },
    });
    return !!order && isEmptiedOrder(order);
  }

  /**
   * QUI-1311 — vuelve a abrir una orden sin ítems activos que nunca recibió
   * dinero. La llama `OrderItemChangesService.apply` con la orden bloqueada y
   * `canReopenEmptiedOrder` ya verificada en la misma transacción.
   */
  async reopenEmptiedOrderInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<void> {
    const order = await this.getOrder(orderId, tx);
    await this.appendFlowMetadata(
      orderId,
      {
        delivered_at: null,
        shipped_at: null,
        finished_at: null,
        reopened_at: new Date(),
        reopened_from: order.state,
      },
      tx,
    );
    await tx.orders.update({
      where: { id: orderId },
      data: {
        state: 'created',
        completed_at: null,
        discount_amount: 0,
        tip_amount: null,
        tip_type: null,
        tip_value: null,
        updated_at: new Date(),
      },
    });
    await this.orderHistoryService?.record(tx, {
      orderId,
      storeId: order.store_id,
      organizationId: order.stores?.organization_id,
      type: 'state_changed',
      fromState: order.state,
      toState: 'created',
    });
  }

  /**
   * QUI-1311 — orden nueva para seguir vendiendo desde una sin ítems activos
   * que ya tuvo dinero (decisión de Rafael). Lleva cliente, canal y mesa; no
   * lleva descuentos, propina, envío, cupones ni pagos. De la anterior solo
   * cambia su historial, que gana el enlace. Exige la orden anterior bloqueada
   * y sin continuación: así un doble clic no crea dos.
   */
  async createContinuationOrderInTx(
    tx: Prisma.TransactionClient,
    previousOrderId: number,
  ): Promise<{ id: number; order_number: string }> {
    const previous = await this.getOrder(previousOrderId, tx);
    const { store_id } = previous;
    // Una mesa que ya cerró no se vuelve a abrir: la orden va sin mesa.
    const session = await tx.table_sessions.findFirst({
      where: { order_id: previousOrderId, store_id, closed_at: null },
      select: { id: true },
    });
    const order_number = await nextPosOrderNumber(tx, store_id);
    // La cuenta sigue siendo de la caja donde nació, si esa caja sigue abierta.
    const [cashSession] = previous.origin_cash_session_id
      ? await tx.$queryRaw<Array<{ id: number }>>`
          SELECT id FROM cash_register_sessions
          WHERE id = ${previous.origin_cash_session_id}
            AND store_id = ${store_id}
            AND status = 'open'
          FOR UPDATE
        `
      : [];
    const created = await tx.orders.create({
      data: {
        store_id,
        order_number,
        state: session ? 'draft' : 'created',
        channel: previous.channel,
        delivery_type: continuationDeliveryType(previous.delivery_type, session != null),
        currency: previous.currency,
        customer_id: previous.customer_id,
        customer_alias: previous.customer_alias,
        contact_name: previous.contact_name,
        contact_phone: previous.contact_phone,
        contact_email: previous.contact_email,
        contact_document_type: previous.contact_document_type,
        contact_document_number: previous.contact_document_number,
        is_guest_checkout: previous.is_guest_checkout,
        created_by_user_id: RequestContextService.getUserId() ?? null,
        origin_cash_session_id: cashSession?.id ?? null,
        updated_at: new Date(),
      },
      select: { id: true, order_number: true },
    });
    if (session) {
      const moved = await tx.table_sessions.updateMany({
        where: { id: session.id, order_id: previousOrderId, closed_at: null },
        data: { order_id: created.id, paid_at: null, updated_at: new Date() },
      });
      if (moved.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_INVALID_STATE_001,
          'La mesa cambió mientras guardabas. Vuelve a intentarlo.',
        );
      }
    }
    await this.linkContinuationInTx(tx, previous, created);
    return created;
  }

  /** Enlace entre la orden anterior y la que siguió, en el historial de las dos. */
  async linkContinuationInTx(
    tx: Prisma.TransactionClient,
    previous: {
      id: number;
      order_number: string;
      store_id: number;
      stores?: { organization_id: number } | null;
    },
    next: { id: number; order_number: string },
  ): Promise<void> {
    if (!this.orderHistoryService) {
      throw new InternalServerErrorException('OrderHistoryService no disponible para enlazar la orden nueva');
    }
    const link = {
      storeId: previous.store_id,
      organizationId: previous.stores?.organization_id,
      type: 'order_continued' as const,
    };
    await this.orderHistoryService.record(tx, {
      ...link,
      orderId: previous.id,
      payload: { to_order_id: next.id, to_order_number: next.order_number },
    });
    await this.orderHistoryService.record(tx, {
      ...link,
      orderId: next.id,
      payload: { from_order_id: previous.id, from_order_number: previous.order_number },
    });
  }

  /**
   * QUI-1341 — lo que `cancelOrder` exigiría para cancelar esta orden sin ítems
   * activos, sin escribir nada. Se revisa con la orden bloqueada antes de crear
   * la venta que la reemplaza, para no descubrir el bloqueo después.
   */
  async assertEmptiedCancellableInTx(
    tx: Prisma.TransactionClient,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
  ): Promise<void> {
    assertNoActiveFinancialSplit(order);
    await this.assertNoOpenTableForDraft(order, tx);
    await assertNoLiveDepositAdvanceOf(tx, order.id);
    const settlement = await this.resolveEmptiedCancellation(order, tx);
    if (!settlement) throw new VendixHttpException(ErrorCodes.ORD_REPLACE_NOT_AVAILABLE_001);
    await this.resolveCancelPaymentLegs(
      this.emptiedLegsInput(order, settlement),
      tx,
      settlement.remainders,
    );
    await this.assertCashSessionForCancellation(order.id, settlement.payments);
  }

  /** QUI-1311 — la mesa abierta pasó a otra orden: el mapa de mesas la recarga. */
  async announceTableOrder(orderId: number): Promise<void> {
    if (!this.moduleRef) return;
    try {
      const session = await this.prisma.table_sessions.findFirst({
        where: { order_id: orderId, closed_at: null },
      });
      if (!session) return;
      const { TableSessionsService: TableSessionsToken } = require('../../tables/table-sessions.service') as typeof import('../../tables/table-sessions.service');
      this.moduleRef.get(TableSessionsToken, { strict: false }).emitSessionOpened(session.store_id, session);
    } catch (error) {
      this.logger.warn(`Order #${orderId}: table refresh not announced: ${(error as Error).message}`);
    }
  }

  /**
   * Payment preconditions of {@link cancelOrder}, read-only. Runs twice: before
   * the cancellation credit note (release review #989, finding 2 — never issue
   * a DIAN-accepted note for an order a payment check will refuse to cancel)
   * and again in-tx under the lifecycle lock, where its result is used.
   */
  private async resolveCancelPaymentLegs(
    order: {
      id: number;
      store_id: number;
      grand_total?: Prisma.Decimal | number | null;
      payments: {
        id: number;
        state: string;
        amount?: unknown;
        gateway_response?: unknown;
        store_payment_method?: { system_payment_method?: { type?: string | null } | null } | null;
      }[];
    },
    client: Prisma.TransactionClient | StorePrismaService,
    /** QUI-1311 — orden vaciada: por pago se devuelve solo lo que resta. */
    remainders?: Map<number, PaymentRemainder>,
  ) {
    await this.assertNoOpenGatewayRefund(order.payments, client);
    // ADR-12: el único liquidado que cancelOrder NO deriva solo es
    // `partially_refunded` — una reversa parcial ya movió parte del dinero
    // por el carril de reembolso y aquí no se sabe cuánto resta: crear una
    // pierna por el total duplicaría lo ya devuelto. ERR-38 conserva su rol
    // de "derivar al reembolso" para ese caso. `captured` (dinero recibido
    // por pasarela, igual que `succeeded` para el webhook) genera su
    // `requested` abajo; `refunded` se salta — su dinero ya volvió por su
    // propio carril y bloquearlo dejaría al operador sin salida.
    const externallyDerived = order.payments.filter((payment) =>
      payment.state === 'partially_refunded',
    );
    if (externallyDerived.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
        'La orden tiene pagos con reembolso parcial en curso: ciérralos en el flujo de reembolso antes de cancelar.',
        { payment_ids: externallyDerived.map((payment) => payment.id) },
      );
    }
    const cashReversal = await this.resolveCancelCashReversal(order, client, remainders);
    const nonCashLegs = (await this.resolveCancelNonCashLegs(order, client)).map((leg) => {
      const rest = remainders?.get(leg.payment_id);
      return rest ? { ...leg, amount: rest.cash, withheld_amount: rest.withheld } : leg;
    });
    const nonCashIds = new Set(nonCashLegs.map((leg) => leg.payment_id));
    // ADR-12: la guarda es cash-only — un recibido (`succeeded`/`captured`)
    // no-efectivo sin reversa ya no es un error (genera su reembolso `processing`
    // abajo); solo falla si EXISTE efectivo liquidado y no se pudo
    // resolver su monto.
    const cashSucceededIds = order.payments
      .filter(
        (payment) =>
          (payment.state === 'succeeded' || payment.state === 'captured') &&
          !nonCashIds.has(payment.id),
      )
      .map((payment) => payment.id);
    if (cashSucceededIds.length > 0 && !cashReversal) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
        'No se pudo verificar el monto del pago en efectivo; concilia el cobro antes de cancelar.',
      );
    }
    // Partición completa: todo recibido (`succeeded`/`captured`) está en el
    // cash-out o en una pierna. Un huérfano (p. ej. `captured` con canal
    // efectivo, imposible por código) falla cerrado en vez de perderse.
    const coveredIds = new Set<number>([
      ...(cashReversal?.paymentIds ?? []),
      ...nonCashIds,
    ]);
    const orphanIds = order.payments
      .filter(
        (payment) =>
          (payment.state === 'succeeded' || payment.state === 'captured') &&
          !coveredIds.has(payment.id),
      )
      .map((payment) => payment.id);
    if (orphanIds.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
        'No se pudo clasificar un cobro recibido para su devolución; concilia el cobro antes de cancelar.',
        { payment_ids: orphanIds },
      );
    }
    // QUI-1287: con un sobrante «Por conciliar» lo recibido puede pasar el total
    // de la orden. El tope del reembolso igual lo rechazaría dentro del tx: se
    // avisa aquí, antes de emitir la nota crédito, y con el motivo claro.
    // QUI-1311 — vaciada: `remainders` ya trae por pago lo que se devuelve, sin
    // el sobrante, y su tope es exacto. No hay nada que comparar.
    const unappliedCents = remainders
      ? 0
      : order.payments
          .filter((payment) => coveredIds.has(payment.id))
          .reduce((sum, payment) => sum + toCents(creditPendingSurplus(payment)), 0);
    if (unappliedCents > 0) {
      // Los abonos de Cuentas por cobrar también se devuelven: mismos que
      // `voidOrderCreditBalances` convierte en pierna de reembolso.
      const receivableAbonos = await (client as Prisma.TransactionClient).ar_payments.findMany({
        where: {
          accounts_receivable: {
            source_id: order.id,
            store_id: order.store_id,
            source_type: { in: ['credit_sale', 'order'] },
          },
          OR: [{ payment_id: null }, { payment_id: { notIn: [...coveredIds] } }],
        },
        select: { amount: true, payment_id: true, refunds: { select: { state: true } } },
      });
      const isReturned = returnedAbonoFilter(order.payments);
      const receivedCents = [
        cashReversal?.amount,
        cashReversal?.withheld,
        ...receivableAbonos.filter((abono) => !isReturned(abono)).map((abono) => abono.amount),
        ...nonCashLegs.flatMap((leg) => [leg.amount, leg.withheld_amount]),
      ].reduce((sum: number, value) => sum + toCents(value), unappliedCents);
      if (receivedCents > toCents(order.grand_total) + 1) {
        throw new VendixHttpException(
          ErrorCodes.ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001,
          'La orden tiene un pago en línea con dinero por conciliar: lo recibido supera el total de la venta y no se puede cancelar.',
          { unapplied_amount: fromCents(unappliedCents) },
        );
      }
    }
    return { cashReversal, nonCashLegs, nonCashIds };
  }

  /** Caja que exige cancelar: solo si su efectivo entró a un cajón. */
  private async assertCashSessionForCancellation(
    orderId: number,
    payments: Awaited<ReturnType<OrderFlowService['getOrder']>>['payments'],
  ): Promise<void> {
    await this.assertCashSessionForCashOut(async () => {
      const cashIds = payments
        .filter(
          (payment) =>
            payment.state === 'succeeded' &&
            !isDepositAdvancePayment(payment.transaction_id) &&
            (CASH_METHOD_ENUM_VALUES as readonly string[]).includes(
              payment.store_payment_method?.system_payment_method?.type ?? '',
            ),
        )
        .map((payment) => payment.id);
      return (await this.cashPaymentIdsInDrawer(orderId, cashIds)).size > 0;
    });
  }

  /**
   * Clasifica cuánto efectivo hay que sacar del cajón por cancelar esta orden.
   *
   * SÓLO los pagos `succeeded`: un pago `pending` nunca movió dinero, y
   * registrarle un egreso inventaría un faltante de caja al cierre. (El lote
   * que `cancelOrder` anula incluye `pending` Y `succeeded` — la diferencia
   * importa aquí y en ningún otro lado del método.)
   *
   * El canal de pago NO vive en `payments`: la tabla no tiene columna de
   * método, se llega por `store_payment_methods → system_payment_methods.type`.
   * El filtro va en SQL para no traer los pagos con tarjeta/transferencia sólo
   * para descartarlos en memoria.
   *
   * Devuelve `null` cuando no hay nada que devolver en efectivo — el caso
   * mayoritario (venta con tarjeta, orden sin cobrar, cancelación desde un
   * webhook de pago rechazado).
   */
  /**
   * QUI-893 — gate de caja para salidas de dinero ejecutadas por personal
   * (anular pago, cancelar orden). Sin usuario en contexto (webhook/job) no
   * hay caja propia que exigir: sigue el carril B17 (actor del `sale`).
   * `touchesDrawer` solo se evalúa con usuario, para no leer de más.
   */
  private async assertCashSessionForCashOut(
    touchesDrawer: () => Promise<boolean>,
  ): Promise<void> {
    const userId = RequestContextService.getUserId();
    if (!userId) return;
    if (!(await touchesDrawer())) return;
    await this.sessionsService.assertSessionForSales(userId);
  }

  /**
   * QUI-893 — ¿anular estos pagos escribe en caja? Espejo de
   * `recordPaymentCompensationInTx`: solo compensa los pagos con `sale` propio
   * y los `sale` huérfanos de la orden aún no desvinculados.
   */
  private async paymentCancelTouchesCashDrawer(
    orderId: number,
    payments: { id: number; state: string }[],
  ): Promise<boolean> {
    const activeIds = payments
      .filter((p) => p.state === 'succeeded' || p.state === 'pending')
      .map((p) => p.id);
    const sales = await this.prisma.cash_register_movements.findMany({
      where: {
        type: 'sale',
        OR: [
          ...(activeIds.length > 0 ? [{ payment_id: { in: activeIds } }] : []),
          { order_id: orderId, payment_id: null },
        ],
      },
      select: { payment_id: true, notes: true },
    });
    return sales.some(
      (sale) =>
        sale.payment_id != null ||
        !sale.notes?.startsWith(UNLINKED_SALE_NOTES_PREFIX),
    );
  }

  /**
   * QUI-893 r2 — pagos en efectivo cuyo dinero entró al cajón: los que tienen
   * su propio `sale`. Un `sale` huérfano de la orden (sin `payment_id`, no
   * desvinculado por compensación) no se puede atribuir a un pago, así que
   * todos cuentan como dentro del cajón (comportamiento previo).
   */
  private async cashPaymentIdsInDrawer(
    orderId: number,
    paymentIds: number[],
  ): Promise<Set<number>> {
    if (paymentIds.length === 0) return new Set();
    const sales = await this.prisma.cash_register_movements.findMany({
      where: {
        type: 'sale',
        OR: [
          { payment_id: { in: paymentIds } },
          { order_id: orderId, payment_id: null },
        ],
      },
      select: { payment_id: true, notes: true },
    });
    if (
      sales.some(
        (sale) =>
          sale.payment_id == null &&
          !sale.notes?.startsWith(UNLINKED_SALE_NOTES_PREFIX),
      )
    ) {
      return new Set(paymentIds);
    }
    return new Set(
      sales
        .map((sale) => sale.payment_id)
        .filter((id): id is number => id != null),
    );
  }

  private async resolveCancelCashReversal(order: {
    payments: { id: number; state: string }[];
  }, client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  remainders?: Map<number, PaymentRemainder>): Promise<{
    amount: Prisma.Decimal;
    /** QUI-576 — retención sufrida que saldaron esos pagos (Σ `withheld_amount`).
     * No sale del cajón: el reembolso documental la reversa contra la 1355xx. */
    withheld: Prisma.Decimal;
    paymentIds: number[];
    /** Desglose por pago en efectivo (un movimiento de caja por pago). */
    payments: { id: number; amount: Prisma.Decimal }[];
  } | null> {
    const succeededIds = order.payments
      .filter((p) => p.state === 'succeeded')
      .map((p) => p.id);
    if (succeededIds.length === 0) {
      return null;
    }

    let cashPayments = await client.payments.findMany({
      where: {
        id: { in: succeededIds },
        store_payment_method: {
          system_payment_method: { type: { in: CASH_METHOD_ENUM_VALUES } },
        },
      },
      select: { id: true, amount: true, withheld_amount: true, transaction_id: true },
    });
    // QUI-1194: a deposit advance carries the deposit's method but its money lives in the deposit ledger (the desk
    // cash movement has no order/payment id): it is never an in-drawer cash leg, exactly as before it had a method.
    cashPayments = cashPayments
      .filter((p) => !isDepositAdvancePayment(p.transaction_id))
      .map((p) => {
        const rest = remainders?.get(p.id);
        return rest ? { ...p, amount: rest.cash, withheld_amount: rest.withheld } : p;
      });
    if (cashPayments.length === 0) {
      return null;
    }

    // Suma en Decimal, no en float: son montos de `Decimal(12,2)` que después
    // tienen que cuadrar centavo a centavo contra el arqueo de la sesión.
    const amount = cashPayments.reduce(
      (acc, p) => acc.plus(new Prisma.Decimal(p.amount as any)),
      new Prisma.Decimal(0),
    );
    if (amount.lessThanOrEqualTo(0)) {
      return null;
    }

    const withheld = cashPayments.reduce(
      (acc, p) => acc.plus(paymentWithheldDecimal(p)),
      new Prisma.Decimal(0),
    );

    return {
      amount,
      withheld,
      paymentIds: cashPayments.map((p) => p.id),
      payments: cashPayments.map((p) => ({
        id: p.id,
        amount: new Prisma.Decimal(p.amount as any),
      })),
    };
  }

  /**
   * ADR-12 — piernas recibidas (`succeeded`/`captured`) NO-efectivo a devolver
   * vía reembolso. `captured` es dinero recibido por pasarela (el webhook lo
   * trata como pagado junto a `succeeded`) y deriva igual; nunca va al flip
   * de caja — el cash-out solo cubre `succeeded` en efectivo.
   *
   * Espejo SQL de `resolveCancelCashReversal`: el canal se filtra en la
   * consulta (nunca desde el include). Un pago sin relación de método (NULL)
   * no iguala `cash`, así que el `NOT` lo trae con `method_type: null` y
   * deriva a reembolso (fail closed, igual que la política de
   * `order-cancellation-policy.util.ts`). `refunded` no genera pierna: su
   * dinero ya volvió por su propio carril.
   */
  private async resolveCancelNonCashLegs(order: {
    payments: { id: number; state: string }[];
  }, tx: Prisma.TransactionClient | StorePrismaService): Promise<{ payment_id: number; amount: Prisma.Decimal; withheld_amount: Prisma.Decimal; method_type: string | null }[]> {
    const receivedIds = order.payments
      .filter((p) => p.state === 'succeeded' || p.state === 'captured')
      .map((p) => p.id);
    if (receivedIds.length === 0) {
      return [];
    }

    const rows = await tx.payments.findMany({
      where: {
        id: { in: receivedIds },
        OR: [
          {
            NOT: {
              store_payment_method: {
                system_payment_method: { type: { in: CASH_METHOD_ENUM_VALUES } },
              },
            },
          },
          // QUI-1194: deposit advances are non-cash legs whatever method they carry.
          { transaction_id: { contains: '-ADVANCE-' } },
        ],
      },
      select: {
        id: true,
        amount: true,
        withheld_amount: true,
        transaction_id: true,
        paid_at: true,
        gateway_response: true,
        store_payment_method: {
          select: { system_payment_method: { select: { type: true } } },
        },
      },
    });
    return rows
      .filter(
        (row) =>
          isDepositAdvancePayment(row.transaction_id) ||
          !(CASH_METHOD_ENUM_VALUES as readonly string[]).includes(
            row.store_payment_method?.system_payment_method?.type ?? '',
          ),
      )
      .map((row) => ({
      payment_id: row.id,
      // QUI-1287: el sobrante «Por conciliar» no es de la venta. Ya está en los
      // libros como saldo a favor del cliente y sigue visible en el pago.
      amount: new Prisma.Decimal(row.amount as any).minus(creditUnappliedAmount(row)),
      withheld_amount: paymentWithheldDecimal(row),
      // A deposit advance reads as method-less (as before it carried the deposit's method).
      method_type: isDepositAdvancePayment(row.transaction_id)
        ? null
        : (row.store_payment_method?.system_payment_method?.type ?? null),
    }));
  }

  /**
   * cod-auto-invoicing S5 — emite una nota crédito TOTAL (solo
   * `related_invoice_id`: sin líneas ni reembolso) por cada factura de venta
   * `accepted` de la orden que aún no tiene su nota `accepted`. Reutiliza un
   * borrador en vez de crear otro y no duplica una nota ya validada o enviada
   * a la DIAN (esa la termina la cola de reintentos). Los errores de facturación se propagan tal cual al operador.
   */
  private async issueCancellationCreditNotes(
    order: { id: number; store_id: number; order_number?: string | null },
    reason: string,
  ): Promise<void> {
    const acceptedInvoices = await this.prisma.invoices.findMany({
      where: {
        order_id: order.id,
        store_id: order.store_id,
        invoice_type: 'sales_invoice',
        status: 'accepted',
      },
      select: { id: true, invoice_number: true, accounting_entity_id: true },
    });
    if (acceptedInvoices.length === 0) return;
    // Resolución perezosa: InvoicingModule ya depende de órdenes; inyectarlo en
    // el constructor cerraría un ciclo de providers (patrón de TableSessions).
    if (!this.moduleRef) return;
    const { CreditNotesService: CreditNotesToken } = require('../../invoicing/credit-notes/credit-notes.service') as typeof import('../../invoicing/credit-notes/credit-notes.service');
    const creditNotes = this.moduleRef.get(CreditNotesToken, { strict: false });

    // Release review #989, finding 3: two concurrent cancellations would each
    // create and issue their own total note. The lock serializes them; the
    // loser gets a typed 409 and its retry finds the winner's note.
    await this.withOrderFiscalNoteLock(order.id, async () => {
      for (const invoice of acceptedInvoices) {
        const notes = await this.prisma.invoices.findMany({
          where: {
            related_invoice_id: invoice.id,
            accounting_entity_id: invoice.accounting_entity_id,
            invoice_type: 'credit_note',
          },
          orderBy: { id: 'desc' },
          select: { id: true, status: true },
        });
        // `validated` = el envío falló y la cola de reintentos la transmitirá:
        // re-validarla choca con la máquina de estados (validated → validated).
        if (notes.some((n) => ['accepted', 'sent', 'validated'].includes(n.status))) continue;
        const pending = notes.find((n) => n.status === 'draft');
        const noteId =
          pending?.id ??
          (
            await creditNotes.createCreditNote({
              related_invoice_id: invoice.id,
              reason: `Anulación de la orden ${order.order_number ?? `#${order.id}`}: ${reason}`,
            })
          ).id;
        await creditNotes.issueNote(noteId);
        this.logger.log(
          `[cancel credit note] order=${order.id} invoice=${invoice.id} note=${noteId}`,
        );
      }
    });
  }

  /**
   * QUI-1311 — cancelar una orden sin ítems activos devuelve el resto (envío,
   * propina) aunque a la factura le falte nota crédito, en parte o toda. No
   * bloquea: avisa cuánto queda facturado sin acreditar, también si la DIAN aún
   * no responde (puede aceptarla después). Corre después del commit, así que nunca
   * falla la cancelación.
   */
  private async uncreditedInvoiceWarnings(order: {
    id: number;
    store_id: number;
  }): Promise<string[]> {
    try {
      const invoices = await findUncreditedInvoices(this.prisma, order);
      return invoices.map(({ id, invoice_number, amount, in_progress }) => {
        const value = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(amount);
        if (in_progress) {
          return `La factura ${invoice_number ?? `#${id}`} por $${value} sigue en trámite con la DIAN. Si la acepta, emite su nota crédito desde Facturación.`;
        }
        return `La factura ${invoice_number ?? `#${id}`} todavía tiene $${value} sin nota crédito. Emítela desde Facturación.`;
      });
    } catch (error) {
      this.logger.error(
        `Order #${order.id}: no se pudo revisar el saldo facturado sin nota crédito`,
        (error as Error).stack,
      );
      return [];
    }
  }

  /**
   * Serializes fiscal note emission per order (cancellation credit note,
   * adjustment notes of an edited invoiced order). Transaction-scoped advisory
   * lock held while `work` runs on its own connections: it touches no row, so
   * the DIAN call inside never deadlocks against the order or invoice locks.
   * Non-blocking — a concurrent caller fails fast with a typed 409 instead of
   * holding a pooled connection for the length of another DIAN round trip.
   */
  private async withOrderFiscalNoteLock<T>(orderId: number, work: () => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext('order_fiscal_note'), ${orderId}::int) AS locked
        `;
        if (!row?.locked) {
          throw new VendixHttpException(ErrorCodes.ORD_FISCAL_NOTE_IN_PROGRESS_001, undefined, {
            order_id: orderId,
          });
        }
        return work();
      },
      { maxWait: 5_000, timeout: 120_000 },
    );
  }

  /**
   * ADR-12 — gate fiscal ANTES de mutar: cada factura electrónica de venta
   * `accepted` de la orden exige su nota crédito `accepted` correspondiente.
   * El `where` de la nota espeja `credit-notes.service.ts` (solo las
   * `accepted` acreditan: un borrador no satisface a la DIAN).
   */
  private async assertNoBlockingFiscalInvoice(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ): Promise<void> {
    const acceptedInvoices = await tx.invoices.findMany({
      where: {
        order_id: orderId,
        store_id: storeId,
        invoice_type: 'sales_invoice',
        status: 'accepted',
      },
      select: { id: true, invoice_number: true, accounting_entity_id: true },
    });
    for (const invoice of acceptedInvoices) {
      const note = await tx.invoices.findFirst({
        where: {
          related_invoice_id: invoice.id,
          accounting_entity_id: invoice.accounting_entity_id,
          invoice_type: 'credit_note',
          status: 'accepted',
        },
        select: { id: true },
      });
      if (!note) {
        throw new VendixHttpException(
          ErrorCodes.ORD_CANCEL_CREDIT_NOTE_REQUIRED_001,
          `La orden tiene la factura electrónica ${invoice.invoice_number ?? `#${invoice.id}`} aceptada por la DIAN: emite primero su nota crédito y luego cancela.`,
          { invoice_id: invoice.id, invoice_number: invoice.invoice_number },
        );
      }
    }
  }

  /**
   * ADR-12 — anula el saldo CxC no cobrado de la orden y devuelve las piernas
   * de reembolso por cada abono real. Corre in-tx bajo el lock de ciclo de
   * vida (el mismo que `registerPayment` toma primero), así que ningún abono
   * tardío puede colarse después del void.
   *
   * Fórmula espejo de `AccountsReceivableService.registerPayment`: el saldo
   * vive como `original - paid - cancelled`; aquí el remanente no cobrado se
   * mueve a `cancelled_amount` y el `balance` queda en 0 con estado
   * `cancelled`. Las AR `written_off` no se retocan (su saldo ya se absorbió
   * como pérdida) ni las ya `cancelled` (terminal).
   *
   * Dedupe: un abono cobrado vía un pago que ya genera pierna propia (o
   * cash-out) no genera pierna de abono — el pago manda y el dinero es uno
   * solo. `coveredPaymentIds` trae exactamente esos pagos.
   */
  private async voidOrderCreditBalances(
    tx: Prisma.TransactionClient,
    order: {
      id: number;
      store_id: number;
      payments: ReadonlyArray<{ id: number; state: string; gateway_response?: unknown }>;
    },
    reason: string,
    coveredPaymentIds: Set<number>,
  ): Promise<CancellationPendingLeg[]> {
    const ars = await tx.accounts_receivable.findMany({
      where: {
        source_id: order.id,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
      },
      include: {
        ar_payments: {
          orderBy: { id: 'asc' },
          include: { refunds: { select: { state: true } } },
        },
      },
    });
    const isReturned = returnedAbonoFilter(order.payments);
    const gatewayReturnedIds = new Set(
      order.payments.filter((payment) => payment.state === 'refunded').map((payment) => payment.id),
    );
    const legs: CancellationPendingLeg[] = [];
    for (const ar of ars) {
      for (const abono of ar.ar_payments) {
        if (abono.payment_id != null && coveredPaymentIds.has(abono.payment_id)) {
          continue;
        }
        // QUI-1361: una venta reactivada conserva en Cartera los abonos que su
        // cancelación anterior ya devolvió.
        if (isReturned(abono)) continue;
        // Devuelto por la pasarela con la venta activa: ese dinero ya salió.
        if (abono.payment_id != null && gatewayReturnedIds.has(abono.payment_id)) continue;
        legs.push({
          ar_payment_id: abono.id,
          amount: new Prisma.Decimal(abono.amount as any),
          method_label: `abono CxC #${abono.id}${abono.payment_method ? ` (${abono.payment_method})` : ''}`,
          method_type: abono.payment_method ?? null,
          ...(!abono.payment_method && abono.reference?.startsWith(SURPLUS_ABONO_REFERENCE)
            ? { customer_credit: true }
            : {}),
        });
      }
      if (ar.status === 'cancelled' || ar.status === 'written_off') {
        continue;
      }
      const uncollected = new Prisma.Decimal(ar.balance as any);
      const voided = uncollected.greaterThan(0) ? uncollected : new Prisma.Decimal(0);
      await tx.accounts_receivable.update({
        where: { id: ar.id },
        data: {
          cancelled_amount: new Prisma.Decimal(ar.cancelled_amount as any).plus(voided),
          balance: 0,
          status: 'cancelled',
          cancelled_at: new Date(),
          cancellation_reason: reason,
          updated_at: new Date(),
        },
      });
    }
    // Cuotas pendientes → `cancelled` con remanente en 0 (mismo conjunto que
    // `registerPayment` considera cobrable). Las `paid` quedan como historia:
    // su dinero viaja en los reembolsos de abonos.
    await tx.order_installments.updateMany({
      where: {
        order_id: order.id,
        state: { in: ['pending', 'partial', 'overdue'] },
      },
      data: { state: 'cancelled', remaining_balance: 0, updated_at: new Date() },
    });
    return legs;
  }

  /**
   * QUI-1361 — inverso de {@link voidOrderCreditBalances} al reactivar la venta:
   * Cartera y las cuotas vuelven a deber lo que la orden conservó pendiente. Lo
   * ya devuelto al cancelar no se revive: deja de contar como pagado en la orden
   * y tampoco se vuelve a cobrar. Lo condonado y lo castigado siguen igual. Corre
   * con la orden bloqueada.
   */
  private async restoreCreditOnReactivation(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number; total_paid?: unknown; remaining_balance?: unknown },
  ): Promise<void> {
    // Con saldo 0 no hay deuda que revivir, pero lo devuelto sí deja de contar
    // como pagado (último paso).
    const remainingCents = Math.max(toCents(order.remaining_balance), 0);

    // Las cuotas se pagan de la primera en adelante: lo pendiente se reparte
    // desde la última.
    const installments = await tx.order_installments.findMany({
      where: { order_id: order.id, state: 'cancelled' },
      orderBy: { installment_number: 'desc' },
    });
    let owedCents = remainingCents;
    let nextDueDate: Date | null = null;
    for (const row of installments) {
      const paidCents = toCents(row.amount_paid);
      const backCents = Math.min(toCents(row.amount) - paidCents, owedCents);
      if (backCents <= 0) continue;
      owedCents -= backCents;
      nextDueDate = row.due_date;
      await tx.order_installments.update({
        where: { id: row.id },
        data: {
          remaining_balance: fromCents(backCents),
          state: paidCents > 0 ? 'partial' : 'pending',
          updated_at: new Date(),
        },
      });
    }

    const receivables = await tx.accounts_receivable.findMany({
      where: {
        source_id: order.id,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
      },
      orderBy: { id: 'asc' },
    });
    let missingCents =
      remainingCents - receivables.reduce((sum, ar) => sum + toCents(ar.balance), 0);
    for (const ar of receivables) {
      if (ar.status !== 'cancelled') continue;
      const backCents = Math.min(toCents(ar.cancelled_amount), missingCents);
      if (backCents <= 0) continue;
      missingCents -= backCents;
      await tx.accounts_receivable.update({
        where: { id: ar.id },
        data: {
          cancelled_amount: fromCents(toCents(ar.cancelled_amount) - backCents),
          balance: fromCents(toCents(ar.balance) + backCents),
          // El vencimiento lo pone el proceso diario.
          status: toCents(ar.paid_amount) > 0 ? 'partial' : 'open',
          cancelled_at: null,
          cancellation_reason: null,
          ...(nextDueDate ? { due_date: nextDueDate } : {}),
          updated_at: new Date(),
        },
      });
    }

    const payments = await tx.payments.findMany({
      where: { order_id: order.id },
      select: { id: true, state: true, amount: true, paid_at: true, gateway_response: true },
    });
    const { total } = await this.sumCreditStillPaidInTx(
      tx,
      { id: order.id, store_id: order.store_id, payments },
      [],
    );
    if (toCents(total) < toCents(order.total_paid)) {
      await tx.orders.update({
        where: { id: order.id },
        data: { total_paid: total, updated_at: new Date() },
      });
    }
  }

  /**
   * Registra en caja el egreso de una venta cancelada que ya estaba cobrada en
   * efectivo.
   *
   * NO ES BEST-EFFORT MUDO. El anti-ejemplo vivo es
   * `RefundFlowService.recordRefundCashRegisterMovement`
   * (refund-flow.service.ts:842): `catch {}` adentro y `.catch(() => {})` en el
   * llamador — dos mordazas en serie que vuelven indistinguible el egreso
   * escrito del egreso perdido. Aquí cada rama que NO escribe el movimiento
   * deja constancia: log de error y fila de auditoría contra la orden
   * (`order.cancel.cash_out_unrecorded`), con el monto y los pagos implicados
   * para que el faltante del arqueo tenga causa y no haya que reconstruirla.
   *
   * Tampoco relanza, y es deliberado: la cancelación ya hizo commit. Un throw
   * aquí le diría al operador que falló lo que sí ocurrió, y su reintento
   * chocaría contra el 400 de `CANCELABLE_STATES` (la orden ya está
   * `cancelled`) dejando, otra vez, el egreso sin registrar. La falla se
   * escala, no se propaga.
   */
  private async registerCancelCashOut(
    storeId: number,
    orderId: number,
    orderNumber: string | null,
    reason: string,
    reversal: {
      amount: Prisma.Decimal;
      paymentIds: number[];
      payments: { id: number; amount: Prisma.Decimal }[];
    },
  ): Promise<boolean> {
    const userId = RequestContextService.getUserId();

    try {
      const settings = await this.settingsService.getSettings();
      const cashRegister = (settings as any)?.pos?.cash_register;
      // Módulo de caja apagado: no hay cajón que cuadrar y la venta tampoco
      // registró su movimiento `sale` al cobrar (`recordPayOrderCashMovement`
      // corta en este mismo gate). Escribir sólo el egreso descuadraría una
      // sesión que no existe. No es una falla: no se escala.
      if (!cashRegister?.enabled) {
        return true;
      }

      // QUI-893 r2 — solo sale del cajón el efectivo que entró al cajón. Un
      // pago en efectivo sin `sale` (cobrado con la caja apagada) no tiene
      // billete en ninguna sesión: un egreso descuadraría el arqueo. No es
      // una falla: el reembolso contable sigue su curso.
      const inDrawer = await this.cashPaymentIdsInDrawer(
        orderId,
        reversal.payments.map((pay) => pay.id),
      );
      const outsideDrawer = reversal.payments.filter((pay) => !inDrawer.has(pay.id));
      if (outsideDrawer.length > 0) {
        this.logger.log(
          `Order #${orderId} cancelled: no cash-out for payments ` +
            `${outsideDrawer.map((pay) => pay.id).join(', ')} (no sale in the cash drawer)`,
        );
      }
      if (outsideDrawer.length === reversal.payments.length) {
        return true;
      }
      if (outsideDrawer.length > 0) {
        const drawerPayments = reversal.payments.filter((pay) => inDrawer.has(pay.id));
        reversal = {
          amount: drawerPayments.reduce(
            (acc, pay) => acc.plus(pay.amount),
            new Prisma.Decimal(0),
          ),
          paymentIds: drawerPayments.map((pay) => pay.id),
          payments: drawerPayments,
        };
      }

      // B17 — cancelación sin usuario (webhook/job): el egreso no se omite ni deja
      // el refund `processing` huérfano; se asienta/encola a nombre del actor
      // del `sale` de cada pago (o del creador de la orden). La lectura va sin
      // scope y filtrada por `storeId`: un webhook no trae contexto de tienda.
      // Sin actor se escala (falla visible), nunca se omite en silencio.
      const actorByPayment = new Map<number, SaleActor>();
      for (const pay of reversal.payments) {
        const actor: SaleActor | null = userId
          ? { user_id: userId, source: 'sale' }
          : await this.movementsService.resolveSaleActor({
              store_id: storeId,
              order_id: orderId,
              payment_ids: [pay.id],
            });
        if (!actor) {
          await this.escalateCancelCashOutFailure(
            orderId,
            reversal,
            'no_user_context',
            userId,
          );
          return false;
        }
        actorByPayment.set(pay.id, actor);
      }

      // Un movimiento `refund` / `order_cancelled` por pago en efectivo, con su
      // `payment_id`. NO emite `cash_register.movement`: el asiento de la salida
      // de caja lo genera `refund.completed` (emitCancellationCashRefund) —
      // exactamente uno por cancelación. Sesión destino: la abierta del
      // operador (B03); sin ella, outbox durable.
      let pending = 0;
      for (const pay of reversal.payments) {
        const outcome =
          await this.movementsService.recordCompensationCashMovementDurable({
            store_id: storeId,
            user_id: actorByPayment.get(pay.id)!.user_id,
            actor_note: actorFallbackNote(actorByPayment.get(pay.id)),
            order_id: orderId,
            payment_id: pay.id,
            amount: Number(pay.amount),
            reference: ORDER_CANCELLED_MOVEMENT_REFERENCE,
            dedupe_key: `${ORDER_CANCELLED_MOVEMENT_REFERENCE}:${orderId}:${pay.id}`,
            notes:
              `Devolución de efectivo por cancelación de la orden ` +
              `${orderNumber ?? `#${orderId}`} (pago #${pay.id}). Motivo: ${reason}`,
          });
        if (outcome.status === 'pending') pending += 1;
      }

      this.logger.log(
        `Order #${orderId} cancelled: cash refund movements for ${reversal.amount.toString()} ` +
          `(payments ${reversal.paymentIds.join(', ')}; ${pending} queued durably)`,
      );
      if (pending > 0) {
        // Encolado durable: no se pierde, pero el operador debe saberlo.
        await this.auditService.log({
          userId: userId ?? undefined,
          action: 'order.cancel.cash_out_queued',
          resource: AuditResource.ORDERS,
          resourceId: orderId,
          metadata: {
            amount: reversal.amount.toString(),
            payment_ids: reversal.paymentIds,
            queued: pending,
          },
        });
      }
      return true;
    } catch (error) {
      await this.escalateCancelCashOutFailure(
        orderId,
        reversal,
        'movement_write_failed',
        userId,
        error,
      );
      return false;
    }
  }

  /**
   * Deja constancia de un egreso de caja que NO se pudo registrar.
   *
   * Usa `AuditService.log` y no `logCustom` porque `userId` es opcional aquí
   * (una cancelación disparada por webhook o por el job de expiración corre sin
   * usuario) y `logCustom` lo exige obligatorio: pasar un `0` de relleno
   * violaría la FK, `log()` se tragaría el error y la constancia se perdería —
   * exactamente lo que este método existe para evitar.
   */
  private async escalateCancelCashOutFailure(
    orderId: number,
    reversal: { amount: Prisma.Decimal; paymentIds: number[] },
    cause: 'no_user_context' | 'no_open_session' | 'movement_write_failed',
    userId?: number,
    error?: unknown,
  ): Promise<void> {
    const amount = reversal.amount.toString();
    this.logger.error(
      `Order #${orderId} cancelled but the cash refund of ${amount} was NOT registered ` +
        `in the cash register (cause=${cause}, payments=${reversal.paymentIds.join(', ')})` +
        (error ? `: ${(error as Error).message}` : ''),
      error instanceof Error ? error.stack : undefined,
    );

    await this.auditService.log({
      userId,
      action: 'order.cancel.cash_out_unrecorded',
      resource: AuditResource.ORDERS,
      resourceId: orderId,
      metadata: {
        cause,
        amount,
        payment_ids: reversal.paymentIds,
        error: error ? (error as Error).message : undefined,
      },
    });
  }

  /**
   * Reactivate a previously cancelled order.
   *
   * Restores the order to its previous state (saved at cancel time in
   * `internal_notes._flow_metadata.previous_state`). When no previous state
   * is recorded (e.g. orders cancelled by PaymentTimeoutCleanupJob, which
   * writes a plain-text internal_notes), falls back to 'pending_payment'
   * because that is the source state for every job-cancelled order.
   *
   * Stock is re-reserved for every order_item that:
   *   - tracks inventory, AND
   *   - is not a service
   *
   * The reservation is BLOCKING (unless the store allows overselling): if any
   * of those items lacks enough stock the whole transaction is rolled back and
   * a 400 is returned listing the missing products. The cancelled payments are left as-is (audit trail).
   *
   * A credit sale also gets its debt back in Cartera and its installments
   * ({@link restoreCreditOnReactivation}).
   */
  private async assertNoLiveRetentionFeeOrder(
    tx: Prisma.TransactionClient,
    internalNotes: string | null,
  ): Promise<void> {
    let retention: { fee_order_id?: unknown; fee_order_number?: unknown } | undefined;
    try {
      retention = internalNotes ? JSON.parse(internalNotes)?._flow_metadata?.retention : undefined;
    } catch {
      return;
    }
    const feeOrderId = Number(retention?.fee_order_id);
    if (!Number.isInteger(feeOrderId) || feeOrderId <= 0) return;
    const feeOrder = await tx.orders.findFirst({
      where: { id: feeOrderId },
      select: { id: true, state: true },
    });
    if (!feeOrder || ['cancelled', 'refunded'].includes(feeOrder.state as string)) return;
    throw new VendixHttpException(
      ErrorCodes.SCHED_RETENTION_REACTIVATE_BLOCKED,
      undefined,
      { fee_order_id: feeOrderId, fee_order_number: retention?.fee_order_number ?? null },
    );
  }

  async reactivateOrder(orderId: number, dto: ReactivateOrderDto) {
    const ALLOWED_TARGET_STATES: OrderState[] = [
      'created',
      'pending_payment',
      'processing',
    ];

    const userId = RequestContextService.getUserId();
    // `order.status_changed` of the state write, published only after the
    // reservation + state write commit together.
    const afterCommit: Array<() => void> = [];

    // QUI-1365: accepted shortages ("Permitir sobreventa"), returned as
    // `stock_warnings` like every other oversell path.
    const stockWarnings: InsufficientStockItem[] = [];

    const reactivated = await this.prisma.$transaction(async (tx) => {
      // 0. Lock the order row before reading its state: two simultaneous
      // reactivations both saw `cancelled` and reserved the stock twice.
      const scoped = await tx.orders.findFirst({
        where: { id: orderId },
        select: { store_id: true },
      });
      if (!scoped) {
        throw new NotFoundException(`Order #${orderId} not found`);
      }
      await lockOrderLifecycle(tx, orderId, scoped.store_id);

      // 1. Load order with items + products (track_inventory, product_type) + variants.
      const order = await tx.orders.findFirst({
        where: { id: orderId },
        include: {
          stores: { select: { industries: true } },
          payments: { select: { gateway_response: true } },
          order_items: {
            include: {
              products: {
                select: {
                  id: true,
                  name: true,
                  track_inventory: true,
                  product_type: true,
                  requires_serial_numbers: true,
                  is_combo: true,
                },
              },
              product_variants: {
                select: { id: true, name: true, track_inventory_override: true },
              },
            },
          },
        },
      });

      if (!order) {
        throw new NotFoundException(`Order #${orderId} not found`);
      }

      // QUI-1063 — una orden nacida de una reserva de hotel (folio) no se
      // reactiva desde Órdenes: su ciclo lo manda la reserva. Reactivarla
      // dejaría la orden y la reserva desincronizadas.
      const reservationFolio = await tx.lodging_folios.findFirst({
        where: { order_id: orderId, store_id: order.store_id },
        select: { reservation_id: true },
      });
      if (reservationFolio) {
        // Sin `detail`: el mensaje queda el devMessage en español del código;
        // la reserva viaja como dato estructurado en `details`.
        throw new VendixHttpException(
          ErrorCodes.ORD_RESERVATION_LOCKED_001,
          undefined,
          { reservation_id: reservationFolio.reservation_id },
        );
      }

      // 2. State guard — only cancelled orders can be reactivated.
      if ((order.state as OrderState) !== 'cancelled') {
        throw new VendixHttpException(
          ErrorCodes.ORD_STATUS_001,
          `Cannot reactivate order in state '${order.state}'. ` +
            `Reactivation is only allowed from 'cancelled'.`,
        );
      }

      assertNotReturningAddi(order);

      // QUI-1341 — otra venta la reemplazó: reactivarla reviviría la deuda anulada.
      if (order.payment_form === '2' && (await findOrderLinks(tx, orderId)).continues_in) {
        throw new VendixHttpException(ErrorCodes.ORD_REACTIVATE_REPLACED_001);
      }

      // 3. Resolve target state from previous_state metadata.
      let targetState: OrderState = 'pending_payment';
      let couponReleased = false;
      if (order.internal_notes) {
        try {
          const parsed = JSON.parse(order.internal_notes);
          couponReleased = parsed?._flow_metadata?.coupon_use_released === true;
          const previous = parsed?._flow_metadata?.previous_state;
          if (
            typeof previous === 'string' &&
            (ALLOWED_TARGET_STATES as string[]).includes(previous)
          ) {
            targetState = previous as OrderState;
          }
        } catch {
          // Not JSON (e.g. job-cancelled orders): keep fallback 'pending_payment'.
        }
      }

      // QUI-1015 — a cancellation that retained part of the advance left a paid
      // and invoiced `GR-<id>` order. Reactivating while it is alive would charge
      // the customer the reservation fee AND the order: void it first.
      await this.assertNoLiveRetentionFeeOrder(tx, order.internal_notes);

      // QUI-1406 — el pedido vuelve con su descuento: gasta otra vez el cupón.
      if (couponReleased) await retakeOrderCouponUse(tx, order);
      // QUI-1492 — y su premio, si sigue libre; si no, dice por qué y no se reactiva.
      if (order.coupon_id) {
        await claimLoyaltyRewardInTx(tx, {
          coupon_id: order.coupon_id,
          order_id: orderId,
          user_id: userId ?? null,
          settled: false,
        });
      }

      // QUI-1361 — the debt comes back with the sale, once: a second click waits
      // for the lock taken above and finds the order already reactivated.
      if (order.payment_form === '2') {
        await this.restoreCreditOnReactivation(tx, order);
      }

      // 4. Re-reserve stock (BLOCKING). QUI-1365: with "Permitir sobreventa" a
      // shortage does not block, same as selling; serialized products still
      // need units in stock.
      const inventoryPolicy = await this.stockValidator?.resolveInventoryPolicy(
        order.store_id,
        tx,
      );
      // Total asked per product and variant, with what there was before this
      // order reserved anything: the refusal must name what is really needed.
      const asked = new Map<
        string,
        { product_id: number; product_name: string; available: number; required: number; short: boolean }
      >();

      // QUI-1365: reserve exactly what delivery will deduct, with the same
      // rules as the sale (real pack units; no cancelled, delivered or kitchen
      // lines). A `production` line counts only if its goods already exist.
      const isRestaurant = storeIsRestaurant((order as any).stores?.industries);
      const productionOrders: Array<{
        product_id: number;
        product_variant_id: number | null;
        status: string;
      }> = order.order_items.some((item) => !lineConsumesOwnStock(item))
        ? await tx.production_orders.findMany({
            where: { order_id: orderId, status: { not: 'cancelled' } },
            select: { product_id: true, product_variant_id: true, status: true },
          })
        : [];

      // Outside restaurants a combo deducts the products it includes, never its
      // own stock (`loadComboLeaves` returns nothing for restaurants).
      const comboLeavesById = await loadComboLeaves(
        tx,
        order.store_id,
        order.order_items.flatMap((item) =>
          item.product_id != null && item.products?.is_combo === true
            ? [item.product_id]
            : [],
        ),
      );

      for (const item of order.order_items) {
        const comboLeaves =
          item.product_id != null && lineConsumesOwnStock(item)
            ? comboLeavesById.get(item.product_id)
            : undefined;
        const demands = comboLeaves
          ? this.collectComboReservationDemand(item, comboLeaves)
          : this.collectDraftReservationDemand(
              { order_items: [item] },
              isRestaurant,
              (line) =>
                findProductionOrderForLine(productionOrders, line)?.status === 'completed',
            );

        // Serialized products need units in stock, like when selling them.
        const allowOversell =
          inventoryPolicy?.allowOversell === true &&
          item.products?.requires_serial_numbers !== true;

        for (const demand of demands) {
          const required = demand.demand;
          // Same split across sellable locations as the sale and the delivery.
          const allocation = await this.sellableStockAllocator!.allocateForLine(
            order.store_id,
            demand.product_id,
            demand.product_variant_id,
            required,
            [],
            tx,
            { orderId },
          );
          const askedKey = `${demand.product_id}-${demand.product_variant_id ?? 'base'}`;
          const total = asked.get(askedKey) ?? {
            product_id: demand.product_id,
            product_name: demand.product_name,
            available: allocation.available,
            required: 0,
            short: false,
          };
          total.required += required;
          asked.set(askedKey, total);
          let slices = allocation.slices;
          if (allocation.shortfall > 0) {
            if (!allowOversell) {
              total.short = true;
              continue;
            }
            // Two lines of the same product are one notice with the total.
            const variantId = demand.product_variant_id ?? null;
            const noticed = stockWarnings.find(
              (w) => w.product_id === demand.product_id && w.product_variant_id === variantId,
            );
            if (noticed) {
              noticed.requested += required;
            } else {
              stockWarnings.push({
                product_id: demand.product_id,
                product_variant_id: variantId,
                product_name: demand.product_name,
                kind: 'product',
                requested: required,
                available: allocation.available,
              });
            }
            slices = this.sellableStockAllocator!.absorbShortfall(
              allocation,
              allocation.slices[0]?.location_id ??
                allocation.restricted_location_ids?.[0] ??
                (await this.stockLevelManager.getDefaultLocationForProduct(
                  demand.product_id,
                  demand.product_variant_id,
                  tx,
                )),
            );
          }

          for (const slice of slices) {
            await this.stockLevelManager.reserveStock(
              demand.product_id,
              demand.product_variant_id,
              slice.location_id,
              slice.quantity,
              'order',
              orderId,
              userId,
              // Availability was just verified above; `reserveStock` still
              // refuses to go negative unless the store allows it.
              false,
              tx,
              undefined, // expires_at
              false, // skip_reservation
              undefined, // quantity already expressed in stock units
              allowOversell, // allow_negative_available
            );
          }
        }
      }

      const missing = [...asked.values()]
        .filter((total) => total.short)
        .map(({ short: _short, ...total }) => total);
      if (missing.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.ORD_VALIDATE_001,
          `No se puede reactivar el pedido: faltan unidades de ${missing
            .map((m) => `${m.product_name} (necesita ${m.required}, hay ${m.available})`)
            .join(', ')}.`,
          { missing },
        );
      }

      // 5. Transition cancelled -> targetState. validateTransition enforces
      // the new VALID_TRANSITIONS row added in this same plan.
      this.validateTransition('cancelled', targetState);

      // Same tx as the reservation above: a second transaction here took
      // another pool connection while this one stayed open (not atomic and,
      // under load, this one expired waiting).
      const updatedOrder = await this.updateOrderState(
        orderId,
        targetState,
        {
          reactivated_at: new Date(),
          reactivation_reason: dto.reason,
          ...(couponReleased ? { coupon_use_released: false } : {}),
        },
        { inTx: { tx, afterCommit }, creditReactivation: true },
      );

      this.logger.log(
        `Order #${orderId} reactivated to '${targetState}': ${dto.reason ?? '(no reason)'}`,
      );

      return updatedOrder;
    }, { timeout: 20_000, maxWait: 5_000 });

    for (const publish of afterCommit) publish();
    // QUI-1361: la venta a crédito vuelve a contabilidad por lo que reversó su
    // cancelación.
    const creditOrganizationId = RequestContextService.getOrganizationId();
    if (reactivated?.payment_form === '2' && creditOrganizationId) {
      this.eventEmitter.emit('credit_sale.reactivated', {
        order_id: orderId,
        order_number: reactivated.order_number,
        organization_id: creditOrganizationId,
        store_id: reactivated.store_id,
        user_id: userId,
      });
    }
    if (stockWarnings.length === 0) return reactivated;
    this.logger.warn(
      `Sobreventa permitida — orden #${orderId} reactivada sin stock suficiente: ${stockWarnings
        .map((w) => `${w.product_name} (requiere ${w.requested}, disponible ${w.available})`)
        .join('; ')}`,
    );
    return { ...reactivated, stock_warnings: stockWarnings };
  }

  /**
   * Auto-finish orders that have been delivered for more than 24 hours
   * Called by the scheduled job
   * Note: Uses updated_at as proxy for delivered_at since that field isn't in schema
   */
  async autoFinishDeliveredOrders(): Promise<number> {
    const now = new Date();
    const cutoff24h = new Date(now);
    cutoff24h.setHours(cutoff24h.getHours() - 24);
    const cutoff4h = new Date(now);
    cutoff4h.setHours(cutoff4h.getHours() - 4);

    // Pass 1 — Ecommerce / retail (24h):
    // Orders in 'delivered' for >24h, EXCLUDING restaurant-POS orders (those
    // are handled by pass 2 with a shorter 4h window). A restaurant-POS order
    // is a counter sale (`isCounterSale`) AND has at least one kitchen ticket.
    const ecommerceOrders = await this.prisma.orders.findMany({
      where: {
        state: 'delivered',
        updated_at: { lte: cutoff24h },
        // QUI-1507 — una hoja sin platos no convierte la venta en una de cocina.
        NOT: { ...COUNTER_SALE_WHERE, kitchen_tickets: { some: { items: { some: {} } } } },
      },
      select: { id: true },
    });

    // Pass 2 — Restaurant-POS (4h):
    // POS orders with kitchen tickets that have been paid+fired ('processing')
    // or already handed off ('delivered') for >4h. These auto-finish faster
    // because the seat is long gone; the operator rarely taps "Finalizar".
    //
    // EXCEPCION DOMICILIO: un pedido a domicilio en `processing` con cocina
    // terminada esta ESPERANDO despacho (ver `markKitchenOrderDelivered`).
    // Auto-finalizarlo a las 4h cerraria la orden sin remision ni entrega y
    // dejaria el detalle sin flujo de despacho. Solo se auto-finaliza cuando
    // ya paso por entrega (`delivered`).
    const restaurantOrders = await this.prisma.orders.findMany({
      where: {
        ...COUNTER_SALE_WHERE,
        kitchen_tickets: { some: { items: { some: {} } } },
        state: { in: ['processing', 'delivered'] },
        updated_at: { lte: cutoff4h },
        NOT: [
          { delivery_type: 'home_delivery', state: 'processing' },
          // QUI-1012: a scheduled order (POS or scheduled later from the
          // detail) keeps its kitchen tickets from the sale; it stays open
          // while its schedule is active (not delivered / cancelled / no-show)
          // and up to 4h after its slot ends, instead of closing 4h after the
          // sale or as soon as the slot starts. A forgotten schedule still
          // closes 4h after its slot.
          {
            state: 'processing',
            fulfillment_schedule: {
              is: {
                status: { notIn: ['delivered', 'cancelled', 'no_show'] },
                scheduled_end: { gt: cutoff4h },
              },
            },
          },
        ],
      },
      select: { id: true },
    });

    // Merge by id so an order matched by both passes (defensive) is finished once.
    const idsToFinish = new Set<number>([
      ...ecommerceOrders.map((o) => o.id),
      ...restaurantOrders.map((o) => o.id),
    ]);

    // Saldo pendiente no-crédito: `updateOrderState` las rechazaría con
    // ORD_FINISH_UNPAID_BALANCE_001, así que ni se intentan (sin error).
    let skippedUnpaid = 0;
    if (idsToFinish.size > 0) {
      const candidates = await this.prisma.orders.findMany({
        where: { id: { in: [...idsToFinish] } },
        select: {
          id: true,
          grand_total: true,
          tip_amount: true,
          remaining_balance: true,
          payment_form: true,
          active_financial_split_id: true,
          payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
          state: true,
          order_items: {
            select: { cancelled_at: true, quantity: true, refunded_qty: true },
          },
        },
      });
      for (const candidate of candidates ?? []) {
        // QUI-1311 — sin ítems activos la orden no se cierra sola: finalizarla
        // le quitaría «Cancelar» y «Modificar» (y dejaría viva la deuda de un
        // crédito, que solo se anula al cancelar).
        if (isEmptiedOrder(candidate)) {
          idsToFinish.delete(candidate.id);
          continue;
        }
        if (getUnpaidBalanceForFinish(candidate) > 0.01) {
          idsToFinish.delete(candidate.id);
          skippedUnpaid++;
        }
      }
    }
    if (skippedUnpaid > 0) {
      this.logger.debug(
        `Auto-finish omitted ${skippedUnpaid} order(s) with unpaid balance`,
      );
    }

    let finishedCount = 0;
    for (const orderId of idsToFinish) {
      try {
        // F2-guard (AUTOMATIC path): SKIP — never auto-finish an order that
        // still has undelivered kitchen items. We do not throw; the order is
        // simply left for a later cycle (the cutoff query will pick it up
        // again once the kitchen delivers). Restaurant-POS orders sit in
        // `processing` precisely while the KDS works on them.
        if (await this.hasPendingKitchenItems(orderId)) {
          this.logger.log(
            `Order #${orderId} skipped by auto-finish: kitchen items still pending.`,
          );
          continue;
        }
        // updateOrderState enforces VALID_TRANSITIONS; both 'delivered' and
        // 'processing' allow the move to 'finished'. The auto_finished/
        // auto_finished_at metadata is preserved in internal_notes as before.
        await this.updateOrderState(
          orderId,
          'finished',
          {
            auto_finished: true,
            auto_finished_at: new Date().toISOString(),
          },
          { source: 'job' },
        );
        finishedCount++;
        this.logger.log(`Order #${orderId} auto-finished`);
      } catch (error) {
        this.logger.error(
          `Failed to auto-finish order #${orderId}: ${error.message}`,
        );
      }
    }

    if (finishedCount > 0) {
      this.logger.log(`Auto-finished ${finishedCount} orders`);
    }

    return finishedCount;
  }

  /**
   * Distributes a credit payment over the order's installments: the explicitly
   * requested installment first (if it belongs to the order), then the pending
   * / partial / overdue ones by ascending installment number. Shared by
   * `registerCreditPayment` (cashier, cash-session gated) and
   * `applyDispatchCodPayment` (route collection, no cash-session gate).
   * Runs inside the caller's transaction; never touches orders/payments/AR.
   */
  private async allocateCreditPaymentToInstallments(
    tx: any,
    orderId: number,
    paymentAmount: number,
    installmentId?: number,
  ): Promise<void> {
    let remainingPayment = paymentAmount;
    if (installmentId) {
      const installment = await tx.order_installments.findFirst({
        where: { id: installmentId, order_id: orderId },
      });
      // Una cuota ya pagada o condonada no recibe el abono ni cambia de estado:
      // pasa completo a las siguientes.
      if (installment && Number(installment.remaining_balance) > 0) {
        const payable = Math.min(remainingPayment, Number(installment.remaining_balance));
        const newPaid = Number(installment.amount_paid) + payable;
        const newInstBalance = Number(installment.remaining_balance) - payable;
        await tx.order_installments.update({
          where: { id: installment.id },
          data: {
            amount_paid: Math.round(newPaid * 100) / 100,
            remaining_balance: Math.round(Math.max(newInstBalance, 0) * 100) / 100,
            state: newInstBalance <= 0.01 ? 'paid' : 'partial',
            paid_at: newInstBalance <= 0.01 ? new Date() : null,
          },
        });
        remainingPayment -= payable;
      }
    }

    if (remainingPayment > 0.01) {
      const pendingInstallments = await tx.order_installments.findMany({
        where: {
          order_id: orderId,
          state: { in: ['pending', 'partial', 'overdue'] },
        },
        orderBy: { installment_number: 'asc' },
      });
      for (const installment of pendingInstallments) {
        if (remainingPayment <= 0.01) break;
        const payable = Math.min(remainingPayment, Number(installment.remaining_balance));
        const newPaid = Number(installment.amount_paid) + payable;
        const newInstBalance = Number(installment.remaining_balance) - payable;
        await tx.order_installments.update({
          where: { id: installment.id },
          data: {
            amount_paid: Math.round(newPaid * 100) / 100,
            remaining_balance: Math.round(Math.max(newInstBalance, 0) * 100) / 100,
            state: newInstBalance <= 0.01 ? 'paid' : 'partial',
            paid_at: newInstBalance <= 0.01 ? new Date() : null,
          },
        });
        remainingPayment -= payable;
      }
    }
  }

  /**
   * Abono a una venta a crédito (`payment_form = '2'`), parcial o total, con uno
   * o varios métodos (QUI-1287). El contrato escalar es un abono de un tramo.
   *
   *  - Los tramos inmediatos entran en UNA transacción: todos o ninguno.
   *  - El tramo en línea (Wompi) queda `pending`: reserva cupo del saldo, pero
   *    solo lo baja `settleOnlineCreditPayment` cuando la pasarela lo aprueba.
   *  - Con `idempotency_key`, repetir el envío devuelve el abono ya registrado.
   */
  async registerCreditPayment(orderId: number, dto: PayOrderDto) {
    // Gate único de caja: el abono es un cobro y exige sesión de quien cobra.
    // Antes de cualquier lectura/escritura para no crear el pago.
    await this.sessionsService.assertSessionForSales(
      RequestContextService.getUserId(),
    );

    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        stores: { select: { id: true, name: true, store_code: true } },
        payments: true,
        order_installments: { orderBy: { installment_number: 'asc' } },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }
    assertNoActiveFinancialSplit(order);
    await this.assertNotEmptied(this.prisma, orderId);

    // Validate it's a credit order
    if (order.payment_form !== '2') {
      throw new BadRequestException('This order is not a credit sale');
    }

    const attempt = this.buildCreditPaymentAttempt(orderId, dto);
    if (attempt) {
      const previous = (order.payments ?? []).find(
        (row) => row.financial_idempotency_key === attempt.key,
      );
      if (previous) return this.replayCreditPayment(orderId, previous, attempt);
    }
    assertCreditSaleTakesPayments(order);

    let remainingBalance = Number(order.remaining_balance);
    if (remainingBalance <= 0) {
      throw new BadRequestException('This order has no remaining balance');
    }

    if (order.service_session_id != null) {
      const budget = await this.prisma.service_budgets.findFirst({
        where: { store_id: order.store_id, session_id: order.service_session_id },
        orderBy: { version: 'desc' },
        select: { amount: true, currency: true, is_system: true },
      });
      const authorizedTotal = new Prisma.Decimal(order.grand_total).minus(
        order.tip_amount ?? 0,
      );
      if (serviceBudgetBlocks(budget, order.currency, authorizedTotal)) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_BUDGET_001,
          'No se puede registrar el abono: el total de la orden supera el presupuesto vigente o su moneda no coincide.',
          { order_id: orderId, service_session_id: order.service_session_id },
        );
      }
    }

    // Validate payment methods
    const isCombined = (dto.payments?.length ?? 0) > 0;
    const methodsById = new Map<number, CreditLegMethod>();
    for (const methodId of new Set(
      isCombined
        ? dto.payments!.map((leg) => leg.store_payment_method_id)
        : [dto.store_payment_method_id],
    )) {
      const method = await this.prisma.store_payment_methods.findFirst({
        where: { id: methodId },
        include: { system_payment_method: true },
      });
      if (!method) {
        throw new NotFoundException('Payment method not found');
      }
      methodsById.set(methodId, method as CreditLegMethod);
    }

    // QUI-1169 r1: a held station deposit pays part of the account before the abono.
    // r4: only PREVIEWED here (read-only); the amount is validated against the
    // balance net of the deposit, and the deposit is applied after the cash and
    // cash-session checks below, so a rejected abono never leaves it applied.
    const heldDepositToApply =
      order.service_session_id != null
        ? await this.previewServiceSessionHeldDeposit(orderId)
        : 0;
    if (heldDepositToApply > 0) {
      remainingBalance = Math.round((remainingBalance - heldDepositToApply) * 100) / 100;
      if (remainingBalance <= 0) {
        throw new BadRequestException('This order has no remaining balance');
      }
    }

    // Lo que ya está por confirmarse en línea reserva saldo: no se vuelve a cobrar.
    const pendingOnlineCents = pendingCreditOnlineCents(order.payments);
    const availableCents = toCents(remainingBalance) - pendingOnlineCents;
    if (availableCents <= 0) {
      throw this.creditExceedsBalanceError(0, remainingBalance, pendingOnlineCents);
    }

    const legs = buildCreditPaymentLegs(
      isCombined
        ? dto.payments!
        : [
            {
              store_payment_method_id: dto.store_payment_method_id,
              amount: dto.amount || fromCents(availableCents),
              amount_received: dto.amount_received || undefined,
              payment_reference: dto.payment_reference,
              bank_account_id: dto.bank_account_id,
            },
          ],
      methodsById,
    );
    const totalCents = sumLegCents(legs);
    // El abono de un solo método conserva su tolerancia histórica de un centavo.
    const toleranceCents = isCombined ? 0 : 1;
    this.assertCreditAmountFits(
      totalCents,
      toCents(remainingBalance),
      pendingOnlineCents,
      toleranceCents,
      isCombined,
    );

    const onlineLeg = legs.find((leg) => leg.kind === 'online');
    const immediateLegs = legs.filter((leg) => leg.kind !== 'online');
    this.assertCreditLegsCanBeProcessed(order, legs, dto);
    const bankAccountIds = await this.resolveCreditLegBankAccounts(
      legs,
      order.store_id,
    );

    // Resolver la sesión fuera del tx es solo una lectura; recordSaleMovement
    // vuelve a validarla y toma el lock canónico dentro del tx antes de pagos.
    const cashSession = await this.resolveCashSessionForSale();

    // La Wallet se vuelve a validar al debitarla; revisarla aquí evita aplicar el
    // anticipo de un abono que se va a rechazar.
    if (heldDepositToApply > 0) {
      await this.assertCreditWalletCovers(order, legs, heldDepositToApply);
    }

    // QUI-1169 r4: every check that can reject this abono has passed; apply the
    // previewed deposit now (its own transaction, capped by the ledger).
    if (heldDepositToApply > 0) {
      const appliedDeposit = await this.applyServiceSessionHeldDeposit(orderId);
      if (Math.round(appliedDeposit * 100) !== Math.round(heldDepositToApply * 100)) {
        throw new BadRequestException(
          'El anticipo de la atención cambió durante el abono. Vuelve a intentarlo.',
        );
      }
    }

    const immediateCents = sumLegCents(immediateLegs);
    let registered: {
      rows: Array<{ payment: any; leg: CreditPaymentLeg; transactionId: string | null }>;
      newRemainingBalance: number;
    };
    try {
      registered = await this.prisma.$transaction(async (tx) => {
        const movements = new Map<CreditPaymentLeg, any>();
        if (cashSession) {
          for (const leg of immediateLegs) {
            movements.set(
              leg,
              await this.recordPayOrderCashMovement(
                order.store_id,
                orderId,
                leg.amount,
                leg.method.system_payment_method.type,
                undefined,
                tx,
                cashSession.id,
                leg.method.system_payment_method.processing_mode,
              ),
            );
          }
        }
        // B29: bloquear la orden y leer el saldo dentro de la tx. Orden de locks
        // igual al cierre de sesión (sesión → orden). La lectura de arriba solo
        // sirvió para validar; el saldo que manda es el bloqueado.
        await tx.$queryRaw`
          SELECT id FROM orders
          WHERE id = ${orderId} AND store_id = ${order.store_id}
          FOR UPDATE
        `;
        if (attempt) {
          // Doble clic simultáneo: el primero ya guardó; deshacer lo de este.
          const previous = await tx.payments.findFirst({
            where: { order_id: orderId, financial_idempotency_key: attempt.key },
          });
          if (previous) throw new CreditPaymentReplay(previous);
        }
        const locked = await tx.orders.findFirst({
          where: { id: orderId, store_id: order.store_id },
          select: {
            state: true,
            payment_form: true,
            total_paid: true,
            remaining_balance: true,
          },
        });
        if (!locked) {
          throw new NotFoundException('Order not found');
        }
        // Otra persona pudo cancelarla o reembolsarla mientras se cobraba.
        assertCreditSaleTakesPayments(locked);
        await this.assertNotEmptied(tx, orderId);
        const lockedRemaining = Number(locked.remaining_balance);
        if (lockedRemaining <= 0) {
          throw new BadRequestException('This order has no remaining balance');
        }
        const lockedPending = pendingCreditOnlineCents(
          await tx.payments.findMany({
            where: {
              order_id: orderId,
              state: { in: [...CREDIT_ONLINE_PENDING_STATES] },
            },
            select: { state: true, amount: true, gateway_response: true },
          }),
        );
        this.assertCreditAmountFits(
          totalCents,
          toCents(lockedRemaining),
          lockedPending,
          toleranceCents,
          isCombined,
        );

        const rows: Array<{ payment: any; leg: CreditPaymentLeg; transactionId: string | null }> = [];
        for (const [index, leg] of legs.entries()) {
          const row = await this.createCreditPaymentLeg(tx, {
            order,
            leg,
            bankAccountId: bankAccountIds.get(leg) ?? null,
            idempotencyKey: index === 0 ? (attempt?.key ?? null) : null,
            attempt,
            installmentId: dto.installment_id ?? null,
          });
          const movement = movements.get(leg);
          if (movement?.id != null) {
            await tx.cash_register_movements.update({
              where: { id: movement.id },
              data: { payment_id: row.payment.id },
            });
          }
          rows.push({ ...row, leg });
        }

        const newRemainingBalance = Math.max(
          fromCents(toCents(lockedRemaining) - immediateCents),
          0,
        );
        if (immediateCents > 0) {
          await tx.orders.update({
            where: { id: orderId },
            data: {
              total_paid: fromCents(toCents(locked.total_paid) + immediateCents),
              remaining_balance: newRemainingBalance,
            },
          });
          if (order.credit_type === 'installments') {
            await this.allocateCreditPaymentToInstallments(
              tx,
              orderId,
              fromCents(immediateCents),
              dto.installment_id,
            );
          }
        }
        return { rows, newRemainingBalance };
      });
    } catch (error) {
      if (error instanceof CreditPaymentReplay && attempt) {
        return this.replayCreditPayment(orderId, error.payment, attempt);
      }
      throw error;
    }
    const { rows, newRemainingBalance } = registered;

    this.logger.log(
      `Credit payment registered for order #${orderId}: immediate=${fromCents(immediateCents)} online_pending=${onlineLeg?.amount ?? 0}. Remaining: ${newRemainingBalance}`,
    );

    const immediateRows = rows.filter(({ leg }) => leg.kind !== 'online');
    this.emitCreditPaymentEvents(
      order,
      immediateRows.map(({ payment, leg }) => ({
        payment_id: payment.id,
        amount: leg.amount,
        store_payment_method_id: leg.store_payment_method_id,
        bank_account_id: bankAccountIds.get(leg) ?? null,
      })),
      newRemainingBalance,
      RequestContextService.getUserId(),
    );
    const { finished, finishBlockedReason } =
      immediateRows.length > 0 && newRemainingBalance <= 0.01
        ? await this.closeSettledCreditOrder(
            order,
            immediateRows[immediateRows.length - 1].payment.id,
          )
        : { finished: false, finishBlockedReason: undefined };

    // El dinero inmediato ya quedó firme; ahora sí se le pide el cobro a Wompi.
    const onlineRow = rows.find(({ leg }) => leg.kind === 'online');
    const online = onlineRow
      ? await this.startOnlineCreditPayment(order, onlineRow.payment, dto)
      : undefined;

    const updatedOrder = await this.findCreditOrderForResponse(orderId);
    return {
      order: updatedOrder,
      payment: {
        transaction_id: rows[0].transactionId,
        change: fromCents(legs.reduce((sum, leg) => sum + toCents(leg.change), 0)),
        amount: fromCents(totalCents),
      },
      payments: rows.map(({ payment, leg }) => ({
        payment_id: payment.id,
        store_payment_method_id: leg.store_payment_method_id,
        amount: leg.amount,
        change: leg.change,
        state: leg.kind === 'online' ? online!.state : 'succeeded',
      })),
      ...(online ? { online_payment: online } : {}),
      // Lo inmediato siempre queda registrado. `finished` dice si la orden
      // además se pudo cerrar; si una regla de inventario/serial lo impidió,
      // `finish_blocked_reason` explica por qué (la orden sigue abierta).
      payment_recorded: immediateRows.length > 0,
      finished,
      ...(finishBlockedReason
        ? { finish_blocked_reason: finishBlockedReason }
        : {}),
    };
  }

  /** Clave y huella del intento de abono; `null` si el cliente no envió clave. */
  private buildCreditPaymentAttempt(
    orderId: number,
    dto: PayOrderDto,
  ): CreditPaymentAttempt | null {
    const key = dto.idempotency_key?.trim();
    if (!key) return null;
    const legs = dto.payments?.length
      ? dto.payments.map((leg) => [leg.store_payment_method_id, toCents(leg.amount)])
      : [[dto.store_payment_method_id, dto.amount ? toCents(dto.amount) : null]];
    return {
      key: `credit_pay:${orderId}:${key}`,
      fingerprint: createHash('sha256')
        .update(JSON.stringify([legs, dto.installment_id ?? null]))
        .digest('hex'),
    };
  }

  /** Doble clic o reintento: devuelve el abono que ya quedó, sin cobrar otra vez. */
  private async replayCreditPayment(
    orderId: number,
    previous: { gateway_response?: unknown },
    attempt: CreditPaymentAttempt,
  ) {
    const attemptOf = (row: { gateway_response?: unknown }) =>
      (row.gateway_response as { metadata?: Record<string, unknown> } | null)
        ?.metadata ?? {};
    if (attemptOf(previous).credit_attempt_fingerprint !== attempt.fingerprint) {
      throw new VendixHttpException(
        ErrorCodes.PAY_CREDIT_IDEMPOTENCY_CONFLICT,
        'Este abono ya se registró con otros montos. Actualiza la orden antes de volver a abonar.',
      );
    }
    const order = await this.findCreditOrderForResponse(orderId);
    const rows: any[] = (order?.payments ?? []).filter(
      (row: any) => attemptOf(row).credit_attempt_key === attempt.key,
    );
    const online = rows.find((row) => readCreditOnlineLeg(row));
    const changeOf = (row: any) => Number(row.gateway_response?.change ?? 0);
    return {
      order,
      payment: {
        transaction_id: rows[0]?.transaction_id ?? null,
        change: rows.reduce((sum, row) => sum + changeOf(row), 0),
        amount: fromCents(sumLegCents(rows.map((row) => ({ amount: Number(row.amount) })))),
      },
      payments: rows.map((row) => ({
        payment_id: row.id,
        store_payment_method_id: row.store_payment_method_id,
        amount: Number(row.amount),
        change: changeOf(row),
        state: row.state,
      })),
      ...(online
        ? {
            online_payment: this.describeOnlineCreditPayment(
              online,
              online.state,
              online.gateway_response?.provider_response,
            ),
          }
        : {}),
      payment_recorded: rows.some((row) => !readCreditOnlineLeg(row)),
      finished: order?.state === 'finished',
      idempotent_replay: true,
    };
  }

  private findCreditOrderForResponse(orderId: number) {
    return this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        stores: { select: { id: true, name: true, store_code: true } },
        order_items: { include: { products: true, product_variants: true } },
        payments: {
          include: {
            // Never the keys of the gateway, not even encrypted (QUI-1405).
            store_payment_method: {
              omit: { custom_config: true },
              include: { system_payment_method: true },
            },
          },
          orderBy: { created_at: 'asc' },
        },
        order_installments: { orderBy: { installment_number: 'asc' } },
      },
    });
  }

  private creditExceedsBalanceError(
    amountCents: number,
    remaining: number,
    pendingOnlineCents: number,
  ): VendixHttpException {
    const available = Math.max(toCents(remaining) - pendingOnlineCents, 0);
    return new VendixHttpException(
      ErrorCodes.PAY_CREDIT_EXCEEDS_BALANCE,
      pendingOnlineCents === 0
        ? 'La suma de los métodos supera el saldo pendiente de la venta.'
        : available === 0
          ? 'El saldo ya está cubierto por un pago en línea que falta confirmar.'
          : 'El abono supera el saldo disponible: hay un pago en línea por confirmar.',
      {
        amount: fromCents(amountCents),
        remaining_balance: remaining,
        pending_online: fromCents(pendingOnlineCents),
        available: fromCents(available),
      },
    );
  }

  private assertCreditAmountFits(
    amountCents: number,
    remainingCents: number,
    pendingOnlineCents: number,
    toleranceCents: number,
    isCombined: boolean,
  ): void {
    if (amountCents <= remainingCents - pendingOnlineCents + toleranceCents) return;
    if (isCombined || pendingOnlineCents > 0) {
      throw this.creditExceedsBalanceError(
        amountCents,
        fromCents(remainingCents),
        pendingOnlineCents,
      );
    }
    throw new BadRequestException(
      `Payment amount (${fromCents(amountCents)}) exceeds remaining balance (${fromCents(remainingCents)})`,
    );
  }

  /** Requisitos de Wallet y pago en línea, antes de abrir la transacción. */
  private assertCreditLegsCanBeProcessed(
    order: { state: string; customer_id: number | null },
    legs: CreditPaymentLeg[],
    dto: PayOrderDto,
  ): void {
    const reject = (message: string): never => {
      throw new VendixHttpException(
        ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
        message,
      );
    };
    if (
      legs.some((leg) => leg.kind === 'wallet') &&
      (!order.customer_id || !this.walletBalanceService)
    ) {
      reject('Wallet requiere un cliente identificado en la venta.');
    }
    if (legs.some((leg) => leg.kind === 'online')) {
      if (!this.paymentGatewayService) {
        reject('El pago en línea no está disponible en este momento.');
      }
      if (typeof dto.wompi_payment_method?.type !== 'string') {
        reject('Elige el medio del pago en línea y completa sus datos.');
      }
      if (['cancelled', 'refunded'].includes(order.state)) {
        reject('No se puede cobrar en línea una venta cancelada o devuelta.');
      }
    }
  }

  private findCreditWallet(
    client: Pick<Prisma.TransactionClient, 'wallets'>,
    order: { store_id: number; customer_id: number | null; currency: string | null },
  ) {
    return client.wallets.findFirst({
      where: {
        store_id: order.store_id,
        customer_id: order.customer_id!,
        ...(order.currency ? { currency: order.currency } : {}),
        is_active: true,
      },
      select: { id: true, balance: true, held_balance: true },
    });
  }

  private creditWalletMissingError(): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
      'El cliente no tiene una Wallet activa en esta tienda. No se registró ningún pago.',
    );
  }

  private creditWalletInsufficientError(): VendixHttpException {
    return new VendixHttpException(
      ErrorCodes.PAY_MULTI_TENDER_WALLET_INSUFFICIENT,
      'El saldo de la Wallet no alcanza para este abono. No se registró ningún pago.',
    );
  }

  /**
   * Solo lectura: el saldo libre de la Wallet cubre los tramos y además el
   * anticipo, que sale de esa misma Wallet.
   */
  private async assertCreditWalletCovers(
    order: { store_id: number; customer_id: number | null; currency: string | null },
    legs: CreditPaymentLeg[],
    heldDeposit: number,
  ): Promise<void> {
    const walletCents = sumLegCents(legs.filter((leg) => leg.kind === 'wallet'));
    if (walletCents === 0) return;
    const wallet = await this.findCreditWallet(this.prisma, order);
    if (!wallet) throw this.creditWalletMissingError();
    const availableCents =
      toCents(wallet.balance) - toCents(wallet.held_balance) - toCents(heldDeposit);
    if (availableCents < walletCents) {
      throw this.creditWalletInsufficientError();
    }
  }

  private async resolveCreditLegBankAccounts(
    legs: CreditPaymentLeg[],
    storeId: number,
  ): Promise<Map<CreditPaymentLeg, number>> {
    const resolved = new Map<CreditPaymentLeg, number>();
    for (const leg of legs) {
      if (leg.bank_account_id == null || leg.kind !== 'direct') continue;
      if (!this.paymentGatewayService) {
        throw new VendixHttpException(
          ErrorCodes.SYS_INTERNAL_001,
          'No se pudo validar la cuenta bancaria del abono.',
        );
      }
      try {
        const account =
          await this.paymentGatewayService.resolveAndValidateBankAccount(
            leg.bank_account_id,
            storeId,
            this.prisma,
          );
        resolved.set(leg, account.id);
      } catch (err) {
        if (err instanceof PaymentError) {
          throw new VendixHttpException(LEGACY_TO_NEW[err.code], err.message, err.details);
        }
        throw err;
      }
    }
    return resolved;
  }

  /** Crea la fila de un tramo dentro de la transacción del abono. */
  private async createCreditPaymentLeg(
    tx: Prisma.TransactionClient,
    input: {
      order: {
        id: number;
        store_id: number;
        customer_id: number | null;
        currency: string | null;
      };
      leg: CreditPaymentLeg;
      bankAccountId: number | null;
      idempotencyKey: string | null;
      attempt: CreditPaymentAttempt | null;
      installmentId: number | null;
    },
  ): Promise<{ payment: any; transactionId: string | null }> {
    const { order, leg, attempt } = input;
    const metadata = {
      is_credit_payment: true,
      ...(attempt
        ? {
            credit_attempt_key: attempt.key,
            credit_attempt_fingerprint: attempt.fingerprint,
          }
        : {}),
    };
    const base = {
      order_id: order.id,
      store_payment_method_id: leg.store_payment_method_id,
      amount: leg.amount,
      currency: order.currency,
      collected_by_user_id: currentCollectorUserId(),
      ...(input.bankAccountId != null ? { bank_account_id: input.bankAccountId } : {}),
      ...(input.idempotencyKey
        ? { financial_idempotency_key: input.idempotencyKey }
        : {}),
    };

    if (leg.kind === 'online') {
      const marker: CreditOnlineLegMarker = {
        payment_type: 'online',
        credit_payment_leg: true,
        credit_installment_id: input.installmentId,
        credit_created_by_user_id: RequestContextService.getUserId() ?? null,
        metadata,
      };
      const reserved = await tx.payments.create({
        data: {
          ...base,
          state: 'pending',
          gateway_response: marker as unknown as Prisma.InputJsonValue,
        },
      });
      // El validador del webhook toma la tienda de esta referencia.
      const payment = await tx.payments.update({
        where: { id: reserved.id },
        data: {
          gateway_reference: `vendix_${order.store_id}_${order.id}_${reserved.id}`,
        },
      });
      return { payment, transactionId: null };
    }

    if (leg.kind === 'wallet') {
      const reserved = await tx.payments.create({
        data: {
          ...base,
          state: 'pending',
          gateway_response: { payment_type: 'direct_wallet', metadata },
        },
      });
      const wallet = await this.findCreditWallet(tx, order);
      if (!wallet) throw this.creditWalletMissingError();
      try {
        const debit = await this.walletBalanceService!.debitInTransaction(
          tx,
          wallet.id,
          leg.amount,
          {
            reference_type: 'payment',
            reference_id: reserved.id,
            description: `Abono a crédito de la orden #${order.id}`,
            created_by: order.customer_id!,
            expected_store_id: order.store_id,
            expected_customer_id: order.customer_id!,
          },
        );
        const transactionId = `wallet_${debit.transaction.id}`;
        const payment = await tx.payments.update({
          where: { id: reserved.id },
          data: {
            state: 'succeeded',
            transaction_id: transactionId,
            paid_at: new Date(),
            gateway_response: {
              payment_type: 'direct_wallet',
              wallet_transaction_id: debit.transaction.id,
              balance_after: debit.balance_after,
              change: 0,
              metadata,
            },
          },
        });
        return { payment, transactionId };
      } catch (error) {
        if (error instanceof BadRequestException) {
          if (error.message.includes('Insufficient wallet balance')) {
            throw this.creditWalletInsufficientError();
          }
          throw new VendixHttpException(
            ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
            'No se pudo usar la Wallet del cliente. No se registró ningún pago.',
          );
        }
        throw error;
      }
    }

    const transactionId = `credit_pay_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const payment = await tx.payments.create({
      data: {
        ...base,
        state: 'succeeded',
        transaction_id: transactionId,
        paid_at: new Date(),
        gateway_response: {
          payment_type: 'direct',
          amount_received: leg.amount_received,
          change: leg.change,
          payment_reference: leg.payment_reference,
          metadata,
        },
      },
    });
    return { payment, transactionId };
  }

  /** Eventos post-commit de un abono: uno contable y de CxC por cada pago. */
  private emitCreditPaymentEvents(
    order: {
      id: number;
      store_id: number;
      organization_id?: number | null;
      order_number: string;
      customer_id: number | null;
    },
    payments: Array<{
      payment_id: number;
      amount: number;
      store_payment_method_id: number | null;
      bank_account_id: number | null;
    }>,
    newRemainingBalance: number,
    userId: number | undefined,
  ): void {
    if (payments.length === 0) return;
    const isFullyPaid = newRemainingBalance <= 0.01;
    this.eventEmitter.emit('order.credit_payment_received', {
      order_id: order.id,
      amount: fromCents(sumLegCents(payments)),
      remaining_balance: newRemainingBalance,
      is_fully_paid: isFullyPaid,
    });
    if (isFullyPaid) {
      // The credit is paid in full: staff notice and customer message.
      this.eventEmitter.emit('credit.completed', {
        store_id: order.store_id,
        credit_id: order.id,
        credit_number: order.order_number,
        customer_id: order.customer_id,
        order_id: order.id,
      });
    }
    const abonoTotal = fromCents(sumLegCents(payments));
    for (const [index, payment] of payments.entries()) {
      this.eventEmitter.emit('installment_payment.received', {
        credit_id: order.id,
        installment_id: 0,
        payment_id: payment.payment_id,
        amount: payment.amount,
        // Un abono combinado es un solo aviso al cliente, por el total.
        ...(payments.length > 1
          ? { customer_notice_amount: index === 0 ? abonoTotal : null }
          : {}),
        store_id: order.store_id,
        organization_id: order.organization_id,
        store_payment_method_id: payment.store_payment_method_id ?? undefined,
        ...(payment.bank_account_id != null
          ? { bank_account_id: payment.bank_account_id }
          : {}),
        credit_number: order.order_number,
        installment_number: 0,
        customer_id: order.customer_id,
        order_id: order.id,
        user_id: userId,
      });
    }
  }

  /**
   * Crédito saldado: proyecta la mesa y cierra la orden. El dinero ya quedó
   * guardado, así que una regla que impida cerrar se devuelve como motivo y no
   * como fallo del abono.
   */
  private async closeSettledCreditOrder(
    order: { id: number; state: string },
    paymentId: number,
  ): Promise<{ finished: boolean; finishBlockedReason?: string }> {
    // QUI-1311 — un pago en línea puede aprobarse cuando la orden ya se quedó
    // sin ítems: el dinero queda registrado, pero la orden no se cierra sola y
    // conserva «Cancelar», que lo devuelve.
    if (await this.isOrderEmptied(this.prisma, order.id)) {
      return {
        finished: false,
        finishBlockedReason: 'La orden no tiene productos activos: cancélala para devolver el dinero.',
      };
    }
    // B.2/T5 — project a FULLY settled credit sale onto its table session.
    // Partial abonos never project. A projection failure throws typed ERR-33
    // (via `projectPaidOrderToTable`) and skips the finish below — no false
    // `finished`, payment kept. The canonical projection is idempotent, so a
    // later staff confirmPayment retry repairs a missed projection without
    // duplicating effects.
    await this.projectPaidOrderToTable(order.id, paymentId);

    // Ya estaba finalizada (se entregó antes de saldarse): no hay nada que cerrar.
    if (order.state === 'finished') return { finished: true };

    // F2-guard (AUTOMATIC path): do NOT finish a fully-paid order while the
    // kitchen still has undelivered items. It will finish later (manual
    // `confirmDelivery` or the auto-finish job) once the kitchen delivers.
    if (await this.hasPendingKitchenItems(order.id)) {
      this.logger.log(
        `Order #${order.id} fully paid but kept open: kitchen items still pending (not finishing).`,
      );
      return { finished: false };
    }
    // Finish through updateOrderState — which deducts stock via the canonical
    // OrderStockCommitService and blocks on INV_STOCK_002 / SERIAL_REQUIRED_001.
    try {
      this.validateTransition(order.state as OrderState, 'finished');
    } catch (error) {
      this.logger.warn(
        `Order #${order.id} fully paid but kept in '${order.state}': ${(error as Error).message}`,
      );
      return {
        finished: false,
        finishBlockedReason:
          'La venta quedó pagada; se podrá finalizar cuando complete su entrega.',
      };
    }
    try {
      await this.updateOrderState(order.id, 'finished', {
        paid_at: new Date(),
        finished_at: new Date(),
      });
      return { finished: true };
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      this.logger.warn(
        `Order #${order.id} fully paid but NOT finished (stock/serial rule): ${error.message}`,
      );
      return { finished: false, finishBlockedReason: error.message };
    }
  }

  /**
   * Pide a Wompi el cobro del tramo en línea ya reservado. Nunca lanza: los
   * demás tramos ya están guardados. Un rechazo claro libera el saldo; si no se
   * sabe qué pasó (red, 5xx) queda pendiente y lo resuelve el aviso de Wompi o
   * la conciliación periódica.
   */
  private async startOnlineCreditPayment(
    order: { id: number; store_id: number },
    payment: { id: number; amount: unknown },
    dto: PayOrderDto,
  ) {
    let state = 'pending';
    let message: string | undefined;
    let result: PaymentResult | undefined;
    let rejected = false;
    try {
      result = await this.paymentGatewayService!.processReservedCreditPayment(
        payment.id,
        order.store_id,
        {
          wompi_payment_method: dto.wompi_payment_method!,
          return_url: dto.return_url,
        },
      );
      const statusCode = Number(result.gatewayResponse?.statusCode ?? 0);
      rejected =
        ['failed', 'cancelled'].includes(result.status) &&
        (result.transactionId != null ||
          (statusCode >= 400 &&
            statusCode < 500 &&
            ![408, 409, 429].includes(statusCode)));
      // Un 4xx sin texto de Wompi llega como «Wompi API error: 422».
      message = /^Wompi API error/i.test(result.message ?? '')
        ? 'Wompi no aceptó el pago. Revisa los datos o usa otro medio.'
        : result.message;
    } catch (error) {
      // Falló antes de llegar a Wompi (método, credenciales): nada se cobró.
      rejected = error instanceof PaymentError || error instanceof VendixHttpException;
      message = (error as Error).message;
      this.logger.warn(
        `Online credit payment ${payment.id} could not start: ${message}`,
      );
    }
    const approved = ['succeeded', 'captured'].includes(result?.status ?? '');
    if (approved || rejected) {
      try {
        const settled = await this.settleOnlineCreditPayment({
          paymentId: payment.id,
          orderId: order.id,
          storeId: order.store_id,
          status: approved ? 'succeeded' : 'failed',
          gatewayResponse: {
            transaction: result?.gatewayResponse ?? null,
            message: message ?? null,
          },
        });
        state = settled.state ?? state;
      } catch (error) {
        this.logger.error(
          `Online credit payment ${payment.id} could not be settled: ${(error as Error).message}`,
        );
      }
    }
    return this.describeOnlineCreditPayment(
      payment,
      state,
      result?.gatewayResponse,
      state === 'failed' ? message : undefined,
    );
  }

  private describeOnlineCreditPayment(
    payment: { id: number; amount: unknown },
    state: string,
    providerResponse?: unknown,
    message?: string,
  ) {
    return {
      payment_id: payment.id,
      amount: Number(payment.amount),
      state,
      next_action:
        state === 'pending' ? readCreditOnlineNextStep(providerResponse) : null,
      ...(message ? { message } : {}),
    };
  }

  /**
   * QUI-1406 — dinero que se supo recibido con el pedido ya cancelado: deja su devolución
   * pendiente, igual que la de un pago al cancelar, para que la cierre una persona. Nunca se
   * asentó, así que su salida tampoco.
   */
  async recordLateMoneyRefund(
    tx: Prisma.TransactionClient,
    input: { order_id: number; payment_id: number; amount: Prisma.Decimal; method_type: string },
  ): Promise<void> {
    if (!this.refundFlowService) {
      throw new InternalServerErrorException('RefundFlowService no disponible para registrar la devolución pendiente');
    }
    const order = await tx.orders.findUniqueOrThrow({
      where: { id: input.order_id },
      select: {
        id: true, store_id: true, currency: true, grand_total: true, tax_amount: true,
        shipping_cost: true, shipping_tax_amount: true, shipping_tax_type: true, tip_amount: true,
        stores: { select: { organization_id: true } },
        payments: { select: { id: true, state: true } },
      },
    });
    await this.refundFlowService.recordCancellationPendingRefunds(
      tx,
      // Su techo es ese pago: la venta puede haber devuelto otro aparte.
      { ...order, retained_remainder: input.amount },
      [{
        payment_id: input.payment_id,
        amount: input.amount,
        unbooked_amount: input.amount,
        method_label: `pago #${input.payment_id} (${input.method_type})`,
        method_type: input.method_type,
        manual_payout: true,
      }],
      'Pago aprobado después de cancelar el pedido',
    );
  }

  /** QUI-1359 — aviso de la pasarela de que devolvió un pago (`RefundFlowService`). */
  async recordGatewayVoid(
    input: Parameters<RefundFlowService['recordGatewayVoid']>[0],
  ): Promise<void> {
    if (!this.refundFlowService) {
      throw new InternalServerErrorException('RefundFlowService no disponible para registrar la devolución de la pasarela');
    }
    await this.refundFlowService.recordGatewayVoid(input);
  }

  /**
   * QUI-1287 — cierre del tramo en línea de un abono, cuando Wompi avisa, la
   * conciliación lo consulta o vence. Corre en el contexto de la tienda.
   *
   *  - Aprobado: baja saldo y cuota, y emite los mismos eventos que un abono.
   *  - Fallido o vencido: solo cambia ese pago. Nunca cancela la venta ni toca
   *    los demás tramos (a diferencia del cobro de contado).
   *  - Descartado por el personal: igual que vencido, sin avisar un rechazo de la
   *    pasarela que no ocurrió.
   *  - Pagado tarde, después de anular, descartar, cancelar, reembolsar, abonar
   *    en caja o cerrar la venta: la primera aprobación se registra SIEMPRE, sin
   *    mirar el estado del pago (regla única en `credit-payment-legs.util`).
   *  - Repetido: el pago ya aprobado no se vuelve a aplicar, tampoco si después
   *    se devolvió.
   *  - Si la venta ya no admite todo el monto (cancelada, o saldada por otra
   *    vía) el dinero igual se registra y lo que sobra queda por conciliar.
   */
  async settleOnlineCreditPayment(input: {
    paymentId: number;
    orderId: number;
    storeId: number;
    status: 'succeeded' | 'captured' | 'failed' | 'cancelled';
    gatewayResponse: unknown;
    extraUpdate?: Record<string, unknown>;
  }): Promise<{ transitioned: boolean; state: string | null; reconciliationRequired: boolean }> {
    const approved = input.status === 'succeeded' || input.status === 'captured';
    const discarded =
      !approved &&
      (input.gatewayResponse as { source?: unknown } | null)?.source ===
        CREDIT_DISCARD_SOURCE;
    const outcome = await this.prisma.$transaction(async (tx) => {
      const lifecycle = await lockOrderLifecycle(tx, input.orderId, input.storeId);
      const payment = await tx.payments.findFirst({
        where: { id: input.paymentId, order_id: input.orderId },
      });
      const marker = readCreditOnlineLeg(payment);
      if (!payment || !marker) return null;
      const settleable = (CREDIT_ONLINE_PENDING_STATES as readonly string[]).includes(
        payment.state,
      );
      // La primera aprobación gana en cualquier estado; cualquier otro cambio
      // solo aplica a un pago todavía pendiente. Si ya se aprobó una vez, Wompi
      // puede seguir respondiendo `APPROVED` y ese dinero no se vuelve a recibir.
      if (approved ? wasCreditOnlineApproved(payment) : !settleable) {
        return { payment, transitioned: false as const };
      }

      const order = await tx.orders.findFirst({
        where: { id: input.orderId, store_id: input.storeId },
        select: {
          id: true,
          state: true,
          store_id: true,
          order_number: true,
          customer_id: true,
          credit_type: true,
          total_paid: true,
          remaining_balance: true,
          stores: { select: { organization_id: true } },
        },
      });
      if (!order) return null;

      const amountCents = toCents(payment.amount);
      const canApply =
        approved && !['cancelled', 'refunded'].includes(lifecycle.state);
      const appliedCents = canApply
        ? Math.min(amountCents, Math.max(toCents(order.remaining_balance), 0))
        : 0;
      const reconciliationRequired = approved && appliedCents < amountCents;
      const providerId = (input.gatewayResponse as any)?.transaction?.id;
      const claimed = await tx.payments.updateMany({
        where: { id: payment.id, order_id: input.orderId, state: payment.state },
        data: {
          ...(payment.transaction_id == null && providerId
            ? { transaction_id: String(providerId) }
            : {}),
          ...(input.extraUpdate ?? {}),
          state: input.status,
          ...(approved ? { paid_at: new Date() } : {}),
          updated_at: new Date(),
          gateway_response: {
            ...(payment.gateway_response as Record<string, any>),
            gateway_event: input.gatewayResponse ?? null,
            ...(approved ? { applied_amount: fromCents(appliedCents) } : {}),
            ...(reconciliationRequired
              ? {
                  reconciliation_required: true,
                  reconciliation_reason: canApply
                    ? 'credit_balance_already_settled'
                    : LATE_APPROVAL_REASON,
                  previous_payment_state: payment.state,
                }
              : {}),
          } as Prisma.InputJsonValue,
        },
      });
      if (claimed.count === 0) return { payment, transitioned: false as const };

      const newRemainingBalance = fromCents(
        Math.max(toCents(order.remaining_balance) - appliedCents, 0),
      );
      if (appliedCents > 0) {
        await tx.orders.update({
          where: { id: order.id },
          data: {
            total_paid: fromCents(toCents(order.total_paid) + appliedCents),
            remaining_balance: newRemainingBalance,
          },
        });
        if (order.credit_type === 'installments') {
          await this.allocateCreditPaymentToInstallments(
            tx,
            order.id,
            fromCents(appliedCents),
            marker.credit_installment_id ?? undefined,
          );
        }
      }
      return {
        payment,
        transitioned: true as const,
        order,
        marker,
        appliedCents,
        newRemainingBalance,
        reconciliationRequired,
      };
    });

    if (!outcome) return { transitioned: false, state: null, reconciliationRequired: false };
    if (!outcome.transitioned) {
      return {
        transitioned: false,
        state: outcome.payment.state,
        reconciliationRequired: false,
      };
    }

    const { order, payment, marker } = outcome;
    if (outcome.reconciliationRequired) {
      this.logger.warn(
        `Online credit payment ${payment.id} approved but only ${fromCents(outcome.appliedCents)} of ${payment.amount} applied to order #${order.id}: requires reconciliation`,
      );
      this.eventEmitter.emit('credit.online_payment_unapplied', {
        store_id: order.store_id,
        organization_id: order.stores?.organization_id ?? null,
        store_payment_method_id: payment.store_payment_method_id,
        customer_id: order.customer_id ?? null,
        order_id: order.id,
        order_number: order.order_number ?? null,
        payment_id: payment.id,
        amount: Number(payment.amount),
        unapplied_amount: fromCents(toCents(payment.amount) - outcome.appliedCents),
      });
    }
    if (outcome.appliedCents > 0) {
      this.emitCreditPaymentEvents(
        { ...order, organization_id: order.stores?.organization_id ?? null },
        [
          {
            payment_id: payment.id,
            amount: fromCents(outcome.appliedCents),
            store_payment_method_id: payment.store_payment_method_id,
            bank_account_id: null,
          },
        ],
        outcome.newRemainingBalance,
        marker.credit_created_by_user_id ?? undefined,
      );
      if (outcome.newRemainingBalance <= 0.01) {
        try {
          await this.closeSettledCreditOrder(order, payment.id);
        } catch (error) {
          // El pago ya quedó aplicado: el aviso repetido no debe reintentarlo.
          this.logger.error(
            `Order #${order.id} settled online but could not be closed: ${(error as Error).message}`,
          );
        }
      }
    } else if (input.status === 'failed' && !discarded) {
      const raw = input.gatewayResponse as any;
      const reason = [raw?.transaction?.status_message, raw?.message].find(
        (text) => typeof text === 'string' && text.trim() !== '',
      );
      this.eventEmitter.emit('payment.failed', {
        store_id: order.store_id,
        order_id: order.id,
        order_number: order.order_number ?? null,
        payment_id: payment.id,
        amount: Number(payment.amount),
        reason: reason ?? null,
        customer_id: order.customer_id ?? null,
        credit_online_leg: true,
        ...(raw?.source === CREDIT_EXPIRED_SOURCE ? { expired: true } : {}),
      });
    }
    return {
      transitioned: true,
      state: input.status,
      reconciliationRequired: outcome.reconciliationRequired,
    };
  }

  /**
   * Forgive an installment — mark it as forgiven and reduce order balance
   * Only owner/admin can perform this action
   */
  async forgiveInstallment(orderId: number, installmentId: number) {
    const scoped = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { id: true, store_id: true },
    });
    if (!scoped) {
      throw new VendixHttpException(
        ErrorCodes.ORD_FIND_001,
        'La orden no existe en este comercio.',
      );
    }

    // QUI-1287 — un abono o un aviso de Wompi puede llegar al mismo tiempo: la
    // orden se bloquea y el saldo y la cuota se leen dentro de la transacción.
    const { state, settled } = await this.prisma.$transaction(async (tx) => {
      await lockOrderLifecycle(tx, orderId, scoped.store_id);
      const order = await tx.orders.findFirst({
        where: { id: orderId, store_id: scoped.store_id },
        select: { state: true, payment_form: true, remaining_balance: true },
      });
      if (order?.payment_form !== '2') {
        throw new VendixHttpException(
          ErrorCodes.ORD_VALIDATE_001,
          'Esta orden no es de tipo crédito. Solo se pueden condonar cuotas en órdenes a crédito.',
        );
      }
      await this.assertNotEmptied(tx, orderId);
      const installment = await tx.order_installments.findFirst({
        where: { id: installmentId, order_id: orderId },
      });
      if (!installment) {
        throw new VendixHttpException(
          ErrorCodes.ORD_FIND_001,
          'La cuota no existe o no pertenece a esta orden.',
        );
      }
      if (['paid', 'forgiven', 'cancelled'].includes(installment.state)) {
        throw new VendixHttpException(
          ErrorCodes.ORD_STATUS_001,
          `La cuota ya está en estado terminal (${installment.state}) y no se puede condonar.`,
        );
      }

      const forgivenCents = toCents(installment.remaining_balance);
      const remainingCents = Math.max(
        toCents(order.remaining_balance) - forgivenCents,
        0,
      );
      await tx.order_installments.update({
        where: { id: installmentId },
        data: { state: 'forgiven', remaining_balance: 0 },
      });
      await tx.orders.update({
        where: { id: orderId },
        data: { remaining_balance: fromCents(remainingCents) },
      });
      const next = await tx.order_installments.findFirst({
        where: {
          order_id: orderId,
          state: { in: ['pending', 'partial', 'overdue'] },
        },
        orderBy: { installment_number: 'asc' },
      });
      await this.forgiveReceivableInTx(
        tx,
        { id: orderId, store_id: scoped.store_id },
        forgivenCents,
        next?.due_date ?? null,
      );
      return {
        state: order.state as OrderState,
        settled: !next && remainingCents <= 1,
      };
    });

    // F2-guard (AUTOMATIC path): mirror `closeSettledCreditOrder` — the
    // forgiveness stands regardless; the order only finishes when its state
    // allows it and the kitchen has nothing pending.
    if (settled && (VALID_TRANSITIONS[state] ?? []).includes('finished')) {
      if (await this.hasPendingKitchenItems(orderId)) {
        this.logger.log(
          `Order #${orderId} fully settled (forgiveness) but kept open: kitchen items still pending (not finishing).`,
        );
      } else {
        // docs/plans/no-overselling-stock-guard-plan.md step 5 — never write
        // `state: 'finished'` directly: `updateOrderState` is the only path
        // that runs the atomic stock commit before the state write. A
        // shortfall throws INV_STOCK_002 and the order stays open (the
        // installment forgiveness above still stands — it is credit
        // bookkeeping, independent of whether stock allows the order to
        // close).
        await this.updateOrderState(orderId, 'finished', {
          finished_at: new Date(),
        });
      }
    }

    this.logger.log(
      `Installment #${installmentId} forgiven for order #${orderId}`,
    );

    return this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        order_installments: { orderBy: { installment_number: 'asc' } },
        payments: true,
      },
    });
  }

  /**
   * QUI-1383 — venta a crédito con entrega parcial: al aceptarse la nota crédito
   * de lo no entregado, el cliente deja de deber ese valor en la orden, en las
   * cuotas (desde la última) y en Cartera. Lo que ya había pagado queda por
   * devolver: Vendix no mueve dinero.
   *
   * Una sola vez por nota: `debt_applied_amount` se escribe con la orden
   * bloqueada y en la misma transacción. Lo que ya se reembolsó de esas unidades
   * no se descuenta. Devuelve lo descontado, o `null` si no había nada por aplicar.
   *
   * Una nota hecha a mano que mezcla otros productos, o junta varias entregas,
   * baja la deuda solo por lo que volvió de cada una.
   */
  async applyReturnCreditNote(creditNoteId: number, storeId: number): Promise<number | null> {
    const pending = {
      where: {
        credit_note_id: creditNoteId,
        debt_applied_amount: null,
        credit_note: { is: { store_id: storeId, status: 'accepted' as const } },
      },
      orderBy: { id: 'asc' as const },
    };
    const select = {
      id: true,
      credit_note: { select: { invoice_number: true, total_amount: true } },
      return_dispatch_note: {
        select: { id: true, related_dispatch: { select: { order_id: true } } },
      },
    };
    const db = this.prisma.withoutScope();
    const link = await db.dispatch_return_resolutions.findFirst({ ...pending, select });
    const manual = await db.dispatch_return_manual_notes.findMany({
      ...pending,
      select: { ...select, amount: true },
    });
    const parts: ReturnNotePart[] = [
      ...(link?.credit_note
        ? [
            {
              kind: 'own' as const,
              id: link.id,
              partId: link.return_dispatch_note.id,
              amount: link.credit_note.total_amount,
              invoiceNumber: link.credit_note.invoice_number,
              returnId: link.return_dispatch_note.id,
              orderId: link.return_dispatch_note.related_dispatch?.order_id ?? null,
            },
          ]
        : []),
      ...manual.map((row) => ({
        kind: 'manual' as const,
        id: row.id,
        partId: manualPartId(row.id),
        amount: row.amount,
        invoiceNumber: row.credit_note!.invoice_number,
        returnId: row.return_dispatch_note.id,
        orderId: row.return_dispatch_note.related_dispatch?.order_id ?? null,
      })),
    ];
    let applied: number | null = null;
    for (const part of parts) {
      const amount = await this.applyReturnNotePart(creditNoteId, storeId, part);
      if (amount !== null) applied = fromCents(toCents(applied ?? 0) + toCents(amount));
    }
    return applied;
  }

  /** Baja la deuda por una devolución de la nota, una sola vez. */
  private async applyReturnNotePart(
    creditNoteId: number,
    storeId: number,
    part: ReturnNotePart,
  ): Promise<number | null> {
    const { orderId } = part;
    if (!orderId) return null;

    const outcome = await this.prisma.$transaction(async (tx) => {
      const { state } = await lockOrderLifecycle(tx, orderId, storeId);
      const unapplied = {
        where: { id: part.id, credit_note_id: creditNoteId, debt_applied_amount: null },
        select: { id: true },
      };
      const pending =
        part.kind === 'own'
          ? await tx.dispatch_return_resolutions.findFirst(unapplied)
          : await tx.dispatch_return_manual_notes.findFirst(unapplied);
      if (!pending) return null;
      const order = await tx.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: {
          payment_form: true,
          remaining_balance: true,
          interest_rate: true,
          stores: { select: { organization_id: true } },
        },
      });
      const is_open_credit =
        order?.payment_form === '2' && !['cancelled', 'refunded'].includes(state);
      const balanceCents = is_open_credit ? Math.max(toCents(order.remaining_balance), 0) : 0;
      // Lo que ya se le devolvió en dinero de estas unidades no baja la deuda.
      const refunded = is_open_credit
        ? await this.refundedOfNotedReturn(tx, orderId, storeId, part.partId)
        : 0;
      // Un reembolso en trámite puede fallar: se aplica cuando quede resuelto.
      if (refunded === null) return null;
      const cents = returnDebtCents({
        note: toCents(part.amount),
        refunded: toCents(refunded),
        balance: balanceCents,
      });
      if (cents > 0) {
        await this.reduceInstallmentsInTx(tx, orderId, cents);
        await tx.orders.update({
          where: { id: orderId },
          data: { remaining_balance: fromCents(balanceCents - cents), updated_at: new Date() },
        });
        const next = await tx.order_installments.findFirst({
          where: { order_id: orderId, state: { in: ['pending', 'partial', 'overdue'] } },
          orderBy: { installment_number: 'asc' },
          select: { due_date: true },
        });
        await this.forgiveReceivableInTx(
          tx,
          { id: orderId, store_id: storeId },
          cents,
          next?.due_date ?? null,
          `Nota crédito ${part.invoiceNumber}`,
        );
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId,
          organizationId: order?.stores?.organization_id ?? null,
          type: 'balance_adjusted',
          amount: fromCents(cents),
          source: 'system',
          actorUserId: null,
          payload: {
            reason: 'partial_delivery_credit_note',
            from_remaining_balance: fromCents(balanceCents),
            to_remaining_balance: fromCents(balanceCents - cents),
            credit_note_id: creditNoteId,
            credit_note_number: part.invoiceNumber,
            return_dispatch_note_id: part.returnId,
            // QUI-1398 — la nota solo trae la venta: aquí nadie decide por los intereses.
            ...(Number(order?.interest_rate ?? 0) > 0 ? { interest_unchanged: true } : {}),
          },
        });
      }
      const done = {
        where: { id: part.id },
        data: { debt_applied_amount: fromCents(cents), updated_at: new Date() },
      };
      if (part.kind === 'own') await tx.dispatch_return_resolutions.update(done);
      else await tx.dispatch_return_manual_notes.update(done);
      return { state: state as OrderState, cents, settled: cents > 0 && balanceCents - cents <= 1 };
    });
    if (!outcome) return null;

    // Saldada con la nota: se cierra igual que al condonar la última cuota.
    if (
      outcome.settled &&
      (VALID_TRANSITIONS[outcome.state] ?? []).includes('finished') &&
      !(await this.hasPendingKitchenItems(orderId))
    ) {
      try {
        await this.updateOrderState(orderId, 'finished', { finished_at: new Date() });
      } catch (error) {
        // La deuda ya quedó bien: la orden se puede finalizar a mano.
        this.logger.warn(
          `Order #${orderId} settled by credit note #${creditNoteId} but kept open: ${(error as Error).message}`,
        );
      }
    }
    return fromCents(outcome.cents);
  }

  /**
   * Lo reembolsado de una devolución de ruta con nota (o de la parte que lleva una
   * nota a mano), contando antes las que ya bajaron la deuda. `null` = depende de un reembolso que no ha terminado.
   */
  private async refundedOfNotedReturn(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
    partId: number,
  ): Promise<number | null> {
    const { returns, refunds } = await loadReturnRefunds(tx, {
      store_id: storeId,
      order_id: orderId,
    });
    const noted = returns.filter(
      (row) => !row.is_unpaid && (row.id === partId || row.debt_applied != null),
    );
    const amountOf = (rows: typeof refunds) =>
      refundsByReturn(rows, noted).get(partId)?.amount ?? 0;
    const settled = amountOf(refunds.filter((refund) => refund.state === 'completed'));
    return amountOf(refunds) === settled ? settled : null;
  }

  /** Al terminar un reembolso se aplican las notas de entrega que lo esperaban. */
  async applyWaitingReturnCreditNotes(orderId: number, storeId: number): Promise<void> {
    const query = {
      where: {
        debt_applied_amount: null,
        credit_note: { is: { store_id: storeId, status: 'accepted' as const } },
        return_dispatch_note: { related_dispatch: { is: { order_id: orderId } } },
      },
      orderBy: { id: 'asc' as const },
      select: { credit_note_id: true },
    };
    const db = this.prisma.withoutScope();
    const waiting = [
      ...(await db.dispatch_return_resolutions.findMany(query)),
      ...(await db.dispatch_return_manual_notes.findMany(query)),
    ];
    for (const id of new Set(waiting.flatMap((row) => row.credit_note_id ?? []))) {
      await this.applyReturnCreditNote(id, storeId);
    }
  }

  /** Las cuotas se pagan de la primera en adelante: el descuento va desde la última. */
  private async reduceInstallmentsInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
    cents: number,
    /** Un producto cancelado también baja el valor de la cuota, no solo lo que falta. */
    opts?: { lowerPlan?: boolean },
  ): Promise<void> {
    const rows = await tx.order_installments.findMany({
      where: { order_id: orderId, state: { in: ['pending', 'partial', 'overdue'] } },
      orderBy: { installment_number: 'desc' },
    });
    let left = cents;
    let carried = 0;
    for (const row of rows) {
      if (left <= 0 && carried <= 0) break;
      const rowCents = toCents(row.remaining_balance);
      const off = Math.max(Math.min(rowCents, left), 0);
      if (off <= 0 && carried <= 0) continue;
      left -= off;
      const settled = off > 0 && off === rowCents;
      const lowered = opts?.lowerPlan ? loweredInstallment(row, off, carried) : null;
      carried = lowered?.carried ?? 0;
      await tx.order_installments.update({
        where: { id: row.id },
        data: {
          remaining_balance: fromCents(rowCents - off),
          ...(lowered?.data ?? {}),
          ...(settled ? { state: toCents(row.amount_paid) > 0 ? 'paid' : 'cancelled' } : {}),
          updated_at: new Date(),
        },
      });
    }
  }

  /**
   * Lo condonado tampoco se debe en Cuentas por cobrar: pasa a
   * `cancelled_amount`, igual que el saldo de una orden cancelada.
   */
  private async forgiveReceivableInTx(
    tx: Prisma.TransactionClient,
    order: { id: number; store_id: number },
    forgivenCents: number,
    nextDueDate: Date | null,
    reason = 'Cuotas condonadas',
  ): Promise<void> {
    const ar = await tx.accounts_receivable.findFirst({
      where: {
        source_id: order.id,
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        status: { in: ['open', 'partial', 'overdue'] },
      },
    });
    if (!ar) return;
    const balanceCents = toCents(ar.balance);
    const cents = Math.min(forgivenCents, balanceCents);
    if (cents <= 0) return;
    const settled = balanceCents - cents <= 0;
    const paid = toCents(ar.paid_amount) > 0;
    await tx.accounts_receivable.update({
      where: { id: ar.id },
      data: {
        cancelled_amount: fromCents(toCents(ar.cancelled_amount) + cents),
        balance: fromCents(balanceCents - cents),
        ...(settled ? { status: paid ? 'paid' : 'cancelled' } : {}),
        ...(settled && !paid
          ? { cancelled_at: new Date(), cancellation_reason: reason }
          : {}),
        ...(nextDueDate ? { due_date: nextDueDate } : {}),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Get valid next states for an order
   */
  async getValidTransitions(orderId: number): Promise<OrderState[]> {
    const order = await this.getOrder(orderId);
    const targets = VALID_TRANSITIONS[order.state as OrderState] || [];
    return order.state === 'delivered'
      ? targets.filter((state) => state !== 'processing')
      : targets;
  }

  /**
   * Carril FORZADO de la máquina de estados — único punto de entrada para los
   * botones "manuales" de la UI (`PATCH /store/orders/:id {"state":...}`).
   *
   * Contexto: `UpdateOrderDto extends PartialType(CreateOrderDto)` reexpone
   * `state`, así que ese PATCH podía escribir `orders.state` con un
   * `prisma.orders.update` crudo — sin efectos, sin eventos y sin liberar
   * reservas. Ese fue el vector que hizo reaparecer QUI-557 por la vía de
   * `cancelled`, y el mismo que dejaba reservas eternamente `active` al marcar
   * Enviado a mano: sin `order.shipped`, el OrderAutoFulfillmentListener nunca
   * consume la reserva original de una orden de alcance ORGANIZATION.
   *
   * La regla que fija este método: **forzar significa saltear precondiciones,
   * NUNCA efectos**. Se despacha a los mismos métodos canónicos con
   * `force = true`, así que la cadena de efectos no es una copia que haya que
   * mantener sincronizada — es literalmente el mismo código:
   *
   *   - `cancelled` → {@link cancelOrder}: cancela pagos, libera reservas
   *     (`releaseReservationsByReference`) y emite `order.status_changed`.
   *   - `shipped`   → {@link shipOrder}: sella `shipped_at` y emite
   *     `order.shipped`, que es lo que consume la reserva en alcance ORG.
   *   - `delivered` → {@link deliverOrder}: sella `delivered_at`.
   *   - `finished`  → {@link updateOrderState}, que es exactamente lo que hace
   *     {@link finishOrder} menos la validación, y que además ejecuta el commit
   *     de inventario vía OrderStockCommitService y la guarda de cocina.
   *   - resto (`draft`, `created`, `pending_payment`, `processing`, `refunded`)
   *     → {@link updateOrderState}, el único escritor de `orders.state`.
   *
   * Los endpoints `/flow/*` NO exponen el forzado: ese carril sigue estricto.
   *
   * Toda forzada queda auditada en `internal_notes._flow_metadata.forced_transition`
   * con estado origen, destino, motivo y usuario. `forced` distingue una
   * transición no disponible al carril genérico de una legal. La excepción
   * es delivered -> processing: figura en el mapa sólo para el puente KDS,
   * y desde el PATCH siempre es forzada.
   */
  async forceOrderState(
    orderId: number,
    target: OrderState,
    opts: { reason: string },
  ) {
    const order = await this.getOrder(orderId);
    const from = order.state as OrderState;

    // Idempotente: el botón manual se puede pulsar dos veces (o llegar un
    // reintento del cliente) y la segunda no debe re-ejecutar los efectos ni
    // registrar una forzada que no ocurrió.
    if (from === target) {
      return order;
    }

    // QUI-1361 — sacar un crédito de «Cancelada» por aquí dejaría la orden
    // cobrando una deuda que Cartera, las cuotas y los libros ya no tienen.
    assertNotCancelledCreditSale(order);
    if (from === 'cancelled') assertNotReturningAddi(order);

    const kitchenReversal = from === 'delivered' && target === 'processing';
    const reason = opts.reason?.trim();
    if (kitchenReversal && !reason) {
      throw new VendixHttpException(
        ErrorCodes.ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001,
      );
    }
    const forced = kitchenReversal || !(VALID_TRANSITIONS[from] ?? []).includes(target);

    // La traza en `internal_notes` se conserva por compatibilidad; la fuente
    // de verdad de la auditoría es el `state_forced` inmutable de
    // `order_events`, escrito en la MISMA transacción que la traza. (El
    // cambio de estado en sí lo registra el método canónico como
    // `state_changed`.) Se escribe DESPUÉS del write de estado para no pisar
    // la metadata que el método canónico persiste (`cancelled_at`,
    // `previous_state`, `shipped_at`…).
    const forcedReason = reason || opts.reason;
    const userId = RequestContextService.getUserId() ?? null;
    const writeForcedTrace = async (tx: Prisma.TransactionClient) => {
      await this.appendFlowMetadata(
        orderId,
        {
          forced_transition: {
            from,
            to: target,
            forced,
            reason: forcedReason,
            user_id: userId,
            at: new Date(),
          },
        },
        tx,
      );
      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId: order.store_id,
        organizationId:
          RequestContextService.getContext()?.organization_id ?? null,
        type: 'state_forced',
        fromState: from,
        toState: target,
        actorUserId: userId,
        payload: {
          forced,
          reason: forcedReason ?? null,
          origin: 'force_state',
        },
      });
    };

    // Todos los destinos: el cambio de estado, su `state_changed`, la traza y
    // el `state_forced` hacen commit en UNA transacción. cancelled/shipped/
    // delivered/finished la abren en su método canónico (claim, inventario,
    // eventos) y ejecutan `writeForcedTrace` dentro de ella. Si el registro
    // falla, la orden no cambia de estado.
    let updatedOrder: any;
    switch (target) {
      case 'cancelled':
        updatedOrder = await this.cancelOrder(
          orderId,
          { reason: opts.reason },
          true,
          { afterStateWrite: writeForcedTrace },
        );
        break;
      case 'shipped':
        updatedOrder = await this.shipOrder(orderId, {}, true, {
          afterStateWrite: writeForcedTrace,
        });
        break;
      case 'delivered':
        updatedOrder = await this.deliverOrder(orderId, {}, true, {
          afterStateWrite: writeForcedTrace,
        });
        break;
      case 'finished':
        updatedOrder = await this.updateOrderState(
          orderId,
          'finished',
          { finished_at: new Date() },
          { afterStateWrite: writeForcedTrace },
        );
        break;
      default: {
        // Estados sin movimiento de inventario: el cambio de estado, su
        // `state_changed`, la traza y el `state_forced` hacen commit juntos.
        // Si algo falla, el estado no cambia y no queda un forzado sin auditar.
        const afterCommit: Array<() => void> = [];
        updatedOrder = await this.prisma.$transaction(async (tx) => {
          const written = await this.updateOrderState(orderId, target, {}, {
            ...(kitchenReversal ? { deliveredReversalOwner: 'forced' as const } : {}),
            inTx: { tx, afterCommit },
          });
          await writeForcedTrace(tx);
          return written;
        });
        for (const publish of afterCommit) publish();
        break;
      }
    }

    this.logger.warn(
      `Order #${orderId} state ${from} -> ${target} via forced lane` +
        `${forced ? ' (transición NO permitida por la máquina de estados)' : ''}: ${opts.reason}`,
    );

    return updatedOrder;
  }

  /**
   * Fast-track an order: run pay (if needed) → ship → deliver → finish in one call.
   * Reuses the public flow methods so all side-effects (events, cash movements,
   * accounting entries, stock consumption) fire exactly as in the regular flow.
   *
   * Note on atomicity: the regular flow methods emit side-effect events and
   * trigger auto-accounting/stock mutations that are NOT idempotent and that
   * cannot be safely deferred inside a single Prisma $transaction without a
   * large refactor. We therefore chain them sequentially; if a later step
   * fails, earlier steps remain persisted and the thrown error reports the
   * last successful state. Callers should treat the exception as "partially
   * applied — resume manually from the current state" and the order remains
   * recoverable because every intermediate state is valid in the state machine.
   *
   * `payment_applied` tells whether THIS call collected the money, so the screen
   * only prints the ticket of its own charge. When a later step fails after the
   * charge, the error carries it in `details`. `shipped_now`: this call shipped it.
   */
  async fastTrackOrder(orderId: number, dto: FastTrackOrderDto) {
    const stepsExecuted: string[] = [];
    try {
      const order = await this.runFastTrack(orderId, dto, stepsExecuted);
      return order && {
        ...order,
        payment_applied: stepsExecuted.includes('pay'),
        shipped_now: stepsExecuted.includes('ship'),
      };
    } catch (error) {
      if (stepsExecuted.includes('pay')) {
        markPaymentApplied(error, null, stepsExecuted.includes('ship'));
      }
      throw error;
    }
  }

  /** Steps of {@link fastTrackOrder}; `stepsExecuted` keeps what was done even if one throws. */
  private async runFastTrack(
    orderId: number,
    dto: FastTrackOrderDto,
    stepsExecuted: string[],
  ) {
    const order = await this.getOrderForPayment(orderId);

    const terminalStates: OrderState[] = ['finished', 'cancelled', 'refunded'];
    if (terminalStates.includes(order.state as OrderState)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_FAST_TRACK_INVALID_STATE_001,
      );
    }

    // QUI-1311 — se rechaza antes del primer paso: despachar y entregar para
    // chocar al finalizar dejaría la orden a medias.
    if (isEmptiedOnlyCancelable(order)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001);
    }

    // Widened exemption (fast-track only, see `shipOrder`'s
    // `allowExemptDeliveryTypes`): pickup/direct_delivery/dine_in orders
    // never need a shipping method to complete pay→ship→deliver→finish.
    if (
      (!order.delivery_type ||
        !SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES.has(order.delivery_type)) &&
      !order.shipping_method_id
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_REQUIRED_FOR_FLOW_001);
    }

    const hasSuccessfulPayment = (order.payments || []).some(
      (p) => p.state === 'succeeded',
    );

    // Reparto financiero activo: sin saldar sigue totalmente bloqueado
    // (SPLIT_ACCOUNT_LOCKED); saldado, el cobro se omite y solo avanza el
    // ciclo de vida. Ninguna mutacion de dinero se habilita.
    const splitSettled = isFinancialSplitSettled(order);
    if (order.active_financial_split_id && !splitSettled) {
      assertNoActiveFinancialSplit(order);
      assertNotLodgingFolioOrder(order);
    }

    // 1) Pay (only if not already paid)
    const unpaidBalance = getUnpaidBalanceForFinish(order);
    const requiresPayment =
      unpaidBalance > 0.01 ||
      (!hasSuccessfulPayment && order.grand_total == null);
    if (requiresPayment && !splitSettled) {
      if (!dto.payment) {
        throw new VendixHttpException(
          ErrorCodes.ORD_FAST_TRACK_PAYMENT_REQUIRED_001,
        );
      }
      // B13 — fastTrackOrder's one-shot state machine (pay → ship → deliver →
      // finish, below) depends on payOrder's OLD strict throw when kitchen
      // items are still pending: without it, `current.state === 'processing'`
      // would fall into the `ship` step and auto-deliver/auto-finish an order
      // whose kitchen never handed the items off. The direct "pagar" call
      // (order detail / `/flow/pay`) does NOT pass this flag and gets the new
      // lenient `processing` (paid) behavior instead — see payOrder above.
      await this.payOrder(orderId, dto.payment, {
        strictKitchenPending: true,
        deferFinish: dto.confirm_delivery === false,
      });
      stepsExecuted.push('pay');
    }

    // QUI-1160: una orden de total $0 no tiene cobro que registrar. Sin esto
    // quedaba varada en `created`: `pay` la da por pagada (0 ≥ 0) y aquí
    // ningún paso la movía. QUI-1307: vale para cualquier línea (un producto
    // con cupón del 100 % también), no solo para servicios «Sin costo», pero
    // exige una línea viva: una orden con todas sus líneas canceladas no tiene
    // nada que cerrar ni gasta el cupón (misma regla que «Finalizar Orden»).
    const zeroTotalWithoutPayment =
      !requiresPayment &&
      !hasSuccessfulPayment &&
      isZeroTotalOrder(order) &&
      hasLiveOrderLine(order);

    // Recuperacion de ordenes atascadas (mesa con reparto saldado en draft):
    // promover draft->created (idempotente; no re-consume lo consumido al fire)
    // y avanzar a processing sin tocar pagos. Igual para la orden de $0.
    const zeroTotalAdvance = zeroTotalWithoutPayment && !splitSettled;
    if (splitSettled || zeroTotalWithoutPayment) {
      await this.advanceUnchargedOrderToProcessing(
        orderId,
        { zeroTotalGuards: zeroTotalAdvance },
        stepsExecuted,
      );
    }

    // Reload to pick up state transitions performed by payOrder
    let current = await this.getOrder(orderId);

    // If payOrder already finished the order (direct_delivery path), we're done.
    if (current.state === 'finished') {
      if (zeroTotalAdvance) await this.recognizeZeroTotalSale(orderId);
      this.eventEmitter.emit('order.fast_tracked', {
        store_id: current.store_id,
        order_id: orderId,
        order_number: current.order_number,
        steps_executed: stepsExecuted,
        final_state: current.state,
      });

      return this.prisma.orders.findFirst({
        where: { id: orderId },
        include: this.fastTrackIncludes(),
      });
    }

    // 2) Ship (processing → shipped) — fast track alone is allowed to skip
    // the shipping method for pickup/dine_in (see the widened precheck
    // above and `shipOrder`'s `allowExemptDeliveryTypes`).
    if (current.state === 'processing') {
      await this.shipOrder(orderId, dto.ship ?? {}, false, {
        allowExemptDeliveryTypes: true,
      });
      stepsExecuted.push('ship');
      current = await this.getOrder(orderId);
    }

    // 3) Deliver (shipped → delivered). Fast-track callers can explicitly
    // leave this step pending when the customer has not received the order.
    const confirmDelivery = dto.confirm_delivery !== false;
    if (current.state === 'shipped' && confirmDelivery) {
      await this.deliverOrder(orderId, dto.deliver ?? {});
      stepsExecuted.push('deliver');
      current = await this.getOrder(orderId);
    }

    // 4) Confirm delivery (delivered → finished)
    if (current.state === 'delivered' && confirmDelivery) {
      await this.confirmDelivery(orderId);
      stepsExecuted.push('finish');
      current = await this.getOrder(orderId);
    }

    // QUI-1307 — la orden de $0 que se cerró aquí sin cobro deja el mismo
    // rastro que su cobro POS: asiento de la venta y factura automática. Si el
    // paso «finish» corrió, `confirmDelivery` ya lo dejó: no se repite; si se
    // detuvo antes de cerrar (`confirm_delivery: false`), lo dejará
    // `confirmDelivery` al finalizar.
    if (
      zeroTotalAdvance &&
      current.state === 'finished' &&
      !stepsExecuted.includes('finish')
    ) {
      await this.recognizeZeroTotalSale(orderId);
    }

    this.eventEmitter.emit('order.fast_tracked', {
      store_id: current.store_id,
      order_id: orderId,
      order_number: current.order_number,
      steps_executed: stepsExecuted,
      final_state: current.state,
    });

    this.logger.log(
      `Order #${orderId} fast-tracked: steps=[${stepsExecuted.join(',')}] final_state=${current.state}`,
    );

    return this.prisma.orders.findFirst({
      where: { id: orderId },
      include: this.fastTrackIncludes(),
    });
  }

  /**
   * Lleva a `processing`, sin tocar pagos, una orden que no tiene nada que
   * cobrar: el reparto financiero ya saldado, o la orden de $0 (QUI-1160 /
   * QUI-1307). Promueve el borrador (idempotente; no re-consume lo consumido
   * al fire) y avanza `created`/`pending_payment` a `processing`.
   *
   * `zeroTotalGuards` (orden de $0): igual que `payOrder({ strictKitchenPending })`,
   * con platos en cocina no avanza (caería en `ship` a medio entregar), y un
   * borrador que gestiona otro flujo (mesa abierta, atención, folio de hotel)
   * no se promueve ({@link assertZeroTotalDraftIsFree}).
   */
  private async advanceUnchargedOrderToProcessing(
    orderId: number,
    opts: { zeroTotalGuards: boolean },
    stepsExecuted: string[],
  ): Promise<void> {
    if (opts.zeroTotalGuards && (await this.hasPendingKitchenItems(orderId))) {
      throw new VendixHttpException(ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS);
    }
    const stuck = await this.getOrder(orderId);
    if (opts.zeroTotalGuards) {
      await this.assertZeroTotalDraftIsFree(stuck);
      // Misma guarda de stock que `promoteDraftToCreated` (no-op fuera de
      // `draft`), pero ANTES de registrar el cupón: sin stock, el cupón no se
      // consume y la orden queda como estaba.
      await this.assertSplitSourceSettleable(orderId, stuck.store_id, this.prisma);
      await this.commitCouponUseWithoutPayment(stuck);
    }
    if (stuck.state === 'draft') {
      await this.promoteDraftToCreated(orderId, stuck.store_id);
      stepsExecuted.push('promote');
    }
    const promoted = await this.getOrder(orderId);
    if (promoted.state === 'created' || promoted.state === 'pending_payment') {
      this.validateTransition(promoted.state as OrderState, 'processing');
      await this.updateOrderState(orderId, 'processing', {});
      stepsExecuted.push('process');
    }
  }

  /**
   * QUI-1307 — la orden de $0 se cierra sin pasar por `flow/pay`, que es donde
   * se registra el uso del cupón. Se registra aquí, ANTES de cambiar el estado:
   * un cupón agotado bloquea el cierre (la orden queda como estaba) en vez de
   * regalar otra venta completa. La fila de la orden se bloquea para que un
   * doble clic no cuente el uso dos veces; `commitCouponUseForOrder` ya es
   * idempotente por `(order_id, coupon_id)`.
   */
  private async commitCouponUseWithoutPayment(order: {
    id: number;
    store_id: number;
    coupon_id?: number | null;
  }): Promise<void> {
    if (!order.coupon_id) return;
    const afterCommit: Array<() => Promise<void>> = [];
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockOrderLifecycle(tx, order.id, order.store_id);
        await this.commitCouponUseForOrder(order.id, tx, afterCommit);
      });
    } catch (error) {
      if (isCouponOutOfUses(error)) {
        throw new VendixHttpException(
          ErrorCodes.ORD_ZERO_TOTAL_COUPON_EXHAUSTED_001,
          undefined,
          { coupon_id: order.coupon_id },
        );
      }
      throw error;
    }
    for (const run of afterCommit) await run();
  }

  /**
   * QUI-1307 — rastro de la orden de $0 (cupón del 100 %) cerrada sin cobro:
   * el mismo que deja el cobro POS del mismo cupón con su pago de $0.
   *  1. Asiento de la venta (`order.zero_total_sale` → DR descuento / CR
   *     ingreso + impuestos), ANTES de la factura, como el POS emite
   *     `payment.received` antes de `POS_SALE_COMPLETED_EVENT`: la factura de
   *     $0 encuentra la venta ya reconocida y no la cuenta dos veces.
   *  2. Factura electrónica automática de la venta presencial
   *     (`emitPosSaleCompletedIfFullyPaid`, con sus compuertas y su guarda de
   *     documento ya emitido). El domicilio sigue en su carril
   *     (`emitDeliveredOrderInvoiceIfReady`, que `confirmDelivery` ya llama).
   * No aplica a la orden sin valor (servicio «Sin costo»: QUI-1160 no la
   * asienta ni la factura), a un reparto activo ni a una orden con pagos (su
   * cobro ya la reconoció). Nunca lanza: la orden ya quedó cerrada.
   */
  private async recognizeZeroTotalSale(orderId: number): Promise<void> {
    let order: Awaited<ReturnType<OrderFlowService['getOrder']>>;
    try {
      order = await this.getOrder(orderId);
    } catch (error) {
      this.logger.error(
        `[zero total sale] order=${orderId}: no se pudo leer la orden: ${(error as Error)?.message}`,
      );
      return;
    }
    if (!isZeroTotalOrder(order) || isValuelessOrder(order)) return;
    if (order.active_financial_split_id != null) return;
    if (
      (order.payments ?? []).some(
        (p) => p.state === 'succeeded' || p.state === 'captured',
      )
    ) {
      return;
    }

    try {
      const { sale_tax } = await this.loadOrderSaleTax(orderId, order);
      await this.eventEmitter.emitAsync('order.zero_total_sale', {
        order_id: orderId,
        organization_id: order.stores?.organization_id,
        store_id: order.store_id,
        order_number: order.order_number,
        subtotal_amount: Number(order.subtotal_amount || 0),
        tax_amount: sale_tax.tax_amount,
        tax_breakdown: sale_tax.tax_breakdown,
        discount_amount: sale_tax.discount_amount,
        shipping_amount: sale_tax.shipping_amount,
        user_id: RequestContextService.getUserId() ?? undefined,
      });
    } catch (error) {
      this.logger.error(
        `[zero total sale] order=${orderId}: no se pudo asentar la venta sin cobro: ${(error as Error)?.message}`,
        (error as Error)?.stack,
      );
    }

    // Contado: no queda nada por cobrar. Un borrador POS nace sin forma de
    // pago y, sin pagos, la factura lo declararía a crédito
    // (`resolveOrderDianPaymentMeans`); el cobro POS del mismo cupón sale de
    // contado. Una orden ya declarada a crédito no se toca.
    if (!order.payment_form) {
      try {
        await this.prisma.orders.updateMany({
          where: { id: orderId, payment_form: null },
          data: { payment_form: '1' },
        });
      } catch (error) {
        this.logger.error(
          `[zero total sale] order=${orderId}: no se pudo fijar la forma de pago de contado: ${(error as Error)?.message}`,
        );
      }
    }

    if (order.delivery_type !== 'home_delivery') {
      await this.emitPosSaleCompletedIfFullyPaid(orderId, 'zero_total_finish');
    }
  }

  private fastTrackIncludes() {
    return {
      stores: { select: { id: true, name: true, store_code: true } },
      order_items: {
        include: {
          products: {
            include: {
              product_images: { where: { is_main: true }, take: 1 },
            },
          },
          product_variants: true,
        },
      },
      addresses_orders_billing_address_idToaddresses: true,
      addresses_orders_shipping_address_idToaddresses: true,
      payments: {
        include: {
          // Never the keys of the gateway, not even encrypted (QUI-1405).
          store_payment_method: {
            omit: { custom_config: true },
            include: { system_payment_method: true },
          },
        },
        orderBy: { created_at: 'asc' as const },
      },
      shipping_method: {
        select: {
          id: true,
          name: true,
          type: true,
          provider_name: true,
          min_days: true,
          max_days: true,
          logo_url: true,
        },
      },
      shipping_rate: {
        include: {
          shipping_zone: {
            select: { id: true, name: true, display_name: true },
          },
        },
      },
      users: {
        select: {
          id: true,
          first_name: true,
          last_name: true,
          email: true,
          phone: true,
          avatar_url: true,
        },
      },
      order_installments: {
        orderBy: { installment_number: 'asc' as const },
      },
    };
  }

  /**
   * QUI-1488 — el tramo por transferencia que debe esperar al banco, o `null` si este
   * cobro sigue como siempre. Lo que ya se entregó, el crédito, una estación y
   * «Procesar orden completa» se cobran y se verifican después.
   */
  private transferToAwait(input: {
    dto: PayOrderDto;
    legs: NormalizedLeg[];
    legMethodTypes: Record<number, string>;
    order: { payment_form?: string | null; service_session_id?: number | null };
    preClaimState: OrderState | null;
    manualPendingPayments: Array<{ gateway_response?: unknown }>;
    settings: unknown;
    excluded: boolean;
  }): NormalizedLeg | null {
    const { dto, legs, legMethodTypes, order, preClaimState } = input;
    const saved = (input.settings as { transfer_verification?: unknown } | null | undefined)?.transfer_verification;
    if (
      input.excluded ||
      resolveTransferVerification(saved).on_charge !== 'wait' ||
      dto.payment_type !== PaymentType.DIRECT ||
      dto.installment_id != null ||
      !['draft', 'created', 'pending_payment'].includes(preClaimState ?? '') ||
      order.payment_form === '2' ||
      order.service_session_id != null
    ) {
      return null;
    }
    const transfers = legs.filter(
      (leg) => legMethodTypes[leg.store_payment_method_id] === 'bank_transfer' && Number(leg.amount) > 0,
    );
    if (!transfers.length) return null;
    if (input.manualPendingPayments.some(isAwaitingBank) || transfers.length > 1) {
      throw new VendixHttpException(ErrorCodes.PAY_AWAIT_ONE_TRANSFER_001);
    }
    // La transferencia que pidió el cliente la confirma quien la registra, como siempre.
    // La que Pagos rechazó no cuenta: se anula al dejar esperando la nueva. Un aviso de
    // pago tampoco (QUI-1519): este cobro lo cierra, y avisarla no es verla en el banco.
    return input.manualPendingPayments.every(
      (payment) => isRejectedAwaitedTransfer(payment) || isReportedPayment({ state: 'pending', ...payment }),
    )
      ? transfers[0]
      : null;
  }

  /**
   * QUI-1488 — con «Esperar la confirmación», registrar una transferencia en una cuenta
   * con pagos por QR sin confirmar: devuelve la del comensal, que debe esperar al banco,
   * o `null` si este cobro sigue como siempre. Si no es exactamente esa, se resuelve en
   * la mesa: aquí se anularía o cambiaría lo que el comensal pidió.
   */
  private async dinerTransferToAwait(
    dto: PayOrderDto,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    settings: unknown,
  ): Promise<{ id: number; transaction_id?: string | null } | null> {
    const saved = (settings as { transfer_verification?: unknown } | null | undefined)?.transfer_verification;
    if (
      dto.payment_type !== PaymentType.DIRECT ||
      dto.installment_id != null ||
      order.payment_form === '2' ||
      resolveTransferVerification(saved).on_charge !== 'wait'
    ) {
      return null;
    }
    const requested = (order.payments ?? []).filter(
      (payment) => isPendingTablePayment(payment) && !isRejectedAwaitedTransfer(payment),
    );
    // La que ya espera al banco se rechaza aparte, con cualquier medio.
    if (!requested.length || requested.some(isAwaitingBank)) return null;
    const methodIds = dto.payments?.length
      ? dto.payments.map((leg) => leg.store_payment_method_id)
      : [dto.store_payment_method_id];
    const transfer = await this.prisma.store_payment_methods.findFirst({
      where: { id: { in: methodIds }, system_payment_method: { type: 'bank_transfer' } },
      select: { id: true },
    });
    if (!transfer) return null;
    const [only] = requested;
    const amount = Number(only.amount);
    const same = (value: number) => Math.abs(value - amount) <= 0.01;
    if (
      requested.length === 1 &&
      methodIds.length === 1 &&
      only.store_payment_method?.system_payment_method?.type === 'bank_transfer' &&
      !dto.tip_amount &&
      !dto.tip_value &&
      (dto.amount == null || same(Number(dto.amount))) &&
      same(getUnpaidBalanceForFinish(order))
    ) {
      return only;
    }
    // QUI-1519: si todos son avisos, el cobro del saldo completo los cierra y deja
    // esperando su transferencia, como en una orden sin mesa.
    const unpaid = getUnpaidBalanceForFinish(order);
    if (
      requested.every(isReportedPayment) &&
      ['draft', 'created', 'pending_payment', 'processing'].includes(order.state) &&
      (dto.amount == null || Number(dto.amount) >= unpaid - 0.01)
    ) {
      return null;
    }
    throw new VendixHttpException(
      ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001,
      'Esta mesa tiene pagos por confirmar que no coinciden con este cobro. Confírmalos en la mesa, o cobra ahí con «Cobrar»: la transferencia debe esperar al banco.',
    );
  }

  /** QUI-1488 — «Registrar Pago» sobre la transferencia del comensal: queda por verificar en Pagos. */
  private async awaitDinerTransfer(
    orderId: number,
    requested: { id: number; transaction_id?: string | null },
    dto: PayOrderDto,
  ) {
    const tableSessions = this.resolveTableSessions();
    if (!tableSessions) throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    const leg = dto.payments?.[0] ?? dto;
    const storeId = RequestContextService.getStoreId();
    const account =
      leg.bank_account_id != null && storeId != null
        ? await this.paymentGatewayService?.resolveAndValidateBankAccount(leg.bank_account_id, storeId, this.prisma)
        : null;
    const confirmed = await tableSessions.confirmDinerTransfer(orderId, requested.id, {
      bank_account_id: account?.id,
      payment_reference: leg.payment_reference,
    });
    return {
      order: await this.getOrder(orderId),
      payment: { id: requested.id, transaction_id: requested.transaction_id ?? null, change: 0 },
      ...(confirmed.state === 'pending' ? { awaiting_transfer: true } : {}),
    };
  }

  /** Cuenta de destino de cada tramo, comprobada para esta tienda. */
  private async resolveLegBankAccounts(
    legs: NormalizedLeg[],
    storeId: number | null | undefined,
  ): Promise<Map<NormalizedLeg, number>> {
    const resolvedBankAccountIds = new Map<NormalizedLeg, number>();
    for (const leg of legs) {
      if (leg.bank_account_id == null) continue;
      if (!this.paymentGatewayService || storeId == null) {
        throw this.wrapPaymentFailure(
          'bank_account_invalid',
          new VendixHttpException(
            ErrorCodes.SYS_INTERNAL_001,
            'No se pudo validar la cuenta bancaria del tramo: falta el contexto de tienda o el validador no está disponible.',
            { store_payment_method_id: leg.store_payment_method_id },
          ),
        );
      }
      try {
        const account =
          await this.paymentGatewayService.resolveAndValidateBankAccount(
            leg.bank_account_id,
            storeId,
            this.prisma,
          );
        resolvedBankAccountIds.set(leg, account.id);
      } catch (err) {
        // PLAN-pago-multimetodo-pendientes paso 3 — cuenta bancaria inválida
        // (inexistente, inactiva o ajena a la tienda/organización) es un
        // rechazo de VALIDACIÓN de payload, no un conflicto de estado del
        // cobro. Se relanza SIN envolver, mismo criterio que el POS
        // (`payments.service.ts` ~:239-241, :282-284, :336-338, :368-370):
        // el gateway tipa `PaymentError`, se mapea con `LEGACY_TO_NEW` y sale
        // como 400 `PAY_VALIDATE_001`. Un error no tipado (infra del
        // gateway) sí cae al 409 genérico de `wrapPaymentFailure` — igual
        // que la falta de contexto de tienda/validador arriba, que sigue
        // envuelta como `SYS_INTERNAL_001` / 500.
        if (err instanceof PaymentError) {
          const mapped = LEGACY_TO_NEW[err.code];
          throw new VendixHttpException(mapped, err.message, err.details);
        }
        throw this.wrapPaymentFailure('bank_account_invalid', err as Error);
      }
    }
    return resolvedBankAccountIds;
  }

  /**
   * Cobro multimétodo de contado — crea una fila `payments` `succeeded` por
   * tramo, cada una con su propio `transaction_id` (unicidad), su monto, su
   * referencia, su cuenta bancaria y su vuelto (sólo el tramo en efectivo).
   *
   * `gateway_response` conserva las claves planas históricas (`payment_type`,
   * `amount_received`, `change`) y, SÓLO en el tramo en efectivo, añade la
   * forma `metadata.amount_received` que escriben el POS y
   * `processMultiLegDirectPayment` y que leen `resolveCashTender`/el ticket:
   * los tramos no-efectivo no la traen para que el lector ("primer pago con
   * recibido") nunca tome el recibido de una tarjeta.
   */
  private async voidSettlementPendingMarkers(
    paymentIds: number[],
    client: Pick<Prisma.TransactionClient, 'payments'> = this.prisma as any,
  ): Promise<void> {
    if (paymentIds.length === 0) return;
    await client.payments.updateMany({
      where: { id: { in: paymentIds }, state: 'pending' },
      data: { state: 'cancelled', updated_at: new Date() },
    });
  }

  /**
   * Al cobrar se anulan los marcadores pendientes. De un aviso de pago (QUI-1519) queda
   * además qué pasó: el pago que lo registró, o que caja no lo usó.
   */
  private async closeSettlementMarkers(
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    markerIds: number[],
    payments: ReadonlyArray<{ id: number; amount: unknown; store_payment_method_id: number | null }>,
  ): Promise<void> {
    const reports = (order.payments ?? []).filter(
      (payment) => markerIds.includes(payment.id) && isReportedPayment(payment),
    );
    const isReport = (id: number) => (order.payments ?? []).some((row) => row.id === id && reportedMark(row) !== null);
    const closed = await settleReportsWithPayments(
      this.prisma as unknown as Prisma.TransactionClient,
      reports,
      // El aviso que caja confirmó en sitio ya es el pago: no registra otro aviso.
      payments.flatMap((payment) =>
        payment.store_payment_method_id == null || isReport(payment.id)
          ? []
          : [{ ...payment, store_payment_method_id: payment.store_payment_method_id }],
      ),
      true,
    );
    await this.voidSettlementPendingMarkers(markerIds.filter((id) => !reports.some((report) => report.id === id)));
    await this.recordClosedReports(order, closed);
  }

  /** El cobro ya quedó guardado: no se deshace porque falte una línea del historial. */
  private async recordClosedReports(
    order: { id: number; store_id: number; stores?: { organization_id?: number | null } | null },
    closed: ReadonlyArray<{ report: { id: number; amount?: unknown }; registeredAs: number | null }>,
  ): Promise<void> {
    try {
      for (const { report, registeredAs } of closed) {
        await this.orderHistoryService?.record(this.prisma, {
          orderId: order.id,
          storeId: order.store_id,
          organizationId: order.stores?.organization_id,
          type: 'payment_cancelled',
          paymentId: report.id,
          amount: Number(report.amount),
          payload: closedReportPayload(registeredAs),
        });
      }
    } catch (error) {
      this.logger.warn(`Order #${order.id}: reports closed without history: ${(error as Error)?.message}`);
    }
  }

  private async createLegPayments(
    orderId: number,
    currency: string,
    legs: NormalizedLeg[],
    change: number,
    historyCtx?: {
      storeId: number;
      organizationId?: number | null;
      settlementPendingPaymentIds?: number[];
      /** Fase 2 paso 5 — `'cash_on_delivery'` (COD, histórico) o `'manual_confirmation'`. */
      settlementOrigin?: string;
      /** Comprobante del marcador manual anulado → metadata del pago real. */
      settlementReceipt?: {
        receipt_s3_key: string | null;
        receipt_uploaded_at: Date | string | null;
        bank_account_id: number | null;
      } | null;
      paymentMethodTypes?: Record<number, string>;
      paymentMethodModes?: Record<number, string | null>;
      /** Una ruta devolvió parte de la venta: no la asienta este cobro. */
      routeUndelivered?: boolean;
      deferCashMovementUntilFinish?: boolean;
      deferCashSignalRequired?: boolean;
      deferredCashSessionId?: number | null;
      deferredCashSignalId?: number | null;
      deferredCashReadyState?: 'finished' | 'delivered' | null;
      deferredCashCompensationState?: OrderState | null;
      /** B23 — clave de idempotencia de `flow/pay` (solo la guarda el primer tramo). */
      financialIdempotencyKey?: string | null;
      /**
       * Pago online manual `pending` (fila completa de `getOrder`) que el
       * PRIMER tramo confirma en sitio: pasa a `succeeded` con el monto, el
       * método, la cuenta, la referencia y el vuelto del tramo, conservando su
       * comprobante y su `transaction_id`. Los tramos siguientes se crean.
       */
      confirmInPlacePayment?: any | null;
      /** QUI-1519 — aviso que respalda cada tramo: el pago nuevo hereda su comprobante. */
      reportsByLeg?: ReadonlyArray<ReportEvidence | null>;
      /** Ajustes que este cobro ya leyó; sin ellos se leen al registrar la caja. */
      settings?: StoreSettings;
    },
  ): Promise<
    Array<{
      payment: any;
      leg: NormalizedLeg;
      transactionId: string;
      /** Estado previo de la fila confirmada en sitio (para compensar). */
      confirmedInPlaceOriginal?: any;
    }>
  > {
    // Fase 2 paso 5 — bloque de liquidación (COD o manual) que viaja en la
    // metadata de cada tramo + `payment_registered`. Sólo campos con valor; el
    // camino COD queda byte a byte (`payment_origin` + ids, sin comprobante).
    const settlementIds = historyCtx?.settlementPendingPaymentIds ?? [];
    const settlementReceiptFields = Object.fromEntries(
      Object.entries({
        receipt_s3_key: historyCtx?.settlementReceipt?.receipt_s3_key ?? null,
        receipt_uploaded_at:
          historyCtx?.settlementReceipt?.receipt_uploaded_at ?? null,
        bank_account_id: historyCtx?.settlementReceipt?.bank_account_id ?? null,
      }).filter(([, value]) => value != null),
    );
    // Plan PLAN-pago-multimetodo-fixes paso 1 — objetivo 4: la cuenta
    // bancaria de cada tramo se resuelve y valida ANTES de abrir la
    // transacción (mismo gateway que ya usa el POS,
    // `payments.service.ts:5275`/`:5544`), para rechazar una cuenta ajena a
    // la tienda sin tocar `payments`. Fail-closed: si el gateway no resolvió
    // por DI (specs históricas sin este dependiente) o falta `storeId` en el
    // contexto, un tramo con `bank_account_id` se rechaza en vez de confiar
    // en el id crudo que mandó el navegador.
    const resolvedBankAccountIds = await this.resolveLegBankAccounts(legs, historyCtx?.storeId);

    // Plan PLAN-pago-multimetodo-fixes paso 1 — objetivo 1: todos los tramos
    // y su `payment_registered` corren en UNA sola `$transaction`. Si el
    // segundo `payments.create` falla, Prisma revierte el primero y no queda
    // ninguna fila `succeeded` huérfana (antes corrían fuera de transacción,
    // uno por uno, con `this.prisma`).
    const deferredCashSession = historyCtx?.deferCashSignalRequired
      ? await this.resolveCashSessionForSale(historyCtx.settings)
      : null;
    return this.prisma.$transaction(async (tx) => {
      const created: Array<{
        payment: any;
        leg: NormalizedLeg;
        transactionId: string;
        confirmedInPlaceOriginal?: any;
      }> = [];
      const inPlace = historyCtx?.confirmInPlacePayment ?? null;
      const cashMovements: Array<any | null> = [];
      if (deferredCashSession && historyCtx?.deferCashSignalRequired) {
        const userId = RequestContextService.getUserId();
        if (!userId) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
        historyCtx.deferredCashSessionId = deferredCashSession.id;
        const organizationId = historyCtx.organizationId ?? RequestContextService.getOrganizationId();
        if (!organizationId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
        historyCtx.deferredCashSignalId =
          await this.movementsService.createDeferredSaleCashMovementSignal(tx, {
            session_id: deferredCashSession.id,
            store_id: historyCtx.storeId,
            order_id: orderId,
            user_id: userId,
            organization_id: organizationId,
            ready_state: historyCtx.deferredCashReadyState ?? 'finished',
            compensation_state: historyCtx.deferredCashCompensationState ?? 'created',
          });
      }
      // Take the session lock before creating new payments. For an in-place
      // manual confirmation, first claim the pending payment below; stale
      // markers must not create a movement. Direct-delivery confirmations
      // defer the movement until the order finish succeeds.
      for (const [legIndex, leg] of legs.entries()) {
        cashMovements.push(
          historyCtx && Number(leg.amount) > 0 && !inPlace
            ? await this.recordPayOrderCashMovement(
                historyCtx.storeId,
                orderId,
                leg.amount,
                historyCtx.paymentMethodTypes?.[leg.store_payment_method_id] ??
                  (leg.is_cash ? 'cash' : ''),
                undefined,
                tx,
                undefined,
                historyCtx.paymentMethodModes?.[leg.store_payment_method_id],
                historyCtx.settings,
              )
            : null,
        );
      }
      const chargedTips = await resolveChargedTips(
        tx,
        orderId,
        legs.map((leg) => Number(leg.amount)),
      );
      for (const [legIndex, leg] of legs.entries()) {
        // Ausente ⇒ pago exacto (igual que el escalar de hoy); nunca falsy.
        const legReceived = leg.amount_received ?? leg.amount;
        let payment: any;
        let transactionId: string;
        let confirmedInPlaceOriginal: any;
        if (inPlace && legIndex === 0) {
          // Confirmación en sitio del pago online manual. Guardia de estado:
          // sólo una fila todavía `pending` se confirma; si otro proceso ya la
          // movió, se rechaza (nunca se cobra dos veces el mismo pago).
          transactionId =
            inPlace.transaction_id ?? (await this.generateTransactionId());
          const previousResponse =
            inPlace.gateway_response &&
            typeof inPlace.gateway_response === 'object' &&
            !Array.isArray(inPlace.gateway_response)
              ? (inPlace.gateway_response as Record<string, any>)
              : {};
          const previousMetadata =
            previousResponse.metadata &&
            typeof previousResponse.metadata === 'object'
              ? previousResponse.metadata
              : {};
          const sameMethod =
            inPlace.store_payment_method_id == null ||
            inPlace.store_payment_method_id === leg.store_payment_method_id;
          const confirmed = await tx.payments.updateMany({
            where: {
              id: inPlace.id,
              state: 'pending',
              // Datáfono al entregar: si una ruta bajó el monto mientras tanto,
              // no se cobra lo que volvió (QUI-1376).
              ...(inPlace.store_payment_method?.system_payment_method?.type ===
              'voucher'
                ? { amount: inPlace.amount }
                : {}),
            },
            data: {
              store_payment_method_id: leg.store_payment_method_id,
              bank_account_id:
                resolvedBankAccountIds.get(leg) ??
                leg.bank_account_id ??
                (sameMethod ? (inPlace.bank_account_id ?? null) : null),
              amount: leg.amount,
              state: 'succeeded',
              collected_by_user_id: currentCollectorUserId(),
              transaction_id: transactionId,
              ...(historyCtx?.financialIdempotencyKey
                ? { financial_idempotency_key: historyCtx.financialIdempotencyKey }
                : {}),
              gateway_reference:
                leg.payment_reference ?? inPlace.gateway_reference ?? null,
              paid_at: new Date(),
              updated_at: new Date(),
              gateway_response: {
                ...previousResponse,
                payment_type: 'direct',
                amount_received: leg.amount_received,
                change: leg.is_cash ? change : 0,
                ...chargedTipField(chargedTips[legIndex]),
                metadata: {
                  ...previousMetadata,
                  ...(leg.is_cash ? { amount_received: legReceived } : {}),
                  payment_origin:
                    historyCtx?.settlementOrigin ?? 'manual_confirmation',
                  confirmed_in_place: true,
                  original_pending_payment_ids: settlementIds,
                  original_store_payment_method_id:
                    inPlace.store_payment_method_id ?? null,
                  original_amount:
                    inPlace.amount != null ? Number(inPlace.amount) : null,
                  ...settlementReceiptFields,
                },
              },
            },
          });
          if (!confirmed || confirmed.count !== 1) {
            throw this.wrapPaymentFailure('manual_payment_not_pending', {
              order_id: orderId,
              payment_id: inPlace.id,
            });
          }
          payment = await tx.payments.findFirst({ where: { id: inPlace.id } });
          if (!payment) {
            throw this.wrapPaymentFailure('manual_payment_not_pending', {
              order_id: orderId,
              payment_id: inPlace.id,
            });
          }
          confirmedInPlaceOriginal = inPlace;
        } else {
          transactionId = await this.generateTransactionId();
          payment = await tx.payments.create({
            data: {
              order_id: orderId,
              store_payment_method_id: leg.store_payment_method_id,
              bank_account_id:
                resolvedBankAccountIds.get(leg) ?? leg.bank_account_id ?? null,
              amount: leg.amount,
              currency,
              state: 'succeeded',
              collected_by_user_id: currentCollectorUserId(),
              transaction_id: transactionId,
              ...(legIndex === 0 && historyCtx?.financialIdempotencyKey
                ? { financial_idempotency_key: historyCtx.financialIdempotencyKey }
                : {}),
              gateway_reference: leg.payment_reference ?? null,
              paid_at: new Date(),
              gateway_response: {
                payment_type: 'direct',
                amount_received: leg.amount_received,
                change: leg.is_cash ? change : 0,
                ...chargedTipField(chargedTips[legIndex]),
                ...(leg.is_cash || settlementIds.length
                  ? { metadata: {
                      ...(leg.is_cash ? { amount_received: legReceived } : {}),
                      ...(settlementIds.length
                        ? {
                            payment_origin: historyCtx?.settlementOrigin ?? 'cash_on_delivery',
                            original_pending_payment_ids: settlementIds,
                            ...settlementReceiptFields,
                          }
                        : {}),
                    } }
                  : {}),
              },
            },
          });
          const report = historyCtx?.reportsByLeg?.[legIndex];
          const evidence = report ? evidenceFromReport(report, payment) : {};
          if (Object.keys(evidence).length) {
            payment = await tx.payments.update({ where: { id: payment.id }, data: evidence });
          }
        }
        if (
          inPlace &&
          !historyCtx?.deferCashSignalRequired &&
          historyCtx &&
          Number(leg.amount) > 0
        ) {
          cashMovements[legIndex] = await this.recordPayOrderCashMovement(
            historyCtx.storeId,
            orderId,
            leg.amount,
            historyCtx.paymentMethodTypes?.[leg.store_payment_method_id] ??
              (leg.is_cash ? 'cash' : ''),
            undefined,
            tx,
            undefined,
            historyCtx.paymentMethodModes?.[leg.store_payment_method_id],
            historyCtx.settings,
          );
        }
        const movement = cashMovements[legIndex];
        if (movement?.id != null) {
          await tx.cash_register_movements.update({
            where: { id: movement.id },
            data: { payment_id: payment.id },
          });
        }
        created.push({
          payment,
          leg,
          transactionId,
          ...(confirmedInPlaceOriginal ? { confirmedInPlaceOriginal } : {}),
        });
        // Plan order-truth-and-invoice-tz — un `payment_registered` por
        // tramo, con el MISMO `tx` que el `payments.create` de arriba: si la
        // transacción revierte, el evento revierte con ella.
        if (historyCtx) {
          await this.orderHistoryService?.record(tx, {
            orderId,
            storeId: historyCtx.storeId,
            organizationId: historyCtx.organizationId ?? null,
            type: 'payment_registered',
            paymentId: payment.id,
            amount: leg.amount,
            ...(settlementIds.length
              ? { payload: {
                  payment_origin: historyCtx.settlementOrigin ?? 'cash_on_delivery',
                  original_pending_payment_ids: settlementIds,
                  ...settlementReceiptFields,
                  actual_store_payment_method_id: leg.store_payment_method_id,
                  actual_method: leg.accounting_method,
                  ...(confirmedInPlaceOriginal ? { confirmed_in_place: true } : {}),
                } }
              : {}),
          });
        }
        // PLAN-pago-multimetodo-pendientes paso 2 — porción de venta del
        // evento `payment.received`, calculada SECUENCIALMENTE (mismo patrón
        // que `processMultiLegDirectPayment` del POS,
        // `payments.service.ts:5450`): en este punto de la transacción sólo
        // existen los tramos ANTERIORES, así que son los únicos
        // `prior_amounts` posibles y el último tramo toma el remanente
        // exacto. Calcularlo por lote DESPUÉS de crear todos los tramos
        // rompería esta garantía: cada uno vería a sus hermanos como
        // "previos" y la Σ de porciones dejaría de cuadrar con la orden.
        //
        // Envuelto en try/catch: esto es enriquecimiento de LECTURA para el
        // evento que se emite más tarde (`emitLegPaymentReceivedEvents`),
        // nunca el registro del cobro en sí. Un fallo acá (p.ej. un mock de
        // test sin `orders.findUnique`, o una lectura que revienta) degrada
        // a `sale_share: undefined` — el payload cae íntegro a los totales
        // de la orden (mismo contrato que el pago escalar) — pero JAMÁS debe
        // abortar la transacción que ya está creando la fila `succeeded`.
        try {
          const routeSale = historyCtx?.routeUndelivered
            ? await resolveDispatchPaymentSale(tx, {
                order_id: orderId,
                payment_id: payment.id,
                settled: Number(leg.amount),
              })
            : null;
          if (routeSale) {
            await tx.payments.update({
              where: { id: payment.id },
              data: {
                gateway_response: withRecognizedSale(
                  payment.gateway_response ?? {},
                  routeSale,
                ),
              },
            });
          }
          (payment as any).sale_share =
            routeSale ??
            (await resolvePaymentReceivedSaleFields(tx, {
              order_id: orderId,
              payment_id: payment.id,
              amount: Number(leg.amount),
            }));
        } catch (error) {
          this.logger.warn(
            `resolvePaymentReceivedSaleFields failed for order ${orderId} payment ${payment.id}; payment.received usará los totales de la orden: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      if (
        historyCtx?.deferredCashSignalId != null &&
        historyCtx.deferredCashSessionId != null
      ) {
        await this.movementsService.attachDeferredSaleCashMovementPayments(tx, {
          failure_id: historyCtx.deferredCashSignalId,
          session_id: historyCtx.deferredCashSessionId,
          store_id: historyCtx.storeId,
          order_id: orderId,
          payment_ids: created
            .filter(({ leg }) => Number(leg.amount) > 0)
            .map(({ payment }) => payment.id),
        });
      }
      return created;
    });
  }

  /**
   * Compensación multimétodo — cancela TODAS las filas creadas en el intento
   * con el mismo `cancellation_reason` (regla "un payment por intento"), las
   * `N` actualizaciones corren en una sola `$transaction` para que la
   * compensación sea todo o nada.
   */
  private async cancelLegPayments(
    legPayments: Array<{
      payment: any;
      leg: NormalizedLeg;
      confirmedInPlaceOriginal?: any;
    }>,
    cancellationReason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // B02 — cada tramo anulado (o devuelto a `pending` en sitio) que dejó un
      // `sale` recibe su contramovimiento en la MISMA tx; los diferidos nunca
      // crearon `sale`, así que no tienen nada que compensar.
      const compensationOpts = {
        // S03 (excepción): mismo cajón y mismo instante que el `sale`.
        saleSessionFirst: true,
        referenceFor: (paymentId: number, saleId: number) =>
          `payment_compensated:${paymentId}:${saleId}`,
        dedupeFor: (paymentId: number, saleId: number) =>
          `payment_compensated:${paymentId}:${saleId}`,
        notesFor: (paymentId: number, orderId: number) =>
          `Compensación del pago #${paymentId} de la orden #${orderId}: ${cancellationReason}`,
      };
      await this.recordPaymentCompensationInTx(
        tx,
        legPayments
          .filter(({ confirmedInPlaceOriginal }) => !confirmedInPlaceOriginal)
          .map(({ payment }) => payment.id),
        compensationOpts,
      );
      // Confirmado en sitio: el pago vuelve a `pending` y puede confirmarse de
      // nuevo, así que su `sale` compensado se desvincula del pago.
      await this.recordPaymentCompensationInTx(
        tx,
        legPayments
          .filter(({ confirmedInPlaceOriginal }) => !!confirmedInPlaceOriginal)
          .map(({ payment }) => payment.id),
        { ...compensationOpts, unlinkSale: { reason: cancellationReason } },
      );
      for (const { payment, confirmedInPlaceOriginal: original } of legPayments) {
        if (original) {
          // La fila confirmada en sitio era el pago online del cliente: no se
          // anula, vuelve a `pending` tal como estaba (sigue esperando que el
          // personal lo registre).
          await tx.payments.update({
            where: { id: payment.id },
            data: {
              state: 'pending',
              // B23: libera la clave de idempotencia única global para el reintento.
              financial_idempotency_key: null,
              store_payment_method_id: original.store_payment_method_id ?? null,
              bank_account_id: original.bank_account_id ?? null,
              amount: original.amount,
              transaction_id: original.transaction_id ?? payment.transaction_id,
              gateway_reference: original.gateway_reference ?? null,
              paid_at: original.paid_at ?? null,
              updated_at: new Date(),
              gateway_response: original.gateway_response ?? Prisma.DbNull,
            },
          });
          continue;
        }
        await tx.payments.update({
          where: { id: payment.id },
          data: {
            state: 'cancelled',
            // B23: libera la clave de idempotencia única global para el reintento.
            financial_idempotency_key: null,
            updated_at: new Date(),
            gateway_response: {
              ...((payment.gateway_response as object) ?? {}),
              cancellation_reason: cancellationReason,
            },
          },
        });
      }
    });
  }

  /**
   * Respuesta de cobro con tramos: `payment` conserva la forma histórica
   * (primer `transaction_id` + vuelto total del acto) y `payments[]` sólo se
   * añade en multi (2+ tramos), igual que el POS — el escalar queda
   * byte a byte para la app móvil.
   */
  private buildLeggedPaymentResponse(
    legPayments: Array<{
      payment: any;
      leg: NormalizedLeg;
      transactionId: string;
    }>,
    change: number,
  ): {
    payment: { transaction_id: string; change: number };
    payments?: Array<{
      id: number;
      transaction_id: string;
      store_payment_method_id: number;
      amount: number;
      change: number;
      payment_method: string;
    }>;
  } {
    const payment = {
      transaction_id: legPayments[0].transactionId,
      change,
    };
    if (legPayments.length < 2) return { payment };
    return {
      payment,
      payments: legPayments.map(({ payment: row, leg, transactionId }) => ({
        id: row.id,
        transaction_id: transactionId,
        store_payment_method_id: leg.store_payment_method_id,
        amount: leg.amount,
        change: leg.is_cash ? change : 0,
        payment_method: leg.display_name,
      })),
    };
  }

  private async resolveCashSessionForSale(
    loaded?: StoreSettings,
  ): Promise<{ id: number } | null> {
    // Constructor-only specs and optional integrations may omit settings; in
    // production this dependency is always registered.
    if (!this.settingsService?.getSettings) return null;
    const settings = loaded ?? (await this.settingsService.getSettings());
    if (!(settings as any)?.pos?.cash_register?.enabled) return null;
    const userId = RequestContextService.getUserId();
    if (!userId) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    const session = await this.sessionsService.getActiveSession(userId);
    if (!session) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    return { id: session.id };
  }

  /** Create a sale movement in the caller's payment transaction. */
  private async recordPayOrderCashMovement(
    storeId: number,
    orderId: number,
    amount: number,
    paymentMethodType: string,
    paymentId: number | undefined,
    tx: Prisma.TransactionClient,
    sessionId?: number,
    processingMode?: string | null,
    settings?: StoreSettings,
  ): Promise<any | null> {
    // Cupón 100 %: sin dinero no hay movimiento que insertar.
    if (!(Number(amount) > 0)) return null;
    const session = sessionId != null
      ? { id: sessionId }
      : await this.resolveCashSessionForSale(settings);
    if (!session) return null;
    // Same policy as the POS (B08/B26): gateway / on-delivery methods leave no
    // movement and a method without a type is rejected.
    if (!shouldRecordCashMovement(paymentMethodType, processingMode)) return null;
    const userId = RequestContextService.getUserId();
    if (!userId) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    return this.movementsService.recordSaleMovement(session.id, {
      store_id: storeId,
      user_id: userId,
      amount,
      payment_method: paymentMethodType,
      order_id: orderId,
      payment_id: paymentId,
    }, tx);
  }

  /** Manual in-place confirmations on direct delivery only count as cash after
   * the canonical order finish succeeds. */
  private async recordDeferredLegCashMovements(
    storeId: number,
    orderId: number,
    legPayments: Array<{ payment: any; leg: NormalizedLeg }>,
    historyCtx: {
      deferredCashSessionId: number | null;
      deferredCashSignalId: number | null;
      deferredCashReadyState: 'finished' | 'delivered' | null;
      deferredCashCompensationState: OrderState | null;
      paymentMethodTypes?: Record<number, string>;
    },
  ): Promise<void> {
    if (historyCtx.deferredCashSessionId == null || historyCtx.deferredCashSignalId == null) return;
    const userId = RequestContextService.getUserId();
    if (!userId) throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    await this.prisma.$transaction(async (tx) => {
      await this.movementsService.completeDeferredSaleCashMovement(tx, {
        failure_id: historyCtx.deferredCashSignalId!,
        session_id: historyCtx.deferredCashSessionId!,
        store_id: storeId,
        order_id: orderId,
        user_id: userId,
        ready_state: historyCtx.deferredCashReadyState ?? 'finished',
        compensation_state: historyCtx.deferredCashCompensationState ?? 'created',
        payment_ids: legPayments.filter(({ leg }) => Number(leg.amount) > 0).map(({ payment }) => payment.id),
        movements: legPayments
          .filter(({ leg }) => Number(leg.amount) > 0)
          .map(({ payment, leg }) => {
            // The row confirmed in place is read back without its method: use the
            // type this same charge already resolved for the leg.
            const type =
              payment.store_payment_method?.system_payment_method?.type ??
              historyCtx.paymentMethodTypes?.[leg.store_payment_method_id];
            // B26: never default a missing type to cash. The signal's payment_ids
            // must match, so legs are validated here rather than filtered out.
            if (!type) throw new VendixHttpException(ErrorCodes.PAY_METHOD_MISCONFIGURED);
            return { amount: leg.amount, payment_method: type, payment_id: payment.id };
          }),
      });
    });
  }

  private async cancelDeferredCashSignalAfterRestore(
    storeId: number,
    orderId: number,
    legPayments: Array<{ payment: any; leg: NormalizedLeg }>,
    historyCtx: {
      deferredCashSessionId: number | null;
      deferredCashSignalId: number | null;
      deferredCashReadyState: 'finished' | 'delivered' | null;
      deferredCashCompensationState: OrderState | null;
    },
    restoredState: OrderState | null,
  ): Promise<void> {
    if (
      historyCtx.deferredCashSessionId == null ||
      historyCtx.deferredCashSignalId == null ||
      !restoredState
    ) return;
    const userId = RequestContextService.getUserId();
    if (!userId) return;
    await this.prisma.$transaction((tx) =>
      this.movementsService.cancelDeferredSaleCashMovementSignal(tx, {
        failure_id: historyCtx.deferredCashSignalId!,
        session_id: historyCtx.deferredCashSessionId!,
        store_id: storeId,
        order_id: orderId,
        user_id: userId,
        payment_ids: legPayments.filter(({ leg }) => Number(leg.amount) > 0).map(({ payment }) => payment.id),
        ready_state: historyCtx.deferredCashReadyState ?? 'finished',
        compensation_state: historyCtx.deferredCashCompensationState ?? restoredState,
        restored_state: restoredState,
      }),
    );
  }

  /**
   * B02/B16 — contra-movimiento `refund` de los movimientos `sale` de los pagos
   * anulados, escrito DENTRO de la transacción del llamador (misma tx que anula
   * el pago: o quedan los dos o ninguno).
   *
   * Solo compensa pagos que SÍ dejaron un movimiento `sale`. Con `saleSessionFirst`
   * (compensación B02) misma sesión de la venta si sigue abierta; sin él (anular
   * pago, B16) manda la sesión del operador (cascada B03);
   * sin sesión receptora se encola en el outbox durable, nunca se pierde.
   * Actor: el usuario del contexto o, si no hay, el `user_id` del `sale` original.
   * Idempotente por `reference` + pago + orden + método.
   */
  private async recordPaymentCompensationInTx(
    tx: Prisma.TransactionClient,
    paymentIds: number[],
    opts: {
      referenceFor: (paymentId: number, saleId: number) => string;
      dedupeFor: (paymentId: number, saleId: number) => string;
      /** Tras compensar, desvincula el `sale` del pago (`payment_id: null`). */
      unlinkSale?: { reason: string };
      notesFor: (paymentId: number, orderId: number) => string;
      /** Si se informa, además cubre `sale` de la orden sin `payment_id`. */
      orphanScanOrderId?: number;
      /** Compensación B02: el contra-movimiento va a la sesión del `sale` primero. */
      saleSessionFirst?: boolean;
    },
  ): Promise<void> {
    const contextUserId = RequestContextService.getUserId();
    const sales =
      paymentIds.length > 0
        ? await tx.cash_register_movements.findMany({
            where: { type: 'sale', payment_id: { in: paymentIds } },
            select: {
              id: true,
              store_id: true,
              order_id: true,
              payment_id: true,
              amount: true,
              payment_method: true,
              user_id: true,
            },
          })
        : [];

    const enqueueOrWarn = async (
      outcome: Awaited<
        ReturnType<MovementsService['recordCompensationCashMovementDurable']>
      >,
      orderId: number,
      paymentId: number | null,
    ) => {
      if (outcome.status !== 'pending') return;
      this.logger.warn(
        `recordPaymentCompensationInTx: orden #${orderId}, pago #${paymentId ?? 'n/a'} encolado (${outcome.reason}, outbox #${outcome.failure_id})`,
      );
      await this.auditCashReversalFailure(
        orderId,
        paymentId != null ? [paymentId] : [],
        'queued_' + outcome.reason,
      );
    };

    for (const sale of sales) {
      const paymentId = sale.payment_id as number;
      const orderId = sale.order_id;
      if (orderId == null) {
        // Sale incoherente (sin orden): no se puede emparejar; nunca en silencio.
        this.logger.warn(
          `recordPaymentCompensationInTx: sale #${sale.id} del pago #${paymentId} sin order_id; sin contra-movimiento`,
        );
        await this.auditCashReversalFailure(0, [paymentId], 'sale_without_order');
        continue;
      }
      const outcome =
        await this.movementsService.recordCompensationCashMovementDurable(
          {
            store_id: sale.store_id,
            user_id: contextUserId ?? sale.user_id,
            order_id: orderId,
            payment_id: paymentId,
            amount: Number(sale.amount),
            reference: opts.referenceFor(paymentId, sale.id),
            dedupe_key: opts.dedupeFor(paymentId, sale.id),
            notes: opts.notesFor(paymentId, orderId),
            payment_method: sale.payment_method ?? 'cash',
            sale_session_first: opts.saleSessionFirst,
          },
          tx,
        );
      await enqueueOrWarn(outcome, orderId, paymentId);
      if (opts.unlinkSale) {
        // El pago vuelve a `pending` y se podrá confirmar otra vez: el `sale`
        // compensado deja de ocupar el índice único de un `sale` por pago.
        await tx.cash_register_movements.update({
          where: { id: sale.id },
          data: {
            payment_id: null,
            notes: `${UNLINKED_SALE_NOTES_PREFIX}${paymentId} tras compensación (${opts.unlinkSale.reason})`,
          },
        });
      }
    }

    if (opts.orphanScanOrderId != null) {
      const orphans = await tx.cash_register_movements.findMany({
        where: {
          type: 'sale',
          order_id: opts.orphanScanOrderId,
          payment_id: null,
        },
        select: {
          id: true,
          store_id: true,
          amount: true,
          payment_method: true,
          user_id: true,
          notes: true,
        },
      });
      for (const sale of orphans.filter(
        // BL-1: un sale ya compensado y desvinculado (unlinkSale) tiene su
        // refund `payment_compensated:*`; el barrido no debe compensarlo otra vez.
        (o) => !o.notes?.startsWith(UNLINKED_SALE_NOTES_PREFIX),
      )) {
        this.logger.warn(
          `recordPaymentCompensationInTx: orden #${opts.orphanScanOrderId}, sale #${sale.id} sin payment_id; se compensa por orden`,
        );
        const outcome =
          await this.movementsService.recordCompensationCashMovementDurable(
            {
              store_id: sale.store_id,
              user_id: contextUserId ?? sale.user_id,
              order_id: opts.orphanScanOrderId,
              payment_id: null,
              amount: Number(sale.amount),
              reference: `payment_cancelled:sale:${sale.id}`,
              dedupe_key: `payment_cancelled:sale:${sale.id}`,
              notes: `Anulación de pago de la orden #${opts.orphanScanOrderId} (sale #${sale.id} sin payment_id)`,
              payment_method: sale.payment_method ?? 'cash',
            },
            tx,
          );
        await enqueueOrWarn(outcome, opts.orphanScanOrderId, null);
      }
    }
  }

  /** Constancia de auditoría de un contra-movimiento de caja no asentado/encolado. */
  private async auditCashReversalFailure(
    orderId: number,
    paymentIds: number[],
    cause: string,
    error?: unknown,
  ): Promise<void> {
    try {
      await this.auditService.log({
        userId: RequestContextService.getUserId(),
        action: 'payment.cancel.cash_reversal_issue',
        resource: AuditResource.ORDERS,
        resourceId: orderId,
        metadata: {
          cause,
          payment_ids: paymentIds,
          error: error ? (error as Error).message : undefined,
        },
      });
    } catch (auditError) {
      this.logger.error(
        `auditCashReversalFailure: orden #${orderId}: ${(auditError as Error).message}`,
      );
    }
  }

  private async generateTransactionId(): Promise<string> {
    return `TXN-${Date.now()}-${Math.random().toString(36).substring(2, 11).toUpperCase()}`;
  }

  private async computeAndPersistEta(
    orderId: number,
    paidAt: Date,
    loaded?: StoreSettings,
  ): Promise<void> {
    try {
      const orderWithItems = await this.prisma.orders.findUnique({
        where: { id: orderId },
        include: {
          order_items: {
            include: {
              products: {
                select: { preparation_time_minutes: true },
              },
              // R8-F2 — `computeEta` resuelve variante ?? producto ??
              // default: sin este include la variante nunca llegaba.
              product_variants: {
                select: { preparation_time_minutes: true },
              },
            },
          },
          shipping_method: {
            select: { transit_time_minutes: true },
          },
        },
      });

      if (!orderWithItems) return;

      const settings = loaded ?? (await this.settingsService.getSettings());

      const eta = this.orderEtaService.computeEta(
        orderWithItems.order_items.map((item) => ({
          preparation_time_minutes:
            item.products?.preparation_time_minutes ?? null,
          variant_preparation_time_minutes:
            item.product_variants?.preparation_time_minutes ?? null,
        })),
        orderWithItems.shipping_method?.transit_time_minutes ?? 0,
        (settings as any)?.operations,
        paidAt,
      );

      await this.prisma.orders.update({
        where: { id: orderId },
        data: {
          estimated_ready_at: eta.readyAt,
          estimated_delivered_at: eta.deliveredAt,
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to compute ETA for order #${orderId}: ${error.message}`,
      );
    }
  }

  /**
   * Round 1 MAJOR #13 — consumo autoritativo del cupón en `flow/pay`.
   *
   * Reglas:
   *  - La orden debe tener `coupon_id` snapshot (seteado por el editor o por
   *    el POS que crea la orden).
   *  - NO debe existir todavía un `coupon_uses` para esta orden y cupón:
   *    el método es idempotente, así un retry de `flow/pay` o un webhook
   *    duplicado de `confirmPayment` no produce doble consumo.
   *  - Incrementa `coupons.current_uses` con un `updateMany` idempotente
   *    (`current_uses < max_uses`). count=0 ⇒ el cupón se agotó y se aborta
   *    con `ORD_EDIT_COUPON_COMMIT_001` (la orden NO queda pagada). Un cupón
   *    desactivado después de aplicarse a la orden NO bloquea (QUI-650).
   *
   * El descuento persistido se toma de `orders.discount_amount` que el
   * editor / POS ya calculó y guardó; acá NO recalculamos para no
   * divergir del cupón que el cliente vio.
   */
  private async commitCouponUseForOrder(
    orderId: number,
    transaction?: Prisma.TransactionClient,
    afterCommit: Array<() => Promise<void>> = [],
    /** `false`: contra entrega, el dinero todavía no llega y el premio sigue apartado. */
    settled = true,
  ): Promise<void> {
    const client = transaction ?? this.prisma;
    const order = await client.orders.findFirst({
      where: { id: orderId },
      // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 MAJOR.
      // `coupon_code` is needed by the audit row so SIEM rules can
      // answer "which coupon was just consumed?" without joining against
      // `coupons.code`. `store_id` is also surfaced here because the
      // audit helper expects a per-tenant trail.
      select: {
        id: true,
        coupon_id: true,
        coupon_code: true,
        customer_id: true,
        subtotal_amount: true,
        tax_amount: true,
        discount_amount: true,
        store_id: true,
        order_items: {
          where: { cancelled_at: null },
          select: {
            total_price: true,
            tax_rate: true,
            tax_amount_item: true,
            quantity: true,
            weight: true,
            order_item_taxes: {
              select: { tax_rate: true, tax_amount: true },
            },
          },
        },
        order_promotions: {
          where: { discount_amount: { gt: 0 } },
          select: { discount_amount: true },
        },
      },
    });
    if (!order?.coupon_id) return;

    // QUI-1492 — antes de mirar `coupon_uses`: una orden que se cobra después de
    // confirmada ya tiene la fila y su premio seguía apartado.
    const claimReward = (tx: Prisma.TransactionClient) =>
      claimLoyaltyRewardInTx(tx, {
        coupon_id: order.coupon_id!,
        order_id: orderId,
        user_id: RequestContextService.getUserId() ?? null,
        settled,
        unless_returned: true,
      });
    if (transaction) await claimReward(transaction);

    // Idempotencia: si ya hay un `coupon_uses` para esta orden, no
    // hacemos nada. La UNIQUE implícita `(order_id, coupon_id)` no está
    // declarada en el schema, así que la chequeamos explícitamente.
    //
    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.18 · defense-in-depth guard.
    // Esta guarda es la ÚNICA defensa contra el doble consumo cuando
    // `flow/pay` (direct) y `confirmPayment` (online) ambos llaman a este
    // helper sobre la misma orden: la combinación `(order_id, coupon_id)`
    // debe ser única por construcción. Sin esta guarda, dos `coupon_uses`
    // podrían coexistir para la misma orden y dos cargos podrían
    // incrementar el contador dos veces. La guarda aquí es explícita
    // porque el schema no tiene UNIQUE sobre ese par.
    const existing = await client.coupon_uses.findFirst({
      where: { order_id: orderId, coupon_id: order.coupon_id },
      select: { id: true },
    });
    if (existing) {
      if (!transaction) await this.prisma.$transaction(claimReward);
      return;
    }

    // El cupón pudo haber sido desactivado o cambiado por el operador
    // entre el editor y el cobro. Re-leemos su estado actual bajo el
    // scope del store para confirmar que le queda cupo.
    const coupon = await client.coupons.findFirst({
      where: { id: order.coupon_id, store_id: order.store_id },
      select: {
        id: true,
        is_active: true,
        current_uses: true,
        max_uses: true,
      },
    });
    if (!coupon) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
        undefined,
        { stage: 'commit_coupon_lookup', coupon_id: order.coupon_id },
      );
    }
    // QUI-650 — un cupón desactivado (o eliminado = desactivado) DESPUÉS de
    // aplicarse a esta orden no bloquea el cobro: el descuento ya está en la
    // orden. Se registra su uso igual que el de un cupón activo.
    if (isCouponExhausted(coupon)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
        undefined,
        {
          stage: 'commit_coupon_exhausted',
          coupon_id: order.coupon_id,
          current_uses: coupon.current_uses,
          max_uses: coupon.max_uses,
        },
      );
    }

    // Insert + increment en una transacción para que el `coupon_uses`
    // aparezca o no aparezca junto con el contador. Si el `updateMany`
    // del contador falla (race con otro cargo), no dejamos una fila
    // huérfana de `coupon_uses`.
    //
    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 1 MAJOR #10 / Round 3.5.
    // El `updateMany` es la ÚNICA operación de incremento del contador:
    // usar `update` con `current_uses: { increment: 1 }` directo NO es
    // idempotente — reintentaría el increment incluso cuando el row ya
    // no califica. `updateMany` con el WHERE condicional (`state` +
    // cupo disponible) hace que cualquier retry después de un commit
    // exitoso devuelva count=0 cuando el cupo ya se agotó, evitando el
    // sobreconteo silencioso. count=0 ⇒ `ORD_EDIT_COUPON_COMMIT_001`
    // (abort, la orden NO queda pagada).
    const promoDiscountTotal = (
      (order as { order_promotions?: Array<{ discount_amount: unknown }> })
        .order_promotions ?? []
    ).reduce((sum, p) => sum + Number(p.discount_amount ?? 0), 0);
    // `orders.discount_amount` stores BASE (pre-tax) discount while
    // `order_promotions.discount_amount` and `coupon_uses.discount_applied`
    // store GROSS (tax-included) amounts. Reconstruct gross total discount
    // from active items when available so `GROSS - GROSS` is exact even when
    // promotions and coupons stack on taxed items.
    const activeOrderItems =
      (
        order as {
          order_items?: Array<{
            total_price?: unknown;
            tax_rate?: unknown;
            order_item_taxes?: Array<{ tax_rate?: unknown; tax_amount?: unknown }>;
          }>;
        }
      ).order_items ?? [];
    let totalGrossDiscount = Number(order.discount_amount ?? 0);
    if (
      activeOrderItems.length > 0 &&
      (order as { subtotal_amount?: unknown }).subtotal_amount != null
    ) {
      const preDiscountGross = activeOrderItems.reduce((sum, item) => {
        const base = Number(item.total_price ?? 0);
        const taxRows = item.order_item_taxes ?? [];
        const preTax =
          taxRows.length > 0
            ? taxRows.reduce((tSum, t) => {
                const rate = Number(t.tax_rate ?? 0);
                return tSum + (rate > 0 ? base * rate : Number(t.tax_amount ?? 0));
              }, 0)
            : base * Number(item.tax_rate ?? 0);
        return sum + base + preTax;
      }, 0);
      const postDiscountGross =
        Number((order as { subtotal_amount?: unknown }).subtotal_amount ?? 0) -
        Number(order.discount_amount ?? 0) +
        Number((order as { tax_amount?: unknown }).tax_amount ?? 0);
      totalGrossDiscount = Math.max(
        0,
        Math.round((preDiscountGross - postDiscountGross) * 100) / 100,
      );
    }
    const couponDiscountApplied = Math.max(
      0,
      Math.round((totalGrossDiscount - promoDiscountTotal) * 100) / 100,
    );

    const write = async (tx: Prisma.TransactionClient) => {
      await tx.coupon_uses.create({
        data: {
          coupon_id: order.coupon_id as number,
          order_id: orderId,
          customer_id: (order as { customer_id?: number | null }).customer_id ?? null,
          discount_applied: couponDiscountApplied,
        },
      });
      const inc = await tx.coupons.updateMany({
        where: {
          id: order.coupon_id as number,
          // Sin límite (`max_uses = null`) ⇒ siempre incrementa.
          // Con límite ⇒ todavía hay cupo.
          OR: [
            { max_uses: null },
            { max_uses: { gt: coupon.current_uses } },
          ],
        },
        data: { current_uses: { increment: 1 } },
      });
      if (inc.count === 0) {
        // Otro cargo ganó la carrera entre el `findFirst` de arriba y
        // este update. El `coupon_uses` que acabamos de crear queda
        // dentro de la misma tx, así que el rollback automático lo
        // elimina y el caller verá `ORD_EDIT_COUPON_COMMIT_001`.
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
          undefined,
          { stage: 'commit_coupon_race', coupon_id: order.coupon_id },
        );
      }
    };
    // El premio queda usado junto con el cupón: si este se rechaza, sigue apartado.
    if (transaction) await write(transaction);
    else {
      await this.prisma.$transaction(async (tx) => {
        await claimReward(tx);
        await write(tx);
      });
    }

    // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 MAJOR.
    // Audit row AFTER commit (no antes — un fallo del `updateMany` ya
    // hizo rollback y no debe quedar un audit que afirme lo contrario).
    // El campo `coupon_code_before` se persiste aquí, no en el editor,
    // porque es el momento real de consumo: la UI puede ver un cupón
    // "WELCOME5" en el editor pero el `coupon_id` real se resuelve
    // recién en `flow/pay`; registrar aquí garantiza que el timeline
    // muestra el cupón final, no el que el operador había tecleado.
    const audit = async () => {
      try {
        await this.auditService.logCustom(
          (RequestContextService.getUserId() ?? 0) as number,
          'order.coupon_committed',
          AuditResource.ORDERS,
          {
            request_id: RequestContextService.getRequestId() ?? null,
            store_id: order.store_id ?? null,
            order_id: orderId,
            coupon_id: order.coupon_id,
            coupon_code_before: order.coupon_code ?? null,
            discount_applied: order.discount_amount ?? 0,
          },
          orderId,
        );
      } catch (auditErr) {
        // Audit es observabilidad, nunca bloquea el commit del cupón.
        this.logger.warn(
          `[order.coupon_committed audit failed] order=${orderId}: ${(auditErr as Error).message}`,
        );
      }
    };
    if (transaction) afterCommit.push(audit);
    else await audit();
  }

  /**
   * Round 1 MAJOR #11 — traductor único para los rechazos del flujo de pago.
   *
   * El caller (frontend POS, soporte, BI) ve SIEMPRE
   * `ORD_FLOW_PAYMENT_FAILED_001` (HTTP 409) — un solo código de superficie
   * que indica "este intento de cobro falló". La causa original viaja en
   * `details.cause_code` (código tipado cuando aplique) y `details.stage`
   * (etiqueta humana del punto de falla) para que la UI pueda mostrar
   * detalles accionables y soporte pueda pivotar sin reparsear strings.
   *
   * Tres modos:
   *  1. `cause` es `VendixHttpException`: el `cause_code` se toma de su
   *     `errorCode` y el `stage` provisto por el caller.
   *  2. `cause` es `Error` plano: `cause_code = 'n/a'`, mensaje libre.
   *  3. `cause` es un objeto (`{ message, ...rest }`): se usa como `details`
   *     crudo y `cause_code` viene del tercer argumento explícito.
   *
   * El `stage` NUNCA viaja como código de error — es solo una etiqueta
   * legible. La UI y soporte discriminan por `cause_code`.
   */
  /**
   * 1060 paso 3 — compensación de estado del claim de `payOrder`.
   *
   * Si el finish falla tras el claim, la orden quedaría varada en
   * `processing` (estado intermedio del race-claim, no un estado de negocio
   * válido para reintentar el cobro). Se restaura el estado previo al claim
   * para que el cajero pueda reintentar. Best-effort: si la restauración
   * falla, el operador ve la orden en `processing` y la mueve a mano (mismo
   * contrato que los rollbacks ya existentes en `payOrder`).
   *
   * También la llama el catch externo si el cobro falla antes de crear pago.
   * Sólo restaura desde `processing`: no pisa un estado que otra operación ganó.
   */
  private async restorePreClaimState(
    orderId: number,
    preClaimState: OrderState | null,
  ): Promise<void> {
    if (!preClaimState) {
      return;
    }
    try {
      await this.prisma.orders.updateMany({
        where: { id: orderId, state: 'processing' },
        data: { state: preClaimState, updated_at: new Date() },
      });
    } catch (restoreErr) {
      this.logger.error(
        `[payOrder pre-claim state restore failed] order=${orderId}: ${(restoreErr as Error).message}`,
      );
    }
  }

  /**
   * Contra entrega elegida en «Registrar Pago»: deja la orden como la deja el
   * Punto de Venta (`PaymentsService.processPosPaymentTransaction`): pago
   * `pending`, saldo completo por cobrar y `pending_payment`, que ya se puede
   * despachar. No entra plata: sin caja, sin `payment.received` y sin factura;
   * eso ocurre al recaudar (ruta, remisión o «Confirmar Pago»). Todo o nada.
   */
  private async registerCodPromise(
    orderId: number,
    input: {
      storePaymentMethodId: number;
      amount: number;
      totalPaid: number;
      currency: string | null;
      fromState: OrderState;
    },
  ) {
    this.validateTransition('created', 'pending_payment');
    const transactionId = await this.generateTransactionId();
    const publishState: Array<() => void> = [];
    const publishCoupon: Array<() => Promise<void>> = [];
    const order = await this.prisma.$transaction(async (tx) => {
      // Como en el POS, el cupón se usa al confirmar la venta: el recaudo de la
      // ruta no lo registra.
      await this.commitCouponUseForOrder(orderId, tx, publishCoupon, false);
      await tx.payments.create({
        data: {
          order_id: orderId,
          store_payment_method_id: input.storePaymentMethodId,
          amount: input.amount,
          currency: input.currency,
          state: 'pending',
          transaction_id: transactionId,
          gateway_response: {
            change: 0,
            metadata: { processing_mode: 'ON_DELIVERY' },
          },
        },
      });
      return this.updateOrderState(
        orderId,
        'pending_payment',
        { total_paid: input.totalPaid, remaining_balance: input.amount },
        {
          historyFromState: input.fromState,
          inTx: { tx, afterCommit: publishState },
        },
      );
    });
    for (const publish of publishState) publish();
    for (const publish of publishCoupon) await publish();
    this.logger.log(`Order #${orderId} left to collect on delivery (${input.amount})`);
    return {
      order,
      payment: { transaction_id: transactionId, change: 0 },
      payment_recorded: false,
    };
  }

  /** Undo only a digital reservation that was never handed to its processor. */
  private async compensateUnprocessedDigitalReservation(
    orderId: number,
    storeId: number,
    paymentId: number,
    preClaimState: OrderState | null,
    draftReservations: DraftReservationKey[],
  ): Promise<void> {
    if (!preClaimState) {
      throw new Error(`Missing pre-claim state for digital reservation ${paymentId}`);
    }
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockOrderLifecycle(tx, orderId, storeId);
      if (locked.state !== 'processing' && locked.state !== 'pending_payment') {
        throw new Error(`Digital reservation order changed state: order=${orderId} state=${locked.state}`);
      }
      const cancelled = await tx.payments.updateMany({
        where: { id: paymentId, order_id: orderId, state: 'pending' },
        data: { state: 'cancelled', updated_at: new Date() },
      });
      if (cancelled.count !== 1) {
        throw new Error(`Digital reservation already changed: payment=${paymentId}`);
      }
      if (preClaimState === 'draft') {
        for (const reservation of draftReservations) {
          await this.stockLevelManager.releaseReservationQuantity(
            'order',
            orderId,
            reservation.productId,
            reservation.variantId,
            reservation.quantity,
            'cancelled',
            tx,
            { newestFirst: true },
          );
        }
      }
      const restored = await tx.orders.updateMany({
        where: { id: orderId, store_id: storeId, state: locked.state as OrderState },
        data: { state: preClaimState, updated_at: new Date() },
      });
      if (restored.count !== 1) {
        throw new Error(`Digital reservation claim changed: order=${orderId}`);
      }
    });
  }

  /** Release only the quantity reserved by this draft claim, then reopen it
   * for retry. Both effects commit together; never release an older order
   * reserve. Bounded by `reservation.quantity` (docs/plans/no-overselling-
   * stock-guard-plan.md step 4): `promoteDraftToCreated` may have topped up
   * an identity that already carried an older reservation (e.g. a second
   * line of the same product placed earlier by `create`/`addItems`) — a
   * full-identity release here would wipe that older reservation too. */
  private async compensateClaimedDraftPayment(
    orderId: number,
    storeId: number,
    reservations: DraftReservationKey[],
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        for (const reservation of reservations) {
          await this.stockLevelManager.releaseReservationQuantity(
            'order',
            orderId,
            reservation.productId,
            reservation.variantId,
            reservation.quantity,
            'cancelled',
            tx,
            { newestFirst: true },
          );
        }
        const restored = await tx.orders.updateMany({
          where: { id: orderId, store_id: storeId, state: 'processing' },
          data: { state: 'draft', updated_at: new Date() },
        });
        if (restored.count !== 1) {
          throw new Error(`Draft payment claim changed before compensation: order=${orderId}`);
        }
      },
      { timeout: 30_000 },
    );
  }

  /**
   * Live lines of the order with their typed taxes, and the order-level sale
   * tax payload (`buildOrderSaleTaxPayload`) that `payment.received` and the
   * uncharged $0 sale (QUI-1307) carry to the accounting entry.
   */
  private async loadOrderSaleTax(
    orderId: number,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
  ) {
    const orderItemsWithTaxes = await this.prisma.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null },
      select: {
        total_price: true,
        discount_amount: true,
        quantity: true,
        tax_amount_item: true,
        weight: true,
        price_unit_quantity: true,
        item_type: true,
        order_item_taxes: {
          select: { tax_type: true, tax_amount: true, tax_rate: true },
        },
      },
    });
    const sale_tax = buildOrderSaleTaxPayload({
      product_tax_rows: orderItemsWithTaxes.flatMap((item) =>
        (item.order_item_taxes || []).map((tax) => ({
          ...tax,
          taxable_amount: Number(item.total_price || 0),
        })),
      ),
      order: order as any,
      order_items: orderItemsWithTaxes as any,
    });
    return { orderItemsWithTaxes, sale_tax };
  }

  /**
   * Emite `payment.received` por cada tramo/pago de un cobro directo de
   * `payOrder`/`confirmPayment` — MISMA forma y MISMAS fuentes de datos que
   * el emisor de referencia del POS (`payments.service.ts` ~1674-1891):
   * lee `order_items` con sus impuestos tipados, arma `sale_tax` con
   * `buildOrderSaleTaxPayload` como respaldo, resuelve la retención sufrida
   * POR TIPO DE OPERACIÓN (`resolveSufferedByOperation`, decisión del dueño
   * 2026-09-26) UNA vez por orden y arma los payloads con
   * `buildPaymentReceivedEvents` (cada pago usa su propio `sale_share`,
   * prorrateado SECUENCIALMENTE por `createLegPayments` al crearse).
   *
   * SÓLO se invoca desde el camino de ÉXITO de cada rama de `payOrder`/
   * `confirmPayment` (después de que el `updateOrderState` que cierra el
   * cobro terminó bien), nunca desde una compensación (`cancelLegPayments`):
   * una carga compensada no debe dejar ni evento emitido ni retención
   * persistida.
   *
   * Decisión de diseño (retención + huérfanos en compensación): la
   * retención se resuelve y persiste ACÁ — después del commit del estado —
   * y NO dentro de la transacción de `createLegPayments`. Si se persistiera
   * ahí (junto con los `payments.create` de cada tramo) y el `updateOrderState`
   * posterior fallara, `cancelLegPayments` sólo anula los `payments`
   * (los marca `cancelled`); nunca toca `withholding_calculations`, así que
   * las filas de retención de una venta que nunca se cerró quedarían
   * huérfanas. Persistir aquí, gateado por el mismo punto de llamada que el
   * evento, garantiza la regla: carga compensada = sin retención persistida
   * y sin evento.
   *
   * Orden interno (PR #858 hallazgos 3 y 5): se prorratea la retención a la
   * porción de este cobro, se PERSISTE y recién entonces se emite, con sólo
   * las líneas persistidas.
   *
   * Envuelta en try/catch que sólo loguea — mismo contrato que
   * `emitPosSaleCompletedIfFullyPaid`: un fallo leyendo impuestos o
   * resolviendo retención nunca debe convertir un cobro ya exitoso en un
   * error HTTP, y ninguna especificación histórica con mocks incompletos
   * puede romperse por esto.
   */
  private async emitLegPaymentReceivedEvents(
    orderId: number,
    order: Awaited<ReturnType<OrderFlowService['getOrder']>>,
    legPayments: Array<{ payment: any; leg: NormalizedLeg }>,
    bankVerified = false,
  ): Promise<void> {
    try {
      if (!legPayments || legPayments.length === 0) return;
      // Con 2+ tramos, un tramo sin `sale_share` caería a los totales de la
      // orden y cada tramo reconocería el ingreso completo. Sin asiento es
      // mejor que ingreso duplicado: se registra el error y no se emite.
      if (
        legPayments.length > 1 &&
        legPayments.some(({ payment }) => !(payment as any).sale_share)
      ) {
        this.logger.error(
          `[emitLegPaymentReceivedEvents skipped] order=${orderId}: tramo sin sale_share en cobro multitramo; payment.received no emitido`,
        );
        return;
      }
      const { orderItemsWithTaxes, sale_tax } = await this.loadOrderSaleTax(
        orderId,
        order,
      );

      let wh: WithholdingResolution = {
        lines: [],
        uvt_value_used: 0,
        counterparty_type: null,
      };
      // PR #858 — orden ya facturada (factura aceptada a medio pagar y luego
      // se cobra el resto): `onPaymentReceived` toma la rama «con factura» e
      // IGNORA la retención, y la factura ya la registró. Retener aquí dejaba
      // una fila sin asiento que el certificado contaba dos veces. Mismo
      // criterio que el asiento (`resolvePaymentInvoiceBranch`). Si la
      // comprobación falla se conserva el comportamiento previo.
      // QUI-1311 — sin ítems activos tampoco hay base sobre la que retener.
      const emptiedOrder = legPayments.some(({ payment }) => payment.emptied_order === true);
      let orderAlreadyInvoiced = false;
      try {
        const branch = emptiedOrder
          ? null
          : await resolvePaymentInvoiceBranch(this.prisma as any, {
              order_id: orderId,
              organization_id: order.stores?.organization_id,
            });
        orderAlreadyInvoiced = branch?.has_invoice === true;
      } catch (error) {
        this.logger.warn(
          `[emitLegPaymentReceivedEvents] order=${orderId}: no se pudo comprobar si la orden ya está facturada; se sigue sin ese corte: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (emptiedOrder) {
        this.logger.log(
          `[emitLegPaymentReceivedEvents] order=${orderId}: orden sin ítems activos; payment.received se emite sin retención.`,
        );
      } else if (orderAlreadyInvoiced) {
        this.logger.log(
          `[emitLegPaymentReceivedEvents] order=${orderId}: orden ya facturada; payment.received se emite sin retención.`,
        );
      } else if (this.withholdingFlow) {
        try {
          const customer_id = order.customer_id
            ? Number(order.customer_id)
            : null;
          const withholdingItems = orderItemsWithTaxes.map((item) => ({
            product_type: item.item_type,
            base: Number(item.total_price || 0),
            // PR #858 hallazgo 4 — reteIVA se calcula sobre el IVA de la
            // operación, no sobre todos los impuestos de la línea: INC/ICA
            // no entran. `tax_type` nulo = IVA (filas legadas sin tipar,
            // regla de `vendix-tax-typing`).
            ivaAmount: (item.order_item_taxes || [])
              .filter((tax) => (tax.tax_type ?? 'iva') === 'iva')
              .reduce((sum, tax) => sum + Number(tax.tax_amount || 0), 0),
          }));
          wh = await this.withholdingFlow.resolveSufferedByOperation({
            organization_id: order.stores?.organization_id,
            store_id: order.store_id,
            customer_id,
            items: withholdingItems,
          });
        } catch (error) {
          this.logger.warn(
            `resolveSufferedByOperation failed for order ${orderId}; degrading to no withholding: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          wh = { lines: [], uvt_value_used: 0, counterparty_type: null };
        }
      } else {
        this.logger.warn(
          `WithholdingFlowService no disponible para la orden ${orderId}; payment.received se emite sin retención.`,
        );
      }

      // PR #858 hallazgo 3 — con abonos previos este cobro cubre sólo
      // `grand_total − settledAmount`, pero `wh` se resolvió sobre TODOS los
      // ítems. Se escala a la porción de este cobro (Σ tramos / grand_total)
      // ANTES de repartir entre tramos; un cobro por el total es identidad.
      const portion = legPayments.reduce(
        (sum, { leg }) => sum + Number(leg.amount || 0),
        0,
      );
      const proratedLines = prorateWithholdingLines(
        wh.lines,
        portion,
        Number((order as any).grand_total || 0),
      );

      // PR #858 hallazgo 5 — persistir ANTES de emitir: un débito en la 1355
      // sin filas `withholding_calculations` que lo respalden es peor que un
      // evento sin retención. Sólo se emite lo que se persistió (mismo filtro
      // que `persistWithholdingLines`: concepto y monto > 0). Si la
      // persistencia falla, se emite sin retención y se deja log.error —
      // misma regla que `invoice-flow.service.ts` (`resolveAndPersist...`).
      let emittedLines: WithholdingLine[] = [];
      if (this.withholdingFlow && !orderAlreadyInvoiced && !emptiedOrder) {
        const persistable = proratedLines.filter(
          (line) => typeof line.concept_id === 'number' && line.amount > 0,
        );
        try {
          await this.withholdingFlow.persistWithholdingLines({
            organization_id: order.stores?.organization_id,
            store_id: order.store_id,
            invoice_id: null,
            // PR #858 hallazgo 2 — la factura de esta orden enlaza estas filas
            // en vez de insertar la sufrida otra vez.
            order_id: orderId,
            customer_id: order.customer_id ? Number(order.customer_id) : null,
            role: 'suffered',
            counterparty_type: wh.counterparty_type,
            uvt_value_used: wh.uvt_value_used,
            lines: persistable,
          });
          emittedLines = persistable;
        } catch (error) {
          this.logger.error(
            `[withholding persist failed] order=${orderId}: payment.received se emite sin retención: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          emittedLines = [];
        }
      }

      const payloads = buildPaymentReceivedEvents({
        order: {
          id: orderId,
          order_number: order.order_number,
          store_id: order.store_id,
          organization_id: order.stores?.organization_id,
          customer_id: order.customer_id,
          subtotal_amount: order.subtotal_amount,
          tip_amount: order.tip_amount,
        },
        sale_tax,
        payments: legPayments.map(({ payment, leg }) => ({
          id: payment.id,
          amount: leg.amount,
          received_amount: payment.received_amount,
          emptied_order: payment.emptied_order,
          currency: payment.currency,
          accounting_method: leg.accounting_method,
          sale_share: (payment as any).sale_share as
            | PaymentReceivedSaleFields
            | undefined,
        })),
        withholding_lines: emittedLines,
        currency: order.currency || legPayments[0].payment.currency,
        user_id: RequestContextService.getUserId() ?? null,
      });

      // En serie: el listener contable numera el asiento con MAX+1, así que
      // dos tramos emitidos a la vez chocan en `entry_number` (P2002).
      for (const payload of payloads) {
        try {
          await this.eventEmitter.emitAsync(
            'payment.received',
            bankVerified ? { ...payload, bank_verified: true } : payload,
          );
        } catch (error) {
          this.logger.error(
            `[payment.received listener failed] order=${orderId} payment=${payload.payment_id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `[emitLegPaymentReceivedEvents failed] order=${orderId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Dispara la facturación electrónica de una orden POS cobrada por el flujo
   * de orden (`flow/pay` desde el detalle, `confirmPayment` del pago online).
   *
   * Hasta acá el ÚNICO emisor de `POS_SALE_COMPLETED_EVENT` era
   * `PaymentsService.processPosPayment` (cobro de mostrador), así que las
   * órdenes —mesas incluidas— cobradas desde el detalle nunca se facturaban.
   * Se emite el MISMO evento con el MISMO payload para que
   * `PosSaleCompletedListener` sea el único dueño de la emisión.
   *
   * Compuertas (todas contra la orden PERSISTIDA, después del commit):
   *  - venta presencial (`isPresentialPosSale`): `isCounterSale` o mesa
   *    abierta por QR (`channel = 'ecommerce'` + `delivery_type = 'dine_in'`),
   *    que se factura como venta de mostrador. El ecommerce de domicilio /
   *    recogida se factura por su propio carril (checkout + webhook).
   *  - sin `active_financial_split_id`: las cuentas divididas se facturan por
   *    cuenta (`createFromFinancialAccount`); `createFromOrder` lo rechaza.
   *  - pagada COMPLETA, con la misma cuenta del cobro ({@link isSalePaid}). Un
   *    abono parcial no es una venta cerrada.
   *  - sin documento ya transmitido/anulado: la última factura de venta debe
   *    no existir o estar en `draft`/`validated`/`rejected` — exactamente los
   *    estados sobre los que `PosFiscalEmissionService.runEmission` actúa
   *    (reusa ese documento, nunca crea otro). `sent`/`accepted` ya salieron;
   *    `voided`/`cancelled` son una anulación deliberada.
   *
   * `auto_emit` se resuelve aquí igual que en payments.service
   * (`invoicing.pos.auto_emit ?? DEFAULT_POS_AUTO_EMIT`) y lo APLICA el
   * listener; no hay una segunda lectura del flag.
   *
   * Carril `booking_rental` (orden de alquiler de una reserva pagada por su
   * enlace de pago, S1/S15): no tiene borrador de checkout, así que entra a
   * este emisor sea cual sea su canal; el flag sigue al carril de la venta
   * (`invoicing.pos` en mostrador, `invoicing.ecommerce` en línea).
   *
   * Nunca lanza: el pago ya está confirmado y la facturación no puede
   * revertirlo ni romper la respuesta del cobro.
   */
  private async emitPosSaleCompletedIfFullyPaid(
    orderId: number,
    source: string,
    lane: 'presential' | 'booking_rental' = 'presential',
    loaded?: StoreSettings,
    /** El llamador ya comprobó que no se debe nada, con hasta un centavo de redondeo. */
    settled = false,
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: orderId },
        select: {
          id: true,
          store_id: true,
          order_number: true,
          channel: true,
          created_by_user_id: true,
          delivery_type: true,
          state: true,
          grand_total: true,
          tip_amount: true,
          active_financial_split_id: true,
          payments: {
            select: {
              id: true,
              state: true,
              amount: true,
              withheld_amount: true,
              gateway_response: true,
            },
          },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      });
      // cod-auto-invoicing S2 — un domicilio se factura al ENTREGARSE y
      // cobrarse, no al cobrarse: lo decide `emitDeliveredOrderInvoiceIfReady`.
      if (lane === 'presential' && order?.delivery_type === 'home_delivery') {
        // `settled`: el cierre lo llama aparte, ya con el estado final.
        if (!settled) await this.emitDeliveredOrderInvoiceIfReady(orderId, source);
        return;
      }
      if (!order) return;
      const presential = isPresentialPosSale(order);
      if (!presential && lane !== 'booking_rental') return;
      if (order.active_financial_split_id != null) return;

      if (!settled && !this.isSalePaid(order)) return;

      const latestInvoice = await this.prisma.invoices.findFirst({
        where: { order_id: orderId, invoice_type: 'sales_invoice', financial_account_id: null },
        orderBy: { created_at: 'desc' },
        select: { id: true, status: true },
      });
      if (
        latestInvoice &&
        !['draft', 'validated', 'rejected'].includes(latestInvoice.status)
      ) {
        return;
      }

      let autoEmit = presential ? DEFAULT_POS_AUTO_EMIT : DEFAULT_ECOMMERCE_AUTO_EMIT;
      try {
        const settings = loaded ?? (await this.settingsService.getSettings());
        const invoicing = (settings as any)?.invoicing;
        const flag = presential ? invoicing?.pos?.auto_emit : invoicing?.ecommerce?.auto_emit;
        if (typeof flag === 'boolean') autoEmit = flag;
      } catch (settingsErr) {
        this.logger.warn(
          `[pos invoice emit] order=${orderId}: no se pudieron leer los ajustes, se usa el default auto_emit=${autoEmit}: ${(settingsErr as Error).message}`,
        );
      }

      await this.dispatchSaleCompletedEvent(order, autoEmit, source);
    } catch (err) {
      this.logger.error(
        `[pos invoice emit] order=${orderId} (${source}) falló al preparar la emisión: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  /**
   * Emite `POS_SALE_COMPLETED_EVENT` (dueño único de la emisión:
   * `PosSaleCompletedListener` → `PosFiscalEmissionService.emitForOrder`).
   */
  private async dispatchSaleCompletedEvent(
    order: { id: number; store_id: number; order_number: string },
    autoEmit: boolean,
    source: string,
  ): Promise<void> {
    const orderId = order.id;
    const context = RequestContextService.getContext();
    let organizationId = context?.organization_id;
    if (typeof organizationId !== 'number') {
      // Defensa: los webhooks (webhook-handler → confirmPayment) corren dentro
      // de `StoreContextRunner.runInStoreContext`, que SÍ fija
      // organization_id desde la tienda. Este fallback cubre un llamador
      // futuro que invoque el flujo con un contexto sin organización.
      const store = await this.prisma.stores.findFirst({
        where: { id: order.store_id },
        select: { organization_id: true },
      });
      organizationId = store?.organization_id ?? undefined;
    }
    if (typeof organizationId !== 'number') {
      this.logger.warn(
        `[pos invoice emit] order=${orderId}: sin organization_id resoluble; no se dispara la facturación (${source})`,
      );
      return;
    }

    this.eventEmitter.emit(POS_SALE_COMPLETED_EVENT, {
      organization_id: organizationId,
      store_id: order.store_id,
      user_id: context?.user_id,
      order_id: orderId,
      order_number: order.order_number,
      auto_emit: autoEmit,
    } as PosSaleCompletedEvent);
  }

  /**
   * cod-auto-invoicing S2 — factura automática de un pedido con entrega
   * (contra entrega / domicilio del POS, o pedido de tienda en línea).
   *
   * Regla de negocio (Rafael, 2026-10-28): «se emite cuando se marca entregado
   * y si ya el pago está registrado; si no está registrado el pago, entonces
   * después de registrar el pago de una orden ya entregada. Pero esto sólo
   * cuando la factura electrónica esté marcada en los flags de emisión
   * automática».
   *
   * Por eso se llama en los DOS momentos (marcar entregado y registrar el
   * pago) y aquí se exigen ambos hechos. El borrador del checkout se reusa y
   * `runEmission` le recalcula forma/medio de pago antes de prevalidar.
   *
   * Compuertas:
   *  - pedido con entrega: `home_delivery`, o cualquier pedido de tienda en
   *    línea que no sea mesa QR;
   *  - `delivered`/`finished`, sin reparto activo y PAGADO completo;
   *  - no a crédito (`payment_form = '2'`): ese documento sale por su carril;
   *  - sin documento ya transmitido;
   *  - bandera del carril (`invoicing.pos` o `invoicing.ecommerce`
   *    `.auto_emit`) encendida — default apagado;
   *  - anti doble ingreso: el recaudo de planilla contabiliza su asiento sin
   *    `payment_id` (invisible a `findPriorSaleRecognition`). Si ese recaudo
   *    entró SIN una factura previa, ya reconoció el ingreso y emitir ahora lo
   *    contaría dos veces: se deja para revisión manual con un aviso en log.
   *    Con un borrador previo, el recaudo cruzó contra 1305 y emitir cuadra.
   *
   * Se llama DESPUÉS del asiento del pago (los llamadores lo garantizan) y
   * nunca lanza.
   */
  private async emitDeliveredOrderInvoiceIfReady(
    orderId: number,
    source: string,
    /** Igual que en {@link emitPosSaleCompletedIfFullyPaid}. */
    settled = false,
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: orderId },
        select: {
          id: true,
          store_id: true,
          order_number: true,
          channel: true,
          created_by_user_id: true,
          delivery_type: true,
          state: true,
          payment_form: true,
          grand_total: true,
          tip_amount: true,
          subtotal_amount: true,
          discount_amount: true,
          active_financial_split_id: true,
          payments: {
            select: {
              id: true,
              state: true,
              amount: true,
              withheld_amount: true,
              created_at: true,
              gateway_response: true,
            },
          },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      });
      if (!order) return;
      // QUI-1160: una orden sin valor (servicio «Sin costo») no genera factura
      // electrónica. El cupón del 100 % no se descarta aquí (trae subtotal y
      // descuento), pero QUI-1161 rechaza la factura si todo queda en $0.
      if (isValuelessOrder(order)) return;
      const presential = isPresentialPosSale(order);
      const isDeliveryOrder =
        order.delivery_type === 'home_delivery' || !presential;
      if (!isDeliveryOrder) return;
      if (order.state !== 'delivered' && order.state !== 'finished') return;
      if (order.active_financial_split_id != null) return;
      if (order.payment_form === '2') return;

      const collected = (order.payments ?? []).filter(
        (p) =>
          p.state === 'succeeded' || p.state === 'captured' || p.state === 'partially_refunded',
      );
      if (!settled && !this.isSalePaid(order)) return;

      const latestInvoice = await this.prisma.invoices.findFirst({
        where: { order_id: orderId, invoice_type: 'sales_invoice', financial_account_id: null },
        orderBy: { created_at: 'desc' },
        select: { id: true, status: true, created_at: true },
      });
      if (
        latestInvoice &&
        !['draft', 'validated', 'rejected'].includes(latestInvoice.status)
      ) {
        return;
      }

      const routeCollections = collected.filter(
        (p) =>
          (p.gateway_response as { payment_type?: string } | null)?.payment_type ===
          'dispatch_route',
      );
      if (routeCollections.length > 0) {
        const firstRoute = Math.min(
          ...routeCollections.map((p) => new Date(p.created_at).getTime()),
        );
        const invoicedBefore =
          latestInvoice?.created_at != null &&
          new Date(latestInvoice.created_at).getTime() <= firstRoute;
        if (!invoicedBefore) {
          this.logger.warn(
            `[delivered invoice emit] order=${orderId} (${source}): cobrada en planilla sin factura previa; el recaudo ya reconoció el ingreso, no se emite automáticamente para no contarlo dos veces. Facturar a mano tras revisar el asiento.`,
          );
          return;
        }
      }

      const lane = presential ? 'pos' : 'ecommerce';
      const defaultFlag = presential
        ? DEFAULT_POS_AUTO_EMIT
        : DEFAULT_ECOMMERCE_AUTO_EMIT;
      let autoEmit = defaultFlag;
      try {
        const settings = await this.settingsService.getSettings();
        const flag = (settings as { invoicing?: Record<string, { auto_emit?: unknown }> })
          ?.invoicing?.[lane]?.auto_emit;
        if (typeof flag === 'boolean') autoEmit = flag;
      } catch (settingsErr) {
        this.logger.warn(
          `[delivered invoice emit] order=${orderId}: no se pudieron leer los ajustes; se usa el default auto_emit=${defaultFlag}: ${(settingsErr as Error).message}`,
        );
      }
      if (!autoEmit) return;

      await this.dispatchSaleCompletedEvent(order, true, source);
    } catch (err) {
      this.logger.error(
        `[delivered invoice emit] order=${orderId} (${source}) falló al preparar la emisión: ${(err as Error)?.message}`,
        (err as Error)?.stack,
      );
    }
  }

  /** Clave de `flow/pay` con alcance de orden (`payments.financial_idempotency_key` es única global). */
  private buildPayIdempotencyKey(
    orderId: number,
    key?: string | null,
  ): string | null {
    const trimmed = key?.trim();
    return trimmed ? `flow_pay:${orderId}:${trimmed}` : null;
  }

  private wrapPaymentFailure(
    stage: string,
    cause: VendixHttpException | Error | Record<string, unknown>,
    explicitCauseCode?: string,
  ): VendixHttpException {
    let causeCode = explicitCauseCode ?? 'n/a';
    let message: string | undefined;
    let extraDetails: Record<string, unknown> = {};

    if (cause instanceof VendixHttpException) {
      causeCode = (cause as any).errorCode ?? causeCode;
      message = cause.message;
      // VendixHttpException stores public details in HttpException's
      // response body, not on a `.details` property of the instance.
      const causeResponse = cause.getResponse();
      const causeDetails = typeof causeResponse === 'object' && causeResponse !== null
        ? (causeResponse as { details?: Record<string, unknown> }).details
        : undefined;
      if (causeDetails && typeof causeDetails === 'object') {
        extraDetails = { ...causeDetails };
      }
    } else if (cause instanceof Error) {
      message = cause.message;
    } else if (cause && typeof cause === 'object') {
      message =
        typeof (cause as any).message === 'string'
          ? (cause as any).message
          : undefined;
      extraDetails = { ...cause };
    }

    return new VendixHttpException(
      ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001,
      message,
      {
        stage,
        cause_code: causeCode,
        ...extraDetails,
      },
    );
  }
}
