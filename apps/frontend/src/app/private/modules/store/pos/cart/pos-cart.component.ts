import {
  asIntegerRatio,
  toStockUnitsByFactor,
} from '@money-kernel/uom-conversion';
import { isBookedServiceLine } from '../services/pos-station-booking.service';
import { StationDepositLegendComponent } from '../../../../../shared/components/station-deposit-legend/station-deposit-legend.component';
import { stationChargeLegend } from '../utils/pos-station-deposit.util';
import { PosPlanPaxStepperComponent } from '../components/pos-plan-pax-stepper/pos-plan-pax-stepper.component';
import {
  isPerPersonPackageQuantityLine,
  isPerPersonPlanLine,
  paxLabel,
  withLinePax,
} from '../utils/plan-pax.util';
import { Component, input, output, inject, DestroyRef, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Observable, of, timer } from 'rxjs';
import { map, distinctUntilChanged, skip, switchMap, catchError } from 'rxjs/operators';
import { toSignal, toObservable, takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {
  PosCartService,
  CartState,
  CartItem,
  PromotionTierProgress } from '../services/pos-cart.service';
import {
  AddCustomItemRequest,
  CartDiscount,
  FulfillmentChoice,
  LineFulfillmentMode,
  cartLineDestination,
  cartOptionLines,
  fulfillmentModeForLine,
} from '../models/cart.model';
import { PosCustomItemModalComponent } from '../components/pos-custom-item-modal/pos-custom-item-modal.component';
import { PosSessionStatusBarComponent } from '../components/pos-session-status-bar.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { BookingSchedulerModalComponent } from '../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { PosCustomerTierButtonComponent } from '../components/pos-customer-tier-button.component';
import type { CustomerTierRef } from '../utils/customer-tier-prompt.util';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import {
  BadgeComponent,
  ButtonComponent,
  TooltipComponent,
} from '../../../../../shared/components';
import type { BadgeVariant } from '../../../../../shared/components';
import { QuantityControlComponent } from '../../../../../shared/components/quantity-control/quantity-control.component';
import type { QuantityClampEvent } from '../../../../../shared/components/quantity-control/quantity-control.component';
import { showStockCapToast } from './utils/stock-toast';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { PosScaleService } from '../services/pos-scale.service';
import { PosPreCuentaPrintService } from '../services/pos-pre-cuenta-print.service';
import { PosApiService } from '../services/pos-api.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TaxesService } from '../../products/services/taxes.service';
import { TaxCategory } from '../../products/interfaces';
import {
  PriceTier,
  ProductPriceTierOverride,
  PriceTierCacheService,
  PriceTierSelectorComponent,
} from '../../price-tiers';
import { PosSaleUnitService } from '../services/pos-sale-unit.service';
import {
  countSaleUnitsToStock,
  formatSaleQuantity,
  isCountSaleUnitLine as isCountSaleUnitCartLine,
  isWholeSaleUnitCount as isWholeSaleUnitCountLine,
  isMeasurableLine as isMeasurableUnitLine,
  resolveCountSaleUnitFactor,
  resolveSaleQuantity,
  WeighedAs,
} from '../utils/line-units.util';
import { scheduledLineTimeLabel } from '../../reservations/utils/service-duration.util';
import {
  rescaleExceedsWeighMax,
  weighMaxFor,
} from '../utils/manual-weigh.util';
import { posProductNeedsSchedule } from '../utils/pos-service-schedule.util';
import {
  EMPTY_CART_MESSAGE,
  EMPTY_CART_INLINE_TITLE,
  EMPTY_CART_INLINE_HINT,
} from '../../../../../core/utils/error-messages';
import { PosOversellBadgeComponent } from '../components/pos-oversell-badge/pos-oversell-badge.component';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';

@Component({
  selector: 'app-pos-cart',
  standalone: true,
  imports: [
    AppImageDirective,
    PosCustomerTierButtonComponent,
    FormsModule,
    IconComponent,
    ModalComponent,
    BadgeComponent,
    ButtonComponent,
    TooltipComponent,
    QuantityControlComponent,
    PosPlanPaxStepperComponent,
    PosOversellBadgeComponent,
    PriceTierSelectorComponent,
    PosCustomItemModalComponent,
    BookingSchedulerModalComponent,
    StationDepositLegendComponent,
    PosSessionStatusBarComponent,
  ],
  template: `
    <div
      class="h-full flex flex-col bg-white border-l border-slate-200 overflow-hidden w-full"
    >
      <!--
        PSVERSION0001 paso 4 — tira de caja Stitch sobre el ticket. Segunda
        instancia (compacta) de la status-bar: lee la misma señal
        activeSession del servicio que la instancia del header, sync cero.
        Los 4 outputs se re-emiten al shell POS, dueño de los modales.
      -->
      @if (cashRegisterEnabled()) {
        <div class="flex-none">
          <app-pos-session-status-bar
            variant="compact"
            [session]="cashRegisterService.activeSession()"
            [showOpenButton]="true"
            (openClicked)="cashOpenClicked.emit()"
            (closeClicked)="cashCloseClicked.emit()"
            (movementClicked)="cashMovementClicked.emit()"
            (detailClicked)="cashDetailClicked.emit()"
          ></app-pos-session-status-bar>
        </div>
      }
      <!-- Cart Header & Summary Section (Fixed at top) -->
      <div class="flex-none bg-white border-b border-slate-200/80 shadow-2xs">
        <!--
          Stitch paso 3 — cabecera del panel "Carrito Actual": título,
          conteo de ítems y acciones (Imprimir ticket, Vaciar con confirmación via
          clearCart(), Nota interna). Solo presentación: handlers intactos.
        -->
        <div
          class="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2"
        >
          <div class="flex items-center gap-2.5 min-w-0">
            <div
              class="w-8 h-8 rounded-xl bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shrink-0 shadow-2xs"
            >
              <app-icon name="shopping-cart" [size]="16"></app-icon>
            </div>
            <div class="min-w-0 leading-tight">
              <h2 class="text-base font-bold text-slate-900 leading-tight truncate">
                Carrito Actual
              </h2>
              <span
                class="text-xs text-primary font-semibold"
                aria-live="polite"
                aria-atomic="true"
              >
                {{ cartState().items.length }}
                {{ cartState().items.length === 1 ? 'ítem seleccionado' : 'ítems seleccionados' }}
              </span>
            </div>
          </div>

          <!-- Acciones Carrito Compactas (Stitch PSVERSION0001: h-8, iconos 14px, espaciado fino) -->
          <div class="flex items-center gap-1.5 shrink-0">
            <!-- Vaciar carrito: rose-50, rose-600, h-8 -->
            @if (!isEmpty()) {
              <button
                type="button"
                (click)="clearCart()"
                class="flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 rounded-lg border border-rose-200/70 transition-colors h-8 cursor-pointer shadow-2xs"
                aria-label="Vaciar carrito"
                title="Vaciar carrito actual"
              >
                <app-icon name="trash-2" [size]="14"></app-icon>
                <span>Vaciar</span>
              </button>
            }

            <!-- Nota general: slate-100 o primary si tiene nota, h-8 -->
            <button
              type="button"
              (click)="orderNoteModalOpen.set(true)"
              class="flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg transition-colors h-8 cursor-pointer shadow-2xs border"
              [class]="
                hasStaffNote()
                  ? 'text-primary bg-primary/10 border-primary/20 hover:bg-primary/20'
                  : 'text-slate-600 bg-slate-100 hover:bg-slate-200 border-slate-200/80'
              "
              aria-label="Nota de la orden"
              title="Nota general del pedido"
            >
              <app-icon name="notebook-pen" [size]="14"></app-icon>
              <span>Nota</span>
            </button>

            <!-- QUI-1324 Imprimir ticket: icono de impresora compacto h-8 en blue-50 -->
            @if (!isEmpty()) {
              <button
                type="button"
                (click)="printTicket()"
                [disabled]="ticketPrinting()"
                [attr.aria-busy]="ticketPrinting() ? 'true' : null"
                class="flex items-center justify-center h-8 px-2.5 py-1.5 text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200/60 rounded-lg transition-colors cursor-pointer shadow-2xs disabled:opacity-50"
                title="Imprimir ticket"
                aria-label="Imprimir ticket"
              >
                <app-icon name="printer" [size]="14"></app-icon>
              </button>
            }
          </div>
        </div>

        <!--
          PSVERSION0001 paso 5 — tarjeta de cliente Stitch (d25526af): avatar
          con iniciales, nombre, documento · teléfono, y botones explícitos
          Cambiar (abre el modal del shell) / Quitar (desasigna vía shell).
          Sin badge de puntos: no hay fuente de datos y no se inventa.
        -->
        @if (cartState().customer; as customer) {
          <div class="px-5 pb-2.5">
            <div
              class="p-2.5 bg-slate-50 hover:bg-slate-100/60 border border-slate-200/90 rounded-xl flex items-center justify-between gap-2.5 transition-all shadow-xs"
            >
              <div class="flex items-center gap-2.5 min-w-0">
                <div
                  class="w-8 h-8 rounded-full bg-primary/10 border border-primary/20 text-primary font-bold text-xs flex items-center justify-center shrink-0 shadow-xs"
                  aria-hidden="true"
                >
                  {{ customerInitials(customer) }}
                </div>
                <div class="min-w-0 leading-tight">
                  <h4 class="text-xs font-bold text-slate-800 truncate">
                    {{ customerDisplayName(customer) }}
                  </h4>
                  <div
                    class="flex items-center gap-1 text-[11px] text-slate-500 font-medium truncate mt-0.5"
                    [title]="customerContactTitle(customer)"
                  >
                    @if (
                      customer.document_type || customer.document_number
                    ) {
                      <span class="truncate"
                        >{{ customer.document_type }}
                        {{ customer.document_number }}</span
                      >
                    }
                    @if (
                      (customer.document_type || customer.document_number) &&
                      customer.phone
                    ) {
                      <span class="text-slate-300">·</span>
                    }
                    @if (customer.phone) {
                      <span class="text-slate-400 truncate">{{
                        customer.phone
                      }}</span>
                    }
                    @if (
                      !customer.document_number &&
                      !customer.phone &&
                      customer.email
                    ) {
                      <span class="text-slate-400 truncate">{{
                        customer.email
                      }}</span>
                    }
                    @if (
                      !customer.document_number &&
                      !customer.phone &&
                      !customer.email
                    ) {
                      <span class="text-slate-400 truncate"
                        >Cliente registrado</span
                      >
                    }
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <app-pos-customer-tier-button
                  [items]="cartState().items"
                  [tier]="customerTier()"
                  [canApplyTier]="canApplyPricingTier()"
                  (apply)="applyCustomerTier.emit()"
                />
                @if (canEditCustomer()) {
                  <button
                    type="button"
                    (click)="editCustomer.emit()"
                    [disabled]="editCustomerLoading()"
                    [attr.aria-busy]="editCustomerLoading()"
                    class="w-6 h-6 flex items-center justify-center text-slate-500 hover:text-primary hover:bg-white border border-transparent hover:border-slate-200 rounded-md transition-all cursor-pointer"
                    title="Editar datos del cliente"
                    [attr.aria-label]="'Editar datos de ' + customerDisplayName(customer)"
                  >
                    <app-icon
                      [name]="editCustomerLoading() ? 'loader-2' : 'square-pen'"
                      [size]="13"
                      [class.animate-spin]="editCustomerLoading()"
                    ></app-icon>
                  </button>
                }
                <button
                  type="button"
                  (click)="openCustomerModal.emit()"
                  class="w-6 h-6 flex items-center justify-center text-slate-500 hover:text-primary hover:bg-white border border-transparent hover:border-slate-200 rounded-md transition-all cursor-pointer"
                  title="Cambiar cliente"
                  [attr.aria-label]="'Cambiar cliente ' + customerDisplayName(customer)"
                >
                  <app-icon name="pencil" [size]="13"></app-icon>
                </button>
                <button
                  type="button"
                  (click)="clearCustomer.emit()"
                  class="w-6 h-6 flex items-center justify-center text-slate-400 hover:text-rose-600 hover:bg-rose-50 border border-transparent hover:border-rose-200/70 rounded-md transition-all cursor-pointer"
                  title="Quitar cliente"
                  [attr.aria-label]="'Quitar cliente ' + customerDisplayName(customer)"
                >
                  <app-icon name="x" [size]="13"></app-icon>
                </button>
              </div>
            </div>
          </div>
        }

        <!--
          Stitch paso 3 — el resumen (subtotal/impuestos/total) y las
          acciones de cobro viven ahora en el pie fijo del panel, bajo la
          lista de ítems, como en el panel "Carrito Actual" del diseño.
          Contenido intacto: solo cambió su posición en el DOM.
        -->
      </div>

      <!--
        Stitch paso 3 — lista scrolleable de ítems en el centro del panel
        (antes: bajo el resumen). role list/listitem para AT; la fila
        conserva miniatura, nombre, badges de tier/impuesto, stepper y total.
      -->
      <div
        class="flex-1 overflow-y-auto p-4 bg-slate-50/40 min-h-0"
        role="list"
        aria-label="Ítems del carrito"
      >
        <!-- Empty State -->
        @if (isEmpty()) {
          <div
            role="status"
            class="flex flex-col items-center justify-center min-h-[220px] text-center border-2 border-dashed border-border rounded-xl p-6 bg-surface"
          >
            <div
              class="w-12 h-12 bg-muted/20 rounded-full flex items-center justify-center mb-3"
            >
              <app-icon
                name="shopping-cart"
                [size]="24"
                class="text-neutral-600"
              ></app-icon>
            </div>
            <h3 class="text-sm font-semibold text-text-primary mb-1">
              {{ emptyCartTitle }}
            </h3>
            <p class="text-[11px] text-neutral-600">
              {{ emptyCartHint }}
            </p>
          </div>
        }

        <!--
          PSVERSION0001 paso 5 — ítems como tarjetas Stitch (d25526af):
          p-3 bg-slate-50 rounded-2xl, miniatura 48px, nombre + papelera,
          línea Base/Descuento, chip de nota universal, divisor, stepper sm
          blanco y total extrabold. Badges fiscales/tiers/peso/promos,
          tier-selector, hints, scheduler y booking intactos.
        -->
        @if (!isEmpty()) {
          <div class="space-y-2">
            @for (
              item of cartState().items;
              track trackByItemId($index, item)
            ) {
              <div
                role="listitem"
                data-purpose="cart-item"
                class="group p-2.5 bg-slate-50 hover:bg-slate-100/80 border border-slate-200/80 hover:border-primary/40 rounded-xl flex flex-col gap-1.5 transition-all duration-150"
              >
                <div class="flex items-start gap-2.5">
                  <!-- Product Image (Compact 40x40) -->
                  <div
                    class="w-10 h-10 shrink-0 bg-white rounded-lg overflow-hidden relative border border-slate-200"
                  >
                    @if (item.variant_image_url || item.product.image_url || item.product.image) {
                      <img
                        [appImage]="item.variant_image_url || item.product.image_url || item.product.image"
                        display="112px"
                        [alt]="item.product.name"
                        class="absolute inset-0 w-full h-full object-cover"
                        (error)="handleImageError($event)"
                      />
                    }
                    @if (!item.variant_image_url && !item.product.image_url && !item.product.image) {
                      <div
                        class="absolute inset-0 flex items-center justify-center text-neutral-600"
                      >
                        <app-icon name="image" [size]="12"></app-icon>
                      </div>
                    }
                  </div>
                  <!-- Item Info -->
                  <div class="flex-1 min-w-0">
                    <!-- Line 1: Title + Variant badge + Actions -->
                    <div class="flex items-center justify-between gap-1">
                      <div class="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <h4
                          class="text-xs font-bold text-slate-900 truncate leading-tight"
                        >
                          {{ item.product.name }}
                        </h4>
                        @if (item.variant_display_name) {
                          <span
                            class="text-[10px] font-semibold text-primary bg-primary/10 border border-primary/20 px-1.5 py-0.2 rounded shrink-0 leading-tight"
                          >
                            {{ item.variant_display_name }}
                          </span>
                        }
                        @if (item.itemType === 'custom') {
                          <span
                            class="text-[10px] font-medium text-slate-500 bg-slate-100 px-1.5 py-0.2 rounded shrink-0 leading-tight"
                          >
                            Personalizado
                          </span>
                        }
                        @if (needsSchedule(item.product) || item.booking) {
                          <button
                            type="button"
                            class="shrink-0 w-5 h-5 rounded flex items-center justify-center text-violet-600 hover:bg-violet-50 border border-violet-200 transition-colors cursor-pointer"
                            [attr.aria-label]="
                              (schedulerFor(item.id) ? 'Re-agendar ' : 'Agendar ') +
                              item.product.name
                            "
                            [title]="
                              (schedulerFor(item.id) ? 'Re-agendar ' : 'Agendar ') +
                              item.product.name
                            "
                            (click)="openScheduler(item)"
                          >
                            <app-icon name="calendar" [size]="11"></app-icon>
                          </button>
                        }

                        <!-- Botón discreto + Nota al lado del icono de calendario / título cuando NO tiene nota -->
                        @if (!item.notes) {
                          <button
                            type="button"
                            (click)="openItemNote(item)"
                            class="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-400 hover:text-slate-700 hover:bg-white px-1.5 py-0.5 rounded border border-transparent hover:border-slate-200 transition-colors cursor-pointer shrink-0 leading-none"
                            [attr.aria-label]="'Agregar nota a ' + item.product.name"
                            title="Agregar nota"
                          >
                            <app-icon name="plus" [size]="10"></app-icon>
                            <span>Nota</span>
                          </button>
                        }
                      </div>

                      <div class="flex items-center gap-1 shrink-0">
                        @if (item.itemType === 'custom' && canEditItemPrice(item)) {
                          <button
                            type="button"
                            (click)="editItemPrice(item)"
                            class="w-6 h-6 flex items-center justify-center rounded text-primary hover:bg-primary/15 border border-primary/30 bg-primary/5 transition-colors shadow-2xs"
                            title="Editar ítem personalizado"
                            [attr.aria-label]="'Editar ítem personalizado ' + item.product.name"
                          >
                            <app-icon name="pencil" [size]="12"></app-icon>
                          </button>
                        }
                        <button
                          type="button"
                          (click)="removeFromCart(item.id)"
                          class="w-6 h-6 flex items-center justify-center rounded-md text-rose-500 hover:text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200/70 transition-colors shadow-2xs cursor-pointer"
                          title="Eliminar producto"
                          [attr.aria-label]="'Eliminar ' + item.product.name + ' del carrito'"
                        >
                          <app-icon name="trash-2" [size]="13"></app-icon>
                        </button>
                      </div>
                    </div>

                    @if (item.description && item.itemType !== 'custom') {
                      <p
                        class="text-[10px] text-neutral-500 truncate leading-tight mt-0.5"
                      >
                        {{ item.description }}
                      </p>
                    }

                    @if (optionLines(item).length) {
                      <ul class="mt-0.5 flex flex-col gap-0.5" aria-label="Adiciones de la línea">
                        @for (opt of optionLines(item); track $index) {
                          <li class="text-[10px] leading-tight text-text-secondary">
                            <span class="font-semibold text-text-primary">+ {{ opt.label }}</span>
                            @if (opt.note) {
                              <span class="italic"> — {{ opt.note }}</span>
                            }
                          </li>
                        }
                      </ul>
                    }
                    @if (fulfillmentMode(item); as mode) {
                      <div class="mt-1 flex items-center gap-1">
                        @if (mode === 'choose') {
                          <div
                            role="group"
                            aria-label="Destino de la línea"
                            class="inline-flex overflow-hidden rounded-md border border-border text-[10px] font-semibold"
                          >
                            <button
                              type="button"
                              class="px-2 py-0.5"
                              [class.bg-primary]="lineDestination(item) === 'stock'"
                              [class.text-white]="lineDestination(item) === 'stock'"
                              [attr.aria-pressed]="lineDestination(item) === 'stock'"
                              (click)="setFulfillment(item, 'stock')"
                            >
                              Del stock
                            </button>
                            <button
                              type="button"
                              class="px-2 py-0.5 border-l border-border"
                              [class.bg-primary]="lineDestination(item) === 'production'"
                              [class.text-white]="lineDestination(item) === 'production'"
                              [attr.aria-pressed]="lineDestination(item) === 'production'"
                              (click)="setFulfillment(item, 'production')"
                            >
                              A producción
                            </button>
                          </div>
                        } @else {
                          <app-badge variant="neutral" size="xsm" badgeStyle="outline">A producción</app-badge>
                        }
                      </div>
                    }
                    <!-- Line 2: Base price, discount & badges (left), Note chip (if has notes) -->
                    <div class="flex items-center justify-between gap-1 mt-1 text-xs">
                      <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                        <span
                          class="text-[11px] text-[#5C6672]"
                          [class]="getOversellDetail(item) ? 'max-w-full truncate leading-tight' : 'leading-none'"
                          data-testid="cart-base-price"
                        >
                          Base: {{ formatCurrency(item.unitPrice)
                          }}{{ unitPriceSuffix(item) }}
                          @if (getItemDiscountAmount(item) > 0) {
                            <span class="text-primary font-semibold ml-0.5"
                              >(-{{
                                formatCurrency(getItemDiscountAmount(item))
                              }})</span
                            >
                          }
                        </span>
                        @if (item.is_weight_product && item.weight) {
                          <span
                            class="inline-flex items-center px-1 py-0.2 rounded text-[9px] font-semibold bg-blue-100 text-blue-800 leading-none"
                          >
                            {{ item.weight }} {{ item.weight_unit || 'kg' }}
                          </span>
                        }
                        @if (getItemTaxAmount(item) > 0) {
                          <span
                            class="inline-flex items-center px-1 py-0.2 rounded text-[9px] font-medium bg-orange-100 text-orange-800 leading-none"
                            [attr.aria-label]="'IVA de la línea: ' + formatCurrency(getItemTaxAmount(item))"
                          >
                            +IVA {{ formatCurrency(getItemTaxAmount(item)) }}
                          </span>
                        }
                        @if (item.isPriceOverridden) {
                          <span
                            class="inline-flex items-center px-1 py-0.2 rounded text-[9px] font-medium bg-purple-100 text-purple-800 leading-none"
                          >
                            editado
                          </span>
                        }
                        @if (item.applied_price_tier_id && item.applied_price_tier_name) {
                          <span
                            class="inline-flex items-center px-1 py-0.2 rounded text-[9px] font-semibold bg-amber-100 text-amber-800 leading-none"
                            [title]="'Tarifa aplicada: ' + item.applied_price_tier_name"
                          >
                            {{ item.applied_price_tier_name }}
                          </span>
                        }
                        @if (isPackageLine(item)) {
                          <span
                            class="inline-flex items-center px-1 py-0.2 rounded text-[9px] font-medium bg-blue-50 text-blue-700 leading-none"
                            [title]="'Empaque de ' + item.units_per_package + ' unidades'"
                          >
                            ×{{ item.units_per_package }}
                          </span>
                        }
                      </div>

                      <!-- QUI-1355: same row as the base price; the base text is cut, never the tag -->
                      @if (getOversellDetail(item); as detail) {
                        <app-pos-oversell-badge class="ml-auto shrink-0" [detail]="detail"></app-pos-oversell-badge>
                      }
                      <!-- Si SÍ tiene nota: chip con texto al lado de base / derecha -->
                      @if (item.notes) {
                        <div class="shrink-0">
                          <button
                            type="button"
                            (click)="openItemNote(item)"
                            class="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-700 bg-white border border-slate-200/90 px-1.5 py-0.5 rounded-md hover:bg-slate-50 max-w-[130px] transition-colors shadow-2xs cursor-pointer"
                            [attr.aria-label]="'Editar nota de ' + item.product.name"
                            [title]="'Nota para cocina: ' + item.notes"
                          >
                            <app-icon name="pencil" [size]="10" class="text-slate-400 shrink-0"></app-icon>
                            <span class="truncate min-w-0">{{ item.notes }}</span>
                          </button>
                        </div>
                      }
                    </div>

                    @if (canShowTierSelector(item)) {
                      <div class="mt-1">
                        <app-price-tier-selector
                          [tiers]="visibleTiersForItem(item)"
                          [selectedTierId]="item.applied_price_tier_id ?? null"
                          [unitsPerPackage]="item.units_per_package ?? null"
                          (selectedTierIdChange)="onTierChange(item, $event)"
                        ></app-price-tier-selector>
                      </div>
                    } @else {
                      @if (saleConfigHints()[item.id]; as hint) {
                        <p
                          class="mt-0.5 text-[10px] text-neutral-600 leading-tight truncate"
                          [title]="hint.detail"
                        >
                          {{ hint.headline }}
                        </p>
                      }
                    }
                  </div>
                </div>

                <!-- CP-POS-SVC-BOOKING-001: Booking summary badge for service line items -->
                @if (schedulerFor(item.id) || item.booking; as b) {
                  <div class="flex items-center justify-between gap-1.5 px-2 py-1 rounded-md bg-violet-50 border border-violet-200 text-[10px] text-violet-900 mt-0.5">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <app-icon name="calendar-check" [size]="12" class="text-violet-600 shrink-0"></app-icon>
                      <div class="truncate">
                        <span class="font-bold">{{ b.date }}</span>
                        <span class="mx-1 opacity-70">|</span>
                        <span>{{ bookingTimeLabel(item, b) }}</span>
                        @if (b.provider_name) {
                          <span class="ml-1 text-violet-700 font-semibold truncate">({{ b.provider_name }})</span>
                        }
                      </div>
                    </div>
                    <button
                      type="button"
                      (click)="openScheduler(item)"
                      class="px-1.5 py-0.2 rounded text-[9px] font-bold text-violet-700 hover:bg-violet-200/50 border border-violet-300 transition-colors shrink-0"
                    >
                      Re-agendar
                    </button>
                  </div>
                  @if (stationChargeLegend(item); as legend) {
                    <app-station-deposit-legend class="mt-1" [legend]="legend" />
                  }
                } @else if (needsSchedule(item.product)) {
                  <div class="flex items-center justify-between gap-1.5 px-2 py-1 rounded-md bg-amber-50 border border-amber-200 text-[10px] text-amber-900 mt-0.5">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <app-icon name="alert-circle" [size]="12" class="text-amber-600 shrink-0"></app-icon>
                      <span class="font-medium truncate">Servicio sin horario asignado</span>
                    </div>
                    <button
                      type="button"
                      (click)="openScheduler(item)"
                      class="px-1.5 py-0.2 rounded bg-amber-200 hover:bg-amber-300 text-amber-900 text-[9px] font-bold shrink-0 transition-colors"
                    >
                      Agendar
                    </button>
                  </div>
                }

                <!-- Line 3: Stepper + Total Price -->
                <div
                  class="flex items-center justify-between pt-1 border-t border-slate-200/60 mt-0.5"
                >
                  <div class="flex items-center gap-2 min-w-0">
                    <!-- Weight products: show clickable weight badge instead of quantity control -->
                    @if (item.is_weight_product) {
                      <button
                        (click)="editWeight(item)"
                        class="flex items-center gap-1.5 px-2 py-1 bg-blue-50 rounded-lg border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors cursor-pointer"
                        title="Editar peso"
                      >
                        <app-icon
                          name="scale"
                          [size]="14"
                          class="text-blue-600"
                        ></app-icon>
                        <span class="text-xs font-bold text-blue-700"
                          >{{ item.weight }} {{ item.weight_unit || 'kg' }}</span
                        >
                        <app-icon
                          name="edit"
                          [size]="10"
                          class="text-blue-400"
                        ></app-icon>
                      </button>
                    } @else if (isMeasurableLine(item)) {
                      <!-- QUI-648: la línea se muestra en la unidad que el
                           cajero capturó ("3 m"), nunca en milímetros. -->
                      <button
                        (click)="editSaleQuantity(item)"
                        class="flex items-center gap-1.5 px-2 py-1 bg-blue-50 rounded-lg border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition-colors cursor-pointer"
                        [title]="
                          item.captured_by_scale
                            ? 'Volver a pesar'
                            : 'Editar cantidad'
                        "
                      >
                        <app-icon
                          [name]="item.captured_by_scale ? 'scale' : 'edit'"
                          [size]="14"
                          class="text-blue-600"
                        ></app-icon>
                        <span class="text-xs font-bold text-blue-700">{{
                          saleQuantityLabel(item)
                        }}</span>
                      </button>
                    } @else if (isCountSaleUnitLine(item)) {
                      <!-- QUI-1080 r3 (28A): caja/docena SIEMPRE en su unidad de venta.
                           El +/- suma o resta UNA (una docena = 12 piezas); la línea
                           dice "2 docena" como el cobro, la pre-cuenta y el tiquete. -->
                      <div class="flex flex-col gap-0.5">
                        <!-- QUI-1080 r4 (29A): al lado del +/- vuelve el botón que reedita la
                             línea (cantidad exacta o cambio de unidad, docena → und). -->
                        <div class="flex items-center gap-1.5">
                          <div class="cart-stepper-sm">
                            @if (isWholeSaleUnitCount(item)) {
                              <app-quantity-control
                                [value]="saleUnitCount(item)"
                                [min]="1"
                                [max]="getSaleUnitMax(item)"
                                [editable]="true"
                                [size]="'sm'"
                                (valueChange)="updateSaleUnitCount(item, $event)"
                                (valueClamped)="onSaleUnitClamped(item, $event)"
                              ></app-quantity-control>
                            } @else {
                              <!-- QUI-1080 r4 (P2.1): 30 piezas no son docenas enteras; el
                                   stepper va en piezas, de a 1, sin decimales ni fracción
                                   arrastrada. Al llegar a 36 vuelve a contar docenas. -->
                              <app-quantity-control
                                [value]="item.quantity"
                                [min]="1"
                                [max]="getQuantityMax(item)"
                                [editable]="true"
                                [size]="'sm'"
                                (valueChange)="updateQuantity(item.id, $event)"
                                (valueClamped)="onQuantityClamped(item, $event)"
                              ></app-quantity-control>
                            }
                          </div>
                          <button
                            type="button"
                            (click)="editSaleQuantity(item)"
                            class="flex h-7 w-7 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 transition-colors hover:border-blue-300 hover:bg-blue-100 cursor-pointer"
                            title="Cambiar cantidad o unidad"
                            aria-label="Cambiar cantidad o unidad"
                            data-testid="cart-sale-unit-edit"
                          >
                            <app-icon name="edit" [size]="14" class="text-blue-600"></app-icon>
                          </button>
                        </div>
                        <span
                          class="text-[10px] font-medium text-blue-700 leading-none"
                          data-testid="cart-sale-unit-quantity"
                          >{{ saleQuantityLabel(item) }}</span
                        >
                      </div>
                    } @else if (isBookedLine(item)) {
                      @if (isPerPersonPlan(item)) {
                        <!-- QUI-1164: a per-person package shows its people; + / − change the adults -->
                        <app-pos-plan-pax-stepper [item]="item"></app-pos-plan-pax-stepper>
                      } @else {
                        <!-- A booked service is one reservation: fixed quantity, no +/- -->
                        <span
                          class="text-xs font-bold text-slate-600 px-2 py-1 rounded-lg bg-slate-100"
                          data-testid="cart-booked-quantity"
                          >Cant. {{ item.quantity }}</span
                        >
                      }
                    } @else {
                      <div class="flex flex-col gap-0.5">
                        <!--
                          PSVERSION0001 paso 5 — stepper Stitch: se reutiliza
                          app-quantity-control con size 'sm' (ya existía en el
                          componente compartido; default 'sm' intacto, cero
                          cambios para otros consumidores). El fondo blanco va
                          por .cart-stepper-sm (ver styles). RESIDUAL a11y: 'sm'
                          mide 28px, bajo los 44px de vendix-ui-ux — el paso 7
                          decide el ajuste AA sin romper fidelidad Stitch.
                        -->
                        <div class="cart-stepper-sm">
                          <app-quantity-control
                            [value]="item.quantity"
                            [min]="1"
                            [max]="
                              getQuantityMax(item)
                            "
                            [unitsPerPackage]="getRequiredStockPerUnit(item)"
                            [editable]="true"
                            [size]="'sm'"
                            (valueChange)="updateQuantity(item.id, $event)"
                            (valueClamped)="onQuantityClamped(item, $event)"
                          ></app-quantity-control>
                        </div>
                        @if (isPackageLine(item)) {
                          <span class="text-[10px] font-medium text-blue-700 leading-none">
                            {{ item.quantity }} {{ item.quantity === 1 ? 'paquete' : 'paquetes' }}
                          </span>
                        }
                        @if (isPerPersonPackage(item)) {
                          <!-- QUI-1164 r1: a per-person package without a schedule counts people -->
                          <span
                            class="text-[10px] font-medium text-blue-700 leading-none"
                            title="Paquete con cobro por persona: el + / − suma o resta una persona."
                            data-testid="cart-package-pax"
                            >{{ paxText(item.quantity) }}</span
                          >
                        }
                      </div>
                    }
                  </div>
                  <div class="flex shrink-0 items-center justify-end gap-2">
                    <!-- F-134 (C.9, major): cifra de línea sin nombre; el
                         'aria-label' da el mismo contexto que un lector de
                         pantalla necesita, sin agregar texto visible nuevo. -->
                    <span
                      class="text-base font-black text-slate-900"
                      [attr.aria-label]="'Total de línea: ' + formatCurrency(item.totalPrice)"
                    >
                      {{ formatCurrency(item.totalPrice) }}
                    </span>
                    @if (item.itemType !== 'custom' && canEditItemPrice(item)) {
                      <app-tooltip
                        content="Edita el precio de venta de este producto."
                        position="top"
                        size="sm"
                        color="default"
                      >
                        <button
                          type="button"
                          (click)="editItemPrice(item)"
                          class="cart-line-btn inline-flex items-center justify-center rounded-md border border-primary/25 bg-primary/10 text-primary transition-colors hover:border-primary/40 hover:bg-primary/15"
                          [attr.aria-label]="'Editar precio de venta de ' + item.product.name"
                          title="Edita el precio de venta de este producto."
                        >
                          <app-icon name="pencil" [size]="14"></app-icon>
                        </button>
                      </app-tooltip>
                    }
                  </div>
                </div>
              </div>
            }
          </div>
        }
      </div>

      <!--
        Stitch paso 3 — pie fijo del panel: resumen (subtotal, impuestos,
        retención, promociones, cupón, total) + acciones de cobro, como en
        el panel "Carrito Actual" del diseño. Movido desde la cabecera sin
        cambiar bindings, handlers ni señales.
      -->
      <div class="flex-none bg-surface border-t border-border shadow-sm">
        <!-- Totals (High Contrast) -->
        <!-- F-134 (C.9, major — revisión 2026-09-14): Subtotal/Impuestos/Total
             se recalculan por acción del cajero (cambio de cantidad, cupón,
             etc.) y no se anunciaban a lectores de pantalla. 'aria-live' +
             'aria-atomic' sin cambiar el layout ni el copy existente. -->
        <div class="px-3 py-2 bg-muted/20" aria-live="polite" aria-atomic="true">
          <div class="space-y-0.5 mb-2">
            <div class="flex justify-between text-xs leading-tight text-neutral-600">
              <span>Subtotal</span>
              <span class="font-medium text-neutral-800">{{
                formatCurrency(summary().subtotal || 0)
              }}</span>
            </div>
            <!--
              PSVERSION0001 paso 6 — fila Stitch "Descuento aplicado" en rose.
              Agrega promos + cupón ('discountAmount' del summary); visible
              solo cuando hay descuento real (> 0).
            -->
            @if (summary().discountAmount > 0) {
              <div class="flex justify-between text-xs leading-tight">
                <span class="text-neutral-600">Descuento aplicado</span>
                <span class="font-bold text-rose-600"
                  >-{{ formatCurrency(summary().discountAmount) }}</span
                >
              </div>
            }
            <div class="flex justify-between text-xs leading-tight text-neutral-600">
              <span>Impuestos</span>
              <span class="font-medium text-neutral-800">{{
                formatCurrency(summary().taxAmount || 0)
              }}</span>
            </div>

            <!--
              Retención (preview). role='suffered': el cliente agente retenedor
              nos retiene; reduce el total a cobrar. Fuente única de verdad:
              endpoint backend /store/withholding-tax/preview. Solo se muestra
              cuando hay retención resuelta (> 0).
            -->
            @if (withholdingAmount() > 0) {
              <div class="flex justify-between text-xs leading-tight text-neutral-600">
                <span class="flex items-center gap-1">
                  <app-icon name="minus" [size]="11" class="text-amber-600"></app-icon>
                  Retención
                </span>
                <span class="font-medium text-amber-700"
                  >-{{ formatCurrency(withholdingAmount()) }}</span
                >
              </div>
            }

            <!-- Promotions Applied & Tier Progress (hidden in quotation mode) -->
            @if (!isQuotationMode() && !isLayawayMode()) {
              <!-- Promotions Applied -->
              @if (getPromotionDiscounts().length > 0) {
                <div class="pt-1 border-t border-border/30">
                  <div class="flex items-center gap-1.5 mb-0.5">
                    <app-icon
                      name="tag"
                      [size]="11"
                      class="text-green-600"
                    ></app-icon>
                    <span class="text-[11px] font-semibold text-green-700"
                      >Promociones aplicadas</span
                    >
                    <span
                      class="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full bg-green-100 text-green-700 text-[8px] font-bold"
                    >
                      {{ getPromotionDiscounts().length }}
                    </span>
                  </div>
                  @for (disc of getPromotionDiscounts(); track disc.id) {
                    <div class="flex items-start justify-between gap-2 py-0.5">
                      <div class="min-w-0 flex-1">
                        <div class="flex items-baseline gap-1 min-w-0 flex-wrap">
                          <span class="text-[10px] text-green-700 truncate">{{
                            disc.description
                          }}</span>
                          @if (formatAffectedProducts(disc.affected_products); as
                            affectedLabel) {
                            @if (affectedLabel) {
                              <span
                                class="text-[9px] text-green-600/80"
                                [title]="'Aplicada a: ' + affectedLabel"
                                >[{{ affectedLabel }}]</span
                              >
                            }
                          }
                          @if (disc.is_auto_applied) {
                            <span
                              class="inline-flex items-center px-1 rounded text-[8px] font-medium bg-green-100 text-green-600 shrink-0"
                              >auto</span
                            >
                          }
                        </div>
                        <div class="mt-0.5 flex flex-wrap items-center gap-1">
                          <app-badge
                            [variant]="promotionTypeBadge(disc).variant"
                            size="xsm"
                            badgeStyle="outline"
                          >
                            {{ promotionTypeBadge(disc).label }}
                          </app-badge>
                          @if (disc.badge_label) {
                            <app-badge
                              variant="warning"
                              size="xsm"
                              badgeStyle="outline"
                            >
                              {{ disc.badge_label }}
                            </app-badge>
                          }
                          <app-badge
                            variant="success"
                            size="xsm"
                            badgeStyle="solid"
                            title="Promoción activa aplicada."
                          >
                            Aplicada
                          </app-badge>
                        </div>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <span class="text-[10px] font-medium text-green-700"
                          >-{{ formatCurrency(disc.amount) }}</span
                        >
                        @if (!disc.is_auto_applied) {
                          <button
                            type="button"
                            (click)="removePromoDiscount(disc.id)"
                            class="p-0.5 rounded text-neutral-600 hover:text-destructive hover:bg-destructive/10 transition-colors"
                            title="Eliminar promoción"
                            aria-label="Eliminar promoción"
                          >
                            <app-icon name="x" [size]="10"></app-icon>
                          </button>
                        }
                      </div>
                    </div>
                  }
                </div>
              }

              <!--
                Tier progress nudge (best-effort). Shown when a scaled promo
                (quantity_tiered) already has in-scope items and a higher tier
                is reachable. Data comes from the active-promotions payload
                (promotion_quantity_tiers) — no extra backend call.
              -->
              @if (promotionTierProgress().length > 0) {
                <div class="pt-1 border-t border-border/30 space-y-0.5">
                  @for (
                    progress of promotionTierProgress();
                    track progress.promotion_id
                  ) {
                    <div
                      class="flex items-start gap-1 text-[9px] leading-tight text-primary"
                    >
                      <app-icon
                        name="trending-up"
                        [size]="10"
                        class="mt-0.5 shrink-0 text-primary"
                      ></app-icon>
                      <span>
                        Agrega
                        <span class="font-semibold"
                          >{{ progress.remaining_quantity }} und</span
                        >
                        más y obtén
                        <span class="font-semibold">{{
                          progress.next_benefit_label
                        }}</span>
                        en “{{ progress.name }}”.
                      </span>
                    </div>
                  }
                </div>
              }
            }

            <!--
              Total destacado ultra-compacto (< 80px):
              Etiqueta + Trigger clickable del Modal de Cupón / Código Promo +
              Cifra text-2xl en color primario.
            -->
            <div
              class="pt-1.5 border-t border-border/50 flex items-center justify-between gap-2"
            >
              <div class="min-w-0">
                <span
                  class="block text-[11px] font-bold uppercase tracking-wider text-neutral-700 leading-tight"
                  >{{
                    withholdingAmount() > 0 ? 'Total a cobrar' : 'Total a pagar'
                  }}</span
                >
                @if (!isQuotationMode() && !isLayawayMode()) {
                  @if (getAppliedCoupon(); as coupon) {
                    <button
                      type="button"
                      (click)="openCouponModal()"
                      class="text-[11px] font-semibold text-primary hover:underline inline-flex items-center gap-1 cursor-pointer transition-colors leading-tight mt-0.5 text-left"
                      title="Ver o modificar cupón aplicado"
                    >
                      <app-icon name="ticket" [size]="11" class="text-primary shrink-0"></app-icon>
                      <span class="truncate">Cupón: {{ coupon.coupon_code }}</span>
                    </button>
                  } @else {
                    <button
                      type="button"
                      (click)="openCouponModal()"
                      class="vx-primary-strong text-[11px] font-medium text-primary hover:underline inline-flex items-center gap-1 cursor-pointer transition-colors leading-tight mt-0.5 text-left"
                      title="Ingresar cupón o código de promoción"
                    >
                      <span>¿Tienes código promo? Ingrésalo aquí</span>
                    </button>
                  }
                } @else {
                  <span class="text-[11px] font-medium text-neutral-500 leading-tight">
                    {{ isQuotationMode() ? 'Cotización' : 'Plan Separé' }}
                  </span>
                }
              </div>
              <span
                class="text-2xl font-black tracking-tight leading-none text-primary shrink-0"
              >
                {{ formatCurrency(netTotal()) }}
              </span>
            </div>

            <!--
              Local estimate disclaimer.
              Backend (PromotionEngineService + CouponsService) is the source
              of truth for the final discount and grand total. The values
              shown above are computed locally for UX feedback only and are
              recalculated server-side when the sale is processed.
            -->
            @if (getPromotionDiscounts().length > 0 || getAppliedCoupon()) {
              <div
                class="flex items-center gap-1 text-[9px] text-neutral-500 italic mt-0.5"
                title="Los totales finales se confirman al procesar el pago"
              >
                <app-icon name="info" [size]="9"></app-icon>
                <span>Estimación. El total final se confirma al cobrar.</span>
              </div>
            }
          </div>

          <!-- Checkout Actions -->
          <div class="cart-actions">
            @if (isQuotationMode()) {
              <!-- Quotation mode: only quote button, styled as primary -->
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="quote.emit()"
                [disabled]="isEmpty()"
              >
                <app-icon name="file-text" [size]="18"></app-icon>
                <span>Crear Cotización</span>
              </button>
            } @else if (isLayawayMode()) {
              <!-- Layaway mode: only layaway button -->
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="layaway.emit()"
                [disabled]="isEmpty()"
              >
                <app-icon name="calendar" [size]="18"></app-icon>
                <span>Crear Plan Separé</span>
              </button>
            } @else {
              <!--
                PSVERSION0001 — acciones secundarias Stitch (grid 2 col):
                "Guardar / Espera" conserva saveDraft.emit intacto;
                "Cliente" abre el selector de cliente del ticket / shell.
              -->
              <div class="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  class="cart-btn save-btn"
                  (click)="saveDraft.emit()"
                  [disabled]="isEmpty()"
                  title="Guardar orden en espera"
                >
                  <app-icon name="clipboard-list" [size]="16"></app-icon>
                  <span>Guardar / Espera</span>
                </button>
                <button
                  type="button"
                  class="cart-btn customer-action-btn"
                  (click)="openCustomerModal.emit()"
                  title="Asignar o cambiar cliente"
                  [attr.aria-label]="
                    cartState().customer
                      ? 'Cliente: ' + (cartState().customer?.name ?? '')
                      : 'Asignar cliente'
                  "
                >
                  <app-icon
                    [name]="cartState().customer ? 'user-check' : 'user-plus'"
                    [size]="16"
                  ></app-icon>
                  <span class="truncate">{{
                    customerButtonLabel(cartState().customer)
                  }}</span>
                </button>
              </div>

              <!--
                Estaciones de servicio — "Cargar a estación": suma el carrito a
                la cuenta abierta de una estación ocupada (gemelo de mesas).
                Solo visible cuando la tienda usa estaciones; no aplica a una
                orden adoptada en edición.
              -->
              @if (showChargeToStation() && !isEditMode()) {
                <button
                  type="button"
                  class="cart-btn save-btn w-full"
                  (click)="chargeToStation.emit()"
                  [title]="isEmpty() ? 'Abrir una estación libre' : 'Cargar el carrito a la cuenta de una estación ocupada'"
                >
                  <app-icon name="warehouse" [size]="16"></app-icon>
                  <span>{{ isEmpty() ? 'Abrir estación' : 'Cargar a estación' }}</span>
                </button>
              }


              <!--
                CP-POS-CREAR-EDITAR-COBRAR-001 — main checkout CTA.
                proceedToPayment() delegates to checkout.emit() which the
                parent wires to onCheckout():
                  - create mode → opens the checkout shell stepper (customer
                    + shipping + payment) — the full payment flow.
                  - edit mode   → calls updateExistingOrder() first, then
                    surfaces readyToPayOrder so the secondary Cobrar
                    button below opens the payment modal.
                The label was previously mistyped as "Guardar Orden (no cobra)"
                in this slot — fixed back to Cobrar per D.2: only the
                secondary save button above renames to "Guardar Orden (no
                cobra)" because it saves a draft without payment.
                Stitch paso 3 — el CTA muestra el total neto a cobrar
                (netTotal() ya calculado), como en el diseño.
                PSVERSION0001 paso 6 — copy Stitch "Cobrar $X" sin badge kbd
                (decisión "sin shortcuts" del paso 1); el handler sigue
                abriendo el checkout-shell actual sin cambios.
              -->
              @if (hasFinancialSplit()) {
                <button
                  type="button"
                  class="cart-btn checkout-btn"
                  (click)="chargeAccounts.emit()"
                  aria-label="Cobrar cuentas"
                >
                  <app-icon name="credit-card" [size]="20"></app-icon>
                  <span>Cobrar cuentas</span>
                </button>
              } @else {
              <button
                type="button"
                class="cart-btn checkout-btn"
                (click)="proceedToPayment()"
                [disabled]="isEmpty() || isCharging()"
                [attr.aria-busy]="isCharging() ? 'true' : null"
                [attr.aria-label]="'Cobrar ' + formatCurrency(netTotal())"
              >
                <app-icon name="credit-card" [size]="20"></app-icon>
                <span>Cobrar {{ formatCurrency(netTotal()) }}</span>
              </button>
              <!--
                Phase D.3 — Cobrar only when an updated order is sitting in
                readyToPayOrder. Visible in BOTH create-draft and edit modes,
                but realistically only ever non-null after an edit update.
                Separate button so the label matches the action: the primary
                CTA never silently opens payment.
              -->
              @if (readyToPayOrder() !== null && !isEditMode()) {
                <button
                  type="button"
                  class="cart-btn cobrar-btn"
                  (click)="charge.emit()"
                  [disabled]="isEmpty() || isCharging()"
                  [attr.aria-busy]="isCharging() ? 'true' : null"
                  [attr.aria-label]="cobrarAriaLabel()"
                >
                  <app-icon name="credit-card" [size]="18"></app-icon>
                  <span>Cobrar</span>
                </button>
              }
              }
            }
          </div>
        </div>
      </div>
    </div>

    <!--
      Ítem personalizado. El modal es el MISMO del carril fiscal
      (vendix-invoice-custom-item-modal, tamaño xxl con configuración
      avanzada); acá sólo se le pasa el catálogo de impuestos que el POS ya
      cargó y se recibe la línea traducida al contrato del cobro. Ver
      pos-custom-item-modal.component.ts para la traducción campo por campo.
    -->
    <app-pos-custom-item-modal
      [open]="customItemModalOpen()"
      [taxCategories]="taxCategories()"
      (added)="addCustomItem($event)"
      (closed)="customItemModalOpen.set(false)"
    ></app-pos-custom-item-modal>

    <!--
      Staff-only order note modal. Internal instruction for the team, set at
      creation and never shown to the customer. Bound directly to
      cartState().notes via onStaffNoteChange -> PosCartService.updateNotes.
    -->
    <app-modal
      [isOpen]="orderNoteModalOpen()"
      title="Nota de la orden"
      size="sm"
      (closed)="orderNoteModalOpen.set(false)"
      [dialog]="true"
    >
      <div class="space-y-2">
        <textarea
          [ngModel]="cartState().notes"
          (ngModelChange)="onStaffNoteChange($event)"
          maxlength="500"
          rows="4"
          placeholder="Instrucción para el equipo y la cocina (ej. alergias, servir todo junto)"
          class="w-full px-3 py-2 text-sm border border-border bg-surface rounded-md text-text-primary placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-none"
        ></textarea>
        <div class="flex items-center justify-between">
          <span class="text-[11px] text-neutral-600">
            Llega a cocina (KDS, comanda y producción) y puede salir en la orden impresa.
          </span>
          <span class="text-[11px] text-neutral-600">
            {{ (cartState().notes || '').length }}/500
          </span>
        </div>
      </div>

      <div
        slot="footer"
        class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
      >
        <app-button
          class="w-full sm:w-auto"
          variant="primary"
          size="md"
          customClasses="min-w-[120px]"
          (clicked)="orderNoteModalOpen.set(false)"
        >
          Aceptar
        </app-button>
      </div>
    </app-modal>

    <!--
      QUI-787 · editor de nota POR LÍNEA. Mismo patrón que el staff-note
      modal del header, pero: scoped a un CartItem, maxlength 200 (paridad
      con add-items-modal y FireOrderItemsDto.item_notes), y persiste via
      PosCartService.updateCartItem para que el campo viaje por el mismo
      camino que cantidad/precio (signal store → mapCartItemForPos).
    -->
    <app-modal
      [isOpen]="itemNoteModalOpen()"
      [title]="'Nota para cocina: ' + (itemNoteTarget()?.product?.name ?? '')"
      size="sm"
      (closed)="closeItemNote()"
      [dialog]="true"
    >
      <div class="space-y-2">
        <textarea
          [ngModel]="itemNoteDraft()"
          (ngModelChange)="itemNoteDraft.set($event)"
          maxlength="200"
          rows="2"
          placeholder="Notas para cocina (ej. sin cebolla, término medio). Opcional."
          class="w-full px-3 py-2 text-sm border border-border bg-surface rounded-md text-text-primary placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-none"
        ></textarea>
        <div class="flex items-center justify-between">
          <span class="text-[11px] text-neutral-600">
            Opcional — se envía a cocina y a la comanda del KDS.
          </span>
          <span class="text-[11px] text-neutral-600">
            {{ (itemNoteDraft() || '').length }}/200
          </span>
        </div>
      </div>

      <div
        slot="footer"
        class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
      >
        @if (itemNoteTarget()?.notes) {
          <app-button
            class="w-full sm:w-auto"
            variant="outline"
            size="md"
            customClasses="min-w-[120px]"
            (clicked)="clearItemNote()"
          >
            Quitar nota
          </app-button>
        }
        <app-button
          class="w-full sm:w-auto"
          variant="primary"
          size="md"
          customClasses="min-w-[120px]"
          (clicked)="closeItemNote()"
        >
          Aceptar
        </app-button>
      </div>
    </app-modal>

    <!--
      Modal de cupón o código de promoción.
      Permite al cajero ingresar y validar un cupón de descuento,
      o ver y eliminar el cupón actualmente aplicado.
    -->
    <app-modal
      [isOpen]="isCouponModalOpen()"
      title="Cupón o código promocional"
      subtitle="Aplica un descuento a la orden actual"
      size="sm"
      [centered]="true"
      (closed)="closeCouponModal()"
      [dialog]="true"
    >
      <div class="space-y-4">
        @if (getAppliedCoupon(); as coupon) {
          <!-- Cupón actualmente aplicado -->
          <div class="p-3.5 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 min-w-0">
              <div class="w-9 h-9 rounded-lg bg-primary/20 text-primary flex items-center justify-center shrink-0">
                <app-icon name="ticket" [size]="18"></app-icon>
              </div>
              <div class="min-w-0">
                <span class="block text-xs font-bold text-primary truncate uppercase tracking-wider">
                  {{ coupon.coupon_code }}
                </span>
                <span class="block text-xs font-semibold text-primary/80">
                  Descuento: -{{ formatCurrency(getCouponDiscountAmount()) }}
                </span>
              </div>
            </div>
            <app-badge variant="success" size="sm" badgeStyle="solid">Aplicado</app-badge>
          </div>

          <div class="pt-2 border-t border-border">
            <span class="block text-xs font-medium text-neutral-600 mb-1.5">
              O ingresa otro código para reemplazarlo:
            </span>
            <div class="flex gap-2">
              <input
                type="text"
                [(ngModel)]="couponCode"
                placeholder="Nuevo código"
                aria-label="Nuevo código de cupón"
                class="flex-1 px-3 py-2 text-xs font-semibold uppercase tracking-wider rounded-lg border border-border bg-surface text-text-primary focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary placeholder:text-neutral-400 placeholder:normal-case transition-colors"
                (keydown.enter)="applyCoupon()"
                [disabled]="couponLoading"
              />
              <app-button
                variant="primary"
                size="sm"
                [disabled]="!couponCode.trim() || couponLoading"
                [loading]="couponLoading"
                (clicked)="applyCoupon()"
              >
                Aplicar
              </app-button>
            </div>
          </div>
        } @else {
          <!-- Sin cupón aplicado -->
          <p class="text-xs text-neutral-600">
            Ingresa el código del cupón o promoción para aplicar el descuento correspondiente sobre la orden actual.
          </p>
          <div>
            <label class="block text-xs font-medium text-neutral-700 mb-1.5">
              Código del cupón
            </label>
            <input
              type="text"
              [(ngModel)]="couponCode"
              placeholder="Ej: PROMO10"
              aria-label="Código de cupón o promoción"
              class="w-full px-3 py-2.5 text-sm font-semibold uppercase tracking-wider rounded-xl border border-border bg-surface text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary placeholder:text-neutral-400 placeholder:normal-case transition-all"
              (keydown.enter)="applyCoupon()"
              [disabled]="couponLoading"
            />
          </div>
        }
      </div>

      <div
        slot="footer"
        class="flex items-center justify-between w-full"
      >
        @if (getAppliedCoupon()) {
          <app-button
            variant="outline-danger"
            size="md"
            [disabled]="couponLoading"
            (clicked)="removeCoupon()"
          >
            <app-icon name="trash-2" [size]="14" slot="icon"></app-icon>
            Eliminar Cupón
          </app-button>
        } @else {
          <div></div>
        }
        <div class="flex items-center gap-2">
          <app-button
            variant="outline"
            size="md"
            [disabled]="couponLoading"
            (clicked)="closeCouponModal()"
          >
            {{ getAppliedCoupon() ? 'Cerrar' : 'Cancelar' }}
          </app-button>
          @if (!getAppliedCoupon()) {
            <app-button
              variant="primary"
              size="md"
              [disabled]="!couponCode.trim() || couponLoading"
              [loading]="couponLoading"
              (clicked)="applyCoupon()"
            >
              {{ couponLoading ? 'Aplicando...' : 'Aplicar Cupón' }}
            </app-button>
          }
        </div>
      </div>
    </app-modal>

    <!--
      CP-POS-SVC-PERF-001 / C.2 + C.3 — service scheduler modal. Mounted
      at the cart root so the calendar icon on a service item
      can toggle the schedulerOpen signal with the target cartItem and
      optional existing booking for re-agendamiento.
    -->
    @if (schedulerOpen()) {
      <app-booking-scheduler-modal
        [cartItem]="schedulerTarget()"
        [existingBooking]="schedulerExisting()"
        [posCustomer]="cartState().customer"
        [confirmBusy]="stationPersistBusy()"
        (customerSelected)="onCustomerSelected($event)"
        (scheduled)="onScheduled($event)"
        (cancelled)="closeScheduler()"
      ></app-booking-scheduler-modal>
    }
  `,
  styles: [
    `
      :host {
        display: block;
        height: 100%;
      }

      /* Stitch paso 3 — foco visible por teclado en todo control nativo
         del carrito (mismo lenguaje del paso 2: 3px primary). */
      :host button:focus-visible,
      :host input:focus-visible,
      :host textarea:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .cart-line-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }

      .coupon-input,
      .coupon-apply-btn {
        min-height: 44px;
      }

      /*
       * PSVERSION0001 paso 5 — stepper Stitch blanco: el quantity-control
       * 'sm' rinde bg-muted/50; se pinta blanco solo dentro de este
       * carrito, sin tocar el componente compartido (::ng-deep con
       * precedente en el POS: pos-ai-summary-modal,
       * pos-session-detail-modal). Reemplaza la regla min-height 44px del
       * paso 3, que era para 'lg' y recortaría el 'sm' (h-7) — ver el
       * residual a11y anotado junto al stepper en el template.
       */
      :host ::ng-deep .cart-stepper-sm app-quantity-control .qc-wrapper > div {
        background-color: var(--vx-paper, #fff);
        border-color: var(--color-border);
      }

      .cart-actions {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .cart-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 12px 8px;
        border-radius: 12px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s ease;
        border: none;
      }

      .cart-btn:active:not(:disabled) {
        transform: scale(0.97);
      }

      .cart-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      /* Stitch paso 11 — CTA sobre success-700 (~5:1 con blanco, AA);
         blanco sobre primary #2ecc71 daba 2.10:1 y fallaba AA.
         PSVERSION0001 paso 6 — CTA gigante Stitch (py-4, text-base,
         extrabold, rounded-2xl); fondo success-700 intacto (AA). */
      .checkout-btn {
        width: 100%;
        padding: 16px;
        border-radius: 16px;
        background: var(--color-primary);
        color: var(--color-text-on-primary, #ffffff);
        font-size: 16px;
        font-weight: 800;
        box-shadow: 0 4px 14px rgba(var(--color-primary-rgb, 16, 185, 129), 0.3);
      }

      .checkout-btn:hover:not(:disabled) {
        filter: brightness(1.05);
        transform: translateY(-1px);
      }

      .cobrar-btn {
        width: 100%;
        padding: 14px;
        background: linear-gradient(
          135deg,
          var(--color-primary) 0%,
          var(--color-primary-dark, var(--color-primary)) 100%
        );
        color: var(--color-text-on-primary, #ffffff);
        font-size: 15px;
        font-weight: 700;
        box-shadow: 0 4px 14px rgba(var(--color-primary-rgb, 16, 185, 129), 0.32);
      }

      .cobrar-btn:hover:not(:disabled) {
        filter: brightness(1.05);
        transform: translateY(-1px);
      }

      .cobrar-btn:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .save-btn,
      .customer-action-btn {
        background: var(--vx-paper, #ffffff);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
        font-weight: 700;
      }

      .save-btn:hover:not(:disabled),
      .customer-action-btn:hover:not(:disabled) {
        background: var(--color-muted);
        border-color: var(--color-text-secondary);
      }



      .custom-item-btn {
        background: color-mix(in srgb, var(--color-primary) 10%, var(--color-surface));
        border: 1px solid color-mix(in srgb, var(--color-primary) 25%, var(--color-border));
        color: var(--vx-primary-text, var(--color-primary));
      }

      .custom-item-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--color-primary) 16%, var(--color-surface));
      }

      /* ── System AI tooltip (same pattern as ai-generate-btn) ── */
      .ai-tooltip {
        position: absolute;
        top: calc(100% + 8px);
        right: 0;
        padding: 6px 12px;
        border-radius: 8px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.85) 0%,
          rgba(var(--color-primary-rgb), 0.95) 50%,
          rgba(var(--color-primary-rgb), 0.85) 100%
        );
        background-size: 200% 200%;
        animation: ai-shimmer 3s ease-in-out infinite;
        color: white;
        font-size: 11px;
        white-space: nowrap;
        opacity: 0;
        pointer-events: none;
        transition:
          opacity 0.2s ease,
          transform 0.2s ease;
        transform: translateY(-4px);
        border: 1px solid rgba(255, 255, 255, 0.2);
        box-shadow:
          0 4px 12px rgba(0, 0, 0, 0.25),
          inset 0 1px 1px rgba(255, 255, 255, 0.15);
        z-index: 20;
      }

      .staff-note-btn:hover .ai-tooltip {
        opacity: 1;
        transform: translateY(0);
      }

      @keyframes ai-shimmer {
        0% {
          background-position: 0% 50%;
        }
        50% {
          background-position: 100% 50%;
        }
        100% {
          background-position: 0% 50%;
        }
      }
    `,
  ] })
export class PosCartComponent {
  /** QUI-1156: only a bookable service (or a station rental) is scheduled from the cart. */
  protected readonly needsSchedule = posProductNeedsSchedule;
  private destroyRef = inject(DestroyRef);
  private static readonly PROMOTIONS_REFRESH_MS = 15 * 60 * 1000;
private cartService = inject(PosCartService);
  /** PSVERSION0001 paso 4 — solo lectura de activeSession() para la tira. */
  readonly cashRegisterService = inject(PosCashRegisterService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private currencyService = inject(CurrencyFormatService);
  private scaleService = inject(PosScaleService);
  private ticketPrint = inject(PosPreCuentaPrintService);
  private posApiService = inject(PosApiService);
  private authFacade = inject(AuthFacade);
  private taxesService = inject(TaxesService);
  private priceTierCache = inject(PriceTierCacheService);
  private saleUnitService = inject(PosSaleUnitService);

  readonly cartState = this.cartService.cartState;
  // QUI-audit-round-1: copy centralizada para los tres sitios que muestran
  // «El carrito está vacío» (estado inline, toast de `proceedToPayment` y
  // mensaje de error genérico). Cualquier ajuste futuro vive en un único
  // archivo en lugar de tres.
  readonly emptyCartMessage = EMPTY_CART_MESSAGE;
  readonly emptyCartTitle = EMPTY_CART_INLINE_TITLE;
  readonly emptyCartHint = EMPTY_CART_INLINE_HINT;
  readonly availableTiers = signal<PriceTier[]>([]);
  /** Per-product (number key) override cache so the selector resolves instantly. */
  readonly productOverrides = signal<Record<number, ProductPriceTierOverride[]>>({});
  readonly isEmpty = toSignal(this.cartService.isEmpty, { initialValue: false });
  // F-140 — el puente `toSignal(cartService.summary, { initialValue: null! })`
  // mentia al tipo (CartSummary declarado, null real) y abria una ventana de
  // un ciclo de CD con Subtotal/Impuestos/Total en $0 en cada montaje, porque
  // `toObservable` emite via effect y no de forma sincrona al suscribirse.
  // `cartService.cartSummary` (pos-cart.service.ts) ya es el `computed`
  // fuente que ese puente envolvia — usarlo directo, igual que `cartState`
  // arriba, elimina el puente y con el la ventana en null.
  readonly summary = this.cartService.cartSummary;
  /**
   * Net withholding the customer practices on this sale (role='suffered'),
   * resolved server-side via the preview endpoint. Reduces the amount to
   * collect. 0 when there is no customer or no applicable withholding.
   */
  readonly withholdingAmount = computed(
    () => Number(this.summary()?.withholdingAmount ?? 0) || 0,
  );
  /** Total a cobrar neto = total bruto - retención sufrida (preview). */
  readonly netTotal = computed(() => {
    const total = Number(this.summary()?.total ?? 0) || 0;
    return Math.max(0, total - this.withholdingAmount());
  });

  readonly taxCategories = signal<TaxCategory[]>([]);
  readonly customItemModalOpen = signal(false);
  /**
   * PSVERSION0001 paso 6 / QUI-1324 — «Imprimir ticket» imprime async
   * (iframe + diálogo); el flag deshabilita el botón y anuncia el estado vía
   * `aria-busy`.
   */
  readonly ticketPrinting = signal(false);
  readonly isCouponModalOpen = signal(false);
  readonly canCreateCustomItems = computed(() =>
    this.hasPermission('store:pos:custom_items:create'),
  );
  readonly canOverridePrices = computed(() =>
    this.hasPermission('store:pos:price_override'),
  );
  readonly canApplyPricingTier = computed(() =>
    this.hasPermission('store:products:apply_pricing_tier'),
  );
  readonly canEditCustomer = computed(() =>
    this.hasPermission('store:customers:update'),
  );

  /**
   * QUI-648 — por qué una línea no ofrece presentaciones, en lenguaje del
   * comerciante y con la MISMA frase que ve en el editor de producto
   * (`buildSaleConfigExplanation`, vía `PosSaleUnitService.explain`). Se calcula
   * en un computed y no en el template para no rearmar la frase en cada ciclo
   * de detección de cambios. Vacío para el catálogo por pieza: ahí no hay nada
   * que explicar.
   */
  readonly saleConfigHints = computed<
    Record<string, { headline: string; detail: string }>
  >(() => {
    const hints: Record<string, { headline: string; detail: string }> = {};
    for (const item of this.cartState().items) {
      if (item.itemType === 'custom') continue;
      const explanation = this.saleUnitService.explain(
        item.product,
        this.visibleTiersForItem(item),
      );
      if (!explanation) continue;
      hints[item.id] = {
        headline: explanation.headline,
        detail: [explanation.headline, ...explanation.lines].join(' '),
      };
    }
    return hints;
  });

  /**
   * Active promotions fetched once from the backend. Signal-backed so the
   * tier-progress computed re-derives when they load. Kept as `any[]` to match
   * the existing loosely-typed promotions payload.
   */
  readonly activePromotions = signal<any[]>([]);
  couponCode = '';
  couponLoading = false;

  /**
   * Best-effort "faltan N und para el siguiente tramo" hints for auto-apply
   * quantity_tiered promotions. Zoneless-safe computed: recomputes when the
   * cart state (service signal) or the active promotions change. Empty when
   * there is nothing to nudge toward.
   */
  readonly promotionTierProgress = computed<PromotionTierProgress[]>(() =>
    this.cartService.getPromotionTierProgress(this.activePromotions()),
  );

  readonly isEditMode = input<boolean>(false);
  readonly isQuotationMode = input<boolean>(false);
  readonly isLayawayMode = input<boolean>(false);
  /**
   * Phase D.3 — when non-null, the parent has a fresh order ready to be
   * charged. We render a separate `Cobrar` button under the primary CTA so
   * the cashier has a single, unambiguous next step.
   */
  readonly readyToPayOrder = input<unknown>(null);
  /** La orden tiene división financiera: solo se cobra por cuentas. */
  readonly hasFinancialSplit = input<boolean>(false);
  readonly isCharging = input<boolean>(false);
  /**
   * PSVERSION0001 paso 4 — el shell POS pasa su señal cashRegisterEnabled;
   * la tira solo se pinta cuando la feature de caja está activa en tienda.
   */
  readonly cashRegisterEnabled = input<boolean>(false);
  /**
   * PSVERSION0001 paso 4 — re-emisión de los 4 outputs de la tira de caja
   * hacia el shell POS, que es el dueño de los modales de sesión.
   */
  readonly cashOpenClicked = output<void>();
  readonly cashCloseClicked = output<void>();
  readonly cashMovementClicked = output<void>();
  readonly cashDetailClicked = output<void>();
  /**
   * PSVERSION0001 paso 5 — la tarjeta cliente Stitch re-emite Cambiar/Quitar
   * al shell POS, dueño del modal y del CustomerService (mismo patrón que
   * la tira de caja del paso 4 y que pos-product-selection.openCustomerModal).
   */
  readonly openCustomerModal = output<void>();
  readonly clearCustomer = output<void>();
  /** QUI-1085 — edit the assigned customer's record from the POS. */
  readonly editCustomer = output<void>();
  /** QUI-1085 — the record is being read before the edit form opens. */
  readonly editCustomerLoading = input(false);
  /** Tarifa del cliente aplicado (la resuelve el shell POS). */
  readonly customerTier = input<CustomerTierRef | null>(null);
  /** Aplicar la tarifa del cliente a la orden: lo resuelve el shell POS. */
  readonly applyCustomerTier = output<void>();
  readonly create = output<void>();
  /**
   * CP-POS-CREAR-EDITAR-COBRAR-001 — direct save-draft (skip the checkout
   * shell stepper). Bound by the parent to `posPaymentService.saveDraft()`
   * so the "Guardar" button persists the order with `is_draft=true,
   * requires_payment=false` and NEVER opens the payment step. The
   * separate `Cobrar` button below uses the full shell wizard.
   */
  readonly saveDraft = output<void>();
  readonly checkout = output<void>();
  /**
   * Phase D.3 — emitted when the cashier clicks the `Cobrar` CTA. The parent
   * mounts the reused `OrderPaymentModalComponent` over the fresh order.
   */
  readonly charge = output<void>();
  /** El cajero pidió cobrar las cuentas de una orden dividida. */
  readonly chargeAccounts = output<void>();
  /** Muestra "Cargar a estación" (tienda con estaciones de servicio). */
  readonly showChargeToStation = input<boolean>(false);
  readonly chargeToStation = output<void>();
  readonly quote = output<void>();
  readonly layaway = output<void>();
  readonly customerSelected = output<any>();
  /**
   * CP-POS-SVC-PERF-001 / D.2 — emits the latest `cartBookingsByItemId`
   * map so the parent POS shell can attach the matching booking block
   * to each cart line in the editor DTO on Actualizar / Cobrar. The
   * map is keyed by `item.id` (cart-local id) and contains the booking
   * payload (booking_id?, provider_id, date, start_time, end_time,
   * notes, service_location_type, cart_item_id).
   */
  readonly bookingsChanged = output<Map<string, any>>();

  /**
   * QUI-audit-round-1 — accessible label for the `Cobrar` CTA. The CTA only
   * renders when `readyToPayOrder !== null`, so the order_number is
   * available via a generic cast. Fallback to `Cobrar orden` when the
   * caller forgets to include the order_number in the payload.
   */
  readonly cobrarAriaLabel = computed<string>(() => {
    const order = this.readyToPayOrder() as
      | { order_number?: string | number }
      | null;
    const orderNumber = order?.order_number;
    return orderNumber != null && orderNumber !== ''
      ? `Cobrar orden #${orderNumber}`
      : 'Cobrar orden';
  });

  constructor() {
    this.taxesService
      .getTaxCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (taxCategories) => this.taxCategories.set(taxCategories || []),
        error: () => this.taxCategories.set([]),
      });

    // Load active tiers once. Cache is shareReplay'd so other modules reuse.
    if (this.canApplyPricingTier()) {
      this.priceTierCache
        .getActiveTiers()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (tiers) => this.availableTiers.set(tiers || []),
          error: () => this.availableTiers.set([]),
        });
    }

    // Pre-fetch overrides whenever a new tier-enabled product appears in the
    // cart. Uses item count + product ids in the dependency string to avoid
    // re-running on quantity changes.
    toObservable(this.cartService.cartState)
      .pipe(
        map((state) =>
          state.items
            .filter(
              (i) =>
                i.itemType !== 'custom' &&
                i.product.has_multiple_price_tiers === true,
            )
            .map((i) => Number(i.product.id))
            .filter((id) => Number.isFinite(id) && id > 0),
        ),
        map((ids) => Array.from(new Set(ids)).sort()),
        distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((productIds) => {
        for (const productId of productIds) {
          if (this.productOverrides()[productId]) continue;
          this.priceTierCache
            .getProductOverrides(productId)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (overrides) => {
                this.productOverrides.update((current) => ({
                  ...current,
                  [productId]: overrides || [],
                }));
              },
              error: () => {
                this.productOverrides.update((current) => ({
                  ...current,
                  [productId]: [],
                }));
              },
            });
        }
      });

// Load active promotions, and refresh them every 15 minutes: `/active`
    // only returns what applies TODAY (store timezone, weekday, usage left), so
    // a POS left open across midnight or past an end date must not keep
    // previewing promotions the backend will no longer charge.
    timer(0, PosCartComponent.PROMOTIONS_REFRESH_MS)
      .pipe(
        switchMap((tick) =>
          this.posApiService.getActivePromotions().pipe(
            map((response: any) => ({ tick, promos: response?.data || response || [] })),
            // Silently fail - promotions are not critical. On a refresh keep
            // the last good list instead of wiping the preview.
            catchError(() => of({ tick, promos: tick === 0 ? [] : null })),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ tick, promos }) => {
        if (promos === null) return;
        this.activePromotions.set(promos);
        if (tick > 0 && this.cartService.cartState().items.length > 0) {
          this.cartService
            .applyPromotions(promos)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe();
        }
      });

    // Re-apply promotions when cart items change (use item count to avoid infinite loops)
    toObservable(this.cartService.cartState)
      .pipe(
        map((state) =>
          JSON.stringify(
            state.items.map((i) => ({
              id: i.product.id,
              qty: i.quantity,
              vid: i.variant_id })),
          ),
        ),
        distinctUntilChanged(),
        skip(1), // Skip initial emission
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => {
        const promotions = this.activePromotions();
        if (promotions.length > 0) {
          this.cartService
            .applyPromotions(promotions)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe();
        }
      });
  }

  /** QUI-1090 D: «Inicio» for a day-long service, the chosen time otherwise. */
  bookingTimeLabel(item: CartItem, booking: any): string {
    return scheduledLineTimeLabel(item.product, booking);
  }

  trackByItemId(_index: number, item: CartItem): string {
    return item.id;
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

  openCustomItemModal(): void {
    if (!this.canCreateCustomItems()) {
      this.toastService.warning('No tienes permiso para agregar ítems personalizados');
      return;
    }
    // Sin borrador que reiniciar: el modal compartido se hidrata en blanco cada
    // vez que `open` pasa a `true` (ver su `effect` de apertura).
    this.customItemModalOpen.set(true);
  }

  /**
   * La línea ya viene traducida al contrato del cobro por
   * `PosCustomItemModalComponent`; acá sólo se agrega al carrito.
   */
  addCustomItem(request: AddCustomItemRequest): void {
    this.cartService
      .addCustomItem(request)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.customItemModalOpen.set(false);
          this.toastService.success('Ítem personalizado agregado');
        },
        error: (error) => {
          this.toastService.error(error.message || 'Error al agregar el ítem');
        },
      });
  }

  canEditItemPrice(item: CartItem): boolean {
    if (item.itemType === 'custom') {
      return this.canCreateCustomItems();
    }

    return (
      item.product.allow_pos_price_override === true &&
      this.canOverridePrices()
    );
  }

  async editItemPrice(item: CartItem): Promise<void> {
    if (!this.canEditItemPrice(item)) {
      this.toastService.warning('No tienes permiso para editar este precio');
      return;
    }

    // QUI-1158 pulido: a per-person package edits the group total and previews the per person price.
    const planHints = this.cartService.planPriceEditHints(item);
    const value = await this.dialogService.prompt(
      {
        title: 'Editar precio de venta',
        message: item.product.name,
        placeholder: 'Precio final',
        ...(planHints ? { label: planHints.label, helperFor: planHints.helperFor } : {}),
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
        error: (error) =>
          this.toastService.error(
            extractApiErrorMessage(error) || 'No se pudo actualizar el precio',
          ),
      });
  }

  /**
   * Returns the override rows for the item's product, filtered to the
   * currently-selected tier. Empty array if the cache hasn't loaded yet.
   */
  getOverridesForItem(item: CartItem, tierId: number | null): ProductPriceTierOverride[] {
    if (item.itemType === 'custom') return [];
    const productId = Number(item.product.id);
    if (!Number.isFinite(productId) || productId <= 0) return [];
    const all = this.productOverrides()[productId] ?? [];
    if (tierId == null) return all;
    return all.filter((o) => o.price_tier_id === tierId);
  }

  /** True when the line should expose the multi-tarifa selector. */
  visibleTiersForItem(item: CartItem): PriceTier[] {
    if (item.itemType === 'custom') return [];
    const enabledIds = item.product.enabled_price_tier_ids ?? [];
    if (!Array.isArray(enabledIds) || enabledIds.length === 0) return [];
    const enabled = new Set(enabledIds.map(Number));
    return this.availableTiers().filter((tier) => enabled.has(tier.id));
  }

  canShowTierSelector(item: CartItem): boolean {
    return (
      item.itemType !== 'custom' &&
      // QUI-648: una línea pesada NO ofrece presentación. Lo que la balanza
      // capturó ya define la cantidad vendida; encima ofrecerle un "rollo" o un
      // "bulto" al cajero es pedirle que contradiga lo que acaba de pesar.
      item.captured_by_scale !== true &&
      !item.is_weight_product &&
      item.product.has_multiple_price_tiers === true &&
      this.canApplyPricingTier() &&
      this.visibleTiersForItem(item).length > 0
    );
  }

  /**
   * QUI-648 — sufijo de la escala de precio: "/m", "/kg", "/paquete". Sin él,
   * un cable a $5.000 el metro se leería como $5.000 el milímetro.
   */
  /** QUI-999 — selector / badge mode of the line (restaurant only). */
  fulfillmentMode(item: CartItem): LineFulfillmentMode {
    return this.authFacade.usesProductionDestinations()
      ? fulfillmentModeForLine(item)
      : null;
  }

  lineDestination(item: CartItem): FulfillmentChoice | null {
    return cartLineDestination(item);
  }

  setFulfillment(item: CartItem, choice: FulfillmentChoice): void {
    this.cartService
      .setFulfillmentChoice(item.id, choice)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();
  }

  /** Adiciones de la línea con su nota (QUI-994). */
  optionLines(item: CartItem): Array<{ label: string; note: string | null }> {
    return cartOptionLines(item);
  }

  unitPriceSuffix(item: CartItem): string {
    if (item.is_weight_product) return '/' + (item.weight_unit || 'kg');
    if (this.isPackageLine(item)) return '/paquete';
    // QUI-978 — el precio publicado va por la unidad de captura automática,
    // no por la elegida ("Base: $25.000/kg" aunque se pesaran gramos).
    const priced = item.price_unit_code || item.sale_unit_code;
    return priced ? '/' + priced : '';
  }

  /**
   * QUI-1080 ronda 2 (15A) — solo las líneas medibles (peso, longitud,
   * volumen) muestran el botón con la unidad; las de unidad (caja, docena,
   * und) conservan los botones +/-.
   */
  isMeasurableLine(item: CartItem): boolean {
    return isMeasurableUnitLine(item);
  }

  /**
   * QUI-1080 ronda 3 (28A) — caja/docena: el stepper cuenta unidades de
   * venta (docenas), no piezas. `quantity` sigue en piezas.
   */
  isCountSaleUnitLine(item: CartItem): boolean {
    return isCountSaleUnitCartLine(item);
  }

  /** QUI-1080 r4 (P2.1) — `false` con 30 piezas: el stepper va en piezas. */
  isWholeSaleUnitCount(item: CartItem): boolean {
    return isWholeSaleUnitCountLine(item);
  }

  /** Lo que marca el stepper de una caja/docena: 24 piezas = 2 docenas. */
  saleUnitCount(item: CartItem): number {
    return resolveSaleQuantity(item);
  }

  /**
   * Tope del stepper en unidades de venta: el de piezas dividido por el factor.
   * QUI-1148 — nunca por debajo del mínimo (1): con 8 piezas y venta por
   * docena daba 0, y al salir del campo la línea se recortaba a 0 y se borraba.
   */
  getSaleUnitMax(item: CartItem): number | null {
    const max = this.getQuantityMax(item);
    return max == null
      ? null
      : Math.max(1, Math.floor(max / resolveCountSaleUnitFactor(item)));
  }

  /**
   * QUI-1148 — piezas disponibles para el modal de reedición: deshabilita la
   * caja/docena que no alcanza completa. `null` = sin tope.
   */
  private getSaleUnitStockCap(item: CartItem): number | null {
    if (this.cartService.allowNegativeStock()) return null;
    if (item.itemType === 'custom' || item.product.track_inventory === false) {
      return null;
    }
    return this.getAvailableStockForItem(item);
  }

  /** +/- o digitado en docenas → piezas, que es lo que guarda `quantity`. */
  updateSaleUnitCount(item: CartItem, saleUnits: number): void {
    this.updateQuantity(item.id, countSaleUnitsToStock(item, saleUnits));
  }

  /** El aviso de tope habla en piezas, como el inventario. */
  onSaleUnitClamped(item: CartItem, event: QuantityClampEvent): void {
    this.onQuantityClamped(item, {
      ...event,
      limit: event.limit * resolveCountSaleUnitFactor(item),
    });
  }

  /** "3 m" / "2,35 kg": la cantidad tal como la capturó el cajero. */
  saleQuantityLabel(item: CartItem): string {
    return formatSaleQuantity(item);
  }

  /**
   * Reedita una línea medida EN SU UNIDAD DE VENTA. Si se capturó con la
   * balanza se vuelve a pesar; si se digitó, se vuelve a digitar. La conversión
   * a la unidad mínima es interna, igual que en la captura original.
   * QUI-978 — el modal manual deja cambiar de unidad (g → kg); la línea
   * anota la nueva unidad y su factor.
   */
  async editSaleQuantity(item: CartItem): Promise<void> {
    const factor = Number(item.stock_units_per_sale_unit ?? 1) || 1;
    const unit = item.sale_unit_code || '';
    const current = Number(item.quantity) / factor;
    let quantity: number | undefined;
    let newFactor = factor;
    let newUnit = unit;

    if (item.captured_by_scale && this.scaleService.isConnected()) {
      // La báscula emite en SU unidad (PR #1062, error 2).
      const scaleUnit = this.scaleService.readingUnit();
      const reading = await this.scaleService.showWeightModal({
        title: 'Volver a pesar',
        message: `${item.product.name}\nPrecio: ${this.formatCurrency(item.finalPrice)}/${unit}`,
        weightUnit: scaleUnit,
        allowManualFallback: true,
      });
      if (reading === undefined) return;
      const amount = await this.saleUnitService.convertScaleReading(
        reading,
        scaleUnit,
        unit,
      );
      if (!(amount > 0)) {
        this.toastService.warning('La cantidad debe ser mayor a 0');
        return;
      }
      // Mismo tope que el alta, medido en la principal (PR #1062 ronda 6, L1).
      const max = weighMaxFor(
        this.saleUnitService.configFor(item.product)?.stockUnit?.dimension,
      );
      if (max != null) {
        const units = await this.saleUnitService.weighModalUnits(
          item.product,
          unit,
          factor,
        );
        const exceeded = rescaleExceedsWeighMax(amount, factor, units, max);
        if (exceeded) {
          this.toastService.warning(
            `La cantidad máxima permitida es ${max} ${exceeded.code}`,
          );
          return;
        }
      }
      quantity = toStockUnitsByFactor(amount, factor, 1) ?? 0;
    } else {
      const units = await this.saleUnitService.weighModalUnits(
        item.product,
        unit,
        factor,
      );
      const principal = units.find((u) => u.isPrincipal) ?? units[0];
      const puq =
        Number((item.product as any)?.price_unit_quantity ?? 1) || 1;
      // PR #1062 ronda 3 (H3): con impuesto, como el alta (`final_price`).
      const pricePerStockUnit = item.finalPrice / puq;
      const captured = await this.scaleService.showManualWeightModal({
        title: `Cantidad en ${unit}`,
        message: `${item.product.name}\nPrecio: ${this.formatCurrency(pricePerStockUnit * principal.factorToBase)}/${principal.code}`,
        units,
        pricePerStockUnit,
        stockUnitCode:
          this.saleUnitService.configFor(item.product)?.stockUnit?.code ?? '',
        initialAmount: String(current),
        initialUnitCode: unit,
        confirmText: 'Actualizar',
        availableStock: this.getSaleUnitStockCap(item),
        // Tope de 999 solo en masa (PR #1062 ronda 6, R1).
        maxAmount: weighMaxFor(
          this.saleUnitService.configFor(item.product)?.stockUnit?.dimension,
        ),
      });
      if (!captured) return;
      // El modal ya convirtió con factores exactos (el backend cobra sobre
      // este mismo entero); acá solo se anota la unidad elegida.
      quantity = captured.stockQuantity;
      newUnit = captured.unitCode;
      const chosen = units.find((u) => u.code === captured.unitCode);
      // Núcleo único: la unidad elegida debe ser un entero de stock. Una
      // unidad menor que el stock (g con stock en kg) no se redondea a 1.
      const chosenFactor = asIntegerRatio(chosen?.factorToBase ?? factor);
      if (chosenFactor == null) {
        this.toastService.warning(
          `No se puede vender en ${captured.unitCode}: el inventario se cuenta en ${
            this.saleUnitService.configFor(item.product)?.stockUnit?.code ?? 'otra unidad'
          }.`,
        );
        return;
      }
      newFactor = chosenFactor;
    }

    if (quantity <= 0) {
      this.toastService.warning(
        `La cantidad mínima es ${Number((1 / newFactor).toFixed(6))} ${newUnit}.`,
      );
      return;
    }
    this.updateQuantity(item.id, quantity, {
      code: newUnit,
      stock_units_per_sale_unit: newFactor,
      price_unit_code:
        this.saleUnitService.configFor(item.product)?.captureUnit?.code ??
        unit,
    });
  }

  onTierChange(item: CartItem, tierId: number | null): void {
    if (!this.canApplyPricingTier()) {
      // UI gate already prevents this — defensive guard against keyboard injection.
      this.toastService.warning(
        'No tienes permiso para aplicar tarifas de precio',
      );
      return;
    }
    const tier =
      tierId == null
        ? null
        : this.visibleTiersForItem(item).find((t) => t.id === tierId) || null;
    if (tierId != null && !tier) {
      this.toastService.warning('Esta tarifa no está habilitada para el producto');
      return;
    }
    const overrides = this.getOverridesForItem(item, tier?.id ?? null);

    this.cartService
      .applyTierToCartItem(item.id, tier, overrides)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (tier) {
            this.toastService.success(`Tarifa "${tier.name}" aplicada`);
          } else {
            this.toastService.info('Tarifa default restaurada');
          }
        },
        error: (error) =>
          this.toastService.error(error.message || 'Error al aplicar la tarifa'),
      });
  }

  updateQuantity(
    itemId: string,
    quantity: number,
    saleUnit?: {
      code: string;
      stock_units_per_sale_unit: number;
      price_unit_code?: string;
    },
  ): void {
    if (quantity <= 0) {
      this.removeFromCart(itemId);
      return;
    }

    this.cartService
      .updateCartItem({
        itemId,
        quantity,
        // QUI-978 — al reeditar en otra unidad se anota; sin esto el
        // servicio conserva la unidad actual (cambios solo-cantidad).
        ...(saleUnit != null
          ? {
              sale_unit_code: saleUnit.code,
              stock_units_per_sale_unit: saleUnit.stock_units_per_sale_unit,
              ...(saleUnit.price_unit_code != null
                ? { price_unit_code: saleUnit.price_unit_code }
                : {}),
            }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (state) => {
          const item = state.items.find((candidate) => candidate.id === itemId);
          if (item) {
            const warning = this.getOversellWarning(item);
            if (warning) this.toastService.warning(warning);
          }
        },
        error: (error) => {
          this.toastService.error(
            error.message || 'Error al actualizar cantidad',
          );
        } });
  }

  /**
   * Manejador del evento `valueClamped` del `quantity-control`.
   * Se dispara cuando el usuario teclea una cantidad fuera del rango
   * permitido (mayor al stock o menor al mínimo). Solo el cap superior
   * (max) nos interesa aquí — el cap inferior ya está manejado por
   * `updateQuantity` cuando la cantidad es <= 0.
   */
  onQuantityClamped(item: CartItem, event: QuantityClampEvent): void {
    if (event.reason !== 'max') return;
    showStockCapToast(this.toastService, item, event.limit);
  }

  /**
   * Stock units consumed per cart unit. Packaging is tier-owned: when the
   * applied tier resolves a pack size > 1, the cart `quantity` counts PACKAGES
   * and each package consumes `units_per_package` stock units.
   */
  getRequiredStockPerUnit(item: CartItem): number {
    if (item.is_package_unit && item.units_per_package) {
      const units = Number(item.units_per_package);
      return Number.isFinite(units) && units > 1 ? units : 1;
    }
    return 1;
  }

  /** A service line with a reservation is always one unit: no quantity stepper. */
  isBookedLine(item: CartItem): boolean {
    return isBookedServiceLine(item);
  }

  /** QUI-1164 — a per-person package line: its quantity is the group size. */
  isPerPersonPlan(item: CartItem): boolean {
    return isPerPersonPlanLine(item);
  }

  /** QUI-1164 r1 — a per-person package without a schedule: one unit is one person. */
  isPerPersonPackage(item: CartItem): boolean {
    return isPerPersonPackageQuantityLine(item);
  }

  paxText(pax: number): string {
    return paxLabel(pax);
  }

  /** True when this line is sold by package (tier pack size > 1). */
  isPackageLine(item: CartItem): boolean {
    return !!item.is_package_unit && Number(item.units_per_package ?? 0) > 1;
  }

  /** Total stock units for a package line (= quantity * pack size). */
  getTotalUnits(item: CartItem): number {
    return item.quantity * Number(item.units_per_package ?? 1);
  }

  getQuantityMax(item: CartItem): number | null {
    if (this.cartService.allowNegativeStock()) return null;
    if (item.itemType === 'custom' || item.product.track_inventory === false) {
      return 999;
    }
    const availableStock = this.getAvailableStockForItem(item);
    const requiredPerUnit = this.getRequiredStockPerUnit(item);
    return Math.max(0, Math.floor(availableStock / requiredPerUnit));
  }

  getOversellWarning(item: CartItem): string | null {
    return this.cartService.getOversellWarningForItem(item);
  }

  /** Weighed, measured and booked lines never showed the oversell notice (QUI-1355 keeps that). */
  getOversellDetail(item: CartItem): string | null {
    if (item.is_weight_product || this.isMeasurableLine(item) || this.isBookedLine(item)) return null;
    return this.cartService.getOversellDetailForItem(item);
  }

  private getAvailableStockForItem(item: CartItem): number {
    if (item.variant_id) {
      const variant = item.product.product_variants?.find(
        (candidate) => Number(candidate.id) === Number(item.variant_id),
      );
      if (variant?.track_inventory_override === false) return 999;
      return Number(variant?.stock ?? 0);
    }
    return Number(item.product.stock ?? 0);
  }

  removeFromCart(itemId: string): void {
    if (this.cartBookingsByItemId().has(itemId)) {
      const next = new Map(this.cartBookingsByItemId());
      next.delete(itemId);
      this.cartBookingsByItemId.set(next);
      this.bookingsChanged.emit(next);
    }
    this.cartService
      .removeFromCart(itemId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Producto eliminado del carrito');
        },
        error: (error) => {
          this.toastService.error(
            error.message || 'Error al eliminar producto',
          );
        },
      });
  }

  async clearCart(): Promise<void> {
    const confirm = await this.dialogService.confirm({
      title: 'Vaciar Carrito',
      message:
        '¿Estás seguro de que quieres vaciar todos los productos del carrito?',
      confirmText: 'Vaciar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });

    if (confirm) {
      const next = new Map<string, any>();
      this.cartBookingsByItemId.set(next);
      this.bookingsChanged.emit(next);
      this.cartService
        .clearCart()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.success('Carrito vaciado');
          },
          error: (error) => {
            this.toastService.error(error.message || 'Error al vaciar carrito');
          },
        });
    }
  }

  /**
   * Whether the staff-note modal is open. Opened from the small state
   * icon-button in the cart header (gray when empty, green when a note
   * exists); independent of cart state so typing never closes it.
   */
  readonly orderNoteModalOpen = signal(false);

  // ─── QUI-787 · nota por línea (preparados / servicios → KDS) ─────────
  // El editor se monta UNA VEZ por línea; las signals locales guardan qué
  // item se está editando y el borrador (sin trim) mientras el cajero
  // teclea. El trim y la persistencia pasan al servicio solo al cerrar.
  readonly itemNoteModalOpen = signal(false);
  readonly itemNoteTarget = signal<CartItem | null>(null);
  readonly itemNoteDraft = signal<string>('');

  /**
   * CP-POS-SVC-BOOKING-001 — Service scheduler state.
   */
  readonly schedulerOpen = signal(false);
  readonly schedulerTarget = signal<any>(null);
  readonly schedulerExisting = signal<any>(null);
  readonly cartBookingsByItemId = signal<Map<string, any>>(new Map());
  // QUI-970: in-flight flag for async station persists — drives the
  // scheduler modal's Confirm disable so double clicks can't duplicate.
  readonly stationPersistBusy = signal(false);

  openScheduler(item: any): void {
    this.schedulerTarget.set(item);
    // QUI-1164 r1 (P1-1): the people come from the line, which + / − keep current.
    const existing =
      withLinePax(this.cartBookingsByItemId().get(item.id), item) || item.booking;
    this.schedulerExisting.set(existing ?? null);
    this.schedulerOpen.set(true);
  }

  closeScheduler(): void {
    this.schedulerOpen.set(false);
    this.schedulerTarget.set(null);
    this.schedulerExisting.set(null);
  }

  onCustomerSelected(c: any): void {
    if (c) {
      this.cartService.setCustomer(c).pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
      this.customerSelected.emit(c);
    }
  }

  onScheduled(booking: any): void {
    const target = this.schedulerTarget();
    if (!target || !booking) {
      this.closeScheduler();
      return;
    }
    if (booking.customer) {
      this.cartService.setCustomer(booking.customer).pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
      this.customerSelected.emit(booking.customer);
    }
    const resolvedProductId =
      typeof target.productId === 'number'
        ? target.productId
        : Number(target.productId) || Number(target.product?.id) || Number(booking.product_id) || 0;
    const enrichedBooking = {
      ...booking,
      product_id: resolvedProductId,
      product_variant_id: target.variant_id ?? booking.product_variant_id ?? null,
      cart_item_id: target.id,
    };
    // QUI-1089: scheduling only stores the schedule on the cart line; the
    // reservation is created together with the order. Moving a saved
    // booking is the only immediate call. On error the scheduler stays open
    // so the cashier picks another slot, and the cart is untouched.
    const block = {
      ...enrichedBooking,
      customer_id:
        booking.customer_id ??
        booking.customer?.id ??
        this.cartState()?.customer?.id ??
        null,
    };
    const isNewStationBooking =
      target.product?.requires_station === true &&
      !(Number(booking.booking_id ?? booking.id ?? 0) > 0);
    const blocker = isNewStationBooking
      ? this.cartService.stationBookingOrderBlocker(target.id)
      : null;
    if (blocker) {
      this.toastService.error(blocker);
      return;
    }
    this.stationPersistBusy.set(true);
    this.cartService
      .scheduleServiceLine({ block, replacesItemId: target.id })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ bookingId }) => {
          this.stationPersistBusy.set(false);
          this.attachScheduledBooking(
            target,
            booking,
            bookingId > 0
              ? { ...enrichedBooking, booking_id: bookingId }
              : enrichedBooking,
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

  private attachScheduledBooking(
    target: any,
    booking: any,
    enrichedBooking: any,
  ): void {
    const resolvedProductId = Number(enrichedBooking.product_id) || 0;
    const next = new Map(this.cartBookingsByItemId());
    next.set(target.id, enrichedBooking);
    this.cartBookingsByItemId.set(next);
    // CP-POS-SVC-BOOKING-001 — bubble up so parent POS shell attaches booking block to cart line
    this.bookingsChanged.emit(next);
    this.cartService
      .addPendingBooking({
        id: enrichedBooking.booking_id ?? 0,
        booking_number: '',
        station_id: enrichedBooking.station_id ?? null,
        product_id: resolvedProductId,
        product_name: target.product?.name ?? '',
        product_variant_id: target.variant_id ?? booking.product_variant_id ?? null,
        variant_name: target.variant_display_name ?? undefined,
        customer_id: booking.customer_id ?? 0,
        date: booking.date,
        start_time: booking.start_time,
        end_time: booking.end_time,
        provider_name: booking.provider_name ?? undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();
    this.closeScheduler();
  }

  /**
   * Read accessor for the template — returns booking attached to this cart line.
   */
  /** QUI-1193 / QUI-1283 — legend of the station deposit of a scheduled line (not a sale line); null when none. */
  protected readonly stationChargeLegend = stationChargeLegend;

  schedulerFor(itemId: string): any {
    const fromMap = this.cartBookingsByItemId().get(itemId);
    if (fromMap) return fromMap;
    const item = this.cartState().items.find((i) => i.id === itemId);
    return item?.booking ?? null;
  }

  /** True when the current cart already carries a staff note (drives the header icon color). */
  readonly hasStaffNote = computed(() => (this.cartState().notes ?? '').length > 0);

  /**
   * Update the staff-only note for the current cart.
   * Delegates to PosCartService.updateNotes so the value flows through
   * the same signal store used by PosOrderService.
   */
  onStaffNoteChange(notes: string): void {
    this.cartService.updateNotes(notes ?? '').subscribe();
  }

  // ─── QUI-787 · handlers del editor de nota por línea ──────────────

  /**
   * Abre el editor de nota para una línea. Pre-rellena con la nota actual
   * (puede estar vacía). El editor es independiente del modal de staff-note
   * del header: ese es GLOBAL a la orden, este es POR PLATO.
   */
  openItemNote(item: CartItem): void {
    this.itemNoteTarget.set(item);
    this.itemNoteDraft.set(item.notes ?? '');
    this.itemNoteModalOpen.set(true);
  }

  /**
   * Cierra el editor y, si el borrador trimado difiere del actual, lo persiste
   * via `PosCartService.updateCartItem`. Si el cajero borró todo se pasa
   * `notes: undefined` CON la clave presente: la presencia de la clave es la
   * intención de borrado (ver fix en `pos-cart.service.ts`).
   */
  closeItemNote(): void {
    const target = this.itemNoteTarget();
    const draft = this.itemNoteDraft().trim();
    if (!target) {
      this.itemNoteModalOpen.set(false);
      return;
    }
    const next = draft.length > 0 ? draft : undefined;
    // no-op si no cambió
    if ((target.notes ?? '') === (next ?? '')) {
      this.itemNoteModalOpen.set(false);
      return;
    }
    this.cartService
      .updateCartItem({
        itemId: target.id,
        quantity: target.quantity,
        notes: next,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success(next ? 'Nota guardada' : 'Nota eliminada');
          this.itemNoteModalOpen.set(false);
          this.itemNoteTarget.set(null);
          this.itemNoteDraft.set('');
        },
        error: (err) =>
          this.toastService.error(err?.message || 'Error al guardar la nota'),
      });
  }

  /**
   * Vuelca el draft a vacío. El guardado real ocurre en `closeItemNote` cuando
   * el cajero toca "Aceptar" — el botón "Quitar nota" del modal usa esto para
   * limpiar el textarea y luego Aceptar persiste el cambio a null.
   */
  clearItemNote(): void {
    this.itemNoteDraft.set('');
  }

  proceedToPayment(): void {
    const currentState = this.cartService.getCurrentState();
    if (currentState.items.length === 0) {
      this.toastService.warning(this.emptyCartMessage);
      return;
    }

    this.checkout.emit();
  }

  /**
   * QUI-1324 — «Imprimir ticket»: lo mismo que el botón del detalle de la
   * orden. Carrito con orden → la FE o el tiquete POS de esa orden («Pre-cuenta»
   * pequeño si no está pagada); carrito sin orden → tiquete POS «Pre-cuenta»
   * con los datos del carrito. No crea orden ni muta el carrito.
   */
  async printTicket(): Promise<void> {
    const currentState = this.cartService.getCurrentState();
    if (currentState.items.length === 0) {
      this.toastService.warning(this.emptyCartMessage);
      return;
    }
    if (this.ticketPrinting()) return;
    this.ticketPrinting.set(true);
    try {
      await this.ticketPrint.printTicket(currentState);
    } catch (error) {
      console.error('Error al imprimir el ticket:', error);
      this.toastService.error('No se pudo imprimir el ticket');
    } finally {
      this.ticketPrinting.set(false);
    }
  }

  async editWeight(item: CartItem): Promise<void> {
    // QUI-978 — reedición multi-UoM: el modal deja repesar en cualquiera de
    // las UoMs de venta; la línea guarda el peso en la unidad del precio.
    const units = await this.saleUnitService.weighModalUnits(
      item.product,
      item.weight_unit || 'kg',
      1,
    );
    const principal = units.find((u) => u.isPrincipal) ?? units[0];
    let newWeight: number;
    let newUnit = item.weight_unit || 'kg';
    let weighedAs: WeighedAs | null = null;

    if (this.scaleService.isConnected()) {
      // La báscula emite en SU unidad (PR #1062, error 2).
      const scaleUnit = this.scaleService.readingUnit();
      const scaleWeight = await this.scaleService.showWeightModal({
        title: 'Editar Peso',
        message: `${item.product.name}\nPrecio: ${this.formatCurrency(item.finalPrice)}/${principal.code}`,
        weightUnit: scaleUnit,
        allowManualFallback: true });
      if (scaleWeight === undefined) return;
      newWeight = await this.saleUnitService.convertScaleReading(
        scaleWeight,
        scaleUnit,
        principal.code,
      );
      newUnit = principal.code;
    } else {
      const captured = await this.scaleService.showManualWeightModal({
        title: 'Editar peso',
        message: `${item.product.name}\nPrecio: ${this.formatCurrency(item.finalPrice)}/${principal.code}`,
        units,
        pricePerStockUnit: null,
        // PR #1062 ronda 3 (H3): con impuesto, como el alta (`final_price`).
        pricePerPrincipal: item.finalPrice,
        stockUnitCode: '',
        initialAmount: item.weight != null ? String(item.weight) : '',
        initialUnitCode: item.weight_unit || principal.code,
        confirmText: 'Actualizar',
        enforceStockQuantity: false,
      });
      if (!captured) return;
      // En la unidad del precio, como manda `resolveLineUnits`.
      newWeight = captured.principalAmount;
      newUnit = captured.principalCode;
      weighedAs = { code: captured.unitCode, amount: captured.amount };
    }

    if (isNaN(newWeight) || newWeight <= 0) {
      this.toastService.warning('El peso debe ser mayor a 0');
      return;
    }
    if (newWeight > 999) {
      this.toastService.warning('El peso máximo permitido es 999 ' + newUnit);
      return;
    }

    this.cartService
      .updateCartItemWeight(item.id, newWeight, newUnit, weighedAs)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success(`Peso actualizado: ${newWeight} ${newUnit}`);
        },
        error: (error) => {
          this.toastService.error(error.message || 'Error al actualizar peso');
        } });
  }

  getPromotionDiscounts(): CartDiscount[] {
    return this.cartService
      .getCurrentState()
      .appliedDiscounts.filter((d) => d.promotion_id);
  }

  /**
   * Type badge descriptor for an applied promotion. Percentage promotions read
   * as a success (green) badge, fixed-amount ones as a primary (blue) badge —
   * purely presentational, driven by the already-resolved discount `type`.
   */
  promotionTypeBadge(disc: CartDiscount): { label: string; variant: BadgeVariant } {
    return disc.type === 'percentage'
      ? { label: 'Porcentaje', variant: 'success' }
      : { label: 'Monto fijo', variant: 'primary' };
  }

  /**
   * Compress the list of products the discount was applied to into a compact
   * parenthetical label for the cart sidebar. Mirrors the ecommerce
   * `formatAffectedLabel` but uses square brackets to fit the tighter POS
   * density:
   *   [] / undefined → '' (whole-order scope, no suffix)
   *   ['Guanabana'] → 'Guanabana'
   *   ['A', 'B']    → 'A, B'
   *   ['A', 'B', 'C'] → 'A, B +1'
   *
   * The template uses `@if (...; as affectedLabel)` to bind the formatted
   * string once, so the conditional + interpolation read cleanly.
   */
  formatAffectedProducts(products: string[] | undefined): string {
    if (!products || products.length === 0) return '';
    const names = products
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
    if (names.length === 0) return '';
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]}, ${names[1]}`;
    return `${names[0]}, ${names[1]} +${names.length - 2}`;
  }

  removePromoDiscount(discountId: string): void {
    this.cartService
      .removeDiscount(discountId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Promoción eliminada');
        },
        error: (error) => {
          this.toastService.error(
            error.message || 'Error al eliminar promoción',
          );
        } });
  }

  applyCoupon(): void {
    const code = this.couponCode?.trim().toUpperCase();
    if (!code) return;

    const currentState = this.cartService.getCurrentState();
    const subtotal =
      currentState.summary.subtotal + currentState.summary.taxAmount;
    const customerId = currentState.customer?.id;
    const productIds = currentState.items
      .filter((item) => item.itemType !== 'custom')
      .map((item) => parseInt(item.product.id))
      .filter((id) => Number.isFinite(id));
    const categoryIds = Array.from(
      new Set(
        currentState.items.flatMap((item) => {
          const product = item.product as any;
          const ids = Array.isArray(product.category_ids)
            ? product.category_ids
            : product.category_id
              ? [product.category_id]
              : [];
          return ids
            .map((id: string | number) => Number(id))
            .filter((id: number) => Number.isFinite(id));
        }),
      ),
    );
    const couponItems = currentState.items
      .filter((item) => item.itemType !== 'custom')
      .map((item) => {
        const product = item.product as any;
        const itemCategoryIds = Array.isArray(product.category_ids)
          ? product.category_ids
          : product.category_id
            ? [product.category_id]
            : [];

        return {
          product_id: Number(item.product.id),
          category_ids: itemCategoryIds
            .map((id: string | number) => Number(id))
            .filter((id: number) => Number.isFinite(id)),
          line_total: Number(item.totalPrice || 0),
          // Si el código resulta ser una promoción, el motor necesita
          // cantidad y precio unitario (escalas por cantidad).
          quantity: Number(item.quantity || 0),
          unit_price: Number(item.finalPrice ?? 0),
        };
      })
      .filter((item) => Number.isFinite(item.product_id));

    this.couponLoading = true;
    this.posApiService
      .validateCoupon(code, subtotal, customerId, productIds, categoryIds, couponItems)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const validation = response?.data || response;
          if (validation?.valid) {
            this.cartService
              .applyCouponDiscount(validation)
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: () => {
                  this.toastService.success(`Código "${code}" aplicado`);
                  this.couponCode = '';
                  this.couponLoading = false;
                  this.closeCouponModal();
                },
                error: (error) => {
                  this.toastService.error(
                    error.message || 'Error al aplicar cupón',
                  );
                  this.couponLoading = false;
                } });
          } else {
            this.toastService.error(validation?.message || 'Cupón no válido');
            this.couponLoading = false;
          }
        },
        error: (error) => {
          this.toastService.error(
            error?.error?.message || 'Cupón no válido o expirado',
          );
          this.couponLoading = false;
        } });
  }

  removeCoupon(): void {
    this.cartService
      .removeCoupon()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Cupón eliminado');
          this.closeCouponModal();
        },
        error: (error) => {
          this.toastService.error(error.message || 'Error al eliminar cupón');
        } });
  }

  openCouponModal(): void {
    this.couponCode = '';
    this.isCouponModalOpen.set(true);
  }

  closeCouponModal(): void {
    this.isCouponModalOpen.set(false);
  }

  getAppliedCoupon(): { coupon_id: number; coupon_code: string } | null {
    return this.cartService.getAppliedCoupon();
  }

  getCouponDiscountAmount(): number {
    const state = this.cartService.getCurrentState();
    const couponDiscount = state.appliedDiscounts.find((d) => this.cartService.isCodeDiscount(d));
    return couponDiscount?.amount || 0;
  }

  formatCurrency(amount: number): string {
    return this.currencyService.format(amount);
  }

  getItemTaxRate(item: CartItem): number {
    const rate =
      item.product.tax_assignments?.reduce((rateSum, assignment) => {
        const assignmentRate =
          assignment.tax_categories?.tax_rates?.reduce(
            (sum, tr) => sum + parseFloat(tr.rate || '0'),
            0,
          ) || 0;
        return rateSum + assignmentRate;
      }, 0) || 0;
    return rate;
  }

  getItemTaxAmount(item: CartItem): number {
    return item.taxAmount;
  }

  /**
   * PSVERSION0001 paso 5 — rebaja de la línea para "(Descuento -$Y)" Stitch.
   * Fuente: `originalFinalPrice` (precio pre-override que el servicio
   * preserva) vs `finalPrice` actual, por el multiplicador de la línea
   * (resuelto desde totalPrice/finalPrice para cubrir peso y paquetes sin
   * importar la unidad de captura). 0 cuando no hay rebaja real (sin
   * override, override hacia arriba, o líneas custom sin original).
   */
  getItemDiscountAmount(item: CartItem): number {
    const original = Number(item.originalFinalPrice ?? item.finalPrice) || 0;
    const current = Number(item.finalPrice) || 0;
    const perUnit = original - current;
    if (perUnit <= 0) return 0;
    const multiplier =
      current > 0 && Number.isFinite(item.totalPrice / current)
        ? item.totalPrice / current
        : item.quantity;
    return Math.max(0, Math.round(perUnit * multiplier * 100) / 100);
  }

  /** Nombre completo a mostrar del cliente con múltiples fallbacks. */
  customerDisplayName(customer: {
    name?: string;
    first_name?: string;
    last_name?: string;
    legal_name?: string | null;
    business_name?: string;
    email?: string;
  } | null | undefined): string {
    if (!customer) return '';
    const full = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim();
    return (
      customer.name?.trim() ||
      full ||
      customer.legal_name?.trim() ||
      customer.business_name?.trim() ||
      customer.email?.trim() ||
      'Cliente'
    );
  }

  /**
   * PSVERSION0001 paso 5 — iniciales del avatar de la tarjeta cliente
   * Stitch (máx. 2 letras, mismo algoritmo que cashierInitials del shell).
   */
  customerInitials(customer: {
    name?: string;
    first_name?: string;
    last_name?: string;
    legal_name?: string | null;
    business_name?: string;
    email?: string;
  } | null): string {
    const source = this.customerDisplayName(customer);
    const initials = source
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0])
      .join('')
      .toUpperCase();
    return initials || 'CL';
  }

  /**
   * PSVERSION0001 paso 7b F5 — tooltip de la tarjeta de cliente con
   * documento + teléfono completos (la fila los trunca con elipsis).
   */
  customerContactTitle(customer: {
    document_type?: string;
    document_number?: string;
    phone?: string;
    email?: string;
    name?: string;
    first_name?: string;
    last_name?: string;
  } | null): string {
    const doc = [customer?.document_type, customer?.document_number]
      .filter(Boolean)
      .join(' ');
    const parts = [doc, customer?.phone, customer?.email].filter(Boolean);
    return parts.join(' · ') || this.customerDisplayName(customer);
  }

  /** Nombre a mostrar en el botón de acción de cliente del ticket. */
  customerButtonLabel(customer: { name?: string; first_name?: string; last_name?: string } | null | undefined): string {
    if (!customer) return 'Cliente';
    const name = this.customerDisplayName(customer);
    const first = customer.first_name || name.split(' ')[0];
    return first || 'Cliente';
  }

  handleImageError(event: any): void {
    // Handle broken product images
    event.target.style.display = 'none';
  }
}
