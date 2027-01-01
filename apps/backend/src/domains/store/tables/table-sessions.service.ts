import {
  readSellerCodePolicy,
  resolvePosSellerUserId,
} from '../sellers/pos-seller.util';
import { requestProductionSaleSync } from '../production/production-sale-sync';
import { assertSaleNatureProducts } from '../products/services/product-usage-nature.util';
import { Inject, Injectable, Logger, Optional, forwardRef } from '@nestjs/common';
import {
  payment_methods_type_enum,
  payments_state_enum,
  Prisma,
  table_status_enum,
} from '@prisma/client';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { isReportedPayment, reportedMark } from '../reported-payments/reported-payment.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { TablesService } from './tables.service';
import {
  GATEWAY_TABLE_PAYMENT_EVENT,
  type GatewayTablePaymentEvent,
} from './gateway-table-payment.event';
import { isFinalConsumerDocument } from '../invoicing/validators/customer-fiscal-identity.validator';
import { SettingsService } from '../settings/settings.service';
import {
  assertTableSessionSettled,
  blocksCloseWithoutPayment,
} from './utils/table-unpaid-balance.util';
import { S3Service } from '@common/services/s3.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import {
  ORDER_ITEMS_CHANGED_EVENT,
  ORDER_PAYMENTS_CHANGED_EVENT,
} from '../orders/services/order-sse.service';
import { loadReceiptUploaders } from '../payments/utils/payment-receipt-uploader.util';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { recordAddedLines, requestAutoDelivery } from '../kitchen-fire/auto-delivery.util';
import {
  ORDER_ITEMS_UNDONE_EVENT,
  type OrderItemsUndoneEvent,
} from '../orders/order-flow/order-items-undone.event';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  StockValidatorService,
  StockDemandLine,
  type InsufficientStockItem,
} from '../inventory/shared/services/stock-validator.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import type { OrderFlowService } from '../orders/order-flow/order-flow.service';
import {
  groupRatesByProductId,
  resolveOrderLineFinals,
  resolveLineUnits,
  TypedTaxRate,
} from '../taxes/utils/final-price.util';
import {
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  withOverpaidSale,
  withRecognizedSale,
} from '../payments/utils/payment-sale-share.util';
import {
  creditOrderBalanceDue,
  syncOrderBalanceFromPayments,
  withCreditReceivable,
  type CreditReceivable,
} from '../payments/utils/order-balance-sync.util';
import {
  assertNoOrderChargeInProgress,
  assertNoTransferAwaited,
  formatTableMoney,
  rejectTableAlreadyCharged,
  rejectTableBalanceChanged,
} from './utils/table-charge-guard.util';
import {
  getPaidTowardSale,
  isOrderFullyPaid as isSettledInFull,
} from '../payments/services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import {
  applyOptionNotes,
  OptionPricingService,
  OptionResolveMemo,
  ResolvedOptions,
} from '../product-options/option-pricing.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { loadLinePromotionLabels } from '../promotions/utils/line-promotion-label.util';
import { buildOrderLineBreakdown } from '../orders/utils/order-breakdown.util';
import { assertNoActiveFinancialSplit } from '../orders/shared/financial-split-policy';
import { RETAINED_TOLERANCE, isEmptiedOrder, retainedMoney } from '../orders/shared/emptied-order.util';
import { canReassignOrderToTable } from '../orders/shared/order-table-reassignment-policy.util';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { ROUTE_WRITE_OFF_WHERE } from '../orders/order-flow/order-action-policy.util';
import {
  readDeliveredCancelGate,
  type DeliveredCancelGate,
} from '../orders/order-flow/utils/delivered-cancel-gate.util';
import { assertCreditSaleTakesPayments } from '../orders/order-flow/credit-sale-closed.util';
import { serviceBudgetBlocks, serviceOrderTxOptions } from '../orders/utils/service-budget-cap.util';
import {
  FullTaxRow,
  resolveCatalogLine,
  resolveCatalogUnitPrice,
  resolveFullTaxRowsByProductId,
} from '../orders/utils/catalog-line-pricing.util';
import { SETTLED_PAYMENT_STATES } from '../orders/order-flow/order-cancellation-policy.util';
import {
  isAwaitingBank,
  isRejectedAwaitedTransfer,
  withAwaitedTablePayment,
} from '../payment-validation/awaited-transfer.util';
import { resolveTransferVerification } from '../payment-validation/transfer-verification.settings';
import {
  LINE_FIRED_OR_DELIVERED_TEXT,
  tableLineRemoveBlock,
} from './utils/table-line-remove-block.util';

/** QUI-1210 — any settled payment charges the table account (same rule as the order seam's paid guard). */
function hasSettledLinePayment(
  payments: ReadonlyArray<{ state: string }> | null | undefined,
): boolean {
  return (payments ?? []).some((p) => SETTLED_PAYMENT_STATES.has(p.state));
}

/** Pagos que confirma una persona; los demás los cierra su pasarela. */
const STAFF_CONFIRMED_METHODS: ReadonlySet<payment_methods_type_enum> = new Set([
  'cash',
  'bank_transfer',
  'card',
]);

/** Lo que `getPaidTowardSale` lee de la cuenta, además de sus pagos. */
type TableOrderPaid = Omit<Parameters<typeof getPaidTowardSale>[0], 'payments'>;

/** QUI-1343 — order total minus the money that pays it, never negative. */
function orderBalanceDue(
  order: TableOrderPaid & { grand_total: Prisma.Decimal | number | null },
  payments: Parameters<typeof getPaidTowardSale>[0]['payments'],
): number {
  const due = new Prisma.Decimal(order.grand_total ?? 0).minus(
    getPaidTowardSale({ ...order, payments }),
  );
  return due.gt(0) ? due.toDecimalPlaces(2).toNumber() : 0;
}

/** QUI-1360 — same, but a credit sale also counts the abonos from Cartera. */
function tableOrderBalanceDue(
  order: TableOrderPaid & {
    grand_total: Prisma.Decimal | number | null;
    payment_form?: string | null;
    total_paid?: unknown;
    remaining_balance?: unknown;
    receivable: CreditReceivable | null;
  },
  payments: Parameters<typeof creditOrderBalanceDue>[1],
): number {
  return order.payment_form === '2'
    ? creditOrderBalanceDue(order, payments)
    : orderBalanceDue(order, payments);
}

import { OpenTableSessionDto, AddItemsToTableSessionDto } from './dto';
import type { CancellationType } from './dto';
import { AssignOrderToTableDto, ReassignTableSessionDto } from './dto/table-session.dto';
import {
  isOrderFullyPaid,
  planOrderTableAssignment,
  type OrderTableAssignmentPlan,
} from './order-table-assignment.policy';
import { LOCKING_INVOICE_WHERE, isOrderInvoiceLocked } from '../orders/utils/invoice-lock.util';
import { EMPTY_SHIPPING_TAX } from '../shipping/utils/shipping-tax.util';
import type { OrderFieldChange } from '../orders/order-history/order-history.types';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { resolveLineDestinations } from '../orders/utils/line-destination.loader';
import { nextPosOrderNumber } from '../orders/utils/pos-order-number.util';
import { bookingMarkersOf, stripBookingMarker } from '@common/utils/booking-note-marker.util';
import { loadKitchenPaperView } from '../kitchen-fire/kitchen-paper.util';
import {
  type KeptCouponResult,
  type OpenOrderCoupon,
  OpenOrderPromotionService,
} from '../promotions/open-order-promotion.service';

// `FullTaxRow` y su resolver viven en orders/utils/catalog-line-pricing.util
// (compartidos con las cuentas de estaciones de servicio y con
// `OrderItemChangesService`, QUI-650).

/** Lo que quedó tras confirmar un pago de la mesa. */
export type TablePaymentConfirmation =
  | {
      state: 'succeeded';
      payment_id: number;
      order_id: number;
      effects_pending?: true;
      /** El pago ya estaba confirmado: esta llamada no cobró nada. */
      payment_confirmation_applied?: false;
    }
  /** QUI-1488 — transferencia que sigue sin cobrarse hasta verificarla en Pagos. */
  | { state: 'pending'; payment_id: number; order_id: number; awaiting_transfer: true };

/** QUI-1488 — Pagos comprobó en el banco un pago por QR que esperaba. */
export interface BankVerifiedConfirmation {
  /** El asistente, sin persona: `guard` vuelve a comprobar todo con la orden bloqueada. */
  automatic?: { guard: (tx: Prisma.TransactionClient) => Promise<void> };
  /** Lo que queda anotado en la misma transacción del cobro. No puede lanzar. */
  onConfirmed?: (tx: Prisma.TransactionClient) => Promise<void>;
}

/** Lo que el cajero anotó en «Registrar Pago» sobre la transferencia del comensal. */
export interface ReceivedTransferDetails {
  bank_account_id?: number | null;
  payment_reference?: string | null;
}

/**
 * Public shape returned by `openSession` and `findOne`.
 */
export interface TableSessionView {
  id: number;
  store_id: number;
  table_id: number;
  order_id: number;
  opened_by: number | null;
  opened_at: Date;
  closed_at: Date | null;
  /** Persisted `table_sessions.paid_at` (the view spreads the session row; QUI-1210 reads it). */
  paid_at?: Date | null;
  guest_count: number | null;
  /** QUI-898 — notas informales del mesero; no afectan cuenta/inventario/precios. Cocina las ve (KDS, Producción, Planta, comanda) desde 2026-12-04. */
  informal_notes: string | null;
  /** QUI-1032 — versión optimista de `informal_notes` (0 si nunca se guardó). */
  informal_notes_version: number;
  /** Only present in the response that creates a session, never persisted. */
  previous_table_status?: table_status_enum;
  /**
   * docs/plans/no-overselling-stock-guard-plan.md step 9 — additive, only
   * present when the store's "Permitir sobreventa" switch accepted a real
   * shortfall while reserving the appended items. Never an empty array.
   */
  stock_warnings?: InsufficientStockItem[];
  /**
   * QUI-1484 — solo al agregar desde el panel: si la tienda envía a cocina lo
   * agregado. Lo dice el servidor porque la copia de ajustes del equipo puede ser vieja.
   */
  auto_fire_on_add?: boolean;
  order?: {
    id: number;
    state: string;
    grand_total: Prisma.Decimal | number;
    subtotal_amount: Prisma.Decimal | number;
    tax_amount: Prisma.Decimal | number;
    discount_amount: Prisma.Decimal | number;
    // The order's customer (orders.customer_id is Int? nullable). The
    // Prisma relation is named `users`; we remap it to `customer` here so
    // the open-table consumer reads a stable field name.
    customer: {
      id: number;
      first_name: string;
      last_name: string;
      /** QUI-1492 — la ficha compartida «Consumidor final». Ausente si no lo es. */
      is_final_consumer?: true;
    } | null;
    /**
     * QUI-737 (B.4 / FB-21) — alias de la venta cuando la mesa se abrio sin
     * cliente formal ("Mesa 5", "Juan del taller"). Excluyente con `customer`
     * por el CHECK `orders_customer_xor_alias` (ADR-9): si hay cliente, el
     * alias es null. La cabecera de la mesa lo pinta en lugar del nombre.
     */
    customer_alias: string | null;
    /**
     * QUI-653 — la orden tiene items para consumo en la mesa Y items para
     * llevar. Es DERIVADO de las lineas, no una columna: la cabecera de la mesa
     * y el tiquete impreso lo usan para distinguir las dos partes del pedido.
     */
    is_mixed_order: boolean;
    /** QUI-1210 — algún pago liquidado en la orden (booleano, sin montos: la lee cocina). */
    has_settled_payment: boolean;
    /** QUI-1507 — ver `KitchenPaperView`. Solo con cocina física y productos elegidos. */
    kitchen_paper_pending_item_ids?: number[];
    kitchen_paper_ticket_ids?: number[];
    /** QUI-1488 — la cuenta espera que Pagos verifique su transferencia (booleano, sin montos). */
    awaiting_transfer: boolean;
    /** QUI-1519 — hay pagos avisados que caja no ha registrado. Ausente para cocina. */
    has_reported_payments?: boolean;
    /** QUI-1440 — lo entregado se cancela, se reembolsa o no admite cambios. Ausente para cocina. */
    delivered_cancel?: DeliveredCancelGate;
    /** QUI-1343 — saldo por cobrar (total − pagos liquidados). Ausente para cocina. */
    balance_due?: number;
    /** QUI-1492 — el cupón de la cuenta, si tiene, y si es un premio. Ausente para cocina. */
    coupon?: { code: string; is_reward: boolean };
    /** QUI-1333 r4 — solo las promociones con monto > 0 (bloquean la cancelación parcial). */
    order_promotions: Array<{ discount_amount: Prisma.Decimal | number }>;
    order_items: Array<{
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
      // CP-POLLO-ARABE-727 F.1 Round 4 — C.4 completado: etiqueta legible de
      // la variante (o null para producto sin variante), SIN NINGUN campo
      // monetario (ADR-10: esta misma vista la puede leer `cocina`). Deriva
      // el mismo criterio que `KitchenFireService.variantLabelFor`
      // (kitchen-fire.service.ts:2409) — nombre de la variante, luego el
      // snapshot `variant_attributes`, luego `variant_sku`. `product_name`
      // sigue siendo el nombre BASE del producto (no se toca).
      variant_label: string | null;
      product_name: string;
      /** QUI-1356 — foto firmada (variante o producto, como en la orden). */
      image_url?: string | null;
      quantity: number;
      /** QUI-1277 — adiciones de la línea, sin precio (la vista la lee cocina). */
      order_item_options?: Array<{
        option_id: number | null;
        group_name: string;
        option_name: string;
        /** QUI-1333 — `per_line` no admite cancelación parcial. */
        scope?: string;
        note: string | null;
      }>;
      unit_price: Prisma.Decimal | number;
      total_price: Prisma.Decimal | number;
      // Final con impuesto por línea (display-only, NO persiste): unit persistido
      // resuelto con las tasas del producto + ese valor × cantidad (2 dec).
      // SOLO viaja cuando el caller NO es cocina (ADR-10) — cocina recibe el
      // payload byte-por-byte como antes (campos ausentes, no null).
      final_unit_price?: number;
      final_total_price?: number;
      // Promo en la cuenta abierta (solo si la línea tiene descuento y el
      // caller no es cocina): descuento de BASE y total con impuesto ya
      // descontado. `final_total_price` sigue siendo el bruto sin descuento.
      discount_amount?: number;
      discounted_total_price?: number;
      // Total con impuesto ANTES del descuento (precio tachado). Mismo cálculo
      // que el detalle de la orden (`buildOrderLineBreakdown`).
      total_before_discount?: number;
      // Nombre de la promoción que produjo el descuento (solo no-cocina).
      promotion_label?: string;
      inventory_consumed_at_fire: boolean;
      // Snapshot of `products.product_type` taken at order creation
      // (Restaurant Suite — see addItems at L311 and OrdersService
      // create at orders.service.ts:138-141). Drives the table-session
      // UI to know whether an order_item is a `prepared` dish (kitchen
      // flow) or a non-dish like bottled water (no kitchen control).
      item_type: string | null;
      // QUI-1458 — `production`: no se entrega sola.
      fulfillment_destination?: string | null;
      // C3 — nota libre por línea
      notes?: string | null;
      // QUI-653 — para llevar, por item. La mesa muestra un badge en la fila y
      // la cabecera marca "pedido mixto" cuando hay items de los dos tipos.
      is_takeaway: boolean;
      // QUI-652 — hecho de entrega, SIEMPRE aplicable. Se lee junto a
      // kitchen_ticket_items, que ahora informa solo el estado de COCINA: la
      // fila de la mesa muestra las dos dimensiones por separado.
      delivered_at: Date | null;
      delivered_by_user_id: number | null;
      // QUI-1304 — hora en que la línea entró a la cuenta. «Mis entregas»
      // ordena por antigüedad lo que no pasa por cocina (no tiene ticket).
      created_at: Date | null;
      // carril D / lina — D2: soft cancel por línea. NO es columna
      // monetaria — fuente de verdad del estado cancelado (`cancelled_at`
      // IS NOT NULL) sin pasar por enum `state`. El comentario ADR-10
      // ("sin ningún campo monetario") sigue vigente: estos tres son
      // texto/datetime, no afectan el reporte que cocina lee.
      cancelled_at: Date | null;
      cancellation_reason: string | null;
      cancellation_type: 'before_fire' | 'after_fire_reused' | 'after_fire_waste' | 'delivered_restock' | 'delivered_waste' | null;
      // KDS state per dish (Restaurant Suite — Gap 2 pattern, mirrors
      // orders.service.findOne). Ordered desc by id so the most recent
      // ticket-item wins; empty for items never fired to the kitchen.
      kitchen_ticket_items: Array<{
        id: number;
        status: string;
        kitchen_ticket_id: number;
        /** QUI-1278 — fila «Por entregar» (producto que no se prepara). */
        is_delivery_only: boolean;
        kitchen_ticket: {
          id: number;
          status: string;
          daily_number: number | null;
          fired_at: Date;
          /** QUI-1304 — estación (KDS) que prepara el ticket: «Cocina», «Barra». */
          station_name: string | null;
        };
      }>;
    }>;
  };
  table?: {
    id: number;
    name: string;
    zone: string | null;
    status: string;
    // ADR-04 — `table.waiter` conserva su forma, pero es quien abrió la sesión.
    // El pivote `table_waiters` sólo representa asignaciones estáticas.
    waiter?: {
      id: number;
      first_name: string;
      last_name: string;
    } | null;
  };
}

/**
 * QUI-535 — arguments of the atomic "abrir mesa" block. Shared by the
 * self-contained entry point (`createOpenSession`) and the
 * transaction-participating one (`createOpenSessionInTx`), so both can
 * never drift apart.
 */
export interface CreateOpenSessionArgs {
  tableId: number;
  storeId: number;
  openedBy: number | null;
  /** QUI-1284 — dueño del código digitado; sin él, el vendedor es quien abre. */
  sellerUserId?: number | null;
  customerId: number | null;
  channel: 'pos' | 'ecommerce';
  deliveryType: 'direct_delivery' | 'dine_in';
  guestCount: number | null;
  internalNotes: string;
  /**
   * QUI-737 (B.4 / FB-21) — alias de venta cuando la mesa se abre sin cliente
   * formal. OPCIONAL a proposito: `PaymentsService.processPosPayment` enlista
   * `createOpenSessionInTx` con un literal que no lo declara.
   * Excluyente con `customerId` (CHECK `orders_customer_xor_alias`, ADR-9).
   */
  customerAlias?: string | null;
}

/**
 * QUI-535 — compact result of the atomic "abrir mesa" block. Exactly the
 * fields `emitSessionOpened` needs plus the ids the callers chain on.
 */
export interface CreatedOpenSession {
  id: number;
  order_id: number;
  table_id: number;
  opened_at: Date;
  opened_by: number | null;
  previous_table_status: table_status_enum;
}

/**
 * Cambio de mesa — outcome of `transferSession`.
 *
 * `transfer`: target was empty, the source session moved tables.
 * `swap`: target was occupied, both sessions exchanged tables.
 * Session ids are stable in both modes (rows move, they are never
 * closed+reopened), so `source_session` keeps the source session id now
 * pointing at the target table.
 */
export type TransferMode = 'transfer' | 'swap';

/** Hotfix asignar mesa — vista previa para la confirmación del detalle. */
export interface OrderTableAssignmentPreview {
  order_id: number;
  delivery_type: string | null;
  current_table: { id: number; name: string | null } | null;
  plan: OrderTableAssignmentPlan;
}

/** Hotfix asignar mesa — resultado de la escritura. */
export interface AssignOrderToTableResult {
  mode: 'opened' | 'moved' | 'unchanged';
  order_id: number;
  table_session: TableSessionView;
  plan: Extract<OrderTableAssignmentPlan, { allowed: true }>;
}

export interface TransferTableSessionsResult {
  mode: TransferMode;
  source_session: TableSessionView;
  target_session: TableSessionView | null;
}

/**
 * TableSessionsService
 *
 * Restaurant Suite — Fase E. Owns the "open check" lifecycle:
 *
 *   1. openSession(tableId, userId, guestCount)  → create draft order +
 *      table_session. The draft order is created via the existing
 *      `OrdersService.create` (state='draft'), so all of the retail
 *      order invariants (currency, audit log, etc.) keep working. The
 *      order is then bound to the session via `table_sessions.order_id`.
 *   2. addItems(sessionId, items)                → append items to the
 *      existing draft order. We do NOT use `OrdersService.updateOrderItems`
 *      because that path rejects orders in non-'created' states — the
 *      draft order is open and editable. We persist directly into
 *      `order_items` and re-derive the order's totals.
 *   3. closeSession(sessionId)                   → mark `closed_at`. The
 *      order is left in `draft` and is paid via the normal payments
 *      flow; closing the table does NOT complete the order.
 *
 * Atomicity: each multi-step operation runs in a single Prisma
 * transaction. Inventory consumption does NOT happen here — it is
 * driven by `KitchenFireService` (Fase D) when the operator hits
 * "Enviar a cocina".
 *
 * The "split" of an order into N sub-orders is owned by
 * `SplitOrderService` (same module). It is intentionally a separate
 * service because it crosses both `orders` and `table_sessions`
 * boundaries and has its own atomic transaction shape.
 */
@Injectable()
export class TableSessionsService {
  private readonly logger = new Logger(TableSessionsService.name);

  constructor(
    private prisma: StorePrismaService,
    private tablesService: TablesService,
    private settingsService: SettingsService,
    private readonly notificationsService: NotificationsService,
    private readonly notificationsSseService: NotificationsSseService,
    private readonly eventEmitter: EventEmitter2,
    // Cash-register services (from CashRegistersModule) — used to mirror the
    // POS arqueo behavior when a manual table payment is confirmed by staff.
    private readonly cashRegisterSessionsService: SessionsService,
    private readonly cashRegisterMovementsService: MovementsService,
    // Restaurant Suite — cancelación de ítem (frente 2). La regla vive en el
    // seam `OrderFlowService.cancelOrderItem` (cancel KDS `pending` in-tx +
    // SSE post-commit + reversión de stock); estas dos deps se conservan en
    // la firma aunque el shim ya no las use directo.
    private readonly kitchenFireService: KitchenFireService,
    private readonly stockLevelManager: StockLevelManager,
    // T9 / QUI-652 — entrega de item a nivel de orden. La mesa delega al
    // seam compartido para que la compuerta `ready` (item preparado) y la
    // idempotencia vivan en un solo sitio. La firma del endpoint de mesa
    // (`PATCH /store/tables/sessions/:id/items/:orderItemId/deliver`) NO
    // cambia — sigue siendo un seam de UI → servicio → seam de flujo.
    // Use a lazy DI token and a structural type: reflected constructor
    // metadata must not read OrderFlowService during the module cycle.
    @Inject(forwardRef(() => require('../orders/order-flow/order-flow.service').OrderFlowService))
    private readonly orderFlowService: Pick<
      OrderFlowService,
      | 'cancelOrderItem' | 'deliverOrderItem' | 'settlePaidTableOrder'
      | 'markFinishPendingAfterPayment'
      | 'markSaleReadyToCloseInTx' | 'closeMarkedSale'
    >,
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    // Sin ciclo: OrderHistoryModule solo importa PrismaModule.
    private readonly orderHistory: OrderHistoryService,
    private readonly stockValidator: StockValidatorService,
    private readonly sellableStockAllocator: SellableStockAllocator,
    // Cuenta abierta con promo: recotiza el motor sobre las líneas vivas al
    // agregar/cancelar. Opcional: sin él la cuenta queda sin descuento (como
    // antes) y el cobro sigue recotizando.
    @Optional() private readonly openOrderPromotion?: OpenOrderPromotionService,
    // Etiqueta de la promo por línea: cuenta abierta aún no registra
    // `order_promotions`, así que se consulta el MISMO motor que cotiza la
    // promo (`findActiveAutoPromotionsForProducts`). Opcional: sin él la
    // línea cae al fallback "Promoción".
    @Optional() private readonly promotionEngine?: PromotionEngineService,
    // QUI-1277 — adiciones: misma validación y precio que los demás canales.
    // Opcional solo para los specs; `TablesModule` siempre lo provee.
    @Optional() private readonly optionPricing?: OptionPricingService,
    // QUI-1356 — firma la foto de cada línea. Opcional solo para los specs.
    @Optional() private readonly s3Service?: S3Service,
  ) {}

  // ------------------------------------------------------------------ helpers
  private requireContext(): {
    storeId: number;
    userId: number;
  } {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const userId = context?.user_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!userId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { storeId, userId };
  }

  /**
   * Variant of `requireContext` for anonymous (QR-initiated) flows.
   * Only requires a `store_id` in the request context — `user_id` is
   * optional because the actor is an unauthenticated diner scanning a
   * QR code at the table. Used by `openTableSessionPublic`.
   */
  private requireStoreContext(): { storeId: number } {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { storeId };
  }

  /**
   * Shared atomic block for opening a table session. Both
   * `openSession` (POS, authenticated) and `openTableSessionPublic`
   * (QR, anonymous) delegate here so the draft-order + session +
   * table-status-flip invariants live in one place.
   *
   * Parameters are the only things that differ between the two entry
   * points:
   *   - `openedBy`     null for anonymous QR sessions, userId for POS.
   *   - `customerId`   null for anonymous, userId fallback for POS.
   *   - `channel`      'pos' for POS, 'ecommerce' for QR.
   *   - `deliveryType` 'dine_in' for both POS and QR table sessions.
   *
   * QUI-535: the DB work now lives in `createOpenSessionInTx` so a
   * caller that already owns a transaction (the POS payment, which opens
   * and closes the mesa in the SAME `$transaction`) can participate in
   * the same atomic block. This wrapper owns the two things that must
   * NOT happen inside somebody else's transaction: opening the
   * transaction itself, and emitting `session_opened` — which is always
   * post-commit, never inside the tx (see the SSE anti-pattern in
   * `vendix-restaurant-ops`).
   */
  private async createOpenSession(
    args: CreateOpenSessionArgs,
  ): Promise<CreatedOpenSession> {
    // Resolved BEFORE opening the transaction (as it always was): the
    // currency read hits the non-transactional client, so keeping it out
    // here avoids holding a second pool connection while the tx is open.
    const currency = await this.settingsService.getStoreCurrency();

    const created = await this.prisma.$transaction((tx) =>
      this.createOpenSessionInTx(tx, { ...args, currency }),
    );

    // Post-commit: notify the comensal stream + staff dashboard that a
    // new session was opened on this table. SINGLE emit point covering
    // POS (`openSession`), QR anonymous (`openTableSessionPublic`), and
    // `confirmStaff` (also routed through `openTableSessionPublic`).
    // `session_opened` is what lets a comensal in `menu_only` /
    // `mark_occupied` / `require_staff` flip to "cuenta abierta" in real
    // time when staff opens the tab from the POS side.
    this.emitSessionOpened(args.storeId, created);

    return created;
  }

  /**
   * QUI-535 — the atomic block of "abrir una mesa", running on a
   * CALLER-SUPPLIED transaction client:
   *
   *   1. `orders` draft row (empty, totals at 0)
   *   2. `table_sessions` row bound to that order
   *   3. `tables.status = 'occupied'`
   *
   * These three writes are one indivisible business fact — a mesa is
   * never occupied without a check behind it — so they live in exactly
   * one place and can be enlisted into a wider transaction.
   *
   * Two hard rules for this helper:
   *   - It NEVER opens a transaction. The caller owns the boundary.
   *   - It NEVER emits SSE/events. `session_opened` is emitted by the
   *     caller AFTER its commit (`emitSessionOpened`), otherwise
   *     listeners could observe a session that was rolled back.
   *
   * Public (not private) because `PaymentsService` calls it from inside
   * the POS payment transaction so the mesa is opened, charged and
   * closed atomically — the fix for the orphan-`occupied` tables of
   * QUI-535. Same rationale as the already-public `emitSessionOpened` /
   * `emitSessionClosed`.
   *
   * `currency` is optional: callers that already resolved the store
   * currency (both in-repo callers do) pass it in so no extra read
   * happens while the transaction is open; otherwise it is resolved
   * here as a fallback.
   */
  async createOpenSessionInTx(
    tx: any,
    args: CreateOpenSessionArgs & { currency?: string },
  ): Promise<CreatedOpenSession> {
    const safeCurrency =
      args.currency || (await this.settingsService.getStoreCurrency()) || 'COP';

    // S7: the store's POS numbering, readable in the KDS ("POS-2026-0042").
    // Taken before the cash-session row lock: the POS payment takes the
    // numbering lock first too, so both paths lock in the same order.
    const orderNumber = await nextPosOrderNumber(tx, args.storeId);

    // A POS-opened table check belongs to the cashier session that was open
    // when the table was opened. Lock the same session row used by cash close
    // so the order cannot be created concurrently with a closing snapshot.
    // Anonymous QR checks have no cashier session and remain unattributed.
    let originCashSessionId: number | null = null;
    if (args.channel === 'pos' && args.openedBy != null) {
      const openCashSessions = await tx.$queryRaw<Array<{ id: number }>>`
        SELECT id
        FROM cash_register_sessions
        WHERE store_id = ${args.storeId}
          AND opened_by = ${args.openedBy}
          AND status = 'open'
        ORDER BY opened_at DESC, id DESC
        LIMIT 1
        FOR UPDATE
      `;
      originCashSessionId = openCashSessions[0]?.id ?? null;
    }


    const order = await tx.orders.create({
      data: {
        store_id: args.storeId,
        created_by_user_id: args.openedBy ?? null,
        ...(args.sellerUserId ? { seller_user_id: args.sellerUserId } : {}),
        customer_id: args.customerId,
        // ADR-9 — cliente y alias son excluyentes (CHECK
        // `orders_customer_xor_alias`). Si la mesa se abre con cliente, el
        // alias se descarta; nunca se escriben los dos.
        customer_alias:
          args.customerId == null ? (args.customerAlias ?? null) : null,
        order_number: orderNumber,
        state: 'draft',
        channel: args.channel,
        delivery_type: args.deliveryType,
        ...(originCashSessionId != null
          ? { origin_cash_session_id: originCashSessionId }
          : {}),
        currency: safeCurrency,
        subtotal_amount: 0,
        tax_amount: 0,
        shipping_cost: 0,
        discount_amount: 0,
        grand_total: 0,
        total_paid: 0,
        remaining_balance: 0,
        internal_notes: args.internalNotes,
        updated_at: new Date(),
      },
    });

    let newSession;
    try {
      newSession = await tx.table_sessions.create({
        data: {
          store_id: args.storeId,
          table_id: args.tableId,
          order_id: order.id,
          opened_by: args.openedBy,
          guest_count: args.guestCount,
          updated_at: new Date(),
        },
      });
    } catch (error) {
      // CP-POLLO-ARABE-727 A.3 — carrera check-then-act sin lock: dos
      // peticiones concurrentes sobre una mesa `available` pasan el pre-check
      // (`openSession` :354-363, `openTableSessionPublic` :439-442) y ambas
      // llegan al create. El índice único parcial `table_sessions_one_open_per_table`
      // las blinda, pero sin catch el P2002 saldría como 500 crudo. Este catch
      // cubre TODOS los caminos (openSession, openTableSessionPublic y el
      // desembolso POS vía PaymentsService.createOpenSessionInTx).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
        );
      }
      throw error;
    }

    // B.5 — capture the status in the same transaction that occupies the table.
    // The existing status write remains unchanged; this is response-only data.
    const previousTable = await tx.tables.findUniqueOrThrow({
      where: { id: args.tableId },
      select: { status: true },
    });
    await tx.tables.update({
      where: { id: args.tableId },
      data: { status: 'occupied', updated_at: new Date() },
    });

    return {
      id: newSession.id,
      order_id: newSession.order_id,
      table_id: newSession.table_id,
      opened_at: newSession.opened_at,
      opened_by: newSession.opened_by,
      previous_table_status: previousTable.status,
    };
  }

  // ---------------------------------------------------------------- open
  /**
   * Open a new table session. Creates a draft order (via a minimal
   * `orders.create`) and binds it to a fresh `table_sessions` row.
   *
   * The customer is optional: if not provided, we fall back to the
   * opening user themselves (which is the common pattern in POS —
   * the table's check is held by the server).
   */
  async openSession(dto: OpenTableSessionDto): Promise<TableSessionView> {
    const { storeId, userId } = this.requireContext();

    // 1. Verify table exists, is not already occupied.
    //    QUI-1396: la mesa y los ajustes no dependen entre sí.
    const [table, settings] = await Promise.all([
      this.tablesService.getById(dto.table_id),
      dto.customer_id == null || dto.seller_code
        ? this.settingsService.getSettings()
        : null,
    ]);
    if (table.status === 'occupied') {
      const existing = await this.tablesService.getActiveSession(
        dto.table_id,
      );
      if (existing) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
        );
      }
    }

    // 2. Resolve the customer. We accept an explicit customer_id; if
    //    absent, the draft order is opened as a true anonymous sale
    //    (`customer_id = null`, consumidor final) — we NEVER fall back to
    //    the opening user (that misattributed the check to the waiter/admin
    //    and violated the restaurant-ops "no id=1 sentinel" invariant).
    //
    //    Anonymous open is gated by the `pos.allow_anonymous_sales` setting
    //    (mirrors the POS cobro flow): if anonymous sales are disabled and
    //    no customer was provided, opening the table is a business error.
    //
    //    QUI-737 (B.4 / FB-21) — el modo alias es la OTRA salida legitima de
    //    "sin cliente". Mismo criterio que `orders.service.updateOrderFromEditor`
    //    (`allowAnonymous || (allowAlias && alias)`): sin esto, una tienda con
    //    `allow_alias_sales=true` y `allow_anonymous_sales=false` no puede
    //    abrir mesa con alias y la feature queda inalcanzable.
    if (dto.customer_id == null) {
      const allowAnonymous = settings?.pos?.allow_anonymous_sales === true;
      const allowAlias = settings?.pos?.allow_alias_sales === true;
      const hasAlias = !!dto.customer_alias;
      if (!allowAnonymous && !(allowAlias && hasAlias)) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_CUSTOMER_REQUIRED,
        );
      }
    }
    const customerId = dto.customer_id ?? null;
    // QUI-1284: abrir la mesa no cobra, así que aquí el código nunca se exige.
    const sellerUserId = dto.seller_code
      ? await resolvePosSellerUserId(this.prisma, {
          storeId,
          policy: readSellerCodePolicy(settings),
          sellerCode: dto.seller_code,
          isDraft: true,
        })
      : null;

    // 3. ATOMIC: create order (empty items) + table_session + flip
    //    table status to 'occupied'. Delegates to the shared
    //    `createOpenSession` helper so the QR-anonymous variant reuses
    //    the exact same invariants.
    const session = await this.createOpenSession({
      tableId: dto.table_id,
      storeId,
      openedBy: userId,
      sellerUserId,
      customerId,
      channel: 'pos',
      deliveryType: 'dine_in',
      guestCount: dto.guest_count ?? null,
      // QUI-737 (B.4 / FB-21) — el DTO ya lo declara y el controller ya lo
      // liga; sin este paso el alias moria aca y la orden nacia sin el.
      customerAlias: dto.customer_alias ?? null,
      internalNotes: 'Mesa abierta — cuenta editable',
    });

    this.logger.log(
      `Table session opened: session=${session.id} table=${dto.table_id} order=${session.order_id} user=${userId}`,
    );

    return {
      ...(await this.findOne(session.id)),
      previous_table_status: session.previous_table_status,
    };
  }

  /**
   * Open a table session for an anonymous diner scanning a QR code at
   * the table (Restaurant Suite — QR-por-mesa, Fase 7).
   *
   * Differences from `openSession`:
   *   - `user_id` is NOT required in the request context. Only `store_id`
   *     is needed (the store is encoded in the QR payload / route).
   *   - `opened_by` is null (no authenticated opener).
   *   - `customer_id` is optional: null for an anonymous check (default),
   *     or a resolved diner (guest/registered) when the comensal
   *     identified before opening the tab. A customer can still be
   *     attached later via `assignCustomer`. No `allow_anonymous_sales`
   *     gate lives here — the anonymous auto-open (open_tab) must keep
   *     working; that gate belongs to the explicit "identify" flow.
   *   - The draft order is created with `channel: 'ecommerce'` and
   *     `delivery_type: 'dine_in'` so downstream reporting/filters can
   *     distinguish QR-initiated checks from POS-initiated ones.
   *   - Idempotent: if the table already has an active (non-closed)
   *     session, that session is returned as-is instead of throwing
   *     `TABLE_SESSION_ALREADY_OPEN`. This matches the diner mental
   *     model — scanning the same QR twice must not error.
   */
  async openTableSessionPublic(
    tableId: number,
    openedByUserId?: number | null,
    guestCount?: number | null,
    customerId?: number | null,
  ): Promise<TableSessionView> {
    const { storeId } = this.requireStoreContext();

    // 1. Idempotency: if there is already an active session for this
    //    table, return it. A diner re-scanning the QR should never see
    //    an "already open" error — they should land on the live check.
    const existing = await this.tablesService.getActiveSession(tableId);
    if (existing) {
      return this.findOne(existing.id);
    }

    // 2. ATOMIC: create draft order (anonymous, ecommerce/dine_in) +
    //    table_session (opened_by null) + flip table to 'occupied'.
    //    `guestCount` is optional (GAP-10): the QR scan may not know the
    //    party size yet — the diner can set it later via `setGuestCount`.
    const resolvedCustomerId = customerId ?? null;
    const session = await this.createOpenSession({
      tableId,
      storeId,
      openedBy: openedByUserId ?? null,
      customerId: resolvedCustomerId,
      channel: 'ecommerce',
      deliveryType: 'dine_in',
      guestCount: guestCount ?? null,
      internalNotes:
        resolvedCustomerId == null
          ? 'Mesa abierta vía QR — cuenta anónima'
          : 'Mesa abierta vía QR — comensal identificado',
    });

    this.logger.log(
      `Public table session opened: session=${session.id} table=${tableId} order=${session.order_id}`,
    );

    return {
      ...(await this.findOne(session.id)),
      previous_table_status: session.previous_table_status,
    };
  }

  // ---------------------------------------------------------- guest count
  /**
   * Set the party size on an open table session (Restaurant Suite —
   * QR-por-mesa, GAP-10).
   *
   * Anonymous-safe: uses `requireStoreContext()` (only `store_id`, no
   * `user_id`) so an unauthenticated QR diner can declare how many guests
   * are seated. Capacity validation (against `tables.capacity`) lives in
   * `EcommerceTablesService.setGuests` — here we only enforce the numeric
   * floor and the store-scoped write.
   *
   * The write goes through `updateMany` with an explicit `store_id`
   * filter (same tenant-guard pattern as `assignCustomer`) so a session
   * from another store can never be mutated even if the id is guessed.
   */
  async setGuestCount(
    sessionId: number,
    guestCount: number,
  ): Promise<TableSessionView> {
    const { storeId } = this.requireStoreContext();

    if (!Number.isInteger(guestCount) || guestCount < 1) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'El número de comensales debe ser un entero mayor o igual a 1',
      );
    }

    // findOne is store-scoped (StorePrismaService): a session from another
    // store surfaces as TABLE_SESSION_NOT_FOUND before we ever write.
    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }

    await this.prisma.table_sessions.updateMany({
      where: { id: sessionId, store_id: storeId },
      data: { guest_count: guestCount, updated_at: new Date() },
    });

    this.logger.log(
      `Table session guest_count set: session=${sessionId} guests=${guestCount}`,
    );

    return this.findOne(sessionId);
  }

  // ----------------------------------------------------------------- add
  /**
   * QUI-1311 — el dinero que entró con la cuenta ya sin ítems no paga lo nuevo:
   * entró sin asiento y se devuelve al cancelar esa orden. Con el candado de la
   * orden tomado, un pago que llega a la vez no se cuela.
   */
  private async assertNoRetainedMoneyOnEmptiedCheck(
    tx: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ): Promise<void> {
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        state: true,
        payment_form: true,
        total_paid: true,
        order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
        payments: {
          select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
        },
        refunds: {
          select: { state: true, amount: true, interest_refund: true, payment_id: true, notes: true },
        },
      },
    });
    if (order && isEmptiedOrder(order) && retainedMoney(order).gt(RETAINED_TOLERANCE)) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_MONEY_RETAINED_001);
    }
  }

  /**
   * Append a batch of items to the draft order backing a table session.
   *
   * Validates the order is still in 'draft' state (cannot mutate a
   * paid/closed order) and re-derives `subtotal_amount` and
   * `grand_total` after appending the new lines. Inventory reservation
   * is intentionally NOT performed for `prepared` items — this DTO has no
   * `skip_kds`, so prepared lines always go to kitchen and consume ingredients
   * at fire-to-kitchen (Fase D).
   */
  async addItems(
    sessionId: number,
    dto: AddItemsToTableSessionDto,
    // QUI-1277: the diner's QR is an online channel (`allow_online` applies).
    options: { channel?: 'ecommerce' } = {},
  ): Promise<TableSessionView & { loyalty_reward_released?: true }> {
    // requireStoreContext (not requireContext) so anonymous QR diners
    // (@OptionalAuth, no user_id) can self-order via EcommerceTablesService.
    // userId is not consumed in this method, and the POS controller path is
    // already gated by @Permissions('store:table_sessions:update') (auth).
    const { storeId } = this.requireStoreContext();

    const session = await this.loadSessionRef(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }
    if (session.order?.state !== 'draft') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ORDER_NOT_DRAFT,
      );
    }

    // 1. Resolve product details (name, unit_price, base_price).
    //    The product must be `is_sellable=true` to appear on the check.
    const productIds = Array.from(
      new Set(
        dto.items
          .map((i) => i.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    // F-038/F-050/F-093/F-094 (ADR-08 commit 5) — UN batch de
    // `product_tax_assignments`, ANTES de abrir la transacción (F-094 punto 1:
    // el fix original hacía esta consulta -o algo peor- por LÍNEA dentro del
    // `$transaction`, sobre un endpoint `@OptionalAuth` sin cota de tamaño).
    // Con esto `addItems` dejó de escribir `tax_amount_item = NULL` — el
    // defecto de origen de ADR-08 (base inflada + IVA 0 en inclusivos, IVA
    // ausente en exclusivos). QUI-1396: va junto con el catálogo.
    const [products, taxRowsByProductId] = await Promise.all([
      this.prisma.products.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          name: true,
          base_price: true,
          // P2-2 — oferta del producto base: tercer peldaño de la escalera de
          // precio del POS (`resolveCatalogUnitBasePrice`), tras la oferta y el
          // override de la variante.
          is_on_sale: true,
          sale_price: true,
          is_sellable: true,
          usage_nature: true,
          state: true,
          product_type: true,
          // QUI-1090 (r3 P1-A): precio por hora × horas.
          service_pricing_type: true,
          service_duration_minutes: true,
          track_inventory: true,
          // QUI-648 / ADR-08 commit 5 (F-038/F-080) — escala de precio del
          // catálogo, para snapshotear `price_unit_quantity` en la línea igual
          // que `buildOrderItemSnapshot`. Ausente hasta ahora: la línea de
          // mesa nunca declaraba su propia escala.
          price_unit_quantity: true,
          // ERR-07 — basta saber SI el producto tiene variantes, no cuáles.
          // `take: 1` evita traer el catálogo completo de variantes por línea.
          product_variants: { select: { id: true }, take: 1 },
        },
      }),
      this.resolveFullTaxRowsByProductId(productIds),
    ]);
    type ProductRow = (typeof products)[number];
    const productMap = new Map<number, ProductRow>(
      products.map((p: ProductRow) => [p.id, p]),
    );

    for (const item of dto.items) {
      const p = productMap.get(item.product_id);
      if (!p) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          `Producto #${item.product_id} no existe o no pertenece a la tienda`,
        );
      }
      assertSaleNatureProducts([p]);
      if (!p.is_sellable) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          `Producto "${p.name}" no es vendible (is_sellable=false)`,
        );
      }
      if (p.state !== 'active') {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          `Producto "${p.name}" no está activo`,
        );
      }
      // ERR-07 — un producto CON variantes exige que la línea declare cuál
      // (preparado o no: la cuenta y la cocina trabajan por variante, nunca
      // por la base). Sin esto la comanda llega como el producto base y el
      // descuento de inventario va contra la fila sin variante (DB-14).
      if (
        (p.product_variants?.length ?? 0) > 0 &&
        item.product_variant_id == null
      ) {
        throw new VendixHttpException(
          ErrorCodes.PRODUCT_VARIANT_REQUIRED,
          `El producto "${p.name}" tiene variantes: selecciona una.`,
        );
      }
    }

    // QUI-1277 — adiciones por línea, antes de abrir la transacción. Cada
    // renglón conserva las suyas: dos pizzas con adiciones distintas quedan en
    // dos líneas. Un grupo obligatorio sin elegir rechaza todo el lote.
    const lineOptions: ResolvedOptions[] = [];
    // QUI-1396: el ajuste de la tienda se lee una vez por petición, no por línea.
    const optionsMemo: OptionResolveMemo = {};
    for (const item of dto.items) {
      lineOptions.push(
        await this.resolveLineOptions(storeId, item, options.channel, optionsMemo),
      );
    }

    // 2. Persist lines + re-derive totals in a single transaction.
    // F-094 punto 2 — timeout/maxWait explícitos (default 5 s): mismo valor
    // que `payments.service.ts:1769` para el mismo tipo de transacción con
    // trabajo variable por línea (N ítems, exclusiones, KDS).
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive to the
    // response, only when the store's "Permitir sobreventa" switch accepted
    // a real shortfall. Declared outside the tx so it survives into the
    // final return below.
    const stockWarnings: InsufficientStockItem[] = [];
    // QUI-1278 — tickets «Por entregar» creados al agregar a la cuenta.
    let kdsDeliveryTicketIds: number[] = [];
    // QUI-1458 — ajustes que leyó ese envío: la entrega automática los reutiliza.
    let storeSettings: unknown;
    let rewardReleased = false as boolean; // cambia dentro de la transacción
    const createdItemIds: number[] = [];
    await this.prisma.$transaction(async (tx) => {
      // SplitOrderService locks this same source row before freezing account
      // allocations. Take that lock BEFORE inserting any line, then re-check
      // the split under it: a stale pre-read of the table may still say draft
      // after the source became financially immutable.
      const lockedOrders: Array<{
        id: number;
        state: string;
        active_financial_split_id: number | null;
        service_session_id: number | null;
        currency: string | null;
        tip_amount: Prisma.Decimal | number | null;
      }> = await tx.$queryRaw`
        SELECT id, state, active_financial_split_id, service_session_id, currency, tip_amount FROM orders
        WHERE id = ${session.order_id} AND store_id = ${storeId}
        FOR UPDATE
      `;
      if (!lockedOrders.length) {
        throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
      }
      assertNoActiveFinancialSplit(lockedOrders[0]);
      if (lockedOrders[0].state !== 'draft') {
        throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ORDER_NOT_DRAFT);
      }

      await this.assertNoRetainedMoneyOnEmptiedCheck(tx, session.order_id, storeId);

      // CP-POLLO-ARABE-727 C.4 — validación ERR-15 ANTES del bucle, en UN solo
      // `findMany` (no un findFirst por ítem — presión de pool, ver A.7). Una
      // variante ajena al `product_id` de la línea descuadra inventario/coste.
      const variantIds = dto.items
        .map((i) => (i.product_id ? i.product_variant_id : null))
        .filter((v): v is number => typeof v === 'number');
      type VariantPriceRow = {
        id: number;
        product_id: number;
        price_override: Prisma.Decimal | number | null;
        track_inventory_override: boolean | null;
        is_on_sale: boolean;
        sale_price: Prisma.Decimal | number | null;
        service_pricing_type: string | null;
        service_duration_minutes: number | null;
      };
      const variantById = new Map<number, VariantPriceRow>();
      if (variantIds.length > 0) {
        const variants: VariantPriceRow[] =
          await tx.product_variants.findMany({
            where: { id: { in: Array.from(new Set(variantIds)) } },
            select: {
              id: true,
              product_id: true,
              price_override: true,
              track_inventory_override: true,
              is_on_sale: true,
              sale_price: true,
              service_pricing_type: true,
              service_duration_minutes: true,
            },
          });
        for (const v of variants) variantById.set(v.id, v);
        for (const item of dto.items) {
          if (item.product_id && item.product_variant_id != null) {
            const variant = variantById.get(item.product_variant_id);
            if (!variant || variant.product_id !== item.product_id) {
              throw new VendixHttpException(
                ErrorCodes.PRODUCT_VARIANT_MISMATCH,
                `La variante #${item.product_variant_id} no pertenece al producto #${item.product_id}`,
              );
            }
          }
        }
      }

      // QUI-999: fulfillment destination per line (null outside restaurants).
      const lineDestinations = await resolveLineDestinations(
        tx,
        storeId,
        dto.items.map((item) => ({
          ...item,
          requested: item.fulfillment_destination ?? null,
        })),
      );

      const stockDemands: StockDemandLine[] = dto.items.flatMap((item, index) => {
        const product = productMap.get(item.product_id)!;
        const destination = lineDestinations[index]?.destination;
        // Without a matrix decision a prepared dish never demands its plate
        // (ingredients move at fire); with one only `stock` lines demand stock.
        const demandsOwnStock = destination
          ? destination === 'stock'
          : product.product_type !== 'prepared';
        return !demandsOwnStock
          ? []
          : [{
              product_id: item.product_id,
              product_variant_id: item.product_variant_id,
              quantity: item.quantity,
              product_name: product.name,
            }];
      });
      const inventoryPolicy = await this.stockValidator.resolveInventoryPolicy(
        storeId,
        tx,
      );
      const allowOversell = inventoryPolicy.allowOversell === true;
      const shortages = await this.stockValidator.assertLinesAvailable(
        stockDemands,
        { tx, allowOversell },
      );
      if (shortages.length > 0) stockWarnings.push(...shortages);

      for (const [itemIndex, item] of dto.items.entries()) {
        const product = productMap.get(item.product_id)!;
        const lineDestination = lineDestinations[itemIndex];
        // La cuenta suma el valor de la VARIANTE (no el base): override de la
        // variante, oferta vigente, y base como último recurso — misma prioridad
        // que el POS (`vendix-product-variants`: variant sale/override first).
        const variant =
          item.product_variant_id != null
            ? variantById.get(item.product_variant_id)
            : undefined;
        // P2-2 — escalera compartida con el cobro POS (oferta de variante →
        // override → oferta de producto → base), ver catalog-line-pricing.util.
        const catalogUnitPrice = resolveCatalogUnitPrice(product, variant);

        // ADR-08 commit 5 (F-038/F-042/F-050/F-093) — el precio del catálogo
        // (`catalogUnitPrice`) es el precio FINAL publicado, igual que
        // `catalogUnitPrice`/`catalogFinalPrice` en `payments.service.ts`: se
        // despeja UNA vez sobre él, sin invertir (no hay override en la mesa,
        // ADR-08 punto 1) y se persiste la BASE, no el bruto. Antes de este
        // cambio `unit_price` guardaba el precio publicado tal cual: correcto
        // para exclusivo, pero base INFLADA para inclusivo, y en ambos casos
        // `tax_amount_item` quedaba NULL (IVA 0 en la cuenta abierta).
        const rows = taxRowsByProductId.get(item.product_id) ?? [];
        const line = resolveCatalogLine({
          catalogUnitPrice,
          quantity: item.quantity,
          priceUnitQuantityRaw: product.price_unit_quantity,
          rows,
          finalUnitDelta: Number(lineOptions[itemIndex].unit_price_delta),
        });
        const {
          priceUnitQuantity,
          unitBase,
          totalPrice,
          taxAmountItem,
          taxRate,
          finalUnitPrice,
        } = line;

        const createdItem = await tx.order_items.create({
          data: {
            order_id: session.order_id,
            service_session_id: lockedOrders[0].service_session_id,
            product_id: item.product_id,
            product_variant_id: item.product_variant_id ?? null,
            product_name: product.name,
            quantity: item.quantity,
            unit_price: new Prisma.Decimal(unitBase),
            total_price: new Prisma.Decimal(totalPrice),
            tax_rate: new Prisma.Decimal(taxRate),
            tax_amount_item: new Prisma.Decimal(taxAmountItem),
            final_unit_price: new Prisma.Decimal(finalUnitPrice),
            // QUI-648 — escala snapshot: `null` es "una unidad de stock = una
            // unidad de precio" (todo el catálogo histórico), igual criterio
            // que `buildOrderItemSnapshot`.
            price_unit_quantity:
              priceUnitQuantity > 1 ? priceUnitQuantity : null,
            item_type: product.product_type ?? 'physical',
            cost_price: null,
            // QUI-1396: la recotización de abajo exige 0 explícito; nace así
            // para no reescribir la línea recién creada.
            ...(this.openOrderPromotion ? { discount_amount: 0 } : {}),
            is_price_overridden: false,
            inventory_consumed_at_fire: false,
            // QUI-999: the matrix decision owns `skip_kds`; without one
            // (non-restaurant store) the column keeps its default.
            ...(lineDestination?.destination
              ? {
                  skip_kds: lineDestination.skip_kds,
                  fulfillment_destination: lineDestination.destination,
                }
              : {}),
            // QUI-653 — para llevar es una dimension por item. La orden sigue
            // siendo de la mesa y `orders.delivery_type` no se toca, para no
            // arrastrarla a los flujos de remision.
            is_takeaway: item.is_takeaway ?? false,
            // C3 / keilis — nota libre por línea. Cadena vacía se
            // normaliza a NULL: un '' guardado pintaría un espacio
            // vacío en el ticket de cocina (peor que no tener nota).
            // El KDS la lee vía `kitchen-fire.service.ts` que ya
            // propaga `order_items.notes` a `kitchen_ticket_items.notes`.
            notes: item.notes?.trim() || null,
            updated_at: new Date(),
            ...(lineOptions[itemIndex].snapshots.length > 0
              ? {
                  order_item_options: {
                    create: lineOptions[itemIndex].snapshots.map((option) => ({
                      store_id: storeId,
                      ...option,
                    })),
                  },
                }
              : {}),
            // F-038/F-042/F-048 — se crea SIEMPRE que haya tasas, incluida la
            // fila con `amount=0` si el catálogo no tiene asignación de
            // impuesto: sin esto el cierre (`applyPosPaymentToTableSession`)
            // y el propio lector de la cuenta abierta (abajo) no tienen de
            // dónde leer el desglose y la línea vuelve a depender del
            // multiplicador crudo, que es justo lo que F-042 señala como
            // reinterpretable si la cascada de `is_inclusive` cambia después.
            ...(rows.length > 0
              ? {
                  order_item_taxes: {
                    create: line.taxRows.map(({ row, tax_amount }) => ({
                      tax_rate_id: row.tax_rate_id,
                      tax_name: row.name,
                      tax_rate:
                        Math.round((row.rate + Number.EPSILON) * 100000) /
                        100000,
                      tax_amount,
                      // QUI-INC — SIN `??`. El default fiscal ya se
                      // resolvió en la fila fuente
                      // (`resolveFullTaxRowsByProductId`, contra
                      // `tax_categories.tax_type`), que es el único sitio
                      // donde «sin tipar significa IVA» es cierto. Repetirlo
                      // acá sólo podía enmascarar un hueco del resolver: al
                      // lado de un `create` no hay forma de distinguir
                      // «categoría genuinamente sin tipar» de «categoría INC
                      // cuyo tipo nadie propagó», y convertía la segunda en
                      // la primera. El tipo de retorno del resolver ahora los
                      // declara obligatorios, así que el hueco no compila.
                      tax_type: row.tax_type,
                      is_compound: false,
                      is_inclusive: row.is_inclusive,
                    })),
                  },
                }
              : {}),
          },
        });

        if ((product.product_type !== 'prepared' || lineDestination?.destination === 'stock') &&
          product.product_type !== 'service' &&
          lineDestination?.destination !== 'production' &&
          this.stockValidator.resolveEffectiveTracking(product, variant)) {
          const allocation = await this.sellableStockAllocator.allocateForLine(
            storeId,
            item.product_id,
            item.product_variant_id ?? undefined,
            item.quantity,
            [],
            tx,
            { orderId: session.order_id },
          );
          let reserveSlices = allocation.slices;
          if (allocation.shortfall > 0) {
            if (!allowOversell) {
              throw new VendixHttpException(
                ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
                `No hay existencias suficientes de ${product.name}.`,
                { items: [{
                  product_id: item.product_id,
                  product_variant_id: item.product_variant_id ?? null,
                  product_name: product.name,
                  kind: 'product',
                  requested: item.quantity,
                  available: allocation.available,
                }] },
              );
            }
            this.logger.warn(
              `Sobreventa permitida — ${product.name}: requiere ${item.quantity}, disponible ${allocation.available}.`,
            );
            stockWarnings.push({
              product_id: item.product_id,
              product_variant_id: item.product_variant_id ?? null,
              product_name: product.name,
              kind: 'product',
              requested: item.quantity,
              available: allocation.available,
            });
            const fallbackLocationId =
              allocation.slices[0]?.location_id ??
              allocation.restricted_location_ids?.[0] ??
              (await this.stockLevelManager.getDefaultLocationForProduct(
                item.product_id,
                item.product_variant_id ?? undefined,
                tx,
              ));
            reserveSlices = this.sellableStockAllocator.absorbShortfall(
              allocation,
              fallbackLocationId,
            );
          }
          for (const slice of reserveSlices) {
            await this.stockLevelManager.reserveStock(
              item.product_id,
              item.product_variant_id ?? undefined,
              slice.location_id,
              slice.quantity,
              'order',
              session.order_id,
              RequestContextService.getContext()?.user_id ?? undefined,
              !allowOversell,
              tx,
              undefined,
              false,
              undefined,
              allowOversell,
            );
          }
        }

        createdItemIds.push(createdItem.id);

        // QUI-655 — LA INTENCION, no el consumo. Se registra lo que el cliente
        // pidio sin, para que el KDS lo muestre tachado y el cocinero no tenga que
        // deducirlo de una nota. El consumo real se decide al confirmar en cocina y
        // puede diferir; esa diferencia es dato de auditoria.
        //
        // NO se valida contra el BOM aca a proposito: al tomar el pedido la receta
        // puede cambiar antes de cocinar, y rechazar la captura por eso le quitaria
        // al mesero la unica via rapida que tiene. La validacion dura vive en el
        // fire, que es donde la exclusion se vuelve consumo.
        const excluded = item.excluded_component_ids ?? [];
        if (excluded.length > 0) {
          await tx.order_item_exclusions.createMany({
            data: excluded.map((componentId) => ({
              order_item_id: createdItem.id,
              component_product_id: componentId,
              created_by_user_id: RequestContextService.getContext()?.user_id ?? null,
            })),
            skipDuplicates: true,
          });
        }
      }

      // 3. Recompute order totals: grand_total = subtotal + tax - discount
      //    (shipping is N/A for dine-in). La promo se cotiza sobre las líneas
      //    vivas y queda en las líneas (descuento de BASE + impuesto sobre la
      //    base descontada) con la misma regla del cobro, que recotiza; acá
      //    NO se registra `order_promotions` ni se consume cupo. Antes el
      //    descuento quedaba en 0 hasta el cobro y la cuenta no lo mostraba.
      const repriced = this.openOrderPromotion
        ? await this.openOrderPromotion.repriceInTx(tx, session.order_id)
        : null;
      rewardReleased = repriced?.loyalty_reward_released === true;
      const discount = repriced?.discount_amount ?? 0;
      // Filtra cancelados: el seam compartido (`OrderFlowService.cancelOrderItem`)
      // marca `cancelled_at` y NO pone `total_price`/`tax_amount_item` a cero
      // (su propio recálculo de cabecera filtra `cancelled_at IS NULL`,
      // `order-flow.service.ts:2019`) — sin el mismo filtro acá, la próxima
      // línea agregada resucitaba el importe de un ítem ya cancelado.
      const allItems = await tx.order_items.findMany({
        where: { order_id: session.order_id, cancelled_at: null },
        select: {
          total_price: true,
          tax_amount_item: true,
          quantity: true,
          weight: true,
          price_unit_quantity: true,
          order_item_taxes: { select: { tax_amount: true } },
        },
      });
      const subtotal = allItems.reduce(
        (acc, it) => acc + Number(it.total_price),
        0,
      );
      // F-050 — mismo multiplicador que el cierre de mesa
      // (`applyPosPaymentToTableSession`, payments.service.ts): `tax_amount_item`
      // es POR UNIDAD de precio (QUI-648), no por línea. Sumarlo crudo — el
      // desajuste que ADR-08 no mencionaba — mostraba MENOS IVA del que el
      // cierre cobra en cuanto `quantity/price_unit_quantity > 1`. Prioridad:
      // `order_item_taxes` (ya es el total de línea, el fix de arriba lo
      // escribe) y sólo si la línea no tiene desglose (pre-fix, `tax_amount_item`
      // sigue NULL) cae al escalar histórico — que para esas líneas da 0,
      // igual que hoy, sin empeorarlas ni fingir un IVA que nadie calculó.
      const tax = allItems.reduce((acc, it) => {
        const nestedTaxes = it.order_item_taxes ?? [];
        if (nestedTaxes.length > 0) {
          return (
            acc +
            nestedTaxes.reduce((s, t) => s + Number(t.tax_amount || 0), 0)
          );
        }
        const multiplier = resolveLineUnits({
          quantity: it.quantity,
          weight: it.weight,
          price_unit_quantity: it.price_unit_quantity,
        });
        return acc + Number(it.tax_amount_item ?? 0) * multiplier;
      }, 0);

      const nextGrandTotal = Math.max(0, subtotal + tax - discount);
      const serviceSessionId = lockedOrders[0].service_session_id;
      if (serviceSessionId != null) {
        const budget = await tx.service_budgets.findFirst({
          where: { store_id: storeId, session_id: serviceSessionId },
          orderBy: { version: 'desc' },
          select: { amount: true, currency: true, is_system: true },
        });
        // A service session must have its initialized baseline budget before
        // any table/QR writer can raise the order total. This table writer's
        // grand_total deliberately excludes tips, so compare it as-is.
        if (
          serviceBudgetBlocks(budget, lockedOrders[0].currency, nextGrandTotal)
        ) {
          throw new VendixHttpException(
            ErrorCodes.SERVICE_BUDGET_001,
            'El total supera el límite vigente o no hay un presupuesto válido para esta sesión de servicio.',
            { order_id: session.order_id, service_session_id: serviceSessionId },
          );
        }
      }

      await tx.orders.update({
        where: { id: session.order_id },
        data: {
          subtotal_amount: new Prisma.Decimal(subtotal),
          tax_amount: new Prisma.Decimal(tax),
          ...(repriced
            ? { discount_amount: new Prisma.Decimal(discount) }
            : {}),
          grand_total: new Prisma.Decimal(nextGrandTotal),
          ...(serviceSessionId != null
            ? { service_version: { increment: 1 } }
            : {}),
          updated_at: new Date(),
        },
      });

      // QUI-1278 — un producto que no se prepara con entrega por KDS (agua,
      // gaseosa) no espera a que se envíe la ronda: llega a su estación como
      // «Por entregar» al agregarse (mesero y QR). Sin inventario: la cuenta
      // lo reserva arriba y lo descuenta como siempre. Con «No», nada.
      const kdsDelivery = await this.kitchenFireService.sendDeliveryLinesInTx(
        tx,
        storeId,
        session.order_id,
      );
      kdsDeliveryTicketIds = kdsDelivery.createdTicketIds;
      storeSettings = kdsDelivery.settings;
      // QUI-1458 — quién la agregó, para «Deshacer». Lo del comensal no se deshace.
      const autoDelivery = (
        storeSettings as { restaurant?: { auto_delivery?: unknown } } | null | undefined
      )?.restaurant?.auto_delivery;
      if (autoDelivery === true && options.channel !== 'ecommerce') {
        await recordAddedLines(
          this.orderHistory,
          tx,
          { storeId, orderId: session.order_id, origin: 'table_session' },
          dto.items.map((item, index) => ({
            id: createdItemIds[index],
            product_name: productMap.get(item.product_id)!.name,
            quantity: item.quantity,
          })),
        );
      }
    }, { timeout: 20_000, maxWait: 5_000 });

    // Primero que los demás avisos: el total ya está guardado y un fallo en
    // ellos no debe dejar viejos el listado de órdenes ni las mesas ocupadas.
    this.announceAccountItemsChanged(storeId, session.order_id);

    await this.kitchenFireService.emitDeliveryTicketsAfterCommit(
      storeId,
      kdsDeliveryTicketIds,
    );

    // QUI-1458: en segundo plano. Lo que pidió el comensal por QR espera a que
    // el pedido se envíe o se cobre.
    requestAutoDelivery(this.eventEmitter, {
      store_id: storeId,
      order_id: session.order_id,
      order_item_ids: createdItemIds,
      trigger: 'added',
      settings: storeSettings,
      ...(options.channel === 'ecommerce' ? { awaits_confirmation: true } : {}),
    });

    // QUI-995: appended production lines need their production order.
    await requestProductionSaleSync(
      this.eventEmitter as any,
      this.logger,
      { order_id: session.order_id },
    );

    this.logger.log(
      `Items appended: session=${sessionId} order=${session.order_id} lines=${dto.items.length}`,
    );
    const view = await this.findOne(sessionId, { settings: storeSettings });
    const restaurant = (
      storeSettings as { restaurant?: { tables_auto_fire_on_add?: unknown } } | null | undefined
    )?.restaurant;
    return {
      ...view,
      ...(stockWarnings.length > 0 && { stock_warnings: stockWarnings }),
      ...(options.channel !== 'ecommerce' &&
        storeSettings !== undefined && {
          auto_fire_on_add: restaurant?.tables_auto_fire_on_add === true,
        }),
      ...(options.channel !== 'ecommerce' &&
        rewardReleased && { loyalty_reward_released: true as const }),
    };
  }

  /**
   * QUI-1328 — cambió el total de la cuenta (producto agregado o quitado):
   * `OrderSseService` lo reenvía al SSE de la tienda como `order.list_updated`.
   * Siempre después del commit.
   */
  announceAccountItemsChanged(storeId: number, orderId: number): void {
    this.eventEmitter.emit(ORDER_ITEMS_CHANGED_EVENT, {
      store_id: storeId,
      order_id: orderId,
    });
  }

  /** QUI-1277 — adiciones de una línea de la cuenta, con sus notas. */
  private async resolveLineOptions(
    storeId: number,
    item: AddItemsToTableSessionDto['items'][number],
    channel?: 'ecommerce',
    memo?: OptionResolveMemo,
  ): Promise<ResolvedOptions> {
    if (!this.optionPricing) {
      if (item.option_ids?.length) throw new VendixHttpException(ErrorCodes.OPT_DISABLED);
      return { unit_price_delta: new Prisma.Decimal(0), snapshots: [] };
    }
    const resolved = await this.optionPricing.resolve(
      storeId,
      item.product_id,
      item.option_ids,
      item.quantity,
      { channel, memo },
    );
    return applyOptionNotes(resolved, item.option_notes);
  }

  // -------------------------------------------------------------- remove
  /**
   * Cancel one item of the order backing an open table session (soft cancel).
   *
   * SHIM fino sobre el seam compartido `OrderFlowService.cancelOrderItem`
   * (ver orden-scope `PATCH /store/orders/:orderId/flow/items/:orderItemId/cancel`).
   * Espejo exacto del precedente `markItemDelivered` → `deliverOrderItem`
   * (T9 / QUI-652): este método valida lo que es PROPIO de mesa y delega el
   * resto, así no quedan dos copias de guards/KDS/reversión/recálculo que
   * diverjan.
   *
   * Propio de mesa (se valida acá):
   *   - sesión existe, es de la tienda del contexto y sigue ABIERTA;
   *   - la sesión tiene orden vinculada;
   *   - el ítem pertenece a ESTA cuenta (el seam valida orden, no sesión).
   *
   * Del seam (no se duplica): guards paid/terminal, motivo obligatorio,
   * cancel KDS `pending` in-tx + SSE post-commit, reversión defensiva de
   * stock, soft cancel + recálculo con `cancelled_at IS NULL`, idempotencia
   * de escritura.
   *
   * El early-out idempotente sobre la vista ya cargada evita un salto al
   * seam cuando no hay nada que escribir (el seam mantiene su propia guarda
   * para la vía directa de orden).
   *
   * La firma pública (`POST /store/tables/sessions/:id/items/:orderItemId/cancel`,
   * permiso `store:table_sessions:update`) NO cambia.
   */
  async cancelOrderItem(
    sessionId: number,
    orderItemId: number,
    reason: string,
    cancellationType?: CancellationType,
    /** QUI-1333 — cancelación parcial (N de las unidades vistas). */
    units: { quantity?: number; expectedQuantity?: number } = {},
  ): Promise<
    TableSessionView & {
      kitchen_correction_document_ids?: string[];
      item_cancel_stale?: true;
      loyalty_reward_released?: true;
    }
  > {
    // Mirror addItems: only store context is required (the POS controller path
    // is already gated by @Permissions('store:table_sessions:update')).
    const { storeId } = this.requireStoreContext();

    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }
    if (!session.order) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }

    // Lo único de mesa que el seam no puede checar por sí solo: que este
    // ítem sea de ESTA cuenta (el seam valida pertenencia a la orden).
    const item = session.order.order_items.find((it) => it.id === orderItemId);
    if (!item) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        `El ítem #${orderItemId} no existe o no pertenece a esta sesión de mesa`,
      );
    }

    // Early-out idempotente sobre la vista ya cargada (ver docblock): si ya
    // está cancelado, devolver el snapshot actual sin reescribir campos
    // (`cancelled_at` queda fijo en la primera cancelación).
    if (item.cancelled_at) {
      return this.findOne(sessionId);
    }

    // QUI-1210: the server enforces what the screen shows. Facts are read fresh (not from the view above): a
    // charged account is refunded, a line sent to the kitchen or delivered is cancelled, both from the order detail.
    const [freshLine, settledPayments] = await Promise.all([
      this.prisma.order_items.findFirst({
        where: { id: orderItemId, order_id: session.order_id },
        select: {
          delivered_at: true,
          inventory_consumed_at_fire: true,
          kitchen_ticket_items: { select: { status: true, is_delivery_only: true } },
        },
      }),
      this.prisma.payments.findMany({
        where: { order_id: session.order_id },
        select: { state: true },
      }),
    ]);
    // Mandan los pagos vigentes, no la marca `paid_at`.
    const charged = hasSettledLinePayment(settledPayments);
    const removeBlock = tableLineRemoveBlock(freshLine ?? item, charged);
    if (removeBlock) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE,
        removeBlock,
      );
    }

    // Delegar al seam compartido. De su return (forma `getOrder`) solo se
    // conservan las comandas de corrección (QUI-1333): al caller de mesa le
    // interesa la vista de la sesión, que recargamos para que vea el
    // `cancelled_at` nuevo.
    const hadReward = await this.hasLoyaltyReward(session.order_id);
    const cancelled = await this.orderFlowService.cancelOrderItem(
      session.order_id,
      orderItemId,
      reason,
      cancellationType,
      // Re-checked under the order lock: a fire may land after the read above.
      {
        rejectSentOrDeliveredMessage: LINE_FIRED_OR_DELIVERED_TEXT,
        quantity: units.quantity,
        expectedQuantity: units.expectedQuantity,
      },
    );
    await this.repriceOpenAccountAfterItemChange(session.order_id);
    // El seam ya avisó, pero antes de recotizar la promo: este total es el final.
    this.announceAccountItemsChanged(storeId, session.order_id);

    const view = await this.findOne(sessionId);
    // QUI-1333 — comandas ya impresas que piden hoja de corrección.
    const correctionIds: string[] | undefined =
      cancelled && 'kitchen_correction_document_ids' in cancelled
        ? cancelled.kitchen_correction_document_ids
        : undefined;
    // y petición vieja (doble clic u otro equipo): no se canceló nada.
    const stale = !!cancelled && 'item_cancel_stale' in cancelled;
    // QUI-1492 — al quitar el producto del premio, el cliente lo recupera: se dice.
    const released = hadReward && !(await this.hasLoyaltyReward(session.order_id));
    if (!correctionIds?.length && !stale && !released) return view;
    return {
      ...view,
      ...(correctionIds?.length ? { kitchen_correction_document_ids: correctionIds } : {}),
      ...(stale ? { item_cancel_stale: true as const } : {}),
      ...(released ? { loyalty_reward_released: true as const } : {}),
    };
  }

  private async hasLoyaltyReward(orderId: number): Promise<boolean> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { coupon: { select: { loyalty_reward_id: true } } },
    });
    return order?.coupon?.loyalty_reward_id != null;
  }

  /**
   * Tras quitar una línea de la cuenta, la promo se recotiza sobre las líneas
   * que quedan (el seam conserva el descuento viejo de la cabecera). Fuera de
   * la tx del seam y tolerante a fallo: el cobro recotiza de todos modos.
   */
  private async repriceOpenAccountAfterItemChange(
    orderId: number,
    opts: { fromPayments?: boolean } = {},
  ): Promise<void> {
    const promotion = this.openOrderPromotion;
    if (!promotion) return;
    try {
      await this.prisma.$transaction(
        async (tx: any) => {
          // Bloquea antes de leer: si otra persona agrega a la vez, la cabecera
          // se calcula con sus líneas y no con una lectura vieja.
          await tx.$queryRaw`
            SELECT id FROM orders
            WHERE id = ${orderId} AND store_id = ${RequestContextService.getStoreId()}
            FOR UPDATE
          `;
          if (opts.fromPayments) {
            // Otro equipo pudo cobrarla o dividirla mientras tanto.
            const current = await tx.orders.findFirst({
              where: { id: orderId },
              select: {
                grand_total: true,
                tip_amount: true,
                payment_form: true,
                active_financial_split_id: true,
                payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
                refunds: COMPLETED_REFUNDS_NET_SELECT,
              },
            });
            if (
              !current ||
              current.payment_form === '2' ||
              current.active_financial_split_id != null ||
              (hasSettledLinePayment(current.payments) &&
                orderBalanceDue(current, current.payments) <= 0.01)
            ) {
              return;
            }
          }
          await this.repriceAccountInTx(tx, orderId);
          if (opts.fromPayments) await syncOrderBalanceFromPayments(tx, orderId);
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
    } catch (error) {
      this.logger.warn(
        `No se pudo recotizar la promo de la cuenta order=${orderId}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * QUI-1458 — «Deshacer» quitó líneas de la cuenta: misma recotización de la
   * promo que al cancelar desde la mesa. Quien deshace espera a que termine.
   */
  @OnEvent(ORDER_ITEMS_UNDONE_EVENT)
  async handleItemsUndone(event: OrderItemsUndoneEvent): Promise<void> {
    const session = await this.prisma.table_sessions.findFirst({
      where: { order_id: event.order_id, closed_at: null },
      select: { id: true },
    });
    if (!session) return;
    if (!event.repriced) await this.repriceOpenAccountAfterItemChange(event.order_id);
    this.announceAccountItemsChanged(event.store_id, event.order_id);
  }

  /**
   * Recotiza la promo de la cuenta con las líneas vivas y deja la cabecera al
   * día. Quien llama tiene la orden bloqueada (QUI-1440: también la cancelación
   * de un producto entregado, antes de calcular el sobrante). Solo esa
   * cancelación pasa `keepCoupon`; si el cupón ya no aplica, lo dice.
   */
  async repriceAccountInTx(
    tx: any,
    orderId: number,
    opts: { keepCoupon?: OpenOrderCoupon | null } = {},
  ): Promise<KeptCouponResult | null> {
    const promotion = this.openOrderPromotion;
    if (!promotion) return null;
    const before = await tx.orders.findFirst({
      where: { id: orderId },
      select: {
        grand_total: true,
        shipping_cost: true,
        tip_amount: true,
        remaining_balance: true,
        payment_form: true,
      },
    });
    if (!before) return null;
    const { keepCoupon } = opts;
    const repriced = keepCoupon
      ? await promotion.repriceInTx(tx, orderId, { keepCoupon })
      : await promotion.repriceInTx(tx, orderId);
    const grandTotal =
      Math.round(
        (repriced.items_total +
          Number(before.shipping_cost ?? 0) +
          Number(before.tip_amount ?? 0)) *
          100,
      ) / 100;
    const delta = grandTotal - Number(before.grand_total ?? 0);
    await tx.orders.update({
      where: { id: orderId },
      data: {
        tax_amount: new Prisma.Decimal(repriced.tax_amount),
        discount_amount: new Prisma.Decimal(repriced.discount_amount),
        grand_total: new Prisma.Decimal(grandTotal),
        // Un cupón que ya no descuenta no debe gastar su cupo al cobrar.
        ...(repriced.coupon?.lost && keepCoupon?.state === 'draft'
          ? { coupon_id: null, coupon_code: null }
          : {}),
        // El saldo sigue al total vivo (el de crédito es del plan).
        ...(before.payment_form !== '2' &&
        before.remaining_balance != null
          ? {
              remaining_balance: new Prisma.Decimal(
                Math.max(
                  0,
                  Math.round(
                    (Number(before.remaining_balance) + delta) * 100,
                  ) / 100,
                ),
              ),
            }
          : {}),
        updated_at: new Date(),
      },
    });
    return repriced.coupon ?? null;
  }

  /** QUI-1440 — el cupón que la cuenta tiene descontado ahora (ver `repriceAccountInTx`). */
  async readAppliedCouponInTx(tx: any, orderId: number): Promise<OpenOrderCoupon | null> {
    return (await this.openOrderPromotion?.readAppliedCouponInTx(tx, orderId)) ?? null;
  }

  /**
   * QUI-1343 — el cobro se rechazó porque el total guardado ya no vale (venció
   * una promoción): se guarda el actual para que la pantalla lo muestre y el
   * reintento no se rechace siempre. Bloquea la orden; nunca lanza.
   */
  refreshOpenAccountTotals(orderId: number): Promise<void> {
    return this.repriceOpenAccountAfterItemChange(orderId, { fromPayments: true });
  }

  /**
   * @deprecated en favor de {@link cancelOrderItem}. Conservado
   * temporalmente para no romper callers externos durante la migración
   * del frontend; delegará al nuevo método y se eliminará cuando el
   * frontend de mesa y POS estén en el nuevo flujo.
   */
  async removeItem(
    sessionId: number,
    orderItemId: number,
  ): Promise<TableSessionView> {
    // Wrapper de compatibilidad. La firma antigua no traía motivo; el
    // nuevo método lo exige. Por compat le pasamos un motivo genérico
    // marcado con prefijo `legacy:` para que sea fácil distinguirlo en
    // auditoría de los motivos reales que ya manda el frontend nuevo.
    return this.cancelOrderItem(
      sessionId,
      orderItemId,
      'legacy: cancelación vía removeItem',
    );
  }

  // --------------------------------------------------------------- close
  /**
   * Close a table session (mark `closed_at`). The order is left in
   * `draft` — it is paid via the normal payments flow (which can
   * happen with the session closed, e.g. someone pays the check after
   * stepping out of the restaurant). The table's `status` is set back
   * to 'cleaning' so the operator knows to reset it before the next
   * seating.
   *
   * IMPORTANT — do NOT change `orders.state` here.
   *
   * QUI-1440 — la única venta que se cierra con la mesa es la que YA está
   * pagada completa sin que un cobro la haya cerrado: cancelar un producto
   * entregado dejó el abono igual al total y la mesa seguía abierta para
   * agregar. No se escribe el estado acá: `markSaleReadyToCloseInTx` decide y
   * deja la marca en esta misma transacción, y `closeMarkedSale` la cierra por
   * el camino del último cobro. Con saldo, sin pagos o en $0 aplica lo de abajo.
   *
   * El P0 revenue-integrity review (leader feedback on PR fix/table-close-order)
   * detectó que la versión previa de este método subía `orders.state` a
   * `'finished'` para cualquier orden en `draft` / `created` / `pending_payment`,
   * y eso violaba el contrato de analytics: `COMPLETED_SALE_STATES =
   * ['delivered', 'finished']` (analytics-metrics.contract.ts:29), por lo que
   * CERRAR UNA MESA CON LA CUENTA IMPAGA sumaba esa orden a los ingresos del
   * período con `total_paid = 0`. Lo consumen overview-analytics,
   * sales-analytics, financial-analytics y weekly-report.
   *
   * Se aplica la OPCIÓN 2 del review: separar los dos problemas.
   *  (1) **Acá** (closeSession) NO tocamos `orders.state` ni `completed_at`.
   *      La orden queda en su estado editable (draft / created / pending_payment)
   *      y sigue siendo cobrable por el flujo normal de pagos, aunque la sesión
   *      ya esté cerrada. El docblock de arriba (pagar después de salir del
   *      restaurante) deja de ser una mentira: la orden SÍ admite pagos
   *      posteriores.
   *  (2) **En otro lado** (OrdersService.updateOrderFromEditor y paths
   *      equivalentes) se gatea la edición por `table_sessions.closed_at`. Ese
   *      guard vive fuera de este método a propósito para que el estado de la
   *      orden siga siendo dato puro de la operación, no un proxy de "se cerró
   *      la mesa".
   *
   * Si en el futuro alguien propone re-introducir el cambio de estado acá, debe
   * coordinar con `OrdersService.updateOrderFromEditor` para no abrir dos
   * mecanismos compitando por el mismo invariante.
   *
   * Por qué se mantiene el comentario `processing / shipped / delivered /
   * pending_delivery` aunque no se mencionan explícitamente en el código:
   * esos cuatro estados no llegan por este camino hoy (KDS-tickets y
   * dispatch-routes los gobiernan), así que la ausencia de un branch para
   * ellos es intencional, no un descuido del diff. Si llegan a entrar acá,
   * agrega un test que documente la decisión.
   */
  async closeSession(sessionId: number) {
    // Solo lo que el cierre decide y avisa: la cuenta completa se arma una vez,
    // al final, para la respuesta.
    const session = await this.prisma.table_sessions.findFirst({
      where: { id: sessionId },
      select: {
        store_id: true,
        table_id: true,
        order_id: true,
        paid_at: true,
        closed_at: true,
      },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }
    if (session.closed_at) {
      // Idempotent — return the existing closed session.
      return this.findOne(sessionId);
    }

    // QUI-1313 — «No permitir cerrar mesa sin pago»: with the store flag on,
    // a check with a balance to collect is not closed (the message says how
    // much is missing). Flag off: unchanged. Read-only; nothing is mutated.
    const settings = await this.settingsService.getSettings();
    if (blocksCloseWithoutPayment(settings)) {
      await assertTableSessionSettled(this.prisma, session, 'close');
    }

    // Con `paid_at` el último cobro ya cerró la venta: no hay nada que mirar.
    const unsoldOrder =
      session.order_id != null && session.paid_at == null
        ? { id: session.order_id, store_id: session.store_id }
        : null;
    const closesSale = await this.prisma.$transaction(async (tx) => {
      // La orden se bloquea antes que la sesión, como en el cobro.
      if (unsoldOrder) await lockOrderLifecycle(tx, unsoldOrder.id, unsoldOrder.store_id);
      await tx.table_sessions.update({
        where: { id: sessionId },
        data: { closed_at: new Date(), updated_at: new Date() },
      });
      await tx.tables.update({
        where: { id: session.table_id },
        data: { status: 'cleaning', updated_at: new Date() },
      });
      // NO se muta `orders.state` acá. Ver docblock arriba (P0 revenue
      // integrity). El estado de la orden se gobierna por el flujo de pagos
      // (`PaymentsService` + `OrderFlowService`) y la edición se bloquea en
      // `OrdersService.updateOrderFromEditor` cuando la sesión está cerrada.
      return unsoldOrder
        ? this.orderFlowService.markSaleReadyToCloseInTx(tx, unsoldOrder, { from: 'account_close' })
        : false;
    });
    if (closesSale && unsoldOrder) await this.orderFlowService.closeMarkedSale(unsoldOrder.id);

    // Notify staff + comensal streams of the close (ONLY on the real
    // transition — the idempotent short-circuit above already returned, so a
    // second close never re-emits). Post-commit: a rollback must not leave a
    // phantom `session_closed`.
    this.emitSessionClosed(
      session.store_id,
      sessionId,
      session.table_id,
      session.order_id,
    );
    const [view] = await Promise.all([
      this.findOne(sessionId),
      // QUI-1366 — sin mesa abierta, la barra vuelve a poder entregar lo ya listo.
      session.order_id != null
        ? this.kitchenFireService.emitOpenDeliveryTicketsOfOrder(session.order_id)
        : undefined,
    ]);

    this.logger.log(
      `Table session closed: session=${sessionId} table=${session.table_id} order=${session.order_id} (${closesSale ? 'paid sale closed with it' : 'order state unchanged'} — see docblock)`,
    );
    return view;
  }

  /**
   * ADR-07: append a new open session to an existing, previously closed
   * table order. Never reopen or mutate its closed-session history, order,
   * items, or inventory. The order lifecycle lock serializes this with pay.
   */
  async reassignSessionToTable(dto: ReassignTableSessionDto): Promise<TableSessionView> {
    const { storeId, userId } = this.requireContext();

    // The raw lifecycle lock needs an id/store pair from a scoped read, not
    // directly from the request body. The authoritative eligibility read is
    // repeated inside the transaction after the lock.
    const scopedOrder = await this.prisma.orders.findFirst({
      where: { id: dto.order_id, store_id: storeId },
      select: { id: true, store_id: true },
    });
    if (!scopedOrder) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);

    let newSession: Pick<
      TableSessionView,
      'id' | 'order_id' | 'table_id' | 'opened_at' | 'opened_by'
    >;
    let targetTable: { id: number; name: string; zone: string | null };
    try {
      ({ newSession, targetTable } = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await lockOrderLifecycle(tx, scopedOrder.id, scopedOrder.store_id);

        const order = await tx.orders.findFirst({
          where: { id: scopedOrder.id, store_id: storeId },
          select: { id: true, state: true, active_financial_split_id: true },
        });
        if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);

        const sessions = await tx.table_sessions.findMany({
          where: { order_id: order.id, store_id: storeId },
          orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
          select: { id: true, table_id: true, closed_at: true, guest_count: true },
        });
        const payments = await tx.payments.findMany({
          where: { order_id: order.id },
          select: { state: true },
        });
        const invoices = await tx.invoices.findMany({
          where: { order_id: order.id, store_id: storeId, financial_account_id: null },
          select: { status: true },
        });
        const eligibility = canReassignOrderToTable({
          state: order.state,
          active_financial_split_id: order.active_financial_split_id,
          table_sessions: sessions,
          payments,
          invoices,
        });
        if (!eligibility.eligible) {
          throw new VendixHttpException(
            ErrorCodes[eligibility.errorCode],
            undefined,
            'details' in eligibility ? eligibility.details : undefined,
          );
        }

        const target = await tx.tables.findFirst({
          where: { id: dto.target_table_id, store_id: storeId },
          select: { id: true, name: true, zone: true, status: true },
        });
        if (!target) throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
        if (target.status === 'occupied') {
          throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ALREADY_OPEN);
        }
        if (target.status !== 'available') {
          throw new VendixHttpException(
            ErrorCodes.TABLE_INVALID_STATUS,
            target.status === 'reserved'
              ? 'La mesa de destino está reservada; elige otra mesa'
              : 'La mesa de destino está en limpieza; elige otra mesa',
          );
        }

        // Check-then-act remains protected by the partial unique index; the
        // transaction catch maps its residual P2002 race to a typed 409.
        const occupied = await tx.table_sessions.findFirst({
          where: { table_id: target.id, store_id: storeId, closed_at: null },
          select: { id: true },
        });
        if (occupied) throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ALREADY_OPEN);

        // Claim the available table row before creating the session. The
        // conditional write closes the status race with reserve/cleaning;
        // a failed claim rolls back with a typed retryable conflict.
        const tableClaim = await tx.tables.updateMany({
          where: { id: target.id, store_id: storeId, status: 'available' },
          data: { status: 'occupied', updated_at: new Date() },
        });
        if (tableClaim.count !== 1) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'La mesa cambió de estado; actualiza y reintenta la operación',
          );
        }

        const created = await tx.table_sessions.create({
          data: {
            store_id: storeId,
            table_id: target.id,
            order_id: order.id,
            opened_by: userId,
            guest_count: sessions[0].guest_count,
            updated_at: new Date(),
          },
        });
        await tx.kitchen_tickets.updateMany({
          where: { order_id: order.id, store_id: storeId },
          data: { table_id: target.id },
        });
        return { newSession: created, targetTable: target };
      }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ALREADY_OPEN);
        }
        if (error.code === 'P2034') {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Conflicto de escritura al reasignar la mesa; reintenta la operación',
          );
        }
      }
      throw error;
    }

    // Post-commit only. Failed or rolled-back writes must not reach floor-map.
    this.emitSessionOpened(storeId, newSession);
    this.emitTransferTableStatus(storeId, targetTable, 'occupied');
    return this.findOne(newSession.id);
  }

  // ------------------------------------------- assign order to table (hotfix)
  /**
   * Hotfix «asignar mesa desde el detalle de la orden» — lectura de la
   * confirmación. Usa la MISMA política pura que la escritura
   * (`planOrderTableAssignment`), así que el «Se quitará el envío de $X;
   * nuevo total $Y» que se muestra es lo que se aplicará (la escritura la
   * re-evalúa bajo el lock de la orden).
   */
  async previewOrderTableAssignment(
    orderId: number,
  ): Promise<OrderTableAssignmentPreview> {
    const { storeId } = this.requireContext();
    const snapshot = await this.loadOrderTableAssignmentSnapshot(
      this.prisma as unknown as Prisma.TransactionClient,
      orderId,
      storeId,
    );
    return {
      order_id: orderId,
      delivery_type: snapshot.order.delivery_type,
      current_table: snapshot.openSession
        ? { id: snapshot.openSession.table_id, name: snapshot.openSession.table_name }
        : null,
      plan: snapshot.plan,
    };
  }

  /**
   * Hotfix «asignar mesa desde el detalle de la orden» — escritura atómica.
   *
   * Una sola transacción, bajo `lockOrderLifecycle` (serializa con pagos,
   * cobros y otros cambios de la orden):
   *   1. Re-evalúa la política de dinero y el estado de la orden.
   *   2. Reclama la mesa destino (`available` → `occupied`, write
   *      condicional, igual que `reassignSessionToTable`). Una mesa con
   *      cuenta abierta se rechaza: el modelo admite UNA sesión abierta por
   *      mesa y UNA orden por sesión (`table_sessions_one_open_per_table`).
   *   3. Si la orden ya tenía mesa abierta, re-apunta esa sesión (misma rama
   *      de traslado de `transferSession`: la mesa anterior queda en
   *      `cleaning`); si no, abre una sesión nueva sobre la orden existente.
   *   4. Re-sella los tickets KDS de la orden con la mesa nueva.
   *   5. Pasa la orden a `dine_in`, limpia método/tarifa de envío y, solo si
   *      la política lo permite, quita el envío y recalcula total y saldo.
   *   6. Registra el cambio en el historial de la orden.
   * Eventos en vivo SOLO post-commit.
   */
  async assignOrderToTable(
    dto: AssignOrderToTableDto,
  ): Promise<AssignOrderToTableResult> {
    const { storeId, userId } = this.requireContext();
    const organizationId =
      RequestContextService.getContext()?.organization_id ?? null;

    // El lock raw necesita un par id/tienda salido de una lectura con scope.
    const scopedOrder = await this.prisma.orders.findFirst({
      where: { id: dto.order_id, store_id: storeId },
      select: { id: true, store_id: true },
    });
    if (!scopedOrder) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);

    let outcome: {
      mode: 'opened' | 'moved' | 'unchanged';
      sessionId: number;
      created: CreatedOpenSession | null;
      sourceTable: { id: number; name: string; zone: string | null } | null;
      sourceFinalStatus: 'occupied' | 'cleaning' | null;
      targetTable: { id: number; name: string; zone: string | null };
      ticketIds: number[];
      plan: Extract<OrderTableAssignmentPlan, { allowed: true }>;
      orderChanged: boolean;
    };

    try {
      outcome = await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await lockOrderLifecycle(tx, scopedOrder.id, scopedOrder.store_id);

          const snapshot = await this.loadOrderTableAssignmentSnapshot(
            tx,
            scopedOrder.id,
            storeId,
          );
          const { order, plan, openSession, lastGuestCount } = snapshot;
          if (!plan.allowed) {
            throw new VendixHttpException(
              plan.reason === 'order_closed'
                ? ErrorCodes.ORD_TABLE_REASSIGN_ORDER_STATE_001
                : ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001,
              plan.message,
              { reason: plan.reason },
            );
          }
          if (
            dto.expected_shipping_cost != null &&
            Math.abs(Number(dto.expected_shipping_cost) - plan.shipping_cost) >= 0.01
          ) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'El envío de la orden cambió mientras confirmabas; revisa el resumen y vuelve a intentarlo',
            );
          }
          if (
            dto.expected_grand_total != null &&
            Math.abs(Number(dto.expected_grand_total) - plan.new_grand_total) >= 0.01
          ) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'El total de la orden cambió mientras confirmabas; revisa el resumen y vuelve a intentarlo',
            );
          }

          const target = await tx.tables.findFirst({
            where: { id: dto.target_table_id, store_id: storeId },
            select: { id: true, name: true, zone: true, status: true },
          });
          if (!target) throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);

          const now = new Date();
          const sameTable = openSession?.table_id === target.id;
          let mode: 'opened' | 'moved' | 'unchanged' = 'unchanged';
          let sessionId = openSession?.id ?? 0;
          let created: CreatedOpenSession | null = null;
          let sourceTable: { id: number; name: string; zone: string | null } | null = null;
          let sourceFinalStatus: 'occupied' | 'cleaning' | null = null;
          let ticketIds: number[] = [];

          if (!sameTable) {
            if (target.status === 'occupied') {
              throw new VendixHttpException(
                ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
                `${target.name} ya tiene una cuenta abierta; elige una mesa disponible`,
              );
            }
            if (target.status !== 'available') {
              throw new VendixHttpException(
                ErrorCodes.TABLE_INVALID_STATUS,
                target.status === 'reserved'
                  ? `${target.name} está reservada; elige otra mesa`
                  : `${target.name} está en limpieza; márcala disponible o elige otra mesa`,
              );
            }
            const occupied = await tx.table_sessions.findFirst({
              where: { table_id: target.id, store_id: storeId, closed_at: null },
              select: { id: true },
            });
            if (occupied) {
              throw new VendixHttpException(
                ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
                `${target.name} ya tiene una cuenta abierta; elige una mesa disponible`,
              );
            }
            const tableClaim = await tx.tables.updateMany({
              where: { id: target.id, store_id: storeId, status: 'available' },
              data: { status: 'occupied', updated_at: now },
            });
            if (tableClaim.count !== 1) {
              throw new VendixHttpException(
                ErrorCodes.SYS_CONFLICT_001,
                'La mesa cambió de estado; actualiza y vuelve a intentarlo',
              );
            }

            if (openSession) {
              // Rama de traslado de `transferSession` (F1/F3): la sesión se
              // mueve; la mesa anterior queda en limpieza salvo que otra
              // cuenta abierta haya aterrizado en ella.
              // Guard condicional (F1 de `transferSession`): un «Cambiar de
              // mesa» concurrente no toma el lock de la orden; si la sesión
              // ya se movió o cerró, nada se escribe a ciegas.
              const moved = await tx.table_sessions.updateMany({
                where: {
                  id: openSession.id,
                  store_id: storeId,
                  table_id: openSession.table_id,
                  closed_at: null,
                },
                data: { table_id: target.id, updated_at: now },
              });
              if (moved.count !== 1) {
                throw new VendixHttpException(
                  ErrorCodes.SYS_CONFLICT_001,
                  'La mesa de la orden cambió mientras confirmabas; actualiza y vuelve a intentarlo',
                );
              }
              const stillOpenOnSource = await tx.table_sessions.findFirst({
                where: { table_id: openSession.table_id, store_id: storeId, closed_at: null },
                select: { id: true },
              });
              sourceFinalStatus = stillOpenOnSource ? 'occupied' : 'cleaning';
              const source = await tx.tables.update({
                where: { id: openSession.table_id },
                data: { status: sourceFinalStatus, updated_at: now },
                select: { id: true, name: true, zone: true },
              });
              sourceTable = source;
              mode = 'moved';
            } else {
              // Misma definición que la política: la única orden con pagos
              // que llega aquí es la cobrada por completo.
              const fullyPaid = isOrderFullyPaid(order);
              const session = await tx.table_sessions.create({
                data: {
                  store_id: storeId,
                  table_id: target.id,
                  order_id: order.id,
                  opened_by: userId,
                  guest_count: lastGuestCount,
                  // Orden ya pagada (p. ej. tienda en línea): la mesa nace
                  // «ocupada pagada», como la deja `markSessionPaid`.
                  ...(fullyPaid ? { paid_at: now } : {}),
                  updated_at: now,
                },
              });
              sessionId = session.id;
              created = {
                id: session.id,
                order_id: session.order_id,
                table_id: session.table_id,
                opened_at: session.opened_at,
                opened_by: session.opened_by,
                previous_table_status: target.status,
              };
              mode = 'opened';
            }

            await tx.kitchen_tickets.updateMany({
              where: { order_id: order.id, store_id: storeId },
              data: { table_id: target.id },
            });
            const tickets = await tx.kitchen_tickets.findMany({
              where: { order_id: order.id, store_id: storeId },
              select: { id: true },
            });
            ticketIds = tickets.map((t) => t.id);
          }

          const orderChanged =
            order.delivery_type !== 'dine_in' ||
            order.shipping_method_id != null ||
            order.shipping_rate_id != null ||
            plan.remove_shipping ||
            (plan.clear_shipping_address && order.shipping_address_id != null);

          if (orderChanged) {
            await tx.orders.update({
              where: { id: order.id },
              data: {
                delivery_type: 'dine_in',
                shipping_method_id: null,
                shipping_rate_id: null,
                ...(plan.remove_shipping
                  ? {
                      shipping_cost: 0,
                      ...EMPTY_SHIPPING_TAX,
                      shipping_tax_is_inclusive: null,
                      grand_total: plan.new_grand_total,
                      ...(plan.new_remaining_balance != null
                        ? { remaining_balance: plan.new_remaining_balance }
                        : {}),
                    }
                  : {}),
                ...(plan.clear_shipping_address
                  ? {
                      shipping_address_id: null,
                      shipping_address_snapshot: Prisma.DbNull,
                    }
                  : {}),
                updated_at: now,
              },
            });
          }

          if (orderChanged || mode !== 'unchanged') {
            const changes: OrderFieldChange[] = [];
            if (order.delivery_type !== 'dine_in') {
              changes.push({
                field: 'delivery_type',
                from: order.delivery_type,
                to: 'dine_in',
              });
            }
            if (mode !== 'unchanged') {
              changes.push({
                field: 'table_id',
                from: openSession?.table_id ?? null,
                to: target.id,
                from_label: openSession?.table_name ?? null,
                to_label: target.name,
              });
            }
            if (order.shipping_method_id != null) {
              changes.push({
                field: 'shipping_method_id',
                from: order.shipping_method_id,
                to: null,
                from_label: order.shipping_method_name ?? null,
                to_label: null,
              });
            }
            if (order.shipping_rate_id != null) {
              changes.push({
                field: 'shipping_rate_id',
                from: order.shipping_rate_id,
                to: null,
              });
            }
            if (plan.remove_shipping) {
              const moneyOrNull = (v: unknown): number | null =>
                v == null ? null : Number(v);
              changes.push(
                { field: 'shipping_cost', from: plan.shipping_cost, to: 0 },
                {
                  field: 'grand_total',
                  from: plan.current_grand_total,
                  to: plan.new_grand_total,
                },
                {
                  field: 'shipping_tax_amount',
                  from: moneyOrNull(order.shipping_tax_amount),
                  to: EMPTY_SHIPPING_TAX.shipping_tax_amount,
                },
                {
                  field: 'shipping_tax_type',
                  from: order.shipping_tax_type ?? null,
                  to: EMPTY_SHIPPING_TAX.shipping_tax_type,
                },
                {
                  field: 'shipping_tax_is_inclusive',
                  from: order.shipping_tax_is_inclusive ?? null,
                  to: null,
                },
              );
              if (plan.new_remaining_balance != null) {
                changes.push({
                  field: 'remaining_balance',
                  from: moneyOrNull(order.remaining_balance),
                  to: plan.new_remaining_balance,
                });
              }
            }
            if (plan.clear_shipping_address && order.shipping_address_id != null) {
              changes.push({
                field: 'shipping_address_id',
                from: order.shipping_address_id,
                to: null,
              });
            }
            await this.orderHistory.record(tx, {
              orderId: order.id,
              storeId,
              organizationId,
              type: 'order_updated',
              payload: {
                origin: 'table_assignment',
                mode,
                table_session_id: sessionId,
                changes: changes as unknown as Prisma.InputJsonArray,
              },
            });
          }

          return {
            mode,
            sessionId,
            created,
            sourceTable,
            sourceFinalStatus,
            targetTable: { id: target.id, name: target.name, zone: target.zone },
            ticketIds,
            plan,
            orderChanged,
          };
        },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ALREADY_OPEN);
        }
        if (error.code === 'P2034') {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Conflicto de escritura al asignar la mesa; vuelve a intentarlo',
          );
        }
      }
      throw error;
    }

    // Post-commit only: un rollback nunca llega al plano, a cocina ni a listas.
    if (outcome.mode === 'opened' && outcome.created) {
      this.emitSessionOpened(storeId, outcome.created);
    }
    if (outcome.mode === 'moved' && outcome.sourceTable) {
      this.emitSessionMoved(storeId, {
        mode: 'transfer',
        sourceTableId: outcome.sourceTable.id,
        targetTableId: outcome.targetTable.id,
        sourceSessionId: outcome.sessionId,
        targetSessionId: null,
        sourceOrderId: scopedOrder.id,
        targetOrderId: null,
      });
      this.emitTransferTableStatus(
        storeId,
        outcome.sourceTable,
        outcome.sourceFinalStatus ?? 'cleaning',
      );
    }
    if (outcome.mode !== 'unchanged') {
      this.emitTransferTableStatus(storeId, outcome.targetTable, 'occupied');
      for (const ticketId of outcome.ticketIds) {
        await this.kitchenFireService
          .emitTicketUpdatedEvent(ticketId)
          .catch((err: unknown) =>
            this.logger.warn(
              `ticket.updated tras asignar mesa falló (ticket ${ticketId}): ${(err as Error)?.message}`,
            ),
          );
      }
    }
    if (outcome.orderChanged) {
      // Mismo evento que `OrdersService.assignShipping`: lo consumen la lista
      // de órdenes, el detalle y el seguimiento del comprador.
      this.eventEmitter.emit('order.shipping_assigned', {
        store_id: storeId,
        order_id: scopedOrder.id,
        shipping_method_id: null,
        delivery_type: 'dine_in',
      });
    }
    if (outcome.mode === 'opened') {
      // QUI-1458: la venta guardada pasó a ser cuenta de mesa. Desde aquí el
      // cobro solo mira lo que quedó anotado, así que se avisa lo que ya traía.
      requestAutoDelivery(this.eventEmitter, {
        store_id: storeId,
        order_id: scopedOrder.id,
        trigger: 'added',
        all_lines: true,
      });
    }

    this.logger.log(
      `Order assigned to table: order=${scopedOrder.id} table=${outcome.targetTable.id} mode=${outcome.mode} shipping_removed=${outcome.plan.remove_shipping} user=${userId}`,
    );

    return {
      mode: outcome.mode,
      order_id: scopedOrder.id,
      table_session: await this.findOne(outcome.sessionId),
      plan: outcome.plan,
    };
  }

  /**
   * Quitar el envío baja el total de la orden: exige `store:orders:update`,
   * igual que `PATCH /orders/:id/shipping`. Permisos del contexto (nombres
   * activos, `RequestContextInterceptor`); sin contexto ⇒ no (fail-closed).
   */
  private canEditOrderShipping(): boolean {
    const ctx = RequestContextService.getContext();
    if (!ctx) return false;
    if (ctx.is_super_admin === true || (ctx.roles ?? []).includes('super_admin')) {
      return true;
    }
    return (ctx.permissions ?? []).includes('store:orders:update');
  }

  /** Lectura única (preview y escritura bajo lock) de lo que decide la política. */
  private async loadOrderTableAssignmentSnapshot(
    client: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ) {
    const order = await client.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        id: true,
        state: true,
        service_session_id: true,
        delivery_type: true,
        subtotal_amount: true,
        tax_amount: true,
        discount_amount: true,
        shipping_cost: true,
        tip_amount: true,
        grand_total: true,
        total_paid: true,
        remaining_balance: true,
        payment_form: true,
        active_financial_split_id: true,
        shipping_method_id: true,
        shipping_rate_id: true,
        shipping_address_id: true,
        shipping_tax_amount: true,
        shipping_tax_type: true,
        shipping_tax_is_inclusive: true,
        dispatch_pool_at: true,
        claimed_by_carrier_user_id: true,
        shipping_method: { select: { name: true } },
      },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);

    const [
      payments,
      dispatchNotes,
      paymentLinks,
      invoiceLocked,
      invoiceDraft,
      openReceivable,
      sessions,
    ] = await Promise.all([
      client.payments.findMany({
        where: { order_id: order.id },
        select: { state: true },
      }),
      client.dispatch_notes.findMany({
        where: { order_id: order.id, store_id: storeId },
        select: { status: true },
      }),
      client.payment_links.findMany({
        where: { order_id: order.id, store_id: storeId },
        select: { status: true },
      }),
      isOrderInvoiceLocked(
        client as unknown as Pick<StorePrismaService, 'invoices'>,
        order.id,
      ),
      // Borrador de factura: ya tiene consecutivo y copia el envío; quitarlo
      // lo dejaría desfasado (mismo set de tipos que `isOrderInvoiceLocked`).
      client.invoices.findFirst({
        where: {
          order_id: order.id,
          invoice_type: {
            in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
          },
          status: 'draft',
          financial_account_id: null,
        },
        select: { id: true },
      }),
      // Cartera abierta (mismo filtro que el cambio de titular en órdenes).
      client.accounts_receivable.findFirst({
        where: {
          store_id: storeId,
          source_type: { in: ['credit_sale', 'order'] },
          source_id: order.id,
          balance: { gt: 0 },
          status: { notIn: ['paid', 'cancelled', 'written_off'] },
        },
        select: { id: true },
      }),
      client.table_sessions.findMany({
        where: { order_id: order.id, store_id: storeId },
        orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          table_id: true,
          closed_at: true,
          guest_count: true,
          table: { select: { name: true } },
        },
      }),
    ]);

    const plan = planOrderTableAssignment(
      {
        ...order,
        payments,
        dispatch_notes: dispatchNotes,
        payment_links: paymentLinks,
        invoice_locked: invoiceLocked,
        invoice_draft: invoiceDraft != null,
        open_receivable: openReceivable != null,
      },
      { can_remove_shipping: this.canEditOrderShipping() },
    );
    const open = sessions.find((s) => s.closed_at == null) ?? null;
    return {
      order: { ...order, shipping_method_name: order.shipping_method?.name ?? null },
      plan,
      openSession: open
        ? { id: open.id, table_id: open.table_id, table_name: open.table?.name ?? null }
        : null,
      lastGuestCount: sessions[0]?.guest_count ?? null,
    };
  }

  // ------------------------------------------------------- transfer / swap
  /**
   * "Cambiar de mesa" — move the open check of `sourceTableId` to
   * `targetTableId` (Restaurant Suite — cambio de mesa, swap).
   *
   * Two modes, decided by the target occupancy:
   *   - `transfer` (target empty): the source session row is re-pointed to
   *     the target table; source flips to `cleaning` (same reset step as
   *     `closeSession` — ver F3 en el bloque de invariantes abajo), target
   *     to `occupied`.
   *   - `swap` (target occupied): both session rows exchange tables; both
   *     tables stay `occupied` with the opposite check.
   *
   * What travels with the session row (nothing else is touched):
   * `table_id` (with it `order_id`, `guest_count`, `paid_at`, `opened_*`);
   * `kitchen_tickets.table_id` is re-stamped by `order_id` so the KDS board
   * keeps pointing at the right physical table. What does NOT travel:
   * `public_token` (physical QR), `table_waiters` (table assignment),
   * `bookings.table_id` (physical-table reservation), `orders.state`, and
   * `order_items.inventory_consumed_at_fire` (anti-double-discount, Fase D).
   *
   * Swap atomicity vs the partial unique index
   * `table_sessions_one_open_per_table` (table_id WHERE closed_at IS NULL):
   * swapping the two `table_id` values cannot be done with plain sequential
   * updates (the second write would collide with the still-present first
   * row) NOR with a single-statement `UPDATE ... CASE` (Postgres checks a
   * non-deferrable unique index row-by-row, so one of the two rows always
   * conflicts mid-statement — and the index was created via
   * `CREATE UNIQUE INDEX`, which cannot be deferred). Instead the swap runs
   * three ordered writes inside ONE `$transaction`: (1) transiently stamp
   * `closed_at` on the source session to free its table slot, (2) move the
   * target session onto the freed table, (3) move the source session onto
   * its new table clearing `closed_at` back to NULL. Intermediate states
   * are invisible outside the transaction; the committed state is exactly
   * the swap. No schema or migration change required.
   *
   * SSE (`session_moved` + `table_status_changed` per table) is emitted
   * post-commit only — a rollback must never leave a phantom move.
   *
   * Invariantes que sostienen la rama de TRASLADO (no borrar sin leer):
   *  - F1 · re-lectura in-tx de la sesión ORIGEN. `sourceSession` se lee
   *    fuera de la transacción; entre esa lectura y el write la cuenta pudo
   *    cerrarse o moverse (swap concurrente). Sin re-leer, el traslado
   *    (a) re-apunta una sesión CERRADA al destino y lo marca `occupied` sin
   *    cuenta abierta, y (b) libera una mesa origen que ya recibió OTRA
   *    cuenta abierta — el mismo invariante que `TablesService.update`
   *    (`tables.service.ts`, guard de `available`/`reserved`) protege.
   *  - F2 · los dos guards (`raced` y la re-lectura) son check-then-act SIN
   *    lock: el índice único parcial sigue siendo la última defensa y su
   *    `P2002` se mapea explícitamente a `TABLE_SESSION_ALREADY_OPEN` en el
   *    catch de la transacción, igual que hace `openSession` con su `create`.
   *    El filtro global NO traduce errores de Prisma.
   *  - F3 · la mesa origen queda en `cleaning`, NO en `available`. Es el
   *    mismo estado que deja `closeSession` y el que exige el ciclo
   *    documentado en `payments.service.ts` («session closed → cleaning →
   *    staff marca lista → available»). Saltarse `cleaning` permitiría
   *    sentar un grupo nuevo en una mesa sin resetear.
   */
  async transferSession(
    sourceTableId: number,
    targetTableId: number,
  ): Promise<TransferTableSessionsResult> {
    const { storeId } = this.requireContext();

    if (sourceTableId === targetTableId) {
      throw new VendixHttpException(
        ErrorCodes.SYS_INVALID_FIELD_VALUE_001,
        'La mesa de origen y la de destino deben ser distintas',
      );
    }

    // Store-scoped reads: a table from another store surfaces as
    // TABLE_NOT_FOUND before any write.
    const [sourceTable, targetTable] = await Promise.all([
      this.tablesService.getById(sourceTableId),
      this.tablesService.getById(targetTableId),
    ]);

    const sourceSession =
      await this.tablesService.getActiveSession(sourceTableId);
    if (!sourceSession) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }

    if (targetTable.status === 'reserved') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'La mesa de destino está reservada; elige otra mesa',
      );
    }

    const targetSession =
      await this.tablesService.getActiveSession(targetTableId);
    const mode: TransferMode = targetSession ? 'swap' : 'transfer';
    const now = new Date();

    /**
     * Estado final de la mesa ORIGEN. Se resuelve DENTRO de la transacción
     * (la rama de traslado puede degradarlo a `occupied` si detecta otra
     * cuenta encima de la mesa origen) y se lee POST-COMMIT para el push
     * SSE, de modo que el plano de mesas nunca anuncie un estado que la
     * base de datos no tiene.
     */
    let sourceFinalStatus: 'occupied' | 'cleaning' =
      mode === 'swap' ? 'occupied' : 'cleaning';

    try {
      await this.prisma.$transaction(async (tx) => {
        if (mode === 'transfer') {
          // TOCTOU guard de la rama de TRASLADO — simétrico al del swap.
          // `sourceSession` viene de una lectura FUERA de la transacción:
          // entre esa lectura y este punto la cuenta pudo cerrarse (pago /
          // cierre por otro mesero) o MOVERSE de mesa (swap concurrente).
          // Sin esta re-lectura los writes de abajo van a ciegas y rompen
          // el invariante "una mesa con cuenta abierta no se libera".
          const freshSource = await tx.table_sessions.findFirst({
            where: { id: sourceSession.id },
          });
          if (
            !freshSource ||
            freshSource.closed_at ||
            freshSource.table_id !== sourceTableId
          ) {
            throw new VendixHttpException(
              ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
              'Las cuentas cambiaron durante el traslado; reintenta la operación',
            );
          }

          // Race guard: someone may have opened the target between the
          // pre-check and this transaction. Failing here (409) is cheaper
          // than surfacing a raw P2002 from the partial unique index.
          // Sigue siendo check-then-act (findFirst no toma lock): el P2002
          // residual lo mapea el catch que envuelve esta transacción.
          const raced = await tx.table_sessions.findFirst({
            where: { table_id: targetTableId, closed_at: null },
          });
          if (raced) {
            throw new VendixHttpException(
              ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
            );
          }
          await tx.table_sessions.update({
            where: { id: sourceSession.id },
            data: { table_id: targetTableId, updated_at: now },
          });
          await tx.kitchen_tickets.updateMany({
            where: { order_id: sourceSession.order_id, store_id: storeId },
            data: { table_id: targetTableId },
          });
          // La sesión trasladada ya NO apunta a la mesa origen, así que
          // cualquier fila abierta que quede sobre ella es AJENA (aterrizó
          // por un swap concurrente). Liberarla la huérfanaría, así que en
          // ese caso la mesa origen se queda `occupied`.
          const stillOpenOnSource = await tx.table_sessions.findFirst({
            where: { table_id: sourceTableId, closed_at: null },
          });
          sourceFinalStatus = stillOpenOnSource ? 'occupied' : 'cleaning';
          await tx.tables.update({
            where: { id: sourceTableId },
            data: { status: sourceFinalStatus, updated_at: now },
          });
          await tx.tables.update({
            where: { id: targetTableId },
            data: { status: 'occupied', updated_at: now },
          });
          return;
        }

        // Swap: re-validate inside the tx (TOCTOU guard — the waiter may have
        // closed or moved either check after the pre-checks above).
        const [freshSource, freshTarget] = await Promise.all([
          tx.table_sessions.findFirst({ where: { id: sourceSession.id } }),
          tx.table_sessions.findFirst({ where: { id: targetSession!.id } }),
        ]);
        if (
          !freshSource ||
          freshSource.closed_at ||
          freshSource.table_id !== sourceTableId ||
          !freshTarget ||
          freshTarget.closed_at ||
          freshTarget.table_id !== targetTableId
        ) {
          throw new VendixHttpException(
            ErrorCodes.TABLE_SESSION_ALREADY_OPEN,
            'Las cuentas cambiaron durante el traslado; reintenta la operación',
          );
        }
        // Ordered 3-step swap (see docblock): free the source slot, move the
        // target session onto it, then move the source session and reopen it.
        await tx.table_sessions.update({
          where: { id: sourceSession.id },
          data: { closed_at: now, updated_at: now },
        });
        await tx.table_sessions.update({
          where: { id: targetSession!.id },
          data: { table_id: sourceTableId, updated_at: now },
        });
        await tx.table_sessions.update({
          where: { id: sourceSession.id },
          data: { table_id: targetTableId, closed_at: null, updated_at: now },
        });
        await tx.kitchen_tickets.updateMany({
          where: { order_id: sourceSession.order_id, store_id: storeId },
          data: { table_id: targetTableId },
        });
        await tx.kitchen_tickets.updateMany({
          where: { order_id: targetSession!.order_id, store_id: storeId },
          data: { table_id: sourceTableId },
        });
        await tx.tables.update({
          where: { id: sourceTableId },
          data: { status: 'occupied', updated_at: now },
        });
        await tx.tables.update({
          where: { id: targetTableId },
          data: { status: 'occupied', updated_at: now },
        });
      });
    } catch (error) {
      // El índice único parcial `table_sessions_one_open_per_table`
      // (`table_id WHERE closed_at IS NULL`, migración
      // 20260829094000_table_sessions_one_open_per_table) es la ÚLTIMA
      // defensa detrás de los guards check-then-act de arriba: dos traslados
      // concurrentes al mismo destino pueden ver `raced === null` y el
      // perdedor viola el único. Sin este catch salía un P2002 crudo → 500,
      // porque el filtro global NO traduce errores de Prisma
      // (`common/filters/http-exception.filter.ts`). Mismo mapeo que ya usa
      // `openSession` alrededor de su `create`.
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.TABLE_SESSION_ALREADY_OPEN);
        }
        // P2034 — Prisma envuelve acá el write-conflict / deadlock de
        // Postgres (`40P01`, `40001`). Es reintentable por el cliente, así
        // que se expone como 409 y no como 500.
        if (error.code === 'P2034') {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Conflicto de escritura al cambiar de mesa; reintenta la operación',
          );
        }
      }
      throw error;
    }

    // Post-commit: notify the staff floor-map. Best-effort — SSE failures
    // must never break the (already committed) move.
    this.emitSessionMoved(storeId, {
      mode,
      sourceTableId,
      targetTableId,
      sourceSessionId: sourceSession.id,
      targetSessionId: targetSession ? targetSession.id : null,
      sourceOrderId: sourceSession.order_id,
      targetOrderId: targetSession ? targetSession.order_id : null,
    });
    this.emitTransferTableStatus(storeId, sourceTable, sourceFinalStatus);
    this.emitTransferTableStatus(storeId, targetTable, 'occupied');

    this.logger.log(
      `Table session ${mode}: session=${sourceSession.id} ${sourceTableId}->${targetTableId}` +
        (targetSession ? ` swap with session=${targetSession.id}` : ''),
    );

    const sourceView = await this.findOne(sourceSession.id);
    const targetView =
      mode === 'swap' ? await this.findOne(targetSession!.id) : null;
    return { mode, source_session: sourceView, target_session: targetView };
  }

  /**
   * Post-commit `session_moved` push on the per-store subject. Consumed by
   * the staff floor-map stream (whitelisted in `TableSessionsController`)
   * so the room map reflects the new location without polling.
   */
  private emitSessionMoved(
    storeId: number,
    payload: {
      mode: TransferMode;
      sourceTableId: number;
      targetTableId: number;
      sourceSessionId: number;
      targetSessionId: number | null;
      sourceOrderId: number;
      targetOrderId: number | null;
    },
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'session_moved',
        title: 'Cuenta trasladada',
        body:
          payload.mode === 'swap'
            ? 'Dos mesas intercambiaron sus cuentas'
            : 'La cuenta se trasladó a otra mesa',
        data: {
          mode: payload.mode,
          source_table_id: payload.sourceTableId,
          target_table_id: payload.targetTableId,
          source_session_id: payload.sourceSessionId,
          target_session_id: payload.targetSessionId,
          source_order_id: payload.sourceOrderId,
          target_order_id: payload.targetOrderId,
        },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push session_moved for session ${payload.sourceSessionId}: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * Post-commit `table_status_changed` push for one table involved in a
   * transfer/swap. Same event shape `TablesService.emitTableEvent` sends,
   * so the floor-map refresh path is shared.
   */
  private emitTransferTableStatus(
    storeId: number,
    table: { id: number; name?: string; zone?: string | null },
    status: string,
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'table_status_changed',
        title: 'Mesa actualizada',
        body: 'El plano de mesas ha sido actualizado',
        data: {
          table_id: table.id,
          status,
          ...(table.name !== undefined ? { name: table.name } : {}),
          ...(table.zone !== undefined ? { zone: table.zone } : {}),
        },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push table_status_changed for table ${table.id}: ${
          (err as Error).message
        }`,
      );
    }
  }

  // --------------------------------------------------------------- mark paid
  /**
   * Canonical payment projection for an order's CURRENT (open) table session.
   * An order may retain closed sessions after a table transfer; those must
   * never receive the payment. With an external transaction, the caller owns
   * the commit and must invoke `emitAfterCommit` only after it succeeds.
   */
  async projectOrderPaymentToTableSession(
    orderId: number,
    /** `null`: la saldó un abono de Cuentas por cobrar, que no está en `payments`. */
    paymentId: number | null,
    tx?: Prisma.TransactionClient,
  ): Promise<{ sessionId: number; alreadyPaid: boolean; emitAfterCommit: () => void } | null> {
    const { storeId } = this.requireStoreContext();
    const run = async (client: Prisma.TransactionClient) => {
      const openSession = await client.table_sessions.findFirst({
        where: { order_id: orderId, store_id: storeId, closed_at: null },
        orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
        select: { id: true, paid_at: true },
      });
      if (!openSession) {
        const closedSession = await client.table_sessions.findFirst({
          where: { order_id: orderId, store_id: storeId },
          select: { id: true },
        });
        if (closedSession) {
          // The table was already closed and THIS payment is the one that
          // settles the order: there is nothing left to mark paid, and
          // failing here would block the order promotion (B01).
          if (paymentId == null || (await this.paymentSettlesOrder(client, orderId, paymentId))) {
            this.logger.warn(
              `[projectOrderPaymentToTableSession] order ${orderId} payment ${paymentId} settles the order but its table session is already closed; skipping projection`,
            );
            return null;
          }
          throw new VendixHttpException(
            ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001,
          );
        }
        return null;
      }

      const marked = await this.markSessionPaid(openSession.id, paymentId, client);
      const cancelledPending = await this.cancelDinerPendingPayments(client, orderId, storeId);
      let emitted = false;
      return {
        sessionId: openSession.id,
        alreadyPaid: !marked.newlyPaid,
        emitAfterCommit: () => {
          // Con pagos anulados también se avisa: el celular del comensal los espera.
          if ((marked.newlyPaid || cancelledPending > 0) && !emitted) {
            emitted = true;
            this.emitSessionPaid(storeId, openSession.id, orderId, paymentId ?? undefined);
          }
        },
      };
    };

    const projection = tx ? await run(tx) : await this.prisma.$transaction(run);
    if (!tx) projection?.emitAfterCommit();
    return projection;
  }

  /**
   * QUI-1351 — la cuenta quedó saldada: los pagos que el comensal pidió desde su
   * celular y nadie confirmó ya no se van a recibir. Se anulan con el cobro, para
   * que ni él ni caja los sigan esperando. No mueven saldo, caja ni asientos: un
   * pago pendiente nunca los tuvo. Los pagos en línea los cierra su pasarela.
   * La transferencia que espera al banco no se anula (QUI-1488): el dinero puede
   * llegar, y en Pagos se verifica o se rechaza.
   */
  private async cancelDinerPendingPayments(
    client: Prisma.TransactionClient,
    orderId: number,
    storeId: number,
  ): Promise<number> {
    const pending = (
      await client.payments.findMany({
        where: {
          order_id: orderId,
          state: 'pending',
          financial_account_id: null,
        },
        select: {
          id: true, state: true, amount: true, gateway_response: true, receipt_uploaded_at: true,
          store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
        },
      })
    ).filter((payment) => {
      if (isAwaitingBank(payment)) return false;
      // QUI-1519: también los avisos, con cualquier método.
      if (isReportedPayment(payment)) return true;
      const type = payment.store_payment_method?.system_payment_method?.type;
      return (
        !!type &&
        STAFF_CONFIRMED_METHODS.has(type) &&
        (payment.gateway_response as { table_session_id?: number } | null)?.table_session_id != null
      );
    });
    if (!pending.length) return 0;

    const order = await client.orders.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        store_id: true,
        grand_total: true,
        tip_amount: true,
        payment_form: true,
        total_paid: true,
        remaining_balance: true,
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        stores: { select: { organization_id: true } },
      },
    });
    const settled = await client.payments.findMany({
      where: {
        order_id: orderId,
        state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
      },
      select: {
        id: true, state: true, amount: true, withheld_amount: true, paid_at: true, gateway_response: true,
      },
    });
    if (!order || tableOrderBalanceDue(await withCreditReceivable(client, order), settled) > 0.01) {
      return 0;
    }

    let cancelled = 0;
    for (const payment of pending) {
      const { count } = await client.payments.updateMany({
        where: { id: payment.id, state: 'pending' },
        data: {
          state: 'cancelled',
          updated_at: new Date(),
          gateway_response: {
            ...(payment.gateway_response as Prisma.JsonObject),
            cancelled_at: new Date().toISOString(),
            cancellation_reason: 'La cuenta de la mesa se cobró de otra forma',
          },
        },
      });
      if (count !== 1) continue;
      cancelled += 1;
      await this.orderHistory.record(client, {
        orderId,
        storeId,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_cancelled',
        paymentId: payment.id,
        amount: Number(payment.amount),
      });
    }
    return cancelled;
  }

  /** True when `paymentId` is received and nothing is owed: what was given back no longer pays. */
  private async paymentSettlesOrder(
    client: Prisma.TransactionClient,
    orderId: number,
    paymentId: number,
  ): Promise<boolean> {
    const [order, received] = await Promise.all([
      client.orders.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          store_id: true,
          grand_total: true,
          tip_amount: true,
          payment_form: true,
          total_paid: true,
          remaining_balance: true,
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      }),
      client.payments.findMany({
        where: { order_id: orderId, state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] } },
        select: {
          id: true,
          state: true,
          amount: true,
          withheld_amount: true,
          paid_at: true,
          gateway_response: true,
        },
      }),
    ]);
    const settles = received?.some(
      (p) => p.id === paymentId && (p.state === 'succeeded' || p.state === 'captured'),
    );
    if (!order || !settles) return false;
    // QUI-1360 — the abonos from Cuentas por cobrar are not in `payments`.
    if (order.payment_form === '2') {
      return creditOrderBalanceDue(await withCreditReceivable(client, order), received) <= 0.01;
    }
    return isSettledInFull({ ...order, payments: received });
  }

  /**
   * carril D / lina — D1 / QUI: marca la sesión de mesa como pagada.
   *
   * La mesa SIGUE `occupied` y la sesión SIGUE ABIERTA; este flag es la
   * fuente de verdad del estado "ocupada pagada" que el frontend de mesa
   * y el floor-map usan para colorear la fila sin necesidad de JOIN contra
   * `payments`.
   *
   * Comportamiento:
   *  - Idempotente y seguro ante dos proyectores concurrentes: el claim
   *    condicional `paid_at IS NULL` deja un solo ganador. Sólo él emite SSE;
   *    el segundo conserva el timestamp original sin nuevo evento.
   *  - Acepta `tx` opcional para ejecutarse dentro de la transacción del
   *    pago POS; sin tx abre una propia.
   *
   * El SSE `session_paid` NO se emite desde aquí: vive en
   * `PaymentsService.processPosPayment` post-commit, junto al `order.paid`
   * que keilis está esperando.
   */
  async markSessionPaid(
    sessionId: number,
    paymentId: number | null,
    tx?: any,
  ): Promise<{ id: number; paid_at: Date | null; order_id: number; newlyPaid: boolean }> {
    const run = async (client: any) => {
      const { storeId } = this.requireStoreContext();
      const claimed = await client.table_sessions.updateMany({
        where: { id: sessionId, store_id: storeId, paid_at: null },
        data: { paid_at: new Date(), updated_at: new Date() },
      });
      const current = await client.table_sessions.findUnique({
        where: { id: sessionId, store_id: storeId },
        select: { id: true, paid_at: true, order_id: true },
      });
      if (!current) {
        throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
      }
      if (claimed.count === 1) {
        this.logger.log(
          `Table session marked paid: session=${sessionId} order=${current.order_id} payment=${paymentId ?? 'n/a'}`,
        );
      }
      return { ...current, newlyPaid: claimed.count === 1 };
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /**
   * QUI-1362 — the payment of an order was voided: its OPEN table session is no
   * longer paid, so the mark is removed and the next charge can set it again.
   * Runs inside the void's transaction. Returns the session it changed, or null.
   */
  async clearSessionPaidMark(
    orderId: number,
    storeId: number,
    tx: Prisma.TransactionClient,
  ): Promise<number | null> {
    const session = await tx.table_sessions.findFirst({
      where: {
        order_id: orderId,
        store_id: storeId,
        closed_at: null,
        paid_at: { not: null },
      },
      select: { id: true },
    });
    if (!session) return null;
    await tx.table_sessions.updateMany({
      where: { id: session.id, store_id: storeId, closed_at: null },
      data: { paid_at: null, updated_at: new Date() },
    });
    return session.id;
  }

  /**
   * Counterpart of `emitSessionPaid`: the floor map stops showing «Pagada».
   * Staff only, after the commit, best-effort.
   */
  emitSessionPaymentVoided(
    storeId: number,
    sessionId: number,
    orderId: number,
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'session_payment_voided',
        title: 'Cobro anulado',
        body: 'La cuenta de la mesa volvió a quedar por cobrar',
        data: { table_session_id: sessionId, order_id: orderId },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push session_payment_voided for session ${sessionId}: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * Push the canonical `session_closed` SSE event on the per-store subject.
   * Consumed by both the staff dashboard stream (whitelisted in
   * `TableSessionsController`) and the comensal stream (whitelisted in
   * `EcommerceTablesController.DINER_LIFECYCLE_EVENTS`); each stream filters
   * by `data.table_session_id`. Best-effort — SSE failures must never break
   * the (already committed) close.
   *
   * Reused by the POS close-out path (`PaymentsService.processPosPayment`),
   * which closes the session directly inside its payment transaction and thus
   * cannot rely on `closeSession`'s own emit.
   */
  emitSessionClosed(
    storeId: number,
    sessionId: number,
    tableId?: number,
    orderId?: number,
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'session_closed',
        title: 'Mesa cerrada',
        body: 'La cuenta de la mesa fue cerrada',
        data: {
          table_session_id: sessionId,
          // carril D / lina — keilis pidió `data.order_id` en el payload de
          // mesa para refrescar el detalle de orden sin un GET adicional.
          // Optional para tolerar callers legacy que aún no lo propagan.
          ...(orderId != null ? { order_id: orderId } : {}),
          ...(tableId != null ? { table_id: tableId } : {}),
        },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push session_closed for session ${sessionId}: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * Push the canonical `session_paid` SSE event on the per-store subject.
   * Mirror of `emitSessionClosed` — emitted by the POS close-out path when
   * a payment succeeds against an open table session. The mesa stays
   * `occupied`; this is the lightweight signal the staff dashboard and
   * comensal stream use to flip the row to "Pagada" without re-reading the
   * session from the DB.
   *
   * Best-effort — SSE failures must never break the (already committed)
   * payment. Consumers filter by `data.table_session_id` (whitelisted in
   * `TableSessionsController.STAFF_EVENT_WHITELIST`).
   */
  emitSessionPaid(
    storeId: number,
    sessionId: number,
    orderId: number,
    paymentId?: number,
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'session_paid',
        title: 'Mesa pagada',
        body: 'La cuenta de la mesa fue pagada',
        data: {
          table_session_id: sessionId,
          order_id: orderId,
          ...(paymentId != null ? { payment_id: paymentId } : {}),
        },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push session_paid for session ${sessionId}: ${
          (err as Error).message
        }`,
      );
    }
  }

  /**
   * Push the canonical `session_opened` SSE event on the per-store subject.
   * Mirror of `emitSessionClosed` — emitted by `createOpenSession` so POS
   * open, QR `open_tab`, and `confirmStaff` (require_staff path) all flow
   * through a single emit point. Consumed by:
   *
   *   - Comensal SSE stream (`EcommerceTablesController.matchesDiner`),
   *     filtered by `data.table_id === binding.table_id` so a diner who
   *     scanned the QR BEFORE the session opened (menu_only /
   *     mark_occupied / require_staff) gets the live transition and
   *     can reconnect with a fully-resolved binding.
   *   - Staff floor-map stream (`TableSessionsController.STAFF_EVENT_WHITELIST`
   *     + `AdminTablesSseService`), so the room map refreshes the moment
   *     the tab opens.
   *
   * Best-effort — SSE failures must never break the (already committed)
   * open. Payload mirrors the staff + comensal consumers' needs.
   */
  emitSessionOpened(
    storeId: number,
    session: {
      id: number;
      order_id: number;
      table_id: number;
      opened_at: Date;
      opened_by: number | null;
    },
  ): void {
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'session_opened',
        title: 'Mesa abierta',
        body: `Se abrió la cuenta de la mesa`,
        data: {
          table_id: session.table_id,
          session_id: session.id,
          order_id: session.order_id,
          opened_at:
            session.opened_at instanceof Date
              ? session.opened_at.toISOString()
              : new Date(session.opened_at).toISOString(),
          opened_by: session.opened_by,
        },
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push session_opened for session ${session.id}: ${
          (err as Error).message
        }`,
      );
    }
  }

  // ------------------------------------------------------ active sessions
  /**
   * Snapshot-friendly list of every OPEN (`closed_at IS NULL`)
   * table_session for the current store, resolved against the scoped
   * Prisma client. Used by the SSE staff stream to send a hydrated
   * initial payload so a freshly connected client doesn't render a
   * blank room map.
   *
   * Shape is intentionally compact (no `order_items` lines, no per-dish
   * KDS state) — the staff dashboard only needs the headline fields
   * to know which tables are currently occupied and by whom.
   * Per-session detail is fetched on demand via `findOne(id)`.
   */
  async listActiveSessions(): Promise<
    Array<{
      id: number;
      store_id: number;
      table_id: number;
      order_id: number;
      opened_at: Date;
      paid_at: Date | null;
      guest_count: number | null;
      table: {
        id: number;
        name: string;
        zone: string | null;
        status: string;
      } | null;
      order: {
        id: number;
        state: string;
        grand_total: Prisma.Decimal | number;
        customer: {
          id: number;
          first_name: string;
          last_name: string;
        } | null;
      };
    }>
  > {
    const { storeId } = this.requireStoreContext();
    return this.prisma.table_sessions.findMany({
      where: { store_id: storeId, closed_at: null },
      orderBy: { opened_at: 'asc' },
      select: {
        id: true,
        store_id: true,
        table_id: true,
        order_id: true,
        opened_at: true,
        paid_at: true,
        guest_count: true,
        table: {
          select: {
            id: true,
            name: true,
            zone: true,
            status: true,
          },
        },
        order: {
          select: {
            id: true,
            state: true,
            grand_total: true,
            payment_form: true,
            payments: { select: { state: true } },
            users: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
              },
            },
          },
        },
      },
      // The Prisma `users` relation on `orders.customer_id` is renamed
      // below to match the public `customer` field (same pattern as
      // `findOne`).
    }).then((rows) =>
      rows.map((r) => ({
        id: r.id,
        store_id: r.store_id,
        table_id: r.table_id,
        order_id: r.order_id,
        opened_at: r.opened_at,
        // QUI-1362 — a charge voided before the mark was cleared on void left
        // `paid_at` behind: with money owed and no live payment it is not paid.
        paid_at:
          Number(r.order.grand_total ?? 0) > 0 &&
          r.order.payment_form !== '2' &&
          !hasSettledLinePayment(r.order.payments)
            ? null
            : r.paid_at,
        guest_count: r.guest_count,
        table: r.table
          ? {
              id: r.table.id,
              name: r.table.name,
              zone: r.table.zone,
              status: r.table.status,
            }
          : null,
        order: {
          id: r.order.id,
          state: r.order.state,
          grand_total: r.order.grand_total,
          customer: r.order.users
            ? {
                id: r.order.users.id,
                first_name: r.order.users.first_name,
                last_name: r.order.users.last_name,
              }
            : null,
        },
      })),
    );
  }

  // ---------------------------------------------------------------- read
  /**
   * QUI-1396 — lo mínimo de la sesión para validar una acción, sin armar la
   * cuenta (líneas, cocina, impuestos y fotos firmadas). Mismo alcance por
   * tienda y mismo 404 que `findOne`. Con `orderItemId` trae esa línea solo si
   * pertenece a la cuenta.
   */
  private async loadSessionRef(id: number, orderItemId?: number) {
    const session = await this.prisma.table_sessions.findFirst({
      where: { id },
      select: {
        id: true,
        order_id: true,
        closed_at: true,
        order: {
          select: {
            id: true,
            state: true,
            ...(orderItemId != null
              ? {
                  order_items: {
                    where: { id: orderItemId },
                    select: { id: true },
                  },
                }
              : {}),
          },
        },
      },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }
    return session;
  }

  /** `signImages: false` para quien no usa la foto de cada línea (la cuenta del comensal firma las suyas). */
  async findOne(
    id: number,
    { signImages = true, settings }: { signImages?: boolean; settings?: unknown } = {},
  ): Promise<TableSessionView> {
    const session = await this.prisma.table_sessions.findFirst({
      where: { id },
      include: {
        opener: {
          select: { id: true, first_name: true, last_name: true },
        },
        order: {
          select: {
            id: true,
            state: true,
            grand_total: true,
            subtotal_amount: true,
            tax_amount: true,
            discount_amount: true,
            tip_amount: true,
            // QUI-1333 r4 — promociones con dinero: el modal de cancelación
            // decide si ofrece la parcial con el mismo criterio que el backend
            // (`partial-cancel-discount.ts`). Las de $0 no se proyectan.
            order_promotions: {
              where: { discount_amount: { gt: 0 } },
              select: { discount_amount: true },
            },
            // QUI-1210 / QUI-1343: para saber si la cuenta está cobrada y cuánto falta. Los pagos no salen en la vista.
            store_id: true,
            payment_form: true,
            total_paid: true,
            remaining_balance: true,
            payments: {
              select: {
                id: true, state: true, amount: true, withheld_amount: true, paid_at: true, gateway_response: true,
                transaction_id: true, receipt_uploaded_at: true,
              },
            },
            refunds: COMPLETED_REFUNDS_NET_SELECT,
            // QUI-1440 — factura emitida y saldo condonado por una ruta, contados en esta misma lectura.
            _count: {
              select: {
                invoices: { where: LOCKING_INVOICE_WHERE },
                order_events: { where: ROUTE_WRITE_OFF_WHERE },
              },
            },
            // QUI-737 (B.4 / FB-21) — alias de la venta sin cliente formal.
            customer_alias: true,
            // QUI-1492 — la mesa muestra y quita el premio aplicado.
            coupon_id: true,
            // Customer of the draft order. orders.customer_id is Int?
            // nullable; the Prisma relation is `users`. We remap it to
            // `customer` below.
            users: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
                document_number: true,
              },
            },
            order_items: {
              orderBy: { id: 'asc' },
              select: {
                id: true,
                product_id: true,
                product_variant_id: true,
                product_name: true,
                quantity: true,
                unit_price: true,
                total_price: true,
                // C.12 — el serializador canonico lee el multiplicador de
                // la propia linea (peso + escala); sin proyectarlos la
                // cuenta QR-mesa hereda el multiplicador viejo (F-202).
                weight: true,
                price_unit_quantity: true,
                // F-151 — marcador ADR-08 (`null` = línea pre-ADR-08 con
                // `unit_price` ya bruto). Sin proyectarlo,
                // `resolveOrderLineFinals` no puede distinguir la línea vieja
                // de la nueva y re-aplica tasas sobre un bruto ya resuelto.
                tax_amount_item: true,
                // Promo en la cuenta abierta: descuento de BASE de la línea y
                // su impuesto post-descuento, para el total ya descontado.
                discount_amount: true,
                order_item_taxes: { select: { tax_amount: true } },
                inventory_consumed_at_fire: true,
                // CP-POLLO-ARABE-727 F.1 Round 4 (C.4) — insumos para derivar
                // `variant_label` con el mismo criterio de
                // `KitchenFireService.variantLabelFor`. SOLO la etiqueta:
                // ningun campo de precio/costo de la variante se proyecta aca
                // (ADR-10 — esta respuesta la puede leer el rol `cocina`).
                variant_attributes: true,
                variant_sku: true,
                product_variants: {
                  select: { name: true },
                },
                // QUI-1356 — foto de la línea, con la regla del detalle de la
                // orden: la de la variante vendida o la principal del producto.
                variant_image_url: true,
                products: {
                  select: {
                    product_images: {
                      where: { is_main: true },
                      take: 1,
                      select: { image_url: true },
                    },
                  },
                },
                // Snapshot of product_type (see addItems at L311).
                // Read-only projection: lets the table-session UI hide
                // the kitchen controls for non-dish items.
                item_type: true,
                // QUI-1458 — lo que va a producción no se entrega solo.
                fulfillment_destination: true,
                // C3 — nota libre por línea
                notes: true,
                // QUI-1277 — adiciones bajo su producto. Sin precio (ADR-10:
                // esta vista también la lee cocina); ya va en la línea.
                order_item_options: {
                  orderBy: { id: 'asc' },
                  // QUI-1333 — `scope`: una adición por línea no admite
                  // cancelar solo una parte de las unidades.
                  select: { option_id: true, group_name: true, option_name: true, scope: true, note: true },
                },
                // QUI-653 — el item se empaca y el cliente se lo lleva. El
                // derivado "pedido mixto" se calcula sobre estas lineas, no se
                // persiste, para que no pueda desincronizarse de ellas.
                is_takeaway: true,
                // QUI-652 — la entrega es un hecho de SERVICIO, independiente
                // del ticket de cocina. Siempre aplica; el estado de cocina
                // solo aplica a los platos preparados.
                delivered_at: true,
                delivered_by_user_id: true,
                // QUI-1304 — antigüedad de la línea para «Mis entregas».
                created_at: true,
                // carril D / lina — D2: soft cancel por línea. Estos campos
                // son la fuente de verdad del estado cancelado (no hay
                // columna `state` enum). Si NO se proyectan aquí, la guarda
                // de idempotencia en `cancelOrderItem` (`:894`) ve siempre
                // `undefined` y reescribe `cancelled_at` en cada intento,
                // pisando la fecha original de la primera cancelación.
                cancelled_at: true,
                cancellation_reason: true,
                cancellation_type: true,
                // KDS state per dish — same include shape as
                // orders.service.findOne (Gap 2). Ordered desc by id so
                // the most recent ticket-item leads the array.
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
                        // QUI-1304 — nombre de la estación para «Mis entregas».
                        kds: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        table: {
          select: {
            id: true,
            name: true,
            zone: true,
            status: true,
          },
        },
      },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }

    // Remap the Prisma `users` relation to `customer` so the consumer
    // reads a stable field name (orders' customer relation is `users`).
    // El pivote table_waiters sigue sirviendo para asignación, pero ya no
    // alimenta esta proyección. Una sesión QR puede no tener opener.
    const { order, opener, ...rest } = session;
    // Final con impuesto por línea (display-only): UN batch de asignaciones,
    // no N+1. Cocina NO recibe finales (ADR-10): `finalsByItemId` queda vacío
    // y su payload sale byte-por-byte como hoy.
    const finalsByItemId = new Map<
      number,
      {
        final_unit_price: number;
        final_total_price: number;
        discount_amount?: number;
        discounted_total_price?: number;
        total_before_discount?: number;
        promotion_label?: string;
      }
    >();
    const forStaff = !!order && !this.isKitchenRole();
    // QUI-1396 — lecturas independientes entre sí, en un solo viaje.
    const [ratesByProductId, promotionLabels, creditOrder, imageUrlByItemId, deliveredCancel, kitchenPaper, coupon] =
      await Promise.all([
        forStaff
          ? this.resolveLineRatesByProductId(order.order_items)
          : new Map<number, TypedTaxRate[]>(),
        forStaff ? this.loadPromotionLabels(order) : new Map<number, string>(),
        forStaff ? withCreditReceivable(this.prisma, order) : null,
        this.signLineImages(signImages ? (order?.order_items ?? []) : []),
        forStaff ? readDeliveredCancelGate(this.prisma, order) : null,
        // QUI-1507 — lo elegido que va en la comanda sin prepararse. Sin una línea
        // viva que no se cocine no hay nada que leer.
        forStaff &&
        order.order_items.some(
          (it) =>
            it.product_id != null &&
            !it.cancelled_at &&
            !it.kitchen_ticket_items?.some((row) => !row.is_delivery_only),
        )
          ? loadKitchenPaperView(this.prisma, order.store_id, order.id, settings)
          : null,
        // Sin cupón en la cuenta no hay nada que leer.
        forStaff && order.coupon_id != null
          ? this.prisma.coupons.findFirst({
              where: { id: order.coupon_id },
              select: { code: true, loyalty_reward_id: true },
            })
          : null,
      ]);
    if (forStaff) {
      for (const it of order.order_items) {
        const rates =
          it.product_id != null
            ? (ratesByProductId.get(it.product_id) ?? [])
            : [];
        // Línea con promo: descuento de BASE y total con impuesto ya
        // descontado (base − descuento + impuesto persistido post-descuento).
        const lineDiscount = Number(it.discount_amount ?? 0);
        const discounted =
          lineDiscount > 0
            ? {
                discount_amount: lineDiscount,
                discounted_total_price:
                  Math.round(
                    (Number(it.total_price) -
                      lineDiscount +
                      (it.order_item_taxes ?? []).reduce(
                        (sum, t) => sum + Number(t.tax_amount || 0),
                        0,
                      )) *
                      100,
                  ) / 100,
                // Precio de lista CON impuesto: `final_total_price` devuelve
                // la base cuando la tasa va incluida, así que el tachado y el
                // ahorro salen del mismo desglose que el detalle de la orden.
                total_before_discount:
                  buildOrderLineBreakdown(it).total_before_discount,
              }
            : {};
        finalsByItemId.set(it.id, {
          ...resolveOrderLineFinals(
            {
              unit_price: it.unit_price,
              quantity: it.quantity,
              weight: it.weight,
              price_unit_quantity: it.price_unit_quantity,
              // F-151 — con esto pasado, `null` (línea pre-ADR-08) desactiva
              // el re-cálculo y evita el bruto × 1,19 en tasas exclusivas.
              tax_amount_item: it.tax_amount_item,
            },
            rates,
          ),
          ...discounted,
        });
      }
      for (const [itemId, label] of promotionLabels) {
        const entry = finalsByItemId.get(itemId);
        if (entry) entry.promotion_label = label;
      }
    }
    return {
      ...rest,
      table: session.table
        ? {
            id: session.table.id,
            name: session.table.name,
            zone: session.table.zone,
            status: session.table.status,
            waiter: opener
              ? {
                  id: opener.id,
                  first_name: opener.first_name,
                  last_name: opener.last_name,
                }
              : null,
          }
        : undefined,
      order: order
        ? {
            id: order.id,
            state: order.state,
            grand_total: order.grand_total,
            subtotal_amount: order.subtotal_amount,
            tax_amount: order.tax_amount,
            discount_amount: order.discount_amount,
            customer: order.users
              ? {
                  id: order.users.id,
                  first_name: order.users.first_name,
                  last_name: order.users.last_name,
                  ...(isFinalConsumerDocument(order.users.document_number) && {
                    is_final_consumer: true as const,
                  }),
                }
              : null,
            customer_alias: order.customer_alias ?? null,
            // QUI-653 — DERIVADO, nunca persistido: la orden es mixta cuando
            // tiene items de los dos tipos. Persistirlo permitiria que quedara
            // desincronizado de sus propias lineas.
            is_mixed_order:
              order.order_items.some((it) => it.is_takeaway) &&
              order.order_items.some((it) => !it.is_takeaway),
            // QUI-1210: no monetario; la mesa no ofrece quitar nada de una cuenta con pago liquidado.
            has_settled_payment: hasSettledLinePayment(order.payments),
            awaiting_transfer: (order.payments ?? []).some(isAwaitingBank),
            ...(deliveredCancel ? { delivered_cancel: deliveredCancel } : {}),
            ...kitchenPaper,
            // QUI-1343: lo que falta por cobrar decide si la mesa ofrece «Cobrar». Cocina no lo recibe (ADR-10).
            ...(!creditOrder
              ? {}
              : {
                  has_reported_payments: (order.payments ?? []).some(
                    (payment) => isReportedPayment(payment) && !isAwaitingBank(payment),
                  ),
                  balance_due: tableOrderBalanceDue(
                    creditOrder,
                    order.payments,
                  ),
                  // QUI-1362: propina ya incluida en el total (también la de un cobro anulado).
                  tip_amount: order.tip_amount,
                  ...(coupon && {
                    coupon: { code: coupon.code, is_reward: coupon.loyalty_reward_id != null },
                  }),
                }),
            order_promotions: order.order_promotions,
            order_items: order.order_items.map((it) => ({
              id: it.id,
              product_id: it.product_id,
              product_variant_id: it.product_variant_id,
              variant_label: this.variantLabelFor(it),
              product_name: it.product_name,
              image_url: imageUrlByItemId.get(it.id) ?? null,
              quantity: it.quantity,
              unit_price: it.unit_price,
              total_price: it.total_price,
              // Aditivo y solo no-cocina: el spread de `{}` deja el payload
              // de cocina con las llaves exactas de hoy.
              ...(finalsByItemId.get(it.id) ?? {}),
              inventory_consumed_at_fire: it.inventory_consumed_at_fire,
              item_type: it.item_type,
              fulfillment_destination: it.fulfillment_destination ?? null,
              // QUI-1152: la cuenta de mesa muestra el texto de la persona,
              // nunca el `[BOOKING:{...}]` de un servicio agendado; al editar
              // la nota el servidor conserva la reserva (`updateItemNotes`).
              notes: stripBookingMarker(it.notes) ?? null,
              order_item_options: it.order_item_options ?? [],
              is_takeaway: it.is_takeaway,
              delivered_at: it.delivered_at,
              delivered_by_user_id: it.delivered_by_user_id,
              created_at: it.created_at ?? null,
              // carril D / lina — D2: proyectar el soft cancel. Sin esto la
              // guarda de idempotencia en `cancelOrderItem` ve siempre
              // `undefined` y el frontend pinta el ítem como activo.
              cancelled_at: it.cancelled_at,
              cancellation_reason: it.cancellation_reason,
              cancellation_type: it.cancellation_type as
                | 'before_fire'
                | 'after_fire_reused'
                | 'after_fire_waste'
                | 'delivered_restock'
                | 'delivered_waste'
                | null,
              kitchen_ticket_items: it.kitchen_ticket_items.map((kti) => ({
                id: kti.id,
                status: kti.status,
                kitchen_ticket_id: kti.kitchen_ticket_id,
                is_delivery_only: kti.is_delivery_only,
                kitchen_ticket: {
                  id: kti.kitchen_ticket.id,
                  status: kti.kitchen_ticket.status,
                  daily_number: kti.kitchen_ticket.daily_number,
                  fired_at: kti.kitchen_ticket.fired_at,
                  station_name: kti.kitchen_ticket.kds?.name ?? null,
                },
              })),
            })),
          }
        : undefined,
    };
  }

  /**
   * Etiqueta de la promo por línea (display-only, ADITIVO): `order_items`
   * guarda el descuento, no qué promoción lo produjo. Solo se etiquetan líneas
   * con descuento; un fallo del motor no rompe la cuenta (sale sin etiqueta).
   */
  private async loadPromotionLabels(order: {
    id: number;
    order_items: Array<{
      id: number;
      product_id: number | null;
      discount_amount: Prisma.Decimal | null;
      unit_price: Prisma.Decimal;
    }>;
  }): Promise<Map<number, string>> {
    try {
      return await loadLinePromotionLabels(
        this.prisma as any,
        order.id,
        order.order_items.map((it) => ({
          id: it.id,
          product_id: it.product_id ?? null,
          discount_amount: it.discount_amount,
          unit_price: it.unit_price,
        })),
        this.promotionEngine
          ? (products) =>
              this.promotionEngine!.findActiveAutoPromotionsForProducts(products)
          : null,
      );
    } catch {
      return new Map();
    }
  }

  /**
   * QUI-1356 — foto firmada por línea. La base guarda la llave de S3; una foto
   * repetida se firma una sola vez y, si falla, la línea sale sin foto.
   */
  private async signLineImages(
    items: Array<{
      id: number;
      variant_image_url?: string | null;
      products?: { product_images?: Array<{ image_url: string }> } | null;
    }>,
  ): Promise<Map<number, string>> {
    const signedByKey = new Map<string, Promise<string | undefined>>();
    const byItemId = new Map<number, string>();
    await Promise.all(
      items.map(async (it) => {
        const key =
          it.variant_image_url || it.products?.product_images?.[0]?.image_url;
        if (!key || !this.s3Service) return;
        if (!signedByKey.has(key)) {
          signedByKey.set(
            key,
            this.s3Service.signUrl(key).catch(() => undefined),
          );
        }
        const url = await signedByKey.get(key);
        if (url) byItemId.set(it.id, url);
      }),
    );
    return byItemId;
  }

  /**
   * Mark one item of an open table session as delivered to the customer.
   * QUI-652.
   *
   * The entrega is a SERVICE fact, not a KITCHEN fact. Before this, the only
   * place a delivery could be recorded was `kitchen_ticket_items.status`, and
   * the fire never creates a row for anything that is not
   * `product_type='prepared'` — so a bottled beer could never be marked
   * delivered at all.
   *
   * Two dimensions, two rules:
   *   - A PREPARED dish still has to reach kitchen state `ready` first. Letting
   *     a waiter mark an uncooked dish as delivered would make the KDS lie.
   *   - Anything else can be delivered straight from the row: it never passes
   *     through the kitchen, so there is no kitchen state to wait for.
   *
   * Idempotent: re-marking an already-delivered item returns the session
   * unchanged instead of moving `delivered_at` forward. The first delivery is
   * the one that happened.
   *
   * T9 — el sello de `delivered_at` + `delivered_by_user_id`, la compuerta
   * `item_type='prepared'` exige `ready`, y la idempotencia viven en el seam
   * compartido `OrderFlowService.deliverOrderItem` (ver orden-scope
   * `PATCH /store/orders/:orderId/flow/items/:orderItemId/deliver`). Este
   * metodo queda como el shim de mesa: valida lo que es PROPIO de mesa
   * (sesion abierta + que el item sea de ESTA cuenta) y delega el resto.
   * Asi no queda una segunda copia de la compuerta ni de la idempotencia:
   * cualquier cambio futuro a la regla de entrega pasa por un solo sitio.
   *
   * La firma del endpoint publico (`PATCH /store/tables/sessions/:id/items
   * /:orderItemId/deliver`, permiso `store:table_sessions:update`) NO
   * cambia — `table-session-page.component.ts` (carril keilis) sigue
   * leyendo la misma respuesta de tipo `TableSessionView`.
   */
  async markItemDelivered(
    sessionId: number,
    orderItemId: number,
  ): Promise<TableSessionView> {
    const session = await this.loadSessionRef(sessionId, orderItemId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }

    // Lo unico de mesa que el seam no puede checar por si solo: que este
    // item sea de ESTA cuenta. El seam valida que el item sea de la orden,
    // y que esa orden sea de la tienda del contexto, pero una mesa puede
    // tener varios items en la misma orden — la pertenencia a la sesion es
    // un check local a este servicio.
    if (!session.order?.order_items?.length) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        `El item #${orderItemId} no pertenece a esta cuenta`,
      );
    }

    // Delegar al seam compartido: idempotencia + compuerta prepared/ready
    // + stamp de `delivered_at` / `delivered_by_user_id`. La vista de la
    // orden no se pide (`returnOrder: false`): al caller de mesa le interesa
    // la vista de la sesion, que recargamos con `findOne(sessionId)` para que
    // vea el `order_items[].delivered_at` nuevo.
    await this.orderFlowService.deliverOrderItem(session.order_id, orderItemId, {
      returnOrder: false,
      from: 'table',
    });

    return this.findOne(sessionId);
  }

  /**
   * Update notes on a single item of an open table check.
   *
   * Validates:
   *   1. Session is open.
   *   2. Item belongs to this session's order and is not cancelled.
   * Updates:
   *   - order_items.notes (trimmed, or null if empty string)
   *   - kitchen_ticket_items.notes if a pending kitchen ticket item exists.
   * Returns:
   *   - Fresh TableSessionView.
   */
  async updateItemNotes(
    sessionId: number,
    orderItemId: number,
    notes?: string,
  ): Promise<TableSessionView> {
    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }
    const item = session.order?.order_items.find((it) => it.id === orderItemId);
    if (!item) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        `El ítem #${orderItemId} no pertenece a esta cuenta`,
      );
    }
    if (item.cancelled_at) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
        'No se pueden editar las notas de un ítem cancelado',
      );
    }

    // QUI-1152: same rule as `OrderFlowService.updateItemNotes`. The schedule
    // the POS saved in the note (`[BOOKING:{...}]`) is kept; the body cannot
    // inject one, and the kitchen gets only the text a person wrote.
    const cleanNotes = stripBookingMarker(notes) ?? null;

    const affectedTicketIds = await this.prisma.$transaction(async (tx) => {
      // `findOne` returns the note without the marker: the stored one is read here.
      const stored = await tx.order_items.findFirst({
        where: { id: orderItemId, order_id: session.order_id },
        select: { notes: true },
      });
      const storedNotes =
        [cleanNotes, ...bookingMarkersOf(stored?.notes)].filter(Boolean).join(' ') || null;
      await tx.order_items.updateMany({
        where: { id: orderItemId, order_id: session.order_id },
        data: {
          notes: storedNotes,
          updated_at: new Date(),
        },
      });

      const pendingTicketItems = await tx.kitchen_ticket_items.findMany({
        where: { order_item_id: orderItemId, status: 'pending' },
        select: { kitchen_ticket_id: true },
      });

      await tx.kitchen_ticket_items.updateMany({
        where: {
          order_item_id: orderItemId,
          status: 'pending',
        },
        data: {
          notes: cleanNotes,
        },
      });

      return [
        ...new Set(pendingTicketItems.map((row) => row.kitchen_ticket_id)),
      ];
    });

    // SSE post-commit: el KDS ve la nota nueva sin recargar.
    for (const ticketId of affectedTicketIds) {
      await this.kitchenFireService.emitTicketUpdatedEvent(ticketId);
    }

    this.logger.log(
      `Table item notes updated: session=${sessionId} orderItemId=${orderItemId} notes="${cleanNotes ?? ''}"`,
    );

    return this.findOne(sessionId);
  }

  // ------------------------------------------------------- informal notes
  /**
   * QUI-898 — Guarda las notas informales (texto libre) de una mesa activa.
   * Solo toca `table_sessions.informal_notes`: no afecta orden, totales,
   * inventario ni KDS, y no emite eventos. Se conservan al cerrar la sesión.
   */
  async updateInformalNotes(
    sessionId: number,
    informalNotes?: string | null,
    expectedVersion?: number,
  ): Promise<TableSessionView> {
    const { storeId } = this.requireStoreContext();
    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }

    const clean = informalNotes?.trim() || null;

    // QUI-1032 — escritura optimista: solo pisa la nota si la versión sigue
    // siendo la que el cliente leyó. Sin `expectedVersion` se mantiene el
    // comportamiento anterior (última escritura gana) para clientes viejos.
    const claimed = await this.prisma.table_sessions.updateMany({
      where: {
        id: sessionId,
        store_id: storeId,
        ...(expectedVersion === undefined
          ? {}
          : { informal_notes_version: expectedVersion }),
      },
      data: {
        informal_notes: clean,
        informal_notes_version: { increment: 1 },
        updated_at: new Date(),
      },
    });

    if (claimed.count === 0) {
      // Otra persona guardó entre la lectura y este guardado: no se pisa nada.
      const current = await this.findOne(sessionId);
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_NOTES_CONFLICT,
        undefined,
        {
          expected_version: expectedVersion,
          current_version: current.informal_notes_version,
          current_notes: current.informal_notes,
        },
      );
    }

    // La versión se lee de la fila ya escrita: sin `expectedVersion` otra
    // escritura pudo colarse entre `findOne` y `updateMany`, así que
    // "la leída + 1" no siempre es la real.
    const updated = await this.findOne(sessionId);
    this.logger.log(
      `Table informal notes updated: session=${sessionId} version=${updated.informal_notes_version}`,
    );

    return updated;
  }

  // ------------------------------------------------------------ customer
  /**
   * Assign (or detach) the customer of the draft order backing an open
   * table session.
   *
   * Validation order mirrors `addItems`:
   *   1. tenant context (scoped service).
   *   2. session exists, belongs to the current store (findOne is scoped),
   *      and is OPEN (closed_at IS NULL).
   *   3. the customer exists (users.findUnique) when customerId != null.
   *
   * The mutation is a single `orders.customer_id` write on the linked
   * order. Passing `null` detaches the customer (anonymous check).
   */
  async assignCustomer(
    sessionId: number,
    customerId: number | null,
  ): Promise<TableSessionView & { loyalty_reward_released?: true }> {
    const { storeId } = this.requireContext();

    // findOne is store-scoped (StorePrismaService), so a session from
    // another store surfaces as TABLE_SESSION_NOT_FOUND.
    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }
    if (!session.order) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }

    // Validate the FK only when a customer is provided. Same pattern as
    // OrdersService.create — `users` getter is unscoped, so findUnique by
    // id is safe (no AND-wrap caveat).
    if (customerId != null) {
      const user = await this.prisma.users.findUnique({
        where: { id: customerId },
      });
      if (!user) {
        throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
      }
    }

    const priorCustomerId = session.order?.customer?.id ?? null;
    const hadReward =
      priorCustomerId !== customerId && (await this.hasLoyaltyReward(session.order_id));

    // Tenant-guarded write: updateMany with the store filter so a cross
    // store order can never be mutated.
    const write = {
      where: { id: session.order_id, store_id: storeId },
      // ADR-9 (CP-POLLO-ARABE-727 A.3): alias↔cliente mutuamente excluyentes
      // (CHECK orders_customer_xor_alias). Al fijar customer_id (o al
      // desasociarlo) garantizamos que customer_alias quede NULL; el CHECK
      // respondería 500 si ambos se poblaran en la misma fila.
      data: { customer_id: customerId, customer_alias: null, updated_at: new Date() },
    };
    if (hadReward) {
      // QUI-1492 — el premio es del cliente anterior: al recotizar con el nuevo vuelve a
      // su tarjeta. Una cuenta dividida ya repartió ese descuento y no se recotiza.
      await this.prisma.$transaction(
        async (tx: any) => {
          await tx.$queryRaw`
            SELECT id FROM orders WHERE id = ${session.order_id} AND store_id = ${storeId} FOR UPDATE
          `;
          await tx.orders.updateMany(write);
          const order = await tx.orders.findFirst({
            where: { id: session.order_id },
            select: { active_financial_split_id: true },
          });
          if (order?.active_financial_split_id == null) {
            await this.repriceAccountInTx(tx, session.order_id);
          }
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
    } else {
      await this.prisma.orders.updateMany(write);
    }

    // Plan order-truth-and-invoice-tz (Step 6) — sólo se registra si el
    // cliente vinculado realmente cambió (asignar el mismo cliente dos veces
    // o desasignar una mesa ya anónima no es un cambio).
    if (priorCustomerId !== customerId) {
      await this.orderHistory.record(this.prisma, {
        orderId: session.order_id,
        storeId,
        type: 'customer_changed',
        payload: { from_customer_id: priorCustomerId, to_customer_id: customerId },
      });
    }
    // El plano muestra el nombre del cliente en la mesa.
    this.tablesService.announceTableChanged(storeId, session.table_id);

    this.logger.log(
      `Table session customer ${
        customerId == null ? 'detached' : `set to ${customerId}`
      }: session=${sessionId} order=${session.order_id}`,
    );

    const view = await this.findOne(sessionId);
    if (!hadReward || (await this.hasLoyaltyReward(session.order_id))) return view;
    this.announceAccountItemsChanged(storeId, session.order_id);
    return { ...view, loyalty_reward_released: true as const };
  }

  // --------------------------------------------------- C3 — staff payments
  /**
   * List pending payments for the order backing a table session
   * (Restaurant Suite — table redesign C3).
   *
   * Returns every `payments` row where:
   *   - the row's `order_id` matches `session.order_id`, AND
   *   - `state = 'pending'`.
   *
   * Includes the method info (`store_payment_method.system_payment_method`)
   * so the POS UI can show "Efectivo $X" / "Transferencia $Y" badges
   * without a follow-up round-trip per row.
   *
   * Tenant-guard: `loadSessionRef(sessionId)` is store-scoped via
   * `StorePrismaService`, so a session id from another store surfaces as
   * `TABLE_SESSION_NOT_FOUND` before we touch the payments table.
   */
  async listPendingPayments(sessionId: number) {
    return this.listSessionPayments(sessionId, ['pending']);
  }

  /** QUI-1351 — pendientes y ya recibidos: a un pago confirmado también se le adjunta el comprobante. */
  async listPayments(sessionId: number) {
    return this.listSessionPayments(sessionId, ['pending', ...SETTLED_PAYMENT_STATES]);
  }

  private async listSessionPayments(sessionId: number, states: readonly string[]) {
    const session = await this.loadSessionRef(sessionId);

    const rows = await this.prisma.payments.findMany({
      where: {
        order_id: session.order_id,
        state: { in: [...states] as payments_state_enum[] },
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      include: {
        store_payment_method: {
          include: {
            system_payment_method: {
              select: {
                id: true,
                type: true,
                display_name: true,
              },
            },
          },
        },
      },
    });
    const uploaders = await loadReceiptUploaders(
      this.prisma,
      this.requireContext().storeId,
      rows,
    );

    return rows.map((p) => ({
      id: p.id,
      order_id: p.order_id,
      financial_account_id: p.financial_account_id ?? null,
      amount: p.amount,
      currency: p.currency,
      state: p.state,
      awaiting_bank: isAwaitingBank(p),
      bank_rejected: isRejectedAwaitedTransfer(p),
      reported: isReportedPayment(p)
        ? { source: reportedMark(p)?.source, by_name: reportedMark(p)?.by_name ?? null }
        : null,
      created_at: p.created_at,
      paid_at: p.paid_at ?? null,
      transaction_id: p.transaction_id,
      has_receipt: !!p.receipt_s3_key,
      receipt_uploaded_at: p.receipt_s3_key ? (p.receipt_uploaded_at ?? null) : null,
      receipt_uploaded_by: uploaders.get(p.id) ?? null,
      method: p.store_payment_method
        ? {
            store_payment_method_id: p.store_payment_method.id,
            type: p.store_payment_method.system_payment_method?.type ?? null,
            display_name:
              p.store_payment_method.system_payment_method?.display_name ??
              p.store_payment_method.display_name ??
              null,
          }
        : null,
    }));
  }

  /**
   * Staff-side confirmation of a pending table-session payment
   * (Restaurant Suite — table redesign C3).
   *
   * Validates:
   *   1. Session exists, belongs to the current store (findOne is scoped).
   *   2. Session is still OPEN (closed_at IS NULL). Closed sessions do not
   *      accept new payment transitions (the order can still be paid via
   *      the normal POS path).
   *   3. Payment belongs to the session's order AND is in state='pending'.
   *   4. Method is manual (`cash` / `bank_transfer` / `card`). Wompi /
   *      wallet payments are NEVER re-confirmed by staff — those are
   *      finalized by the gateway webhook (`webhook-handler.service.ts`)
   *      and the auto-entry listener (`AccountingEventsListener`).
   *   5. The payment fits in what the check still owes (QUI-1343), read under
   *      the order lock that the table charge also takes.
   *
   * On success:
   *   - Updates the payment to `succeeded` + `paid_at` (CAS: no-op if the
   *     row is already in a final state — e.g. a webhook landed first).
   *   - Updates `orders.total_paid` / `remaining_balance` so the order
   *     reflects the new paid amount.
   *   - Once the paid sum covers `grand_total`, projects `table_sessions.paid_at`
   *     after commit; partial payments leave the session unpaid. A projection
   *     failure is captured: SSE/cash side effects still run and ERR-33 is
   *     thrown typed at the end, with the payment kept succeeded.
   *   - Emits `payment.received` with the canonical shape so the auto-entry
   *     listener + notification listener both fire identically to the POS
   *     fresh-sale path.
   *   - Pushes `payment.confirmed` on the per-store SSE subject (so the
   *     comensal UI updates the check live) and broadcasts a
   *     `table_payment_confirmed` notification (so the staff dashboard
   *     bell + sidebar refresh fire).
   *
   * The session REMAINS OPEN — staff can confirm one payment, then another,
   * until the full amount is covered. Session/table closure happens
   * separately (today via `applyPosPaymentToTableSession` when the last
   * payment drives the POS close-out, or via `closeSession`).
   *
   * QUI-1488 — with «Esperar la confirmación», a bank transfer is not money
   * yet: the row stays `pending`, marked as awaiting the bank, and nothing of
   * the above runs until Pagos verifies it ({@link confirmBankVerifiedPayment}).
   */
  async confirmPayment(sessionId: number, paymentId: number): Promise<TablePaymentConfirmation> {
    const { userId } = this.requireContext();

    // Gate único de caja: con caja activa, quien cobra necesita SU sesión
    // abierta ANTES de confirmar el pago (cualquier método).
    await this.cashRegisterSessionsService.assertSessionForSales(userId);

    // 1. Tenant + open-session guards.
    const session = await this.findOne(sessionId);
    if (session.closed_at) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_CLOSED);
    }
    return this.confirmSessionPayment(session, paymentId);
  }

  /**
   * QUI-1488 — the transfer of a diner reached the bank: same confirmation as
   * the staff one, also for part of the check. A table closed meanwhile does
   * not block it: the money is already in the store's account.
   */
  async confirmBankVerifiedPayment(
    orderId: number,
    paymentId: number,
    bank: BankVerifiedConfirmation,
  ): Promise<TablePaymentConfirmation> {
    if (!bank.automatic) {
      await this.cashRegisterSessionsService.assertSessionForSales(this.requireContext().userId);
    }
    return this.confirmSessionPayment(await this.latestSessionOfOrder(orderId), paymentId, bank);
  }

  /**
   * QUI-1488 — «Registrar Pago» en el detalle de la orden, con la transferencia que
   * pidió el comensal: la misma confirmación de la mesa, que espera al banco. Quien
   * llama ya revisó el permiso y la caja.
   */
  async confirmDinerTransfer(
    orderId: number,
    paymentId: number,
    received: ReceivedTransferDetails,
  ): Promise<TablePaymentConfirmation> {
    return this.confirmSessionPayment(await this.latestSessionOfOrder(orderId), paymentId, undefined, received);
  }

  /** La cuenta abierta de la orden o, si ya se cerró, la última. */
  private async latestSessionOfOrder(orderId: number): Promise<{ id: number; order_id: number }> {
    const { storeId } = this.requireStoreContext();
    const session = await this.prisma.table_sessions.findFirst({
      where: { order_id: orderId, store_id: storeId },
      orderBy: [{ closed_at: { sort: 'desc', nulls: 'first' } }, { id: 'desc' }],
      select: { id: true, order_id: true },
    });
    if (!session) throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    return session;
  }

  private async confirmSessionPayment(
    session: { id: number; order_id: number },
    paymentId: number,
    bank?: BankVerifiedConfirmation,
    received?: ReceivedTransferDetails,
  ): Promise<TablePaymentConfirmation> {
    const { storeId } = this.requireStoreContext();
    const sessionId = session.id;
    /** Nadie: lo verificó el asistente. */
    const userId = bank?.automatic ? undefined : RequestContextService.getUserId();

    // 2. Resolve + authorize the payment row INSIDE the transaction so
    //    the CAS + balance update are atomic. Serializable only for
    //    service-station orders (decided from a minimal pre-read).
    const serviceOrder = await this.prisma.orders.findFirst({
      where: { id: session.order_id, store_id: storeId },
      select: { service_session_id: true },
    });
    const result = await this.prisma.$transaction(async (tx) => {
      // QUI-1343 — order first, then its payments: same order as the table
      // charge, so a simultaneous «Cobrar» and «Confirmar» see each other.
      await lockOrderLifecycle(tx, session.order_id, storeId);
      const payment = await tx.payments.findFirst({
        where: { id: paymentId, order_id: session.order_id },
        include: {
          store_payment_method: {
            include: { system_payment_method: true },
          },
          orders: {
            select: {
              id: true,
              state: true,
              updated_at: true,
              order_number: true,
              store_id: true,
              service_session_id: true,
              currency: true,
              subtotal_amount: true,
              tax_amount: true,
              discount_amount: true,
              tip_amount: true,
              grand_total: true,
              total_paid: true,
              payment_form: true,
              remaining_balance: true,
              customer_id: true,
              active_financial_split_id: true,
              refunds: COMPLETED_REFUNDS_NET_SELECT,
              stores: { select: { organization_id: true } },
            },
          },
        },
      });

      if (!payment) {
        throw new VendixHttpException(
          ErrorCodes.PAY_FIND_001,
          `Pago #${paymentId} no encontrado o no pertenece a esta sesión de mesa`,
        );
      }
      if (payment.orders?.store_id !== storeId) {
        // Defense in depth — `findOne(sessionId)` is already store-scoped,
        // but re-check on the joined order to be safe.
        throw new VendixHttpException(
          ErrorCodes.STORE_CONTEXT_001,
          'La orden asociada pertenece a otra tienda',
        );
      }
      // Cuenta dividida: la orden principal no confirma cobros; se cobra por cuenta.
      assertNoActiveFinancialSplit(payment.orders);

      const methodType =
        payment.store_payment_method?.system_payment_method?.type ?? null;
      // 3. Manual-only gate. Wompi/webhook payments are finalized by the
      //    gateway; staff must not re-confirm them.
      const reported = isReportedPayment(payment);
      if (!methodType || !(STAFF_CONFIRMED_METHODS.has(methodType) || reported)) {
        throw new VendixHttpException(
          ErrorCodes.PAY_METHOD_DISABLED_001,
          `El método de pago (${methodType ?? 'desconocido'}) no puede ser confirmado por staff. Use el webhook del procesador.`,
        );
      }

      // QUI-1351 — anulado al cobrar la cuenta: no se puede dar por confirmado.
      if (payment.state === 'cancelled') {
        throw new VendixHttpException(
          ErrorCodes.POS_TABLE_SESSION_ALREADY_CHARGED,
          'Este pago se anuló porque la cuenta ya se cobró de otra forma.',
        );
      }

      // Bajo el bloqueo: otro equipo pudo confirmarla o rechazarla en Pagos.
      if (bank && !isAwaitingBank(payment) && (!reported || isRejectedAwaitedTransfer(payment))) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
      }
      if (!bank && isAwaitingBank(payment)) {
        return { state: 'awaiting' as const, payment_id: payment.id, noop: true, orderId: payment.orders.id };
      }
      if (!bank && isRejectedAwaitedTransfer(payment)) {
        throw new VendixHttpException(
          ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001,
          'En Pagos marcaron que esta transferencia no llegó. Pide un comprobante nuevo o cobra con «Cobrar».',
        );
      }

      // 4. CAS: skip the transition if the row is no longer pending.
      if (payment.state !== 'pending') {
        this.logger.log(
          `[confirmPayment] payment ${paymentId} state=${payment.state}; idempotent skip.`,
        );
        return {
          state: 'succeeded' as const,
          payment_id: payment.id,
          noop: true,
          orderId: payment.orders.id,
          shouldProject:
            payment.state === 'succeeded' &&
            (payment.orders.payment_form === '2'
              ? Number(payment.orders.remaining_balance || 0) <= 0.01
              : Number(payment.orders.total_paid || 0) >=
                Number(payment.orders.grand_total || 0)),
        };
      }

      // QUI-1361 — bajo el bloqueo: una venta a crédito cancelada o reembolsada
      // conserva su saldo en la orden, pero ya no se le cobra.
      assertCreditSaleTakesPayments(payment.orders);

      // QUI-1343 — the check may have been charged after the diner asked to pay.
      const checkPayments = await tx.payments.findMany({
        where: {
          order_id: payment.orders.id,
          state: { in: ['pending', ...SETTLED_PAYMENT_STATES] as payments_state_enum[] },
        },
        select: {
          id: true, state: true, amount: true, withheld_amount: true, paid_at: true, gateway_response: true,
          receipt_uploaded_at: true,
        },
      });
      const settledPayments = checkPayments.filter((row) => row.state !== 'pending');
      const balanceDue = tableOrderBalanceDue(
        await withCreditReceivable(tx, payment.orders),
        settledPayments,
      );
      // QUI-1488: lo que ya espera al banco está comprometido. Otro comensal paga su
      // parte; si con este pago se pasa de la cuenta, se cobraría dos veces.
      const awaited = checkPayments.filter((row) => row.id !== payment.id && isAwaitingBank(row));
      const awaitedAmount = awaited.reduce((sum, row) => sum + Number(row.amount), 0);
      if (!bank && Number(payment.amount) > balanceDue - awaitedAmount + 0.01) {
        assertNoTransferAwaited(awaited);
      }
      // QUI-1488 — una persona vio en el banco una transferencia mayor que lo que hoy se debe
      // (bajó la cuenta, o también se pagó en línea): el dinero ya entró. Se registra completa
      // y el sobrante queda por devolver, igual que un pago en línea de más. A crédito no.
      const exceeds = Number(payment.amount) > balanceDue + 0.01;
      const surplus =
        exceeds && bank && !bank.automatic && payment.orders.payment_form !== '2'
          ? Math.round((Number(payment.amount) - Math.max(balanceDue, 0)) * 100) / 100
          : 0;
      if (exceeds && !surplus) {
        if (balanceDue <= 0.01) rejectTableAlreadyCharged();
        rejectTableBalanceChanged(
          `Este pago es de ${formatTableMoney(Number(payment.amount))} y a la cuenta solo le falta ${formatTableMoney(balanceDue)}. ${
            bank
              ? 'Si el dinero ya llegó, no lo rechaces ni lo cobres otra vez: revisa la cuenta antes de registrarlo.'
              : 'Cobra ese saldo con «Cobrar».'
          }`,
          balanceDue,
        );
      }
      assertNoOrderChargeInProgress(payment.orders);

      if (payment.orders.service_session_id != null) {
        const budget = await tx.service_budgets.findFirst({
          where: {
            store_id: storeId,
            session_id: payment.orders.service_session_id,
          },
          orderBy: { version: 'desc' },
          select: { amount: true, currency: true, is_system: true },
        });
        const authorizedTotal = new Prisma.Decimal(payment.orders.grand_total)
          .minus(payment.orders.tip_amount ?? 0);
        if (
          serviceBudgetBlocks(budget, payment.orders.currency, authorizedTotal)
        ) {
          throw new VendixHttpException(
            ErrorCodes.SERVICE_BUDGET_001,
            'No se puede confirmar el pago: el total supera el presupuesto vigente o no hay un presupuesto válido.',
            {
              order_id: payment.orders.id,
              service_session_id: payment.orders.service_session_id,
            },
          );
        }
      }
      // QUI-1488 — «Esperar la confirmación»: se recibió el aviso, no la plata.
      const waitsForBank =
        !bank &&
        methodType === 'bank_transfer' &&
        resolveTransferVerification((await this.settingsService.getSettings()).transfer_verification).on_charge ===
          'wait';
      if (waitsForBank) {
        const marked = await tx.payments.updateMany({
          where: { id: payment.id, state: 'pending' },
          data: {
            gateway_response: withAwaitedTablePayment(payment.gateway_response, sessionId, new Date()),
            collected_by_user_id: userId ?? null,
            ...(received?.bank_account_id != null ? { bank_account_id: received.bank_account_id } : {}),
            ...(received?.payment_reference ? { gateway_reference: received.payment_reference } : {}),
            updated_at: new Date(),
          },
        });
        return {
          state: 'awaiting' as const,
          payment_id: payment.id,
          noop: marked.count !== 1,
          orderId: payment.orders.id,
        };
      }
      if (bank?.automatic) await bank.automatic.guard(tx);
      // 5. Transition (compare-and-set) + movement + balance update. Two
      //    simultaneous confirmations both read `pending` above; only the one
      //    whose conditional update matches may create the movement and bump
      //    the balance (B10).
      const claimed = await tx.payments.updateMany({
        where: { id: payment.id, state: 'pending' },
        data: {
          state: 'succeeded',
          paid_at: new Date(),
          updated_at: new Date(),
          // Lo verificó el asistente: sigue siendo de quien lo confirmó en la mesa.
          ...(bank?.automatic ? {} : { collected_by_user_id: userId ?? null }),
        },
      });
      if (claimed.count !== 1) {
        if (bank) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
        this.logger.log(
          `[confirmPayment] payment ${paymentId} was confirmed concurrently; idempotent skip.`,
        );
        return {
          state: 'succeeded' as const,
          payment_id: payment.id,
          noop: true,
          orderId: payment.orders.id,
          shouldProject: false,
        };
      }
      await this.recordStaffCashMovement({
        storeId,
        userId: userId ?? payment.collected_by_user_id,
        optional: !!bank?.automatic,
        orderId: payment.orders.id,
        paymentId: payment.id,
        amount: Number(payment.amount),
        paymentMethod: methodType,
      }, tx);

      const order = payment.orders;
      const orderTotalPaid = await syncOrderBalanceFromPayments(tx, order.id);

      // Plan order-truth-and-invoice-tz (Step 6).
      await this.orderHistory.record(tx, {
        orderId: order.id,
        storeId,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_registered',
        paymentId: payment.id,
        amount: Number(payment.amount),
      });
      await bank?.onConfirmed?.(tx);

      // 6. Emit canonical `payment.received`. Shape mirrors the POS fresh-sale
      //    emit (payments.service.ts L1179) so the auto-entry listener + the
      //    notification listener both process it identically.
      //    Cuenta dividida: cada pago lleva SU porción de subtotal / impuesto /
      //    flete / propina (el último, el remanente exacto). Con los totales
      //    de la orden el asiento DR pago / CR orden no cuadraba.
      const owedPart = Math.round((Number(payment.amount) - surplus) * 100) / 100;
      const sale_fields =
        owedPart > 0
          ? await resolvePaymentReceivedSaleFields(tx, {
              order_id: order.id,
              payment_id: payment.id,
              amount: owedPart,
            })
          : null;
      // Con sobrante solo se asienta lo que se debía, y solo si la porción cuadra.
      const booked = sale_fields && (!surplus || saleShareMatches(sale_fields, owedPart)) ? owedPart : 0;
      const response = surplus
        ? {
            ...((payment.gateway_response ?? {}) as Prisma.JsonObject),
            reconciliation_required: true,
            reconciliation_reason: 'table_overpaid',
          }
        : payment.gateway_response;
      // The check stays open and may still grow: keep what THIS payment
      // recognized, so the balance only recognizes what is missing.
      await tx.payments.update({
        where: { id: payment.id },
        data: {
          gateway_response:
            !booked || !sale_fields
              ? (response as Prisma.InputJsonObject)
              : surplus
                ? withOverpaidSale(response, sale_fields, surplus)
                : withRecognizedSale(response, sale_fields),
        },
      });
      if (booked && sale_fields) this.eventEmitter.emit('payment.received', {
        payment_id: payment.id,
        store_id: storeId,
        organization_id: order?.stores?.organization_id,
        order_id: order?.id,
        order_number: order?.order_number,
        amount: booked,
        ...(surplus ? { received_amount: Number(payment.amount) } : {}),
        ...sale_fields,
        // Desglose por tipo sólo con descuento de orden proyectado.
        tax_breakdown: sale_fields.tax_breakdown ?? [],
        withholding_breakdown: [],
        currency: payment.currency || 'COP',
        payment_method:
          payment.store_payment_method?.system_payment_method?.display_name ||
          payment.store_payment_method?.display_name ||
          'Unknown',
        user_id: userId,
        customer: order?.customer_id
          ? { id: Number(order.customer_id) }
          : undefined,
        ...(bank ? { bank_verified: true } : {}),
      });

      return {
        state: 'succeeded' as const,
        payment_id: payment.id,
        noop: false,
        orderNumber: order?.order_number ?? '',
        orderId: order.id,
        amount: Number(payment.amount),
        surplus,
        unbooked: Math.round((Number(payment.amount) - booked) * 100) / 100,
        methodType,
        newTotalPaid: orderTotalPaid,
        shouldProject:
          order.payment_form === '2'
            ? balanceDue - Number(payment.amount) <= 0.01
            : orderTotalPaid >= Number(order.grand_total || 0),
      };
    }, serviceOrderTxOptions(serviceOrder?.service_session_id)).catch((error: unknown) => {
      if ((error as { code?: string })?.code === 'P2034') {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Conflicto de escritura al confirmar el pago; reintenta la operación',
        );
      }
      throw error;
    });

    if (result.state === 'awaiting') {
      if (!result.noop) {
        this.eventEmitter.emit('payment.awaiting_transfer', { store_id: storeId, payment_id: result.payment_id });
        this.eventEmitter.emit(ORDER_PAYMENTS_CHANGED_EVENT, { store_id: storeId, order_id: result.orderId });
      }
      return { state: 'pending', payment_id: result.payment_id, order_id: result.orderId, awaiting_transfer: true };
    }

    // The payment and order balance are committed before B.1 opens its own
    // transaction. A succeeded retry repairs a missed projection; B.1 keeps
    // both paid_at and session_paid idempotent. A projection failure must
    // never lose the SSE/cash side effects below nor surface a raw 500: it
    // is captured here and rethrown typed (ERR-33) at the end.
    let projectionError: unknown = null;
    if (result.shouldProject) {
      try {
        await this.projectOrderPaymentToTableSession(
          result.orderId,
          result.payment_id,
        );
      } catch (error) {
        projectionError = error;
        this.logger.error(
          `[confirmPayment] table projection failed for order ${result.orderId} payment ${result.payment_id}: ${(error as Error)?.message ?? String(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }

    // B11: the confirmation that covers the grand total promotes the draft
    // order with the same settlement the financial split uses. It runs after
    // the money transaction; a failure is logged and flagged, never rolled
    // into the payment. Two repairs, neither charges again: re-confirming the
    // already `succeeded` payment takes the idempotent branch above (no new
    // movement or balance bump) and settles again, and the B07 marker
    // `table_settlement` lets `FinishPendingSweepJob` settle it unattended.
    let effectsPending = false;
    if (result.shouldProject) {
      try {
        await this.orderFlowService.settlePaidTableOrder(
          result.orderId,
          userId,
        );
      } catch (error) {
        effectsPending = true;
        this.logger.error(
          `[confirmPayment] order settlement failed for order ${result.orderId} payment ${result.payment_id}: ${(error as Error)?.message ?? String(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
        try {
          await this.orderFlowService.markFinishPendingAfterPayment(
            result.orderId,
            {
              kind: 'table_settlement',
              payment_ids: [result.payment_id],
              user_id: userId ?? null,
              error: (error as Error)?.message ?? String(error),
            },
          );
        } catch (markerError) {
          this.logger.error(
            `[confirmPayment] finish pending marker failed for order ${result.orderId}: ${(markerError as Error)?.message ?? String(markerError)}`,
          );
        }
      }
    }

    // 7. Post-commit side effects — fire-and-await because the SSE push
    //    + notification broadcast are the only consumer-facing signal that
    //    the confirmation happened. They are safe to retry on idempotent
    //    state (`table_payment_confirmed` dedup is up to the consumer).
    if (!result.noop) {
      // `payment.received` sale dentro de la transacción: quien recargue con ese
      // aviso puede leer el pago aún pendiente. Este sale ya guardado (QUI-1351).
      this.eventEmitter.emit(ORDER_PAYMENTS_CHANGED_EVENT, {
        store_id: storeId,
        order_id: result.orderId,
      });

      // 7a. SSE push — `payment.confirmed` so the comensal UI updates the
      //     live check (the `payments.pending` row disappears). Goes through
      //     the per-store subject — `TableSessionsController.stream` whitelists
      //     this type.
      this.notificationsSseService.push(storeId, {
        id: 0,
        type: 'payment.confirmed',
        title: 'Pago confirmado',
        body: `Pago #${result.payment_id} confirmado`,
        data: {
          table_session_id: sessionId,
          payment_id: result.payment_id,
          amount: result.newTotalPaid,
          method: result.methodType,
          order_number: result.orderNumber,
        },
        created_at: new Date().toISOString(),
      });

      // 7b. Notification row + web push + SSE for the staff dashboard.
      await this.notificationsService.createAndBroadcast(
        storeId,
        'table_payment_confirmed',
        result.surplus ? 'Transferencia de más en una mesa' : 'Pago confirmado',
        result.surplus
          ? `Llegó una transferencia de ${formatTableMoney(result.amount ?? 0)} en la orden ${result.orderNumber || `#${result.orderId}`} y sobran ${formatTableMoney(result.surplus)}. Revisa los pagos y devuelve lo que sobra. En contabilidad faltan ${formatTableMoney(result.unbooked ?? 0)} por registrar.`
          : bank
            ? `Pago de mesa #${sessionId} verificado en el banco`
            : `Pago de mesa #${sessionId} confirmado por staff`,
        {
          route: result.surplus
            ? `/admin/orders/sales/${result.orderId}`
            : `/admin/restaurant-ops/tables/session/${sessionId}`,
          table_session_id: sessionId,
          order_id: result.orderId,
          payment_id: result.payment_id,
          method: result.methodType,
        },
      );

      this.logger.log(
        `[confirmPayment] payment ${result.payment_id} confirmed by ${bank ? 'bank verification' : `staff ${userId}`} on session ${sessionId}`,
      );
    }

    // The payment stays succeeded no matter what: a captured projection
    // failure surfaces here, typed, after every side effect already ran.
    if (projectionError) {
      throw new VendixHttpException(
        ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001,
        undefined,
        result.noop ? undefined : { payment_applied: true, order_id: result.orderId },
      );
    }

    return {
      state: 'succeeded',
      payment_id: result.payment_id,
      order_id: result.orderId,
      ...(effectsPending ? { effects_pending: true } : {}),
      ...(result.noop ? { payment_confirmation_applied: false } : {}),
    };
  }

  /**
   * QUI-1343 — an online payment entered through the gateway webhook, with no
   * diner back on the page: refresh the open table screens. If it exceeds what
   * the table owed (it was charged another way meanwhile), or it was approved
   * after its charge was voided, tell the staff.
   * Never throws: the payment is already committed.
   */
  @OnEvent(GATEWAY_TABLE_PAYMENT_EVENT)
  async handleGatewayTablePayment(event: GatewayTablePaymentEvent): Promise<void> {
    try {
      this.notificationsSseService.push(event.store_id, {
        id: 0,
        type: 'payment.confirmed',
        title: 'Pago confirmado',
        body: `Pago #${event.payment_id} confirmado`,
        data: {
          table_session_id: event.table_session_id,
          payment_id: event.payment_id,
          amount: event.amount,
          method: 'online',
        },
        created_at: new Date().toISOString(),
      });
      if (!event.overpaid && !event.late) return;
      const order = event.order_number ? `la orden ${event.order_number}` : `la orden #${event.order_id}`;
      // QUI-1360 — already in the books: only what to do with it is missing.
      const credited = (event.customer_balance ?? 0) > 0;
      const surplus = event.overpaid && !credited
        ? ` y sobran ${formatTableMoney(event.overpaid_amount)}. Revisa los pagos y devuelve lo que sobra.`
        : '.';
      const detail = event.late === 'order_closed'
        ? `, que ya estaba cancelada o reembolsada.${credited ? '' : ' Revisa si hay que devolverlo.'}`
        : event.late
          ? `, después de anularse o rechazarse ese cobro${surplus}`
          : surplus;
      const books = credited
        ? ' Quedó como saldo a favor del cliente: devuélvelo o abónalo desde la orden.'
        : event.unbooked_amount > 0
          ? ` En contabilidad faltan ${formatTableMoney(event.unbooked_amount)} por registrar.`
          : '';
      await this.notificationsService.createAndBroadcast(
        event.store_id,
        'table_payment_confirmed',
        event.late ? 'Pago en línea tardío en una mesa' : 'Pago en línea de más en una mesa',
        `Entró un pago en línea de ${formatTableMoney(event.amount)} en ${order}${detail}${books}`,
        {
          route: `/admin/orders/sales/${event.order_id}`,
          order_id: event.order_id,
          table_session_id: event.table_session_id,
          payment_id: event.payment_id,
          amount: event.amount,
          reason: event.late ? 'table_late_approval' : 'table_overpaid',
        },
      );
    } catch (error) {
      this.logger.warn(
        `[handleGatewayTablePayment] payment ${event.payment_id}: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * Register a `sale` movement in `cash_register_movements` when a manual
   * table payment is confirmed by staff — the exact mirror of the POS
   * `PaymentsService.recordCashRegisterMovement`. Without this, the staff
   * cash count (arqueo) stays at 0 while accounting already booked the
   * cash-in (DR 1105 via the `payment.received` event), breaking the
   * cash-register ↔ ledger reconciliation.
   *
   * Business rule: with `pos.cash_register.enabled`, EVERY method is recorded
   * (the arqueo still counts only cash), unless `track_non_cash_payments` is
   * off: then `recordSaleMovement` keeps only cash (QUI-893). This helper runs in the payment tx
   * before the payment update; failures escape so both writes roll back.
   * `optional` (QUI-1488): verified with nobody at the till; the movement goes to
   * the open session of whoever took the payment, if there still is one.
   */
  private async recordStaffCashMovement(args: {
    storeId: number;
    userId?: number | null;
    optional?: boolean;
    orderId: number;
    paymentId: number;
    amount: number;
    paymentMethod: string;
  }, tx: Prisma.TransactionClient): Promise<void> {
    const { storeId, userId, orderId, paymentId, amount, paymentMethod } = args;
    if (amount <= 0) return;

    // 1. Feature gate — same key the POS reads.
    const settings = await this.settingsService.getSettings();
    const crSettings = settings.pos?.cash_register;
    if (!crSettings?.enabled) return;

    // 2. Open cash session for THIS staff user (store-scoped via context).
    const session = userId
      ? await this.cashRegisterSessionsService.getActiveSession(userId)
      : null;
    if (!session || !userId) {
      if (args.optional) return;
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    }

    await this.cashRegisterMovementsService.recordSaleMovement(session.id, {
      store_id: storeId,
      user_id: userId,
      amount,
      payment_method: paymentMethod,
      order_id: orderId,
      payment_id: paymentId,
    }, tx);

    this.logger.log(
      `[confirmPayment] cash-register sale movement recorded for session ${session.id}, order ${orderId}, payment ${paymentId}`,
    );
  }

  /**
   * CP-POLLO-ARABE-727 F.1 Round 4 — C.4 completado: etiqueta legible de la
   * variante para `findOne`. Reutiliza el MISMO criterio que
   * `KitchenFireService.variantLabelFor` (kitchen-fire.service.ts:2409):
   * nombre de la variante, luego el snapshot `variant_attributes`, luego
   * `variant_sku`. `null` para producto sin variante. ADR-10: SOLO la
   * etiqueta — ningun campo monetario de la variante viaja aca, porque esta
   * misma respuesta la puede leer el rol `cocina`.
   */
  private variantLabelFor(item: {
    product_variants?: { name: string | null } | null;
    variant_attributes?: string | null;
    variant_sku?: string | null;
  }): string | null {
    return (
      item.product_variants?.name ??
      item.variant_attributes ??
      item.variant_sku ??
      null
    );
  }

  /**
   * Réplica de `ProductsService.isKitchenRole` (ADR-10): el rol cocina NUNCA
   * recibe precios. Cuando es cocina, las líneas salen byte-por-byte como hoy
   * (sin `final_*`); el resto de roles recibe los finales display-only.
   */
  private isKitchenRole(): boolean {
    return RequestContextService.getRoles().includes('kitchen');
  }

  /**
   * UN batch por `product_id` (no N+1) de `product_tax_assignments` con sus
   * tasas, agrupadas por producto. Los items sin `product_id` (cargos manuales)
   * resuelven a `[]` → el final es el `unit_price` intacto.
   */
  private async resolveLineRatesByProductId(
    items: Array<{ product_id: number | null }>,
  ): Promise<Map<number, TypedTaxRate[]>> {
    const ids = [
      ...new Set(
        (items ?? [])
          .map((it) => it?.product_id)
          .filter((id): id is number => id != null),
      ),
    ];
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.product_tax_assignments.findMany({
      where: { product_id: { in: ids } },
      include: {
        tax_categories: { include: { tax_rates: true } },
      },
    });
    return groupRatesByProductId(rows as any);
  }

  /**
   * Delegado fino: la lógica vive en `orders/utils/catalog-line-pricing.util`
   * (compartida con estaciones de servicio y con `OrderItemChangesService`,
   * QUI-650). Se conserva el método para que los specs y llamadores
   * existentes no cambien.
   */
  private async resolveFullTaxRowsByProductId(
    productIds: number[],
  ): Promise<Map<number, FullTaxRow[]>> {
    return resolveFullTaxRowsByProductId(this.prisma, productIds);
  }
}
