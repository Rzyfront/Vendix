import { UnsavedWorkService } from '../../../../core/app-update/unsaved-work.service';
import {
  Component,
  signal,
  computed,
  effect,
  HostListener,
  inject,
  DestroyRef,
  viewChild,
  viewChildren,
  afterNextRender,
  untracked,
} from '@angular/core';
import {
  applyCustomerParam,
  CLEAR_CUSTOMER_PARAM_EXTRAS,
  readCustomerParam,
  resolveCustomerParamAction,
} from './utils/pos-customer-param.util';
import { FormsModule } from '@angular/forms';
import type {
  FirePreview,
  FireItemExclusion,
  FireConfirmPayload,
} from '../restaurant-ops/kds/interfaces';
import { KitchenConfirmModalComponent } from '../restaurant-ops/kds/components/kitchen-confirm-modal/kitchen-confirm-modal.component';
import { take, switchMap, catchError, map, tap, finalize } from 'rxjs/operators';
import { of as rxjsOf } from 'rxjs';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { EMPTY, firstValueFrom, Observable, Subject } from 'rxjs';
import {
  VexiPosBridgeService,
  type VexiPosActionResult,
  type VexiPosCartSnapshot,
} from '../../../../core/services/vexi-pos-bridge.service';
import { VexiUiContextService } from '../../../../core/services/vexi-ui-context.service';
import { formatStockWarningSummary } from '../../../../core/utils/stock-shortage.util';
import {
  VexiUiHostRegistry,
  type VexiUiAction,
  type VexiUiActionResult,
  type VexiUiHost,
  type VexiUiScreen,
} from '../../../../core/services/vexi-ui-host.registry';

import { Router, ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';

import {
  ButtonComponent,
  IconComponent,
  ToastService,
  SpinnerComponent,
  CardComponent,
  DialogService,
  ModalComponent,
  UserAvatarComponent,
} from '../../../../shared/components';
import {
  CustomerAddressPickerAddress,
  CustomerAddressPickerComponent,
} from '../../../../shared/components/customer-address-picker/customer-address-picker.component';
import { CustomerLocationsService } from '../../../../shared/services/customer-locations.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import {
  selectStoreSettings,
  selectUserDomainHostname,
} from '../../../../core/store/auth/auth.selectors';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import {
  PosCartService,
  CartState,
  CartItem,
  AddToCartRequest,
} from './services/pos-cart.service';
import {
  AddCustomItemRequest,
  CartSummary,
  deliveryTypeToEntregaChoice,
  fulfillmentModeForLine,
  tableLineOptionIds,
} from './models/cart.model';
import { PosSplitBillModalComponent } from './components/pos-split-bill-modal.component';
import {
  PosChargeStationModalComponent,
  StationChargedEvent,
} from './components/pos-charge-station-modal.component';
import { PosServiceStationIntegrationService } from './services/pos-service-station-integration.service';
import type { SplitResult, SplitSourceItem } from '../restaurant-ops/tables/interfaces';
import { PosCustomItemModalComponent } from './components/pos-custom-item-modal/pos-custom-item-modal.component';
import {
  PRESENTATION_ON_TABLE_MESSAGE,
  isPresentationLine,
  resolveSaleQuantity,
  scannedBarcodeOf,
  weightPayload,
} from './utils/line-units.util';
import {
  PosCustomerService,
  PosCustomer,
} from './services/pos-customer.service';
import { PosPaymentService } from './services/pos-payment.service';
import { SaleTicketAutoPrintService } from './services/sale-ticket-auto-print.service';
import { PosOrderService } from './services/pos-order.service';
import { StoreOrdersService } from '../orders/services/store-orders.service';
import { PosProductSelectionComponent } from './components/pos-product-selection.component';
import { PosBarcodeService } from './services/pos-barcode.service';
import {
  PosProductService,
  Product,
  PosProductVariant,
  BarcodeLookupResult,
} from './services/pos-product.service';
import { PosCustomerModalComponent } from './components/pos-customer-modal.component';
import { PosHolderWarningComponent } from './components/pos-holder-warning.component';
import { PosSaleReplacementNoticeComponent } from './components/pos-sale-replacement-notice.component';
import { ERROR_MESSAGES } from '../../../../core/utils/error-messages';
import {
  PosSaleReplacementService,
  replacedSaleCustomerMessage,
} from './services/pos-sale-replacement.service';
import {
  REPLACE_ORDER_PARAM,
  toCreditSaleReplacement,
} from './utils/credit-sale-replacement.util';
import {
  PosCheckoutShellComponent,
  type EntregaChoice,
} from './components/pos-checkout-shell/pos-checkout-shell.component';
import { PosOrderConfirmationComponent } from './components/pos-order-confirmation.component';
import { resolvePosLayout } from '../../../../core/utils/layout-mode.util';
import { PosDocumentComponent } from './components/pos-document/pos-document.component';
import { PosDocumentSearchComponent } from './components/pos-document-search/pos-document-search.component';
import { PosSellerCodeService } from './services/pos-seller-code.service';
import { PosCartComponent } from './cart/pos-cart.component';
import { PosMobileFooterComponent } from './components/pos-mobile-footer.component';
import { PosCartModalComponent } from './components/pos-cart-modal.component';
import { PosOrderCreateResult } from './models/order.model';
import { StoreSettingsService } from '../settings/general/services/store-settings.service';
import { resolveVariableBarcode } from '../../../../shared/utils/variable-barcode.util';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { DispatchTicketPrintService } from '../dispatch-ticket/services/dispatch-ticket-print.service';
import type { DispatchTicketData } from '../dispatch-ticket/models/dispatch-ticket-data.model';
import {
  cartDispatchLineTexts,
  dispatchTicketLineTexts,
} from '../dispatch-ticket/utils/dispatch-ticket-line.util';
import { PaymentMethodsCatalogService } from '../../../../shared/services/payment-methods-catalog.service';
import { OrderPaymentModalComponent } from '../orders/components/order-payment-modal/order-payment-modal.component';
import type { Order } from '../orders/interfaces/order.interface';
import type { PayOrderDto, PayOrderResponse } from '../orders/interfaces/order.interface';
import {
  PaymentMethodState,
  type StorePaymentMethod,
} from '../settings/payments/interfaces/payment-methods.interface';
import type { PaymentMethod as CanonicalPaymentMethod } from '../../../../shared/models/payment-method.model';
import { EMPTY_CART_MESSAGE } from '../../../../core/utils/error-messages';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import type { PaymentSubmit } from '../../../../shared/components';
import type { BusinessHours } from '../../../../core/models/store-settings.interface';
import { QuotationsService } from '../quotations/services/quotations.service';
import { LayawayApiService } from '../layaway/services/layaway.service';
import { LayawayConfigModalComponent } from './components/layaway-config-modal/layaway-config-modal.component';
import type { LayawayConfigResult } from './components/layaway-config-modal/layaway-config-modal.component';
import { CreateLayawayRequest } from '../layaway/interfaces/layaway.interface';
import { isLayawayAlreadySaved } from '../layaway/utils/layaway-payment.util';
import { randomUuid } from '../../../../shared/utils/random-uuid.util';
import {
  PosCashRegisterService,
  CashRegisterSession,
  cashDifferenceWord,
} from './services/pos-cash-register.service';
import { PosQueueService } from './services/pos-queue.service';
import { PosSessionOpenModalComponent } from './components/pos-session-open-modal.component';
import { PosSessionCloseModalComponent } from './components/pos-session-close-modal.component';
import { PosCashMovementModalComponent } from './components/pos-cash-movement-modal.component';
import {
  PosSessionDetailModalComponent,
  takeCashSessionReturnParam,
} from './components/pos-session-detail-modal.component';
import { PosScheduleModalComponent } from './components/pos-schedule-modal.component';
import { PosHeaderDropdownComponent } from './components/pos-header-dropdown.component';
import { BookingSchedulerModalComponent } from '../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import { PosAISummaryModalComponent } from './components/pos-ai-summary-modal.component';
import {
  PosRestaurantIntegrationService,
  PosFireItemNote,
} from './services/pos-restaurant-integration.service';
import { TaxesService } from '../products/services/taxes.service';
import { TaxCategory } from '../products/interfaces';
// F-003 (C.8) — `item.taxAmount` es el total DE LÍNEA (`pos-cart.service.ts`
// lo define así en cada sitio que lo calcula); el editor
// (`orders.service.ts` `updateOrderFromEditor`) trata `tax_amount_item` como
// POR-UNIDAD para líneas sin `product_id` y lo vuelve a multiplicar por el
// multiplicador de línea. Mismo `resolveLineUnits` + división que ya usan
// `pos-payment.service.ts`/`pos-order.service.ts` para el mismo campo.
import { resolveLineUnits } from './utils/line-units.util';
import { PosCustomerTierModalComponent } from './components/pos-customer-tier-modal.component';
import {
  CustomerTierPrompt,
  CustomerTierRef,
  customerTierPrompt,
  followUpRestorePrompt,
} from './utils/customer-tier-prompt.util';
import { PriceTierCacheService } from '../price-tiers/services/price-tier-cache.service';
import type { PriceTier } from '../price-tiers/interfaces';
import { savedOrderTipBase } from './utils/pos-discount-tax.util';
import { differsByAtLeastCents } from '@money-kernel/money-compare';
import { formatPosDateTime } from './utils/pos-date-time.util';
import { isCheckoutShortcutTarget } from './utils/pos-checkout-keys.util';
import { extractApiError } from '../../../../shared/utils/http-error.util';
import { LoyaltyCardWindowComponent } from '../loyalty-counter/loyalty-card-window.component';
import { LoyaltyCounterService } from '../loyalty-counter/loyalty-counter.service';
import { isLoyaltyCardCode } from '../loyalty-counter/loyalty-counter.util';
import { PosLoyaltyService } from './services/pos-loyalty.service';
import { finishInBackground } from '../../../../core/utils/finish-in-background.util';
import { chargeMayBeLost } from '../../../../core/utils/request-outcome.util';

/**
 * Espera antes de enfocar el buscador al entrar al POS: deja que la vista
 * termine de montar sus hijos (y que un modal restaurado se abra) primero.
 */
const POS_SEARCH_REFOCUS_DELAY_MS = 50;

const DEFAULT_CART_SUMMARY: CartSummary = {
  subtotal: 0,
  taxAmount: 0,
  discountAmount: 0,
  total: 0,
  itemCount: 0,
  totalItems: 0,
};

export function resolvePosPaymentCustomerName(
  order: { customer_alias?: string | null; customer_name?: string | null } | null | undefined,
  selectedCustomer: Pick<PosCustomer, 'first_name' | 'last_name'> | null | undefined,
  isAnonymousSale: boolean,
): string {
  // The persisted alias identifies a quick sale even when the payment event
  // carries the anonymous flag; it must reach both confirmation and receipt.
  if (order?.customer_alias) return order.customer_alias;
  if (isAnonymousSale) return 'Consumidor Final';
  return order?.customer_name ||
    (selectedCustomer ? `${selectedCustomer.first_name} ${selectedCustomer.last_name}` : '');
}

/** Teclas de la vista en tabla (QUI-1224). */
const DOCUMENT_SHORTCUT_KEYS = new Set([
  'F2',
  'F4',
  'F8',
  'F9',
  'ArrowUp',
  'ArrowDown',
  'Delete',
]);

@Component({
  selector: 'app-pos',
  standalone: true,
  imports: [
    LoyaltyCardWindowComponent,
    UserAvatarComponent,
    ModalComponent,
    CustomerAddressPickerComponent,
    KitchenConfirmModalComponent,
    FormsModule,
    ButtonComponent,
    IconComponent,
    PosCustomItemModalComponent,
    PosSplitBillModalComponent,
    PosChargeStationModalComponent,
    PosCustomerTierModalComponent,
    SpinnerComponent,
    CardComponent,
    PosProductSelectionComponent,
    PosDocumentComponent,
    PosDocumentSearchComponent,
    PosCustomerModalComponent,
    PosHolderWarningComponent,
    PosSaleReplacementNoticeComponent,
    PosCheckoutShellComponent,
    PosOrderConfirmationComponent,
    PosCartComponent,
    PosMobileFooterComponent,
    PosCartModalComponent,
    PosSessionOpenModalComponent,
    PosSessionCloseModalComponent,
    PosCashMovementModalComponent,
    PosSessionDetailModalComponent,
    PosScheduleModalComponent,
    PosHeaderDropdownComponent,
    LayawayConfigModalComponent,
    BookingSchedulerModalComponent,
    PosAISummaryModalComponent,
    OrderPaymentModalComponent,
  ],
  template: `
    <div class="flex flex-col overflow-hidden pos-container border-t border-border">
      <!--
        A/B TEST (2026-06): bloque de stats del POS (app-pos-stats) ocultado como
        prueba A/B. Antes mostraba las stats en desktop fuera de los modos
        cotizacion/separado. Restaurar este bloque tal cual si la metrica de
        conversion lo justifica:
        @if (!isQuotationMode() && !isLayawayMode()) {
          <div class="flex-none hidden lg:block pb-4">
            <app-pos-stats [cartState]="cartState()"></app-pos-stats>
          </div>
        }
      -->


      @if (isRestaurantMode() && splitSourceOrderId()) {
        <div class="flex-none flex items-center justify-between gap-2 p-2 bg-surface border-b border-border">
          <span class="text-sm text-text-secondary">Orden guardada · cuentas independientes</span>
          <app-button variant="outline" size="sm" (clicked)="showSplitAccounts.set(true)">Dividir / cobrar cuentas</app-button>
        </div>
      }
      <app-pos-sale-replacement-notice
        [unread]="replacedSaleUnread()"
        (retried)="retrySaleReplacement()"
        (dismissed)="dropSaleReplacement()"
      ></app-pos-sale-replacement-notice>
      <app-pos-charge-station-modal
        [isOpen]="showChargeStationModal()"
        [cartItems]="cartItems()"
        [startMode]="chargeStationStartMode()"
        (isOpenChange)="showChargeStationModal.set($event)"
        (charged)="onStationCharged($event)"
      />
      <app-pos-customer-tier-modal
        [prompt]="customerTierPromptState()"
        (confirmed)="onCustomerTierConfirmed($event)"
        (dismissed)="onCustomerTierDismissed()"
      />

      <app-pos-split-bill-modal [(isOpen)]="showSplitAccounts" [sourceOrderId]="splitSourceOrderId()" [items]="splitSourceItems()" (splitCompleted)="onSplitAccountsCompleted($event)" />

      <!-- Main POS Interface: Two flush columns directly at root (Stitch favorite design) -->
      <div
        class="flex-1 flex flex-col lg:flex-row bg-slate-50 min-h-0 overflow-hidden w-full h-full relative"
      >
        @if (isOutOfHours() && !canBypassSchedule()) {
          <!-- Out of hours overlay -->
          <div
            class="absolute inset-0 z-40 bg-surface/90 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <app-card
              class="max-w-md w-full shadow-xl border-border"
              [padding]="true"
            >
              <div
                class="flex flex-col items-center text-center py-6 px-4 gap-4"
              >
                <div
                  class="w-20 h-20 rounded-full bg-destructive/10 flex items-center justify-center text-destructive mb-2"
                >
                  <app-icon name="clock" [size]="40"></app-icon>
                </div>
                <h2 class="text-2xl font-bold text-text-primary">
                  POS Fuera de Horario
                </h2>
                <p class="text-text-secondary text-sm leading-relaxed">
                  {{
                    outOfHoursMessage() ||
                      'El punto de venta está fuera del horario de atención configurado. No se podrán realizar ventas hasta dentro del horario establecido.'
                  }}
                </p>

                @if (nextOpenTime()) {
                  <div
                    class="bg-primary/5 border border-primary/20 rounded-xl p-4 w-full mt-2 flex flex-col items-center"
                  >
                    <span
                      class="text-xs text-text-secondary font-medium uppercase tracking-wider mb-1"
                      >Próxima apertura</span
                    >
                    <span class="text-lg font-bold text-primary">{{
                      nextOpenTime()
                    }}</span>
                  </div>
                }

                <div
                  class="flex flex-col w-full gap-3 mt-6 pt-6 border-t border-border"
                >
                  <p class="text-xs text-text-secondary mb-1">
                    ¿Necesitas modificar los horarios?
                  </p>
                  <app-button
                    variant="primary"
                    class="w-full"
                    (clicked)="goToSettings()"
                  >
                    <app-icon
                      name="settings"
                      [size]="18"
                      slot="icon"
                    ></app-icon>
                    Configuración de POS y Horarios
                  </app-button>
                  <app-button
                    variant="outline"
                    class="w-full"
                    (clicked)="goToDashboard()"
                  >
                    Volver al Dashboard
                  </app-button>
                </div>
              </div>
            </app-card>
          </div>
        }

        <!-- QUI-1224 — POS en tabla: la orden como documento. Misma lógica del
             carrito y del catálogo, otra plantilla; una sola instancia para
             escritorio, tableta y celular. -->
        @if (tableLayout()) {
          <app-pos-document
            class="flex-1 min-w-0"
            [documentDate]="documentDate()"
            [cashierName]="cashierName()"
            [orderNumber]="editingOrderNumber()"
            [sellerOrderId]="documentSellerOrderId()"
            [askSellerWithoutOwner]="documentAsksSellerWithoutOwner()"
            [defaultSaleType]="defaultSaleType()"
            [(saleType)]="saleType"
            [(paymentMethodId)]="preferredPaymentMethodId"
            (codeScanned)="addByBarcode($event)"
            [isEditMode]="isEditMode()"
            [isQuotationMode]="isQuotationMode()"
            [isLayawayMode]="isLayawayMode()"
            [readyToPayOrder]="readyToPayOrder()"
            [hasFinancialSplit]="hasFinancialSplit()"
            [isCharging]="isCharging()"
            [cashRegisterEnabled]="cashRegisterEnabled()"
            [showChargeToStation]="showChargeToStation()"
            [editCustomerLoading]="editCustomerLoading()"
            [customerTier]="customerTier()"
            (cashOpenClicked)="showSessionOpenModal.set(true)"
            (cashCloseClicked)="showSessionCloseModal.set(true)"
            (cashMovementClicked)="showCashMovementModal.set(true)"
            (cashDetailClicked)="showSessionDetailModal.set(true)"
            (create)="onOpenCreateModal()"
            (saveDraft)="onSaveDraft()"
            (checkout)="onCheckout()"
            (charge)="onCharge()"
            (chargeAccounts)="showSplitAccounts.set(true)"
            (chargeToStation)="onOpenChargeStation()"
            (quote)="onQuote()"
            (layaway)="onLayaway()"
            (customerSelected)="onCustomerSelected($event)"
            (bookingsChanged)="onBookingsChanged($event)"
            (openCustomerModal)="onOpenCustomerModal()"
            (clearCustomer)="onClearCustomer()"
            (editCustomer)="onEditCustomer()"
            (applyCustomerTier)="onApplyCustomerTier()"
          >
            <app-pos-document-search
              [refreshTrigger]="productRefreshCounter()"
              [selectedCustomer]="selectedCustomer()"
              [queueEnabled]="queueEnabled()"
              [queueCount]="queueCount()"
              [canCreateCustomItems]="canCreateCustomItems()"
              [excludePlans]="isEditMode()"
              [isReservationOpen]="showReservationModal"
              (codeEntered)="onDocumentCodeEntered($event)"
              (productSelected)="onProductSelected($event)"
              (productAddedToCart)="onProductAddedToCart($event)"
              (bookingRequired)="onBookingRequired($event)"
              (openCustomerModal)="onOpenCustomerModal()"
              (openQueueModal)="onOpenQueueModal()"
              (openCustomItemModal)="openCustomItemModal()"
            ></app-pos-document-search>
          </app-pos-document>
        } @else {
        <!-- DESKTOP LEFT COLUMN: Catalog Area (Stitch CenterCatalog) -->
        <div class="hidden lg:flex flex-1 min-h-0 min-w-0 overflow-hidden h-full flex-col bg-slate-50">
          <!-- Catalog Header (Stitch CenterCatalog) -->
          <div class="bg-white border-b border-slate-200/80 shrink-0 shadow-2xs py-2.5 px-4">
            <div class="flex items-center justify-between gap-4 flex-nowrap py-0.5">
              <div class="flex items-center gap-3 min-w-0">
                <div class="w-10 h-10 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0 shadow-2xs">
                  <app-icon name="shopping-bag" [size]="20"></app-icon>
                </div>
                <div class="flex items-center gap-3 min-w-0">
                  <h2 class="text-lg font-bold text-slate-800 leading-none truncate">
                    @if (isQuotationMode()) {
                      Cotización
                    } @else if (isLayawayMode()) {
                      Separado
                    } @else {
                      Punto de Venta
                    }
                  </h2>
                  @if (activeSession()) {
                    <span class="bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold px-2.5 py-0.5 rounded-full shrink-0 flex items-center gap-1.5">
                      <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>Turno Activo
                    </span>
                  } @else {
                    <span class="bg-amber-50 text-amber-700 border border-amber-200 text-xs font-semibold px-2.5 py-0.5 rounded-full shrink-0 flex items-center gap-1.5">
                      <span class="w-2 h-2 rounded-full bg-amber-500"></span>Sin turno
                    </span>
                  }
                  @if (cashierName()) {
                    <div
                      class="hidden md:flex items-center gap-2 ml-1 pl-3 border-l border-slate-200 text-xs text-slate-600 truncate"
                      [title]="cashierFullTitle()"
                    >
                      <div class="w-5 h-5 rounded-full bg-primary/10 text-primary font-bold text-[10px] flex items-center justify-center shrink-0 border border-primary/20">
                        <app-user-avatar
                          [src]="cashierAvatarUrl()"
                          [initials]="cashierInitials()"
                          [alt]="cashierName()"
                        ></app-user-avatar>
                      </div>
                      <span class="font-medium text-slate-500">Cajero:</span>
                      <span class="font-semibold text-slate-800 truncate max-w-[140px]">{{ cashierName() }}</span>
                      <span class="text-slate-400 font-normal">({{ cashierRoleLabel() }})</span>
                    </div>
                  }
                </div>
              </div>
            </div>
          </div>

          <app-pos-product-selection
            class="flex-1 min-h-0 block"
            [refreshTrigger]="productRefreshCounter()"
            [selectedCustomer]="selectedCustomer()"
            [queueEnabled]="queueEnabled()"
            [queueCount]="queueCount()"
            [canCreateCustomItems]="canCreateCustomItems()"
            [excludePlans]="isEditMode()"
            (productSelected)="onProductSelected($event)"
            (productAddedToCart)="onProductAddedToCart($event)"
            (bookingRequired)="onBookingRequired($event)"
            (openCustomerModal)="onOpenCustomerModal()"
            (openQueueModal)="onOpenQueueModal()"
            (openCustomItemModal)="openCustomItemModal()"
          ></app-pos-product-selection>
        </div>

        <!-- DESKTOP RIGHT COLUMN: Cart Area (Starts 100% at the top of the outlet! Stitch RightTicketCart) -->
        <div class="hidden lg:block w-96 xl:w-[410px] flex-none min-h-0 h-full overflow-hidden">
          <app-pos-cart
            class="h-full block"
            [isEditMode]="isEditMode()"
            [isQuotationMode]="isQuotationMode()"
            [isLayawayMode]="isLayawayMode()"
            [readyToPayOrder]="readyToPayOrder()"
            [hasFinancialSplit]="hasFinancialSplit()"
            [isCharging]="isCharging()"
            [cashRegisterEnabled]="cashRegisterEnabled()"
            (cashOpenClicked)="showSessionOpenModal.set(true)"
            (cashCloseClicked)="showSessionCloseModal.set(true)"
            (cashMovementClicked)="showCashMovementModal.set(true)"
            (cashDetailClicked)="showSessionDetailModal.set(true)"
            (create)="onOpenCreateModal()"
            (saveDraft)="onSaveDraft()"
            (checkout)="onCheckout()"
            (charge)="onCharge()"
            (chargeAccounts)="showSplitAccounts.set(true)"
            [showChargeToStation]="showChargeToStation()"
            (chargeToStation)="onOpenChargeStation()"
            (quote)="onQuote()"
            (layaway)="onLayaway()"
            (customerSelected)="onCustomerSelected($event)"
            (bookingsChanged)="onBookingsChanged($event)"
            (openCustomerModal)="onOpenCustomerModal()"
            (clearCustomer)="onClearCustomer()"
            (editCustomer)="onEditCustomer()"
            [editCustomerLoading]="editCustomerLoading()"
            [customerTier]="customerTier()"
            (applyCustomerTier)="onApplyCustomerTier()"
          ></app-pos-cart>
        </div>

        <!-- Mobile Layout: Sub-barra + Products + Bottom drawer trigger -->
        <div class="lg:hidden flex-1 flex flex-col min-h-0 w-full h-full">
          <!-- Sub-barra Sucursal / POS y Estado de Caja / Turno Activo -->
          <div class="flex-none px-3.5 py-2 bg-white flex items-center justify-between border-b border-slate-200/80 relative z-30 shrink-0 shadow-2xs">
            <div class="flex items-center gap-2 min-w-0">
              <div class="w-7 h-7 rounded-lg bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shadow-2xs shrink-0">
                <app-icon name="store" [size]="15"></app-icon>
              </div>
              <div class="flex flex-col min-w-0">
                <span class="text-xs font-black text-slate-900 leading-none tracking-tight">
                  @if (isQuotationMode()) {
                    Cotización
                  } @else if (isLayawayMode()) {
                    Separado
                  } @else if (isEditMode()) {
                    Editando #{{ editingOrderNumber() }}
                  } @else {
                    POS
                  }
                </span>
                <span class="text-[10px] text-slate-400 font-medium leading-tight mt-0.5 truncate max-w-[170px]">
                  Cajero: {{ cashierName() || 'Cajero' }} · {{ activeSession()?.register?.name || 'Caja Principal' }}
                </span>
              </div>
            </div>
            <div class="relative z-40 shrink-0">
              <app-pos-header-dropdown
                [customer]="selectedCustomer()"
                [scheduleEnabled]="enableScheduleValidation()"
                [isWithinHours]="!isActuallyOutOfHours()"
                [isDayClosed]="isTodayClosed"
                [todayHours]="todaySchedule"
                [cashSession]="activeSession()"
                [showCashOpenButton]="cashRegisterEnabled()"
                (customerClicked)="onOpenCustomerModal()"
                (clearCustomer)="onClearCustomer()"
                (scheduleClicked)="showScheduleModal.set(true)"
                (cashOpenClicked)="showSessionOpenModal.set(true)"
                (cashCloseClicked)="showSessionCloseModal.set(true)"
                (cashMovementClicked)="showCashMovementModal.set(true)"
                (cashDetailClicked)="showSessionDetailModal.set(true)"
              ></app-pos-header-dropdown>
            </div>
          </div>

          <!-- Mobile Products -->
          <div class="flex-1 min-h-0">
            <app-pos-product-selection
              class="h-full block"
              [refreshTrigger]="productRefreshCounter()"
              [selectedCustomer]="selectedCustomer()"
              [canCreateCustomItems]="canCreateCustomItems()"
              [excludePlans]="isEditMode()"
              (productSelected)="onProductSelected($event)"
              (productAddedToCart)="onProductAddedToCart($event)"
              (bookingRequired)="onBookingRequired($event)"
              (openCustomerModal)="onOpenCustomerModal()"
              (openCustomItemModal)="openCustomItemModal()"
            ></app-pos-product-selection>
          </div>
        </div>
        }
      </div>

      <!-- En celular va encima del pie, con su propio espacio: flotando tapaba «Ver detalle».
           Si la pantalla es muy baja se desplaza por dentro y «Cobrar» sigue a la vista. -->
      <app-pos-holder-warning
        class="block min-h-0 overflow-y-auto"
        [customerId]="selectedCustomer()?.id ?? null"
      ></app-pos-holder-warning>

      <!-- Mobile Footer (visible on mobile and tablet for sidebar sync) -->
      @if (usesMobileCart()) {
        <app-pos-mobile-footer
          [cartSummary]="cartSummary()"
          [itemCount]="cartItems().length"
          [isTablet]="isTablet()"
          [isQuotationMode]="isQuotationMode()"
          [isLayawayMode]="isLayawayMode()"
          [isEditMode]="isEditMode()"
          [readyToPayOrder]="readyToPayOrder()"
          [isCharging]="isCharging()"
          (viewCart)="onOpenCartModal()"
          (selectClient)="onOpenCustomerModal()"
          (create)="onOpenCreateModal()"
          (saveDraft)="onSaveDraft()"
          (checkout)="onCheckout()"
          (charge)="onCharge()"
          (quote)="onQuote()"
          (layaway)="onLayaway()"
        ></app-pos-mobile-footer>
      }

      <!-- Mobile Cart Modal -->
      <app-pos-cart-modal
        [isOpen]="showCartModal() && usesMobileCart()"
        [cartState]="cartState()"
        [canCreateCustomItems]="canCreateCustomItems()"
        [canOverridePrices]="canOverridePrices()"
        [isEditMode]="isEditMode()"
        [isQuotationMode]="isQuotationMode()"
        [isLayawayMode]="isLayawayMode()"
        [readyToPayOrder]="readyToPayOrder()"
        [isCharging]="isCharging()"
        [showChargeToStation]="showChargeToStation()"
        (chargeToStation)="onOpenChargeStation()"
        (closed)="onCloseCartModal()"
        (customItemRequested)="openCustomItemModal()"
        (itemPriceEditRequested)="editItemPriceFromMobile($event)"
        (itemQuantityChanged)="onCartItemQuantityChanged($event)"
        (itemRemoved)="onCartItemRemoved($event)"
        (clearCart)="onClearCart()"
        (create)="onOpenCreateModal()"
        (saveDraft)="onSaveDraft()"
        (checkout)="onCheckoutFromModal()"
        (charge)="onCharge()"
        (openCustomerModal)="onOpenCustomerModal()"
        (clearCustomer)="onClearCustomer()"
        (editCustomer)="onEditCustomer()"
        [editCustomerLoading]="editCustomerLoading()"
        [customerTier]="customerTier()"
        (applyCustomerTier)="onApplyCustomerTier()"
        (quote)="onQuote()"
        (layaway)="onLayaway()"
        (customerSelected)="onCustomerSelected($event)"
        (bookingsChanged)="onBookingsChanged($event)"
      ></app-pos-cart-modal>

      <!--
        Ítem personalizado (camino móvil + botón "Ítem libre" del header del
        catálogo en PC, paso 1 PSVERSION0001). Mismo modal compartido que usa
        el carrito de escritorio y el carril fiscal: una sola captura, un solo
        contrato. Ver pos-custom-item-modal.component.ts.
      -->
      <app-pos-custom-item-modal
        [open]="customItemModalOpen()"
        [taxCategories]="taxCategories()"
        (added)="addCustomItemFromMobile($event)"
        (closed)="closeCustomItemModal()"
      ></app-pos-custom-item-modal>

      <!-- Loading Overlay -->
      @if (loading()) {
        <div
          class="fixed inset-0 z-50 bg-surface/80 backdrop-blur-sm flex items-center justify-center"
        >
          <app-card class="w-auto min-w-[200px]" [padding]="true">
            <div class="flex flex-col items-center py-6 px-4">
              <app-spinner [size]="'lg'" color="primary"></app-spinner>
              <p class="mt-4 text-text-primary font-medium text-sm">
                Procesando solicitud...
              </p>
            </div>
          </app-card>
        </div>
      }

      <!-- Fase 5·B3: SHELL de checkout con stepper — único checkout del POS
           (cobro, cliente, envío y "Guardar borrador" en el footer). El paso
           Cobro autocarga sus métodos, por eso no se bindea [paymentMethods]. -->
      <app-pos-checkout-shell
        [isOpen]="showCheckoutModal()"
        [cartState]="cartState()"
        [initialEntrega]="initialEntrega()"
        [headerEntrega]="tableLayout() ? saleType() : null"
        [headerPaymentMethodId]="tableLayout() ? preferredPaymentMethodId() : null"
        [keepSellerCode]="tableLayout()"
        [isRestaurantWithPrepared]="isRestaurantWithPrepared()"
        [tableId]="restaurantIntegration.currentTableSession()?.table_id ?? null"
        [mode]="checkoutMode()"
        [editingOrderId]="editingOrderIdAsNumber()"
        (isOpenChange)="onCheckoutOpenChange($event)"
        (closed)="onCheckoutModalClosed()"
        (checkoutCompleted)="onPaymentCompleted($event)"
        (shippingCompleted)="onShippingCompleted($event)"
        (requestCustomer)="onOpenCustomerModal()"
        (customerSelected)="onPaymentCustomerSelected($event)"
        (customerUpdated)="onPaymentCustomerUpdated($event)"
        (customerPartiallyUpdated)="onPaymentCustomerPartiallyUpdated($event)"
        (customerCleared)="onClearCustomer()"
        (tableSessionOpened)="onPaymentTableSessionOpened($event)"
        (draftSaved)="onCreateOrderConfirmed($event)"
        (editorUpdated)="onEditorUpdated($event)"
        (editReservation)="onEditReservation($event)"
      ></app-pos-checkout-shell>

      <app-pos-order-confirmation
        [isOpen]="showOrderConfirmation()"
        [orderData]="completedOrder()"
        (closed)="onOrderConfirmationClosed()"
        (newSale)="onStartNewSale()"
        (viewDetail)="onViewOrderDetail($event)"
        (collectBalance)="onCollectBalance($event)"
      ></app-pos-order-confirmation>

      <!-- Cash Register Modals -->
      @if (cashRegisterEnabled()) {
        @defer (when showSessionOpenModal()) {
          <app-pos-session-open-modal
            [isOpen]="showSessionOpenModal()"
            (isOpenChange)="onSessionOpenChange($event)"
            (sessionOpened)="onSessionOpened($event)"
          ></app-pos-session-open-modal>
        }

        @defer (when showSessionCloseModal()) {
          <app-pos-session-close-modal
            [isOpen]="showSessionCloseModal()"
            [session]="activeSession()"
            (isOpenChange)="onSessionCloseChange($event)"
            (sessionClosed)="onSessionClosed($event)"
          ></app-pos-session-close-modal>
        }

        @defer (when showAISummaryModal()) {
          <app-pos-ai-summary-modal
            [isOpen]="showAISummaryModal()"
            [sessionId]="closedSessionIdForSummary()"
            (isOpenChange)="onAISummaryChange($event)"
          ></app-pos-ai-summary-modal>
        }

        @defer (when showCashMovementModal()) {
          <app-pos-cash-movement-modal
            [isOpen]="showCashMovementModal()"
            [sessionId]="activeSession()?.id || null"
            (isOpenChange)="onCashMovementChange($event)"
            (movementCreated)="onMovementCreated($event)"
          ></app-pos-cash-movement-modal>
        }

        @defer (when showSessionDetailModal()) {
          <app-pos-session-detail-modal
            [isOpen]="showSessionDetailModal()"
            [session]="returnedSession() ?? activeSession()"
            [applyBlindClose]="true"
            (isOpenChange)="onSessionDetailChange($event)"
          ></app-pos-session-detail-modal>
        }
      }

      @defer (when showScheduleModal()) {
        <app-pos-schedule-modal
          [isOpen]="showScheduleModal()"
          [businessHours]="businessHours()"
          [isWithinHours]="!isActuallyOutOfHours()"
          [todayKey]="todayKey"
          (isOpenChange)="onScheduleChange($event)"
          (goToSettings)="showScheduleModal.set(false); goToSettings()"
        ></app-pos-schedule-modal>
      }

      @if (showReservationModal()) {
        <app-booking-scheduler-modal
          [product]="pendingBookingProduct()"
          [posCustomer]="selectedCustomer()"
          [confirmBusy]="stationPersistBusy()"
          (customerSelected)="onCustomerSelected($event)"
          (scheduled)="onPosServiceScheduled($event)"
          (cancelled)="onBookingModalClosed()"
        ></app-booking-scheduler-modal>
      }

      @defer (when showLayawayConfigModal()) {
        <!-- El @defer no se deshace: sin el @if no cierra ni vuelve a abrir en limpio. -->
        @if (showLayawayConfigModal()) {
          <app-layaway-config-modal
            [cartItems]="cartState()?.items || []"
            [cartTotal]="cartSummary().total"
            [customer]="selectedCustomer()"
            [isSaving]="loading()"
            (save)="onLayawayConfigSave($event)"
            (close)="onLayawayConfigClosed()"
          ></app-layaway-config-modal>
        }
      }
    </div>
    <!--
      QUI-655 — el POS es el SEGUNDO camino de envio a cocina. Sin este modal, un
      envio hecho desde el POS consumia la receta completa sin darle al cajero la
      chance de excluir.
    -->
    <app-kitchen-confirm-modal
      [isOpen]="kitchenConfirmOpen()"
      [preview]="kitchenPreview()"
      [isLoading]="kitchenPreviewLoading()"
      [isSubmitting]="loading()"
      (confirmed)="onKitchenConfirmed($event)"
      (cancelled)="onKitchenCancelled()"
    />

    <!--
      Phase D.3 — Cobrar sobre la orden recién actualizada.
      El POS NO abre el payment collector del checkout-shell aquí: reutiliza el
      componente de pago OrderPaymentModalComponent que ya existe para
      order-details, alimentado con la orden fresca (readyToPayOrder), los
      métodos habilitados del catálogo y los datos de solo-lectura (cuotas,
      balance, crédito). El submit va al endpoint canónico flow/pay. NO navega
      a detalle.
    -->
    <app-order-payment-modal
      [isOpen]="chargeModalOpen()"
      [order]="readyToPayOrder()"
      [paymentMethods]="storePaymentMethodsForModal()"
      [isCreditOrder]="false"
      [remainingBalance]="0"
      [installments]="[]"
      [isProcessing]="isCharging()"
      (isOpenChange)="onChargeOpenChange($event)"
      (closed)="onChargeModalClosed()"
      (paymentSubmitted)="onPaymentSubmitted($event)"
    ></app-order-payment-modal>

    <app-pos-customer-modal
      [isOpen]="showCustomerModal()"
      [customer]="editingCustomer()"
      [queueEnabled]="queueEnabled()"
      [openInQueueMode]="openInQueueMode()"
      (closed)="onCustomerModalClosed()"
      (customerCreated)="onCustomerCreated($event)"
      (customerUpdated)="onCustomerUpdated($event)"
      (customerSelected)="onCustomerSelected($event)"
      [loyaltyCard]="loyalty.canScan()"
      (loyaltyCardRequested)="onLoyaltyCardRequested()"
    ></app-pos-customer-modal>

    <!-- QUI-1492 — tarjeta de fidelidad; sin la función encendida no existe. -->
    @if (loyalty.canScan()) {
      <app-loyalty-card-window [customer]="posLoyalty.customer()" (picked)="onLoyaltyCustomerPicked($event)" />
    }

    <!-- Ubicación/establecimiento del cliente para la cotización (S4) -->
    <app-modal
      [isOpen]="showQuoteLocationModal()"
      (isOpenChange)="showQuoteLocationModal.set($event)"
      size="md"
      title="¿A qué ubicación es la cotización?"
    >
      <app-customer-address-picker
        [addresses]="quoteLocations()"
        [selectedAddressId]="quoteLocationId()"
        [showAddNew]="false"
        [showEditLink]="false"
        [compact]="true"
        (addressSelected)="quoteLocationId.set($event)"
      ></app-customer-address-picker>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="ghost" (clicked)="showQuoteLocationModal.set(false)">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [disabled]="!quoteLocationId()"
          (clicked)="confirmQuoteLocation()"
        >
          Crear cotización
        </app-button>
      </div>
    </app-modal>
  `,
  styles: [
    `
      :host {
        display: flex;
        flex-direction: column;
        flex: 1 1 0%;
        width: 100%;
        height: 100%;
        min-height: 0;
        overflow: hidden;
      }
      .pos-container {
        width: 100%;
        height: 100%;
        min-height: 0;
        border-top: 1px solid var(--color-border);
      }

      /* iOS-style blur header */
      .pos-header {
        background: rgba(var(--color-surface-rgb, 255, 255, 255), 0.85);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
      }

      /* Reservations side panel */
      .reservations-panel-wrapper {
        width: 320px;
        min-width: 320px;
        max-width: 320px;
        min-height: 0;
        overflow: hidden;
        border-radius: 12px;
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        animation: slideInRight 0.2s ease-out;
      }

      @keyframes slideInRight {
        from {
          opacity: 0;
          transform: translateX(20px);
        }
        to {
          opacity: 1;
          transform: translateX(0);
        }
      }

      /* Mobile bottom sheet for reservations */
      .reservations-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.4);
        z-index: 49;
        animation: fadeIn 0.2s ease-out;
      }

      .reservations-panel-mobile {
        position: fixed;
        bottom: 0;
        left: 0;
        right: 0;
        max-height: 70vh;
        height: 70vh;
        background: var(--color-surface);
        border-radius: 16px 16px 0 0;
        box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.15);
        z-index: 50;
        overflow: hidden;
        animation: slideUp 0.25s ease-out;
      }

      .reservations-panel-mobile::before {
        content: '';
        display: block;
        width: 40px;
        height: 4px;
        background: var(--color-border);
        border-radius: 2px;
        margin: 8px auto;
      }

      @keyframes fadeIn {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }

      @keyframes slideUp {
        from {
          transform: translateY(100%);
        }
        to {
          transform: translateY(0);
        }
      }
    `,
  ],
})
export class PosComponent {
  cartState = signal<CartState | null>(null);
  cartItems = computed(() => this.cartState()?.items ?? []);
  cartSummary = computed(
    () => this.cartState()?.summary ?? DEFAULT_CART_SUMMARY,
  );
  /**
   * True when restaurant mode is on AND the cart holds at least one `prepared`
   * product line. Enables the "Enviar a cocina" action for counter / takeaway
   * orders that have no open table session — the backend only fires items
   * whose `product_type='prepared'` and skips the rest.
   */
  readonly hasUnfiredPreparedItems = computed(() => {
    if (!this.restaurantIntegration.isRestaurantMode()) return false;
    // Bug 1 (Fase K): lines flagged skipKds don't go to the kitchen,
    // so they must not be counted as "unfired prepared". The kitchen
    // dispatch and the table-append gate both depend on this signal.
    return this.cartItems().some(
      (it) =>
        it.itemType !== 'custom' &&
        it.product?.product_type === 'prepared' &&
        it.skipKds !== true,
    );
  });
  /** Restaurant + cart with at least one `prepared` item. Drives the
   *  fulfillment selector inside the payment modal. */
  readonly isRestaurantWithPrepared = computed(
    () =>
      this.restaurantIntegration.isRestaurantMode() &&
      this.hasUnfiredPreparedItems(),
  );
  /** Convenience accessor for restaurant mode. */
  isRestaurantMode(): boolean {
    return this.restaurantIntegration.isRestaurantMode();
  }
  selectedCustomer = signal<PosCustomer | null>(null);
  /** Aviso de tarifa preferencial pendiente (S6); `null` = cerrado. */
  readonly customerTierPromptState = signal<CustomerTierPrompt | null>(null);
  /**
   * Tarifa del cliente actual y el cliente al que pertenece. Señal porque el
   * carrito la usa para ofrecer aplicarla desde la orden.
   */
  readonly customerTier = signal<CustomerTierRef | null>(null);
  /** Evita aplicar dos veces la tarifa del cliente con doble toque. */
  private applyingCustomerTier = false;
  private lastTierCustomerId: number | null | undefined = undefined;
  private seenCustomerSelections = 0;
  loading = signal(false);

  /**
   * CP-POS-SVC-PERF-001 / D.2 — booking blocks emitted by the cart
   * scheduler, keyed by `cartItemId`. The editor attaches the matching
   * block to each item when building the `UpdateOrderEditorDto`.
   * Re-agendamiento sends `booking_id` so the existing row is updated.
   */
  cartBookingsFromChild = signal<Map<string, any>>(new Map());

  onBookingsChanged(map: Map<string, any>): void {
    this.cartBookingsFromChild.set(new Map(map ?? []));
  }

  showCustomerModal = signal(false);
  editingCustomer = signal<PosCustomer | null>(null);
  /** QUI-1085 — fresh read of the customer before opening the edit modal. */
  readonly editCustomerLoading = signal(false);

  /**
   * Fase 5·B3: SHELL unificado de checkout (stepper) — único punto de entrada
   * del cobro. Cubre cobro sin envío, delivery y "Guardar borrador"
   * desde el footer; los 3 modales viejos ya fueron retirados.
   */
  showCheckoutModal = signal(false);
  readonly initialEntrega = signal<EntregaChoice>('llevar');

  // ── QUI-1224 · POS en tabla ─────────────────────────────────────────────
  /** Lo decide la tienda en Configuración; el cajero no lo cambia (32A). */
  readonly tableLayout = computed(
    () => resolvePosLayout(this.settingsFacade.pos()) === 'table',
  );
  /** El carrito aparte y su barra inferior solo existen en la vista gráfica. */
  readonly usesMobileCart = computed(
    () => !this.tableLayout() && (this.isMobile() || this.isTablet()),
  );
  /** Elegidos en el encabezado de la orden; `null` = el cobro abre como siempre. */
  readonly saleType = signal<EntregaChoice | null>(null);
  /** Con una mesa abierta el cobro abre en «Mesa»; el encabezado lo muestra igual. */
  readonly defaultSaleType = computed(() => this.resolveDefaultEntrega());
  readonly preferredPaymentMethodId = signal<string | null>(null);
  readonly documentDate = computed(() => {
    // Se recalcula con cada cambio de la venta: la pantalla puede quedar abierta de un día para otro.
    this.cartState();
    return new Intl.DateTimeFormat('es-CO', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: this.storeTimezone(),
    }).format(new Date());
  });
  private readonly documentSavedOrderId = computed<number | null>(
    () => this.editingOrderIdAsNumber() ?? this.cartState()?.linkedOrderId ?? null,
  );
  // Mismo criterio que el cobro (`sellerOrderId` y `askSellerWithoutOwner` del
  // shell): los dos campos comparten el estado del vendedor.
  readonly documentSellerOrderId = computed<number | null>(
    () =>
      this.documentSavedOrderId() ??
      this.restaurantIntegration.currentTableSession()?.order_id ??
      // QUI-1341 — la venta nueva conserva al vendedor de la que reemplaza.
      this.saleReplacement.replacedIdFor(this.cartState()),
  );
  readonly documentAsksSellerWithoutOwner = computed<boolean>(
    () =>
      this.documentSavedOrderId() == null &&
      (this.restaurantIntegration.currentTableSession() != null ||
        this.saleReplacement.matches(this.cartState())),
  );
  private readonly documentView = viewChild(PosDocumentComponent);
  private readonly documentSearch = viewChild(PosDocumentSearchComponent);
  private readonly checkoutShell = viewChild(PosCheckoutShellComponent);
  /** Fulfillment type chosen for the current payment. Mirrors the
   *  payment-modal selector so the parent can react when the modal closes. */
  paymentFulfillment = signal<'consumo' | 'entrega' | null>(null);
  /** Table id chosen for the current payment. */
  paymentTableId = signal<number | null>(null);

  showOrderConfirmation = signal(false);
  productRefreshCounter = signal(0);
  showCartModal = signal(false);
  customItemModalOpen = signal(false);
  taxCategories = signal<TaxCategory[]>([]);

  currentOrderId = signal<string | null>(null);
  currentOrderNumber = signal<string | null>(null);
  completedOrder = signal<any>(null);

  // Edit mode
  isEditMode = signal(false);
  readonly showSplitAccounts = signal(false);

  // ── Estaciones de servicio: "Cargar a estación" (gemelo de mesas) ──────
  protected readonly stationIntegration = inject(
    PosServiceStationIntegrationService,
  );
  readonly showChargeStationModal = signal(false);
  /** Empty cart: the station button opens a free station instead of charging (S4). */
  readonly chargeStationStartMode = signal<'charge' | 'open'>('charge');
  /** Visible cuando la industria de la tienda usa estaciones de servicio. */
  readonly showChargeToStation = computed(
    () =>
      this.stationIntegration.isServiceStationsMode() &&
      !this.isQuotationMode() &&
      !this.isLayawayMode(),
  );

  onOpenChargeStation(): void {
    if (this.cartItems().length === 0) {
      this.chargeStationStartMode.set('open');
      this.showCartModal.set(false);
      this.showChargeStationModal.set(true);
      return;
    }
    if (this.saleReplacement.blocksUnconfirmed(this.cartState())) return;
    if (this.waitsForPrices(() => this.onOpenChargeStation())) return;
    this.chargeStationStartMode.set('charge');
    if (this.cartState()?.linkedOrderId != null) {
      this.toastService.warning(
        'Esta venta ya está vinculada a una orden; guárdala o cóbrala en lugar de cargarla a una estación',
      );
      return;
    }
    // La cuenta de la estación no hereda cupones ni promociones: el carrito se
    // enviaría a precio de lista y se vaciaría perdiendo el descuento.
    const state = this.cartState();
    const hasDiscounts =
      !!state?.appliedCoupon ||
      (state?.appliedDiscounts?.length ?? 0) > 0 ||
      Number(state?.summary?.discountAmount ?? 0) > 0 ||
      this.cartItems().some((it) => (it.discounts?.length ?? 0) > 0);
    if (hasDiscounts) {
      this.toastService.warning(
        'El carrito tiene cupón, promoción o descuentos aplicados y no se pueden enviar a la estación. Quítalos y aplica los descuentos al cobrar la cuenta en la estación.',
      );
      return;
    }
    this.showCartModal.set(false);
    this.showChargeStationModal.set(true);
  }

  onStationCharged(event: StationChargedEvent): void {
    const total = this.currencyService.format(Number(event.result?.grand_total ?? 0));
    this.toastService.success(
      `Cargado a ${event.session.station_name}. Nuevo total: ${total}`,
    );
    // Igual que el envío a mesa: el carrito quedó cargado en la cuenta de la
    // estación, se vacía localmente (no hay orden adoptada que liberar).
    this.cartService
      .clearCart()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: () => undefined, error: () => undefined });
  }
  readonly splitSourceOrderId = computed(() => Number(
    this.restaurantIntegration.currentTableSession()?.order_id ?? this.editingOrderId() ?? this.readyToPayOrder()?.id ?? 0,
  ) || null);
  readonly splitSourceItems = computed<SplitSourceItem[]>(() => {
    const rows = this.restaurantIntegration.currentTableSession()?.order?.order_items ?? this.editingOrder()?.order_items ?? this.readyToPayOrder()?.order_items ?? [];
    return rows.map((item) => ({ id: Number(item.id), product_name: item.product_name, quantity: Number(item.quantity), cancelled_at: item.cancelled_at ?? null }));
  });
  /** Resultado de la última consulta de división de la orden (restaurante). */
  private readonly splitProbe = signal<{ orderId: number; active: boolean } | null>(null);
  /**
   * La orden cargada/guardada tiene división financiera: la orden principal es
   * solo informativa y se cobra únicamente por cuentas (el backend responde 409
   * SPLIT_ACCOUNT_LOCKED al cobrarla), así que ningún camino del POS la cobra.
   */
  readonly hasFinancialSplit = computed(() => {
    if (this.editingOrder()?.active_financial_split_id || this.readyToPayOrder()?.active_financial_split_id) return true;
    const id = this.splitSourceOrderId();
    const probe = this.splitProbe();
    return !!id && probe?.orderId === id && probe.active;
  });
  editingOrderId = signal<string | null>(null);
  editingOrderNumber = signal<string | null>(null);
  /**
   * Phase D.1 — order-level metadata (shipping method/rate/cost/address,
   * payment/installments/credit read-only, KDS read-only). Lives outside the
   * cart because the cart only owns lines + customer + discounts. The backend
   * response from `GET /store/orders/:id` is the source of truth for these
   * fields; the cart uses them for the editor preview only.
   */
  editingOrder = signal<Order | null>(null);
  /**
   * Phase D.2 / D.3 — explicit mode for create-vs-edit. `create-draft` saves
   * a draft without opening payment; `edit` updates the order in place and
   * keeps the cashier in POS; `create-payment` would be reserved for future
   * direct-charge flows. Today only the first two are wired.
   */
  mode = signal<'create-draft' | 'edit' | 'create-payment'>('create-draft');

  // CP-POS-MODAL-SCOPE-001 / Phase A.4 — `checkoutMode` projects the internal
  // `mode` signal onto the value the shell expects, defaulting to
  // 'create-draft' for any caller that does not bind it explicitly.
  readonly checkoutMode = computed<'create-draft' | 'edit' | 'create-payment'>(
    () => this.mode(),
  );

  // CP-POS-MODAL-SCOPE-001 / Phase A.4 — `editingOrderId` is stored as a
  // string (matches the route param convention); the shell expects a number.
  readonly editingOrderIdAsNumber = computed<number | null>(() => {
    const id = this.editingOrderId();
    if (!id) return null;
    const n = Number(id);
    return Number.isFinite(n) ? n : null;
  });
  /**
   * Phase D.3 — fresh order returned by `PUT /store/orders/:id/editor`. The
   * `Cobrar` CTA in the cart footer and mobile footer renders ONLY when this
   * is non-null; clicking it mounts the reused `OrderPaymentModalComponent`
   * with the canonical `flow/pay` submit. Cleared on success or exit.
   */
  readyToPayOrder = signal<Order | null>(null);
  chargeModalOpen = signal(false);
  isCharging = signal(false);
  /**
   * Enabled payment methods for the active store, fetched once via the shared
   * catalog. Stored in the canonical `PaymentMethod` shape from
   * `payment-method.model`. The OrderPaymentModal needs the richer
   * `StorePaymentMethod[]` shape, so we expose a converter (see
   * `storePaymentMethodsForModal()`) rather than mutate the signal type —
   * keeps the catalog consumer-readable and avoids a parallel cache.
   */
  paymentMethodsCatalog = signal<CanonicalPaymentMethod[]>([]);

  // Cash Register
  cashRegisterEnabled = signal(false);
  activeSession = signal<CashRegisterSession | null>(null);
  showSessionOpenModal = signal(false);
  showSessionCloseModal = signal(false);
  showCashMovementModal = signal(false);
  showSessionDetailModal = signal(false);
  /** QUI-1378 — cierre al que se vuelve desde una orden (ya no es la caja activa). */
  readonly returnedSession = signal<CashRegisterSession | null>(null);
  showAISummaryModal = signal(false);
  closedSessionIdForSummary = signal<number | null>(null);

  // Schedule
  showScheduleModal = signal(false);

  /** Key of the current day (e.g. 'monday') based on store timezone */
  get todayKey(): string {
    const days = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ];
    try {
      const now = new Date(
        new Date().toLocaleString('en-US', { timeZone: this.storeTimezone() }),
      );
      return days[now.getDay()];
    } catch {
      return days[new Date().getDay()];
    }
  }

  get todaySchedule(): BusinessHours | null {
    const hours = this.businessHours()[this.todayKey];
    if (!hours) return null;
    return hours;
  }

  get isTodayClosed(): boolean {
    const schedule = this.todaySchedule;
    if (!schedule) return true;
    if (schedule.blocks && schedule.blocks.length > 0) {
      return schedule.blocks.every(b => b.open === 'closed' || b.close === 'closed');
    }
    return !schedule.open || !schedule.close || schedule.open === 'closed' || schedule.close === 'closed';
  }

  // Customer Queue
  queueEnabled = signal(false);
  queueCount = signal(0);
  openInQueueMode = signal(false);

  // Booking desde POS
  showReservationModal = signal(false);
  pendingBookingProduct = signal<any>(null);
  // QUI-970: in-flight flag for async station persists — drives the
  // scheduler modal's Confirm disable so double clicks can't duplicate.
  stationPersistBusy = signal(false);
  pendingBookingVariant = signal<any>(null);

  // Quotation mode
  isQuotationMode = signal(false);
  editingQuotationId = signal<string | null>(null);

  // Layaway mode
  isLayawayMode = signal(false);
  showLayawayConfigModal = signal(false);

  // Mobile detection signal
  isMobile = signal(false);

  // Tablet detection (md breakpoint: 768px-1023px) - for sidebar synchronization
  isTablet = signal(false);

  // Store settings for schedule validation
  enableScheduleValidation = signal(false);
  businessHours = signal<Record<string, BusinessHours>>({});

  // Admin bypass for schedule validation
  isAdmin = signal(false);
  canBypassSchedule = signal(false);
  scheduleStatusChecked = signal(false);

  // Schedule UI State
  isOutOfHours = signal(false);
  isActuallyOutOfHours = signal(false);
  nextOpenTime = signal<string | undefined>(undefined);
  outOfHoursMessage = signal<string | undefined>(undefined);
  scheduleHandledByBackend = signal(false);
  storeTimezone = signal('America/Bogota');

  // Store domain for QR URL construction
  private storeDomainHostname: string | null = null;
  private posSettingsHydrationRequested = false;
  /** The login copy lacks POS sections and waits for the read on open. */
  private posSettingsMissing = false;
  private queueSubscriptionInitialized = false;
  private cashRegisterSessionInitialized = false;
  private validatedAdoptedOrderId: number | null = null;

  private destroyRef = inject(DestroyRef);
  private cartService = inject(PosCartService);
  protected readonly saleReplacement = inject(PosSaleReplacementService);
  /** QUI-1341 — frena el cobro; una cotización, un plan separé o una edición no reemplazan. */
  readonly replacedSaleUnread = computed<boolean>(
    () =>
      !this.isQuotationMode() &&
      !this.isLayawayMode() &&
      !this.isEditMode() &&
      this.saleReplacement.isUnread(this.cartService.cartState()),
  );
  /** Lee la venta por reemplazar: al entrar, al volver y con «Reintentar». */
  private readRequestedSale?: (orderId: number) => void;
  private barcodeService = inject(PosBarcodeService);
  private productService = inject(PosProductService);

  /**
   * Both desktop and mobile templates render an `app-pos-product-selection`
   * (one hidden by CSS), so we query all instances and drive whichever is
   * currently connected. We reuse the child's existing public add-to-cart /
   * variant-selection methods so stock validation, variant mapping, sourcing
   * fallback and success/error toasts stay consistent with a manual tap.
   */
  /** Desktop cart and mobile cart modal: both own the existing booking scheduler. */
  private readonly desktopCart = viewChild(PosCartComponent);
  private readonly mobileCartModal = viewChild(PosCartModalComponent);

  private readonly productSelectionList = viewChildren(
    PosProductSelectionComponent,
  );

  /**
   * CP-pos-checkout-enter-focus — el auto-focus del buscador ya no es automático
   * al cerrar modales ni al iniciar la vista; se activa justo cuando el usuario
   * intenta escribir una letra o número en la vista principal del POS.
   * (Excepción única: la entrada al POS, ver `focusSearchOnEntry`.)
   */
  private focusSearchSoon(): void {
    // Intencionalmente no-op: el auto-focus del buscador no es automático al cerrar
    // modales ni al iniciar la vista; el foco se activa bajo demanda al teclear.
  }

  /**
   * R7/R8 — al entrar al POS el foco queda en el buscador (escáner) para que el
   * teclado funcione sin clic previo. Solo esa vez y solo con puntero fino
   * (escritorio): en tablet táctil enfocar un input abriría el teclado virtual.
   * Después el foco sigue bajo demanda (`handleTypeToSearch`) y el Enter con el
   * foco en la vista ya abre el cobro (`handleCheckoutShortcut`).
   */
  private focusSearchOnEntry(): void {
    if (typeof window === 'undefined' || !window.matchMedia?.('(pointer: fine)').matches) return;
    setTimeout(() => {
      if (!this.hasAnyModalOpen()) this.visibleProductSelection()?.focusSearch();
    }, POS_SEARCH_REFOCUS_DELAY_MS);
  }
  private customerService = inject(PosCustomerService);
  private priceTierCache = inject(PriceTierCacheService);
  private vexiPos = inject(VexiPosBridgeService);
  private vexiHosts = inject(VexiUiHostRegistry);
  private vexiUiContext = inject(VexiUiContextService);
  private paymentService = inject(PosPaymentService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private router = inject(Router);
  private store = inject(Store);
  private route = inject(ActivatedRoute);
  private posOrderService = inject(PosOrderService);
  private ordersService = inject(StoreOrdersService);
  private settingsService = inject(StoreSettingsService);
  private quotationsService = inject(QuotationsService);
  private layawayService = inject(LayawayApiService);
  private cashRegisterService = inject(PosCashRegisterService);
  private queueService = inject(PosQueueService);
  private authFacade = inject(AuthFacade);
  private taxesService = inject(TaxesService);
  private currencyService = inject(CurrencyFormatService);
  // protected: el template referencia isRestaurantMode()/hasOpenTableSession()
  // directamente (bindings del footer móvil + @defer de los modales de Fase H).
  protected restaurantIntegration = inject(PosRestaurantIntegrationService);
  // Phase D.3 — settings facade + payment catalog are read-only inputs here.
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly sellerCode = inject(PosSellerCodeService);
  private readonly customerLocations = inject(CustomerLocationsService);
  readonly showQuoteLocationModal = signal(false);
  readonly quoteLocations = signal<CustomerAddressPickerAddress[]>([]);
  readonly quoteLocationId = signal<number | null>(null);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  private readonly paymentMethodsCatalogService = inject(
    PaymentMethodsCatalogService,
  );
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  // CP-DTLP Phase E.2 — disparador POS del tiquete de despacho (cadena
  // explícita al cierre de venta, defense-in-depth del `maybeAutoPrint`).
  private readonly dispatchTicketPrint = inject(DispatchTicketPrintService);

  readonly canCreateCustomItems = computed(() =>
    this.hasPermission('store:pos:custom_items:create'),
  );
  readonly canOverridePrices = computed(() =>
    this.hasPermission('store:pos:price_override'),
  );

  /**
   * PSVERSION0001 paso 1 — bloque "Cajero: X (Rol · POS-01)" del header
   * Stitch, con datos reales de sesión: nombre del AuthFacade, rol
   * principal con etiqueta corta ES y código de la caja del turno activo
   * (`null` sin sesión abierta: el template omite el terminal).
   */
  readonly cashierName = computed(() => {
    // El selector solo lee camelCase; el login devuelve snake_case
    // (misma resolución que user-dropdown: first_name + last_name).
    const fromSelector = this.authFacade.userName();
    if (fromSelector) return fromSelector;
    const u = this.authFacade.user() as any;
    const full = [u?.first_name ?? u?.firstName, u?.last_name ?? u?.lastName]
      .filter(Boolean)
      .join(' ');
    return full || u?.name || u?.email || 'Cajero';
  });
  readonly cashierAvatarUrl = computed(
    () => (this.authFacade.user() as any)?.avatar_url ?? null,
  );
  readonly cashierInitials = computed(() =>
    this.cashierName()
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((word: string) => word[0])
      .join('')
      .toUpperCase(),
  );
  readonly cashierRoleLabel = computed(() =>
    PosComponent.roleLabel(this.authFacade.userRole()),
  );
  readonly cashierTerminal = computed(
    () =>
      this.activeSession()?.register?.code ||
      this.activeSession()?.register?.name ||
      null,
  );
  /**
   * PSVERSION0001 paso 7b F3 — tooltip con la identidad completa del
   * cajero. El bloque visible compacta a ≤1536px (rol/terminal ocultos)
   * porque a 1280 con cliente el nombre colapsaba a ancho 0.
   */
  readonly cashierFullTitle = computed(() => {
    const terminal = this.cashierTerminal();
    return `${this.cashierName()} (${this.cashierRoleLabel()}${terminal ? ` · ${terminal}` : ''})`;
  });

  private static roleLabel(role: string | null): string {
    switch ((role ?? '').toLowerCase()) {
      case 'super_admin':
        return 'Super Admin';
      case 'admin':
        return 'Admin';
      case 'owner':
        return 'Dueño';
      case 'manager':
        return 'Gerente';
      case 'supervisor':
        return 'Supervisor';
      case 'cashier':
        return 'Cajero';
      case 'employee':
        return 'Empleado';
      case 'carrier':
        return 'Repartidor';
      default:
        return role ? role : 'Cajero';
    }
  }

  /** QUI-1492 — tarjeta de fidelidad en la venta. */
  protected readonly loyalty = inject(LoyaltyCounterService);
  protected readonly posLoyalty = inject(PosLoyaltyService);
  private readonly loyaltyWindow = viewChild(LoyaltyCardWindowComponent);

  constructor() {
    afterNextRender(() => this.focusSearchOnEntry());

    this.loyalty.load();
    const addReward = (product_id: number, variant_id: number | null) =>
      this.addLoyaltyProduct(product_id, variant_id);
    this.posLoyalty.addProduct = addReward;
    this.destroyRef.onDestroy(() => {
      if (this.posLoyalty.addProduct === addReward) this.posLoyalty.addProduct = null;
    });

    // QUI-1224 — venta cobrada, guardada o vaciada: la siguiente orden empieza
    // con el encabezado en blanco.
    let hadItems = false;
    effect(() => {
      const hasItems = this.cartItems().length > 0;
      const table = this.tableLayout();
      untracked(() => {
        if (table && hadItems && !hasItems) {
          this.saleType.set(null);
          this.preferredPaymentMethodId.set(null);
          this.sellerCode.clear();
        }
        hadItems = hasItems;
      });
    });

    // QUI-1288 — de vuelta de una orden abierta desde el detalle de la sesión
    // de caja: se reabre el detalle cuando la sesión activa es esa.
    const returnSessionId = signal(takeCashSessionReturnParam());
    effect(() => {
      const id = returnSessionId();
      if (id != null && this.activeSession()?.id === id) {
        untracked(() => {
          returnSessionId.set(null);
          this.showSessionDetailModal.set(true);
        });
      }
    });
    // QUI-1378 — si la orden se abrió desde el resumen del cierre, la caja ya no
    // está activa: se vuelve a ese mismo cierre.
    const closedId = untracked(returnSessionId);
    if (closedId != null) {
      this.cashRegisterService
        .getSessionDetail(closedId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (session) => {
            if (session?.status !== 'closed') return;
            returnSessionId.set(null);
            this.returnedSession.set(session);
            this.showSessionDetailModal.set(true);
          },
          error: () => undefined,
        });
    }

    // Vexi reaches the POS through this handle while the screen is mounted.
    // Registering here rather than letting the command service query the URL
    // means "is the POS open" is answered by the component's own lifetime —
    // the two disagree during a route transition, and an item added to a
    // screen that is tearing down is silently lost.
    this.vexiPos.register(this);
    this.destroyRef.onDestroy(() => this.vexiPos.unregister(this));

    // Registered on the generic registry too, through an adapter rather than by
    // implementing the interface on the component. The POS already owns method
    // names like `refresh`, and the adapter keeps the two contracts from
    // colliding while still exposing what the generic commands need — chiefly
    // `ui_read_screen`, so "cóbrame esto" has a referent while the person is
    // looking at the cart.
    this.vexiHosts.register(this.vexiHostAdapter);
    this.destroyRef.onDestroy(() =>
      this.vexiHosts.unregister(this.vexiHostAdapter),
    );

    // QUI-1332 — antes de recargar por una versión nueva: el carrito se conserva solo
    // (PosCartService); lo que vive en esta pantalla se avisa.
    this.destroyRef.onDestroy(
      inject(UnsavedWorkService).register({
        hasWork: () => this.unsavedOnReload() !== null,
        preserve: () => this.unsavedOnReload(),
      }),
    );

    // The cart travels with every turn as prompt context, not as a tool result.
    // `ui_pos_read_cart` is a `clientSide` tool, so the browser runs it and the
    // server never learns the answer — for a *read* that is the whole point of
    // the call, which left Vexi asked "¿qué llevo?" with nothing to say. The
    // context channel and its backend renderer (`buildUiContext`) already
    // existed and simply had no producer; this is it. Pushed from an effect so
    // the snapshot is current at send time, and cleared on destroy because a
    // cart reported from a screen the user already left is worse than none.
    // División financiera: el objeto de la orden no siempre trae
    // `active_financial_split_id` (mesa abierta, orden guardada), así que se
    // consulta una vez por orden y al abrir/cerrar el modal de cuentas.
    effect(() => {
      const orderId = this.splitSourceOrderId();
      this.showSplitAccounts();
      if (!orderId || !this.restaurantIntegration.isRestaurantMode()) return;
      this.restaurantIntegration
        .getFinancialSplit(orderId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (result) => {
            if (this.splitSourceOrderId() === orderId) {
              this.splitProbe.set({ orderId, active: !!result?.split_group_id });
            }
          },
          error: () => undefined,
        });
    });

    effect(() => {
      const summary = this.cartSummary();
      const customer = this.selectedCustomer();
      this.vexiUiContext.contribute('pos', {
        pos: {
          item_count: this.cartItems().length,
          total: summary.total,
          customer: customer
            ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() ||
              null
            : null,
        },
      });
    });
    this.destroyRef.onDestroy(() => this.vexiUiContext.clear('pos'));

    this.checkMobile();
    this.setupSubscriptions();
    this.loadStoreSettings();
    this.checkEditMode();
    // The cart can hydrate AFTER checkEditMode's initial queryParams emission.
    // Observe the linked id itself so a cancelled order left in the root POS
    // cart by another screen is cleared even on a fresh /admin/pos visit.
    effect(() => {
      const linkedId = this.cartService.cartState().linkedOrderId;
      if (linkedId == null) {
        this.validatedAdoptedOrderId = null;
        return;
      }
      if (
        this.route.snapshot.queryParamMap.has('editOrder') ||
        this.validatedAdoptedOrderId === linkedId
      ) return;
      this.validatedAdoptedOrderId = linkedId;
      this.ordersService.getOrderById(String(linkedId))
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (response: any) => {
            const order: Order = response?.data ?? response;
            if (
              this.cartService.getCurrentState().linkedOrderId === linkedId &&
              ['cancelled', 'refunded', 'finished'].includes(order?.state)
            ) {
              this.resetEditState();
              this.cartService.clearCartAfterCompletedSale()
                .pipe(takeUntilDestroyed(this.destroyRef))
                .subscribe();
              this.toastService.info(
                `La orden #${order.order_number ?? linkedId} ya no se puede editar. Inicia una venta nueva.`,
              );
            }
          },
          error: () => { this.validatedAdoptedOrderId = null; },
        });
    });
    this.setupOrderEditEnd();
    this.setupSavedOrderGuard();
    this.checkQuotationMode();
    this.checkLayawayMode();
    this.checkCustomerParam();
    this.setupSaleReplacement();
    this.validateScheduleOnInit();
    this.loadTaxCategories();

    this.store
      .select(selectUserDomainHostname)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((hostname) => {
        this.storeDomainHostname = hostname;
      });

    this.paymentService.sessionRequired$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.showSessionOpenModal.set(true);
      });

    // Barcode scanner: PosBarcodeService gates emission behind the
    // `barcode_scanner.enabled` setting, so scans$ only fires when the feature
    // is enabled. We subscribe once and route each scan into the existing
    // add-to-cart flow.
    this.barcodeService.scans$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((code) => this.handleBarcodeScan(code));

    effect(() => {
      const serviceSession = this.cashRegisterService.activeSession();
      this.activeSession.set(serviceSession);
    });
  }

  /** QUI-1332 — lo que una recarga borraría de esta pantalla, en palabras del cajero. */
  private unsavedOnReload(): string | null {
    if (this.showCheckoutModal() || this.chargeModalOpen() || this.showSplitAccounts()) {
      return 'el cobro que tienes abierto';
    }
    if (this.showReservationModal()) return 'la reserva que estás agendando';
    if (this.editingQuotationId() && this.cartItems().length > 0) {
      return 'los cambios de la cotización que estás editando';
    }
    return null;
  }

  @HostListener('window:resize')
  onResize(): void {
    this.checkMobile();
  }

  private checkMobile(): void {
    const width = window.innerWidth;
    this.isMobile.set(width < 768);
    // Tablet range: 768px - 1023px (where sidebar can be collapsed/expanded)
    this.isTablet.set(width >= 768 && width < 1024);
  }

  @HostListener('window:keydown', ['$event'])
  onWindowKeydown(event: KeyboardEvent): void {
    this.handleTypeToSearch(event);
    this.handleCheckoutShortcut(event);
    if (this.tableLayout()) this.handleDocumentShortcut(event);
  }

  /** QUI-1224 — vender sin mouse en la vista en tabla. Con una ventana abierta manda la ventana. */
  private handleDocumentShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || !DOCUMENT_SHORTCUT_KEYS.has(event.key)) return;
    // F9 mientras se guarda un precio: la orden lo atiende cuando termina.
    const waitsForSave = event.key === 'F9' && this.cartService.loading();
    if (this.hasAnyModalOpen(waitsForSave)) return;
    if (event.key === 'F2') {
      event.preventDefault();
      this.documentSearch()?.openPicker();
      return;
    }
    if (this.documentView()?.handleShortcut(event)) event.preventDefault();
  }

  /**
   * R7 — Enter 1 de la venta rápida: con productos en el carrito y sin modales,
   * Enter sobre la vista del POS (nada enfocado, buscador vacío o con el texto
   * que ya agregó un producto) abre el cobro. El Enter del escáner (ya
   * atendido), una tecla sostenida, el texto nuevo que se está escribiendo y
   * los botones o tarjetas enfocados conservan su propio significado. Solo
   * cuando el carrito ofrece «Cobrar»: nunca en Cotización, Plan Separé ni
   * mientras se está cobrando.
   */
  private handleCheckoutShortcut(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.repeat || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    // QUI-1224 — en la tabla espera lo que se está guardando y la lista de precios, como F9.
    const saleDocument = this.tableLayout() ? this.documentView() : undefined;
    const waitsForSave = !!saleDocument && this.cartService.loading();
    if (this.isEmpty || this.hasAnyModalOpen(waitsForSave)) return;
    if (this.isQuotationMode() || this.isLayawayMode() || this.isCharging()) return;
    const consumed = this.visibleProductSelection()?.consumedQuery() ?? null;
    if (!isCheckoutShortcutTarget(event.target, consumed)) return;
    event.preventDefault();
    if (saleDocument) saleDocument.proceedToPayment();
    else this.onCheckout();
  }

  /**
   * Auto-focus inteligente bajo demanda: enfoca el buscador de productos del POS
   * solo cuando el usuario teclea una letra o número en la vista principal,
   * garantizando que NINGÚN modal abierto (nota, cupón, cliente, caja, cobro, etc.)
   * ni ningún input/textarea activo pierda su funcionalidad de escritura.
   */
  private handleTypeToSearch(event: KeyboardEvent): void {
    // 1. Teclas modificadoras (Ctrl, Alt, Meta/Cmd) no son escritura de texto
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    // 2. Solo caracteres imprimibles de longitud 1
    if (!event.key || event.key.length !== 1) {
      return;
    }

    // 3. Validar estrictamente letras (con acentos/ñ) y números Unicode
    if (!/^[\p{L}\p{N}]$/u.test(event.key)) {
      return;
    }

    // 4. Si el foco actual ya está en un elemento editable, permitir la escritura nativa
    const active =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable)
    ) {
      return;
    }

    // 5. OJO REQUISITO CRÍTICO: Sin modales abiertos (nota, cupón, cliente, caja, cobro, etc.)
    if (this.hasAnyModalOpen()) {
      return;
    }

    // 6. Verificar que el target del evento no esté dentro de un diálogo o modal
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        '[role="dialog"], [aria-modal="true"], app-modal, .modal-content, .modal-overlay, dialog',
      )
    ) {
      return;
    }

    // 7. Si el target es editable, no interferir
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }

    // 8. Buscar la instancia visible de catálogo (desktop o móvil) y enfocar con el carácter inicial
    const targetChild = this.visibleProductSelection();
    if (targetChild) {
      event.preventDefault();
      targetChild.focusSearch(event.key);
    }
  }

  /** Instancia visible del catálogo (desktop o móvil); la primera si ninguna lo está. */
  private visibleProductSelection(): PosProductSelectionComponent | undefined {
    const children = this.productSelectionList();
    return children.find((c) => c?.isVisible()) ?? children[0];
  }

  private hasAnyModalOpen(ignoreLoading = false): boolean {
    // Señales de modales en el shell POS:
    if (
      this.showCartModal() ||
      this.customItemModalOpen() ||
      this.showCustomerModal() ||
      this.showCheckoutModal() ||
      this.showOrderConfirmation() ||
      this.showSessionOpenModal() ||
      this.showSessionCloseModal() ||
      this.showAISummaryModal() ||
      this.showCashMovementModal() ||
      this.showSessionDetailModal() ||
      this.showScheduleModal() ||
      this.showReservationModal() ||
      this.showLayawayConfigModal() ||
      this.kitchenConfirmOpen() ||
      this.chargeModalOpen() ||
      (!ignoreLoading && this.loading())
    ) {
      return true;
    }

    // Selector de adiciones: vive en el catálogo y no usa app-modal.
    if (this.productSelectionList().some((c) => c.optionSelector() !== null)) {
      return true;
    }

    // Inspección en el DOM para modales hijos o modales globales:
    if (typeof document !== 'undefined') {
      // Modales con app-modal (notas de orden, notas de ítem, cupones, etc.)
      if (document.querySelector('app-modal > div')) {
        return true;
      }
      // Overlays abiertos en móvil o desktop
      if (
        document.querySelector(
          '.modal-overlay.open, .modal-content.open, .modal.open, .modal.show, .app-dialog-backdrop, .app-dialog-panel, dialog[open]',
        )
      ) {
        return true;
      }
      // Bloqueo de scroll global en body (activado por ModalComponent)
      if (document.body && document.body.style.overflow === 'hidden') {
        return true;
      }
    }

    return false;
  }

  /**
   * Valida el horario de atención al iniciar el componente
   * Usa el endpoint del backend para obtener el estado con info de admin
   */
  private validateScheduleOnInit(): void {
    this.settingsService
      .getScheduleStatus()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response?.success && response?.data) {
            const status = response.data;
            this.isAdmin.set(status.isAdmin || false);
            this.canBypassSchedule.set(status.canBypass || false);
            this.scheduleStatusChecked.set(true);
            this.scheduleHandledByBackend.set(true);

            if (!status.isWithinBusinessHours && !this.canBypassSchedule()) {
              this.isOutOfHours.set(true);
              this.isActuallyOutOfHours.set(true);
              this.nextOpenTime.set(status.nextOpenTime);
              this.outOfHoursMessage.set(status.message);
            } else if (
              !status.isWithinBusinessHours &&
              this.canBypassSchedule()
            ) {
              this.isActuallyOutOfHours.set(true);
              this.showAdminScheduleWarning(status.message ?? '');
            } else {
              this.isActuallyOutOfHours.set(false);
            }
          }
        },
        error: (err) => {
          console.error('Error validating schedule:', err);
          this.scheduleStatusChecked.set(true);
        },
      });
  }

  goToSettings(): void {
    this.router.navigate(['/admin/settings/general/venta'], { fragment: 'section-hours' });
  }

  goToDashboard(): void {
    this.router.navigate(['/admin/dashboard']);
  }

  /**
   * Muestra warning para admins (info nada más)
   */
  private showAdminScheduleWarning(message: string): void {
    this.toastService.info(
      message ||
        'Fuera de horario de atención. Tienes acceso de administrador.',
      'Horario de Atención',
      8000,
    );
  }

  private setupSubscriptions(): void {
    toObservable(this.cartService.cartState)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((cartState: CartState) => {
        this.cartState.set(cartState);
      });

    this.cartService.customer
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((customer: PosCustomer | null) => {
        this.selectedCustomer.set(customer);
        this.onCustomerTierContext(customer);
      });

    toObservable(this.cartService.loading)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((loading: boolean) => {
        this.loading.set(Boolean(loading));
      });
  }

  private loadTaxCategories(): void {
    this.taxesService
      .getTaxCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (taxCategories) => this.taxCategories.set(taxCategories || []),
        error: () => this.taxCategories.set([]),
      });
  }

  /**
   * S6: al elegir, cambiar o quitar el cliente se consulta su tarifa
   * preferencial y, si hay líneas que la aceptan (o que llevan la del cliente
   * anterior), se pregunta. Un cliente que no eligió el cajero (carrito
   * restaurado, orden cargada) solo registra la tarifa sin preguntar.
   */
  private onCustomerTierContext(customer: PosCustomer | null): void {
    const selections = this.cartService.customerSelectionCount();
    const chosenByCashier = selections !== this.seenCustomerSelections;
    this.seenCustomerSelections = selections;
    const id = customer?.id && customer.id > 0 ? Number(customer.id) : null;
    if (id === this.lastTierCustomerId) return;
    this.lastTierCustomerId = id;
    const previousTier = this.customerTier();

    (id ? this.customerService.getCustomerPriceTier(id) : rxjsOf(null))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((tier) => {
        if (this.lastTierCustomerId !== id) return; // otro cliente ya llegó
        this.customerTier.set(tier);
        if (!chosenByCashier) return;
        this.customerTierPromptState.set(
          customerTierPrompt({
            items: this.cartService.getCurrentState().items,
            previousTier,
            nextTier: tier,
            canApplyTier: this.hasPermission(
              'store:products:apply_pricing_tier',
            ),
          }),
        );
      });
  }

  /** "No aplicar": las líneas siguen con la tarifa del cliente anterior. */
  onCustomerTierDismissed(): void {
    this.customerTierPromptState.set(
      followUpRestorePrompt(this.customerTierPromptState(), []),
    );
  }

  onCustomerTierConfirmed(itemIds: string[]): void {
    const prompt = this.customerTierPromptState();
    this.customerTierPromptState.set(null);
    if (!prompt || itemIds.length === 0) return;
    this.applyCustomerTierPrompt(prompt, itemIds).subscribe();
  }

  /**
   * Acceso desde la orden (botón junto al cliente del carrito): vuelve a leer
   * la tarifa del cliente, por si cambió, y la aplica a todas las líneas
   * elegibles que aún no la llevan con el mismo flujo del aviso.
   */
  onApplyCustomerTier(): void {
    const id = this.lastTierCustomerId;
    if (!id || this.applyingCustomerTier) return;
    this.applyingCustomerTier = true;
    this.customerService
      .getCustomerPriceTier(id)
      .pipe(
        switchMap((tier) => {
          if (this.lastTierCustomerId !== id) return rxjsOf(null);
          if (!tier) {
            this.toastService.error('El cliente ya no tiene una tarifa asignada');
            return rxjsOf(null);
          }
          this.customerTier.set(tier);
          const prompt = customerTierPrompt({
            items: this.cartService.getCurrentState().items,
            previousTier: null,
            nextTier: tier,
            canApplyTier: this.hasPermission(
              'store:products:apply_pricing_tier',
            ),
          });
          if (!prompt) {
            this.toastService.info(
              `La tarifa "${tier.name}" ya está aplicada a toda la orden`,
            );
            return rxjsOf(null);
          }
          return this.applyCustomerTierPrompt(
            prompt,
            prompt.lines.map((line) => line.itemId),
          );
        }),
        finalize(() => (this.applyingCustomerTier = false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
  }

  /**
   * Aplica (o restaura) la tarifa del aviso a `itemIds`, verificando que siga
   * activa, y avisa con el toast. Compartido por el aviso y el acceso desde la
   * orden. Los errores se informan aquí y no se propagan.
   */
  private applyCustomerTierPrompt(
    prompt: CustomerTierPrompt,
    itemIds: string[],
  ): Observable<unknown> {
    const followUp = followUpRestorePrompt(prompt, itemIds);
    // Un precio escrito mientras se consulta la tarifa manda sobre ella.
    const since = this.cartService.getCurrentState().items;

    const tier$: Observable<PriceTier | null | undefined> =
      prompt.mode === 'restore'
        ? rxjsOf(null)
        : this.priceTierCache
            .getActiveTiers()
            .pipe(
              map(
                (tiers) =>
                  tiers.find((tier) => tier.id === prompt.tier.id) ?? undefined,
              ),
            );

    return tier$.pipe(
      switchMap((tier) => {
        if (tier === undefined) {
          throw new Error(`La tarifa ${prompt.tier.name} ya no está activa`);
        }
        return this.cartService.applyTierToCartItems(itemIds, tier, since);
      }),
      tap(() => {
        this.toastService.success(
          prompt.mode === 'restore'
            ? 'Precio regular restaurado'
            : `Tarifa "${prompt.tier.name}" aplicada a ${itemIds.length} producto(s)`,
        );
        this.documentView()?.onCustomerTierApplied(
          prompt.mode === 'restore' ? null : prompt.tier.id,
        );
        if (followUp) this.customerTierPromptState.set(followUp);
      }),
      catchError((error: Error) => {
        this.toastService.error(
          error?.message || 'No se pudo aplicar la tarifa del cliente',
        );
        return EMPTY;
      }),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  private hasPermission(permission: string): boolean {
    const permissions = this.authFacade.userPermissions();
    const roles = this.authFacade.userRoles();
    return (
      permissions.includes(permission) ||
      roles.includes('super_admin') ||
      roles.includes('SUPER_ADMIN')
    );
  }

  get isEmpty(): boolean {
    return !this.cartState() || this.cartState()!.items.length === 0;
  }

  onOpenCustomerModal(): void {
    this.editingCustomer.set(null);
    this.showCustomerModal.set(true);
  }

  /**
   * QUI-1085 — open the customer modal in edit mode with the record read
   * fresh from the server (`GET /store/customers/:id`), so the form never
   * starts from a stale or partial in-memory copy (e.g. without fiscal data).
   */
  onEditCustomer(): void {
    const current = this.cartState()?.customer ?? this.selectedCustomer();
    if (!current || this.editCustomerLoading()) return;
    this.editCustomerLoading.set(true);
    this.customerService
      .lookupCustomerById(current.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result) => {
        this.editCustomerLoading.set(false);
        if (result.status === 'found') {
          this.openInQueueMode.set(false);
          this.editingCustomer.set({
            ...result.customer,
            preferred_address_id: current.preferred_address_id,
            queueEntryId: current.queueEntryId,
            fromQueue: current.fromQueue,
          });
          this.showCustomerModal.set(true);
        } else if (result.status === 'not_found') {
          this.toastService.error('Este cliente ya no existe en la tienda.');
        } else {
          this.toastService.error(
            'No se pudo cargar el cliente. Intenta de nuevo.',
          );
        }
      });
  }

  onClearCustomer(): void {
    this.customerService.clearSelectedCustomer();
    this.cartService
      .setCustomer(null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.toastService.info('Cliente removido de la venta');
      });
  }

  onCustomerModalClosed(): void {
    this.showCustomerModal.set(false);
    this.editingCustomer.set(null);
    this.openInQueueMode.set(false);
    this.focusSearchSoon();
  }

  onCustomerCreated(customer: PosCustomer): void {
    this.customerService.selectCustomer(customer);
    this.cartService
      .setCustomer(customer)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.showCustomerModal.set(false);
        this.toastService.success('Cliente agregado correctamente');
        this.focusSearchSoon();
      });
  }

  onCustomerUpdated(customer: PosCustomer): void {
    this.customerService.selectCustomer(customer);
    this.cartService
      .setCustomer(customer)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.showCustomerModal.set(false);
        this.toastService.success('Cliente actualizado correctamente');
        this.focusSearchSoon();
      });
  }

  onCustomerSelected(customer: PosCustomer): void {
    this.customerService.selectCustomer(customer);
    this.cartService
      .setCustomer(customer)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.showCustomerModal.set(false);
        this.toastService.success('Cliente asignado correctamente');
        this.focusSearchSoon();
      });
  }

  onPaymentCustomerSelected(customer: PosCustomer): void {
    // Customer selected from the payment modal's internal selector
    this.customerService.selectCustomer(customer);
    this.cartService
      .setCustomer(customer)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.toastService.success('Cliente asignado correctamente');
      });
  }

  /** QUI-1255 — edición rápida del cliente desde el checkout: refresca la venta sin perder carrito ni pasos. */
  onPaymentCustomerUpdated(customer: PosCustomer): void {
    this.refreshSaleCustomer(customer, () =>
      this.toastService.success('Datos del cliente actualizados'),
    );
  }

  /**
   * QUI-1255 — los datos principales se guardaron y la dirección de facturación
   * no: la venta se refresca igual, sin aviso verde. El formulario sigue abierto
   * con su propio mensaje y dos señales opuestas a la vez confundirían.
   */
  onPaymentCustomerPartiallyUpdated(customer: PosCustomer): void {
    this.refreshSaleCustomer(customer);
  }

  private refreshSaleCustomer(customer: PosCustomer, onRefreshed?: () => void): void {
    this.customerService.selectCustomer(customer);
    this.cartService
      .setCustomer(customer)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => onRefreshed?.());
  }

  /**
   * Bug 1 (Fase K): a table session was opened from inside the payment
   * modal. The integration service already updated its
   * `currentTableSession` signal inside `openTableSession`; we only
   * need to mirror the tableId on the local payment state so the next
   * open of the modal keeps it.
   */
  onPaymentTableSessionOpened(result: any): void {
    const tableId = result?.session?.table_id ?? null;
    if (tableId != null) {
      this.paymentTableId.set(tableId);
    }
  }

  onProductSelected(product: any): void {}

  onProductAddedToCart(event: { product: any; quantity: number }): void {
    // Toast is already handled in the child component
    this.documentView()?.onProductAdded(event.product.id);
  }

  /**
   * Etiqueta de balanza (peso variable): solo se intenta cuando el barcode
   * exacto no encontró nada y la tienda activó balanza + etiquetas variables.
   * Cualquier fallo cae al toast histórico de "Producto no encontrado".
   */
  private tryVariableBarcodeFallback(
    code: string,
    child: PosProductSelectionComponent,
  ): void {
    const notFound = () =>
      this.toastService.warning(`Producto no encontrado: ${code}`);
    const pos = this.settingsFacade.pos();
    const variable = pos?.barcode_scanner?.variable_barcodes;
    if (!variable?.enabled || !pos?.scale?.enabled) {
      notFound();
      return;
    }
    const resolved = resolveVariableBarcode(code, variable.formats ?? []);
    if (!resolved.ok) {
      notFound();
      return;
    }
    this.productService
      .getWeightProductByScaleCode(resolved.productCode)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((weightProduct: Product | null) => {
        if (!weightProduct) {
          notFound();
          return;
        }
        this.visibleProductSelection()?.showScannedProduct(weightProduct.name);
        void child.addWeightProductWithKnownWeight(
          weightProduct,
          resolved.weightKg,
        );
      });
  }

  /**
   * Handle a completed barcode scan: resolve the product/variant by barcode and
   * route it through the product-selection child's existing add-to-cart flow.
   *
   * Resolution:
   * - Product not found -> warning toast.
   * - Product without variants -> add directly (child.onAddToCart, quantity 1).
   * - Product with variants:
   *   - A variant's barcode matches the scan -> add THAT exact variant via the
   *     child's onVariantSelected (full stock/sourcing/toast path).
   *   - The scan hit the product-level barcode of a variant-based product
   *     (no variant matches) -> reuse child.onAddToCart, which opens the
   *     existing variant-selection modal so the cashier picks the variant.
   *
   * Stock validation, variant mapping and toasts are all owned by the child's
   * methods; we never reimplement cart logic here.
   *
   * The scanner's digits land in the catalog search box (type-to-search focuses
   * it on the first key) and find nothing. Once the scan resolves to a product,
   * the visible catalog shows that product by name instead; the text stays
   * selected so the next scan replaces it.
   */
  private handleBarcodeScan(code: string): void {
    // Defensive gate: scans$ already only fires when enabled, but guard anyway.
    if (!this.barcodeService.enabled()) {
      return;
    }
    this.addByBarcode(code);
  }

  /**
   * QUI-1224 — código leído en la vista en tabla con el lector apagado: entra
   * igual que una lectura. Si nadie tiene ese código quedan los resultados de
   * la búsqueda, como con cualquier texto.
   */
  onDocumentCodeEntered(code: string): void {
    const search = this.documentSearch();
    if (!search) return;
    this.addByBarcode(code, {
      settled: () => search.codeSettled(),
      showsCode: () => search.holdsCode(code),
    });
  }

  addByBarcode(
    code: string,
    typed?: { settled: () => void; showsCode: () => boolean },
  ): void {
    const settled = () => typed?.settled();
    // QUI-1492 — la tarjeta de fidelidad elige al cliente; no es un producto.
    const loyaltyWindow = isLoyaltyCardCode(code) ? this.loyaltyWindow() : undefined;
    if (loyaltyWindow) {
      void loyaltyWindow.read(code).finally(settled);
      return;
    }
    const child = this.productSelectionList()[0];
    if (!child) {
      settled();
      return;
    }
    // QUI-1006 — "Bodega de la caja" sin caja abierta: el escaneo no agrega
    // nada (ni consulta), igual que tocar un producto.
    if (child.blockedWithoutRegister()) {
      settled();
      return;
    }

    this.productService
      .lookupProductByBarcode(code)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result: BarcodeLookupResult) => {
        if (result.status === 'not_found') {
          if (typed) settled();
          else this.tryVariableBarcodeFallback(code, child);
          return;
        }

        // QUI-1118 — código repetido (datos viejos): no se agrega a ciegas el
        // que la base devuelva primero; el cajero lo elige a mano.
        if (result.status === 'duplicated') {
          this.toastService.error(
            `El código ${code} está repetido en: ${result.matches.join(', ')}. ` +
              'Búscalo por nombre para agregar el correcto y corrige el código en Productos.',
          );
          settled();
          return;
        }

        const product = result.product;

        // Con otra lectura ya entrando en la barra no se le escribe encima.
        if (!typed || typed.showsCode()) {
          this.visibleProductSelection()?.showScannedProduct(product.name);
        }

        const variants = product.product_variants ?? [];

        if (variants.length > 0) {
          const matchedVariant = variants.find(
            (v: PosProductVariant) => v.barcode === code,
          );

          if (matchedVariant) {
            // Exact variant scanned: add one unit of it, without touching the
            // variant selector the cashier may have open.
            void child.onVariantSelected(matchedVariant, product).finally(settled);
            return;
          }

          // Product-level barcode on a variant product: let the child open its
          // existing variant-selection modal so the cashier picks the variant.
          void child.onAddToCart(product).finally(settled);
          return;
        }

        // No variants: reuse the standard add-to-cart path (quantity 1).
        //
        // QUI-648: cuando el código pistoleado es el de una PRESENTACIÓN, el
        // backend devuelve `scanned_price_tier_id` sobre el mismo producto y
        // `onAddToCart` lo agrega con esa presentación ya aplicada. No se
        // ramifica acá a propósito: todo add sigue pasando por el hijo, que es
        // el que valida stock y emite los toasts.
        void child.onAddToCart(product).finally(settled);
      });
  }

  onLoyaltyCardRequested(): void {
    // Sin `onCustomerModalClosed`: devolvería el foco al buscador y la pistola escribiría allá.
    this.showCustomerModal.set(false);
    this.editingCustomer.set(null);
    this.openInQueueMode.set(false);
    this.loyaltyWindow()?.open();
  }

  /** La tarjeta dice de quién es: queda elegido como si lo hubieran buscado. */
  onLoyaltyCustomerPicked(customerId: number): void {
    const current = this.posLoyalty.customer();
    if (current?.id === customerId) {
      this.toastService.info(`Tarjeta de ${current.name} lista en esta venta.`);
      return;
    }
    this.customerService
      .lookupCustomerById(customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result) => {
        if (result.status === 'found') this.onCustomerSelected(result.customer);
        else this.toastService.error('No se pudo cargar el cliente de la tarjeta. Búscalo por su nombre.');
      });
  }

  /** El producto del premio entra por el mismo camino que cualquier otro. */
  private async addLoyaltyProduct(productId: number, variantId: number | null): Promise<void> {
    const child = this.productSelectionList()[0];
    const product: any =
      child && (await firstValueFrom(this.productService.getCatalogProductById(String(productId))));
    if (!child || !product) {
      this.toastService.error('No se pudo cargar el producto del premio. Agrégalo a la venta.');
      return;
    }
    const variant = (product.product_variants ?? []).find(
      (candidate: PosProductVariant) => Number(candidate.id) === variantId,
    );
    await (variant ? child.onVariantSelected(variant, product) : child.onAddToCart(product));
  }

  onClearCart(): void {
    this.cartService
      .clearCart()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Carrito vaciado');
        },
        error: (error: any) => {
          this.loading.set(false);
          this.toastService.error(error.message || 'Error al vaciar carrito');
        },
      });
  }

  /** Vacía el carrito sin cancelar la orden guardada que pudiera tener cargada. */
  private emptyCartKeepingOrder(): void {
    this.clearCartAfterCompletedSale();
    this.toastService.success('Carrito vaciado');
  }

  /** Payment success must never reuse the abandonment path that cancels an adopted order. */
  private clearCartAfterCompletedSale(): void {
    this.cartService
      .clearCartAfterCompletedSale()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();
  }

  private waitingForPrices = false;

  /** Una caja recién leída, una lista de precios o un cupón que aún no tiene su valor. */
  private pricesInFlight(): boolean {
    return (
      this.cartService.loading() ||
      this.cartService.applyingTier() ||
      this.cartService.couponChecking()
    );
  }

  /** `false` si mientras tanto se rechazó algo: el cajero lo revisa antes de seguir. */
  private async pricesReady(): Promise<boolean> {
    const rejected = this.cartService.rejectedSaveCount();
    while (this.pricesInFlight()) {
      if (this.destroyRef.destroyed) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return !this.destroyRef.destroyed && this.cartService.rejectedSaveCount() === rejected;
  }

  /**
   * `true` si hay precios en camino: `action` sigue sola cuando lleguen, para no
   * cobrar una caja a precio de unidad. La vista en tabla ya espera por su lado.
   */
  private waitsForPrices(action: () => void): boolean {
    if (!this.pricesInFlight()) return false;
    if (!this.waitingForPrices) {
      this.waitingForPrices = true;
      void this.pricesReady().then((ready) => {
        this.waitingForPrices = false;
        if (ready) action();
      });
    }
    return true;
  }

  /**
   * CP-POS-CREAR-EDITAR-COBRAR-001 — Guardar must open the customer-selection
   * modal (Venta Anónima / Con Cliente) before persisting the order, like
   * Cobrar does. The operator chooses the sale type first; the shell's
   * "Guardar borrador" footer button then calls `paymentService.saveDraft`
   * with `is_draft=true, requires_payment=false` and NEVER opens the payment
   * step — the Cobrar button is the only one that drives `flow/pay`.
   *
   * Reusing the unified checkout shell (vs. a dedicated customer modal) keeps
   * the two-button contract on a single component: same Venta Anónima
   * default from `pos.anonymous_sales_as_default`, same POS-side customer
   * gate from `pos.allow_anonymous_sales`, same `canBeAnonymous()` guard.
   * The shell's internal `onSaveDraft` already validates `state.customer` and
   * surfaces `POS_CUSTOMER_REQUIRED_001` if the backend rejects the request.
   */
  onSaveDraft(): void {
    if (!this.cartState() || this.isEmpty) {
      this.toastService.warning(EMPTY_CART_MESSAGE);
      return;
    }
    // Guardar while editing is an update of the same order, not a second
    // create-draft flow. In particular, do not show the initial customer /
    // delivery wizard or call saveDraft (which cancels/recreates the draft).
    if (this.isEditMode()) {
      // El servicio, no la copia: la copia se actualiza después del toque.
      if (this.loading() || this.cartService.loading()) return;
      if (this.waitsForPrices(() => this.onSaveDraft())) return;
      this.showCartModal.set(false);
      this.updateExistingOrder();
      return;
    }
    if (this.waitsForPrices(() => this.onSaveDraft())) return;
    // Close the mobile cart modal so the checkout shell is the only
    // full-screen dialog open at a time.
    this.showCartModal.set(false);
    // Phase D.2 — explicit draft-create mode. The shell owns the customer
    // gate + saveDraft call; the parent just opens it. The (checkoutCompleted)
    // output stays reserved for the flow-pay path that Cobrar drives.
    this.mode.set('create-draft');
    this.initialEntrega.set(this.resolveDefaultEntrega());
    this.showCheckoutModal.set(true);
  }

  /**
   * Fase 5·B3: the "Crear orden / Guardar borrador" flow now lives inside
   * the checkout shell footer. This entrypoint just opens the shell;
   * the shell owns the create flow (retail draft /
   * restaurant counter draft / append-to-table) and the KDS fire, and
   * clears the cart on success.
   */
  onOpenCreateModal(): void {
    if (!this.cartState() || this.isEmpty) return;
    if (this.isEditMode()) {
      this.onSaveDraft();
      return;
    }
    if (this.waitsForPrices(() => this.onOpenCreateModal())) return;
    // Close the mobile cart modal so the checkout shell is the only
    // full-screen dialog open at a time.
    this.showCartModal.set(false);
    // Phase D.2 — explicit mode: this branch is a draft-create, never a
    // payment. The checkout-shell's `(checkoutCompleted)` is reserved for
    // the flow-pay path; the draft path emits `(draftSaved)` and never opens
    // a payment collector.
    this.mode.set('create-draft');
    this.initialEntrega.set(this.resolveDefaultEntrega());
    this.showCheckoutModal.set(true);
  }

  /**
   * Phase D.2 — draft-only post-create handler invoked by the checkout
   * shell `(draftSaved)` output.
   *
   * - Persists the new order id so the operator can re-print / track it.
   * - Surfaces the order-confirmation screen.
   * - DOES NOT open a payment collector.
   * - DOES NOT navigate to the order detail page.
   *
   * The previous flow conflated create-with-payment and create-with-draft,
   * so this handler is the explicit "draft saved, pending payment" path.
   */
  onCreateOrderConfirmed(result: PosOrderCreateResult): void {
    if (!result?.order) return;
    this.mode.set('create-draft');
    this.currentOrderId.set(result.order.id ? String(result.order.id) : null);
    this.currentOrderNumber.set(result.order.order_number ?? null);
    const sc = this.selectedCustomer();
    const customerName =
      result.order?.customer_alias ||
      result.order?.customer_name ||
      (result.order?.customer?.first_name
        ? `${result.order.customer.first_name} ${result.order.customer.last_name || ''}`.trim()
        : null) ||
      (sc?.first_name ? `${sc.first_name} ${sc.last_name || ''}`.trim() : null) ||
      result.order?.customer?.name ||
      null;

    this.completedOrder.set({
      ...(result.order || {}),
      cart_discount_rows: this.cartService.savedDiscountRows(),
      customer: result.order?.customer || sc || undefined,
      customer_name: customerName,
      customer_email:
        result.order?.customer_email ||
        result.order?.customer?.email ||
        sc?.email ||
        null,
      customer_tax_id:
        result.order?.customer_tax_id ||
        result.order?.customer?.document_number ||
        sc?.document_number ||
        null,
      isCreateOrder: true,
      fulfillment: result.fulfillment,
      tableId: result.tableId,
      firedToKitchen: result.firedToKitchen,
      // QUI-1358 — el resumen espera la comanda solo si algo fue a cocina.
      kitchenExpected: result.firedToKitchen,
      items: this.cartState()?.items.map((it) => ({
        product_id: (it.product as any).id,
        product_name: it.product.name,
        quantity: it.quantity,
        unit_price: it.unitPrice,
        total_price: it.totalPrice,
        variant_id: it.variant_id,
        // QUI-994 — adiciones y sus notas para la vista previa del recibo.
        option_ids: it.option_ids,
        option_labels: it.option_labels,
        option_notes: it.option_notes,
        // Respaldo local del tiquete de despacho: caja, adiciones, nota y unidad.
        dispatch_texts: cartDispatchLineTexts(it),
      })) ?? [],
    });
    this.showOrderConfirmation.set(true);

    // B12 — "Guardar" ya persistió el borrador (a mesa o a mostrador); soltar
    // la sesión cacheada evita que la venta SIGUIENTE la reuse a ciegas y
    // choque con TABLE_SESSION_ORDER_NOT_DRAFT si esa orden dejó de estar en
    // draft. Una ronda legítima sobre la misma mesa la vuelve a traer del
    // backend al seleccionarla de nuevo (mismo patrón que el cobro, QUI-535).
    this.paymentTableId.set(null);
    this.restaurantIntegration.clearTableSession();
  }

  onQuote(): void {
    if (this.waitsForPrices(() => this.onQuote())) return;
    if (!this.selectedCustomer()) {
      this.toastService.warning(
        'Debes asignar un cliente para crear una cotización',
      );
      this.onOpenCustomerModal();
      return;
    }

    if (!this.cartState() || this.isEmpty) {
      this.toastService.warning(EMPTY_CART_MESSAGE);
      return;
    }

    // S4 — al crear, la cotización va a una ubicación del cliente. Con una
    // sola se usa directo; con varias se pregunta (principal preseleccionada).
    // Al editar se conserva la que ya tenía (se cambia desde la cotización).
    if (this.editingQuotationId()) {
      this.submitQuote(null);
      return;
    }
    const customerId = Number(this.selectedCustomer()!.id);
    this.loading.set(true);
    this.customerLocations
      .listByCustomer(customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((locations) => {
        this.loading.set(false);
        if (locations.length > 1) {
          // Si el cliente se eligió por la línea de una sede, esa va
          // preseleccionada (el cajero aún puede cambiarla).
          const preferredId = this.selectedCustomer()?.preferred_address_id;
          const preferred = locations.find((l) => l.id === preferredId);
          this.quoteLocations.set(locations);
          this.quoteLocationId.set((preferred ?? locations[0]).id);
          this.showQuoteLocationModal.set(true);
          return;
        }
        this.submitQuote(locations[0]?.id ?? null);
      });
  }

  confirmQuoteLocation(): void {
    this.showQuoteLocationModal.set(false);
    this.submitQuote(this.quoteLocationId());
  }

  private submitQuote(customerAddressId: number | null): void {
    if (!this.cartState() || this.isEmpty) return;
    this.loading.set(true);
    // Del servicio: la copia aún no trae el precio escrito en este mismo toque.
    const items = this.cartService.getCurrentState().items.map((item) => ({
      product_id:
        typeof item.product.id === 'string'
          ? parseInt(item.product.id, 10)
          : item.product.id,
      product_name: item.product.name,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      discount_amount: 0,
      tax_amount_item: item.taxAmount || 0,
      total_price: item.totalPrice,
    }));

    // La nota que el cajero escribió en el carrito (botón "Nota" →
    // `PosCartService.updateNotes`) es la nota de la cotización: antes se
    // enviaba `notes: ''` fijo y el texto se perdía sin aviso, así que la
    // cotización se guardaba sin nota y el papel salía sin ella.
    //
    // Se omite la clave cuando no hay texto, en vez de mandar '': al editar
    // una cotización existente `quotations.service.ts` hace
    // `updateQuotationDto.notes ?? quotation.notes`, y una cadena vacía
    // borraría la nota guardada. Mismo criterio que `onCreateOrder`.
    const cartNotes = this.cartState()?.notes?.trim();

    const dto = {
      customer_id: this.selectedCustomer()
        ? this.selectedCustomer()!.id
        : undefined,
      channel: 'pos' as const,
      items,
      ...(cartNotes ? { notes: cartNotes } : {}),
      ...(customerAddressId ? { customer_address_id: customerAddressId } : {}),
    };

    // Matriz de permisos POS→quotations (paso 1 plan POS-stitch; backend:
    // quotations.controller.ts @Controller('store/quotations')). El POS solo usa:
    // - createQuotation → POST /store/quotations → 'store:quotations:create'
    // - updateQuotation → PATCH /store/quotations/:id → 'store:quotations:update'
    const editId = this.editingQuotationId();
    const obs$ = editId
      ? this.quotationsService.updateQuotation(Number(editId), dto as any)
      : this.quotationsService.createQuotation(dto as any);

    obs$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res: any) => {
        this.loading.set(false);
        const qNumber =
          res?.data?.quotation_number || res?.quotation_number || '';
        this.toastService.success(
          editId
            ? `Cotización ${qNumber} actualizada correctamente`
            : `Cotización ${qNumber} creada correctamente`,
        );
        this.emptyCartKeepingOrder();
        if (this.isQuotationMode()) {
          this.router.navigate(['/admin/orders/quotations']);
        }
      },
      error: (err: any) => {
        this.loading.set(false);
        this.toastService.error(
          extractApiError(err).message ?? 'Error al crear cotización',
        );
      },
    });
  }

  onLayaway(): void {
    if (this.waitsForPrices(() => this.onLayaway())) return;
    if (!this.selectedCustomer()) {
      this.toastService.warning(
        'Debes asignar un cliente para crear un plan separé',
      );
      this.onOpenCustomerModal();
      return;
    }

    if (!this.cartState() || this.isEmpty) {
      this.toastService.warning(EMPTY_CART_MESSAGE);
      return;
    }

    this.showLayawayConfigModal.set(true);
  }

  /**
   * Clave del separado en curso: se conserva, aunque se cierre la ventana, hasta
   * saber que se guardó. Así reintentar tras una falla de red no crea otro.
   */
  private layawayRequestId: string | null = null;

  onLayawayConfigSave(config: LayawayConfigResult): void {
    // Un segundo toque no crea otro plan ni recibe dos veces el abono inicial.
    if (this.loading() || !this.cartState() || !this.selectedCustomer()) return;

    this.loading.set(true);

    const items = this.cartState()!.items.map((item) => ({
      product_id:
        typeof item.product.id === 'string'
          ? parseInt(item.product.id, 10)
          : item.product.id,
      product_name: item.product.name,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      tax_amount: item.taxAmount || 0,
      discount_amount: 0,
    }));

    const dto: CreateLayawayRequest = {
      customer_id: this.selectedCustomer()!.id,
      down_payment_amount: config.down_payment_amount || 0,
      down_payment_method_id: config.down_payment_method_id,
      notes: config.notes || undefined,
      internal_notes: config.internal_notes || undefined,
      items,
      installments: config.installments || [],
    };

    // Matriz de permisos POS→layaway (paso 1 plan POS-stitch; backend:
    // layaway.controller.ts @Controller('store/layaway')). El POS solo usa:
    // - create → POST /store/layaway → 'store:layaway:create'
    // (payment/cancel/complete los opera el módulo layaway, no el POS)
    this.layawayRequestId ??= randomUuid();
    this.layawayService
      .create(dto, this.layawayRequestId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.loading.set(false);
          this.layawayRequestId = null;
          const planNumber = res?.data?.plan_number || res?.plan_number || '';
          this.toastService.success(
            `Plan Separé ${planNumber} creado correctamente`,
          );
          this.onLayawayConfigClosed();
          this.onClearCart();
          this.router.navigate(['/admin/orders/layaway']);
        },
        error: (err: any) => {
          this.loading.set(false);
          this.toastService.error(extractApiErrorMessage(err));
          if (isLayawayAlreadySaved(err)) {
            // Se muestra el que ya quedó: otro toque aquí crearía un segundo separado.
            this.layawayRequestId = null;
            this.onLayawayConfigClosed();
            this.router.navigate(['/admin/orders/layaway']);
          }
        },
      });
  }

  onFireKitchen(): void {
    // QUI-1341 — la comanda deja los platos en un borrador o en la mesa y vacía el carrito.
    if (this.saleReplacement.blocksUnconfirmed(this.cartState())) return;
    const session = this.restaurantIntegration.currentTableSession();
    // No open table → counter / takeaway flow (mostrador / para llevar).
    if (!session?.order_id) {
      this.fireCounterOrder();
      return;
    }

    const cart = this.cartState();
    if (cart?.items.some(isPresentationLine)) {
      this.toastService.warning(PRESENTATION_ON_TABLE_MESSAGE);
      return;
    }
    const items: Array<{
      product_id: number;
      quantity: number;
      product_variant_id?: number;
      is_takeaway?: boolean;
      notes?: string;
      fulfillment_destination?: 'stock' | 'production';
      option_ids?: number[];
      option_notes?: Array<{ option_id: number; note: string }>;
    }> = [];
    for (const it of cart?.items ?? []) {
      if (it.itemType === 'custom') continue;
      const productId = parseInt(
        typeof it.product.id === 'string'
          ? it.product.id
          : String(it.product.id),
        10,
      );
      if (!Number.isFinite(productId)) continue;
      const line: {
        product_id: number;
        quantity: number;
        product_variant_id?: number;
        is_takeaway?: boolean;
        notes?: string;
        fulfillment_destination?: 'stock' | 'production';
        option_ids?: number[];
        option_notes?: Array<{ option_id: number; note: string }>;
      } = {
        product_id: productId,
        quantity: it.quantity,
      };
      // QUI-653 — la decision "para llevar" viaja desde la linea del carrito
      // hasta `order_items.is_takeaway`. Solo se envia cuando esta marcada: el
      // backend ya tiene default false.
      if (it.isTakeaway) {
        line.is_takeaway = true;
      }
      // QUI-999 — the cashier's "Del stock / A producción" choice, only for
      // lines the matrix lets them choose (same rule as the payment path).
      if (fulfillmentModeForLine(it) === 'choose') {
        line.fulfillment_destination = it.fulfillmentChoice ?? 'stock';
      }
      if (it.variant_id != null) {
        line.product_variant_id = it.variant_id;
      }
      // QUI-787 — nota por linea del mesero para cocina ("sin cebolla",
      // "termino medio"). `TableSessionAddItem.notes` ya acepta el campo y
      // `kitchen-fire.service.ts` la propaga a `kitchen_ticket_items.notes`.
      // Trim para descartar whitespace-only y omitir si queda vacia.
      const trimmedNote = it.notes?.trim();
      if (trimmedNote) {
        line.notes = trimmedNote;
      }
      // QUI-1277 — adiciones de la línea; el servidor valida reglas y precio.
      Object.assign(line, tableLineOptionIds(it));
      if (it.option_notes?.length) line.option_notes = it.option_notes;
      items.push(line);
    }

    if (items.length === 0) {
      this.toastService.warning('Agrega productos al carrito antes de enviar a cocina');
      return;
    }

    this.loading.set(true);
    this.restaurantIntegration
      .addItemsToTableSession(session.id, items)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedSession) => {
          const orderItemIds = (updatedSession.order?.order_items ?? [])
            .filter(
              (it) =>
                items.some(
                  (i) =>
                    i.product_id === it.product_id &&
                    i.quantity === it.quantity,
                ) && !this.isCartItemSkipKds(it.product_id, (it as any).product_variant_id ?? null),
            )
            .map((it) => it.id);
          if (orderItemIds.length === 0) {
            this.loading.set(false);
            this.toastService.success('Items enviados a la mesa');
            return;
          }
          this.fireWithKitchenConfirm(session.order_id, orderItemIds)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (fireResult) => {
                this.loading.set(false);
                this.toastService.success(
                  `Enviado a cocina (ticket #${fireResult.kitchen_ticket_id})`,
                );
                this.kitchenTicketPrint.printAfterFire(
                  fireResult.kitchen_ticket_ids ?? [fireResult.kitchen_ticket_id],
                  undefined,
                  session.order_id,
                );
                if (fireResult.stock_warnings?.length) {
                  this.toastService.warning(
                    formatStockWarningSummary(fireResult.stock_warnings),
                  );
                }
                this.cartService
                  .clearCart()
                  .pipe(takeUntilDestroyed(this.destroyRef))
                  .subscribe({ next: () => undefined, error: () => undefined });
                this.restaurantIntegration
                  .refreshTableSession(session.id)
                  .pipe(takeUntilDestroyed(this.destroyRef))
                  .subscribe({
                    next: () => undefined,
                    error: () => undefined,
                  });
              },
              error: (err) => {
                this.loading.set(false);
                this.toastService.error(
                  err?.message || 'Error al enviar a cocina',
                );
              },
            });
        },
        error: (err) => {
          this.loading.set(false);
          this.toastService.error(
            err?.message || 'Error al agregar productos a la mesa',
          );
        },
      });
  }

  /**
   * Counter / takeaway fire-to-kitchen (no open table session). Creates a
   * draft `orders` row seeded with the cart's PREPARED lines, then fires the
   * resulting `order_items` to the kitchen. Inventory consumption + COGS are
   * handled server-side at fire (same seam as the table flow); we never
   * decrement stock here. Retail / non-prepared lines stay in the cart for the
   * normal checkout path and are NOT sent to the kitchen.
   */
  private fireCounterOrder(): void {
    const cart = this.cartState();
    // Solo los `prepared` que van a cocina: los que el cajero marcó "usar
    // stock" (skipKds, Fase K Gap 1) se consumen al cobrar, no aquí.
    const preparedItems = (cart?.items ?? []).filter(
      (it) =>
        it.itemType !== 'custom' &&
        it.product?.product_type === 'prepared' &&
        !it.skipKds &&
        Number.isFinite(Number(it.product?.id)),
    );

    if (!cart || preparedItems.length === 0) {
      this.toastService.warning(
        'No hay platos preparados en el carrito para enviar a cocina',
      );
      return;
    }

    // P0-3 — el borrador de mostrador viaja por `/store/payments/pos` con
    // `is_draft` (ver `createCounterDraftOrder`), que resuelve en servidor el
    // impuesto de catálogo y el precio de cada línea. La cabecera se recalcula
    // en servidor; la que se manda aquí solo describe el subconjunto enviado.
    // Sin promociones ni cupón: aplicarían sobre líneas que no viajan.
    const taxAmount = preparedItems.reduce((sum, it) => sum + (it.taxAmount || 0), 0);
    const total = preparedItems.reduce((sum, it) => sum + (it.totalPrice || 0), 0);
    const counterState: CartState = {
      ...cart,
      items: preparedItems,
      customer: this.selectedCustomer(),
      appliedDiscounts: [],
      appliedCoupon: undefined,
      summary: {
        ...cart.summary,
        subtotal: total - taxAmount,
        taxAmount,
        discountAmount: 0,
        total,
        itemCount: preparedItems.length,
        totalItems: preparedItems.reduce((sum, it) => sum + it.quantity, 0),
      },
    };

    this.loading.set(true);
    this.restaurantIntegration
      .createCounterDraftOrder(counterState)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => {
          const orderItemIds = (order.order_items ?? []).map((oi) => oi.id);
          if (!order.id || orderItemIds.length === 0) {
            this.loading.set(false);
            this.toastService.error('La orden de mostrador no generó ítems');
            return;
          }
          this.fireWithKitchenConfirm(order.id, orderItemIds)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (fireResult) => {
                this.loading.set(false);
                this.toastService.success(
                  `Enviado a cocina (ticket #${fireResult.kitchen_ticket_id})`,
                );
                this.kitchenTicketPrint.printAfterFire(
                  fireResult.kitchen_ticket_ids ?? [fireResult.kitchen_ticket_id],
                  undefined,
                  order.id,
                );
                if (fireResult.stock_warnings?.length) {
                  this.toastService.warning(
                    formatStockWarningSummary(fireResult.stock_warnings),
                  );
                }
                this.cartService
                  .clearCart()
                  .pipe(takeUntilDestroyed(this.destroyRef))
                  .subscribe({ next: () => undefined, error: () => undefined });
              },
              error: (err) => {
                this.loading.set(false);
                this.toastService.error(
                  err?.message || 'Error al enviar a cocina',
                );
              },
            });
        },
        error: (err) => {
          this.loading.set(false);
          this.toastService.error(
            err?.message || 'Error al crear la orden de mostrador',
          );
        },
      });
  }

  /**
   * CP-pos-checkout-enter-focus (step A.2) — cierre del shell de checkout
   * (cancelar / X / backdrop). Devuelve el foco al buscador.
   */
  onCheckoutModalClosed(): void {
    this.showCheckoutModal.set(false);
    this.focusSearchSoon();
  }

  /** Espejo del anterior para el output `isOpenChange` del shell. */
  onCheckoutOpenChange(open: boolean): void {
    this.showCheckoutModal.set(open);
    if (!open) this.keepCheckoutSaleType();
    if (!open) this.focusSearchSoon();
  }

  /** QUI-1224 — el tipo de venta que se cambió dentro del cobro queda en el encabezado. */
  private keepCheckoutSaleType(): void {
    if (!this.tableLayout() || this.isEmpty || this.isEditMode()) return;
    const chosen = this.checkoutShell()?.entregaChoice();
    if (chosen && chosen !== (this.saleType() ?? this.defaultSaleType())) {
      this.saleType.set(chosen);
    }
  }

  /**
   * F-FLETE — carril del wizard con el que se abre el shell al editar.
   *
   * Había DOS copias de `delivery_type === 'home_delivery' ? 'enviar' :
   * 'llevar'` (en `onCheckout` y en `onCharge`). Esa forma:
   *  - no reconocía `dine_in` → una mesa QR se abría como "llevar";
   *  - colapsaba `direct_delivery` y `other` a "llevar", que es lo que
   *    empujaba al shell a forzar `delivery_type: 'pickup'`.
   *
   * Ahora hay UNA sola definición ({@link deliveryTypeToEntregaChoice}) y la
   * entrada es el snapshot que `loadFromOrder` dejó en el carrito — el mismo
   * dato con el que el shell decide qué mandar, así que no pueden divergir.
   * Fallback a `editingOrder()` para el caso en que el carrito aún no haya
   * hidratado (carrito libre adoptando una orden).
   */
  private entregaChoiceForEditingOrder(): EntregaChoice {
    const context =
      this.cartState()?.shippingContext ??
      (() => {
        const order = this.editingOrder() as any;
        if (!order) return null;
        return {
          deliveryType: order.delivery_type ?? null,
          shippingAddressId: null,
          billingAddressId: null,
          shippingMethodId: order.shipping_method_id ?? null,
          shippingRateId: null,
          shippingCost:
            order.shipping_cost == null ? null : Number(order.shipping_cost),
        };
      })();
    return deliveryTypeToEntregaChoice(context);
  }

  /**
   * Resuelve el carril de entrega predeterminado al abrir el wizard o guardar borrador.
   * Si la tienda es restaurante y hay una sesión de mesa abierta o activa, la entrega
   * por defecto DEBE ser 'mesa', evitando que los platos se marquen como "para llevar".
   */
  private resolveDefaultEntrega(): EntregaChoice {
    if (
      this.restaurantIntegration.isRestaurantMode() &&
      (this.restaurantIntegration.hasOpenTableSession() ||
        this.restaurantIntegration.currentTableSession()?.table_id != null)
    ) {
      return 'mesa';
    }
    return 'llevar';
  }

  onSplitAccountsCompleted(result: SplitResult): void {
    const orderId = this.splitSourceOrderId();
    if (orderId) this.splitProbe.set({ orderId, active: !!result?.split_group_id });
  }

  onCheckout(): void {
    if (this.hasFinancialSplit()) {
      this.showCartModal.set(false);
      this.showSplitAccounts.set(true);
      return;
    }
    if (!this.cartState() || this.isEmpty) return;
    if (this.waitsForPrices(() => this.onCheckout())) return;
    if (!this.isEditMode() && this.hasUnsavedOrder()) {
      this.resumeOrderEdit(() => this.onCheckout());
      return;
    }

    // CP-POS-MODAL-SCOPE-001 / Phase A.4 — edit mode now opens the shell
    // with `mode='edit'` (full wizard: Cliente + Cobro). The shell emits
    // `editorUpdated` after PUT /editor so the cashier can immediately
    // Cobrar from the same modal without leaving the POS. Guardar uses
    // the direct editor path without reopening this wizard.
    if (this.isEditMode()) {
      if (this.cartService.couponBlocksCharge()) return;
      this.mode.set('edit');
      this.initialEntrega.set(this.entregaChoiceForEditingOrder());
      this.showCheckoutModal.set(true);
      return;
    }

    if (this.replacedSaleUnread() && this.saleReplacement.blocksUnread(this.cartService.cartState())) {
      return;
    }

    // Sin el descuento de esta venta no se abre el cobro: mostraría un total viejo.
    if (this.cartService.couponBlocksCharge()) return;

    // Fase 5·B3: el checkout pasa por el SHELL con stepper — único checkout del POS.
    // mode='create-payment' so the shell skips Actualizar and shows only the Cobro CTA.
    this.mode.set('create-payment');
    this.initialEntrega.set(this.resolveDefaultEntrega());
    this.showCheckoutModal.set(true);
  }

  /**
   * CP-POS-MODAL-SCOPE-001 / Phase A.4 — handler for the shell's
   * `(editorUpdated)` output. Refreshes `readyToPayOrder`, `editingOrder`,
   * and `cartState` so the cashier can immediately `Cobrar` the updated
   * order from the same shell without leaving the POS. We also surface a
   * confirmation screen so the cashier sees what changed.
   */
  onEditorUpdated(updatedOrder: Order | null): void {
    // CP-POS-MODAL-SCOPE-001 / Phase F.5 — the shell emits a no-op
    // `editorUpdated` with `null` when the PUT /editor request fails,
    // so the parent can release its own `loading` flag without waiting
    // for a fresh Order. On success the Order is non-null.
    if (!updatedOrder?.id) {
      this.loading.set(false);
      return;
    }
    this.readyToPayOrder.set(updatedOrder);
    this.editingOrder.set(updatedOrder);
    // QUI-1324 — guardado: «Imprimir ticket» vuelve a la orden.
    this.cartService.markSaved(updatedOrder);
    this.currentOrderId.set(String(updatedOrder.id));
    this.currentOrderNumber.set(updatedOrder.order_number ?? null);
    // Keep the cart in sync with the persisted order — items/prices/
    // totals now match what the backend returned. We do NOT clear the
    // cart (the cashier should be able to continue editing).
    const state = this.cartState();
    if (state) {
      this.cartState.set({ ...state, summary: state.summary });
    }
  }

  /**
   * Phase D.3 — open the reused `OrderPaymentModalComponent` over the fresh
   * `readyToPayOrder`. ALWAYS re-fetches the catalog: the operator may have
   * enabled a new method between the last editor save and the Cobrar click,
   * and the previous "skip when non-empty" guard silently kept the modal on
   * a stale method set. No navigation. No new modal definition.
   */
  onCharge(): void {
    if (this.hasFinancialSplit()) {
      this.showCartModal.set(false);
      this.showSplitAccounts.set(true);
      return;
    }
    if (this.waitsForPrices(() => this.onCharge())) return;
    // CP-POS-MODAL-SCOPE-001 / Phase A.4 — when editing, route the Cobrar
    // CTA through the shell (mode='edit') so the cashier re-validates
    // cliente + payment before POST flow/pay. The shell still falls back to
    // the legacy OrderPaymentModalComponent for non-edit flows.
    if (this.isEditMode()) {
      if (this.cartService.couponBlocksCharge()) return;
      this.mode.set('edit');
      this.initialEntrega.set(this.entregaChoiceForEditingOrder());
      this.showCheckoutModal.set(true);
      return;
    }
    const order = this.readyToPayOrder();
    if (!order) {
      this.toastService.warning(
        'Primero actualiza la orden antes de cobrar.',
      );
      return;
    }
    this.fetchPaymentMethodsCatalog();
    this.chargeModalOpen.set(true);
  }

  /**
   * Adapt the canonical catalog (`PaymentMethod[]`) to the `StorePaymentMethod[]`
   * shape that `OrderPaymentModalComponent` expects. We re-hydrate the fields the
   * modal's `fromStorePaymentMethod` mapper reads:
   *  - `id`            → numeric when possible (the modal forwards it to
   *                       `flow/pay` as `store_payment_method_id`).
   *  - `display_name`  → catalog's `displayName` || `name`.
   *  - `state`         → 'enabled' for every catalog row (the catalog only
   *                       returns enabled methods).
   *  - `system_payment_method.{ type, name, provider, dian_code }` →
   *                       mirrored from the catalog `type` / `provider`.
   *  - `min_amount` / `max_amount` → forwarded as-is.
   *
   * Anything the catalog does not know about (e.g. the original `custom_config`,
   * `display_order`) is left undefined; the modal does not require those for
   * charging.
   */
  storePaymentMethodsForModal(): StorePaymentMethod[] {
    const nowIso = new Date().toISOString();
    return (this.paymentMethodsCatalog() ?? []).map((m) => ({
      id: String(m.id),
      store_id: 'catalog',
      system_payment_method_id: String(m.id),
      display_name: m.displayName ?? m.name ?? '',
      custom_config: {},
      state: m.enabled ? PaymentMethodState.ENABLED : PaymentMethodState.DISABLED,
      display_order: 0,
      min_amount: m.minAmount ?? undefined,
      max_amount: m.maxAmount ?? undefined,
      created_at: nowIso,
      updated_at: nowIso,
      system_payment_method: {
        id: String(m.id),
        name: m.name ?? '',
        display_name: m.displayName ?? m.name ?? '',
        description: '',
        type: m.type as any,
        provider: m.provider ?? '',
        is_active: m.enabled,
        requires_config: false,
        config_schema: {},
        default_config: {},
        supported_currencies: [],
        processing_fee_type: 'FIXED' as any,
        processing_fee_value: 0,
        dian_code: m.dianCode,
        created_at: nowIso,
        updated_at: nowIso,
      },
    }));
  }

  /** Phase D.3 — modal close (Cancel / Escape / backdrop). */
  onChargeModalClosed(): void {
    this.chargeModalOpen.set(false);
    this.releaseCollectedOrder();
    this.focusSearchSoon();
  }

  /**
   * Fuera de la edición, `readyToPayOrder` solo la pone «Cobrar saldo»: al salir
   * de ese cobro se suelta, o la venta siguiente ofrecería cobrar la anterior.
   * Con el pago en camino la suelta `refreshReadyToPayOrder`.
   */
  private releaseCollectedOrder(): void {
    if (!this.isEditMode() && !this.isCharging()) this.readyToPayOrder.set(null);
  }

  /** Espejo del anterior para el output `isOpenChange` del modal de cobro. */
  onChargeOpenChange(open: boolean): void {
    this.chargeModalOpen.set(open);
    if (!open) this.releaseCollectedOrder();
    if (!open) this.focusSearchSoon();
  }

  /**
   * Phase D.3 — submit from `OrderPaymentModalComponent` maps to the canonical
   * `flow/pay` endpoint via `StoreOrdersService.flowPayOrder`. The modal emits
   * the collector's normalized `PaymentSubmit` (camelCase superset); we map it
   * to the `PayOrderDto` snake_case shape the backend expects, mirroring the
   * `order-details-page.component.ts` translation so the two call sites stay
   * in lock-step. `submit as any` is gone — the DTO is typed end-to-end.
   */
  onPaymentSubmitted(submit: PaymentSubmit): void {
    if (this.isCharging()) return;
    const order = this.readyToPayOrder();
    if (!order || !order.id) {
      this.toastService.error('No hay una orden lista para cobrar.');
      return;
    }
    if (submit.storePaymentMethodId == null) {
      this.toastService.error('Selecciona un método de pago válido');
      return;
    }
    // Round 3 MAJOR #6 — `payment_type` was decided by a binary check on
    // `methodType === 'wompi'`. That hardcoded 'wompi' as the only online
    // method, while `epayco`, `mercadopago` (and any future provider) would
    // silently map to 'direct' — a wrong classification that drives the
    // backend down the direct-payment code path with an async gateway payload.
    // The canonical, future-proof rule: a method is online iff its
    // `PaymentMethod.type` is one of the known online gateways.
    const ONLINE_PAYMENT_TYPES = new Set(['wompi', 'epayco', 'mercadopago', 'addi']);
    const dto: PayOrderDto = {
      store_payment_method_id: Number(submit.storePaymentMethodId),
      payment_type: ONLINE_PAYMENT_TYPES.has(String(submit.methodType))
        ? 'online'
        : 'direct',
      ...(submit.amountReceived != null
        ? { amount_received: Number(submit.amountReceived) }
        : {}),
      // Al quitar la propina se cobra el saldo completo: `amount` aún la trae.
      ...(submit.amount != null && !submit.removesPriorTip
        ? { amount: this.amountWithTip(order, submit) }
        : {}),
      ...(submit.reference ? { payment_reference: submit.reference } : {}),
      ...(submit.tip != null && submit.tip > 0
        ? {
            tip_amount: Number(submit.tip),
            ...(submit.tipType != null ? { tip_type: submit.tipType } : {}),
            ...(submit.tipValue != null
              ? { tip_value: Number(submit.tipValue) }
              : {}),
            ...(submit.tipWaiterId != null
              ? { tip_waiter_id: Number(submit.tipWaiterId) }
              : {}),
          }
        : submit.removesPriorTip
          ? { tip_amount: 0 } // QUI-1362 — quita la propina del cobro anulado.
          : {}),
      ...(submit.bankAccountId != null
        ? { bank_account_id: Number(submit.bankAccountId) }
        : {}),
      ...(submit.installmentId != null
        ? { installment_id: Number(submit.installmentId) }
        : {}),
      ...(submit.wompi
        ? { wompi_payment_method: submit.wompi as unknown as never }
        : {}),
      ...(submit.walletId != null ? { wallet_id: Number(submit.walletId) } : {}),
    };
    // Varios métodos: cada tramo viaja en `payments[]`, igual que en el detalle de
    // la orden. Sin esto todo quedaba registrado en el primer método.
    const legs = submit.legs ?? [];
    if (legs.length >= 2) {
      delete dto.amount;
      dto.payment_type = 'direct';
      dto.payments = legs.map((leg) => ({
        store_payment_method_id: leg.storePaymentMethodId,
        amount: leg.amount,
        ...(leg.amountReceived != null ? { amount_received: leg.amountReceived } : {}),
        ...(leg.reference ? { payment_reference: leg.reference } : {}),
        ...(leg.bankAccountId != null ? { bank_account_id: leg.bankAccountId } : {}),
      }));
    }
    this.isCharging.set(true);
    const since = Date.now();
    const charge = () => this.ordersService.flowPayOrder(String(order.id), dto);
    // Si el carrito es de esta misma orden, pasa por la puerta común (QUI-1435).
    const cart = this.cartService.getCurrentState();
    (Number(cart.linkedOrderId) === Number(order.id)
      ? this.paymentService.whenOrderSaved(cart, Number(order.id), charge)
      : charge()
    )
      .pipe(
        // Este cobro no abre la confirmación: el ticket sale desde aquí.
        tap({
          next: (response: PayOrderResponse) => {
            const cashOnDelivery =
              response?.payment_recorded === false && !response.awaiting_transfer;
            void this.saleTicket.afterCharge(order.id, ...(cashOnDelivery ? [{ cashOnDelivery }] : []));
            if (response?.awaiting_transfer) this.saleTicket.trackTransfer(order.id, response);
          },
          // Se perdió la respuesta: el cobro pudo quedar registrado.
          error: (error: unknown) => {
            if (chargeMayBeLost(error)) void this.saleTicket.afterCharge(order.id, { uncertain: true, since });
          },
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response: any) => {
          this.isCharging.set(false);
          this.chargeModalOpen.set(false);
          this.focusSearchSoon();
          // QUI-audit-round-1: el toast de éxito se ataba al response del
          // POST, pero el refresh sub-siguiente silenciosamente dejaba
          // `readyToPayOrder` en null si la red fallaba — el cajero perdía
          // el rastro de la orden sin saber por qué. Ahora el toast sólo
          // se dispara si el refresh confirma el estado final. Si el refresh
          // falla, le decimos qué pasó y dónde verlo.
          this.refreshReadyToPayOrder({
            onRefreshOk: () => {
              this.toastService.success(
                response?.awaiting_transfer
                  ? 'Transferencia por verificar: la orden sigue pendiente de pago'
                  : response?.payment_recorded === false
                  ? 'Queda por cobrar al entregar'
                  : 'Pago registrado correctamente',
              );
            },
            onRefreshFail: () => {
              this.toastService.warning(
                'Pago aplicado, no se pudo refrescar el detalle. Revisa la orden en Órdenes.',
              );
            },
          });
        },
        error: (err) => {
          this.isCharging.set(false);
          // Cerró el cobro mientras viajaba: ya no hay ventana donde reintentar.
          if (!this.chargeModalOpen()) this.releaseCollectedOrder();
          const parsed = this.ordersService.extractApiError(err);
          this.toastService.error(
            parsed.message || 'No se pudo registrar el cobro',
          );
        },
      });
  }

  /** El servidor puede cobrar justo `amount`: lleva la propina, que reemplaza a la anterior. */
  private amountWithTip(order: Order, submit: PaymentSubmit): number {
    const amount = Number(submit.amount);
    const tip = Number(submit.tip ?? 0);
    return tip > 0
      ? Math.round((amount + tip - (Number(order.tip_amount) || 0)) * 100) / 100
      : amount;
  }

  /**
   * Re-fetch the current order so `readyToPayOrder` reflects the post-payment
   * state. If the backend dropped the order to a terminal state we clear the
   * signal so the `Cobrar` CTA hides.
   *
   * `onRefreshOk` / `onRefreshFail` decouple the post-payment toast from the
   * refresh outcome: when the GET fails, the cashier still sees a hint.
   */
  private refreshReadyToPayOrder(callbacks?: {
    onRefreshOk?: () => void;
    onRefreshFail?: () => void;
  }): void {
    const order = this.readyToPayOrder();
    if (!order || !order.id) {
      this.readyToPayOrder.set(null);
      callbacks?.onRefreshFail?.();
      return;
    }
    this.ordersService
      .getOrderById(String(order.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const fresh: Order | null = response?.data || response || null;
          this.readyToPayOrder.set(fresh);
          // If the order is past a payable state, hide the CTA.
          if (
            fresh &&
            (fresh.state === 'delivered' ||
              fresh.state === 'cancelled' ||
              fresh.state === 'refunded' ||
              fresh.state === 'finished' ||
              fresh.state === 'shipped')
          ) {
            this.readyToPayOrder.set(null);
          }
          this.releaseCollectedOrder();
          callbacks?.onRefreshOk?.();
        },
        error: () => {
          // QUI-audit-round-1: antes esto era `readyToPayOrder.set(null)`
          // ciego. Si el GET de refresh falla después de un cobro exitoso, el
          // cajero pierde la orden sin entender por qué: le avisamos vía callback.
          // El pago ya quedó, así que no se ofrece cobrarla otra vez.
          this.releaseCollectedOrder();
          callbacks?.onRefreshFail?.();
        },
      });
  }

  /**
   * Fetch the enabled payment methods from the shared catalog. The catalog
   * already maps the response through `fromPosBackendMethod` and falls back
   * to a sensible local default on error.
   */
  private fetchPaymentMethodsCatalog(): void {
    this.paymentMethodsCatalogService
      .getEnabledMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (methods) => this.paymentMethodsCatalog.set(methods ?? []),
        // QUI-audit-round-1: si la red se cae o el backend no responde, antes
        // el catálogo quedaba en [] y el cajero veía el modal sin métodos.
        // Ahora registramos el intento fallido; `onCharge` reintenta al abrir
        // el modal y el usuario puede reabrirlo para que el re-fetch dispare.
        error: () => this.paymentMethodsCatalog.set([]),
      });
  }

  /**
   * Restaurant Suite — Fase K Gap 1: returns true when the cart item
   * matching `productId`+`variantId` was added with `skipKds=true`
   * (cashier chose "Usar stock" in the prepared-choice modal). Used
   * to filter such items OUT of the fire-to-kitchen call list.
   */
  private isCartItemSkipKds(
    productId: number | null,
    variantId?: number | null,
  ): boolean {
    if (productId == null) return false;
    const items = this.cartState()?.items ?? [];
    return items.some((it: any) => {
      const pid = Number(it?.product?.id);
      if (pid !== productId) return false;
      const vid = it?.variant_id ?? null;
      if (vid !== (variantId ?? null)) return false;
      return it?.skipKds === true;
    });
  }

  // Plan KDS fire-flows (F2): the fire post-pago is now done by the
  // backend inside the payment $transaction (PaymentsService
  // auto-fire). This method is a NO-OP kept for backward compat with
  // any external caller; it intentionally does not invoke the network
  // because the backend is the single source of truth for the KDS
  // dispatch on sale.
  private fireKitchenFromCompletedOrder(_order: any): void {
    // Deprecated: see comment above.
    return;
  }
  onPaymentCompleted(paymentData: any): void {
    if (!this.cartState() || this.isEmpty) return;

    this.loading.set(false);
    // Fase 5·B3: la venta directa finaliza aquí; cierra el shell (espeja envío).
    this.showCheckoutModal.set(false);

    // Capture fulfillment + tableId chosen in the payment modal so the
    // parent can audit / forward them, then reset the local signals.
    const paymentFulfillment: 'consumo' | 'entrega' | null =
      paymentData.fulfillment ?? this.paymentFulfillment();
    const paymentTableId: number | null =
      paymentData.tableId ?? this.paymentTableId();
    this.paymentFulfillment.set(paymentFulfillment);
    this.paymentTableId.set(paymentTableId);

    if (paymentData.success) {
      this.currentOrderId.set(paymentData.order?.id);
      this.currentOrderNumber.set(paymentData.order?.order_number);
      // Plan KDS fire-flows (F2): the backend auto-fires `prepared`
      // items inside the payment $transaction for restaurant stores,
      // so the fire from the frontend is no longer needed (and was a
      // silent no-op because POS payment does not surface
      // `order.order_items` with ids). Surface the server's
      // `kitchen_fire.fired_count` as a toast so the cashier sees the
      // KDS dispatch without polling.
      const fireInfo: any = (paymentData as any)?.order?.kitchen_fire ??
        (paymentData as any)?.kitchen_fire;
      if (fireInfo && Number(fireInfo.fired_count) > 0) {
        this.toastService.success(
          `${fireInfo.fired_count} producto(s) enviados a cocina (ticket #${fireInfo.kitchen_ticket_id})`,
        );
        this.kitchenTicketPrint.printAfterFire(
          fireInfo.kitchen_ticket_ids ??
            (fireInfo.kitchen_ticket_id != null ? [fireInfo.kitchen_ticket_id] : []),
          undefined,
          Number(paymentData.order?.id) || null,
        );
      }

      const cs = this.cartState();
      const csm = this.cartSummary();
      const sc = this.selectedCustomer();

      // Wompi confirma sin la orden: llegan solo sus montos guardados.
      const saved = paymentData.order || paymentData.saleTotals || {};

      this.completedOrder.set({
        ...saved,
        // QUI-1358 — el servidor envía los platos a cocina dentro del cobro.
        kitchenExpected: this.hasUnfiredPreparedItems(),
        isCreditSale: !!paymentData.isCreditSale,
        isSavedOrder: !!paymentData.isSavedOrder,
        isAnonymousSale: !!paymentData.isAnonymousSale,
        items:
          paymentData.order?.items ||
          cs?.items.map((item) => ({
            product_id: item.product.id,
            product_name: item.product.name,
            quantity: item.quantity,
            unit_price: item.unitPrice,
            total_price: item.totalPrice,
            variant_id: item.variant_id,
            variant_sku: item.variant_sku,
            variant_attributes: item.variant_attributes,
            variant_display_name: item.variant_display_name,
            weight: item.weight || undefined,
            weight_unit: item.weight_unit || undefined,
            // QUI-648 — la escala en la que el cajero capturó la línea, para
            // que el tiquete diga "3 m" y no "3000". `quantity` sigue siendo
            // la unidad mínima, que es lo que el backend persistió.
            sale_unit_code: item.sale_unit_code || undefined,
            sale_quantity: resolveSaleQuantity(item),
            // QUI-1080 — unidad del PRECIO ("/kg" aunque se pesaran gramos):
            // sin ella el cobro y el tiquete ponían "/g" junto a $25.000.
            price_unit_code: item.price_unit_code || undefined,
            // QUI-994 — adiciones y sus notas para la vista previa del recibo.
            option_ids: item.option_ids,
            option_labels: item.option_labels,
            option_notes: item.option_notes,
            // Respaldo local del tiquete de despacho: caja, adiciones, nota y unidad.
            dispatch_texts: cartDispatchLineTexts(item),
          })),
        subtotal: saved.subtotal || saved.subtotal_amount || csm.subtotal,
        tax_amount: saved.tax_amount || csm.taxAmount,
        discount_amount:
          saved.discount_amount || csm.discountAmount,
        total_amount: saved.total_amount || csm.total,
        customer_name: resolvePosPaymentCustomerName(
          paymentData.order,
          sc,
          !!paymentData.isAnonymousSale,
        ),
        customer_email:
          !paymentData.isAnonymousSale && sc?.email
            ? sc.email
            : paymentData.order?.customer_email || '',
        customer_tax_id: paymentData.isAnonymousSale
          ? '000'
          : paymentData.order?.customer_tax_id || sc?.document_number || '',
        customer: paymentData.order?.customer || sc,
        payment: paymentData.order?.payment || paymentData.payment,
        cart_discount_rows: this.cartService.savedDiscountRows(),
        // QUI-576 — retención sufrida del cobro: explica Total vs lo cobrado.
        withholding: paymentData.withholding,
        invoiceDataToken: paymentData.order?.invoice_data_token,
        invoiceDataQrUrl:
          paymentData.order?.invoice_data_token && this.storeDomainHostname
            ? `${window.location.protocol}//${this.storeDomainHostname}/factura/${paymentData.order.invoice_data_token}`
            : undefined,
      });

      this.showOrderConfirmation.set(true);
      const successMessage = paymentData.isCreditSale
        ? 'Venta a crédito procesada correctamente'
        : saved.awaiting_transfer
          ? 'Venta pendiente: falta verificar la transferencia'
          : 'Venta procesada correctamente';

      this.toastService.success(successMessage);
      this.clearCartAfterCompletedSale();
      this.productRefreshCounter.update((v) => v + 1);

      if (sc?.fromQueue && sc?.queueEntryId && paymentData.order?.id) {
        this.queueService
          .consumeEntry(sc.queueEntryId, paymentData.order.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            error: (err: any) =>
              console.error('Error consuming queue entry:', err),
          });
      }

      // Finalización: limpia el estado residual del padre a su valor inicial.
      this.selectedCustomer.set(null);
      this.paymentFulfillment.set(null);
      this.paymentTableId.set(null);
      // QUI-535: el cobro ya cerró la sesión de mesa en el backend. Soltar la
      // sesión cacheada evita que la venta siguiente arranque con la mesa de la
      // anterior preseleccionada (y con needsTable() en false).
      this.restaurantIntegration.clearTableSession();

      // CP-POS-MODAL-SCOPE-001 / Phase F.8 — clear residual edit state after a
      // successful charge so the cart rail no longer renders "Actualizar"
      // (the edit-mode label) on the next sale. Without this, after paying an
      // edited order the cashier sees the shell in `mode='edit'` (button still
      // reads Actualizar) until Nueva compra runs the F.7 reset.
      this.endOrderEdit();
      this.readyToPayOrder.set(null);
      this.mode.set('create-draft');
      this.initialEntrega.set(this.resolveDefaultEntrega());
      if (paymentData.order) {
        this.holdDispatchTicket(paymentData.order);
      }
    }

    // CP-pos-checkout-enter-focus (step A.2) — venta terminada: el foco
    // vuelve al buscador (la confirmación, si abrió, re-enfoca al cerrarse).
    this.focusSearchSoon();
  }

  /**
   * «Cobrar saldo» from the confirmation of an order left with a balance (abono):
   * loads the order and opens the existing flow/pay charge modal.
   */
  onCollectBalance(event: { orderId: string; balance: number }): void {
    this.ordersService
      .getOrderById(event.orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const order: Order | null = response?.data || response || null;
          if (!order?.id) {
            this.toastService.error('No se pudo cargar la orden para cobrar el saldo.');
            return;
          }
          this.readyToPayOrder.set(order);
          this.showOrderConfirmation.set(false);
          this.completedOrder.set(null);
          this.fetchPaymentMethodsCatalog();
          this.chargeModalOpen.set(true);
        },
        error: () => {
          this.toastService.error('No se pudo cargar la orden para cobrar el saldo.');
        },
      });
  }

  /**
   * «Editar reserva» from the checkout panel: the booking is scheduled outside the
   * checkout, so close it and open the existing scheduler for that cart line.
   */
  onEditReservation(item: CartItem): void {
    this.showCheckoutModal.set(false);
    if (this.usesMobileCart()) {
      this.showCartModal.set(true);
      // The modal mounts on the next render; open its scheduler for the line right after.
      setTimeout(() => this.mobileCartModal()?.openScheduler(item), 0);
      return;
    }
    this.desktopCart()?.openScheduler(item);
  }

  onOrderConfirmationClosed(): void {
    this.showOrderConfirmation.set(false);
    this.completedOrder.set(null);
    this.focusSearchSoon();
  }

  onStartNewSale(): void {
    this.showOrderConfirmation.set(false);
    this.completedOrder.set(null);

    // CP-POS-MODAL-SCOPE-001 / Phase F.7 — Nueva compra must hand the cashier
    // a fresh POS regardless of how they got into the previous sale. If the
    // cashier was editing an order (the URL had `?editOrder=`), every signal
    // that was pinned to that order is still in memory: `editingOrderId`,
    // `editingOrder`, `currentOrderId`, `currentOrderNumber`, `linkedOrderId`,
    // `linkedOrderNumber`, the shell `mode`, the parent's `readyToPayOrder`.
    // Without a reset, the next sale hits `PUT /store/orders/:id/items` on
    // the previous order's id and silently edits the previous order again.
    this.resetEditState();
    this.currentOrderId.set(null);
    this.currentOrderNumber.set(null);
    this.mode.set('create-draft');
    this.initialEntrega.set(this.resolveDefaultEntrega());
    this.showCheckoutModal.set(false);

    // B12 — misma razón que en `onCreateOrderConfirmed`: "Nueva venta" no
    // debe arrastrar la sesión de mesa de la venta anterior. Sin esto, la
    // mesa quedaba preseleccionada (`[tableId]` lee este mismo signal) y el
    // checkout siguiente reusaba a ciegas una sesión cuya orden ya no está
    // en draft, chocando con TABLE_SESSION_ORDER_NOT_DRAFT.
    this.paymentTableId.set(null);
    this.restaurantIntegration.clearTableSession();

    // Drop the `editOrder` query param too so a browser refresh on the same
    // URL does not re-enter the edit flow.
    this.router.navigate(
      ['/admin/pos'],
      { queryParams: { editOrder: null }, queryParamsHandling: 'merge' },
    );

    this.emptyCartKeepingOrder();
    this.focusSearchSoon();
  }

  onBookingRequired(event: any): void {
    const product = event?.product ?? event;
    const variant = event?.variant ?? null;
    this.pendingBookingProduct.set(
      variant ? { ...product, selected_variant: variant } : product,
    );
    this.pendingBookingVariant.set(variant);
    this.showReservationModal.set(true);
  }

  onPosServiceScheduled(booking: any): void {
    this.focusSearchSoon();
    const prod = this.pendingBookingProduct();
    const variant = this.pendingBookingVariant();
    if (!prod) return;

    if (booking.customer && (!this.selectedCustomer() || this.selectedCustomer()?.id !== booking.customer.id)) {
      this.onCustomerSelected(booking.customer);
    }

    // QUI-1089: scheduling only stores the schedule on the cart line (new
    // line); the reservation is created by the backend together with the
    // order. Moving a saved booking is the only immediate call. On error the
    // scheduler stays open and the cart is untouched.
    const isNewStationBooking =
      prod.requires_station === true &&
      !(Number(booking?.booking_id ?? booking?.id ?? 0) > 0);
    const blocker = isNewStationBooking
      ? this.cartService.stationBookingOrderBlocker()
      : null;
    if (blocker) {
      this.toastService.error(blocker);
      return;
    }
    this.stationPersistBusy.set(true);
    this.cartService
      .scheduleServiceLine({
        block: {
          ...booking,
          product_id: Number(prod.id),
          product_variant_id: variant?.id ?? booking.product_variant_id ?? null,
          customer_id:
            booking.customer_id ??
            booking.customer?.id ??
            this.selectedCustomer()?.id ??
            null,
        },
        line: this.scheduledServiceRequest(prod, variant),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (scheduled) => {
          this.stationPersistBusy.set(false);
          this.showReservationModal.set(false);
          this.afterScheduledServiceAdded(
            prod,
            variant,
            scheduled.bookingId > 0
              ? { ...booking, booking_id: scheduled.bookingId }
              : booking,
            scheduled.state,
          );
        },
        error: (err) => {
          this.stationPersistBusy.set(false);
          this.toastService.error(
            extractApiErrorMessage(err) ||
              'No se pudo agendar el servicio. Elige otro horario.',
          );
        },
      });
  }

  private scheduledServiceRequest(prod: any, variant: any): AddToCartRequest {
    return {
      product: prod,
      quantity: 1,
      variant: variant || undefined,
    };
  }

  private afterScheduledServiceAdded(
    prod: any,
    variant: any,
    booking: any,
    cartState: CartState,
  ): void {
    // QUI-649 (P3-4): a saved booking is found by its id, not by position.
    const bookingId = Number(booking?.booking_id ?? 0);
    const addedItem =
      (bookingId > 0
        ? cartState.items.find((item) => Number(item.booking?.booking_id) === bookingId)
        : undefined) ??
      cartState.items[cartState.items.length - 1] ??
      cartState.items[0];
    if (addedItem) {
      const next = new Map(this.cartBookingsFromChild());
      next.set(addedItem.id, {
        ...booking,
        product_id: Number(prod.id),
        product_variant_id: variant?.id ?? booking.product_variant_id ?? null,
        cart_item_id: `cart-${addedItem.id}`,
      });
      this.cartBookingsFromChild.set(next);
    }
    this.cartService
      .addPendingBooking({
        id: booking.booking_id ?? 0,
        booking_number: '',
        product_id: booking.product_id ?? Number(prod.id),
        product_name: prod.name ?? '',
        product_variant_id: booking.product_variant_id ?? variant?.id ?? null,
        variant_name: variant?.name ?? undefined,
        customer_id: booking.customer_id ?? this.selectedCustomer()?.id ?? 0,
        date: booking.date,
        start_time: booking.start_time,
        end_time: booking.end_time,
        provider_name: booking.provider_name ?? undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();

    this.pendingBookingProduct.set(null);
    this.pendingBookingVariant.set(null);
    this.toastService.success('Servicio agregado al carrito con su horario');
  }

  onBookingCreated(event?: any): void {
    this.showReservationModal.set(false);
    this.focusSearchSoon();

    const reservationCustomer = event?.customer || event;
    const booking = event?.booking;

    // QUI-649 — when the backend returns `booking.order`, the reservation
    // was created with an auto-linked order. The POS adopts that order as
    // the current cart so any items the cashier adds afterward go into the
    // same order (via `PUT /store/orders/:id/items`) and the cash-out at
    // the end charges THAT order, not a brand-new one.
    //
    // We only call `adoptOrder` when an order is present. Legacy flows
    // (admin-created bookings, fallback paths) still take the
    // `addPendingBooking` route, which the existing payment payload merges
    // into the freshly-created order at cash-out.
    if (booking?.order?.id) {
      this.cartService
        .adoptOrder(booking.order.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.success(
              `Reserva creada y orden #${booking.order.order_number ?? booking.order.id} adoptada`,
            );
            this.pendingBookingProduct.set(null);
            this.pendingBookingVariant.set(null);
          },
          error: () => {
            // Adoption failed (network blip, order disappeared, etc.) —
            // fall back to the legacy add-to-cart + pending-booking flow so
            // the cashier can still operate. The reservation itself is
            // safe in the backend.
            this.fallbackAddBookingToCart(event, booking, reservationCustomer);
          },
        });
      return;
    }

    this.fallbackAddBookingToCart(event, booking, reservationCustomer);
  }

  /**
   * Legacy flow used when the reservation response does NOT include
   * `booking.order` (admin-created bookings, fallback after a failed
   * adoption). Kept as a private helper so `onBookingCreated` stays
   * readable.
   */
  private fallbackAddBookingToCart(
    event: any,
    booking: any,
    reservationCustomer: any,
  ): void {
    if (reservationCustomer && !this.selectedCustomer()) {
      const posCustomer: PosCustomer = {
        id: reservationCustomer.id,
        email: reservationCustomer.email || '',
        first_name: reservationCustomer.first_name || '',
        last_name: reservationCustomer.last_name || '',
        name: `${reservationCustomer.first_name || ''} ${reservationCustomer.last_name || ''}`.trim(),
        phone: reservationCustomer.phone || '',
        created_at: reservationCustomer.created_at || new Date(),
        updated_at: reservationCustomer.updated_at || new Date(),
      };
      this.customerService.selectCustomer(posCustomer);
      this.cartService
        .setCustomer(posCustomer)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe();
    }

    if (booking) {
      this.cartService
        .addPendingBooking({
          id: booking.id,
          booking_number: booking.booking_number,
          product_id: booking.product_id || booking.product?.id,
          product_name:
            booking.product?.name ||
            this.pendingBookingProduct()?.name ||
            'Servicio',
          product_variant_id:
            booking.product_variant_id || this.pendingBookingVariant()?.id,
          variant_name:
            booking.product_variant?.name || this.pendingBookingVariant()?.name,
          customer_id: booking.customer_id || booking.customer?.id,
          date: booking.date,
          start_time: booking.start_time,
          end_time: booking.end_time,
          provider_name: booking.provider?.display_name,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe();
    }

    if (this.pendingBookingProduct()) {
      this.cartService
        .addToCart({
          product: this.pendingBookingProduct(),
          quantity: 1,
          variant: this.pendingBookingVariant() ?? undefined,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.success(
              'Reserva creada y servicio agregado al carrito',
            );
            this.pendingBookingProduct.set(null);
            this.pendingBookingVariant.set(null);
          },
          error: () => {
            this.toastService.error(
              'Reserva creada, pero no se pudo agregar al carrito',
            );
            this.pendingBookingProduct.set(null);
            this.pendingBookingVariant.set(null);
          },
        });
    }
  }

  onBookingModalClosed(): void {
    this.showReservationModal.set(false);
    this.pendingBookingProduct.set(null);
    this.pendingBookingVariant.set(null);
    this.focusSearchSoon();
  }

  onViewOrderDetail(orderId: string): void {
    const targetOrderId = orderId || this.currentOrderId();
    if (!targetOrderId) {
      this.toastService.error(
        'No se pudo determinar la orden para mostrar el detalle',
      );
      return;
    }

    this.showOrderConfirmation.set(false);
    this.completedOrder.set(null);
    this.router.navigate(['/admin/orders', targetOrderId]);
  }

  // Mobile Cart Modal Methods
  onOpenCartModal(): void {
    this.showCartModal.set(true);
  }

  onCloseCartModal(): void {
    this.showCartModal.set(false);
    this.focusSearchSoon();
  }

  openCustomItemModal(): void {
    if (!this.canCreateCustomItems()) {
      this.toastService.warning(
        'No tienes permiso para agregar ítems personalizados',
      );
      return;
    }

    // Sin borrador que reiniciar: el modal compartido se hidrata en blanco cada
    // vez que `open` pasa a `true` (ver su `effect` de apertura).
    this.customItemModalOpen.set(true);
  }

  closeCustomItemModal(): void {
    this.customItemModalOpen.set(false);
    this.focusSearchSoon();
  }

  /**
   * La línea ya viene traducida al contrato del cobro por
   * `PosCustomItemModalComponent`; acá sólo se agrega al carrito y se devuelve
   * al cajero a la vista del carrito, que es de donde venía.
   */
  addCustomItemFromMobile(request: AddCustomItemRequest): void {
    this.cartService
      .addCustomItem(request)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.customItemModalOpen.set(false);
          // Solo móvil/tablet: en PC el carrito ya está visible al lado y
          // abrir el estado del modal-cart dejaría un signal rancio.
          if (this.usesMobileCart()) {
            this.showCartModal.set(true);
          }
          this.toastService.success('Ítem personalizado agregado');
        },
        error: (error: any) => {
          this.toastService.error(error.message || 'Error al agregar el ítem');
        },
      });
  }

  async editItemPriceFromMobile(item: CartItem): Promise<void> {
    if (!this.canEditItemPrice(item)) {
      this.toastService.warning('No tienes permiso para editar este precio');
      return;
    }

    const value = await this.dialogService.prompt(
      {
        title: 'Editar precio de venta',
        message: item.product.name,
        placeholder: 'Precio final',
        defaultValue: item.finalPrice.toString(),
        confirmText: 'Actualizar',
        cancelText: 'Cancelar',
        inputType: 'number',
      },
      { size: 'sm' },
    );

    if (value === undefined) return;
    const finalPrice = Number(value);
    if (Number.isNaN(finalPrice) || finalPrice < 0) {
      this.toastService.warning('El precio debe ser un número válido');
      return;
    }

    let reason = item.priceOverrideReason;
    if (item.itemType !== 'custom') {
      reason = await this.dialogService.prompt(
        {
          title: 'Motivo del cambio',
          message: 'Opcional, queda como referencia de auditoría de la orden.',
          placeholder: 'Ej. precio negociado con el cliente',
          defaultValue: item.priceOverrideReason || '',
          confirmText: 'Guardar',
          cancelText: 'Omitir',
        },
        { size: 'sm' },
      );
    }

    this.cartService
      .updateCartItemPrice({ itemId: item.id, finalPrice, reason })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.toastService.success('Precio actualizado'),
        // QUI-1158: on an adopted order the edit is saved by `PUT /orders/:id/items`;
        // a rejection (no permission, product without price editing) shows the server
        // message in Spanish, never the raw `HttpErrorResponse.message`.
        error: (error: unknown) =>
          this.toastService.error(
            extractApiErrorMessage(error) || 'No se pudo actualizar el precio',
          ),
      });
  }

  private canEditItemPrice(item: CartItem): boolean {
    return item.itemType === 'custom'
      ? this.canCreateCustomItems()
      : item.product.allow_pos_price_override === true &&
          this.canOverridePrices();
  }

  formatCurrency(amount: number): string {
    return this.currencyService.format(amount);
  }

  onCartItemQuantityChanged(event: { itemId: string; quantity: number }): void {
    if (event.quantity <= 0) {
      this.onCartItemRemoved(event.itemId);
      return;
    }

    this.cartService
      .updateCartItem({ itemId: event.itemId, quantity: event.quantity })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: (error: any) => {
          this.toastService.error(
            error.message || 'Error al actualizar cantidad',
          );
        },
      });
  }

  // ── Vexi: API pública del POS ───────────────────────────────────────────
  //
  // Same doctrine as `handleBarcodeScan`: every add goes through the
  // product-selection child's own `onAddToCart` / `onVariantSelected`, so
  // stock validation, variant mapping, the prepared-vs-KDS decision and the
  // toasts stay identical to a manual tap. Vexi never touches `PosCartService`
  // directly — carts built that way are the ones checkout later rejects.
  //
  // Decisions the product reserves for a human — variant, weight,
  // prepared-vs-stock, reservation, and payment — are NOT made here. They
  // return `needs_user_input` and Vexi asks.

  /**
   * Resolves a product by free text and adds it, or reports what a human has
   * to decide. Registered with `VexiPosBridgeService` while the POS is mounted.
   */
  async vexiAddProductByName(
    query: string,
    quantity: number,
  ): Promise<VexiPosActionResult> {
    const child = this.productSelectionList()[0];
    if (!child) {
      return {
        status: 'error',
        message: 'El selector de productos aún no está listo en pantalla.',
      };
    }

    const results = await firstValueFrom(
      // Same catalog as the POS grid: hotel nights (lodging) stay out of the sale.
      this.productService.searchProducts(
        { query, pos_optimized: true, is_sellable: true } as any,
        1,
        8,
      ),
    ).catch(() => null);

    const products: Product[] = (results as any)?.products ?? [];

    if (!products.length) {
      return {
        status: 'not_found',
        message: `No encontré ningún producto que coincida con "${query}".`,
      };
    }

    // More than one match is a decision, not a problem to solve by guessing:
    // adding the wrong item to a live sale is worse than one more question.
    const exact = products.filter(
      (p) => p.name?.trim().toLowerCase() === query.trim().toLowerCase(),
    );
    const candidates = exact.length === 1 ? exact : products;

    if (candidates.length > 1) {
      return {
        status: 'needs_user_input',
        message: `Hay ${candidates.length} productos que coinciden con "${query}".`,
        detail: candidates.slice(0, 5).map((p) => p.name),
      };
    }

    const product = candidates[0];

    if ((product.product_variants ?? []).length > 0) {
      // Opens the child's variant modal. The promise below does not wait for
      // the click — the command service caps the wait and reports it as
      // pending on the user.
      void child.onAddToCart(product);
      return {
        status: 'needs_user_input',
        message: `"${product.name}" tiene variantes. Le abrí el selector para que elija.`,
      };
    }

    // `onAddToCart` takes no quantity — it adds one unit and the cart merges
    // repeats into a single line. Looping reuses that exact path instead of
    // reaching past it to set a quantity directly, which would skip the stock
    // check it runs per unit.
    const units = Math.max(1, Math.min(Math.trunc(quantity) || 1, 99));
    const before = this.vexiCartUnits();

    // One shared deadline rather than one per unit: `withUserInputTimeout`
    // cuts the whole command off at 20s, so a per-unit budget would let a
    // large quantity sail past that cap and get reported as "pending on the
    // user" when it is really a stall.
    const deadline = Date.now() + 12000;

    for (let i = 0; i < units; i++) {
      await child.onAddToCart(product);
      // Verified unit by unit, and sequentially: the cart merges repeats into
      // a single line, so firing all N and checking once cannot tell "3 went
      // in" from "1 went in three times over the same line".
      const target = before + i + 1;
      if ((await this.vexiWaitForCartUnits(target, deadline)) < target) break;
    }

    // `onAddToCart` returns nothing and swallows its own refusals: out of
    // stock, not sellable, a modal it opened and is waiting on. Reporting `ok`
    // on the strength of having called it made Vexi tell the user "agregué el
    // café" over an empty cart. The cart itself is the only honest witness.
    const added = this.vexiCartUnits() - before;

    if (added <= 0) {
      return {
        status: 'error',
        message: `Pedí agregar "${product.name}" pero el carrito no lo aceptó. Puede estar sin stock, no ser vendible, o el punto de venta puede estar esperando un dato en pantalla.`,
      };
    }

    if (added < units) {
      return {
        status: 'needs_user_input',
        message: `De ${units} unidades de ${product.name} solo entraron ${added}. Revisa el stock disponible en pantalla.`,
      };
    }

    return {
      status: 'ok',
      message: `Agregué ${units > 1 ? `${units} × ` : ''}${product.name} al carrito.`,
    };
  }

  /**
   * Total units in the cart, used to tell a real add from a silent refusal.
   *
   * Units and not line count: adding a second unit of something already in the
   * cart merges into the existing line, so counting lines would read that as
   * nothing having happened.
   */
  private vexiCartUnits(): number {
    return this.cartItems().reduce(
      (total, item) => total + (Number(item.quantity) || 0),
      0,
    );
  }

  /**
   * Waits until the cart reports at least `target` units, or the deadline hits.
   *
   * The cart is the only honest witness to an add, but it has to be given time
   * to answer. `onAddToCart` resolves *before* the cart does: it subscribes to
   * `cartService.addToCart()` and returns without awaiting the round trip
   * (`pos-product-selection.component.ts:1511`). Reading the count the instant
   * that call returns therefore reads the value from before the add, which
   * reported every single successful add as a refusal.
   *
   * Resolves with whatever the count is when it stops waiting — never throws,
   * because the caller decides what a short count means.
   */
  private vexiWaitForCartUnits(
    target: number,
    deadline: number,
  ): Promise<number> {
    return new Promise<number>((resolve) => {
      const poll = () => {
        const units = this.vexiCartUnits();
        if (units >= target || Date.now() >= deadline) {
          resolve(units);
          return;
        }
        setTimeout(poll, 80);
      };
      poll();
    });
  }

  async vexiRemoveLineByName(query: string): Promise<VexiPosActionResult> {
    const needle = query.trim().toLowerCase();
    const matches = this.cartItems().filter((item) =>
      (item.product?.name ?? item.description ?? '').toLowerCase().includes(needle),
    );

    if (!matches.length) {
      return {
        status: 'not_found',
        message: `No hay ninguna línea que coincida con "${query}" en el carrito.`,
      };
    }
    if (matches.length > 1) {
      return {
        status: 'needs_user_input',
        message: `Hay ${matches.length} líneas que coinciden con "${query}". Dime cuál quitar.`,
        detail: matches.map((m) => m.product?.name ?? m.description),
      };
    }

    await firstValueFrom(this.cartService.removeFromCart(matches[0].id));
    return {
      status: 'ok',
      message: `Quité ${matches[0].product?.name ?? matches[0].description} del carrito.`,
    };
  }

  async vexiSetCustomerByQuery(query: string): Promise<VexiPosActionResult> {
    const response = await firstValueFrom(
      this.customerService.searchCustomers({ query, limit: 5 }),
    ).catch(() => null);

    const customers = (response as any)?.data ?? [];

    if (!customers.length) {
      return {
        status: 'not_found',
        message: `No encontré ningún cliente que coincida con "${query}".`,
      };
    }
    if (customers.length > 1) {
      return {
        status: 'needs_user_input',
        message: `Hay ${customers.length} clientes que coinciden con "${query}".`,
        detail: customers.map(
          (c: PosCustomer) => `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim(),
        ),
      };
    }

    this.customerService.selectCustomer(customers[0]);
    const name =
      `${customers[0].first_name ?? ''} ${customers[0].last_name ?? ''}`.trim();
    return { status: 'ok', message: `Asigné la venta a ${name}.` };
  }

  // ── Host genérico de Vexi ───────────────────────────────────────────────
  //
  // El POS ya expone sus comandos propios (`ui_pos_*`), que son mejores que
  // cualquier equivalente genérico: entienden variantes, peso y preparados. Se
  // registra también como host genérico por una sola razón — que `ui_read_screen`
  // funcione aquí. Sin eso, "cóbrame esto" en el POS no tiene referente y Vexi
  // tiene que preguntar qué es "esto" mientras lo tiene delante.

  /**
   * The POS as the generic registry sees it.
   *
   * A stable object built once, not a getter: `unregister` compares by identity, so a
   * fresh literal on every access would never match the registered one and the handle
   * would leak past the component's destruction.
   */
  private readonly vexiHostAdapter: VexiUiHost = {
    vexiModuleKey: 'pos',
    readScreen: () => this.vexiReadScreen(),
    listActions: () => this.vexiListActions(),
    runAction: (id) => this.vexiRunAction(id),
  };

  private vexiReadScreen(): VexiUiScreen {
    const cart = this.vexiReadCart();

    return {
      module_key: 'pos',
      title: 'Punto de Venta',
      visible_count: cart.lines.length,
      selection: cart.customer,
      notes: cart.lines.length
        ? `Carrito con ${cart.lines.length} línea(s), total ${cart.total}${
            cart.customer ? `, cliente ${cart.customer}` : ', sin cliente'
          }.`
        : 'El carrito está vacío.',
    };
  }

  private vexiListActions(): VexiUiAction[] {
    return [
      { id: 'cobrar', label: 'Cobrar la venta abierta', mutates: true },
      { id: 'leer_carrito', label: 'Mostrar el detalle del carrito' },
    ];
  }

  /**
   * Delegates to the typed POS commands instead of reimplementing them.
   *
   * The generic path exists so `ui_click_action` works here at all; the typed
   * `ui_pos_*` tools remain the right way in, because they understand variants,
   * weight and prepared items and the generic ones cannot.
   */
  private async vexiRunAction(id: string): Promise<VexiUiActionResult> {
    switch (id) {
      case 'cobrar':
        return this.vexiCheckout();
      case 'leer_carrito': {
        const cart = this.vexiReadCart();
        return {
          status: 'ok',
          message: `El carrito lleva ${cart.lines.length} línea(s) por ${cart.total}.`,
          detail: cart,
        };
      }
      default:
        return {
          status: 'not_found',
          message: `El Punto de Venta no tiene una acción "${id}".`,
        };
    }
  }

  vexiReadCart(): VexiPosCartSnapshot {
    const summary = this.cartSummary();
    const customer = this.selectedCustomer();

    return {
      lines: this.cartItems().map((item) => ({
        name: item.product?.name ?? item.description ?? 'Línea sin nombre',
        quantity: item.quantity ?? 0,
        unit_price: Number(item.unitPrice ?? 0),
        total: Number(item.totalPrice ?? 0),
      })),
      subtotal: Number(summary?.subtotal ?? 0),
      total: Number(summary?.total ?? 0),
      customer: customer
        ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim()
        : null,
    };
  }

  /**
   * Charges the open sale, and reports what actually happened.
   *
   * Deliberately drives `onCheckout()` — the very method the cashier's button
   * calls — instead of assembling a payment of its own. The checkout shell is
   * where fulfillment, table, payment method, cash received and change are
   * decided, and where the backend fires the KDS inside the payment
   * transaction. A second payment path written for Vexi would be a second set
   * of accounting and inventory consequences, subtly out of step with the
   * first.
   *
   * The outcome is read from the screen's own witnesses rather than from a
   * callback: the shell has three separate exits (payment completed, closed by
   * the user, closed programmatically), so a hook per exit would silently miss
   * the fourth one somebody adds later. Watching state covers all of them.
   */
  async vexiCheckout(): Promise<VexiPosActionResult> {
    if (this.isEmpty) {
      return {
        status: 'error',
        message: 'El carrito está vacío, así que no hay nada que cobrar.',
      };
    }

    if (this.isEditMode() || this.hasUnsavedOrder()) {
      return {
        status: 'error',
        message:
          'Esta venta está en modo edición de una orden existente, no en una venta nueva.',
      };
    }

    if (this.pricesInFlight() && !(await this.pricesReady())) {
      return {
        status: 'error',
        message: 'No se pudo terminar de calcular la venta. Revisa los productos y el cupón antes de cobrar.',
      };
    }

    const cart = this.vexiReadCart();
    const orderBefore = this.currentOrderNumber();

    this.onCheckout();

    // Not opening at all means a guard inside `onCheckout` refused (no cart
    // state). Reporting "waiting on the user" there would be a lie.
    if (!this.showCheckoutModal()) {
      return {
        status: 'error',
        message: 'No pude abrir el cobro para esta venta.',
      };
    }

    const settled = await this.vexiWaitForCheckoutOutcome(orderBefore);

    if (settled === 'paid') {
      return {
        status: 'ok',
        message: `Venta cobrada por ${cart.total}. Orden ${
          this.currentOrderNumber() ?? 'creada'
        }.`,
        detail: { order_number: this.currentOrderNumber(), total: cart.total },
      };
    }

    if (settled === 'abandoned') {
      return {
        status: 'needs_user_input',
        message: 'Se cerró el cobro sin completar el pago.',
      };
    }

    return {
      status: 'needs_user_input',
      message:
        'Le abrí el cobro y está eligiendo el medio de pago. La venta todavía no está cobrada.',
    };
  }

  /**
   * Resolves once the checkout shell settles: `paid` when a new order number
   * appears, `abandoned` when the shell closes without one, `pending` on
   * timeout — which is not a failure, only the end of Vexi's turn.
   */
  private vexiWaitForCheckoutOutcome(
    orderBefore: string | null,
  ): Promise<'paid' | 'abandoned' | 'pending'> {
    // Longer than the 20s cap on other POS commands on purpose: choosing a
    // payment method and counting cash is slower than picking a variant.
    const deadline = Date.now() + 90000;

    return new Promise((resolve) => {
      const poll = () => {
        const orderNow = this.currentOrderNumber();
        if (orderNow && orderNow !== orderBefore) {
          resolve('paid');
          return;
        }
        // Checked after the order number, not before: the success path closes
        // the shell and sets the order in the same handler, and the opposite
        // order would report a completed sale as abandoned.
        if (!this.showCheckoutModal()) {
          resolve('abandoned');
          return;
        }
        if (Date.now() >= deadline) {
          resolve('pending');
          return;
        }
        setTimeout(poll, 150);
      };
      poll();
    });
  }

  onCartItemRemoved(itemId: string): void {
    this.cartService
      .removeFromCart(itemId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Producto eliminado del carrito');
        },
        error: (error: any) => {
          this.toastService.error(
            error.message || 'Error al eliminar producto',
          );
        },
      });
  }

  onCheckoutFromModal(): void {
    this.showCartModal.set(false);
    this.onCheckout();
  }

  onShippingCompleted(shippingData: any): void {
    if (!this.cartState() || this.isEmpty) return;

    this.loading.set(false);
    // Fase 5·B3: el flujo delivery emite desde el shell; ciérralo.
    this.showCheckoutModal.set(false);

    if (shippingData.success) {
      this.currentOrderId.set(shippingData.order?.id);
      this.currentOrderNumber.set(shippingData.order?.order_number);

      // Plan KDS fire-flows (F2): the backend auto-fires `prepared`
      // items inside the payment $transaction for restaurant stores.
      // Surface the server's `kitchen_fire.fired_count` as a toast.
      const fireInfo: any = (shippingData as any)?.order?.kitchen_fire ??
        (shippingData as any)?.kitchen_fire;
      if (fireInfo && Number(fireInfo.fired_count) > 0) {
        this.toastService.success(
          `${fireInfo.fired_count} producto(s) enviados a cocina (ticket #${fireInfo.kitchen_ticket_id})`,
        );
        this.kitchenTicketPrint.printAfterFire(
          fireInfo.kitchen_ticket_ids ??
            (fireInfo.kitchen_ticket_id != null ? [fireInfo.kitchen_ticket_id] : []),
          undefined,
          Number(shippingData.order?.id) || null,
        );
      }

      const cs = this.cartState();
      const csm = this.cartSummary();
      const sc = this.selectedCustomer();

      this.completedOrder.set({
        ...(shippingData.order || {}),
        // QUI-1358 — el servidor envía los platos a cocina dentro del cobro.
        kitchenExpected: this.hasUnfiredPreparedItems(),
        isShippingSale: true,
        isPickupSale: shippingData.deliveryType === 'pickup',
        items:
          shippingData.order?.items ||
          cs?.items.map((item) => ({
            product_id: item.product.id,
            product_name: item.product.name,
            quantity: item.quantity,
            unit_price: item.unitPrice,
            total_price: item.totalPrice,
            variant_id: item.variant_id,
            variant_sku: item.variant_sku,
            variant_attributes: item.variant_attributes,
            variant_display_name: item.variant_display_name,
            weight: item.weight || undefined,
            weight_unit: item.weight_unit || undefined,
            // QUI-648 — la escala en la que el cajero capturó la línea, para
            // que el tiquete diga "3 m" y no "3000". `quantity` sigue siendo
            // la unidad mínima, que es lo que el backend persistió.
            sale_unit_code: item.sale_unit_code || undefined,
            sale_quantity: resolveSaleQuantity(item),
            // QUI-1080 — unidad del PRECIO ("/kg" aunque se pesaran gramos):
            // sin ella el cobro y el tiquete ponían "/g" junto a $25.000.
            price_unit_code: item.price_unit_code || undefined,
            // QUI-994 — adiciones y sus notas para la vista previa del recibo.
            option_ids: item.option_ids,
            option_labels: item.option_labels,
            option_notes: item.option_notes,
            // Respaldo local del tiquete de despacho: caja, adiciones, nota y unidad.
            dispatch_texts: cartDispatchLineTexts(item),
          })),
        subtotal: shippingData.order?.subtotal || shippingData.order?.subtotal_amount || csm.subtotal,
        tax_amount: shippingData.order?.tax_amount || csm.taxAmount,
        discount_amount:
          shippingData.order?.discount_amount || csm.discountAmount,
        total_amount: shippingData.order?.total_amount || csm.total,
        customer_name: sc
          ? `${sc.first_name} ${sc.last_name}`
          : shippingData.order?.customer_name || '',
        customer_email: sc?.email || shippingData.order?.customer_email || '',
        customer_tax_id:
          sc?.document_number || shippingData.order?.customer_tax_id || '',
        customer: shippingData.order?.customer || sc,
        payment: shippingData.order?.payment || shippingData.payment,
        cart_discount_rows: this.cartService.savedDiscountRows(),
        // QUI-576 — retención sufrida del cobro: explica Total vs lo cobrado.
        withholding: shippingData.withholding,
      });

      this.showOrderConfirmation.set(true);
      this.toastService.success(
        shippingData.deliveryType === 'pickup'
          ? 'Pedido para recoger creado correctamente'
          : 'Orden con envío creada correctamente',
      );
      this.clearCartAfterCompletedSale();
      this.productRefreshCounter.update((v) => v + 1);

      if (sc?.fromQueue && sc?.queueEntryId && shippingData.order?.id) {
        this.queueService
          .consumeEntry(sc.queueEntryId, shippingData.order.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            error: (err: any) =>
              console.error('Error consuming queue entry:', err),
          });
      }

      // Finalización: limpia el estado residual del padre a su valor inicial.
      this.selectedCustomer.set(null);
      this.paymentFulfillment.set(null);
      this.paymentTableId.set(null);
      this.endOrderEdit();
      if (shippingData.order) {
        this.holdDispatchTicket(
          shippingData.order,
          shippingData.deliveryType === 'pickup' ? 'pickup' : 'shipping',
        );
      }
    }

    // CP-pos-checkout-enter-focus (step A.2) — envío terminado: el foco
    // vuelve al buscador (la confirmación, si abrió, re-enfoca al cerrarse).
    this.focusSearchSoon();
  }

  private checkEditMode(): void {
    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const editOrderId = params['editOrder'];
        if (editOrderId) {
          this.loadOrderForEditing(editOrderId.toString());
        }
      });
  }

  private checkQuotationMode(): void {
    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const mode = params['mode'];
        const editQuotationId = params['editQuotation'];

        if (mode === 'quotation') {
          this.isQuotationMode.set(true);

          if (editQuotationId) {
            this.loadQuotationForEditing(editQuotationId);
          }
        } else {
          this.isQuotationMode.set(false);
          this.editingQuotationId.set(null);
        }
      });
  }

  /**
   * QUI-1219 · `?customer=<id>` (from the customer profile: «Crear pedido»,
   * «Crear cotización», «Crear reserva») starts the sale with that customer
   * selected. Ignored while editing an order or a quotation, which bring their
   * own customer. The cart is checked again when the customer arrives (the
   * saved cart may be recovered meanwhile) and the param is always dropped.
   */
  private checkCustomerParam(): void {
    const customerId = readCustomerParam(this.route.snapshot.queryParamMap);
    if (customerId == null) return;
    applyCustomerParam<PosCustomer>(customerId, {
      getCartState: () => this.cartService.getCurrentState(),
      fetchCustomer: (id) =>
        this.customerService.lookupCustomerById(id).pipe(takeUntilDestroyed(this.destroyRef)),
      selectCustomer: (customer) => this.onCustomerSelected(customer),
      warn: (message) => this.toastService.warning(message),
      clearParam: () => this.clearCustomerParam(),
    });
  }

  /**
   * QUI-1341 · `?replaceOrder=<id>` («Hacer venta nueva para este cliente» en una
   * venta a crédito sin productos) abre la venta con ese cliente, su vendedor y
   * sus condiciones de crédito. La anterior no cambia hasta confirmar esta. El
   * parámetro se queda mientras el reemplazo siga vigente, así recargar no lo pierde.
   * El carrito también la recuerda: al volver al POS por el menú se retoma.
   */
  private setupSaleReplacement(): void {
    const reset = () => {
      this.saleReplacement.clear();
      this.saleReplacement.reading.set(false);
    };
    this.destroyRef.onDestroy(reset);
    reset();
    const params = this.route.snapshot.queryParamMap;
    const orderId = Number(params.get(REPLACE_ORDER_PARAM));
    const fromParam =
      Number.isInteger(orderId) && orderId > 0 && !params.has('editOrder') && !params.has('mode');
    /** La anterior se está pidiendo (o no se pudo leer): no se vuelve a pedir. */
    const requested = signal(fromParam || params.has('editOrder'));

    let replacing = false;
    effect(() => {
      const active = this.saleReplacement.active();
      const cart = this.cartService.cartState();
      // Otro cliente, carrito vacío de nuevo o venta terminada: ya no reemplaza.
      if (active && !this.saleReplacement.matches(cart)) {
        untracked(() => this.saleReplacement.clear());
        return;
      }
      if (active) {
        replacing = true;
        untracked(() => this.cartService.setReplacedOrder(active.id));
        return;
      }
      if (replacing) {
        replacing = false;
        untracked(() => {
          this.cartService.setReplacedOrder(null);
          this.clearReplaceOrderParam();
        });
        return;
      }
      const remembered = cart.replacesOrderId;
      if (remembered == null || requested() || this.isQuotationMode() || this.isLayawayMode()) return;
      untracked(() => {
        requested.set(true);
        this.readRequestedSale?.(remembered);
      });
    });

    // Entrar con el parámetro y volver por el menú se leen igual: eligen al cliente
    // si el carrito está vacío y siguen frenados si hay productos sin cliente.
    this.readRequestedSale = (id) => this.loadRequestedSale(id, () => requested.set(false));
    if (fromParam) this.readRequestedSale(orderId);
  }

  /**
   * Lee la venta por reemplazar (la de `?replaceOrder=` o la que recuerda el
   * carrito) y elige a su cliente. Hasta lograrlo no se
   * cobra; si falla, queda pedida para «Reintentar» o «Quitar».
   */
  private loadRequestedSale(orderId: number, settled: () => void): void {
    const cart = () => this.cartService.getCurrentState();
    // El carrito también la recuerda, por si se sale del POS antes de leerla.
    const remember = () => {
      const { linkedOrderId, replacesOrderId } = cart();
      if (linkedOrderId == null && replacesOrderId == null) this.cartService.setReplacedOrder(orderId);
    };
    const release = () => {
      this.saleReplacement.clear();
      if (cart().replacesOrderId === orderId) this.cartService.setReplacedOrder(null);
      this.clearReplaceOrderParam();
      settled();
    };
    const keepWaiting = () => {
      this.saleReplacement.reading.set(false);
      remember();
    };

    this.saleReplacement.requested.set(orderId);
    this.saleReplacement.customerPendingOf.set(null);
    this.saleReplacement.reading.set(true);
    remember();
    this.ordersService
      .getOrderById(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => {
          // «Quitar» mientras respondía.
          if (!this.saleReplacement.reading()) return;
          const replacement = toCreditSaleReplacement(order);
          if (!replacement) {
            this.saleReplacement.reading.set(false);
            this.toastService.warning(ERROR_MESSAGES['ORD_REPLACE_NOT_AVAILABLE_001']);
            release();
            return;
          }
          let customerFailed = false;
          const action = () => resolveCustomerParamAction(cart(), replacement.customer_id);
          /** Productos sin cliente: no se le asignan solos, los elige la persona. */
          const needsCustomer = () =>
            action() === 'blocked' && cart().linkedOrderId == null && cart().customer == null;
          const settle = () => {
            if (!this.saleReplacement.reading()) return;
            if (needsCustomer() || (customerFailed && action() === 'apply')) {
              keepWaiting();
              if (needsCustomer()) this.saleReplacement.customerPendingOf.set(replacement.order_number);
              return;
            }
            this.saleReplacement.reading.set(false);
            // `start` va después del cliente: el efecto suelta un reemplazo ajeno.
            if (action() === 'skip-same') {
              this.saleReplacement.start(replacement);
              settled();
            } else {
              release();
            }
          };
          applyCustomerParam<PosCustomer>(replacement.customer_id, {
            getCartState: cart,
            fetchCustomer: (id) =>
              this.customerService.lookupCustomerById(id).pipe(
                tap((lookup) => (customerFailed = lookup.status === 'error')),
                takeUntilDestroyed(this.destroyRef),
              ),
            selectCustomer: (customer) => this.onCustomerSelected(customer),
            warn: (message) =>
              this.toastService.warning(
                this.saleReplacement.reading() && needsCustomer()
                  ? replacedSaleCustomerMessage(replacement.order_number)
                  : message,
              ),
            clearParam: settle,
          });
        },
        error: () => {
          if (!this.saleReplacement.reading()) return;
          keepWaiting();
          this.toastService.error(
            'No se pudo cargar la venta anterior que esta reemplaza. Usa «Reintentar» antes de cobrar.',
          );
        },
      });
  }

  retrySaleReplacement(): void {
    if (this.saleReplacement.reading()) return;
    const orderId =
      this.saleReplacement.requested() ?? this.cartService.getCurrentState().replacesOrderId;
    if (orderId != null) this.readRequestedSale?.(orderId);
  }

  /** «Quitar»: la venta sigue sin reemplazar a ninguna, se haya leído o no. */
  dropSaleReplacement(): void {
    if (this.saleReplacement.reading() || this.saleReplacement.requested() != null) {
      this.saleReplacement.reading.set(false);
      this.clearReplaceOrderParam();
    }
    this.saleReplacement.clear();
    this.cartService.setReplacedOrder(null);
  }

  private clearReplaceOrderParam(): void {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { [REPLACE_ORDER_PARAM]: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private clearCustomerParam(): void {
    this.router.navigate([], { relativeTo: this.route, ...CLEAR_CUSTOMER_PARAM_EXTRAS });
  }

  private checkLayawayMode(): void {
    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const mode = params['mode'];
        if (mode === 'layaway') {
          this.isLayawayMode.set(true);
        } else {
          this.isLayawayMode.set(false);
        }
      });
  }

  private loadQuotationForEditing(quotationId: string): void {
    this.loading.set(true);
    this.quotationsService
      .getQuotationById(Number(quotationId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const quotation = response?.data || response;
          const items = (quotation.quotation_items || []).map((item: any) => ({
            product: {
              id: item.product_id?.toString() || item.product?.id?.toString(),
              name: item.product_name || item.product?.name,
              price: item.unit_price,
              image_url: item.product?.image_url || '',
              stock: 999,
              track_inventory: false,
              tax_assignments: item.product?.tax_assignments || [],
            },
            quantity: item.quantity,
            unitPrice: item.unit_price,
            totalPrice: item.total_price,
            taxAmount: item.tax_amount_item || 0,
          }));

          // Solo local: `clearCart` cancelaría la orden guardada que estuviera cargada.
          this.cartService
            .clearCartAfterCompletedSale()
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe(() => {
              items.forEach((item: any) => {
                this.cartService
                  .addToCart({
                    product: item.product,
                    quantity: item.quantity,
                  })
                  .pipe(takeUntilDestroyed(this.destroyRef))
                  .subscribe();
              });
            });

          if (quotation.customer) {
            const customer: PosCustomer = {
              id: quotation.customer.id,
              first_name: quotation.customer.first_name,
              last_name: quotation.customer.last_name,
              name: `${quotation.customer.first_name} ${quotation.customer.last_name}`,
              email: quotation.customer.email || '',
              phone: quotation.customer.phone || '',
              document_number: quotation.customer.document_number || '',
              created_at: quotation.customer.created_at || new Date(),
              updated_at: quotation.customer.updated_at || new Date(),
            };
            this.customerService.selectCustomer(customer);
            this.cartService
              .setCustomer(customer)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe();
          }

          this.editingQuotationId.set(quotationId);
          this.loading.set(false);
          this.toastService.info(
            `Editando Cotización #${quotation.quotation_number}`,
          );
        },
        error: () => {
          this.loading.set(false);
          this.toastService.error('Error al cargar cotización');
          this.router.navigate(['/admin/orders/quotations']);
        },
      });
  }

  private loadOrderForEditing(orderId: string): void {
    this.loading.set(true);
    // QUI-audit-round-1: marcar el modo ANTES de pedir los productos. Si la
    // carga falla (producto embebido ausente, sin conexión, etc.), el handler
    // de error resetea todas las señales de edición y limpia el queryParam
    // `editOrder`. Antes, si la respuesta llegaba pero el load fallaba, el
    // shell quedaba colgado con `isEditMode` parcialmente verdadero.
    // Antes se suelta la orden que se estuviera editando.
    this.resetEditState();
    this.isEditMode.set(true);
    this.ordersService
      .getOrderById(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const order: Order = response.data || response;

          if (order.state !== 'created' && order.state !== 'draft') {
            this.loading.set(false);
            // QUI-audit-round-2: el handler no reseteaba `editingOrder` ni
            // `readyToPayOrder` antes del toast, dejando residuos de un intento
            // previo en pantalla. Forzamos la limpieza aquí también.
            this.readyToPayOrder.set(null);
            this.editingOrder.set(null);
            this.resetEditState();
            this.toastService.error(
              'Solo se pueden editar ordenes en estado "Creada" o "Borrador"',
            );
            this.clearEditOrderQueryParam();
            this.router.navigate(['/admin/orders', orderId]);
            return;
          }

          this.cartService
            .loadFromOrder(order)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.editingOrderId.set(orderId);
                this.editingOrderNumber.set(order.order_number);
                this.editingOrder.set(order);
                this.mode.set('edit');
                if (this.cartService.restoreEditAfterUpdate(Number(orderId))) {
                  this.toastService.info('Conservamos los cambios que tenías sin guardar en esta orden.');
                }
                // Modificar una orden de mesa sin cobrar: la orden ya trae su
                // sesion de mesa abierta. Se hidrata en la integracion para que
                // el checkout no vuelva a pedir mesa y el cobro use la MISMA
                // sesion (table_session_id) en vez de abrir otra.
                this.hydrateTableSessionFromOrder(order);
                // CP-POS-MODAL-SCOPE-001 / Phase F.12 — Modificar must NOT
                // auto-open the checkout shell. The cashier expects to
                // see ONLY the cart with the order's items rehydrated
                // so they can edit quantities, add/remove products,
                // change customer, and click Guardar / Actualizar /
                // Cobrar at their own pace. The shell opens only when
                // they click Cobrar explicitly.
                // Clear stale charge state from a previous edit attempt.
                this.readyToPayOrder.set(null);
                this.chargeModalOpen.set(false);
                this.showCheckoutModal.set(false);
                this.loading.set(false);
                this.toastService.info(`Editando Orden #${order.order_number}`);
              },
              error: (err) => {
                this.loading.set(false);
                this.readyToPayOrder.set(null);
                this.editingOrder.set(null);
                this.resetEditState();
                const msg =
                  (err && (err.message || (err as any).userMessage)) ||
                  'Error al cargar los productos de la orden';
                this.toastService.error(msg);
                this.clearEditOrderQueryParam();
              },
            });
        },
        error: (err) => {
          this.loading.set(false);
          this.readyToPayOrder.set(null);
          this.editingOrder.set(null);
          this.resetEditState();
          this.toastService.error('Error al cargar la orden para edición');
          this.clearEditOrderQueryParam();
          this.router.navigate(['/admin/orders']);
        },
      });
  }

  /** El carrito es de una orden guardada y tiene cambios que ella todavía no tiene. */
  private hasUnsavedOrder(): boolean {
    const { linkedOrderId, hasUnsavedChanges } = this.cartService.getCurrentState();
    return linkedOrderId != null && hasUnsavedChanges === true;
  }

  /**
   * QUI-1435 — al salir de la caja y volver, el carrito conserva la orden con
   * sus cambios sin guardar, pero la edición se perdió. Se retoma sin recargar
   * las líneas, para que «Cobrar» pida «Actualizar» antes: cobrada tal cual, la
   * orden quedaría debiendo la diferencia.
   */
  private resumeOrderEdit(action: () => void): void {
    if (this.loading()) return;
    const orderId = Number(this.cartService.getCurrentState().linkedOrderId);
    this.loading.set(true);
    this.ordersService
      .getOrderById(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order: Order) => {
          this.loading.set(false);
          const cart = this.cartService.getCurrentState();
          // El cajero pasó a otra venta mientras respondía.
          if (Number(cart.linkedOrderId) !== orderId) return;
          if (order.state !== 'created' && order.state !== 'draft') {
            this.toastService.error(
              'Solo se pueden editar ordenes en estado "Creada" o "Borrador"',
            );
            this.router.navigate(['/admin/orders', orderId]);
            return;
          }
          // Otra persona la cambió: guardar este carrito borraría lo que agregó.
          const savedBase = savedOrderTipBase(order);
          if (
            savedBase != null &&
            cart.savedTipBase != null &&
            differsByAtLeastCents(savedBase, cart.savedTipBase, 1)
          ) {
            this.toastService.warning(
              'La orden cambió desde otro lugar. La cargamos de nuevo, sin tus cambios sin guardar: revísala antes de cobrar.',
            );
            this.loadOrderForEditing(String(orderId));
            return;
          }
          this.isEditMode.set(true);
          this.editingOrderId.set(String(orderId));
          this.editingOrderNumber.set(order.order_number);
          this.editingOrder.set(order);
          this.readyToPayOrder.set(null);
          this.hydrateTableSessionFromOrder(order);
          action();
        },
        error: () => {
          this.loading.set(false);
          this.toastService.error('No se pudo leer la orden. Intenta cobrar de nuevo.');
        },
      });
  }

  /**
   * Helper invoked from every error path of `loadOrderForEditing`: keeps the
   * state machine clean and prevents the "back to POS keeps re-entering edit"
   * bug by clearing the `editOrder` query param whenever the entry to edit
   * mode aborted.
   */
  /**
   * Hidrata `currentTableSession` con la sesion de mesa ABIERTA de la orden que
   * se edita (`GET /store/orders/:id` incluye `table_sessions`, ultima primero).
   * Sin sesion abierta limpia cualquier residuo, para no cobrar contra una mesa ajena.
   */
  private hydrateTableSessionFromOrder(order: any): void {
    const open = (order?.table_sessions ?? []).find(
      (s: any) => s && !s.closed_at,
    );
    if (!open) {
      this.restaurantIntegration.clearTableSession();
      return;
    }
    this.restaurantIntegration.currentTableSession.set({
      ...open,
      order_id: order.id,
      store_id: order.store_id,
    } as any);
  }

  private resetEditState(): void {
    const editingId = this.editingOrderId();
    const cached = this.restaurantIntegration.currentTableSession();
    if (editingId != null && cached && String(cached.order_id) === String(editingId)) {
      this.restaurantIntegration.clearTableSession();
    }
    this.isEditMode.set(false);
    this.editingOrder.set(null);
    this.editingOrderId.set(null);
    this.editingOrderNumber.set(null);
    this.readyToPayOrder.set(null);
    this.chargeModalOpen.set(false);
    if (this.mode() === 'edit') {
      this.mode.set('create-draft');
    }
  }

  /**
   * La edición dura lo que el carrito siga atado a esa orden: si se cobró, se
   * vació, se quitó la última línea o entró otra venta, lo siguiente es nuevo.
   */
  private setupOrderEditEnd(): void {
    effect(() => {
      const editingId = this.editingOrderIdAsNumber();
      if (editingId == null) return;
      if (Number(this.cartService.cartState().linkedOrderId) === editingId) return;
      untracked(() => this.endOrderEdit());
    });
  }

  /**
   * QUI-1435 — una orden guardada que cambia con el cobro abierto (otro cliente,
   * el cupón que se cayó) pasa a edición: el cobro pide «Actualizar» primero.
   */
  private setupSavedOrderGuard(): void {
    effect(() => {
      if (!this.showCheckoutModal() || this.isEditMode() || !this.hasUnsavedOrder()) return;
      untracked(() => this.resumeOrderEdit(() => this.mode.set('edit')));
    });
    this.paymentService.savedTotalDiffers$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((order) => {
        if (this.cartService.syncWithSavedOrder(order)) {
          this.toastService.warning(
            'La orden cambió desde otro lugar. La cargamos de nuevo: revisa el total antes de cobrar.',
          );
        }
      });
    // El aviso con los dos totales lo da el error del cobro. En una orden guardada
    // la lista de promociones de la caja puede estar vieja: sin leerla otra vez,
    // volvería a poner la vencida después de «Actualizar».
    this.paymentService.saleTotalChanged$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((sale) => {
        this.cartService.showServerTotals(sale);
        if (sale.order_id != null) this.desktopCart()?.reloadPromotions();
      });
  }

  /**
   * Termina la edición de una orden guardada: la venta siguiente es nueva. Quita
   * `editOrder` sin dejarlo en el historial, para que «atrás» no la reabra.
   */
  private endOrderEdit(): void {
    this.resetEditState();
    if (!this.route.snapshot.queryParamMap.has('editOrder')) return;
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { editOrder: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private clearEditOrderQueryParam(): void {
    this.router.navigate(
      ['/admin/pos'],
      { queryParams: { editOrder: null }, queryParamsHandling: 'merge' },
    );
  }

  /**
   * Phase D.2 — update an existing order via `PUT /store/orders/:id/editor`.
   *
   * On success:
   *  - DO NOT clear the cart (cashier keeps editing context).
   *  - DO NOT navigate to detail (the only logical next step is "Cobrar").
   *  - Set `readyToPayOrder` to the FRESH order returned by the backend so the
   *    `Cobrar` CTA renders. `flow/pay` will charge THAT order, never a stale
   *    snapshot.
   *
   * Empty-cart guard: a save with zero items would push `items: []` and the
   * editor endpoint would either no-op (silently losing the cashier's work)
   * or reject the request. We block here with the same `EMPTY_CART_MESSAGE`
   * used by the create flow so the operator sees a consistent reason.
   *
   * On error: surface the typed message via `parseApiError` (no raw Prisma /
   * container strings reach the cashier).
   */
  private updateExistingOrder(): void {
    const orderId = this.editingOrderId();
    // El carrito del servicio: la copia aún no trae lo escrito en este toque.
    const state = this.cartService.getCurrentState();
    if (!state || !orderId) return;
    if (!state.items || state.items.length === 0) {
      this.toastService.warning(EMPTY_CART_MESSAGE);
      return;
    }

    this.loading.set(true);
    let dto: Record<string, any>;
    try {
      dto = this.buildEditorRequest(state);
    } catch (err: any) {
      // Local `POS_CUSTOMER_REQUIRED_001` thrown by the mapper (defensive).
      this.loading.set(false);
      const code = err?.errorCode as string | undefined;
      if (code) {
        this.toastService.error(
          err?.message || 'No se pudo preparar la orden para guardar.',
        );
        return;
      }
      throw err;
    }
    this.cartService
      .saveOrder(() => this.ordersService.updateOrderFromEditor(orderId, dto))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedOrder: Order) => {
          this.loading.set(false);
          // Refresh editor metadata so shipping/address/payment state reflect
          // the server's authoritative snapshot.
          this.editingOrder.set(updatedOrder);
          this.readyToPayOrder.set(updatedOrder);
          // QUI-1324 — guardado: «Imprimir ticket» vuelve a la orden.
          this.cartService.markSaved(updatedOrder);
          // Stay in POS and keep the original draft identity. The cashier may
          // keep editing or choose Cobrar separately.
          this.toastService.success(
            `Orden #${updatedOrder.order_number} guardada`,
          );
          this.fetchPaymentMethodsCatalog();
        },
        error: (err) => {
          this.loading.set(false);
          const parsed = this.ordersService.extractApiError(err);
          this.toastService.error(
            parsed.message || 'Error al actualizar la orden',
          );
        },
      });
  }

  /**
   * Mapper: CartState → UpdateOrderEditorRequest.
   *
   * The editor contract on `PUT /store/orders/:id/editor` is a small subset
   * of the cart: items (snake_case), customer_id, coupon_code, promotion_ids,
   * public + internal notes, and the shipping fields. The previous code
   * shipped the entire `CartState` shape — which leaked `payment_*`,
   * `credit_*`, KDS flags, `serial_*` and `inventory_committed_at_fire` and
   * made Prisma 7 reject the request. The backend never received a clean
   * payload and the cashier never saw Cobrar.
   *
   * Customer fallback: a persisted customer or alias remains attached when
   * Guardar is used without the checkout wizard. Anonymous drafts remain
   * anonymous; the backend POS policy is authoritative.
   *
   * Shipping is intentionally omitted. Guardar has no shipping editor and
   * resending its snapshot would trigger a new quote. Cobrar still uses the
   * shell's buildEditorShippingPayload for explicit shipping edits.
   *
   * Undefined keys are omitted, not nulled — the editor endpoint treats
   * absent keys as "no change" and any explicit `null` could clear a value
   * the cashier did not intend to clear.
   *
   * `saveDraft` keeps using the cart-shaped builder in `PosPaymentService` —
   * drafts are a different endpoint with a different contract.
   */
  private buildEditorRequest(state: CartState): Record<string, any> {
    const cartCustomerId = state.customer?.id
      ? Number(state.customer.id)
      : null;
    const orderCustomerId = this.editingOrder()?.customer_id
      ? Number(this.editingOrder()!.customer_id)
      : null;
    const customerId = cartCustomerId ?? orderCustomerId;
    // A persisted anonymous/alias draft is already authorized by the POS
    // policy. Requiring a customer here would make the no-wizard save path
    // impossible for those orders; the editor endpoint is authoritative.
    const customerAlias = customerId == null
      ? this.editingOrder()?.customer_alias?.trim() || undefined
      : undefined;
    const appliedCoupon = state.appliedCoupon;
    const promotionIds = (state.appliedDiscounts ?? [])
      .map((d: any) => Number(d.promotion_id))
      .filter((id: number) => Number.isFinite(id));

    const items = (state.items ?? []).map((item: any) => {
      const productId = item?.product?.id;
      const variantId = item?.variant_id ?? item?.product_variant_id ?? null;
      const isCustomItem =
        item?.itemType === 'custom' ||
        (typeof productId === 'string' && productId.startsWith('custom-'));
      const productIdNumeric = isCustomItem
        ? null
        : typeof productId === 'string'
          ? parseInt(productId, 10)
          : Number(productId ?? 0) || null;
      const variantIdNumeric =
        variantId == null ? null : Number(variantId) || null;
      const productName = item?.product?.name ?? '';

      // CP-POS-SVC-PERF-001 / D.2 — atomic booking block per item.
      // The cart scheduler emits `bookingsChanged`; we stash it in
      // `cartBookingsFromChild` and attach the matching booking here so
      // the backend editor creates/updates the `bookings` row in the
      // same $transaction that persists the order_items. Re-agendar
      // sends `booking_id` so the existing row is updated in place.
      const scheduled =
        this.cartBookingsFromChild?.()?.get?.(item?.id) ?? null;
      // QUI-1501 — una cita ya guardada que no se movió en esta sesión viaja
      // solo con su id: el servidor la enlaza a la línea recreada y no la cambia.
      const savedBookingId = Number(item?.booking?.booking_id ?? 0);
      const keepsBooking = savedBookingId > 0 && !scheduled?.booking_id;
      const bookingBlock = keepsBooking ? null : scheduled;

      return {
        item_type: isCustomItem ? 'custom' : (item?.itemType ?? 'product'),
        product_id: productIdNumeric,
        product_variant_id: variantIdNumeric,
        product_name: productName,
        product_sku: item?.product?.sku ?? null,
        variant_sku: item?.variant_sku ?? null,
        variant_attributes: item?.variant_attributes ?? null,
        // Hotfix G — the note travels in `notes` (below), not in `description`.
        description: item?.description ?? null,
        quantity: Number(item?.quantity ?? 0),
        unit_price: Number(item?.unitPrice ?? 0),
        // F-002-like (C.8, mismo defecto que `serializeItemsForAdoptedOrder`
        // en `pos-cart.service.ts`): `item?.totalPrice`/`finalPrice` son
        // BRUTO (`finalUnitPrice × quantity`) mientras `unit_price` de
        // arriba es BASE — mandar ambos en la misma fila persistía
        // `order_items.total_price` bruto junto a `unit_price` neto,
        // violando DB-01 (`total_price = unit_price × price_units`, donde
        // `price_units = resolveLineUnits`, no `quantity` — revisión
        // 2026-09-14: `quantity` a secas desincroniza esta línea contra
        // `tax_amount_item` de abajo, que ya usa `resolveLineUnits`, en
        // productos de peso o con escala de precio). Ahora queda en la
        // MISMA magnitud que `unit_price` y con el MISMO multiplicador que
        // `tax_amount_item`.
        total_price:
          Number(item?.unitPrice ?? 0) * resolveLineUnits(item),
        final_unit_price: Number(item?.finalPrice ?? item?.unitPrice ?? 0),
        // F-003 (C.8, blocker) — `item?.taxAmount` es el total DE LÍNEA; el
        // editor multiplica `tax_amount_item` por el multiplicador de línea
        // para las líneas sin `product_id` (custom/servicio), así que había
        // que mandarlo dividido — igual que `pos-payment.service.ts:180-183`
        // y `pos-order.service.ts:1095-1098` ya hacen para el mismo campo.
        tax_amount_item: (() => {
          const lineUnits = resolveLineUnits(item);
          const taxAmount = Number(item?.taxAmount ?? 0);
          return taxAmount > 0 && lineUnits > 0
            ? Number((taxAmount / lineUnits).toFixed(2))
            : 0;
        })(),
        ...(item?.taxRate != null && item.taxRate !== ''
          ? { tax_rate: Number(item.taxRate) }
          : {}),
        tax_category_id: item?.taxCategoryId ?? null,
        applied_price_tier_id: item?.applied_price_tier_id ?? null,
        ...scannedBarcodeOf(item ?? {}),
        ...weightPayload(item),
        // QUI-1357 — motivo del cambio de precio (solo auditoría: el servidor
        // calcula la línea igual que sin él).
        ...(item?.isPriceOverridden === true && item?.priceOverrideReason
          ? { price_override_reason: item.priceOverrideReason }
          : {}),
        // Hotfix G — the KDS, comanda and production read `order_items.notes`.
        // Always sent as text: '' clears it; the server keeps the line's
        // internal schedule marker.
        notes: String(item?.notes ?? '').trim(),
        // Strip the echo fields that are only used by the cart-to-modal
        // pipeline; the editor DTO only accepts the canonical booking
        // shape (booking_id?, provider_id?, date, start_time, end_time,
        // notes?, service_location_type?).
        ...(keepsBooking ? { booking: { booking_id: savedBookingId } } : {}),
        ...(bookingBlock
          ? {
              booking: {
                booking_id: bookingBlock.booking_id,
                provider_id: bookingBlock.provider_id,
                date: bookingBlock.date,
                start_time: bookingBlock.start_time,
                end_time: bookingBlock.end_time,
                notes: bookingBlock.notes ?? '',
                service_location_type: bookingBlock.service_location_type ?? 'shop',
              },
            }
          : {}),
      };
    });

    return {
      customer_id: customerId,
      customer_alias: customerAlias,
      coupon_code: appliedCoupon?.code ?? null,
      promotion_ids: promotionIds,
      items,
      // Round 3 MAJOR #3 — never send empty strings for `notes` /
      // `internal_notes`. The backend's `?? ''` default kicks in when the key
      // is omitted (and `forbidNonWhitelisted` deletes the field on
      // unexpected keys). Empty string would survive a a round-trip and pin the
      // order's notes to "" — exactly the silent data loss Round 1 audited
      // for the cart path.
      ...(state.notes ? { notes: state.notes } : {}),
      ...(state.internalNotes ? { internal_notes: state.internalNotes } : {}),
      // The cart only holds the persisted shipping snapshot here; there is no
      // shipping editor in this direct Guardar path. Omit all shipping keys so
      // PUT /editor preserves the existing quote instead of re-quoting it.
    };
  }

  private loadStoreSettings(): void {
    // The read below already brings any section the login copy lacks: one
    // request on open, not two.
    this.posSettingsHydrationRequested = true;
    this.store
      .select(selectStoreSettings)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((storeSettings: any) => {
        if (!storeSettings) {
          return;
        }

        if (!storeSettings.pos) {
          this.hydrateMissingPosSettings();
          return;
        }

        this.applyPosSettings(storeSettings);
      });
    // Re-read the store settings on every POS open. The NgRx
    // `selectStoreSettings` snapshot is captured at login and persisted, so
    // changes made later from another tab/session (scanner, scale, variable
    // barcodes, cash register, reservations policy…) would otherwise need a
    // re-login. `getSettings` publishes the fresh payload into the store; the
    // subscription above applies it and the scanner/scale signals follow.
    this.settingsService
      .getSettings({ forceRefresh: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (this.posSettingsMissing && response?.data?.pos) {
            this.applyPosSettings(response.data);
          }
        },
        error: () => {
          // best-effort: the login snapshot stays in place, and an incomplete
          // one gets its own attempt.
          this.posSettingsHydrationRequested = false;
          if (this.posSettingsMissing) {
            this.hydrateMissingPosSettings();
          }
        },
      });
  }

  private applyPosSettings(settings: any): void {
    if (settings?.general?.timezone) {
      this.storeTimezone.set(settings.general.timezone);
    }

    const posSettings = settings?.pos;
    if (!posSettings) {
      return;
    }

    this.enableScheduleValidation.set(
      posSettings.enable_schedule_validation === true,
    );
    this.businessHours.set(posSettings.business_hours || {});

    const cashRegisterSettings = posSettings.cash_register;
    const crEnabled = cashRegisterSettings?.enabled === true;
    this.cashRegisterEnabled.set(crEnabled);
    this.cashRegisterService.setFeatureEnabled(crEnabled);
    // "Bodega de la caja": the open register is the stock source, so a sale
    // without the operator's own session is never possible under that scope.
    this.paymentService.setRequireSessionForSales(
      cashRegisterSettings?.require_session_for_sales === true ||
        settings?.inventory?.pos_stock_scope === 'register_location',
    );

    if (crEnabled && !this.cashRegisterSessionInitialized) {
      this.cashRegisterSessionInitialized = true;
      this.initCashRegisterSession();
    } else if (!crEnabled) {
      this.cashRegisterSessionInitialized = false;
      this.cashRegisterService.clearSession();
      this.activeSession.set(null);
    }

    const customerQueueSettings = posSettings.customer_queue;
    const cqEnabled = customerQueueSettings?.enabled === true;
    this.queueEnabled.set(cqEnabled);
    if (cqEnabled && !this.queueSubscriptionInitialized) {
      this.queueSubscriptionInitialized = true;
      this.initQueueSubscription();
    } else if (!cqEnabled) {
      this.queueSubscriptionInitialized = false;
    }

    if (!cashRegisterSettings || !customerQueueSettings) {
      this.hydrateMissingPosSettings();
    }

    this.validateLocalScheduleIfNeeded();
  }

  private hydrateMissingPosSettings(): void {
    this.posSettingsMissing = true;
    if (this.posSettingsHydrationRequested) {
      return;
    }

    this.posSettingsHydrationRequested = true;
    this.settingsService
      .getSettings({ forceRefresh: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response?.data?.pos) {
            this.applyPosSettings(response.data);
          }
        },
        error: (error) => {
          console.warn('No se pudo hidratar la configuración POS', error);
        },
      });
  }

  private validateLocalScheduleIfNeeded(): void {
    if (
      this.scheduleHandledByBackend() ||
      !this.scheduleStatusChecked() ||
      !this.enableScheduleValidation()
    ) {
      return;
    }

    const localOutOfHours = !this.isWithinBusinessHours();
    if (!localOutOfHours) {
      return;
    }

    this.isActuallyOutOfHours.set(true);
    if (this.canBypassSchedule()) {
      return;
    }

    this.isOutOfHours.set(true);
    this.nextOpenTime.set(this.getLocalNextOpenDay());
    this.outOfHoursMessage.set(
      'El punto de venta está fuera del horario de atención configurado (Validación local).',
    );
  }

  private initQueueSubscription(): void {
    this.queueService
      .loadQueue()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();

    this.queueService.waitingCount
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((count) => {
        this.queueCount.set(count);
      });
  }

  onOpenQueueModal(): void {
    this.editingCustomer.set(null);
    this.openInQueueMode.set(true);
    this.showCustomerModal.set(true);
  }

  private getDateInTimezone(): { day: number; hours: number; minutes: number } {
    const now = new Date();
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: this.storeTimezone(),
        weekday: 'short',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(now);

      const weekdayStr = parts.find((p) => p.type === 'weekday')?.value || '';
      const hoursVal = parseInt(
        parts.find((p) => p.type === 'hour')?.value || '0',
        10,
      );
      const minutesVal = parseInt(
        parts.find((p) => p.type === 'minute')?.value || '0',
        10,
      );

      const weekdayMap: Record<string, number> = {
        Sun: 0,
        Mon: 1,
        Tue: 2,
        Wed: 3,
        Thu: 4,
        Fri: 5,
        Sat: 6,
      };
      const dayVal = weekdayMap[weekdayStr] ?? now.getDay();

      return { day: dayVal, hours: hoursVal, minutes: minutesVal };
    } catch {
      return {
        day: now.getDay(),
        hours: now.getHours(),
        minutes: now.getMinutes(),
      };
    }
  }

  private isWithinBusinessHours(): boolean {
    if (!this.enableScheduleValidation()) {
      return true;
    }

    const { day, hours, minutes } = this.getDateInTimezone();
    const dayNames = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ];
    const currentDayName = dayNames[day];

    const todayHours = this.businessHours()?.[currentDayName];

    if (!todayHours) {
      return true;
    }

    const currentTime = hours * 60 + minutes;

    // Custom mode: multiple blocks
    if (todayHours.blocks && todayHours.blocks.length > 0) {
      for (const block of todayHours.blocks) {
        if (block.open === 'closed' || block.close === 'closed') continue;
        const [oH, oM] = block.open.split(':').map(Number);
        const [cH, cM] = block.close.split(':').map(Number);
        const openTime = oH * 60 + oM;
        const closeTime = cH * 60 + cM;
        if (currentTime >= openTime && currentTime <= closeTime) return true;
      }
      return false;
    }

    // Continuous mode: single block
    if (todayHours.open === 'closed' || todayHours.close === 'closed') {
      return false;
    }

    const [openHour, openMinute] = todayHours.open.split(':').map(Number);
    const [closeHour, closeMinute] = todayHours.close.split(':').map(Number);

    const openTime = openHour * 60 + openMinute;
    const closeTime = closeHour * 60 + closeMinute;

    return currentTime >= openTime && currentTime <= closeTime;
  }

  private getLocalNextOpenDay(): string {
    const dayNames = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ];
    const spanishDays: Record<string, string> = {
      sunday: 'Domingo',
      monday: 'Lunes',
      tuesday: 'Martes',
      wednesday: 'Miércoles',
      thursday: 'Jueves',
      friday: 'Viernes',
      saturday: 'Sábado',
    };

    const { day, hours, minutes } = this.getDateInTimezone();
    const curMinutes = hours * 60 + minutes;

    const todayName = dayNames[day];
    const todayHours = this.businessHours()?.[todayName];

    if (todayHours) {
      if (todayHours.blocks && todayHours.blocks.length > 0) {
        for (const block of todayHours.blocks) {
          if (block.open !== 'closed' && block.close !== 'closed') {
            const [openH, openM] = block.open.split(':').map(Number);
            if (curMinutes < openH * 60 + openM) {
              return `Hoy ${this.formatBlocksForDisplay(todayHours.blocks)}`;
            }
          }
        }
      } else if (todayHours.open !== 'closed' && todayHours.close !== 'closed') {
        const [openH, openM] = todayHours.open.split(':').map(Number);
        if (curMinutes < openH * 60 + openM) {
          return `Hoy ${todayHours.open} - ${todayHours.close}`;
        }
      }
    }

    for (let i = 1; i <= 7; i++) {
      const dayIndex = (day + i) % 7;
      const dayName = dayNames[dayIndex];
      const bh = this.businessHours()?.[dayName];
      if (!bh) continue;

      if (bh.blocks && bh.blocks.length > 0) {
        const hasOpen = bh.blocks.some(b => b.open !== 'closed' && b.close !== 'closed');
        if (hasOpen) {
          return `${spanishDays[dayName]} ${this.formatBlocksForDisplay(bh.blocks)}`;
        }
      } else if (bh.open !== 'closed' && bh.close !== 'closed') {
        return `${spanishDays[dayName]} ${bh.open} - ${bh.close}`;
      }
    }

    return 'Consultar configuración';
  }

  private formatBlocksForDisplay(blocks: Array<{ open: string; close: string }>): string {
    return blocks
      .filter(b => b.open !== 'closed' && b.close !== 'closed')
      .map(b => `${b.open} - ${b.close}`)
      .join(', ');
  }

  private initCashRegisterSession(): void {
    this.cashRegisterService
      .fetchActiveSession()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((session) => {
        if (session !== null) {
          this.cashRegisterService.activeSession.set(session);
        }
      });
  }

  onSessionOpened(session: CashRegisterSession): void {
    this.cashRegisterService.activeSession.set(session);
    this.showSessionOpenModal.set(false);
    this.toastService.success(`Caja "${session.register?.name}" abierta`);
    this.focusSearchSoon();
  }

  onSessionClosed(session: CashRegisterSession): void {
    this.cashRegisterService.activeSession.set(null);
    this.showSessionCloseModal.set(false);
    this.focusSearchSoon();

    // QUI-1171 — cierre de caja ciego: sin diferencia ni resumen IA.
    if (session.blind_close) {
      this.toastService.info('Caja cerrada', 'Cierre de Caja', 6000);
      return;
    }

    this.closedSessionIdForSummary.set(session.id);
    this.showAISummaryModal.set(true);

    const diff = Number(session.difference || 0);
    const word = cashDifferenceWord(diff);
    const diffStr = `${word === 'sobra' ? '+' : ''}${this.currencyService.format(diff)}`;
    this.toastService.info(
      `Caja cerrada. Diferencia: ${diffStr}${word ? ` (${word})` : ''}`,
      'Cierre de Caja',
      6000,
    );
  }

  onMovementCreated(_movement: any): void {
    this.showCashMovementModal.set(false);
    this.focusSearchSoon();
  }

  /**
   * CP-pos-checkout-enter-focus (step A.2) — espejos `isOpenChange` para los
   * modales que solo cierran por esa vía (sesión open/close/movimiento/
   * detalle, horarios, resumen IA). Devuelven el foco al buscador al cerrar.
   */
  onSessionOpenChange(open: boolean): void {
    this.showSessionOpenModal.set(open);
    if (!open) this.focusSearchSoon();
  }

  onSessionCloseChange(open: boolean): void {
    this.showSessionCloseModal.set(open);
    if (!open) this.focusSearchSoon();
  }

  onCashMovementChange(open: boolean): void {
    this.showCashMovementModal.set(open);
    if (!open) this.focusSearchSoon();
  }

  onSessionDetailChange(open: boolean): void {
    this.showSessionDetailModal.set(open);
    if (!open) this.returnedSession.set(null);
    if (!open) this.focusSearchSoon();
  }

  onScheduleChange(open: boolean): void {
    this.showScheduleModal.set(open);
    if (!open) this.focusSearchSoon();
  }

  onAISummaryChange(open: boolean): void {
    this.showAISummaryModal.set(open);
    if (!open) this.focusSearchSoon();
  }

  /** Cierre del modal de configuración del plan separé (cancelar / X). */
  onLayawayConfigClosed(): void {
    this.showLayawayConfigModal.set(false);
    this.focusSearchSoon();
  }
  // ------------------------------------------------------------------ QUI-655
  /**
   * Envoltorio que interpone el modal de confirmacion de cocina ANTES de
   * consumir. Devuelve un Observable con la misma forma que
   * `restaurantIntegration.fireOrderItems`, asi que los dos call sites del POS
   * conservan intactos sus handlers de next/error.
   *
   * El POS es el SEGUNDO camino de envio a cocina. Sin esto, un envio hecho
   * desde el POS consumia la receta completa sin darle al cajero la chance de
   * excluir — y el ticket pide el modal en AMBOS caminos.
   */
  readonly kitchenConfirmOpen = signal(false);
  readonly kitchenPreview = signal<FirePreview | null>(null);
  readonly kitchenPreviewLoading = signal(false);
  /**
   * QUI-787 — el bridge ahora reenvía TANTO las exclusiones confirmadas
   * (QUI-655) COMO las notas por línea (`item_notes`) que el
   * `KitchenConfirmModalComponent` ya emite pero el POS descartaba. El fire
   * real se hace en el switchMap de abajo con ambos campos hacia el backend.
   */
  private kitchenConfirmBridge: Subject<{
    exclusions: FireItemExclusion[];
    item_notes?: PosFireItemNote[];
  }> | null = null;

  private fireWithKitchenConfirm(
    orderId: number,
    orderItemIds: number[],
  ): Observable<any> {
    this.kitchenPreview.set(null);
    this.kitchenPreviewLoading.set(true);
    this.kitchenConfirmOpen.set(true);

    const bridge = new Subject<{
      exclusions: FireItemExclusion[];
      item_notes?: PosFireItemNote[];
    }>();
    this.kitchenConfirmBridge = bridge;

    this.restaurantIntegration
      .previewFire(orderId, orderItemIds)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.kitchenPreview.set(preview);
          this.kitchenPreviewLoading.set(false);
        },
        error: () => {
          // Si la previsualizacion falla se cierra el modal y se corta: NO se
          // dispara a ciegas, porque eso consumiria inventario sin que nadie
          // haya confirmado nada.
          this.kitchenPreviewLoading.set(false);
          this.kitchenConfirmOpen.set(false);
          bridge.error('No se pudieron leer las recetas del envío');
        },
      });

    // El fire real ocurre cuando el bridge emite las exclusiones + notas
    // confirmadas. Ambas viajan al backend como `exclusions` y `item_notes`.
    return bridge.pipe(
      take(1),
      switchMap((payload) =>
        this.restaurantIntegration.fireOrderItems(
          orderId,
          orderItemIds,
          undefined,
          payload.exclusions,
          payload.item_notes,
        ),
      ),
    );
  }

  onKitchenConfirmed(event: FireConfirmPayload | FireItemExclusion[]): void {
    this.kitchenConfirmOpen.set(false);
    const exclusions = Array.isArray(event) ? event : (event?.exclusions ?? []);
    // QUI-787 — `item_notes` solo aparece en el shape `FireConfirmPayload`;
    // el legacy `FireItemExclusion[]` (sin notas) sigue siendo válido.
    const item_notes = Array.isArray(event) ? undefined : event?.item_notes;
    this.kitchenConfirmBridge?.next({ exclusions, item_notes });
    this.kitchenConfirmBridge = null;
  }

  /** Cancelar no consume nada: el modal abre ANTES de cualquier escritura. */
  onKitchenCancelled(): void {
    this.kitchenConfirmOpen.set(false);
    this.kitchenPreview.set(null);
    // `complete` sin emitir: el switchMap nunca corre, asi que no hay fire.
    this.kitchenConfirmBridge?.complete();
    this.kitchenConfirmBridge = null;
    this.loading.set(false);
  }

  /**
   * Reserva el tiquete de despacho de la venta. Sale cuando la confirmación termina
   * el ticket o la factura; la política de impresión vive en el servicio.
   */
  private holdDispatchTicket(order: any, delivery?: 'shipping' | 'pickup'): void {
    if (!order) return;
    const receipts = this.settingsFacade.receipts();
    const counterEnabled =
      receipts?.print_dispatch_ticket_on_counter ?? false;

    // El cobro no devuelve las líneas: se toman de la venta recién cerrada.
    const lines =
      order.items || order.order_items || this.completedOrder()?.items || [];
    const items = lines.filter((item: any) => !item.cancelled_at).map(
      (item: any) => ({
        sku:
          item.sku ||
          item.product_sku ||
          item.variant_sku ||
          item.products?.sku ||
          item.product_variants?.sku ||
          '',
        productName: item.product_name || item.name || 'Producto',
        orderedQty: Number(item.quantity || 0),
        dispatchedQty: Number(item.quantity || 0),
        ...(item.dispatch_texts ?? dispatchTicketLineTexts(item)),
      }),
    );
    const address =
      order.addresses_orders_shipping_address_idToaddresses ||
      order.shipping_address_snapshot ||
      null;
    const storeName =
      this.authFacade.getCurrentUser()?.store?.name || 'Vendix';
    const customerName =
      order.customer_name ||
      (order.customer
        ? `${order.customer.first_name || ''} ${order.customer.last_name || ''}`.trim() ||
          order.customer.name ||
          order.customer.business_name ||
          'Consumidor Final'
        : 'Consumidor Final');

    const data: DispatchTicketData = {
      orderId: order.id,
      orderNumber: order.order_number || order.number || 'N/A',
      // QUI-1070: mismo formato y zona de la tienda que el tiquete impreso.
      dateFormatted: formatPosDateTime(order.created_at, this.storeTimezone()),
      storeName,
      customer: {
        name: customerName,
        addressLine1: address?.address_line1 || '',
        addressLine2: address?.address_line2,
        city: address?.city,
      },
      items,
    };

    const pickup = delivery === 'pickup';
    this.dispatchTicketPrint.holdForSale(
      data,
      {
        origin: 'sale_completed',
        order: {
          ...order,
          ...(pickup && !order.delivery_type && { delivery_type: 'pickup' }),
          ...(delivery === 'shipping' && { isShippingSale: true }),
        },
        counterEnabled,
      },
      { pickup },
    );
  }
}
