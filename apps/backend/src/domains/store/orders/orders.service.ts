import { saleLane } from './shared/sale-lane.util';
import { REFUND_INTEREST_SELECT } from './shared/credit-interest-return.util';
import { ORDER_LINK_EVENTS, continuesInNewOrder, isEmptiedOrder, readOrderLinks, retainedMoney } from './shared/emptied-order.util';
import {
  ORDER_CREATOR_SELECT,
  ORDER_PERSON_SELECT,
  PAYMENT_COLLECTOR_INCLUDE,
  orderSeller,
  paymentCollector,
  personName,
  receivableCollector,
} from '../sellers/order-people.util';
import { SURPLUS_ABONO_REFERENCE } from '../payments/utils/credit-payment-legs.util';
import { readSellerCodePolicy } from '../sellers/pos-seller.util';
import { activeSellerOrNull, findActiveSellerById } from '../sellers/seller-code.util';
import { requestProductionSaleSync } from '../production/production-sale-sync';
import { loadPendingKdsDeliveryLines } from '../kitchen-fire/kds-delivery.util';
import { loadKitchenPaperView } from '../kitchen-fire/kitchen-paper.util';
import { DELIVERED_STOCK_COST_KEY } from '../inventory/shared/helpers/delivered-stock-cost.helper';
import { loadScheduledLinesDeliveredOnSend } from '../kitchen-fire/auto-delivery.util';
import { findProductionOrderForLine } from '../production/production-order-pairing.util';
import { suggestProductionDisposition } from '../production/production-disposition.util';
import {
  isUndeliveredTillSale,
  kitchenPendingItemsWhere,
  loadClosedSaleTrace,
} from '../scheduled-orders/scheduled-orders.service';
import { loadSessionIntakeAnswers } from '../service-sessions/utils/session-intake-answers.util';
import { assertNoActiveFinancialSplit } from './shared/financial-split-policy';
import { normalizeKitchenMode } from '../kitchen-fire/kitchen-mode.util';
import {
  loadDeliverDishesPolicy,
  resolveDeliverDishesPolicy,
  type DeliverDishesPolicy,
} from '../settings/utils/dispatch-kitchen-policy.util';
import { Injectable, ConflictException, Logger, Optional, Inject, forwardRef, BadRequestException, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { CrmSegmentQueryService } from '../customers/crm/segments/crm-segment-query.service';
import { bulkOrderFilterConditions } from './utils/orders-list-filters.util';
import { tableZoneKey } from '../tables/utils/table-order.util';
import type { OrderSelectionRow } from './dto/bulk-edit-orders.dto';
import {
  assertOrderNotInvoiceLocked,
  findReopenInvoiceBlock,
  findReplacementInvoiceBlock,
  isLockingInvoice,
  isTitularInvoice,
} from './utils/invoice-lock.util';
import {
  hasUndeliveredDispatchNote,
  UNDELIVERED_DISPATCH_NOTE_WHERE,
} from './utils/undelivered-dispatch-note.util';
import { hasOpenServiceSession } from './utils/open-service-session.util';
import { findUncreditedInvoices } from './utils/uncredited-invoices.util';
import { executeApplyOrderCoupon } from './utils/apply-order-coupon.util';
import type { OrderItemOptionSnapshot } from '../product-options/option-pricing.service';
import {
  CreateOrderDto,
  CreateOrderItemDto,
  UpdateOrderDto,
  OrderQueryDto,
  UpdateOrderItemsDto,
  AssignShippingMethodDto,
  UpdateOrderEditorDto,
  ApplyOrderCouponDto,
} from './dto';
import {
  Prisma,
  order_channel_enum,
  order_state_enum,
  order_delivery_type_enum,
  payments_state_enum,
} from '@prisma/client';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import {
  GateDecision,
  consumeApproval,
  enforceApproval,
  operationIsGoverned,
} from '../workflows/gates/approval-gate';
import { RequestContextService } from '@common/context/request-context.service';
import {
  DEFAULT_STORE_TIMEZONE,
  isLocalRangeEnd,
  localCivil,
  localInstantFilter,
  resolveStoreTimezone,
  resolveStoreTimezoneOrDefault,
  zonedWallClockToUtc,
} from '@common/utils/store-timezone.util';
import { computeGrowth } from '../analytics/analytics-metrics.contract';
import { OrderStatsDto } from './dto/order-stats.dto';
import { buildReportBuffer } from '@common/reports/report-builder';
import { buildReportFilename } from '@common/reports/report-response.util';
import {
  MAX_ORDERS_EXPORT_ROWS,
  ORDERS_EXPORT_SELECT,
  orderExportColumns,
  toOrderExportRow,
} from './utils/orders-export.util';
import { S3Service } from '@common/services/s3.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OnEvent } from '@nestjs/event-emitter';
import { OrderSseService } from './services/order-sse.service';
import { resolveCostPrice } from './utils/resolve-cost-price';
import { assertVariantRequiredForPrepared } from './utils/variant-required.validator';
import { assertSaleNatureLines } from '../products/services/product-usage-nature.util';
import { serviceBudgetBlocks, serviceOrderTxOptions } from './utils/service-budget-cap.util';
import { SettingsService } from '../settings/settings.service';
import { ScheduleValidationService } from '../settings/schedule-validation.service';
import { goesToKitchenOnSave, requestKitchenAutoFire } from '../kitchen-fire/kitchen-auto-fire.util';
import { loadReceiptUploaders } from '../payments/utils/payment-receipt-uploader.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { isNonSalesTaxType } from '../taxes/utils/sales-tax-type.util';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  StockValidatorService,
  StockDemandLine,
  type InsufficientStockItem,
} from '../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { ShippingCalculatorService } from '../shipping/shipping-calculator.service';
import { shippingQuoteItemsOf } from '../shipping/shipping-quote-items.util';
import {
  resolveTierSnapshotsForItems,
  type TierSnapshot,
} from '../products/services/tier-snapshot.util';
import { resolvePresentationPrice } from '../products/services/scanned-presentation.util';
import {
  buildOrderLineBreakdown,
  buildOrderTotalsBreakdown,
} from './utils/order-breakdown.util';
import { loadLinePromotionLabels } from '../promotions/utils/line-promotion-label.util';
import { resolveProductionRecipeState } from '../production/production-recipe-state.util';
import { resolveWeightLinesStockUnits } from '../products/services/weight-stock-units.util';
import {
  groupRatesByProductId,
  resolveLineUnits,
  resolveOrderLineFinals,
  resolveOrderLineTaxTotal,
  resolveVariantEffectivePrice,
} from '../taxes/utils/final-price.util';
import {
  resolveServerLineTax,
  type ServerLinePriceSource,
} from './utils/server-line-tax.util';
import { markPlanLine, planLineShelfPrice } from './utils/plan-line-price.util';
import { computeOrderGrandTotal } from './utils/order-grand-total.util';
import { resolvePackSize } from '../products/services/packaging.util';
import {
  normalizePriceUnitLines,
  roundMoney,
} from '../products/services/price-unit.util';
import {
  assertCanChargeVat,
  isVatResponsible,
} from '@common/helpers/vat-responsibility.helper';
import { OrderFlowService } from './order-flow/order-flow.service';
import { assertNotCancelledCreditSale } from './order-flow/credit-sale-closed.util';
import {
  getOrderCancellationPolicy,
  type OrderCancellationPolicy,
  SETTLED_PAYMENT_STATES,
} from './order-flow/order-cancellation-policy.util';
import {
  getOrderForcedTransition,
  type OrderForcedTransition,
} from './order-flow/order-forced-transition.util';
import {
  canPay,
  canCancelPaymentAsRole,
  canCancel,
  getEmptiedCancelBlocker,
  canAssignShipping,
  canConfirmDelivery,
  canRefund,
  REFUNDABLE_ORDER_STATES,
  isPreDeliveryRefundState,
  isCreditSaleWithAbono,
  orderOverpaidAfterRemoving,
  ordinaryCharge,
  canReactivateAsRole,
  canFastTrack,
  canCreditPayment,
  requiresPaymentRegistration,
  canEditOrder,
  pushEmptiedOrderExits,
  canDispatchOrder,
  canSendFromList,
  canManualShip,
  canReadyForPickupBeforePayment,
  canDirectDeliver,
  canCollectViaShip,
  computeItemActions,
  hasKitchenLinesAwaitingHandoff,
  kitchenDispatchBlocker,
  isZeroTotalFinishCandidate,
  canFinishZeroTotalOrder,
  OrderActionSnapshot,
} from './order-flow/order-action-policy.util';
import { liveDepositAdvanceIds } from './order-flow/utils/deposit-advance-guard.util';
import { findZeroTotalDraftOwner } from './order-flow/utils/zero-total-draft-owner.util';
import {
  computeOrderPendingBalance,
  orderBalanceDue,
  pendingBalanceOrderWhere,
} from './shared/pending-balance.util';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { resolveLineDestinations } from './utils/line-destination.loader';
import { lineConsumesOwnStock } from './utils/resolve-line-destination.util';
import {
  carryOverItemNotes,
  type ItemNotePreviousRow,
} from './utils/carry-over-item-notes.util';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../coupons/coupons.service';
import {
  applyGrossDiscountRetax,
  preDiscountTaxAmounts,
  distributeAmount,
  hasCouponByLine,
  resolveGrossDiscountByLine,
  resolveGrossPromotionByLine,
  type GrossDiscountableLine,
  type GrossDiscountSplit,
} from '../taxes/utils/order-discount-tax.util';
import { couponDiscountByLine } from '../coupons/coupon-line-discount.util';
import {
  claimLoyaltyRewardInTx,
  releaseLoyaltyRewardInTx,
} from '../loyalty/rewards/loyalty-reward-claim.util';
import { promotionDiscountByLine } from '../promotions/promotion-line-discount.util';
import { AuditService, AuditAction, AuditResource } from '@common/audit/audit.service';
// F-222 — comparación de dinero en centavos enteros (no `Math.abs` en floats).
import { differsByAtLeastCents } from '@common/money-kernel';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import { termsBelongTo, termsPricingMode, withStationTerms } from '../service-stations/booking-offer/booking-offer.util';
// Release-853 paso 10 — propagación del titular al borrador de factura.
import { InvoicingService } from '../invoicing/invoicing.service';
import { CreditNoteBalanceService } from '../invoicing/credit-notes/credit-note-balance.service';
import { OrderHistoryService } from './order-history/order-history.service';
import { legacyAuditTimelineEvent } from './order-history/order-audit-diff.util';
import {
  buildShippingOverridePayload,
  hasShippingPriceOverridePermission,
  MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE,
  shippingCostWithinMarginOrNull,
  type PosManualShippingAudit,
} from './order-history/shipping-override-audit.util';
import {
  loadPriceOverrideUserNames,
  recordItemPriceOverrides,
  takeMatchingPriceOverride,
  toPriceOverrideView,
} from './order-history/item-price-override.util';
import { ServiceAllocationCoordinator } from '../reservations/service-allocation-coordinator.service';
import { resolveLineTotals } from '../taxes/utils/tax-inclusive-math.util';
import {
  isPlanSale,
  planLineName,
  planResolutionAtEditedPrice,
} from '../reservations/service-plans/service-plan-pricing.util';
import {
  OrderLineBookingsService,
  type OrderLineBookingBlock,
  matchLineBookingsToOrderItems,
  pairLinesToOrderItems,
} from '../reservations/order-line-bookings.service';
import { isOrderLineCartItemId, orderLineCartItemId } from '../reservations/order-line-cart-item.util';
import {
  ORDER_PROMOTION_CODE_SELECT,
  keptOrderPromotionIds,
  syncOrderPromotionUsage,
} from '../promotions/promotion-usage.util';
import {
  type DepositRow,
  type DepositSummary,
  depositSummary,
  depositTimelineEvents,
  splitDepositsForOrderDetail,
} from '../hospitality/reservations/deposits/lodging-deposit-math';
import {
  EMPTY_SHIPPING_TAX,
  type ShippingTaxSnapshot,
} from '../shipping/utils/shipping-tax.util';

/**
 * Tasas de un producto con impuesto, resueltas en batch desde
 * `product_tax_assignments → tax_categories → tax_rates` — UNA entrada por
 * tasa (N filas, decisión F-002/F-015). El DTO del POS llega con el snapshot
 * agregado por línea (`tax_amount_item`, `tax_rate`), así que estos campos se
 * derivan aquí para poder construir las filas de `order_item_taxes` (el resto
 * de flows — checkout y payments POS — ya reciben el desglose resuelto desde
 * el llamador).
 */
import {
  COMPLETED_REFUNDS_NET_SELECT,
  REFUND_ITEMS_NET_SELECT,
  RETURNED_DISCOUNT_EDIT_MESSAGE,
  refundedOnCancelledLines,
  staysOwed,
} from './shared/refund-cancelled-lines.util';

type ResolvedLineTax = {
  id: number;
  name: string;
  rate: Prisma.Decimal | number | string;
  is_compound: boolean | null;
  tax_type: string | null;
  /**
   * A.4 CP-impuesto-incluido-agregado: cadena asignación ?? tasa (F-012, la
   * asignación gana; backfill A.1 desde categoría??tasa??false). Misma cadena
   * que `calculateProductTaxes` (A.3).
   */
  is_inclusive: boolean;
  /** Flag persisted on the line tax when it differs from the one used to price it (a gross quote split as inclusive). */
  stored_is_inclusive?: boolean;
};

/**
 * Plan fiscal de UNA línea tal como se persiste (P0-1/P0-4/P1-2): montos ya
 * decididos por el servidor (o copiados del snapshot previo, ADR-10) y las
 * filas de `order_item_taxes` que la respaldan. `line_tax_total` es lo que la
 * línea aporta a `orders.tax_amount`.
 */
export type PlannedOrderLine = {
  unit_price: number;
  total_price: number;
  tax_rate: number | null;
  tax_amount_item: number | null;
  final_unit_price: number;
  line_tax_total: number;
  taxes: Array<{
    tax_rate_id: number | null;
    tax_name: string;
    tax_rate: number;
    tax_amount: number;
    tax_type: string | null;
    is_compound: boolean;
    is_inclusive: boolean;
  }>;
  source: ServerLinePriceSource | 'custom_client' | 'preserved_snapshot';
};

/** Renglón simple para `OrdersService.quoteLines`. */
export interface OrderLineToQuote {
  product_id: number | null;
  product_variant_id: number | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  tax_rate: number | null;
}

export interface OrderLinesQuote {
  /** `total` lleva los impuestos incluidos; el precio va por cada `price_unit_quantity`. */
  lines: { total: number; tax: number; price_unit_quantity: number }[];
  shipping: number;
  total: number;
}

/** Fila previa de `order_items` con su desglose, candidata a conservarse. */
type PersistedOrderLineSnapshot = {
  product_id: number | null;
  product_variant_id: number | null;
  quantity: unknown;
  weight?: unknown;
  price_unit_quantity?: unknown;
  applied_price_tier_id?: number | null;
  unit_price: unknown;
  total_price: unknown;
  tax_rate?: unknown;
  tax_amount_item?: unknown;
  final_unit_price?: unknown;
  is_price_overridden?: boolean | null;
  price_override_reason?: string | null;
  price_overridden_by_user_id?: number | null;
  order_item_taxes?: Array<{
    tax_rate_id: number | null;
    tax_name: string;
    tax_rate: unknown;
    tax_amount: unknown;
    tax_type?: string | null;
    is_compound?: boolean | null;
    is_inclusive?: boolean | null;
  }> | null;
  /** Adiciones vendidas en la línea (snapshot de `order_item_options`). */
  order_item_options?: Array<{
    store_id: number;
    option_id: number | null;
    group_name: string;
    option_name: string;
    scope: OrderItemOptionSnapshot['scope'];
    price_delta: Prisma.Decimal | string | number;
    component_type: OrderItemOptionSnapshot['component_type'];
    component_product_id: number;
    component_variant_id: number | null;
    quantity: Prisma.Decimal | string | number;
    uom: string | null;
    note?: string | null;
  }> | null;
};

/**
 * Reparte un snapshot agregado de impuesto (`tax_amount_item` del DTO) entre
 * N tasas a prorrata de su peso, en centavos. Cada porción se trunca (piso,
 * criterio DIAN F-005) y el residuo va a la mayor tasa de forma
 * determinista — SÓLO para que la Σ reproduzca el snapshot al centavo y la
 * cabecera (`orders.tax_amount`) no se mueva. Acá se DISTRIBUYE, no se
 * calcula: el cómputo con truncado vive aguas arriba (A.3, dueño único).
 *
 * Tasas todas en 0 (ERR-03: tasa ausente/0%) ⇒ reparto equitativo; nunca
 * divide por cero ni lanza: sin tasa no hay impuesto que decidir.
 */
export function splitTaxSnapshotAcrossRates(
  total: number,
  rates: number[],
): number[] {
  const n = rates.length;
  if (n === 0) return [];
  const totalCents = Math.round(total * 100);
  const positive = rates.map((r) => (r > 0 ? r : 0));
  const weightSum = positive.reduce((a, w) => a + w, 0);
  const weights = weightSum > 0 ? positive : rates.map(() => 1);
  const denom = weights.reduce((a, w) => a + w, 0);
  const byRateDesc = weights
    .map((_, i) => i)
    .sort((a, b) => rates[b] - rates[a] || a - b);
  const cents = new Array<number>(n).fill(0);
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    const c = Math.floor((totalCents * weights[i]) / denom);
    cents[i] = c;
    assigned += c;
  }
  let rest = totalCents - assigned;
  for (const i of byRateDesc) {
    if (rest <= 0) break;
    cents[i] += 1;
    rest -= 1;
  }
  return cents.map((c) => c / 100);
}

export { SORTABLE_COLUMNS, type SortableOrderColumn } from './dto/order-query.dto';

/**
 * QUI-1063 — local projection of the `lodging_folio.reservation` read by
 * `findOne` (deposit ledger + what the detail adds on top of it).
 */
interface LodgingDepositProjection {
  id: number;
  kind: DepositRow['kind'];
  status: DepositRow['status'];
  amount: Prisma.Decimal | number | string;
  method?: string | null;
  payment_id?: number | null;
  created_at: Date | string | null;
}

/** QUI-1458 — el costo de lo entregado es dato interno: no sale en el historial. */
const withoutStockCost = <T>(payload: T): T | Record<string, unknown> | null => {
  if (payload == null || typeof payload !== 'object' || !(DELIVERED_STOCK_COST_KEY in payload)) {
    return payload;
  }
  const { [DELIVERED_STOCK_COST_KEY]: _cost, ...rest } = payload as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : null;
};

/** Anticipos de una reserva, solo los de la tienda: los leen `findOne` y el historial. */
const lodgingDepositsArgs = (store_id: number | undefined) =>
  ({
    ...(store_id ? { where: { store_id } } : {}),
    select: {
      id: true,
      kind: true,
      status: true,
      amount: true,
      method: true,
      // QUI-1063 — cruza la fila `applied` con su `payment_registered` en el
      // historial.
      payment_id: true,
      created_at: true,
    },
    orderBy: { id: 'asc' },
  }) satisfies Prisma.lodging_reservations$depositsArgs;

interface LodgingOrderProjection {
  grand_total: Prisma.Decimal | number | string | null;
  total_paid: Prisma.Decimal | number | string | null;
  state?: string | null;
  lodging_folio?: {
    reservation?: {
      reservation_number: string;
      deposits?: LodgingDepositProjection[];
      deposit_movements?: LodgingDepositProjection[];
      deposit_summary?: DepositSummary;
    } | null;
  } | null;
}

/** QUI-1311 — datos de una orden vaciada que deciden si se puede cancelar. */
type EmptiedCancelFacts = Pick<
  OrderActionSnapshot,
  'refunds' | 'undeliveredDispatchNote' | 'lodging_folio' | 'payments'
>;

/**
 * QUI-1501 — cita del editor con solo `booking_id`: no cambia de horario, solo
 * sigue a su línea recreada.
 */
const keepsBooking = (
  booking: { booking_id?: number; date?: string; start_time?: string; end_time?: string } | null | undefined,
): boolean => !!booking?.booking_id && !booking.date && !booking.start_time && !booking.end_time;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  /**
   * F4 — Gate "no responsable de IVA" (escritura de venta POS/manual).
   *
   * Un comercio no responsable de IVA no puede COBRAR IVA en una venta. Las
   * líneas de orden no cargan `tax_type`, así que el IVA se detecta vía las
   * asignaciones de impuesto del producto (`tax_categories.tax_type='iva'`).
   *
   * Solo verifica cuando hay líneas con impuesto (>0) — ventas sin impuesto no
   * requieren chequeo. Además, resuelve `fiscal_data` una sola vez y corta
   * temprano si el comercio SÍ es responsable (camino feliz mayoritario).
   * Indeterminado ⇒ responsable (no bloquea).
   */
  async assertSaleVatAllowed(
    items: Array<{ product_id?: number | null; tax_amount_item?: number | null }>,
  ): Promise<void> {
    const taxedProductIds = Array.from(
      new Set(
        items
          .filter(
            (it) => it.product_id && Number(it.tax_amount_item ?? 0) > 0,
          )
          .map((it) => it.product_id as number),
      ),
    );
    if (taxedProductIds.length === 0) return;

    let fiscalData: any = null;
    try {
      fiscalData = await this.settingsService.getFiscalData();
    } catch {
      // fiscal_data no resoluble ⇒ indeterminado ⇒ responsable.
      return;
    }
    if (isVatResponsible(fiscalData)) return;

    // Comercio no responsable: rechazar si algún producto vendido tiene una
    // categoría de impuesto tipo `iva` asignada. Se evalúa en JS (no en un
    // filtro de relación to-one) para evitar ambigüedad de sintaxis Prisma.
    const soldProducts = await this.prisma.products.findMany({
      where: { id: { in: taxedProductIds } },
      select: {
        id: true,
        product_tax_assignments: {
          select: { tax_categories: { select: { tax_type: true } } },
        },
      },
    });
    const chargesVat = soldProducts.some((p) =>
      (p.product_tax_assignments ?? []).some(
        (a) => (a.tax_categories?.tax_type ?? '').toLowerCase() === 'iva',
      ),
    );
    if (chargesVat) {
      assertCanChargeVat(fiscalData, 'sale');
    }
  }

  constructor(
    private prisma: StorePrismaService,
    private s3Service: S3Service,
    private eventEmitter: EventEmitter2,
    private settingsService: SettingsService,
    private scheduleValidationService: ScheduleValidationService,
    private stockLevelManager: StockLevelManager,
    private sellableStockAllocator: SellableStockAllocator,
    private shippingCalculatorService: ShippingCalculatorService,
    private orderFlowService: OrderFlowService,
    private promotionEngine: PromotionEngineService,
    private couponsService: CouponsService,
    private auditService: AuditService,
    // Carril B - B3: hub tipado que empuja eventos del dominio orders al SSE
    // compartido. Se invoca desde @OnEvent handlers abajo y desde el post-commit
    // de updateOrderFromEditor.
    private orderSse: OrderSseService,
    // Impuesto opcional por tarifa de envío: copia congelada en la orden al
    // asignar/editar el envío. `@Optional()` para no romper los TestingModule
    // existentes; sin él (sólo en specs) el envío sale sin impuesto.
    @Optional() private readonly shippingTaxService?: ShippingTaxService,
    // Release-853 paso 10 — propagación del titular al borrador de factura.
    // `@Optional()` por el mismo motivo que el impuesto: los TestingModule
    // existentes no lo proveen. En producción Nest siempre lo resuelve (el
    // módulo importa `InvoicingModule` con `forwardRef`); si un borrador
    // exige propagación y el servicio falta, se falla cerrado con 500.
    @Optional()
    @Inject(forwardRef(() => InvoicingService))
    private readonly invoicingService?: InvoicingService,
    // Plan order-truth-and-invoice-tz — Paso 6. Único escritor de
    // `order_events`. `@Optional()` por el mismo motivo que el resto de
    // dependencias tardías: no romper los TestingModule/`new OrdersService(...)`
    // existentes. En prod siempre resuelve vía `OrderHistoryModule` (ver
    // `orders.module.ts`).
    @Optional() private readonly orderHistoryService?: OrderHistoryService,
    @Optional() private readonly stockValidator?: StockValidatorService,
    @Optional() private readonly allocationCoordinator?: ServiceAllocationCoordinator,
    // S4 (factura-zzz-titular): una factura aceptada revertida por completo
    // con notas crédito ACEPTADAS deja de bloquear el cambio de titular.
    // `@Optional()` por el mismo motivo que el resto de dependencias tardías;
    // sin él nunca se considera revertida (falla cerrado: sigue bloqueando).
    @Optional()
    @Inject(forwardRef(() => CreditNoteBalanceService))
    private readonly creditNoteBalance?: CreditNoteBalanceService,
    // QUI-1089 — reservas de las líneas agendadas en el POS, creadas en la
    // transacción que persiste las líneas (`PUT /:id/items`).
    @Optional() private readonly orderLineBookings?: OrderLineBookingsService,
    // QUI-1412 — motor de segmentos del CRM, solo para filtrar por segmento.
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Reserve every sellable slice, rather than assuming one location holds the
   * entire line.
   *
   * `allowOversell` (docs/plans/no-overselling-stock-guard-plan.md, step 9):
   * default `false` preserves the strict guard byte-for-byte. When `true`
   * (the caller already resolved `StockValidatorService.resolveInventoryPolicy(...)
   * .allowOversell === true` for this order's store), a shortfall does NOT
   * throw — it is logged and the full `required` quantity is reserved anyway,
   * with the uncovered remainder landing on a fallback location via
   * `allow_negative_available: true` (and `validate_availability: false`,
   * since the two describe the same accepted-shortfall intent).
   */
  private async reserveOrderItemStrict(
    item: {
      product_id: number;
      product_variant_id: number | null;
      quantity: number;
      stock_units_consumed: number | null;
      product_name: string;
    },
    orderId: number,
    storeId: number,
    userId: number | undefined,
    tx: Prisma.TransactionClient,
    allowOversell = false,
  ): Promise<void> {
    const required = Math.max(0, Number(item.stock_units_consumed ?? 0)) || item.quantity;
    const allocation = await this.sellableStockAllocator.allocateForLine(
      storeId,
      item.product_id,
      item.product_variant_id ?? undefined,
      required,
      [],
      tx,
      { orderId: orderId },
    );
    let slices = allocation.slices;
    if (allocation.shortfall > 0) {
      if (!allowOversell) {
        throw new VendixHttpException(
          ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
          `No hay existencias suficientes de ${item.product_name}.`,
          { items: [{
            product_id: item.product_id,
            product_variant_id: item.product_variant_id,
            product_name: item.product_name,
            kind: 'product',
            requested: required,
            available: allocation.available,
          }] },
        );
      }
      this.logger.warn(
        `Sobreventa permitida — ${item.product_name}: requiere ${required}, disponible ${allocation.available}.`,
      );
      const fallbackLocationId =
        allocation.slices[0]?.location_id ??
        allocation.restricted_location_ids?.[0] ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          item.product_id,
          item.product_variant_id ?? undefined,
          tx,
        ));
      slices = this.sellableStockAllocator.absorbShortfall(
        allocation,
        fallbackLocationId,
      );
    }
    for (const slice of slices) {
      await this.stockLevelManager.reserveStock(
        item.product_id,
        item.product_variant_id ?? undefined,
        slice.location_id,
        slice.quantity,
        'order',
        orderId,
        userId,
        !allowOversell,
        tx,
        undefined,
        false,
        undefined,
        allowOversell,
      );
    }
  }

  /** Copia del impuesto de la tarifa `rate_id` (vacía sin tarifa/servicio). */
  private async snapshotShippingTax(
    rate_id: number | null | undefined,
    shipping_cost: number,
    store_id: number,
    client?: any,
  ): Promise<ShippingTaxSnapshot> {
    if (!rate_id || !this.shippingTaxService) return { ...EMPTY_SHIPPING_TAX };
    return this.shippingTaxService.snapshotForRate(
      client ?? null,
      rate_id,
      shipping_cost,
      { store_id },
    );
  }

  /**
   * Paso 5 (B1+B2) — total de cabecera único (invariante I-6):
   * `grand_total = max(0, subtotal + tax − descuento + envío + propina)`.
   *
   * Lo usan los tres caminos que cambian el envío (editor, `update()`,
   * `assignShipping`). La propina sale de la orden persistida salvo que el
   * llamador traiga una explícita; sin propina el término es 0 y el
   * resultado es idéntico al cálculo histórico.
   */
  private computeOrderGrandTotal(args: {
    subtotal: number;
    tax: number;
    discount: number;
    shipping: number;
    tip?: number | string | Prisma.Decimal | null;
  }): number {
    return computeOrderGrandTotal(args);
  }

  /**
   * Paso 5 (B1+B2) — regla única del impuesto del envío, usada por los
   * tres caminos (editor, `update()`, `assignShipping`):
   * - `shippingUnchanged` ⇒ `undefined`: la copia congelada queda intacta
   *   (editar una nota no refactura el envío).
   * - tarifa con costo de tarifa (±1¢) ⇒ snapshot vigente de la tarifa.
   * - resto (costo manual, tarifa sin costo determinista) ⇒ copia vacía.
   *
   * Cada llamador resuelve `rateCost` con `resolveExpectedRateCost`; el
   * editor pasa su costo de servidor ya validado por el guard de
   * tolerancia. Paso 14: la copia viaja con `shipping_tax_is_inclusive`
   * (modo de la tarifa cuando hay impuesto, null si no).
   */
  private async resolveShippingTaxChange(args: {
    shippingUnchanged: boolean;
    rateId: number | null;
    rateCost: number | null;
    shippingCost: number;
    storeId: number;
    client?: any;
  }): Promise<
    (ShippingTaxSnapshot & { shipping_tax_is_inclusive: boolean | null }) | undefined
  > {
    if (args.shippingUnchanged) return undefined;
    const costComesFromRate =
      args.rateId != null &&
      args.rateCost != null &&
      !differsByAtLeastCents(args.shippingCost, args.rateCost, 1);
    if (!costComesFromRate) {
      return { ...EMPTY_SHIPPING_TAX, shipping_tax_is_inclusive: null };
    }
    const snapshot = await this.snapshotShippingTax(
      args.rateId,
      args.shippingCost,
      args.storeId,
      args.client,
    );
    // Paso 14 — el modo sale del cálculo único, evaluado sobre el costo
    // cobrado (el modo vive en la fila de la tarifa, así que el precio de
    // entrada no lo mueve; solo se consulta cuando hay impuesto). Sin
    // `chargeForRate` (dobles viejos de specs) ⇒ null.
    if (!(snapshot.shipping_tax_amount > 0)) {
      return { ...snapshot, shipping_tax_is_inclusive: null };
    }
    const charge =
      this.shippingTaxService &&
      typeof this.shippingTaxService.chargeForRate === 'function'
        ? await this.shippingTaxService.chargeForRate(
            args.client ?? null,
            args.rateId,
            args.shippingCost,
            { store_id: args.storeId },
          )
        : null;
    return {
      ...snapshot,
      shipping_tax_is_inclusive:
        charge && charge.applies ? charge.reason === 'inclusive' : null,
    };
  }

  /**
   * Paso 5 (B1+B2) — costo que dicta una tarifa para una orden. Unificado
   * (ver `vendix-shipping-distance-pricing` / plan de unificación del
   * cálculo de envío): TODOS los tipos (`flat`, `weight_based`,
   * `price_based`, `free`) pasan por el mismo cálculo único de
   * `ShippingCalculatorService` sobre la dirección y las líneas de la
   * orden — ya no hay atajo `flat = base_cost`, que ignoraba el umbral de
   * envío gratis, el costo por unidad y el precio por distancia.
   * `carrier_calculated`, sin dirección resoluble, tarifa desconocida o
   * fallo del calculador ⇒ `null` ⇒ copia vacía (nunca inventa impuesto).
   */
  private async resolveExpectedRateCost(
    rate: { id: number; type: string; base_cost: unknown } | null,
    orderId: number,
    storeId: number,
    method?: { id: number; type: string },
  ): Promise<number | null> {
    if (!rate) return null;
    if (method?.type === 'pickup') {
      const options = await this.shippingCalculatorService.quotePickupRates(
        storeId,
        method.id,
      );
      const pickupRate = options.find((option) => option.rate_id === rate.id);
      return pickupRate ? Number(pickupRate.cost) : null;
    }
    const options = await this.quoteOrderShippingOptions(orderId, storeId);
    const match = options?.find((o) => o.rate_id === rate.id);
    return match ? Number(match.cost) : null;
  }

  // === Carril B - B3: listeners de EventEmitter que empujan al SSE =========
  // El hub es por store_id; el cliente del detalle de orden discrimina por
  // data.order_id. Si nadie escucha, `push` es no-op.

  @OnEvent('order.created')
  onOrderCreated(payload: {
    store_id: number;
    order_id: number;
    order_number?: string;
    grand_total?: number;
    currency?: string;
  }) {
    this.orderSse.pushOrderEvent(
      payload.store_id,
      payload.order_id,
      'order.created',
      {
        order_number: payload.order_number,
        grand_total: payload.grand_total,
        currency: payload.currency,
      },
    );
  }

  @OnEvent('order.status_changed')
  onOrderStatusChanged(payload: {
    store_id: number;
    order_id: number;
    order_number?: string;
    old_state?: string;
    new_state?: string;
  }) {
    this.orderSse.pushOrderEvent(
      payload.store_id,
      payload.order_id,
      'order.status_changed',
      {
        order_number: payload.order_number,
        old_state: payload.old_state,
        new_state: payload.new_state,
      },
    );
  }

  @OnEvent('order.shipping_assigned')
  onOrderShippingAssigned(payload: {
    store_id: number;
    order_id: number;
    shipping_method_id?: number;
    delivery_type?: string;
  }) {
    this.orderSse.pushOrderEvent(
      payload.store_id,
      payload.order_id,
      'order.shipping_assigned',
      {
        shipping_method_id: payload.shipping_method_id,
        delivery_type: payload.delivery_type,
      },
    );
  }

  // === Fin listeners SSE ====================================================

  /**
   * QUI-999 — does this line demand its OWN stock when the order is
   * created/edited? Without a matrix decision the historical rule holds
   * (prepared dishes demand ingredients at fire, not the plate); with one,
   * only `stock` lines demand their stock (`kds` and `production` never do).
   */
  private lineNeedsOwnStockDemand(
    productType: string | null | undefined,
    destination: string | null | undefined,
  ): boolean {
    if (destination) return destination === 'stock';
    return productType !== 'prepared';
  }

  async create(
    createOrderDto: CreateOrderDto,
    creatingUser: any,
    /**
     * QUI-1158 r2 (P2-2): `POST /store/orders` asks to check a declared edited price
     * (`enforceDeclaredPriceOverrides`). Internal callers apply their own rule first
     * (quotation conversion: the quoted price; Reservas: the POS price-override rule).
     */
    options: {
      enforcePriceOverridePermission?: boolean;
      /** La creó Vexi: elige su aviso. El canal guardado no cambia (de él dependen cobro, inventario y factura). */
      created_by_agent?: boolean;
      /** La creó un flujo (QUI-1484: cuenta como «Vex y flujos» al enviar a cocina). */
      created_by_flow?: boolean;
      /**
       * DINERO (QUI-1547) — domicilio que nadie ha cobrado: nace debiendo su total,
       * como el contra entrega de la tienda en línea. Con el 0 por defecto, la
       * remisión y la ruta lo daban por pagado y el repartidor no lo cobraba.
       */
      unpaid_delivery?: boolean;
      /**
       * QUI-1547 — dirección que el cliente escribió en un chat, tal cual. No hay
       * fila en `addresses`: sin esto la remisión rechaza el domicilio.
       */
      delivery_address?: string;
    } = {},
  ) {
    // Enforce store context
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const actorUserId =
      typeof creatingUser === 'number'
        ? creatingUser
        : typeof creatingUser?.id === 'number'
          ? creatingUser.id
          : context?.user_id ?? null;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Backward-compat: if the client sent store_id in body, it must match context.
    // If absent, derive it from context (authoritative source).
    if (
      createOrderDto.store_id !== undefined &&
      createOrderDto.store_id !== null &&
      createOrderDto.store_id !== store_id
    ) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'store_id in body does not match the authenticated context',
      );
    }
    createOrderDto.store_id = store_id;

    // Multi-tarifa: si alguna línea trae applied_price_tier_id, validar
    // permiso server-side ANTES de crear la orden. UI no es fuente de verdad.
    const tierSnapshots = await resolveTierSnapshotsForItems(
      this.prisma,
      createOrderDto.items,
      context,
    );
    // PESO legado: unidades de stock de cada pesada, calculadas por el
    // servidor con la unidad de stock del producto (nunca 0 con peso > 0).
    // La presentación de la tarifa manda; esto solo llena las pesadas.
    const weightStockUnits = await resolveWeightLinesStockUnits(
      this.prisma,
      createOrderDto.items,
      this.logger,
    );

    // ERR-07 / DB-14 — invariante "prepared + variantes exige variante".
    // Resuelve los productos una sola vez (batch) y aplica el check. El
    // mapa devuelto se reutiliza abajo para snapshots de `name` /
    // `product_type` sin una segunda consulta por línea.
    // Insumo y Uso interno nunca se venden: rechazo legible (422) antes de
    // tocar stock, precios o la orden.
    await assertSaleNatureLines(this.prisma, createOrderDto.items);

    const variantCheckProductById = await assertVariantRequiredForPrepared(
      this.prisma,
      createOrderDto.items,
    );

    // QUI-999: fulfillment destination per line (null for non-restaurant
    // stores, which keep today's behavior).
    const createLineDestinations = await resolveLineDestinations(
      this.prisma,
      store_id,
      createOrderDto.items,
    );

    // Precio por N unidades de stock: el producto publica "$5.000 por metro" y
    // la línea llega en milímetros. El total lo recalcula el servidor porque la
    // escala es del producto y el cliente puede traer la aritmética vieja.
    const priceUnits = await normalizePriceUnitLines(
      this.prisma as any,
      createOrderDto.items,
      {
        // Excluir solo las PRESENTACIONES (packSize > 1), no toda línea con
        // tarifa: una tarifa de cliente cambia el precio pero lo sigue
        // expresando por unidad de precio, así que la escala del producto sí
        // aplica. Excluir por "tiene tarifa" persistía 2 m de un cable a
        // $4.500 el metro como $9.000.000 cuando el cliente mandaba la
        // aritmética cruda.
        isPresentationAtIndex: (index) =>
          resolvePackSize(
            tierSnapshots[index]?.units_per_package,
            tierSnapshots[index]?.override_units_per_package,
          ) > 1,
      },
    );
    if (priceUnits.adjusted > 0) {
      if (createOrderDto.subtotal != null) {
        createOrderDto.subtotal = roundMoney(
          Number(createOrderDto.subtotal) + priceUnits.subtotalDelta,
        );
      }
      if (createOrderDto.tax_amount != null) {
        createOrderDto.tax_amount = roundMoney(
          Number(createOrderDto.tax_amount) + priceUnits.taxDelta,
        );
      }
      if (createOrderDto.total_amount != null) {
        createOrderDto.total_amount = roundMoney(
          Number(createOrderDto.total_amount) +
            priceUnits.subtotalDelta +
            priceUnits.taxDelta,
        );
      }
    }

    const presentationShelf = await this.applyScannedPresentationPrices(
      store_id,
      createOrderDto.items,
      tierSnapshots,
    );

    // Validar horario de atención antes de crear la orden
    if (!createOrderDto.skip_schedule_validation) {
      await this.scheduleValidationService.validateOrThrow(store_id, true);
    }

    // `customer_id` is optional (POS counter / table-less flows may omit
    // it for an anonymous "Consumidor Final" sale). Only validate the
    // foreign key when the caller actually provided one.
    if (createOrderDto.customer_id != null) {
      const user = await this.prisma.users.findUnique({
        where: { id: createOrderDto.customer_id },
      });
      if (!user) {
        throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
      }
    }

    // Validate weight product coherence
    for (const item of createOrderDto.items) {
      if (item.weight !== undefined && item.weight !== null) {
        if (item.weight <= 0) {
          throw new VendixHttpException(ErrorCodes.ORD_VALIDATE_001);
        }
        if (!item.weight_unit) {
          throw new VendixHttpException(ErrorCodes.ORD_VALIDATE_001);
        }
      }
    }

    // P1-2 (auditoría impuestos por producto, QUI-766) — el impuesto de cada
    // línea lo decide el SERVIDOR con las tasas del catálogo (asignaciones del
    // producto; si no hay, la categoría declarada por la línea), con UN solo
    // resolve por línea (`planServerOrderLine` → `resolveServerLineTax`). La
    // cabecera es Σ de líneas: `tax_amount = Σ impuesto de línea`,
    // `grand_total = subtotal + impuesto − descuento + envío`.
    //
    // DECISIÓN (cliente difiere ≥1 ¢): GANA EL SERVIDOR con un warn, no 400.
    // Consumidores medidos de este carril:
    //  - `reservations.service.ts` manda el precio de góndola SIN impuesto
    //    (`tax_amount` ausente): un 400 rompería toda reserva con producto
    //    gravado; con el servidor, la orden nace con su impuesto (P1-3).
    //  - `quotations.service.ts:convertToOrder` manda el impuesto que calculó
    //    la cotización (históricamente mal: P1-1); rechazar impediría convertir
    //    cotizaciones ya emitidas, que no se pueden re-editar.
    //  - `createCounterDraftOrder` (POS web, versiones desplegadas) manda
    //    `total = subtotal` bruto y ningún impuesto: igual que reservas.
    //  - table-sessions y pasarela NO usan este carril (`payments/pos`,
    //    checkout); no les afecta.
    // Un 400 sólo tendría sentido si el cliente fuera fuente de verdad, y el
    // principio es el contrario. Las líneas custom sin producto ni categoría
    // conservan el escalar del cliente (no hay catálogo del que resolver).
    const lineProductIds = Array.from(
      new Set(
        createOrderDto.items
          .map((it) => it.product_id)
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    );
    const stationProducts = lineProductIds.length
      ? await this.prisma.products.findMany({ where: { id: { in: lineProductIds }, store_id }, select: { id: true, requires_station: true, rental_pricing_mode: true } })
      : [];
    const stationProductIds = new Set<number>(stationProducts.filter((product) => product.requires_station).map((product) => product.id));
    const stationRateProductIds = new Set<number>(
      stationProducts.filter((product) => product.rental_pricing_mode === 'station_rate').map((product) => product.id),
    );
    const requiredStationLines = createOrderDto.items.filter((item) => item.product_id != null && stationProductIds.has(item.product_id));
    const requiredBookingIds = requiredStationLines.map((item) => item.booking_id).filter((id): id is number => typeof id === 'number');
    if (requiredStationLines.some((item) => item.quantity !== 1 || !item.booking_id) || new Set(requiredBookingIds).size !== requiredBookingIds.length) {
      throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'Cada línea de servicio con estación debe incluir una reserva asignada, una unidad por reserva.');
    }
    if (requiredBookingIds.length) {
      const requiredBookings = await this.prisma.bookings.findMany({ where: { id: { in: requiredBookingIds }, store_id, order_id: null, status: { in: ['pending', 'confirmed'] } }, select: { id: true, product_id: true, product_variant_id: true } });
      const validBookingById = new Map<number, { id: number; product_id: number; product_variant_id: number | null }>(requiredBookings.map((booking) => [booking.id, booking]));
      const allocations = await this.prisma.service_allocations.findMany({ where: { store_id, booking_id: { in: requiredBookingIds }, state: { in: ['held', 'payment_pending', 'confirmed'] }, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] }, select: { booking_id: true } });
      const allocatedIds = new Set(allocations.map((allocation) => allocation.booking_id));
      if (requiredStationLines.some((item) => {
        const booking = validBookingById.get(item.booking_id!);
        return !booking || booking.product_id !== item.product_id || (booking.product_variant_id ?? null) !== (item.product_variant_id ?? null) || !allocatedIds.has(item.booking_id!);
      })) {
        throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'La reserva indicada no está activa o no corresponde al servicio/variante de la línea.');
      }
    }
    const lineTaxByProductId =
      lineProductIds.length > 0
        ? await this.resolveLineTaxesForOrder(lineProductIds)
        : new Map<number, ResolvedLineTax[]>();

    // QUI-INC — segunda fuente CATALOGADA para el desglose: la categoría que
    // la línea declara explícitamente (`tax_category_id`). Sólo se usa cuando
    // el producto no aporta asignaciones; existe para que el hueco «producto
    // sin configurar» se llene con una fila real del catálogo en vez de con el
    // `tax_name:'IVA' / tax_type:'iva'` fabricado que tenía el fallback. Un id
    // declarado e irresoluble lanza 422 acá — antes de escribir una sola fila.
    const declaredTaxCategoryIds = Array.from(
      new Set(
        createOrderDto.items
          .map((it) => it.tax_category_id)
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    );
    const declaredTaxCategoryRows = await this.resolveDeclaredTaxCategories(
      declaredTaxCategoryIds,
      store_id,
      { rejectNonSales: true },
    );

    const shelfByIndex = await this.resolveCatalogShelfPrices(
      createOrderDto.items,
      lineTaxByProductId,
    );
    presentationShelf.forEach((price, index) => shelfByIndex.set(index, price));
    const stationRentalRatesByIndex = await this.resolveStationRentalLineRates(
      createOrderDto.items,
      stationProductIds,
      stationRateProductIds,
      store_id,
    );
    const plannedLines = createOrderDto.items.map((item, index) =>
      this.planServerOrderLine(
        item,
        priceUnits.priceUnitByIndex[index],
        lineTaxByProductId,
        declaredTaxCategoryRows,
        shelfByIndex.get(index),
        'orders.create',
        stationRentalRatesByIndex.get(index),
      ),
    );

    if (options.enforcePriceOverridePermission) {
      await this.enforceDeclaredPriceOverrides(
        store_id,
        createOrderDto.items,
        plannedLines,
        shelfByIndex,
        lineTaxByProductId,
      );
    }

    // F4 — comercio no responsable de IVA no puede cobrar IVA en la venta. Se
    // evalúa sobre el impuesto que el SERVIDOR va a persistir, no sobre el que
    // declaró el cliente (un cliente con `tax_amount_item: 0` ya no esquiva la
    // compuerta si el catálogo sí grava la línea).
    await this.assertSaleVatAllowed(
      createOrderDto.items.map((item, index) => ({
        product_id: item.product_id,
        tax_amount_item: plannedLines[index].tax_amount_item,
      })),
    );

    const plannedTotals = this.sumPlannedOrderLines(plannedLines);
    const createDiscount = roundMoney(Number(createOrderDto.discount_amount || 0));
    await this.assertApiDiscountNotGoverned(createDiscount, 0, 'create');
    let createShipping = roundMoney(Number(createOrderDto.shipping_cost || 0));
    // Hotfix pos-direccion-cliente (r4) — `POST /store/orders` no recibe
    // tarifa: el servidor no calcula envío ($0). Sin el permiso de precio de
    // envío, más de $49 se rechaza y dentro del margen se guarda $0; con él
    // se guarda y se audita. Los llamadores internos no cambian.
    let createShippingAudit: PosManualShippingAudit | null = null;
    if (options.enforcePriceOverridePermission && createShipping > 0) {
      const resolved = this.resolveApiShippingCost(createShipping, null);
      createShipping = resolved.cost;
      createShippingAudit = resolved.audit;
    }
    const createGrandTotal = Math.max(
      0,
      roundMoney(
        plannedTotals.subtotal +
          plannedTotals.tax -
          createDiscount +
          createShipping,
      ),
    );
    const clientHeaderDiffers =
      (createOrderDto.tax_amount != null &&
        differsByAtLeastCents(
          Number(createOrderDto.tax_amount),
          plannedTotals.tax,
          1,
        )) ||
      (createOrderDto.total_amount != null &&
        differsByAtLeastCents(
          Number(createOrderDto.total_amount),
          createGrandTotal,
          1,
        ));
    if (clientHeaderDiffers) {
      this.logger.warn(
        `[orders.create] cabecera del cliente (tax=${createOrderDto.tax_amount ?? 'n/a'}, total=${createOrderDto.total_amount ?? 'n/a'}) ≠ servidor (tax=${plannedTotals.tax}, total=${createGrandTotal}); gana el servidor`,
      );
    }

    let retries = 5;
    while (retries > 0) {
      try {
        if (!createOrderDto.order_number) {
          createOrderDto.order_number =
            await this.generateOrderNumber(store_id);
        }

        // Bug 7: si la orden tiene envío a domicilio Y contiene al menos un
        // producto tipo `prepared` (plato), la orden NO se auto-finaliza.
        // Queda en `pending_delivery` para que el operador la despache,
        // entregue y finalice manualmente. El default sigue siendo `created`.
        const orderState = await this.resolveInitialOrderState(
          createOrderDto,
        );

        // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive to
        // the response, only when the store's "Permitir sobreventa" switch
        // accepted a real shortfall. Declared outside the tx so it survives
        // into the final return below.
        const stockWarnings: InsufficientStockItem[] = [];
        // Use scoped client (creates are not scoped by extension but using correct service is good style)
        const order = await this.prisma.$transaction(async (tx) => {
          const demands: StockDemandLine[] = createOrderDto.items.flatMap((item, index) =>
            item.product_id != null && this.lineNeedsOwnStockDemand(
              variantCheckProductById.get(item.product_id)?.product_type,
              createLineDestinations[index]?.destination,
            )
              ? [{
                  product_id: item.product_id,
                  product_variant_id: item.product_variant_id,
                  quantity: Math.max(0, Number(tierSnapshots[index]?.stock_units_consumed ?? weightStockUnits[index] ?? 0)) || item.quantity,
                  product_name: item.product_name,
                }]
              : [],
          );
          const inventoryPolicy = await this.stockValidator!.resolveInventoryPolicy(store_id, tx);
          const allowOversell = inventoryPolicy.allowOversell === true;
          const shortages = await this.stockValidator!.assertLinesAvailable(demands, { tx, allowOversell });
          if (shortages.length > 0) stockWarnings.push(...shortages);
          const createdOrder = await tx.orders.create({
          data: {
            created_by_user_id: creatingUser?.id ?? context?.user_id ?? null,
            customer_id: createOrderDto.customer_id ?? null,
            // QUI-727 (B.4) / ADR-9 — alias↔cliente mutuamente excluyentes
            // (CHECK orders_customer_xor_alias). Replica el guard de
            // updateOrderFromEditor/assignCustomer: si vino `customer_id`
            // explícito, el alias se fuerza a null; si no, se persiste
            // `customer_alias` (o null). Así una venta "Mesa 5" sin cliente
            // queda grabada sin romper el CHECK.
            customer_alias:
              createOrderDto.customer_id != null
                ? null
                : (createOrderDto.customer_alias ?? null),
            store_id: store_id, // Force strict store_id
            order_number: createOrderDto.order_number,
            state: orderState,
            delivery_type:
              createOrderDto.delivery_type ?? order_delivery_type_enum.direct_delivery,
            channel: createOrderDto.channel ?? order_channel_enum.pos,
            subtotal_amount: plannedTotals.subtotal,
            tax_amount: plannedTotals.tax,
            shipping_cost: createShipping,
            discount_amount: createDiscount,
            grand_total: createGrandTotal,
            ...(options.unpaid_delivery
              ? { total_paid: 0, remaining_balance: createGrandTotal }
              : {}),
            currency:
              createOrderDto.currency ||
              (await this.settingsService.getStoreCurrency()),
            billing_address_id: createOrderDto.billing_address_id,
            shipping_address_id: createOrderDto.shipping_address_id,
            ...(options.delivery_address
              ? { shipping_address_snapshot: { address_line1: options.delivery_address } }
              : {}),
            internal_notes: createOrderDto.internal_notes,
            notes: createOrderDto.notes,
            updated_at: new Date(),
            order_items: {
              create: await Promise.all(
                createOrderDto.items.map(async (item, index) => {
                  // El invariant ERR-07 ya fue enforced por
                  // `assertVariantRequiredForPrepared` arriba; aquí solo
                  // reusamos el mapa resuelto para snapshots de `name` /
                  // `product_type` (evita una segunda consulta por línea).
                  const product = item.product_id
                    ? variantCheckProductById.get(item.product_id) ?? null
                    : null;
                  // The catalog, not a caller-provided item_type, decides
                  // whether this line is prepared (ingredient-backed) or
                  // physical (reservation-backed).
                  const itemType = item.product_id
                    ? product?.product_type || 'physical'
                    : item.item_type || 'custom';
                  const tierSnap = tierSnapshots[index];
                  // Snapshot variant image S3 key (never signed URL)
                  let variant_image_url: string | null = null;
                  if (item.product_id && item.product_variant_id) {
                    const variant =
                      await this.prisma.product_variants.findUnique({
                        where: { id: item.product_variant_id },
                        include: { product_images: true },
                      });
                    // CP-POLLO-ARABE-727 C.4 — ERR-15: la variante declarada debe
                    // pertenecer al producto de la línea. Reusa la MISMA consulta
                    // (no añade roundtrip, solo valida lo que ya se trajo).
                    if (!variant || variant.product_id !== item.product_id) {
                      throw new VendixHttpException(
                        ErrorCodes.PRODUCT_VARIANT_MISMATCH,
                        `La variante #${item.product_variant_id} no pertenece al producto #${item.product_id}`,
                      );
                    }
                    variant_image_url =
                      variant?.product_images?.image_url ?? null;
                  }
                  return {
                    product_id: item.product_id || null,
                    product_variant_id: item.product_id
                      ? item.product_variant_id
                      : null,
                    product_name: item.product_name,
                    description: item.description,
                    variant_sku: item.variant_sku,
                    variant_attributes: item.variant_attributes,
                    variant_image_url,
                    quantity: item.quantity,
                    // P1-2 — montos del plan fiscal del servidor (base neta,
                    // impuesto por unidad de precio, bruto) y su desglose:
                    // una fila `order_item_taxes` por tasa del catálogo, con
                    // `tax_type` de la fila fuente. Sin tasas no hay fila.
                    unit_price: plannedLines[index].unit_price,
                    total_price: plannedLines[index].total_price,
                    tax_rate: plannedLines[index].tax_rate ?? undefined,
                    tax_amount_item:
                      plannedLines[index].tax_amount_item ?? undefined,
                    order_item_taxes: this.toOrderItemTaxesCreate(
                      plannedLines[index],
                    ),
                    catalog_unit_price: item.catalog_unit_price,
                    catalog_final_price: item.catalog_final_price,
                    final_unit_price: plannedLines[index].final_unit_price,
                    is_price_overridden:
                      item.is_price_overridden ??
                      Boolean(item.price_override_reason),
                    price_override_reason: item.price_override_reason,
                    price_overridden_by_user_id:
                      (item.is_price_overridden ??
                        Boolean(item.price_override_reason))
                        ? ((item as any).price_overridden_by_user_id ??
                          actorUserId ??
                          undefined)
                        : undefined,
                    weight: item.weight,
                    weight_unit: item.weight_unit,
                    // Bug 12: persistir UoM de venta al cobro. El ticket y
                    // los reportes históricos mostrarán "1 × 250 g" en vez
                    // de "1 × und".
                    sale_unit_code_snapshot: (item as any).sale_unit_code ?? null,
                    sale_quantity_snapshot:
                      (item as any).sale_quantity != null
                        ? new Prisma.Decimal((item as any).sale_quantity)
                        : null,
                    // QUI-1096 — unidad del precio ("kg") para la reimpresión.
                    price_unit_code_snapshot:
                      item.price_unit_code?.trim() || null,
                    item_type: itemType,
                    cost_price: item.product_id
                      ? await resolveCostPrice(
                          this.prisma,
                          item.product_id,
                          item.product_variant_id,
                        )
                      : null,
                    // Multi-tarifa snapshot (Phase 2)
                    applied_price_tier_id: tierSnap?.tier_id ?? null,
                    applied_price_tier_name_snapshot:
                      tierSnap?.tier_name ?? null,
                    stock_units_consumed:
                      tierSnap?.stock_units_consumed ??
                      weightStockUnits[index] ??
                      null,
                    // Escala del precio al momento de vender: sin este
                    // snapshot el total deja de ser reproducible en cuanto el
                    // producto cambie de "por metro" a "por rollo".
                    price_unit_quantity:
                      priceUnits.priceUnitByIndex[index] ?? null,
                    notes: item.notes ?? null,
                    ...(createLineDestinations[index]?.destination
                      ? {
                          fulfillment_destination:
                            createLineDestinations[index]!.destination,
                          skip_kds: createLineDestinations[index]!.skip_kds,
                        }
                      : {}),
                    updated_at: new Date(),
                  };
                }),
              ),
            },
          },
          include: {
            stores: { select: { id: true, name: true, store_code: true } },
            order_items: {
              include: { products: true, product_variants: true },
            },
          },
        });

          for (const bookingId of requiredBookingIds) {
            const allocation = await tx.service_allocations.findFirst({
              where: { store_id, booking_id: bookingId, state: { in: ['held', 'payment_pending', 'confirmed'] }, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
              select: { id: true },
            });
            if (!allocation) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001);
            const linked = await tx.bookings.updateMany({ where: { id: bookingId, store_id, order_id: null, service_allocation_id: allocation.id }, data: { order_id: createdOrder.id, updated_at: new Date() } });
            if (linked.count !== 1) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001);
          }

          // The order and its reservations must commit or roll back together.
          for (const item of createdOrder.order_items) {
            // QUI-999: `production` lines never reserve their own stock; `stock`
            // lines of a prepared product do (the matrix sells them from stock).
            if (!item.product_id || !lineConsumesOwnStock(item) ||
              (item.item_type === 'prepared' && (item as { fulfillment_destination?: string | null }).fulfillment_destination !== 'stock') ||
              item.item_type === 'service' ||
              !this.stockValidator!.resolveEffectiveTracking(
                item.products ?? { track_inventory: false },
                item.product_variants ?? undefined,
              )) continue;
            await this.reserveOrderItemStrict(item, createdOrder.id, store_id, creatingUser?.id, tx, allowOversell);
          }
          if (createShippingAudit) {
            await this.orderHistoryService?.record(tx, {
              orderId: createdOrder.id,
              storeId: store_id,
              organizationId: context?.organization_id ?? null,
              type: 'shipping_price_overridden',
              actorUserId: actorUserId ?? null,
              amount: createShipping,
              payload: buildShippingOverridePayload({
                audit: createShippingAudit,
                chargedCost: createShipping,
                shippingMethodId: null,
                shippingRateId: null,
                origin: 'order_api',
              }),
            });
          }
          await recordItemPriceOverrides(this.orderHistoryService, tx, {
            orderId: createdOrder.id,
            storeId: store_id,
            organizationId: context?.organization_id ?? null,
            origin: 'order_api',
            items: createdOrder.order_items,
          });
          await recordTriggerEvent(tx, 'order.created', {
            store_id: createdOrder.store_id,
            order_id: createdOrder.id,
            order_number: createdOrder.order_number,
            grand_total: createdOrder.grand_total,
            currency: createdOrder.currency,
            // QUI-1252: `{{event.channel}}` like the checkout (it was always null here).
            channel: createdOrder.channel,
          });
          return createdOrder;
        }, { timeout: 20_000, maxWait: 5_000 });

        this.eventEmitter.emit('order.created', {
          store_id: order.store_id,
          order_id: order.id,
          order_number: order.order_number,
          grand_total: order.grand_total,
          currency: order.currency,
          channel: order.channel,
          ...(options.created_by_agent && { created_by_agent: true }),
        });
        if (options.created_by_agent || options.created_by_flow) {
          requestKitchenAutoFire(this.eventEmitter, {
            store_id: order.store_id,
            order_id: order.id,
            source: 'vex',
          });
        }

        // QUI-995: one production order per `production` product of the sale.
        await requestProductionSaleSync(
          this.eventEmitter as any,
          this.logger,
          { order_id: order.id },
        );

        return stockWarnings.length > 0
          ? { ...order, stock_warnings: stockWarnings }
          : order;
      } catch (error) {
        // Check if the unique constraint failure is indeed on order_number
        if (isOrderNumberUniqueViolation(error)) {
          retries--;
          if (retries === 0) {
            throw new ConflictException(
              'Failed to generate unique order number after multiple attempts',
            );
          }
          // Reset order_number to null so it gets regenerated in the next iteration
          createOrderDto.order_number = undefined;
          // QUI-966: concurrent creators compute the same max+1; a random pause
          // spreads them so the retry does not collide again.
          await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 80)));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * `created_at` filter for the orders list. Each bound applies on its own
   * (only `gte`, only `lte`, both or none). A date-only value (`YYYY-MM-DD`, the
   * bulk-operations date filter) is a CALENDAR day in the store timezone: from
   * local 00:00 to local 23:59:59.999, so «hoy a hoy» is the whole local day
   * instead of the empty `[00:00Z, 00:00Z]`; `YYYY-MM-DDTHH:mm` narrows it to
   * that minute. A full ISO instant (other clients) is applied as is.
   */
  private async createdAtRange(
    date_from?: string,
    date_to?: string,
  ): Promise<Prisma.DateTimeFilter | undefined> {
    if (!date_from && !date_to) return undefined;
    let tz = DEFAULT_STORE_TIMEZONE;
    if (isLocalRangeEnd(date_from) || isLocalRangeEnd(date_to)) {
      const store_id = RequestContextService.getContext()?.store_id;
      if (store_id) tz = await resolveStoreTimezone(this.prisma, store_id);
    }
    return localInstantFilter(date_from, date_to, tz);
  }

  /**
   * Filters of the orders list. `findAll` and `exportReport` share it, so the
   * Excel always holds the same orders as the screen.
   */
  private async listWhere(query: OrderQueryDto): Promise<Prisma.ordersWhereInput> {
    const {
      search,
      status,
      customer_id,
      table_id,
      // store_id removed: StorePrismaService auto-scopes /store/* queries.
      date_from,
      date_to,
      channel,
      // FIX admin-orders-filters (BUG A) — `payment_status` viaja en el
      // query del dropdown de "Estado de pago" del listado. El DTO lo
      // valida contra `payments_state_enum` pero el servicio lo ignoraba
      // silenciosamente: el destructure no lo traía y el `where` nunca lo
      // aplicaba. Por eso filtrar por "Pagado" no recortaba la tabla.
      // Verificado: `orders.payments payments[]` (schema.prisma:1548).
      payment_status,
      payment_method_id,
      // FIX admin-orders-filters (BUG C) — destructurar `dispatchable`
      // explícitamente para condicionar la rama de `state`. Si se deja
      // implícito (`query.dispatchable`) no podemos hacer la guardia
      // `status && !dispatchable` que evita que ambos spreads pisen la
      // misma clave `state` del `where`.
      dispatchable,
      has_customer,
      pending_balance,
    } = query;

    // Context validation handled by StorePrismaService auto-scoping
    const createdAt = await this.createdAtRange(date_from, date_to);

    // Auto-scoped query
    const where: Prisma.ordersWhereInput = {
      ...(search && {
        // Search by order number OR by customer (first_name, last_name, email,
        // legal_name, phone) OR by customer_alias (carril B — B1). Customer is
        // reached via orders.users (customer_id). Guest orders (customer_id
        // null) without an alias still fall through to
        // shipping_address_snapshot JSON (search fragile, out of scope).
        // Tenant scope: the whole `where` runs under StorePrismaService, so
        // the users-relation predicates can only match orders of this store.
        OR: [
          { order_number: { contains: search, mode: 'insensitive' } },
          // QUI-1439: un solo `users`. Con uno por campo la base unía la tabla
          // de clientes cinco veces, y otra vez para contar.
          {
            users: {
              OR: [
                { first_name: { contains: search, mode: 'insensitive' } },
                { last_name: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                { legal_name: { contains: search, mode: 'insensitive' } },
                { phone: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
          { customer_alias: { contains: search, mode: 'insensitive' } },
        ],
      }),
      // Paso 3 (multi-select ventas) — array usa `in` (equivalente a
      // igualdad para un elemento); single conserva la igualdad exacta.
      ...(status && !dispatchable && {
        state: Array.isArray(status) ? { in: status } : status,
      }),
      ...(customer_id && { customer_id }),
      // Filtro «cliente» del módulo de operaciones masivas: con / sin cliente.
      // Un `customer_id` explícito manda sobre `has_customer`.
      ...(!customer_id && has_customer !== undefined && {
        customer_id: has_customer ? { not: null } : null,
      }),
      // Carril B — B2: filtra órdenes que tengan al menos una table_session
      // apuntando a la mesa solicitada (incluye sesiones ya cerradas; la orden
      // pudo haber migrado entre mesas durante su vida).
      ...(table_id && {
        table_sessions: { some: { table_id } },
      }),
      ...(channel && {
        channel: Array.isArray(channel) ? { in: channel } : channel,
      }),
      // FIX admin-orders-filters (BUG A) — aplica el filtro de "Estado de
      // pago" del dropdown. Viaja como `payments_state_enum` en el DTO.
      // La columna destino NO está denormalizada en `orders` (sólo existe
      // como `state` en la tabla `payments`), así que filtramos por
      // relación: "al menos un pago con state=X". `some` (no `every`)
      // porque una orden puede tener varios pagos en distintos estados
      // (parcialmente pagada, reembolsada parcial, etc.) y queremos
      // matchear si CUALQUIERA cumple.
      ...(payment_status && !payment_method_id && {
        payments: {
          some: {
            state: Array.isArray(payment_status)
              ? { in: payment_status }
              : payment_status,
          },
        },
      }),
      ...(payment_method_id && {
        AND: [
          { payments: { some: {
            store_payment_method_id: payment_method_id,
            state: { in: [
              payments_state_enum.succeeded,
              payments_state_enum.captured,
              payments_state_enum.partially_refunded,
              payments_state_enum.refunded,
            ] },
          } } },
          ...(payment_status
            ? [
                {
                  payments: {
                    some: {
                      state: Array.isArray(payment_status)
                        ? { in: payment_status }
                        : payment_status,
                    },
                  },
                },
              ]
            : []),
        ],
      }),
      ...(query.missing_shipping_method && {
        shipping_method_id: null,
        delivery_type: { not: 'direct_delivery' },
        state: { notIn: ['finished', 'cancelled', 'refunded'] },
      }),
      // "Despachable" — ref 2026-06-25, plan wizard remisión order-first.
      // Single source of truth compartido con stores.service.ts dispatchWhere:
      // state ∈ {processing, pending_payment} + delivery_type ∉ {direct_delivery,
      // dine_in} (incluye home_delivery, pickup y other). direct_delivery
      // (entrega en mostrador) y dine_in (comer en mesa) se consumen/entregan en
      // sitio → nunca generan remisión de despacho. pending_payment cubre el
      // contraentrega (COD): se despacha antes de cobrar. Coincide con el
      // dashboard de tienda y el filtro "Por enviar" del frontend.
      //
      // Plan Despacho Economía — FASE 6 paso 19: ahora se excluyen también
      // las órdenes totalmente remitidas (`dispatch_fulfillment != 'full'`).
      // Las parciales siguen apareciendo con `remaining_units` calculado
      // por el cliente o por el listener.
      ...(query.dispatchable && {
        state: { in: ['processing', 'pending_payment'] as order_state_enum[] },
        delivery_type: { notIn: ['direct_delivery', 'dine_in'] as order_delivery_type_enum[] },
        dispatch_fulfillment: { not: 'full' } as any,
      }),
      // FIX admin-orders-filters (BUG B) — antes requería AMBOS params
      // (`date_from && date_to` cortocircuitaba si uno faltaba). Si el
      // usuario limpiaba sólo "Hasta" desde el dropdown, el filtro de
      // fecha desaparecía silenciosamente. Ahora cada bound se aplica
      // independiente: sólo `gte` si hay `date_from`, sólo `lte` si hay
      // `date_to`, ambos si hay los dos, nada si no hay ninguno.
      ...(createdAt && { created_at: createdAt }),
    };

    // QUI-1412 — filtros de la edición masiva (incluida «Factura»): todos se
    // suman en `AND` para no pisar los de arriba.
    const extra = bulkOrderFilterConditions(
      query,
      RequestContextService.getContext()?.store_id,
      await this.segmentCustomerIds(query.customer_segment_ids),
      await this.zoneTableIds(query.table_zones),
    );
    if (extra.length) {
      const current = where.AND;
      where.AND = [
        ...(Array.isArray(current) ? current : current ? [current] : []),
        ...extra,
      ];
    }

    // QUI-1314 — «Sin pagar»: se suma en `AND` para no pisar el `OR` de la
    // búsqueda ni el `state` de los demás filtros.
    if (pending_balance) {
      const current = where.AND;
      where.AND = [
        ...(Array.isArray(current) ? current : current ? [current] : []),
        pendingBalanceOrderWhere(),
      ];
    }

    return where;
  }

  /**
   * Clientes de estos segmentos, con la MISMA evaluación que el listado de
   * clientes y las campañas. `undefined` = no se filtra por segmento; un
   * segmento de otra tienda se ignora y deja el filtro sin nadie.
   */
  private async segmentCustomerIds(
    segmentIds: number[] | undefined,
  ): Promise<number[] | undefined> {
    if (!segmentIds?.length) return undefined;
    // `strict: false`: el motor vive en el módulo del CRM; importarlo aquí
    // abriría un ciclo de módulos por un filtro.
    const segments = this.moduleRef?.get(CrmSegmentQueryService, {
      strict: false,
    });
    if (!segments) throw new VendixHttpException(ErrorCodes.SYS_INTERNAL_001);
    const saved = await this.prisma.crm_segments.findMany({
      where: { id: { in: segmentIds } },
      select: { id: true, filter: true, is_dynamic: true },
    });
    const now = new Date();
    const ids = new Set<number>();
    for (const segment of saved) {
      const resolved = await segments.resolveSaved(segment, now);
      for (const id of await segments.memberIds(resolved)) ids.add(id);
    }
    return [...ids];
  }

  /** Mesas de estas zonas: «Terraza » y «Terraza» son la misma zona. */
  private async zoneTableIds(
    zones: string[] | undefined,
  ): Promise<number[] | undefined> {
    if (!zones?.length) return undefined;
    const wanted = new Set(zones.map((zone) => tableZoneKey(zone)));
    const tables: Array<{ id: number; zone: string | null }> =
      await this.prisma.tables.findMany({
        where: { zone: { not: null } },
        select: { id: true, zone: true },
      });
    return tables
      .filter((table) => wanted.has(tableZoneKey(table.zone)))
      .map((table) => table.id);
  }

  /**
   * «Seleccionar las N del filtro»: exactamente las órdenes del listado, sin
   * paginar. Si pasan del tope de una selección no se recorta: va solo el total
   * y la pantalla pide acotar el filtro.
   */
  async listSelection(
    query: OrderQueryDto,
    max: number,
  ): Promise<{ total: number; max: number; orders: OrderSelectionRow[] }> {
    const where = await this.listWhere(query);
    const total = await this.prisma.orders.count({ where });
    if (total > max) return { total, max, orders: [] };
    const rows = await this.prisma.orders.findMany({
      where,
      orderBy: [this.listOrderBy(query), { id: 'desc' }],
      take: max,
      select: {
        id: true,
        order_number: true,
        state: true,
        customer_id: true,
        customer_alias: true,
        grand_total: true,
        users: { select: { first_name: true, last_name: true, legal_name: true } },
      },
    });
    return {
      total: rows.length,
      max,
      orders: rows.map(({ users, customer_alias, grand_total, ...row }) => ({
        ...row,
        grand_total: Number(grand_total),
        customer_name:
          users?.legal_name?.trim() ||
          (users && personName(users)) ||
          customer_alias?.trim() ||
          'Consumidor Final',
      })),
    };
  }

  /** Order of the list and of its Excel: the chosen column or newest first. */
  private listOrderBy(query: OrderQueryDto): Prisma.ordersOrderByWithRelationInput {
    const { sort_by, sort_order } = query;
    if (!sort_by) return { created_at: 'desc' };
    return { [sort_by]: sort_order === 'desc' ? 'desc' : 'asc' };
  }

  /**
   * «Neto actual»: total minus completed refunds, except the money the customer still
   * owes (QUI-1397, shown as balance). Same figure on screen and Excel.
   */
  private listNetTotal(order: {
    state?: string | null;
    grand_total: Prisma.Decimal | number | null;
    refunds?: Array<
      {
        amount: Prisma.Decimal | number;
        order_effect?: string | null;
      } & Parameters<typeof refundedOnCancelledLines>[0][number]
    >;
  }) {
    const refunds = order.refunds ?? [];
    const sum = (rows: typeof refunds) =>
      rows.reduce((total, refund) => total.plus(refund.amount), new Prisma.Decimal(0));
    const offSale = refunds.filter((refund) => !staysOwed(refund, order.state));
    const refundedOffSale = sum(offSale);
    const net = Prisma.Decimal.max(
      new Prisma.Decimal(0),
      new Prisma.Decimal(order.grand_total ?? 0)
        .minus(refundedOffSale)
        .plus(refundedOnCancelledLines(offSale).amount),
    );
    return {
      refunded: sum(refunds),
      net,
      is_partially_refunded: refundedOffSale.gt(0) && net.gt(0),
    };
  }

  /**
   * Excel of the filtered list: every order of the filters, not only the page.
   * Above {@link MAX_ORDERS_EXPORT_ROWS} it refuses instead of truncating.
   * With `ids` it only holds those orders (bulk selection).
   */
  async exportReport(
    query: OrderQueryDto,
    ids?: number[],
  ): Promise<{ buffer: Buffer; filename: string }> {
    const where: Prisma.ordersWhereInput = ids
      ? { id: { in: ids } }
      : await this.listWhere(query);
    const total = await this.prisma.orders.count({ where });
    if (total === 0) throw new VendixHttpException(ErrorCodes.REPORT_EXPORT_EMPTY);
    if (total > MAX_ORDERS_EXPORT_ROWS) {
      throw new VendixHttpException(ErrorCodes.ORD_EXPORT_TOO_LARGE);
    }
    const store_id = RequestContextService.getContext()?.store_id;
    const tz = store_id
      ? await resolveStoreTimezone(this.prisma, store_id)
      : DEFAULT_STORE_TIMEZONE;
    const orders = await this.prisma.orders.findMany({
      where,
      orderBy: [this.listOrderBy(query), { id: 'desc' }],
      take: MAX_ORDERS_EXPORT_ROWS,
      select: ORDERS_EXPORT_SELECT,
    });
    const rows = orders.map((order) => {
      const { net, is_partially_refunded } = this.listNetTotal(order);
      return toOrderExportRow(order, {
        net_total: net.toNumber(),
        pending_balance: computeOrderPendingBalance(order),
        is_partially_refunded,
      });
    });
    const buffer = await buildReportBuffer({
      sheets: [{ name: 'Órdenes', tz, columns: orderExportColumns(rows), rows }],
    });
    return { buffer, filename: buildReportFilename('ordenes', { tz }) };
  }

  async findAll(query: OrderQueryDto) {
    const { page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;
    const where = await this.listWhere(query);
    const orderBy = this.listOrderBy(query);

    const [orders, total] = await Promise.all([
      this.prisma.orders.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          stores: { select: { id: true, name: true, store_code: true, industries: true } },
          order_items: {
            select: {
              id: true,
              product_id: true,
              product_name: true,
              quantity: true,
              skip_kds: true,
              cancelled_at: true,
              inventory_committed: true,
              inventory_consumed_at_fire: true,
              delivered_at: true,
              // QUI-1311 — orden sin ítems activos: se puede cancelar.
              refunded_qty: true,
              products: { select: { product_type: true } },
              // Keep all real KDS attempts for this order line. Consumers
              // prefer an in-flight attempt over an older terminal attempt.
              kitchen_ticket_items: {
                orderBy: { id: 'desc' },
                select: { id: true, status: true, kitchen_ticket_id: true },
              },
            },
          },
          // One relation projection for the whole page, never a query per row.
          // A state such as processing alone cannot prove cancellation is safe.
          payments: {
            select: {
              id: true,
              state: true,
              transaction_id: true,
              // QUI-1314 — saldo por cobrar de la fila (`pending_balance`).
              amount: true,
              withheld_amount: true,
              store_payment_method: {
                select: {
                  system_payment_method: {
                    select: { processing_mode: true, type: true },
                  },
                },
              },
            },
          },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
          // Cliente para la columna "Cliente" de los listados (wizard de
          // remisiones, lista de órdenes). findAll ya FILTRA por users en la
          // búsqueda pero no los devolvía → "No data" en la lista. Select
          // ligero: nombre + identidad fiscal para pintar jurídica (razón
          // social) sin otro round-trip; guests (customer_id null) traen
          // users=null y caen al fallback.
          users: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              // Un cliente sin nombre se identifica por teléfono o correo (QUI-1445).
              phone: true,
              email: true,
              legal_name: true,
              document_type: true,
              document_number: true,
              person_type: true,
            },
          },
          // Carril B — B2: badge Mesa en el listado. Mismo shape que findOne
          // (:821-847) pero con take:1 + orderBy id desc para quedarnos con
          // la sesión más reciente (la que define la mesa visible hoy).
          table_sessions: {
            take: 1,
            orderBy: { id: 'desc' },
            select: {
              id: true,
              table_id: true,
              opened_at: true,
              closed_at: true,
              guest_count: true,
              table: {
                select: { id: true, name: true, zone: true },
              },
            },
          },
          // Columna Estación en el listado (espejo de Mesa): sesión y nombre
          // de la estación en el mismo round-trip, sin N+1. Órdenes sin
          // atención traen service_session=null y pintan '—'.
          service_session: {
            select: {
              id: true,
              station: {
                select: { id: true, name: true },
              },
            },
          },
        },
      }),
      this.prisma.orders.count({ where }),
    ]);

    const [emptiedFacts, deliverDishes] = await Promise.all([
      this.loadEmptiedCancelFacts(orders),
      this.listDeliverDishesPolicy(orders),
    ]);

    return {
      data: orders.map((order) => {
        const cancellation_policy = this.listCancellationPolicy(
          order,
          emptiedFacts.get(order.id),
        );
        // The minimal payment projection is policy input, not a partial
        // Payment[] response that consumers could mistake for receipt data.
        const {
          refunded: completedRefundTotal,
          net: netTotal,
          is_partially_refunded,
        } = this.listNetTotal(order);
        // Neither the policy-only payments nor raw refund rows are part of
        // the list contract. Project only the aggregate read model.
        const { payments: _policyPayments, refunds: _completedRefunds, ...listOrder } = order;
        const facts = emptiedFacts.get(order.id);
        const moneyIn = (gateway: string) =>
          (order.payments ?? [])
            .filter(
              (p) =>
                (p.state === 'succeeded' || p.state === 'captured') &&
                p.store_payment_method?.system_payment_method?.type === gateway,
            )
            .reduce((sum, p) => sum.plus(p.amount ?? 0), new Prisma.Decimal(0));
        const wompiMoney = moneyIn('wompi');
        const addiMoney = moneyIn('addi');
        return {
          ...listOrder,
          cancellation_policy,
          can_send: this.canSendOrder(order, deliverDishes),
          // Lo que «Cancelar» le pedirá devolver a Wompi o a Addi.
          ...(wompiMoney.gt(0) ? { wompi_money: wompiMoney.toNumber() } : {}),
          ...(addiMoney.gt(0) ? { addi_money: addiMoney.toNumber() } : {}),
          // QUI-1311 — lo que «Cancelar» le devolverá al cliente.
          ...(facts
            ? { retained_money: retainedMoney({ ...order, ...facts }).toNumber() }
            : {}),
          net_total: netTotal.toNumber(),
          completed_refund_amount: completedRefundTotal.toNumber(),
          is_partially_refunded,
          // QUI-1314 — lo que falta por cobrar (0 si está paga o anulada).
          pending_balance: computeOrderPendingBalance(order),
          // QUI-1371 — el saldo del detalle, para Vex.
          balance_due: orderBalanceDue(order),
        };
      }),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * QUI-1311 — lo que `cancelOrder` revisa en una orden sin ítems activos y la
   * fila no trae. Una consulta por dato para toda la página, y ninguna si no
   * hay órdenes vaciadas.
   */
  private async loadEmptiedCancelFacts(
    orders: ReadonlyArray<
      Parameters<typeof isEmptiedOrder>[0] &
        Pick<OrderActionSnapshot, 'payments'> & { id: number }
    >,
  ) {
    const ids = orders.filter((order) => isEmptiedOrder(order)).map((order) => order.id);
    if (ids.length === 0) return new Map<number, EmptiedCancelFacts>();
    const [refunds, notes, folios, payments] = await Promise.all([
      this.prisma.refunds.findMany({
        where: { order_id: { in: ids } },
        select: {
          order_id: true, state: true, amount: true, interest_refund: true, payment_id: true, notes: true,
        },
      }),
      this.prisma.dispatch_notes.findMany({
        where: { ...UNDELIVERED_DISPATCH_NOTE_WHERE, order_id: { in: ids } },
        select: { order_id: true },
      }),
      this.prisma.lodging_folios.findMany({
        where: { order_id: { in: ids } },
        select: { id: true, order_id: true },
      }),
      // El sobrante de un abono en línea no se devuelve: solo está en este dato.
      this.prisma.payments.findMany({
        where: { order_id: { in: ids } },
        select: { id: true, gateway_response: true },
      }),
    ]);
    const responses = new Map(payments.map((row) => [row.id, row.gateway_response]));
    return new Map<number, EmptiedCancelFacts>(
      ids.map((id) => [
        id,
        {
          payments: orders
            .find((order) => order.id === id)
            ?.payments?.map((p) => ({ ...p, gateway_response: responses.get(p.id ?? 0) })),
          refunds: refunds.filter((refund) => refund.order_id === id),
          undeliveredDispatchNote: notes.some((note) => note.order_id === id),
          lodging_folio: folios.find((folio) => folio.order_id === id) ?? null,
        },
      ]),
    );
  }

  /** Política de la fila: en una orden vaciada, la misma respuesta que `cancelOrder`. */
  private listCancellationPolicy(
    order: OrderActionSnapshot,
    facts: EmptiedCancelFacts | undefined,
  ): OrderCancellationPolicy {
    if (!facts) return getOrderCancellationPolicy(order);
    const snapshot = { ...order, ...facts };
    const policy = getOrderCancellationPolicy(snapshot);
    const blocker = getEmptiedCancelBlocker(snapshot);
    return blocker ? { ...policy, can_cancel: false, reason_code: blocker } : policy;
  }

  /** QUI-1460 — ¿la orden ofrece «Enviar»? Una sin productos activos, no. */
  private canSendOrder(
    order: Parameters<typeof canSendFromList>[0] &
      Parameters<typeof isEmptiedOrder>[0] & { stores?: { industries?: unknown } | null },
    deliverDishes: DeliverDishesPolicy,
  ): boolean {
    return (
      !isEmptiedOrder(order) &&
      canSendFromList(order, {
        isRestaurant: storeIsRestaurant(
          order.stores?.industries as Parameters<typeof storeIsRestaurant>[0],
        ),
        deliverDishes,
      })
    );
  }

  /** Una lectura por página, y solo si algún plato sigue sin entregar. */
  private async listDeliverDishesPolicy(
    orders: ReadonlyArray<{
      store_id: number;
      order_items: ReadonlyArray<{ kitchen_ticket_items: ReadonlyArray<{ status: string }> }>;
    }>,
  ): Promise<DeliverDishesPolicy> {
    const waiting = orders.find((order) =>
      order.order_items?.some((item) =>
        ['pending', 'in_preparation', 'ready'].includes(item.kitchen_ticket_items?.[0]?.status),
      ),
    );
    return waiting ? loadDeliverDishesPolicy(this.prisma, waiting.store_id) : 'off';
  }

  /** Store-scoped labels for the sales-list payment-method filter. */
  async listPaymentMethods() {
    return this.prisma.store_payment_methods.findMany({
      select: {
        id: true,
        display_name: true,
        state: true,
        system_payment_method: {
          select: { display_name: true },
        },
      },
      orderBy: [{ display_order: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * QUI-995 — per production line: its linked production order; per order: an
   * overall `production_status` and, once something was already produced, the
   * suggested cancellation disposition (waste for made-to-order, else release),
   * also per finished production order in `production_cancel_items` (S6).
   */
  private attachProductionInfo(order: any): void {
    const linked: Array<{
      id: number;
      product_id: number;
      product_variant_id?: number | null;
      order_number: string | null;
      status: string;
    }> = order.production_orders ?? [];
    const lines = (order.order_items ?? []).filter(
      (i: any) => i.fulfillment_destination === 'production' && !i.cancelled_at,
    );
    // One production order per product+variant: a line pairs with the order of
    // ITS variant (NULL matches only base lines), never with a sibling variant's.
    for (const item of order.order_items ?? []) {
      const match =
        item.fulfillment_destination === 'production'
          ? findProductionOrderForLine(linked, item)
          : undefined;
      item.production_order = match
        ? { id: match.id, order_number: match.order_number, status: match.status }
        : null;
    }
    // Every production line must have its own order completed: with one order
    // per variant, a sale is ready only when ALL of them are.
    const states = lines.map(
      (i: any) => findProductionOrderForLine(linked, i)?.status ?? null,
    );
    if (lines.length === 0) {
      order.production_status = 'none';
    } else if (states.every((st: string | null) => st === 'completed')) {
      order.production_status = 'completed';
    } else if (
      states.some(
        (st: string | null) =>
          st === 'in_progress' || st === 'completed' || st === 'partially_completed',
      )
    ) {
      order.production_status = 'in_progress';
    } else {
      order.production_status = 'pending';
    }
    // A partially completed order already produced stock: cancelling the sale
    // must also decide what happens to that output (same as completed).
    const completedLines = lines.filter((i: any) => {
      const status = findProductionOrderForLine(linked, i)?.status;
      return status === 'completed' || status === 'partially_completed';
    });
    order.production_cancel_suggestion =
      completedLines.length > 0 ? suggestProductionDisposition(completedLines) : null;
    // S6 — the same decision PER production order: the cancel modal lists each
    // finished order with its own suggestion (made-to-order: waste, else release).
    const finished = linked.filter(
      (po) => po.status === 'completed' || po.status === 'partially_completed',
    );
    order.production_cancel_items = finished.flatMap((po) => {
      const poLines = completedLines.filter(
        (i: any) => findProductionOrderForLine(linked, i)?.id === po.id,
      );
      if (poLines.length === 0) return [];
      return [
        {
          production_order_id: po.id,
          order_number: po.order_number,
          product_name: poLines[0].products?.name ?? poLines[0].product_name ?? null,
          suggestion: suggestProductionDisposition(poLines),
        },
      ];
    });
  }

  /**
   * Attaches `production_recipe_state` (`ok | missing | inactive`) to every
   * `fulfillment_destination === 'production'` line in a single batched query,
   * evaluated against the live recipe of each line's `(product_id, variant_id)`.
   * Non-production lines receive `null`.
   */
  private async attachProductionRecipeStates(order: any): Promise<void> {
    const items: any[] = order.order_items ?? [];
    const productIds = Array.from(
      new Set(
        items
          .filter(
            (i) => i.fulfillment_destination === 'production' && i.product_id != null,
          )
          .map((i) => Number(i.product_id)),
      ),
    );
    if (productIds.length === 0) {
      for (const item of items) {
        item.production_recipe_state = null;
      }
      return;
    }
    const recipesClient = (this.prisma as any).recipes;
    const recipes =
      typeof recipesClient?.findMany === 'function'
        ? await recipesClient.findMany({
            where: {
              store_id: order.store_id,
              product_id: { in: productIds },
            },
            select: {
              id: true,
              product_id: true,
              product_variant_id: true,
              is_active: true,
              status: true,
            },
          })
        : [];
    for (const item of items) {
      item.production_recipe_state =
        item.fulfillment_destination === 'production'
          ? resolveProductionRecipeState(
              recipes,
              item.product_id,
              item.product_variant_id ?? null,
            )
          : null;
    }
  }

  /**
   * S23 — for a scheduled order whose schedule still accepts "Enviar a
   * cocina": `scheduled_kitchen` = { schedule_id, pending_item_count } with the
   * count from the single source `kitchenPendingItemsWhere`. Null otherwise
   * (no count is read). The raw relation is not exposed.
   */
  private async attachScheduledKitchenInfo(order: {
    id: number;
    store_id?: number | null;
    fulfillment_schedule?: {
      id: number;
      status: string;
      scheduled_start?: Date | null;
      scheduled_end?: Date | null;
      fulfillment_type?: string | null;
    } | null;
    scheduled_kitchen?: { schedule_id: number; pending_item_count: number } | null;
    scheduled_fulfillment?: {
      id: number;
      status: string;
      scheduled_start: Date | null;
      scheduled_end: Date | null;
      fulfillment_type: string | null;
    } | null;
    state?: string | null;
    closed_sale_schedulable?: boolean;
  }): Promise<void> {
    const schedule = order.fulfillment_schedule ?? null;
    delete order.fulfillment_schedule;
    // QUI-1012 (P1): whether a closed sale is a counter sale never delivered,
    // so «Programar entrega» shows. Only read for an unscheduled `finished`.
    order.closed_sale_schedulable = false;
    if (!schedule && order.state === 'finished' && order.store_id) {
      order.closed_sale_schedulable = isUndeliveredTillSale(
        await loadClosedSaleTrace(
          this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
          order.id,
          order.store_id,
        ),
      );
    }
    // Aviso "Programado para …" del detalle: la programación es 1:1 por orden
    // (no por línea). Aditivo; la UI formatea la hora en la zona de la tienda.
    order.scheduled_fulfillment = schedule
      ? {
          id: schedule.id,
          status: schedule.status,
          scheduled_start: schedule.scheduled_start ?? null,
          scheduled_end: schedule.scheduled_end ?? null,
          fulfillment_type: schedule.fulfillment_type ?? null,
        }
      : null;
    order.scheduled_kitchen = null;
    if (!schedule || !['scheduled', 'in_production', 'ready'].includes(schedule.status)) {
      return;
    }
    const store_id = order.store_id;
    if (!store_id) return;
    const pending_item_count = await (
      this.prisma.withoutScope() as unknown as Prisma.TransactionClient
    ).order_items.count({
      where: kitchenPendingItemsWhere(order.id, store_id),
    });
    // QUI-1458 — sin platos, enviarlo confirma y entrega lo que no se prepara.
    const delivered_on_send =
      pending_item_count === 0
        ? await loadScheduledLinesDeliveredOnSend(this.prisma, store_id, order.id)
        : [];
    order.scheduled_kitchen = {
      schedule_id: schedule.id,
      pending_item_count: pending_item_count + delivered_on_send.length,
    };
  }

  async findOne(id: number) {
    // Auto-scoped by StorePrismaService
    //
    // Round 2 MAJOR · defense-in-depth: pin the WHERE with `store_id` from
    // the request context so a missing/bypassed scope filter on
    // `orders.findFirst` never crosses a tenant boundary. The scoped
    // Prisma service already filters by `store_id` for STORE-scoped
    // callers, but this anchor makes the isolation explicit at the read
    // site — and survives a future refactor that drops the auto-scope.
    const context = RequestContextService.getContext();
    const order = await this.prisma.orders.findFirst({
      where: {
        id,
        ...(context?.store_id ? { store_id: context.store_id } : {}),
      },
      include: {
        stores: { select: { id: true, name: true, store_code: true, industries: true } },
        order_items: {
          include: {
            products: {
              include: {
                product_images: {
                  where: { is_main: true },
                  take: 1,
                },
                // Tarifas habilitadas: el detalle ofrece aplicar la tarifa
                // del cliente solo en las líneas que la admiten.
                product_price_tier_assignments: {
                  select: { price_tier_id: true },
                },
                // QUI-978 — unidad de respaldo de la cantidad en el detalle
                // para líneas sin snapshot de venta ("300 g", no "300").
                stock_uom: { select: { code: true, dimension: true } },
              },
            },
            product_variants: true,
            // Si la caja guardada sigue activa: el POS la reenvía como caja.
            applied_price_tier: { select: { is_active: true } },
            // Desglose por línea: el `pos_sale_ticket` y el detalle de
            // orden necesitan las filas de `order_item_taxes` para
            // pintar el IVA. Sin esto, la cabecera trae `tax_amount` pero
            // el render sale en blanco — el mismo síntoma que reportaba
            // el fix del `create`. Espeja el patrón de
            // `refund-calculation.service.ts:66`.
            order_item_taxes: true,
            // Adiciones de la línea: el POS las repone al cargar un borrador
            // para exigir el pedido programado al cobrarlo.
            order_item_options: {
              select: { option_id: true, group_name: true, option_name: true, scope: true, price_delta: true, note: true },
            },
            // Restaurant Suite — Fase K Gap 2: surface the KDS state
            // for every order_item so the order detail can show
            // "Cocina: <estado>" badges per dish. We order by id desc
            // so the most recent ticket-item wins; the controller
            // post-filters to the non-terminal (or newest terminal)
            // row in the response shape.
            kitchen_ticket_items: {
              orderBy: { id: 'desc' },
              select: {
                id: true,
                status: true,
                kitchen_ticket_id: true,
                // QUI-1278 — «Por entregar» / «Entregado» en lugar del estado de cocina.
                is_delivery_only: true,
                kitchen_ticket: {
                  select: {
                    id: true,
                    status: true,
                    daily_number: true,
                    fired_at: true,
                    // QUI-1366 — «En Barra» mientras la estación no lo despacha.
                    kds: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
        // La última factura de la orden, EN CUALQUIER ESTADO (QUI-604 la trajo
        // filtrada por `dian_status: 'accepted'`; dejó de estarlo).
        //
        // El detalle de orden usa esta fila para dos cosas que necesitan
        // audiencias distintas:
        //
        //  1. El tiquete que se imprime desde la orden, que sólo puede afirmar
        //     "validada por la DIAN" de una factura ACEPTADA. Esa derivación
        //     ahora vive en el frontend (`OrderTicketService`), no acá: filtrar
        //     en la consulta escondía justo los casos — rechazada, pendiente,
        //     en contingencia — en los que el operador más necesita ver la
        //     factura para entender qué pasó.
        //  2. La tarjeta "Factura Electrónica" del detalle de orden, que ahora
        //     es un acceso rápido al modal completo de facturación y necesita
        //     poder abrir la factura exista o no aceptación de la DIAN.
        //
        // `invoice_type`, `transmission_status`, `send_status` se suman a lo
        // que ya viajaba porque `fiscalStatusCells()` (el pintor de chips que
        // la tarjeta reutiliza del módulo de facturación) omite cada celda
        // cuya columna no venga, y su rama `dian_status === 'not_applicable'`
        // necesita `invoice_type` para no decir "no es electrónica" de una
        // factura de venta recién creada que todavía no se transmitió.
        invoices: {
          // Las facturas por cuenta de una división viajan aparte en
          // `account_invoices`; `invoices[0]` es siempre el documento titular.
          where: { financial_account_id: null },
          select: {
            id: true,
            invoice_number: true,
            invoice_type: true,
            cufe: true,
            status: true,
            dian_status: true,
            transmission_status: true,
            send_status: true,
            issue_date: true,
            // «Facturada · Crédito, vence DD/MM» del detalle de orden.
            due_date: true,
            payment_form: true,
          },
          orderBy: { id: 'desc' },
          take: 1,
        },
        addresses_orders_billing_address_idToaddresses: true,
        addresses_orders_shipping_address_idToaddresses: true,
        payments: {
          include: {
            store_payment_method: {
              omit: { custom_config: true },
              include: { system_payment_method: true },
            },
            // QUI-728 (E.2) — cuenta de destino de la transferencia, para que
            // el detalle de orden responda "¿a qué cuenta entró este dinero?"
            // sin ir a conciliación. Proyección MÍNIMA a propósito: nunca
            // `current_balance` / `opening_balance` / `chart_account_id` /
            // `column_mapping` — el saldo bancario no tiene por qué viajar a
            // una pantalla cuyo único propósito es identificar la cuenta.
            // Misma proyección que el selector de cobro del payment-collector.
            bank_account: {
              select: {
                id: true,
                name: true,
                bank_name: true,
                account_number: true,
              },
            },
            ...PAYMENT_COLLECTOR_INCLUDE,
          },
          orderBy: { created_at: 'asc' },
        },
        // order-truth-and-invoice-tz plan — Step 2: `available_actions` reuses
        // the SAME `canPay`/`canRefund` predicates `OrderFlowService
        // .getAvailableActions` calls, which need a refund-aware settlement
        // snapshot (`toSettlementSnapshot` in `order-action-policy.util.ts`).
        // `refund_items` le permite al tiquete imprimir el envío y la propina
        // devueltos, que solo están en `amount`.
        refunds: {
          select: {
            ...COMPLETED_REFUNDS_NET_SELECT.select,
            order_effect_at: true,
            // QUI-1360 — con esto la pantalla sabe si el pago volvió completo.
            refund_method: true,
            withholding_reversed: true,
            ...REFUND_INTEREST_SELECT,
            notes: true,
          },
        },
        // QUI-576 / M1 — retenciones SUFRIDAS que el cliente agente retenedor
        // practicó sobre el cobro: el detalle las muestra como línea propia e
        // informativa (tipo + valor), no como saldo por cobrar. El monto que
        // salda la orden sigue saliendo de `payments.withheld_amount`.
        withholding_calculations: {
          where: { role: 'suffered' },
          select: {
            id: true,
            withholding_type: true,
            withholding_amount: true,
          },
          orderBy: { id: 'asc' },
        },
        // Reseña de experiencia de compra (null si no existe).
        order_review: {
          select: {
            id: true,
            order_id: true,
            rating: true,
            quick_tag: true,
            comment: true,
            source: true,
            created_at: true,
          },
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
            legal_name: true,
            document_type: true,
            document_number: true,
            person_type: true,
          },
        },
        // QUI-1284 — vendedor y quién registró la orden en el sistema.
        users_orders_seller: { select: ORDER_PERSON_SELECT },
        users_orders_created_by: { select: ORDER_CREATOR_SELECT },
        // QUI-1063 — si la orden nació de una reserva de hotel, el detalle
        // muestra a qué reserva pertenece y los anticipos ya recibidos. Sin
        // esto el recepcionista veía la orden en Borrador con Pagado $0 y el
        // anticipo solo existía dentro de la reserva.
        lodging_folio: {
          select: {
            id: true,
            status: true,
            reservation_id: true,
            reservation: {
              select: {
                reservation_number: true,
                status: true,
                arrival_date: true,
                departure_date: true,
                total_amount: true,
                deposits: lodgingDepositsArgs(context?.store_id),
              },
            },
          },
        },
        order_installments: {
          orderBy: { installment_number: 'asc' },
        },
        // Persisted discount snapshots — read what was actually charged,
        // never recalculate against current promotions/coupons.
        order_promotions: {
          // Filas en 0 = promociones que dejaron de aplicar tras una edición.
          where: { discount_amount: { gt: 0 } },
          select: {
            id: true,
            promotion_id: true,
            customer_id: true,
            discount_amount: true,
            created_at: true,
            promotions: {
              select: {
                id: true,
                name: true,
                code: true,
                type: true,
                scope: true,
                value: true,
                is_auto_apply: true,
                rule_type: true,
              },
            },
          },
          orderBy: { created_at: 'asc' },
        },
        coupon: {
          select: {
            id: true,
            code: true,
            name: true,
            discount_type: true,
            discount_value: true,
          },
        },
        coupon_uses: {
          select: {
            id: true,
            coupon_id: true,
            customer_id: true,
            discount_applied: true,
            used_at: true,
            coupon: {
              select: {
                id: true,
                code: true,
                name: true,
                discount_type: true,
                discount_value: true,
              },
            },
          },
          orderBy: { used_at: 'asc' },
        },
        // CP-POS-SVC-PERF-001 / C.5 — order detail page renders the
        // service staff + booking date/time for orders that contain a
        // scheduled service. We expose `bookings` with provider →
        // employee → user so the cashier can see who is assigned.
        //
        // CP-POS-SVC-PERF-001 / Bugfix — `employees` has no
        // `avatar_url` column (avatar lives on `users` via the
        // `user_id` FK). Selecting avatar_url here crashes findOne
        // for EVERY order that has bookings, leaving the order detail
        // page with "Orden #undefined" and $0 totals. Removed.
        bookings: {
          include: {
            provider: {
              include: {
                user: {
                  select: {
                    id: true,
                    first_name: true,
                    last_name: true,
                    avatar_url: true,
                  },
                },
                employee: {
                  select: {
                    id: true,
                    first_name: true,
                    last_name: true,
                  },
                },
              },
            },
            product: {
              select: { id: true, name: true },
            },
            product_variants: {
              select: { id: true, name: true },
            },
          },
          orderBy: { date: 'asc' },
        },
        // QUI-995 — production orders linked to this sale (one per product).
        production_orders: {
          where: { status: { not: 'cancelled' } },
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            order_number: true,
            status: true,
          },
        },
        // QUI-1311 — orden anterior o nueva cuando una vaciada con dinero siguió en otra.
        // Y lo que una ruta condonó por no entregado (`balance_adjusted`).
        order_events: {
          ...ORDER_LINK_EVENTS,
          where: { event_type: { in: [ORDER_LINK_EVENTS.where.event_type, 'balance_adjusted'] } },
          select: { ...ORDER_LINK_EVENTS.select, event_type: true, amount: true },
        },
        // S23 — scheduled order: "Enviar a cocina" is offered on this page.
        // + horario para el aviso de programación del detalle.
        fulfillment_schedule: {
          select: {
            id: true,
            status: true,
            scheduled_start: true,
            scheduled_end: true,
            fulfillment_type: true,
          },
        },
        table_sessions: {
          select: {
            id: true,
            table_id: true,
            opened_at: true,
            closed_at: true,
            guest_count: true,
            table: {
              select: {
                id: true,
                name: true,
                zone: true,
                capacity: true,
                status: true,
              },
            },
            opener: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
              },
            },
          },
          orderBy: { id: 'desc' },
          take: 1,
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    }

    this.attachOrderPeople(order);
    this.attachProductionInfo(order);

    // QUI-1396 — ninguna de estas lecturas necesita el resultado de otra: van
    // juntas y no en cadena. Todo lo que calcula con ellas corre después, en el
    // mismo orden de siempre.
    const canSeePrices = !!order.order_items?.length && !this.isKitchenRole();
    const [
      priceOverrideNames,
      ratesByProductId,
      promotionLabels,
      invoiceFacts,
      liveAdvanceIds,
      emptiedReads,
      uncredited_invoices,
      sellerIsActive,
      zeroTotalDraftOwner,
      kitchenReads,
      service_session,
      forced_transition,
      receiptUploaders,
    ] = await Promise.all([
      canSeePrices
        ? loadPriceOverrideUserNames(
            this.prisma as unknown as Prisma.TransactionClient,
            order.order_items,
          )
        : null,
      canSeePrices ? this.loadLineTaxRates(order.order_items) : null,
      canSeePrices ? this.loadOrderPromotionLabels(order) : null,
      this.loadOrderInvoiceFacts(order),
      // QUI-1440 — también en la cuenta abierta (`draft`): el anticipo sin consumir no la paga.
      order.state === 'draft' || REFUNDABLE_ORDER_STATES.includes(order.state)
        ? liveDepositAdvanceIds(this.prisma, id, order.payments ?? [])
        : [],
      isEmptiedOrder(order) ? this.loadEmptiedOrderFacts(order) : null,
      // La confirmación de «Cancelar» avisa cuánto falta por acreditar.
      isEmptiedOrder(order)
        ? findUncreditedInvoices(this.prisma, { id, store_id: order.store_id })
        : null,
      // QUI-1341 — la venta que reemplace este crédito no hereda a un vendedor inactivo.
      this.isReplaceableSellerActive(order),
      // QUI-1307 — «Finalizar Orden» de una orden de $0 solo si ningún otro
      // flujo gestiona el borrador (misma consulta que la guarda del endpoint).
      isZeroTotalFinishCandidate(order)
        ? findZeroTotalDraftOwner(this.prisma, order)
        : null,
      this.loadOrderKitchenReads(order),
      order.service_session_id
        ? this.loadServiceSessionSummary(order.store_id, order.service_session_id)
        : null,
      this.loadForcedTransition(order.id, order.internal_notes),
      // QUI-1351 — la ventana de confirmar un pago dice quién subió su comprobante.
      loadReceiptUploaders(this.prisma, order.store_id, order.payments ?? []),
      // Estas cuatro escriben su resultado en la orden, cada una en campos propios.
      this.signOrderItemImages(order),
      this.attachReceivableCollections(order),
      this.attachProductionRecipeStates(order),
      this.attachScheduledKitchenInfo(order),
    ]);

    // QUI-1063 — `lodging_deposits` es un libro mayor: `applied` (check-in) y
    // `retained` (penalidad) son débitos del mismo dinero recibido. «Anticipos
    // recibidos» lista solo `received`; lo demás va aparte en
    // `deposit_movements`, rotulado. Etiquetas ya en español.
    const lodgingReservation = (order as unknown as LodgingOrderProjection)
      .lodging_folio?.reservation;
    if (lodgingReservation?.deposits) {
      // Resumen (recibido/aplicado/retenido/disponible y saldo tras el
      // anticipo) con TODAS las filas, antes de que el split deje solo
      // `received` en `deposits`. Solo lectura: no toca `total_paid`.
      // Orden cancelada/reembolsada: saldo pendiente 0.
      lodgingReservation.deposit_summary = depositSummary(
        lodgingReservation.deposits,
        order,
      );
      const { received, movements } = splitDepositsForOrderDetail(
        lodgingReservation.deposits,
      );
      lodgingReservation.deposits = received;
      lodgingReservation.deposit_movements = movements;
    }

    // QUI-1357 — motivo del cambio de precio, precio anterior y quién lo hizo.
    // Va ANTES de los finales: compara contra el `final_unit_price` persistido.
    // Cocina no lo recibe (ADR-10).
    if (priceOverrideNames) {
      for (const item of order.order_items) {
        const priceOverride = toPriceOverrideView(item, priceOverrideNames);
        if (priceOverride) item.price_override = priceOverride;
      }
    }

    // Final con impuesto por línea (display-only, aditivo): `unit_price`
    // persistido resuelto con las tasas del producto (UN batch, no N+1) +
    // ese valor × `line_units` (2 dec). Mismo criterio que la vista de mesa,
    // para que ambas pantallas muestren lo mismo. Deriva en memoria (no
    // persiste): sombrea la columna `final_unit_price` solo en la respuesta.
    // Cocina NO recibe finales (ADR-10): su payload sale como hoy.
    if (ratesByProductId) {
      for (const item of order.order_items) {
        const rates =
          item.product_id != null
            ? (ratesByProductId.get(item.product_id) ?? [])
            : [];
        const finals = resolveOrderLineFinals(
          {
            unit_price: item.unit_price,
            quantity: item.quantity,
            weight: item.weight,
            price_unit_quantity: item.price_unit_quantity,
            // F-151 — el marcador de procedencia de ADR-08. Una línea
            // anterior a la normalización tiene `tax_amount_item` NULL y
            // guarda el precio PUBLICADO en `unit_price`; volver a aplicarle
            // una tasa exclusiva la mostraría inflada un 19%. El helper lo
            // detecta y devuelve el `unit_price` tal cual. El `include` de
            // arriba trae todos los escalares de `order_items`, así que el
            // campo ya viene: no hace falta ampliar ninguna proyección.
            tax_amount_item: item.tax_amount_item,
          },
          rates,
        );
        item.final_unit_price = finals.final_unit_price;
        item.final_total_price = finals.final_total_price;
        // C.8 (R-1, ADR-12 principle applied to este payload): campos
        // ADITIVOS con nombre explícito de magnitud para que un lector
        // NUEVO no tenga que conocer el alias histórico `final_*`.
        // `unit_price`/`total_price` no se tocan — un lector viejo sigue
        // viendo exactamente lo de siempre.
        item.unit_price_gross = finals.final_unit_price;
        item.line_total_gross = finals.final_total_price;
      }
      // Desglose leído de lo PERSISTIDO (aditivo): base, descuento de línea,
      // filas de `order_item_taxes` y total con impuesto. Los `final_*` de
      // arriba salen de las tasas vigentes del producto y con tasa incluida
      // devuelven la base; el detalle pinta este desglose.
      for (const item of order.order_items) {
        item.line_breakdown = buildOrderLineBreakdown(item);
      }
      order.totals_breakdown = buildOrderTotalsBreakdown(order);
      for (const item of order.order_items) {
        const label = promotionLabels?.get(item.id);
        if (label) item.promotion_label = label;
      }
    }

    // Mirrors `findBlockingSalesInvoiceForPaymentCancel`'s exact semantics
    // (`OrderFlowService`, order-flow.service.ts) — a `draft` sales invoice
    // was never transmitted, so it does not block a local payment cancel.
    // Scoped to `sales_invoice` ONLY (mirror of the payment-cancel guard); do
    // not widen this one.
    const { activeSalesInvoice, activeTitularInvoice, accountInvoiceRows, accountLabelById } =
      invoiceFacts;
    const hasIssuedSalesInvoice =
      !!activeSalesInvoice && activeSalesInvoice.status !== 'draft';

    // Release-854 follow-up paso 2 (ampliado — titular en cualquier
    // estado) — campo aditivo para el pre-chequeo del frontend. El
    // `invoices[0]` del include sigue siendo la última factura de
    // CUALQUIER tipo (lo necesita la tarjeta del detalle); este campo
    // responde otra pregunta: ¿hay un documento electrónico
    // (`sales_invoice`/`export_invoice`/`pos_equivalent_document`) vigente
    // que bloquee el cambio de titular? No es `activeSalesInvoice`: comparten
    // forma pero no filtro (`loadOrderInvoiceFacts` aplica cada uno por aparte).

    // División financiera: facturas y pagos por cuenta, en la misma llamada.
    const account_invoices = accountInvoiceRows.map((inv: any) => ({
      id: inv.id,
      invoice_number: inv.invoice_number ?? null,
      status: inv.status,
      dian_status: inv.dian_status ?? null,
      grand_total: String(inv.total_amount),
      financial_account_id: inv.financial_account_id,
      account_label: accountLabelById.get(inv.financial_account_id) ?? null,
      customer_name: inv.customer_name ?? null,
    }));

    // order-truth-and-invoice-tz plan — Step 2: additive `available_actions`
    // (order-level) + `items[].available_actions` (item-level). Both are
    // computed through the SAME util predicates
    // `OrderFlowService.getAvailableActions` calls (`order-action-policy
    // .util.ts`) — one source of truth for "what can this order/item do",
    // reachable from either GET endpoint without a second round-trip. Built
    // entirely from data this query already loaded (plus the `refunds`
    // include added above) — no extra queries.
    const refundInvoiceLocked =
      isPreDeliveryRefundState(order.state) && invoiceFacts.invoiceLocked;
    // Las acciones de la orden solo lo miran en los estados que admiten reembolso.
    const hasLiveAdvance =
      REFUNDABLE_ORDER_STATES.includes(order.state) && liveAdvanceIds.length > 0;
    const links = readOrderLinks(order.order_events);
    // QUI-1311 — solo los leen las dos salidas de una orden sin ítems activos.
    // QUI-1341 — una venta reemplazada por otra no se reactiva.
    const emptiedFacts = { continues_in: links.continues_in, ...emptiedReads };
    const seller_inactive = !sellerIsActive;
    const zeroTotalDraftOwned = !!zeroTotalDraftOwner;
    const available_actions = this.buildOrderAvailableActions(
      { ...order, ...emptiedFacts },
      hasIssuedSalesInvoice,
      hasLiveAdvance,
      refundInvoiceLocked,
      zeroTotalDraftOwned,
      kitchenReads.deliverDishes,
    );
    const orderHasSettledPayment = (order.payments ?? []).some((p: any) =>
      SETTLED_PAYMENT_STATES.has(p.state),
    );
    // La ventana de cobro no pide lo que la ruta condonó.
    const written_off_amount = (order.order_events ?? [])
      .filter((event) => event.event_type === 'balance_adjusted')
      .reduce((sum, event) => sum + Number(event.amount ?? 0), 0);
    // QUI-1440 — con saldo por pagar, lo entregado se cancela; si no, se reembolsa.
    const orderChargedInFull =
      orderHasSettledPayment &&
      ordinaryCharge(order as any, liveAdvanceIds, written_off_amount > 0).charged_in_full;
    // Same statuses `assertOrderNotInvoiceLocked` rejects on.
    const invoiceLocked = ['validated', 'sent', 'accepted', 'rejected'].includes(
      activeTitularInvoice?.status ?? '',
    );
    // Modo cocina: UNA lectura por orden (no por item). Solo gobierna la
    // elegibilidad de `deliver` (fisico: sin KDS, entregable desde pending).
    const { kitchenMode, kds_delivery_pending_item_ids, kitchenPaper } = kitchenReads;
    const orderItemsWithActions = (order.order_items ?? []).map((item: any) => ({
      ...item,
      available_actions: computeItemActions({
        order_state: order.state,
        item_type: item.item_type,
        product_type: item.products?.product_type,
        skip_kds: item.skip_kds,
        fulfillment_destination: item.fulfillment_destination ?? null,
        delivered_at: item.delivered_at,
        cancelled_at: item.cancelled_at,
        latestKitchenStatus: item.kitchen_ticket_items?.[0]?.status,
        orderHasSettledPayment,
        orderChargedInFull,
        // QUI-1210 S3.3 — with a partial payment the order detail still
        // cancels the line while what was paid fits in what remains.
        cancelLeavesOrderOverpaid:
          orderHasSettledPayment &&
          orderOverpaidAfterRemoving(
            order as any,
            Number(item.total_price ?? 0) + resolveOrderLineTaxTotal(item),
          ),
        creditSaleWithAbono: isCreditSaleWithAbono(order as any),
        lodging_folio: order.lodging_folio,
        kitchen_mode: kitchenMode,
        invoiceLocked,
      }),
    }));

    return {
      ...order,
      service_session,
      forced_transition,
      kds_delivery_pending_item_ids,
      ...kitchenPaper,
      payments: (order.payments ?? []).map((p: any) => ({
        ...p,
        financial_account_id: p.financial_account_id ?? null,
        financial_account_label:
          p.financial_account_id != null
            ? (accountLabelById.get(p.financial_account_id) ?? null)
            : null,
        receipt_uploaded_by: receiptUploaders.get(p.id) ?? null,
      })),
      account_invoices,
      ...links,
      ...(uncredited_invoices ? { uncredited_invoices } : {}),
      ...(seller_inactive ? { seller_inactive } : {}),
      order_events: undefined,
      order_items: orderItemsWithActions,
      cancellation_policy: getOrderCancellationPolicy({ ...order, ...emptiedFacts }),
      // QUI-1314 — mismo saldo por cobrar que la fila del listado: la fila
      // hidratada en vivo (`getOrderById`) no lo pierde.
      pending_balance: computeOrderPendingBalance(order),
      written_off_amount,
      // `fully_reversed`: la factura aceptada fue revertida por completo por
      // notas crédito aceptadas. La fila se conserva (el bloqueo de edición
      // de ítems/envío sigue activo); solo libera titular y re-facturación.
      active_sales_invoice: activeTitularInvoice
        ? {
            id: activeTitularInvoice.id,
            status: activeTitularInvoice.status,
            fully_reversed: invoiceFacts.titularFullyReversed,
          }
        : null,
      available_actions,
    };
  }

  /** Tasas vigentes de los productos de la orden: una lectura, no una por línea. */
  private async loadLineTaxRates(items: Array<{ product_id: number | null }>) {
    const productIds = [
      ...new Set(
        items
          .map((item) => item?.product_id)
          .filter((id): id is number => id != null),
      ),
    ];
    return groupRatesByProductId(
      productIds.length > 0
        ? ((await this.prisma.product_tax_assignments.findMany({
            where: { product_id: { in: productIds } },
            include: { tax_categories: { include: { tax_rates: true } } },
          })) as any)
        : [],
    );
  }

  /**
   * Etiqueta de la promo por línea (display-only, ADITIVO): `order_items` guarda
   * el descuento, no qué promoción lo produjo. Solo se etiquetan líneas con
   * descuento. Es cosmética: si el motor falla, el detalle sale sin etiquetas.
   */
  private async loadOrderPromotionLabels(order: {
    id: number;
    order_items: any[];
  }): Promise<Map<number, string>> {
    try {
      return await loadLinePromotionLabels(
        this.prisma as any,
        order.id,
        order.order_items.map((item: any) => ({
          id: item.id,
          product_id: item.product_id ?? null,
          discount_amount: item.discount_amount,
          unit_price: item.unit_price,
        })),
        (products) =>
          this.promotionEngine.findActiveAutoPromotionsForProducts(products),
      );
    } catch {
      return new Map();
    }
  }

  /**
   * QUI-1396 — las facturas vigentes de la orden en UNA lectura. Cada respuesta
   * sale de esas filas con su propio filtro:
   *  - `activeSalesInvoice`: solo `sales_invoice`, espejo exacto de
   *    `OrderFlowService.findBlockingSalesInvoiceForPaymentCancel`. NO ampliarlo
   *    a otros tipos: alimenta `available_actions` y la anulación de pagos.
   *  - `activeTitularInvoice`: el mismo criterio de `findActiveTitularInvoice`.
   *  - `invoiceLocked`: el mismo criterio de `isOrderInvoiceLocked`.
   *  - `accountInvoiceRows`: las facturas por cuenta de una división.
   * Los nombres de las cuentas solo se leen si la orden tiene pagos o facturas
   * de una cuenta dividida.
   */
  private async loadOrderInvoiceFacts(order: {
    id: number;
    payments?: Array<{ financial_account_id?: number | null }> | null;
  }) {
    const rows = await this.prisma.invoices.findMany({
      where: { order_id: order.id, status: { notIn: ['voided', 'cancelled'] } },
      select: {
        id: true,
        invoice_type: true,
        invoice_number: true,
        status: true,
        dian_status: true,
        total_amount: true,
        financial_account_id: true,
        customer_id: true,
        customer_name: true,
      },
      orderBy: { id: 'desc' },
    });
    const activeSalesInvoice =
      rows.find((row) => row.invoice_type === 'sales_invoice') ?? null;
    const activeTitularInvoice = rows.find(isTitularInvoice) ?? null;
    const accountInvoiceRows = rows
      .filter((row) => row.financial_account_id != null)
      .reverse();
    const hasAccounts =
      accountInvoiceRows.length > 0 ||
      (order.payments ?? []).some((p) => p.financial_account_id != null);
    const [accounts, titularFullyReversed] = await Promise.all([
      hasAccounts
        ? this.prisma.order_financial_accounts.findMany({
            where: { split: { source_order_id: order.id } },
            select: { id: true, label: true },
          })
        : [],
      activeTitularInvoice
        ? this.isTitularInvoiceFullyReversed(activeTitularInvoice)
        : false,
    ]);
    return {
      activeSalesInvoice,
      activeTitularInvoice,
      titularFullyReversed,
      invoiceLocked: rows.some(isLockingInvoice),
      accountInvoiceRows,
      accountLabelById: new Map<number, string>(
        accounts.map((a) => [a.id, a.label]),
      ),
    };
  }

  /** QUI-1311 — lo que solo leen las dos salidas de una orden sin ítems activos. */
  private async loadEmptiedOrderFacts(order: {
    id: number;
    store_id: number;
    payment_form?: string | null;
  }) {
    const [reopenInvoiceBlock, undeliveredDispatchNote, openServiceSession, replacementInvoiceBlock] =
      await Promise.all([
        findReopenInvoiceBlock(this.prisma, order.id),
        hasUndeliveredDispatchNote(this.prisma, order.id),
        hasOpenServiceSession(this.prisma, order.id),
        order.payment_form === '2' ? findReplacementInvoiceBlock(this.prisma, order) : undefined,
      ]);
    return {
      reopenInvoiceBlock,
      undeliveredDispatchNote,
      openServiceSession,
      ...(order.payment_form === '2' ? { replacementInvoiceBlock } : {}),
    };
  }

  /** `true` también cuando la pregunta no aplica (no es un crédito por reemplazar). */
  private async isReplaceableSellerActive(order: any): Promise<boolean> {
    if (order.seller == null || order.payment_form !== '2' || !isEmptiedOrder(order)) {
      return true;
    }
    return !!(await activeSellerOrNull(this.prisma, order.store_id, order.seller.user_id));
  }

  /**
   * Modo de cocina y líneas con entrega por KDS aún sin enviar, con UNA lectura
   * de los ajustes de la tienda.
   *
   * QUI-1278 — esas líneas (pedido en línea o programado sin platos) habilitan
   * «Enviar a cocina». Con «No», vacío. Es informativo: si falla, el detalle se
   * muestra igual.
   */
  private async loadOrderKitchenReads(order: { id: number; store_id: number }) {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id: order.store_id },
      select: { settings: true },
    });
    const settings: unknown = row?.settings ?? null;
    const kds_delivery_pending_item_ids = await loadPendingKdsDeliveryLines(
      this.prisma,
      order.store_id,
      order.id,
      { allowScheduled: true, settings },
    )
      .then((pending) => pending?.lines.map((line) => line.id) ?? [])
      .catch((err: Error): number[] => {
        this.logger.warn(`QUI-1278: pending KDS delivery lines of order #${order.id}: ${err.message}`);
        return [];
      });
    const restaurant = (settings as { restaurant?: { kitchen_mode?: unknown } } | null)?.restaurant;
    const kitchenPaper = await loadKitchenPaperView(
      this.prisma,
      order.store_id,
      order.id,
      settings,
    );
    return {
      kitchenPaper,
      kitchenMode: normalizeKitchenMode(restaurant?.kitchen_mode),
      deliverDishes: resolveDeliverDishesPolicy(settings),
      kds_delivery_pending_item_ids,
    };
  }

  /**
   * QUI-578 — última transición del carril forzado (`forceOrderState`), tipada
   * para que el detalle no interprete `internal_notes`. Suma el nombre de quien
   * la hizo; si el usuario ya no existe, `user_name` queda en null.
   *
   * `users` no tiene scope y `user_id` sale de `internal_notes` (texto que el
   * cliente puede escribir), así que la búsqueda se limita a la organización
   * del contexto: un id de otra organización devuelve `user_name: null` y no
   * filtra nombres entre tenants.
   */
  private async loadForcedTransition(orderId: number, internalNotes: string | null) {
    const resolved = await this.resolveForcedTransition(orderId, internalNotes);
    if (!resolved) return null;
    const { actor_label, ...trace } = resolved;
    // Forzado leído del historial inmutable: el nombre congelado en el evento
    // manda (renombrar o borrar el usuario después no lo cambia).
    if (actor_label) return { ...trace, user_name: actor_label };
    const organizationId = RequestContextService.getContext()?.organization_id;
    const user =
      trace.user_id && organizationId
        ? await this.prisma.users.findFirst({
            where: { id: trace.user_id, organization_id: organizationId },
            select: { first_name: true, last_name: true },
          })
        : null;
    const user_name = user
      ? [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || null
      : null;
    return { ...trace, user_name };
  }
  /**
   * Historial de auditoría inmutable — la insignia lee el último
   * `state_forced` con `forced: true` de `order_events` (append-only), así que
   * editar `internal_notes` o hacer otro cambio manual legal ya no la borra.
   * Las órdenes forzadas antes de este cambio no tienen ese evento: para ellas
   * se usa la traza que ya existía en `internal_notes` (dato real, no
   * inventado).
   */
  private async resolveForcedTransition(
    orderId: number,
    internalNotes: string | null,
  ): Promise<(OrderForcedTransition & { actor_label?: string | null }) | null> {
    const event = await this.orderHistoryService?.findLatestForced(orderId);
    if (event) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const reason = typeof payload.reason === 'string' && payload.reason.trim()
        ? payload.reason
        : null;
      return {
        from: event.from_state ?? '',
        to: event.to_state ?? '',
        forced: true,
        reason,
        user_id: event.actor_user_id ?? null,
        at: event.created_at ? new Date(event.created_at).toISOString() : null,
        actor_label: event.actor_label ?? null,
      };
    }
    return getOrderForcedTransition(internalNotes);
  }


  /**
   * Resumen de la atención de estación de servicio dueña de una orden SVC, el
   * equivalente a la tarjeta de mesa: estación, servicio, lo atendido, estado,
   * técnico y horas de ingreso/cierre.
   */
  private async loadServiceSessionSummary(storeId: number, sessionId: number) {
    const session = await this.prisma.service_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      select: { id: true, status: true, opened_at: true, closed_at: true, station_id: true, product_id: true },
    });
    if (!session) return null;
    const [station, product, subject, allocation, intake, order] = await Promise.all([
      this.prisma.service_stations.findFirst({ where: { id: session.station_id, store_id: storeId }, select: { id: true, name: true, station_type: true } }),
      // QUI-1167: a session without a service has no product.
      session.product_id ? this.prisma.products.findFirst({ where: { id: session.product_id, store_id: storeId }, select: { id: true, name: true } }) : null,
      this.prisma.service_subjects.findFirst({ where: { store_id: storeId, session_id: sessionId }, select: { label: true, subject_type: true, metadata: true } }),
      this.prisma.service_allocations.findFirst({
        where: { store_id: storeId, session_id: sessionId },
        orderBy: { id: 'desc' },
        select: { provider_id: true },
      }),
      loadSessionIntakeAnswers(this.prisma, storeId, sessionId, { hideSensitive: false }),
      this.prisma.orders.findFirst({ where: { store_id: storeId, service_session_id: sessionId }, select: { users: { select: { first_name: true, last_name: true } } } }),
    ]);
    const walkInName = String((subject?.metadata as Record<string, unknown> | null)?.['customer_name'] ?? '').trim();
    const customerName = [order?.users?.first_name, order?.users?.last_name].filter(Boolean).join(' ') || walkInName || null;
    const provider = allocation?.provider_id
      ? await this.prisma.service_providers.findFirst({ where: { id: allocation.provider_id, store_id: storeId }, select: { display_name: true } })
      : null;
    return {
      id: session.id,
      status: session.status,
      opened_at: session.opened_at,
      closed_at: session.closed_at,
      station: station ? { id: station.id, name: station.name, station_type: station.station_type } : null,
      service_name: product?.name ?? null,
      subject_label: subject?.label ?? null,
      provider_name: provider?.display_name ?? null,
      customer_name: customerName,
      intake,
    };
  }

  /**
   * T1 agent reads: narrow projections owned by this service so Vexi tools
   * never touch Prisma directly. Tenant scope comes from the injected
   * `StorePrismaService` plus the explicit `store_id` anchor below (same
   * defense-in-depth as `findOne`).
   */

  private agentStoreAnchor() {
    const context = RequestContextService.getContext();
    return context?.store_id ? { store_id: context.store_id } : {};
  }

  /**
   * `find_order` numeric rescue: "la orden 412" is the internal id, which
   * `findAll({search})` never matches (it only looks at `order_number` and
   * customer data). Lightweight projection for `compactOrder`, null when
   * missing — never throws, unlike `findOne`.
   */
  async findOrderByIdForAgent(orderId: number): Promise<any | null> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, ...this.agentStoreAnchor() },
      include: {
        users: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
        order_items: { select: { id: true } },
        // QUI-1371 — `remaining_balance` solo no es el saldo (`orderBalanceDue`).
        payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    });
    return order && { ...order, balance_due: orderBalanceDue(order) };
  }

  /** `get_dispatch_status` header projection (lines + fulfillment flag). */
  async findDispatchStatusForAgent(orderId: number) {
    return this.prisma.orders.findFirst({
      where: { id: orderId, ...this.agentStoreAnchor() },
      select: {
        id: true,
        order_number: true,
        state: true,
        delivery_type: true,
        dispatch_fulfillment: true,
        created_at: true,
        order_items: {
          select: { id: true, product_name: true, quantity: true },
        },
      },
    }) as Promise<any | null>;
  }

  /**
   * QUI-650 — `PUT /items` y `PUT /editor` reemplazan todas las líneas
   * (deleteMany + create). Si alguna ya tiene comanda de cocina, movimientos
   * de inventario, reembolsos o líneas financieras, el borrado chocaría con
   * FKs Restrict (P2003) o perdería historial: se rechaza con 409 tipado.
   */
  private async assertOrderLinesNotLockedInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<void> {
    const locked = await tx.order_items.findFirst({
      where: {
        order_id: orderId,
        OR: [
          { kitchen_ticket_items: { some: {} } },
          { inventory_transactions: { some: {} } },
          { refund_items: { some: {} } },
          { financial_lines: { some: {} } },
        ],
      },
      select: { id: true },
    });
    if (locked) {
      throw new VendixHttpException(ErrorCodes.ORD_EDIT_LINES_LOCKED_001);
    }
  }

  /**
   * `order_items.deleteMany` con red de seguridad: P2003 -> ORD_EDIT_LINES_LOCKED_001.
   *
   * PR #1003: la FK `order_item_options -> order_items` es RESTRICT (sin
   * cascada). Las adiciones de ESTA orden se borran primero, en la misma tx;
   * las líneas que vuelven sin cambios las recrean anidadas
   * (`toKeptOrderItemOptionsCreate`).
   *
   * QUI-1501: las líneas canceladas no se tocan; conservan motivo y fecha.
   */
  private async deleteOrderItemsMappingLockInTx(
    tx: Prisma.TransactionClient,
    orderId: number,
  ): Promise<void> {
    try {
      await tx.order_item_options.deleteMany({
        where: { order_item: { order_id: orderId, cancelled_at: null } },
      });
      await tx.order_items.deleteMany({
        where: { order_id: orderId, cancelled_at: null },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new VendixHttpException(ErrorCodes.ORD_EDIT_LINES_LOCKED_001);
      }
      throw error;
    }
  }

  /**
   * order-truth-and-invoice-tz plan — Step 2. Mirrors
   * `OrderFlowService.getAvailableActions`'s per-state orchestration
   * action-for-action (same codes, same `label_key`s, same util predicates)
   * so `findOne`'s response can render the same buttons without a second
   * call to `GET .../flow/available-actions`. Deliberately duplicates only
   * the "which code applies in which state" wiring — never the rule logic
   * itself, which stays in `order-action-policy.util.ts`'s predicates.
   *
   * Two small, intentional differences from `OrderFlowService
   * .getAvailableActions`, both required to stay a pure/non-requerying
   * helper over data `findOne` already loaded:
   *  - `processing`'s method-type branch reads `order.shipping_method?.type`
   *    (already `include`d by `findOne`) instead of the sibling method's own
   *    `shipping_methods.findFirst` query.
   *  - `hasIssuedSalesInvoice` is the caller's already-computed
   *    `activeSalesInvoice` (unconditional in `findOne`), not the lazy,
   *    conditional `findBlockingSalesInvoiceForPaymentCancel` lookup — same
   *    semantics (`status !== 'draft'`), just no separate branch to decide
   *    whether to bother resolving it.
   */
  private buildOrderAvailableActions(
    order: any,
    hasIssuedSalesInvoice: boolean,
    hasLiveAdvance = false,
    invoiceLocked = false,
    /** QUI-1307 — a table, attention or hotel folio owns this $0 draft. */
    zeroTotalDraftOwned = false,
    deliverDishes: DeliverDishesPolicy = 'off',
  ): Array<{ code: string; label_key: string; enabled: boolean; reason?: string }> {
    const actions: Array<{
      code: string;
      label_key: string;
      enabled: boolean;
      reason?: string;
    }> = [];

    const state = order.state as string;
    const deliveryType = order.delivery_type as string | null | undefined;
    const hasMethod = !!order.shipping_method_id;
    const isDirectDelivery = deliveryType === 'direct_delivery';
    const isPickupDelivery = (deliveryType || 'direct_delivery') === 'pickup';
    const requiresDispatch = deliveryType === 'home_delivery';
    const shippingMethodType = order.shipping_method?.type ?? null;

    const isKitchenOrder = (order.order_items ?? []).some(
      (item: any) => (item.kitchen_ticket_items ?? []).length > 0,
    );
    // Misma compuerta que la entrega/despacho reales (`OrderFlowService`):
    // por línea no cancelada manda la ÚLTIMA fila KDS (una cancelada también
    // bloquea) y una línea `prepared` sin ticket cuenta solo en restaurantes.
    const hasPendingKitchen = hasKitchenLinesAwaitingHandoff(
      (order.order_items ?? []) as any[],
      { isRestaurant: storeIsRestaurant(order.stores?.industries) },
    );
    // «Despachar» puede entregar platos por su cuenta.
    const hasKitchenBlockingDispatch =
      kitchenDispatchBlocker((order.order_items ?? []) as any[], {
        isRestaurant: storeIsRestaurant(order.stores?.industries),
        deliverDishes,
      }) !== null;
    const offersDispatchFlow = requiresDispatch || isKitchenOrder;

    const snapshot: OrderActionSnapshot & {
      hasKitchenBlockingDispatch?: boolean;
      delivery_type?: string | null;
      shipping_method_id?: number | null;
      payment_form?: string | null;
      isKitchenOrder?: boolean;
      hasOrderItems?: boolean;
      remaining_balance?: Prisma.Decimal | number | string | null;
    } = {
      ...order,
      refunds: order.refunds ?? [],
      hasPendingKitchen,
      hasKitchenBlockingDispatch,
      isKitchenOrder,
      hasOrderItems: (order.order_items ?? []).length > 0,
      hasIssuedSalesInvoice,
      hasLiveDepositAdvance: hasLiveAdvance,
      invoiceLocked,
    };
    const roleCtx = { roles: RequestContextService.getRoles() };
    // QUI-1311 — espejo de `OrderFlowService.getAvailableActions`.
    pushEmptiedOrderExits(actions, snapshot, roleCtx);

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
      // QUI-1307 — espejo de `OrderFlowService.getAvailableActions`: orden de
      // $0 (cupón del 100 %) → «Finalizar Orden» sin cobro.
      if (isZeroTotalFinishCandidate(snapshot) && !zeroTotalDraftOwned) {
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
        // Fase 2 paso 6 — espejo de `getAvailableActions`: pago manual
        // pendiente o saldo parcial → el personal REGISTRA por `flow/pay`.
        actions.push({ code: 'pay', label_key: 'ORD_ACTION_PAY', ...canPay(snapshot) });
      } else {
        actions.push({
          code: 'confirm_payment',
          label_key: 'ORD_ACTION_CONFIRM_PAYMENT',
          enabled: true,
        });
      }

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

      // Keep the detail projection in lockstep with OrderFlowService:
      // only one fulfillment action applies to this delivery type.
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
        if (shippingMethodType === 'pickup') {
          actions.push({
            code: 'ready_for_pickup',
            label_key: 'ORD_ACTION_READY_FOR_PICKUP',
            enabled: true,
          });
        } else {
          actions.push({
            code: 'ship_with_tracking',
            label_key: 'ORD_ACTION_SHIP_WITH_TRACKING',
            enabled: true,
          });
        }
      }

      if (offersDispatchFlow) {
        // Same gate as OrderFlowService: only home delivery dispatches.
        // A counter/pickup kitchen order never generates a remisión, so the
        // button would always render disabled.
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
        // cbebc40db8f) — see `canCollectViaShip`'s doc comment in
        // `order-action-policy.util.ts`. Same `!offersDispatchFlow` presence
        // gate as the dispatch trio above, mirroring `getAvailableActions`.
        actions.push({
          code: 'collect_payment',
          label_key: 'ORD_ACTION_COLLECT_PAYMENT',
          ...canCollectViaShip(snapshot),
        });
      }

      if (!requiresDispatch) {
        actions.push({
          code: 'confirm_delivery',
          label_key: 'ORD_ACTION_CONFIRM_DELIVERY',
          ...canConfirmDelivery(snapshot),
        });
      }

      // Parity fix (order-actions-parity spec): mirrors the SAME fix in
      // `OrderFlowService.getAvailableActions` — the web has always shown
      // `cancel-payment` in `processing` (gated only by `isPrivilegedUser()`)
      // and objective 12 explicitly lists `processing` among the
      // `cancel_payment`-eligible states.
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

    // QUI-1210 S4.2 — also before delivery (`canRefund` asks for a fully paid order there).
    if (REFUNDABLE_ORDER_STATES.includes(state)) {
      actions.push({ code: 'refund', label_key: 'ORD_ACTION_REFUND', ...canRefund(snapshot) });
    }

    const isPayEligibleFulfilledState =
      state === 'shipped' || state === 'delivered' || state === 'finished';
    if (isPayEligibleFulfilledState) {
      const hasSettled = (order.payments ?? []).some((p: any) =>
        SETTLED_PAYMENT_STATES.has(p.state),
      );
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
        actions.push({
          code: 'credit_payment',
          label_key: 'ORD_ACTION_CREDIT_PAYMENT',
          ...canCreditPayment(snapshot),
        });
      }

      if (hasSettled) {
        actions.push({
          code: 'cancel_payment',
          label_key: 'ORD_ACTION_CANCEL_PAYMENT',
          ...canCancelPaymentAsRole(snapshot, roleCtx),
        });
      }
    }

    actions.push({
      code: 'fast_track',
      label_key: 'ORD_ACTION_FAST_TRACK',
      ...canFastTrack(snapshot),
    });

    return actions;
  }

  /**
   * Réplica de `ProductsService.isKitchenRole` (ADR-10): el rol cocina NUNCA
   * recibe precios. Cuando es cocina, el detalle sale byte-por-byte como hoy
   * (sin `final_*`).
   */
  private isKitchenRole(): boolean {
    return RequestContextService.getRoles().includes('kitchen');
  }

  /**
   * Signs S3 image URLs for all products in order items.
   * Mutates the order object in-place for performance.
   */
  private async signOrderItemImages(order: any): Promise<void> {
    if (!order.order_items?.length) return;

    await Promise.all(
      order.order_items.map(async (item: any) => {
        if (item.products?.product_images?.length) {
          const mainImage = item.products.product_images[0];
          mainImage.image_url = await this.s3Service.signUrl(
            mainImage.image_url,
          );
          item.products.image_url = mainImage.image_url;
        }
        if (item.variant_image_url) {
          item.variant_image_url = await this.s3Service.signUrl(
            item.variant_image_url,
          );
        }
      }),
    );
  }

  async getPaymentReceiptUrl(
    orderId: number,
    paymentId: number,
  ): Promise<{
    url: string;
    download_url: string;
    expires_at: string;
    content_type: string | null;
    uploaded_at: string | null;
    uploaded_by: string | null;
  }> {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId, order_id: orderId },
      select: {
        id: true,
        order_id: true,
        receipt_s3_key: true,
        receipt_uploaded_at: true,
      },
    });

    if (!payment) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }

    if (!payment.receipt_s3_key) {
      throw new VendixHttpException(ErrorCodes.PAY_RECEIPT_NOT_FOUND_001);
    }

    const storeId = RequestContextService.getStoreId();
    const uploaders = storeId
      ? await loadReceiptUploaders(this.prisma, storeId, [payment])
      : new Map<number, string>();

    const TTL_SECONDS = 300;
    // QUI-1197: `download_url` firma con `Content-Disposition: attachment`
    // para que «Descargar» guarde el archivo en vez de abrirlo.
    const extension = /\.([a-z0-9]+)$/i.exec(payment.receipt_s3_key)?.[1] ?? 'pdf';
    const [url, download_url, head] = await Promise.all([
      this.s3Service.getPresignedUrl(payment.receipt_s3_key, TTL_SECONDS),
      this.s3Service.getPresignedUrl(payment.receipt_s3_key, TTL_SECONDS, {
        downloadName: `comprobante-pago-${payment.id}.${extension.toLowerCase()}`,
      }),
      this.s3Service.headObject(payment.receipt_s3_key),
    ]);
    const expires_at = new Date(
      Date.now() + TTL_SECONDS * 1000,
    ).toISOString();

    // El frontend usa `content_type` para decidir si previsualiza como imagen
    // (`<img>`) o incrusta como PDF (`<iframe>`/`<embed>`). Se obtiene del HEAD
    // del objeto S3 — no se persiste en BD para no añadir migración. Si el HEAD
    // falla (objeto borrado, red) devolvemos `null` y el frontend cae al PDF.
    return {
      url,
      download_url,
      expires_at,
      content_type: head?.contentType ?? null,
      uploaded_at: payment.receipt_uploaded_at?.toISOString() ?? null,
      uploaded_by: uploaders.get(payment.id) ?? null,
    };
  }

  async update(id: number, updateOrderDto: UpdateOrderDto) {
    const order = await this.findOne(id);
    if (order.service_session_id) {
      const clientOwnedTotals = ['items', 'subtotal', 'total_amount', 'tax_amount', 'discount_amount'];
      const suppliedTotals = clientOwnedTotals.filter((key) =>
        Object.prototype.hasOwnProperty.call(updateOrderDto, key),
      );
      if (suppliedTotals.length > 0) {
        throw new BadRequestException(
          'Las líneas, precios, impuestos y descuentos de una orden de servicio deben editarse por el flujo autorizado de cotización.',
        );
      }
      if (
        Object.prototype.hasOwnProperty.call(updateOrderDto, 'currency') &&
        updateOrderDto.currency !== order.currency
      ) {
        throw new BadRequestException(
          'La moneda de una orden de servicio no puede cambiarse desde la edición general.',
        );
      }
    }
    const economicFields = ['items', 'subtotal', 'total_amount', 'tax_amount', 'discount_amount', 'shipping_cost', 'customer_id', 'customer_alias', 'currency'];
    if (economicFields.some((key) => Object.prototype.hasOwnProperty.call(updateOrderDto, key))) assertNoActiveFinancialSplit(order);
    if (updateOrderDto.discount_amount !== undefined) {
      await this.assertApiDiscountNotGoverned(
        roundMoney(Number(updateOrderDto.discount_amount ?? 0)),
        Number(order.discount_amount ?? 0),
        'edit',
      );
    }

    // Contrato PATCH titular (regla vigente): el cambio de titular
    // (customer_id/customer_alias) se permite en CUALQUIER estado de la
    // orden — incluidos shipped/delivered/finished/cancelled/refunded. El
    // único bloqueo por estado del documento vive en la guarda de factura de
    // abajo (`ORD_TITULAR_INVOICED_001`), que corre exclusivamente cuando el
    // DTO trae `customer_id` (ver `titularCustomerChanged`). Un cambio de
    // SOLO `customer_alias` (etiqueta de display, no viaja al
    // `titular_snapshot` de la factura) nunca se bloquea.
    // Titular del store: un customer_id de otra tienda se rechaza con 403
    // antes de tocar la fila, igual que el editor.
    if (
      updateOrderDto.customer_id != null &&
      updateOrderDto.customer_id !== order.customer_id
    ) {
      const titularStoreId =
        RequestContextService.getContext()?.store_id ?? order.store_id;
      const titularMembership = await this.prisma.store_users.findFirst({
        where: { store_id: titularStoreId, user_id: updateOrderDto.customer_id },
        select: { id: true },
      });
      if (!titularMembership) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_CUSTOMER_STORE_MISMATCH_001,
        );
      }
    }
    // Paso 5 (B1) — el envío congela su impuesto en la copia
    // `shipping_tax_*`: cambiarlo en una orden que ya salió (shipped /
    // delivered / finished) descuadraría la factura, igual que en
    // `assignShipping`. Solo el CAMBIO se bloquea: reenviar el mismo
    // costo/método/tarifa es no-op y pasa. `hasOwn` distingue "el DTO
    // trae null explícito" (cambio) de "el DTO no dice nada" (persistido).
    const hasShippingKey = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(updateOrderDto, key);
    const persistedShippingCost = Number(order.shipping_cost ?? 0);
    const nextShippingCost = hasShippingKey('shipping_cost')
      ? Number(updateOrderDto.shipping_cost ?? 0)
      : persistedShippingCost;
    const nextShippingMethodId = hasShippingKey('shipping_method_id')
      ? (updateOrderDto.shipping_method_id ?? null)
      : (order.shipping_method_id ?? null);
    const nextShippingRateId = hasShippingKey('shipping_rate_id')
      ? (updateOrderDto.shipping_rate_id ?? null)
      : (order.shipping_rate_id ?? null);
    const shippingChanged =
      differsByAtLeastCents(nextShippingCost, persistedShippingCost, 1) ||
      nextShippingMethodId !== (order.shipping_method_id ?? null) ||
      nextShippingRateId !== (order.shipping_rate_id ?? null);
    if (
      shippingChanged &&
      ['shipped', 'delivered', 'finished'].includes(order.state)
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_LOCKED_001);
    }
    // Orden facturada: los campos económicos se congelan (el titular conserva
    // su propia guarda `ORD_TITULAR_INVOICED_001`, más abajo).
    const invoiceLockedKeys = [
      'items',
      'subtotal',
      'total_amount',
      'tax_amount',
      'discount_amount',
      'currency',
    ];
    // Reasignar método/tarifa SIN cambiar el costo no mueve el monto
    // facturado: sólo el costo de envío entra en el bloqueo.
    if (
      differsByAtLeastCents(nextShippingCost, persistedShippingCost, 1) ||
      invoiceLockedKeys.some((key) => hasShippingKey(key))
    ) {
      await this.assertOrderNotInvoiceLocked(id);
    }
    // Regla vigente — titular vs factura electrónica. El titular es
    // inmutable SOLO cuando la orden tiene un documento electrónico
    // TRANSMITIDO y vigente (`sales_invoice` / `export_invoice` /
    // `pos_equivalent_document` en `sent`/`accepted`): 409
    // ORD_TITULAR_INVOICED_001, "ya tiene factura electrónica emitida".
    //
    // `validated`/`rejected` NO están transmitidos a la DIAN, pero
    // `InvoicingService.update()` (apps/backend/src/domains/store/invoicing/
    // invoicing.service.ts ~3996) solo acepta cambiar `customer_id` cuando
    // `invoice.status === 'draft'` — para cualquier otro estado lanza
    // `INVOICING_STATUS_002` si el titular difiere. No se modifica ese
    // servicio (otro agente trabaja en `invoicing/`), así que
    // `validated`/`rejected` también bloquean con el MISMO código
    // (`ORD_TITULAR_INVOICED_001`) pero un mensaje distinto ("factura en
    // proceso") en vez de intentar una propagación que el propio
    // `InvoicingService` rechazaría.
    //
    // `draft` sí propaga (sin cambios): se guarda para propagarle el
    // titular justo antes del write de la orden; si la propagación falla,
    // la orden no se toca. `voided`/`cancelled` no aparecen aquí — el
    // filtro `status: { notIn: ['voided', 'cancelled'] } ya los excluye, así
    // que no bloquean ni se propagan (documento anulado, irrelevante para
    // el titular).
    //
    // Solo cubre `customer_id` (el `customer_alias` es etiqueta de display
    // y no viaja al `titular_snapshot` de la factura). El filtro espeja
    // `assertNotAlreadyInvoiced` de `InvoicingService`, ampliado a los tres
    // tipos de documento con CUFE/CUDE electrónico.
    const titularCustomerChanged =
      Object.prototype.hasOwnProperty.call(updateOrderDto, 'customer_id') &&
      updateOrderDto.customer_id !== order.customer_id;
    let draftInvoiceToPropagate: {
      id: number;
      status: string;
      customer_id: number | null;
    } | null = null;
    if (titularCustomerChanged) {
      // Cartera abierta de la orden: la CxC guarda su propio customer_id y
      // quedaría a nombre del titular anterior.
      const openReceivable = await this.prisma.accounts_receivable.findFirst({
        where: {
          source_type: { in: ['credit_sale', 'order'] },
          source_id: id,
          balance: { gt: 0 },
          status: { notIn: ['paid', 'cancelled', 'written_off'] },
        },
        select: { id: true },
      });
      if (openReceivable) {
        throw new VendixHttpException(
          ErrorCodes.ORD_TITULAR_OPEN_RECEIVABLE_001,
          undefined,
          { accounts_receivable_id: openReceivable.id },
        );
      }
      const foundTitularInvoice = await this.findActiveTitularInvoice(id);
      // S4: factura aceptada revertida por completo con NC aceptadas ya no
      // bloquea (una NC parcial o aún no aceptada sí). Si la más reciente
      // fuera otra factura viva, `findActiveTitularInvoice` ya la devuelve.
      const titularInvoice =
        foundTitularInvoice &&
        (await this.isTitularInvoiceFullyReversed(foundTitularInvoice))
          ? null
          : foundTitularInvoice;
      if (titularInvoice && titularInvoice.status !== 'draft') {
        const isTransmitted =
          titularInvoice.status === 'sent' ||
          titularInvoice.status === 'accepted';
        throw new VendixHttpException(
          ErrorCodes.ORD_TITULAR_INVOICED_001,
          isTransmitted
            ? undefined
            : `La factura #${titularInvoice.id} de esta orden está en proceso (${titularInvoice.status}, aún no transmitida a la DIAN); espera a que se resuelva o anúlala antes de cambiar el titular.`,
          {
            invoice_id: titularInvoice.id,
            invoice_status: titularInvoice.status,
          },
        );
      }
      draftInvoiceToPropagate = titularInvoice;
    }

    /**
     * QUI-557 — NINGÚN estado puede escribirse en crudo sobre `orders.state`.
     *
     * `UpdateOrderDto extends PartialType(CreateOrderDto)`, y `CreateOrderDto`
     * declara `state`, así que `PartialType` lo reexpone y el `whitelist` del
     * ValidationPipe no puede filtrarlo — el propio JSDoc del DTO dice que las
     * transiciones van por `OrderFlowService`, pero la clase base derrota esa
     * regla. Un `PATCH /store/orders/:id {"state":"cancelled"}` marcaba la
     * orden cancelada sin liberar sus `stock_reservations`, y esas reservas
     * huérfanas siguen restando de `quantity_available`: el siguiente intento
     * de remisión reporta "sin stock" con las existencias intactas. Con
     * `{"state":"shipped"}` el daño era el simétrico: nunca se emitía
     * `order.shipped`, así que el OrderAutoFulfillmentListener jamás consumía
     * la reserva original de una orden de alcance ORGANIZATION y las unidades
     * quedaban apartadas para siempre pese a haber salido físicamente.
     *
     * No se rechaza el campo con 400 porque hay cuatro acciones de UI vivas
     * que pegan a este endpoint (cancelar desde la lista, marcar enviado,
     * marcar entregado y la transición manual de "listo para recoger");
     * devolver 400 trasladaría el problema a la UI en vez de resolverlo.
     *
     * Se delega TODO cambio de estado en `forceOrderState`, el carril forzado
     * del seam: mantiene la capacidad de saltarse la máquina de estados —que es
     * la razón de existir de estos botones, p. ej. marcar enviada una orden de
     * retiro en tienda sin `shipping_method_id`— pero ejecuta la cadena de
     * efectos completa (liberar o consumir reservas, emitir eventos) y deja la
     * forzada auditada en `internal_notes._flow_metadata.forced_transition`.
     */
    const targetState = updateOrderDto.state;
    // QUI-1361 — antes de escribir nada: el resto del PATCH tampoco se guarda.
    if (targetState && targetState !== order.state) assertNotCancelledCreditSale(order);

    // El motivo no es columna de orders. En esta arista NO se puede usar el
    // motivo sintético histórico del PATCH: debe venir del operador.
    const userReason = updateOrderDto.reason?.trim();
    delete updateOrderDto.reason;
    if (order.state === 'delivered' && targetState === 'processing' && !userReason) {
      throw new VendixHttpException(
        ErrorCodes.ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001,
      );
    }

    // Se quita siempre, incluso cuando coincide con el estado actual: el
    // `prisma.orders.update` de abajo no debe recibir `state` bajo ninguna
    // circunstancia, o el seam deja de ser el único escritor.
    delete updateOrderDto.state;

    const mustForceState = !!targetState && targetState !== order.state;
    if (Object.keys(updateOrderDto).length === 0) {
      if (mustForceState) {
        const forced = await this.orderFlowService.forceOrderState(id, targetState!, {
          reason: userReason || 'Transición manual desde la gestión de órdenes',
        });
        return this.withTransitionWarnings(await this.findOne(id), forced);
      }
      return this.findOne(id);
    }

    // Derive delivery_type from shipping method if not explicitly provided
    if (updateOrderDto.shipping_method_id && !updateOrderDto.delivery_type) {
      const method = await this.prisma.shipping_methods.findUnique({
        where: { id: updateOrderDto.shipping_method_id },
        select: { type: true },
      });
      if (!method) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_001);
      }
      updateOrderDto.delivery_type =
        method.type === 'pickup'
          ? order_delivery_type_enum.pickup
          : order_delivery_type_enum.home_delivery;
    }

    // Paso 5 (B1) — copia coherente con el costo nuevo: si es el costo
    // de la tarifa efectiva (DTO o persistida) se re-deriva el snapshot;
    // si es manual, copia vacía. Sin cambio de envío no se toca la copia.
    if (shippingChanged) {
      const shippingStoreId =
        RequestContextService.getContext()?.store_id ?? order.store_id;
      const shippingRate =
        nextShippingRateId != null
          ? await this.prisma.shipping_rates.findFirst({
              where: { id: nextShippingRateId, is_active: true },
            })
          : null;
      const rateCost = await this.resolveExpectedRateCost(
        shippingRate,
        id,
        shippingStoreId,
      );
      const taxChange = await this.resolveShippingTaxChange({
        shippingUnchanged: false,
        rateId: nextShippingRateId,
        rateCost,
        shippingCost: nextShippingCost,
        storeId: shippingStoreId,
      });
      if (taxChange) Object.assign(updateOrderDto, taxChange);
    }

    // Recalculate grand_total if shipping_cost changes.
    //
    // F-086 punto (b) — la fórmula vive en `computeOrderGrandTotal`:
    // incluye la propina (persistida; `UpdateOrderDto` no declara
    // `tip_amount` hoy, así que el término sale SIEMPRE de la orden y el
    // `??` solo deja el cálculo listo para cuando el DTO la exponga) y el
    // clamp `Math.max(0, …)` de la invariante I-6.
    if (updateOrderDto.shipping_cost !== undefined) {
      (updateOrderDto as any).grand_total = this.computeOrderGrandTotal({
        subtotal: Number(order.subtotal_amount),
        tax: Number(order.tax_amount),
        discount: Number(order.discount_amount),
        shipping: Number(updateOrderDto.shipping_cost),
        tip: (updateOrderDto as any).tip_amount ?? order.tip_amount ?? 0,
      });
    }
    // Release-853 paso 10 — propagación al borrador. Va AQUÍ (después de
    // todas las validaciones que pueden lanzar, justo antes del write de la
    // orden): si falla, la orden queda intacta; y nada entre ambas
    // escrituras puede lanzar salvo un fallo de BD. `InvoicingService.update`
    // reconstruye el `titular_snapshot` desde la ficha del nuevo cliente.
    //
    // Release-854 follow-up paso 1 — compensación: se captura el
    // `customer_id` previo del borrador antes de propagar. Si el write de
    // la orden falla después, el `catch` de abajo lo restaura y relanza el
    // error original. El `?? order.customer_id` cubre el borrador sin
    // titular cargado: restaurar el titular vigente de la orden deja a
    // ambas filas consistentes, que es la invariante que importa.
    let propagatedDraft: { id: number; previousCustomerId: number } | null =
      null;
    if (draftInvoiceToPropagate) {
      if (!this.invoicingService) {
        throw new VendixHttpException(
          ErrorCodes.SYS_INTERNAL_001,
          'InvoicingService no disponible para propagar el titular al borrador',
          { invoice_id: draftInvoiceToPropagate.id, order_id: id },
        );
      }
      const previousCustomerId =
        draftInvoiceToPropagate.customer_id ?? order.customer_id;
      await this.invoicingService.update(draftInvoiceToPropagate.id, {
        customer_id: updateOrderDto.customer_id,
      });
      propagatedDraft = { id: draftInvoiceToPropagate.id, previousCustomerId };
    }

    let updatedOrder;
    try {
      updatedOrder = await this.prisma.$transaction(async (tx) => {
        let data: Record<string, any> = { ...updateOrderDto };
        if (order.service_session_id && shippingChanged) {
          // Keep the budget read and the order write in one serializable unit.
          // The preflight above is useful for an early error, but cannot protect
          // against a concurrent budget/order update on its own.
          const current = await tx.orders.findFirst({
            where: { id, store_id: order.store_id },
            select: {
              subtotal_amount: true,
              tax_amount: true,
              discount_amount: true,
              shipping_cost: true,
              tip_amount: true,
              grand_total: true,
              currency: true,
              service_session_id: true,
            },
          });
          if (!current) throw new NotFoundException('Orden no encontrada');
          const nextGrandTotal = this.computeOrderGrandTotal({
            subtotal: Number(current.subtotal_amount),
            tax: Number(updateOrderDto.tax_amount ?? current.tax_amount),
            discount: Number(current.discount_amount),
            shipping: hasShippingKey('shipping_cost')
              ? Number(updateOrderDto.shipping_cost ?? 0)
              : Number(current.shipping_cost ?? 0),
            tip: Number(current.tip_amount ?? 0),
          });
          const budget = await tx.service_budgets.findFirst({
            where: { store_id: order.store_id, session_id: current.service_session_id! },
            orderBy: { version: 'desc' },
            select: { amount: true, currency: true, is_system: true },
          });
          const nextTotalExcludingTip = new Prisma.Decimal(nextGrandTotal)
            .minus(current.tip_amount ?? 0);
          if (serviceBudgetBlocks(budget, current.currency, nextTotalExcludingTip)) {
            throw new VendixHttpException(
              ErrorCodes.SERVICE_BUDGET_001,
              'El cambio de envío supera el límite vigente o no hay un presupuesto válido para la sesión de servicio.',
              { order_id: id, service_session_id: current.service_session_id },
            );
          }
          data = { ...data, grand_total: nextGrandTotal };
        }
        // Historial de auditoría: foto antes del write, diff y eventos en la
        // MISMA transacción (si el write hace rollback, el evento no existe).
        const auditBefore = await this.orderHistoryService?.snapshot(tx, id, { lock: true });
        const written = await tx.orders.update({
        where: { id },
        data: {
          ...data,
          // QUI-1547 — la remisión prefiere el snapshot: si solo había la dirección
          // escrita en el chat y la tienda asigna una, manda la de la tienda.
          ...(updateOrderDto.shipping_address_id != null && order.shipping_address_id == null
            ? { shipping_address_snapshot: Prisma.DbNull }
            : {}),
          ...(order.service_session_id && shippingChanged
            ? { service_version: { increment: 1 } }
            : {}),
          updated_at: new Date(),
        },
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: {
            include: {
              products: {
                include: {
                  product_images: {
                    where: { is_main: true },
                    take: 1,
                  },
                },
              },
              product_variants: true,
            },
          },
          addresses_orders_billing_address_idToaddresses: true,
          addresses_orders_shipping_address_idToaddresses: true,
          payments: true,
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
              legal_name: true,
              document_type: true,
              document_number: true,
              person_type: true,
            },
          },
        },
      });
        await this.orderHistoryService?.recordChanges(tx, {
          orderId: id,
          storeId: order.store_id,
          organizationId:
            RequestContextService.getContext()?.organization_id ?? null,
          before: auditBefore ?? null,
          origin: 'order_update',
        });
        return written;
      }, serviceOrderTxOptions(order.service_session_id));
    } catch (error) {
      // Release-854 follow-up paso 1 — compensación: el borrador ya tiene
      // el titular nuevo pero la orden no se escribió. Se restaura el
      // `customer_id` previo del borrador y se relanza SIEMPRE el error
      // original, nunca el de la compensación. Si la reversión también
      // falla, queda en el log con los ids para reparación manual.
      if (propagatedDraft && this.invoicingService) {
        try {
          await this.invoicingService.update(propagatedDraft.id, {
            customer_id: propagatedDraft.previousCustomerId,
          });
        } catch (compensationError) {
          this.logger.error(
            `Orden ${id}: no se pudo revertir el titular del borrador ${propagatedDraft.id} ` +
              `a customer_id=${propagatedDraft.previousCustomerId} tras fallar el write de la orden ` +
              `(order_id=${id}, invoice_id=${propagatedDraft.id}): ` +
              `${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
          );
        }
      }
      if ((error as { code?: string })?.code === 'P2034') {
        throw new ConflictException('La orden o el presupuesto cambió durante la actualización; recarga y vuelve a intentar.');
      }
      throw error;
    }

    // Plan order-truth-and-invoice-tz — customer_changed. Solo cuando el DTO
    // trae `customer_id` y difiere del persistido (mismo predicado que la
    // guarda de factura de arriba); `customer_alias` es etiqueta de display
    // y no cambia el titular. Este carril no abre transacción: el evento se
    // escribe justo después del `orders.update` exitoso, como el resto de
    // escritores no transaccionales de `order_events`.
    if (titularCustomerChanged) {
      await this.orderHistoryService?.record(this.prisma, {
        orderId: id,
        storeId: order.store_id,
        organizationId:
          RequestContextService.getContext()?.organization_id ?? null,
        type: 'customer_changed',
        payload: {
          from_customer_id: order.customer_id ?? null,
          to_customer_id: updateOrderDto.customer_id ?? null,
        },
      });
    }

    /**
     * El estado va DESPUÉS de la metadata, y el orden NO es cosmético.
     *
     * `forceOrderState` persiste su traza (`forced_transition`, `delivered_at`,
     * `cancelled_at`, `previous_state`) dentro de `internal_notes` como JSON,
     * porque `orders` no tiene columnas para eso. Si el PATCH trae `state` E
     * `internal_notes` a la vez y se fuerza primero, el update de arriba
     * sobrescribe ese JSON con el texto plano del operador y la traza se pierde
     * —incluido el `previous_state` que `reactivateOrder` necesita para
     * restaurar una orden cancelada—.
     *
     * Aplicando la nota primero, `appendFlowMetadata` la encuentra como texto
     * plano y la conserva en el campo `notes` del sobre. Sobreviven las dos.
     */
    if (mustForceState) {
      const forced = await this.orderFlowService.forceOrderState(id, targetState!, {
        reason: userReason || 'Transición manual desde la gestión de órdenes',
      });
      // El row devuelto arriba quedó obsoleto: se leyó antes de la transición.
      return this.withTransitionWarnings(await this.findOne(id), forced);
    }

    return updatedOrder;
  }

  /**
   * QUI-1151 (pulido): `cancelOrder` devuelve avisos (p. ej. «La reserva … tiene
   * anticipo; cancélala desde Reservas.») que el PATCH perdía al releer la
   * orden. Se agregan a la respuesta solo cuando existen.
   */
  private withTransitionWarnings<T extends object>(order: T, forced: unknown): T {
    const warnings = (forced as { warnings?: unknown } | null | undefined)?.warnings;
    return Array.isArray(warnings) && warnings.length > 0 ? { ...order, warnings } : order;
  }

  /**
   * Guarda de titular (regla vigente) — a diferencia de
   * `activeSalesInvoice` (solo `sales_invoice`, `loadOrderInvoiceFacts`), este
   * helper cubre los TRES tipos de documento que pueden llevar un CUFE/CUDE
   * transmitido a la DIAN: `sales_invoice`, `export_invoice` y
   * `pos_equivalent_document`. La más reciente, sin anular/cancelar. Se
   * usa en la guarda de `update()`; `findOne()` proyecta la misma factura en
   * `active_sales_invoice` con `isTitularInvoice` sobre filas ya leídas. `customer_id` viaja solo para la compensación del borrador; el
   * campo público `active_sales_invoice` proyecta únicamente
   * `{ id, status }` — el frontend decide `sent`/`accepted` (transmitido,
   * bloqueo firme) vs `validated`/`rejected` (en proceso) a partir del
   * `status`.
   */
  private async findActiveTitularInvoice(orderId: number): Promise<{
    id: number;
    status: string;
    customer_id: number | null;
  } | null> {
    return this.prisma.invoices.findFirst({
      where: {
        order_id: orderId,
        invoice_type: {
          in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
        },
        status: { notIn: ['voided', 'cancelled'] },
        financial_account_id: null,
      },
      select: { id: true, status: true, customer_id: true },
      orderBy: { id: 'desc' },
    });
  }

  private async isTitularInvoiceFullyReversed(invoice: {
    id: number;
    status: string;
  }): Promise<boolean> {
    if (invoice.status !== 'accepted' || !this.creditNoteBalance) return false;
    return this.creditNoteBalance.isFullyReversedByAcceptedNotes(invoice.id);
  }

  private assertOrderNotInvoiceLocked(orderId: number): Promise<void> {
    return assertOrderNotInvoiceLocked(this.prisma, orderId);
  }

  async assertTableOrderEditable(orderId: number, storeId: number): Promise<void> {
    // ADR-07: una sesión nueva abierta manda sobre cualquier historial cerrado.
    const openSession = await this.prisma.table_sessions.findFirst({
      where: { order_id: orderId, store_id: storeId, closed_at: null },
      select: { id: true },
    });
    if (openSession) return;

    const tableHistory = await this.prisma.table_sessions.findFirst({
      where: { order_id: orderId, store_id: storeId },
      select: { id: true },
    });
    if (!tableHistory) return;

    // QUI-940: tras cerrar la mesa, la orden sigue editable mientras esté
    // impaga y sin factura titular; el split financiero activo ya lo bloquea
    // `assertNoActiveFinancialSplit` en los callers.
    const settledPayment = await this.prisma.payments.findFirst({
      where: {
        order_id: orderId,
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: { id: true },
    });
    const titularInvoice = await this.findActiveTitularInvoice(orderId);
    if (settledPayment || titularInvoice) {
      throw new VendixHttpException(ErrorCodes.ORD_EDIT_NOT_ALLOWED_001);
    }
  }

  /**
   * Fail closed when an edit would raise a service-session order above its
   * current, versioned customer limit. Proposal creation/application is owned
   * by ServiceBudgetsService; until that workflow is complete, no writer may
   * silently turn an over-limit edit into a chargeable order.
   */
  private async assertServiceBudgetLimit(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
    nextTotal: number,
  ): Promise<void> {
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { service_session_id: true, currency: true },
    });
    if (!order?.service_session_id) return;
    const budget = await tx.service_budgets.findFirst({
      where: { store_id: storeId, session_id: order.service_session_id },
      orderBy: { version: 'desc' },
      select: { amount: true, currency: true, is_system: true },
    });
    if (serviceBudgetBlocks(budget, order.currency, nextTotal)) {
      throw new VendixHttpException(
        ErrorCodes.SERVICE_BUDGET_001,
        'El total supera el límite vigente o su moneda no coincide. Registra una propuesta y espera la autorización del cliente.',
        { order_id: orderId, service_session_id: order.service_session_id },
      );
    }
  }

  /**
   * B22: una edición de líneas no puede dejar el total por debajo de lo ya
   * cobrado NETO (Σ pagos liquidados − Σ reembolsos completados). Subir o
   * mantener el total sí se permite.
   */
  private async assertTotalNotBelowPaid(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
    nextGrandTotal: number,
  ): Promise<void> {
    const settled = await tx.payments.findMany({
      where: {
        order_id: orderId,
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: { amount: true },
    });
    const gross = settled.reduce(
      (sum, p) => sum.plus(new Prisma.Decimal(p.amount ?? 0)),
      new Prisma.Decimal(0),
    );
    if (gross.lte(0)) return;
    // A7: `refunded`/`partially_refunded` siguen contando su monto bruto, así
    // que el neto resta los reembolsos completados de la orden.
    const refunds = await tx.refunds.findMany({
      where: { order_id: orderId, state: 'completed' },
      select: { amount: true, order_discount_amount: true },
    });
    // QUI-1397 — editar recalcula el descuento desde los productos: volvería a cobrar
    // lo que ya se perdonó.
    if (refunds.some((r) => Number(r.order_discount_amount ?? 0) > 0)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_NOT_ALLOWED_001,
        RETURNED_DISCOUNT_EDIT_MESSAGE,
      );
    }
    const refunded = refunds.reduce(
      (sum, r) => sum.plus(new Prisma.Decimal(r.amount ?? 0)),
      new Prisma.Decimal(0),
    );
    const paid = Prisma.Decimal.max(gross.minus(refunded), 0);
    if (new Prisma.Decimal(nextGrandTotal).lt(paid)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_BELOW_PAID_001,
        undefined,
        {
          order_id: orderId,
          store_id: storeId,
          paid: paid.toNumber(),
          next_grand_total: nextGrandTotal,
        },
      );
    }
  }

  /**
   * Flujos P1.3: a discount typed straight into the order (create, PATCH,
   * PUT items: API and integrations) cannot wait for a request. When it
   * raises the discount to an amount an active flow governs, it is refused
   * with 409 and the user is sent to the paths that ask for approval (the
   * order editor, the POS). Keeping or lowering a discount always passes.
   */
  private async assertApiDiscountNotGoverned(
    discount: number,
    previous: number,
    route: 'create' | 'edit',
  ): Promise<void> {
    if (!(discount > previous)) return;
    if (!(await operationIsGoverned(this.prisma, 'order.discount', discount))) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.WORKFLOW_APPROVAL_REQUIRED,
      route === 'create'
        ? `El descuento de $${discount} necesita aprobación (Ventas: descuento). Registra la orden sin ese descuento y aplícalo desde el editor de la orden para pedir la aprobación.`
        : `El descuento de $${discount} necesita aprobación (Ventas: descuento). Aplícalo desde el editor de la orden para pedir la aprobación.`,
    );
  }

  /**
   * Same POS price-override permission check as `PaymentsService.requireActivePermission`
   * and `ServiceSessionsService.requirePosPriceOverridePermission`.
   */
  private canOverridePosPrice(): boolean {
    const ctx = RequestContextService.getContext();
    const roles = ctx?.roles || [];
    return (
      ctx?.is_super_admin === true ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN') ||
      (ctx?.permissions || []).includes('store:pos:price_override')
    );
  }

  private requirePosPriceOverridePermission(): void {
    if (!this.canOverridePosPrice()) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para realizar esta operación en POS.',
      );
    }
  }

  /**
   * Hotfix pos-direccion-cliente (r4) — misma regla que el cobro POS
   * (`hasShippingPriceOverridePermission`), sobre el contexto de la petición.
   */
  private canOverrideShippingPrice(): boolean {
    return hasShippingPriceOverridePermission(RequestContextService.getContext());
  }

  /**
   * Hotfix pos-direccion-cliente (r4) — un `shipping_cost` que no sale del
   * cálculo del servidor (`calculated`; `null` = sin cotización, cuenta como
   * $0) en `POST /store/orders` o `PATCH /store/orders/:id/shipping`:
   * - con `store:pos:shipping_price_override` ⇒ se guarda y se audita;
   * - sin él, a ≤ `MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE` ⇒ el calculado;
   * - sin él y más lejos ⇒ se rechaza.
   */
  private resolveApiShippingCost(
    sent: number,
    calculated: number | null,
  ): { cost: number; audit: PosManualShippingAudit | null } {
    if (!differsByAtLeastCents(sent, calculated ?? 0, 1)) {
      return { cost: sent, audit: null };
    }
    if (this.canOverrideShippingPrice()) {
      return {
        cost: sent,
        audit: { calculated_cost: calculated, manual_input: sent },
      };
    }
    const allowed = shippingCostWithinMarginOrNull(sent, calculated);
    if (allowed == null) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        calculated == null
          ? `No hay una tarifa que calcule este envío, así que no se puede guardar ${sent}. ` +
              'Pide a un usuario con permiso que ponga el precio a mano.'
          : `El costo del envío (${sent}) no coincide con el de la tarifa (${calculated}). ` +
              'Vuelve a calcular el envío o pide a un usuario con permiso que ponga el precio a mano.',
        {
          expected_shipping_cost: calculated,
          client_shipping_cost: sent,
          max_allowed_diff: MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE,
        },
      );
    }
    return { cost: allowed, audit: null };
  }

  /**
   * Hotfix pos-direccion-cliente (P2): precio de envío a mano en el POS.
   * Misma puerta que `requirePosPriceOverridePermission` (arriba), pero con el
   * permiso que decide quién puede cambiar el precio del envío.
   */
  private requireShippingPriceOverridePermission(): void {
    if (!this.canOverrideShippingPrice()) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'No tienes permiso para cambiar el precio del envío.',
      );
    }
  }

  private async assertProductAllowsPriceOverride(
    storeId: number,
    productId: number,
    fallbackName?: string,
    client: Pick<StorePrismaService, 'products'> = this.prisma,
  ): Promise<void> {
    const product = await client.products.findFirst({
      where: { id: productId, store_id: storeId },
      select: { name: true, allow_pos_price_override: true },
    });
    if (!product?.allow_pos_price_override) {
      throw new VendixHttpException(
        ErrorCodes.POS_PRICE_OVERRIDE_NOT_ALLOWED_001,
        `El producto "${product?.name ?? fallbackName ?? productId}" no permite editar el precio en POS.`,
      );
    }
    this.requirePosPriceOverridePermission();
  }

  /**
   * QUI-1158 r2 (P2-2): a line of `POST /store/orders` that declares an edited price
   * (`is_price_overridden` or a reason) needs the same rule as the POS charge and
   * `PUT /orders/:id/items`: the product allows editing its price in POS and the user holds
   * `store:pos:price_override`. A declared price equal to the catalog (under 1 cent apart)
   * is not an edit: the line is saved without the override mark, reason or author. Custom
   * lines (no product) and plan lines (priced by the server) are not checked here.
   */
  private async enforceDeclaredPriceOverrides(
    storeId: number,
    items: Array<{
      product_id?: number | null;
      product_name?: string;
      final_unit_price?: unknown;
      is_price_overridden?: boolean;
      price_override_reason?: string;
    }>,
    plannedLines: PlannedOrderLine[],
    shelfByIndex: Map<number, number>,
    ratesByProductId: Map<number, ResolvedLineTax[]>,
  ): Promise<void> {
    for (const [index, item] of items.entries()) {
      const claimsOverride =
        item.is_price_overridden === true || Boolean(item.price_override_reason);
      if (!claimsOverride || item.product_id == null || planLineShelfPrice(item) != null) {
        continue;
      }
      const submittedFinal =
        item.final_unit_price != null &&
        Number.isFinite(Number(item.final_unit_price)) &&
        Number(item.final_unit_price) >= 0
          ? roundMoney(Number(item.final_unit_price))
          : roundMoney(plannedLines[index].final_unit_price);
      const catalogFinal = this.resolveCatalogFinalFromShelf(
        shelfByIndex.get(index),
        ratesByProductId.get(Number(item.product_id)),
      );
      if (catalogFinal !== null && !differsByAtLeastCents(submittedFinal, catalogFinal, 1)) {
        item.is_price_overridden = false;
        item.price_override_reason = undefined;
        continue;
      }
      await this.assertProductAllowsPriceOverride(
        storeId,
        Number(item.product_id),
        item.product_name,
      );
    }
  }

  /**
   * Overrides price and name of the lines that schedule a group package with the server
   * resolution (`unit_price = total_price = package total`, one unit per booking). When an
   * authorized price override is explicitly requested (`is_price_overridden` + `final_unit_price`,
   * `allow_pos_price_override` + `store:pos:price_override`), preserves the edited price and
   * updates the per-person label so order, ticket and invoice match. Other lines are untouched.
   */
  private async applyPlanLinePricing(
    storeId: number,
    items: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
      booking?: OrderLineBookingBlock;
      product_name?: string;
      unit_price: unknown;
      final_unit_price?: unknown;
      total_price?: unknown;
      quantity?: unknown;
      catalog_unit_price?: number;
      is_price_overridden?: boolean;
      price_override_reason?: string;
    }>,
  ): Promise<void> {
    if (!this.orderLineBookings) return;
    for (const item of items) {
      if (!item.booking || !item.product_id) continue;
      const plan = await this.orderLineBookings.quotePlanLine(this.prisma as unknown as Prisma.TransactionClient, {
        storeId,
        productId: item.product_id,
        productVariantId: item.product_variant_id ?? null,
        block: item.booking,
        quantity: item.quantity,
      });
      if (!plan) continue;
      const editedFinal =
        item.is_price_overridden === true &&
        item.final_unit_price !== undefined &&
        item.final_unit_price !== null &&
        Number.isFinite(Number(item.final_unit_price)) &&
        Number(item.final_unit_price) >= 0
          ? roundMoney(Number(item.final_unit_price))
          : null;
      if (editedFinal !== null) {
        const planRatesByProduct = await this.resolveLineTaxesForOrder([
          item.product_id,
        ]);
        const planRates = planRatesByProduct.get(Number(item.product_id));
        const planCatalogFinal =
          this.resolveCatalogFinalFromShelf(plan.price, planRates) ??
          roundMoney(plan.price);
        if (differsByAtLeastCents(editedFinal, planCatalogFinal, 1)) {
          await this.assertProductAllowsPriceOverride(
            storeId,
            item.product_id,
            plan.productName,
          );
          item.final_unit_price = editedFinal;
          item.unit_price = editedFinal;
          item.total_price = editedFinal;
          item.catalog_unit_price = item.catalog_unit_price ?? plan.price;
          item.is_price_overridden = true;
          item.product_name = planLineName(
            plan.productName,
            planResolutionAtEditedPrice(plan, editedFinal, planCatalogFinal),
          );
          markPlanLine(item, plan.price);
          continue;
        }
      }
      item.unit_price = plan.price;
      item.total_price = plan.price;
      item.final_unit_price = undefined;
      item.is_price_overridden = false;
      item.price_override_reason = undefined;
      item.product_name = planLineName(plan.productName, plan);
      markPlanLine(item, plan.price);
    }
  }

  /**
   * QUI-1158 r2 (P2-1): a line that keeps its existing plan booking (`booking_id`, e.g. a
   * reservation made from Reservas and opened in the POS) comes back without its schedule
   * block and with the catalog name the cart knows. The server names it from the booking
   * (people, price mode) at the price the line is charged, the same rule as a new plan line
   * (`applyPlanLinePricing`), so order, ticket and invoice never show the old per-person
   * price after an edit. Only the name changes. The line keeps the name it brought when it
   * does not say the price it charges (`final_unit_price`, always sent by the POS adopted
   * cart) or when today's plan rules cannot quote the booking (closed departure, store
   * closed that day).
   *
   * QUI-1158 r3 (P3-1): only a real price change renames. When the order already has a
   * line of that product/variant charging the same gross (within 1 cent), the line keeps
   * the stored name and the plan is not quoted, so adding any other item never relabels
   * the package (even if the product or the plan rules changed since the reservation).
   */
  private async nameKeptPlanBookingLines(
    storeId: number,
    orderId: number,
    items: Array<{
      product_id?: number | null;
      booking_id?: number;
      booking?: OrderLineBookingBlock;
      product_name?: string;
      final_unit_price?: unknown;
    }>,
  ): Promise<void> {
    if (!this.orderLineBookings) return;
    const chargedGross = (item: { final_unit_price?: unknown }): number | null => {
      if (item.final_unit_price == null || item.final_unit_price === '') return null;
      const gross = Number(item.final_unit_price);
      return Number.isFinite(gross) && gross >= 0 ? roundMoney(gross) : null;
    };
    const keptLines = items.filter(
      (item) =>
        typeof item.booking_id === 'number' &&
        !item.booking &&
        item.product_id &&
        chargedGross(item) !== null,
    );
    if (keptLines.length === 0) return;
    const bookings = await this.prisma.bookings.findMany({
      where: {
        id: { in: keptLines.map((item) => item.booking_id!) },
        store_id: storeId,
        order_id: orderId,
        pax_adults: { not: null },
      },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        date: true,
        departure_id: true,
        pax_adults: true,
        pax_children: true,
      },
    });
    const bookingById = new Map<number, (typeof bookings)[number]>(
      bookings.map((booking) => [booking.id, booking]),
    );
    if (bookings.length === 0) return;
    // The rows as stored (not the read model of `findOne`, which recomputes the gross).
    const persistedPool = await this.prisma.order_items.findMany({
      where: {
        order_id: orderId,
        cancelled_at: null,
        product_id: { in: Array.from(new Set(bookings.map((booking) => booking.product_id))) },
      },
      select: {
        product_id: true,
        product_variant_id: true,
        product_name: true,
        unit_price: true,
        tax_amount_item: true,
        final_unit_price: true,
      },
    });
    // Same stored gross as the price-override guard of `updateOrderItems`.
    const persistedGross = (prev: (typeof persistedPool)[number]): number =>
      prev.final_unit_price != null && Number.isFinite(Number(prev.final_unit_price))
        ? roundMoney(Number(prev.final_unit_price))
        : roundMoney(Number(prev.unit_price ?? 0) + Number(prev.tax_amount_item ?? 0));
    for (const item of keptLines) {
      const booking = bookingById.get(item.booking_id!);
      if (!booking || booking.product_id !== item.product_id) continue;
      const unchangedIdx = persistedPool.findIndex(
        (prev) =>
          (prev.product_id ?? null) === booking.product_id &&
          (prev.product_variant_id ?? null) === (booking.product_variant_id ?? null) &&
          !differsByAtLeastCents(chargedGross(item)!, persistedGross(prev), 1),
      );
      if (unchangedIdx >= 0) {
        const [unchanged] = persistedPool.splice(unchangedIdx, 1);
        if (unchanged.product_name) item.product_name = unchanged.product_name;
        continue;
      }
      let plan: Awaited<ReturnType<OrderLineBookingsService['quotePlanLine']>>;
      try {
        plan = await this.orderLineBookings.quotePlanLine(
          this.prisma as unknown as Prisma.TransactionClient,
          {
            storeId,
            productId: booking.product_id,
            productVariantId: booking.product_variant_id,
            block: {
              date: booking.date.toISOString().slice(0, 10),
              departure_id: booking.departure_id,
              pax_adults: booking.pax_adults,
              pax_children: booking.pax_children,
            },
          },
        );
      } catch (error: unknown) {
        if (error instanceof VendixHttpException) continue;
        throw error;
      }
      if (!plan) continue;
      const rates = (await this.resolveLineTaxesForOrder([booking.product_id])).get(
        booking.product_id,
      );
      const planCatalogFinal =
        this.resolveCatalogFinalFromShelf(plan.price, rates) ?? roundMoney(plan.price);
      item.product_name = planLineName(
        plan.productName,
        planResolutionAtEditedPrice(plan, chargedGross(item)!, planCatalogFinal),
      );
    }
  }

  /**
   * r2 P2-3: the order editor writes bookings directly (no group, departure, seats or
   * server plan price). A plan scheduled there is rejected before any write; plans are
   * sold from a POS sale, the store cart or the reservations panel. A plan booking the
   * order already has may be re-sent unchanged, never moved (SERVICE_PLAN_016).
   */
  private async assertNoEditorPlanBookings(
    storeId: number,
    items: ReadonlyArray<{ product_id?: number | null; product_variant_id?: number | null; booking?: { booking_id?: number | null; date?: string | null; start_time?: string | null } | null }>,
  ): Promise<void> {
    for (const item of items ?? []) {
      if (!item.booking || !item.product_id) continue;
      const product = await this.prisma.products.findFirst({
        where: { id: item.product_id, store_id: storeId },
        select: { service_pricing_type: true, requires_booking: true, requires_station: true, rental_pricing_mode: true },
      });
      const variant = item.product_variant_id
        ? await this.prisma.product_variants.findFirst({
            where: { id: item.product_variant_id, product_id: item.product_id },
            select: { service_pricing_type: true },
          })
        : null;
      if (!isPlanSale(product, variant)) continue;
      const bookingId = item.booking.booking_id;
      if (!bookingId) {
        throw new VendixHttpException(
          ErrorCodes.SERVICE_PLAN_030,
          'Los planes no se agregan editando un pedido: cóbralo en una venta nueva del POS o agéndalo desde Reservas.',
          { stage: 'booking_create', product_id: item.product_id },
        );
      }
      const existing = await this.prisma.bookings.findFirst({
        where: { id: bookingId, store_id: storeId },
        select: { date: true, start_time: true },
      });
      const sameDate = !item.booking.date || existing?.date.toISOString().slice(0, 10) === item.booking.date;
      const sameStart = !item.booking.start_time || existing?.start_time === item.booking.start_time;
      if (existing && (!sameDate || !sameStart)) {
        throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_016);
      }
    }
  }

  /**
   * QUI-1311 — una orden sin ítems activos que ya tuvo dinero o tiene un cobro en
   * línea sigue en otra orden (R32): «Modificar» la crea, estas rutas no. A
   * crédito solo se cancela (R1).
   */
  private async assertNotContinuedElsewhere(
    orderId: number,
    order: { state: string; payment_form?: string | null },
  ): Promise<void> {
    const order_items = await this.prisma.order_items.findMany({
      where: { order_id: orderId },
      select: { cancelled_at: true, quantity: true, refunded_qty: true },
    });
    if (!isEmptiedOrder({ state: order.state, order_items })) return;
    if (order.payment_form === '2') {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_CREDIT_001);
    }
    const payments = await this.prisma.payments.findMany({
      where: { order_id: orderId },
      select: {
        state: true,
        paid_at: true,
        store_payment_method: {
          select: { system_payment_method: { select: { type: true, processing_mode: true } } },
        },
      },
    });
    if (continuesInNewOrder(payments)) {
      throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NEW_ORDER_001);
    }
  }

  /**
   * QUI-1380 — lo que cobraría `create` (sin `order_id`) o `updateOrderItems`
   * (con él) por estos renglones, con el mismo plan de precios e impuestos y
   * sin guardar nada. Solo para renglones simples, sin tarifa, peso ni reserva.
   * Igual que `updateOrderItems` sin `discount_amount`, no conserva descuento
   * ni propina: quien llama debe descartar antes esas órdenes.
   * `null`: la orden no es de esta tienda.
   */
  async quoteLines(
    lines: OrderLineToQuote[],
    order_id?: number,
  ): Promise<OrderLinesQuote | null> {
    const order =
      order_id === undefined
        ? null
        : await this.prisma.orders.findFirst({
            where: { id: order_id },
            select: {
              shipping_cost: true,
              order_items: {
                where: { cancelled_at: null },
                include: { order_item_taxes: true },
              },
            },
          });
    if (order_id !== undefined && !order) return null;
    // `normalizePriceUnitLines` corrige sobre la misma línea.
    const items = lines.map((line) => ({ ...line }));
    const { priceUnitByIndex } = await normalizePriceUnitLines(
      this.prisma as any,
      items,
    );
    const product_ids = [
      ...new Set(
        items
          .map(({ product_id }) => product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
    const rates =
      product_ids.length > 0
        ? await this.resolveLineTaxesForOrder(product_ids)
        : new Map<number, ResolvedLineTax[]>();
    const shelf = await this.resolveCatalogShelfPrices(items, rates);
    const persisted = [
      ...((order?.order_items ?? []) as unknown as PersistedOrderLineSnapshot[]),
    ];
    const planned = items.map(
      (item, index) =>
        this.preservePersistedOrderLine(item, priceUnitByIndex[index], persisted) ??
        this.planServerOrderLine(
          item,
          priceUnitByIndex[index],
          rates,
          new Map(),
          shelf.get(index),
          'orders.quoteLines',
        ),
    );
    const { subtotal, tax } = this.sumPlannedOrderLines(planned);
    const shipping = roundMoney(Number(order?.shipping_cost ?? 0));
    return {
      lines: planned.map((line, index) => ({
        total: roundMoney(line.total_price + line.line_tax_total),
        tax: line.line_tax_total,
        price_unit_quantity: priceUnitByIndex[index] ?? 1,
      })),
      shipping,
      total: Math.max(0, roundMoney(subtotal + tax + shipping)),
    };
  }

  /**
   * QUI-1484 — un plato agregado a una orden guardada va solo a cocina, como al
   * guardarla. La edición ya quedó: esto nunca la hace fallar.
   */
  private async requestKitchenAfterEdit(
    store_id: number,
    order_id: number,
    source: 'counter' | 'vex' = 'counter',
  ): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id, store_id },
        select: { channel: true, created_by_user_id: true, delivery_type: true, service_session_id: true },
      });
      if (order && goesToKitchenOnSave(order)) {
        requestKitchenAutoFire(this.eventEmitter, { store_id, order_id, source });
      }
    } catch (error) {
      this.logger.error(`Order #${order_id} not sent to the kitchen: ${(error as Error).message}`);
    }
  }

  /**
   * QUI-1547 — la remisión y la ruta cobran lo que diga `remaining_balance`: un
   * pedido por cobrar (contra entrega) debe el total nuevo al editarlo, igual
   * que en `assignShipping`. Sin saldo (en línea, POS), con pagos o a crédito no
   * se toca; la condición va en la consulta por si un pago entró mientras tanto.
   */
  private async followUnpaidTotal(
    tx: Pick<Prisma.TransactionClient, 'orders'>,
    orderId: number,
    storeId: number,
    grandTotal: Prisma.Decimal | number,
  ): Promise<void> {
    await tx.orders.updateMany({
      where: {
        id: orderId,
        store_id: storeId,
        total_paid: 0,
        AND: [
          { OR: [{ payment_form: null }, { payment_form: { not: '2' } }] },
          {
            OR: [
              { remaining_balance: { gt: 0 } },
              { delivery_type: 'home_delivery', grand_total: 0 },
            ],
          },
        ],
      },
      data: { remaining_balance: grandTotal },
    });
  }

  async updateOrderItems(
    id: number,
    dto: UpdateOrderItemsDto,
    options: { by_agent?: boolean } = {},
  ) {
    this.assertNoNewDraftOptions(dto.items);
    // PR #1004: Insumo y Uso interno nunca se venden; mismo guard que el
    // create. Cubre también la herramienta de Vexi, que edita por aquí.
    await assertSaleNatureLines(this.prisma, dto.items);
    const order = await this.findOne(id);
    assertNoActiveFinancialSplit(order);

    if (order.state !== 'created' && order.state !== 'draft') {
      throw new VendixHttpException(ErrorCodes.ORD_STATUS_001);
    }

    await this.assertTableOrderEditable(id, order.store_id);
    await this.assertNotContinuedElsewhere(id, order);
    await this.assertOrderNotInvoiceLocked(id);
    // QUI-1259: el saldo, las cuotas y la CxC de un crédito no siguen al total.
    await this.orderFlowService.assertNoCreditAbono(
      this.prisma,
      id,
      order.store_id,
      ErrorCodes.ORD_EDIT_CREDIT_PAID_001,
    );

    // QUI-1060 modo Plan: a group package scheduled on a new line is priced by the
    // server (group size, departure, price mode); the client price never counts.
    await this.applyPlanLinePricing(order.store_id, dto.items);
    await this.nameKeptPlanBookingLines(order.store_id, id, dto.items);

    // Multi-tarifa: revalida permission + recalcula snapshots si las nuevas
    // líneas traen applied_price_tier_id.
    const ctx = RequestContextService.getContext();
    const tierSnapshots = await resolveTierSnapshotsForItems(
      this.prisma,
      dto.items,
      ctx,
      () => this.savedOrderLines(id),
    );
    // PESO legado: unidades de stock de cada pesada, calculadas por el
    // servidor con la unidad de stock del producto (nunca 0 con peso > 0).
    // La presentación de la tarifa manda; esto solo llena las pesadas.
    const weightStockUnits = await resolveWeightLinesStockUnits(
      this.prisma,
      dto.items,
      this.logger,
    );

    // Precio por N unidades: misma corrección que en el create, antes de que
    // los totales de abajo lean `item.total_price`.
    const priceUnits = await normalizePriceUnitLines(
      this.prisma as any,
      dto.items,
      {
        // Excluir solo las PRESENTACIONES (packSize > 1), no toda línea con
        // tarifa: una tarifa de cliente cambia el precio pero lo sigue
        // expresando por unidad de precio, así que la escala del producto sí
        // aplica. Excluir por "tiene tarifa" persistía 2 m de un cable a
        // $4.500 el metro como $9.000.000 cuando el cliente mandaba la
        // aritmética cruda.
        isPresentationAtIndex: (index) =>
          resolvePackSize(
            tierSnapshots[index]?.units_per_package,
            tierSnapshots[index]?.override_units_per_package,
          ) > 1,
      },
    );
    if (priceUnits.adjusted > 0) {
      if (dto.subtotal != null) {
        dto.subtotal = roundMoney(
          Number(dto.subtotal) + priceUnits.subtotalDelta,
        );
      }
      if (dto.tax_amount != null) {
        dto.tax_amount = roundMoney(
          Number(dto.tax_amount) + priceUnits.taxDelta,
        );
      }
      if (dto.total_amount != null) {
        dto.total_amount = roundMoney(
          Number(dto.total_amount) +
            priceUnits.subtotalDelta +
            priceUnits.taxDelta,
        );
      }
    }

    const presentationShelf = await this.applyScannedPresentationPrices(
      order.store_id,
      dto.items,
      tierSnapshots,
      id,
    );

    // P0-4 (auditoría impuestos por producto) — el desglose fiscal lo
    // reescribe el SERVIDOR: tasas del catálogo por línea (mismo plan que
    // `create`, un solo resolve), `order_item_taxes` borrado y recreado en la
    // MISMA transacción, y cabecera = Σ líneas. Ya no hay 409
    // `ORD_EDIT_TAX_BREAKDOWN_LOCKED_001`: un borrador con impuesto se edita.
    // ADR-10: la línea persistida que vuelve sin cambios conserva su snapshot
    // (ver `preservePersistedOrderLine`, se decide dentro de la tx).
    const updateItemsProductIds = [
      ...new Set(
        dto.items
          .map((it) => (it.product_id != null ? Number(it.product_id) : null))
          .filter((pid): pid is number => pid != null && pid > 0),
      ),
    ];
    const stationProductsForReplacement = updateItemsProductIds.length
      ? await this.prisma.products.findMany({ where: { id: { in: updateItemsProductIds }, store_id: order.store_id }, select: { id: true, requires_station: true } })
      : [];
    const stationProductIdsForReplacement = new Set(stationProductsForReplacement.filter((product) => product.requires_station).map((product) => product.id));
    const stationReplacementLines = dto.items.filter((item) => item.product_id != null && stationProductIdsForReplacement.has(item.product_id));
    const replacementBookingIds = stationReplacementLines.map((item) => item.booking_id).filter((bookingId): bookingId is number => typeof bookingId === 'number');
    // QUI-1089: a new station line brings its schedule (`booking`) and the
    // booking is created below, in the same transaction; a kept line keeps
    // its `booking_id`. Never both.
    if (stationReplacementLines.some((item) => item.quantity !== 1 || (!item.booking_id === !item.booking)) || new Set(replacementBookingIds).size !== replacementBookingIds.length) {
      throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001, 'Cada línea de servicio con estación debe conservar o indicar una reserva asignada, una unidad por reserva.');
    }
    const newLineBookingItems = dto.items.filter((item) => item.booking);
    if (newLineBookingItems.length > 0) {
      if (!this.orderLineBookings) throw new VendixHttpException(ErrorCodes.POS_BOOKING_UNAVAILABLE);
      for (const item of newLineBookingItems) {
        if (item.quantity !== 1 || !item.product_id || item.booking_id) {
          throw new VendixHttpException(
            ErrorCodes.POS_BOOKING_INVALID,
            'Cada servicio agendado va en su propia línea, una unidad por reserva.',
            { stage: 'booking_validation', product_id: item.product_id ?? null },
          );
        }
        this.orderLineBookings.assertBlock(item.booking!, item.product_id);
      }
      this.orderLineBookings.assertCustomer(order.customer_id, true);
    }
    if (stationProductIdsForReplacement.size && !this.allocationCoordinator) throw new VendixHttpException(ErrorCodes.STATION_012);
    if (replacementBookingIds.length) {
      const bookings = await this.prisma.bookings.findMany({ where: { id: { in: replacementBookingIds }, store_id: order.store_id, status: { in: ['pending', 'confirmed'] }, OR: [{ order_id: id }, { order_id: null }] }, select: { id: true, product_id: true, product_variant_id: true } });
      const bookingById = new Map<number, { id: number; product_id: number; product_variant_id: number | null }>(bookings.map((booking) => [booking.id, booking]));
      const allocations = await this.prisma.service_allocations.findMany({ where: { store_id: order.store_id, booking_id: { in: replacementBookingIds }, state: { in: ['held', 'payment_pending', 'confirmed'] }, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] }, select: { booking_id: true } });
      const allocatedIds = new Set(allocations.map((allocation) => allocation.booking_id));
      if (stationReplacementLines.some((item) => {
        const booking = bookingById.get(item.booking_id!);
        return !booking || booking.product_id !== item.product_id || (booking.product_variant_id ?? null) !== (item.product_variant_id ?? null) || !allocatedIds.has(item.booking_id!);
      })) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001);
    }
    const updateItemsRatesByProductId =
      updateItemsProductIds.length > 0
        ? await this.resolveLineTaxesForOrder(updateItemsProductIds)
        : new Map<number, ResolvedLineTax[]>();
    const updateItemsDeclaredRows = await this.resolveDeclaredTaxCategories(
      Array.from(
        new Set(
          dto.items
            .map((it) => it.tax_category_id)
            .filter((cid): cid is number => typeof cid === 'number' && cid > 0),
        ),
      ),
      order.store_id,
      { rejectNonSales: true, orderId: id },
    );
    const updateItemsShelfByIndex = await this.resolveCatalogShelfPrices(
      dto.items,
      updateItemsRatesByProductId,
    );
    presentationShelf.forEach((price, index) => updateItemsShelfByIndex.set(index, price));
    const discountAmount = roundMoney(Number(dto.discount_amount ?? 0));
    await this.assertApiDiscountNotGoverned(
      discountAmount,
      Number(order.discount_amount ?? 0),
      'edit',
    );
    const persistedShipping = roundMoney(Number(order.shipping_cost ?? 0));

    // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive to the
    // response, only when the store's "Permitir sobreventa" switch accepted
    // a real shortfall. Declared outside the tx so it survives into the
    // final return below.
    const stockWarnings: InsufficientStockItem[] = [];
    // QUI-1089: bookings created in the transaction, announced after commit.
    let createdLineBookingIds: number[] = [];
    let cancelledLineBookingIds: number[] = [];
    const finalOrder = await this.prisma.$transaction(async (tx) => {
      // ERR-07 / DB-14 — invariante "prepared + variantes exige variante".
      // Único enforcement centralizado (mismo helper que `create` y
      // `updateOrderFromEditor`); si queda duplicado en dos sitios,
      // vuelve a divergir como ya pasó (Round 3 minor #15).
      const updateProductsById = await assertVariantRequiredForPrepared(tx, dto.items);
      // Historial de auditoría: foto previa; el diff se escribe al final de
      // esta misma transacción.
      const auditBefore = await this.orderHistoryService?.snapshot(tx, id, { lock: true });
      // QUI-1259: con la orden ya bloqueada (`lock`), un abono recién entrado también rechaza.
      await this.orderFlowService.assertNoCreditAbono(
        tx,
        id,
        order.store_id,
        ErrorCodes.ORD_EDIT_CREDIT_PAID_001,
      );

      // Release old reservations before deleting items
      const existingOrder = await tx.orders.findUnique({
        where: { id },
        include: {
          order_items: {
            where: { cancelled_at: null },
            include: {
              products: { select: { id: true, track_inventory: true } },
              order_item_taxes: true,
              order_item_options: true,
            },
          },
        },
      });
      // QUI-1089 (P1-1): every active booking of the order (with or without
      // station) whose line is not kept is cancelled and its allocation
      // released: a removed line or an emptied cart leaves no booking holding
      // the station or the professional. r2 P1: a booking with a deposit is
      // never cancelled here (its money would stay held): the whole PUT is
      // rejected with ORDER_BOOKING_HAS_DEPOSIT (POS and AI tool alike).
      const retainedBookingIds = dto.items
        .map((item) => item.booking_id)
        .filter((bookingId): bookingId is number => typeof bookingId === 'number');
      if (this.orderLineBookings) {
        const released = await this.orderLineBookings.cancelOrderBookings(tx, {
          storeId: order.store_id,
          orderId: id,
          keepBookingIds: retainedBookingIds,
          unclaimedLines: dto.items.filter(
            (item) => item.product_id != null && typeof item.booking_id !== 'number' && !item.booking,
          ),
          rejectWithDeposit: true,
        });
        cancelledLineBookingIds = released?.cancelled ?? [];
      } else {
        const existingStationBookings = await tx.bookings.findMany({
          where: { store_id: order.store_id, order_id: id, product: { requires_station: true }, status: { in: ['pending', 'confirmed'] } },
          select: { id: true },
        });
        if (existingStationBookings.length > 0 && !this.allocationCoordinator) {
          throw new VendixHttpException(ErrorCodes.STATION_012);
        }
        const retained = new Set(retainedBookingIds);
        for (const existingBooking of existingStationBookings) {
          if (!retained.has(existingBooking.id)) {
            await this.allocationCoordinator!.releaseBooking(tx, order.store_id, existingBooking.id, 'cancelled');
            await tx.bookings.update({ where: { id: existingBooking.id }, data: { status: 'cancelled', updated_at: new Date() } });
          }
        }
      }

      // Plan fiscal por línea: la línea persistida sin cambios conserva su
      // snapshot (ADR-10); la nueva o cambiada se resuelve contra el catálogo.
      const persistedCandidates = [
        ...((existingOrder?.order_items ?? []) as unknown as PersistedOrderLineSnapshot[]),
      ];
      // N1 (PR #1003): `PUT /items` no trae adiciones y las líneas se
      // recrean. La línea que vuelve sin cambios hereda las de su fila previa;
      // sin eso su precio (que ya incluye el delta) se cobraba sin pedido
      // programado ni descuento del insumo.
      const keptByIndex = new Map<number, PersistedOrderLineSnapshot>();
      const plannedLines: PlannedOrderLine[] = dto.items.map(
        (item, index) =>
          this.preservePersistedOrderLine(
            item,
            priceUnits.priceUnitByIndex[index],
            persistedCandidates,
            (prev) => keptByIndex.set(index, prev),
          ) ??
          this.planServerOrderLine(
            item,
            priceUnits.priceUnitByIndex[index],
            updateItemsRatesByProductId,
            updateItemsDeclaredRows,
            updateItemsShelfByIndex.get(index),
            'orders.updateOrderItems',
          ),
      );

      this.assertDraftOptionLinesUnchanged(
        persistedCandidates,
        dto.items.filter((_, index) => !keptByIndex.has(index)),
      );

      // QUI-1158: enforce the same price-override guard as POS payment on
      // non-preserved lines only when the submitted price genuinely differs
      // (>= 1 cent) from both the catalog price and any previously persisted
      // line for the same product/variant (so changing qty on an already
      // overridden line or reverting to catalog never trips a false 403/400).
      const remainingPersistedPool = [...persistedCandidates];
      const overrideAuditByIndex = new Map<
        number,
        {
          isPriceOverridden: boolean;
          reason?: string;
          overriddenByUserId?: number;
        }
      >();
      for (const [index, item] of dto.items.entries()) {
        if (keptByIndex.has(index)) continue;
        const claimsOverride =
          item.is_price_overridden === true ||
          Boolean(item.price_override_reason);
        if (!claimsOverride) continue;

        const submittedFinal =
          item.final_unit_price != null &&
          Number.isFinite(Number(item.final_unit_price)) &&
          Number(item.final_unit_price) >= 0
            ? roundMoney(Number(item.final_unit_price))
            : roundMoney(plannedLines[index].final_unit_price);
        const planPrice = planLineShelfPrice(item);
        const shelfPrice = planPrice ?? updateItemsShelfByIndex.get(index);
        const lineRates =
          item.product_id != null
            ? updateItemsRatesByProductId.get(Number(item.product_id))
            : undefined;
        const catalogFinal = this.resolveCatalogFinalFromShelf(
          shelfPrice,
          lineRates,
        );

        if (
          catalogFinal !== null &&
          !differsByAtLeastCents(submittedFinal, catalogFinal, 1)
        ) {
          overrideAuditByIndex.set(index, { isPriceOverridden: false });
          continue;
        }

        const itemProductId = item.product_id ?? null;
        const itemVariantId =
          itemProductId != null ? item.product_variant_id ?? null : null;
        const matchedIdx = remainingPersistedPool.findIndex((prev) => {
          if ((prev.product_id ?? null) !== itemProductId) return false;
          if ((prev.product_variant_id ?? null) !== itemVariantId) return false;
          const prevFinal =
            prev.final_unit_price != null &&
            Number.isFinite(Number(prev.final_unit_price))
              ? roundMoney(Number(prev.final_unit_price))
              : roundMoney(
                  Number(prev.unit_price ?? 0) +
                    Number(prev.tax_amount_item ?? 0),
                );
          return !differsByAtLeastCents(submittedFinal, prevFinal, 1);
        });
        if (matchedIdx >= 0) {
          const [matchedPrev] = remainingPersistedPool.splice(matchedIdx, 1);
          overrideAuditByIndex.set(index, {
            isPriceOverridden: true,
            reason:
              item.price_override_reason ??
              matchedPrev.price_override_reason ??
              undefined,
            overriddenByUserId:
              matchedPrev.price_overridden_by_user_id ?? undefined,
          });
          continue;
        }

        if (item.product_id != null && planPrice == null) {
          await this.assertProductAllowsPriceOverride(
            order.store_id,
            item.product_id,
            item.product_name,
            tx,
          );
        }
        overrideAuditByIndex.set(index, {
          isPriceOverridden: true,
          reason: item.price_override_reason ?? undefined,
          overriddenByUserId: ctx?.user_id ?? undefined,
        });
      }

      // F4 — comercio no responsable de IVA no puede cobrar IVA en la venta,
      // evaluado sobre el impuesto que el servidor va a persistir.
      await this.assertSaleVatAllowed(
        dto.items.map((item, index) => ({
          product_id: item.product_id,
          tax_amount_item: plannedLines[index].tax_amount_item,
        })),
      );

      const plannedTotals = this.sumPlannedOrderLines(plannedLines);
      const subtotal = plannedTotals.subtotal;
      const taxAmount = plannedTotals.tax;
      const grandTotal = Math.max(
        0,
        roundMoney(subtotal + taxAmount - discountAmount + persistedShipping),
      );
      await this.assertServiceBudgetLimit(tx, id, order.store_id, grandTotal);
      await this.assertTotalNotBelowPaid(tx, id, order.store_id, grandTotal);
      if (
        (dto.tax_amount != null &&
          differsByAtLeastCents(Number(dto.tax_amount), taxAmount, 1)) ||
        (dto.total_amount != null &&
          differsByAtLeastCents(Number(dto.total_amount), grandTotal, 1))
      ) {
        this.logger.warn(
          `[orders.updateOrderItems] cabecera del cliente (tax=${dto.tax_amount ?? 'n/a'}, total=${dto.total_amount ?? 'n/a'}) ≠ servidor (tax=${taxAmount}, total=${grandTotal}) en orden ${id}; gana el servidor`,
        );
      }

      // QUI-999: destinations for the replacement lines. A line that already
      // existed keeps its legacy (NULL) or chosen destination; new lines get
      // the matrix default.
      const previousSaleByKey = new Map<
        string,
        { fulfillment_destination?: string | null }
      >();
      for (const prev of order.order_items ?? []) {
        if (prev.cancelled_at) continue;
        previousSaleByKey.set(
          `${prev.product_id ?? 'null'}:${prev.product_variant_id ?? 'null'}`,
          prev as { fulfillment_destination?: string | null },
        );
      }
      const updateLineDestinations = await resolveLineDestinations(
        tx,
        order.store_id,
        dto.items.map((item) => ({
          ...item,
          requested: item.fulfillment_destination ?? null,
        })),
        { previous: previousSaleByKey, orderId: id },
      );

      const inventoryPolicy = await this.stockValidator!.resolveInventoryPolicy(order.store_id, tx);
      const allowOversell = inventoryPolicy.allowOversell === true;
      const shortages = await this.stockValidator!.assertLinesAvailable(
        dto.items.flatMap((item, index) =>
          item.product_id != null && this.lineNeedsOwnStockDemand(
            updateProductsById.get(item.product_id)?.product_type,
            updateLineDestinations[index]?.destination,
          )
            ? [{
                product_id: item.product_id,
                product_variant_id: item.product_variant_id,
                quantity: Math.max(0, Number(tierSnapshots[index]?.stock_units_consumed ?? weightStockUnits[index] ?? 0)) || item.quantity,
                product_name: item.product_name,
              }]
            : [],
        ),
        { orderId: id, tx, allowOversell },
      );
      if (shortages.length > 0) stockWarnings.push(...shortages);

      // Se liberan las reservas POR REFERENCIA, no adivinando la bodega.
        // Antes se resolvía `getDefaultLocationForProduct` —la bodega con más
        // disponible HOY— y se liberaba ahí; pero el POS reserva repartido en
        // varias bodegas (slices del asignador), así que la porción de la otra
        // bodega quedaba huérfana: 14 unidades bloqueadas para una orden de 10,
        // sin nada que las liberara. `releaseReservationsByReference` lee las
        // filas reales de `stock_reservations`, cubre todas las bodegas y corre
        // DENTRO de la transacción, así que un fallo revierte el update completo
        // en vez de dejarlo a medias con un warn.
      await this.stockLevelManager.releaseReservationsByReference(
        'order',
        id,
        'cancelled',
        tx,
      );

      // Delete existing items. P0-4: primero el desglose fiscal (FK
      // `order_item_taxes_order_item_id_fkey` requerida, sin `onDelete`),
      // dentro de esta misma tx; se recrea anidado en cada línea de abajo.
      await this.assertOrderLinesNotLockedInTx(tx, id);
      await this.deletePersistedTaxBreakdown(tx, id);
      await this.deleteOrderItemsMappingLockInTx(tx, id);

      // Pre-resolve variant image S3 keys for items that have a variant
      const variantIds = dto.items
        .map((it) => (it.product_id ? it.product_variant_id : null))
        .filter((v): v is number => typeof v === 'number');
      const variantImageById = new Map<number, string | null>();
      if (variantIds.length) {
        // F-079 (minor, C.8): mismo fix que `updateOrderFromEditor` (Round 1
        // BLOCKER #3, ver más abajo `products: { store_id: storeId }`) — sin
        // el filtro por tienda, un `product_variant_id` de OTRA tienda
        // satisfacía la búsqueda y su imagen terminaba mezclada en la fila de
        // nuestra tienda (tirilla, remisión y cuenta QR). No mueve dinero; sí
        // cruza tenant.
        const variants = await tx.product_variants.findMany({
          where: {
            id: { in: Array.from(new Set(variantIds)) },
            products: { store_id: order.store_id },
          },
          include: { product_images: true },
        });
        for (const v of variants) {
          variantImageById.set(v.id, v.product_images?.image_url ?? null);
        }
      }

      // Hotfix G — the recreated lines keep their kitchen note (KDS,
      // comanda, production) unless the request sends a new one.
      const itemNotes = carryOverItemNotes(
        dto.items,
        (existingOrder?.order_items ?? []) as ItemNotePreviousRow[],
        keptByIndex,
      );

      // Create new items — una por una para anidar su `order_item_taxes`
      // (createMany no admite relaciones anidadas).
      for (const [index, item] of dto.items.entries()) {
        const planned = plannedLines[index];
        const tierSnap = tierSnapshots[index];
        const variant_image_url =
          item.product_id && item.product_variant_id
            ? variantImageById.get(item.product_variant_id) ?? null
            : null;
        const kept = keptByIndex.get(index);
        const overrideAudit = overrideAuditByIndex.get(index);
        const persistedIsPriceOverridden = kept
          ? (kept.is_price_overridden ??
            (item.is_price_overridden ?? Boolean(item.price_override_reason)))
          : (overrideAudit?.isPriceOverridden ?? false);
        const persistedOverrideReason = kept
          ? (kept.price_override_reason ?? item.price_override_reason)
          : persistedIsPriceOverridden
            ? (overrideAudit?.reason ?? item.price_override_reason)
            : undefined;
        const persistedOverriddenByUserId = kept
          ? (kept.price_overridden_by_user_id ?? undefined)
          : persistedIsPriceOverridden
            ? overrideAudit?.overriddenByUserId
            : undefined;
        await tx.order_items.create({
          data: {
            order_id: id,
            service_session_id: order.service_session_id ?? null,
            product_id: item.product_id || null,
            product_variant_id: item.product_id
              ? item.product_variant_id
              : null,
            product_name: item.product_name,
            description: item.description,
            notes: itemNotes[index],
            variant_sku: item.variant_sku,
            variant_attributes: item.variant_attributes,
            variant_image_url,
            quantity: item.quantity,
            unit_price: planned.unit_price,
            total_price: planned.total_price,
            tax_rate: planned.tax_rate ?? undefined,
            tax_amount_item: planned.tax_amount_item ?? undefined,
            order_item_taxes: this.toOrderItemTaxesCreate(planned),
            catalog_unit_price: item.catalog_unit_price,
            catalog_final_price: item.catalog_final_price,
            final_unit_price: planned.final_unit_price,
            is_price_overridden: persistedIsPriceOverridden,
            price_override_reason: persistedOverrideReason,
            price_overridden_by_user_id: persistedOverriddenByUserId,
            weight: item.weight,
            weight_unit: item.weight_unit,
            item_type:
              item.product_id != null
                ? updateProductsById.get(item.product_id)?.product_type ?? 'physical'
                : item.item_type || 'custom',
            // Multi-tarifa snapshot
            applied_price_tier_id: tierSnap?.tier_id ?? null,
            applied_price_tier_name_snapshot: tierSnap?.tier_name ?? null,
            stock_units_consumed:
              tierSnap?.stock_units_consumed ?? weightStockUnits[index] ?? null,
            price_unit_quantity: priceUnits.priceUnitByIndex[index] ?? null,
            order_item_options: this.toKeptOrderItemOptionsCreate(
              keptByIndex.get(index),
            ),
            ...(updateLineDestinations[index]?.destination
              ? {
                  fulfillment_destination:
                    updateLineDestinations[index]!.destination,
                  skip_kds: updateLineDestinations[index]!.skip_kds,
                }
              : {}),
            updated_at: new Date(),
          },
        });
      }

      for (const bookingId of replacementBookingIds) {
        const linked = await tx.bookings.updateMany({
          where: { id: bookingId, store_id: order.store_id, OR: [{ order_id: id }, { order_id: null }] },
          data: { order_id: id, updated_at: new Date() },
        });
        if (linked.count !== 1) throw new VendixHttpException(ErrorCodes.SERVICE_BOOKING_001);
      }

      // QUI-1089 — reservas nuevas de las líneas agendadas en el carrito.
      // Si una falla (estación u horario tomado), la transacción revierte
      // también las líneas: la orden queda como estaba.
      // The lines were recreated: the kept bookings point to their new rows
      // (`cart_item_id`, read by the POS) before the new ones are created.
      if (this.orderLineBookings && (newLineBookingItems.length > 0 || retainedBookingIds.length > 0)) {
        const recreatedItems = await tx.order_items.findMany({
          where: { order_id: id, cancelled_at: null },
          select: { id: true, product_id: true, product_variant_id: true },
        });
        const orderItemIdByLine = pairLinesToOrderItems(dto.items, recreatedItems);
        await this.orderLineBookings.relinkKeptBookings(tx, {
          storeId: order.store_id,
          orderId: id,
          links: dto.items.flatMap((item, index) =>
            typeof item.booking_id === 'number' && orderItemIdByLine[index] != null
              ? [{ bookingId: item.booking_id, orderItemId: orderItemIdByLine[index]! }]
              : [],
          ),
        });
        if (newLineBookingItems.length > 0) {
          createdLineBookingIds = await this.orderLineBookings.createForOrder(tx, {
            storeId: order.store_id,
            orderId: id,
            customerId: order.customer_id,
            lines: matchLineBookingsToOrderItems(dto.items, recreatedItems),
          });
        }
      }

      await this.followUnpaidTotal(tx, id, order.store_id, grandTotal);
      // Update order totals
      await tx.orders.update({
        where: { id },
        data: {
          subtotal_amount: subtotal,
          tax_amount: taxAmount,
          discount_amount: discountAmount,
          grand_total: grandTotal,
          service_version: { increment: 1 },
          updated_at: new Date(),
        },
      });

      // Reserve stock for new items
      const updatedOrder = await tx.orders.findUnique({
        where: { id },
        include: {
          order_items: {
            where: { cancelled_at: null },
            include: {
              products: { select: { id: true, track_inventory: true } },
              product_variants: { select: { track_inventory_override: true } },
            },
          },
        },
      });

      for (const item of updatedOrder?.order_items || []) {
        // QUI-999: `production` lines never reserve their own stock; `stock`
            // lines of a prepared product do (the matrix sells them from stock).
            if (!item.product_id || !lineConsumesOwnStock(item) ||
              (item.item_type === 'prepared' && (item as { fulfillment_destination?: string | null }).fulfillment_destination !== 'stock') ||
              item.item_type === 'service' ||
            !this.stockValidator!.resolveEffectiveTracking(
              item.products ?? { track_inventory: false },
              item.product_variants ?? undefined,
            )) continue;
        await this.reserveOrderItemStrict(item, id, order.store_id, undefined, tx, allowOversell);
      }

      await this.orderHistoryService?.recordChanges(tx, {
        orderId: id,
        storeId: order.store_id,
        organizationId:
          RequestContextService.getContext()?.organization_id ?? null,
        before: auditBefore ?? null,
        origin: 'order_items_update',
      });
      await recordItemPriceOverrides(this.orderHistoryService, tx, {
        orderId: id,
        storeId: order.store_id,
        organizationId:
          RequestContextService.getContext()?.organization_id ?? null,
        origin: 'order_items_update',
        items: updatedOrder?.order_items,
        edit: {
          previousItems: existingOrder?.order_items ?? [],
          actorUserId: ctx?.user_id,
        },
      });

      // Return updated order with all includes
      return tx.orders.findFirst({
        where: { id },
        include: {
          stores: { select: { id: true, name: true, store_code: true } },
          order_items: {
            include: {
              products: {
                include: {
                  product_images: {
                    where: { is_main: true },
                    take: 1,
                  },
                },
              },
              product_variants: true,
            },
          },
          addresses_orders_billing_address_idToaddresses: true,
          addresses_orders_shipping_address_idToaddresses: true,
          payments: true,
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
        },
      });
    }, serviceOrderTxOptions(order.service_session_id)).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'P2034') {
        throw new ConflictException('La orden o el presupuesto cambió durante la actualización; recarga y vuelve a intentar.');
      }
      throw error;
    });
    // QUI-1089: "Nueva Reserva" only once the bookings are committed.
    await this.orderLineBookings?.announceCreated(createdLineBookingIds, this.prisma);
    if (cancelledLineBookingIds.length > 0) {
      await this.orderLineBookings?.announceCancelledTables(cancelledLineBookingIds, this.prisma);
    }
    // QUI-995: lines added or removed -> re-sync the linked production orders.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: id },
    );
    await this.requestKitchenAfterEdit(order.store_id, id, options.by_agent ? 'vex' : 'counter');
    return stockWarnings.length > 0
      ? { ...finalOrder, stock_warnings: stockWarnings }
      : finalOrder;
  }

  /**
   * CP-POS-CREAR-EDITAR-COBRAR-001 — C.1/C.2/C.3 · updateOrderFromEditor
   *
   * Editor atómico de negocio. Reemplaza items, cliente, notas, dirección,
   * método/rate/costo de envío, promoción y cupón en UNA transacción.
   *
   * NO edita: state, payment_status, payment_form, credit_type, installments,
   * serial_numbers, inventory_committed_at_fire, skip_kds, table_session_id,
   * table_id, cash_register_session_id, store_id, allow_oversell.
   *
   * El cobro siempre va por `OrderFlowService.payOrder` (POST /flow/pay),
   * que es la máquina de estados canónica existente. El editor deja la orden
   * en `created` (o `draft` si ya estaba en draft) y devuelve la fila
   * hidratada completa para que la UI dispare Cobrar sin navegar a detalle.
   *
   * Invariantes:
   *  1. Customer del store: 403 `ORD_EDIT_CUSTOMER_STORE_MISMATCH_001` si
   *     `customer_id` no pertenece a `store_users` del store del contexto.
   *  2. Claim atómico: `updateMany({ where: { id, store_id, state IN ('created','draft') } })`
   *     con count=0 → 409 `ORD_EDIT_INVALID_STATE_001`. Evita lost updates
   *     si dos operadores editan la misma orden a la vez.
   *  3. Pricing server-owned: subtotal/tax/discount/total se recalculan con
   *     `PromotionEngineService.quoteDiscounts` + `CouponsService.validate`
   *     + recálculo de envío. El cliente nunca es fuente de verdad.
   *  4. Shipping válido: dirección/método/rate pertenecen al store y la
   *     combinación es legal para `delivery_type`. Costo enviado vs calculado
   *     con tolerancia 0.01.
   *  5. Stock para `created`: `SellableStockAllocator.allocateForLine` cubre
   *     cada línea. Shortfall → 409 `POS_STOCK_INSUFFICIENT_001`.
   *  6. Reservas: para `created` libera las reservas activas por referencia
   *     antes de validar el nuevo stock y reserva de nuevo. Para `draft` no
   *     crea reservas (la promoción a `created` ocurre en `flow/pay`).
   *  7. Cupón: `coupons.current_uses` se ajusta UNA vez si el código
   *     cambió, sólo si la orden ya era `created`. Para `draft` la snapshot
   *     queda pendiente y el cobro se encarga de consumir.
   *  8. Promociones: se borran y reinsertan las filas `order_promotions`
   *     dentro de la transacción, después de recotizar el motor.
   *  9. Audit: `order.editor.updated` se emite DESPUÉS del commit.
   *     `order.editor.pricing_failed` y `order.stock_reservation_failed`
   *     se emiten con snapshot seguro (sin secrets ni datos sensibles).
   */
  async updateOrderFromEditor(orderId: number, dto: UpdateOrderEditorDto) {
    this.assertNoNewDraftOptions(dto.items);
    // PR #1004: Insumo y Uso interno nunca se venden (mismo guard que el create).
    await assertSaleNatureLines(this.prisma, dto.items);
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const userId: number = context?.user_id ?? 0;
    const requestId = context?.request_id;

    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // 1) Scoped lookup: si la orden no pertenece al store del contexto, el
    //    findFirst scoped por StorePrismaService devuelve null y respondemos
    //    404 sin filtrar IDs.
    const existingOrder = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
    });

    if (!existingOrder) {
      throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    }

    assertNoActiveFinancialSplit(existingOrder);

    // 2) State gate ANTES del claim atómico. Una orden cancelada/refunded/
    //    shipped nunca debe mutar metadata vía el editor.
    if (
      existingOrder.state !== 'created' &&
      existingOrder.state !== 'draft'
    ) {
      throw new VendixHttpException(ErrorCodes.ORD_EDIT_NOT_ALLOWED_001);
    }

    // ADR-07: protege ambos escritores de ítems con la misma regla.
    await this.assertTableOrderEditable(orderId, storeId);
    await this.assertNotContinuedElsewhere(orderId, existingOrder);
    await this.assertOrderNotInvoiceLocked(orderId);
    await this.assertNoEditorPlanBookings(storeId, dto.items);

    const isDraft = existingOrder.state === 'draft';

    // 2.5) CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 · idempotency short-circuit.
    //
    // If the caller passed an `idempotency_key` (web POS, mobile POS, batch
    // job), look up the most recent `audit_logs` row carrying the same key
    // for `action='order.editor.updated'`. If found, return the persisted
    // full Order without touching the claim / pricing / stock / coupon
    // pipeline. This is the defense-in-depth against double-clicks and
    // network retries: the FIRST call wins, the SECOND call returns the
    // cached response.
    //
    // The audit row is written AFTER commit (step 16), so by construction
    // the cache lookup only fires for an edit that has already committed.
    // A failed/rolled-back edit never produces an audit row, so a retry
    // that arrives AFTER the rollback correctly re-enters the pipeline.
    if (dto.idempotency_key) {
      const cached = await this.prisma.audit_logs.findFirst({
        where: {
          resource: 'orders',
          resource_id: orderId,
          action: 'order.editor.updated',
          metadata: {
            path: ['idempotency_key'],
            equals: dto.idempotency_key,
          } as any,
        },
        orderBy: { created_at: 'desc' },
        select: { id: true, created_at: true },
      });
      if (cached) {
        this.logger.log(
          `[editor] idempotency hit for key=${dto.idempotency_key} order=${orderId}; short-circuiting to cached response`,
        );
        return await this.findOne(orderId);
      }
    }

    // QUI-1259: el saldo, las cuotas y la CxC de un crédito no siguen al total.
    // Después de la idempotencia: repetir una edición ya guardada no se rechaza.
    await this.orderFlowService.assertNoCreditAbono(
      this.prisma,
      orderId,
      storeId,
      ErrorCodes.ORD_EDIT_CREDIT_PAID_001,
    );

    // 3) Customer del store. Backend es autoritativo: si el frontend manda un
    //    customer_id que no pertenece a este store, falla ANTES del claim
    //    atómico para no contaminar la fila.
    //
    // CP-POS-MODAL-SCOPE-001 / Phase C.3 — escape hatch:
    //   `pos.allow_anonymous_sales=true` permite que `customer_id` llegue como
    //   `null` y la edición se guarde como venta anónima. La política de
    //   ecommerce (`checkout.require_customer_data`) sigue activa para el
    //   storefront; este atajo es POS-only.
    if (dto.customer_id == null) {
      const settings = await this.prisma.store_settings.findFirst({
        where: { store_id: storeId },
        select: { settings: true },
      });
      const pos = (settings?.settings as any)?.pos ?? {};
      const allowAnonymous = pos?.allow_anonymous_sales === true;
      // QUI-737 (B.4) — el modo alias es otra salida legítima de "sin cliente":
      // falta que `customer_alias` viaje en el PATCH. Sin esto, un editor con
      // `{customer_id:null, customer_alias:'Mesa 5'}` seguiría lanzando
      // POS_CUSTOMER_REQUIRED_001 aunque la tienda tenga `allow_alias_sales`.
      const allowAlias = pos?.allow_alias_sales === true;
      const hasAlias = !!dto.customer_alias;
      if (!allowAnonymous && !(allowAlias && hasAlias)) {
        throw new VendixHttpException(
          ErrorCodes.POS_CUSTOMER_REQUIRED_001,
        );
      }
    }

    const storeMembership =
      dto.customer_id != null
        ? await this.prisma.store_users.findFirst({
            where: { store_id: storeId, user_id: dto.customer_id },
            select: { id: true },
          })
        : null;
    if (dto.customer_id != null && !storeMembership) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_CUSTOMER_STORE_MISMATCH_001,
      );
    }

    // 4) Validar items: cada item debe tener un producto/variante que exista
    //    en el store. La búsqueda es scoped por `store_id` vía StorePrismaService
    //    para que un id de OTRA tienda no satisfaga la validación.
    const productIds = Array.from(
      new Set(
        dto.items
          .map((item) => item.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    if (productIds.length > 0) {
      const productRows = await this.prisma.products.findMany({
        where: { id: { in: productIds }, store_id: storeId },
        select: { id: true, requires_station: true, product_type: true },
      });
      const found = new Set(productRows.map((p) => p.id));
      const missing = productIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.PROD_FIND_001,
          undefined,
          { missing_product_ids: missing },
        );
      }
      const requiredStationProducts = new Set(productRows.filter((p) => p.requires_station).map((p) => p.id));
      for (const item of dto.items) {
        if (item.product_id && requiredStationProducts.has(item.product_id)) {
          if (item.quantity !== 1 || (!keepsBooking(item.booking) && (!item.booking?.date || !item.booking.start_time || !item.booking.end_time || (!item.booking.booking_id && !item.booking.station_id)))) {
            throw new VendixHttpException(ErrorCodes.STATION_012, 'El servicio requiere una reserva y estación para cada unidad.');
          }
          if (!this.allocationCoordinator) throw new VendixHttpException(ErrorCodes.STATION_012);
        }
      }
    }

    // 5) Multi-tarifa: revalida permission + recalcula snapshots si las nuevas
    //    líneas traen applied_price_tier_id.
    const tierSnapshots = await resolveTierSnapshotsForItems(
      this.prisma,
      dto.items,
      context,
      () => this.savedOrderLines(orderId),
    );
    // PESO legado: unidades de stock de cada pesada, calculadas por el
    // servidor con la unidad de stock del producto (nunca 0 con peso > 0).
    // La presentación de la tarifa manda; esto solo llena las pesadas.
    const weightStockUnits = await resolveWeightLinesStockUnits(
      this.prisma,
      dto.items,
      this.logger,
    );

    // 6) F4 — la compuerta de IVA corre en el paso 11, sobre el impuesto que
    //    resuelve el SERVIDOR (P0-1), no sobre el `tax_amount_item` del DTO.

    // 7) Precio por N unidades de stock: misma corrección que create/update.
    const priceUnits = await normalizePriceUnitLines(
      this.prisma as any,
      dto.items,
      {
        isPresentationAtIndex: (index) =>
          resolvePackSize(
            tierSnapshots[index]?.units_per_package,
            tierSnapshots[index]?.override_units_per_package,
          ) > 1,
      },
    );

    // 7b) La caja leída con su código la cobra el servidor a su precio.
    const presentationShelf = await this.applyScannedPresentationPrices(
      storeId,
      dto.items,
      tierSnapshots,
      orderId,
    );

    // 8) Shipping validation (precio, método, rate, dirección). El servidor
    //    calcula el costo a partir de la dirección + método + items, y el
    //    cliente puede traer un `shipping_cost` para mostrar UI; si difiere
    //    en más de 0.01, rechaza con `ORD_EDIT_INVALID_SHIPPING_001`.
    //
    // F-FLETE — la base NO puede ser 0 incondicional. `shippingCost` arranca
    // en 0 y aterriza en `:3071` (`shipping_cost: dto.shipping_cost ??
    // shippingCost`) y en el `grandTotal` de `:2292`. Cuando el DTO no dice
    // NADA de envío — el caso normal al reabrir un borrador para tocarle una
    // línea — ese 0 se persistía y se restaba del total: la orden perdía su
    // flete sin que nadie lo pidiera y el POS respondía "Orden actualizada
    // correctamente". Una omisión significa "sin cambio", igual que en
    // `delivery_type`/ids (`:3066-3070`), no "ponlo en cero".
    let shippingCost = 0;
    let resolvedShippingRateId: number | null = null;
    let resolvedDeliveryType: order_delivery_type_enum | null = null;
    let manualShippingCharge: Awaited<ReturnType<ShippingTaxService['chargeForRate']>> | null = null;
    // pos-envio-flujo — datos del evento `shipping_price_overridden`.
    let manualShippingAudit: PosManualShippingAudit | null = null;

    // El DTO declara que la orden deja de tener envío: entonces sí, cero.
    const dtoDropsShipment =
      dto.delivery_type === order_delivery_type_enum.dine_in ||
      (dto.delivery_type === order_delivery_type_enum.pickup &&
        !dto.shipping_method_id);
    const customShippingWithoutRate =
      dto.manual_shipping_price != null && dto.shipping_rate_id == null;

    // Hotfix pos-direccion-cliente (P2): el precio de envío a mano exige
    // `store:pos:shipping_price_override` (owner, admin, manager y supervisor por defecto).
    if (dto.manual_shipping_price != null) {
      this.requireShippingPriceOverridePermission();
    }
    if (dto.manual_shipping_price != null &&
      (!dto.shipping_method_id || dtoDropsShipment)) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
        'Selecciona un método de envío activo para aplicar el costo manual.',
      );
    }
    if (
      customShippingWithoutRate &&
      (
        typeof dto.shipping_method_id !== 'number' ||
        !Number.isInteger(dto.shipping_method_id) ||
        dto.shipping_method_id <= 0 ||
        typeof dto.manual_shipping_price !== 'number' ||
        !Number.isFinite(dto.manual_shipping_price) ||
        dto.manual_shipping_price < 0 ||
        dto.manual_shipping_price !== roundMoney(dto.manual_shipping_price)
      )
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
        'La tarifa personalizada requiere un método válido y un monto de hasta dos decimales.',
      );
    }

    if (
      !dto.shipping_method_id &&
      dto.shipping_cost === undefined &&
      !dtoDropsShipment
    ) {
      // Sin método (no hay nada que recalcular), sin costo del cliente (el
      // guard de tolerancia de `:2056` no aplica) y sin bajarle el carril:
      // se conserva el flete ya persistido.
      const persisted = Number(existingOrder.shipping_cost ?? 0);
      shippingCost = Number.isFinite(persisted) && persisted > 0 ? persisted : 0;
    }

    if (dto.shipping_method_id && !dtoDropsShipment) {
      const method = await this.prisma.shipping_methods.findFirst({
        where: { id: dto.shipping_method_id, store_id: storeId, is_active: true },
      });
      if (!method) {
        throw new VendixHttpException(ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001);
      }

      resolvedDeliveryType =
        method.type === 'pickup'
          ? order_delivery_type_enum.pickup
          : order_delivery_type_enum.home_delivery;

      // POS alias deliveries own an orphan address persisted on the SAME
      // draft. The editor intentionally does not send it as a customer
      // address (there is no customer); reuse only that already-linked row.
      // Never let a new alias borrow a formal customer's address.
      const editingExistingAlias =
        dto.customer_id == null && !!dto.customer_alias?.trim() &&
        existingOrder.customer_id == null && !!existingOrder.customer_alias;
      if (editingExistingAlias && dto.shipping_address_id != null &&
          dto.shipping_address_id !== existingOrder.shipping_address_id) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
          'La dirección del alias no pertenece a esta orden.',
        );
      }
      const shippingAddressId = resolvedDeliveryType === order_delivery_type_enum.pickup
        ? null
        : dto.shipping_address_id ??
          (editingExistingAlias ? existingOrder.shipping_address_id : null);

      if (
        (resolvedDeliveryType === order_delivery_type_enum.home_delivery ||
          dto.delivery_type === 'home_delivery' ||
          dto.delivery_type === 'direct_delivery') &&
        !shippingAddressId
      ) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
          'La entrega a domicilio requiere una dirección asociada a la orden.',
        );
      }

      // Paso 2 (unificación de envío) — dirección + líneas del carrito para
      // el cálculo único, compartida por la tarifa explícita Y el
      // auto-cálculo. Antes la rama de tarifa explícita ni siquiera
      // resolvía dirección, así que nunca pasaba por el umbral de envío
      // gratis, el costo por unidad ni la distancia
      // (`vendix-shipping-distance-pricing`).
      let shippingAddressForCalc: {
        country_code: string;
        address_line1?: string;
        state_province?: string;
        city?: string;
        postal_code?: string;
        latitude?: number;
        longitude?: number;
      } | null = null;
      let itemsForShippingCalc: Array<{
        product_id: number;
        quantity: number;
        price: number;
        weight?: number;
        product_type?: string;
      }> = [];
      if (shippingAddressId) {
        // La dirección debe pertenecer al customer_id del editor — sin esto
        // un operador con acceso al store podría leer o grabar la dirección
        // de cualquier cliente que comparta tienda (Round 1, blocker 8).
        const address = await this.prisma.addresses.findFirst({
          where: {
            id: shippingAddressId,
            store_id: storeId,
            user_id: editingExistingAlias ? null : dto.customer_id,
          },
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
        if (!address?.country_code) {
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
            'La dirección de entrega ya no pertenece a esta orden y tienda. Selecciona otra dirección.',
          );
        }
        if (address?.country_code) {
          shippingAddressForCalc = {
            country_code: address.country_code,
            address_line1: address.address_line1 || undefined,
            state_province: address.state_province || undefined,
            city: address.city || undefined,
            postal_code: address.postal_code || undefined,
            latitude:
              address.latitude != null ? Number(address.latitude) : undefined,
            longitude:
              address.longitude != null
                ? Number(address.longitude)
                : undefined,
          };
          itemsForShippingCalc = dto.items
            .filter((it): it is typeof it & { product_id: number } =>
              typeof it.product_id === 'number',
            )
            .map((it) => ({
              product_id: it.product_id,
              quantity: Number(it.quantity || 0),
              // Round 3 MAJOR #7 — server-owned price. Trusting the client
              // `total_price` (or anything the operator typed in the editor)
              // lets a manipulated row bias the shipping calculator; here we
              // derive the price the shipping calculator needs from
              // `final_unit_price × quantity` so the rate the server picks
              // never depends on a client-supplied total. The original
              // `total_price` is still accepted by the rest of the editor
              // (recomputed server-side in step 11).
              price:
                Number(it.final_unit_price ?? it.unit_price ?? 0) *
                Number(it.quantity || 0),
              weight: it.weight ? Number(it.weight) : undefined,
              product_type: (it as any).product_type,
            }));
        }
      }

      if (customShippingWithoutRate) {
        // Opción explícita del POS cuando no hay cotización seleccionable:
        // el importe es bruto, no lleva copia fiscal y no se reintenta cotizar.
        shippingCost = roundMoney(dto.manual_shipping_price!);
        manualShippingAudit = {
          calculated_cost: null,
          manual_input: dto.manual_shipping_price!,
        };
      } else if (method.type === 'pickup') {
        if (dto.manual_shipping_price != null) {
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
            'El retiro en tienda debe usar el costo de una tarifa configurada.',
          );
        }
        const pickupOptions = await this.shippingCalculatorService.quotePickupRates(
          storeId,
          method.id,
        );
        const pickupOption = dto.shipping_rate_id != null
          ? pickupOptions.find((option) => option.rate_id === dto.shipping_rate_id)
          : pickupOptions[0];
        if (!pickupOption) {
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
            'Selecciona una tarifa de recogida activa para actualizar el envío.',
          );
        }
        resolvedShippingRateId = pickupOption.rate_id;
        shippingCost = Number(pickupOption.cost);
      } else if (dto.shipping_rate_id) {
        const rate = await this.prisma.shipping_rates.findFirst({
          where: {
            id: dto.shipping_rate_id,
            shipping_method_id: method.id,
            is_active: true,
            shipping_zone: { is_active: true, OR: [{ store_id: storeId }, { is_system: true, store_id: null }] },
          },
        });
        if (!rate) {
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
            'Shipping rate does not belong to the selected method',
          );
        }
        resolvedShippingRateId = rate.id;

        // Paso 2 — la tarifa explícita ahora pasa por el mismo cálculo
        // único que el auto-cálculo (umbral de envío gratis, costo por
        // unidad, distancia y agregado del impuesto) en vez del atajo
        // `chargeForRate(base_cost)`, que ignoraba todo lo anterior.
        const quoted = shippingAddressForCalc
          ? await this.shippingCalculatorService.quoteRateGross(
              storeId,
              rate.id,
              itemsForShippingCalc,
              shippingAddressForCalc,
            )
          : null;
        if (quoted != null) {
          shippingCost = quoted;
        } else {
          // Fallback (Paso 14 histórico) — sin dirección resoluble en el
          // DTO, o la tarifa no apareció entre las opciones calculadas
          // (specs viejos sin `ShippingCalculatorService` real, o la zona
          // ya no cubre la dirección): cobra el BRUTO sobre `base_cost` vía
          // `chargeForRate`; sin `chargeForRate` (dobles viejos de specs)
          // ⇒ `base_cost` tal cual.
          shippingCost =
            this.shippingTaxService &&
            typeof this.shippingTaxService.chargeForRate === 'function'
              ? (
                  await this.shippingTaxService.chargeForRate(
                    null,
                    rate.id,
                    Number(rate.base_cost),
                    { store_id: storeId },
                  )
                ).gross
              : Number(rate.base_cost);
        }
        if (dto.manual_shipping_price != null) {
          if (quoted == null || !this.shippingTaxService) {
            throw new VendixHttpException(
              ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
              'La tarifa ya no cubre esta dirección. Vuelve a calcular el envío.',
            );
          }
          manualShippingCharge = await this.shippingTaxService.chargeForRate(
            null, rate.id, dto.manual_shipping_price, { store_id: storeId },
          );
          shippingCost = manualShippingCharge.gross;
          manualShippingAudit = {
            calculated_cost: quoted,
            manual_input: dto.manual_shipping_price,
          };
        }
      } else if (shippingAddressForCalc) {
        // Auto-calcular si no hay rate explícito.
        const options = await this.shippingCalculatorService.calculateRates(
          storeId,
          itemsForShippingCalc,
          shippingAddressForCalc,
        );
        const match = options.find((o) => o.method_id === method.id);
        if (match) {
          resolvedShippingRateId = match.rate_id;
          shippingCost = Number(match.cost);
        }
      }
    }

    // MAJOR (Round 1, #8): `billing_address_id` debe pertenecer al
    // `customer_id` del editor. Sin esto, un operador podría cambiar la
    // dirección de facturación a una dirección de OTRO cliente del store y
    // terminar facturando a nombre equivocado.
    if (dto.billing_address_id) {
      const billingOwner = await this.prisma.addresses.findFirst({
        where: {
          id: dto.billing_address_id,
          user_id: dto.customer_id,
        },
        select: { id: true },
      });
      if (!billingOwner) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
          'billing_address_id does not belong to the selected customer',
        );
      }
    }

    if (
      dto.shipping_cost !== undefined &&
      differsByAtLeastCents(dto.shipping_cost, shippingCost, 2)
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_EDIT_INVALID_SHIPPING_001,
        'Client shipping_cost differs from server-calculated cost',
        {
          client_shipping_cost: dto.shipping_cost,
          server_shipping_cost: shippingCost,
          tolerance: 0.01,
        },
      );
    }

    // 8b) Copia del impuesto del envío (contrato shipping-rate-tax):
    //  - DTO sin nada de envío ⇒ `undefined`: se conservan costo y copia.
    //  - `dtoDropsShipment` ⇒ copia vacía (y `shipping_rate_id` null abajo).
    //  - Método + tarifa (explícita o calculada) ⇒ copia NUEVA con la
    //    configuración vigente de la tarifa. El guard de tolerancia de arriba
    //    asegura que el costo es el de la tarifa (no hay costo manual aquí).
    //  - Método sin tarifa, o solo `shipping_cost` ⇒ copia vacía.
    //  - Método, tarifa y costo IGUALES a los persistidos ⇒ `undefined`: se
    //    conserva la copia congelada aunque la tarifa haya cambiado su
    //    impuesto después de la venta (editar una nota no refactura el envío).
    const persistedShippingCents = Math.round(
      Number(existingOrder.shipping_cost ?? 0) * 100,
    );
    const effectiveShippingCost = dto.shipping_cost ?? shippingCost;
    const shippingUnchanged =
      !customShippingWithoutRate &&
      !dtoDropsShipment &&
      Math.round(Number(effectiveShippingCost ?? 0) * 100) ===
        persistedShippingCents &&
      (dto.shipping_method_id
        ? dto.shipping_method_id === existingOrder.shipping_method_id &&
          (resolvedShippingRateId ?? null) ===
            (existingOrder.shipping_rate_id ?? null)
        : true);
    // Paso 5 (B1+B2) — regla única del impuesto del envío. El guard de
    // tolerancia de arriba asegura que el costo es el de la tarifa, así
    // que `rateCost` es el costo del servidor y un método con tarifa
    // siempre re-deriva su snapshot. `undefined` ⇒ se conserva la actual.
    const manualSnapshot = manualShippingCharge && !shippingUnchanged
      ? await this.snapshotShippingTax(resolvedShippingRateId, shippingCost, storeId)
      : null;
    const shippingTaxUpdate = manualSnapshot
      ? {
          ...manualSnapshot,
          shipping_tax_is_inclusive: manualSnapshot.shipping_tax_amount > 0 && manualShippingCharge?.applies
            ? manualShippingCharge.reason === 'inclusive'
            : null,
        }
      : await this.resolveShippingTaxChange({
          shippingUnchanged,
          rateId: dtoDropsShipment ? null : resolvedShippingRateId,
          rateCost: dtoDropsShipment ? null : shippingCost,
          shippingCost,
          storeId,
        });

    // 9) Promotion quote: recotizamos server-side, NUNCA confiamos en
    //    `promotion_ids` como verdad. El motor decide qué aplica.
    let promotionDiscount = 0;
    // F1: descuento promocional por línea (índice de `dto.items`); null =
    // reparto por bruto (promoción de orden o sin desglose).
    let promotionByLine: number[] | null = null;
    let promotionSnapshots: { promotion_id: number; discount_amount: number }[] =
      [];
    // Casilla única de código: si `coupon_code` no es un cupón sino una
    // promoción, se cotiza como promoción manual y deja de tratarse como
    // cupón en el paso 10.
    const codeTarget = await this.promotionEngine.resolveDiscountCode(
      dto.coupon_code,
    );
    const codePromotionId =
      codeTarget.kind === 'promotion' ? codeTarget.promotion_id : null;
    const editorCategoryMap = new Map<number, number[]>();
    try {
      // Categorías reales de cada producto: sin ellas una promoción por
      // categoría cotizaba 0 al editar la orden.
      const editorProductIds = Array.from(
        new Set(
          dto.items
            .map((item) => Number(item.product_id))
            .filter((id) => Number.isFinite(id) && id > 0),
        ),
      );
      const editorCategoryRows = editorProductIds.length
        ? await this.prisma.product_categories.findMany({
            where: { product_id: { in: editorProductIds } },
            select: { product_id: true, category_id: true },
          })
        : [];
      for (const row of editorCategoryRows) {
        const list = editorCategoryMap.get(row.product_id) ?? [];
        list.push(row.category_id);
        editorCategoryMap.set(row.product_id, list);
      }
      const promotionInput = {
        customer_id: dto.customer_id,
        // La propia orden no cuenta contra los límites de uso al re-cotizarla.
        exclude_order_id: orderId,
        manual_promotion_ids: Array.isArray(dto.promotion_ids)
          ? dto.promotion_ids
          : [],
        // `line_id` = índice ORIGINAL en `dto.items` (antes del filtro): el
        // plan de líneas es 1:1 con `dto.items` y el reparto por línea (F1)
        // ubica cada descuento con él.
        items: dto.items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.product_id)
          .map(({ item, index }) => ({
            line_id: index,
            product_id: item.product_id as number,
            variant_id: item.product_variant_id ?? null,
            category_id: null,
            category_ids:
              editorCategoryMap.get(Number(item.product_id)) ?? null,
            unit_price: Number(item.final_unit_price ?? item.unit_price ?? 0),
            quantity: Number(item.quantity || 0),
            applied_price_tier_id: item.applied_price_tier_id ?? null,
            // Con empaque lo escribe el servidor; una lista de cliente va en `null`.
            stock_units_consumed:
              tierSnapshots[index]?.stock_units_consumed ?? null,
            weight: item.weight ?? null,
          })),
      };
      // Las promociones que la orden ya tenía se conservan como manuales al
      // re-cotizar, menos la de un código que el cajero quitó o cambió.
      const ownPromotionRows = await this.prisma.order_promotions.findMany({
        where: { order_id: orderId, discount_amount: { gt: 0 } },
        select: ORDER_PROMOTION_CODE_SELECT,
      });
      promotionInput.manual_promotion_ids = Array.from(
        new Set([
          ...promotionInput.manual_promotion_ids,
          ...keptOrderPromotionIds(ownPromotionRows, dto),
        ]),
      );
      const promotionQuote =
        codePromotionId != null
          ? (
              await this.promotionEngine.quoteWithPromotionCode(
                promotionInput,
                codePromotionId,
              )
            ).quote
          : await this.promotionEngine.quoteDiscounts(promotionInput);
      promotionDiscount = promotionQuote.total_discount || 0;
      promotionByLine = promotionDiscountByLine(
        promotionQuote,
        dto.items.length,
        (lineId) => (Number.isInteger(Number(lineId)) ? Number(lineId) : null),
      );
      promotionSnapshots = (promotionQuote.order_promotions_snapshot || []).map(
        (s) => ({
          promotion_id: s.promotion_id,
          discount_amount: Number(s.discount_amount || 0),
        }),
      );
    } catch (err) {
      this.logger.warn(
        `[editor] quoteDiscounts failed: ${(err as Error).message}`,
      );
      // El editor nunca devuelve éxito falso: si la cotización falla y el
      // cliente envió `promotion_ids` o un código de promoción, emitimos
      // auditoría y rechazamos.
      if (
        codePromotionId != null ||
        (Array.isArray(dto.promotion_ids) && dto.promotion_ids.length > 0)
      ) {
        await this.auditService.logCustom(
          userId,
          'order.editor.pricing_failed',
          AuditResource.ORDERS,
          {
            order_id: orderId,
            store_id: storeId,
            request_id: requestId,
            stage: 'promotion_quote',
            error: (err as Error).message,
            // NO logueamos ids de cupón, customer_id, ni secretos.
            item_count: dto.items.length,
          },
          orderId,
        );
        // El motivo concreto del código de promoción (otro día, sin cupo…)
        // llega tal cual al cajero.
        if (codePromotionId != null && err instanceof VendixHttpException) {
          throw err;
        }
        throw new VendixHttpException(ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001);
      }
    }


    // 11) Totales server-owned — ADR-05 (reescrito 2026-09-13, F-003/F-075
    //     blockers). El subtotal se compone desde la BASE (`unit_price`), no
    //     desde el bruto (`final_unit_price ?? unit_price`): sumar el
    //     impuesto encima de un bruto duplicaba el IVA en la cabecera
    //     (doble conteo estructural, F-003 blocker). Y el impuesto se
    //     recalcula server-side con la tarifa que el CATÁLOGO resuelve para
    //     líneas con `product_id` — `tax_amount_item` del DTO deja de decidir
    //     la cabecera para esas líneas (F-003: dos constructores web lo
    //     mandan por línea, dos por unidad; ninguna unidad es fiable). Las
    //     líneas SIN producto (custom/servicio manual) no tienen catálogo del
    //     que resolver una tasa: conservan `tax_amount_item` tal como hacía
    //     el editor antes de este cambio — cero regresión para esa
    //     población, sólo se corrige el multiplicador (ver abajo).
    //
    //     P0-1 / P0-4 (auditoría impuestos por producto): el impuesto de cada
    //     línea sale de UN solo resolve (`planServerOrderLine`) con las tasas
    //     del catálogo (asignaciones del producto; si no hay, la categoría
    //     declarada). Antes se despejaban las tasas INCLUIDAS sobre el
    //     `unit_price` NETO que manda el editor (bruto 11.900 ⇒ neto 10.000 ⇒
    //     «despeje» 8.403,36 + 1.596,64): el IVA caía por debajo del real.
    //     Ahora el bruto de partida es `final_unit_price` (o el precio de
    //     góndola del catálogo) y el neto nunca se vuelve a despejar.
    //     Este plan previo a la tx alimenta la compuerta F4; dentro de la tx
    //     se re-planifica con los snapshots persistidos (ADR-10) y ESE es el
    //     que se escribe y el que fija la cabecera.
    const editorProductIds = [
      ...new Set(
        dto.items
          .map((it) => (it.product_id != null ? Number(it.product_id) : null))
          .filter((id): id is number => id != null && id > 0),
      ),
    ];
    const editorRatesByProductId =
      editorProductIds.length > 0
        ? await this.resolveLineTaxesForOrder(editorProductIds)
        : new Map<number, ResolvedLineTax[]>();
    const editorDeclaredRows = await this.resolveDeclaredTaxCategories(
      Array.from(
        new Set(
          dto.items
            .map((it) => it.tax_category_id)
            .filter((cid): cid is number => typeof cid === 'number' && cid > 0),
        ),
      ),
      storeId,
      { rejectNonSales: true, orderId },
    );
    const editorShelfByIndex = await this.resolveCatalogShelfPrices(
      dto.items,
      editorRatesByProductId,
    );
    presentationShelf.forEach((price, index) => editorShelfByIndex.set(index, price));
    const planEditorLines = (
      candidates: PersistedOrderLineSnapshot[] | null,
      keptByIndex?: Map<number, PersistedOrderLineSnapshot>,
    ): PlannedOrderLine[] =>
      dto.items.map(
        (item, index) =>
          (candidates
            ? this.preservePersistedOrderLine(
                item,
                priceUnits.priceUnitByIndex[index],
                candidates,
                (prev) => keptByIndex?.set(index, prev),
              )
            : null) ??
          this.planServerOrderLine(
            item,
            priceUnits.priceUnitByIndex[index],
            editorRatesByProductId,
            editorDeclaredRows,
            editorShelfByIndex.get(index),
            'orders.updateOrderFromEditor',
          ),
      );
    let plannedEditorLines = planEditorLines(null);
    await this.assertSaleVatAllowed(
      dto.items.map((item, index) => ({
        product_id: item.product_id,
        tax_amount_item: plannedEditorLines[index].tax_amount_item,
      })),
    );
    let { subtotal: recalculatedSubtotal, tax: recalculatedTax } =
      this.sumPlannedOrderLines(plannedEditorLines);

    // 10) Coupon validation. Draft no consume `current_uses`; `created` lo
    //     ajusta una vez si el código cambió.
    let couponId: number | null = existingOrder.coupon_id ?? null;
    let couponDiscount = 0;
    let isLoyaltyReward = false;
    /** El cliente con el que va a quedar la orden: el dueño del premio. */
    const loyaltyCustomerId =
      dto.customer_id === null || dto.customer_alias != null
        ? (dto.customer_id ?? null)
        : (dto.customer_id ?? existingOrder.customer_id ?? null);
    // Cupón por línea (índice de `dto.items`); null = entre toda la venta.
    let couponByLine: number[] | null = null;
    const currentCode = (existingOrder.coupon_code || '').trim();
    const typedCode = codePromotionId != null ? '' : (dto.coupon_code || '').trim();
    // Los códigos se guardan en mayúsculas; el que la orden ya tiene se respeta tal cual.
    const requestedCode = typedCode === currentCode ? typedCode : typedCode.toUpperCase();
    const couponChanged = requestedCode !== currentCode;

    if (requestedCode) {
      try {
        // Contrato POS (owner 2026-09-28): el cupón se evalúa contra el BRUTO
        // (base + impuesto) del carrito recién planificado, no contra el
        // subtotal persistido; el descuento se traslada luego a la base.
        const remainingSubtotal = Math.max(
          0,
          this.grossOfPlannedLines(plannedEditorLines) - promotionDiscount,
        );
        // Lo que vale la línea (peso, docena, caja), no precio × cantidad.
        const lineGross = plannedEditorLines.map((line) =>
          this.grossOfPlannedLines([line]),
        );
        const linePromotion = resolveGrossPromotionByLine(lineGross, {
          promotionTotal: promotionDiscount,
          promotionByLine,
        });
        const couponLines = dto.items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.product_id);
        const cartItems = couponLines.map(({ item, index }) => ({
          product_id: item.product_id as number,
          variant_id: item.product_variant_id ?? null,
          quantity: Number(item.quantity || 0),
          weight: item.weight == null ? null : Number(item.weight),
          category_id: null,
          category_ids: editorCategoryMap.get(Number(item.product_id)) ?? null,
          line_total: lineGross[index],
          promotion_discount: linePromotion[index],
        }));
        const validation = await this.couponsService.validate(
          {
            code: requestedCode,
            cart_subtotal: remainingSubtotal,
            customer_id: dto.customer_id ?? existingOrder.customer_id ?? undefined,
            items: cartItems,
            store_id: storeId,
          } as any,
          {
            excludeOrderId: orderId,
            orderCouponId: existingOrder.coupon_id ?? null,
            orderState: existingOrder.state,
            keepInactiveUsedByOrder: !couponChanged,
            loyalty: { customer_id: loyaltyCustomerId },
          },
        );
        couponId = validation.coupon_id;
        isLoyaltyReward = validation.loyalty_reward_id != null;
        couponDiscount = roundMoney(
          Math.min(validation.discount_amount || 0, remainingSubtotal),
        );
        couponByLine = couponDiscountByLine(
          validation.discount_by_line,
          plannedEditorLines.length,
          (itemIndex) => couponLines[itemIndex]?.index,
        );
      } catch (err) {
        this.logger.warn(
          `[editor] coupon validation failed: ${(err as Error).message}`,
        );
        await this.auditService.logCustom(
          userId,
          'order.editor.pricing_failed',
          AuditResource.ORDERS,
          {
            order_id: orderId,
            store_id: storeId,
            request_id: requestId,
            stage: 'coupon_validation',
            // No logueamos el código del cupón — sólo su longitud.
            coupon_code_length: requestedCode.length,
            error: (err as Error).message,
          },
          orderId,
        );
        // QUI-1492 — por qué no sirve el premio se dice tal cual.
        if (err instanceof VendixHttpException && err.errorCode?.startsWith('LOYALTY_')) throw err;
        // Round 1 MAJOR #9: el error ya no se silencia — se traduce al código
        // de promoción/cupón inválido. La causa original viaja en `details`
        // para depuración sin filtrar PII.
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_PROMOTION_INVALID_001,
          undefined,
          { stage: 'coupon_validation', cause: (err as Error).message },
        );
      }
    } else if (couponChanged && currentCode) {
      // El cliente quitó el cupón. Limpiamos la referencia sin ajustar el
      // contador: el consumo se hizo en `flow/pay`, no en el editor.
      couponId = null;
      couponDiscount = 0;
    }

    // Contrato POS: el descuento (promoción + cupón, en bruto) se reparte por
    // línea, se traslada a la BASE y el impuesto se recalcula sobre la base
    // descontada. `tax_rate × total_price` reconstruye el impuesto PRE-descuento
    // (nunca filas ya descontadas), así que reeditar es idempotente.
    const grossDiscountTotal = roundMoney(promotionDiscount + couponDiscount);
    let discountAmount = 0;
    let editorLineDiscounts: number[] = [];
    const applyEditorDiscount = () => {
      const retaxed = this.applyGrossDiscountToPlannedLines(
        plannedEditorLines,
        grossDiscountTotal,
        {
          promotionTotal: promotionDiscount,
          promotionByLine,
          couponTotal: couponDiscount,
          couponByLine,
        },
      );
      plannedEditorLines = retaxed.lines;
      editorLineDiscounts = retaxed.discountByLine;
      recalculatedTax = retaxed.tax;
      discountAmount = retaxed.baseDiscount;
    };
    applyEditorDiscount();
    // F-081 (blocker): paridad con los dos carriles POS (`payments.service.ts`
    // `:3263`/`:3736`), que sí clampan a 0 — el editor no lo hacía.
    // Paso 5 (B1+B2): el total sale del helper único, con la propina
    // persistida (F-086): antes se perdía del `grand_total` al guardar.
    const editorShipping = dto.shipping_cost ?? shippingCost;
    const editorTip = Number(existingOrder.tip_amount ?? 0);
    const computeEditorGrandTotal = () =>
      this.computeOrderGrandTotal({
        subtotal: recalculatedSubtotal,
        tax: recalculatedTax,
        discount: discountAmount,
        shipping: editorShipping,
        tip: editorTip,
      });
    let grandTotal = computeEditorGrandTotal();

    // 12) Stock validation se ejecuta DENTRO de la transacción. Para
    //     cada línea con `track_inventory`, el asignador cubre la cantidad
    //     repartiendo entre bodegas. Shortfall → 409 + audit + throw.
    //
    //     La validación pre-flight sigue siendo importante para fallar ANTES
    //     de tocar la fila: la diferencia es que `tx` se inyecta al asignador
    //     para que la lectura del stock y la reserva vivan en la MISMA
    //     transacción (Round 1 MAJOR #12). El chequeo pre-flight conserva la
    //     verificación temprana de shortfall pero deja la reserva definitiva
    //     al camino `13d` dentro de la transacción.
    if (!isDraft) {
      // Round 3 MAJOR #10 — pre-flight used to issue one `products.findUnique`
      // per item (N+1) before the stock allocator even ran. A 30-line cart
      // became 30 round-trips for the products alone. We collapse the lookup
      // into a single batched query: pull `id` + `track_inventory` for every
      // distinct product id, then resolve each item from a Map.
      const productIds = Array.from(
        new Set(
          dto.items
            .map((it) => (typeof it.product_id === 'number' ? it.product_id : null))
            .filter((id): id is number => id !== null),
        ),
      );
      const productRows =
        productIds.length > 0
          ? await this.prisma.products.findMany({
              where: { id: { in: productIds }, store_id: storeId },
              select: { id: true, track_inventory: true },
            })
          : [];
      const trackInventoryByProduct = new Map<number, boolean>();
      for (const row of productRows) {
        trackInventoryByProduct.set(row.id, !!row.track_inventory);
      }

      for (const item of dto.items) {
        if (!item.product_id) continue;
        if (!trackInventoryByProduct.get(item.product_id)) continue;
        const allocation = await this.sellableStockAllocator.allocateForLine(
          storeId,
          item.product_id,
          item.product_variant_id,
          Number(item.quantity || 0),
        );
        if (allocation.shortfall > 0) {
          await this.auditService.logCustom(
            userId,
            'order.stock_reservation_failed',
            AuditResource.ORDERS,
            {
              order_id: orderId,
              store_id: storeId,
              request_id: requestId,
              stage: 'pre_flight',
              product_id: item.product_id,
              product_variant_id: item.product_variant_id ?? null,
              requested_quantity: Number(item.quantity || 0),
              shortfall: allocation.shortfall,
            },
            orderId,
          );
          throw new VendixHttpException(
            ErrorCodes.POS_STOCK_INSUFFICIENT_001,
            undefined,
            {
              product_id: item.product_id,
              variant_id: item.product_variant_id,
              requested: Number(item.quantity || 0),
              shortfall: allocation.shortfall,
            },
          );
        }
      }
    }

    const beforeTotals = {
      subtotal: Number(existingOrder.subtotal_amount),
      tax_amount: Number(existingOrder.tax_amount),
      discount_amount: Number(existingOrder.discount_amount),
      shipping_cost: Number(existingOrder.shipping_cost),
      grand_total: Number(existingOrder.grand_total),
      coupon_id: existingOrder.coupon_id,
      coupon_code: existingOrder.coupon_code,
      // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR #15.
      // Customer swaps were invisible in the audit timeline because
      // before/after totals only carried the money fields. Persist
      // `customer_id` on both sides so a re-enactment query can pin
      // the moment the order changed hands (legal & tax-relevant).
      customer_id: existingOrder.customer_id ?? null,
    };

    // 13) Transacción atómica: claim + replace items + order_promotions +
    //     cupón + reservas de stock + commit.
    // Flujos P1.3: a discount raised to or past a governed threshold is not
    // saved until its approval request is approved; then this same edit runs
    // once, as the requester. Edits that do not raise the discount pass.
    const discountGate: GateDecision =
      grossDiscountTotal > Number(existingOrder.discount_amount ?? 0) &&
      (await operationIsGoverned(this.prisma, 'order.discount'))
        ? await enforceApproval(this.prisma, {
            operation: 'order.discount',
            entity_type: 'order',
            entity_id: orderId,
            amount: grossDiscountTotal,
            context: {
              order_id: orderId,
              order_number: existingOrder.order_number,
              discount_amount: grossDiscountTotal,
              grand_total: grandTotal,
            },
            request: { method: 'updateOrderFromEditor', args: [orderId, dto] },
          })
        : { status: 'free' };

    const result = await this.prisma.$transaction(async (tx) => {
      // Historial de auditoría: foto previa a cualquier write del editor.
      const auditBefore = await this.orderHistoryService?.snapshot(tx, orderId, {
        lock: true,
      });
      // QUI-1259: con la orden ya bloqueada (`lock`), un abono recién entrado también rechaza.
      await this.orderFlowService.assertNoCreditAbono(
        tx,
        orderId,
        storeId,
        ErrorCodes.ORD_EDIT_CREDIT_PAID_001,
      );
      await consumeApproval(tx, discountGate);
      // 13-pre) ERR-07 / DB-14 — invariante "prepared + variantes exige
      //        variante". Mismo helper que `create` y `updateOrderItems`:
      //        una sola definición para que no vuelva a divergir.
      await assertVariantRequiredForPrepared(tx, dto.items);
      await this.assertServiceBudgetLimit(
        tx,
        orderId,
        storeId,
        roundMoney(grandTotal - Number(existingOrder.tip_amount ?? 0)),
      );
      await this.assertTotalNotBelowPaid(tx, orderId, storeId, grandTotal);

      // 13a) Claim atómico del estado. Si otro operador cambió la orden
      //      entre el findFirst y acá, count=0 → 409.
      //
      //      Round 1 MAJOR #6: el error genérico `ORD_EDIT_INVALID_STATE_001`
      //      perdía la distinción entre tres casos reales. Ahora leemos el
      //      estado real de la orden tras el fallo del claim y mapeamos:
      //        - pending / pending_payment / processing / shipped /
      //          delivered / finished / cancelled / refunded
      //            → `ORD_EDIT_NOT_ALLOWED_001` (la orden ya no es editable)
      //        - created / draft (race por microsegundos)
      //            → `ORD_EDIT_STATE_CHANGED_001` (otro operador ganó la
      //              carrera; pedirle al cliente que recargue)
      //        - cualquier otro estado inesperado
      //            → `ORD_EDIT_INVALID_STATE_001` (catch-all)
      const claim = await tx.orders.updateMany({
        where: {
          id: orderId,
          store_id: storeId,
          state: { in: ['created', 'draft'] as order_state_enum[] },
        },
        data: { updated_at: new Date() },
      });
      if (claim.count === 0) {
        const currentRow = await tx.orders.findFirst({
          where: { id: orderId, store_id: storeId },
          select: { state: true },
        });
        const currentState = currentRow?.state as order_state_enum | undefined;
        const lockedStates: order_state_enum[] = [
          'pending_payment',
          'processing',
          'shipped',
          'delivered',
          'finished',
          'cancelled',
          'refunded',
          'pending_delivery',
        ];
        if (currentState && lockedStates.includes(currentState)) {
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_NOT_ALLOWED_001,
            undefined,
            { state: currentState },
          );
        }
        if (currentState === 'created' || currentState === 'draft') {
          // El claim falló pero el estado sigue siendo editable: race pura
          // (otro editor ganó por microsegundos). Distinguido para que la
          // UI pueda mostrar "recargue" en vez de un error permanente.
          throw new VendixHttpException(
            ErrorCodes.ORD_EDIT_STATE_CHANGED_001,
          );
        }
        // Catch-all: la orden no existe, o el estado no está en el enum
        // conocido. Devolvemos el código genérico como red de seguridad.
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_INVALID_STATE_001,
          undefined,
          { state: currentState ?? null },
        );
      }

      // 13b) Reservas de stock (sólo si NO es draft). Se liberan las
      //      activas ANTES de reservar las nuevas.
      if (!isDraft) {
        await this.stockLevelManager.releaseReservationsByReference(
          'order',
          orderId,
          'cancelled',
          tx,
        );
      }

      // Round 3 MINOR #15 — `orders.currency` is intentionally NOT mutated
      // by the editor. The currency is fixed at order creation:
      //   `createOrderDto.currency || (await this.settingsService.getStoreCurrency())`
      // (see `createOrder` above), and the order_items that carry
      // monetary values all inherit that scale. Changing it mid-edit
      // would mean re-scaling every line total, tax, discount and
      // shipping cost to a different unit — that's a separate decision
      // (re-create the order, or migrate manually), not a side effect
      // of editing items. We document the choice rather than to over-write
      // it: a re-render of an existing order keeps the currency it was
      // created with.

      // 13c) Replace items. Antes del `deleteMany + createMany`, capturamos
      //      las filas existentes para MERGAR los campos que el DTO NO
      //      expone: KDS (`skip_kds`), seriales (`serial_numbers`,
      //      `serial_ids`) y `inventory_commumed_at_fire`. Sin esta
      //      preservación, una edición de una orden ya disparada a cocina
      //      borraba esos flags y el listener de KDS veía "skip_kds=true"
      //      — platos que ya estaban en cocina aparecían como no
      //      enviados.
      //
      //      Round 1 BLOCKER #5.
      const previousItems = await tx.order_items.findMany({
        where: { order_id: orderId, cancelled_at: null },
        include: { order_item_taxes: true, order_item_options: true },
      });

      // P0-4 / ADR-10 — plan definitivo: la línea persistida que vuelve sin
      // cambios conserva su snapshot fiscal; la nueva o cambiada se resuelve
      // contra el catálogo. La cabecera es Σ de ESTE plan.
      // N1 (PR #1003): mismo contrato que `PUT /items` — la línea que vuelve
      // sin cambios hereda sus adiciones y cambiar una con adiciones se
      // rechaza (OPT_DRAFT_LINE_LOCKED) antes de borrar nada.
      const editorCandidates = [
        ...(previousItems as unknown as PersistedOrderLineSnapshot[]),
      ];
      const keptByIndex = new Map<number, PersistedOrderLineSnapshot>();
      plannedEditorLines = planEditorLines(editorCandidates, keptByIndex);
      this.assertDraftOptionLinesUnchanged(
        editorCandidates,
        dto.items.filter((_, index) => !keptByIndex.has(index)),
      );
      ({ subtotal: recalculatedSubtotal, tax: recalculatedTax } =
        this.sumPlannedOrderLines(plannedEditorLines));
      applyEditorDiscount();
      grandTotal = computeEditorGrandTotal();
      const previousByKey = new Map<
        string,
        {
          skip_kds?: boolean | null;
          fulfillment_destination?: string | null;
          serial_numbers?: unknown;
          serial_ids?: number[] | null;
          inventory_committed_at_fire?: boolean | null;
          inventory_consumed_at_fire?: boolean | null;
          cost_price?: Prisma.Decimal | number | null;
          sale_unit_code_snapshot?: string | null;
          sale_quantity_snapshot?: Prisma.Decimal | number | null;
          price_unit_code_snapshot?: string | null;
          catalog_unit_price?: Prisma.Decimal | number | null;
          catalog_final_price?: Prisma.Decimal | number | null;
          kitchen_ticket_items?: unknown;
        }
      >();
      for (const prev of previousItems) {
        // Clave: producto + variante. Si el operador agrega la misma
        // variante dos veces, el segundo gana (mismo comportamiento que la
        // sustitución cruda anterior).
        const key = `${prev.product_id ?? 'null'}:${prev.product_variant_id ?? 'null'}`;
        previousByKey.set(key, prev as any);
      }

      // P0-4: `order_item_taxes` no tiene `onDelete` en su FK a
      // `order_items`; se borra primero, en esta misma tx, y se recrea
      // anidado en cada línea de abajo (antes: 409
      // `ORD_EDIT_TAX_BREAKDOWN_LOCKED_001`).
      await this.assertOrderLinesNotLockedInTx(tx, orderId);
      await this.deletePersistedTaxBreakdown(tx, orderId);
      await this.deleteOrderItemsMappingLockInTx(tx, orderId);

      const variantIds = dto.items
        .map((it) => (it.product_id ? it.product_variant_id : null))
        .filter((v): v is number => typeof v === 'number');
      const variantImageById = new Map<number, string | null>();
      if (variantIds.length) {
        // Round 1 BLOCKER #3: el `tx.product_variants.findMany` corría
        // sobre el cliente no-scoped, así que un `product_variant_id` de OTRA
        // tienda satisfacía la búsqueda y la imagen (o la ausencia de ella)
        // terminaba mezclada en la fila de nuestra tienda. Filtro por el
        // `products.store_id` del contexto para que un id "huérfano" devuelva
        // `null` y conserve la invariante multi-tenant.
        const variants = await tx.product_variants.findMany({
          where: {
            id: { in: Array.from(new Set(variantIds)) },
            products: { store_id: storeId },
          },
          include: { product_images: true },
        });
        for (const v of variants) {
          variantImageById.set(v.id, v.product_images?.image_url ?? null);
        }
        // CP-POLLO-ARABE-727 C.4 — validación de pertenencia variante↔producto
        // (ERR-15). Un `product_variant_id` ajeno al `product_id` de la línea
        // dejaría el inventario descuadrado y el ticket de cocina mostrando algo
        // que no se vendió. Se valida en memoria sobre el MISMO batch (un solo
        // findMany, sin roundtrips por ítem).
        const variantProductById = new Map<number, number>(
          variants.map((v) => [v.id, v.product_id]),
        );
        for (const item of dto.items) {
          if (item.product_id && item.product_variant_id != null) {
            const variantProductId = variantProductById.get(item.product_variant_id);
            if (variantProductId === undefined || variantProductId !== item.product_id) {
              throw new VendixHttpException(
                ErrorCodes.PRODUCT_VARIANT_MISMATCH,
                `La variante #${item.product_variant_id} no pertenece al producto #${item.product_id}`,
              );
            }
          }
        }
      }

      // QUI-999: lines that already existed keep their destination (merge, like
      // `skip_kds`); only lines new to the order get the matrix default.
      const editorLineDestinations = await resolveLineDestinations(
        tx,
        storeId,
        dto.items,
        { previous: previousByKey },
      );

      // Hotfix G — the recreated lines keep their kitchen note (KDS,
      // comanda, production) unless the editor sends a new one.
      const editorItemNotes = carryOverItemNotes(
        dto.items,
        previousItems as ItemNotePreviousRow[],
        keptByIndex,
      );

      // QUI-1357 — el editor recrea las líneas: el motivo del cambio de precio
      // y quién lo hizo se conservan mientras ese cambio siga vigente.
      const priceOverridePool = [...previousItems];
      const editorOverrideLines: Array<{
        is_price_overridden: boolean;
        price_override_reason?: string;
      }> = [];
      for (const [index, item] of dto.items.entries()) {
        const planned = plannedEditorLines[index];
        const keptOverride =
          item.is_price_overridden === false
            ? null
            : takeMatchingPriceOverride(priceOverridePool, {
                ...item,
                final_unit_price: planned.final_unit_price,
              });
        const overrideReason =
          item.price_override_reason ??
          keptOverride?.price_override_reason ??
          undefined;
        const isPriceOverridden =
          item.is_price_overridden ??
          (keptOverride !== null || Boolean(overrideReason));
        const overriddenByUserId = keptOverride
          ? (keptOverride.price_overridden_by_user_id ?? undefined)
          : isPriceOverridden
            ? userId || undefined
            : undefined;
        editorOverrideLines.push({
          is_price_overridden: isPriceOverridden,
          price_override_reason: overrideReason,
        });
        const itemData = (() => {
          const tierSnap = tierSnapshots[index];
          const variant_image_url =
            item.product_id && item.product_variant_id
              ? variantImageById.get(item.product_variant_id) ?? null
              : null;
          // MERGE: si el editor no trae `skip_kds / inventory_committed_at_fire`,
          // preservamos el valor previo para que editar no "despida" platos ya
          // enviados a cocina.
          const key = `${item.product_id ?? 'null'}:${item.product_variant_id ?? 'null'}`;
          const previous = previousByKey.get(key);
          // QUI-999: the matrix decision (new line, or an existing line with a
          // destination) owns `skip_kds` + `fulfillment_destination`; a legacy
          // line (NULL) keeps today's merge.
          const lineDestination = editorLineDestinations[index];
          const mergedSkipKds = lineDestination?.destination
            ? lineDestination.skip_kds
            : previous?.skip_kds !== undefined
              ? previous.skip_kds
              : false;
          const mergedInventoryCommitted =
            previous?.inventory_committed_at_fire !== undefined
              ? previous.inventory_committed_at_fire
              : null;
          const mergedInventoryConsumed =
            previous?.inventory_consumed_at_fire !== undefined
              ? previous.inventory_consumed_at_fire
              : null;
          const mergedSerialNumbers = previous?.serial_numbers ?? null;
          const mergedSerialIds = previous?.serial_ids ?? null;
          // El DTO no expone `cost_price` / `sale_unit_code_snapshot` /
          // `sale_quantity_snapshot` / `price_unit_code_snapshot` / `catalog_*`; se preservan desde la fila
          // previa para que la edición no destruya snapshots históricos
          // (costeo, UoM, ticket, reporte).
          const mergedCost =
            previous?.cost_price !== undefined ? previous.cost_price : null;
          const mergedSaleUnit =
            previous?.sale_unit_code_snapshot !== undefined
              ? previous.sale_unit_code_snapshot
              : null;
          const mergedSaleQty =
            previous?.sale_quantity_snapshot !== undefined
              ? previous.sale_quantity_snapshot
              : null;
          const mergedPriceUnit =
            previous?.price_unit_code_snapshot !== undefined
              ? previous.price_unit_code_snapshot
              : null;
          const mergedCatalogUnit =
            previous?.catalog_unit_price !== undefined
              ? previous.catalog_unit_price
              : null;
          const mergedCatalogFinal =
            previous?.catalog_final_price !== undefined
              ? previous.catalog_final_price
              : null;
          return {
            order_id: orderId,
            service_session_id: existingOrder.service_session_id ?? null,
            product_id: item.product_id || null,
            product_variant_id: item.product_id
              ? item.product_variant_id
              : null,
            product_name: item.product_name,
            description: item.description,
            notes: editorItemNotes[index],
            variant_sku: item.variant_sku,
            variant_attributes: item.variant_attributes,
            variant_image_url,
            quantity: item.quantity,
            unit_price: planned.unit_price,
            total_price: planned.total_price,
            tax_rate: planned.tax_rate ?? undefined,
            tax_amount_item: planned.tax_amount_item ?? undefined,
            order_item_taxes: this.toOrderItemTaxesCreate(planned),
            // Descuento de BASE de la línea (NULL = contrato legado).
            discount_amount: editorLineDiscounts[index] ?? 0,
            catalog_unit_price:
              mergedCatalogUnit !== null && mergedCatalogUnit !== undefined
                ? (mergedCatalogUnit as any)
                : item.unit_price,
            catalog_final_price:
              mergedCatalogFinal !== null && mergedCatalogFinal !== undefined
                ? (mergedCatalogFinal as any)
                : item.final_unit_price ?? item.unit_price,
            // P0-1: bruto del plan fiscal (base + impuesto del servidor).
            final_unit_price: planned.final_unit_price,
            is_price_overridden: isPriceOverridden,
            price_override_reason: overrideReason,
            price_overridden_by_user_id: overriddenByUserId,
            weight: item.weight,
            weight_unit: item.weight_unit,
            // UoM de venta snapshot (mismo comportamiento que `create`).
            sale_unit_code_snapshot: mergedSaleUnit as any,
            sale_quantity_snapshot: mergedSaleQty as any,
            price_unit_code_snapshot: mergedPriceUnit,
            // Campos fusionados — KDS, seriales, inventario consumido.
            skip_kds: mergedSkipKds as any,
            ...(lineDestination?.destination
              ? { fulfillment_destination: lineDestination.destination }
              : {}),
            serial_numbers_snapshot: mergedSerialNumbers as any,
            // `serial_ids` e `inventory_committed_at_fire` no son columnas
            // en order_items — la asociación con `inventory_serial_numbers`
            // se hace por separado en `OrderSerialResolver`, y
            // `committed_at_fire` es una columna propuesta en planes
            // futuros pero no presente en el schema actual.
            inventory_consumed_at_fire: mergedInventoryConsumed as any,
            cost_price: mergedCost as any,
            item_type:
              item.item_type === 'product'
                ? 'physical'
                : item.item_type || (item.product_id ? 'physical' : 'custom'),
            applied_price_tier_id: tierSnap?.tier_id ?? null,
            applied_price_tier_name_snapshot: tierSnap?.tier_name ?? null,
            stock_units_consumed:
              tierSnap?.stock_units_consumed ?? weightStockUnits[index] ?? null,
            price_unit_quantity: priceUnits.priceUnitByIndex[index] ?? null,
            order_item_options: this.toKeptOrderItemOptionsCreate(
              keptByIndex.get(index),
            ),
            updated_at: new Date(),
          };
        })();
        // Una por una para anidar `order_item_taxes` (createMany no admite
        // relaciones anidadas).
        await tx.order_items.create({ data: itemData });
      }

      // CP-POS-SVC-PERF-001 / C.4 — atomic booking creation. For every
      // submitted item that carries a `booking` block, create (or update)
      // a `bookings` row inside the SAME $transaction that persists the
      // order_item. If the editor fails for any reason afterwards, the
      // rollback discards the booking too — no orphan reservations.
      //
      // Hardening (post-C.4 audit): `bookings.customer_id` is NOT NULL in
      // the schema; an anonymous draft + booking would violate FK.
      // We reject up-front with 400 POS_BOOKING_REQUIRES_CUSTOMER so the
      // cashier sees an actionable error, not a 500 from Prisma.
      const itemsWithBooking = dto.items
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => item.booking);
      if (itemsWithBooking.some(({ item }) => !keepsBooking(item.booking)) && !dto.customer_id) {
        throw new VendixHttpException(
          ErrorCodes.POS_BOOKING_REQUIRES_CUSTOMER,
          'Para agendar un servicio la orden requiere un cliente asignado.',
          { stage: 'booking_validation' },
        );
      }
      if (itemsWithBooking.length > 0) {
        // Re-read order_items to obtain the freshly minted IDs.
        const newItemsForBooking = await tx.order_items.findMany({
          where: { order_id: orderId, cancelled_at: null },
          select: { id: true, product_id: true, product_variant_id: true },
        });
        // QUI-1501: dos citas del mismo servicio quedan cada una con su línea.
        const orderItemIdByLine = pairLinesToOrderItems(dto.items, newItemsForBooking);
        for (const { item, idx } of itemsWithBooking) {
          if (!item.booking) continue;
          const orderItemId = orderItemIdByLine[idx];
          if (!orderItemId) {
            this.logger.warn(
              `[editor] booking block present but order_item not found for product=${item.product_id ?? 'null'}:${item.product_variant_id ?? 'null'}`,
            );
            continue;
          }
          const b = item.booking;
          if (b.booking_id) {
            // Re-agendamiento: verify ownership (same order, same store)
            // so a cashier can't edit another tenant's booking by accident.
            const existing = await tx.bookings.findFirst({
              where: {
                id: b.booking_id,
                order_id: orderId,
                store_id: storeId,
              },
              select: { id: true, cart_item_id: true, product_id: true, product_variant_id: true, provider_id: true, date: true, end_date: true, start_time: true, end_time: true },
            });
            if (!existing) {
              throw new VendixHttpException(
                ErrorCodes.POS_BOOKING_NOT_FOUND,
                `La reserva #${b.booking_id} no pertenece a esta orden.`,
                { stage: 'booking_update' },
              );
            }
            // La línea se recreó con otro id: la cita la sigue. Conserva su
            // prefijo, porque `cart-` decide a qué cuenta va un depósito.
            const cart_item_id = isOrderLineCartItemId(existing.cart_item_id)
              ? orderLineCartItemId(orderItemId)
              : `oi-${orderItemId}`;
            if (keepsBooking(b)) {
              // Sin tocar horario, profesional ni estación: una cita que ya
              // empezó no se puede volver a apartar y frenaría el guardado.
              await tx.bookings.update({ where: { id: existing.id }, data: { cart_item_id } });
              continue;
            }
            const product = await tx.products.findFirst({ where: { id: existing.product_id, store_id: storeId }, select: { requires_station: true } });
            const previousAllocation = product?.requires_station ? await tx.service_allocations.findFirst({ where: { store_id: storeId, booking_id: existing.id, state: { in: ['held', 'payment_pending', 'confirmed', 'in_service'] } }, select: { station_id: true } }) : null;
            if (product?.requires_station) await this.allocationCoordinator!.releaseBooking(tx, storeId, existing.id, 'cancelled');
            // Preservar al técnico solo en reservas de estación (la
            // reasignación pasa por el coordinador); fuera de estación se
            // mantiene el contrato anterior: omitir lo desasigna.
            const nextProviderId = product?.requires_station
              ? (b.provider_id ?? existing.provider_id)
              : (b.provider_id ?? null);
            // QUI-1123 pulido: reagendar desde el editor aplica la misma regla
            // del POS (N días = N × 24 h, fin del día que toca) y revisa la
            // franja y al profesional. Solo si la fecha, la hora de entrada o
            // el profesional cambian: una reserva que no se mueve se guarda
            // como antes (la caja reenvía la hora fin de respaldo de los
            // servicios por días y no debe revalidarse ni recalcularse).
            const existingDay = existing.date.toISOString().split('T')[0];
            const slot = {
              ...b,
              provider_id: nextProviderId,
              date: b.date ?? existingDay,
              start_time: b.start_time ?? existing.start_time,
              end_time: b.end_time ?? existing.end_time,
            };
            const slotChanged =
              slot.date.slice(0, 10) !== existingDay ||
              slot.start_time !== existing.start_time ||
              (nextProviderId ?? null) !== (existing.provider_id ?? null);
            const editorSlot = slotChanged && this.orderLineBookings
              ? await this.orderLineBookings.resolveEditorSlot(tx, {
                  storeId,
                  productId: existing.product_id,
                  productVariantId: existing.product_variant_id,
                  customerId: dto.customer_id ?? null,
                  booking: slot,
                  excludeBookingId: existing.id,
                })
              : null;
            await tx.bookings.update({
              where: { id: b.booking_id },
              data: {
                cart_item_id,
                provider_id: nextProviderId,
                date: b.date ? new Date(b.date) : undefined,
                start_time: b.start_time ?? undefined,
                end_time: editorSlot ? slot.end_time : (b.end_time ?? undefined),
                ...(editorSlot
                  ? { end_date: editorSlot.endDate ? new Date(editorSlot.endDate) : null }
                  : {}),
                notes: b.notes ?? undefined,
                service_location_type:
                  b.service_location_type ?? undefined,
                updated_at: new Date(),
              },
            });
            if (product?.requires_station) {
              await this.allocationCoordinator!.allocateBooking(tx, {
                storeId, bookingId: existing.id, productId: existing.product_id,
                productVariantId: existing.product_variant_id,
                stationId: b.station_id ?? previousAllocation?.station_id,
                providerId: b.provider_id ?? existing.provider_id,
                date: b.date ?? existing.date.toISOString().split('T')[0],
                startTime: b.start_time ?? existing.start_time,
                endTime: editorSlot ? slot.end_time : (b.end_time ?? existing.end_time),
                // QUI-1413: a booking that is not moved keeps its stored end day (2 days are not taken as 1).
                ...(editorSlot
                  ? { endDate: editorSlot.endDate }
                  : !slotChanged && existing.end_date && slot.end_time === existing.end_time
                    ? { endDate: existing.end_date.toISOString().split('T')[0] }
                    : {}),
                excludeBookingId: existing.id,
              });
            }
          } else if (b.date && b.start_time && b.end_time) {
            // Fresh booking. Generate a stable per-day booking_number
            // so the cashier has a human-readable handle. Mirrors
            // reservations.service.ts:1559.
            // QUI-1123 pulido: misma regla y mismo validador que la venta POS
            // (`OrderLineBookingsService.createOne`): un servicio de N días
            // termina N × 24 h después de la entrada y la franja y el
            // profesional se revisan antes de guardar.
            const slot = { ...b, date: b.date, start_time: b.start_time, end_time: b.end_time };
            const editorSlot = this.orderLineBookings
              ? await this.orderLineBookings.resolveEditorSlot(tx, {
                  storeId,
                  productId: item.product_id!,
                  productVariantId: item.product_variant_id ?? null,
                  customerId: dto.customer_id ?? null,
                  booking: slot,
                })
              : null;
            const booking_number = await this.generateBookingNumberForEditor(
              tx,
              storeId,
              b.date,
            );
            const createdBooking = await tx.bookings.create({
              data: {
                store_id: storeId,
                customer_id: dto.customer_id!,
                product_id: item.product_id!,
                product_variant_id:
                  item.product_id ? item.product_variant_id ?? null : null,
                order_id: orderId,
                cart_item_id: `oi-${orderItemId}`,
                provider_id: editorSlot ? editorSlot.providerId : (b.provider_id ?? null),
                date: new Date(b.date),
                start_time: b.start_time,
                end_time: slot.end_time,
                ...(editorSlot
                  ? { end_date: editorSlot.endDate ? new Date(editorSlot.endDate) : null }
                  : {}),
                notes: b.notes ?? null,
                service_location_type: b.service_location_type ?? 'shop',
                channel: 'pos',
                status: 'confirmed',
                booking_number,
              },
              select: { id: true },
            });
            const product = await tx.products.findFirst({ where: { id: item.product_id!, store_id: storeId }, select: { requires_station: true } });
            if (product?.requires_station) {
              if (!this.allocationCoordinator || !b.station_id) throw new VendixHttpException(ErrorCodes.STATION_012);
              await this.allocationCoordinator.allocateBooking(tx, {
                storeId, bookingId: createdBooking.id, productId: item.product_id!,
                productVariantId: item.product_variant_id ?? null,
                stationId: b.station_id, providerId: editorSlot ? editorSlot.providerId : (b.provider_id ?? null),
                date: b.date, startTime: b.start_time, endTime: slot.end_time,
                ...(editorSlot ? { endDate: editorSlot.endDate } : {}),
                excludeBookingId: createdBooking.id,
              });
            }
          } else {
            // Booking block present but missing required fields. Reject
            // explicitly — silent skip would leave a service line
            // without a reservation, breaking the order detail
            // "Citas agendadas" section.
            throw new VendixHttpException(
              ErrorCodes.POS_BOOKING_INVALID,
              'El servicio requiere fecha, hora de inicio y hora de fin.',
              { stage: 'booking_create', product_id: item.product_id },
            );
          }
        }
      }

      // 13d) Reservas para los nuevos items (sólo si NO es draft).
      //
      //      Round 1 BLOCKER #2: el bloque anterior hacía `reserveStock` con
      //      `validate_availability=false` + `allow_negative_available=true`
      //      y SWALLOWEA el error con `logger.warn` — una reserva fallida se
      //      perdía silenciosamente y dejaba la orden en disco sin su
      //      reserva. La reserva ahora es ESTRICTA: si falla, auditamos
      //      ANTES del throw y abortamos la transacción para que el caller
      //      reciba un `POS_STOCK_INSUFFICIENT_001` (409 accionable, no un
      //      500 opaco).
      if (!isDraft) {
        const newItems = await tx.order_items.findMany({
          where: { order_id: orderId, cancelled_at: null },
          include: {
            products: { select: { id: true, track_inventory: true } },
          },
        });

        // Round 3 MAJOR #11 — group reservation work by the (product, variant,
        // location) tuple so we issue ONE `reserveStock` per group instead of
        // one per row. The default-location lookup is cached inside
        // `getDefaultLocationForProduct` already, but batching the calls
        // themselves cuts DB round-trips from N (one per item) to the
        // cardinality of the groups. Quantities are summed across rows that
        // share the tuple (e.g. two lines of the same product+variant collapse
        // into a single reservation); `stockUnitsConsumed` falls back to the
        // first row's value when the group is homogeneous, otherwise it is
        // `undefined` and `reserveStock` re-resolves from quantity.
        const reservationGroups = new Map<
          string,
          {
            productId: number;
            variantId: number | null;
            locationId: number | null;
            quantity: number;
            stockUnitsConsumed: number | undefined;
          }
        >();
        for (const item of newItems) {
          if (!item.products?.track_inventory) continue;
          const variantId =
            item.product_variant_id == null ? null : Number(item.product_variant_id);
          // `getDefaultLocationForProduct` is awaited inline to keep ordering
          // deterministic; the call is idempotent and cheap (cached at the
          // stock level manager level).
          const location_id =
            await this.stockLevelManager.getDefaultLocationForProduct(
              item.product_id,
              item.product_variant_id || undefined,
              tx,
            );
          const stockUnitsConsumed =
            typeof item.stock_units_consumed === 'number' &&
            item.stock_units_consumed > 0
              ? item.stock_units_consumed
              : undefined;
          const key = `${item.product_id}::${variantId ?? 'null'}::${location_id ?? 'null'}`;
          const existing = reservationGroups.get(key);
          if (existing) {
            existing.quantity += Number(item.quantity || 0);
            // Only keep `stockUnitsConsumed` if every row in the group had
            // the same value (otherwise `reserveStock` falls back to qty).
            if (existing.stockUnitsConsumed !== stockUnitsConsumed) {
              existing.stockUnitsConsumed = undefined;
            }
          } else {
            reservationGroups.set(key, {
              productId: item.product_id,
              variantId,
              locationId: location_id,
              quantity: Number(item.quantity || 0),
              stockUnitsConsumed,
            });
          }
        }

        for (const group of reservationGroups.values()) {
          try {
            // `validate_availability=true` (defensa) +
            // `allow_negative_available=false` (Round 1 BLOCKER #2): si la
            // reserva no cabe, `reserveStock` lanza `INV_STOCK_001` y la
            // transacción aborta. Esto es coherente con la validación
            // pre-flight del paso 12: si el cliente superó ese gate, la
            // reserva debería entrar; si falla acá, hay una race con otro
            // consumidor concurrente que queremos reportar.
            //
            // Round 4 BLOCKER: `group.locationId` se construye arriba
            // desde `getDefaultLocationForProduct`, que devuelve
            // `number | null`. La key de agrupación ya codifica el caso
            // `null` con la literal `'null'`, así que si la bodega por
            // defecto del producto no está configurada, abortamos el
            // editor con `POS_STOCK_INSUFFICIENT_001` ANTES de pasar
            // `null` a `reserveStock` (que exige `number`). Este es el
            // mismo código de error que se devuelve cuando la reserva
            // falla por falta de stock: la falta de bodega operativa es
            // imposibilidad logística, no un error 500 opaco.
            if (group.locationId == null) {
              throw new VendixHttpException(
                ErrorCodes.POS_STOCK_INSUFFICIENT_001,
                undefined,
                {
                  reason: 'no default location for product',
                  product_id: group.productId,
                  variant_id: group.variantId,
                },
              );
            }
            await this.stockLevelManager.reserveStock(
              group.productId,
              group.variantId || undefined,
              group.locationId, // narrowed to `number` by the guard above
              group.quantity,
              'order',
              orderId,
              userId,
              true, // validate_availability (Round 1 #2)
              tx,
              undefined,
              false,
              group.stockUnitsConsumed,
              false, // allow_negative_available=false (Round 1 #2)
            );
          } catch (err) {
            const message = (err as Error)?.message ?? 'reserve failed';
            // Audit ANTES del throw: la timeline tiene que registrar la
            // intención de reserva fallida aunque la transacción aborte.
            try {
              await this.auditService.logCustom(
                userId,
                'order.stock_reservation_failed',
                AuditResource.ORDERS,
                {
                  order_id: orderId,
                  store_id: storeId,
                  request_id: requestId,
                  stage: 'commit_reserve',
                  product_id: group.productId,
                  product_variant_id: group.variantId,
                  requested_quantity: group.quantity,
                  error: message,
                },
                orderId,
              );
            } catch {
              // audit es observabilidad, no bloquea.
            }
            throw new VendixHttpException(
              ErrorCodes.POS_STOCK_INSUFFICIENT_001,
              message,
              {
                product_id: group.productId,
                variant_id: group.variantId,
                requested: group.quantity,
              },
            );
          }
        }

        // Round 3 MINOR #15 — `orders.currency` is intentionally NOT mutated
        // by the editor. The currency is fixed at order creation:
        //   `createOrderDto.currency || (await this.settingsService.getStoreCurrency())`
        // (see `createOrder` above), and the order_items that carry
        // monetary values all inherit that scale. Changing it mid-edit
        // would mean re-scaling every line total, tax, discount and
        // shipping cost to a different unit — that's a separate decision
        // (re-create the order, or migrate manually), not a side effect
        // of editing items. We document the choice rather than to over-write
        // it: a re-render of an existing order keeps the currency it was
        // created with.
      }

      // 13e) Reconciliar `order_promotions`: borrar existentes, reinsertar
      //      snapshots nuevas del motor, y ajustar `usage_count` solo por
      //      las promociones que entran o salen de la orden.
      const previousPromotionRows = await tx.order_promotions.findMany({
        where: { order_id: orderId, discount_amount: { gt: 0 } },
        select: { promotion_id: true },
      });
      await tx.order_promotions.deleteMany({
        where: { order_id: orderId },
      });
      if (promotionSnapshots.length > 0) {
        await tx.order_promotions.createMany({
          data: promotionSnapshots.map((snap) => ({
            order_id: orderId,
            promotion_id: snap.promotion_id,
            customer_id: dto.customer_id,
            discount_amount: snap.discount_amount,
          })),
        });
      }
      await syncOrderPromotionUsage(
        tx,
        previousPromotionRows.map((r) => r.promotion_id),
        promotionSnapshots
          .filter((snap) => snap.discount_amount > 0)
          .map((snap) => snap.promotion_id),
      );

      // 13f) Cupón: ajustar `current_uses` UNA vez si cambió y la orden
      //      ya estaba creada. Draft no incrementa ni decrementa: la
      //      snapshot queda pendiente y `flow/pay` consume.
      //
      //      Round 1 MAJOR #10: `coupons.update` (cruzar el contador) se
      //      hace con `updateMany` idempotente y guarda `current_uses:
      //      { lt: max_uses }` + `is_active`. count=0 ⇒ otro cargo
      //      consumió el cupón primero y lanzamos `ORD_EDIT_COUPON_COMMIT_001`.
      //      El `decrement` usa el mismo patrón para que un rollback que
      //      ya bajó el contador no se vuelva a bajar.
      //
      //      Round 1 BLOCKER #4: el `tx.coupons.update` corría sobre el
      //      cliente no-scoped; un cupón de OTRA tienda cuya id cayera en
      //      el filtro sería aceptado por la FK y mutaba su contador.
      //      Ahora el `where` exige `store_id` (la relación es `store`,
      //      singular FK) para garantizar pertenencia.
      // QUI-1492 — mientras la orden tenga el cupón de un premio, el premio es de ella.
      if (isLoyaltyReward && couponId) {
        await claimLoyaltyRewardInTx(tx, {
          coupon_id: couponId,
          order_id: orderId,
          user_id: userId || null,
          customer_id: loyaltyCustomerId,
          discount_gross: couponDiscount,
          settled: false,
        });
      } else if (couponChanged && existingOrder.coupon_id) {
        await releaseLoyaltyRewardInTx(tx, { order_id: orderId });
      }
      if (!isDraft && couponChanged) {
        if (currentCode && existingOrder.coupon_id) {
          // QUI-1492 — soltar el premio ya dejó en 0 el contador de su cupón.
          const releasedReward =
            existingOrder.coupon_id === couponId
              ? null
              : await tx.coupons.findFirst({
                  where: {
                    id: existingOrder.coupon_id,
                    store_id: storeId,
                    loyalty_reward_id: { not: null },
                  },
                  select: { id: true },
                });
          if (!releasedReward) {
            const dec = await tx.coupons.updateMany({
              where: {
                id: existingOrder.coupon_id,
                store_id: storeId,
                current_uses: { gt: 0 },
              },
              data: { current_uses: { decrement: 1 } },
            });
            if (dec.count === 0) {
              throw new VendixHttpException(
                ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
                undefined,
                { stage: 'decrement', coupon_id: existingOrder.coupon_id },
              );
            }
          }
          if (tx.coupon_uses?.deleteMany) {
            await tx.coupon_uses.deleteMany({
              where: {
                order_id: orderId,
                coupon_id: existingOrder.coupon_id,
              },
            });
          }
        }
        if (couponId) {
          const existingUse = tx.coupon_uses?.findFirst
            ? await tx.coupon_uses.findFirst({
                where: { order_id: orderId, coupon_id: couponId },
                select: { id: true },
              })
            : null;
          if (!existingUse) {
            const inc = await tx.coupons.updateMany({
              where: {
                id: couponId,
                store_id: storeId,
                is_active: true,
              },
              data: { current_uses: { increment: 1 } },
            });
            if (inc.count === 0) {
              throw new VendixHttpException(
                ErrorCodes.ORD_EDIT_COUPON_COMMIT_001,
                undefined,
                { stage: 'increment', coupon_id: couponId },
              );
            }
            if (tx.coupon_uses?.create) {
              const resolvedCustomerId =
                dto.customer_id != null
                  ? dto.customer_id
                  : dto.customer_alias != null || dto.customer_id === null
                    ? null
                    : (existingOrder.customer_id ?? null);
              await tx.coupon_uses.create({
                data: {
                  coupon_id: couponId,
                  order_id: orderId,
                  customer_id: resolvedCustomerId,
                  discount_applied: couponDiscount,
                },
              });
            }
          }
        }
      } else if (
        !isDraft &&
        !couponChanged &&
        couponId &&
        tx.coupon_uses?.updateMany
      ) {
        await tx.coupon_uses.updateMany({
          where: { order_id: orderId, coupon_id: couponId },
          data: { discount_applied: couponDiscount },
        });
      }

      await this.followUnpaidTotal(tx, orderId, storeId, grandTotal);
      // 13g) Update orden: metadata, totales, shipping, cupón snapshot.
      await tx.orders.update({
        where: { id: orderId },
        data: {
          // ADR-9 (CP-POLLO-ARABE-727): alias↔cliente mutuamente excluyentes
          // (CHECK orders_customer_xor_alias). A.3 escribió este guard cuando el
          // DTO aún no exponía customer_alias; B.4 lo habilita, así que el guard
          // debe persistir el alias cuando se envía. El CHECK respondería 500 si
          // ambos se poblaran en la misma fila — este guard es la 1ª defensa.
          // Preserva el comportamiento previo: `undefined` (no enviado) no toca
          // customer_id; solo null/número lo modifican; el alias solo se escribe
          // cuando se envía (y fuerza customer_id null).
          ...(dto.customer_id != null
            ? { customer_id: dto.customer_id, customer_alias: null }
            : dto.customer_alias != null
              ? { customer_id: null, customer_alias: dto.customer_alias }
              : dto.customer_id === null
                ? { customer_id: null, customer_alias: null }
                : {}),
          notes: dto.notes ?? existingOrder.notes,
          internal_notes: dto.internal_notes ?? existingOrder.internal_notes,
          delivery_type: resolvedDeliveryType ?? dto.delivery_type ?? existingOrder.delivery_type,
          billing_address_id: dto.billing_address_id ?? existingOrder.billing_address_id,
          shipping_address_id:
            dtoDropsShipment || resolvedDeliveryType === order_delivery_type_enum.pickup
              ? null
              : dto.shipping_address_id ?? existingOrder.shipping_address_id,
          // Igual que en `update`: la dirección que asigna la tienda reemplaza la escrita en el chat.
          ...(dto.shipping_address_id != null && existingOrder.shipping_address_id == null
            ? { shipping_address_snapshot: Prisma.DbNull }
            : {}),
          shipping_method_id: dtoDropsShipment
            ? null
            : dto.shipping_method_id ?? existingOrder.shipping_method_id,
          // Quitar el envío también suelta la tarifa (antes la conservaba);
          // un método nuevo liga su tarifa resuelta (o ninguna).
          shipping_rate_id: dtoDropsShipment
            ? null
            : dto.shipping_method_id
              ? resolvedShippingRateId
              : (resolvedShippingRateId ?? existingOrder.shipping_rate_id),
          shipping_cost: dto.shipping_cost ?? shippingCost,
          // Copia del impuesto del envío; `undefined` ⇒ se conserva la actual.
          ...(shippingTaxUpdate ?? {}),
          subtotal_amount: recalculatedSubtotal,
          tax_amount: recalculatedTax,
          discount_amount: discountAmount,
          grand_total: grandTotal,
          service_version: { increment: 1 },
          coupon_id: couponId,
          coupon_code: requestedCode || null,
          updated_at: new Date(),
        },
      });

      // Plan order-truth-and-invoice-tz — customer_changed. Mismo ternario de
      // arriba (única fuente de la resolución titular) solo para detectar si
      // el customer_id efectivo cambió; `undefined` (DTO no lo tocó) nunca
      // dispara el evento.
      const nextCustomerId =
        dto.customer_id != null
          ? dto.customer_id
          : dto.customer_alias != null
            ? null
            : dto.customer_id === null
              ? null
              : existingOrder.customer_id;
      if (nextCustomerId !== existingOrder.customer_id) {
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId,
          organizationId: context?.organization_id ?? null,
          type: 'customer_changed',
          actorUserId: userId || null,
          payload: {
            from_customer_id: existingOrder.customer_id,
            to_customer_id: nextCustomerId,
          },
        });
      }

      // pos-envio-flujo — precio de envío puesto a mano desde el editor:
      // calculado (servidor) vs manual, costo anterior y actor. Guardar sin
      // cambiar el envío no repite el evento.
      if (
        manualShippingAudit &&
        differsByAtLeastCents(
          Number(existingOrder.shipping_cost ?? 0),
          Number(editorShipping),
          1,
        )
      ) {
        await this.orderHistoryService?.record(tx, {
          orderId,
          storeId,
          organizationId: context?.organization_id ?? null,
          type: 'shipping_price_overridden',
          actorUserId: userId || null,
          amount: Number(editorShipping),
          payload: buildShippingOverridePayload({
            audit: manualShippingAudit,
            chargedCost: Number(editorShipping),
            shippingMethodId: dto.shipping_method_id ?? null,
            shippingRateId: resolvedShippingRateId,
            origin: 'order_editor',
            previousCost: Number(existingOrder.shipping_cost ?? 0),
            note:
              dto.manual_shipping_price != null
                ? dto.manual_shipping_reason
                : null,
          }),
        });
      }

      // Historial de auditoría: campos e ítems que cambió el editor, en la
      // misma transacción.
      await this.orderHistoryService?.recordChanges(tx, {
        orderId,
        storeId,
        organizationId: context?.organization_id ?? null,
        before: auditBefore ?? null,
        origin: 'order_editor',
        actorUserId: userId || null,
      });
      await recordItemPriceOverrides(this.orderHistoryService, tx, {
        orderId,
        storeId,
        organizationId: context?.organization_id ?? null,
        origin: 'order_editor',
        items: editorOverrideLines,
        edit: { previousItems, actorUserId: userId },
      });

      // 13h) Hidratar respuesta completa dentro de la misma transacción.
      const hydrated = await tx.orders.findFirst({
        where: { id: orderId },
        include: {
          stores: {
            select: { id: true, name: true, store_code: true },
          },
          order_items: {
            include: {
              products: {
                include: {
                  product_images: {
                    where: { is_main: true },
                    take: 1,
                  },
                },
              },
              product_variants: true,
              kitchen_ticket_items: {
                orderBy: { id: 'desc' },
                select: {
                  id: true,
                  status: true,
                  kitchen_ticket_id: true,
                  // QUI-1278 — «Por entregar» / «Entregado» en lugar del estado de cocina.
                  is_delivery_only: true,
                },
              },
            },
          },
          addresses_orders_billing_address_idToaddresses: true,
          addresses_orders_shipping_address_idToaddresses: true,
          payments: {
            include: {
              store_payment_method: {
                omit: { custom_config: true },
                include: { system_payment_method: true },
              },
              // QUI-728 (E.2) — ver la nota de `findOne`: proyección mínima de
              // la cuenta de destino, sin saldos ni cuenta contable.
              bank_account: {
                select: {
                  id: true,
                  name: true,
                  bank_name: true,
                  account_number: true,
                },
              },
            },
            orderBy: { created_at: 'asc' },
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
            orderBy: { installment_number: 'asc' },
          },
          order_promotions: {
            where: { discount_amount: { gt: 0 } },
            select: {
              id: true,
              promotion_id: true,
              customer_id: true,
              discount_amount: true,
              promotions: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                  type: true,
                  scope: true,
                  value: true,
                  is_auto_apply: true,
                  rule_type: true,
                },
              },
            },
            orderBy: { created_at: 'asc' },
          },
          coupon: {
            select: {
              id: true,
              code: true,
              name: true,
              discount_type: true,
              discount_value: true,
            },
          },
          coupon_uses: {
            select: {
              id: true,
              coupon_id: true,
              customer_id: true,
              discount_applied: true,
              used_at: true,
              coupon: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  discount_type: true,
                  discount_value: true,
                },
              },
            },
            orderBy: { used_at: 'asc' },
          },
        },
      });

      // F-068 (major, C.8) — este chequeo vivía DESPUÉS de que
      // `$transaction(...)` resolviera (es decir, ya comprometido): un
      // mismatch lanzaba `ORD_EDIT_RESPONSE_MISMATCH_001` con la orden YA
      // GUARDADA, y el copy del frontend le decía al cajero que "sólo falló
      // la recarga" — invitándolo a reeditar y guardar otra vez algo que ya
      // se había guardado. Además comparaba `hydrated` (leído DENTRO de la
      // misma transacción que acababa de escribir esos mismos valores)
      // contra las variables que el propio código calculó: sin un trigger o
      // una escritura concurrente de por medio, no podía fallar — "compara
      // una variable consigo misma" (F-068).
      //
      // Ahora corre AQUÍ, ANTES de que el callback retorne: si lanza,
      // Prisma revierte TODA la transacción (incluida la actualización de
      // `orders` de 13g) y la orden queda intacta — el cajero puede
      // reintentar sabiendo que nada cambió. `ORD_EDIT_TOTALS_ROLLBACK_001`
      // (409) reemplaza al 500 post-commit para este camino; se conserva el
      // resto de la lógica de comparación (Round 1 MAJOR #7: cubre
      // subtotal, tax_amount, discount_amount, shipping_cost, grand_total,
      // coupon_id y coupon_code, con los deltas en `details`).
      const expectedCouponCode = requestedCode || null;
      if (
        !hydrated ||
        Number(hydrated.subtotal_amount) !== recalculatedSubtotal ||
        Number(hydrated.tax_amount) !== recalculatedTax ||
        Number(hydrated.discount_amount) !== discountAmount ||
        Number(hydrated.shipping_cost) !==
          (dto.shipping_cost ?? shippingCost) ||
        Number(hydrated.grand_total) !== grandTotal ||
        (hydrated.coupon_id ?? null) !== (couponId ?? null) ||
        (hydrated.coupon_code ?? null) !== (expectedCouponCode ?? null)
      ) {
        throw new VendixHttpException(
          ErrorCodes.ORD_EDIT_TOTALS_ROLLBACK_001,
          undefined,
          {
            expected: {
              subtotal: recalculatedSubtotal,
              tax_amount: recalculatedTax,
              discount_amount: discountAmount,
              shipping_cost: dto.shipping_cost ?? shippingCost,
              grand_total: grandTotal,
              coupon_id: couponId ?? null,
              coupon_code: expectedCouponCode,
            },
            actual: hydrated
              ? {
                  subtotal: Number(hydrated.subtotal_amount),
                  tax_amount: Number(hydrated.tax_amount),
                  discount_amount: Number(hydrated.discount_amount),
                  shipping_cost: Number(hydrated.shipping_cost),
                  grand_total: Number(hydrated.grand_total),
                  coupon_id: hydrated.coupon_id ?? null,
                  coupon_code: hydrated.coupon_code ?? null,
                }
              : null,
          },
        );
      }

      return hydrated;
    }, serviceOrderTxOptions(existingOrder.service_session_id)).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'P2034') {
        throw new ConflictException('La orden o el presupuesto cambió durante la actualización; recarga y vuelve a intentar.');
      }
      throw error;
    });

    // QUI-995: the editor may add/remove production lines.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: orderId },
    );

    // 15) Firma las imágenes S3.
    await this.signOrderItemImages(result);

    // 16) Audit AFTER commit. Nunca antes: si falla el commit, no debe
    //     quedar una fila de auditoría que afirme lo contrario.
    try {
      await this.auditService.logCustom(
        userId,
        'order.editor.updated',
        AuditResource.ORDERS,
        {
          order_id: orderId,
          store_id: storeId,
          request_id: requestId,
          // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR #14.
          // Surface `customer_id_before` so SIEM rules that grep for
          // "customer switched" can match without diffing the totals
          // block. The same id is also persisted in `before_totals` /
          // `after_totals` for re-enactment queries.
          customer_id: dto.customer_id,
          customer_id_before: existingOrder.customer_id ?? null,
          item_count: dto.items.length,
          before_totals: beforeTotals,
          after_totals: {
            subtotal: recalculatedSubtotal,
            tax_amount: recalculatedTax,
            discount_amount: discountAmount,
            shipping_cost: dto.shipping_cost ?? shippingCost,
            grand_total: grandTotal,
            coupon_id: couponId,
            coupon_code: requestedCode || null,
            // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR #15.
            // Mirror `customer_id` on the after side so the row is
            // self-contained: a reader that only looks at `after_totals`
            // gets the new owner without having to JOIN against `orders`.
            customer_id: dto.customer_id ?? null,
          },
          is_draft: isDraft,
          // CP-POS-CREAR-EDITAR-COBRAR-001 — Round 3.5 MAJOR.
          // `coupon_changed` alone doesn't tell SIEM rules WHICH coupon
          // was removed/applied. Surface both `coupon_code_before` and
          // `coupon_code_after` so a rule like "operator removed
          // `WELCOME5` and applied `SUMMER20` on a draft > $X" can match
          // directly. `coupon_code_before` is null when no coupon was
          // previously applied; `coupon_code_after` is null when the
          // operator cleared the coupon. We log code lengths only when
          // the codes contain PII-style content; here we treat the code
          // as non-sensitive (it's already shown to the cashier and
          // printed on the ticket) so the literal value travels.
          coupon_changed: couponChanged,
          coupon_code_before: currentCode || null,
          coupon_code_after: requestedCode || null,
          // Carry the idempotency key into the audit row so future calls
          // with the same key short-circuit via step 2.5. Without this,
          // a retry would re-execute the whole pipeline.
          ...(dto.idempotency_key
            ? { idempotency_key: dto.idempotency_key }
            : {}),
        },
        orderId,
      );
    } catch (err) {
      // El audit es observabilidad, no bloquea el commit.
      this.logger.warn(
        `[editor] audit event failed: ${(err as Error).message}`,
      );
    }

    // 17) Carril B - B3: empuja al SSE del store DESPUES del commit + audit.
    // Si nadie escucha, no-op. Los handlers @OnEvent ya cubren order.created,
    // order.status_changed y order.shipping_assigned; este evento es propio
    // del editor (cambios en items, totales, cupón, shipping, notas).
    this.orderSse.pushOrderEvent(
      storeId,
      orderId,
      'order.items.updated',
      {
        order_number: result?.order_number,
        item_count: dto.items.length,
        is_draft: isDraft,
      },
    );
    await this.requestKitchenAfterEdit(storeId, orderId);

    return result;
  }

  async applyOrderCoupon(orderId: number, dto: ApplyOrderCouponDto) {
    return executeApplyOrderCoupon(
      {
        prisma: this.prisma,
        couponsService: this.couponsService,
        promotionEngine: this.promotionEngine,
        auditService: this.auditService,
        orderSse: this.orderSse,
        logger: this.logger,
        plannedLinePreDiscountTax: (line) =>
          this.plannedLinePreDiscountTax(line),
        grossOfPlannedLines: (lines) => this.grossOfPlannedLines(lines),
        sumPlannedOrderLines: (lines) => this.sumPlannedOrderLines(lines),
        applyGrossDiscountToPlannedLines: (lines, gross, split) =>
          this.applyGrossDiscountToPlannedLines(lines, gross, split),
        computeOrderGrandTotal: (args) => this.computeOrderGrandTotal(args),
        assertTotalNotBelowPaid: (tx, id, storeId, nextGrandTotal) =>
          this.assertTotalNotBelowPaid(tx, id, storeId, nextGrandTotal),
        findOne: (id) => this.findOne(id),
      },
      orderId,
      dto,
    );
  }

  async assignShipping(orderId: number, dto: AssignShippingMethodDto) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
    });

    if (!order) {
      throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    }

    // Paso 5 (B2) — el envío mueve `shipping_cost`/`grand_total`: con
    // cuentas independientes activas se cobra cada cuenta primero, igual
    // que en `update()` y el editor.
    assertNoActiveFinancialSplit(order);

    const lockedStates: string[] = [
      'shipped',
      'delivered',
      'finished',
      'cancelled',
      'refunded',
    ];
    if (lockedStates.includes(order.state)) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_LOCKED_001);
    }

    const method = await this.prisma.shipping_methods.findFirst({
      where: { id: dto.shipping_method_id, store_id: storeId, is_active: true },
    });

    if (!method) {
      throw new VendixHttpException(ErrorCodes.ORD_SHIP_INVALID_METHOD_001);
    }

    let shippingCost = dto.shipping_cost ?? 0;
    let resolvedRateId: number | null = dto.shipping_rate_id ?? null;
    // Costo que dicta la tarifa (o el cálculo). Si el operador digitó otro
    // ⇒ costo manual ⇒ el envío va SIN impuesto (copia vacía).
    let rateCost: number | null = null;
    // r4 — costo que pondría el servidor sin `shipping_cost` (null = sin
    // tarifa ni cálculo: cuenta como $0 para la puerta del permiso).
    let serverShippingCost: number | null = null;

    // Auto-calculate: resolve rate + cost from customer's shipping address
    if (dto.auto_calculate && !dto.shipping_rate_id) {
      const options = method.type === 'pickup'
        ? await this.shippingCalculatorService.quotePickupRates(storeId, method.id)
        : await this.quoteOrderShippingOptions(orderId, storeId);
      if (!options) {
        throw new VendixHttpException(
          ErrorCodes.ORD_SHIP_NO_RATE_FOR_ADDRESS_001,
        );
      }

      const match = options.find((option) => option.method_id === method.id);
      if (!match) {
        throw new VendixHttpException(
          ErrorCodes.ORD_SHIP_NO_RATE_FOR_ADDRESS_001,
        );
      }

      resolvedRateId = match.rate_id;
      rateCost = Number(match.cost);
      serverShippingCost = rateCost;
      if (dto.shipping_cost === undefined) {
        shippingCost = Number(match.cost);
      }
    } else if (dto.shipping_rate_id) {
      const rate = await this.prisma.shipping_rates.findFirst({
        where: { id: dto.shipping_rate_id, is_active: true },
      });

      if (!rate || rate.shipping_method_id !== method.id) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_RATE_MISMATCH_001);
      }

      // Costo esperado de la tarifa (paso 5: helper compartido con
      // `update()`; mismo contrato que
      // `PaymentsService.resolvePosShippingTax`, 16081a2ab).
      rateCost = await this.resolveExpectedRateCost(
        rate,
        orderId,
        storeId,
        method,
      );
      if (method.type === 'pickup' && rateCost == null) {
        throw new VendixHttpException(ErrorCodes.ORD_SHIP_RATE_MISMATCH_001);
      }
      if (dto.shipping_cost === undefined) {
        shippingCost = rateCost ?? Number(rate.base_cost);
      }
      serverShippingCost = rateCost ?? Number(rate.base_cost);
    }

    // Hotfix pos-direccion-cliente (r4) — un `shipping_cost` escrito a mano
    // pasa por la misma puerta que el cobro POS: sin
    // `store:pos:shipping_price_override`, más de $49 lejos del costo que
    // pone el servidor (tarifa o cálculo; sin tarifa, $0) se rechaza y dentro
    // del margen se guarda el del servidor; con el permiso se guarda y se
    // audita (`shipping_price_overridden`).
    let manualShippingAudit: PosManualShippingAudit | null = null;
    if (dto.shipping_cost !== undefined) {
      const resolved = this.resolveApiShippingCost(
        roundMoney(Number(dto.shipping_cost)),
        serverShippingCost,
      );
      shippingCost = resolved.cost;
      manualShippingAudit = resolved.audit;
    }

    // Paso 2 (checkout-whatsapp-location-fallback) — una orden con pagos ya
    // aplicados no puede cambiar su costo de envío aquí: el pago ya se
    // aplicó sobre el grand_total anterior, y cambiar el costo ahora
    // desincroniza total_paid/remaining_balance sin tocar el pago.
    // Reasignar método/tarifa SIN que cambie el costo sigue permitido.
    const hasAppliedPayments = Number(order.total_paid ?? 0) > 0;
    const shippingCostChanged = differsByAtLeastCents(
      shippingCost,
      Number(order.shipping_cost ?? 0),
      1,
    );
    if (hasAppliedPayments && shippingCostChanged) {
      throw new VendixHttpException(
        ErrorCodes.ORD_SHIP_CHARGED_COST_CHANGE_001,
      );
    }
    // Orden facturada: sólo se bloquea si el costo cambia (el monto facturado);
    // reasignar método/tarifa al mismo costo sigue permitido.
    if (shippingCostChanged) {
      await this.assertOrderNotInvoiceLocked(orderId);
    }

    // Paso 5 (B1+B2) — regla única: sin cambio ⇒ copia intacta; tarifa
    // con su costo ⇒ snapshot; costo manual ⇒ copia vacía.
    const shippingUnchanged =
      !shippingCostChanged &&
      method.id === (order.shipping_method_id ?? null) &&
      (resolvedRateId ?? null) === (order.shipping_rate_id ?? null);
    const shippingTax = await this.resolveShippingTaxChange({
      shippingUnchanged,
      rateId: resolvedRateId,
      rateCost,
      shippingCost,
      storeId,
    });

    const { deriveDeliveryType } =
      await import('../shipping/shipping-derivation.util');
    const deliveryType = deriveDeliveryType(method.type);

    const newGrandTotal = this.computeOrderGrandTotal({
      subtotal: Number(order.subtotal_amount),
      tax: Number(order.tax_amount),
      discount: Number(order.discount_amount),
      shipping: shippingCost,
      tip: order.tip_amount ?? 0,
    });

    // QUI-1543 — la remisión y la ruta cobran lo que diga `remaining_balance`:
    // un pedido por cobrar debe el total nuevo. El rescate de WhatsApp (envío
    // por asignar) también, aunque sea anterior y haya nacido en 0. Los demás
    // en 0 (en línea, POS) y las ventas a crédito no se tocan.
    const isShippingRescue =
      order.channel === 'whatsapp' &&
      order.delivery_type === 'other' &&
      !order.shipping_method_id;
    const owesNewTotal =
      !hasAppliedPayments &&
      order.payment_form !== '2' &&
      (Number(order.remaining_balance ?? 0) > 0 || isShippingRescue);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (owesNewTotal) {
        // `total_paid: 0`: si un pago entró mientras tanto, manda su saldo.
        await tx.orders.updateMany({
          where: { id: orderId, store_id: storeId, total_paid: 0 },
          data: { remaining_balance: newGrandTotal },
        });
      }
      return tx.orders.update({
      where: { id: orderId },
      data: {
        shipping_method_id: method.id,
        shipping_rate_id: resolvedRateId,
        delivery_type: deliveryType,
        shipping_cost: shippingCost,
        // Copia del impuesto del envío: `undefined` ⇒ se conserva la actual.
        ...(shippingTax ?? {}),
        grand_total: newGrandTotal,
        updated_at: new Date(),
      },
      include: {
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
            store_payment_method: {
              omit: { custom_config: true },
              include: { system_payment_method: true },
            },
            // QUI-728 (E.2) — cuenta de destino de la transferencia, para que
            // el detalle de orden responda "¿a qué cuenta entró este dinero?"
            // sin ir a conciliación. Proyección MÍNIMA a propósito: nunca
            // `current_balance` / `opening_balance` / `chart_account_id` /
            // `column_mapping` — el saldo bancario no tiene por qué viajar a
            // una pantalla cuyo único propósito es identificar la cuenta.
            // Misma proyección que el selector de cobro del payment-collector.
            bank_account: {
              select: {
                id: true,
                name: true,
                bank_name: true,
                account_number: true,
              },
            },
          },
          orderBy: { created_at: 'asc' },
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
      },
      });
    });

    this.eventEmitter.emit('order.shipping_assigned', {
      store_id: order.store_id,
      order_id: orderId,
      shipping_method_id: method.id,
      delivery_type: deliveryType,
    });

    // r4 — precio de envío puesto a mano por un usuario con el permiso.
    if (manualShippingAudit && shippingCostChanged) {
      await this.orderHistoryService?.record(this.prisma, {
        orderId,
        storeId,
        organizationId: context?.organization_id ?? null,
        type: 'shipping_price_overridden',
        amount: shippingCost,
        payload: buildShippingOverridePayload({
          audit: manualShippingAudit,
          chargedCost: shippingCost,
          shippingMethodId: method.id,
          shippingRateId: resolvedRateId,
          origin: 'order_api',
          previousCost: Number(order.shipping_cost ?? 0),
        }),
      });
    }

    // Plan order-truth-and-invoice-tz — solo si el envío realmente cambió
    // (mismo `shippingUnchanged` que decide la copia de impuesto arriba);
    // reenviar el mismo método/tarifa/costo es un no-op y no es un evento.
    if (!shippingUnchanged) {
      await this.orderHistoryService?.record(this.prisma, {
        orderId,
        storeId,
        organizationId: context?.organization_id ?? null,
        type: 'shipping_assigned',
        payload: {
          shipping_method_id: method.id,
          shipping_rate_id: resolvedRateId,
          shipping_cost: shippingCost,
        },
      });
    }

    return updated;
  }

  /**
   * Opciones de envío que el calculador del servidor cotiza para esta orden
   * (dirección de envío + líneas persistidas). `null` si la orden no tiene
   * dirección con país; `[]` / `null` en fallo del calculador se tratan como
   * «sin cotización» por el llamador (fallo seguro: nunca se inventa un
   * impuesto). El precio de cada línea es el BRUTO (base + Σ
   * `order_item_taxes`), como en checkout y `PaymentsService`: ADR-08 deja
   * `total_price` en NETO.
   */
  private async quoteOrderShippingOptions(
    orderId: number,
    storeId: number,
  ): Promise<Array<{ method_id: number; rate_id: number; cost: unknown }> | null> {
    const orderForCalc = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        addresses_orders_shipping_address_idToaddresses: true,
        order_items: {
          include: {
            products: {
              select: { id: true, weight: true, product_type: true },
            },
            order_item_taxes: { select: { tax_amount: true } },
          },
        },
      },
    });

    const address =
      orderForCalc?.addresses_orders_shipping_address_idToaddresses;
    if (!address || !address.country_code) return null;

    const items = shippingQuoteItemsOf(orderForCalc?.order_items);

    try {
      return await this.shippingCalculatorService.calculateRates(
        storeId,
        items,
        {
          country_code: address.country_code,
          address_line1: address.address_line1 || undefined,
          state_province: address.state_province || undefined,
          city: address.city || undefined,
          postal_code: address.postal_code || undefined,
          // Paso 2 (unificación de envío) — sin esto el precio por
          // distancia (`vendix-shipping-distance-pricing`) nunca se
          // evaluaba para tarifas ya asignadas a una orden.
          latitude:
            address.latitude != null ? Number(address.latitude) : undefined,
          longitude:
            address.longitude != null ? Number(address.longitude) : undefined,
        },
      );
    } catch (error) {
      this.logger.warn(
        `[assignShipping] no se pudo cotizar el envío de la orden #${orderId}: ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  async remove(id: number) {
    const context = RequestContextService.getContext();
    const order = await this.prisma.orders.findFirst({
      where: {
        id,
        ...(context?.store_id ? { store_id: context.store_id } : {}),
      },
      select: {
        state: true,
        total_paid: true,
        active_financial_split_id: true,
        order_items: { select: { id: true }, take: 1 },
        payments: { select: { id: true }, take: 1 },
        invoices: { select: { id: true }, take: 1 },
        refunds: { select: { id: true }, take: 1 },
        order_installments: { select: { id: true }, take: 1 },
        financial_splits: { select: { id: true }, take: 1 },
        cash_register_movements: { select: { id: true }, take: 1 },
        payment_links: { select: { id: true }, take: 1 },
      },
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    }

    // Hard delete is only for orders without financial history. A cancelled
    // payment still counts as evidence; cancellation keeps the audited row.
    const financialRelations = [
      order.payments,
      order.invoices,
      order.refunds,
      order.order_installments,
      order.financial_splits,
      order.cash_register_movements,
      order.payment_links,
    ];
    if (
      Number(order.total_paid) !== 0 ||
      order.active_financial_split_id != null ||
      financialRelations.some((rows) => rows.length > 0)
    ) {
      throw new VendixHttpException(
        ErrorCodes.ORD_VALIDATE_001,
        'Cannot delete an order with financial records; use the cancellation or return flow.',
        { state: order.state, reason: 'financial_evidence' },
      );
    }

    // A populated draft is an attempted sale, not an empty shell. Its item
    // FK is RESTRICT; a direct delete would surface P2003 as HTTP 500 and
    // cascading manually would erase the intended cancellation audit.
    if (order.order_items.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ORD_VALIDATE_001,
        'Cannot delete an order with items; cancel it to preserve the history.',
        { state: order.state, reason: 'order_items_present' },
      );
    }

    // Use scoped client (implicit via this.prisma).
    try {
      return await this.prisma.orders.delete({ where: { id } });
    } catch (error) {
      // Other nonfinancial FK owners can race the preflight. Never leak a raw
      // Prisma P2003 as SYS_INTERNAL_001.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new VendixHttpException(
          ErrorCodes.ORD_VALIDATE_001,
          'Cannot delete an order with related records; cancel it instead.',
          { state: order.state, reason: 'dependent_records' },
        );
      }
      throw error;
    }
  }

  private async generateOrderNumber(storeId: number): Promise<string> {
    const now = new Date();
    const year = now.getFullYear().toString().slice(-2);
    const month = (now.getMonth() + 1).toString().padStart(2, '0');
    const day = now.getDate().toString().padStart(2, '0');
    const prefix = `ORD${year}${month}${day}`;

    // Filter by store_id for per-store unique order numbers
    const lastOrder = await this.prisma.orders.findFirst({
      where: {
        store_id: storeId,
        order_number: { startsWith: prefix },
      },
      orderBy: { order_number: 'desc' },
    });

    let sequence = 1;
    if (lastOrder) {
      const lastSequence = parseInt(lastOrder.order_number.slice(-4));
      sequence = lastSequence + 1;
    }
    return `${prefix}${sequence.toString().padStart(4, '0')}`;
  }

  /**
   * Órdenes creadas en lo corrido del mes contra el mismo tramo del mes anterior
   * (días en la zona de la tienda). Dos conteos por el índice
   * `(store_id, created_at)`. `null` si el mes anterior no tuvo órdenes.
   */
  private async ordersMonthGrowth(): Promise<number | null> {
    const tz = await resolveStoreTimezoneOrDefault(
      this.prisma,
      RequestContextService.getContext()?.store_id,
    );
    const now = new Date();
    const { year, month } = localCivil(now, tz);
    const monthStart = zonedWallClockToUtc(year, month, 1, 0, 0, 0, 0, tz);
    // `Date.UTC` normaliza el mes 0 a diciembre del año anterior.
    const previousStart = zonedWallClockToUtc(year, month - 1, 1, 0, 0, 0, 0, tz);
    // Un mes anterior más corto termina donde empieza este.
    const previousEnd = new Date(
      Math.min(
        previousStart.getTime() + (now.getTime() - monthStart.getTime()),
        monthStart.getTime(),
      ),
    );
    const [current, previous] = await Promise.all([
      this.prisma.orders.count({ where: { created_at: { gte: monthStart, lte: now } } }),
      this.prisma.orders.count({ where: { created_at: { gte: previousStart, lt: previousEnd } } }),
    ]);
    return computeGrowth(current, previous);
  }

  async getStats(): Promise<OrderStatsDto> {
    // Auto-scoped. QUI-1439: una sola lectura por estado; antes eran cinco
    // conteos y una suma que recorrían las mismas órdenes de la tienda.
    const [byState, ordersGrowthRate] = await Promise.all([
      this.prisma.orders.groupBy({
        by: ['state'],
        _count: { _all: true },
        _sum: { grand_total: true },
      }),
      this.ordersMonthGrowth(),
    ]);
    const rowsOf = (...states: order_state_enum[]) =>
      byState.filter((row) => states.includes(row.state));
    const countOf = (...states: order_state_enum[]) =>
      rowsOf(...states).reduce((total, row) => total + row._count._all, 0);

    const totalOrders = byState.reduce((total, row) => total + row._count._all, 0);
    const pendingOrders = countOf('created', 'pending_payment', 'processing');
    const completedOrders = countOf('delivered', 'finished');
    const cancelledOrders = countOf('cancelled');
    const refundedOrders = countOf('refunded');
    const revenueRows = rowsOf('shipped', 'delivered', 'finished');
    // Sin órdenes vendidas responde 0 (número), como antes.
    const totalRevenue: any = revenueRows.length
      ? revenueRows.reduce(
          (total, row) => total.plus(row._sum.grand_total ?? 0),
          new Prisma.Decimal(0),
        )
      : 0;
    const averageOrderValue =
      totalOrders > 0 ? totalRevenue / totalOrders : 0;

    return {
      total_orders: totalOrders,
      total_revenue: totalRevenue,
      pending_orders: pendingOrders,
      completed_orders: completedOrders,
      cancelled_orders: cancelledOrders,
      refunded_orders: refundedOrders,
      average_order_value: averageOrderValue,
      orders_growth_rate: ordersGrowthRate,
    };
  }

  /**
   * QUI-1284 — responsables de la orden: `seller`, `registered_by` y el
   * `collector` de cada pago. El movimiento de caja solo se lee para deducirlo.
   */
  private attachOrderPeople(order: any): void {
    const creator = order.users_orders_created_by ?? null;
    order.seller = orderSeller(order);
    order.registered_by = creator
      ? { user_id: creator.id, name: personName(creator) }
      : null;
    for (const payment of order.payments ?? []) {
      payment.collector = paymentCollector(payment, saleLane(order));
      delete payment.cash_register_movements;
      delete payment.collected_by;
    }
    delete order.users_orders_seller;
    delete order.users_orders_created_by;
  }

  /**
   * QUI-1284 — abonos recibidos desde Cartera. `registerPayment` los guarda en
   * `ar_payments` (con `created_by`) sin fila en `payments`, así que
   * {@link attachOrderPeople} no los ve. Solo los que no tienen `payment_id`: los
   * que sí lo tienen ya salen en `order.payments` con su cobrador.
   */
  private async attachReceivableCollections(order: any): Promise<void> {
    const rows = await this.prisma.ar_payments.findMany({
      where: {
        payment_id: null,
        accounts_receivable: {
          store_id: order.store_id,
          source_type: { in: ['credit_sale', 'order'] },
          source_id: order.id,
        },
      },
      select: {
        id: true,
        amount: true,
        payment_date: true,
        payment_method: true,
        reference: true,
        created_by: true,
      },
      orderBy: { id: 'asc' },
    });
    const userIds = [
      ...new Set<number>(
        rows.flatMap((row) => (row.created_by ? [row.created_by] : [])),
      ),
    ];
    const people = userIds.length
      ? await this.prisma.users.findMany({
          where: { id: { in: userIds } },
          select: ORDER_PERSON_SELECT,
        })
      : [];
    const byId = new Map(people.map((person) => [person.id, person]));
    order.receivable_collections = rows.map((row) => ({
      id: row.id,
      amount: row.amount,
      payment_date: row.payment_date,
      payment_method: row.payment_method,
      collector: receivableCollector(
        row.created_by ? byId.get(row.created_by) : null,
      ),
      // QUI-1360 — se abonó con saldo a favor: esa persona no recibió dinero.
      from_customer_credit:
        !row.payment_method && !!row.reference?.startsWith(SURPLUS_ABONO_REFERENCE),
    }));
  }

  /**
   * QUI-1284 — corrige el vendedor de una orden. Exige permiso propio, valida que
   * el nuevo vendedor sea un usuario activo de la tienda y deja en el historial
   * quién lo cambió, el anterior y el nuevo. No toca quién cobró ni los pagos.
   */
  async updateSeller(orderId: number, sellerUserId: number) {
    await this.changeSeller(orderId, sellerUserId);
    return this.findOne(orderId);
  }

  /** {@link updateSeller} sin releer la orden: lo usa también la edición masiva. */
  async changeSeller(orderId: number, sellerUserId: number): Promise<void> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const policy = readSellerCodePolicy(await this.settingsService.getSettings());
    if (!policy.enabled) {
      throw new VendixHttpException(ErrorCodes.SELLER_FEATURE_OFF_001);
    }
    const next = await findActiveSellerById(this.prisma, storeId, sellerUserId);

    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id FROM orders WHERE id = ${orderId} AND store_id = ${storeId} FOR UPDATE
      `;
      if (!locked.length) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
      const order = await tx.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: {
          users_orders_seller: { select: ORDER_PERSON_SELECT },
          users_orders_created_by: { select: ORDER_CREATOR_SELECT },
        },
      });
      const previous = order ? orderSeller({ ...order, store_id: storeId }) : null;
      if (previous?.user_id === next.id) return;
      await tx.orders.updateMany({
        where: { id: orderId, store_id: storeId },
        data: { seller_user_id: next.id, updated_at: new Date() },
      });
      await this.orderHistoryService?.record(tx, {
        orderId,
        storeId,
        organizationId: RequestContextService.getContext()?.organization_id ?? null,
        type: 'seller_changed',
        payload: {
          from_user_id: previous?.user_id ?? null,
          from_label: previous?.name ?? null,
          to_user_id: next.id,
          to_label: personName(next),
        },
      });
    });
  }

  /**
   * QUI-1396 — reserva de hotel de la orden con sus anticipos ya repartidos,
   * igual que en `findOne`. Lanza si la orden no existe o es de otra tienda.
   */
  private async loadTimelineReservation(orderId: number) {
    const store_id = RequestContextService.getContext()?.store_id;
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, ...(store_id ? { store_id } : {}) },
      select: {
        id: true,
        lodging_folio: {
          select: {
            reservation: {
              select: {
                reservation_number: true,
                deposits: lodgingDepositsArgs(store_id),
              },
            },
          },
        },
      },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    const reservation = order.lodging_folio?.reservation;
    if (!reservation) return null;
    const { received, movements } =
      splitDepositsForOrderDetail<LodgingDepositProjection>(reservation.deposits);
    return {
      reservation_number: reservation.reservation_number,
      deposits: received,
      deposit_movements: movements,
    };
  }

  /**
   * Plan order-truth-and-invoice-tz — Paso 7.
   *
   * Fuente única: si la orden ya tiene `order_events` (escritos por
   * `OrderHistoryService` desde el paso 6), el timeline sale SOLO de ahí,
   * ascendente. Las órdenes anteriores al cambio no tienen ninguna fila en
   * `order_events`, así que caen al `audit_logs` de siempre (`legacy: true`),
   * sin tocar datos ni su etiquetado actual.
   */
  async getTimeline(
    orderId: number,
  ): Promise<{ legacy: boolean; events: unknown[] }> {
    // QUI-1396 — el historial solo necesita saber que la orden es de esta tienda
    // y los anticipos de su reserva: no arma el detalle completo (`findOne`).
    const [reservation, events] = await Promise.all([
      this.loadTimelineReservation(orderId),
      this.orderHistoryService?.listForOrder(orderId) ?? [],
    ]);

    // QUI-1063 — pasos de solo lectura derivados del libro de anticipos de la
    // reserva (recibido / aplicado / retenido). No se escriben en
    // `order_events` ni `audit_logs`; ids string que no chocan con los reales.
    const depositRows = reservation
      ? [...(reservation.deposits ?? []), ...(reservation.deposit_movements ?? [])]
      : [];
    const toDepositEvents = (rows: LodgingDepositProjection[]) =>
      reservation
        ? depositTimelineEvents(reservation.reservation_number, rows)
        : [];
    // Fecha nula o inválida cuenta como 0 al ordenar.
    const time = (value: unknown) => {
      if (value == null) return 0;
      const ms = new Date(value as string | Date).getTime();
      return Number.isNaN(ms) ? 0 : ms;
    };
    const byDate = (a: { created_at: unknown }, b: { created_at: unknown }) =>
      time(a.created_at) - time(b.created_at);

    // `audit_logs` de la orden (rama legacy y su prefijo en órdenes previas
    // al historial inmutable). `before` limita a lo anterior al primer evento.
    const loadAuditLogs = (before?: Date) =>
      this.prisma.audit_logs.findMany({
        where: {
          resource: 'orders',
          resource_id: orderId,
          action: {
            notIn: ['VIEW', 'SEARCH', 'view', 'search'],
          },
          ...(before ? { created_at: { lt: before } } : {}),
        },
        include: {
          users: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
              avatar_url: true,
            },
          },
        },
        orderBy: {
          created_at: 'desc',
        },
      });

    if (events.length > 0) {
      // QUI-1063 — `applyDeposit` registra a la vez la fila `applied` y un
      // `payment_registered` con el mismo `payment_id`: no se duplica el
      // paso; el evento real se anota (solo en la respuesta) con la reserva.
      const appliedByPayment = new Map<number, string>();
      for (const row of depositRows) {
        if (
          reservation &&
          row.kind === 'applied' &&
          row.status === 'completed' &&
          row.payment_id != null
        ) {
          appliedByPayment.set(row.payment_id, reservation.reservation_number);
        }
      }
      const annotated = new Set<number>();
      const mapped: Array<{ created_at: unknown }> = events.map((evt) => {
        const reservationNumber =
          evt.event_type === 'payment_registered' && evt.payment_id != null
            ? appliedByPayment.get(evt.payment_id)
            : undefined;
        if (reservationNumber && evt.payment_id != null) {
          annotated.add(evt.payment_id);
        }
        return {
          id: evt.id,
          event_type: evt.event_type,
          from_state: evt.from_state,
          to_state: evt.to_state,
          // El nombre congelado en el evento (`actor_label`, inmutable)
          // manda: el historial no cambia si el usuario se renombra o se
          // borra. El nombre vivo solo cubre filas sin etiqueta.
          actor:
            evt.actor_label || evt.users
              ? {
                  user_id: evt.actor_user_id ?? evt.users?.id ?? null,
                  name:
                    evt.actor_label ??
                    `${evt.users?.first_name ?? ''} ${evt.users?.last_name ?? ''}`.trim(),
                  type: evt.actor_type ?? null,
                }
              : null,
          actor_source: evt.actor_source,
          actor_type: evt.actor_type ?? null,
          payment_id: evt.payment_id,
          order_item_id: evt.order_item_id,
          amount: evt.amount,
          payload: reservationNumber
            ? {
                ...((evt.payload as Record<string, unknown> | null) ?? {}),
                lodging_deposit_applied: { reservation_number: reservationNumber },
              }
            : withoutStockCost(evt.payload),
          created_at: evt.created_at,
        };
      });
      const depositEvents = toDepositEvents(
        depositRows.filter(
          (row) =>
            !(row.kind === 'applied' && row.payment_id != null && annotated.has(row.payment_id)),
        ),
      );
      // Orden anterior al historial inmutable (sin `order_created`): su
      // historial previo vive solo en `audit_logs`. Se antepone lo anterior
      // al primer evento para no perderlo al editarla ahora (sin duplicar).
      const priorAudit = events.some((evt) => evt.event_type === 'order_created')
        ? []
        : (
            await loadAuditLogs(
              new Date(Math.min(...events.map((evt) => time(evt.created_at)))),
            )
          ).map((log) => legacyAuditTimelineEvent(log));
      return {
        legacy: false,
        events: [...priorAudit, ...mapped, ...depositEvents].sort(byDate),
      };
    }

    const logs = await loadAuditLogs();

    // Rama legacy: no hay `payment_registered`, el sintético se mantiene.
    const depositEvents = toDepositEvents(depositRows);
    if (depositEvents.length === 0) return { legacy: true, events: logs };
    // Rama legacy: descendente, igual que `audit_logs`.
    return {
      legacy: true,
      events: [...logs, ...depositEvents].sort((a, b) => byDate(b, a)),
    };
  }

  /**
   * Bug 7 — Resuelve el estado inicial de la orden al crearla.
   *
   * Reglas:
   *  - Si el caller pasó `state` explícito, se respeta.
   *  - Si `delivery_type === 'home_delivery'` Y al menos un item es
   *    `product_type='prepared'` (plato), retorna `pending_delivery` para
   *    que la orden quede esperando Despachar → Entregar → Finalizar.
   *  - En cualquier otro caso, retorna `created` (default histórico).
   *
   * La detección de "prepared" usa los items del DTO. Si el item NO trae
   * `product_type` (caso de productos nuevos o líneas sin expandir), se
   * considera NO-prepared y la orden sigue el flujo normal. Esto evita
   * falsos positivos en líneas sin expandir.
   */
  private async resolveInitialOrderState(
    dto: CreateOrderDto,
  ): Promise<order_state_enum> {
    if (dto.state) {
      return dto.state as order_state_enum;
    }
    const deliveryType = (dto as any).delivery_type;
    if (deliveryType !== 'home_delivery') {
      return order_state_enum.created;
    }
    const items = dto.items || [];
    const hasPreparedItem = items.some(
      (it: any) => it.product_type === 'prepared',
    );
    if (hasPreparedItem) {
      return 'pending_delivery' as order_state_enum;
    }
    return order_state_enum.created;
  }

  /**
   * CP-POS-SVC-PERF-001 / C.4 — mirror of
   * `ReservationsService.generateBookingNumber` (same prefix scheme
   * `BKG-YYYYMMDD-NNNN`). Implemented locally so OrdersService does not
   * gain a circular dep on ReservationsService. Accepts a `tx` so the
   * findFirst runs inside the same transaction the booking is created
   * in, avoiding a race where two concurrent editor PUTs of the same
   * date see the same last sequence and produce duplicate numbers.
   */
  private async generateBookingNumberForEditor(
    tx: Prisma.TransactionClient,
    store_id: number,
    date: string,
  ): Promise<string> {
    const targetDate = new Date(date);
    const year = targetDate.getUTCFullYear().toString();
    const month = (targetDate.getUTCMonth() + 1)
      .toString()
      .padStart(2, '0');
    const day = targetDate.getUTCDate().toString().padStart(2, '0');
    const prefix = `BKG-${year}${month}${day}-`;

    const lastBooking = await tx.bookings.findFirst({
      where: {
        store_id,
        booking_number: { startsWith: prefix },
      },
      orderBy: { booking_number: 'desc' },
    });

    let sequence = 1;
    if (lastBooking) {
      const lastSequence = parseInt(lastBooking.booking_number.slice(-4));
      sequence = lastSequence + 1;
    }
    return `${prefix}${sequence.toString().padStart(4, '0')}`;
  }

  /**
   * Resuelve TODAS las `tax_rate` por producto en UN batch lookup — una
   * entrada por tasa (N filas, decisión F-002/F-015: ya no hay ganador).
   *
   * El DTO del POS llega con un snapshot agregado por línea
   * (`tax_amount_item`, `tax_rate` como fracción) — sin `tax_rate_id`, sin
   * `tax_name`, sin `tax_type`, sin flags. Para construir las filas de
   * `order_item_taxes` que respalden la cabecera del tiquete, leemos todas
   * las tasas de todas las asignaciones con su `is_inclusive` por
   * asignación (F-012). Si el producto no tiene asignaciones, el `Map`
   * queda sin entrada y la línea pasa a su segunda fuente de catálogo, la
   * categoría declarada (`resolveDeclaredTaxCategories`); sin ninguna de las
   * dos no se escribe desglose (QUI-INC — ya no hay fallback fabricado).
   *
     * NOTA DE CONVERGENCIA (A.4 sobre A.3 ya aterrizado): este lookup lee las
   * MISMAS tablas con la MISMA cadena de flag que
   * `TaxesService.calculateProductTaxes` (asignación ?? tasa, F-012/F-020) —
   * el `break` + `take: 1` que los hacía divergir (CAVEAT QUI-772) ya no
   * existe en ningún eje. Se mantiene el batch (`findMany in:`, una sola
   * ronda) en vez de inyectar el servicio porque `calculateProductTaxes` es
   * por producto (N+1) y su inyección requeriría tocar `orders.module.ts`
   * (fuera de alcance A.4-canales). El reparto del snapshot a prorrata
   * (`splitTaxSnapshotAcrossRates`) preserva la Σ al centavo porque acá no
   * se recalcula — recalcular descuadraría la cabecera.
   *
   * Misma forma de batch lookup que `assertSaleVatAllowed` arriba — sin
   * N+1 por línea. Las relaciones `product_tax_assignments`,
   * `tax_categories` y `tax_rates` no requieren scope explícito; el
   * `StorePrismaService` solo escopea las tablas registradas (products
   * hereda el filtro por tienda vía `id` que ya viene validado arriba).
   */
  private async resolveLineTaxesForOrder(
    productIds: number[],
  ): Promise<Map<number, ResolvedLineTax[]>> {
    const map = new Map<number, ResolvedLineTax[]>();
    if (productIds.length === 0) return map;

    const products = await this.prisma.products.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        product_tax_assignments: {
          select: {
            is_inclusive: true,
            tax_categories: {
              select: {
                tax_type: true,
                tax_rates: {
                  select: {
                    id: true,
                    name: true,
                    rate: true,
                    is_compound: true,
                    is_inclusive: true,
                    priority: true,
                  },
                  orderBy: { priority: 'desc' },
                },
              },
            },
          },
        },
      },
    });

    for (const p of products) {
      const rows: ResolvedLineTax[] = [];
      for (const assignment of p.product_tax_assignments ?? []) {
        // Misma cadena que `calculateProductTaxes` (A.3): la asignación
        // manda; la tasa aporta el default canónico cuando la asignación no
        // lo trae. El cast tolera clientes generados antes de A.1.
        const assignmentInclusive =
          (assignment as { is_inclusive?: boolean | null }).is_inclusive ??
          undefined;
        for (const rate of assignment.tax_categories?.tax_rates ?? []) {
          const rateInclusive =
            (rate as { is_inclusive?: boolean | null }).is_inclusive ?? false;
          rows.push({
            id: rate.id,
            name: rate.name,
            rate: rate.rate,
            is_compound: rate.is_compound ?? false,
            tax_type: assignment.tax_categories?.tax_type ?? null,
            is_inclusive: assignmentInclusive ?? rateInclusive,
          });
        }
      }
      // Sin `take: 1`, sin `break`, sin ganador (F-002/F-015): todas las
      // tasas viajan como filas propias, cada una con su flag.
      if (rows.length > 0) map.set(p.id, rows);
    }
    return map;
  }

  /**
   * QUI-INC — resuelve las `tax_categories` DECLARADAS por línea
   * (`CreateOrderItemDto.tax_category_id`) a las mismas `ResolvedLineTax` que
   * produce `resolveLineTaxesForOrder`, para que ambas fuentes entren por el
   * MISMO constructor de filas y ninguna necesite un default propio.
   *
   * Por qué existe: `buildOrderItemTaxesCreate` tenía un fallback que, sin
   * asignaciones de producto, escribía `tax_name:'IVA'` + `tax_type:'iva'`
   * junto al `prisma.create`. Como en la capa de lectura «sin tipar significa
   * IVA» (`vendix-tax-typing`), ese default no podía distinguir «categoría
   * genuinamente sin tipar» de «categoría INC que nadie propagó»: convertía la
   * segunda en la primera, y esa fila viaja intacta a `invoice_taxes` y al XML
   * firmado. Acá el default se resuelve en la FILA FUENTE: `tax_type` sale de
   * `tax_categories` (dueña única de la columna — ver `schema.prisma`), que es
   * la misma fila que aporta nombre, tarifa y flag inclusivo.
   *
   * Alcance multi-tenant EXPLÍCITO: `tax_categories` está en
   * `store_scoped_models`, así que el cliente con scope forzaría
   * `store_id = contexto` y dejaría fuera las categorías de ORGANIZACIÓN
   * (`store_id IS NULL`, `organization_id` propio), que son legítimas para la
   * tienda. Se usa el escape hatch `withoutScope()` con el predicado OR
   * escrito a mano — exactamente el mismo que `payments.service.ts`
   * (`calculateTaxCategoryTaxes`) aplica en el carril de cobro.
   *
   * Falla RUIDOSA: un id declarado que no se resuelve en ese alcance lanza
   * `ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001` (422) en vez de degradar a IVA.
   * Un batch (`findMany in:`), no N+1.
   */
  private async resolveDeclaredTaxCategories(
    categoryIds: number[],
    storeId: number,
    // C3/H13: a legacy ICA/withholding category is accepted only when the order
    // already carries it (`orderId` given): an untouched persisted line echoes
    // its category; any new line or changed category is rejected.
    options: { rejectNonSales?: boolean; orderId?: number } = {},
  ): Promise<Map<number, ResolvedLineTax[]>> {
    const map = new Map<number, ResolvedLineTax[]>();
    if (categoryIds.length === 0) return map;

    const unscoped = this.prisma.withoutScope();
    const store = await unscoped.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });
    const organizationId =
      store?.organization_id ??
      RequestContextService.getContext()?.organization_id ??
      null;

    // Mismo alcance que el carril de cobro: la categoría de la tienda, o la
    // de la organización cuando es de nivel organización (`store_id IS NULL`).
    const scopeOptions: Prisma.tax_categoriesWhereInput[] = [
      { store_id: storeId },
    ];
    if (organizationId != null) {
      scopeOptions.push({ organization_id: organizationId, store_id: null });
    }

    const categories = await unscoped.tax_categories.findMany({
      where: { id: { in: categoryIds }, OR: scopeOptions },
      select: {
        id: true,
        tax_type: true,
        is_inclusive: true,
        tax_rates: {
          select: {
            id: true,
            name: true,
            rate: true,
            is_compound: true,
            is_inclusive: true,
            priority: true,
          },
          orderBy: { priority: 'desc' },
        },
      },
    });

    if (options.rejectNonSales) {
      // C3/H13: ICA and legacy withholdings are not sales taxes: never charge
      // them by id on a new declaration (rows stay untouched in the DB).
      const persistedRateIds = new Set<number>();
      if (options.orderId != null) {
        const persisted = await unscoped.order_item_taxes.findMany({
          where: {
            tax_rate_id: { not: null },
            order_items: { order_id: options.orderId },
          },
          select: { tax_rate_id: true },
        });
        for (const row of persisted) {
          if (row.tax_rate_id != null) persistedRateIds.add(row.tax_rate_id);
        }
      }
      const blocked = categories.find(
        (c) =>
          isNonSalesTaxType(c.tax_type) &&
          !(c.tax_rates ?? []).some((r) => persistedRateIds.has(r.id)),
      );
      if (blocked) {
        throw new VendixHttpException(
          blocked.tax_type === 'ica'
            ? ErrorCodes.TAX_ICA_NOT_SALES_TAX_001
            : ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001,
        );
      }
    }

    for (const category of categories) {
      map.set(
        category.id,
        (category.tax_rates ?? []).map((rate) => ({
          id: rate.id,
          name: rate.name,
          rate: rate.rate,
          is_compound: rate.is_compound ?? false,
          // La categoría es la ÚNICA dueña de `tax_type` (ni `tax_rates` ni
          // `product_tax_assignments` tienen la columna). Se propaga tal cual,
          // incluido el `null`: el default canónico «sin tipar ⇒ IVA» lo
          // aplica `buildOrderItemTaxesCreate` sobre ESTA fila fuente, no
          // sobre un hueco anónimo.
          tax_type: category.tax_type ?? null,
          // Misma cadena que `resolveLineTaxesForOrder` (la categoría juega el
          // papel de la asignación: manda, y la tasa aporta el default
          // canónico). `payments.service.ts` usa `categoría ?? false` en la
          // línea ad-hoc (F-052); sólo difieren cuando la categoría es NULL y
          // la tasa marca inclusivo — ahí gana el dato de la tasa, que es la
          // fila que define el precio.
          is_inclusive: category.is_inclusive ?? rate.is_inclusive ?? false,
        })),
      );
    }

    const unresolved = categoryIds.filter((id) => !map.has(id));
    if (unresolved.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001,
        undefined,
        { tax_category_ids: unresolved, store_id: storeId },
      );
    }

    return map;
  }

  /**
   * H-2 (L28): a `station_rate` rental is taxed with its STATION's rental tax in every channel (the POS
   * rule), never with the product's assignments. Its line arrives at the frozen quote, which already is the
   * gross of that tax (`RentalQuoteService`), so the rows are resolved as inside it: the line total is
   * exactly the quote whether the station tax is inclusive or exclusive. Keyed by line index; an empty list
   * means the station charges no tax. A line whose booking has no live station keeps the ordinary sources.
   * QUI-1413: a booking with frozen terms keeps the charge mode and the tax it was quoted with.
   */
  private async resolveStationRentalLineRates(
    items: Array<{ product_id?: number | null; booking_id?: number | null }>,
    stationProductIds: Set<number>,
    stationRateProductIds: Set<number>,
    storeId: number,
  ): Promise<Map<number, ResolvedLineTax[]>> {
    const byIndex = new Map<number, ResolvedLineTax[]>();
    const lines = items
      .map((item, index) => ({ index, product_id: item.product_id, booking_id: item.booking_id }))
      .filter(
        (line): line is { index: number; product_id: number; booking_id: number } =>
          line.product_id != null &&
          (stationProductIds.has(line.product_id) || stationRateProductIds.has(line.product_id)) &&
          typeof line.booking_id === 'number',
      );
    if (lines.length === 0) return byIndex;

    const allocations = await this.prisma.service_allocations.findMany({
      where: {
        store_id: storeId,
        booking_id: { in: lines.map((line) => line.booking_id) },
        state: { in: ['held', 'payment_pending', 'confirmed'] },
      },
      select: { booking_id: true, station_id: true, station_terms: true },
    });
    const allocationByBooking = new Map<number, { station_id: number; station_terms: unknown }>();
    for (const allocation of allocations) allocationByBooking.set(allocation.booking_id, allocation);
    const rated = lines.flatMap((line) => {
      const allocation = allocationByBooking.get(line.booking_id);
      if (!allocation) return [];
      const terms = termsBelongTo(allocation.station_terms, line.product_id) ? allocation.station_terms : null;
      const byStationRate = terms ? termsPricingMode(terms) === 'station_rate' : stationRateProductIds.has(line.product_id);
      return byStationRate ? [{ index: line.index, stationId: allocation.station_id, terms }] : [];
    });
    if (rated.length === 0) return byIndex;

    const stations = await this.prisma.service_stations.findMany({
      where: { id: { in: [...new Set(rated.map((line) => line.stationId))] }, store_id: storeId },
      select: { id: true, rental_tax_category_id: true, rental_tax_is_inclusive: true },
    });
    const stationById = new Map<number, { rental_tax_category_id: number | null; rental_tax_is_inclusive: boolean }>();
    for (const station of stations) stationById.set(station.id, station);
    for (const line of rated) {
      const live = stationById.get(line.stationId);
      if (!live) continue;
      const station = withStationTerms(live, line.terms);
      const rows = this.shippingTaxService
        ? await this.shippingTaxService.taxRowsForCategory(null, {
            tax_category_id: station.rental_tax_category_id ?? null,
            tax_is_inclusive: station.rental_tax_is_inclusive ?? true,
            store_id: storeId,
          })
        : [];
      byIndex.set(
        line.index,
        rows.map((row) => ({
          id: row.tax_rate_id,
          name: row.name,
          rate: row.rate,
          is_compound: false,
          tax_type: row.tax_type ?? null,
          // The quote is a gross: priced as inclusive so the line totals it, stored with the station's real flag.
          is_inclusive: true,
          stored_is_inclusive: row.is_inclusive,
        })),
      );
    }
    return byIndex;
  }

  /**
   * P0-1 / P0-4 / P1-2 (auditoría impuestos por producto) — plan fiscal
   * server-side de UNA línea del carril de órdenes. El precio lo trae el
   * cliente (puede estar negociado); el impuesto, su clasificación y su monto
   * salen del CATÁLOGO con UN solo resolve (`resolveServerLineTax`).
   *
   * Fuentes de tasas, en precedencia (QUI-INC, sin cambio):
   *   1. `product_tax_assignments` del producto.
   *   2. `tax_category_id` declarado por la línea, sólo si (1) no aporta nada.
   * Línea sin producto y sin categoría declarada (custom manual): no hay fila
   * de catálogo de la que resolver un impuesto — conserva el escalar del
   * cliente y no escribe `order_item_taxes` (mismo comportamiento previo).
   *
   * Si el cliente mandó `tax_amount_item` y difiere ≥1 ¢ del calculado, gana
   * el servidor y queda un warn (decisión P1-2: no se rechaza, ver docblock de
   * `create`).
   */
  private planServerOrderLine(
    item: {
      product_id?: number | null;
      tax_category_id?: number | null;
      unit_price: unknown;
      final_unit_price?: unknown;
      total_price?: unknown;
      quantity: unknown;
      weight?: unknown;
      tax_rate?: unknown;
      tax_amount_item?: unknown;
      is_price_overridden?: boolean;
    },
    priceUnitQuantity: number | null | undefined,
    ratesByProductId: Map<number, ResolvedLineTax[]>,
    declaredTaxCategoryRows: Map<number, ResolvedLineTax[]>,
    catalogShelfPrice: number | null | undefined,
    logContext: string,
    /**
     * H-2: rows of a `station_rate` rental line (see `resolveStationRentalLineRates`). When present they
     * replace every other source, and an empty list means "no tax"; the line price is their gross.
     */
    stationRentalRates?: ResolvedLineTax[],
  ): PlannedOrderLine {
    const productRates =
      item.product_id != null
        ? ratesByProductId.get(Number(item.product_id)) ?? null
        : null;
    const rates = stationRentalRates
      ? stationRentalRates
      : productRates && productRates.length > 0
        ? productRates
        : item.tax_category_id
          ? declaredTaxCategoryRows.get(Number(item.tax_category_id)) ?? null
          : null;
    // The quote is the gross: the inclusive station rows are cleared from it, never added on top.
    if (stationRentalRates?.length && item.final_unit_price == null) {
      item = { ...item, final_unit_price: item.unit_price };
    }

    if (item.product_id == null && !(rates && rates.length > 0)) {
      const unitPrice = Number(item.unit_price ?? 0);
      const perUnitTax =
        item.tax_amount_item == null ? null : Number(item.tax_amount_item);
      const lineUnits = resolveLineUnits({
        quantity: item.quantity,
        weight: item.weight,
        price_unit_quantity: priceUnitQuantity,
      });
      return {
        unit_price: unitPrice,
        total_price: Number(item.total_price ?? 0),
        tax_rate: item.tax_rate == null ? null : Number(item.tax_rate),
        tax_amount_item: perUnitTax,
        final_unit_price:
          item.final_unit_price != null
            ? Number(item.final_unit_price)
            : unitPrice,
        line_tax_total: roundMoney((perUnitTax ?? 0) * lineUnits),
        taxes: [],
        source: 'custom_client',
      };
    }

    // A plan line's shelf price is its plan price (see `plan-line-price.util`).
    const planPrice = planLineShelfPrice(item);
    const catalogFinalPrice = this.resolveCatalogFinalFromShelf(
      planPrice ?? catalogShelfPrice,
      rates,
    );
    const candidateEditedGross =
      item.is_price_overridden === true &&
      item.final_unit_price != null &&
      Number.isFinite(Number(item.final_unit_price)) &&
      Number(item.final_unit_price) >= 0
        ? roundMoney(Number(item.final_unit_price))
        : null;
    const editedGross =
      candidateEditedGross !== null &&
      (catalogFinalPrice === null ||
        differsByAtLeastCents(candidateEditedGross, catalogFinalPrice, 1))
        ? candidateEditedGross
        : null;
    // QUI-1158: an authorized overridden `final_unit_price` is always the gross
    // price confirmed before checkout (same rule as `PaymentsService.invertDeclaredGross`):
    // clear every assigned tax rate from it while preserving each rate's catalog `is_inclusive`.
    const effectiveRates =
      editedGross !== null && rates && rates.length > 0
        ? rates.map((r) => ({ ...r, is_inclusive: true }))
        : rates;
    const resolved = resolveServerLineTax(
      editedGross !== null
        ? {
            unit_price: editedGross,
            final_unit_price: editedGross,
            total_price: editedGross,
            quantity: item.quantity,
            weight: item.weight,
            price_unit_quantity: priceUnitQuantity,
          }
        : {
            unit_price: item.unit_price,
            final_unit_price: planPrice != null ? undefined : item.final_unit_price,
            total_price: item.total_price,
            quantity: item.quantity,
            weight: item.weight,
            price_unit_quantity: priceUnitQuantity,
          },
      effectiveRates,
      planPrice ?? catalogShelfPrice,
    );

    if (
      item.tax_amount_item != null &&
      differsByAtLeastCents(
        Number(item.tax_amount_item),
        resolved.tax_amount_item,
        1,
      )
    ) {
      this.logger.warn(
        `[${logContext}] tax_amount_item del cliente (${Number(item.tax_amount_item)}) ≠ servidor (${resolved.tax_amount_item}) para product_id=${item.product_id ?? 'null'}; gana el servidor (fuente=${resolved.source})`,
      );
    }

    return {
      unit_price: resolved.unit_price,
      total_price: resolved.total_price,
      tax_rate: resolved.tax_rate,
      tax_amount_item: resolved.tax_amount_item,
      // F-006: sin tasas no hay impuesto que separe base de bruto; el
      // override explícito del carril de órdenes se honra tal cual.
      final_unit_price:
        resolved.source === 'no_tax' && item.final_unit_price != null
          ? Number(item.final_unit_price)
          : resolved.final_unit_price,
      line_tax_total: resolved.line_tax_total,
      // `resolved.taxes` is index-aligned with `rates`.
      taxes: resolved.taxes.map((t, i) => ({
        tax_rate_id: t.tax_rate_id,
        tax_name: t.tax_name,
        tax_rate: t.tax_rate,
        tax_amount: t.tax_amount,
        tax_type: t.tax_type,
        is_compound: t.is_compound,
        is_inclusive:
          stationRentalRates?.[i]?.stored_is_inclusive ??
          rates?.[i]?.is_inclusive ??
          t.is_inclusive,
      })),
      source: resolved.source,
    };
  }

  /**
   * ADR-10 — una línea YA persistida que el cliente reenvía sin cambios
   * conserva su snapshot (`unit_price`, `tax_amount_item`, `order_item_taxes`
   * con su `tax_rate_id`/`tax_type`/monto): no se recalcula contra el catálogo
   * de hoy. «Sin cambios» = mismo producto/variante, cantidad, peso, escala,
   * tarifa y precio (base y, si viene, bruto) al centavo. Consume el candidato
   * elegido para que dos líneas iguales no reclamen la misma fila previa.
   */
  preservePersistedOrderLine(
    item: {
      product_id?: number | null;
      product_variant_id?: number | null;
      quantity: unknown;
      weight?: unknown;
      unit_price: unknown;
      final_unit_price?: unknown;
      applied_price_tier_id?: number | null;
    },
    priceUnitQuantity: number | null | undefined,
    candidates: PersistedOrderLineSnapshot[],
    onMatch?: (prev: PersistedOrderLineSnapshot) => void,
  ): PlannedOrderLine | null {
    const productId = item.product_id ?? null;
    const variantId = productId != null ? item.product_variant_id ?? null : null;
    const scaleOf = (v: unknown) => {
      const n = Number(v ?? 1);
      return Number.isFinite(n) && n > 1 ? n : 1;
    };
    const idx = candidates.findIndex((prev) => {
      if ((prev.product_id ?? null) !== productId) return false;
      if ((prev.product_variant_id ?? null) !== variantId) return false;
      if (Number(prev.quantity) !== Number(item.quantity)) return false;
      if (Number(prev.weight ?? 0) !== Number(item.weight ?? 0)) return false;
      if (scaleOf(prev.price_unit_quantity) !== scaleOf(priceUnitQuantity))
        return false;
      if (
        (prev.applied_price_tier_id ?? null) !==
        (item.applied_price_tier_id ?? null)
      )
        return false;
      if (differsByAtLeastCents(prev.unit_price as any, item.unit_price as any, 1))
        return false;
      if (
        item.final_unit_price != null &&
        prev.final_unit_price != null &&
        differsByAtLeastCents(
          prev.final_unit_price as any,
          item.final_unit_price as any,
          1,
        )
      )
        return false;
      return true;
    });
    if (idx < 0) return null;
    const [prev] = candidates.splice(idx, 1);
    onMatch?.(prev);
    const rows = prev.order_item_taxes ?? [];
    const unitPrice = Number(prev.unit_price ?? 0);
    return {
      unit_price: unitPrice,
      total_price: Number(prev.total_price ?? 0),
      tax_rate: prev.tax_rate == null ? null : Number(prev.tax_rate),
      tax_amount_item:
        prev.tax_amount_item == null ? null : Number(prev.tax_amount_item),
      final_unit_price:
        prev.final_unit_price != null
          ? Number(prev.final_unit_price)
          : unitPrice,
      line_tax_total: resolveOrderLineTaxTotal({
        quantity: prev.quantity,
        weight: prev.weight,
        price_unit_quantity: prev.price_unit_quantity,
        tax_amount_item: prev.tax_amount_item,
        order_item_taxes: rows,
      }),
      // Copia literal del snapshot: incluido un `tax_type` histórico NULL —
      // conservar no es decidir, así que no se le aplica default acá.
      taxes: rows.map((row) => ({
        tax_rate_id: row.tax_rate_id ?? null,
        tax_name: row.tax_name,
        tax_rate: Number(row.tax_rate),
        tax_amount: Number(row.tax_amount),
        tax_type: (row.tax_type ?? null) as string | null,
        is_compound: row.is_compound ?? false,
        is_inclusive: row.is_inclusive ?? false,
      })),
      source: 'preserved_snapshot',
    };
  }

  /**
   * N1 (PR #1003): una fila previa con adiciones que no volvió igual y cuyo
   * producto/variante sigue en la lista fue CAMBIADA (cantidad, precio…), no
   * quitada. `PUT /items` no puede reconstruir sus adiciones (su cantidad
   * escala con la línea y el precio ya trae el delta), así que se rechaza
   * antes de borrar nada. Quitar la línea sí se permite: se va con sus
   * adiciones y su precio.
   */
  private assertDraftOptionLinesUnchanged(
    unmatchedPrevious: PersistedOrderLineSnapshot[],
    unmatchedItems: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
    }>,
  ): void {
    const lineKey = (productId?: number | null, variantId?: number | null) =>
      `${productId ?? 'x'}:${productId != null ? variantId ?? 'x' : 'x'}`;
    const changedKeys = new Set(
      unmatchedItems
        .filter((item) => item.product_id != null)
        .map((item) => lineKey(item.product_id, item.product_variant_id)),
    );
    const changedWithOptions = unmatchedPrevious.some(
      (prev) =>
        (prev.order_item_options?.length ?? 0) > 0 &&
        changedKeys.has(lineKey(prev.product_id, prev.product_variant_id)),
    );
    if (changedWithOptions) {
      throw new VendixHttpException(ErrorCodes.OPT_DRAFT_LINE_LOCKED);
    }
  }

  /**
   * N2 (PR #1003): `PUT /items` y `PUT /editor` no resuelven adiciones
   * (`OptionPricingService`): no suman su delta, no guardan el snapshot que
   * descuenta el insumo ni exigen pedido programado. Una línea que llega con
   * `option_ids` se rechaza antes de leer o escribir nada; sin esto se
   * guardaba a precio de catálogo sin sus adiciones y en silencio.
   */
  private assertNoNewDraftOptions(
    items: Array<{ option_ids?: number[] | null }> | null | undefined,
  ): void {
    if ((items ?? []).some((item) => (item.option_ids?.length ?? 0) > 0)) {
      throw new VendixHttpException(ErrorCodes.OPT_DRAFT_ADD_LOCKED);
    }
  }

  /** Copia las adiciones de la fila previa que se conserva sin cambios. */
  private toKeptOrderItemOptionsCreate(prev?: PersistedOrderLineSnapshot) {
    const options = prev?.order_item_options ?? [];
    if (!options.length) return undefined;
    return {
      create: options.map((option) => ({
        store_id: option.store_id,
        option_id: option.option_id,
        group_name: option.group_name,
        option_name: option.option_name,
        scope: option.scope,
        price_delta: option.price_delta,
        component_type: option.component_type,
        component_product_id: option.component_product_id,
        component_variant_id: option.component_variant_id,
        quantity: option.quantity,
        uom: option.uom,
        ...(option.note ? { note: option.note } : {}),
      })),
    };
  }

  /** Payload anidado `order_item_taxes: { create }` desde el plan de línea. */
  toOrderItemTaxesCreate(line: PlannedOrderLine) {
    if (line.taxes.length === 0) return undefined;
    return {
      create: line.taxes.map((t) => ({
        tax_rate_id: t.tax_rate_id,
        tax_name: t.tax_name,
        tax_rate: new Prisma.Decimal(t.tax_rate),
        tax_amount: new Prisma.Decimal(t.tax_amount),
        tax_type: t.tax_type as any,
        is_compound: t.is_compound,
        is_inclusive: t.is_inclusive,
      })),
    };
  }

  /**
   * Precio de góndola efectivo del catálogo (variante > producto, oferta
   * incluida — `resolveVariantEffectivePrice`, misma escalera que el cobro)
   * por ÍNDICE de línea. Sólo se consulta para las líneas que lo necesitan
   * como señal (tasa incluida y sin `final_unit_price`): es la única forma de
   * saber si un `unit_price` sin bruto vino como góndola (reservas) o como
   * neto. Dos `findMany` en batch, sin N+1.
   */
  private resolveCatalogFinalFromShelf(
    shelfPrice: number | null | undefined,
    rates: ResolvedLineTax[] | null | undefined,
  ): number | null {
    if (shelfPrice == null || !Number.isFinite(shelfPrice) || shelfPrice < 0) {
      return null;
    }
    const rows = (rates ?? []).filter((r) => r != null);
    if (rows.length === 0) return roundMoney(shelfPrice);
    const resolved = resolveLineTotals(
      shelfPrice,
      rows.map((r) => ({
        rate: Number(r.rate) > 0 ? Number(r.rate) : 0,
        is_inclusive: r.is_inclusive === true,
      })),
    );
    return roundMoney(resolved.total);
  }

  private async resolveCatalogShelfPrices(
    items: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
      final_unit_price?: unknown;
      is_price_overridden?: boolean;
    }>,
    ratesByProductId: Map<number, ResolvedLineTax[]>,
  ): Promise<Map<number, number>> {
    const byIndex = new Map<number, number>();
    const needs = items
      .map((item, index) => ({ item, index }))
      .filter(
        ({ item }) =>
          item.product_id != null &&
          (item.is_price_overridden === true ||
            (item.final_unit_price == null &&
              (ratesByProductId.get(Number(item.product_id)) ?? []).some(
                (r) => r.is_inclusive === true && Number(r.rate) > 0,
              ))),
      );
    if (needs.length === 0) return byIndex;

    const productIds = [...new Set(needs.map(({ item }) => Number(item.product_id)))];
    const variantIds = [
      ...new Set(
        needs
          .map(({ item }) => item.product_variant_id)
          .filter((v): v is number => typeof v === 'number'),
      ),
    ];
    const products =
      (await this.prisma.products.findMany({
        where: { id: { in: productIds } },
        // QUI-1090: tipo de cobro y duración para el factor por hora.
        select: {
          id: true,
          base_price: true,
          is_on_sale: true,
          sale_price: true,
          product_type: true,
          service_pricing_type: true,
          service_duration_minutes: true,
        },
      })) ?? [];
    const variants =
      variantIds.length > 0
        ? ((await this.prisma.product_variants.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              product_id: true,
              price_override: true,
              is_on_sale: true,
              sale_price: true,
              service_pricing_type: true,
              service_duration_minutes: true,
            },
          })) ?? [])
        : [];
    const productById = new Map<number, any>(
      (products as any[]).map((p) => [p.id, p]),
    );
    const variantById = new Map<number, any>(
      (variants as any[]).map((v) => [v.id, v]),
    );
    for (const { item, index } of needs) {
      const product = productById.get(Number(item.product_id));
      if (!product || product.base_price == null) continue;
      const variant =
        item.product_variant_id != null
          ? variantById.get(item.product_variant_id) ?? null
          : null;
      const shelf = resolveVariantEffectivePrice(variant, product);
      if (Number.isFinite(shelf) && shelf > 0) byIndex.set(index, shelf);
    }
    return byIndex;
  }

  private savedOrderLines(orderId: number) {
    return this.prisma.order_items.findMany({
      where: { order_id: orderId, cancelled_at: null },
      select: {
        product_id: true,
        product_variant_id: true,
        applied_price_tier_id: true,
        unit_price: true,
        tax_amount_item: true,
        final_unit_price: true,
      },
    });
  }

  /**
   * Una caja leída con su código la cobra el servidor: recalcula el precio de
   * la presentación y pisa el que mandó la pantalla. Igual con la caja guardada
   * que conserva quien no puede elegir listas. Se respetan el precio que esa
   * línea ya tenía guardado y el editado a mano por quien puede editarlo.
   *
   * Devuelve el precio de presentación por índice, para que el plan fiscal y el
   * control de precio editado comparen contra la caja y no contra la unidad.
   */
  private async applyScannedPresentationPrices(
    storeId: number,
    items: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
      product_name?: string;
      applied_price_tier_id?: number | null;
      quantity: number;
      weight?: number | null;
      unit_price: number;
      final_unit_price?: number | null;
      total_price?: number;
      tax_amount_item?: number | null;
      is_price_overridden?: boolean;
      price_override_reason?: string;
    }>,
    tierSnapshots: Array<TierSnapshot | null>,
    orderId?: number,
  ): Promise<Map<number, number>> {
    const shelfByIndex = new Map<number, number>();
    const lines = items.flatMap((item, index) => {
      const tier = tierSnapshots[index];
      return tier &&
        item.product_id != null &&
        (tier.scanned || tier.without_permission) &&
        planLineShelfPrice(item) == null
        ? [{ item, index, tier, productId: Number(item.product_id) }]
        : [];
    });
    if (lines.length === 0) return shelfByIndex;

    const productIds = [...new Set(lines.map(({ productId }) => productId))];
    const variantIds = lines
      .map(({ item }) => item.product_variant_id)
      .filter((id): id is number => typeof id === 'number');
    const [products, variants, saved, rates] = await Promise.all([
      this.prisma.products.findMany({
        where: { id: { in: productIds }, store_id: storeId },
        select: {
          id: true,
          base_price: true,
          price_unit_quantity: true,
          allow_pos_price_override: true,
          product_type: true,
          service_pricing_type: true,
          service_duration_minutes: true,
        },
      }),
      variantIds.length > 0
        ? this.prisma.product_variants.findMany({
            where: { id: { in: variantIds }, product_id: { in: productIds } },
            select: {
              id: true,
              product_id: true,
              price_override: true,
              service_pricing_type: true,
              service_duration_minutes: true,
            },
          })
        : [],
      orderId != null ? this.savedOrderLines(orderId) : [],
      this.resolveLineTaxesForOrder(productIds),
    ]);

    for (const { item, index, tier, productId } of lines) {
      const product = products.find((row) => row.id === productId);
      if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
      const variant =
        item.product_variant_id != null
          ? variants.find(
              (row) => row.id === item.product_variant_id && row.product_id === productId,
            )
          : undefined;
      if (item.product_variant_id != null && !variant) {
        throw new VendixHttpException(ErrorCodes.PRODUCT_VARIANT_MISMATCH);
      }
      const shelf = roundMoney(resolvePresentationPrice(product, variant, tier));
      const lineRates = rates.get(productId) ?? [];
      const catalog = resolveLineTotals(
        shelf,
        lineRates.map((r) => ({
          rate: Number(r.rate) > 0 ? Number(r.rate) : 0,
          is_inclusive: r.is_inclusive === true,
        })),
      );
      const catalogFinal = roundMoney(catalog.total);
      const sent =
        item.final_unit_price != null ? roundMoney(Number(item.final_unit_price)) : null;
      const keepsSavedPrice =
        sent !== null &&
        saved.some(
          (row) =>
            row.product_id === productId &&
            (row.product_variant_id ?? null) === (item.product_variant_id ?? null) &&
            row.applied_price_tier_id === tier.tier_id &&
            !differsByAtLeastCents(
              row.final_unit_price != null
                ? Number(row.final_unit_price)
                : Number(row.unit_price) + Number(row.tax_amount_item ?? 0),
              sent,
              1,
            ) &&
            !differsByAtLeastCents(Number(row.unit_price), Number(item.unit_price), 1),
        );
      if (keepsSavedPrice) continue;

      shelfByIndex.set(index, shelf);
      const claimsEdit =
        item.is_price_overridden === true || Boolean(item.price_override_reason);
      if (claimsEdit && sent !== null && differsByAtLeastCents(sent, catalogFinal, 1)) {
        if (tier.without_permission) {
          await this.assertProductAllowsPriceOverride(storeId, productId, item.product_name);
        }
        continue;
      }
      // El motivo es opcional y el editor no marca el precio escrito a mano: el de
      // quien puede editarlo en este producto se respeta, no se borra callado.
      if (
        sent !== null &&
        differsByAtLeastCents(sent, catalogFinal, 1) &&
        product.allow_pos_price_override === true &&
        this.canOverridePosPrice()
      ) {
        continue;
      }
      item.unit_price = roundMoney(catalog.base);
      item.final_unit_price = catalogFinal;
      item.total_price = roundMoney(
        catalog.base *
          resolveLineUnits({
            quantity: item.quantity,
            weight: item.weight,
            price_unit_quantity:
              resolvePackSize(tier.units_per_package, tier.override_units_per_package) > 1
                ? 1
                : product.price_unit_quantity,
          }),
      );
      item.tax_amount_item = undefined;
      item.is_price_overridden = false;
      item.price_override_reason = undefined;
    }
    return shelfByIndex;
  }

  /**
   * Impuesto PRE-descuento de una línea planificada, con los centavos de la
   * venta nueva (`preDiscountTaxAmounts`).
   */
  private plannedLinePreDiscountTax(line: PlannedOrderLine): number {
    if (line.taxes.length === 0) return roundMoney(line.line_tax_total);
    return roundMoney(
      preDiscountTaxAmounts(line, line.taxes).reduce((sum, v) => sum + v, 0),
    );
  }

  /** Bruto (base + impuesto pre-descuento) de un plan de líneas. */
  grossOfPlannedLines(lines: PlannedOrderLine[]): number {
    return roundMoney(
      lines.reduce(
        (sum, l) =>
          sum + Number(l.total_price) + this.plannedLinePreDiscountTax(l),
        0,
      ),
    );
  }

  /**
   * Aplica un descuento en BRUTO (promoción + cupón) al plan de líneas con el
   * contrato POS: con `split` (F1) la promoción va sólo a las líneas a las que
   * el motor la aplicó y el cupón al bruto remanente; sin desglose, reparto
   * proporcional al bruto de cada línea. Descuento
   * trasladado a la BASE e impuesto recalculado sobre la base descontada.
   * Devuelve líneas nuevas (no muta), el descuento de base por línea, el
   * impuesto total y el descuento de base total. Sin descuento restituye el
   * impuesto completo de cada línea, también de las antes descontadas.
   */
  applyGrossDiscountToPlannedLines(
    lines: PlannedOrderLine[],
    grossDiscount: number,
    split: GrossDiscountSplit | null = null,
  ): {
    lines: PlannedOrderLine[];
    discountByLine: number[];
    tax: number;
    baseDiscount: number;
  } {
    const discountable: GrossDiscountableLine[] = lines.map((line) => {
      const base = Number(line.total_price || 0);
      const preTax = this.plannedLinePreDiscountTax(line);
      const rows =
        line.taxes.length > 0
          ? line.taxes.map((t) => ({
              rate:
                Number(t.tax_rate || 0) > 0
                  ? Number(t.tax_rate)
                  : base > 0
                    ? Number(t.tax_amount || 0) / base
                    : 0,
              tax_type: t.tax_type,
              tax_rate_id: t.tax_rate_id,
              tax_name: t.tax_name,
            }))
          : // Línea sin desglose (custom con `tax_amount_item`): una fila
            // sintética conserva su impuesto proporcional a la base.
            [
              {
                rate: base > 0 ? preTax / base : 0,
                tax_type: null,
                tax_rate_id: null,
                tax_name: '',
              },
            ];
      return {
        base,
        grossOriginal: roundMoney(base + preTax),
        taxRows: rows as any,
      };
    });
    const grossByLine =
      grossDiscount <= 0
        ? discountable.map(() => 0)
        : split
          ? resolveGrossDiscountByLine(
              discountable.map((l) => l.grossOriginal),
              split,
            )
          : distributeAmount(
              grossDiscount,
              discountable.map((l) => l.grossOriginal),
            );
    const retax =
      grossDiscount > 0
        ? applyGrossDiscountRetax(discountable, grossByLine, {
            keepUntouchedTax: hasCouponByLine(split, lines.length),
          })
        : this.undiscountedPlannedLines(lines);
    const out = lines.map((line, i) => {
      const result = retax.lines[i];
      // `tax_amount_item` es el impuesto de UNA unidad de precio: el
      // multiplicador de la línea es `total_price / unit_price`.
      const multiplier =
        Number(line.unit_price) > 0
          ? Number(line.total_price) / Number(line.unit_price)
          : 0;
      return {
        ...line,
        line_tax_total: result.taxTotal,
        tax_amount_item:
          line.tax_amount_item == null || multiplier <= 0
            ? line.tax_amount_item
            : roundMoney(result.taxTotal / multiplier),
        taxes: line.taxes.map((t, k) => ({
          ...t,
          tax_amount: result.taxes[k]?.amount ?? t.tax_amount,
        })),
      } as PlannedOrderLine;
    });
    return {
      lines: out,
      discountByLine: retax.lines.map((l) => l.baseDiscount),
      tax: retax.totalTax,
      baseDiscount: retax.totalBaseDiscount,
    };
  }

  /** El plan sin descuento: base íntegra e impuesto completo por fila. */
  private undiscountedPlannedLines(lines: PlannedOrderLine[]) {
    const out = lines.map((line) => ({
      baseDiscount: 0,
      taxes: preDiscountTaxAmounts(line, line.taxes).map((amount) => ({ amount })),
      taxTotal: this.plannedLinePreDiscountTax(line),
    }));
    return {
      lines: out,
      totalTax: roundMoney(out.reduce((sum, line) => sum + line.taxTotal, 0)),
      totalBaseDiscount: 0,
    };
  }

  /**
   * Σ de un plan de líneas: subtotal (bases) e impuesto (Σ impuesto de
   * línea). La cabecera `orders.tax_amount` es SIEMPRE esta Σ — nunca un
   * número del cliente.
   */
  private sumPlannedOrderLines(lines: PlannedOrderLine[]): {
    subtotal: number;
    tax: number;
  } {
    let subtotal = 0;
    let tax = 0;
    for (const line of lines) {
      subtotal = roundMoney(subtotal + line.total_price);
      tax = roundMoney(tax + line.line_tax_total);
    }
    return { subtotal, tax };
  }

  /**
   * P0-4 (auditoría impuestos por producto) — reemplaza a la antigua guarda
   * `assertNoPersistedTaxBreakdown` (409 `ORD_EDIT_TAX_BREAKDOWN_LOCKED_001`),
   * que impedía editar cualquier borrador con impuesto y, sin desglose, mandaba
   * la factura a F-090 (cabecera sin impuestos de línea).
   *
   * `updateOrderItems` y `updateOrderFromEditor` reemplazan las líneas con
   * `order_items.deleteMany` + recreación, y la FK
   * `order_item_taxes_order_item_id_fkey` es requerida y sin `onDelete`: el
   * `deleteMany` lanzaba P2003. Ahora el desglose se BORRA primero en la
   * MISMA transacción y se reescribe por línea desde el plan fiscal del
   * servidor (líneas sin cambios: copia de su snapshot, ADR-10). Sin
   * `CASCADE`: borrado explícito y acotado a las líneas de ESTA orden.
   *
   * Riesgo residual sin cambio: `inventory_transactions` tiene la misma FK sin
   * `onDelete` hacia `order_items` y puede seguir disparando P2003.
   */
  private async deletePersistedTaxBreakdown(
    tx: { order_item_taxes: { deleteMany: (args: any) => Promise<any> } },
    orderId: number,
  ): Promise<void> {
    await tx.order_item_taxes.deleteMany({
      where: { order_items: { order_id: orderId, cancelled_at: null } },
    });
  }

  /**
   * Construye el payload `order_item_taxes: { create: [...] }` para anidar
   * dentro de `order_items.create`. Espeja checkout.service.ts (~1422,
   * ~2070) y payments.service.ts (~2791).
   *
   * Reglas:
   *  - `tax_rate` SIEMPRE como fracción (`0.19` para 19%). `Decimal(6,5)`.
   *  - `tax_amount` viene del snapshot del DTO (`tax_amount_item`); es la
   *    suma de impuestos de la línea, NO se recalcula — recalcular desde
   *    `base × tarifa` agrega un céntimo y descuadra la cabecera
   *    (orders.tax_amount ≠ Σ order_items.tax_amount). Con N tasas, el
   *    snapshot se reparte a prorrata (`splitTaxSnapshotAcrossRates`) para
   *    que la Σ siga cuadrando al centavo.
   *  - `resolved` son filas del CATÁLOGO, vengan de las asignaciones del
   *    producto (`resolveLineTaxesForOrder`) o de la categoría declarada por
   *    la línea (`resolveDeclaredTaxCategories`): una fila por tasa con FK +
   *    nombre + tipo + flag reales. El `?? 'iva'` de `tax_type` es el default
   *    canónico «sin tipar ⇒ IVA» aplicado sobre ESA fila fuente, que es donde
   *    la regla lo permite.
   *  - QUI-INC: sin ninguna fila fuente NO se escribe fila. El fallback que
   *    fabricaba `tax_name='IVA'` / `tax_type='iva'` desde el snapshot del DTO
   *    se eliminó — ver el comentario largo de esa rama abajo.
   */
  private buildOrderItemTaxesCreate(
    item: CreateOrderItemDto,
    resolved: ResolvedLineTax[] | null,
  ) {
    const taxAmount = Number(item.tax_amount_item ?? 0);
    if (taxAmount <= 0) return undefined;

    // F-044/F-046: `tax_amount_item` es POR UNIDAD DE PRECIO (canon C-2),
    // pero la fila `order_item_taxes` respalda la LÍNEA completa: se escala
    // por `line_units` (peso, escala o cantidad).
    //
    // F-207 (cerrado): la rama de peso escalaba ×1 en vez de ×peso, alegando
    // que la cabecera (`orders.tax_amount`, `createOrderDto.tax_amount`)
    // llegaba como "Σ TAI cruda" y que escalar solo el OIT rompería I-5
    // (`orders.tax_amount = Σ order_item_taxes.tax_amount`). Medido: FALSO.
    // El único emisor web de este carril (`pos-cart.service.ts:calculateSummary`)
    // arma la cabecera como `Σ item.taxAmount` — el impuesto TOTAL de cada
    // línea, ya multiplicado por `resolveLineUnits(item)` (peso incluido,
    // `line-units.util.ts:88-93`) — y solo DESPUÉS lo divide por ese mismo
    // multiplicador para producir el `tax_amount_item` por unidad
    // (`pos-cart.service.ts:1092-1096`, `mapCartItemForPos`). Con ×1 en el
    // backend, `Σ order_item_taxes` quedaba en `tax_amount_item` (impuesto
    // total / peso) mientras la cabecera ya traía el impuesto total: I-5
    // estaba ROTA para toda línea por peso, no protegida. ×peso la restaura,
    // y además iguala lo que el carril de cobro cobra de verdad
    // (`payments.service.ts:getPosLineUnits`, misma cascada peso⇒escala⇒qty).
    // Se reusa el multiplicador canónico compartido con `resolveOrderLineFinals`
    // (mismo archivo, misma línea) en vez de reimplementarlo — así el bruto
    // (`final_total_price`/`line_total_gross`, C.12) y el desglose fiscal
    // (esta función) nunca vuelven a divergir en su multiplicador.
    const lineUnits = resolveLineUnits({
      quantity: item.quantity,
      weight: (item as any).weight,
      price_unit_quantity: (item as any).price_unit_quantity,
    });

    if (resolved && resolved.length > 0) {
      const amounts = splitTaxSnapshotAcrossRates(
        taxAmount,
        resolved.map((row) => Number(row.rate)),
      );
      return {
        create: resolved.map((row, index) => ({
          tax_rate_id: row.id,
          tax_name: row.name,
          tax_rate: new Prisma.Decimal(row.rate as any),
          tax_amount: new Prisma.Decimal(
            roundMoney(amounts[index] * lineUnits),
          ),
          tax_type: (row.tax_type ?? 'iva') as any,
          is_compound: row.is_compound ?? false,
          is_inclusive: row.is_inclusive ?? false,
        })),
      };
    }

    // QUI-INC — SIN FILA. Acá no hay ninguna fila fuente: ni
    // `product_tax_assignments` del producto ni `tax_category_id` declarado
    // por la línea. El DTO sólo trae números (`tax_rate`, `tax_amount_item`),
    // que no clasifican nada.
    //
    // Antes se escribía `tax_name:'IVA'` + `tax_type:'iva'` + la tarifa del
    // DTO «para que el tiquete muestre la línea de IVA en vez de salir en
    // blanco». Esa fila es una AFIRMACIÓN FISCAL, no un adorno de impresión:
    // `invoicing.service.ts:createFromOrder` la copia literal a
    // `invoice_taxes` y de ahí sale al XML firmado. Es la misma ruta que ya
    // produjo un documento ACEPTADO por la DIAN declarando un «IVA del 8 %»
    // —tarifa que no existe para IVA en Colombia— porque el tipo se completaba
    // con `?? 'iva'` en el punto de escritura. Regla canónica
    // (`vendix-tax-typing`): el default de un campo fiscal se resuelve en la
    // FILA FUENTE, nunca junto al `prisma.create`; como en lectura «sin tipar
    // significa IVA», un `?? 'iva'` acá no puede distinguir «sin tipar» de
    // «INC que nadie propagó» y convierte la segunda en la primera. Para que
    // haya fila, ahora hay que decir de qué fila del catálogo sale: eso es
    // `tax_category_id`.
    //
    // QUÉ PASA CON EL TIQUETE (verificado, no supuesto):
    //  - `pos-sale-ticket.provider.ts` sigue imprimiendo el impuesto de la
    //    línea y las columnas en bruto: `resolveOrderLineTaxTotal` /
    //    `resolveOrderLinePrintedGross` (`taxes/utils/final-price.util.ts`)
    //    caen al escalar `tax_amount_item × resolveLineUnits` cuando no hay
    //    filas. La sublínea «IVA: 19%» del ítem sale de `order_items.tax_rate`
    //    (columna denormalizada), no de estas filas.
    //  - `totals.tax_total` del tiquete es `orders.tax_amount` (cabecera): no
    //    se mueve.
    //  - Lo único que desaparece es la sección agregada «Tributos»
    //    (`aggregateTaxes`, mismo archivo y `sales-order-invoice.provider.ts`):
    //    ambos recorren `item.order_item_taxes || []`, así que con cero filas
    //    simplemente no emiten grupo — no revientan. Un papel que no nombra el
    //    tributo es honesto; uno que dice «IVA» cuando nadie lo decidió, no.
    //  - `invoicing.service.ts:aggregateOrderTaxes` ya clasifica este caso
    //    como su «población 3» (escalar > 0 y cero filas) y lo REPORTA con un
    //    warn tipado (`F-090`, `tax_scalar_without_breakdown`) sin sintetizar
    //    la fila que falta. Es decir: el camino de salida ya existía y ya está
    //    instrumentado; esto sólo deja de alimentarlo con una mentira.
    //
    // ERR-03 sigue valiendo: sin tasa no se decide impuesto y esta rama nunca
    // lanza. Lanzar es exclusivo del id declarado e irresoluble
    // (`resolveDeclaredTaxCategories` → `ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001`).
    return undefined;
  }
}

/**
 * QUI-966: P2002 on `orders.order_number` (`orders_store_id_order_number_key`).
 * With the pg driver adapter the constraint arrives in
 * `meta.driverAdapterError.cause.constraint` instead of `meta.target`.
 */
export function isOrderNumberUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    code?: unknown;
    message?: unknown;
    meta?: {
      target?: unknown;
      constraint?: unknown;
      driverAdapterError?: { cause?: { constraint?: unknown } };
    };
  };
  if (e.code !== 'P2002') return false;
  const named = JSON.stringify([
    e.meta?.target,
    e.meta?.constraint,
    e.meta?.driverAdapterError?.cause?.constraint,
  ]);
  if (named.includes('order_number')) return true;
  return typeof e.message === 'string' && e.message.includes('order_number');
}
