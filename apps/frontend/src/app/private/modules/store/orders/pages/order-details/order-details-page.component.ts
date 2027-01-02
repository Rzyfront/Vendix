import { printFailureMessage } from '../../../../../../shared/services/vendix-print/direct-print.service';
import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import {
  isReplacementNote,
  ownDispatchNotes,
} from '../../../dispatch-notes/utils/return-replacement.util';
import { SplitAccountsPanelComponent } from '../../../restaurant-ops/tables/components/split-accounts-panel/split-accounts-panel.component';
import { TransferTableModalComponent } from '../../../restaurant-ops/tables/components/transfer-table-modal/transfer-table-modal.component';
import type {
  AssignOrderToTableResult,
  SplitFinancialAccount,
  SplitResult,
  Table,
} from '../../../restaurant-ops/tables/interfaces';
import {
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ReceiptViewerComponent } from '../../../payment-center/components/receipt-viewer/receipt-viewer.component';
import { TablePaymentModalComponent } from '../../../restaurant-ops/tables/components/table-payment-modal/table-payment-modal.component';
import type { PaymentPendingView } from '../../../restaurant-ops/tables/interfaces/table.interface';
import { ReportPaymentLauncherComponent } from '../../../reported-payments/components/report-payment-launcher.component';
import { reportOf, reportedByLabel, reportsOfOrder } from '../../../reported-payments/reported-payments.model';
import {
  PAYMENT_CONFIRM_BY_CASHIER,
  canConfirmTablePayments,
  canUploadPaymentReceipts,
  isManualPaymentMethod,
} from '../../../../../../core/utils/payment-confirm-permission.util';
import { PaymentReceiptUploadComponent } from '../../../payment-center/components/payment-receipt-upload/payment-receipt-upload.component';
import { OrderAutoFinishNoteComponent } from '../../../payment-center/components/order-auto-finish-note/order-auto-finish-note.component';
import { TransferMarkComponent, TransferMarksStore } from '../../../payment-center/components/transfer-mark/transfer-mark.component';
import { SaleTicketAutoPrintService, notShippedYet } from '../../../pos/services/sale-ticket-auto-print.service';
import { NgClass, NgTemplateOutlet, DatePipe } from '@angular/common';
import {
  CdkConnectedOverlay,
  CdkOverlayOrigin,
  ConnectedPosition,
} from '@angular/cdk/overlay';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import {
  buildOrderItemMenu,
  OrderItemMenuAction,
  orderItemQuantityBadge,
} from './order-item-menu.util';
import {
  buildOrderItemFallbackChip,
  buildOrderItemPriceRows,
  buildOrderItemStateChips,
  bookingStatusLabel,
  buildOrderItemStatusColumnHeader,
  resolveOrderItemBookings,
  OrderItemBookingMatch,
  OrderItemFallbackChip,
  OrderItemPriceRows,
  OrderItemStateChip,
} from './order-item-row-summary.util';
import {
  isOrderRefundableNow,
  refundUnavailableMessage,
} from './order-refund-availability.util';
import {
  isReadyForHandOff,
  itemDeliveryControl,
  ItemDeliveryControl,
  orderItemsCountLabel,
  pendingDeliveryItems,
} from './order-delivery-summary.util';
import { forcedTransitionTooltip } from './order-forced-transition.util';
import { shippingQuoteAddress, shippingQuoteItems } from '../../utils/order-shipping-quote.util';
import {
  auditEventLabel,
  awaitingDeliveryLabel,
  matchesOrderHistoryFilter,
  legacyAuditRow,
  ORDER_HISTORY_FILTERS,
  orderEventChanges,
  orderEventReason,
  shippingOverrideEventLabel,
  itemPriceOverrideEventLabel,
  type OrderHistoryChangeView,
  type OrderHistoryFilter,
} from './order-history-audit.util';
import {
  OrderPaymentSealComponent,
  OrderPaymentSealsReader,
} from '../../../payment-center/components/order-payment-seal/order-payment-seal.component';
import {
  PAYMENTS_VIEW_PERMISSION,
  type OrderPaymentSeal,
  type TransferMark,
} from '../../../payment-center/interfaces/payment-center.interface';
import { type OrderSummaryItem, OrderSummaryStripComponent } from '../../components/order-summary-strip/order-summary-strip.component';
import { OrderPaymentStatusBadgeComponent } from '../../components/order-payment-status-badge/order-payment-status-badge.component';
import {
  ORDER_PAYMENT_STATUS_VIEW,
  orderPaymentStatus,
  orderPaymentStatusView,
  PAYMENT_NOTE_VIEW,
  paymentRowStatus,
  type PaymentRowStatus,
} from '../../utils/order-payment-status.util';
import { agreedPaymentLabel, orderChatOrigin } from './order-chat-origin.util';
import {
  canCorrectOrderSeller,
  orderCollectorNames,
  paymentCollectorLabel,
  receivableCollectionLabel,
} from './order-seller.util';
import { StoreUserSelectComponent } from '../../../../../../shared/components/store-user-select/store-user-select.component';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../../../../../environments/environment';
import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  FormControl,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { REPLACE_ORDER_PARAM } from '../../../pos/utils/credit-sale-replacement.util';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { defer, EMPTY, forkJoin, firstValueFrom, of, Subject, timer, tap } from 'rxjs';
import { debounceTime, switchMap, finalize, catchError, filter, map, retry, take } from 'rxjs/operators';
import {
  StoreOrdersService,
  CreateAddressPayload,
  UpdateAddressPayload,
  FlowCancelOrderDto,
  ProductionCancelItem,
  ProductionDispositionChoice,
  KitchenDisposition,
  RepairShippingTaxAction,
} from '../../services/store-orders.service';
// Plan refund-gateway-dispatch-fix (Step C.1): `resolveRefund` lives on
// `OrdersService` (W1-C), not on `StoreOrdersService`. Aliased to
// `ordersFlowService` so we don't shadow the existing `ordersService`
// injection (used everywhere else on the page for store-order CRUD).
import { OrdersService } from '../../services/orders.service';
// Carril B - B3: cliente SSE para refrescar el detalle cuando el backend
// emite eventos del dominio orders (order.created, order.items.updated,
// order.status_changed, order.shipping_assigned). Filtramos por
// `payload.data.order_id` en el cliente.
import { OrderDetailSseService } from '../../services/order-detail-sse.service';
// QUI-1303: cerrar la mesa tras cobrar desde el detalle de la orden.
import { TablesService } from '../../../restaurant-ops/tables/services/tables.service';
import { AddressPayload } from '../../../../../../shared/components';
import {
  formatDateOnlyUTC,
  formatPanelDateTime,
} from '../../../../../../shared/utils/date.util';
import { formatItineraryDate } from '../../../../../../shared/utils/plan-itinerary.util';
import {
  kitchenStatusVariant,
  orderProductionStatusVariant,
  orderStateVariant,
} from '../../../../../../shared/utils/status-tone.util';
import {
  BookingNotePill,
  bookingNotePills,
  bookingNoteText,
  currentBookingNote,
  isTimelessBooking,
  parseBookingNote,
} from '../../../../../../shared/utils/booking-note.util';
import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import { productionScopeFor } from '../../../../../../shared/utils/production-site.util';
import {
  InvoiceStatusCardComponent,
  InvoiceCardData,
  InvoiceCardEmitMode,
} from '../../components/invoice-status-card/invoice-status-card.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import { GenerateDispatchWizardComponent } from '../../components/generate-dispatch-wizard/generate-dispatch-wizard.component';
import { ShippingAddressModalComponent } from '../../components/shipping-address-modal/shipping-address-modal.component';
import {
  DispatchMethodSelectorModalComponent,
  DispatchMethod,
} from '../../components/dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import { CreditSurplusModalComponent } from '../../components/credit-surplus-modal/credit-surplus-modal.component';
import { CourierNameModalComponent } from '../../components/courier-name-modal/courier-name-modal.component';
import { DispatchBlockedModalComponent } from '../../components/dispatch-blocked-modal/dispatch-blocked-modal.component';
import {
  deliverDishesPolicy,
  dispatchBlockFromError,
  dispatchBlockFromOrder,
  dispatchDishesNotice,
  type DispatchBlock,
} from '../../utils/dispatch-dishes.util';
import {
  canModifyEmptiedOrder,
  isEmptiedOrder,
  customerCreditMoney,
  canReplaceEmptiedCredit,
  keptInterestNotice,
  retainedOrderMoney,
} from '../../utils/emptied-order.util';
import { orderGuestContact } from '../../utils/order-guest-contact.util';
import {
  DRAFT_NOTE_SAVED,
  deliverWholeOrder,
  injectOrderDispatchMethods,
  noDispatchMethodMessage,
  presetDispatchMethod,
  NOTE_GENERATED,
  generatedNoteMessage,
  showDispatchError,
} from '../../utils/order-dispatch.util';
import {
  Order,
  OrderItem,
  Payment,
  OrderState,
  OrderInstallment,
  OrderFlowMetadata,
  PaymentType,
  DeliveryType,
  OrderActionConfig,
  PayOrderDto,
  PayOrderResponse,
  OnlineAbonoStatus,
  AddiLateAnswer,
  CreditSurplusResolution,
  RefundRecord,
  MoneyRefundOptions,
  RefundCoverageResult,
  RefundCoverageLine,
  ResolveRefundPayload,
  AssignShippingMethodDto,
  ReactivateOrderDto,
  OrderInvoiceSnapshot,
  OrderAccountInvoice,
  OrderTableSession,
  OrderAvailableAction,
  OrderEvent,
  OrderEventType,
  OrderEventSource,
  ItemChangesDto,
  OrderItemProductionOrder,
  ProductionDisposition,
  OrderBooking,
} from '../../interfaces/order.interface';
import { ProductionOrderDetailModalComponent } from '../../../restaurant-ops/production/components/production-order-detail/production-order-detail-modal.component';
import { ProductionOrdersService } from '../../../restaurant-ops/production/services/production-orders.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  cancelCreditNoteConfirm,
  readCancelCreditNoteRequired,
} from '../../utils/cancel-credit-note.util';
import {
  SETTLED_PAYMENT_STATES_FE,
  confirmedAtTable,
  type WithholdingDisplayLine,
  buildWithholdingDisplayLines,
  summarizeOrderSettlement,
  paidTowardSale,
  returnedChargesAmount,
  routeUndeliveredAmount,
  sumSettledPayments,
  isPendingOnlineAbono,
  onlineAbonoNextStep,
  pendingOnlineSurplus,
  surplusResolutions,
} from '../../utils/order-settlement.util';

/** Pagos ya asentados (sin reembolsos): base de «¿queda saldo por registrar?». */
const CONFIRMED_PAYMENT_STATES_FE: ReadonlySet<string> = new Set([
  'succeeded',
  'captured',
]);
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { PosShippingService } from '../../../pos/services/pos-shipping.service';
import { KitchenTicketsService } from '../../../restaurant-ops/kds/services/kitchen-tickets.service';
import {
  awaitingStationLabel,
  awaitingStationText,
  awaitsStation,
  kitchenLineLabel,
} from '../../../restaurant-ops/kds/utils/order-item-service-state.util';
import { printableKitchenTicketIds } from '../../../restaurant-ops/kds/utils/printable-tickets.util';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { ResendDishModalComponent } from '../../../restaurant-ops/kds/components/resend-dish-modal/resend-dish-modal.component';
import { PosShippingOption } from '../../../pos/models/shipping.model';
import {
  AlertBannerComponent,
  DialogService,
  ModalComponent,
  ReasonChipsComponent,
  ToastService,
  TimelineComponent,
  type PaymentSubmit,
} from '../../../../../../shared/components';
import {
  applyReason,
  CANCEL_REASON_PRESETS,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../../../../../shared/constants/cancel-reasons.constant';
import {
  TimelineStep,
  TimelineVariant,
} from '../../../../../../shared/components/timeline/timeline.interfaces';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import {
  BadgeComponent,
  type BadgeVariant,
} from '../../../../../../shared/components/badge/badge.component';
import {
  CancelRetentionState,
  OrderCancelRetentionComponent,
} from '../../components/order-cancel-retention/order-cancel-retention.component';
import { ScheduledFulfillmentNoticeComponent } from '../../components/scheduled-fulfillment-notice/scheduled-fulfillment-notice.component';
import { ScheduleExistingOrderModalComponent } from '../../../scheduled-orders/components/schedule-existing-order-modal/schedule-existing-order-modal.component';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { canScheduleExistingOrder, hasActiveKitchenItems } from './schedule-existing-order.util';
import { applyProductionOrderStatus } from '../../utils/production-order-live.util';
import { SelectorComponent, type SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import {
  buildRefundNoteSourceMapping,
  buildRefundNoteRetryDto,
  matchesRefundNoteIssueResult,
  refundNoteCandidateIds,
  refundNoteCreateFailureState,
  refundNoteCreatedState,
  refundNoteIssueFailureState,
  type RefundItemSourceCandidate,
  type RefundNoteState,
} from './refund-note-mapping.util';
import {
  creditTotalToday,
  orderNetTotal,
  orderSoldTotal,
  refundedOutOfTotal,
  refundedStillOwed,
} from '../../utils/order-net-total.util';
import { pendingRefundTip } from '../../utils/order-refund-tip.util';
import { refundEventInterestText, refundInterestText } from '../../utils/refund-interest.util';
import { isActiveRouteStop } from '../../../dispatch-notes/utils/active-route-stop.util';

/** The finish guard returns its current KDS snapshot, which may be newer than this page's order. */
export function pendingKitchenLabelsFromError(error: unknown): string[] {
  const details = (error as { details?: { pending_items?: unknown } } | null)
    ?.details;
  if (!Array.isArray(details?.pending_items)) return [];
  return details.pending_items.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as {
      product_name?: unknown;
      variant_label?: unknown;
      quantity?: unknown;
    };
    if (typeof row.product_name !== 'string' || !row.product_name.trim())
      return [];
    const variant =
      typeof row.variant_label === 'string' && row.variant_label.trim()
        ? ` (${row.variant_label.trim()})`
        : '';
    const quantity =
      typeof row.quantity === 'number' && row.quantity > 1
        ? ` ×${row.quantity}`
        : '';
    return [`${row.product_name}${variant}${quantity}`];
  });
}
import {
  ORDER_REVIEW_QUICK_TAG_LABELS,
  ORDER_REVIEW_SOURCE_LABELS,
} from '../../../customers/reviews/models/review.model';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { RowActionsMenuComponent } from '../../../../../../shared/components/row-actions-menu/row-actions-menu.component';
import type { TableAction } from '../../../../../../shared/components/table/table.component';
import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import {
  StorePaymentMethod,
  PaymentMethodState,
} from '../../../settings/payments/interfaces/payment-methods.interface';
import { ShippingMethodsService } from '../../../settings/shipping/services/shipping-methods.service';
import { StoreShippingMethod } from '../../../settings/shipping/interfaces/shipping-methods.interface';
import { ShippingRate } from '../../../settings/shipping/interfaces/shipping-zones.interface';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../../shared/pipes/currency';
import {
  ItemCancellationModalComponent,
  partialCancelFields,
  partialCancelMaxUnits,
  partialCancelPromoNotice,
  previewItemCancellation,
  type ItemCancellationSubmit,
} from '../../../../../../shared/components';
import {
  DeliveredItemCancellationComponent,
  type DeliveredCancellationTarget,
} from '../../components/delivered-item-cancellation/delivered-item-cancellation.component';
import {
  CANCEL_DELIVERED_BY_MANAGER,
  canCancelDelivered,
} from '../../components/delivered-item-cancellation/delivered-cancel.util';
import {
  OrderPaymentModalComponent,
  type OrderPendingPaymentPreset,
} from '../../components/order-payment-modal/order-payment-modal.component';
import { isPromotionCodeOrder, orderDiscountRows } from '../../utils/order-discount-rows.util';
import { OrderCouponSectionComponent } from '../../components/order-coupon-section/order-coupon-section.component';
import {
  CreditInvoiceModalComponent,
  type CreditInvoiceSubmit,
} from '../../components/credit-invoice-modal/credit-invoice-modal.component';
import { CustomerHolderCompletionModalComponent } from '../../../customers/components/customer-holder-completion-modal/customer-holder-completion-modal.component';
import { unpaidFinalConsumerConfirm } from '../../utils/unpaid-final-consumer-confirm.util';
import {
  holderIssueFromDetails,
  type HolderIssue,
} from '../../../customers/components/customer-holder-completion-modal/holder-issue.model';
import { OrderItemsEditModalComponent } from '../../components/order-items-edit-modal/order-items-edit-modal.component';
import {
  type MoneyRefundDebt,
  type MoneyRefundOutcome,
  OrderMoneyRefundModalComponent,
} from '../../components/order-money-refund-modal/order-money-refund-modal.component';
import { MONEY_REFUND_ISSUE_TEXT } from '../../components/order-money-refund-modal/money-refund-notice.util';
import { OrderReturnDecisionsComponent } from '../../components/order-return-decisions/order-return-decisions.component';
import { OrderRefundModalComponent } from '../../components/order-refund-modal/order-refund-modal.component';
import {
  OrderCompleteModalComponent,
  OrderCompletionSubmission,
} from '../../components/order-complete-modal.component';
// QUI-1320: el cambio de titular usa el mismo modal de elegir o crear
// cliente del POS (solo el nombre es obligatorio).
import { PosCustomerModalComponent } from '../../../pos/components/pos-customer-modal.component';
import { PosCustomerTierModalComponent } from '../../../pos/components/pos-customer-tier-modal.component';
import {
  CustomerTierPrompt,
  followUpRestorePrompt,
} from '../../../pos/utils/customer-tier-prompt.util';
import { orderCustomerTierPrompt } from '../../utils/order-customer-tier-prompt.util';
import { CustomersService } from '../../../customers/services/customers.service';
import { Customer } from '../../../customers/models/customer.model';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  VexiUiHost,
  VexiUiHostRegistry,
  vexiWhenReady,
} from '../../../../../../core/services/vexi-ui-host.registry';
import { PosTicketService } from '../../../pos/services/pos-ticket.service';
import { OrderTicketService } from '../../services/order-ticket.service';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import {
  Invoice,
  RelatedNote,
  CreateCreditNoteDto,
  PosUvtThreshold,
} from '../../../invoicing/interfaces/invoice.interface';
import * as InvoicingActions from '../../../invoicing/state/actions/invoicing.actions';
import { InvoiceDetailComponent } from '../../../invoicing/components/invoice-detail/invoice-detail.component';
import {
  FiscalStatusCell,
  fiscalStatusCells,
  invoiceStatusLabel,
  invoiceStatusTone,
  toneClasses,
} from '../../../invoicing/components/invoice-detail/invoice-fiscal-status.util';
import { CountryService } from '../../../../../../services/country.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import type { DispatchTicketData } from '../../../dispatch-ticket/models/dispatch-ticket-data.model';
import { orderDispatchTicketData } from '../../../dispatch-ticket/utils/dispatch-ticket-data.util';
import { isTipPolicyActive } from '../../../../../../core/utils/tip-policy.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  shouldAutoPrintDispatchTicket,
  type ShouldAutoPrintDispatchTicketContext,
} from '../../../../../../shared/services/print/dispatch-ticket-autoprint';
import {
  parseVariantAttributes,
  VariantAttribute,
} from '../../../../../../shared/utils';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { DispatchNote } from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import {
  RepartosService,
  RepartosApiError,
} from '../../../../store-delivery/services/repartos.service';
import { UndeliveredReturnsComponent } from '../../../dispatch-notes/components/undelivered-returns/undelivered-returns.component';
import { STATUS_LABELS as DISPATCH_NOTE_STATUS_LABELS } from '../../../dispatch-notes/constants/dispatch-note.constants';
import {
  resolveFiscalAlert,
  type FiscalAlertEntry,
} from '../../utils/fiscal-alert-dictionary';
import { formatOrderLineQuantity } from '../../utils/order-line-quantity.util';
import {
  hasReceivedLodgingDeposit,
  isLodgingDepositEvent,
  isLodgingOrderClosed,
  lodgingDepositDate,
  lodgingDepositEventLabel,
  lodgingDepositPaymentLabel,
  onlyLodgingDepositSteps,
  singleReceivedDeposit,
} from './lodging-order-deposit.util';

// Misma política de cobro que SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES en
// order-flow.service.ts: estas entregas no necesitan método de envío.
const SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES = new Set<string>([
  'pickup',
  'direct_delivery',
  'dine_in',
]);

/**
 * order-truth-and-invoice-tz plan — texto corto en español para los codes
 * de `reason` que `available_actions` puede traer y que NO están en
 * `ERROR_MESSAGES` (`core/utils/error-messages.ts`, fuera del alcance de
 * este archivo). `actionDisabledReason` primero busca en `ERROR_MESSAGES`
 * y solo cae aquí para los codes ausentes de ese mapa; el genérico cubre
 * cualquier code futuro no listado en ninguno de los dos.
 */
const ACTION_REASON_FALLBACK: Record<string, string> = {
  FORBIDDEN: 'Solo un administrador o encargado puede realizar esta acción.',
  SPLIT_ACCOUNT_LOCKED:
    'Esta orden tiene una cuenta independiente activa; gestiona el cobro desde el panel de cuentas.',
  ORDER_HAS_PENDING_KITCHEN_ITEMS:
    'Hay platos pendientes en cocina. Espera a que se completen antes de finalizar.',
  ORD_PAY_CREDIT_ORDER_001:
    'Esta es una orden a crédito; usa Registrar Pago de crédito.',
  ORD_PAYMENT_CANCEL_FINISHED_001:
    'La orden ya está finalizada; usa un reembolso para devolver el dinero.',
  ORD_PAYMENT_CANCEL_INVOICED_001:
    'Esta orden ya tiene una factura electrónica emitida; no se puede anular el pago.',
  ORD_FAST_TRACK_INVALID_STATE_001:
    'La orden en su estado actual no admite procesar en cadena.',
  ORD_FINISH_UNPAID_BALANCE_001:
    'La orden tiene un saldo por cobrar. Registra el cobro antes de finalizarla.',
};

const GENERIC_ACTION_DISABLED_REASON =
  'No disponible en el estado actual de la orden.';

export interface LifecycleStep {
  key: string;
  label: string;
  status: 'completed' | 'current' | 'upcoming' | 'terminal';
}

export const ORDER_DELIVERY_STEP_LABELS: Record<
  DeliveryType,
  Record<string, string>
> = {
  home_delivery: {
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Procesando',
    shipped: 'Enviada',
    delivered: 'Entregada',
    finished: 'Finalizada',
  },
  pickup: {
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Preparando',
    shipped: 'Lista para recogida',
    delivered: 'Recogida en tienda',
    finished: 'Finalizada',
  },
  direct_delivery: {
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Procesando',
    shipped: 'Entregada en mostrador',
    delivered: 'Entregada en mostrador',
    finished: 'Finalizada',
  },
  dine_in: {
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Preparando',
    shipped: 'Servida en mesa',
    delivered: 'Servida en mesa',
    finished: 'Finalizada',
  },
  other: {
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Procesando',
    shipped: 'Despachada',
    delivered: 'Entregada',
    finished: 'Finalizada',
  },
};

export const ORDER_DELIVERY_CONFIG: Record<
  DeliveryType,
  { label: string; icon: string }
> = {
  home_delivery: { label: 'Envío a domicilio', icon: 'truck' },
  pickup: { label: 'Recogida en tienda', icon: 'map-pin' },
  direct_delivery: { label: 'Entrega directa en mostrador', icon: 'package' },
  dine_in: { label: 'Consumo en mesa', icon: 'store' },
  other: { label: 'Otro', icon: 'box' },
};

/**
 * Tarjeta «Dirección de entrega» sin dirección: solo un envío (domicilio u
 * `other`) pide agregarla. Mostrador, recogida y mesa no llevan dirección,
 * así que muestran un indicador corto sin acción. `null` = pedir dirección.
 */
export function addresslessDeliveryNotice(
  deliveryType: string | null | undefined,
): { label: string; icon: string } | null {
  switch (deliveryType || 'direct_delivery') {
    case 'direct_delivery':
      return { label: 'Entrega en mostrador', icon: ORDER_DELIVERY_CONFIG.direct_delivery.icon };
    case 'pickup':
      return { label: ORDER_DELIVERY_CONFIG.pickup.label, icon: ORDER_DELIVERY_CONFIG.pickup.icon };
    case 'dine_in':
      return { label: ORDER_DELIVERY_CONFIG.dine_in.label, icon: ORDER_DELIVERY_CONFIG.dine_in.icon };
    default:
      return null;
  }
}

/**
 * «Despachar Orden» solo tiene sentido si la orden puede generar remisión o
 * es envío a domicilio. Una orden de mostrador nunca genera remisión: el botón
 * quedaba pintado y deshabilitado para siempre. La entrega en mano la cubren
 * «Entregar» / «Entregar todo».
 */
export function hideDeadDispatchButton(
  buttons: OrderActionConfig[],
  canGenerateRemision: boolean,
  isHomeDelivery: boolean,
): OrderActionConfig[] {
  if (canGenerateRemision || isHomeDelivery) return buttons;
  return buttons.filter((b) => b.id !== 'dispatch-order');
}

/** Fila de ítem precalculada por `itemRows` (P3 de la ronda r2 del PR #1539). */
interface OrderItemRowView {
  menu: OrderItemMenuAction[];
  busy: boolean;
  quantityLabel: string;
  quantityBadge: string;
  attributes: VariantAttribute[];
  /** QUI-1152: nota que escribió la persona, sin el dato interno de la reserva; null si no hay. */
  note: string | null;
  /** QUI-1152: reserva del ítem como píldoras cortas (fecha, hora, profesional, personas). */
  bookingPills: BookingNotePill[];
  /** «Descontó N unid. de stock (paquete x M)» o null. */
  packageStock: string | null;
  /** Variantes, nota, promoción, tarifa o paquete: la fila crece para mostrarlos. */
  hasDetails: boolean;
  canEditNote: boolean;
  /** Todos los estados de la línea, juntos (o solo el respaldo). */
  chips: OrderItemStateChip[];
  /** Desglose completo; null si la línea no trae `line_breakdown`. */
  price: OrderItemPriceRows | null;
  total: number;
  unitPrice: number;
  /** Píldora «Reembolso»: orden cobrada, el plato se reembolsa (no se cancela). */
  refundHint: boolean;
  /** Píldora «Sin receta»: va a producción sin receta vigente. */
  missingRecipe: boolean;
  /** Motivo de la cancelación (va en el tooltip de su píldora) o null. */
  cancelReason: string | null;
  /** Píldora roja «Cancelar»: el menú «…» ofrece cancelar y la cuenta no está dividida. */
  cancelShortcut: boolean;
  /** Hay alguna píldora de aviso en la línea. */
  hasNotices: boolean;
  /** Botón de icono de entrega del ítem (paquete / caja con check). */
  delivery: ItemDeliveryControl;
  /** Tooltip del control de entrega. */
  deliveryHint: string;
}

/** Comprobante abierto en el visor compartido de Pagos (QUI-1197). */
interface PaymentReceiptPreview {
  url: string;
  downloadUrl: string | null;
  contentType: string | null;
  uploadedAt?: string | null;
  uploadedBy?: string | null;
}

type ItemCancellationDestination = 'waste' | 'reuse';

/** Contra entrega is a collection promise, never the final tender. */
export function isCodAwaitingConfirmation(
  order: Pick<Order, 'payments'> | null | undefined,
): boolean {
  return !!order?.payments?.some(
    (payment) =>
      payment.state === 'pending' &&
      (payment.store_payment_method?.system_payment_method?.processing_mode ===
        'ON_DELIVERY' ||
        payment.store_payment_method?.system_payment_method?.type ===
          'cash_on_delivery'),
  );
}

/**
 * QUI-1001 — adónde lleva la pastilla de una línea en producción.
 *
 * El modal compartido lee `GET /store/production-orders/:id`, que lleva
 * `@IndustryModule('restaurant_ops_production')` y desde QUI-1001 es de
 * enforcement duro: fuera de restaurante responde 403. Por eso:
 *  - `modal`: la tienda tiene restaurante → modal de siempre.
 *  - `manufacturing`: solo Planta → detalle de `/admin/manufacturing/orders/:id`
 *    (misma fila de `production_orders`, API `store:manufacturing:orders:read`).
 *  - `null`: ninguna de las dos → la pastilla queda informativa, sin abrir nada.
 */
export type ProductionDetailTarget = 'modal' | 'manufacturing' | null;

export function productionDetailTarget(
  industries: readonly string[],
): ProductionDetailTarget {
  const scope = productionScopeFor(industries);
  return scope === 'restaurant' ? 'modal' : scope;
}

/**
 * Fase 2 (paso 8) — espejo de `requiresPaymentRegistration` del backend
 * (`order-action-policy.util.ts`): `pending_payment` con pago `pending` de
 * confirmación manual (todo lo que no es wallet/wompi ni ON_DELIVERY) o con
 * saldo parcial por cobrar. El personal REGISTRA por `flow/pay` (monto +
 * método), nunca confirma con un clic. UI advisory, API authoritative.
 *
 * QUI-1376 — también una orden ya enviada que se paga con datáfono al entregar:
 * si el cliente rechazó algo, se registra lo que de verdad se cobró.
 */
export function isManualPaymentPending(
  order:
    | (Pick<Order, 'state' | 'payments' | 'remaining_balance'> &
        Partial<Pick<Order, 'payment_form'>>)
    | null
    | undefined,
): boolean {
  if (order?.state === 'shipped') {
    return (
      order.payment_form !== '2' &&
      !!order.payments?.some(
        (payment) =>
          payment?.state === 'pending' &&
          payment.store_payment_method?.system_payment_method?.type === 'voucher',
      )
    );
  }
  if (!order || order.state !== 'pending_payment') return false;
  if (Number(order.remaining_balance ?? 0) > 0) return true;
  return !!order.payments?.some((payment) => {
    if (!payment || payment.state !== 'pending') return false;
    const system = payment.store_payment_method?.system_payment_method;
    if (!system || system.processing_mode === 'ON_DELIVERY') return false;
    return !['wallet', 'wompi', 'addi'].includes(system.type ?? '');
  });
}

/**
 * Cuotas tal como se muestran. En una orden cancelada ninguna queda por cobrar:
 * las canceladas antes de que la anulación tocara las cuotas siguen guardadas
 * como pendientes o vencidas y aquí se leen como canceladas. Las pagadas y las
 * condonadas conservan su estado.
 */
export function displayInstallments(
  order: Pick<Order, 'state' | 'order_installments'> | null | undefined,
): OrderInstallment[] {
  const installments = order?.order_installments ?? [];
  if (order?.state !== 'cancelled') return installments;
  return installments.map((row) =>
    row.state === 'pending' || row.state === 'partial' || row.state === 'overdue'
      ? { ...row, state: 'cancelled' as const, remaining_balance: 0 }
      : row,
  );
}

/**
 * Puerta común para ofrecer «Emitir factura electrónica» en el detalle de la
 * orden: la tienda emite en producción, el rol puede escribir facturas
 * (`invoicing:write`, el permiso de `POST store/invoicing/orders/:id/emit` y
 * `financial-accounts/:id/emit`) y la alerta fiscal de la orden lo permite.
 * permisos-roles F2: con solo `invoicing:read` (cajero, F1) el botón no se
 * ofrece, porque el clic respondería 403.
 */
export function isInvoiceEmitGateOpen(gate: {
  emissionLive: boolean;
  canWriteInvoices: boolean;
  fiscalAlertCode: string | null | undefined;
}): boolean {
  const code = gate.fiscalAlertCode;
  const emitAllowed = !code || resolveFiscalAlert(code).allowEmitInvoiceCta;
  return gate.emissionLive && gate.canWriteInvoices && emitAllowed;
}

/** Con división activa los importes quedan fijados (el backend responde 409 SPLIT_ACCOUNT_LOCKED al cambiarlos). */
export function isOrderSplitLocked(
  order: { active_financial_split_id?: number | null } | null | undefined,
): boolean {
  return !!order?.active_financial_split_id;
}

export function isOrderEligibleForSplitCreation(
  order: Order | null,
  hasRefunds = false,
): boolean {
  if (!order || order.active_financial_split_id) return false;
  if (['cancelled', 'refunded'].includes(order.state)) return false;
  if (
    order.payment_form === '2' ||
    order.credit_type ||
    order.order_installments?.length
  )
    return false;
  if (!order.order_items?.some((item) => item.cancelled_at == null))
    return false;
  if (
    order.payments?.some((payment) =>
      ['pending', 'refunded', 'partially_refunded', 'disputed'].includes(
        payment.state,
      ),
    )
  )
    return false;
  if (
    order.invoices?.some(
      (invoice) => !['cancelled', 'voided'].includes(invoice.status ?? ''),
    )
  )
    return false;
  if (hasRefunds) return false;
  // QUI-576 / M1 — lo saldado incluye la retención practicada por el cliente.
  const settled = sumSettledPayments(
    order.payments,
    CONFIRMED_PAYMENT_STATES_FE,
  );
  return Number(order.grand_total || 0) - settled > 0.01;
}

/**
 * Sin pago `pending` por confirmar y con saldo abierto (pagos asentados <
 * total, excepto venta a crédito). QUI-576 / M1: lo asentado es
 * `amount + withheld_amount`; la retención del cliente salda la orden.
 */
export function hasUnregisteredOrderBalance(
  order:
    | (Pick<Order, 'payment_form' | 'payments' | 'grand_total'> &
        Partial<Pick<Order, 'tip_amount' | 'refunds'>>)
    | null,
): boolean {
  if (!order || order.payment_form === '2') return false;
  const payments = order.payments ?? [];
  if (payments.some((payment) => payment?.state === 'pending')) return false;
  const owed = (Number(order.grand_total) || 0) - routeUndeliveredAmount(payments);
  return owed - paidTowardSale(order) >= 0.01;
}

export interface OrderWithholdingSettlement {
  lines: WithholdingDisplayLine[];
  withheld: number;
  received: number;
  pending: number;
}

/**
 * QUI-576 / M1 — Liquidación de una venta con retención practicada por el
 * cliente agente retenedor. `null` sin retención (la vista queda idéntica).
 * Total (intacto) · Retención (informativa, por tipo si se conoce) · Neto
 * recibido (Σ amount) · Saldo pendiente = total − Σ(amount + retención).
 */
export function buildOrderWithholdingSettlement(
  order: Pick<
    Order,
    'payments' | 'grand_total' | 'withholding_calculations'
  > | null,
): OrderWithholdingSettlement | null {
  if (!order) return null;
  const summary = summarizeOrderSettlement(order.payments);
  if (!(summary.withheld > 0)) return null;
  const total = Number(order.grand_total) || 0;
  return {
    lines: buildWithholdingDisplayLines(
      summary.withheld,
      order.withholding_calculations,
    ),
    withheld: summary.withheld,
    received: summary.received,
    pending: Math.max(0, Math.round((total - summary.settled) * 100) / 100),
  };
}

/** Mirror the backend's settled-payment gate; UI is advisory, API remains authoritative. */
export function isOrderItemCancellationPaid(
  order: Pick<Order, 'payments'> | null,
): boolean {
  return !!order?.payments?.some((payment) =>
    ['succeeded', 'captured', 'partially_refunded', 'refunded'].includes(
      payment.state,
    ),
  );
}

/**
 * QUI-1151: the order has appointments that cancelling it also cancels (the
 * pending or confirmed ones). The cancel modal says so before confirming.
 */
export function orderHasScheduledBookings(
  order: Pick<Order, 'bookings'> | null | undefined,
): boolean {
  return (order?.bookings ?? []).some(
    (booking) => booking.status === 'pending' || booking.status === 'confirmed',
  );
}

export function cancellationBody(
  reason: string,
  destination: ItemCancellationDestination,
  preparedFired: boolean,
): {
  reason: string;
  cancellation_type?: 'after_fire_reused' | 'after_fire_waste';
} {
  return preparedFired
    ? {
        reason,
        cancellation_type:
          destination === 'reuse' ? 'after_fire_reused' : 'after_fire_waste',
      }
    : { reason };
}

/**
 * Prefijo del modo del impuesto del envío (plan shipping-tax paso 15):
 * "Incluye" cuando el impuesto va dentro de `shipping_cost`,
 * "Base +" cuando se agregó encima. `null`/`undefined` (órdenes legacy
 * sin copia del modo) se leen como incluido: el régimen anterior era
 * solo-incluido. Pura para spec sin TestBed.
 */
export function shippingTaxModePrefix(
  isInclusive: unknown,
): 'Incluye' | 'Base +' {
  return isInclusive === false ? 'Base +' : 'Incluye';
}

/**
 * B13 (release-855) — `draft`/`pending_delivery` have no dedicated step in
 * `HAPPY_PATH`/`stateOrder`; without this alias their lifecycle index lookup
 * returns -1 and the stepper renders with nothing marked current. Index-only:
 * never rewrites the order's real state or any displayed label. Pure for
 * spec sin TestBed.
 */
export const LIFECYCLE_STATE_ALIASES: Partial<Record<OrderState, OrderState>> =
  {
    draft: 'created',
    pending_delivery: 'processing',
  };

export function lifecycleLookupState(state: OrderState): OrderState {
  return LIFECYCLE_STATE_ALIASES[state] ?? state;
}

/**
 * B16 (release-855) — kitchen state for an item: the in-flight row (pending/
 * in_preparation/ready) takes precedence over a terminal one, since a re-fire
 * after `delivered` must not hide behind the older terminal row. `items` is
 * pre-sorted desc by the backend include. Pure for spec sin TestBed.
 */
export function kitchenStateForItem(
  item: Pick<OrderItem, 'kitchen_ticket_items'>,
): { status: string; kitchen_ticket_id?: number; is_delivery_only?: boolean } | null {
  const items = item.kitchen_ticket_items;
  if (!items || items.length === 0) return null;
  const inFlight = items.find(
    (k) =>
      k.status === 'pending' ||
      k.status === 'in_preparation' ||
      k.status === 'ready',
  );
  if (inFlight) return inFlight;
  return items[0];
}

/**
 * order-truth-and-invoice-tz plan (Objetivo 3) — reemplaza los predicados
 * locales por ítem (el viejo `canDeliverItem` de B16, `canCancelItem`,
 * `canReverseDeliveredItem`, `canResendOrderItem`). La visibilidad de cada
 * botón de ítem viene ÚNICA Y EXCLUSIVAMENTE de `item.available_actions`
 * (backend `computeItemActions`, que SIEMPRE devuelve los 4 codes por
 * ítem: `deliver`/`cancel`/`reverse_delivered`/`resend`). Pura para spec
 * sin TestBed.
 */
export function isItemActionEnabled(
  item: Pick<OrderItem, 'available_actions'>,
  code: 'deliver' | 'cancel' | 'reverse_delivered' | 'resend',
): boolean {
  return !!item.available_actions?.some(
    (a) => a.code === code && a.enabled === true,
  );
}

/** Código de error/`reason` del backend cuando finalizar exige cobrar antes. */
export const ORD_FINISH_UNPAID_BALANCE_CODE = 'ORD_FINISH_UNPAID_BALANCE_001';

/**
 * Espejo EXACTO de `getUnpaidBalanceForFinish`
 * (`order-action-policy.util.ts`, backend): saldo por cobrar de una orden no
 * crédito para decidir si se puede finalizar. Solo calcula el MONTO; la señal
 * primaria de bloqueo es `available_actions.confirm_delivery.reason`.
 * Pura para spec sin TestBed.
 */
export function getUnpaidBalanceForFinish(
  order: Pick<
    Order,
    'grand_total' | 'remaining_balance' | 'payment_form' | 'payments'
  > &
    Partial<Pick<Order, 'tip_amount' | 'refunds'>>,
): number {
  if (order.payment_form === '2') return 0;
  if (order.grand_total === undefined || order.grand_total === null) return 0;
  const payments = order.payments ?? [];
  const grand = Number(order.grand_total) - routeUndeliveredAmount(payments);
  if (!(grand > 0)) return 0;
  const settledPayments = payments.filter((p) =>
    SETTLED_PAYMENT_STATES_FE.has(p.state),
  );
  if (settledPayments.length === 0) return grand;
  const owed = grand - paidTowardSale(order);
  // Reembolsar antes de entregar puede dejar centavos entre el total y lo devuelto.
  const removesLines = order.refunds?.some(
    (r) => r.state === 'completed' && r.refund_items?.some((i) => i.order_items?.cancelled_at),
  );
  if (owed <= (removesLines ? 0.05 : 0.01)) return 0;
  return Math.max(
    Number(order.remaining_balance ?? 0),
    Math.min(returnedChargesAmount(order), owed),
    0,
  );
}

/**
 * order-truth-and-invoice-tz plan (Objetivos 3/11/12) — mapea
 * `order.available_actions` (verdad única del backend, armada por
 * `buildOrderAvailableActions` en `orders.service.ts` a partir de los
 * predicados puros de `order-action-policy.util.ts`) a la configuración
 * presentational de cada botón: label/icono/variante/orden. La web YA NO
 * decide visibilidad ni habilitación propia — solo pinta lo que el backend
 * envía, con `enabled:false` como deshabilitado y `reason` como motivo
 * (tooltip). Ausencia de `available_actions` (respuesta vieja) devuelve
 * `[]`: nunca cae a un predicado local. Pura para spec sin TestBed.
 *
 * Codes recibidos del backend pero NO mapeados aquí a propósito (no son
 * parte de este arreglo de botones):
 * - `assign_shipping` / `ship_with_tracking`: viven en la sección
 *   `showShippingAssignment`/`canEditShipping`, una UI separada y
 *   preexistente — fuera de este paso del plan.
 * - `ready_for_pickup` cuando `order.state === 'processing'`: mismo code,
 *   pero ahí significa "listo para recoger" atado al `shipping_method.type`
 *   — vive en esa misma sección de envío, no en este arreglo. Solo se
 *   mapea su ocurrencia en `pending_payment`
 *   (`canReadyForPickupBeforePayment`).
 * - `fast_track`: checkbox standalone (`canFastTrack`), nunca un botón.
 */
export function buildOrderActionButtons(
  order: Pick<
    Order,
    'state' | 'delivery_type' | 'available_actions' | 'payments'
  >,
): OrderActionConfig[] {
  const backendActions: OrderAvailableAction[] | undefined =
    order.available_actions;
  if (!backendActions || backendActions.length === 0) return [];

  const delivery = order.delivery_type || 'direct_delivery';

  const BUTTON_IDS: Record<string, string> = {
    edit_order: 'edit-order',
    replace_credit_sale: 'replace-credit-sale',
    pay: 'pay',
    credit_payment: 'credit-payment',
    confirm_payment: 'confirm-payment',
    dispatch_order: 'dispatch-order',
    manual_ship: 'manual-ship',
    ready_for_pickup: 'manual-ready-pickup',
    direct_deliver: 'direct-deliver',
    collect_payment: 'ship',
    mark_delivered: 'deliver',
    confirm_delivery: 'finish',
    cancel_payment: 'cancel-payment',
    refund: 'refund',
    cancel: 'cancel',
    reactivate: 'reactivate',
  };

  const configFor = (
    code: string,
  ): {
    label: string;
    icon: string;
    variant: OrderActionConfig['variant'];
    weight: number;
  } | null => {
    switch (code) {
      case 'edit_order':
        return {
          label: 'Modificar Orden',
          icon: 'edit',
          variant: 'info',
          weight: 10,
        };
      case 'replace_credit_sale':
        return {
          label: 'Hacer venta nueva para este cliente',
          icon: 'shopping-cart',
          variant: 'primary',
          weight: 10,
        };
      case 'pay':
        return {
          label: isCodAwaitingConfirmation(order)
            ? 'Confirmar Pago'
            : 'Registrar Pago',
          icon: 'credit-card',
          variant: 'primary',
          weight: 20,
        };
      case 'credit_payment':
        return {
          label: 'Registrar Pago',
          icon: 'credit-card',
          variant: 'primary',
          weight: 20,
        };
      case 'confirm_payment':
        return {
          label: 'Confirmar Pago',
          icon: 'check-circle',
          variant: 'primary',
          weight: 20,
        };
      case 'dispatch_order':
        return {
          label: 'Despachar Orden',
          icon: 'truck',
          variant: 'primary',
          weight: 30,
        };
      case 'manual_ship':
        return {
          label: 'Despachar Orden',
          icon: 'truck',
          variant: 'primary',
          weight: 30,
        };
      case 'ready_for_pickup':
        // Ver nota de la función: solo la ocurrencia de `pending_payment`
        // pertenece a este arreglo de botones.
        if (order.state !== 'pending_payment') return null;
        return {
          label: 'Lista para recogida',
          icon: 'package',
          variant: 'primary',
          weight: 30,
        };
      case 'direct_deliver':
        return {
          label: 'Entregar directamente',
          icon: 'package-check',
          variant: 'warning',
          weight: 32,
        };
      case 'collect_payment':
        // Restaura el viejo boton "Pasar a Cobro" (commit cbebc40db8f): una
        // orden `processing` sin fulfillment (ni domicilio ni cocina) no
        // tiene otra via a `shipped`, donde `pay` vuelve a estar disponible.
        // Mismo id/handler que el `ship` original (`openShipModal`).
        return {
          label: 'Pasar a Cobro',
          icon: 'credit-card',
          variant: 'primary',
          weight: 30,
        };
      case 'mark_delivered': {
        const label =
          delivery === 'home_delivery'
            ? 'Marcar como Entregado'
            : delivery === 'pickup'
              ? 'Confirmar recogida en tienda'
              : 'Confirmar Entrega';
        const icon =
          delivery === 'home_delivery'
            ? 'package-check'
            : delivery === 'pickup'
              ? 'user-check'
              : 'check-circle';
        return { label, icon, variant: 'primary', weight: 40 };
      }
      case 'confirm_delivery':
        return {
          label: 'Finalizar Orden',
          icon: 'check-circle',
          variant: 'success',
          weight: 45,
        };
      case 'cancel_payment':
        return {
          label: 'Cancelar Pago',
          icon: 'credit-card',
          variant: 'warning',
          weight: 50,
        };
      case 'refund':
        return {
          label: 'Procesar Reembolso',
          icon: 'rotate-ccw',
          variant: 'warning',
          weight: 60,
        };
      case 'cancel':
        return {
          label: 'Cancelar Orden',
          icon: 'x-circle',
          variant: 'danger',
          weight: 90,
        };
      case 'reactivate':
        return {
          label: 'Reactivar Orden',
          icon: 'rotate-ccw',
          variant: 'warning',
          weight: 90,
        };
      default:
        return null;
    }
  };

  return backendActions
    .map((action) => {
      const cfg = configFor(action.code);
      if (!cfg) return null;
      return {
        weight: cfg.weight,
        button: {
          id: BUTTON_IDS[action.code] ?? action.code,
          label: cfg.label,
          icon: cfg.icon,
          variant: cfg.variant,
          enabled: action.enabled,
          reason: action.reason,
        } as OrderActionConfig,
      };
    })
    .filter(
      (entry): entry is { weight: number; button: OrderActionConfig } =>
        entry !== null,
    )
    .sort((a, b) => a.weight - b.weight)
    .map((entry) => entry.button);
}

/**
 * B3 (release-855) — a CREATE audit row is "the" order-creation row only
 * when its own `new_values.id` matches the order's real id. The backend's
 * `isCreateOperation` is a broad catch-all (nearly any non-update/delete
 * POST), so order sub-actions (e.g. a refund creation) also land as CREATE
 * rows sharing `resource: 'orders'` — those must NOT be deduped away as if
 * they were a repeated order-creation event. Pure for spec sin TestBed.
 */
export function isOrderCreateLog(
  log: any,
  orderId: number | null | undefined,
): boolean {
  const isCreate = log?.action?.toUpperCase?.() === 'CREATE';
  return !!isCreate && orderId != null && log?.new_values?.id === orderId;
}

/**
 * B3 (release-855) — `RefundState` values collide by name with real
 * `OrderState` values (`processing`, `cancelled`). A raw `state in
 * REFUND_STATE_LABELS` check alone can't tell "this row IS a refund" from
 * "this row is an order transition that happens to land on a state refunds
 * also use". Checks the audit row's own shape instead of the state string:
 * `metadata.flow_action==='refund'` (POST .../flow/refund) or an `order_id`
 * on `old_values`/`new_values` (only `refunds` rows have it — `orders`
 * snapshots have `.id`, never `.order_id`). Pure for spec sin TestBed.
 */
export function isRefundAuditRow(log: any): boolean {
  return (
    log?.metadata?.flow_action === 'refund' ||
    log?.new_values?.order_id != null ||
    log?.old_values?.order_id != null
  );
}

/**
 * B3 (release-855) — a truthy `new_values.state` does not prove a real
 * transition happened: a PATCH that returns a full order snapshot (e.g.
 * `deliverOrderItem`, or a generic notes/address edit) carries the SAME
 * `state` in both `old_values` and `new_values`. Without this gate those
 * rows got a transition label (e.g. "Pago Confirmado") applied anyway. A
 * FLOW-tagged row is always a real transition regardless of the old/new
 * diff (some flow ops don't echo `old_values`). Pure for spec sin TestBed.
 */
export function isConfirmedStateTransition(
  log: any,
  oldState: string | null | undefined,
  newState: string | null | undefined,
): boolean {
  return (
    log?.metadata?.method === 'FLOW' ||
    (oldState != null && oldState !== newState)
  );
}

/**
 * order-truth-and-invoice-tz plan, Step 7 — Spanish label for an
 * `OrderState` value. Extracted as a pure function so `formatStatus()`
 * (status badges, cancellation dialogs, legacy state-changed timeline rows)
 * and `orderEventLabel()` below (new `order_events`-backed timeline) share
 * ONE map instead of two copies drifting apart. Unknown values pass through
 * as-is. Pure for spec sin TestBed.
 */
export interface OrderServiceSessionSummary {
  id: number;
  status: string;
  opened_at: string;
  closed_at: string | null;
  station: { id: number; name: string; station_type: string } | null;
  service_name: string | null;
  subject_label: string | null;
  provider_name: string | null;
  customer_name?: string | null;
  intake?: Array<{ label: string; value: string }>;
}

export function orderStateLabel(status: string | null | undefined): string {
  if (!status) return 'Desconocido';
  const labels: Record<string, string> = {
    draft: 'Borrador',
    created: 'Creada',
    pending_payment: 'Pago Pendiente',
    processing: 'Procesando',
    shipped: 'Enviada',
    delivered: 'Entregada',
    cancelled: 'Cancelada',
    refunded: 'Reembolsada',
    finished: 'Finalizada',
  };
  return labels[status] || status;
}

/** Pagos por Wompi o Addi vigentes: cancelar la orden les pide devolverlos completos. */
export function wompiMoneyToReturn(order: Pick<Order, 'payments'> | null | undefined): number {
  return (order?.payments ?? [])
    .filter(
      (p) =>
        (p.state === 'succeeded' || p.state === 'captured') &&
        ['wompi', 'addi'].includes(p.store_payment_method?.system_payment_method?.type ?? ''),
    )
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
}

/**
 * Texto veraz del «Cancelar pago» según el estado en que se anula (espejo de
 * `OrderFlowService.cancelPayment`): `shipped`/`delivered` conservan su
 * estado; `pending_payment`/`processing` vuelven a «Creada». En ningún caso
 * se vuelve a descontar el stock ya entregado al cobrar de nuevo. Con propina
 * avisa que también se quita: el backend anula la que entró con el pago. A
 * crédito no avisa: allí la propina es parte de la deuda y se conserva. Pura,
 * para spec sin TestBed.
 */
export function cancelPaymentCopy(
  state: string | null | undefined,
  tipAmount?: number | string | null,
  paymentForm?: string | null,
): {
  confirm: string;
  success: string;
} {
  const keepsState = state === 'shipped' || state === 'delivered';
  const tip =
    Number(tipAmount ?? 0) > 0 && paymentForm !== '2'
      ? ' También se quitará la propina de este pago; si el cliente la mantiene, agrégala al cobrar de nuevo.'
      : '';
  if (keepsState) {
    return {
      confirm:
        '¿Estás seguro de cancelar el pago de esta orden? La orden conserva su estado y podrás registrar el pago de nuevo.' +
        tip,
      success:
        'Pago cancelado exitosamente. La orden conserva su estado; registra el pago de nuevo.',
    };
  }
  return {
    confirm:
      '¿Estás seguro de cancelar el pago de esta orden? La orden volverá al estado "Creada" y podrás registrar el pago de nuevo. Los productos ya entregados no se vuelven a descontar del inventario.' +
      tip,
    success:
      'Pago cancelado exitosamente. La orden ha vuelto a estado "Creada".',
  };
}

/** QUI-1489 — la finalizó sola la validación de su pago. Si lo validó una persona en
 * pantalla, su nombre ya sale como autor del cambio. */
function autoFinishedEventLabel(payload: OrderEvent['payload']): string | null {
  if (payload?.['auto_finished_by'] !== 'payment_validated') return null;
  const from = payload['validated_from'];
  const who =
    payload['validated_by'] === 'assistant'
      ? ' — lo validó el asistente'
      : from === 'vex'
        ? ' — lo validó una persona desde Vex'
        : from === 'whatsapp'
          ? ' — lo validó una persona desde WhatsApp'
          : '';
  return `Finalizada automáticamente al validar el pago${who}`;
}

/** QUI-1505 — desde qué pantalla se entregó; los eventos viejos no lo traen. */
function deliveredFromLabel(evt: Pick<OrderEvent, 'event_type' | 'payload'>): string | null {
  if (evt.event_type !== 'item_delivered' && evt.event_type !== 'kitchen_delivered') return null;
  const station = evt.payload?.['station_name'];
  const kitchen =
    typeof station === 'string' && station
      ? `Entregado desde cocina · ${station}`
      : 'Entregado desde cocina';
  if (evt.event_type === 'kitchen_delivered') return kitchen;
  switch (evt.payload?.['from']) {
    case 'kitchen':
      return kitchen;
    case 'table':
      return 'Entregado desde la mesa';
    case 'station':
      return 'Entregado desde la estación';
    case 'order':
      return 'Entregado desde la orden';
    default:
      return null;
  }
}

/**
 * order-truth-and-invoice-tz plan, Step 7 — deterministic label map by
 * `event_type` for the order_events-backed timeline (`legacy:false`). Pure:
 * takes the amount formatter as a parameter instead of reaching for
 * `CurrencyFormatService` directly, so it is testable without Angular DI —
 * same "pure for spec sin TestBed" convention as `isRefundAuditRow` above.
 * Unlike `getTimelineLabel` (audit_logs), this never needs the
 * `isRefundAuditRow` heuristic: `event_type` already says unambiguously
 * whether a row is a refund.
 */
export function orderEventLabel(
  evt: Pick<
    OrderEvent,
    'event_type' | 'from_state' | 'to_state' | 'amount' | 'payload'
  >,
  formatAmount: (amount: number | string | null | undefined) => string,
  /** Fecha en la zona horaria de la tienda (pedido programado). */
  formatDate?: (iso: string) => string,
): string {
  if (isLodgingDepositEvent(evt)) {
    return lodgingDepositEventLabel(evt, formatAmount);
  }
  const shippingOverride = shippingOverrideEventLabel(evt, formatAmount);
  if (shippingOverride) return shippingOverride;
  const priceOverride = itemPriceOverrideEventLabel(evt, formatAmount);
  if (priceOverride) return priceOverride;
  const auditLabel = auditEventLabel(
    evt,
    orderStateLabel,
    formatDate ? { date: formatDate } : undefined,
  );
  if (auditLabel) return auditLabel;
  if (evt.event_type === 'state_changed') {
    const autoFinished = autoFinishedEventLabel(evt.payload);
    if (autoFinished) return autoFinished;
    return `Estado: ${orderStateLabel(evt.from_state)} → ${orderStateLabel(evt.to_state)}`;
  }
  if (evt.event_type === 'payment_registered') {
    // QUI-1063 — pago que creó la aplicación del anticipo de la reserva.
    const depositLabel = lodgingDepositPaymentLabel(evt, formatAmount);
    if (depositLabel) return depositLabel;
    const amount = evt.amount != null ? formatAmount(evt.amount) : '';
    const rawMethod = evt.payload?.['method'];
    const method = typeof rawMethod === 'string' ? rawMethod : '';
    const suffix = [amount, method].filter(Boolean).join(' — ');
    return suffix ? `Pago registrado — ${suffix}` : 'Pago registrado';
  }
  if (evt.event_type === 'refund_created') {
    // QUI-1398 — qué se decidió con los intereses de la venta a crédito.
    const interest = refundEventInterestText(evt.payload, formatAmount);
    if (interest) return `Reembolso creado. ${interest}`;
  }
  if (evt.event_type === 'order_created_from_chat') {
    return 'Creada desde una conversación de WhatsApp';
  }
  if (evt.event_type === 'order_continued') {
    const to = evt.payload?.['to_order_number'];
    return to
      ? `Continúa en la orden ${to}`
      : `Viene de la orden ${evt.payload?.['from_order_number'] ?? ''}`.trim();
  }
  if (evt.event_type === 'invoice_issued') {
    const number = evt.payload?.['invoice_number'];
    return number ? `Factura emitida — ${number}` : 'Factura emitida';
  }
  if (evt.event_type === 'bookings_auto_released') {
    const ids = evt.payload?.['booking_ids'];
    const count = Array.isArray(ids) ? ids.length : 0;
    const what = count === 1 ? 'Reserva liberada' : `${count} reservas liberadas`;
    return evt.payload?.['reason'] === 'abandoned_plan_booking'
      ? `${what} por falta de pago`
      : `${what} al cancelar el pedido`;
  }
  if (evt.event_type === 'kitchen_fired') {
    const base =
      evt.payload?.['resend'] === true
        ? 'Reenviado a cocina'
        : 'Enviado a cocina';
    const itemIds = evt.payload?.['order_item_ids'];
    const count = Array.isArray(itemIds) ? itemIds.length : 0;
    if (count === 0) return base;
    return `${base} — ${count} ${count === 1 ? 'plato' : 'platos'}`;
  }
  if (evt.event_type === 'kitchen_corrected') return 'Comanda corregida';
  if (evt.event_type === 'item_ready') {
    // QUI-1366: primer paso de la entrega por KDS, de la estación al mesero.
    const station = evt.payload?.['station_name'];
    const product = evt.payload?.['product_name'];
    const base = `Listo en ${typeof station === 'string' && station ? station : 'barra'}`;
    return typeof product === 'string' && product ? `${base} — ${product}` : base;
  }
  if (evt.event_type === 'item_delivered' && evt.payload?.['automatic'] === true) {
    return 'Entregado automáticamente';
  }
  const deliveredFrom = deliveredFromLabel(evt);
  if (deliveredFrom) return deliveredFrom;
  if (
    evt.event_type === 'item_auto_delivery_failed' ||
    evt.event_type === 'item_awaiting_confirmation'
  ) {
    const base =
      evt.event_type === 'item_auto_delivery_failed'
        ? 'No se pudo entregar automáticamente'
        : awaitingDeliveryLabel(evt.payload?.['waits_for']);
    const product = evt.payload?.['product_name'];
    const reason = evt.payload?.['reason'];
    const named = typeof product === 'string' && product ? `${base} — ${product}` : base;
    return typeof reason === 'string' && reason ? `${named}: ${reason}` : named;
  }
  if (evt.event_type === 'payment_report_corrected') {
    const from_method = evt.payload?.['from_method'];
    const to_method = evt.payload?.['to_method'];
    const from_amount = evt.payload?.['from_amount'];
    const before = `${typeof from_method === 'string' ? `${from_method} ` : ''}${formatAmount(Number(from_amount) || 0)}`;
    const after = `${typeof to_method === 'string' ? `${to_method} ` : ''}${formatAmount(evt.amount)}`;
    return `Aviso de pago corregido: de ${before} a ${after}`;
  }
  if (evt.event_type === 'payment_cancelled' && evt.payload?.['reported'] === true) {
    return evt.payload['registered_as_payment_id'] != null
      ? 'Aviso de pago registrado por caja'
      : 'Aviso de pago anulado: caja registró la cuenta de otra forma';
  }
  if (evt.event_type === 'credit_debt_reduced') {
    return `La deuda bajó ${formatAmount(evt.amount)} por el producto cancelado`;
  }
  if (evt.event_type === 'balance_adjusted') {
    if (evt.payload?.['reason'] === 'partial_delivery_credit_note') {
      const note = `La deuda bajó ${formatAmount(evt.amount)} por la nota crédito ${evt.payload['credit_note_number']}`;
      return evt.payload['interest_unchanged'] ? `${note}. Los intereses de la venta no cambiaron` : note;
    }
    // QUI-1127: partial route delivery collected only the delivered value.
    const returnNumber = evt.payload?.['return_dispatch_number'];
    const base = `Saldo ajustado por entrega parcial: −${formatAmount(evt.amount)}`;
    return typeof returnNumber === 'string' && returnNumber
      ? `${base} — devolución ${returnNumber}`
      : base;
  }
  const labels: Partial<Record<OrderEventType, string>> = {
    payment_cancelled: 'Pago anulado',
    payment_receipt_uploaded: 'Comprobante de pago subido',
    payment_receipt_replaced: 'Comprobante de pago reemplazado (el anterior queda guardado)',
    refund_created: 'Reembolso creado',
    refund_resolved: 'Reembolso resuelto',
    refund_discounted: 'Devolución dejada como descuento',
    return_decided: 'Devolución registrada',
    replacement_delivered: 'Reposición entregada',
    replacement_cancelled: 'Ya no se repone',
    customer_changed: 'Cliente cambiado',
    item_delivered: 'Ítem entregado',
    item_cancelled: 'Ítem cancelado',
    item_outcome_explained: 'Aclaró qué pasó con un producto entregado',
    item_delivery_reverted: 'Entrega de ítem revertida',
    shipping_assigned: 'Envío asignado',
  };
  return labels[evt.event_type] ?? evt.event_type;
}

/**
 * order-truth-and-invoice-tz plan, Step 7 — actor text for a NEW
 * `order_events` row: the user's full name when there is one, otherwise a
 * fixed label by `actor_source`. `http` without a resolved user (should not
 * normally happen — `record()` only sets `actor_source:'http'` when the
 * request context had a user) still falls back to «Sistema» rather than a
 * blank string. Pure for spec sin TestBed.
 */
export function orderEventActorLabel(
  evt: Pick<OrderEvent, 'actor' | 'actor_source'> & Partial<Pick<OrderEvent, 'event_type'>>,
): string {
  const name = evt.actor?.name?.trim();
  if (name) return evt.actor?.type === 'customer' ? `${name} (cliente)` : name;
  // QUI-1357: no quedó guardado quién cambió el precio; no se le atribuye a nadie.
  if (evt.event_type === 'item_price_overridden') return 'persona sin registrar';
  const sourceLabels: Record<OrderEventSource, string> = {
    system: 'Sistema',
    webhook: 'Pasarela de pago',
    job: 'Proceso automático',
    listener: 'Cocina/Despacho',
    http: 'Sistema',
  };
  return sourceLabels[evt.actor_source] ?? 'Sistema';
}

/**
 * order-truth-and-invoice-tz plan, Step 7 — the «Reembolso» badge on a NEW
 * timeline row is driven ONLY by `event_type`, never by the
 * `isRefundAuditRow` string-sniffing heuristic (that heuristic exists
 * because legacy `audit_logs` rows have no closed event vocabulary; a closed
 * `order_events.event_type` doesn't need it). Pure for spec sin TestBed.
 */
export function isRefundOrderEvent(
  evt: Pick<OrderEvent, 'event_type'>,
): boolean {
  return (
    evt.event_type === 'refund_created' ||
    evt.event_type === 'refund_resolved' ||
    evt.event_type === 'refund_discounted'
  );
}

/**
 * Local alias for the refund state enum (`refunds_state_enum`). Mirrors the 7
 * values defined in `apps/backend/prisma/schema.prisma`. Kept local to this
 * component — if a second surface needs the same labels, extract to a shared
 * pipe/util (see plan Knowledge Gap "Centralized `refunds_state_enum`
 * translation").
 */
type RefundState =
  | 'requested'
  | 'pending_approval'
  | 'approved'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Vista de una tarjeta de factura: datos de presentación + contexto de emisión. */
export interface InvoiceCardView {
  /** `order`, `order-new` (orden sin factura vigente) o `acc-<id>`. */
  emitKey: string;
  accountId: number | null;
  accountInvoice: OrderAccountInvoice | null;
  notes: RelatedNote[];
  canCreditNote: boolean;
  emitMode: InvoiceCardEmitMode;
  data: InvoiceCardData;
}

import { RecordDocumentsComponent } from '../../../../../../shared/components/record-documents/record-documents.component';
import { OrderWithholdingCertificateComponent } from '../../components/order-withholding-certificate/order-withholding-certificate.component';
import { AccountingEntriesPanelComponent } from '../../../accounting/components/journal-entries/accounting-entries-panel/accounting-entries-panel.component';
import { PRINT_FORMATS_MENU_PATH } from '../../../../../../shared/constants/templates-module.constant';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { panelHour, prefersReducedMotion } from '../../../../../../shared/utils/panel-reading.util';
import { PanelClockPipe } from '../../../../../../shared/pipes/panel-clock.pipe';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';
import { mayHaveCharged, shippedBeforeFailing } from '../../../../../../core/utils/request-outcome.util';

/** QUI-1288 — `return_to` aceptado: ruta interna de la app, nunca otro host. */
export function isInternalReturnUrl(url: string | null | undefined): url is string {
  return (
    typeof url === 'string' &&
    url.startsWith('/') &&
    !url.startsWith('//') &&
    !url.includes('\\') &&
    !/^\/[^?#]*:/.test(url)
  );
}

@Component({
  selector: 'app-order-details-page',
  standalone: true,
  imports: [PanelClockPipe, PanelDatePipe, AppImageDirective, ProviderNamePipe, AccountingEntriesPanelComponent, ReceiptViewerComponent, PaymentReceiptUploadComponent, TransferMarkComponent, OrderAutoFinishNoteComponent, TablePaymentModalComponent,
    RecordDocumentsComponent,
    OrderWithholdingCertificateComponent,
    SplitAccountsPanelComponent,
    TransferTableModalComponent,
    RouterModule,
    ReactiveFormsModule,
    AlertBannerComponent,
    ReasonChipsComponent,
    ButtonComponent,
    StoreUserSelectComponent,
    CardComponent,
    IconComponent,
    RowActionsMenuComponent,
    StickyHeaderComponent,
    // T9p6 — `item.delivered_at | date:'short'` en el template requiere el
    // pipe explícito en `imports:`. Es standalone: meter CommonModule
    // arrastra todo el módulo y este componente no lo necesita para nada
    // más. NG8004 sale si falta.
    DatePipe,
    NgTemplateOutlet,
    ModalComponent,
    CurrencyPipe,
    ItemCancellationModalComponent,
    DeliveredItemCancellationComponent,
    OrderPaymentModalComponent,
    ReportPaymentLauncherComponent,
    OrderCouponSectionComponent,
    OrderPaymentSealComponent,
    OrderPaymentStatusBadgeComponent,
    OrderSummaryStripComponent,
    CreditInvoiceModalComponent,
    CustomerHolderCompletionModalComponent,
    OrderItemsEditModalComponent,
    PosCustomerTierModalComponent,
    OrderRefundModalComponent,
    OrderReturnDecisionsComponent,
    OrderMoneyRefundModalComponent,
    OrderCompleteModalComponent,
    PosCustomerModalComponent,
    InvoiceDetailComponent,
    InvoiceStatusCardComponent,
    SpinnerComponent,
    TimelineComponent,
    GenerateDispatchWizardComponent,
    DispatchMethodSelectorModalComponent,
    CourierNameModalComponent,
    DispatchBlockedModalComponent,
    CreditSurplusModalComponent,
    ShippingAddressModalComponent,
    ResendDishModalComponent,
    NgClass,
    SelectorComponent,
    ProductionOrderDetailModalComponent,
    BadgeComponent,
    UndeliveredReturnsComponent,
    ScheduledFulfillmentNoticeComponent,
    ScheduleExistingOrderModalComponent,
    OrderCancelRetentionComponent,
    TooltipComponent,
    CdkConnectedOverlay,
    CdkOverlayOrigin,
  ],
  templateUrl: './order-details-page.component.html',
  styleUrls: ['./order-details-page.component.css'],
})
export class OrderDetailsPageComponent {
  /** Guest checkout: contact typed at purchase (never written to the profile nor used to invoice). */
  protected readonly guestContact = computed(() => orderGuestContact(this.order()));
  protected readonly guestContactDiffTooltip = computed(() => {
    const differences = this.guestContact()?.differences ?? [];
    return `Datos escritos al comprar sin sesión. La ficha del cliente no se cambió. Difiere en: ${differences.join(', ')}.`;
  });
  private destroyRef = inject(DestroyRef);
  /** Se salió de la orden: lo que ya se despachó termina, sin recargarla. */
  private destroyed = false;
  private injector = inject(Injector);
  private vexiHosts = inject(VexiUiHostRegistry);
  orderId: string | null = null;
  order = signal<Order | null>(null);

  // QUI-1520 — sello de Vendix de esta orden; se vuelve a leer con cada relectura.
  private readonly sealsReader = inject(OrderPaymentSealsReader);
  private readonly transferMarksStore = inject(TransferMarksStore);
  private readonly paymentSeals = toSignal(
    toObservable(this.order).pipe(switchMap((order) => this.sealsReader.read(order ? [order] : []))),
    { initialValue: new Map<number, OrderPaymentSeal>() as ReadonlyMap<number, OrderPaymentSeal> },
  );
  readonly paymentSeal = computed(() => this.paymentSeals().get(Number(this.order()?.id)) ?? null);

  // QUI-1551 — estado de pago de la barra y de cada pago. Las marcas son las mismas que pinta
  // `app-transfer-mark`: una sola petición por orden, y solo si hay transferencias.
  private readonly transferMarks = toSignal(
    toObservable(this.order).pipe(
      switchMap((order) =>
        order?.payments?.some((p) => p.store_payment_method?.system_payment_method?.type === 'bank_transfer') &&
        this.authFacade.hasPermission(PAYMENTS_VIEW_PERMISSION)
          ? this.transferMarksStore.of(order)
          : of<TransferMark[]>([]),
      ),
    ),
    { initialValue: [] as TransferMark[] },
  );
  readonly paymentStatus = computed(() => orderPaymentStatus(this.order(), this.transferMarks()));
  /** Color del pago, igual al de la barra; el sello se ve aparte y no lo cambia. */
  readonly paymentStripTint = computed(() => {
    const status = this.paymentStatus();
    return status ? orderPaymentStatusView(status).tint : ORDER_PAYMENT_STATUS_VIEW.unpaid.tint;
  });
  protected readonly paymentNoteView = PAYMENT_NOTE_VIEW;
  readonly paymentRowsById = computed<ReadonlyMap<number, PaymentRowStatus>>(() => {
    const payments = this.order()?.payments ?? [];
    const marks = this.transferMarks();
    const seal = this.paymentSeal();
    return new Map(payments.map((payment) => [Number(payment.id), paymentRowStatus(payment, marks, seal)]));
  });
  /** Tinte del sello en la tarjeta de pago, por encima del fondo propio de `app-card` (clases literales para Tailwind). */
  readonly paymentSealCardTint = computed(() => {
    const seal = this.paymentSeal();
    if (!seal) return '';
    return seal.status === 'validated'
      ? '!bg-success/10 !border-success/25'
      : '!bg-error/15 !border-error/40';
  });
  readonly progressOpen = signal(false);

  // Tarjeta "Experiencia de compra" (solo lectura).
  readonly orderReview = computed(() => this.order()?.order_review ?? null);
  readonly reviewStars = [1, 2, 3, 4, 5];
  readonly reviewQuickTagLabel = computed(() => {
    const tag = this.orderReview()?.quick_tag;
    return tag ? ORDER_REVIEW_QUICK_TAG_LABELS[tag] : null;
  });
  readonly reviewSourceLabel = computed(() => {
    const source = this.orderReview()?.source;
    return source ? ORDER_REVIEW_SOURCE_LABELS[source] : null;
  });
  readonly reviewDateLabel = computed(() => {
    const review = this.orderReview();
    return review
      ? formatPanelDateTime(review.created_at, this.settingsFacade.timezone())
      : '';
  });

  // ── Host de Vexi ──────────────────────────────────────────────────────
  //
  // Same `orders` module key as the sales list: the two never mount together
  // (list vs `:id` are sibling routes), so the registry always points at the
  // screen actually on display. Read-only by choice — payments, refunds and
  // dispatches on this page go through their own validated flows, and driving
  // them blind from the chat would bypass the guards the page exists to show.
  private readonly vexiHostAdapter: VexiUiHost = {
    vexiModuleKey: 'orders',
    readScreen: () => {
      const order = this.order();
      const label = order
        ? `Orden ${order.order_number}${order.customer_alias ? ` de ${order.customer_alias}` : ''}`
        : null;
      return {
        module_key: 'orders',
        title: 'Detalle de orden',
        visible_count: order?.order_items?.length,
        selection: label,
        filters: order ? { state: order.state } : undefined,
        notes: this.isLoading()
          ? 'El detalle todavía está cargando.'
          : order
            ? `${label} en estado ${order.state}, con ${order.order_items?.length ?? 0} línea(s).`
            : 'El detalle todavía no cargó la orden.',
      };
    },
    refresh: () => {
      this.refreshOrder();
      return {
        status: 'ok' as const,
        message: 'Recargué el detalle de la orden.',
      };
    },
    whenReady: () => vexiWhenReady(() => this.isLoading()),
  };
  /**
   * QUI-886 — query params heredados del listado (página + filtros) para el
   * botón "Volver": se alimentan al sticky header vía `backQueryParams`.
   * `undefined` (deep-link sin params) = volver al listado limpio.
   */
  readonly listReturnQuery = signal<Record<string, string> | undefined>(
    undefined,
  );
  /**
   * QUI-1288 — ruta del «Volver». Por defecto el listado; si se llegó desde el
   * detalle de una sesión de caja (`return_to`), esa pantalla con la sesión.
   */
  readonly backRoute = signal('/admin/orders');
  /** QUI-1374 — `return_to` manda; el listado solo es el respaldo. */
  readonly backExplicit = signal(false);
  /**
   * C.9 CP-pos-exclusive-tax-double-charge — entrada del diccionario de alerta
   * fiscal para el `fiscal_alert_code` de la orden; `null` = sin banner. El
   * copy del banner se deriva de aquí, nunca de texto fijo en la plantilla.
   */
  readonly fiscalAlert = computed<FiscalAlertEntry | null>(() => {
    const code = this.order()?.fiscal_alert_code;
    if (!code) return null;
    const alert = resolveFiscalAlert(code);
    // Con división activa la orden principal es informativa: no se ofrece
    // emitir su factura desde el banner.
    if (
      this.order()?.active_financial_split_id &&
      alert.action.kind === 'emit-invoice'
    ) {
      return null;
    }
    return alert;
  });
  readonly appliedTierSummary = computed(() => {
    const order = this.order();
    const groups = new Map<
      string,
      { name: string; total: number; count: number }
    >();
    for (const item of order?.order_items ?? []) {
      const name = item.applied_price_tier_name_snapshot;
      if (!name) continue;
      const current = groups.get(name) ?? { name, total: 0, count: 0 };
      current.total += Number(item.final_total_price ?? item.total_price ?? 0);
      current.count += 1;
      groups.set(name, current);
    }
    return Array.from(groups.values());
  });
  /**
   * Release-853 paso 10 — Subtotal BRUTO del Resumen de Pago: Σ de las
   * líneas ACTIVAS en bruto (`final_total_price ?? total_price`). Las
   * canceladas siguen visibles para auditoría, pero ya no se cobran. El IVA
   * va incluido, no suma; el persistido `subtotal_amount` puede traer otra
   * base según el canal que creó la orden.
   */
  readonly grossSubtotal = computed(() =>
    (this.order()?.order_items ?? [])
      .filter((item) => item.cancelled_at == null)
      .reduce(
        (sum, item) =>
          sum + Number(item.final_total_price ?? item.total_price ?? 0),
        0,
      ),
  );

  /**
   * Totales leídos de lo persistido: subtotal SIN impuesto, descuento,
   * impuesto por tipo. `null` = el API no lo envió (rol cocina o backend
   * anterior) y el resumen cae al desglose en bruto de siempre.
   */
  readonly totalsBreakdown = computed(
    () => this.order()?.totals_breakdown ?? null,
  );

  // ── Discount snapshots (read-only from order; never recalculated) ──
  readonly appliedPromotions = computed(() =>
    (this.order()?.order_promotions ?? []).map((op) => ({
      id: op.id,
      promotion_id: op.promotion_id,
      name: op.promotions?.name ?? `Promoción #${op.promotion_id}`,
      code: op.promotions?.code ?? null,
      type: op.promotions?.type ?? null,
      scope: op.promotions?.scope ?? null,
      discount_amount: Number(op.discount_amount || 0),
    })),
  );

  readonly appliedCoupons = computed(() => {
    const order = this.order();
    if (!order) return [];
    const uses = order.coupon_uses ?? [];
    if (uses.length > 0) {
      return uses.map((cu) => ({
        id: cu.id,
        coupon_id: cu.coupon_id,
        code: cu.coupon?.code ?? order.coupon_code ?? `CUP-${cu.coupon_id}`,
        name: cu.coupon?.name ?? order.coupon?.name ?? null,
        discount_applied: Number(cu.discount_applied || 0),
        // QUI-650 — el porcentual se informa como tal ("Cupón 10 %"), no como
        // un monto fijo en pesos.
        percent:
          cu.coupon?.discount_type === 'PERCENTAGE' &&
          cu.coupon?.discount_value != null
            ? Number(cu.coupon.discount_value).toLocaleString('es-CO')
            : null,
      }));
    }
    const pendingCode = (order.coupon?.code ?? order.coupon_code ?? '').trim();
    if (!pendingCode && order.coupon_id == null) return [];
    if (isPromotionCodeOrder(order)) return [];
    const promoSum = (order.order_promotions ?? []).reduce(
      (sum, op) => sum + Number(op.discount_amount || 0),
      0,
    );
    const activeItems = (order.order_items ?? []).filter(
      (i) => i.cancelled_at == null,
    );
    let totalGrossDiscount = Number(order.discount_amount || 0);
    if (activeItems.length > 0 && order.subtotal_amount != null) {
      const preGross = activeItems.reduce(
        (sum, i) => sum + Number(i.final_total_price ?? i.total_price ?? 0),
        0,
      );
      const postGross =
        Number(order.subtotal_amount || 0) -
        Number(order.discount_amount || 0) +
        Number(order.tax_amount || 0);
      const computedGross = Math.round((preGross - postGross) * 100) / 100;
      if (computedGross > 0) {
        totalGrossDiscount = computedGross;
      }
    }
    const derivedDiscount = Math.max(
      0,
      Math.round((totalGrossDiscount - promoSum) * 100) / 100,
    );
    const c = order.coupon;
    return [
      {
        id: order.coupon_id ?? 0,
        coupon_id: order.coupon_id ?? 0,
        code: pendingCode || `CUP-${order.coupon_id}`,
        name: c?.name ?? null,
        discount_applied: derivedDiscount,
        percent:
          c?.discount_type === 'PERCENTAGE' && c?.discount_value != null
            ? Number(c.discount_value).toLocaleString('es-CO')
            : null,
      },
    ];
  });

  /** V16 — cada descuento una sola vez, y entre todos suman lo que baja el total. */
  readonly discountRows = computed(() => {
    const order = this.order();
    return orderDiscountRows(
      {
        subtotal: Number(order?.subtotal_amount) || 0,
        discount: Number(order?.discount_amount) || 0,
        tax: Number(order?.tax_amount) || 0,
      },
      this.appliedPromotions().map((p) => p.discount_amount),
      this.appliedCoupons().map((c) => c.discount_applied),
      !this.totalsBreakdown(),
    );
  });

  readonly isApplyingCoupon = signal<boolean>(false);
  readonly couponError = signal<string | null>(null);

  readonly canEditCoupon = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    if (order.active_financial_split_id) return false;
    if (this.invoiceLocked()) return false;
    if (!['draft', 'created', 'pending_payment'].includes(order.state)) {
      return false;
    }
    if (
      order.payment_form === '2' &&
      (order.order_installments?.length ?? 0) > 0
    ) {
      return false;
    }
    const settled = sumSettledPayments(order.payments);
    const total = Number(order.grand_total) || 0;
    if (settled > 0 && total > 0 && settled >= total - 0.009) return false;
    return (order.order_items ?? []).some((i) => i.cancelled_at == null);
  });

  readonly hasDiscountSnapshot = computed(
    () =>
      this.appliedPromotions().length > 0 || this.appliedCoupons().length > 0,
  );

  // ── CP-REFUND-FLOW-REDESIGN paso 8: neto derivado + cobertura ──

  /**
   * Cruce `orderRefunds().refund_items` → qty comprometida por línea.
   * Cuenta estados que reservan techo (`completed`/`pending_approval`/
   * `processing`, mismo conjunto que el ledger del backend): es el fallback
   * cuando `refundCoverage()` aún no cargó o el endpoint falló.
   */
  readonly refundedQtyByLine = computed(() => {
    const byLine = new Map<number, number>();
    for (const refund of this.orderRefunds()) {
      if (
        !['completed', 'pending_approval', 'processing'].includes(refund.state)
      )
        continue;
      for (const ri of refund.refund_items ?? []) {
        byLine.set(
          ri.order_item_id,
          (byLine.get(ri.order_item_id) ?? 0) + (Number(ri.quantity) || 0),
        );
      }
    }
    return byLine;
  });

  readonly coverageByLine = computed(() => {
    const byLine = new Map<number, RefundCoverageLine>();
    for (const line of this.refundCoverage()?.lines ?? []) {
      byLine.set(line.order_item_id, line);
    }
    return byLine;
  });

  /**
   * Dinero efectivamente devuelto: solo refunds `completed` (los pendientes
   * aún no movieron dinero, así que no restan del Neto). El neto es derivado,
   * no persistido.
   */
  readonly totalRefunded = computed(() => {
    const sum = this.orderRefunds()
      .filter((r) => r.state === 'completed')
      .reduce((acc, r) => acc + (Number(r.amount) || 0), 0);
    return Math.round(sum * 100) / 100;
  });

  /** QUI-1398 — intereses devueltos: van aparte, porque el total de la venta no los incluye. */
  readonly interestRefunded = computed(() => {
    const cents = this.orderRefunds()
      .filter((r) => r.state === 'completed')
      .reduce((acc, r) => acc + Math.round((Number(r.interest_refund) || 0) * 100), 0);
    return cents / 100;
  });

  /** Lo devuelto que ya salió del total guardado (productos devueltos sin entregar). */
  readonly refundedOutOfTotal = computed(() => refundedOutOfTotal(this.orderRefunds()));

  /** Total antes de devolver: Total − Reembolsado = Neto. No cambia lo guardado. */
  readonly soldTotal = computed(() =>
    orderSoldTotal(Number(this.order()?.grand_total) || 0, this.orderRefunds()),
  );

  /** QUI-1397 — lo devuelto que el cliente sigue debiendo: no baja el neto. */
  readonly refundedOwed = computed(() =>
    refundedStillOwed(this.orderRefunds(), this.order()?.state),
  );

  /** Lo que quedó debiendo ya no se debe: el pedido no tiene saldo. */
  readonly refundedOwedSettled = computed(
    () =>
      this.refundedOwed() > 0 &&
      this.order()?.remaining_balance != null &&
      this.remainingBalance() <= 0,
  );

  /** Lo devuelto que sí baja el neto. */
  readonly refundedOffSale = computed(
    () => Math.round((this.totalRefunded() - this.refundedOwed()) * 100) / 100,
  );

  /** Neto derivado: lo facturado menos lo devuelto. Nunca negativo. */
  readonly netTotal = computed(() => {
    const gross = Number(this.order()?.grand_total) || 0;
    return orderNetTotal(gross, this.orderRefunds(), this.order()?.state);
  });

  /**
   * QUI-1300 — propina que falta por devolver (cobrada menos la ya devuelta
   * en reembolsos completados o en curso). Abre el reembolso solo de propina
   * aunque todas las líneas ya estén devueltas.
   */
  readonly refundTipPending = computed(() =>
    pendingRefundTip(this.order()?.tip_amount, this.orderRefunds()),
  );

  /**
   * ¿Queda saldo reembolsable? Guarda del wizard: al menos una línea con
   * saldo o propina pendiente por devolver (QUI-1300).
   */
  readonly hasRefundableBalance = computed(() => {
    const order = this.order();
    if (!order) return false;
    // QUI-1210 S4.2 — also before delivery when the order is fully paid.
    if (!isOrderRefundableNow(order)) return false;
    return (
      (order.order_items ?? []).some(
        (item) => this.lineRefundRemaining(item) > 0,
      ) || this.refundTipPending() > 0
    );
  });

  /**
   * QUI-1402 — entregado sin nada pagado (a crédito): no hay dinero por devolver, pero se
   * puede reponer o el cliente lo puede asumir.
   */
  readonly returnMoneyBlockedReason = computed<string | null>(() => {
    const order = this.order();
    const has_money = (order?.payments ?? []).some((payment) =>
      ['succeeded', 'captured', 'partially_refunded'].includes(payment.state),
    );
    return has_money || Number(order?.total_paid ?? 0) > 0
      ? null
      : 'El pedido no tiene dinero por devolver.';
  });
  readonly canDecideReturns = computed(
    () =>
      !['cancelled', 'refunded'].includes(String(this.order()?.state)) &&
      this.hasNamedPermission('store:orders:order_flow:create'),
  );
  /** Para releer las decisiones cuando la orden cambia. */
  readonly returnDecisionsTick = signal(0);

  /** Aviso obligatorio FE→NC del paso 7 (`null` = sin FE aceptada descubierta). */
  readonly feNotice = computed(() => this.refundCoverage()?.fe_notice ?? null);
  orderRefunds = signal<RefundRecord[]>([]);
  /**
   * CP-REFUND-FLOW-REDESIGN paso 8 — cobertura refund↔NC por línea
   * (`GET .../flow/refund/coverage`, paso 7). Fuente primaria de badges de
   * línea, guardas de saldo y banner FE→NC. `null` = aún no cargada o el
   * endpoint falló: todo degrada al cruce local `orderRefunds()`.
   */
  refundCoverage = signal<RefundCoverageResult | null>(null);
  /**
   * Bug 4 — dispatch notes (remisiones) generated from this order, loaded from
   * `GET /store/dispatch-notes/by-order/:orderId`. Drives the
   * "Despacho / Remisiones" traceability card.
   */
  dispatchNotes = signal<DispatchNote[]>([]);

  /**
   * QUI-1127 fase 2 — $0 replacement of a partial-delivery return annexed to
   * this order: listed for traceability only (no totals, payments or state).
   */
  isReplacementNote(note: DispatchNote): boolean {
    return isReplacementNote(note);
  }
  /** La carga de remisiones falló: la tarjeta muestra el aviso y «Reintentar». */
  dispatchNotesError = signal(false);
  /** Etiqueta en español del estado de una cita (no el valor crudo). */
  readonly bookingStatusLabel = bookingStatusLabel;
  /** QUI-1152 — a date-only booking without a chosen time shows no «00:00 – 00:00». */
  readonly isTimelessBooking = isTimelessBooking;
  private rawTimeline = signal<any[]>([]);
  /**
   * order-truth-and-invoice-tz plan, Step 7 — mirrors
   * `OrderTimelineResponse.legacy`. `true` (the safe default before the
   * timeline loads) means `rawTimeline()` holds raw `audit_logs` rows
   * (today's shape); `false` means it holds `OrderEvent[]`.
   */
  private timelineLegacy = signal<boolean>(true);
  readonly isLegacyTimeline = computed<boolean>(() => this.timelineLegacy());
  /** QUI-1312 — orden armada desde un chat: origen y forma de pago acordada. */
  readonly chatOrigin = computed(() =>
    this.timelineLegacy() ? null : orderChatOrigin(this.rawTimeline()),
  );
  readonly chatAgreedPayment = computed(() => {
    const origin = this.chatOrigin();
    return origin
      ? agreedPaymentLabel(origin, (amount) => this.currencyService.format(amount))
      : '';
  });
  /** Un solo método acordado se propone al cobrar; dividido, lo elige la persona. */
  readonly chatAgreedMethodId = computed(() => {
    const agreed = this.chatOrigin()?.agreed ?? [];
    return agreed.length === 1 ? agreed[0].methodId : null;
  });
  isLoading = signal(false);
  error = signal<string | null>(null);

  // Role check
  isPrivilegedUser = signal(false);

  // Flow modal visibility signals
  showPayModal = signal(false);
  /** QUI-650: modal de edición de ítems de la orden. */
  showItemsEditModal = signal(false);
  /** Último error del cobro del modal; el modal lo mapea a mensaje inline. */
  payModalError = signal<unknown>(null);
  showShipModal = signal(false);
  showDeliverModal = signal(false);
  showCancelModal = signal(false);

  // ── T13 (QUI-995): production linked to the sale ──

  /** Production order whose shared detail modal is open. */
  readonly productionDetailId = signal<number | null>(null);
  readonly showProductionDetail = signal(false);

  /** QUI-1014: color of the order-level production pill (shared state scale). */
  readonly orderProductionVariant = computed<BadgeVariant>(() =>
    orderProductionStatusVariant(this.order()?.production_status),
  );

  /** Order-level production state; null when the sale has no production. */
  readonly productionStatusLabel = computed<string | null>(() => {
    switch (this.order()?.production_status) {
      case 'completed':
        return 'Producción finalizada, lista para entrega';
      case 'in_progress':
        return 'En producción';
      case 'pending':
        return 'Producción pendiente';
      default:
        return null;
    }
  });

  /**
   * S23 — "Enviar a cocina" of a scheduled order lives here (the agenda is
   * read-only). Same endpoint the agenda used; the pending count comes from the
   * backend (`kitchenPendingItemsWhere`), never recomputed here.
   */
  readonly sendingScheduledToKitchen = signal(false);
  readonly canSendScheduledToKitchen = computed(() => {
    const o = this.order();
    const kitchen = o?.scheduled_kitchen;
    return (
      !!kitchen &&
      kitchen.pending_item_count > 0 &&
      !['cancelled', 'refunded', 'finished'].includes(String(o?.state)) &&
      this.hasNamedPermission('store:scheduled_orders:update')
    );
  });

  sendScheduledToKitchen(): void {
    const kitchen = this.order()?.scheduled_kitchen;
    if (!kitchen || this.sendingScheduledToKitchen()) return;
    this.sendingScheduledToKitchen.set(true);
    this.http
      .post(`${environment.apiUrl}/store/scheduled-orders/${kitchen.schedule_id}/send-to-kitchen`, {})
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.sendingScheduledToKitchen.set(false);
          this.toastService.success('Pedido enviado a cocina');
          this.refreshOrder();
        },
        error: (err: unknown) => {
          this.sendingScheduledToKitchen.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  /**
   * QUI-1012 — «Programar entrega» for a sale made without a schedule. Only
   * when the store uses scheduled orders (industry + setting), the order is
   * still open (the backend's `SCHEDULABLE_ORDER_STATES`) and has no schedule
   * yet (a scheduled one is moved from the agenda). The server re-validates
   * all of it plus slot capacity and lead time.
   */
  private readonly menuFilter = inject(MenuFilterService);
  readonly showScheduleExistingModal = signal(false);
  readonly canScheduleExistingOrder = computed(() =>
    canScheduleExistingOrder(this.order(), {
      storeUsesScheduledOrders:
        this.settingsFacade.settings()?.scheduled_orders?.enabled === true &&
        this.menuFilter.industryAllowsModule('orders_scheduled'),
      canCreate: this.hasNamedPermission('store:scheduled_orders:create'),
    }),
  );

  /** Dishes still on the KDS: the modal warns that scheduling does not pull them. */
  readonly scheduleExistingKitchenActive = computed(() => hasActiveKitchenItems(this.order()));

  /** A scheduled order is delivered to someone: ask for the customer first. */
  async openScheduleExistingOrder(): Promise<void> {
    const order = this.order();
    if (!order) return;
    if (order.customer_id == null) {
      const assign = await this.dialogService.confirm({
        title: 'Asigna un cliente',
        message:
          'Para programar la entrega la orden necesita un cliente: a quién se entrega y a quién se le recuerda. Asígnalo y vuelve a «Programar entrega».',
        confirmText: 'Asignar cliente',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      });
      if (assign) await this.openChangeCustomer();
      return;
    }
    this.showScheduleExistingModal.set(true);
  }

  onExistingOrderScheduled(): void {
    this.showScheduleExistingModal.set(false);
    this.refreshOrder();
  }

  /** Suggestion for finished production on cancel; null = no question. */
  readonly cancelProductionSuggestion = computed<ProductionDisposition | null>(
    () => this.order()?.production_cancel_suggestion ?? null,
  );

  /**
   * Choice shown in the cancel modal. Non-blocking: it always holds a value
   * (the suggestion, or release) so the cancel never waits on it.
   */
  readonly cancelProductionDisposition = signal<ProductionDisposition>('release');

  /** S6 — one row per completed production order of the sale. */
  readonly cancelProductionItems = computed<ProductionCancelItem[]>(
    () =>
      (this.order() as (Order & { production_cancel_items?: ProductionCancelItem[] }) | null)
        ?.production_cancel_items ?? [],
  );

  /** S6 — choice per production order id; every row opens on "Liberar". */
  readonly cancelProductionChoices = signal<Record<number, ProductionDisposition>>({});

  readonly productionDispositionOptions: {
    value: ProductionDisposition;
    label: string;
    description: string;
  }[] = [
    {
      value: 'release',
      label: 'Liberar al stock',
      description: 'Lo producido queda disponible para otras ventas.',
    },
    {
      value: 'waste',
      label: 'Dar de baja como merma',
      description: 'Lo producido sale del stock como merma.',
    },
  ];

  productionStatusText(po: OrderItemProductionOrder): string {
    return ProductionOrdersService.statusLabelSafe(po.status);
  }

  /**
   * Variante del badge compartido (`app-badge`) del chip de la orden de
   * producción: la escala única de estados (QUI-1014, `status-tone.util`):
   * en espera neutro, en producción ámbar, finalizada verde, cancelada roja.
   * Tokens remapeados del tema, legibles en claro y oscuro (contraste AA).
   */
  productionStatusVariant(po: OrderItemProductionOrder): BadgeVariant {
    return ProductionOrdersService.statusBadgeVariant(po.status);
  }

  /**
   * SSE `order.production_status_changed`: actualiza el estado de la orden de
   * producción en las líneas de la orden abierta (el filtro por `order_id` ya
   * lo hizo `OrderDetailSseService`).
   */
  applyProductionOrderEvent(raw: unknown): void {
    const data = raw as { production_order_id?: unknown; status?: unknown } | null;
    const id = Number(data?.production_order_id);
    const status = data?.status;
    if (!Number.isFinite(id) || typeof status !== 'string') return;
    this.order.update((o) => (o ? applyProductionOrderStatus(o, id, status) : o));
  }

  /** QUI-1001 — ver {@link productionDetailTarget}. */
  readonly productionDetailTarget = computed<ProductionDetailTarget>(() =>
    productionDetailTarget(this.authFacade.storeIndustries()),
  );

  openProductionDetail(po: OrderItemProductionOrder): void {
    switch (this.productionDetailTarget()) {
      case 'modal':
        this.productionDetailId.set(po.id);
        this.showProductionDetail.set(true);
        return;
      case 'manufacturing':
        this.router.navigate(['/admin/manufacturing/orders', po.id]);
        return;
      default:
        // Sin restaurante ni Planta: la API respondería 403; no se abre nada.
        return;
    }
  }

  selectProductionDisposition(value: ProductionDisposition): void {
    if (this.isProcessingAction()) return;
    this.cancelProductionDisposition.set(value);
  }

  selectProductionChoice(productionOrderId: number, value: ProductionDisposition): void {
    if (this.isProcessingAction()) return;
    this.cancelProductionChoices.update((c) => ({ ...c, [productionOrderId]: value }));
  }

  productionChoiceFor(productionOrderId: number): ProductionDisposition {
    return this.cancelProductionChoices()[productionOrderId] ?? 'release';
  }
  /**
   * Plan refund-gateway-dispatch-fix (Step C.1): true while the manual
   * refund-resolution modal is open. The refund being resolved lives in
   * {@link resolveRefundContext} (non-null only when this modal is open).
   */
  showResolveRefundModal = signal(false);
  resolveRefundContext = signal<RefundRecord | null>(null);
  showReactivateModal = signal(false);
  /** QUI-1365: con «Permitir sobreventa», la falta de stock no frena reactivar. */
  readonly reactivateAllowsOversell = computed(
    () => this.settingsFacade.settings()?.inventory?.allow_negative_stock === true,
  );
  showRefundModal = signal(false);

  /** QUI-1397 — «Dejar como descuento» lo que una devolución quedó debiendo. */
  readonly showMoneyRefundModal = signal(false);
  readonly moneyRefundDebt = signal<MoneyRefundDebt | null>(null);
  /** Devoluciones que dejaron deuda, por id de reembolso. Las calcula el servidor. */
  readonly moneyRefundDebts = signal<ReadonlyMap<number, MoneyRefundOptions['debts'][number]>>(
    new Map(),
  );
  /** QUI-1300 — id del reembolso cuyo tiquete se está imprimiendo. */
  printingRefundId = signal<number | null>(null);
  showPaymentReceiptModal = signal(false);
  showDispatchModal = signal(false);
  /** Chooser modal: "con remisión" vs "sin remisión" (single dispatch entry). */
  showDispatchSelector = signal(false);
  /** Formas de despacho activas en la tienda que además puede usar esta persona. */
  readonly enabledDispatchMethods = injectOrderDispatchMethods();
  /** Courier-name modal: asked on "Entrega completa" before directFullDelivery. */
  showCourierNameModal = signal(false);
  /** «Aún no se puede despachar»: qué platos faltan en cocina. */
  readonly dispatchBlock = signal<DispatchBlock | null>(null);
  private readonly dishesPolicy = computed(() =>
    deliverDishesPolicy(this.settingsFacade.settings()),
  );
  /** Qué pasará con los platos y el tiquete al confirmar la entrega completa. */
  readonly deliveryNotice = computed(() => {
    const order = this.order();
    return dispatchDishesNotice(
      order,
      this.dishesPolicy(),
      this.dispatchTicketPrint.announcesOnDispatch(order),
    );
  });
  /**
   * Post-generación de remisión: modal "Remisión generada" cuando la remisión
   * quedó asignada a una ruta (planilla). Ofrece navegar a la remisión o a la
   * ruta. Cuando NO hay ruta, se usa el `dialogService.confirm` clásico (solo
   * "Ver remisión"). El contexto guarda el id de la remisión y, si aplica, el
   * id de la ruta activa para construir la navegación.
   */
  showDispatchGeneratedModal = signal(false);
  dispatchGeneratedContext = signal<{
    dispatchNoteId: number;
    routeId: number | null;
    /** En borrador todavía no se ha despachado nada. */
    draft: boolean;
  }>({
    dispatchNoteId: 0,
    routeId: null,
    draft: false,
  });
  readonly draftNoteSaved = DRAFT_NOTE_SAVED;
  /** A3-edit: modal de captura de dirección de envío en página. */
  showShippingAddressModal = signal(false);
  /** True mientras se persiste la dirección (POST address + PATCH order). */
  savingShippingAddress = signal(false);
  /**
   * ID de la dirección en edición. `null` = modo crear (POST). No-null = modo
   * editar (`PATCH /store/addresses/:id`). Alimenta el binding `[addressId]`
   * del modal y disambigua el output a escuchar.
   */
  editingAddressId = signal<number | null>(null);
  /**
   * Dirección existente mapeada a `AddressPayload` para prefill el modal en
   * modo editar. `null` en modo crear.
   */
  editingInitialAddress = signal<AddressPayload | null>(null);
  /** Cambio de titular: PATCH en vuelo. */
  changingCustomer = signal(false);
  /**
   * QUI-1320 — «Cambiar cliente» abre el modal de elegir o crear cliente del
   * POS (`app-pos-customer-modal`): buscar, crear solo con el nombre (o la
   * creación completa con dirección) o volver a Consumidor final.
   */
  showTitularSearchModal = signal(false);

  // Processing state
  isProcessingAction = signal(false);
  // Plan KDS fire-flows (F3): loading flag for the manual fire button.
  isSendingToKitchen = signal(false);
  /**
   * Plan KDS fire-flows (F3): set of `order_item.id` the operator has
   * checked for selective fire. Empty by default — when empty the fire
   * action falls back to "all pending" (todo-o-nada legacy behaviour).
   */
  readonly selectedKitchenItemIds = signal<Set<number>>(new Set<number>());
  /**
   * Plan KDS fire-flows (F3): loading flag for the batch fire action.
   * Mirrors `isSendingToKitchen` (kept as a backward-compat alias) so the
   * template can bind a single, clearly-named signal.
   */
  readonly isFiringKitchen = this.isSendingToKitchen;
  /**
   * Items on the current order that are `prepared`, not flagged
   * `skip_kds`, and have no kitchen_ticket_items yet (i.e. the
   * auto-fire did not catch them, or the order predates the
   * auto-fire path). The detail page renders the selective
   * "Enviar a cocina" UI only when this is non-empty.
   */
  readonly pendingKitchenItems = computed<OrderItem[]>(() => {
    const waiting = new Set(this.unfiredKitchenItems().map((it) => it.id));
    // QUI-1507 — cocina física e híbrida: también lo que solo va en la comanda.
    for (const id of this.order()?.kitchen_paper_pending_item_ids ?? []) waiting.add(id);
    return (this.order()?.order_items ?? []).filter((it) => waiting.has(it.id));
  });
  /** Lo que la cocina o su estación deben recibir: la orden espera por ello. */
  private readonly unfiredKitchenItems = computed<OrderItem[]>(() => {
    const order = this.order();
    if (!order?.order_items) return [];
    // QUI-1278 — productos con entrega por KDS aún sin enviar (el backend
    // aplica la regla de tienda/producto y los lista).
    const deliveryPending = new Set(order.kds_delivery_pending_item_ids ?? []);
    return order.order_items.filter(
      (it) =>
        deliveryPending.has(it.id) ||
        (it.product_id != null &&
          it.skip_kds !== true &&
          it.inventory_consumed_at_fire !== true &&
          it.cancelled_at == null &&
          (it.kitchen_ticket_items?.length ?? 0) === 0 &&
          it.products?.product_type === 'prepared'),
    );
  });
  /**
   * Backward-compat alias for the legacy name used elsewhere on this page.
   */
  readonly unfiredPreparedItems = this.pendingKitchenItems;
  /** True if the active store is a restaurant (industries cascade). */
  readonly isRestaurant = computed<boolean>(() =>
    this.authFacade.isRestaurant(),
  );
  /** QUI-1210 S1 — «Cocina / Estado» solo en restaurantes; si no, «Estado». */
  readonly itemStatusColumnHeader = computed(() =>
    buildOrderItemStatusColumnHeader(this.isRestaurant()),
  );
  /**
   * C.7 (§5.3, base gross) — esta superficie pinta líneas en BRUTO
   * (`final_total_price ?? total_price`): el pie no lleva Subtotal ni fila
   * de impuesto que sume; sólo TOTAL y, con desglose respaldado, la nota
   * informativa fuera de la aritmética.
   */
  /**
   * Nota informativa de IVA (fuera de la aritmética, base gross). Se muestra
   * siempre que la orden trae impuesto, sin el gate de impresión: esta es
   * una pantalla de operador, no un documento fiscal.
   */
  readonly showDetailVatNote = computed(() => {
    const order = this.order();
    const tax = Number(
      (order as unknown as { tax_amount?: unknown } | null)?.tax_amount ?? 0,
    );
    return tax > 0;
  });
  /**
   * Propina como número. El API la trae `number|string|null` y el template
   * estricto no admite `>` ni `currency` sobre la unión.
   */
  readonly tipAmount = computed(() => Number(this.order()?.tip_amount ?? 0));
  /**
   * Impuesto del envío (copia congelada de la tarifa al vender). Nota
   * informativa fuera de la aritmética: no suma al total. 0 = envío sin
   * impuesto (tarifa sin impuesto o costo manual). El modo (incluido /
   * agregado) lo pinta `shippingTaxPrefix`.
   */
  readonly shippingTaxAmount = computed<number>(() => {
    const amount = Number(this.order()?.shipping_tax_amount ?? 0);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
  });
  readonly shippingTaxLabel = computed<string>(
    () => this.order()?.shipping_tax_name?.trim() || 'impuesto',
  );
  /**
   * Prefijo del modo del impuesto del envío ("Incluye" / "Base +").
   * Lee `shipping_tax_is_inclusive` por cast (mismo patrón que
   * `showDetailVatNote`): el campo viaja en `findOne` pero aún no está
   * en la interfaz `Order`.
   */
  readonly shippingTaxPrefix = computed<string>(() =>
    shippingTaxModePrefix(
      (
        this.order() as unknown as {
          shipping_tax_is_inclusive?: unknown;
        } | null
      )?.shipping_tax_is_inclusive,
    ),
  );
  /**
   * Plan KDS fire-flows (F3): show the per-plate kitchen dispatch UI only
   * for restaurant stores, when there is at least one pending prepared
   * item, and the order is not in a terminal state (cancelled/refunded).
   */
  readonly canShowKitchenDispatch = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    if (!this.isRestaurant()) return false;
    if (this.pendingKitchenItems().length === 0) return false;
    const terminalStates: OrderState[] = ['cancelled', 'refunded'];
    if (terminalStates.includes(order.state as OrderState)) return false;
    return true;
  });
  /**
   * Platos seleccionados que siguen pendientes (intersección con
   * `pendingKitchenItems()`): el conteo y el rótulo del botón no cuentan
   * selecciones rancias (plato enviado o cancelado desde otro lugar).
   */
  readonly selectedPendingKitchenCount = computed<number>(() => {
    const selected = this.selectedKitchenItemIds();
    if (selected.size === 0) return 0;
    return this.pendingKitchenItems().filter((it) => selected.has(it.id)).length;
  });
  /**
   * Hay selección pero ninguno sigue pendiente: `fireSelectedToKitchen`
   * (igual que develop) no enviaría nada. El botón conserva el habilitado de
   * develop; el rótulo («Enviar 0 a cocina») y el tooltip lo dicen.
   */
  readonly kitchenSelectionStale = computed<boolean>(
    () =>
      this.selectedKitchenItemIds().size > 0 &&
      this.selectedPendingKitchenCount() === 0,
  );
  isLoadingPaymentReceipt = signal(false);
  loadingPaymentReceiptId = signal<number | null>(null);
  paymentReceiptPreview = signal<PaymentReceiptPreview | null>(null);

  // Pre-selected installment for pay modal
  preSelectedInstallment = signal<any>(null);

  // Manual mode flags (use modals but call updateOrderStatus instead of flow endpoints)
  isManualShipMode = signal(false);
  isManualDeliverMode = signal(false);

  // ── QUI-762 — reenviar un plato ya disparado a cocina ──────────────
  /**
   * `order_item.id` actualmente elegido para reenvío. Null = modal cerrado.
   * El modal abre con `orderId` + `[itemId]` y emite `confirmed` cuando el
   * mesero elige motivo y confirma.
   */
  resendItemId = signal<number | null>(null);
  readonly showResendModal = computed<boolean>(
    () => this.resendItemId() !== null,
  );
  /**
   * Ítem actualmente elegido para reenvío (`null` = modal cerrado).
   * Alimenta `[cancellationType]` del modal para el texto de remake
   * post-cancelación ("con/sin nuevos insumos" según la decisión).
   */
  readonly resendItem = computed<OrderItem | null>(() => {
    const id = this.resendItemId();
    if (id == null) return null;
    return this.order()?.order_items?.find((it) => it.id === id) ?? null;
  });
  /**
   * Decisión de cocina persistida del ítem en reenvío
   * (`after_fire_reused` | `after_fire_waste` | null). `null` = flujo
   * clásico sin decisión (textos por defecto del modal).
   */
  readonly resendItemCancellationType = computed<string | null>(
    () => this.resendItem()?.cancellation_type ?? null,
  );

  // Payment methods for pay modal
  paymentMethods = signal<StorePaymentMethod[]>([]);
  readonly isCodPending = computed(() =>
    isCodAwaitingConfirmation(this.order()),
  );
  /**
   * Sin pago `pending` por confirmar y con saldo abierto (pagos liquidados <
   * total, excepto venta a crédito): "Confirmar pago" no tiene nada que
   * asentar, así que se abre Registrar pago (el backend lo exige con 409
   * `ORD_CONFIRM_PAYMENT_NO_PAYMENT_001`). UI advisory, API authoritative.
   */
  readonly hasUnregisteredBalance = computed(() =>
    hasUnregisteredOrderBalance(this.order()),
  );

  /**
   * QUI-576 / M1 — Liquidación de una venta con retención practicada por el
   * cliente agente retenedor. `null` sin retención (la vista queda idéntica).
   * Total (intacto) · Retención (informativa, por tipo si se conoce) · Neto
   * recibido (Σ amount) · Saldo pendiente = total − Σ(amount + retención).
   */
  readonly withholdingSettlement = computed(() =>
    buildOrderWithholdingSettlement(this.order()),
  );
  /** Fase 2 (paso 8): cobro manual pendiente → "Registrar pago" por `flow/pay`. */
  readonly isManualPayPending = computed(() =>
    isManualPaymentPending(this.order()),
  );
  readonly codActualMethods = computed(() =>
    this.paymentMethods().filter((method) => {
      const catalog = method.system_payment_method as {
        type?: string;
        processing_mode?: string;
      } | null;
      if (!catalog || catalog.processing_mode === 'ON_DELIVERY') return false;
      return (
        ['cash', 'bank_transfer', 'voucher'].includes(catalog.type ?? '') ||
        (catalog.type === 'card' && catalog.processing_mode === 'DIRECT')
      );
    }),
  );
  /**
   * Pago online manual `pending` que "Registrar pago" confirma en sitio (el
   * backend lo pasa a `succeeded` en vez de anularlo): su método y la cuenta
   * bancaria a la que el cliente transfirió se preseleccionan en el modal.
   * Contra entrega no aplica (su marcador se anula y se crea el pago real).
   */
  readonly manualPendingPaymentPreset =
    computed<OrderPendingPaymentPreset | null>(() => {
      if (!this.isManualPayPending() || this.isCodPending()) return null;
      const pending = this.order()?.payments?.find((payment) => {
        // QUI-1519: un aviso que no llegó al banco no propone su método.
        if (payment.state !== 'pending' || reportOf(payment)?.rejected) return false;
        const system = payment.store_payment_method?.system_payment_method as
          | { type?: string; processing_mode?: string }
          | null
          | undefined;
        if (!system || system.processing_mode === 'ON_DELIVERY') return false;
        return !['wallet', 'wompi', 'addi'].includes(system.type ?? '');
      });
      if (!pending) return null;
      const rawMethodId =
        pending.store_payment_method_id ??
        pending.store_payment_method?.id ??
        null;
      const methodId = rawMethodId != null ? Number(rawMethodId) : null;
      const bankAccountId =
        (pending as { bank_account_id?: number | null }).bank_account_id ??
        null;
      return {
        store_payment_method_id: methodId,
        bank_account_id: bankAccountId,
      };
    });
  /**
   * Métodos del modal de cobro. En contra entrega / registro manual son los
   * medios realmente recibidos (`codActualMethods`) MÁS el método original del
   * pago online pendiente, aunque el filtro lo deje fuera, para poder
   * registrarlo tal como el cliente lo pagó.
   */
  readonly payModalMethods = computed<StorePaymentMethod[]>(() => {
    // QUI-1287: el abono a crédito admite todos los métodos de la tienda.
    if (this.isCreditOrder()) return this.paymentMethods();
    if (!this.isCodPending() && !this.isManualPayPending())
      return this.paymentMethods();
    // QUI-1519: también los métodos avisados, para registrarlos tal cual.
    const wanted = new Set([
      this.manualPendingPaymentPreset()?.store_payment_method_id,
      ...reportsOfOrder(this.order()?.payments).map((report) => report.store_payment_method_id),
    ]);
    const base = new Set(this.codActualMethods());
    const added = this.paymentMethods().filter((method) => !base.has(method) && wanted.has(Number(method.id)));
    return [...base, ...added];
  });
  readonly canCreateFinancialSplit = computed(() => {
    return (
      isOrderEligibleForSplitCreation(
        this.order(),
        this.orderRefunds().length > 0,
      ) &&
      (this.hasNamedPermission('store:table_sessions:update') ||
        this.hasNamedPermission('store:pos:access'))
    );
  });

  // Shipping method assignment
  shippingMethods = signal<StoreShippingMethod[]>([]);
  /** La carga de métodos falló: se distingue de «no hay métodos activos». */
  shippingMethodsError = signal(false);
  isLoadingShippingMethods = signal(false);
  showShippingMethodCard = signal(false);
  selectedShippingMethodId = signal<number | null>(null);
  selectedShippingRateId = signal<number | null>(null);
  shippingAssignForm!: FormGroup;

  // Shipping rate auto-calculation
  isCalculatingRate = signal(false);
  calculatedRate = signal<{
    rate_id: number;
    cost: number;
    rate_name?: string;
    zone?: string;
  } | null>(null);
  manualCostOverride = signal(false);

  // Fast-track
  showFastTrackModal = signal(false);
  /**
   * QUI-885 — apertura explícita de la configuración de cuenta dividida. El
   * panel `app-split-accounts-panel` ya NO se renderiza desplegado solo por
   * ser la orden elegible: solo aparece con reparto activo o cuando el
   * operador pulsa "Dividir cuenta". Se resetea al cambiar de orden.
   */
  readonly showSplitConfig = signal(false);
  fastTrackEnabled = signal(false);

  // Reactive forms (ship, deliver, cancel — pay and refund are in their own components)
  shipForm!: FormGroup;
  deliverForm!: FormGroup;
  cancelForm!: FormGroup;
  /**
   * Plan refund-gateway-dispatch-fix (Step C.1): form for the manual
   * refund-resolution modal. `target_state` is restricted to `completed`
   * or `failed` (matching the backend `ResolveRefundDto`); `resolution_notes`
   * is required (server enforces non-empty after trim — ERR-03 otherwise).
   */
  resolveRefundForm!: FormGroup;
  reactivateForm!: FormGroup;

  // Currency
  currencySymbol;

  // ── Computed signals ───────────────────────────────────────

  readonly flowMetadata = computed<OrderFlowMetadata>(() => {
    const order = this.order();
    if (!order?.internal_notes) return {};
    try {
      const parsed = JSON.parse(order.internal_notes);
      if (parsed && typeof parsed === 'object') {
        return (
          parsed._flow_metadata
            ? { ...parsed._flow_metadata, ...parsed }
            : parsed
        ) as OrderFlowMetadata;
      }
      return {};
    } catch {
      return {};
    }
  });

  /** Atención de estación de servicio dueña de la orden (órdenes SVC-*). */
  readonly serviceSession = computed<OrderServiceSessionSummary | null>(
    () => ((this.order() as any)?.service_session as OrderServiceSessionSummary | null) ?? null,
  );

  /** Saldo por cobrar de la orden (total − pagado). */
  readonly serviceSessionBalance = computed(() => {
    const order = this.order() as any;
    if (!order || this.isCancelledOrder()) return 0;
    const remaining = order.remaining_balance != null ? Number(order.remaining_balance) : Number(order.grand_total ?? 0) - Number(order.total_paid ?? 0);
    return Math.max(0, Math.round(remaining * 100) / 100);
  });

  serviceSessionStatusLabel(status: string): string {
    return ({ open: 'En proceso', in_progress: 'En proceso', paused: 'En pausa', closed: 'Finalizada', cancelled: 'Cancelada', no_show: 'No se presentó' } as Record<string, string>)[status] ?? status;
  }

  readonly tableSession = computed<OrderTableSession | null>(() => {
    const sessions = this.order()?.table_sessions;
    return sessions && sessions.length > 0 ? sessions[0] : null;
  });

  readonly tableName = computed<string | null>(() => {
    return this.tableSession()?.table?.name || null;
  });

  /**
   * Hotfix «asignar mesa desde el detalle»: cualquier orden abierta de un
   * restaurante (tienda en línea, POS, domicilio, recoger…) puede pasar a
   * consumo en el local. Mismo permiso que operar mesas; el backend aplica
   * las reglas de dinero y bloquea lo que no sea seguro.
   */
  readonly showAssignTableModal = signal(false);
  readonly canAssignTable = computed<boolean>(() => {
    const order = this.order();
    if (!order || !this.isRestaurant()) return false;
    if (this.serviceSession()) return false;
    const locked: OrderState[] = ['shipped', 'pending_delivery', 'delivered', 'finished', 'cancelled', 'refunded'];
    if (locked.includes(order.state as OrderState)) return false;
    return this.hasNamedPermission('store:table_sessions:update');
  });

  /** Mesa con cuenta abierta de esta orden (origen de «Cambiar mesa»). */
  readonly assignTableSource = computed<Table | null>(
    () => {
      const session = this.tableSession();
      if (!session || session.closed_at) return null;
      return {
        id: session.table_id,
        name: session.table?.name || `Mesa #${session.table_id}`,
        zone: session.table?.zone ?? null,
        status: 'occupied',
      } as Table;
    },
    // Misma mesa = mismo valor: releer la orden no borra la mesa elegida en la
    // ventana (QUI-1368).
    { equal: (a, b) => a?.id === b?.id && a?.name === b?.name && a?.zone === b?.zone },
  );

  onTableAssigned(result: AssignOrderToTableResult): void {
    const tableName = result.table_session?.table?.name;
    const where = tableName ? ` a ${tableName}` : '';
    this.toastService.success(
      result.plan.remove_shipping
        ? `Mesa asignada${where}. Se quitó el envío; nuevo total ${this.currencyService.format(result.plan.new_grand_total)}.`
        : `Mesa asignada${where}.`,
    );
    this.loadData();
  }

  /**
   * Paso 3 (extiende Carril B - B1): nombre visible del cliente.
   * Prioridad: alias (si existe y no esta vacio) > users.legal_name >
   * users.first+last > "Consumidor Final". `isConsumidorFinal` permite al
   * template pintar el badge "CF" sin perder que la orden sigue siendo
   * anonima fiscalmente.
   */
  readonly customerDisplayName = computed<string>(() => {
    const o = this.order();
    if (!o) return '';
    const alias = o.customer_alias?.trim();
    if (alias) return alias;
    const legal = o.users?.legal_name?.trim();
    if (legal) return legal;
    if (o.users?.first_name || o.users?.last_name) {
      return `${o.users.first_name || ''} ${o.users.last_name || ''}`.trim();
    }
    return 'Consumidor Final';
  });

  readonly isConsumidorFinal = computed<boolean>(() => {
    const o = this.order();
    if (!o) return false;
    if (o.customer_alias?.trim()) return false;
    return !(
      o.users?.legal_name?.trim() ||
      o.users?.first_name ||
      o.users?.last_name
    );
  });

  readonly cleanInternalNotes = computed<string>(() => {
    const raw = this.order()?.internal_notes;
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      const text =
        parsed?.notes ||
        parsed?._flow_metadata?.original_notes ||
        parsed?.original_notes ||
        parsed?.staff_notes ||
        '';
      return typeof text === 'string' ? text.trim() : '';
    } catch {
      return raw.trim();
    }
  });

  readonly cleanOrderNotes = computed<string>(() => {
    const raw = this.order()?.notes;
    if (!raw) return '';
    try {
      const parsed = JSON.parse(raw);
      const text =
        parsed?.notes ||
        parsed?._flow_metadata?.original_notes ||
        parsed?.original_notes ||
        '';
      return typeof text === 'string' ? text.trim() : '';
    } catch {
      return raw.trim();
    }
  });

  private readonly HAPPY_PATH: OrderState[] = [
    'created',
    'pending_payment',
    'processing',
    'shipped',
    'delivered',
    'finished',
  ];

  // B13 (release-855) — `draft` (pre-checkout POS/mesa draft) and
  // `pending_delivery` (Bug 7: envío a domicilio + platos, orden pagada
  // esperando que despache) are real `OrderState` values but were never in
  // the happy-path index used by `lifecycleSteps`/`trackingSteps`. `indexOf`
  // silently returned -1 for both, which `lifecycleSteps` reads as "unknown
  // state" and short-circuits to an empty list — the whole progress bar
  // vanished for any order still in `draft` or `pending_delivery`. Alias
  // them to the closest happy-path step for INDEX LOOKUP ONLY; the order's
  // real `state` (and its own label) is never rewritten anywhere else.
  private lifecycleLookupState(state: OrderState): OrderState {
    return lifecycleLookupState(state);
  }

  // ── Step Labels (delivery-type aware) ──────────────────────

  readonly stepLabels = computed<Record<string, string>>(() => {
    const delivery = this.order()?.delivery_type || 'direct_delivery';
    return (
      ORDER_DELIVERY_STEP_LABELS[delivery] ||
      ORDER_DELIVERY_STEP_LABELS.direct_delivery
    );
  });

  readonly lifecycleSteps = computed<LifecycleStep[]>(() => {
    const order = this.order();
    if (!order) return [];

    const state = order.state;
    const labels = this.stepLabels();

    // Terminal states
    if (state === 'cancelled' || state === 'refunded') {
      const terminalLabel = state === 'cancelled' ? 'Cancelada' : 'Reembolsada';
      return [
        ...this.HAPPY_PATH.slice(0, 1).map((key) => ({
          key,
          label: labels[key] || key,
          status: 'completed' as const,
        })),
        { key: state, label: terminalLabel, status: 'terminal' as const },
      ];
    }

    const currentIndex = this.HAPPY_PATH.indexOf(
      this.lifecycleLookupState(state),
    );
    if (currentIndex === -1) return [];

    return this.HAPPY_PATH.map((key, i) => ({
      key,
      label: labels[key] || key,
      status:
        i < currentIndex
          ? ('completed' as const)
          : i === currentIndex
            ? ('current' as const)
            : ('upcoming' as const),
    }));
  });

  /** «Entregada · 3 de 4»: lo que se lee con el progreso contraído. */
  readonly progressSummary = computed(() => {
    const steps = this.lifecycleSteps();
    const index = steps.findIndex((step) => step.status === 'current' || step.status === 'terminal');
    if (index < 0) return '';
    const step = steps[index];
    return step.status === 'terminal' ? step.label : `${step.label} · ${index + 1} de ${steps.length}`;
  });

  // ── Channel Config ─────────────────────────────────────────

  readonly channelConfig = computed(() => {
    const channel = this.order()?.channel;
    const configs: Record<
      string,
      { label: string; icon: string; color: string }
    > = {
      pos: { label: 'POS', icon: 'monitor', color: 'blue' },
      ecommerce: { label: 'E-commerce', icon: 'shopping-cart', color: 'green' },
      whatsapp: { label: 'WhatsApp', icon: 'message-circle', color: 'emerald' },
      agent: { label: 'Agente', icon: 'headphones', color: 'purple' },
      marketplace: { label: 'Marketplace', icon: 'store', color: 'orange' },
    };
    return configs[channel || 'pos'] || configs['pos'];
  });

  readonly deliveryConfig = computed(() => {
    const delivery = this.order()?.delivery_type || 'direct_delivery';
    return (
      ORDER_DELIVERY_CONFIG[delivery] || ORDER_DELIVERY_CONFIG.direct_delivery
    );
  });

  /** QUI-1551 — datos de «Resumen de compra», del más al menos usado. */
  readonly summaryItems = computed<OrderSummaryItem[]>(() => {
    const channel = this.channelConfig();
    const delivery = this.deliveryConfig();
    const items: OrderSummaryItem[] = [
      { id: 'channel', icon: channel.icon, label: 'Canal', shortLabel: 'Canal', value: channel.label },
      {
        id: 'delivery', icon: delivery.icon, label: 'Entrega', shortLabel: 'Entrega', value: delivery.label,
        // Consumo en mesa no requiere envío: no hay nada que editar.
        editable: this.order()?.delivery_type !== 'dine_in',
      },
    ];
    const production = this.productionStatusLabel();
    if (production) {
      const variant = this.orderProductionVariant();
      items.push({
        id: 'production', icon: this.order()?.production_status === 'completed' ? 'check-circle' : 'flame',
        label: 'Producción', shortLabel: 'Prod.', value: production, tone: variant, badges: [{ text: production, variant }],
        hint: `Producción de la orden: ${production}`,
      });
    }
    // T10 B2 — la mesa solo tiene sentido en un restaurante y con sesión.
    const table = this.isRestaurant() ? this.tableName()?.replace(/^mesa\s+(?=\S)/i, '') : null;
    if (table) {
      const zone = this.tableSession()?.table?.zone;
      items.push({
        id: 'table', icon: 'utensils', label: 'Mesa', shortLabel: 'Mesa', value: zone ? `${table} (${zone})` : table, tone: 'warning',
        count: table.match(/(?:^|\D)(\d{1,3})\s*$/)?.[1],
      });
    }
    if (this.isCreditOrder()) {
      const type = this.isInstallmentCredit() ? 'Cuotas' : 'Libre';
      const overdue = this.overdueCount();
      const overdueText = `${overdue} vencida${overdue > 1 ? 's' : ''}`;
      items.push({
        id: 'credit', icon: 'credit-card', label: 'Crédito', shortLabel: 'Créd.', value: overdue ? `${type} · ${overdueText}` : type,
        tone: overdue ? 'error' : 'primary',
        badges: [
          { text: `Crédito · ${type}`, variant: 'primary' },
          ...(overdue ? [{ text: overdueText, variant: 'error' as const }] : []),
        ],
      });
    }
    // QUI-578: la orden saltó el flujo normal; el detalle dice de qué a qué, quién y por qué.
    const forced = this.forcedTransitionHint();
    if (forced) {
      items.push({
        id: 'forced', icon: 'triangle-alert', label: 'Estado forzado', shortLabel: 'Forz.', value: forced, tone: 'warning',
        badges: [{ text: 'Estado forzado', variant: 'warning' }], hint: forced,
      });
    }
    return items;
  });

  readonly showShippingAssignment = computed(() => {
    const order = this.order();
    if (!order) return false;
    if (order.delivery_type === 'dine_in') return false;
    const terminalStates: OrderState[] = [
      'shipped',
      'delivered',
      'finished',
      'cancelled',
      'refunded',
    ];
    if (terminalStates.includes(order.state as OrderState)) return false;
    if (order.delivery_type === 'direct_delivery') return false;
    return !order.shipping_method_id;
  });

  readonly shippingMethodInfo = computed(() => {
    const order = this.order();
    if (!order?.shipping_method) return null;
    const method = order.shipping_method;
    return {
      name: method.name,
      type: method.type,
      provider: method.provider_name,
      minDays: method.min_days,
      maxDays: method.max_days,
      logoUrl: method.logo_url,
      rate: order.shipping_rate?.name || null,
      cost: order.shipping_cost,
    };
  });

  readonly canEditShipping = computed(() => {
    const order = this.order();
    if (!order) return false;
    if (order.delivery_type === 'dine_in') return false;
    const lockedStates: OrderState[] = [
      'shipped',
      'delivered',
      'finished',
      'cancelled',
      'refunded',
    ];
    return (
      !lockedStates.includes(order.state as OrderState) &&
      order.delivery_type !== 'direct_delivery'
    );
  });

  readonly selectedShippingMethod = computed(() => {
    const id = this.selectedShippingMethodId();
    if (!id) return null;
    return this.shippingMethods().find((m) => m.id === id) || null;
  });

  readonly shippingRatesForSelectedMethod = computed<ShippingRate[]>(() => {
    const m = this.selectedShippingMethod() as
      | (StoreShippingMethod & {
          shipping_rates?: ShippingRate[];
          rates?: ShippingRate[];
        })
      | null;
    if (!m) return [];
    return m.shipping_rates ?? m.rates ?? [];
  });

  readonly finalShippingRateId = computed(() => {
    if (this.manualCostOverride()) return null;
    return this.calculatedRate()?.rate_id ?? null;
  });

  readonly finalShippingCost = computed(() => {
    if (this.manualCostOverride()) {
      return Number(this.shippingAssignForm?.get('shipping_cost')?.value) || 0;
    }
    return this.calculatedRate()?.cost ?? 0;
  });

  readonly blockedByMissingShipping = computed(() => {
    const o = this.order();
    if (!o) return false;
    const needsShipping =
      !o.delivery_type ||
      !SHIPPING_METHOD_EXEMPT_DELIVERY_TYPES.has(o.delivery_type);
    const terminal = ['cancelled', 'refunded', 'finished'].includes(o.state);
    return needsShipping && !o.shipping_method_id && !terminal;
  });

  // ── Dirección de entrega obligatoria (gate de despacho) ────────
  //
  // A diferencia del retiro en tienda (pickup) o la entrega directa en
  // mostrador (direct_delivery), un envío a domicilio (home_delivery) NO se
  // puede despachar sin una dirección de entrega del cliente. Estos computed
  // alimentan el alert visible en "Acciones" y el guard de `openDispatchSelector`.
  readonly requiresShippingAddress = computed<boolean>(() => {
    const o = this.order();
    if (!o) return false;
    return (o.delivery_type || 'direct_delivery') === 'home_delivery';
  });

  readonly hasShippingAddress = computed<boolean>(() => {
    const o = this.order();
    if (!o) return false;
    return (
      !!o.addresses_orders_shipping_address_idToaddresses ||
      !!o.shipping_address_id ||
      !!(o as { shipping_address_snapshot?: unknown }).shipping_address_snapshot
    );
  });

  /** Indicador corto de la tarjeta de dirección cuando la entrega no la usa. */
  readonly addresslessNotice = computed(() =>
    addresslessDeliveryNotice(this.order()?.delivery_type),
  );

  readonly blockedByMissingAddress = computed<boolean>(() => {
    const o = this.order();
    if (!o) return false;
    const terminal = [
      'shipped',
      'delivered',
      'finished',
      'cancelled',
      'refunded',
    ].includes(o.state);
    return (
      this.requiresShippingAddress() && !this.hasShippingAddress() && !terminal
    );
  });

  /**
   * order-truth-and-invoice-tz plan — `fast_track` viaja incondicionalmente
   * en `order.available_actions` (código standalone, nunca un botón del
   * arreglo — ver `buildOrderActionButtons`). Se prefiere su `enabled`
   * cuando está presente; una respuesta vieja sin `available_actions` cae
   * al predicado local previo (checkbox, no botón — no aplica la regla de
   * "sin available_actions no se pinta nada").
   */
  readonly canFastTrack = computed(() => {
    const o = this.order();
    if (!o) return false;
    const backendEntry = o.available_actions?.find(
      (a) => a.code === 'fast_track',
    );
    if (backendEntry) return backendEntry.enabled;
    if (['finished', 'cancelled', 'refunded'].includes(o.state)) return false;
    if (this.blockedByMissingShipping()) return false;
    return (o.order_items?.length ?? 0) > 0;
  });

  // ── Sorted Timeline (chronological ascending, deduplicated) ──

  readonly sortedTimeline = computed(() => {
    const logs = this.rawTimeline();
    // CP-POS-SVC-PERF-001 / Bugfix — guard against non-iterable signal
    // values. The timeline API response can land as `{success: true, data}`
    // when the envelope unwrap fails (interceptor, mock, error shape).
    // Spread/Array.from throw "logs is not iterable" → kills the entire
    // order detail page. We coerce defensively.
    if (!Array.isArray(logs) || logs.length === 0) return [];

    // Sort ascending by created_at (oldest first)
    const sorted = [...logs].sort(
      (a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
    );

    // B3 (release-855) — the backend's `isCreateOperation` (audit
    // interceptor) is a broad catch-all: any POST whose URL doesn't scream
    // update/edit/delete gets logged as `action: 'CREATE'` under
    // `resource: 'orders'` — including order SUB-actions (add item, apply
    // coupon, resend to kitchen…), not just the order's own creation. The
    // old dedupe treated every 'CREATE' row as "order created" and silently
    // dropped every one after the first, hiding real sub-action history
    // instead of just true duplicates. Only dedupe a CREATE row whose OWN
    // payload IS the order (`new_values.id === orderId`); a child object
    // (item, coupon…) has its own id — usually with an `order_id` FK
    // instead — so it passes through untouched and gets its own
    // (fallback) timeline label from `getTimelineLabel`.
    const orderId = this.order()?.id;
    let seenOrderCreate = false;
    return sorted.filter((log) => {
      const isOrderCreate = isOrderCreateLog(log, orderId);
      if (isOrderCreate) {
        if (seenOrderCreate) return false;
        seenOrderCreate = true;
      }
      return true;
    });
  });

  // ── Available Actions (state + delivery_type + payment aware) ──
  //
  // Matrix:
  // | State           | Delivery    | Payment | Actions                                            |
  // |-----------------|-------------|---------|----------------------------------------------------|
  // | pending_payment | shipping    | -       | Confirm Pay, Manual-Ship (modal), Cancel            |
  // | pending_payment | pickup      | -       | Confirm Pay, Manual-Ready-Pickup (dialog), Cancel   |
  // | processing      | shipping    | paid    | Ship (standard), Cancel                             |
  // | processing      | pickup      | paid    | Ship (standard), Direct-Deliver (modal), Cancel     |
  // | shipped         | any         | unpaid  | Confirm Payment only (no deliver)                   |
  // | shipped         | any         | paid    | Deliver (standard modal)                            |
  // | delivered       | any         | paid    | Finish (safety net), Refund                         |

  // ── Kitchen-order detection ──
  //
  // A POS/restaurant order is considered a "kitchen order" when at least one
  // of its items has been fired to the kitchen. The only kitchen signal the
  // detail payload (GET /store/orders/:id) exposes on `order_items` is the
  // `kitchen_ticket_items` array — populated only for prepared items sent to
  // the KDS. For kitchen orders in `processing`, shipping/dispatch actions are
  // irrelevant: the operator finalizes the order directly once the kitchen is
  // done (backend allows `processing → finished`).
  readonly isKitchenOrder = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    return (order.order_items ?? []).some(
      (item) => (item.kitchen_ticket_items?.length ?? 0) > 0,
    );
  });

  /**
   * Un pedido a domicilio (`home_delivery`) SIEMPRE se entrega por el flujo de
   * despacho — remisión, ruta o app de entrega — aunque sus platos hayan
   * pasado por cocina. Entregar los platos es entregarlos al domiciliario, no
   * al cliente: son dos hechos distintos. Este predicado es el que impide que
   * la detección de cocina (`isKitchenOrder`) se coma el botón "Despachar
   * Orden" en un domicilio de restaurante. Su espejo backend vive en
   * `OrderFlowService.markKitchenOrderDelivered`, que por la misma razón deja
   * la orden en `processing` cuando la cocina termina.
   */
  readonly requiresDispatchFlow = computed<boolean>(
    () =>
      (this.order()?.delivery_type || 'direct_delivery') === 'home_delivery',
  );

  /**
   * Plan 1060 (paso 5) — "Despachar Orden" solo existe cuando hay
   * fulfillment: domicilio (`requiresDispatchFlow`) o platos presentes en
   * cocina (`isKitchenOrder`). Una mesa `direct_delivery` sin cocina no
   * ofrece despacho. Solo visibilidad: no toca `shipOrder` ni el backend.
   */
  readonly canOfferDispatch = computed<boolean>(
    () => this.requiresDispatchFlow() || this.isKitchenOrder(),
  );

  /** Fired dishes still waiting for the kitchen hand-off. */
  readonly undeliveredKitchenItems = computed<OrderItem[]>(() => {
    const order = this.order();
    if (!order?.order_items) return [];
    return order.order_items.filter((it) => {
      const ks = this.kitchenStateFor(it);
      return it.cancelled_at == null && !!ks && ks.status !== 'delivered';
    });
  });

  /**
   * La cocina no deja despachar toda la orden. Lo decide el servidor, que sabe qué
   * platos entrega el despacho; sin su acción se mira la orden, como siempre.
   */
  readonly kitchenBlocksWholeOrder = computed<boolean>(() => {
    const dispatch = this.order()?.available_actions?.find(
      (action) => action.code === 'dispatch_order',
    );
    // Si el servidor deja despachar, no manda la copia de ajustes de este equipo,
    // que puede estar vieja.
    if (dispatch?.enabled) return false;
    if (dispatch && this.dishesPolicy() !== 'off') {
      return dispatch.reason === 'ORDER_HAS_PENDING_KITCHEN_ITEMS';
    }
    return this.unfiredKitchenItems().length > 0 || this.undeliveredKitchenItems().length > 0;
  });

  /** Qué plato falta, cuando el despacho entrega platos y aun así hay bloqueo. */
  private readonly kitchenDispatchBlock = computed<DispatchBlock | null>(() =>
    this.kitchenBlocksWholeOrder()
      ? dispatchBlockFromOrder(this.order(), this.dishesPolicy(), this.isRestaurant())
      : null,
  );

  /**
   * Whether this order can produce a remisión (dispatch note). Mirrors the
   * backend gate in `createFromOrder`: `direct_delivery` hands goods over at
   * the counter, so it never goes through the remisión + recaudo cycle. Una
   * orden de cocina tampoco lo hace... SALVO que sea a domicilio
   * (`requiresDispatchFlow`), donde la remisión es justamente el documento del
   * envío. Drives whether the unified "Despachar orden" button opens the
   * con/sin-remisión chooser or ships directly.
   */
  readonly canGenerateRemision = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    const delivery = order.delivery_type || 'direct_delivery';
    if (delivery === 'direct_delivery') return false;
    return !this.isKitchenOrder() || this.requiresDispatchFlow();
  });

  /**
   * True only when the order carries an ONLINE payment still awaiting
   * confirmation (typical ecommerce Wompi/online flow: money not yet captured).
   * A contra-entrega (COD) order has `processing_mode === 'ON_DELIVERY'` (or no
   * payment row at all) and therefore returns false — its dispatch is a normal
   * action, not a "ship without confirming payment" risk. This is the single
   * structural criterion that gates the dispatch warning UI in
   * `pending_payment`.
   */
  readonly hasPendingOnlinePayment = computed<boolean>(() =>
    (this.order()?.payments ?? []).some(
      (p) =>
        p.state === 'pending' &&
        p.store_payment_method?.system_payment_method?.processing_mode ===
          'ONLINE',
    ),
  );

  /**
   * Saldo por cobrar que impide finalizar. Señal primaria: la acción
   * `confirm_delivery` del backend viene con
   * `reason === 'ORD_FINISH_UNPAID_BALANCE_001'`; el cálculo espejo solo
   * aporta el monto (con fallback a remaining_balance/grand_total si el
   * snapshot local no lo reproduce).
   */
  readonly unpaidBalance = computed<number>(() => {
    const order = this.order();
    if (!order) return 0;
    const blockedByBackend = !!order.available_actions?.some(
      (a) =>
        a.code === 'confirm_delivery' &&
        a.reason === ORD_FINISH_UNPAID_BALANCE_CODE,
    );
    // Con división activa los pagos viven en las cuentas, no en la orden: el
    // espejo local (`payments` vacío => saldo = total) esconde «Finalizar» aun
    // con todas las cuentas cobradas. La única señal válida es la del backend.
    const computedAmount = order.active_financial_split_id
      ? 0
      : getUnpaidBalanceForFinish(order);
    if (computedAmount > 0.01) return computedAmount;
    if (blockedByBackend) {
      return Number(order.remaining_balance) || Number(order.grand_total) || 0;
    }
    return 0;
  });

  readonly hasUnpaidBalance = computed(() => this.unpaidBalance() > 0.01);

  /** Aviso de saldo (reemplaza Finalizar) en shipped/delivered/processing. */
  readonly showUnpaidBalanceNotice = computed(() => {
    const state = this.order()?.state;
    if (this.order()?.active_financial_split_id) return false;
    return (
      this.hasUnpaidBalance() &&
      (state === 'shipped' || state === 'delivered' || state === 'processing')
    );
  });

  /** `pay` ofrecido y habilitado por el backend (no en processing). */
  readonly canRegisterUnpaidPayment = computed(
    () =>
      !!this.order()?.available_actions?.some(
        (a) => a.code === 'pay' && a.enabled === true,
      ),
  );

  /**
   * order-truth-and-invoice-tz plan (Objetivos 3/11/12) — los botones de
   * orden se pintan ÚNICA Y EXCLUSIVAMENTE desde `order.available_actions`
   * (ver `buildOrderActionButtons`, función pura testeable sin TestBed). Se
   * eliminan los predicados de visibilidad propios (switch por estado,
   * `hasSuccessfulPayment()` como decisor, `isPrivilegedUser()` como gate de
   * botón, `applyCancellationPolicy`): el backend ya los aplicó al calcular
   * `enabled`/`reason` por code. Las alertas informativas que NO deciden
   * botones (envío faltante, dirección faltante, pago online pendiente,
   * cocina pendiente) se conservan, prependidas al arreglo del backend.
   */
  readonly availableActions = computed<OrderActionConfig[]>(() => {
    const order = this.order();
    if (!order) return [];

    const alerts: OrderActionConfig[] = [];

    // Gate de envío: se conserva como alerta informativa (antes reemplazaba
    // TODO el arreglo de botones; ahora el backend ya decide qué botón vive
    // habilitado/deshabilitado, esto solo avisa).
    if (this.blockedByMissingShipping()) {
      // checkout-whatsapp-location-fallback: una orden 'other' sin metodo de
      // envio casi siempre viene del fallback de WhatsApp (sin ubicacion en
      // el mapa o sin cobertura) en vez de un gate generico de envio.
      const pendingFromWhatsappFallback =
        order.delivery_type === 'other' && !order.shipping_method_id;
      alerts.push({
        id: 'shipping-required-info',
        type: 'alert',
        color: 'warning',
        icon: 'alert-triangle',
        label: pendingFromWhatsappFallback
          ? 'Envío por asignar — el cliente pidió sin tarifa de envío. Asigna método y tarifa antes de cobrar o despachar.'
          : 'Asigna un método de envío para continuar con el flujo.',
      } as OrderActionConfig);
    }

    // Gate de dirección: para envíos a domicilio sin dirección, mostrar un
    // alert persistente. El botón de despacho sigue visible pero su handler
    // (openDispatchSelector) bloquea con un toast hasta que haya dirección.
    if (this.blockedByMissingAddress()) {
      alerts.push({
        id: 'address-info',
        type: 'alert',
        color: 'warning',
        icon: 'map-pin',
        label:
          'Esta orden no tiene dirección de entrega. Agrégala antes de despachar.',
      } as OrderActionConfig);
    }

    // Solo un pago ONLINE pendiente de confirmación (ecommerce) es un riesgo
    // real de "dinero no capturado". Un crédito no muestra este aviso (mismo
    // criterio que el código previo: se ocultaba junto con confirm-payment).
    if (
      order.state === 'pending_payment' &&
      order.payment_form !== '2' &&
      this.hasPendingOnlinePayment()
    ) {
      alerts.push({
        id: 'info',
        type: 'alert',
        color: 'warning',
        icon: 'clock',
        label: 'Esperando confirmación de pago',
      } as OrderActionConfig);
    }

    // Whole-order dispatch must wait for both unfired and fired dishes. Direct
    // retail lines can still be delivered individually from their item action.
    if (
      (order.state === 'processing' || order.state === 'pending_payment') &&
      this.requiresDispatchFlow() &&
      this.kitchenBlocksWholeOrder()
    ) {
      alerts.push({
        id: 'kitchen-info',
        type: 'alert',
        color: 'info',
        icon: 'chef-hat',
        label: this.kitchenDispatchBlock()?.message ?? `Hay ${this.unfiredKitchenItems().length + this.undeliveredKitchenItems().length} plato(s) pendientes de cocina. Entrega o cancela esos platos antes de despachar toda la orden; los productos directos se pueden entregar por separado.`,
      } as OrderActionConfig);
    }

    // QUI-1311 — sin ítems activos la orden no se cierra sola: se explica qué
    // puede hacer la persona con los botones de abajo.
    if (this.isEmptied() && !order.active_financial_split_id) {
      alerts.push({
        id: 'emptied-order-info',
        type: 'alert',
        ...this.emptiedOrderNotice(order),
      } as OrderActionConfig);
    }

    const buttons = this.orderButtons(order);

    // QUI-885 — "Dividir cuenta" explícito: solo cuando la orden NO tiene
    // reparto activo pero sí es elegible. El panel ya no se abre solo.
    if (!order.active_financial_split_id && this.canCreateFinancialSplit()) {
      buttons.push({
        id: 'split-account',
        label: 'Dividir cuenta',
        icon: 'split',
        variant: 'secondary',
        enabled: true,
      } as OrderActionConfig);
    }

    // S6 — tarifa preferencial del titular sobre los productos de la orden.
    if (order.customer_id && this.canRetierOrder()) {
      buttons.push({
        id: 'apply-customer-tier',
        label: 'Aplicar tarifa del cliente',
        icon: 'tag',
        variant: 'secondary',
        enabled: !this.applyingCustomerTier(),
      } as OrderActionConfig);
    }

    // Con saldo por cobrar, Finalizar se sustituye por el aviso de saldo.
    const visibleButtons = this.showUnpaidBalanceNotice()
      ? buttons.filter((b) => b.id !== 'finish')
      : buttons;

    // Con el despacho entregando platos, «Despachar» abre qué falta en cocina.
    const kitchenBlock = this.kitchenDispatchBlock();
    return [
      ...alerts,
      ...visibleButtons.map((button) =>
        kitchenBlock && button.id === 'dispatch-order' && button.enabled === false
          ? { ...button, enabled: true }
          : button,
      ),
    ];
  });

  /** Aviso de una orden sin productos activos: qué pasó y qué puede hacer la persona. */
  private emptiedOrderNotice(order: Order): Pick<OrderActionConfig, 'color' | 'icon' | 'label'> {
    // QUI-1341 — la venta nueva se guardó, pero esta no se alcanzó a cancelar.
    if (order.payment_form === '2' && order.continues_in) {
      return {
        color: 'warning',
        icon: 'alert-triangle',
        label: `Ya fue reemplazada por la orden ${order.continues_in.order_number}, pero falta cancelarla: su deuda sigue vigente. Usa «Cancelar Orden» para anularla y devolver los abonos.`,
      };
    }
    const info = { color: 'info', icon: 'info' } as const;
    if (
      canReplaceEmptiedCredit(order) &&
      this.hasNamedPermission('store:orders:order_flow:create')
    ) {
      const interest = this.cancelKeptInterest();
      return {
        ...info,
        label: `Todos los productos de esta venta a crédito están cancelados o reembolsados. Puedes hacer una venta nueva para el cliente: al confirmarla, esta se cancela y su deuda se anula.${interest ? ` ${interest}` : ''}`,
      };
    }
    return {
      ...info,
      label: canModifyEmptiedOrder(order)
        ? 'Todos los productos de esta orden están cancelados o reembolsados. Puedes cancelar la orden, o modificarla para agregar productos y seguir vendiendo.'
        : 'Todos los productos de esta orden están cancelados o reembolsados. Revisa abajo qué puedes hacer con ella.',
    };
  }

  /** Botones del backend que esta pantalla muestra para la orden. */
  private orderButtons(order: Order): OrderActionConfig[] {
    // Con división activa la orden principal es solo informativa: se ocultan
    // las acciones de cobro/factura (el backend las rechaza con
    // SPLIT_ACCOUNT_LOCKED); todo se cobra por las cuentas.
    const SPLIT_HIDDEN_BUTTONS = new Set([
      'pay',
      'credit-payment',
      'confirm-payment',
      'cancel-payment',
      'ship', // collect_payment ("Pasar a Cobro")
      'cancel',
    ]);
    const editLocked = this.editLockedByInvoice();
    // QUI-1341 — a crédito y sin productos lo nuevo va en otra venta: «Modificar»
    // no aplica. Reemplazarla la cancela, así que pide ese mismo permiso.
    const replaceable = (order.available_actions ?? []).some(
      (a) => a.code === 'replace_credit_sale',
    );
    const canReplace =
      replaceable && this.hasNamedPermission('store:orders:order_flow:create');
    return hideDeadDispatchButton(
      buildOrderActionButtons(order),
      this.canGenerateRemision(),
      this.requiresDispatchFlow(),
    ).filter(
      (b) =>
        !(order.active_financial_split_id && SPLIT_HIDDEN_BUTTONS.has(b.id)) &&
        // Orden facturada: sin «Modificar Orden» (ORD_INVOICED_LOCKED_001).
        !((editLocked || replaceable) && b.id === 'edit-order') &&
        !(!canReplace && b.id === 'replace-credit-sale'),
    );
  }

  /**
   * order-truth-and-invoice-tz plan — texto del tooltip para un botón con
   * `enabled:false`. Busca primero en `ERROR_MESSAGES` (el mapa compartido
   * de mensajes de error del front) y solo cae al diccionario local
   * `ACTION_REASON_FALLBACK` para los codes que ese mapa no cubre; sin
   * `reason` o sin match en ninguno, texto genérico.
   */
  actionDisabledReason(action: OrderActionConfig): string {
    if (!action.reason) return GENERIC_ACTION_DISABLED_REASON;
    return (
      ERROR_MESSAGES[action.reason] ??
      ACTION_REASON_FALLBACK[action.reason] ??
      GENERIC_ACTION_DISABLED_REASON
    );
  }

  private cancellationPolicyMessage(order: Order | null): string {
    const code = order?.cancellation_policy?.reason_code;
    if (code) {
      return (
        ERROR_MESSAGES[code] ??
        'No se puede cancelar esta orden. Recarga el detalle para consultar el motivo.'
      );
    }
    return order
      ? `La orden en estado ${this.formatStatus(order.state)} no admite cancelación. Recarga el detalle para consultar las acciones disponibles.`
      : 'Recarga el detalle para consultar las acciones disponibles.';
  }

  // ── Ship Modal Config (delivery-type aware) ────────────────

  readonly shipModalConfig = computed(() => {
    const order = this.order();
    const delivery = order?.delivery_type || 'direct_delivery';
    const hasShippingInfo = !!order?.shipping_method;

    switch (delivery) {
      case 'home_delivery':
        return {
          title: 'Marcar como Enviado',
          showTracking: true,
          showCarrier: !hasShippingInfo,
          showNotes: true,
          showShippingInfo: hasShippingInfo,
          confirmLabel: 'Confirmar Envío',
        };
      case 'pickup':
        return {
          title: 'Marcar lista para recogida',
          showTracking: false,
          showCarrier: false,
          showNotes: true,
          showShippingInfo: hasShippingInfo,
          confirmLabel: 'Confirmar',
        };
      case 'direct_delivery':
      default:
        return {
          title: 'Despachar Orden',
          showTracking: false,
          showCarrier: !hasShippingInfo,
          showNotes: true,
          showShippingInfo: hasShippingInfo,
          confirmLabel: 'Confirmar Despacho',
        };
    }
  });

  // ── Shipment Tracking ─────────────────────────────────────

  readonly showShipmentTracking = computed(() => {
    const order = this.order();
    if (!order) return false;
    const delivery = order.delivery_type || 'direct_delivery';
    return (
      delivery === 'home_delivery' ||
      !!this.flowMetadata().tracking_number ||
      !!this.flowMetadata().carrier
    );
  });

  readonly trackingSteps = computed(() => {
    const order = this.order();
    if (!order) return [];

    const state = order.state;
    const stateOrder = [
      'created',
      'pending_payment',
      'processing',
      'shipped',
      'delivered',
      'finished',
    ];
    // B13 (release-855) — same `draft`/`pending_delivery` alias as
    // `lifecycleSteps` above; see `LIFECYCLE_STATE_ALIASES`.
    const stateIndex = stateOrder.indexOf(this.lifecycleLookupState(state));

    const steps = [
      { key: 'received', label: 'Orden recibida', status: 'pending' as string },
      {
        key: 'preparing',
        label: 'Preparando envío',
        status: 'pending' as string,
      },
      { key: 'in_transit', label: 'En camino', status: 'pending' as string },
      { key: 'delivered', label: 'Entregado', status: 'pending' as string },
    ];

    // Map order states to tracking steps
    if (stateIndex >= 0) steps[0].status = 'completed'; // received
    if (stateIndex >= 2) steps[1].status = 'completed'; // preparing (processing)
    if (stateIndex >= 3) {
      steps[1].status = 'completed';
      steps[2].status = stateIndex === 3 ? 'current' : 'completed'; // in_transit (shipped)
    }
    if (stateIndex >= 4) {
      steps[2].status = 'completed';
      steps[3].status = 'completed'; // delivered
    }

    // Mark current step
    if (stateIndex === 2) steps[1].status = 'current';
    if (stateIndex <= 1 && stateIndex >= 0) steps[0].status = 'current';

    return steps;
  });

  // ── Timeline Computed Signals (mapped to TimelineStep[]) ──

  /** Historial de auditoría — filtro por tipo de la línea de tiempo. */
  readonly historyFilter = signal<OrderHistoryFilter>('all');
  readonly historyFilters = ORDER_HISTORY_FILTERS;
  readonly isEventTimeline = computed<boolean>(
    () => !this.timelineLegacy() && this.sortedTimeline().length > 0,
  );

  setHistoryFilter(filter: OrderHistoryFilter): void {
    this.historyFilter.set(filter);
  }

  readonly history_timeline_steps = computed<TimelineStep[]>(() => {
    const logs = this.sortedTimeline();
    // CP-POS-SVC-PERF-001 / Bugfix — defensive: sortedTimeline already
    // returns [] when rawTimeline is non-iterable, but the parent
    // `TimelineComponent.current_step` throws NG0950 because the
    // `input.required<TimelineStep[]>()` saw `undefined`. Belt and braces:
    // if sortedTimeline ever returns a non-array, coerce.
    if (!Array.isArray(logs) || logs.length === 0) {
      const order = this.order();
      return [
        {
          key: 'created',
          label: 'Orden Creada',
          status: 'current' as const,
          date: order ? this.formatDate(order.created_at) : '',
        },
      ];
    }
    // order-truth-and-invoice-tz plan, Step 7 — `legacy:false` renders
    // ONLY from `order_events` (OrderEvent[]): deterministic label map by
    // `event_type` and store-timezone dates. `legacy:true` (orders older
    // than the change) keeps the exact `audit_logs` rendering below.
    if (!this.timelineLegacy()) {
      // Historial de auditoría: filtro simple por tipo (solo rama order_events).
      const filter = this.historyFilter();
      const events = (logs as OrderEvent[]).filter((evt) =>
        matchesOrderHistoryFilter(evt, filter),
      );
      if (events.length === 0) {
        return [
          {
            key: 'history-filter-empty',
            label: 'Sin movimientos de este tipo',
            status: 'current' as const,
            date: '',
          },
        ];
      }
      return events.map((evt, i) => ({
        key: `evt-${evt.id ?? i}`,
        label: this.getOrderEventLabel(evt),
        status:
          i === events.length - 1
            ? ('current' as const)
            : ('completed' as const),
        date: formatPanelDateTime(
          evt.created_at,
          this.settingsFacade.timezone(),
        ),
        data: evt,
      }));
    }
    const timezone = this.settingsFacade.timezone();
    const steps: TimelineStep[] = logs.map((log, i) => ({
      key: `log-${i}`,
      label: this.getTimelineLabel(log),
      status:
        i === logs.length - 1 ? ('current' as const) : ('completed' as const),
      // QUI-1063 — pasos del anticipo en la zona horaria de la tienda.
      date: isLodgingDepositEvent(log)
        ? lodgingDepositDate(log.created_at, timezone)
        : this.formatDate(log.created_at),
      data: log,
    }));
    // QUI-1063 — si la rama legacy solo trae pasos sintéticos del anticipo,
    // la orden no tiene historial propio: se conserva «Orden Creada».
    if (onlyLodgingDepositSteps(logs)) {
      const order = this.order();
      steps.unshift({
        key: 'created',
        label: 'Orden Creada',
        status: 'completed' as const,
        date: order ? this.formatDate(order.created_at) : '',
      });
    }
    return steps;
  });

  readonly lifecycle_steps_timeline = computed<TimelineStep[]>(() =>
    this.lifecycleSteps().map((step) => ({
      ...step,
      variant:
        step.status === 'terminal'
          ? ((step.key === 'cancelled'
              ? 'danger'
              : 'warning') as TimelineVariant)
          : ('default' as TimelineVariant),
    })),
  );

  readonly tracking_steps_timeline = computed<TimelineStep[]>(() =>
    this.trackingSteps().map((step) => ({
      key: step.key,
      label: step.label,
      status: step.status as TimelineStep['status'],
      variant: 'default' as TimelineVariant,
    })),
  );

  /**
   * Una orden cancelada no debe nada. Su `remaining_balance` guardado NO se pone
   * en 0 al cancelar: `reactivateOrder` lo usa para revivir cartera y cuotas. Por
   * eso todo saldo de esta pantalla pasa por aquí.
   */
  readonly isCancelledOrder = computed(() => this.order()?.state === 'cancelled');

  // ── Credit Order Computed Signals ────────────────────────────
  readonly isCreditOrder = computed(() => this.order()?.payment_form === '2');

  readonly isInstallmentCredit = computed(
    () => this.isCreditOrder() && this.order()?.credit_type === 'installments',
  );

  readonly isFreeCredit = computed(
    () => this.isCreditOrder() && this.order()?.credit_type === 'free',
  );

  /** Lo financiado al vender a crédito: no baja con las devoluciones. */
  private readonly creditFinanced = computed(() => {
    const order = this.order();
    return Number(order?.total_with_interest) || Number(order?.grand_total) || 0;
  });

  readonly creditTotal = computed(() => {
    const order = this.order();
    if (!order) return 0;
    // Las devoluciones que trae la orden, como el tiquete: llegan con su total.
    return creditTotalToday(
      this.creditFinanced(),
      Number(order.grand_total) || 0,
      order.refunds ?? this.orderRefunds(),
      order.order_installments?.[0]?.created_at,
    );
  });

  readonly totalPaid = computed(() => Number(this.order()?.total_paid) || 0);

  readonly remainingBalance = computed(() =>
    this.isCancelledOrder() ? 0 : Number(this.order()?.remaining_balance) || 0,
  );

  readonly creditInstallments = computed(() => displayInstallments(this.order()));

  readonly paymentProgress = computed(() => {
    const total = this.creditTotal();
    if (total <= 0) return 0;
    return Math.min(Math.round((this.totalPaid() / total) * 100), 100);
  });

  readonly nextInstallment = computed(() => {
    const installments = this.creditInstallments();
    return (
      installments.find(
        (i) =>
          i.state === 'overdue' ||
          i.state === 'pending' ||
          i.state === 'partial',
      ) || null
    );
  });

  readonly overdueCount = computed(() => {
    const installments = this.creditInstallments();
    return installments.filter((i) => i.state === 'overdue').length;
  });

  readonly interestTypeLabel = computed(() => {
    const type = this.order()?.interest_type;
    if (!type) return '';
    return type === 'simple' ? 'Simple' : 'Compuesto';
  });

  readonly totalInterestAmount = computed(() => {
    const installments = this.order()?.order_installments;
    if (!installments?.length) {
      const twi = Number(this.order()?.total_with_interest) || 0;
      const gt = Number(this.order()?.grand_total) || 0;
      return twi > gt ? Math.round((twi - gt) * 100) / 100 : 0;
    }
    return (
      Math.round(
        installments.reduce(
          (sum: number, i: any) => sum + (Number(i.interest_amount) || 0),
          0,
        ) * 100,
      ) / 100
    );
  });

  readonly effectiveInterestPercent = computed(() => {
    const grandTotal = Number(this.order()?.grand_total) || 0;
    if (grandTotal <= 0 || this.totalInterestAmount() <= 0) return 0;
    // El interés se fijó sobre la venta de entonces: un descuento posterior no sube el porcentaje.
    const principal = grandTotal + this.creditFinanced() - this.creditTotal();
    return Math.round((this.totalInterestAmount() / principal) * 10000) / 100;
  });

  // ── Sticky Header Configuration ───────────────────────────

  readonly headerTitle = computed(() => {
    const order = this.order();
    return order ? `Orden #${order.order_number}` : 'Cargando...';
  });

  readonly headerSubtitle = computed(() => {
    const order = this.order();
    if (!order) return '';
    const date = this.formatDate(order.created_at);
    const store = order.stores?.name || order.store_id;
    return `${date} • Tienda: ${store}`;
  });

  readonly headerBadgeText = computed(() => {
    const order = this.order();
    return order ? this.formatStatus(order.state) : '';
  });

  /**
   * QUI-578 — tooltip of the "Estado forzado" indicator; null hides it. Only
   * changes that skipped the state machine (`forced === true`) are flagged.
   */
  readonly forcedTransitionHint = computed(() =>
    forcedTransitionTooltip(
      this.order()?.forced_transition,
      (state) => this.formatStatus(state),
      (iso) => this.formatDate(iso),
    ),
  );

  /**
   * QUI-1014 — the order state pill uses the shared `app-badge` with the
   * platform-wide state scale (same color as «Entregado», «En preparación»…
   * in KDS, agenda and Production). `headerBadgeColor` stays as the legacy
   * fallback of the sticky header.
   */
  readonly headerBadgeVariant = computed<BadgeVariant>(() =>
    orderStateVariant(this.order()?.state),
  );

  readonly headerBadgeColor = computed<StickyHeaderBadgeColor>(() => {
    const order = this.order();
    if (!order) return 'gray';
    const colorMap: Record<string, StickyHeaderBadgeColor> = {
      draft: 'gray',
      created: 'gray',
      pending_payment: 'yellow',
      processing: 'blue',
      shipped: 'blue',
      delivered: 'green',
      cancelled: 'red',
      refunded: 'yellow',
      finished: 'green',
    };
    return colorMap[order.state || ''] || 'gray';
  });

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'print',
      label: 'Imprimir ticket',
      variant: 'outline',
      icon: 'printer',
    },
    // Tiquete de despacho del gate (`formatType: 'dispatch_ticket'` desde
    // los datos de la orden). Siempre habilitado.
    {
      id: 'print-dispatch-ticket',
      label: 'Imprimir despacho',
      variant: 'outline',
      icon: 'package',
    },
    // Entrega lo que cocina (KDS `ready`) o producción ya terminaron, con
    // la misma llamada que la acción por ítem. Solo aparece si hay algo.
    {
      id: 'deliver-ready',
      label: `Entregar (${this.readyToDeliverItems().length})`,
      variant: 'primary',
      icon: 'check-check',
      loading: this.deliveringAll(),
      disabled: this.deliveringAll(),
      visible: this.readyToDeliverItems().length > 0,
      title: 'Marca como entregados los platos listos en cocina o terminados en producción',
    },
  ]);

  /**
   * QUI-764b — predicado MANUAL del tiquete de despacho. Decide si el
   * botón `Imprimir despacho` debe estar habilitado y si el handler
   * `printDispatchTicket` debe imprimir. Una sola fuente de verdad:
   * `headerActions.disabled` y el handler consultan este computed.
   *
   * **Asimetría con el auto-print (importante)**: el botón manual responde
   * otra pregunta que `shouldAutoPrintDispatchTicket`. El operador ya
   * PIDIÓ imprimir; la pulsación es el opt-in. La guarda de entrega del
   * predicado de auto-impresión (`pickup` / `home_delivery` /
   * `isShippingSale` como positivos; `direct_delivery` / `dine_in` /
   * `other` como negativos) NO aplica acá — codifica política de
   * "qué merece imprimirse solo, sin que nadie lo pida". Mezclar las
   * dos superficies rompió `pickup` por defecto (regresión detectada
   * por auditoría).
   *
   * Política MANUAL vigente:
   *   1. La pulsación es opt-in explícito; la activación del formato
   *      dispatch_ticket se valida al imprimir desde Formatos de impresión.
   *   2. `delivery_type === 'direct_delivery'` (mostrador puro) — solo
   *      permitido si el admin prendió `print_dispatch_ticket_on_counter`.
   *   3. cualquier otro `delivery_type` (incluido `pickup`, `home_delivery`,
   *      `dine_in`, `other`, `null`) — permitido.
   *
   * NO confundir con `autoPrintDispatchTicket` (más abajo, líneas 2572+):
   * ese SÍ usa `shouldAutoPrintDispatchTicket('automatic', ctx)` porque su
   * trigger es automático y necesita la política de auto-impresión completa.
   */
  readonly canPrintDispatchTicketExplicit = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    const receipts = this.settingsFacade.receipts();
    const counterEnabled = receipts?.print_dispatch_ticket_on_counter ?? false;
    // Mostrador puro: requiere opt-in explícito por admin. Para el resto,
    // el click del operador es el opt-in suficiente.
    if (order.delivery_type === 'direct_delivery' && !counterEnabled) {
      return false;
    }
    return true;
  });

  readonly paymentReceiptSubtitle = computed(() => {
    const receipt = this.paymentReceiptPreview();
    if (!receipt) return '';
    const by = receipt.uploadedBy ? ` por ${receipt.uploadedBy}` : '';
    return receipt.uploadedAt
      ? `Subido${by} · ${this.formatDate(receipt.uploadedAt)}`
      : 'Archivo adjunto por el cliente';
  });

  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private fb = inject(FormBuilder);
  private ordersService = inject(StoreOrdersService);
  private ordersFlowService = inject(OrdersService);
  private customersService = inject(CustomersService);
  private http = inject(HttpClient);
  private dialogService = inject(DialogService);
  private tablesService = inject(TablesService);
  private toastService = inject(ToastService);
  private paymentMethodsService = inject(PaymentMethodsService);
  public shippingMethodsService = inject(ShippingMethodsService);
  private currencyService = inject(CurrencyFormatService);
  private authFacade = inject(AuthFacade);
  private ticketService = inject(PosTicketService);
  private orderTicketService = inject(OrderTicketService);
  private posShippingService = inject(PosShippingService);
  // Plan F5 — la factura de venta se emite desde la orden. Sale sólo si la
  // orden NO tiene ya una `sales_invoice` aceptada — reintentar una emisión
  // gastaría un consecutivo autorizado ante la DIAN.
  private invoicingService = inject(InvoicingService);
  private documentPrintService = inject(DocumentPrintService);
  /**
   * `GET store/invoicing/dian-config/emission-status` — la ÚNICA fuente para
   * decidir si esta tienda está emitiendo facturas electrónicas de verdad.
   *
   * No se deriva de `fiscal_status.invoicing`: ese flag sólo dice que el
   * wizard fiscal se completó, así que una tienda con el set de pruebas en
   * curso lo pasaría y vería un botón que el backend rechaza con
   * `INVOICING_ENABLEMENT_001` — el consecutivo no se quema, pero el operador
   * ya hizo clic esperando una factura. El predicado es el mismo que aplica
   * `InvoiceEmissionGateService.assertElectronicEmissionLive`:
   * `environment === 'production' && enablement_status === 'enabled'`.
   */
  private readonly dianConfigApi = inject(DianConfigApiService);
  /**
   * `Actions` del feature `invoicing` que la ruta `orders/:id` provee. Se usa
   * SÓLO para saber si el modal reutilizado mutó la factura — ver
   * `invoiceMutatedInModal`.
   */
  private readonly invoicingActions$ = inject(Actions);
  private readonly store = inject(Store);
  // Plan KDS fire-flows (F3): manual selective fire for online orders
  // with `prepared` items that were never auto-fired (the auto-fire
  // runs in the payment $transaction; for orders paid before this
  // patch, or for online orders not auto-fireable, the operator can
  // dispatch them from this page).
  private kitchenTicketsService = inject(KitchenTicketsService);
  protected readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  // Carril B - B3: SSE del detalle. connect(orderId) en el init del page,
  // disconnect via DestroyRef cuando el componente se destruye. Un effect
  // reacciona a `lastRelevantEvent()` y dispara `loadData()` para
  // re-hidratar el detalle con la nueva foto del backend.
  private readonly orderDetailSse = inject(OrderDetailSseService);
  // Bug 4 — traceability order → dispatch note → route.
  private dispatchNotesService = inject(DispatchNotesService);
  // Fase F8 — publicar la orden al pool de reparto (Vendix Repartos).
  private repartosService = inject(RepartosService);
  // CP-DTLP Phase E.3 — disparador 2 manual desde la pantalla de la orden.
  // El POS tiene su propio disparador (E.1/E.2) en `pos-order-confirmation`:
  // desde acá sólo lanzamos el manual al pulsar el botón del header o de
  // la card "Gestión de Envío".
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  private readonly countryService = inject(CountryService);
  // CP-DTLP Phase E.3 — guard del disparador manual (default true ADR-7).
  readonly settingsFacade = inject(StoreSettingsFacade);

  constructor() {
    this.vexiHosts.register(this.vexiHostAdapter);
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.vexiHosts.unregister(this.vexiHostAdapter);
    });

    this.currencySymbol = this.currencyService.currencySymbol;
    this.isPrivilegedUser.set(
      this.authFacade.isAdmin() || this.authFacade.isOwner(),
    );

    this.shippingAssignForm = this.fb.group({
      shipping_method_id: [null],
      shipping_cost: [0],
    });

    this.shipForm = this.fb.group({
      tracking_number: [''],
      carrier: [''],
      notes: [''],
    });

    this.deliverForm = this.fb.group({
      delivered_to: [''],
      delivery_notes: [''],
    });

    this.cancelForm = this.fb.group({
      reason: ['', [Validators.required, Validators.minLength(3)]],
    });

    this.reactivateForm = this.fb.group({
      reason: ['', [Validators.minLength(3)]],
    });

    this.resolveRefundForm = this.fb.group({
      // 'completed' is the common case (operator confirms a stuck refund went
      // through the gateway). 'failed' closes the refund without a reversal —
      // both are accepted server-side (ResolveRefundDto enum).
      target_state: ['completed', Validators.required],
      // ERR-03 surfaces server-side as 422; the form mirrors it locally so the
      // submit button stays disabled while the user types nothing (and stops
      // obsessing about the 2000-char backend cap by warning client-side).
      resolution_notes: ['', [Validators.required, Validators.maxLength(2000)]],
      // PR #843 finding 1: backend requires payout reference + channel for
      // 'completed' (REF_PAYOUT_REQUIRED_001). Validators toggle below.
      payout_reference: [''],
      payout_channel: [''],
    });
    this.resolveRefundForm
      .get('target_state')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((state) => this.syncResolvePayoutValidators(state));

    // Una sola lectura por montaje del detalle: `is_live` cambia cuando el
    // comerciante promueve a producción desde Configuración fiscal, no
    // mientras mira una orden.
    this.dianConfigApi
      .getDianEmissionStatus()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) =>
          this.electronicEmissionLive.set(response?.data?.is_live === true),
        error: () => this.electronicEmissionLive.set(false),
      });

    // Umbral de 5 UVT: solo informativo. Se pide una vez, y solo si esta orden
    // puede mostrar el aviso. Si falla queda null y no se avisa.
    let uvtThresholdRequested = false;
    effect(() => {
      if (uvtThresholdRequested || !this.uvtNoticeApplies()) return;
      uvtThresholdRequested = true;
      untracked(() =>
        this.invoicingService
          .getPosUvtThreshold()
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (response) => this.uvtThreshold.set(response?.data ?? null),
            error: () => this.uvtThreshold.set(null),
          }),
      );
    });

    // Mismas trece acciones que `InvoicingEffects.mutationSuccess$` trata como
    // mutación. No se duplica la lista por gusto: no hay un símbolo exportado
    // que la contenga, y derivarla por convención de nombre ('…Success')
    // dejaría entrar `loadInvoiceSuccess`, que no muta nada y volvería la
    // recarga incondicional otra vez.
    this.invoicingActions$
      .pipe(
        ofType(
          InvoicingActions.createInvoiceSuccess,
          InvoicingActions.createFromOrderSuccess,
          InvoicingActions.updateInvoiceSuccess,
          InvoicingActions.deleteInvoiceSuccess,
          InvoicingActions.validateInvoiceSuccess,
          InvoicingActions.sendInvoiceSuccess,
          InvoicingActions.createCreditNoteSuccess,
          InvoicingActions.createDebitNoteSuccess,
          InvoicingActions.issueNoteSuccess,
          InvoicingActions.acceptInvoiceSuccess,
          InvoicingActions.rejectInvoiceSuccess,
          InvoicingActions.cancelInvoiceSuccess,
          InvoicingActions.voidInvoiceSuccess,
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.invoiceMutatedInModal.set(true));

    // B.3 — resultados del flujo sugerencia de NC (solo reaccionan cuando hay
    // un flujo activo en `refundNoteState`; el modal de notas usa el suyo).
    this.invoicingActions$
      .pipe(
        ofType(InvoicingActions.createCreditNoteSuccess),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ invoice }) => this.onRefundNoteCreated(invoice));
    this.invoicingActions$
      .pipe(
        ofType(InvoicingActions.createCreditNoteFailure),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((failure) => this.onRefundNoteCreateFailed(failure));
    this.invoicingActions$
      .pipe(
        ofType(InvoicingActions.issueNoteSuccess),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ invoice }) => this.onRefundNoteIssued(invoice));
    this.invoicingActions$
      .pipe(
        ofType(InvoicingActions.issueNoteFailure),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((failure) => this.onRefundNoteIssueFailed(failure.error));

    this.route.paramMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        this.refundNoteState.set(null);
        this.refundSourceChoices.set({});
        this.refundShippingChoice.set(null);
        this.orderId = params.get('id');
        // QUI-885: al cambiar de orden se cierra la configuración de reparto.
        this.showSplitConfig.set(false);
        // Historial: el filtro de la orden anterior no se arrastra a la nueva.
        this.historyFilter.set('all');
        // QUI-886: se capturan los query params que el listado preservó en la
        // URL del detalle para devolverlos en "Volver".
        const qp = this.route.snapshot.queryParamMap;
        const returnTo = qp.get('return_to');
        this.backExplicit.set(isInternalReturnUrl(returnTo));
        if (isInternalReturnUrl(returnTo)) {
          const tree = this.router.parseUrl(returnTo);
          this.backRoute.set(returnTo.split(/[?#]/)[0]);
          const rq: Record<string, string> = {};
          for (const [k, v] of Object.entries(tree.queryParams)) {
            if (typeof v === 'string') rq[k] = v;
          }
          this.listReturnQuery.set(Object.keys(rq).length > 0 ? rq : undefined);
        } else {
          this.backRoute.set('/admin/orders');
          const back: Record<string, string> = {};
          for (const key of qp.keys) {
            if (key === 'pagar') continue;
            const value = qp.get(key);
            if (value != null) back[key] = value;
          }
          this.listReturnQuery.set(
            Object.keys(back).length > 0 ? back : undefined,
          );
        }
        this.payOnLoad = qp.get('pagar') === '1';
        if (this.orderId) {
          // Carril B - B3: abre el SSE del detalle filtrado por esta orden.
          // Idempotente: si navegamos a otra orden, connect() cierra la
          // anterior y abre una nueva.
          this.orderDetailSse.connect(Number(this.orderId));
          this.loadData();
        }
      });

    // Carril B - B3: cuando llega un evento relevante al SSE, re-hidrata el
    // detalle. `lastRelevantEvent()` ya filtra por order_id en el cliente;
    // el effect solo dispara si el signal cambia. Sin debounce: el detalle
    // del backend es barato y queremos consistencia inmediata.
    effect(() => {
      const evt = this.orderDetailSse.lastRelevantEvent();
      // Defensa: el servicio es root; un evento de otra orden nunca recarga
      // esta.
      if (evt && this.orderId && evt.order_id === Number(this.orderId)) {
        // Chip de la orden de producción: pinta el estado nuevo al instante
        // (sin esperar el GET) y luego re-hidrata como cualquier evento.
        if (evt.kind === 'order.production_status_changed') {
          untracked(() => this.applyProductionOrderEvent(evt.raw));
        }
        untracked(() => this.splitRefreshKey.update((value) => value + 1));
        void this.saleTicket.checkPending(this.orderId);
        this.loadData();
      }
    });

    this.listenQuietRefresh();
    effect(() => {
      if (this.orderDetailSse.kitchenChange() > 0) this.quietRefresh$.next();
    });

    // Cleanup: cierra el SSE cuando el componente se destruye (navegacion
    // fuera del detalle). `OrderDetailSseService` es providedIn:'root'
    // asi que sobrevive entre ordenes, pero igual cortamos la conexion.
    this.destroyRef.onDestroy(() => {
      this.orderDetailSse.disconnect();
    });
  }

  /** QUI-1351 — un pago o comprobante guardado en otro equipo relee las cuentas divididas. */
  readonly splitRefreshKey = signal(0);
  /** Resumen de la división para la franja informativa de la orden principal. */
  readonly splitSummary = signal<{
    accounts: number;
    total: number;
    paid: number;
  } | null>(null);

  /**
   * Scroll + foco al panel de cuentas (`#splitAccountsAnchor`), mismo patrón
   * que `focusGestionEnvio`. Espera al siguiente render porque el panel se
   * monta recién al fijar `showSplitConfig`.
   */
  focusSplitAccounts(): void {
    afterNextRender(
      () => {
        const el = document.getElementById('splitAccountsAnchor');
        if (!el) return;
        const reduceMotion = prefersReducedMotion();
        el.scrollIntoView({
          behavior: reduceMotion ? 'auto' : 'smooth',
          block: 'start',
        });
        window.setTimeout(
          () => el.focus({ preventScroll: true }),
          reduceMotion ? 0 : 350,
        );
      },
      { injector: this.injector },
    );
  }

  onFinancialAccountsLoaded(result: SplitResult | null): void {
    this.splitAccounts.set(result?.accounts ?? []);
    if (result && result.split_group_id) {
      const total = Number(result.original_total) || 0;
      const pending = (result.accounts ?? []).reduce(
        (sum, a) => sum + (Number(a.remaining_balance) || 0),
        0,
      );
      this.splitSummary.set({
        accounts: result.accounts?.length ?? 0,
        total,
        paid: Math.max(0, total - pending),
      });
    } else {
      this.splitSummary.set(null);
    }
    this.order.update((order) =>
      order
        ? {
            ...order,
            active_financial_split_id: result?.split_group_id ?? null,
          }
        : order,
    );
  }

  onFinancialAccountsChanged(result: SplitResult | null): void {
    this.onFinancialAccountsLoaded(result);
    this.loadData();
  }

  /**
   * QUI-1368 — relee la orden sin tapar la pantalla, para que «Entregar» aparezca
   * cuando la cocina o la Barra marca listo. Varios avisos seguidos hacen una sola
   * lectura; si otra carga cambió la orden mientras tanto, se vuelve a leer. Con
   * una carga general en curso espera a que termine, y si la lectura falla (la
   * red recién vuelve) reintenta dos veces.
   */
  private readonly quietRefresh$ = new Subject<void>();
  private readonly isLoading$ = toObservable(this.isLoading);

  private listenQuietRefresh(): void {
    this.quietRefresh$
      .pipe(
        debounceTime(300),
        switchMap(() => this.isLoading$.pipe(filter((loading) => !loading), take(1))),
        switchMap(() =>
          defer(() => {
            const before = this.order();
            if (!this.orderId || !before) return EMPTY;
            return this.ordersService
              .getOrderById(this.orderId)
              .pipe(map((order) => ({ order, before })));
          }).pipe(
            retry({ count: 2, delay: (_, attempt) => timer(attempt * 2000) }),
            catchError(() => EMPTY),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ order, before }) => {
        if (this.isLoading() || this.order() !== before) {
          this.quietRefresh$.next();
          return;
        }
        if (order) this.order.set(this.normalizeOrderPayload(order));
      });
  }

  loadData(): void {
    if (!this.orderId || this.destroyed) return;

    this.isLoading.set(true);
    this.error.set(null);

    // QUI-1396 — estas tres solo necesitan el número de la orden: salen junto
    // con ella en vez de esperar a que llegue.
    this.loadRefunds();
    this.returnDecisionsTick.update((tick) => tick + 1);
    // Paso 8 — cobertura refund↔NC por línea (badges, guardas, banner FE→NC)
    this.loadRefundCoverage();
    // Bug 4 — load dispatch notes (remisiones) for traceability.
    this.loadDispatchNotes();

    forkJoin({
      order: this.ordersService.getOrderById(this.orderId),
      // El historial es secundario: si falla, la orden se muestra igual
      // con el historial vacío en vez de tumbar toda la vista.
      timeline: this.ordersService
        .getOrderTimeline(this.orderId)
        .pipe(catchError(() => of(null))),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ order, timeline }) => {
          // CP-POS-SVC-PERF-001 / F.14-Round2 — defensive envelope
          // detection. If a service upgrade accidentally regresses and
          // returns `{success, data}` again, this catches the leak and
          // unwraps locally instead of spreading the envelope across the
          // Order signal (which would render every field as undefined
          // and "$0" totals).
          const orderData =
            order && typeof order === 'object' && 'success' in order
              ? ((order as any).data ?? order)
              : order;
          this.order.set(this.normalizeOrderPayload(orderData));

          // order-truth-and-invoice-tz plan, Step 7 — `getOrderTimeline`
          // normalizes to `{legacy, events}`. Defensive fallback (bare
          // array / envelope leak) keeps the pre-fork behaviour: treat it
          // as legacy `audit_logs` rows rather than crash the page.
          const timelineResponse = timeline as any;
          if (Array.isArray(timelineResponse)) {
            this.timelineLegacy.set(true);
            this.rawTimeline.set(timelineResponse);
          } else {
            this.timelineLegacy.set(timelineResponse?.legacy !== false);
            this.rawTimeline.set(
              Array.isArray(timelineResponse?.events)
                ? timelineResponse.events
                : Array.isArray(timelineResponse?.data)
                  ? timelineResponse.data
                  : [],
            );
          }
          this.isLoading.set(false);

          // Load payment methods if order can accept payment
          const needsPayment =
            orderData.state === 'draft' ||
            orderData.state === 'created' ||
            orderData.payment_form === '2' ||
            (orderData.state === 'shipped' &&
              !(orderData.payments || []).some(
                (p: any) => p.state === 'succeeded',
              ));
          if (needsPayment) {
            this.loadPaymentMethods();
          }

          // B.2 — NC/ND de la factura para las cards (GET :id/notes).
          this.loadInvoiceNotes();

          if (this.payOnLoad) {
            this.payOnLoad = false;
            if (this.canRegisterUnpaidPayment()) this.openPayModal();
          }
        },
        error: (err) => {
          console.error('Error loading order data:', err);
          this.error.set('No se pudo cargar la orden.');
          this.isLoading.set(false);
        },
      });
  }

  loadPaymentMethods(): void {
    this.paymentMethodsService
      .getStorePaymentMethods({ state: PaymentMethodState.ENABLED, limit: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          const methods = res?.data || res || [];
          this.paymentMethods.set(Array.isArray(methods) ? methods : []);
        },
        error: () => {
          this.paymentMethods.set([]);
        },
      });
  }

  loadRefunds(): void {
    if (!this.orderId) return;
    this.ordersService
      .getOrderRefunds(this.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (refunds) => {
          this.orderRefunds.set(
            (Array.isArray(refunds) ? refunds : []).map((r: any) => ({
              ...r,
              amount: Number(r.amount),
            })),
          );
          this.loadMoneyRefundDebts();
        },
        error: () => {
          this.orderRefunds.set([]);
          this.moneyRefundDebts.set(new Map());
        },
      });
  }

  /** Solo se pregunta si hay dinero devuelto sin productos que nadie dejó como descuento. */
  private loadMoneyRefundDebts(): void {
    const mayOwe = this.orderRefunds().some(
      (refund) =>
        refund.state === 'completed' &&
        refund.order_effect !== 'discount' &&
        !refund.refund_items?.length,
    );
    if (!mayOwe || !this.orderId || !this.hasNamedPermission('store:orders:order_flow:create')) {
      this.moneyRefundDebts.set(new Map());
      return;
    }
    this.ordersService
      .getMoneyRefundOptions(this.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) =>
          this.moneyRefundDebts.set(
            new Map((options.debts ?? []).map((debt) => [debt.refund_id, debt])),
          ),
        error: () => this.moneyRefundDebts.set(new Map()),
      });
  }

  loadRefundCoverage(): void {
    if (!this.orderId) return;
    this.ordersService
      .getRefundCoverage(this.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (coverage) => {
          this.refundCoverage.set(coverage ?? null);
        },
        error: () => {
          // Degradación explícita: badges y guardas usan el cruce local
          // `refundedQtyByLine`; el banner FE→NC simplemente no aparece.
          this.refundCoverage.set(null);
        },
      });
  }

  // ── Action Dispatcher ──────────────────────────────────────

  executeAction(actionId: string): void {
    switch (actionId) {
      case 'pay':
        this.openPayModal();
        break;
      case 'confirm-payment':
      case 'confirm-payment-shipped':
        this.confirmPayment();
        break;
      case 'cancel-payment':
        this.cancelPayment();
        break;
      case 'edit-order':
        this.openItemsEditModal();
        break;
      case 'replace-credit-sale':
        this.router.navigate(['/admin/pos'], {
          queryParams: { [REPLACE_ORDER_PARAM]: this.order()?.id },
        });
        break;
      case 'apply-customer-tier':
        this.offerCustomerTier(null, this.order()?.customer_id ?? null, true);
        break;
      case 'ship':
        this.openShipModal();
        break;
      case 'deliver':
        this.openDeliverModal();
        break;
      case 'finish':
        this.confirmDelivery();
        break;
      case 'cancel':
        this.openCancelModal();
        break;
      case 'reactivate':
        this.openReactivateModal();
        break;
      case 'refund':
        this.openRefundModal();
        break;
      case 'manual-ship':
        this.handleManualShip();
        break;
      case 'manual-ready-pickup':
        this.submitManualStateTransition('shipped');
        break;
      case 'direct-deliver':
        this.handleDirectDeliver();
        break;
      case 'credit-payment':
        this.openPayModal();
        break;
      case 'split-account':
        // QUI-885: abre la configuración de reparto bajo demanda.
        this.showSplitConfig.set(true);
        this.focusSplitAccounts();
        break;
      case 'generate-dispatch':
        this.openDispatchModal();
        break;
      case 'dispatch-order':
        this.openDispatchSelector();
        break;
    }
  }

  // ── Flow Actions ───────────────────────────────────────────

  /** QUI-1519 — se llegó desde un aviso de pago (`?pagar=1`): se abre el cobro una vez. */
  private payOnLoad = false;

  /** «Avisó Ana» en un pago que caja aún no registra. */
  protected reportedBy(payment: Payment): string | null {
    const report = reportOf(payment);
    return report && reportedByLabel(report);
  }

  protected reportRejected(payment: Payment): boolean {
    return reportOf(payment)?.rejected === true;
  }

  openPayModal(): void {
    if (this.order()?.active_financial_split_id) {
      this.toastService.info('Cobra desde el panel de cuentas independientes.');
      return;
    }
    if (this.paymentMethods().length === 0) {
      this.loadPaymentMethods();
    }
    this.preSelectedInstallment.set(null);
    this.payModalError.set(null);
    this.couponError.set(null);
    this.showPayModal.set(true);
  }

  // ── QUI-1287: abono a crédito con varios métodos ────────────
  /** Clave del intento en curso; cambia cuando cambia lo que se va a cobrar. */
  private abonoAttempt: { content: string; key: string } | null = null;
  readonly verifyingPaymentId = signal<number | null>(null);
  readonly discardingPaymentId = signal<number | null>(null);
  readonly answeringAddi = signal<{ paymentId: number; answer: AddiLateAnswer } | null>(null);
  protected readonly isPendingOnlineAbono = isPendingOnlineAbono;
  protected readonly onlineAbonoNextStep = onlineAbonoNextStep;
  protected readonly pendingOnlineSurplus = pendingOnlineSurplus;
  protected readonly surplusResolutions = surplusResolutions;
  /** QUI-1360 — pago cuyo sobrante se está devolviendo o abonando. */
  readonly surplusPaymentId = signal<number | null>(null);
  /** Los mismos permisos que pide el servidor para cada salida. */
  readonly canReturnSurplus = computed(() => this.hasNamedPermission('store:orders:order_flow:create'));
  readonly canApplySurplus = computed(() => this.hasNamedPermission('store:accounts_receivable:payment'));
  protected readonly surplusActionLabel = computed(() =>
    !this.canApplySurplus() ? 'Devolver' : this.canReturnSurplus() ? 'Devolver o abonar' : 'Abonar',
  );

  protected surplusResolutionText(done: CreditSurplusResolution): string {
    const amount = this.currencyService.format(done.amount);
    if (done.kind === 'applied') {
      return Number(done.order_id) === Number(this.order()?.id)
        ? `${amount} de este pago se abonaron después a esta venta.`
        : `${amount} de este pago se abonaron a la venta ${done.order_number ?? `#${done.order_id}`}.`;
    }
    return `${amount} de este pago se le devolvieron al cliente ${
      done.method === 'cash' ? 'en efectivo' : 'por transferencia'
    }${done.reference ? ` (ref. ${done.reference})` : ''}.`;
  }

  /**
   * Mismo contenido que la huella del servidor: métodos, montos y cuota. En contado
   * suma la propina y el saldo: con otro saldo, el mismo monto es otro cobro.
   */
  private abonoIdempotencyKey(dto: PayOrderDto, tip = 0, balance = 0): string {
    const cents = (amount: unknown) => Math.round(Number(amount ?? 0) * 100);
    const legs = dto.payments?.length
      ? dto.payments.map((leg) => [leg.store_payment_method_id, cents(leg.amount)])
      : [[dto.store_payment_method_id, cents(dto.amount)]];
    const content = JSON.stringify([this.orderId, legs, dto.installment_id ?? null, cents(tip), cents(balance)]);
    if (this.abonoAttempt?.content !== content) {
      this.abonoAttempt = { content, key: crypto.randomUUID() };
    }
    return this.abonoAttempt.key;
  }

  private onAbonoRegistered(res: PayOrderResponse): void {
    this.abonoAttempt = null;
    const online = res.online_payment;
    if (!online) return;
    const amount = this.currencyService.format(online.amount);
    if (online.state === 'failed') {
      this.toastService.error(
        `El pago en línea de ${amount} no se aprobó y no bajó el saldo. ${online.message ?? ''}`.trim(),
      );
      return;
    }
    if (online.state !== 'pending') return;
    const next = online.next_action;
    const step =
      next?.url || next?.qr_image
        ? ' Complétalo desde el Historial de Pagos de esta orden.'
        : next?.preparing
          ? ' El banco aún prepara su página: toca «Verificar pago» en el Historial de Pagos en unos segundos.'
          : '';
    this.toastService.info(
      `El pago en línea de ${amount} queda pendiente: el saldo baja cuando se confirme.${step}`,
    );
  }

  /** «Verificar pago» de un abono en línea pendiente. */
  verifyOnlineAbono(paymentId: number): void {
    if (this.verifyingPaymentId() !== null || this.discardingPaymentId() !== null) return;
    this.verifyingPaymentId.set(paymentId);
    const ticket = this.abonoTicket(this.orderId);
    this.ordersService
      .verifyOnlineAbono(paymentId)
      .pipe(
        tap(ticket),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (status) => {
          this.verifyingPaymentId.set(null);
          this.onOnlineAbonoStatus(status);
        },
        error: () => {
          this.verifyingPaymentId.set(null);
          this.toastService.error('No se pudo verificar el pago. Intenta de nuevo.');
        },
      });
  }

  /** «Descartar» un abono en línea pendiente para volver a usar su monto. */
  async discardOnlineAbono(payment: Payment): Promise<void> {
    if (this.verifyingPaymentId() !== null || this.discardingPaymentId() !== null) return;
    const amount = this.currencyService.format(Number(payment.amount));
    const confirmed = await this.dialogService.confirm({
      title: '¿Descartar el pago en línea?',
      message: `Los ${amount} vuelven a quedar disponibles para cobrarlos por otro medio. Hazlo solo si el cliente ya no va a pagar en línea: si aun así paga, el dinero se aplica al saldo que quede y lo que sobre queda por conciliar.`,
      confirmText: 'Descartar pago',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    const paymentId = Number(payment.id);
    this.discardingPaymentId.set(paymentId);
    const ticket = this.abonoTicket(this.orderId);
    this.ordersService
      .discardOnlineAbono(paymentId)
      .pipe(
        tap(ticket),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (status) => {
          this.discardingPaymentId.set(null);
          if (status.state === 'failed') {
            this.toastService.success(
              `Pago en línea descartado. Los ${amount} vuelven a estar disponibles.`,
            );
            this.loadData();
            return;
          }
          // Wompi ya lo había resuelto: se aplicó en vez de descartarse.
          this.onOnlineAbonoStatus(status);
        },
        error: (err: { errorCode?: string | null }) => {
          this.discardingPaymentId.set(null);
          this.toastService.error(
            err?.errorCode === 'PAY_CREDIT_DISCARD_UNVERIFIED'
              ? 'Wompi no responde y no se sabe si el cliente ya pagó, así que no se descartó. Intenta de nuevo en unos minutos.'
              : 'No se pudo descartar el pago. Actualiza la orden e intenta de nuevo.',
          );
        },
      });
  }

  /** QUI-1406 — «Addi ya la canceló» o «Addi me la pagó», con confirmación previa. */
  async answerAddi(payment: Payment, answer: AddiLateAnswer): Promise<void> {
    if (this.answeringAddi() !== null) return;
    const paid = answer === 'paid';
    const amount = this.currencyService.format(Number(payment.amount));
    const closed = ['cancelled', 'refunded'].includes(this.order()?.state ?? '');
    const confirmed = await this.dialogService.confirm({
      title: paid ? '¿Addi te pagó esta compra?' : '¿Addi ya canceló esta compra?',
      message: !paid
        ? `Los ${amount} no cuentan como pago de este pedido y no hay nada que devolver. Confírmalo solo si la ves cancelada en el portal de aliados de Addi: después no se puede cambiar.`
        : closed
          ? `Este pedido está cancelado: los ${amount} quedan como una devolución pendiente. Si vas a entregarlo, primero reactívalo y luego responde. Después no se puede cambiar.`
          : `Los ${amount} cuentan como pago de este pedido hasta donde alcance lo que debe; lo que sobre queda para devolver. Confírmalo solo si Addi ya te la pagó: después no se puede cambiar.`,
      confirmText: paid ? 'Sí, me la pagó' : 'Sí, la canceló',
      cancelText: 'Volver',
      confirmVariant: 'primary',
    });
    // Dos toques seguidos abren dos preguntas: solo se envía una respuesta.
    if (!confirmed || this.answeringAddi() !== null) return;
    const paymentId = Number(payment.id);
    this.answeringAddi.set({ paymentId, answer });
    const orderId = this.orderId;
    const since = Date.now();
    this.ordersService
      .answerAddiLatePayment(paymentId, answer)
      .pipe(
        tap({
          next: ({ payment_applied }) => {
            // `false`: la orden ya estaba pagada y este dinero quedó por devolver.
            if (paid && payment_applied !== false) void this.saleTicket.afterCharge(orderId);
          },
          // Se perdió la respuesta: pudo quedar pagada.
          error: (error: unknown) => {
            if (paid && mayHaveCharged(error)) void this.saleTicket.afterCharge(orderId, { uncertain: true, since });
          },
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ message }) => {
          this.answeringAddi.set(null);
          this.toastService.success(message);
          this.loadData();
        },
        error: (err: unknown) => {
          this.answeringAddi.set(null);
          this.toastService.error(extractApiErrorMessage(err));
          this.loadData();
        },
      });
  }

  /** Falló «Confirmar pago» en esta pantalla: el reintento sí pide el ticket. */
  private confirmFailed: { orderId: string; since: number } | null = null;

  /** El abono en línea ya se resolvió: pide el ticket aunque se salga de la orden. */
  private abonoTicket(orderId: string | null) {
    const since = Date.now();
    return {
      next: (status: OnlineAbonoStatus) => {
        if (status.state !== 'succeeded' && status.state !== 'captured') return;
        void this.saleTicket.afterCharge(orderId, { invoice: false });
      },
      // Se perdió la respuesta: el pago pudo quedar aplicado.
      error: (error: unknown) => {
        if (mayHaveCharged(error)) {
          void this.saleTicket.afterCharge(orderId, { invoice: false, uncertain: true, since });
        }
      },
    };
  }

  /** Muestra lo que de verdad pasó con el pago y refresca la orden si cambió. */
  private onOnlineAbonoStatus(status: OnlineAbonoStatus): void {
    if (status.state === 'pending' || status.state === 'authorized') {
      const next = status.next_action;
      if (next?.url || next?.qr_image) {
        this.toastService.info(
          'El pago sigue pendiente. Complétalo desde el Historial de Pagos de esta orden.',
        );
        this.loadData();
        return;
      }
      this.toastService.info(
        next?.preparing
          ? 'El banco todavía no entrega su página de pago. Verifica de nuevo en unos segundos.'
          : 'El pago en línea sigue sin confirmarse.',
      );
      return;
    }
    const unapplied = status.unapplied_amount ?? 0;
    if (status.state !== 'succeeded' && status.state !== 'captured') {
      this.toastService.error('El pago en línea no se aprobó. El saldo no cambió.');
    } else if (unapplied > 0) {
      this.toastService.warning(
        `Wompi recibió el pago, pero ${this.currencyService.format(unapplied)} no se aplicó al saldo y queda por conciliar.`,
      );
    } else {
      this.toastService.success('Pago en línea confirmado. El saldo ya se actualizó.');
    }
    this.loadData();
  }

  /**
   * User-facing copy for the 4 multi-tender error codes `flow/pay` can
   * surface. Stored locally because these codes do not exist in the shared
   * `ERROR_MESSAGES` catalog (same reason as `ERROR_COPY` below), and
   * `parseApiError` falls back to a generic copy otherwise. Keys are matched
   * on the surface `errorCode` AND on `details.cause_code`: payload
   * validation rejections (sum mismatch, method not allowed, multiple cash,
   * invalid amount, the online+legs guard) arrive unwrapped as a 400 with
   * their own `PAY_*` code, while flow-stage failures (order not payable,
   * kitchen pending, finish blocked, …) still arrive wrapped as a 409
   * `ORD_FLOW_PAYMENT_FAILED_001` with the typed cause in `details.cause_code`.
   */
  private static readonly MULTI_TENDER_COPY: Record<string, string> = {
    PAY_MULTI_TENDER_SUM_MISMATCH:
      'La suma de los métodos no coincide con el total a cobrar. Revisa los montos.',
    PAY_MULTI_TENDER_METHOD_NOT_ALLOWED:
      'El cobro en varios métodos solo acepta métodos directos (efectivo, tarjeta, transferencia).',
    PAY_MULTI_TENDER_MULTIPLE_CASH:
      'Solo se permite un tramo en efectivo en el cobro en varios métodos.',
    PAY_MULTI_TENDER_CASH_INSUFFICIENT:
      'El monto recibido en efectivo es menor que el monto del tramo.',
  };

  /** Con un solo método el texto de «varios métodos» no aplica: explica el servidor. */
  private static readonly SINGLE_TENDER_COPY: Record<string, string> = {
    ...OrderDetailsPageComponent.MULTI_TENDER_COPY,
    PAY_MULTI_TENDER_METHOD_NOT_ALLOWED: '',
  };

  /** QUI-1287 — el abono admite todos los métodos: el texto de contado no aplica. */
  private static readonly ABONO_COPY: Record<string, string> = {
    ...OrderDetailsPageComponent.MULTI_TENDER_COPY,
    PAY_CREDIT_EXCEEDS_BALANCE:
      'El abono supera el saldo disponible. Actualiza la orden y revisa los montos.',
    PAY_CREDIT_IDEMPOTENCY_CONFLICT:
      'Este abono ya se registró. Actualiza la orden antes de volver a abonar.',
    // Vacío a propósito: el servidor explica el motivo exacto (Wallet inactiva,
    // «Contra entrega», datos del pago en línea…) y ese es el texto que se ve.
    PAY_MULTI_TENDER_METHOD_NOT_ALLOWED: '',
  };

  /** Montos y cantidades del API (cadenas decimales) como números. */
  private normalizeOrderPayload(raw: any): Order {
    const orderData =
      raw && typeof raw === 'object' && 'success' in raw
        ? (raw.data ?? raw)
        : raw;
    return {
      ...orderData,
      grand_total: Number(orderData.grand_total),
      subtotal_amount: Number(orderData.subtotal_amount),
      tax_amount: Number(orderData.tax_amount),
      shipping_cost: Number(orderData.shipping_cost),
      discount_amount: Number(orderData.discount_amount),
      tip_amount: Number(orderData.tip_amount ?? 0),
      total_paid: Number(orderData.total_paid) || 0,
      remaining_balance: Number(orderData.remaining_balance) || 0,
      total_with_interest: orderData.total_with_interest
        ? Number(orderData.total_with_interest)
        : undefined,
      interest_rate: orderData.interest_rate
        ? Number(orderData.interest_rate)
        : undefined,
      order_installments: (orderData.order_installments || []).map(
        (inst: any) => ({
          ...inst,
          amount: Number(inst.amount),
          capital_amount: Number(inst.capital_amount),
          interest_amount: Number(inst.interest_amount),
          amount_paid: Number(inst.amount_paid),
          remaining_balance: Number(inst.remaining_balance),
        }),
      ),
      order_items: (orderData.order_items || []).map((item: any) => ({
        ...item,
        unit_price: Number(item.unit_price),
        total_price: Number(item.total_price),
        quantity: Number(item.quantity),
        stock_units_consumed:
          item.stock_units_consumed != null
            ? Number(item.stock_units_consumed)
            : null,
      })),
      order_promotions: (orderData.order_promotions || []).map((op: any) => ({
        ...op,
        discount_amount: Number(op.discount_amount || 0),
      })),
      coupon_uses: (orderData.coupon_uses || []).map((cu: any) => ({
        ...cu,
        discount_applied: Number(cu.discount_applied || 0),
      })),
    };
  }

  onApplyOrderCoupon(code: string): void {
    const trimmed = code.trim().toUpperCase();
    if (!trimmed || !this.orderId || this.isApplyingCoupon()) return;
    this.isApplyingCoupon.set(true);
    this.couponError.set(null);
    this.ordersService
      .applyOrderCoupon(this.orderId, trimmed)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedOrder) => {
          this.isApplyingCoupon.set(false);
          this.couponError.set(null);
          if (updatedOrder) {
            this.order.set(this.normalizeOrderPayload(updatedOrder));
          } else {
            this.loadData();
          }
          this.toastService.success(`Código "${trimmed}" aplicado`);
        },
        error: (err: unknown) => {
          this.isApplyingCoupon.set(false);
          const wrapped = err as { message?: string; cause?: unknown } | null;
          const parsed = parseApiError(wrapped?.cause ?? err);
          const message =
            parsed.userMessage ||
            wrapped?.message ||
            'No se pudo aplicar el cupón';
          this.couponError.set(message);
          this.toastService.error(message);
        },
      });
  }

  onRemoveOrderCoupon(): void {
    if (!this.orderId || this.isApplyingCoupon()) return;
    this.isApplyingCoupon.set(true);
    this.couponError.set(null);
    this.ordersService
      .applyOrderCoupon(this.orderId, null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedOrder) => {
          this.isApplyingCoupon.set(false);
          this.couponError.set(null);
          if (updatedOrder) {
            this.order.set(this.normalizeOrderPayload(updatedOrder));
          } else {
            this.loadData();
          }
          this.toastService.success('Cupón removido');
        },
        error: (err: unknown) => {
          this.isApplyingCoupon.set(false);
          const wrapped = err as { message?: string; cause?: unknown } | null;
          const parsed = parseApiError(wrapped?.cause ?? err);
          const message =
            parsed.userMessage ||
            wrapped?.message ||
            'No se pudo quitar el cupón';
          this.couponError.set(message);
          this.toastService.error(message);
        },
      });
  }

  onPaymentSubmitted(submit: PaymentSubmit): void {
    if (this.order()?.active_financial_split_id) return;
    if (!this.orderId || this.isProcessingAction()) return;

    // Map the collector's normalized submit → PayOrderDto. A null method id would
    // mean a manual method, which this order context never enables.
    if (submit.storePaymentMethodId == null) {
      this.toastService.error('Selecciona un método de pago válido');
      return;
    }

    const isCredit = this.isCreditOrder();

    const dto: PayOrderDto & { bank_account_id?: number } = {
      store_payment_method_id: submit.storePaymentMethodId,
      payment_type: submit.methodType === 'wompi' ? 'online' : 'direct',
      ...(submit.amountReceived != null
        ? { amount_received: submit.amountReceived }
        : {}),
      ...(submit.reference ? { payment_reference: submit.reference } : {}),
      // Cuenta bancaria del cobro escalar (transferencia): el backend la valida
      // y la persiste; en el registro manual es la cuenta preseleccionada del
      // pago online (o la que el cajero cambió).
      ...(submit.bankAccountId != null
        ? { bank_account_id: submit.bankAccountId }
        : {}),
    };

    // Cobro multimétodo de contado: con 2+ tramos se envía `payments[]` y se
    // fuerza `payment_type: 'direct'` (el backend rechaza tramos con
    // 'online'). El escalar `store_payment_method_id` se conserva porque el
    // DTO lo exige (`@IsInt()` sin `@IsOptional()`); el normalizador
    // prefiere `payments[]` cuando trae elementos. `leg.method` es eco de UI
    // y NUNCA viaja. El abono a crédito usa el mismo `payments[]` por
    // `flowCreditPayment` (QUI-1287); su suma puede ser menor al saldo.
    const legs = submit.legs ?? [];
    if (legs.length >= 2) {
      dto.payment_type = 'direct';
      dto.payments = legs.map((leg) => ({
        store_payment_method_id: leg.storePaymentMethodId,
        amount: leg.amount,
        ...(leg.amountReceived != null
          ? { amount_received: leg.amountReceived }
          : {}),
        ...(leg.reference ? { payment_reference: leg.reference } : {}),
        ...(leg.bankAccountId != null
          ? { bank_account_id: leg.bankAccountId }
          : {}),
      }));
    }

    // Credit abono: carry the amount (override ?? remaining balance) and, when the
    // operator picked one, the target installment. `flow/pay` ignores `amount`
    // (it charges the full order total), so only attach it for the credit path…
    if (isCredit) {
      dto.amount = submit.amount;
      if (submit.installmentId != null)
        dto.installment_id = submit.installmentId;
      if (submit.wompi) {
        dto.wompi_payment_method = submit.wompi.payload as Record<string, unknown>;
        dto.return_url = window.location.href;
      }
      dto.idempotency_key = this.abonoIdempotencyKey(dto);
    } else if (this.isManualPayPending()) {
      // …and for the Fase 2 (paso 8) manual-registration lane, where `flow/pay`
      // charges `amount`: partial when below the balance, exact otherwise.
      // Every other contado lane keeps omitting it (partial not allowed there).
      dto.amount = submit.amount;
      // Un cobro parcial cuya respuesta se perdió no se registra otra vez al reintentar.
      dto.idempotency_key = this.abonoIdempotencyKey(dto, submit.tip ?? 0, this.remainingBalance());
    }

    // Propina (T3). El collector la trae ya resuelta a monto en `tip`, mas los
    // metadatos de auditoria (`tipType`, `tipValue`, `tipWaiterId`). Solo se
    // adjunta fuera del credito: una propina sobre el abono de una cuota
    // alteraria el plan ya calculado, y el backend la rechaza con
    // `tip_not_allowed_on_installment` en vez de aceptarla en silencio. El
    // modal ya apaga la seccion con `[allowTip]="!isCreditOrder()"`; este guard
    // es la segunda linea, porque un submit puede venir de un estado anterior.
    if (
      !isCredit &&
      isTipPolicyActive(this.settingsFacade.tipPolicy()) &&
      submit.tip != null &&
      submit.tip > 0
    ) {
      dto.tip_amount = submit.tip;
      if (submit.tipType != null) dto.tip_type = submit.tipType;
      if (submit.tipValue != null) dto.tip_value = submit.tipValue;
      if (submit.tipWaiterId != null) dto.tip_waiter_id = submit.tipWaiterId;
    } else if (!isCredit && submit.removesPriorTip) {
      dto.tip_amount = 0; // QUI-1362 — quita la propina del cobro anulado.
    }

    this.isProcessingAction.set(true);

    const request$ = isCredit
      ? this.ordersService.flowCreditPayment(this.orderId, dto)
      : this.ordersService.flowPayOrder(this.orderId, dto);

    const orderId = this.orderId;
    const since = Date.now();
    request$.pipe(
      tap({
        next: (res) => {
          const online = res.online_payment;
          const cashOnDelivery =
            !isCredit && res.payment_recorded === false && !res.awaiting_transfer && !online;
          // Un abono a crédito no emite la factura: el ticket no la espera.
          void this.saleTicket.afterCharge(orderId, { invoice: !isCredit, ...(cashOnDelivery && { cashOnDelivery }) });
          if (res.awaiting_transfer) this.saleTicket.trackTransfer(orderId, res);
          if (online?.state === 'pending' || online?.state === 'authorized') {
            this.saleTicket.trackPending(orderId, online.payment_id, { invoice: !isCredit });
          }
        },
        // Se perdió la respuesta: el cobro pudo quedar registrado.
        error: (error: unknown) => {
          if (mayHaveCharged(error)) {
            void this.saleTicket.afterCharge(orderId, { uncertain: true, since, ...(isCredit && { invoice: false }) });
          }
        },
      }),
      finishInBackground(),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (res) => {
        this.showPayModal.set(false);
        this.isProcessingAction.set(false);
        const changeMsg = res.payment?.change
          ? ` — Cambio: ${this.currencyService.format(res.payment.change)}`
          : '';
        // Un abono solo en línea aún no registra dinero: no se anuncia como pagado.
        const paymentRecorded = res.payment_recorded !== false;
        const awaiting = res.awaiting_transfer === true;
        if (awaiting) {
          this.toastService.success(`Transferencia por verificar: la orden sigue pendiente de pago${changeMsg}`);
        } else if (paymentRecorded) {
          this.toastService.success(`Pago registrado exitosamente${changeMsg}`);
        } else if (!isCredit) {
          this.toastService.success('Queda por cobrar al entregar');
        }
        this.abonoAttempt = null;
        if (isCredit) this.onAbonoRegistered(res);
        this.loadData();
        // QUI-1303: si la orden es de mesa y la sesión sigue abierta,
        // ofrecer cerrarla (después del pago, sin tocar el cobro).
        if (paymentRecorded && !awaiting) this.maybeOfferCloseTableAfterPayment();
      },
      error: (err: unknown) => {
        this.isProcessingAction.set(false);
        this.payModalError.set(err);
        // `flowPayOrder`/`flowCreditPayment` lanzan `buildApiError`
        // (store-orders.service): un `Error` con el `errorCode` de
        // superficie en camelCase y el `HttpErrorResponse` crudo en
        // `cause`. Se lee el wrapper primero y se cae a `parseApiError`
        // sobre la causa (mismo patrón que `isTitularLockedError`):
        // pasarle el wrapper tal cual siempre da `errorCode: null`.
        const wrapped = err as {
          errorCode?: string | null;
          cause?: unknown;
        } | null;
        const parsed = parseApiError(wrapped?.cause ?? err);
        const surface = wrapped?.errorCode ?? parsed.errorCode ?? '';
        const causeDetails = parsed.details as { cause_code?: unknown } | null;
        const cause =
          typeof causeDetails?.cause_code === 'string'
            ? causeDetails.cause_code
            : '';
        const copy = isCredit
          ? OrderDetailsPageComponent.ABONO_COPY
          : dto.payments
            ? OrderDetailsPageComponent.MULTI_TENDER_COPY
            : OrderDetailsPageComponent.SINGLE_TENDER_COPY;
        const code = copy[surface] ? surface : cause;
        const message =
          (code && copy[code]) ||
          parsed.userMessage ||
          (err as { message?: string })?.message ||
          'Error al registrar el pago';
        this.toastService.error(message);
      },
    });
  }

  /**
   * QUI-1303 — después de cobrar desde el detalle de una orden de mesa,
   * pregunta si se desea cerrar la mesa. Solo si hay sesión de mesa abierta.
   */
  private maybeOfferCloseTableAfterPayment(): void {
    const sessions = this.order()?.table_sessions ?? [];
    const open = sessions.find((s) => s && !s.closed_at && (s as any).status !== 'closed');
    if (!open) return;
    const label = open.table?.name ? ` «${open.table.name}»` : '';
    this.dialogService
      .confirm({
        title: '¿Desea cerrar mesa?',
        message: `El pago se registró. ¿Desea cerrar la mesa${label}?`,
        confirmText: 'Sí cerrar mesa',
        cancelText: 'No cerrar mesa',
        confirmVariant: 'primary',
        // En `sm` los dos botones no caben y se recortan (QUI-1362).
      }, { size: 'md' })
      .then((confirmed) => {
        if (!confirmed) return;
        this.tablesService.closeSession(open.id).subscribe({
          next: () => {
            this.toastService.success('Mesa cerrada correctamente');
            this.loadData();
          },
          error: () => {
            this.toastService.error('No se pudo cerrar la mesa');
          },
        });
      });
  }

  openShipModal(): void {
    this.shipForm.reset();
    this.showShipModal.set(true);
  }

  handleManualShip(): void {
    this.isManualShipMode.set(true);
    this.openShipModal();
  }

  submitShipment(): void {
    if (!this.orderId) return;

    this.isProcessingAction.set(true);
    const dto = this.shipForm.value;
    Object.keys(dto).forEach((key) => {
      if (dto[key] === '' || dto[key] === null) delete dto[key];
    });

    const isManual = this.isManualShipMode();
    const order = this.order();
    const request$ = isManual
      ? this.ordersService.updateOrderStatus(this.orderId, 'shipped')
      : this.ordersService.flowShipOrder(this.orderId, dto);

    // Sin `takeUntilDestroyed`: salir de la orden no debe dejarla sin tiquete.
    request$.subscribe({
      next: () => {
        this.showShipModal.set(false);
        this.isProcessingAction.set(false);
        this.isManualShipMode.set(false);
        this.toastService.success(
          isManual
            ? 'Orden despachada sin confirmar pago'
            : 'Orden marcada como enviada',
        );
        if (order && this.dispatchTicketPrint.printsOnDispatch(order)) {
          void this.autoPrintDispatchTicket(order, 'dispatch');
        }
        this.loadData();
      },
      error: (err) => {
        this.isProcessingAction.set(false);
        this.isManualShipMode.set(false);
        this.toastService.error(err.message || 'Error al enviar la orden');
      },
    });
  }

  // ── Generar Remision (dispatch note from order) ────────────

  openDispatchModal(): void {
    this.showDispatchModal.set(true);
  }

  // ── Unified dispatch entry (con/sin remisión) ──────────────

  /**
   * Single dispatch entry point. Orders that can produce a remisión open the
   * con/sin-remisión chooser; `direct_delivery` (no remisión possible) ships
   * straight away. This is what collapses the old two-button UX into one flow.
   */
  openDispatchSelector(): void {
    const block = this.kitchenDispatchBlock();
    if (block) {
      this.dispatchBlock.set(block);
      return;
    }
    if (this.kitchenBlocksWholeOrder()) {
      this.toastService.warning(
        'Entrega o cancela los platos pendientes de cocina antes de despachar toda la orden.',
      );
      return;
    }
    // Gate obligatorio: un envío a domicilio sin dirección no se puede
    // despachar. Avisar y ofrecer capturar la dirección antes de continuar.
    if (this.blockedByMissingAddress()) {
      this.toastService.warning(
        'Esta orden no tiene dirección de entrega. Agrega una dirección antes de despachar.',
      );
      this.promptAddShippingAddress();
      return;
    }
    if (!this.canGenerateRemision()) {
      this.startShipWithoutNote();
      return;
    }
    // QUI-844 — single enabled method (or the store's default) skips the chooser
    // and runs directly; with none enabled (stale data) there is nothing to run.
    const enabled = this.enabledDispatchMethods();
    const preset = presetDispatchMethod(enabled, this.settingsFacade.dispatch());
    if (preset) {
      this.onDispatchMethodSelected(preset);
      return;
    }
    if (enabled.length === 0) {
      this.toastService.warning(noDispatchMethodMessage(this.settingsFacade.dispatch()));
      return;
    }
    this.showDispatchSelector.set(true);
  }

  /** Nombre del cliente para el subtítulo del modal de dirección. */
  readonly shippingAddressCustomerName = computed<string>(() => {
    const o = this.order() as {
      customer?: { name?: string; first_name?: string; last_name?: string };
      customer_name?: string;
    } | null;
    if (!o) return '';
    return (
      o.customer?.name ||
      o.customer_name ||
      [o.customer?.first_name, o.customer?.last_name]
        .filter(Boolean)
        .join(' ') ||
      ''
    );
  });

  /**
   * Captura de dirección de entrega en página para una orden sin dirección.
   * Abre el modal de captura; al confirmar se crea la dirección vinculada al
   * cliente (`POST /store/addresses`) y se asigna a la orden
   * (`PATCH /store/orders/:id { shipping_address_id }`) en
   * {@link onShippingAddressSubmit}. Reemplaza el antiguo redireccionamiento al
   * POS.
   */
  promptAddShippingAddress(): void {
    if (!this.order()) return;
    // Reset a modo crear: sin addressId, sin prefill.
    this.editingAddressId.set(null);
    this.editingInitialAddress.set(null);
    this.showShippingAddressModal.set(true);
  }

  /**
   * Abre el modal de dirección en modo **editar** a partir de la dirección de
   * envío ya asignada a la orden. Mapea la relación
   * `addresses_orders_shipping_address_idToaddresses` (claves Prisma:
   * `address_line1`, `state_province`, `country_code`, `postal_code`,
   * `phone_number`, `latitude`, `longitude` — Decimal llega como string|number)
   * a `AddressPayload` para prefill el formulario hijo.
   */
  promptEditShippingAddress(addr: {
    id?: number | string;
    address_line1?: string | null;
    address_line2?: string | null;
    city?: string | null;
    state_province?: string | null;
    country_code?: string | null;
    postal_code?: string | null;
    phone_number?: string | null;
    latitude?: string | number | null;
    longitude?: string | number | null;
  }): void {
    // QUI-1547 — la dirección de un pedido de chat es solo texto (sin fila que
    // editar): se abre precargada y al guardar se crea y se asigna a la orden.
    const parsed = addr.id != null ? Number(addr.id) : NaN;
    const id = isNaN(parsed) ? null : parsed;
    const lat = addr.latitude != null ? Number(addr.latitude) : null;
    const lng = addr.longitude != null ? Number(addr.longitude) : null;
    this.editingAddressId.set(id);
    this.editingInitialAddress.set({
      address_line1: addr.address_line1 ?? null,
      address_line2: addr.address_line2 ?? null,
      city: addr.city ?? null,
      state_province: addr.state_province ?? null,
      country_code: addr.country_code ?? null,
      postal_code: addr.postal_code ?? null,
      phone_number: addr.phone_number ?? null,
      latitude: lat != null && !isNaN(lat) ? lat : null,
      longitude: lng != null && !isNaN(lng) ? lng : null,
    });
    this.showShippingAddressModal.set(true);
  }

  /**
   * Persiste la edición de la dirección de envío: `PATCH /store/addresses/:id`
   * con el payload mapeado, y refretea la orden para que el detalle read-only
   * refleje los cambios. A diferencia del modo crear, NO hace
   * `PATCH /store/orders/:id` (la relación ya existe — solo mutamos la address).
   */
  onShippingAddressEdit(event: {
    addressId: number;
    payload: UpdateAddressPayload;
  }): void {
    const order = this.order();
    if (!order || this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.ordersService
      .updateAddress(event.addressId, event.payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.refreshOrder();
          this.toastService.success('Dirección de entrega actualizada');
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          const message =
            err instanceof Error
              ? err.message
              : 'No se pudo actualizar la dirección';
          this.toastService.error(message);
        },
      });
  }

  /**
   * Persiste la dirección capturada en el modal: crea la dirección del cliente
   * y la asigna como destino de envío de la orden, refrescando el estado con la
   * orden ya actualizada que devuelve el PATCH.
   */
  onShippingAddressSubmit(payload: CreateAddressPayload): void {
    const order = this.order();
    if (!order || this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.ordersService
      .createCustomerAddress(payload)
      .pipe(
        switchMap((address) =>
          this.ordersService.updateOrderShippingAddress(
            String(order.id),
            Number(address.id),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (updated: any) => {
          const data = updated?.data ?? updated;
          if (data) this.order.set(data);
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.toastService.success('Dirección de entrega asignada a la orden');
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          const message =
            err instanceof Error
              ? err.message
              : 'No se pudo asignar la dirección';
          this.toastService.error(message);
        },
      });
  }

  /**
   * Asigna a la orden una ubicación ya guardada del cliente (sin crear una
   * dirección nueva).
   */
  onShippingAddressLocation(addressId: number): void {
    const order = this.order();
    if (!order || this.savingShippingAddress()) return;
    this.savingShippingAddress.set(true);
    this.ordersService
      .updateOrderShippingAddress(String(order.id), addressId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated: any) => {
          const data = updated?.data ?? updated;
          if (data) this.order.set(data);
          this.savingShippingAddress.set(false);
          this.showShippingAddressModal.set(false);
          this.toastService.success('Ubicación asignada a la orden');
        },
        error: (err: unknown) => {
          this.savingShippingAddress.set(false);
          this.toastService.error(
            err instanceof Error ? err.message : 'No se pudo asignar la ubicación',
          );
        },
      });
  }

  /**
   * Route the chooser outcome to the wizard, the plain ship flow, or the
   * carrier pool. The switch is exhaustive over the three `DispatchMethod`
   * values (the `never` default gives a compile-time guarantee if a new
   * variant is added without wiring it here).
   */
  onDispatchMethodSelected(method: DispatchMethod): void {
    this.showDispatchSelector.set(false);
    switch (method) {
      case 'with-note':
        this.openDispatchModal();
        break;
      case 'direct':
        // Rapid dispatch asks for the courier name FIRST; the modal's
        // confirm handler runs directFullDelivery(name). Cancel aborts
        // without creating anything.
        void this.dispatchTicketPrint.checkFormat();
        this.showCourierNameModal.set(true);
        break;
      case 'to-dispatch':
        this.publishOrderToPool();
        break;
      default: {
        const _exhaustive: never = method;
        return _exhaustive;
      }
    }
  }

  /**
   * Fase F8 — "Enviar a despacho": publica la orden al pool de reparto
   * (`POST /store/dispatch-notes/orders/:orderId/send-to-dispatch`). Un
   * repartidor podrá tomarla desde la app Carrier y agregarla a su ruta. La
   * operación es idempotente en backend; al terminar recargamos la orden para
   * reflejar el nuevo estado.
   */
  private publishOrderToPool(): void {
    const orderId = this.orderId;
    if (!orderId) return;
    this.isProcessingAction.set(true);
    // Sin `takeUntilDestroyed`: salir de la orden no debe dejarla sin tiquete.
    this.repartosService
      .publishToPool(Number(orderId))
      .subscribe({
        next: (res) => {
          this.isProcessingAction.set(false);
          // Idempotente: un segundo envío no es un error, pero tampoco es una
          // publicación nueva — se dice lo que realmente pasó.
          if (res?.already_pooled) {
            this.toastService.info(
              'La orden ya estaba en el pool de despacho, esperando repartidor',
            );
          } else {
            this.toastService.success('Orden enviada a despacho');
          }
          // Un tiquete por cada remisión que confirmó el envío, una tras otra.
          void this.dispatchTicketPrint.printConfirmed(res?.confirmed_dispatch_notes);
          this.loadData();
        },
        error: (err: RepartosApiError) => {
          this.isProcessingAction.set(false);
          const block = dispatchBlockFromError(err, this.order(), this.dishesPolicy());
          if (block && !this.destroyed) {
            this.dispatchBlock.set(block);
            return;
          }
          this.toastService.error(
            err?.message || 'No se pudo enviar la orden a despacho',
          );
        },
      });
  }

  /** Courier modal confirm: run the rapid delivery with the given name. */
  onCourierNameConfirmed(name: string): void {
    this.showCourierNameModal.set(false);
    void this.directFullDelivery(name);
  }

  /** Courier modal cancel: abort without creating anything. */
  onCourierNameClosed(): void {
    this.showCourierNameModal.set(false);
  }

  /**
   * "Entrega completa": platos, remisión SIN ruta y entrega en una sola operación
   * del servidor (`POST /store/dispatch-notes/from-order/:orderId/deliver`). El
   * estado de la orden lo deriva el reconciliador único a partir de la remisión
   * entregada: saldo 0 → Finalizada; con saldo pendiente → Entregada. Ante un
   * fallo no queda nada a medias: se avisa y se aborta.
   */
  private async directFullDelivery(courierName: string): Promise<void> {
    const orderId = this.orderId;
    const order = this.order();
    if (!orderId || this.isProcessingAction()) return;
    this.isProcessingAction.set(true);
    try {
      const note = await deliverWholeOrder(
        this.dispatchNotesService,
        Number(orderId),
        courierName,
      );
      this.toastService.success(
        order?.order_number ? `Orden #${order.order_number} entregada` : 'Orden entregada',
      );
      // Reintento de una entrega cuya respuesta se perdió: su tiquete aún no salió.
      const printed =
        note.already_dispatched &&
        this.dispatchTicketPrint.dispatchTicketPrinted(orderId, note.id);
      if (order && !printed) {
        void this.dispatchTicketPrint.printOnDispatch({
          orderId,
          noteId: note.id,
          courierName,
          order,
        });
      }
      this.loadData();
    } catch (err: unknown) {
      const block = dispatchBlockFromError(err, order, this.dishesPolicy());
      if (block) {
        this.dispatchBlock.set(block);
        this.loadData();
        return;
      }
      this.showDeliveryStockError(
        err,
        'No se pudo completar la entrega directa',
      );
    } finally {
      this.isProcessingAction.set(false);
    }
  }

  /**
   * "Sin remisión" path: mark the order shipped without any dispatch document.
   * For COD (`pending_payment`) we go through the manual ship mode, which
   * advances the state without confirming payment (collect on delivery). For
   * `processing` it's the regular flow ship. Both reuse the existing ship modal.
   */
  private startShipWithoutNote(): void {
    const order = this.order();
    if (!order) return;
    if (order.state === 'pending_payment') {
      this.isManualShipMode.set(true);
    }
    this.openShipModal();
  }

  /**
   * Called by the generate-dispatch wizard once the dispatch note (and, if
   * requested, its route) is created in a single backend transaction. The
   * server already brought the order up to date; here we show how it ended up
   * and offer navigation to the new remisión. A draft dispatches nothing yet:
   * confirming it does (dishes, ticket, order state).
   */
  onDispatchGenerated({ id: dispatchNoteId, status }: Pick<DispatchNote, 'id' | 'status'>): void {
    this.showDispatchModal.set(false);
    if (status === 'draft') {
      void this.promptViewDispatchNote(dispatchNoteId, true);
      return;
    }
    const order = this.order();
    if (order) {
      void this.dispatchTicketPrint.printOnDispatch({
        orderId: order.id,
        noteId: dispatchNoteId,
        order,
      });
    }
    this.announceGeneratedNote(dispatchNoteId);
  }

  /** Relee la orden para decir si quedó enviada o falta despachar el resto. */
  private announceGeneratedNote(dispatchNoteId: number): void {
    if (!this.orderId) {
      void this.promptViewDispatchNote(dispatchNoteId);
      return;
    }
    const finish = (message: string) => {
      this.isProcessingAction.set(false);
      this.toastService.success(message);
      this.loadData();
      void this.promptViewDispatchNote(dispatchNoteId);
    };
    this.isProcessingAction.set(true);
    this.ordersService
      .getOrderById(this.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => finish(generatedNoteMessage(order)),
        error: () => finish(NOTE_GENERATED),
      });
  }

  private async promptViewDispatchNote(
    dispatchNoteId: number,
    draft = false,
  ): Promise<void> {
    // La remisión recién creada puede haber quedado asignada a una ruta
    // (planilla) en la misma transacción. Para ofrecer "Ver ruta" necesitamos
    // sus `dispatch_route_stops`, que el evento del wizard no entrega (solo el
    // id), así que los traemos puntualmente. El fetch es best-effort: si falla,
    // caemos al flujo clásico de solo "Ver remisión".
    let routeId: number | null = null;
    try {
      const note = await firstValueFrom(
        this.dispatchNotesService.getDispatchNote(dispatchNoteId),
      );
      routeId = this.activeRoute(note)?.id ?? null;
    } catch {
      routeId = null;
    }

    if (routeId != null) {
      // Hay ruta activa: el dialog de 2 botones no alcanza para 3 acciones, así
      // que usamos un app-modal pequeño con dos navegaciones + cerrar.
      this.dispatchGeneratedContext.set({ dispatchNoteId, routeId, draft });
      this.showDispatchGeneratedModal.set(true);
      return;
    }

    // Sin ruta: comportamiento clásico (solo "Ver remisión").
    const confirmed = await this.dialogService.confirm({
      title: draft ? 'Remisión en borrador' : 'Remisión generada',
      message: draft
        ? DRAFT_NOTE_SAVED
        : 'La remisión se creó correctamente. ¿Deseas verla ahora?',
      confirmText: 'Ver remisión',
      cancelText: 'Seguir aquí',
      confirmVariant: 'primary',
    });
    if (confirmed) {
      this.router.navigate(['/admin/orders/dispatch-notes', dispatchNoteId]);
    } else if (draft) {
      // La confirmada ya se recargó al generarla.
      this.loadData();
    }
  }

  /** Navega a la remisión generada y cierra el modal de confirmación. */
  goToGeneratedDispatchNote(): void {
    const { dispatchNoteId } = this.dispatchGeneratedContext();
    this.showDispatchGeneratedModal.set(false);
    if (dispatchNoteId) {
      this.router.navigate(['/admin/orders/dispatch-notes', dispatchNoteId]);
    }
  }

  /** Navega a la ruta (planilla) de la remisión generada y cierra el modal. */
  goToGeneratedDispatchRoute(): void {
    const { routeId } = this.dispatchGeneratedContext();
    this.showDispatchGeneratedModal.set(false);
    if (routeId != null) {
      this.router.navigate(['/admin/orders/rutas', routeId]);
    }
  }

  /** Cierra el modal "Remisión generada" y refresca la orden. */
  dismissDispatchGeneratedModal(): void {
    this.showDispatchGeneratedModal.set(false);
    this.loadData();
  }

  openDeliverModal(): void {
    this.deliverForm.reset();
    this.showDeliverModal.set(true);
  }

  handleDirectDeliver(): void {
    this.isManualDeliverMode.set(true);
    this.openDeliverModal();
  }

  submitDelivery(): void {
    if (!this.orderId) return;

    this.isProcessingAction.set(true);
    const dto = this.deliverForm.value;
    Object.keys(dto).forEach((key) => {
      if (dto[key] === '' || dto[key] === null) delete dto[key];
    });

    const isManual = this.isManualDeliverMode();
    const request$ = isManual
      ? this.ordersService.updateOrderStatus(this.orderId, 'delivered')
      : this.ordersService.flowDeliverOrder(this.orderId, dto);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.showDeliverModal.set(false);
        this.isProcessingAction.set(false);

        if (isManual) {
          this.isManualDeliverMode.set(false);
          const order = this.order();
          const isPickup = order?.delivery_type === 'pickup';
          const hasPaid = this.hasSuccessfulPayment();

          // Auto-finalize for pickup + paid orders
          if (isPickup && hasPaid && this.orderId) {
            this.toastService.success('Orden entregada. Finalizando...');
            this.ordersService
              .flowConfirmDelivery(this.orderId)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: () => {
                  this.toastService.success('Orden finalizada exitosamente');
                  this.loadData();
                },
                error: () => {
                  this.toastService.warning(
                    'La entrega fue exitosa, pero no se pudo finalizar automáticamente. Usa el botón "Finalizar" como respaldo.',
                  );
                  this.loadData();
                },
              });
          } else {
            this.toastService.success('Orden marcada como entregada');
            this.loadData();
          }
        } else {
          this.toastService.success('Orden marcada como entregada');
          this.loadData();
        }
      },
      error: (err) => {
        this.isProcessingAction.set(false);
        this.isManualDeliverMode.set(false);
        this.toastService.error(err.message || 'Error al marcar la entrega');
      },
    });
  }

  confirmPayment(): void {
    if (!this.orderId) return;

    // Fase 2 (paso 8): un pago manual nunca se confirma con un clic — se
    // REGISTRA (monto + método) por el modal de cobro (`flow/pay`). El backend
    // rechaza al personal en `confirm-payment` con 409 en este caso.
    if (
      this.isCodPending() ||
      this.isManualPayPending() ||
      this.hasUnregisteredBalance()
    ) {
      this.openPayModal();
      return;
    }

    this.dialogService
      .confirm({
        title: 'Confirmar Pago',
        message: '¿Confirmar que el pago de esta orden ha sido recibido?',
        confirmText: 'Confirmar Pago',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((confirmed: boolean) => {
        if (!confirmed || !this.orderId) return;

        const id = this.orderId;
        const since = Date.now();
        this.isProcessingAction.set(true);
        this.ordersService
          .flowConfirmPayment(id)
          .pipe(
            // Si se pierde la respuesta, el ticket y su tiquete salen cuando la orden aparece pagada.
            this.saleTicket.recoverLostCharge(Number(id)),
            tap((confirmed) => {
              const order = this.order();
              // QUI-731 (D.2): auto-imprimir tiquete de despacho tras confirmar
              // el pago. Se desacopla de `isProcessingAction` para no congelar
              // el resto de acciones mientras el print (hasta 18 s) corre; la
              // cola FIFO de `DispatchTicketPrintService` serializa y el toast
              // de éxito/error informa al operador del resultado de cada una.
              // El ticket de venta sale primero; el de despacho, detrás.
              // Si otra caja ya lo había confirmado, ella imprimió los dos; tras un
              // error aquí, la fecha del pago dice si fue el intento perdido.
              // Un fallo de otra orden vista antes aquí no cuenta.
              const lostSince = this.confirmFailed?.orderId === id ? this.confirmFailed.since : null;
              this.confirmFailed = null;
              if (confirmed?.payment_confirmation_applied === false) {
                if (lostSince === null || this.saleTicket.attended(id)) return;
                void this.saleTicket
                  .afterCharge(id, { dispatch: false, uncertain: true, since: lostSince })
                  .then(() => {
                    if (order && this.saleTicket.attended(id)) void this.autoPrintDispatchTicket(order, 'sale');
                  });
                return;
              }
              if (confirmed?.payment_collected === false) {
                // El dinero ya estaba, y su ticket salió al cobrarlo. Con «Addi me la pagó»
                // también salió el tiquete de despacho «Al vender», quizás en otro equipo.
                const answered = (confirmed.payments ?? order?.payments ?? []).some(
                  (payment) => !!payment.gateway_response?.late_return?.answered_by_user_id,
                );
                const dispatchOut =
                  !!order &&
                  (this.dispatchTicketPrint.saleTicketPrinted(order.id) ||
                    (answered && this.dispatchTicketPrint.saleDecision(order) === true));
                if (order && !dispatchOut) void this.autoPrintDispatchTicket(order, 'sale');
                return;
              }
              void this.saleTicket.afterCharge(id, { dispatch: false }).then(() => {
                if (order) void this.autoPrintDispatchTicket(order, 'sale');
              });
            }),
            finishInBackground(),
            takeUntilDestroyed(this.destroyRef),
          )
          .subscribe({
            next: () => {
              this.isProcessingAction.set(false);
              this.toastService.success('Pago confirmado exitosamente');
              this.loadData();
            },
            error: (err) => {
              // Un rechazo no confirmó nada: si luego lo confirma otra caja, ella imprime.
              if (mayHaveCharged(err) && this.confirmFailed?.orderId !== id) {
                this.confirmFailed = { orderId: id, since };
              }
              this.isProcessingAction.set(false);
              this.toastService.error(
                err.message || 'Error al confirmar el pago',
              );
              if (
                (err as { errorCode?: string | null })?.errorCode ===
                'ORD_CONFIRM_PAYMENT_NO_PAYMENT_001'
              ) {
                this.loadData();
                this.openPayModal();
              }
            },
          });
      });
  }

  confirmDelivery(): void {
    if (!this.orderId) return;

    this.dialogService
      .confirm({
        title: 'Finalizar Orden',
        message: '¿Confirmar que esta orden ha sido completada exitosamente?',
        confirmText: 'Finalizar',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((confirmed: boolean) => {
        if (!confirmed || !this.orderId) return;

        this.isProcessingAction.set(true);
        this.ordersService
          .flowConfirmDelivery(this.orderId)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              const order = this.order();
              this.isProcessingAction.set(false);
              this.toastService.success('Orden finalizada exitosamente');
              this.loadData();
              // QUI-731 (D.2): auto-imprimir tiquete de despacho tras finalizar
              // la entrega. Mismo desacople de `isProcessingAction` (ver
              // `confirmPayment`): la cola FIFO + toasts informan el resultado.
              if (order) void this.autoPrintDispatchTicket(order, 'finish');
            },
            error: (err) => {
              this.isProcessingAction.set(false);
              if (
                (err as { errorCode?: string | null })?.errorCode ===
                ORD_FINISH_UNPAID_BALANCE_CODE
              ) {
                this.toastService.error(
                  (err as Error)?.message ||
                    'La orden tiene un saldo por cobrar. Registra el cobro antes de finalizarla.',
                );
                this.loadData();
                return;
              }
              const pendingKitchen =
                (err as { errorCode?: string | null })?.errorCode ===
                'ORDER_HAS_PENDING_KITCHEN_ITEMS';
              const dishes = pendingKitchen
                ? pendingKitchenLabelsFromError(err)
                : [];
              this.toastService.error(
                dishes.length > 0
                  ? `Entrega o cancela estos platos antes de finalizar: ${dishes.join(', ')}`
                  : (err as Error)?.message || 'Error al finalizar la orden',
              );
            },
          });
      });
  }

  submitManualStateTransition(target: OrderState): void {
    if (!this.orderId) return;

    this.dialogService
      .confirm({
        title: 'Lista para recogida sin pago',
        message:
          '¿Marcar esta orden como lista para recogida sin confirmar el pago? El pago deberá confirmarse antes de entregar al cliente.',
        confirmText: 'Marcar como lista',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((confirmed: boolean) => {
        if (!confirmed || !this.orderId) return;

        this.isProcessingAction.set(true);
        this.ordersService
          .updateOrderStatus(this.orderId, target)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.isProcessingAction.set(false);
              this.toastService.success(
                'Orden marcada como lista para recogida',
              );
              this.loadData();
            },
            error: (err) => {
              this.isProcessingAction.set(false);
              this.toastService.error(
                err.message || 'Error al actualizar el estado de la orden',
              );
            },
          });
      });
  }

  // ── Cancelación de orden con estado KDS (decisión reuse/waste) ──
  //
  // Contrato backend (`POST /store/orders/:id/flow/cancel`): acepta
  // `{ reason, kitchenDisposition?: 'reuse' | 'waste' }`, requerido solo
  // con ítems avanzados. Por ítem persiste `cancellation_type`
  // (`after_fire_reused` | `after_fire_waste`) y el resend acepta el
  // remake post-cancelación con esa decisión (ver `can-resend.ts`).
  // Si el backend aún no está, la UI es tolerante: 422/403 → toast,
  // sin romper la vista (el modal queda abierto).

  /**
   * Ítems disparados a cocina con presencia en KDS. Sin fired, el modal
   * de cancelación queda intacto (solo motivo).
   */
  readonly cancelKdsItems = computed<OrderItem[]>(() =>
    // QUI-1311 — sin ítems activos cada plato ya tuvo su decisión de insumos.
    (this.isEmptied() ? [] : (this.order()?.order_items ?? [])).filter(
      (it) =>
        it.inventory_consumed_at_fire === true &&
        it.cancelled_at == null &&
        this.kitchenStateFor(it) != null,
    ),
  );

  /** QUI-1311 — la orden sigue abierta pero ya no tiene ítems activos. */
  readonly isEmptied = computed(() => isEmptiedOrder(this.order()));

  /** QUI-1311 — si la orden ya tuvo dinero, los productos quedan en una nueva:
   * se abre esa. La ruta recarga el detalle por su cuenta. */
  onItemsSaved(saved: Order): void {
    if (String(saved.id) === this.orderId) {
      this.loadData();
      return;
    }
    this.router.navigate(['/admin/orders', saved.id]);
  }

  /** QUI-1311 — dinero cobrado que la cancelación le devolverá al cliente. */
  readonly cancelRetainedMoney = computed(() =>
    this.isEmptied() ? retainedOrderMoney(this.order()) : 0,
  );

  /** QUI-1398 — cancelar deshace lo que se decidió con los intereses de la devolución. */
  readonly cancelKeptInterest = computed(() =>
    this.isEmptied()
      ? keptInterestNotice(this.order(), (value) => this.currencyService.format(value))
      : null,
  );

  /** A quién se le pide devolver el dinero al cancelar. */
  readonly cancelGatewayName = computed(() =>
    this.order()?.payments?.some(
      (payment) =>
        payment.state === 'succeeded' &&
        payment.store_payment_method?.system_payment_method?.type === 'addi',
    )
      ? 'Addi'
      : 'Wompi',
  );

  /** Lo cobrado por Wompi o Addi que al cancelar se le pide que devuelva completo. */
  readonly cancelWompiMoney = computed(() =>
    this.isEmptied() ? 0 : wompiMoneyToReturn(this.order()),
  );

  /** QUI-1311 — lo pagado de más en línea: no se devuelve, queda a favor. */
  readonly cancelCustomerCredit = computed(() =>
    this.isEmptied() ? customerCreditMoney(this.order()) : 0,
  );

  /** Disparados aún en `pending`: se auto-cancelan, sin decisión. */
  readonly cancelPendingKdsItems = computed<OrderItem[]>(() =>
    this.cancelKdsItems().filter(
      (it) => this.kitchenStateFor(it)?.status === 'pending',
    ),
  );

  /** Disparados ya avanzados: exigen decisión reuse/waste obligatoria. */
  readonly cancelAdvancedKdsItems = computed<OrderItem[]>(() => {
    const advanced = new Set(['in_preparation', 'ready', 'delivered']);
    return this.cancelKdsItems().filter((it) =>
      advanced.has(this.kitchenStateFor(it)?.status ?? ''),
    );
  });

  /**
   * QUI-1151: la orden tiene citas que la cancelación también cancela (las
   * pendientes o confirmadas). El modal lo avisa antes de confirmar.
   */
  readonly cancelHasScheduledBookings = computed<boolean>(() =>
    orderHasScheduledBookings(this.order()),
  );

  /** True con ≥1 avanzado: la decisión reuse/waste es obligatoria. */
  readonly cancelRequiresDisposition = computed<boolean>(
    () => this.cancelAdvancedKdsItems().length > 0,
  );

  /**
   * Decisión de cocina elegida en el modal. Vive en un signal —no en el
   * `cancelForm`— para que el gate del botón sea reactivo en zoneless
   * (leer `form.value` dentro de un `computed` no se recomputa: no es
   * un signal). Reusar queda preseleccionado; el operador puede cambiarlo.
   */
  readonly cancelKitchenDisposition = signal<KitchenDisposition | null>(
    'reuse',
  );

  /** QUI-1015 — último estado del bloque de retención del anticipo (vacío si no aplica). */
  readonly cancelRetention = signal<CancelRetentionState | null>(null);

  /**
   * QUI-1308 — texto del motivo de «Cancelar Orden» como signal, para marcar
   * el motivo rápido que coincide (el `cancelForm` no es reactivo en zoneless).
   */
  readonly cancelReasonText = signal('');

  /** QUI-1308 — un motivo rápido llena el campo; sigue siendo editable. */
  pickCancelReason(reason: string): void {
    if (this.isProcessingAction()) return;
    const control = this.cancelForm.get('reason');
    const text = applyReason(this.cancelReasonText(), reason, CANCEL_REASON_PRESETS);
    control?.setValue(text);
    control?.markAsDirty();
    this.cancelReasonText.set(text);
  }

  /** QUI-1349 — «Otro» exige contar qué pasó. */
  readonly cancelReasonNeedsDetail = computed(() => reasonNeedsDetail(this.cancelReasonText()));
  readonly otherReasonHint = OTHER_REASON_HINT;

  /**
   * Gate del botón confirmar (además de `cancelForm.invalid`, que el
   * template sigue leyendo directo como hoy): procesamiento en vuelo,
   * decisión obligatoria sin elegir o retención del anticipo inválida.
   */
  readonly cancelConfirmBlocked = computed<boolean>(
    () =>
      this.isProcessingAction() ||
      this.cancelReasonNeedsDetail() ||
      this.cancelRetention()?.valid === false ||
      (this.cancelRequiresDisposition() &&
        this.cancelKitchenDisposition() === null),
  );

  /** Elige la decisión de cocina (radio reuse/waste del modal). */
  selectCancelDisposition(value: KitchenDisposition): void {
    if (this.isProcessingAction()) return;
    this.cancelKitchenDisposition.set(value);
  }

  openCancelModal(): void {
    if (this.order()?.cancellation_policy?.can_cancel !== true) {
      this.toastService.warning(this.cancellationPolicyMessage(this.order()));
      return;
    }
    this.cancelForm.reset();
    this.cancelReasonText.set('');
    this.cancelRetention.set(null);
    this.cancelKitchenDisposition.set('reuse');
    // Liberar is always preselected; the suggestion is only shown as a hint.
    this.cancelProductionDisposition.set('release');
    this.cancelProductionChoices.set(
      Object.fromEntries(
        this.cancelProductionItems().map((i) => [i.production_order_id, 'release' as ProductionDisposition]),
      ),
    );
    this.showCancelModal.set(true);
  }

  submitCancellation(): void {
    if (this.cancelForm.invalid || !this.orderId) return;
    if (this.order()?.cancellation_policy?.can_cancel !== true) {
      this.toastService.warning(this.cancellationPolicyMessage(this.order()));
      return;
    }
    if (
      this.cancelRequiresDisposition() &&
      this.cancelKitchenDisposition() == null
    )
      return;

    // La decisión solo viaja con ≥1 plato avanzado; sin fired o solo
    // pendientes el body queda `{ reason }` y se conserva el reintegro automático.
    const disposition = this.cancelRequiresDisposition()
      ? this.cancelKitchenDisposition()
      : null;
    // The production choice never blocks. Per-product choices travel when the
    // sale has completed production orders; otherwise the single legacy field.
    const productionItems = this.cancelProductionItems();
    const productionDispositions: ProductionDispositionChoice[] = productionItems.map((i) => ({
      production_order_id: i.production_order_id,
      disposition: this.productionChoiceFor(i.production_order_id),
    }));
    const productionDisposition =
      productionItems.length === 0 && this.cancelProductionSuggestion() != null
        ? this.cancelProductionDisposition()
        : null;
    const payload: FlowCancelOrderDto = {
      ...this.cancelForm.value,
      ...(disposition != null ? { kitchenDisposition: disposition } : {}),
      ...(productionDispositions.length > 0 ? { productionDispositions } : {}),
      ...(productionDisposition != null ? { productionDisposition } : {}),
      ...this.cancelRetentionBody(),
    } as FlowCancelOrderDto;

    this.sendCancellation(payload);
  }

  /** QUI-1015 — solo viaja cuando la vista previa aplica; sin ella el body es el de siempre. */
  private cancelRetentionBody(): Partial<FlowCancelOrderDto> {
    const r = this.cancelRetention();
    if (!r?.applies || r.retention_amount == null) return {};
    return {
      retention_amount: r.retention_amount,
      ...(r.retention_reason ? { retention_reason: r.retention_reason } : {}),
      ...(r.refund_destination ? { refund_destination: r.refund_destination } : {}),
    };
  }

  private sendCancellation(payload: FlowCancelOrderDto): void {
    if (!this.orderId) return;
    this.isProcessingAction.set(true);
    this.ordersService
      .flowCancelOrder(this.orderId, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.showCancelModal.set(false);
          this.isProcessingAction.set(false);
          this.cancelKitchenDisposition.set('reuse');
          this.toastService.success(
            payload.issueCreditNote
              ? 'Nota crédito emitida y orden cancelada'
              : 'Orden cancelada',
          );
          // S1 — the sale is cancelled but what was produced could not be adjusted.
          // It names the production order to adjust: long enough to read it.
          const retention = result?.retention;
          const credit = retention?.store_credit_amount ?? 0;
          if (retention && (retention.amount > 0 || credit > 0)) {
            const parts: string[] = [];
            if (retention.amount > 0) {
              parts.push(
                `Se retuvieron ${this.currencyService.format(retention.amount)} como gastos de reserva (orden ${retention.fee_order_number})`,
              );
            }
            if (credit > 0) {
              parts.push(`${this.currencyService.format(credit)} quedan como saldo a favor del cliente`);
            }
            const refunded = Math.max(0, retention.refund_amount - credit);
            parts.push(`se devuelven ${this.currencyService.format(refunded)}`);
            const message = parts.join(', ');
            this.toastService.success(`${message.charAt(0).toUpperCase()}${message.slice(1)}.`, undefined, 10000);
          }
          for (const warning of result?.warnings ?? []) {
            this.toastService.warning(warning, undefined, 10000);
          }
          this.loadData();
        },
        error: (err: unknown) => {
          this.isProcessingAction.set(false);
          // cod-auto-invoicing S5 — factura aceptada por la DIAN: se ofrece
          // emitir la nota crédito total y cancelar, con confirmación clara.
          const creditNoteBlock = readCancelCreditNoteRequired(err);
          if (creditNoteBlock && payload.issueCreditNote !== true) {
            void this.confirmCancelWithCreditNote(payload, creditNoteBlock.invoiceNumber);
            return;
          }
          // 403 (permiso de cancelar comandas) → copy fijo, sin romper
          // la vista: el modal queda abierto para reintentar o salir. Con un
          // producto ya entregado, el mensaje dice quién lo cancela (QUI-1440).
          // 422 (p. ej. decisión requerida) u otro → mensaje del backend
          // tal cual llega vía `parseApiError`.
          const wrapped = err as {
            errorCode?: string | null;
            cause?: { status?: number } | null;
          };
          const parsed = parseApiError(err);
          const code = wrapped?.errorCode ?? parsed.errorCode ?? '';
          const forbidden =
            code !== 'ORD_ITEM_CANCEL_DELIVERED_PERM_001' &&
            (wrapped?.cause?.status === 403 ||
              /forbid|permission|denied/i.test(code));
          this.toastService.error(
            forbidden
              ? 'Requiere permiso de cancelar comandas (owner/admin)'
              : (err as Error)?.message ||
                  parsed.userMessage ||
                  'Error al cancelar la orden',
          );
        },
      });
  }

  private async confirmCancelWithCreditNote(
    payload: FlowCancelOrderDto,
    invoiceNumber: string | null,
  ): Promise<void> {
    const confirmed = await this.dialogService.confirm(
      cancelCreditNoteConfirm(invoiceNumber),
    );
    if (!confirmed) return;
    this.sendCancellation({ ...payload, issueCreditNote: true });
  }

  // ── Plan refund-gateway-dispatch-fix (Step C.1): manual refund resolve ──
  //
  // Escape hatch for refunds stuck in non-terminal states (`requested`,
  // `pending_approval`, `processing`). Backend: `PATCH
  // /store/orders/:orderId/flow/refunds/:refundId/resolve` (FB-03 contract).
  // Permission enforced server-side via `store:orders:order_flow:create` +
  // owner/admin role (mirrors `cancel-payment`/`forgive-installment`).

  /**
   * User-facing copy for the 5 error codes the manual-resolution endpoint can
   * surface (Error Code Registry ERR-01..05 in the plan). Stored locally
   * because these codes do not exist in the shared `ERROR_MESSAGES` catalog
   * (they are feature-specific), and `parseApiError` falls back to a generic
   * copy otherwise. Keys are matched on `err.error_code` returned by the
   * backend's `AllExceptionsFilter`.
   */
  private readonly ERROR_COPY: Record<string, string> = {
    REFUND_RESOLUTION_INVALID_STATE:
      'Este reembolso ya está cerrado y no se puede modificar.',
    REFUND_NOT_FOUND: 'No se encontró el reembolso.',
    REFUND_RESOLUTION_NOTES_REQUIRED: 'Debes ingresar una nota de resolución.',
    REFUND_GATEWAY_REVERSAL_FAILED:
      'La reversión contra el procesador de pago falló.',
    REFUND_FORBIDDEN: 'No tienes permisos para resolver reembolsos.',
  };

  /**
   * Open the manual-resolution modal for one non-terminal refund. The
   * template (W3-B) wires the `<app-modal>` and the form controls; this
   * method only seeds the context (which refund is being resolved) and
   * resets the form to its default state.
   */
  /**
   * Mirror of ResolveRefundDto's `@ValidateIf(completed)`: payout fields are
   * required only when resolving as completed; optional (and cleared) for
   * 'failed', which closes without money movement.
   */
  private syncResolvePayoutValidators(state: unknown): void {
    const reference = this.resolveRefundForm.get('payout_reference');
    const channel = this.resolveRefundForm.get('payout_channel');
    if (!reference || !channel) return;
    if (state === 'completed') {
      reference.setValidators([Validators.required, Validators.maxLength(255)]);
      channel.setValidators([Validators.required]);
    } else {
      reference.clearValidators();
      channel.clearValidators();
    }
    reference.updateValueAndValidity({ emitEvent: false });
    channel.updateValueAndValidity({ emitEvent: false });
  }

  /** Payout section visibility for the resolve modal (completed only). */
  resolveNeedsPayout(): boolean {
    return this.resolveRefundForm.get('target_state')?.value === 'completed';
  }

  openResolveRefundModal(refund: RefundRecord): void {
    if (!refund) return;
    this.resolveRefundForm.reset({
      target_state: 'completed',
      resolution_notes: '',
      payout_reference: '',
      // La pasarela ya devolvió: es el único canal que ofrece el formulario.
      payout_channel: refund.gateway_response?.gateway_reversed ? 'gateway' : '',
    });
    this.syncResolvePayoutValidators('completed');
    this.resolveRefundContext.set(refund);
    this.showResolveRefundModal.set(true);
  }

  /**
   * Cancel/close path for the manual-resolution modal. Clear the context
   * (paranoia — prevents stale `refund.id` from leaking into a future
   * submit) and hide the modal.
   */
  closeResolveRefundModal(): void {
    this.showResolveRefundModal.set(false);
    this.resolveRefundContext.set(null);
  }

  /**
   * Submit the manual-resolution form. Server enforces ownership
   * (`refund.order_id === :orderId` + same store — IDOR guard), non-terminal
   * state, and non-empty notes. Success: close the modal, refresh the local
   * refund list (badge updates immediately). Error: surface one of the 5
   * `ERROR_COPY` entries via `parseApiError.error_code`; fall back to the
   * parser's `userMessage` so any future drift still produces a usable toast.
   */
  submitResolveRefund(): void {
    if (this.resolveRefundForm.invalid) return;

    const orderId = this.orderId;
    const refund = this.resolveRefundContext();
    if (!orderId || !refund) return;

    this.isProcessingAction.set(true);

    const formValue = this.resolveRefundForm.value as {
      target_state?: 'completed' | 'failed' | null;
      resolution_notes?: string | null;
      payout_reference?: string | null;
      payout_channel?: string | null;
    };
    const targetState = (formValue.target_state ?? 'completed') as
      | 'completed'
      | 'failed';
    const payload: ResolveRefundPayload = {
      target_state: targetState,
      resolution_notes: (formValue.resolution_notes ?? '').trim(),
    };
    if (targetState === 'completed') {
      payload.payout_reference = (formValue.payout_reference ?? '').trim();
      payload.payout_channel =
        formValue.payout_channel as ResolveRefundPayload['payout_channel'];
    }

    this.ordersFlowService
      .resolveRefund(orderId, String(refund.id), payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.isProcessingAction.set(false);
          this.showResolveRefundModal.set(false);
          this.resolveRefundContext.set(null);
          // Mirrors `onRefundSubmitted`'s post-create refresh path:
          // re-fetch only the refund list (cheaper than full `loadData()`).
          this.loadRefunds();
          // Ya confirmado, puede faltar su nota crédito: el aviso vuelve a salir.
          this.loadRefundCoverage();
          // Patch the freshly-persisted row into the local cache too, so the
          // badge + button state update before `loadRefunds()` resolves.
          if (updated) {
            const next = this.orderRefunds().map((r) =>
              r.id === updated.id ? { ...r, ...updated } : r,
            );
            this.orderRefunds.set(next);
          }
          if (updated?.state === 'completed' && updated.gateway_response?.stock_pending) {
            this.toastService.warning(this.REFUND_STOCK_PENDING_TEXT);
            return;
          }
          this.toastService.success(
            payload.target_state === 'completed'
              ? 'Reembolso marcado como completado'
              : 'Reembolso marcado como fallido',
          );
        },
        error: (err: unknown) => {
          this.isProcessingAction.set(false);
          const parsed = parseApiError(err);
          const code = parsed.errorCode || '';
          const message =
            (code && this.ERROR_COPY[code]) ||
            parsed.userMessage ||
            (err as { message?: string })?.message ||
            'No se pudo resolver el reembolso';
          this.toastService.error(message);
          // QUI-1359: al consultarla, la pasarela dijo que ya devolvió. El historial
          // recargado lo avisa y solo deja completarlo por ese canal.
          if (code === 'REFUND_GATEWAY_REVERSED_001' || code === 'REFUND_GATEWAY_CHANNEL_001') {
            this.closeResolveRefundModal();
            this.loadRefunds();
          }
        },
      });
  }

  /**
   * Venta cancelada cuya devolución sigue pendiente en la pasarela: se le puede
   * pedir otra vez. Si ya consta que devolvió, solo falta cerrarla.
   */
  canRetryGatewayRefund(refund: RefundRecord): boolean {
    return (
      this.order()?.state === 'cancelled' &&
      this.owesCancelledSale(refund) &&
      !refund.gateway_response?.gateway_cannot_return
    );
  }

  /** La venta se canceló y su dinero sigue en la tienda: no se puede cerrar como «Fallido». */
  owesCancelledSale(refund: RefundRecord | null): boolean {
    const gateway = refund?.gateway_response;
    return (
      refund?.state === 'processing' &&
      !gateway?.gateway_reversed &&
      (gateway?.manual_payout_required === true ||
        (gateway?.awaiting_gateway === true && this.order()?.state === 'cancelled'))
    );
  }

  /** Confirma antes: si la tienda ya lo devolvió por su cuenta, saldría dos veces. */
  async confirmRetryGatewayRefund(refund: RefundRecord): Promise<void> {
    if (this.isProcessingAction()) return;
    const confirmed = await this.dialogService.confirm({
      title: 'Pedir la devolución otra vez',
      message:
        'La pasarela le devolverá el dinero al cliente. Si ya se lo devolviste por otro medio, no la pidas: usa «Resolver manualmente».',
      confirmText: 'Pedir devolución',
      cancelText: 'Volver',
    });
    if (confirmed) this.retryGatewayRefund(refund);
  }

  retryGatewayRefund(refund: RefundRecord): void {
    if (!this.orderId || this.isProcessingAction()) return;
    this.isProcessingAction.set(true);
    this.ordersFlowService
      .retryGatewayRefund(this.orderId, String(refund.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.isProcessingAction.set(false);
          if (updated?.state === 'completed') {
            this.toastService.success('La pasarela devolvió el dinero');
            // También cambian los pagos y el historial de la orden.
            this.loadData();
          } else {
            this.toastService.warning(
              'La pasarela todavía no confirma la devolución. Revísala en el historial de reembolsos.',
            );
            this.loadRefunds();
            this.loadRefundCoverage();
          }
        },
        error: (err: unknown) => {
          this.isProcessingAction.set(false);
          this.toastService.error(extractApiErrorMessage(err), undefined, 10000);
          this.loadRefunds();
        },
      });
  }

  openReactivateModal(): void {
    this.reactivateForm.reset();
    this.showReactivateModal.set(true);
  }

  submitReactivation(): void {
    if (!this.orderId) return;

    // Build DTO from the form; reason is optional but must be at least
    // 3 chars when present (validator enforces that).
    const formValue = this.reactivateForm.value as { reason: string | null };
    const dto: ReactivateOrderDto = formValue.reason
      ? { reason: formValue.reason }
      : {};

    this.isProcessingAction.set(true);
    this.ordersService
      .flowReactivateOrder(this.orderId, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => {
          this.showReactivateModal.set(false);
          this.isProcessingAction.set(false);
          this.toastService.success('Orden reactivada');
          if (order?.stock_warnings?.length) {
            this.toastService.warning(
              formatStockWarningSummary(
                order.stock_warnings,
                'Se apartaron productos sin stock suficiente',
              ),
            );
          }
          this.loadData();
        },
        error: (err) => {
          this.isProcessingAction.set(false);
          // Backend may return a list of missing products under
          // err.error.details.missing. Surface them so the operator knows
          // exactly what to restock before retrying.
          const missing:
            | Array<{
                product_name: string;
                available: number;
                required: number;
              }>
            | undefined = err?.error?.details?.missing;
          const base = err.message || 'Error al reactivar la orden';
          if (Array.isArray(missing) && missing.length > 0) {
            const list = missing
              .map(
                (m) =>
                  `  - ${m.product_name} (disponible ${m.available}, requerido ${m.required})`,
              )
              .join('\n');
            this.toastService.error(`${base}\n${list}`);
          } else {
            this.toastService.error(base);
          }
        },
      });
  }

  openFastTrackModal(): void {
    if (this.paymentMethods().length === 0) this.loadPaymentMethods();
    this.showFastTrackModal.set(true);
  }

  submitFastTrack(submission: OrderCompletionSubmission): void {
    if (!this.orderId) return;
    this.isProcessingAction.set(true);
    const process$ = submission.shipping
      ? this.ordersService
          .assignShippingMethod(this.orderId, submission.shipping)
          .pipe(
            switchMap(() =>
              this.ordersService.flowFastTrack(this.orderId!, submission.flow),
            ),
          )
      : this.ordersService.flowFastTrack(this.orderId, submission.flow);
    const orderId = this.orderId;
    const since = Date.now();
    const shippable = notShippedYet(this.order()?.state);
    process$.pipe(
      tap({
        next: (result) => {
          const shippedNow = result?.shipped_now === true;
          // Sin `payment` no se cobró nada; con él, otro equipo pudo cobrar antes y sacar su ticket.
          const charged = !!submission.flow.payment && result?.payment_applied !== false;
          const receipt = charged ? this.saleTicket.afterCharge(orderId, { shippedNow }) : Promise.resolve();
          // Cobrada por transferencia, queda esperando al banco.
          if (charged && orderId && result?.state === 'pending_payment') this.saleTicket.trackTransfer(orderId);
          if (shippedNow) void receipt.then(() => this.printFastTrackDispatch(orderId));
        },
        // El cobro pudo quedar hecho aunque fallara el envío o la entrega.
        error: (error: unknown) => {
          if (submission.flow.payment && mayHaveCharged(error)) {
            const receipt = this.saleTicket.afterCharge(orderId, { uncertain: true, since, shippedNow: shippable });
            if (shippedBeforeFailing(error)) void receipt.then(() => this.printFastTrackDispatch(orderId));
          }
        },
      }),
      finishInBackground(),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (result) => {
        this.isProcessingAction.set(false);
        this.showFastTrackModal.set(false);
        this.fastTrackEnabled.set(false);
        if (result?.state === 'finished') {
          this.toastService.success('Orden procesada exitosamente');
        } else {
          this.toastService.info(
            'La orden quedó despachada y pendiente de entrega. Confirma la entrega cuando el cliente reciba el pedido.',
          );
        }
        this.loadData();
      },
      error: (err) => {
        this.isProcessingAction.set(false);
        this.toastService.error(err.message || 'Error al procesar la orden');
      },
    });
  }

  /**
   * «Procesar orden completa» despachó la orden: detrás del ticket y del tiquete de la
   * venta (`afterCharge`) va el del despacho, según el ajuste. Se relee: el envío pudo
   * asignarse aquí.
   */
  private async printFastTrackDispatch(orderId: string): Promise<void> {
    const before = this.order();
    const order = await firstValueFrom(this.ordersService.getOrderById(orderId)).catch(() =>
      String(before?.id) === String(orderId) ? before : null,
    );
    if (!order || order.delivery_type !== 'home_delivery') return;
    if (this.dispatchTicketPrint.printsOnDispatch(order)) {
      await this.autoPrintDispatchTicket(order, 'dispatch');
    }
  }

  openRefundModal(): void {
    // Paso 8 — sin saldo reembolsable el wizard no abre (ni vacío ni
    // parcial): la acción/botón ya se oculta, esta guarda cubre CTAs legacy
    // (banner fiscal `open-refund`, link por línea) y llamadas directas.
    const order = this.order();
    if (!order || !isOrderRefundableNow(order)) {
      this.toastService.info(refundUnavailableMessage(order));
      return;
    }
    if (!this.hasRefundableBalance()) {
      this.toastService.info('Esta orden no tiene saldo reembolsable.');
      return;
    }
    this.showRefundModal.set(true);
  }

  /**
   * C.9 — CTA de soporte de la fila *default* del diccionario de alerta
   * fiscal: un código que este panel no reconoce nunca ofrece emitir; lleva
   * al centro de ayuda y soporte de la tienda (`/admin/help/support`).
   */
  goToSupport(): void {
    void this.router.navigate(['/admin/help/support']);
  }

  private readonly REFUND_STOCK_PENDING_TEXT =
    'El dinero ya se devolvió, pero los productos no pudieron volver al inventario. Ajusta las existencias a mano.';

  openMoneyRefund(debt: MoneyRefundDebt | null = null): void {
    this.moneyRefundDebt.set(debt);
    this.showMoneyRefundModal.set(true);
  }

  onMoneyRefundFinished(outcome: MoneyRefundOutcome): void {
    if (outcome === 'pending') {
      this.toastService.warning(
        'La pasarela todavía no confirma la devolución. Revísala en el historial de reembolsos.',
      );
    } else if (outcome === 'left_owed') {
      this.toastService.warning(
        'El dinero se devolvió, pero el pedido cambió y el descuento ya no cabe: el cliente lo sigue debiendo.',
      );
    } else if (outcome === 'wallet_failed' || outcome === 'cash_pending') {
      this.toastService.warning(MONEY_REFUND_ISSUE_TEXT[outcome]);
    } else if (outcome === 'accounting_review') {
      this.toastService.warning(
        'La devolución quedó como descuento, pero es antigua y no tiene su asiento contable. Pide a contabilidad que la registre.',
      );
    } else {
      this.toastService.success(
        outcome === 'discounted' ? 'La devolución quedó como descuento' : 'Dinero devuelto',
      );
    }
    this.loadData();
  }

  /** QUI-1402 — la devolución quedó registrada, pero el dinero no salió o falta confirmarlo. */
  onReturnMoneyFailed(message: string): void {
    this.showRefundModal.set(false);
    this.toastService.warning(
      `La devolución quedó registrada. Revisa el dinero en el historial de reembolsos: ${message}`,
    );
    this.loadData();
  }

  onReturnAlreadyRecorded(recorded: string): void {
    this.showRefundModal.set(false);
    this.toastService.warning(
      `Esta devolución ya había quedado registrada y no se hizo otra. Quedó así: ${recorded}`,
    );
    this.loadData();
  }

  onRefundSubmitted(state?: string): void {
    this.showRefundModal.set(false);
    if (state === 'processing') {
      this.toastService.warning(
        'La pasarela todavía no confirma la devolución. Revísala en el historial de reembolsos.',
      );
    } else if (state === 'stock_pending') {
      this.toastService.warning(this.REFUND_STOCK_PENDING_TEXT);
    } else {
      this.toastService.success(
        state === 'settled' ? 'Devolución registrada' : 'Reembolso procesado exitosamente',
      );
    }
    this.loadData();
  }

  /**
   * QUI-1359 — sin tiquete mientras la pasarela no confirme: el cliente se llevaría el
   * comprobante de un dinero que quizá no salió. Un reembolso ya completado puede
   * conservar la marca `awaiting_gateway`: solo cuenta mientras siga abierto.
   */
  canPrintRefundTicket(refund: RefundRecord): boolean {
    if (refund.state === 'completed') return true;
    return (
      (refund.state === 'processing' || refund.state === 'pending_approval') &&
      refund.gateway_response?.awaiting_gateway !== true
    );
  }

  /** QUI-1300 — imprime el tiquete individual de un reembolso (58 mm / 80 mm). */
  async printRefundTicket(refund: RefundRecord): Promise<void> {
    if (!this.orderId || this.printingRefundId() !== null) return;

    this.printingRefundId.set(refund.id);
    try {
      const ticket = await firstValueFrom(
        this.ordersService.getRefundTicket(this.orderId, refund.id),
      );
      if (!ticket?.html) {
        this.toastService.error('No se pudo generar el tiquete del reembolso.');
        return;
      }
      await this.documentPrintService.printGatewayHtml(
        ticket.html,
        ticket.copies ?? 1,
        {
          direct: {
            document: 'refund_ticket',
            documentId: refund.id,
            orderId: refund.order_id,
            title: `Reembolso #${refund.id}`,
            geometry: ticket.geometry,
          },
        },
      );
    } catch (err) {
      console.error('Error printing refund ticket:', err);
      this.toastService.error(printFailureMessage(err, 'No se pudo imprimir el tiquete del reembolso.'));
    } finally {
      this.printingRefundId.set(null);
    }
  }

  copyTrackingNumber(): void {
    const tracking = this.flowMetadata().tracking_number;
    if (tracking) {
      navigator.clipboard.writeText(tracking).then(() => {
        this.toastService.success('Número de rastreo copiado');
      });
    }
  }

  // ── Header & Navigation ────────────────────────────────────

  onHeaderAction(actionId: string): void {
    if (actionId === 'print') {
      this.printOrder();
    } else if (actionId === 'credit-payment') {
      this.openPayModal();
    } else if (actionId === 'print-dispatch-ticket') {
      void this.printDispatchTicket();
    } else if (actionId === 'deliver-ready') {
      void this.deliverItems(this.readyToDeliverItems());
    }
  }

  async viewPaymentReceipt(payment: Payment): Promise<void> {
    if (!this.orderId) return;

    this.isLoadingPaymentReceipt.set(true);
    this.loadingPaymentReceiptId.set(payment.id);

    try {
      const res = await firstValueFrom(
        this.ordersService.getPaymentReceiptUrl(this.orderId, payment.id),
      );

      this.paymentReceiptPreview.set({
        url: res.url,
        downloadUrl: res.download_url ?? null,
        contentType: res.content_type ?? null,
        uploadedAt: res.uploaded_at ?? payment.receipt_uploaded_at,
        uploadedBy: res.uploaded_by ?? null,
      });
      this.showPaymentReceiptModal.set(true);
    } catch (err: unknown) {
      this.toastService.error(
        err instanceof Error ? err.message : 'No se pudo abrir el comprobante',
        'Error',
      );
    } finally {
      this.isLoadingPaymentReceipt.set(false);
      this.loadingPaymentReceiptId.set(null);
    }
  }

  /**
   * QUI-1197: subir o reemplazar el comprobante de un pago desde la orden.
   * Mismos permisos que el backend (editar órdenes o manejar caja; el dueño
   * también) y nunca en pagos anulados.
   */
  canUploadPaymentReceipt(payment: Payment): boolean {
    if (['cancelled', 'failed'].includes(payment.state)) return false;
    return this.authFacade.isOwner() || canUploadPaymentReceipts(this.authFacade);
  }

  // ─── QUI-1351 — confirmar desde la orden un pago pendiente de su mesa ─────
  protected readonly confirmedByCashier = PAYMENT_CONFIRM_BY_CASHIER;
  readonly canConfirmTablePayment = computed(() => canConfirmTablePayments(this.authFacade));
  private readonly confirmingPaymentId = signal<number | null>(null);
  readonly isConfirmingTablePayment = signal(false);

  /**
   * Pago manual pendiente de una mesa abierta: aquí se ofrece la misma ventana
   * de la mesa. Los de una cuenta dividida se confirman en su cuenta.
   */
  isTablePaymentToConfirm(payment: Payment): boolean {
    const session = this.tableSession();
    const method = payment.store_payment_method?.system_payment_method?.type;
    return (
      !!session &&
      !session.closed_at &&
      payment.state === 'pending' &&
      payment.financial_account_id == null &&
      !this.splitLocked() &&
      (isManualPaymentMethod(method) || reportOf(payment) !== null) &&
      !confirmedAtTable(payment)
    );
  }

  /** Sale de la orden viva: si otra persona lo confirma, la ventana se cierra. */
  readonly tablePaymentToConfirm = computed<PaymentPendingView | null>(() => {
    const payment = (this.order()?.payments ?? []).find((p) => p.id === this.confirmingPaymentId());
    if (!payment || !this.isTablePaymentToConfirm(payment)) return null;
    const method = payment.store_payment_method;
    return {
      id: payment.id,
      order_id: payment.order_id,
      amount: payment.amount,
      currency: payment.currency,
      state: payment.state,
      created_at: payment.created_at ?? '',
      transaction_id: payment.transaction_id ?? null,
      has_receipt: !!payment.receipt_s3_key,
      receipt_uploaded_at: payment.receipt_uploaded_at ?? null,
      receipt_uploaded_by: payment.receipt_uploaded_by ?? null,
      method: {
        store_payment_method_id: method?.id ?? 0,
        type: method?.system_payment_method?.type ?? null,
        display_name: method?.display_name ?? method?.system_payment_method?.display_name ?? null,
      },
    };
  });

  openTablePaymentConfirm(payment: Payment): void {
    this.confirmingPaymentId.set(payment.id);
  }

  closeTablePaymentConfirm(): void {
    this.confirmingPaymentId.set(null);
  }

  confirmTablePayment(paymentId: number): void {
    const session = this.tableSession();
    if (!session || this.isConfirmingTablePayment()) return;
    this.isConfirmingTablePayment.set(true);
    const orderId = this.orderId;
    const since = Date.now();
    this.tablesService
      .confirmPayment(session.id, paymentId, {}, () =>
        void this.saleTicket.afterCharge(orderId, { invoice: false, uncertain: true, since }))
      .pipe(
        tap((result) => {
          // Otro equipo ya confirmó este pago y sacó su ticket.
          if (result?.payment_confirmation_applied !== false) {
            void this.saleTicket.afterCharge(orderId, { invoice: false });
            if (result?.awaiting_transfer) this.saleTicket.trackTransfer(orderId, result);
          } else if (result.lost_since !== undefined) {
            void this.saleTicket.afterCharge(orderId, { invoice: false, uncertain: true, since: result.lost_since });
          }
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          this.isConfirmingTablePayment.set(false);
          this.closeTablePaymentConfirm();
          if (result?.awaiting_transfer) {
            this.toastService.info(
              'Transferencia por verificar en Pagos. La cuenta sigue pendiente y la mesa queda abierta.',
            );
          } else {
            this.toastService.success('Pago confirmado');
          }
          this.refreshOrder();
        },
        error: (err: unknown) => {
          this.isConfirmingTablePayment.set(false);
          this.toastService.error(typeof err === 'string' ? err : 'No se pudo confirmar el pago');
          // La cuenta pudo cambiar en otro equipo: se trae el estado real.
          this.refreshOrder();
        },
      });
  }

  /** Tras subir: recarga la orden (botón «Ver comprobante» e historial). */
  onPaymentReceiptUploaded(): void {
    this.refreshOrder();
  }

  closePaymentReceiptModal(): void {
    this.showPaymentReceiptModal.set(false);
    this.paymentReceiptPreview.set(null);
  }

  /**
   * Prints the order ticket through `PosTicketService.printTicketsBatch`, the
   * same renderer the POS post-sale ticket and the settings preview use.
   *
   * This used to build its own hidden iframe, and that iframe never printed:
   * `iframe.onload` was assigned AFTER `iframeDoc.close()`, and `close()`
   * dispatches `load` synchronously (measured in Chromium: `readyState` is
   * already `'complete'` on the next statement). So `print()` — and the cleanup
   * timer nested inside the same handler — never ran: the button did nothing and
   * leaked one iframe into the DOM per click.
   *
   * Delegating also fixes the document itself: the duplicated `<style>` block had
   * no `@page size` rule and ignored `receipts.pos_ticket_copies`, and the
   * service now waits for images to decode before `print()` and removes the
   * iframe on `afterprint`.
   *
   * [print-fiscal-gate P7.1] — Para un solo ticket `printTicketsBatch`
   * delega en `DocumentPrintService.resolveAndPrint`, que consulta
   * `/resolve-for-document` (gate fiscal del backend) y luego `/render`.
   * El formato y el `documentId` los decide el backend según el estado
   * fiscal de la tienda, no la presencia póstuma de `electronicInvoice`
   * que el switch legacy miraba. Si el gateway falla, el error se eleva
   * al caller — no más fallback silencioso al emisor local.
   *
   * QUI-1324 — `printOrderTicket` es ese mismo `resolveAndPrint` (lo que hacía
   * `printTicketsBatch` con un solo tiquete) y es el que usan «Imprimir
   * ticket» del POS y de la mesa: mismo papel para la misma orden. Si la
   * cuenta todavía no está pagada, el tiquete POS lleva «Pre-cuenta» pequeño.
   */
  async printOrder(): Promise<void> {
    const orderData = this.order();
    if (!orderData) return;

    try {
      await this.ticketService.printOrderTicket(orderData.id);
    } catch (err) {
      console.error('Error generating ticket:', err);
      this.toastService.error(printFailureMessage(err, 'Error al generar el ticket'));
    }
  }

  /**
   * CP-DTLP Phase E.3 / QUI-764b — disparador manual del tiquete de
   * despacho (`formatType: 'dispatch_ticket'`, distinto de `dispatch_note`
   * y de `pos_order`). Lo invocan el headerActions y el botón de la card
   * "Gestión de Envío". Guarda: `canPrintDispatchTicketExplicit` (la misma
   * del `disabled`; ver su docblock para la política MANUAL). Datos:
   * `buildDispatchTicketData` (no cambiar su mapeo).
   */
  async printDispatchTicket(): Promise<void> {
    const order = this.order();
    if (!order) return;
    if (!this.canPrintDispatchTicketExplicit()) {
      this.toastService.info(
        'La impresión de despacho está desactivada para este tipo de entrega. Actívala en la configuración de Recibos (Habilitar tiquete de despacho).',
      );
      return;
    }

    try {
      await this.dispatchTicketPrint.printDispatchTicket(
        this.buildDispatchTicketData(order),
        'explicit',
      );
    } catch (err) {
      console.error('[QUI-764b] Error al imprimir tiquete de despacho:', err);
      this.toastService.error(printFailureMessage(err, 'No se pudo imprimir el tiquete de despacho'));
    }
  }

  /**
   * Nombre del país para mostrar en las mini-cards de dirección.
   * Solo presentación: persiste el `country_code` (`CO`) y resuelve el
   * nombre vía `CountryService` (fallback al código si no lo conoce).
   */
  countryName(code?: string | null): string {
    if (!code) return '';
    return this.countryService.getCountryName(code);
  }

  /**
   * Lleva al operador a la card "Gestión de Envío"
   * (`#gestionEnvioAnchor`): scroll suave + foco para teclado/lector de
   * pantalla. Respeta `prefers-reduced-motion`. Lo invoca el indicador
   * de entrega del strip de resumen.
   */
  focusGestionEnvio(): void {
    const el = document.getElementById('gestionEnvioAnchor');
    if (!el) return;
    const reduceMotion = prefersReducedMotion();
    el.scrollIntoView({
      behavior: reduceMotion ? 'auto' : 'smooth',
      block: 'start',
    });
    window.setTimeout(
      () => el.focus({ preventScroll: true }),
      reduceMotion ? 0 : 350,
    );
  }

  /**
   * QUI-731 (D.2) — Auto-imprimir el tiquete de despacho al confirmar un envío
   * en postventa. Disparador único con trigger `'automatic'`; encapsula la
   * cadena de guards compartida `shouldAutoPrintDispatchTicket` (settings +
   * delivery_type + formato) para no duplicarla y dejar el cableado listo para
   * el segundo origen vía ruta (D.3).
   *
   * Guard heredada tal cual del POS (no se abre `direct_delivery`): solo
   * `home_delivery` (envío a domicilio — que en Pollo Árabe es lo que se llama
   * "entrega directa al domicilio") o `isShippingSale` imprimen; `pickup` y
   * `direct_delivery` (mostrador) no aplican.
   *
   * El feedback (toast de éxito / error persistente) y el logger durable los
   * resuelve `DispatchTicketPrintService.autoPrintDispatchTicket`. Aquí solo
   * dejamos rastro por si el servicio re-lanza.
   */
  private async autoPrintDispatchTicket(
    order: Order,
    moment: 'sale' | 'dispatch' | 'finish',
  ): Promise<void> {
    // En envíos manda «Imprimir tiquete de despacho». Sin elección sigue como
    // siempre; despachar y finalizar no repiten el del despacho si ya salió.
    const onSale = this.dispatchTicketPrint.saleDecision(order);
    const onDispatch = this.dispatchTicketPrint.printsOnDispatch(order);
    // La marca vive en cada equipo: si la remisión salió desde otro, su tiquete
    // ya se imprimió allá.
    const leftWithNote = ownDispatchNotes(this.dispatchNotes()).some(
      (note) =>
        note.direction !== 'inbound' &&
        ['confirmed', 'delivered', 'invoiced'].includes(note.status),
    );
    const alreadyDispatched =
      moment !== 'sale' &&
      (this.dispatchTicketPrint.dispatchTicketPrinted(order.id) ||
        (moment === 'finish' && onDispatch && leftWithNote));
    const decided =
      moment === 'sale'
        ? onSale === true && !this.dispatchTicketPrint.saleTicketPrinted(order.id)
        : moment === 'dispatch' && onDispatch && !alreadyDispatched;
    if (!decided && (onSale !== null || alreadyDispatched)) return;

    const context: ShouldAutoPrintDispatchTicketContext = {
      // The central document-print service owns activation and auto-print
      // settings for dispatch_ticket.
      printDispatchTicketEnabled: true,
      printDispatchTicketAuto: true,
      // Decisión del usuario 2026-08-31: tiquete de reclamo en mostrador
      // y para llevar. Same flag, mismo origen, mismo predicado compartido
      // con el POS.
      counterEnabled:
        this.settingsFacade.receipts()?.print_dispatch_ticket_on_counter ??
        false,
      deliveryType: order.delivery_type,
      isShippingSale: (order as any)?.isShippingSale,
    };

    if (!shouldAutoPrintDispatchTicket('automatic', context)) return;

    try {
      await this.dispatchTicketPrint.autoPrintDispatchTicket(
        this.buildDispatchTicketData(order),
        {
          decided,
          onDispatch: moment === 'dispatch',
          ...(moment === 'sale' &&
            decided && { saleTotal: order.grand_total, saleTip: order.tip_amount }),
        },
      );
    } catch (err) {
      // El servicio ya mostró el toast persistente; aquí sólo dejamos rastro.
      console.error(
        '[QUI-731] Auto-print del tiquete de despacho no completó:',
        err,
      );
    }
  }

  /**
   * CP-DTLP Phase E.3 — `Order → DispatchTicketData`, con el domiciliario y la
   * hora de sus remisiones. Mapea SKU y
   * nombre del producto desde `products.sku`/`product_variants.sku` cuando
   * la línea del order no los trae planos. `orderedQty` y `dispatchedQty`
   * salen iguales de `quantity` (el tiquete resume la orden a despachar;
   * las cantidades reales se ajustan en la remisión).
   */
  private buildDispatchTicketData(order: Order): DispatchTicketData {
    // Domiciliario de la entrega rápida: la remisión MÁS RECIENTE que
    // traiga nombre. `getByOrder` devuelve `orderBy: { created_at: 'desc' }`
    // — la más nueva primero —, así que la primera coincidencia es la
    // correcta; el `.at(-1)` anterior tomaba la MÁS VIEJA y en una orden
    // con remisión parcial previa imprimía el domiciliario equivocado (o
    // ninguna línea, si esa remisión vieja no tenía `courier_name`).
    // No se re-filtran las anuladas: ese endpoint ya aplica
    // `status: { not: 'voided' }` del lado servidor.
    // Si dispatchNotes() aún no cargó, queda vacío (sin línea).
    // QUI-1127 fase 2: a $0 replacement annexed to the order is not its dispatch.
    const ownNotes = ownDispatchNotes(this.dispatchNotes());
    const courierName =
      ownNotes
        .find((n) => !!n.courier_name?.trim())
        ?.courier_name?.trim() || undefined;

    // QUI-889 (rev 868) — instante real del despacho: última remisión no
    // anulada por `confirmed_at` (luego su creación). NUNCA `emission_date`
    // (solo-fecha: imprimiría el día anterior 7 p. m. en Bogotá). Sin
    // despacho, hora de impresión (ahora), igual que el tiquete backend.
    const instantOf = (n: { confirmed_at?: string; created_at: string }) =>
      new Date(n.confirmed_at ?? n.created_at).getTime();
    const latestDispatch = ownNotes
      .filter((n) => n.status !== 'draft' && n.status !== 'voided')
      .sort((a, b) => instantOf(b) - instantOf(a))[0];
    const dispatchAt = latestDispatch
      ? new Date(latestDispatch.confirmed_at ?? latestDispatch.created_at)
      : null;

    return orderDispatchTicketData(order, {
      courierName,
      dispatchedAt: dispatchAt,
    });
  }

  // ── Bug 4: order → dispatch note → route traceability ──────

  /**
   * Load the dispatch notes (remisiones) for the current order. Failures are
   * non-fatal: the card shows a short notice with «Reintentar». Called from
   * `loadData()` and from that retry button.
   */
  loadDispatchNotes(): void {
    if (!this.orderId) return;
    const numericOrderId = Number(this.orderId);
    if (!Number.isFinite(numericOrderId)) return;
    this.dispatchNotesError.set(false);
    this.dispatchNotesService
      .getByOrder(numericOrderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (notes) =>
          this.dispatchNotes.set(Array.isArray(notes) ? notes : []),
        error: () => {
          this.dispatchNotes.set([]);
          this.dispatchNotesError.set(true);
        },
      });
  }

  /**
   * QUI-1383: la tarjeta lee lo pendiente y se oculta sola si no hay nada. No
   * depende de las remisiones: quien solo factura no las puede leer.
   */
  readonly showsUndeliveredReturns = this.menuFilter.industryAllowsModule('orders_dispatch_routes');

  onUndeliveredReturnChanged(): void {
    this.refreshOrder();
    this.loadInvoiceNotes();
    this.loadDispatchNotes();
  }

  /** Human label for a dispatch-note status (reuses the shared constant). */
  dispatchNoteStatusLabel(note: DispatchNote): string {
    return DISPATCH_NOTE_STATUS_LABELS[note.status] || note.status;
  }

  /**
   * Active route assignment of a dispatch note: the first stop whose route is
   * present and whose status is not `released`. Returns `null` when the note
   * is not currently on a route.
   */
  activeRoute(note: DispatchNote): { id: number; route_number: string } | null {
    const stop = (note.dispatch_route_stops ?? []).find(
      (s) => isActiveRouteStop(s) && !!s.route,
    );
    return stop?.route
      ? { id: stop.route.id, route_number: stop.route.route_number }
      : null;
  }

  /** Navigate to the dispatch-note (remisión) detail page. */
  viewDispatchNote(note: DispatchNote): void {
    this.router.navigate(['/admin/orders/dispatch-notes', note.id]);
  }

  /** Navigate to the dispatch route (planilla) detail page. */
  viewDispatchRoute(routeId: number): void {
    this.router.navigate(['/admin/orders/rutas', routeId]);
  }

  goBack(): void {
    this.router.navigate(['/admin/orders']);
  }

  // ── Shipping Assignment ──────────────────────────────────

  openShippingAssignCard(): void {
    this.showShippingMethodCard.set(true);
    if (this.shippingMethods().length === 0) {
      this.isLoadingShippingMethods.set(true);
      this.shippingMethodsError.set(false);
      this.shippingMethodsService
        .getStoreShippingMethods()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (methods) => {
            this.shippingMethods.set(methods.filter((m) => m.is_active));
            this.isLoadingShippingMethods.set(false);
          },
          error: () => {
            this.shippingMethods.set([]);
            this.shippingMethodsError.set(true);
            this.isLoadingShippingMethods.set(false);
          },
        });
    }
  }

  onShippingMethodSelect(methodId: number): void {
    this.selectedShippingMethodId.set(methodId);
    this.selectedShippingRateId.set(null);
    this.calculatedRate.set(null);
    this.manualCostOverride.set(false);
    this.shippingAssignForm.patchValue({
      shipping_method_id: methodId,
      shipping_cost: 0,
    });

    const order = this.order();
    const address = order?.addresses_orders_shipping_address_idToaddresses;
    const items = order?.order_items ?? [];

    if (!address || items.length === 0) {
      this.manualCostOverride.set(true);
      this.toastService.warning(
        'Sin dirección o items: ingresa el costo manualmente',
      );
      return;
    }

    this.isCalculatingRate.set(true);
    this.posShippingService
      .calculateShipping(shippingQuoteItems(items), shippingQuoteAddress(address))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options: PosShippingOption[]) => {
          this.isCalculatingRate.set(false);
          const match = options.find((o) => o.method_id === methodId);
          if (match && (match as any).rate_id) {
            this.calculatedRate.set({
              rate_id: (match as any).rate_id,
              cost: Number(match.cost),
              rate_name: (match as any).rate_name,
              zone: (match as any).zone_name,
            });
            this.shippingAssignForm.patchValue({
              shipping_cost: Number(match.cost),
            });
          } else {
            this.manualCostOverride.set(true);
            this.toastService.warning(
              'Este método no tiene tarifa para la dirección del cliente. Ingresa el costo manual.',
            );
          }
        },
        error: () => {
          this.isCalculatingRate.set(false);
          this.manualCostOverride.set(true);
          this.toastService.error(
            'No se pudo calcular la tarifa. Ingresa el costo manual.',
          );
        },
      });
  }

  toggleManualCost(checked: boolean): void {
    this.manualCostOverride.set(checked);
    if (!checked && this.calculatedRate()) {
      this.shippingAssignForm.patchValue({
        shipping_cost: this.calculatedRate()!.cost,
      });
    }
  }

  submitShippingAssignment(): void {
    const methodId = this.selectedShippingMethodId();
    if (!this.orderId || !methodId) return;

    this.isProcessingAction.set(true);
    const dto: AssignShippingMethodDto = {
      shipping_method_id: methodId,
      shipping_rate_id: this.finalShippingRateId(),
      shipping_cost: this.finalShippingCost(),
    };

    this.ordersService
      .assignShippingMethod(this.orderId, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isProcessingAction.set(false);
          this.showShippingMethodCard.set(false);
          this.selectedShippingMethodId.set(null);
          this.selectedShippingRateId.set(null);
          this.calculatedRate.set(null);
          this.manualCostOverride.set(false);
          this.toastService.success('Método de envío asignado exitosamente');
          this.loadData();
        },
        error: (err) => {
          this.isProcessingAction.set(false);
          this.toastService.error(
            err.message || 'Error al asignar método de envío',
          );
        },
      });
  }

  skipShippingAssignment(): void {
    this.showShippingMethodCard.set(false);
    this.selectedShippingMethodId.set(null);
    this.selectedShippingRateId.set(null);
    this.calculatedRate.set(null);
    this.manualCostOverride.set(false);
  }

  // ── Installment Actions ─────────────────────────────────────

  /** Acciones de cada cuota del crédito en la tabla de escritorio. */
  protected readonly installmentActions: TableAction[] = [
    {
      label: 'Pagar',
      icon: 'credit-card',
      show: (inst: any) => this.isOpenInstallment(inst),
      action: (inst: any) => this.payInstallment(inst),
    },
    {
      label: 'Condonar',
      icon: 'x-circle',
      variant: 'danger',
      tooltip: 'Elimina el saldo pendiente de esta cuota',
      show: (inst: any) => this.isOpenInstallment(inst) && this.isPrivilegedUser(),
      action: (inst: any) => this.forgiveInstallment(inst.id, inst.installment_number),
    },
  ];

  private isOpenInstallment(inst: any): boolean {
    return ['pending', 'partial', 'overdue'].includes(inst.state);
  }

  forgiveInstallment(installmentId: number, installmentNumber: number): void {
    if (!this.orderId) return;

    this.dialogService
      .confirm({
        title: 'Condonar Cuota',
        message: `¿Estás seguro de condonar la cuota #${installmentNumber}? El saldo pendiente de esta cuota se eliminará y no se podrá revertir.`,
        confirmText: 'Condonar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed: boolean) => {
        if (!confirmed || !this.orderId) return;

        this.isProcessingAction.set(true);
        this.ordersService
          .flowForgiveInstallment(this.orderId, installmentId)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.isProcessingAction.set(false);
              this.toastService.success(
                `Cuota #${installmentNumber} condonada exitosamente`,
              );
              this.loadData();
            },
            error: (err: any) => {
              this.isProcessingAction.set(false);
              this.toastService.error(parseApiError(err).userMessage);
            },
          });
      });
  }

  payInstallment(installment: any): void {
    if (this.paymentMethods().length === 0) {
      this.loadPaymentMethods();
    }
    this.preSelectedInstallment.set(installment);
    this.payModalError.set(null);
    this.showPayModal.set(true);
  }

  // ── Helpers ────────────────────────────────────────────────

  getInstallmentStateClass(state: string): string {
    const classes: Record<string, string> = {
      pending: 'bg-yellow-500/20 text-yellow-400',
      paid: 'bg-green-500/20 text-green-400',
      partial: 'bg-blue-500/20 text-blue-400',
      overdue: 'bg-red-500/20 text-red-400',
      forgiven: 'bg-gray-500/20 text-gray-400',
    };
    return classes[state] || 'bg-gray-500/20 text-gray-400';
  }

  /**
   * «Hacer venta nueva para este cliente» no cabe en una línea de la columna de
   * acciones: solo ese botón parte el texto en dos, con la misma altura mínima.
   */
  actionButtonClasses(action: Pick<OrderActionConfig, 'id'>): string {
    return action.id === 'replace-credit-sale'
      ? '!h-auto min-h-8 sm:min-h-11 py-1.5 leading-tight [&_.btn-content]:!whitespace-normal [&_.btn-text]:!whitespace-normal'
      : '';
  }

  getInstallmentStateLabel(state: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      paid: 'Pagada',
      partial: 'Parcial',
      overdue: 'Vencida',
      forgiven: 'Condonada',
      cancelled: 'Cancelada',
    };
    return labels[state] || state;
  }

  hasSuccessfulPayment(): boolean {
    const order = this.order();
    if (!order?.payments) return false;
    return order.payments.some((p) => p.state === 'succeeded');
  }

  /** Un pago por Wompi no se anula a mano, aunque la orden sí se pueda cancelar. */
  private cancelPaymentBlockedMessage(): string {
    return wompiMoneyToReturn(this.order()) > 0
      ? ERROR_MESSAGES['ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001']
      : this.cancellationPolicyMessage(this.order());
  }

  cancelPayment(): void {
    if (!this.orderId) return;
    if (this.order()?.cancellation_policy?.can_cancel_payment !== true) {
      this.toastService.warning(this.cancelPaymentBlockedMessage());
      return;
    }

    const order = this.order();
    const copy = cancelPaymentCopy(order?.state, order?.tip_amount, order?.payment_form);
    this.dialogService
      .confirm({
        title: 'Cancelar Pago',
        message: copy.confirm,
        confirmText: 'Cancelar Pago',
        cancelText: 'Volver',
        confirmVariant: 'danger',
      })
      .then((confirmed: boolean) => {
        if (!confirmed || !this.orderId) return;
        if (this.order()?.cancellation_policy?.can_cancel_payment !== true) {
          this.toastService.warning(this.cancelPaymentBlockedMessage());
          return;
        }

        this.isProcessingAction.set(true);
        this.ordersService
          .flowCancelPayment(this.orderId, {
            reason: 'Cancelado desde panel de administración',
          })
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.isProcessingAction.set(false);
              this.toastService.success(copy.success);
              this.loadData();
            },
            error: (err) => {
              this.isProcessingAction.set(false);
              this.toastService.error(extractApiErrorMessage(err));
            },
          });
      });
  }

  /**
   * La factura emitida bloquea «Modificar», salvo en una orden sin ítems
   * activos que el backend deja seguir en una orden nueva (QUI-1311).
   */
  editLockedByInvoice(): boolean {
    return this.invoiceLocked() && !canModifyEmptiedOrder(this.order());
  }

  /** QUI-650: editar ítems en el mismo detalle (sin navegar al POS). */
  openItemsEditModal(): void {
    const order = this.order();
    if (!order || order.active_financial_split_id) return;
    if (this.editLockedByInvoice()) {
      this.toastService.info(this.invoiceLockedMessage);
      return;
    }
    this.showItemsEditModal.set(true);
  }

  getShippingTypeBadgeClass(type: string): string {
    const map: Record<string, string> = {
      own_fleet: 'bg-blue-100 text-blue-700',
      carrier: 'bg-purple-100 text-purple-700',
      third_party_provider: 'bg-amber-100 text-amber-700',
      pickup: 'bg-emerald-100 text-emerald-700',
      custom: 'bg-gray-100 text-gray-700',
    };
    return map[type] || 'bg-gray-100 text-gray-700';
  }

  /** QUI-1406 — lo que hay que saber de un pago con Addi: aprobó otro valor o llegó tarde. */
  addiPaymentNote(payment: Payment): string | null {
    const saved = payment.gateway_response;
    const late = saved?.late_return;
    // «Confírmalo o cancélalo» ya no aplica cuando ese pago se canceló o se devolvió.
    if (late?.message && (late.status !== 'kept' || payment.state === 'succeeded')) return late.message;
    return ['pending', 'cancelled', 'failed'].includes(payment.state) && saved?.addi?.review
      ? `${saved.addi.message ?? 'Addi aprobó otro valor.'} No se dio por pagado: revísalo con Addi.`
      : null;
  }

  /** QUI-1406 — Addi no confirmó que lo canceló: la tienda dice cómo quedó. */
  canAnswerAddi(payment: Payment): boolean {
    return (
      ['rejected', 'unconfirmed'].includes(payment.gateway_response?.late_return?.status ?? '') &&
      this.hasNamedPermission('store:orders:order_flow:create')
    );
  }

  /** QUI-1359 — Wompi anuló este pago y Vendix todavía lo cuenta como recibido. */
  isVoidedByGateway(payment: Payment): boolean {
    return (
      !!payment.gateway_response?.void_noticed_at &&
      ['succeeded', 'captured', 'partially_refunded'].includes(payment.state)
    );
  }

  /**
   * Plan 1060 (paso 4) — motivo humanizado de un pago `cancelled`, leído de
   * `gateway_response.cancellation_reason` (lo escribe el backend al
   * compensar: `finish_blocked_insufficient_stock` en
   * `order-flow.service.ts` finish, `kitchen_items_pending` en el guard
   * F2 de cocina). Solo presentación. Sin motivo (o código desconocido)
   * devuelve `null` y el template deja el badge actual intacto.
   */
  paymentCancellationLabel(payment: Payment): string | null {
    if (payment?.state !== 'cancelled') return null;
    const code = (
      payment.gateway_response as { cancellation_reason?: unknown } | undefined
    )?.cancellation_reason;
    switch (code) {
      case 'finish_blocked_insufficient_stock':
        return 'Sin stock para finalizar';
      case 'kitchen_items_pending':
        return 'Cocina pendiente';
      default:
        return null;
    }
  }

  getStatusColor(status: string | undefined): string {
    const colors: Record<string, string> = {
      created: 'bg-gray-100 text-gray-800',
      pending_payment: 'bg-yellow-100 text-yellow-800',
      processing: 'bg-blue-100 text-blue-800',
      shipped: 'bg-indigo-100 text-indigo-800',
      delivered: 'bg-green-100 text-green-800',
      cancelled: 'bg-red-100 text-red-800',
      refunded: 'bg-orange-100 text-orange-800',
      finished: 'bg-green-100 text-green-800',
    };
    return colors[status || ''] || 'bg-gray-100 text-gray-800';
  }

  formatStatus(status: string | undefined): string {
    return orderStateLabel(status);
  }

  formatDate(dateString: string | undefined): string {
    if (!dateString) return 'N/A';
    return new Date(dateString).toLocaleString(undefined, panelHour());
  }

  /** Booking date is a @db.Date: always read in UTC so it never shifts a day (S15). */
  formatBookingDate(dateString: string | undefined): string {
    return dateString ? formatItineraryDate(dateString) : '—';
  }

  /** «4 adultos y 2 niños»; empty when the booking has no group. */
  bookingPaxLabel(booking: { pax_adults?: number | null; pax_children?: number | null }): string {
    const adults = booking.pax_adults ?? 0;
    const children = booking.pax_children ?? 0;
    const parts: string[] = [];
    if (adults) parts.push(`${adults} ${adults === 1 ? 'adulto' : 'adultos'}`);
    if (children) parts.push(`${children} ${children === 1 ? 'niño' : 'niños'}`);
    return parts.join(' y ');
  }

  formatDueDate(dateString: string | Date | undefined): string {
    if (!dateString) return '—';
    return formatDateOnlyUTC(dateString);
  }

  getTimelineLabel(log: any): string {
    // QUI-1063 — paso sintético del libro de anticipos (no es audit_log).
    if (isLodgingDepositEvent(log)) {
      return lodgingDepositEventLabel(log, (amount) =>
        this.currencyService.format(amount),
      );
    }
    const newState = log.new_values?.state;
    const oldState = log.old_values?.state;

    // Paso 8 — los audits de refund comparten `resource: 'orders'`, así que
    // sus estados (`completed`, ...) llegan a `new_values.state`. Sin esta
    // rama el timeline mostraba "Nuevo estado: completed" en crudo.
    // B3 (release-855): `RefundState` colisiona por valor con `OrderState`
    // en `processing`/`cancelled` — sin `isRefundAuditRow` una transición real
    // de orden a `processing` se etiquetaba "Reembolso en proceso".
    if (
      newState &&
      this.isRefundStateValue(newState) &&
      this.isRefundAuditRow(log)
    ) {
      const label = this.refundStateLabel(newState);
      return `Reembolso ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
    }

    if (newState) {
      // Detect manual transitions (skip payment flow)
      if (oldState === 'pending_payment' && newState === 'shipped') {
        return 'Despachada sin confirmar pago';
      }
      if (oldState === 'pending_payment' && newState === 'delivered') {
        return 'Entregada sin confirmar pago';
      }

      // Standard flow labels
      const stateLabels: Record<string, string> = {
        pending_payment: 'Pago Iniciado',
        processing: 'Pago Confirmado',
        shipped: 'Orden Enviada',
        delivered: 'Orden Entregada',
        finished: 'Orden Finalizada',
        cancelled: 'Orden Cancelada',
        refunded: 'Orden Reembolsada',
      };
      // B3 (release-855): un `new_values.state` truthy no prueba que HUBO
      // transición — un PATCH que devuelve el snapshot completo de la orden
      // (p. ej. `deliverOrderItem`, o una edición de notas/dirección) trae el
      // mismo `state` en `old_values` y `new_values`. Sin este guard, esas
      // filas se etiquetaban con el label de transición igual.
      if (
        isConfirmedStateTransition(log, oldState, newState) &&
        stateLabels[newState]
      ) {
        return stateLabels[newState];
      }
    }

    // Fallback to generic action labels
    const action = log.action?.toUpperCase();
    const actionLabels: Record<string, string> = {
      CREATE: 'Orden Creada',
      UPDATE: 'Orden Actualizada',
      DELETE: 'Orden Eliminada',
      // Paso 6/8 — disposición de plato auditada dentro del refund.
      'ORDER_ITEM.REFUND_DISH_DISPOSITION': 'Disposición de plato reembolsado',
      'ORDER_ITEM.PREPARED_DISPOSITION': 'Disposición de plato',
    };
    // Paso 8 — cualquier otra acción de la familia refund nombra el evento
    // en vez de filtrar la clave cruda al timeline.
    if (action?.includes('REFUND') && !actionLabels[action]) {
      return 'Evento de reembolso';
    }
    return actionLabels[action] || log.action || 'Evento';
  }

  /**
   * order-truth-and-invoice-tz plan, Step 7 — thin delegator to the pure
   * `orderEventLabel()` (spec-tested without TestBed); only the amount
   * formatter needs `this.currencyService`.
   */
  getOrderEventLabel(evt: OrderEvent): string {
    // Fila previa de `audit_logs` (orden anterior al historial inmutable).
    const legacyRow = legacyAuditRow(evt);
    if (legacyRow) return this.getTimelineLabel(legacyRow);
    return orderEventLabel(
      evt,
      (amount) => this.currencyService.format(amount),
      (iso) => formatPanelDateTime(iso, this.settingsFacade.timezone()),
    );
  }

  /** QUI-1063 — template access to the pure helpers. */
  readonly isLodgingDepositEvent = isLodgingDepositEvent;
  readonly singleReceivedDeposit = singleReceivedDeposit;
  readonly hasReceivedLodgingDeposit = hasReceivedLodgingDeposit;
  readonly isLodgingOrderClosed = isLodgingOrderClosed;

  /** QUI-1359 — fecha y hora en la zona horaria de la tienda. */
  storeDateTime(value: string): string {
    return formatPanelDateTime(value, this.settingsFacade.timezone());
  }

  /** QUI-1063 — fecha del anticipo en la zona horaria de la tienda. */
  lodgingDepositDate(value: string | Date | null | undefined): string {
    return lodgingDepositDate(value, this.settingsFacade.timezone());
  }

  /** Thin delegator to the pure `orderEventActorLabel()`. */
  getOrderEventActorLabel(evt: OrderEvent): string {
    return orderEventActorLabel(evt);
  }

  /** Historial de auditoría — cambios «de X a Y» de una edición. */
  getOrderEventChanges(evt: OrderEvent): OrderHistoryChangeView[] {
    return orderEventChanges(evt, {
      money: (amount) => this.currencyService.format(amount),
      date: (iso) => formatPanelDateTime(iso, this.settingsFacade.timezone()),
    });
  }

  /** Historial de auditoría — motivo registrado (forzado, quitar ítems…). */
  getOrderEventReason(evt: OrderEvent): string | null {
    return orderEventReason(evt);
  }

  /** Thin delegator to the pure `isRefundOrderEvent()`. */
  isRefundOrderEvent(evt: OrderEvent): boolean {
    return isRefundOrderEvent(evt);
  }

  parseVariantAttributes(raw: unknown): VariantAttribute[] {
    return parseVariantAttributes(raw);
  }

  /** QUI-978 — "300 g" / "0,5 lb" en vez de "300" en el precio de la línea. */
  lineQuantityLabel(item: OrderItem): string {
    return formatOrderLineQuantity(item);
  }

  // Template adapters over OrderTicketService: the packaging rule lives in one
  // place (the ticket mapper needs it too) while the template keeps its names.
  hasPackageStockConsumption(item: OrderItem): boolean {
    return this.orderTicketService.hasPackageStockConsumption(item);
  }

  getPackageMultiplier(item: OrderItem): number | null {
    return this.orderTicketService.packageMultiplier(item);
  }

  // ─── Restaurant Suite — Fase K Gap 2: per-item KDS state ─────
  /**
   * Picks the kitchen_ticket_item we want to surface for this
   * order_item. Preference: a non-terminal (in-flight) row first,
   * then the most recent row (highest id). Returns `null` if the
   * item has never been fired to the kitchen.
   */
  /**
   * QUI-999 — label of the destination chip. NULL (legacy line) has no chip
   * and keeps today's rendering.
   */
  destinationLabel(item: OrderItem): string | null {
    switch (item.fulfillment_destination) {
      case 'kds':
        return 'KDS';
      case 'production':
        return 'Producción';
      case 'stock':
        return 'Del stock';
      default:
        return null;
    }
  }

  /** Color classes per fulfillment destination with light/dark contrast. */
  destinationBadgeClass(item: OrderItem): string {
    switch (item.fulfillment_destination) {
      case 'kds':
        return 'bg-amber-50 text-amber-800 border-amber-300';
      case 'production':
        return 'bg-violet-50 text-violet-800 border-violet-300 dark:bg-violet-500/15 dark:text-violet-200 dark:border-violet-500/40';
      case 'stock':
      default:
        return 'bg-muted text-text-secondary border-border';
    }
  }

  /** True when a production line has no active/live recipe (missing or inactive). */
  hasMissingProductionRecipe(item: OrderItem): boolean {
    return (
      item.fulfillment_destination === 'production' &&
      (item.production_recipe_state === 'missing' ||
        item.production_recipe_state === 'inactive')
    );
  }

  /**
   * Opens the recipe form preloaded with this line's product (and variant when
   * present), returning to this order detail once saved or cancelled.
   */
  openCreateRecipeForItem(item: OrderItem): void {
    if (!item.product_id) return;
    const variantId = item.product_variant_id ?? null;
    void this.router.navigate(['/admin/restaurant-ops/recipes/new'], {
      queryParams: {
        product_id: item.product_id,
        ...(variantId != null ? { product_variant_id: variantId } : {}),
        returnUrl: this.router.url,
      },
    });
  }

  /** KDS state only shows on `kds` lines; legacy (NULL) lines keep it. */
  managedByKitchen(item: OrderItem): boolean {
    return !item.fulfillment_destination || item.fulfillment_destination === 'kds';
  }

  kitchenStateFor(
    item: OrderItem,
  ): { status: string; kitchen_ticket_id?: number; is_delivery_only?: boolean } | null {
    return kitchenStateForItem(item); // items are pre-sorted desc by the backend include
  }

  /** QUI-1366 — la barra (u otra estación) aún no lo marca listo en su pantalla. */
  awaitsStation(item: OrderItem): boolean {
    const ks = this.kitchenStateFor(item);
    return (
      !item.delivered_at &&
      !item.cancelled_at &&
      awaitsStation({
        isDeliveryOnly: ks?.is_delivery_only,
        kitchenStatus: ks?.status,
        physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen(),
      })
    );
  }

  private stationNameOf(item: OrderItem): string | null {
    return item.kitchen_ticket_items?.[0]?.kitchen_ticket?.kds?.name ?? null;
  }

  /**
   * Restaurant Suite — KDS deep-link: navega al board del KDS abriendo el
   * modal de ESTE ticket (`?ticket=<kitchen_ticket_id>`). Disparado al
   * clickear el badge "Cocina: <estado>" de un plato disparado a cocina.
   */
  openKdsTicket(ks: { kitchen_ticket_id?: number } | null): void {
    // Cocina fisica: no hay pantalla KDS a la que navegar.
    if (this.kitchenTicketPrint.isPhysicalKitchen()) return;
    if (!ks?.kitchen_ticket_id) return;
    void this.router.navigate(['/admin/restaurant-ops/kds'], {
      queryParams: { ticket: ks.kitchen_ticket_id },
    });
  }

  // ─── Plan KDS fire-flows (F3): per-plate selection ───────────
  /** Toggle a single pending item in/out of the fire selection. */
  toggleKitchenItem(id: number): void {
    this.selectedKitchenItemIds.update((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** True if the given order_item is currently selected for fire. */
  isKitchenItemSelected(id: number): boolean {
    return this.selectedKitchenItemIds().has(id);
  }

  /** Select every pending (prepared, unfired) item. */
  selectAllPendingKitchen(): void {
    this.selectedKitchenItemIds.set(
      new Set(this.pendingKitchenItems().map((it) => it.id)),
    );
  }

  /** Clear the fire selection. */
  clearKitchenSelection(): void {
    this.selectedKitchenItemIds.set(new Set<number>());
  }

  /**
   * Plan KDS fire-flows (F3): fire the SELECTED `prepared` items to the
   * kitchen from the order detail page. If nothing is selected, falls back
   * to firing all pending items (legacy all-or-nothing behaviour). Re-fetches
   * the order on success so the kitchen_ticket_items badges refresh (the SSE
   * stream is not always live on this page).
   */
  fireSelectedToKitchen(): void {
    const selected = this.selectedKitchenItemIds();
    const ids = selected.size
      ? this.pendingKitchenItems()
          .filter((it) => selected.has(it.id))
          .map((it) => it.id)
      : this.pendingKitchenItems().map((it) => it.id);
    this.fireKitchenItems(ids, 'batch');
  }

  /**
   * Menú «…» del ítem (acción nueva): envía solo ese plato con el mismo
   * endpoint del lote; en cocina física imprime su comanda igual que el lote.
   */
  fireItemToKitchen(item: OrderItem): void {
    if (!this.pendingKitchenItems().some((it) => it.id === item.id)) return;
    this.fireKitchenItems([item.id], 'single');
  }

  private fireKitchenItems(ids: number[], mode: 'batch' | 'single'): void {
    const order = this.order();
    if (!order?.id) return;
    if (ids.length === 0) return;
    this.isFiringKitchen.set(true);
    this.kitchenTicketsService
      .fireOrderItems({ order_id: order.id, order_item_ids: ids })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isFiringKitchen.set(false);
          if (mode === 'batch') {
            // Igual que develop: tras el lote se limpia toda la selección.
            this.clearKitchenSelection();
          } else {
            // Por plato: solo ese plato sale de la selección; el resto del
            // lote que el operador armó se conserva.
            this.selectedKitchenItemIds.update((sel) => {
              const next = new Set(sel);
              for (const id of ids) next.delete(id);
              return next;
            });
          }
          this.toastService.success('Enviado a cocina');
          // No-op en cocina virtual; en fisica imprime la comanda.
          this.kitchenTicketPrint.printAfterFire(
            res.kitchen_ticket_ids ?? [res.kitchen_ticket_id],
            undefined,
            order.id,
          );
          if (res?.stock_warnings?.length) {
            this.toastService.warning(
              formatStockWarningSummary(res.stock_warnings),
            );
          }
          // Re-fetch the order so the kitchen_ticket_items badges update.
          this.refreshOrder();
        },
        error: (err: unknown) => {
          this.isFiringKitchen.set(false);
          // Generic error — the backend may reject with
          // RESTAURANT_NOT_ENABLED on a non-restaurant store, or
          // KITCHEN_FIRE_ALL_ALREADY_CONSUMED if the items are
          // already fired. We do not leak the recipe check
          // (Plan F3: error toast must be generic; the recipe error
          // belongs to startPreparation, not the fire path).
          this.toastService.error('No se pudo enviar a cocina');
          console.error('KDS fire-from-detail failed', err);
        },
      });
  }

  /**
   * Plan KDS fire-flows (F3): re-fetch the current order so the
   * kitchen_ticket_items badges + the unfired-prepared computed
   * stay in sync after a fire mutation. Lightweight: same endpoint
   * the page already loaded from, no extra roundtrip beyond a
   * refetch.
   */
  // ─── Paso 5 — cambiar titular de la orden ──────────────────────
  /**
   * Punto de entrada de "Cambiar cliente".
   *
   * Regla vigente (release-titular-any-state): el titular se puede cambiar
   * en CUALQUIER estado de la orden (incluidos shipped/delivered/finished/
   * cancelled/refunded) — ya no hay gate de estado. El único bloqueo es
   * fiscal: si la orden tiene un documento electrónico TRANSMITIDO a la DIAN
   * (`sent`/`accepted`) se muestra el dialog informativo (espejo de
   * `ORD_TITULAR_INVOICED_001`) y no se abre ningún modal. Documentos no
   * transmitidos (draft/validated/rejected) no bloquean aquí — el backend
   * decide caso a caso (draft: propaga; validated/rejected: 409 con mensaje
   * "en proceso"). En estado permitido se abre el buscar-primero; el
   * `app-customer-modal` en modo crear solo aparece vía "Crear cliente
   * nuevo".
   */
  async openChangeCustomer(): Promise<void> {
    const order = this.order();
    if (!order) return;
    if (this.hasActiveSalesInvoice()) {
      await this.notifyTitularLocked('ORD_TITULAR_INVOICED_001');
      return;
    }
    this.showTitularSearchModal.set(true);
  }

  /**
   * Espejo local del gate backend `ORD_TITULAR_INVOICED_001`: decide con
   * `active_sales_invoice` (calculado por el backend con el filtro de la
   * guarda — incluye `sales_invoice`/`export_invoice`/
   * `pos_equivalent_document`) en lugar de `invoices[0]`, que puede ser una
   * NC aunque exista una factura aceptada. Solo bloquea si el documento fue
   * TRANSMITIDO a la DIAN (`sent`/`accepted`); `draft`/`validated`/
   * `rejected` no bloquean el pre-check local (el backend decide si
   * propaga o responde 409 "en proceso"). `orderInvoice` y la tarjeta de
   * factura no cambian: siguen mostrando `invoices[0]`.
   */
  private hasActiveSalesInvoice(): boolean {
    const active = this.order()?.active_sales_invoice;
    if (!active) return false;
    // Factura aceptada revertida por completo con NC aceptadas: ya no bloquea.
    if (active.fully_reversed === true) return false;
    return active.status === 'sent' || active.status === 'accepted';
  }

  /**
   * Dialog informativo (español) del titular bloqueado. Se usa tanto en el
   * pre-check local como al mapear 409/403 del PATCH titular.
   *
   * Regla vigente (release-titular-any-state): ya no hay gate de estado, así
   * que se retiró la frase "orden en curso o finalizada" (dejó de aplicar).
   * Copy por código: factura vigente (`ORD_TITULAR_INVOICED_001`), tienda
   * ajena (`ORD_EDIT_CUSTOMER_STORE_MISMATCH_001`) y un genérico neutro para
   * cualquier otro código defensivo (p. ej. `ORD_EDIT_NOT_ALLOWED_001`, que
   * el backend ya no lanza por titular pero se conserva reconocido por
   * compatibilidad — ver `isTitularLockedError`).
   */
  private notifyTitularLocked(code?: string | null): Promise<boolean> {
    const message =
      code === 'ORD_TITULAR_INVOICED_001'
        ? 'La orden ya tiene una factura emitida; anúlala o emite una nota crédito para cambiar el titular.'
        : code === 'ORD_TITULAR_OPEN_RECEIVABLE_001'
          ? 'La orden tiene saldo pendiente en cartera a nombre del cliente actual; salda o anula la cuenta por cobrar para cambiar el titular.'
          : code === 'ORD_EDIT_CUSTOMER_STORE_MISMATCH_001'
            ? 'El cliente seleccionado pertenece a otra tienda; elige un cliente de esta tienda.'
            : 'No se pudo cambiar el titular de esta orden.';
    return this.dialogService.confirm({
      title: 'No se puede cambiar el titular',
      message,
      confirmText: 'Entendido',
      confirmVariant: 'primary',
    });
  }

  /**
   * Devuelve el `errorCode` cuando el error del PATCH titular es uno de los
   * bloqueos de titular reconocidos: tienda ajena (403
   * `ORD_EDIT_CUSTOMER_STORE_MISMATCH_001`) o factura vigente (409
   * `ORD_TITULAR_INVOICED_001`); `null` en cualquier otro caso.
   * `ORD_EDIT_NOT_ALLOWED_001` se sigue reconociendo de forma defensiva
   * (compatibilidad hacia atrás / otros llamadores del PATCH), pero el
   * backend ya no lo lanza por razón de titular — el gate de estado se
   * eliminó (regla vigente: el titular cambia en cualquier estado). Decide
   * SOLO por `errorCode` — el fallback por status HTTP metía en el dialog de
   * bloqueo cualquier 409/403 ajeno al titular (p. ej. un split financiero
   * activo).
   *
   * `StoreOrdersService.updateOrderCustomer` lanza `buildApiError(error)`: un
   * `Error` con `errorCode` en camelCase y el `HttpErrorResponse` original en
   * `cause`, no el body crudo. `parseApiError` espera `error_code` en
   * snake_case dentro de `error.error` o del propio objeto, así que
   * pasárselo tal cual siempre resuelve `errorCode: null`. Se lee primero el
   * `errorCode` ya resuelto por el wrapper y, si no está, se cae a
   * `parseApiError` sobre la causa cruda (o el error tal cual, por si algún
   * llamador futuro no pasa por `buildApiError`).
   */
  private isTitularLockedError(error: unknown): string | null {
    const code =
      (error as { errorCode?: string | null } | null)?.errorCode ??
      parseApiError((error as { cause?: unknown } | null)?.cause ?? error)
        .errorCode;
    return code === 'ORD_EDIT_NOT_ALLOWED_001' ||
      code === 'ORD_EDIT_CUSTOMER_STORE_MISMATCH_001' ||
      code === 'ORD_TITULAR_INVOICED_001' ||
      code === 'ORD_TITULAR_OPEN_RECEIVABLE_001'
      ? code
      : null;
  }

  /**
   * Error del PATCH titular: bloqueo → dialog español (con el copy del código
   * exacto); resto → toast. `extractApiErrorMessage` sobre el `Error` de
   * `buildApiError` cae en su rama `nestedMessage` (lee `error.message`, que
   * ya es el `userMessage` resuelto por el servicio) y sí muestra el mensaje
   * real — verificado en `apps/frontend/src/app/core/utils/api-error-handler.ts`.
   */
  private handleChangeCustomerError(error: unknown): void {
    const lockedCode = this.isTitularLockedError(error);
    if (lockedCode) {
      void this.notifyTitularLocked(lockedCode);
      return;
    }
    this.toastService.error(extractApiErrorMessage(error));
  }

  closeTitularSearch(): void {
    this.showTitularSearchModal.set(false);
  }

  /**
   * Titular elegido o recién creado en el modal del POS: PATCH directo
   * (`updateOrderCustomer` ya envía `customer_alias: null`) → toast → refresh.
   * El cliente nuevo ya quedó guardado (con su dirección, si la escribió) por
   * el propio modal, en esta tienda.
   */
  onTitularSearchSelected(customer: Pick<Customer, 'id'>): void {
    const id = this.order()?.id;
    if (!id || !customer.id) return;
    const previousCustomerId = this.order()?.customer_id ?? null;
    this.showTitularSearchModal.set(false);
    this.changingCustomer.set(true);
    this.ordersService
      .updateOrderCustomer(String(id), customer.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.changingCustomer.set(false)),
      )
      .subscribe({
        next: () => {
          this.toastService.success('Titular de la orden actualizado');
          this.refreshOrder();
          this.offerCustomerTier(previousCustomerId, customer.id);
        },
        error: (error: unknown) => this.handleChangeCustomerError(error),
      });
  }

  /**
   * «Cambiar a consumidor final»: quita el titular (`customer_id: null`). El
   * backend aplica las mismas guardas que al cambiar de cliente (factura
   * transmitida, cartera abierta) y propaga el cambio al borrador.
   */
  onTitularSearchUseFinalConsumer(): void {
    const order = this.order();
    if (!order?.id) return;
    const previousCustomerId = order.customer_id ?? null;
    this.showTitularSearchModal.set(false);
    this.changingCustomer.set(true);
    this.ordersService
      .updateOrderCustomer(String(order.id), null)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.changingCustomer.set(false)),
      )
      .subscribe({
        next: () => {
          this.toastService.success('La orden quedó a nombre de Consumidor final');
          this.refreshOrder();
          this.offerCustomerTier(previousCustomerId, null);
        },
        error: (error: unknown) => this.handleChangeCustomerError(error),
      });
  }

  // ─── S6 — tarifa preferencial del cliente ─────────────────────────
  readonly customerTierPrompt = signal<CustomerTierPrompt | null>(null);
  readonly applyingCustomerTier = signal(false);

  /**
   * Cambiar la tarifa de las líneas usa el mismo motor que «Modificar
   * Orden»: solo en una orden editable, sin cobro, sin factura ni división,
   * y con permiso para aplicar tarifas (el backend vuelve a validarlo).
   */
  readonly canRetierOrder = computed(() => {
    const order = this.order();
    return (
      !!order &&
      !this.isEmptied() &&
      (order.available_actions ?? []).some(
        (action) => action.code === 'edit_order' && action.enabled !== false,
      ) &&
      !order.active_financial_split_id &&
      !this.invoiceLocked() &&
      !isOrderItemCancellationPaid(order) &&
      this.hasNamedPermission('store:products:apply_pricing_tier')
    );
  });

  /**
   * Pregunta si aplicar la tarifa del nuevo titular (o restaurar el precio
   * regular de las líneas con la del anterior). `fromAction`: el usuario lo
   * pidió desde el botón, así que un «no hay nada que aplicar» se explica.
   */
  private offerCustomerTier(
    previousCustomerId: number | null,
    nextCustomerId: number | null,
    fromAction = false,
  ): void {
    if (!this.canRetierOrder() || previousCustomerId === nextCustomerId) return;
    forkJoin({
      previous: previousCustomerId
        ? this.customersService.getCustomerPriceTier(previousCustomerId)
        : of(null),
      next: nextCustomerId
        ? this.customersService.getCustomerPriceTier(nextCustomerId)
        : of(null),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(({ previous, next }) => {
        const prompt = orderCustomerTierPrompt({
          items: this.order()?.order_items ?? [],
          previousTier: previous,
          nextTier: next,
          canApplyTier: true,
        });
        this.customerTierPrompt.set(prompt);
        if (!prompt && fromAction) {
          this.toastService.info(
            next
              ? `Ningún producto de la orden admite la tarifa ${next.name} o ya la tienen`
              : 'El cliente no tiene tarifa preferencial',
          );
        }
      });
  }

  /** Aplica (o restaura) la tarifa en las líneas elegidas: preview → apply. */
  /** "No aplicar": las líneas siguen con la tarifa del cliente anterior. */
  onCustomerTierDismissed(): void {
    this.customerTierPrompt.set(
      followUpRestorePrompt(this.customerTierPrompt(), []),
    );
  }

  onCustomerTierConfirmed(itemIds: string[]): void {
    const prompt = this.customerTierPrompt();
    this.customerTierPrompt.set(null);
    const order = this.order();
    if (!prompt || !order || itemIds.length === 0) return;
    const followUp = followUpRestorePrompt(prompt, itemIds);
    const dto: ItemChangesDto = {
      retier: itemIds.map((itemId) => ({
        order_item_id: Number(itemId),
        price_tier_id: prompt.mode === 'apply' ? prompt.tier.id : null,
      })),
    };
    this.applyingCustomerTier.set(true);
    this.ordersService
      .previewItemChanges(order.id, dto)
      .pipe(
        switchMap((preview) => {
          if (!preview.can_apply) {
            const blocked = preview.lines.find((line) => line.blocked);
            throw new Error(
              blocked?.blocked_reason ?? 'No se pudo aplicar la tarifa',
            );
          }
          return this.ordersService.applyItemChanges(order.id, {
            ...dto,
            expected_version: preview.version,
          });
        }),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.applyingCustomerTier.set(false)),
      )
      .subscribe({
        next: () => {
          this.toastService.success(
            prompt.mode === 'apply'
              ? `Tarifa ${prompt.tier.name} aplicada`
              : 'Precio regular restaurado',
          );
          this.loadData();
          if (followUp) this.customerTierPrompt.set(followUp);
        },
        error: (error: unknown) => {
          this.toastService.error(
            error instanceof Error && error.message
              ? error.message
              : 'No se pudo aplicar la tarifa',
          );
          this.loadData();
        },
      });
  }

  protected refreshOrder(): void {
    const id = this.order()?.id;
    if (!id) return;
    this.ordersService
      .getOrderById(String(id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          const data = res?.data ?? res;
          if (data) this.order.set(data);
        },
        error: () => undefined,
      });
  }

  // ─── Gating por permiso (gestión avanzada = admin/encargado) ──────
  /**
   * Gestión avanzada de cocina = admin/encargado: sin el permiso, el botón
   * queda visible pero deshabilitado con motivo (patrón
   * `deliverDisabledReason` del KDS), nunca un 403 por sorpresa. Roles con
   * permiso ven cero cambios. El predicado de negocio (`canResend`, backend
   * `item.available_actions`) no se toca: el permiso se gatea en el llamador.
   */
  readonly canUseKitchenResend = computed(() =>
    this.hasNamedPermission('store:kitchen_fire:resend'),
  );
  readonly resendDisabledReason =
    'Solo un encargado puede reenviar platos a cocina';
  /** Con división activa los importes quedan fijados: el backend rechaza (409 SPLIT_ACCOUNT_LOCKED) cancelar/reversar ítems y procesar la orden completa. */
  readonly splitLocked = computed(() => isOrderSplitLocked(this.order()));

  /**
   * «Procesar orden completa» sigue bloqueado con división activa salvo que
   * el backend lo ofrezca habilitado (`fast_track`) y todas las cuentas estén
   * cobradas: entonces ya no hay dinero que mover, sólo cerrar el flujo.
   */
  readonly fastTrackSplitBlocked = computed(() => {
    if (!this.splitLocked()) return false;
    const entry = this.order()?.available_actions?.find(
      (a) => a.code === 'fast_track',
    );
    const summary = this.splitSummary();
    const fullyPaid = !!summary && summary.paid >= summary.total - 0.01;
    return !(entry?.enabled === true && fullyPaid);
  });
  readonly splitLockedReason =
    'Cuenta dividida: los productos y montos están fijados. Para cambiarlos, quita la división.';

  readonly canUseReverseDelivered = computed(() => canCancelDelivered(this.authFacade));
  readonly reverseDisabledReason = CANCEL_DELIVERED_BY_MANAGER;

  /** Patrón `hasPermission` de `pos-cart.component.ts` (con bypass super_admin). */
  private hasNamedPermission(permission: string): boolean {
    const permissions = this.authFacade.userPermissions();
    const roles = this.authFacade.userRoles();
    return (
      permissions.includes(permission) ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN')
    );
  }

  // ─── QUI-762 — reenviar un plato a cocina ─────────────────────────
  /**
   * order-truth-and-invoice-tz plan — reemplaza el antiguo predicado local
   * `canResendOrderItem` (`can-resend.ts`); la visibilidad viene de
   * `item.available_actions` (code `resend`, backend `canResendItem`).
   *
   * El botón "Reenviar a cocina" se oculta cuando devuelve `false` —
   * no ofrezco acciones que el backend rechazaría con 422.
   */
  canResend(item: OrderItem): boolean {
    return isItemActionEnabled(item, 'resend');
  }

  /** Abre el modal con el ítem elegido. */
  openResendModal(item: OrderItem): void {
    if (!this.canResend(item) || !this.canUseKitchenResend()) return;
    this.resendItemId.set(item.id);
  }

  /** Cierre explícito (backdrop, Esc, botón Cancelar). */
  closeResendModal(): void {
    this.resendItemId.set(null);
  }

  /**
   * El modal emite `confirmed({ reason })` cuando el mesero eligió motivo
   * y la llamada al backend ya respondió 201. El modal mismo se encarga
   * del toast de error si el backend rechaza — acá cerramos el modal,
   * avisamos al mesero con un toast de éxito y refrescamos la orden para
   * que los badges de KDS reflejen el nuevo ticket.
   */
  onResendConfirmed(event: { reason: 'lost_command' | 'remake_dish' }): void {
    this.resendItemId.set(null);
    const verb =
      event.reason === 'lost_command'
        ? 'Comanda reencolada a cocina'
        : 'Plato reencolado a cocina';
    this.toastService.success(verb);
    this.refreshOrder();
  }

  // ─── T9p6 — entregar un ítem desde el detalle de la orden ────────────
  /**
   * Ítem actualmente en tránsito de entrega (PATCH en vuelo). `null`
   * cuando ninguna entrega está pendiente. Misma forma que `resendItemId`:
   * un solo ítem a la vez por modalidad; lo usamos para deshabilitar el
   * botón y mostrar "Entregando…" mientras la promesa del backend corre.
   */
  readonly deliveringItemId = signal<number | null>(null);

  /**
   * order-truth-and-invoice-tz plan — reemplaza el antiguo `canDeliverItem`
   * (B16, release-855); la visibilidad viene de `item.available_actions`
   * (code `deliver`, backend `canDeliverItem` en
   * `order-action-policy.util.ts`).
   */
  canDeliver(item: OrderItem): boolean {
    return isItemActionEnabled(item, 'deliver');
  }

  /**
   * Acción: marca el ítem como entregado vía
   * PATCH /store/orders/:id/flow/items/:itemId/deliver. El seam es
   * idempotente — si el ítem ya estaba entregado, el backend responde
   * 200 sin mover `delivered_at`, así que re-clicks no rompen nada.
   * Tras éxito, toast + refreshOrder() (mismo patrón que `fireSelectedToKitchen`
   * :3291 / `onResendConfirmed` :3362) para que el badge "Entregado" se
   * pinte con la fecha real devuelta por el backend.
   */
  deliverItem(item: OrderItem): void {
    if (!this.canDeliver(item)) return;
    const orderId = this.order()?.id;
    if (!orderId) return;
    this.deliveringItemId.set(item.id);
    this.ordersFlowService
      .deliverOrderItem(orderId, item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.deliveringItemId.set(null);
          this.toastService.success('Ítem entregado');
          this.refreshOrder();
        },
        error: (err: unknown) => {
          this.deliveringItemId.set(null);
          this.showDeliveryStockError(err, 'No se pudo marcar como entregado');
          console.error('Deliver item failed', err);
        },
      });
  }

  // ── Nota por ítem (ver/editar) ──────────────────────────────────────
  readonly itemNotesMaxLength = 200;
  readonly noteEditorOpen = signal(false);
  readonly noteEditorItem = signal<OrderItem | null>(null);
  readonly noteEditorText = signal('');
  readonly noteSaving = signal(false);
  /** QUI-1512 — el mismo editor sirve para la nota general de la orden. */
  readonly noteEditorForOrder = signal(false);
  readonly orderNotesMaxLength = 500;
  readonly noteEditorMaxLength = computed(() =>
    this.noteEditorForOrder() ? this.orderNotesMaxLength : this.itemNotesMaxLength,
  );
  readonly canEditOrderNotes = computed(() => {
    const state = this.order()?.state;
    return !!state && state !== 'cancelled' && state !== 'refunded';
  });
  /** Sin nota todavía: en un restaurante se ofrece agregarla para la comanda. */
  readonly canAddOrderNote = computed(
    () => this.isRestaurant() && this.canEditOrderNotes() && !this.cleanOrderNotes(),
  );

  // ── QUI-1284 — Vendedor y «Cobrado por» ─────────────────────────────
  readonly sellerName = computed(() => this.order()?.seller?.name?.trim() || null);
  readonly showSellerCard = computed(
    () => !!this.sellerName() || this.collectorNames().length > 0 || this.canCorrectSeller(),
  );
  readonly registeredByName = computed(
    () => this.order()?.registered_by?.name?.trim() || null,
  );
  readonly collectorNames = computed(() => orderCollectorNames(this.order()));
  /** «Corregir vendedor»: permiso `store:orders:seller:update` + función encendida. */
  readonly canCorrectSeller = computed(() =>
    canCorrectOrderSeller(
      this.authFacade.hasPermission('store:orders:seller:update'),
      this.settingsFacade.pos()?.seller_code_enabled,
    ),
  );
  readonly sellerModalOpen = signal(false);
  readonly sellerPickedId = signal<number | null>(null);
  readonly sellerSaving = signal(false);
  readonly paymentCollectorLabel = paymentCollectorLabel;
  readonly receivableCollectionLabel = receivableCollectionLabel;

  openSellerModal(): void {
    this.sellerPickedId.set(this.order()?.seller?.user_id ?? null);
    this.sellerModalOpen.set(true);
  }

  closeSellerModal(): void {
    if (this.sellerSaving()) return;
    this.sellerModalOpen.set(false);
  }

  saveSeller(): void {
    const orderId = this.order()?.id;
    const sellerId = this.sellerPickedId();
    if (!orderId || sellerId == null || this.sellerSaving()) return;
    this.sellerSaving.set(true);
    this.ordersService
      .updateSeller(String(orderId), sellerId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.sellerSaving.set(false)),
      )
      .subscribe({
        next: () => {
          this.sellerModalOpen.set(false);
          this.toastService.success('Vendedor actualizado');
          this.refreshOrder();
          this.reloadTimeline();
        },
        // El mensaje del servidor es el más claro (SELLER_INVALID_001, etc.).
        error: (error: unknown) =>
          this.toastService.error(extractApiErrorMessage(error)),
      });
  }

  /** Vuelve a pedir el historial (p. ej. tras corregir el vendedor). */
  private reloadTimeline(): void {
    if (!this.orderId) return;
    this.ordersService
      .getOrderTimeline(this.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((timeline) => {
        this.timelineLegacy.set(timeline?.legacy !== false);
        this.rawTimeline.set(Array.isArray(timeline?.events) ? timeline.events : []);
      });
  }

  /** La nota se edita salvo ítem cancelado u orden cancelada/reembolsada. */
  canEditItemNotes(item: OrderItem): boolean {
    const state = this.order()?.state;
    if (state === 'cancelled' || state === 'refunded') return false;
    return item.cancelled_at == null;
  }

  openItemNoteEditor(item: OrderItem): void {
    if (!this.canEditItemNotes(item)) return;
    this.noteEditorForOrder.set(false);
    this.noteEditorItem.set(item);
    // QUI-1152: se edita el texto de la persona; la reserva guardada en la nota
    // la conserva el servidor.
    this.noteEditorText.set(bookingNoteText(item.notes) ?? '');
    this.noteEditorOpen.set(true);
  }

  openOrderNoteEditor(): void {
    if (!this.canEditOrderNotes()) return;
    this.noteEditorForOrder.set(true);
    this.noteEditorItem.set(null);
    this.noteEditorText.set(this.cleanOrderNotes());
    this.noteEditorOpen.set(true);
  }

  onNoteEditorInput(event: Event): void {
    this.noteEditorText.set((event.target as HTMLTextAreaElement).value);
  }

  closeItemNoteEditor(): void {
    if (this.noteSaving()) return;
    this.noteEditorOpen.set(false);
    this.noteEditorItem.set(null);
  }

  /**
   * QUI-1512 — con la orden ya entregada o cerrada no sale hoja de corrección. Con
   * pantalla, cocina aún la ve si el plato sigue en el tablero. `null` = nota general.
   */
  private kitchenMissesNote(item: OrderItem | null): boolean {
    const order = this.order();
    if (!order || !['shipped', 'delivered', 'finished'].includes(order.state)) return false;
    const states = (item ? [item] : (order.order_items ?? []))
      .filter((line) => line.cancelled_at == null)
      .map((line) => this.kitchenStateFor(line)?.status)
      .filter((status): status is string => !!status);
    // QUI-1518 — en híbrida también puede haber salido una hoja sin platos.
    const hadSheet = states.length > 0 || (!item && !!order.kitchen_paper_ticket_ids?.length);
    if (this.kitchenTicketPrint.isPhysicalKitchen()) return hadSheet;
    return (
      hadSheet &&
      !states.some((status) => ['pending', 'in_preparation', 'ready'].includes(status))
    );
  }

  saveItemNote(): void {
    if (this.noteSaving()) return;
    const item = this.noteEditorItem();
    const orderId = this.order()?.id;
    const forOrder = this.noteEditorForOrder();
    if (!orderId || (!item && !forOrder)) return;
    const text = this.noteEditorText().trim() || null;
    this.noteSaving.set(true);
    (forOrder
      ? this.ordersFlowService.updateOrderNotes(orderId, text)
      : this.ordersFlowService.updateItemNotes(orderId, item!.id, text)
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          // La comanda que ya estaba en papel se corrige (QUI-1512).
          this.kitchenTicketPrint.printCorrection(result?.correction_document_ids);
          this.noteSaving.set(false);
          this.noteEditorOpen.set(false);
          this.noteEditorItem.set(null);
          if (this.kitchenMissesNote(item)) {
            this.toastService.warning(
              'Nota guardada, pero cocina no recibe este cambio: la orden ya se entregó o se cerró.',
            );
          } else {
            this.toastService.success('Nota actualizada');
          }
          this.refreshOrder();
        },
        error: (err: unknown) => {
          this.noteSaving.set(false);
          this.toastService.error(extractApiErrorMessage(err));
        },
      });
  }

  /** Líneas activas sin entregar de una orden abierta (contador del card). */
  readonly pendingDeliveryLines = computed<OrderItem[]>(() =>
    pendingDeliveryItems(this.order()?.order_items ?? [], this.order()?.state),
  );

  /** «N productos» o «X productos sin entregar». */
  readonly itemsCountLabel = computed(() =>
    orderItemsCountLabel(
      this.order()?.order_items?.length ?? 0,
      this.pendingDeliveryLines().length,
    ),
  );

  /**
   * Pendientes que el backend deja entregar ya (`available_actions.deliver`,
   * misma regla que la acción por ítem; incluye la cocina física con platos
   * `pending`/`in_preparation`). Alimenta «Entregar todo».
   */
  readonly deliverableItems = computed<OrderItem[]>(() =>
    this.pendingDeliveryLines().filter((it) => this.canDeliver(it)),
  );

  /** Entregables que cocina (KDS) o producción ya terminaron: botón del encabezado. */
  readonly readyToDeliverItems = computed<OrderItem[]>(() =>
    this.deliverableItems().filter((it) =>
      isReadyForHandOff(
        this.kitchenStateFor(it)?.status,
        it.fulfillment_destination === 'production' ? it.production_order?.status : null,
      ),
    ),
  );

  readonly deliveringAll = signal(false);

  /**
   * Entrega en secuencia las líneas dadas reutilizando `deliverOrderItem`
   * (misma llamada que `deliverItem`). Para en el primer error; un solo
   * toast de éxito y un solo refreshOrder.
   */
  async deliverItems(items: OrderItem[]): Promise<void> {
    const orderId = this.order()?.id;
    if (!orderId || items.length === 0 || this.deliveringAll()) return;
    this.deliveringAll.set(true);
    let delivered = 0;
    try {
      for (const item of items) {
        await firstValueFrom(
          this.ordersFlowService.deliverOrderItem(orderId, item.id),
        );
        delivered++;
      }
      this.toastService.success(
        delivered === 1 ? '1 ítem entregado' : `${delivered} ítems entregados`,
      );
    } catch (err: unknown) {
      this.showDeliveryStockError(err, 'No se pudo marcar como entregado');
      console.error('Deliver items failed', err);
    } finally {
      this.deliveringAll.set(false);
      if (delivered > 0) this.refreshOrder();
    }
  }

  /** Ids distintos de tickets de cocina no cancelados de la orden. */
  readonly printableTicketIds = computed<number[]>(() =>
    printableKitchenTicketIds(
      this.order()?.order_items ?? [],
      this.order()?.kitchen_paper_ticket_ids,
      this.kitchenTicketPrint.isHybridKitchen(),
    ),
  );

  /** Boton "Imprimir comanda" (cocina fisica o hibrida, QUI-1301). */
  printKitchenTickets(): void {
    this.kitchenTicketPrint.printTickets(this.printableTicketIds());
  }

  // ─── items-orden-stitch — menú «…» por ítem ─────────────────────────
  /** Ítem cuyo menú «…» está abierto (uno a la vez). */
  readonly openItemMenuId = signal<number | null>(null);

  /** Abre arriba si no cabe abajo (última fila), alineado al borde derecho. */
  readonly itemMenuPositions: ConnectedPosition[] = [
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
    { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
  ];

  /** Botón «…» que abrió el menú: recibe el foco al cerrarlo. */
  private itemMenuTrigger: HTMLElement | null = null;

  toggleItemMenu(item: OrderItem, event?: Event): void {
    if (this.openItemMenuId() === item.id) {
      this.closeItemMenu();
      return;
    }
    const trigger = event?.currentTarget;
    this.itemMenuTrigger = trigger instanceof HTMLElement ? trigger : null;
    this.openItemMenuId.set(item.id);
  }

  /**
   * Cierra el menú abierto y, salvo `restoreFocus = false` (el overlay se
   * desmontó solo), devuelve el foco al botón «…» que lo abrió.
   */
  closeItemMenu(restoreFocus = true): void {
    const wasOpen = this.openItemMenuId() !== null;
    this.openItemMenuId.set(null);
    const trigger = this.itemMenuTrigger;
    this.itemMenuTrigger = null;
    if (restoreFocus && wasOpen && trigger?.isConnected) trigger.focus();
  }

  /** Al abrir, el foco entra al primer `menuitem` habilitado. */
  onItemMenuAttached(item: OrderItem): void {
    setTimeout(() => {
      if (this.openItemMenuId() !== item.id) return;
      const items = this.itemMenuElements(item.id);
      const first =
        items.find((el) => el.getAttribute('aria-disabled') !== 'true') ??
        items[0];
      first?.focus();
    });
  }

  /**
   * Teclado dentro del menú: flechas arriba/abajo, Inicio/Fin entre
   * `menuitem`; Escape y Tab cierran (Tab sigue desde el botón «…»).
   */
  onItemMenuKeydown(event: KeyboardEvent, item: OrderItem): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeItemMenu();
      return;
    }
    if (event.key === 'Tab') {
      // Sin preventDefault: con el foco ya en «…», el Tab avanza desde ahí.
      this.closeItemMenu();
      return;
    }
    const items = this.itemMenuElements(item.id);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = current < 0 ? 0 : (current + 1) % items.length;
        break;
      case 'ArrowUp':
        next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next].focus();
  }

  /**
   * Escape con el foco en «…» y el menú abierto: un solo golpe lo cierra
   * (el `app-tooltip` que envuelve el botón detiene la propagación del
   * Escape y el `overlayKeydown` del CDK nunca lo recibiría).
   */
  onItemMenuTriggerEscape(event: Event, item: OrderItem): void {
    if (this.openItemMenuId() !== item.id) return;
    event.preventDefault();
    event.stopPropagation();
    this.closeItemMenu();
  }

  private itemMenuElements(itemId: number): HTMLElement[] {
    const menu = document.querySelector<HTMLElement>(
      `[data-testid="order-item-menu"][data-item-id="${itemId}"]`,
    );
    return menu
      ? Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      : [];
  }

  /** «Orden cobrada: no se puede cancelar este plato … Abrir Reembolso». */
  itemRefundHint(item: OrderItem): boolean {
    return (
      (!!item.delivered_at || !item.cancelled_at) &&
      !this.splitLocked() &&
      this.cancellationPaid() &&
      // QUI-1440 — con saldo por pagar, lo entregado se cancela, no se reembolsa.
      !this.canReverseDeliveredItem(item) &&
      this.lineHasRefundableBalance(item) &&
      // QUI-1210 — offered when the refund can open, or when cancelling is
      // not available either (the line never ends without a way out).
      (isOrderRefundableNow(this.order()) || !this.canCancelItem(item))
    );
  }

  /** Plato `prepared` aún no disparado: mismo gate que la casilla anterior. */
  canFireItem(item: OrderItem): boolean {
    return (
      this.canShowKitchenDispatch() &&
      item.products?.product_type === 'prepared' &&
      !item.skip_kds &&
      !item.cancelled_at &&
      !item.inventory_consumed_at_fire &&
      !(this.managedByKitchen(item) && this.kitchenStateFor(item))
    );
  }

  itemMenu(item: OrderItem): OrderItemMenuAction[] {
    const ks = this.managedByKitchen(item) ? this.kitchenStateFor(item) : null;
    const virtualKds = !!ks && !this.kitchenTicketPrint.isPhysicalKitchen();
    return buildOrderItemMenu({
      cancelled: !!item.cancelled_at,
      hasNote: !!bookingNoteText(item.notes),
      canEditNote: this.canEditItemNotes(item),
      canDeliver: !item.delivered_at && this.canDeliver(item),
      delivering: this.deliveringItemId() === item.id,
      canFire: this.canFireItem(item),
      canFireNow: this.pendingKitchenItems().some((it) => it.id === item.id),
      selectedForFire: this.isKitchenItemSelected(item.id),
      firing: this.isFiringKitchen(),
      canResend: !!ks && this.canResend(item),
      canUseResend: this.canUseKitchenResend(),
      resendDisabledReason: this.resendDisabledReason,
      kdsTicket: !virtualKds ? 'none' : ks?.kitchen_ticket_id ? 'linked' : 'missing',
      canViewProduction:
        item.fulfillment_destination === 'production' &&
        !!item.production_order &&
        !!this.productionDetailTarget(),
      canCreateRecipe: this.hasMissingProductionRecipe(item) && !!item.product_id,
      showRefund: this.itemRefundHint(item),
      canReverse: this.canReverseDeliveredItem(item),
      canUseReverse: this.canUseReverseDelivered(),
      reverseDisabledReason: this.reverseDisabledReason,
      canCancel: this.canCancelItem(item),
      cancelling: this.cancellingItemId() === item.id,
      reversing: this.reversingItemId() === item.id,
      splitLocked: this.splitLocked(),
      splitLockedReason: this.splitLockedReason,
    });
  }

  /** Algo del ítem en vuelo (entrega/cancelación/reversa): spinner en «…». */
  itemBusy(item: OrderItem): boolean {
    return (
      this.deliveringItemId() === item.id ||
      this.cancellingItemId() === item.id ||
      this.reversingItemId() === item.id
    );
  }

  /** Píldora «Cancelar» en pausa: este ítem ocupado u otra cancelación/reversa en vuelo. */
  cancelShortcutPaused(item: OrderItem): boolean {
    return (
      this.itemBusy(item) ||
      this.cancellingItemId() !== null ||
      this.reversingItemId() !== null
    );
  }

  itemQuantityBadge(item: OrderItem): string {
    return orderItemQuantityBadge(this.lineQuantityLabel(item));
  }

  /**
   * Chip de respaldo de la columna de estado cuando la línea no tiene otro
   * estado: su cita si es un servicio reservado en esta orden, «Pendiente de
   * cocina» si es un plato que aún puede enviarse (P2-2) o «Sin estado». Solo
   * nombra la cita cuando es inequívocamente de ESTA línea
   * (`resolveOrderItemBookings`); si el servicio se repite, lista las citas
   * sin atribuirle a la línea la de otra.
   */
  itemFallbackChip(item: OrderItem): OrderItemFallbackChip {
    const match = this.itemBookingMatch(item);
    const formatDate = (date: string) => this.formatBookingDate(date);
    if (match.kind === 'single') {
      return buildOrderItemFallbackChip(match.booking, formatDate);
    }
    if (match.kind === 'ambiguous') {
      return buildOrderItemFallbackChip(match.bookings, formatDate);
    }
    return buildOrderItemFallbackChip(null, formatDate, {
      pendingKitchen: this.canFireItem(item),
    });
  }

  /** Cita(s) de la línea en la orden (`resolveOrderItemBookings`). */
  private itemBookingMatch(item: OrderItem): OrderItemBookingMatch<OrderBooking> {
    const order = this.order();
    return resolveOrderItemBookings(
      item,
      order?.order_items ?? [],
      order?.bookings ?? [],
    );
  }

  /**
   * QUI-1152: píldoras de la reserva de la línea. Salen de la cita vigente
   * cuando es inequívocamente de esta línea (fecha, hora, profesional y estado
   * tras reprogramar, reasignar o cancelar); el marcador `[BOOKING:{...}]` de
   * la nota es solo el respaldo. Si el chip «Cita» ya nombra la fecha y la
   * hora de inicio, no se repiten (un rango de varios días sí queda).
   */
  private itemBookingPills(item: OrderItem, chips: OrderItemStateChip[]): BookingNotePill[] {
    const match = this.itemBookingMatch(item);
    const live = match.kind === 'single' ? match.booking : null;
    const note = currentBookingNote(
      live
        ? {
            date: live.date,
            end_date: live.end_date,
            start_time: live.start_time,
            end_time: live.end_time,
            provider_name: providerDisplayName(live.provider) || null,
            status_label: bookingStatusLabel(live.status),
            pax_adults: live.pax_adults,
            pax_children: live.pax_children,
          }
        : null,
      parseBookingNote(item.notes),
    );
    return bookingNotePills(note, (date) => this.formatBookingDate(date), {
      startShown: !!live && chips.some((chip) => chip.kind === 'fallback'),
    });
  }

  /**
   * Vista de cada fila de ítem, calculada una vez por cambio de estado (P3):
   * la plantilla lee `itemRows().get(item.id)` en lugar de llamar media
   * docena de métodos por fila en cada detección de cambios. Todo lo que
   * lee sale de señales (`order`, selección de cocina, ítems en vuelo,
   * reembolsos), así que el `computed` se recalcula cuando cambian.
   */
  readonly itemRows = computed(() => {
    const rows = new Map<number, OrderItemRowView>();
    for (const item of this.order()?.order_items ?? []) {
      rows.set(item.id, this.buildItemRow(item));
    }
    return rows;
  });

  private buildItemRow(item: OrderItem): OrderItemRowView {
    const waiting = this.awaitsStation(item);
    const ks = this.managedByKitchen(item) || waiting ? this.kitchenStateFor(item) : null;
    const po = item.production_order;
    const attributes = this.parseVariantAttributes(item.variant_attributes);
    // QUI-1152: la reserva viaja en la nota como `[BOOKING:{...}]`; nunca se
    // muestra el JSON: la nota queda con el texto de la persona y la reserva en píldoras.
    const note = bookingNoteText(item.notes);
    const multiplier = this.getPackageMultiplier(item);
    const packageStock = this.hasPackageStockConsumption(item)
      ? `Descontó ${item.stock_units_consumed} unid. de stock` +
        (multiplier ? ` (paquete x ${multiplier})` : '')
      : null;
    const missingRecipe = this.hasMissingProductionRecipe(item);
    const refundHint = this.itemRefundHint(item);
    const cancelReason =
      item.cancelled_at && item.cancellation_reason ? item.cancellation_reason : null;
    const menu = this.itemMenu(item);
    const cancelShortcut =
      !this.splitLocked() && menu.some((action) => action.code === 'cancel');
    const delivery = itemDeliveryControl({
      cancelled: !!item.cancelled_at,
      delivered: !!item.delivered_at,
      canDeliver: this.canDeliver(item),
      orderState: this.order()?.state,
    });
    const line = item.line_breakdown ?? null;
    const chips = buildOrderItemStateChips({
      kitchen: ks
        ? {
            physical: this.kitchenTicketPrint.isPhysicalKitchen(),
            label: waiting
              ? awaitingStationLabel(this.stationNameOf(item))
              : this.kitchenStateLabel(ks),
            variant: this.kitchenBadgeVariant(ks),
            ticketId: ks.kitchen_ticket_id ?? null,
          }
        : null,
      destination: item.fulfillment_destination,
      production:
        item.fulfillment_destination === 'production' && po
          ? {
              number: po.order_number || `#${po.id}`,
              status: po.status,
              statusText: this.productionStatusText(po),
              variant: this.productionStatusVariant(po),
            }
          : null,
      selectedForFire: this.canFireItem(item) && this.isKitchenItemSelected(item.id),
      deliveredAt: item.delivered_at,
      refund: this.lineRefundInfo(item),
      cancelledAt: item.cancelled_at,
      fallback: this.itemFallbackChip(item),
    });
    const bookingPills = this.itemBookingPills(item, chips);
    return {
      menu,
      busy: this.itemBusy(item),
      quantityLabel: this.lineQuantityLabel(item),
      quantityBadge: this.itemQuantityBadge(item),
      attributes,
      note,
      bookingPills,
      packageStock,
      hasDetails:
        attributes.length > 0 ||
        !!item.is_takeaway ||
        !!note ||
        bookingPills.length > 0 ||
        !!item.price_override ||
        !!item.promotion_label ||
        !!item.applied_price_tier_name_snapshot ||
        !!packageStock,
      canEditNote: this.canEditItemNotes(item),
      chips,
      price: line ? buildOrderItemPriceRows(line) : null,
      total: line ? line.total : Number((item.final_total_price ?? item.total_price) || 0),
      unitPrice: Number((item.final_unit_price ?? item.unit_price) || 0),
      refundHint,
      missingRecipe,
      cancelReason,
      cancelShortcut,
      hasNotices: refundHint || missingRecipe || !!cancelReason || cancelShortcut,
      delivery,
      deliveryHint:
        delivery === 'delivered'
          ? item.delivered_at
            ? `Entregado · ${new Date(item.delivered_at).toLocaleString('es-CO', panelHour({ dateStyle: 'medium', timeStyle: 'short' }))}`
            : 'Entregado'
          : delivery === 'deliverable'
            ? 'Marcar entregado'
            : waiting
              ? awaitingStationText(this.stationNameOf(item))
              : 'Aún no está listo para entregar',
    };
  }

  /**
   * Ejecuta la entrada elegida con el MISMO handler que usaba el botón de la
   * fila en develop (cada handler conserva sus propias guardas).
   */
  runItemMenuAction(action: OrderItemMenuAction, item: OrderItem): void {
    if (action.disabled) return;
    this.closeItemMenu();
    switch (action.code) {
      case 'deliver':
        return this.deliverItem(item);
      case 'fire':
        return this.fireItemToKitchen(item);
      case 'toggle_fire_selection':
        return this.toggleKitchenItem(item.id);
      case 'resend':
        return this.openResendModal(item);
      case 'note':
        return this.openItemNoteEditor(item);
      case 'view_kds':
        return this.openKdsTicket(this.kitchenStateFor(item));
      case 'view_production':
        if (item.production_order) this.openProductionDetail(item.production_order);
        return;
      case 'create_recipe':
        return this.openCreateRecipeForItem(item);
      case 'refund':
        return this.openRefundModal();
      case 'reverse_delivered':
        return this.reverseDeliveredItem(item);
      case 'cancel':
        return this.cancelItem(item);
    }
  }

  /** Keep every short line visible and offer the first product's inventory settings. */
  private showDeliveryStockError(error: unknown, fallback: string): void {
    showDispatchError(
      {
        toast: this.toastService,
        router: this.router,
        addAddress: () => this.promptAddShippingAddress(),
      },
      error,
      fallback,
    );
  }

  // ─── Paso 2 PLAN-order-detail-cancel-item — cancelar un ítem ──────
  /**
   * Ítem actualmente en tránsito de cancelación (PATCH en vuelo). `null`
   * cuando ninguna cancelación está pendiente. Misma forma que
   * `deliveringItemId`: un solo ítem a la vez; alimenta el `[loading]`
   * del botón Cancelar mientras corre el backend.
   */
  readonly cancellingItemId = signal<number | null>(null);
  readonly cancellationTarget = signal<{ item: OrderItem } | null>(null);
  // D.4 — motivo/destino viven en el modal compartido (dueño del form);
  // acá solo quedan target, error de red y preview.
  readonly cancellationError = signal<string | null>(null);
  readonly cancellationModalOpen = computed(
    () => this.cancellationTarget() !== null,
  );
  /** QUI-1333 — unidades elegibles: >1 muestra el selector del modal. */
  readonly cancellationMaxUnits = computed(() => {
    const target = this.cancellationTarget();
    return target
      ? partialCancelMaxUnits(target.item, this.order())
      : 1;
  });
  /** QUI-1333 r3 — promoción/cupón/descuento: solo se cancela la línea entera. */
  readonly cancellationPartialNotice = computed(() => {
    const target = this.cancellationTarget();
    return target
      ? partialCancelPromoNotice(target.item, this.order())
      : null;
  });
  /** QUI-1333 — unidades elegidas en el modal (dos vías con su selector). */
  readonly cancellationQuantity = signal(1);
  /** Platos: «Destino del plato»; el resto de productos: «Cancelar ítem». */
  readonly cancellationTitle = computed(() =>
    this.cancellationTarget()?.item?.products?.product_type === 'prepared'
      ? 'Destino del plato'
      : 'Cancelar ítem',
  );
  readonly cancellationPaid = computed(() =>
    isOrderItemCancellationPaid(this.order()),
  );

  readonly cancellationPreparedFired = computed(() => {
    const item = this.cancellationTarget()?.item;
    return (
      item?.products?.product_type === 'prepared' &&
      item.inventory_consumed_at_fire === true
    );
  });

  readonly cancellationNeedsDisposition = computed(() => {
    const item = this.cancellationTarget()?.item;
    return (
      this.cancellationPreparedFired() &&
      (item ? this.kitchenStateFor(item)?.status !== 'pending' : false)
    );
  });

  /**
   * D.4 — preview del modal "Destino del plato": nuevo total y nueva propina
   * calculados sobre los valores vivos del Order cargado (el payload de
   * cancelación no trae totales). Espejo exacto del recálculo backend.
   */
  readonly cancellationPreview = computed(() => {
    const order = this.order();
    const target = this.cancellationTarget();
    if (!order || !target) return null;
    return previewItemCancellation(
      order.order_items ?? [],
      target.item.id,
      order,
      this.cancellationMaxUnits() > 1 ? this.cancellationQuantity() : null,
    );
  });

  private cancellationBlockedByPayment(target?: { item: OrderItem }): boolean {
    if (!isOrderItemCancellationPaid(this.order())) return false;
    // QUI-1210 S3.3 — with a partial payment the backend keeps `cancel`
    // enabled while what was paid fits in what remains: cancel, no refund.
    if (target && this.canCancelItem(target.item)) return false;
    this.closeItemCancellationModal();
    this.toastService.warning(
      'La orden ya fue cobrada. Usa Reembolso para devolver el plato.',
    );
    this.openRefundModal();
    return true;
  }

  closeItemCancellationModal(): void {
    if (this.cancellingItemId() !== null || this.reversingItemId() !== null)
      return;
    this.cancellationTarget.set(null);
    this.cancellationError.set(null);
  }

  /**
   * order-truth-and-invoice-tz plan — reemplaza el predicado local inline
   * (espejo del gate de mesa); la visibilidad viene de
   * `item.available_actions` (code `cancel`, backend `canCancelItem`).
   */
  canCancelItem(item: OrderItem): boolean {
    return isItemActionEnabled(item, 'cancel');
  }

  /**
   * Acción: cancela el ítem vía
   * PATCH /store/orders/:id/flow/items/:itemId/cancel con motivo
   * obligatorio. Mismo copy de dos pasos que mesa (`onRemoveItem`):
   * `confirm` "Cancelar plato" (variante danger, copy de merma cuando el
   * ticket está en `pending`) + `prompt` de motivo (mín 3 chars).
   * Tras éxito, toast + refreshOrder() (el PATCH responde la orden SIN
   * ítems proyectados, igual que deliver — patrón de `deliverItem`).
   */
  cancelItem(item: OrderItem): void {
    if (this.splitLocked()) return;
    // Un plato a la vez: con una cancelación o reversa en vuelo no se abre
    // otro flujo (dos tx sobre la misma orden compiten por el pool).
    if (this.cancellingItemId() !== null || this.reversingItemId() !== null)
      return;
    if (this.cancellationBlockedByPayment({ item })) return;
    if (!this.canCancelItem(item)) return;
    const orderId = this.order()?.id;
    if (!orderId) return;
    // QUI-1333 — con más de una unidad, el modal deja elegir cuántas.
    if (
      item.products?.product_type === 'prepared' ||
      partialCancelMaxUnits(item, this.order()) > 1 ||
      partialCancelPromoNotice(item, this.order()) !== null
    ) {
      this.openItemCancellationModal(item);
      return;
    }
    const firedPending = this.kitchenStateFor(item)?.status === 'pending';
    this.dialogService
      .confirm({
        title: 'Cancelar plato',
        message: firedPending
          ? `¿Cancelar "${item.product_name}" del pedido? Se cancelará su ticket de cocina. Si el ticket ya pasó a preparación, queda como merma sin reversión de stock.`
          : `¿Cancelar "${item.product_name}" del pedido? El plato queda visible marcado como cancelado, pero se excluye del total.`,
        confirmText: 'Continuar',
        cancelText: 'Atrás',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.dialogService
          .prompt({
            title: 'Motivo de cancelación',
            message: firedPending
              ? 'Quedará registrado como merma.'
              : 'Quedará registrado en el pedido.',
            placeholder: 'Describe el motivo (mínimo 3 caracteres)',
            confirmText: 'Cancelar plato',
            cancelText: 'Atrás',
            suggestions: CANCEL_REASON_PRESETS,
          })
          .then((reasonInput) => {
            if (reasonInput === undefined) {
              this.toastService.error('Cancelación abortada');
              return;
            }
            const reason = reasonInput.trim();
            if (reason.length < 3) {
              this.toastService.error(
                'El motivo debe tener al menos 3 caracteres',
              );
              return;
            }
            // Doble clic: dos diálogos encolados llegan aquí; solo el
            // primero envía.
            if (
              this.cancellingItemId() !== null ||
              this.reversingItemId() !== null
            )
              return;
            this.cancellingItemId.set(item.id);
            this.ordersFlowService
              .cancelOrderItem(orderId, item.id, { reason })
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: () => {
                  this.cancellingItemId.set(null);
                  this.toastService.success(
                    firedPending
                      ? 'Plato cancelado como merma'
                      : 'Plato cancelado del pedido',
                  );
                  this.refreshOrder();
                },
                error: (err: unknown) => {
                  this.cancellingItemId.set(null);
                  // 503 SYS_BUSY_001 (tx vencida o pool agotado): el mesero
                  // necesita saber que puede reintentar. El resto conserva
                  // el copy previo.
                  const parsed = parseApiError(err);
                  this.toastService.error(
                    typeof err === 'string'
                      ? err
                      : parsed.errorCode === 'SYS_BUSY_001'
                        ? parsed.userMessage
                        : 'Error al cancelar el plato',
                  );
                  console.error('Cancel item failed', err);
                },
              });
          });
      });
  }

  // ─── QUI-1440 — cancelar un producto ya entregado ──────────
  /** Producto entregado cuya cancelación está en vuelo: bloquea los demás botones. */
  readonly reversingItemId = signal<number | null>(null);
  readonly deliveredCancellation = signal<DeliveredCancellationTarget | null>(null);

  /**
   * La visibilidad viene de `item.available_actions` (code `reverse_delivered`,
   * backend `canReverseDeliveredItem`: queda saldo por pagar). Sin el permiso la
   * opción se ve deshabilitada y dice quién lo hace.
   */
  canReverseDeliveredItem(item: OrderItem): boolean {
    return isItemActionEnabled(item, 'reverse_delivered');
  }

  /** Abre la misma ventana que la mesa y la estación (`app-delivered-item-cancellation`). */
  reverseDeliveredItem(item: OrderItem): void {
    const order = this.order();
    if (!order?.id || this.splitLocked() || this.deliveredCancellation()) return;
    if (this.cancellingItemId() !== null || this.reversingItemId() !== null) return;
    if (!this.canReverseDeliveredItem(item) || !this.canUseReverseDelivered()) return;
    this.deliveredCancellation.set({
      orderId: Number(order.id),
      itemId: item.id,
      itemName: item.product_name,
      quantity: Number(item.quantity) || 1,
      maxUnits: partialCancelMaxUnits(item, order),
      partialNotice: partialCancelPromoNotice(item, order),
      currentTotal: Number(order.grand_total) || 0,
      preview: (units) => previewItemCancellation(order.order_items ?? [], item.id, order, units, true),
      serverPreview: Number(order.discount_amount) > 0,
    });
  }

  /** Se pagó mientras la ventana estaba abierta: sigue por Reembolso. */
  onDeliveredRefundRequired(message: string): void {
    this.deliveredCancellation.set(null);
    this.toastService.warning(message);
    this.refreshOrder();
    this.openRefundModal();
  }

  private openItemCancellationModal(item: OrderItem): void {
    if (!this.order()?.id || this.cancellationTarget()) return;
    this.cancellationError.set(null);
    this.cancellationTarget.set({ item });
  }

  submitItemCancellation(result: ItemCancellationSubmit): void {
    const target = this.cancellationTarget();
    if (this.cancellationBlockedByPayment(target ?? undefined)) return;
    const orderId = this.order()?.id;
    if (
      !target ||
      !orderId ||
      this.cancellingItemId() !== null ||
      this.reversingItemId() !== null
    )
      return;
    const reason = result.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      this.cancellationError.set(
        'El motivo debe tener entre 3 y 500 caracteres.',
      );
      return;
    }
    let body: ReturnType<typeof cancellationBody> & {
      quantity?: number;
      expected_quantity?: number;
    };
    try {
      body = cancellationBody(
        reason,
        result.destination,
        this.cancellationNeedsDisposition(),
      );
    } catch (err) {
      this.cancellationError.set((err as Error).message);
      return;
    }
    // QUI-1333 — N de las unidades + la cantidad vista (idempotencia).
    const lineQuantity = Number(target.item.quantity) || 1;
    const units =
      this.cancellationMaxUnits() > 1 ? (result.quantity ?? lineQuantity) : lineQuantity;
    if (this.cancellationMaxUnits() > 1) {
      body = { ...body, ...partialCancelFields(lineQuantity, units) };
    }
    const partial = units < lineQuantity;
    this.cancellingItemId.set(target.item.id);
    this.cancellationError.set(null);
    this.ordersFlowService.cancelOrderItem(orderId, target.item.id, body).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.cancellingItemId.set(null);
        this.closeItemCancellationModal();
        // QUI-1333 — petición vieja: no se canceló nada, no se anuncia éxito.
        if (result?.item_cancel_stale) {
          this.toastService.warning('La línea cambió antes de cancelar (otro equipo o doble clic): no se canceló nada. Revisa las cantidades.');
          this.refreshOrder();
          return;
        }
        this.toastService.success(
          partial
            ? `${units} de ${lineQuantity} canceladas; quedan ${lineQuantity - units}`
            : 'Plato cancelado',
        );
        // QUI-1333 — la comanda ya impresa cambió: sale la de corrección.
        this.kitchenTicketPrint.printCorrection(result?.kitchen_correction_document_ids);
        this.refreshOrder();
      },
      error: (err: unknown) => {
        this.cancellingItemId.set(null);
        const parsed = parseApiError(err);
        if (parsed.errorCode === 'ORD_ITEM_CANCEL_PAID_001') {
          this.closeItemCancellationModal();
          // QUI-1210 — the server says why (e.g. the deposit would exceed the new total).
          this.toastService.warning(
            parsed.userMessage ||
              'La orden ya fue cobrada. Usa Reembolso para devolver el plato.',
          );
          this.openRefundModal();
          return;
        }
        this.cancellationError.set(
          parsed.userMessage || 'No se pudo cancelar el plato',
        );
      },
    });
  }

  /** Localised label for the KDS state badge. */
  kitchenStateLabel(ks: { status: string; is_delivery_only?: boolean }): string {
    return kitchenLineLabel(ks.status, ks.is_delivery_only, this.kitchenBaseLabel(ks.status));
  }

  private kitchenBaseLabel(status: string): string {
    switch (status) {
      case 'pending':
        return 'Pendiente';
      case 'in_preparation':
        return 'En preparación';
      case 'ready':
        return 'Listo';
      case 'delivered':
        return 'Entregado';
      case 'cancelled':
        return 'Cancelado';
      // QUI-761 — business day closed without delivery.
      case 'expired':
        return 'Vencido';
      default:
        return status;
    }
  }

  /**
   * Variante del badge compartido (`app-badge`) para el estado KDS de la
   * línea, de la escala única de estados (QUI-1014): pendiente neutro, en
   * preparación ámbar, listo verde, entregado azul, cancelado rojo, vencido
   * neutro. Igual que en el KDS, la agenda y Producción; AA en claro y oscuro.
   */
  kitchenBadgeVariant(ks: { status: string }): BadgeVariant {
    return kitchenStatusVariant(ks.status);
  }

  /**
   * Plan refund-gateway-dispatch-fix (Step A.4): exhaustive Spanish
   * translation map for the 7 `refunds_state_enum` values. Replaces the
   * old inline ternary (only `completed` and `processing` were
   * translated; every other state leaked the raw enum key). Pure
   * presentation; the template consumes it via `refundStateLabel()`.
   */
  readonly REFUND_STATE_LABELS: Record<RefundState, string> = {
    requested: 'Solicitado',
    pending_approval: 'Pendiente de aprobación',
    approved: 'Aprobado',
    processing: 'En proceso',
    completed: 'Completado',
    failed: 'Fallido',
    cancelled: 'Cancelado',
  };

  /** QUI-1398 — qué se decidió con los intereses de lo devuelto. */
  refundInterest(refund: RefundRecord): string | null {
    return refundInterestText(refund, (value) => this.currencyService.format(value));
  }

  /**
   * Template adapter over `REFUND_STATE_LABELS`. Falls back to the
   * raw enum key for any value not present in the enum (defensive —
   * today the contract is exhaustive, but if a future migration adds
   * a new state before the map is updated, the badge still shows
   * something inspectable instead of an empty string).
   */
  refundStateLabel(state: string | undefined | null): string {
    if (state && (this.REFUND_STATE_LABELS as Record<string, string>)[state]) {
      return this.REFUND_STATE_LABELS[state as RefundState];
    }
    return state ?? '';
  }

  /**
   * Paso 8 — cobertura de una línea para el badge Reembolsado. Fuente
   * primaria: el endpoint de cobertura (ledger unificado del backend, todos
   * los estados que reservan techo); fallback: cruce local
   * `refundedQtyByLine` + caché `item.refunded_qty` del paso 3.
   */
  lineRefundInfo(item: OrderItem): {
    refundedQty: number;
    quantity: number;
    isFull: boolean;
    ncCoveredQty: number;
    isNcCovered: boolean;
  } {
    const quantity = Number(item.quantity) || 0;
    const coverage = this.coverageByLine().get(item.id);
    const refundedQty =
      coverage != null
        ? Number(coverage.refunded_qty) || 0
        : Math.max(
            this.refundedQtyByLine().get(item.id) ?? 0,
            Number(item.refunded_qty) || 0,
          );
    const ncCoveredQty =
      coverage != null ? Number(coverage.nc_covered_qty) || 0 : 0;
    return {
      refundedQty,
      quantity,
      isFull: quantity > 0 && refundedQty >= quantity,
      ncCoveredQty,
      isNcCovered: refundedQty > 0 && ncCoveredQty >= refundedQty,
    };
  }

  /** Unidades aún reembolsables de la línea (canceladas = 0, excluidas). */
  lineRefundRemaining(item: OrderItem): number {
    if (item.cancelled_at) return 0;
    const info = this.lineRefundInfo(item);
    return Math.max(info.quantity - info.refundedQty, 0);
  }

  lineHasRefundableBalance(item: OrderItem): boolean {
    return this.lineRefundRemaining(item) > 0;
  }

  /** ¿Es `state` un estado de refund (no de orden)? Para timeline refund-aware. */
  isRefundStateValue(state: string | undefined | null): boolean {
    return !!state && state in this.REFUND_STATE_LABELS;
  }

  /**
   * B3 (release-855): `RefundState` values collide by name with real
   * `OrderState` values (`processing`, `cancelled`). `isRefundStateValue`
   * alone can't tell "this row IS a refund" from "this row is an order
   * transition that happens to land on a state refunds also use". This
   * checks the audit row's own shape instead of the state string:
   * `metadata.flow_action==='refund'` (POST .../flow/refund) or an
   * `order_id` on `old_values`/`new_values` (only `refunds` rows have it —
   * `orders` snapshots have `.id`, never `.order_id`).
   */
  isRefundAuditRow(log: any): boolean {
    return isRefundAuditRow(log);
  }

  /**
   * Paso 8 — 1 clic del banner FE→NC: emite la NC del primer reembolso
   * sugerido por el backend que siga siendo candidato. Reutiliza el flujo
   * B.3 (`startRefundNote`): nunca automática, siempre vía borrador +
   * "¿Emitirla ahora?".
   */
  startFeNoticeNote(): void {
    const notice = this.feNotice();
    if (!notice || this.refundNoteState()) return;
    const candidates = this.refundNoteCandidateIds();
    const refund = (notice.suggested_refund_ids ?? [])
      .map((id) => this.orderRefunds().find((r) => r.id === id))
      .find((r) => r != null && candidates.has(r.id));
    if (refund) {
      this.startRefundNote(refund);
      return;
    }
    // QUI-1397 — un descuento no tiene productos: la nota se crea en la factura, que
    // pregunta si lo incluye.
    const discount = (notice.suggested_refund_ids ?? []).some((id) =>
      this.orderRefunds().some((r) => r.id === id && r.order_effect === 'discount'),
    );
    if (discount && this.invoiceStub()) {
      this.openInvoiceDetail();
      return;
    }
    // Sin reembolso con detalle mapeable: antes el clic no hacía nada.
    this.toastService.info(
      'No hay un reembolso con detalle listo para esta nota crédito.',
    );
  }

  getAuditActionLabel(action: string): string {
    const labels: Record<string, string> = {
      create: 'Orden Creada',
      update: 'Orden Actualizada',
      delete: 'Orden Eliminada',
      view: 'Orden Vista',
      CREATE: 'Orden Creada',
      UPDATE: 'Orden Actualizada',
      DELETE: 'Orden Eliminada',
      VIEW: 'Orden Vista',
    };
    return labels[action] || action;
  }

  // Bug 7 — wirean los botones Despachar / Marcar entregado del banner
  // `pending_delivery` (template). Endpoints ya existentes en order-flow.
  dispatchOrder(): void {
    if (!this.orderId) return;
    this.ordersService.flowShipOrder(this.orderId, {} as any).subscribe({
      next: () => {
        const order = this.order();
        this.toastService.success('Orden despachada');
        this.loadData();
        // QUI-731 (D.2): al despachar (enviar a domicilio) el tiquete
        // acompaña la entrega. La guard compartida (`shouldAutoPrintDispatchTicket`)
        // decide; la cola FIFO + toasts informan el resultado.
        if (order) void this.autoPrintDispatchTicket(order, 'dispatch');
      },
      error: (err: any) => {
        this.toastService.error(
          err?.message || 'No se pudo despachar la orden',
        );
      },
    });
  }

  markDelivered(): void {
    if (!this.orderId) return;
    this.ordersService.flowDeliverOrder(this.orderId, {} as any).subscribe({
      next: () => {
        this.toastService.success('Orden marcada como entregada');
        this.loadData();
      },
      error: (err: any) => {
        this.showDeliveryStockError(err, 'No se pudo marcar como entregada');
      },
    });
  }

  finalizeOrder(): void {
    if (!this.orderId) return;
    this.ordersService.updateOrderStatus(this.orderId, 'finished').subscribe({
      next: () => {
        this.toastService.success('Orden finalizada');
        this.loadData();
      },
      error: (err: any) => {
        this.toastService.error(
          err?.message || 'No se pudo finalizar la orden',
        );
        if (err?.errorCode === ORD_FINISH_UNPAID_BALANCE_CODE) this.loadData();
      },
    });
  }

  /**
   * ¿La orden está BLOQUEADA por tener factura electrónica de venta emitida?
   * Espejo de `ORD_INVOICED_LOCKED_001` (backend): factura de venta en estado
   * `validated | sent | accepted | rejected`. Borradores, anuladas y
   * canceladas no bloquean. Se lee de `active_sales_invoice` (misma guarda del
   * backend); si no viaja, cae a la última factura de la orden.
   */
  readonly invoiceLocked = computed<boolean>(() => {
    const order = this.order();
    if (!order) return false;
    const status =
      order.active_sales_invoice !== undefined
        ? order.active_sales_invoice?.status
        : order.invoices?.[0]?.status;
    return (
      status === 'validated' ||
      status === 'sent' ||
      status === 'accepted' ||
      status === 'rejected'
    );
  });

  /** «Facturada · Crédito, vence DD/MM» cuando la factura bloqueada es a crédito. */
  readonly creditInvoiceLabel = computed<string | null>(() => {
    const order = this.order();
    if (!order || !this.invoiceLocked()) return null;
    const invoice = order.invoices?.[0];
    const isCredit =
      order.payment_form === '2' || invoice?.payment_form === '2';
    if (!isCredit) return null;
    // `due_date` es date-only (YYYY-MM-DD o ISO a medianoche UTC): se lee por
    // texto para no desplazar el día por zona horaria.
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(invoice?.due_date ?? '');
    return match
      ? `Facturada · Crédito, vence ${match[3]}/${match[2]}`
      : 'Facturada · Crédito';
  });

  readonly invoiceLockedMessage =
    'Esta orden ya tiene factura electrónica. Para corregirla emite una nota crédito.';

  /**
   * LA ÚLTIMA FACTURA DE ESTA ORDEN, EN CUALQUIER ESTADO, O `null`.
   *
   * `order.invoices` dejó de venir filtrado por el backend a `dian_status:
   * 'accepted'` (`orders.service.ts`, método `findOne`): la orden es dueña de
   * la relación con su factura y la tarjeta necesita poder abrirla también
   * rechazada, pendiente o en contingencia. Alimenta la tarjeta y el stub del
   * modal (`invoiceStub`); `acceptedInvoice`, abajo, es quien deriva «¿esta
   * factura fue aceptada por la DIAN?» para lo poco que sí necesita esa
   * pregunta exacta.
   */
  orderInvoice = computed<OrderInvoiceSnapshot | null>(
    () => this.order()?.invoices?.[0] ?? null,
  );

  /**
   * LA FACTURA DE ESTA ORDEN, SÓLO SI LA DIAN YA LA ACEPTÓ. `null` en
   * cualquier otro caso, incluida la ausencia de factura.
   *
   * Antes esto era la proyección entera: el backend filtraba por `dian_status:
   * 'accepted'`, así que la sola presencia de un elemento en `invoices` YA
   * significaba «aceptada» y no hacía falta preguntar nada más. Con la
   * proyección sin filtrar (arriba) esa garantía desapareció, así que ahora se
   * deriva acá — el único sitio que de verdad necesita distinguir «aceptada»
   * de «existe pero rechazada/pendiente/en contingencia»: el guard de
   * `createInvoiceFromOrder` (no se emite una segunda vez sobre una orden ya
   * facturada y aceptada) y el bloque de la tarjeta que muestra número + CUFE
   * como registro fiscal fijo.
   */
  acceptedInvoice = computed<OrderInvoiceSnapshot | null>(() => {
    // Tras una NC total aceptada, `invoices[0]` es la NC (no «la factura de la
    // orden»): sin factura vigente, la orden se puede facturar de nuevo.
    if (this.activeInvoiceFullyReversed()) return null;
    const invoice = this.orderInvoice();
    return invoice?.dian_status === 'accepted' ? invoice : null;
  });

  /** La factura vigente de la orden fue revertida por completo (NC aceptadas). */
  private readonly activeInvoiceFullyReversed = computed(
    () => this.order()?.active_sales_invoice?.fully_reversed === true,
  );

  hasSalesInvoice = computed(() => this.acceptedInvoice() !== null);

  /**
   * ¿PUEDE esta orden volver a facturarse, según el mismo criterio que aplica
   * el backend?
   *
   * `InvoicingService.assertNotAlreadyInvoiced` bloquea la emisión cuando
   * existe una `sales_invoice` de la orden con `status` fuera de
   * `['voided','cancelled']` — es decir: anular o cancelar la factura LIBERA
   * la orden. La proyección de la orden trae una sola fila (`take: 1`, la
   * última), así que este predicado es el espejo de esa regla sobre la
   * información disponible: sin factura, o con la última anulada/cancelada,
   * se ofrece emitir.
   *
   * No es exacto en un caso: si la última está cancelada pero una anterior
   * sigue aceptada, el backend bloquea y este predicado ofrece el botón. Ese
   * clic termina en el 409 `INVOICING_CREATE_002`, que explica la ruta a
   * seguir y NO consume consecutivo. Se prefiere ese error explícito a la
   * alternativa —esconder el botón en cuanto exista cualquier fila—, que deja
   * sin salida a quien canceló una factura equivocada y necesita re-emitir.
   */
  private readonly reinvoiceable = computed(() => {
    // Espejo de `assertNotAlreadyInvoiced`: una factura aceptada revertida por
    // completo con NC aceptadas no bloquea la nueva emisión.
    if (this.activeInvoiceFullyReversed()) return true;
    const invoice = this.orderInvoice();
    return (
      !invoice || invoice.status === 'cancelled' || invoice.status === 'voided'
    );
  });

  /**
   * Visibilidad del botón «Emitir factura electrónica»: la orden admite
   * factura Y la tienda está emitiendo en producción Y el diccionario de
   * alerta fiscal lo permite. Las tres condiciones, porque ofrecer el botón
   * a una tienda que el backend va a rechazar (`INVOICING_ENABLEMENT_001`)
   * es prometer lo que no se puede cumplir — y ofrecerlo bajo
   * `POS_EXCLUSIVE_TAX_DOUBLE` o un código desconocido quema un consecutivo
   * con base inflada (C.9 CP-pos-exclusive-tax-double-charge).
   */
  readonly canEmitInvoice = computed(
    () =>
      !this.order()?.active_financial_split_id &&
      this.reinvoiceable() &&
      this.emitGate(),
  );

  /**
   * ¿Esta tienda está habilitada para emitir facturación electrónica EN
   * PRODUCCIÓN, ahora mismo?
   *
   * Arranca en `false` y sólo sube a `true` cuando el backend lo confirma:
   * fail-closed. Si la lectura falla (403 por falta de `invoicing:read`, red
   * caída, tienda sin configuración DIAN) la tarjeta no aparece, que es el
   * comportamiento correcto — ofrecer «Emitir factura electrónica» a quien no
   * puede emitirla es prometer algo que el backend va a negar.
   */
  private readonly electronicEmissionLive = signal(false);

  readonly uvtThreshold = signal<PosUvtThreshold | null>(null);

  /** Lo que el aviso de 5 UVT exige de la orden y la tienda, sin el tope. */
  private readonly uvtNoticeApplies = computed(() => {
    const order = this.order();
    return (
      !!order &&
      this.electronicEmissionLive() &&
      !order.active_financial_split_id &&
      !['cancelled', 'refunded'].includes(order.state) &&
      this.reinvoiceable()
    );
  });

  /**
   * Aviso INFORMATIVO (nunca bloquea): facturación de producción activa, sin
   * factura de venta vigente, orden no dividida/cancelada y total sobre 5 UVT.
   */
  readonly uvtInvoiceNotice = computed(() => {
    const order = this.order();
    const threshold = this.uvtThreshold();
    if (!order || !threshold?.enforced) return false;
    const limit = Number(threshold.limit_cop);
    if (!(limit > 0)) return false;
    return this.uvtNoticeApplies() && Number(order.grand_total) > limit;
  });

  /**
   * Visibilidad de la tarjeta FACTURA ELECTRÓNICA del sidebar.
   *
   * Dos razones para mostrarla, y sólo dos:
   *
   * 1. La orden tiene factura ACEPTADA por la DIAN. El número y el CUFE son
   *    registro fiscal: existen ante la DIAN y ante el adquiriente, así que no
   *    se esconden por el estado de habilitación de la tienda.
   * 2. La tienda está emitiendo en producción (`is_live`). Sólo entonces el
   *    botón de emitir corresponde a algo que el backend va a aceptar, y sólo
   *    entonces tiene sentido ofrecer acceso rápido al documento.
   *
   * Deliberadamente NO basta con que exista una factura en cualquier estado.
   * Una tienda todavía en el set de pruebas SÍ produce facturas —pendientes,
   * de prueba— sobre sus órdenes; mostrarle la tarjeta por eso la haría
   * aparecer justo en el estado que se pidió excluir. Para ella el documento
   * sigue siendo alcanzable por el módulo de Facturación, que es donde vive el
   * trabajo de habilitación. Dentro de una tienda `is_live`, en cambio, la
   * tarjeta muestra la factura EN CUALQUIER ESTADO (`orderInvoice`), rechazada
   * y en contingencia incluidas: ahí es donde el operador necesita entrar a
   * ver qué pasó.
   */
  readonly showElectronicInvoiceCard = computed(
    () =>
      (this.acceptedInvoice() !== null ||
        this.electronicEmissionLive() ||
        this.accountInvoices().length > 0) &&
      this.invoiceCards().length > 0,
  );

  /** Facturas de las cuentas de la división (no de la orden). */
  readonly accountInvoices = computed<OrderAccountInvoice[]>(
    () => this.order()?.account_invoices ?? [],
  );

  accountInvoiceTotal(inv: OrderAccountInvoice): number {
    return Number(inv.grand_total) || 0;
  }

  /** Estado en español de una factura de cuenta. */
  accountInvoiceStatusLabel(inv: OrderAccountInvoice): string {
    if (inv.dian_status === 'accepted') return 'Aceptada DIAN';
    if (inv.dian_status === 'rejected') return 'Rechazada DIAN';
    if (inv.dian_status === 'pending') return 'Pendiente DIAN';
    switch (inv.status) {
      case 'draft':
        return 'Borrador';
      case 'validated':
        return 'Validada';
      case 'sent':
        return 'Enviada';
      case 'accepted':
        return 'Aceptada';
      case 'rejected':
        return 'Rechazada';
      default:
        return 'En proceso';
    }
  }

  /** Abre el mismo modal de detalle sobre la factura de una cuenta. */
  openAccountInvoice(inv: OrderAccountInvoice): void {
    this.noteDetailStub.set({
      id: inv.id,
      organization_id: 0,
      store_id: 0,
      invoice_number: inv.invoice_number ?? '',
      status: inv.status,
      dian_status: inv.dian_status,
      subtotal_amount: 0,
      discount_amount: 0,
      tax_amount: 0,
      withholding_amount: 0,
      total_amount: Number(inv.grand_total) || 0,
    } as unknown as Invoice);
    this.invoiceMutatedInModal.set(false);
    this.showInvoiceDetailModal.set(true);
  }

  /**
   * STUB de `Invoice` para alimentar `vendix-invoice-detail` y
   * `fiscalStatusCells()` — las mismas funciones que usa el módulo de
   * facturación, sin reimplementarlas.
   *
   * Sólo se rellenan con datos reales los campos que la proyección de la
   * orden trae (`OrderInvoiceSnapshot`). El resto de los campos requeridos
   * por `Invoice` (montos, ids de organización/tienda, timestamps de
   * auditoría) llevan un valor neutro: nunca se pintan, porque
   * `InvoiceDetailComponent` se autohidrata al abrir (`loadInvoice({id})`) y
   * su `detail()` fusiona la fila completa de `GET :id` sobre este stub antes
   * de que el usuario alcance a ver nada. `invoice_type` es el único campo
   * cuyo tipo real (nueve valores, `OrderInvoiceType`) es más ancho que el
   * `InvoiceType` que declara el módulo de facturación (cinco): de ahí el
   * `as unknown as Invoice` en vez de un objeto literal tipado como `Invoice`
   * directamente.
   */
  readonly invoiceStub = computed<Invoice | null>(() => {
    const invoice = this.orderInvoice();
    // `id` es opcional en `OrderInvoiceSnapshot` porque la consulta de
    // impresión masiva no lo proyecta. Este detalle sí lo recibe, pero sin
    // `id` no hay nada que hidratar ni PDF que pedir, así que se exige en vez
    // de asumirlo.
    if (!invoice?.id) return null;
    return {
      id: invoice.id,
      organization_id: 0,
      store_id: 0,
      invoice_number: invoice.invoice_number,
      invoice_type: invoice.invoice_type,
      status: invoice.status,
      cufe: invoice.cufe ?? undefined,
      subtotal_amount: 0,
      discount_amount: 0,
      tax_amount: 0,
      withholding_amount: 0,
      total_amount: 0,
      transmission_status: invoice.transmission_status,
      dian_status: invoice.dian_status,
      send_status: invoice.send_status,
      issue_date: invoice.issue_date,
      created_at: invoice.issue_date,
      updated_at: invoice.issue_date,
    } as unknown as Invoice;
  });

  /**
   * Chips de estado fiscal de la tarjeta — misma función pura que pinta el
   * modal (`fiscalStatusCells`, `invoice-fiscal-status.util.ts`), nunca una
   * segunda lectura del estado. Sin request propio: `invoiceStub()` ya trae
   * las columnas que esta función necesita desde la proyección de la orden.
   */
  readonly invoiceFiscalCells = computed<FiscalStatusCell[]>(() => {
    const invoice = this.invoiceStub();
    return invoice ? fiscalStatusCells(invoice) : [];
  });

  /** Tono → clases del badge. Mismo mapa que el modal; se expone así porque
   *  la plantilla no puede invocar una función importada suelta. */
  readonly toneClasses = toneClasses;

  /**
   * Chip del `status` del documento, aparte de los tres del ciclo fiscal.
   *
   * `fiscalStatusCells()` no lo cubre: sin él, una factura CANCELADA se
   * presentaba con «Transmisión: Borrador · DIAN: Sin transmitir» —cierto y
   * engañoso, porque el operador no veía en ningún lado que ya no sirve.
   */
  readonly invoiceStatusChip = computed<FiscalStatusCell | null>(() => {
    const invoice = this.orderInvoice();
    if (!invoice?.status) return null;
    return {
      label: 'Documento',
      text: invoiceStatusLabel(invoice.status),
      tone: invoiceStatusTone(invoice.status),
      hint: null,
    };
  });

  // ── Tarjetas compactas de factura (app-invoice-status-card) ──────────

  /** Cuentas de la división tal como las reportó el panel (`loaded`). */
  readonly splitAccounts = signal<SplitFinancialAccount[]>([]);

  /** ¿Puede ofrecerse emitir? Mismo criterio que `canEmitInvoice`, sin
   *  la parte de «orden sin división ni factura vigente». */
  private readonly emitGate = computed(() =>
    isInvoiceEmitGateOpen({
      emissionLive: this.electronicEmissionLive(),
      canWriteInvoices: this.canWriteInvoices(),
      fiscalAlertCode: this.order()?.fiscal_alert_code,
    }),
  );

  /**
   * permisos-roles F2: emitir una factura desde el detalle pide
   * `invoicing:write`. Leer el estado de emisión solo pide `invoicing:read`
   * (el cajero lo tiene desde F1), así que sin esta condición el botón
   * aparecía y el clic respondía 403.
   */
  readonly canWriteInvoices = computed(() =>
    this.hasNamedPermission('invoicing:write'),
  );

  private cardEmitMode(
    key: string,
    invoiceId: number | null,
    status: string | null,
    dianStatus: string | null,
  ): InvoiceCardEmitMode {
    if (!this.emitGate()) return 'none';
    if (this.emitErrors()[key] || dianStatus === 'error') return 'retry';
    if (!invoiceId || status === 'draft') return 'emit';
    return 'none';
  }

  readonly invoiceCards = computed<InvoiceCardView[]>(() => {
    const order = this.order();
    if (!order) return [];
    const customer = this.customerDisplayName();

    // ── Orden dividida: una tarjeta por cuenta ──
    if (order.active_financial_split_id) {
      const byAccount = new Map(
        this.accountInvoices().map((i) => [i.financial_account_id, i]),
      );
      const accounts = this.splitAccounts().filter(
        (a) => a.role === 'payable' && a.id != null,
      );
      const fromAccounts: InvoiceCardView[] = accounts.map(
        (acc): InvoiceCardView => {
          const accountId = acc.id as number;
          const key = `acc-${accountId}`;
          const known = byAccount.get(accountId);
          const embedded = acc.invoice;
          const inv: OrderAccountInvoice | null = known
            ? known
            : embedded
              ? {
                  id: embedded.id,
                  invoice_number: embedded.invoice_number,
                  status: embedded.status,
                  dian_status: embedded.dian_status,
                  grand_total: String(embedded.grand_total),
                  financial_account_id: accountId,
                  account_label: acc.label,
                  customer_name:
                    acc.customer_name ?? acc.customer_alias ?? null,
                }
              : null;
          const paid = acc.payment_state === 'paid';
          return {
            emitKey: key,
            accountId,
            accountInvoice: inv,
            notes: [],
            canCreditNote: inv?.dian_status === 'accepted',
            emitMode: inv
              ? this.cardEmitMode(key, inv.id, inv.status, inv.dian_status)
              : paid
                ? this.cardEmitMode(key, null, null, null)
                : 'none',
            data: {
              key,
              invoiceId: inv?.id ?? null,
              invoiceNumber: inv?.invoice_number ?? null,
              status: inv?.status ?? null,
              dianStatus: inv?.dian_status ?? null,
              total: inv
                ? Number(inv.grand_total) || 0
                : Number(acc.grand_total) || 0,
              customerName:
                inv?.customer_name ??
                acc.customer_name ??
                acc.customer_alias ??
                null,
              date: null,
              accountLabel: acc.label || inv?.account_label || null,
            },
          };
        },
      );
      if (fromAccounts.length > 0) return fromAccounts;
      // El panel aún no reportó cuentas: se pintan al menos las facturadas.
      return this.accountInvoices().map((inv): InvoiceCardView => {
        const key = `acc-${inv.financial_account_id}`;
        return {
          emitKey: key,
          accountId: inv.financial_account_id,
          accountInvoice: inv,
          notes: [],
          canCreditNote: inv.dian_status === 'accepted',
          emitMode: this.cardEmitMode(key, inv.id, inv.status, inv.dian_status),
          data: {
            key,
            invoiceId: inv.id,
            invoiceNumber: inv.invoice_number,
            status: inv.status,
            dianStatus: inv.dian_status,
            total: Number(inv.grand_total) || 0,
            customerName: inv.customer_name,
            date: null,
            accountLabel: inv.account_label,
          },
        };
      });
    }

    // ── Orden simple: una tarjeta ──
    const cards: InvoiceCardView[] = [];
    const invoice = this.orderInvoice();
    if (invoice) {
      cards.push({
        emitKey: 'order',
        accountId: null,
        accountInvoice: null,
        notes: this.invoiceNotes(),
        canCreditNote: invoice.dian_status === 'accepted',
        emitMode: this.cardEmitMode(
          'order',
          invoice.id ?? null,
          invoice.status ?? null,
          invoice.dian_status ?? null,
        ),
        data: {
          key: 'order',
          invoiceId: invoice.id ?? null,
          invoiceNumber: invoice.invoice_number,
          status: invoice.status ?? null,
          dianStatus: invoice.dian_status ?? null,
          total: Number(order.grand_total) || 0,
          customerName: customer,
          date: invoice.issue_date ?? null,
          accountLabel: null,
        },
      });
    }
    if (this.canEmitInvoice() && (!invoice || this.reinvoiceable())) {
      cards.push({
        emitKey: 'order-new',
        accountId: null,
        accountInvoice: null,
        notes: [],
        canCreditNote: false,
        emitMode: this.emitErrors()['order'] ? 'retry' : 'emit',
        data: {
          key: 'order-new',
          invoiceId: null,
          invoiceNumber: null,
          status: null,
          dianStatus: null,
          total: Number(order.grand_total) || 0,
          customerName: customer,
          date: null,
          accountLabel: null,
        },
      });
    }
    return cards;
  });

  /** Resumen de la división: «2/2 cuentas facturadas · $138.500». */
  readonly invoiceSplitSummary = computed(() => {
    if (!this.order()?.active_financial_split_id) return null;
    const cards = this.invoiceCards();
    if (cards.length === 0) return null;
    const invoiced = cards.filter((c) => c.data.invoiceId != null);
    return {
      invoiced: invoiced.length,
      total: cards.length,
      amount: invoiced.reduce((sum, c) => sum + c.data.total, 0),
    };
  });

  /** El «Facturar» de la orden simple vuelve a mostrar el estado en vuelo
   *  bajo la clave 'order' aunque la tarjeta sea la de «order-new». */
  cardEmitting(card: InvoiceCardView): boolean {
    return this.emittingKeys().has(
      card.emitKey === 'order-new' ? 'order' : card.emitKey,
    );
  }

  cardError(card: InvoiceCardView): string | null {
    return (
      this.emitErrors()[
        card.emitKey === 'order-new' ? 'order' : card.emitKey
      ] ?? null
    );
  }

  openCardDetail(card: InvoiceCardView): void {
    if (card.accountInvoice) this.openAccountInvoice(card.accountInvoice);
    else this.openInvoiceDetail();
  }

  downloadCardPdf(card: InvoiceCardView): void {
    if (card.data.invoiceId) this.downloadPdfById(card.data.invoiceId);
  }

  printCard(card: InvoiceCardView): void {
    if (card.data.invoiceId) {
      this.printInvoiceById(card.data.invoiceId, card.data.invoiceNumber);
    }
  }

  /** Visibilidad del modal completo de detalle de factura reutilizado del
   *  módulo de facturación. */
  showInvoiceDetailModal = signal(false);

  /**
   * ¿El modal mutó la factura mientras estuvo abierto?
   *
   * La escribe la suscripción de más abajo, que escucha las MISMAS trece
   * acciones de éxito que `InvoicingEffects.mutationSuccess$` considera
   * mutación. Existe para que cerrar el modal después de sólo MIRAR la factura
   * no cueste una recarga de la orden (`loadData()` son tres peticiones:
   * detalle, timeline y reembolsos). Abrir y cerrar es el gesto más frecuente
   * de un acceso rápido; pagar tres peticiones por cada ojeada es justo lo que
   * un acceso rápido no debería costar.
   */
  private readonly invoiceMutatedInModal = signal(false);

  openInvoiceDetail(): void {
    if (this.invoiceStub()) {
      this.invoiceMutatedInModal.set(false);
      this.showInvoiceDetailModal.set(true);
    }
  }

  /**
   * Al cerrar el modal se recarga la orden SÓLO si por dentro hubo mutación
   * (validar, enviar, anular, nota crédito/débito…): entonces el estado con el
   * que se pintó la tarjeta —y el pie del tiquete, que depende de
   * `dian_status`— quedó rancio. Sin mutación no hay nada que recargar.
   */
  onInvoiceDetailModalChange(open: boolean): void {
    this.showInvoiceDetailModal.set(open);
    if (!open) {
      this.noteDetailStub.set(null);
    }
    if (!open && this.invoiceMutatedInModal()) {
      this.invoiceMutatedInModal.set(false);
      this.loadData();
    }
  }

  /**
   * NC/ND de la factura de la orden (B.2, `GET :id/notes`). Vacío cuando no
   * hay factura, sin permiso de lectura o con error: la sección no existe en
   * vez de romperse — igual que `loadRefunds` ante el fallo.
   */
  readonly invoiceNotes = signal<RelatedNote[]>([]);

  loadInvoiceNotes(): void {
    const invoiceId = this.order()?.invoices?.[0]?.id;
    if (!invoiceId) {
      this.invoiceNotes.set([]);
      return;
    }
    this.invoicingService
      .listNotes(invoiceId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.invoiceNotes.set(
            (Array.isArray(response?.data) ? response.data : []).map((n) => ({
              ...n,
              subtotal_amount: Number(n.subtotal_amount),
              discount_amount: Number(n.discount_amount),
              tax_amount: Number(n.tax_amount),
              total_amount: Number(n.total_amount),
            })),
          );
        },
        error: () => this.invoiceNotes.set([]),
      });
  }

  /** Stub mínimo para abrir el MISMO modal de detalle sobre una nota. */
  private readonly noteDetailStub = signal<Invoice | null>(null);

  readonly detailInvoice = computed<Invoice | null>(
    () => this.noteDetailStub() ?? this.invoiceStub(),
  );

  openNoteDetail(note: RelatedNote): void {
    this.noteDetailStub.set({
      id: note.id,
      organization_id: 0,
      store_id: 0,
      invoice_number: note.invoice_number ?? '',
      invoice_type: note.invoice_type,
      status: note.status,
      subtotal_amount: note.subtotal_amount,
      discount_amount: note.discount_amount,
      tax_amount: note.tax_amount,
      withholding_amount: 0,
      total_amount: note.total_amount,
      send_status: '',
      issue_date: note.issue_date,
      created_at: note.created_at,
      updated_at: note.created_at,
    } as unknown as Invoice);
    this.invoiceMutatedInModal.set(false);
    this.showInvoiceDetailModal.set(true);
  }

  noteKindLabel(note: RelatedNote): string {
    return note.invoice_type === 'credit_note' ? 'Nota crédito' : 'Nota débito';
  }

  noteStatusCell(note: RelatedNote): FiscalStatusCell {
    return {
      label: 'Documento',
      text: invoiceStatusLabel(note.status),
      tone: invoiceStatusTone(note.status),
      hint: null,
    };
  }

  noteDate(note: RelatedNote): string {
    const parsed = new Date(note.issue_date);
    return Number.isNaN(parsed.getTime())
      ? note.issue_date
      : parsed.toLocaleDateString('es-CO', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        });
  }

  /**
   * Sugerencia de NC post-reembolso (B.3, 1 clic, nunca automática).
   *
   * Candidatos: reembolsos `completed` con monto > 0, con factura ACEPTADA y
   * sin NC viva que ya los cubra. Solo puede haber un flujo activo a la vez;
   * el resto de cards sigue ofreciendo "Emitir nota crédito".
   */
  readonly refundNoteState = signal<RefundNoteState | null>(null);
  readonly refundSourceChoices = signal<Record<number, number | null>>({});
  readonly refundShippingChoice = signal<number | null>(null);

  /** Fuente única en backend (`pending_nc_refund_ids`); ver util. */
  readonly refundNoteCandidateIds = computed<Set<number>>(() =>
    refundNoteCandidateIds(
      this.orderRefunds(),
      this.refundCoverage()?.pending_nc_refund_ids,
      !!this.acceptedInvoice(),
    ),
  );

  /** 1 clic: crea la NC con el detalle del reembolso y pregunta si emitirla. */
  startRefundNote(refund: RefundRecord): void {
    if (this.refundNoteState()) return;
    const invoiceId = this.acceptedInvoice()?.id;
    if (!invoiceId) return;
    this.refundSourceChoices.set({});
    this.refundShippingChoice.set(null);
    this.refundNoteState.set({
      refundId: refund.id,
      invoiceId,
      stage: 'creating',
      error: null,
    });
    this.store.dispatch(
      InvoicingActions.createCreditNote({
        dto: this.buildRefundNoteDto(refund, invoiceId),
      }),
    );
  }

  /** La NC nació: mostrar "¿Emitirla ahora?" en vez de cerrar en silencio. */
  onRefundNoteCreated(invoice: Invoice): void {
    const state = this.refundNoteState();
    const nextState = refundNoteCreatedState(state, invoice);
    if (nextState === state) return;
    // El modal de detalle pudo crear su propia nota a la vez: la suya la
    // atiende su panel (B.1); esta card solo reclama el éxito que pidió.
    if (this.showInvoiceDetailModal()) {
      this.refundNoteState.set(null);
      this.loadInvoiceNotes();
      this.loadRefundCoverage();
      return;
    }
    this.refundNoteState.set(nextState);
    // La NC ligada ya cubre el reembolso: refresca el «pendiente de NC».
    this.loadRefundCoverage();
  }

  onRefundNoteCreateFailed(failure: { error: string; errorCode?: string | null; details?: unknown }): void {
    const state = this.refundNoteState();
    const nextState = refundNoteCreateFailureState(state, failure);
    if (nextState === state) return;
    if (nextState?.stage === 'mapping') {
      this.refundSourceChoices.set({});
      this.refundShippingChoice.set(null);
    }
    this.refundNoteState.set(nextState);
  }

  refundMappingOptions(candidates: RefundItemSourceCandidate['source_candidates']): SelectorOption[] {
    return candidates.map((candidate) => ({
      value: candidate.source_invoice_item_id,
      label: `Línea #${candidate.source_invoice_item_id} · ${candidate.description}`,
    }));
  }

  setRefundSourceChoice(refundItemId: number, value: string | number | null): void {
    const selected = Number(value);
    this.refundSourceChoices.update((choices) => ({ ...choices, [refundItemId]: Number.isSafeInteger(selected) && selected > 0 ? selected : null }));
  }

  setRefundShippingChoice(value: string | number | null): void {
    const selected = Number(value);
    this.refundShippingChoice.set(Number.isSafeInteger(selected) && selected > 0 ? selected : null);
  }

  refundMappingReady(): boolean {
    const state = this.refundNoteState();
    return !!state?.mapping && buildRefundNoteSourceMapping(
      state.mapping, this.refundSourceChoices(), this.refundShippingChoice(),
    ) !== null;
  }

  retryRefundNoteWithSources(): void {
    const state = this.refundNoteState();
    if (!state || state.stage !== 'mapping' || !state.mapping) return;
    const refund = this.orderRefunds().find((candidate) => candidate.id === state.refundId);
    if (!refund || this.acceptedInvoice()?.id !== state.invoiceId) return;
    const dto = buildRefundNoteRetryDto(
      state, this.refundSourceChoices(), this.refundShippingChoice(),
      this.buildRefundNoteDto(refund, state.invoiceId),
    );
    if (!dto) return;
    this.refundNoteState.set({ ...state, stage: 'creating', error: null });
    this.store.dispatch(InvoicingActions.createCreditNote({
      dto,
    }));
  }

  /** Emitirla de una vía `POST :id/issue`; "Después" la deja en borrador. */
  issueRefundNote(): void {
    const state = this.refundNoteState();
    if (!state?.noteId || state.stage !== 'ask') return;
    this.refundNoteState.set({ ...state, stage: 'issuing', error: null });
    this.store.dispatch(InvoicingActions.issueNote({ id: state.noteId }));
  }

  dismissRefundNote(): void {
    this.refundNoteState.set(null);
    this.refundSourceChoices.set({});
    this.refundShippingChoice.set(null);
  }

  /** Reintenta crear la nota cuando la creación falló (sin nota en borrador). */
  retryRefundNote(refund: RefundRecord): void {
    this.dismissRefundNote();
    this.startRefundNote(refund);
  }

  onRefundNoteIssued(invoice: Invoice): void {
    const state = this.refundNoteState();
    if (!matchesRefundNoteIssueResult(state, invoice.id)) return;
    // Mismo cruce que en onRefundNoteCreated: con el modal abierto, el éxito
    // puede ser suyo; la card suelta el flujo y refresca en vez de afirmar.
    this.refundNoteState.set(null);
    this.loadInvoiceNotes();
    this.loadRefunds();
    this.loadRefundCoverage();
  }

  onRefundNoteIssueFailed(error: string): void {
    const state = this.refundNoteState();
    const nextState = refundNoteIssueFailureState(state, error);
    if (nextState !== state) this.refundNoteState.set(nextState);
  }

  /**
   * La NC de 1 clic NO arma líneas (paso A2): envía `{related_invoice_id,
   * refund_id, reason, note_concept_code}` y el backend deriva las líneas del
   * reembolso (`resolveRefundLink`, productos + envío). Enviar `items`
   * explícitos junto a `refund_id` lo rechaza el backend con 422.
   */
  private buildRefundNoteDto(
    refund: RefundRecord,
    invoiceId: number,
  ): CreateCreditNoteDto {
    const reason =
      `Reembolso #${refund.id} de la orden #${this.orderId}` +
      (refund.reason ? ` — ${refund.reason}` : '');
    return {
      related_invoice_id: invoiceId,
      refund_id: refund.id,
      reason: reason.slice(0, 500),
      note_concept_code: this.refundCoversWholeOrder(refund) ? '2' : '1',
    };
  }

  /** ¿Este reembolso devuelve todas las unidades de todas las líneas? */
  private refundCoversWholeOrder(refund: RefundRecord): boolean {
    const orderItems = this.order()?.order_items ?? [];
    if (!orderItems.length) return false;
    return orderItems.every((oi) => {
      const qty = Number(
        (refund.refund_items ?? []).find((ri) => ri.order_item_id === oi.id)
          ?.quantity ?? 0,
      );
      return qty >= Number(oi.quantity);
    });
  }

  /** Id de la factura cuyo PDF se está pidiendo (una sola a la vez). */
  readonly pdfBusyId = signal<number | null>(null);
  readonly invoicePdfLoading = computed(() => this.pdfBusyId() !== null);

  /** PDF de la factura de la orden (atajo histórico de la tarjeta). */
  downloadInvoicePdf(): void {
    // `invoiceStub()` y no `orderInvoice()`: es el que ya exigió el `id`.
    const invoice = this.invoiceStub();
    if (invoice) this.downloadPdfById(invoice.id);
  }

  /**
   * Descarga directa del PDF desde la tarjeta, sin pasar por el modal. Mismo
   * endpoint que `InvoiceDetailComponent.downloadPdf()` (`GET :id/pdf`, URL
   * FIRMADA): `invoices.pdf_url` guarda la llave S3, no una URL abrible.
   */
  downloadPdfById(invoiceId: number): void {
    if (this.pdfBusyId() !== null) return;
    this.pdfBusyId.set(invoiceId);
    this.invoicingService
      .getInvoicePdfUrl(invoiceId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.pdfBusyId.set(null);
          const url = response?.data?.url;
          if (!url) {
            this.toastService.error('El servidor no devolvió la URL del PDF');
            return;
          }
          const opened = window.open(url, '_blank', 'noopener');
          if (!opened) {
            this.toastService.warning(
              'El navegador bloqueó la ventana del documento. Permite las ventanas emergentes para este sitio.',
            );
          }
        },
        error: (err: unknown) => {
          this.pdfBusyId.set(null);
          this.toastService.error(parseApiError(err).userMessage);
        },
      });
  }

  /** Id de la factura que se está imprimiendo (una sola a la vez). */
  readonly printBusyId = signal<number | null>(null);
  readonly invoicePrinting = computed(() => this.printBusyId() !== null);

  printInvoiceDocument(): void {
    const invoice = this.invoiceStub();
    if (invoice) this.printInvoiceById(invoice.id, invoice.invoice_number);
  }

  /**
   * Imprime la factura por el Print Gateway. Mismo criterio que
   * `InvoiceDetailComponent.printInvoice()`: sin plantilla propia ni fallback
   * local — el servidor resuelve el snapshot fiscal congelado del documento.
   */
  printInvoiceById(invoiceId: number, title: string | null): void {
    if (this.printBusyId() !== null) return;
    this.printBusyId.set(invoiceId);
    void this.documentPrintService
      .printViaGateway({
        formatType: 'fiscal_electronic_invoice',
        documentId: invoiceId,
        title: title ?? '',
      })
      .then((result) => {
        this.printBusyId.set(null);
        if (!result) {
          this.toastService.error(
            `No se pudo imprimir: revisa el formato «Factura Electrónica (DIAN)» en ${PRINT_FORMATS_MENU_PATH}.`,
          );
        }
      })
      .catch((err: unknown) => {
        this.printBusyId.set(null);
        this.toastService.error(parseApiError(err).userMessage);
      });
  }

  /** Claves de tarjeta con una emisión en vuelo (anti doble clic). */
  readonly emittingKeys = signal<ReadonlySet<string>>(new Set<string>());
  /** Último error de emisión por tarjeta: activa «Reintentar». */
  readonly emitErrors = signal<Readonly<Record<string, string>>>({});
  readonly isEmittingInvoice = computed(() => this.emittingKeys().has('order'));

  private setEmitting(key: string, on: boolean): void {
    this.emittingKeys.update((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  private setEmitError(key: string, message: string | null): void {
    this.emitErrors.update((current) => {
      const next = { ...current };
      if (message) next[key] = message;
      else delete next[key];
      return next;
    });
  }

  /**
   * B5 — La guarda de facturación rechazó por copia incoherente del impuesto
   * del envío (`INVOICING_CALC_006` + `details.detail = 'shipping_tax:*'`).
   * Mientras esté en `true`, el operador ve la acción «Reparar impuesto del
   * envío» (toast con acción al momento del rechazo; `repairShippingTax`
   * queda público para bindear un botón persistente en la tarjeta de
   * factura). Se apaga al reparar con éxito o al emitir la factura.
   */
  readonly shippingTaxRepairNeeded = signal(false);
  /** Modal «Facturar a crédito» y el saldo que el backend reportó sin cobrar. */
  readonly showCreditModal = signal(false);
  readonly creditBalance = signal(0);
  /** El modal de crédito se abrió sin deudor identificable: pide asignar cliente. */
  readonly creditCustomerRequired = signal(false);
  /**
   * El backend confirmó un titular completo en el 409 de saldo
   * (`holder_identified`): la salida de contado factura a su nombre.
   */
  readonly creditHolderIdentified = signal(false);
  /** «Datos del cliente incompletos»: hallazgo del 409 y modal para completarlos. */
  readonly holderIssue = signal<HolderIssue | null>(null);
  readonly showHolderModal = signal(false);
  /** Card key of the emission that hit the holder 409 (the retry reuses it). */
  private holderEmitKey = 'order';
  /** Credit requested when the holder 409 came back: the retry after saving keeps it. */
  private holderEmitCredit: CreditInvoiceSubmit | undefined;
  /** The user explicitly accepted Consumidor final: threaded into the credit retry too. */
  private emitAllowFinalConsumer = false;
  readonly isRepairingShippingTax = signal(false);

  /**
   * Emite la factura electrónica de venta de ESTA orden en un clic
   * (`POST store/invoicing/orders/:id/emit`: crea, valida y envía).
   *
   * Es el endpoint de orden. Con división activa se factura por cuenta.
   */
  createInvoiceFromOrder(): void {
    if (this.order()?.active_financial_split_id) {
      this.toastService.info(
        'Crea la factura desde cada cuenta independiente.',
      );
      return;
    }
    if (!this.orderId || this.hasSalesInvoice()) return;
    this.emitAllowFinalConsumer = false;
    this.runEmit('order', null);
  }

  /** Acción «Facturar» / «Reintentar» de una tarjeta de factura. */
  emitFromCard(card: InvoiceCardView): void {
    if (card.accountId == null && this.hasSalesInvoice()) return;
    this.emitAllowFinalConsumer = false;
    this.runEmit(
      card.emitKey === 'order-new' ? 'order' : card.emitKey,
      card.accountId,
    );
  }

  /**
   * Un solo camino para orden completa y cuenta de la división. El estado en
   * vuelo vive por clave de tarjeta: dos clics seguidos no disparan dos
   * emisiones y el botón conserva su tamaño (el spinner es el ícono).
   */
  private runEmit(
    key: string,
    accountId: number | null,
    credit?: CreditInvoiceSubmit,
    allowFinalConsumer = false,
  ): void {
    if (this.emittingKeys().has(key)) return;
    const orderId = Number(this.orderId);
    if (accountId == null && !orderId) return;
    const request$ =
      accountId != null
        ? this.invoicingService.emitFinancialAccount(accountId)
        : this.invoicingService.emitOrder(
            orderId,
            credit || allowFinalConsumer
              ? {
                  ...(credit ? { credit } : {}),
                  ...(allowFinalConsumer ? { allow_final_consumer: true } : {}),
                }
              : undefined,
          );
    this.setEmitting(key, true);
    this.setEmitError(key, null);
    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        this.setEmitting(key, false);
        this.showCreditModal.set(false);
        // `success: false` con HTTP 2xx es un caso real de este backend
        // (`responseService.error()` RETORNA el sobre): llega por `next`.
        if (!response?.success || !response.data) {
          const message =
            parseApiError(response).userMessage ||
            'No se pudo emitir la factura de venta';
          this.setEmitError(key, message);
          this.toastService.error(message);
          return;
        }
        const result = response.data;
        if (result.state === 'issued') {
          this.toastService.success(
            result.invoice_number
              ? `Factura ${result.invoice_number} emitida`
              : 'Factura de venta emitida',
          );
          if (accountId == null) this.shippingTaxRepairNeeded.set(false);
        } else if (result.state === 'pending') {
          this.toastService.info(
            result.message || 'La factura quedó en proceso ante la DIAN.',
          );
        } else {
          const message = result.message || 'No se pudo emitir la factura';
          this.setEmitError(key, message);
          this.toastService.error(message);
        }
        // Issued / pending / failed pueden haber creado o movido el documento.
        this.loadData();
      },
      error: (err: unknown) => {
        this.setEmitting(key, false);
        // NO `err.message`: en un `HttpErrorResponse` es la cadena sintética
        // de Angular, nunca el mensaje del backend.
        const parsed = parseApiError(err);
        this.showCreditModal.set(false);
        // The holder check runs BEFORE the unpaid/credit check on the backend.
        if (
          accountId == null &&
          this.handleHolderIncomplete(key, parsed, allowFinalConsumer)
        ) {
          this.holderEmitCredit = credit;
          return;
        }
        if (accountId == null && this.handleUnpaidEmitRejection(key, parsed)) {
          return;
        }
        if (accountId == null) {
          // B5 — La guarda rechazó por copia incoherente del impuesto del
          // envío: ofrecer la reparación. Solo este rechazo la muestra.
          const guardDetail: unknown = parsed.details?.detail;
          const shippingTaxRejected =
            parsed.errorCode === 'INVOICING_CALC_006' &&
            typeof guardDetail === 'string' &&
            guardDetail.startsWith('shipping_tax:');
          this.shippingTaxRepairNeeded.set(shippingTaxRejected);
          if (shippingTaxRejected) {
            this.setEmitError(key, parsed.userMessage);
            this.toastService.show({
              description: parsed.userMessage,
              variant: 'error',
              duration: 8000,
              action: {
                label: 'Reparar impuesto del envío',
                onClick: () => this.repairShippingTax('complete_rate'),
              },
            });
            return;
          }
        }
        const invoiceNumber = parsed.details?.invoice_number;
        const message = invoiceNumber
          ? `Esta orden ya tiene la factura ${invoiceNumber}. Anúlala antes de emitir otra.`
          : parsed.userMessage;
        this.setEmitError(key, message);
        this.toastService.error(message);
      },
    });
  }

  /**
   * `INVOICING_HOLDER_INCOMPLETE_001`: el cliente de la orden no alcanza para una
   * factura nominativa. Nunca cae a Consumidor final en silencio: abre el modal
   * para completar los datos (o aceptar Consumidor final de forma explícita).
   * Si el rechazo llega DESPUÉS de pedir Consumidor final (venta a crédito o
   * saldo sin cobrar), el motivo se avisa siempre (toast + tarjeta) antes de
   * reabrir el modal: el clic nunca queda mudo.
   * Devuelve `true` cuando atendió el rechazo.
   */
  private handleHolderIncomplete(
    key: string,
    parsed: ReturnType<typeof parseApiError>,
    afterFinalConsumer = false,
  ): boolean {
    if (parsed.errorCode !== 'INVOICING_HOLDER_INCOMPLETE_001') return false;
    const issue = holderIssueFromDetails(parsed.details);
    if (!issue || afterFinalConsumer) {
      const message = issue?.message || parsed.userMessage;
      this.setEmitError(key, message);
      this.toastService.show({
        description: message,
        variant: 'error',
        duration: 8000,
      });
      if (!issue) return true;
    }
    this.holderEmitKey = key;
    this.holderIssue.set(issue);
    this.showHolderModal.set(true);
    return true;
  }

  /** The customer was completed and saved: retry the emission automatically. */
  onHolderCompleted(): void {
    this.showHolderModal.set(false);
    this.runEmit(
      this.holderEmitKey,
      null,
      this.holderEmitCredit,
      this.emitAllowFinalConsumer,
    );
  }

  /**
   * Comprador sin cliente identificado (invitado, o el cliente Consumidor final
   * a crédito): «Asignar cliente» abre el flujo existente «Cambiar cliente».
   */
  async onAssignCustomerForInvoice(): Promise<void> {
    this.showCreditModal.set(false);
    this.showHolderModal.set(false);
    await this.openChangeCustomer();
  }

  /**
   * Explicit «Emitir como Consumidor final»: retry with the override. An unpaid
   * order asks first; «Volver» keeps the holder modal open.
   */
  async onHolderUseFinalConsumer(): Promise<void> {
    if (!(await this.confirmFinalConsumerCash(false))) return;
    this.showHolderModal.set(false);
    this.emitAsFinalConsumerCash(this.holderEmitKey);
  }

  /**
   * `INVOICING_ORDER_UNPAID_001`: la orden tiene saldo sin cobrar. Si el backend
   * dice que admite crédito (`details.credit_eligible`) abre el modal «Facturar
   * a crédito» y NO es un error; si no, avisa el bloqueo (`credit_blocker`).
   * Devuelve `true` cuando atendió el rechazo.
   */
  private handleUnpaidEmitRejection(
    key: string,
    parsed: ReturnType<typeof parseApiError>,
  ): boolean {
    if (parsed.errorCode !== 'INVOICING_ORDER_UNPAID_001') return false;
    const details: Record<string, unknown> =
      parsed.details && typeof parsed.details === 'object'
        ? (parsed.details as Record<string, unknown>)
        : {};
    const blocker = details['credit_blocker'];
    const holderIdentified = details['holder_identified'] === true;
    this.creditHolderIdentified.set(holderIdentified);
    // Sin deudor identificable, el modal de crédito igual se abre: ahí se
    // asigna el cliente o se emite como Consumidor final de contado.
    if (details['credit_eligible'] === true || blocker === 'customer_required') {
      const remaining = Number(details['remaining_balance']);
      this.creditBalance.set(Number.isFinite(remaining) ? remaining : 0);
      this.creditCustomerRequired.set(blocker === 'customer_required');
      this.showCreditModal.set(true);
      return true;
    }
    const message =
      blocker === 'partial_payment'
        ? holderIdentified
          ? 'La orden tiene abonos: no puede facturarse a crédito. Registra el saldo o emítela de contado.'
          : 'La orden tiene abonos: no puede facturarse a crédito. Registra el saldo o emítela como Consumidor final de contado.'
        : parsed.userMessage;
    this.setEmitError(key, message);
    // Sin crédito posible, la salida sin fricción es Consumidor final de
    // contado («Acuerdo mutuo»): se ofrece en el mismo aviso.
    if (blocker === 'partial_payment') {
      this.toastService.show({
        description: message,
        variant: 'error',
        duration: 10000,
        action: {
          label: holderIdentified ? 'Emitir de contado' : 'Emitir como Consumidor final (contado)',
          onClick: () => {
            void this.confirmFinalConsumerCash(true, holderIdentified).then((ok) => {
              if (ok) this.emitAsFinalConsumerCash(key);
            });
          },
        },
      });
      return true;
    }
    this.toastService.error(message);
    return true;
  }

  /**
   * «Facturar a crédito» → el cajero prefirió Consumidor final de contado. La
   * orden está sin pagar (de ahí el modal): confirma antes; «Volver» deja el
   * modal de crédito abierto.
   */
  async onCreditUseFinalConsumer(): Promise<void> {
    if (!(await this.confirmFinalConsumerCash(true, this.creditHolderIdentified()))) return;
    this.showCreditModal.set(false);
    this.emitAsFinalConsumerCash('order');
  }

  /**
   * Orden sin pagar → Consumidor final: avisa que se recomienda crédito y que
   * la factura sale de contado como ya pagada. `knownUnpaid`: el backend ya
   * rechazó por saldo (`INVOICING_ORDER_UNPAID_001`); si no, decide el saldo
   * local. Una orden pagada no pregunta. `nominative`: el backend confirmó un
   * titular completo y la factura sale a su nombre, no a Consumidor final.
   */
  private async confirmFinalConsumerCash(
    knownUnpaid: boolean,
    nominative = false,
  ): Promise<boolean> {
    if (!knownUnpaid && !this.hasUnpaidBalance()) return true;
    const holderName = nominative ? this.customerDisplayName() || 'el cliente de la orden' : null;
    return this.dialogService.confirm(unpaidFinalConsumerConfirm(1, holderName), { size: 'md' });
  }

  /**
   * Orden sin cobrar emitida a Consumidor final: el backend la declara de
   * contado con medio de pago «Acuerdo mutuo» (ZZZ) sin exigir el pago.
   */
  private emitAsFinalConsumerCash(key: string): void {
    this.emitAllowFinalConsumer = true;
    this.runEmit(key, null, undefined, true);
  }

  /** Confirmación del modal «Facturar a crédito»: reenvía la emisión con `credit`. */
  onCreditInvoiceConfirmed(credit: CreditInvoiceSubmit): void {
    this.runEmit('order', null, credit, this.emitAllowFinalConsumer);
  }

  /**
   * B5 — Repara la copia del impuesto del envío de esta orden
   * (`POST /store/orders/:id/shipping-tax/repair`).
   *
   * Pide el motivo (auditoría) con un prompt global y repara: por defecto
   * `complete_rate` (completa desde la tarifa conservando el monto); `clear`
   * vacía la copia y el backend la niega con 409 si el impuesto ya está
   * contabilizado. Al terminar con éxito recarga el detalle para que el
   * operador facture de nuevo.
   */
  repairShippingTax(action: RepairShippingTaxAction = 'complete_rate'): void {
    const orderId = this.orderId;
    if (!orderId || this.isRepairingShippingTax()) return;
    void this.dialogService
      .prompt({
        title: 'Reparar impuesto del envío',
        message:
          action === 'clear'
            ? 'Vacía la copia del impuesto del envío de esta orden. Falla si el impuesto ya está contabilizado. Escribe el motivo:'
            : 'Completa la copia del impuesto del envío desde su tarifa, conservando el monto cobrado. Escribe el motivo:',
        placeholder: 'Motivo de la reparación',
        confirmText: 'Reparar',
      })
      .then((reason) => {
        const trimmed = (reason ?? '').trim();
        if (trimmed.length < 3 || trimmed.length > 500) return;
        this.isRepairingShippingTax.set(true);
        this.ordersService
          .repairShippingTax(Number(orderId), action, trimmed)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.isRepairingShippingTax.set(false);
              this.shippingTaxRepairNeeded.set(false);
              this.toastService.success(
                'Impuesto del envío reparado. Ya puedes facturar de nuevo.',
              );
              this.loadData();
            },
            error: (err: unknown) => {
              this.isRepairingShippingTax.set(false);
              // 409 (ya contabilizado, `clear` rechazado): el aviso fijo
              // sigue visible — `shippingTaxRepairNeeded` no se toca aquí.
              //
              // `repairShippingTax` (store-orders.service) envuelve el
              // error con `buildApiError`: mismo patrón que
              // `flowPayOrder`/`flowCreditPayment` arriba — se lee
              // `err.cause` (el `HttpErrorResponse` crudo) para que
              // `parseApiError` muestre el mensaje del backend tal cual,
              // en vez del `Error` ya envuelto.
              const wrapped = err as { cause?: unknown } | null;
              this.toastService.error(
                parseApiError(wrapped?.cause ?? err).userMessage ||
                  'No se pudo reparar el impuesto del envío',
              );
            },
          });
      });
  }
}
