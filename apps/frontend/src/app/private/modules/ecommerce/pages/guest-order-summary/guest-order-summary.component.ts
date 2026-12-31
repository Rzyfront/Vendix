import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  OnInit,
  output,
  signal,
  untracked,
} from '@angular/core';
import { buildOrderInquiryMessage } from '../../../../../shared/utils/order-whatsapp-inquiry.util';
import { sumGrossSubtotal } from '../../utils/gross-subtotal.util';
import { formatBookingSchedule } from '../../utils/booking-schedule.util';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { CheckoutService } from '../../services/checkout.service';
import { LoyaltyOrderInviteComponent } from '../../../../../public/ecommerce/pages/loyalty/loyalty-order-invite.component';
import { AccountService } from '../../services/account.service';
import { GuestOrderSseService } from '../../services/guest-order-sse.service';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { WhatsappLogoComponent } from '../../components/whatsapp-logo/whatsapp-logo.component';
import {
  BadgeComponent,
  BadgeVariant,
} from '../../../../../shared/components/badge/badge.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { FileUploadDropzoneComponent } from '../../../../../shared/components/file-upload-dropzone/file-upload-dropzone.component';
import { IconName } from '../../../../../shared/components/icon/icons.registry';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  OrderProgress,
  orderProgressFromState,
  orderStageRank,
  shownOrderProgress,
} from '../../../../../shared/utils/order-progress.util';
import { OrderTrackingProgressComponent } from '../../../../../shared/components/order-tracking-progress/order-tracking-progress.component';
import { GuestOrderPrintService } from '../../services/guest-order-print.service';
import { parseVariantAttributes } from '../../../../../shared/utils/variant-attributes.util';
import { bookingNoteText } from '../../../../../shared/utils/booking-note.util';
import { ItemListComponent } from '../../../../../shared/components/item-list/item-list.component';
import { ItemListCardConfig } from '../../../../../shared/components/item-list/item-list.interfaces';
import { WhatsappOrderMessageService } from '../../services/whatsapp-order-message.service';
import {
  markSentToWhatsapp,
  startedAddiHere,
  wasSentToWhatsapp,
} from '../../utils/order-finish.util';
import { OrderReviewsService } from '../../services/order-reviews.service';
import {
  ORDER_REVIEW_QUICK_TAG_LABELS,
  OrderReview,
  OrderReviewSource,
  OrderReviewStatus,
  OrderReviewStatusItem,
} from '../../models/order-review.model';
import { OrderExperienceReviewModalComponent } from '../../components/order-experience-review-modal/order-experience-review-modal.component';
import { OrderProductReviewModalComponent } from '../../components/order-product-review-modal/order-product-review-modal.component';
import { AddiOrderStatusComponent } from '../../components/addi-order-status/addi-order-status.component';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY, ImageSizes } from '../../../../../shared/utils/image-sizes.util';

// ============================================================================
// PAYLOAD CONTRACT — enriched guest order summary endpoint
// ============================================================================

export interface GuestOrderItem {
  // CP-853-fix (paso 5): clave por línea para la cocina en vivo (aditivo).
  order_item_id?: number | null;
  product_name: string;
  variant_sku?: string | null;
  variant_attributes?: string | null;
  /** Adiciones elegidas, ya listas para mostrar. */
  addons?: string[];
  notes?: string | null;
  quantity: number;
  unit_price: number;
  product_type?: 'physical' | 'service' | 'prepared' | null;
  total_price: number;
  /** Precio con impuesto incluido (lo que ve el cliente). */
  unit_price_gross?: number;
  line_total_gross?: number;
  tax_amount_item?: number | null;
  image_url?: string | null;
  image_url_sizes?: ImageSizes | null;
  variant_image_url?: string | null;
  variant_image_url_sizes?: ImageSizes | null;
  thumbnail_url?: string | null;
  // Paso 3/8 (roku-shop-checkout): `kitchen_status` ya viene resuelto por el
  // backend con la regla in-flight (`kitchenStatusFor`); null = nunca disparado.
  // `preparation_time_minutes` = variante ?? producto (null si ninguno).
  kitchen_status?: string | null;
  preparation_time_minutes?: number | null;
  // E2 (Carril B) — fecha de cancelación y motivo del soft-cancel D2.
  // Nullable: el grueso de líneas no están canceladas.
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
}

export interface GuestOrderPromotion {
  name?: string | null;
  code?: string | null;
  type?: string | null;
  scope?: string | null;
  value?: number | null;
  discount_amount: number;
}

export interface GuestOrderCoupon {
  code: string;
  name?: string | null;
  discount_type?: string | null;
  discount_value?: number | null;
  discount_applied: number;
}

export interface GuestOrderAddress {
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state_province?: string | null;
  country_code?: string | null;
  postal_code?: string | null;
  phone_number?: string | null;
}

export interface GuestOrderPayment {
  // Paso 3 (roku-shop-checkout): `payment_id` identifica el pago para los
  // endpoints guest de comprobante (paso 9); `has_receipt` + content-type
  // alimentan el visor de comprobante.
  payment_id?: number | null;
  state: string;
  amount?: number | null;
  paid_at?: string | null;
  method?: string | null;
  method_type?: string | null;
  has_receipt?: boolean;
  receipt_content_type?: string | null;
}

export interface GuestOrderInvoice {
  invoice_number: string;
  status: string;
}

/** Booked appointment of the order (same contract as the customer's order detail). */
export interface GuestOrderBooking {
  id: number;
  booking_number: string;
  /** `@db.Date` ISO string: read as a UTC calendar day. */
  date: string;
  start_time?: string | null;
  end_time?: string | null;
  status: string;
  product_id: number;
  product_name: string | null;
}

export interface GuestOrderData {
  order_number: string | number;
  state: string;
  /** QUI-1486: avance calculado por el servidor (igual en vivo y al abrir). */
  progress?: OrderProgress | null;
  channel?: string | null;
  created_at?: string | null;
  placed_at?: string | null;
  currency?: string | null;
  // Paso 3/8 (roku-shop-checkout): ETA persistido + MAX en vivo + entrega.
  estimated_ready_at?: string | null;
  estimated_delivered_at?: string | null;
  prep_minutes_max?: number | null;
  delivery_type?: string | null;
  items: GuestOrderItem[];
  applied_promotions?: GuestOrderPromotion[];
  applied_coupons?: GuestOrderCoupon[];
  discount_amount: number;
  subtotal_amount: number;
  tax_amount: number;
  shipping_cost: number;
  grand_total: number;
  shipping_address?: GuestOrderAddress | null;
  payments?: GuestOrderPayment[];
  bookings?: GuestOrderBooking[];
  invoice?: GuestOrderInvoice | null;
}

export interface GuestOrderCustomer {
  first_name?: string;
  last_name?: string;
  document_type?: string;
  document_number?: string;
  email?: string;
  phone?: string;
}

export interface GuestOrderStore {
  id?: number;
  name?: string;
  logo_url?: string;
}

/**
 * Paso 9 (roku-shop-checkout-tarifa-detalle-orden) — visor de comprobante.
 * Mismo patrón que el admin (`order-details-page`): `kind` distingue
 * imagen (tag `img`) de PDF (`iframe` con URL sanitizada).
 */
interface GuestReceiptPreview {
  url: string;
  safeUrl: SafeResourceUrl;
  kind: 'image' | 'pdf';
}

export interface GuestOrderSummary {
  token: string;
  order: GuestOrderData;
  customer?: GuestOrderCustomer;
  store?: GuestOrderStore;
  /**
   * C.7 (CP-pos-exclusive-tax-double-charge, ADR-12) — gate fiscal resuelto
   * por el backend (`resolvePrintsVatBreakdownForPrint`, fail-closed). Sin
   * esto en `true` la sección de totales no muestra Subtotal/Impuestos
   * juntos, aunque `order.tax_amount` sea positivo (regla anti-huérfana
   * §5.3: o van los dos, o ninguno).
   */
  prints_vat_breakdown?: boolean;
}

@Component({
  selector: 'app-guest-order-summary',
  standalone: true,
  imports: [
    AddiOrderStatusComponent,
    AppImageDirective,
    CommonModule,
    RouterModule,
    CurrencyPipe,
    ButtonComponent,
    IconComponent,
    WhatsappLogoComponent,
    BadgeComponent,
    ModalComponent,
    FileUploadDropzoneComponent,
    OrderTrackingProgressComponent,
    LoyaltyOrderInviteComponent,
    ItemListComponent,
    OrderExperienceReviewModalComponent,
    OrderProductReviewModalComponent,
  ],
  template: `
    <div class="guest-order-page">
      @if (loading()) {
        <div class="guest-order-card state-card">
          <div class="spinner"></div>
          <p class="muted">Cargando resumen...</p>
        </div>
      } @else if (error()) {
        <div class="guest-order-card state-card">
          <span class="state-icon error">
            <app-icon name="circle-alert" [size]="30" />
          </span>
          <h1 class="state-title">No encontramos esta orden</h1>
          <p class="muted">Verifica el enlace o contacta a la tienda.</p>
          <app-button routerLink="/cart" variant="primary"
            >Volver al carrito</app-button
          >
        </div>
      } @else if (summary(); as data) {
        <div
          class="guest-order-card printable-order"
          [attr.data-currency]="currencyCode()"
          [class.card-enter]="justPurchased()"
        >
          <!-- HERO HEADER (mirror del checkout, estado completado) -->
          <div class="order-header-hero is-complete" [style.--fill]="'100%'">
            <span class="hero-badge">
              <app-icon [name]="getStateIcon(data.order.state)" [size]="20" />
            </span>
            <span class="hero-text">
              <span class="hero-eyebrow">
                <app-icon name="check" [size]="11" />
                {{ justPurchased() ? '¡Pedido confirmado!' : 'Resumen de compra' }}
              </span>
              <h1 class="hero-title">Orden #{{ data.order.order_number }}</h1>
              <span class="hero-sub">
                <span class="hero-store">{{ data.store?.name || 'Tienda' }}</span>
              </span>
            </span>
            <span class="hero-aside">
              @if (sseLiveVisible()) {
                <div
                  class="live-pill"
                  role="status"
                  [class.live-pill--reduced]="sse.prefersReducedMotion()"
                  [attr.data-state]="sse.connectionState()"
                  [attr.aria-label]="sseLiveLabel()"
                  [attr.title]="sseLiveLabel()"
                >
                  <span
                    class="live-dot"
                    [class.is-open]="sse.connectionState() === 'open'"
                  ></span>
                  <span class="live-label">{{ sseLiveLabel() }}</span>
                </div>
              }
            </span>
          </div>

          <!-- SUCCESS BANNER -->
          @if (justPurchased()) {
            <div class="success-banner">
              <app-icon name="check-circle" [size]="20" />
              <span
                >¡Gracias por tu compra! Registramos tu pedido con éxito.</span
              >
            </div>
            <!-- QUI-1543: siempre a la vista por si WhatsApp no se abrió solo. -->
            @if (storeChatUrl(); as chatUrl) {
              <a
                class="store-chat no-print"
                data-testid="order-open-whatsapp"
                [href]="chatUrl"
                (click)="rememberStoreChat()"
              >
                <app-whatsapp-logo [size]="18" />
                <span>Abrir WhatsApp y enviar mi pedido a la tienda</span>
              </a>
            }
          }

          @if (paidWithAddi() && (orderId() || reviewToken())) {
            <app-addi-order-status
              class="no-print"
              [orderId]="orderId()"
              [publicOrderToken]="reviewToken() || null"
              (approved)="onAddiApproved()"
              (resolved)="addiResolved.emit()"
            />
          }

          <!-- TOOLBAR: acciones a la izquierda, estado del stream a la derecha -->
          <div class="order-toolbar">
            <div class="actions no-print">
              <button
                type="button"
                class="tool-btn tool-btn--print"
                aria-label="Imprimir"
                title="Imprimir"
                (click)="print()"
              >
                <app-icon name="printer" [size]="16" />
                <span class="tool-btn-text">Imprimir</span>
              </button>
              @if (whatsappEnabled()) {
                <button
                  type="button"
                  class="tool-btn tool-btn--whatsapp"
                  (click)="sendToWhatsApp(data)"
                >
                  <app-whatsapp-logo [size]="16" />
                  <span>Preguntar por mi pedido</span>
                </button>
              }
            </div>
          </div>

          <!-- META GRID -->
          <div class="meta-grid">
            <div class="meta-cell">
              <span class="meta-label">Fecha</span>
              <strong class="meta-value">{{
                data.order.created_at | date: 'dd/MM/yyyy HH:mm'
              }}</strong>
            </div>
            <div class="meta-cell">
              <span class="meta-label">Canal</span>
              <strong class="meta-value">{{
                data.order.channel === 'whatsapp'
                  ? 'WhatsApp'
                  : data.order.channel === 'pos'
                    ? 'En tienda'
                    : 'E-commerce'
              }}</strong>
            </div>
            @if (worstPaymentState(data.order.payments); as payState) {
              <div class="meta-cell">
                <span class="meta-label">Estado de pago</span>
                <app-badge
                  [variant]="getPaymentStateVariant(payState)"
                  size="xs"
                  badgeStyle="outline"
                  >{{ getPaymentStateLabel(payState) }}</app-badge
                >
              </div>
            }
            <div class="meta-cell">
              <span class="meta-label">Total</span>
              <strong class="meta-value accent">{{
                data.order.grand_total | currency
              }}</strong>
            </div>
          </div>

          <!-- ETA DE PREPARACIÓN (paso 8: tras hide_prep_eta) -->
          @if (etaVisible()) {
            <div class="eta-banner">
              <app-icon name="timer" [size]="20" />
              <div class="eta-text">
                <strong class="eta-line">{{ etaLabel(data.order) }}</strong>
                @if (isPaymentPending(data.order) && !preparationStarted()) {
                  <span class="eta-note"
                    >Tu pago está pendiente de confirmación; la preparación inicia al
                    confirmarse y el tiempo puede variar.</span
                  >
                }
              </div>
            </div>
          }

          <!-- SEGUIMIENTO (paso 10: tras hide_tracking_progress) -->
          @if (trackingShown()) {
            <!-- CP-853-fix (paso 4) + regresión (paso 2): el ritmo lo da el
                 backend (prep_minutes_max); el guest no inventa un 15.
                 baseMinutes acepta number o null y, sin fuente de ETA,
                 el componente NO simula avance (ver su propio doc). -->
            <app-order-tracking-progress
              [orderState]="data.order.state"
              [progress]="progress()"
              [hasShippingAddress]="data.order.shipping_address != null"
              [animateFromZero]="justPurchased()"
              [baseMinutes]="etaMinutes(data.order)"
              [reducedMotion]="sse.prefersReducedMotion()"
            />
          }

          <!-- QUI-1492: también al volver de la pasarela de pago -->
          <app-loyalty-order-invite class="no-print" [token]="reviewToken() || null" [orderId]="orderId()" />

          <!-- ENTREGA -->
          @if (data.order.shipping_address; as addr) {
            <section class="order-section">
              <div class="section-header">
                <app-icon name="map-pin" [size]="18" />
                <h2>Entrega</h2>
              </div>
              <div class="address-block">
                <!-- Tarjeta estilo método de pago: cada parte separada -->
                @if (hasAddressContent(addr)) {
                  <div class="address-card">
                    @if (addressStreet(addr)) {
                      <div class="address-row">
                        <span class="address-label">Dirección</span>
                        <span class="address-value strong">{{
                          addressStreet(addr)
                        }}</span>
                      </div>
                    }
                    @if (addr.city || addr.state_province) {
                      <div class="address-row">
                        <span class="address-label">Ciudad</span>
                        <span class="address-value">{{
                          addressCity(addr)
                        }}</span>
                      </div>
                    }
                    @if (addr.country_code) {
                      <div class="address-row">
                        <span class="address-label">País</span>
                        <span class="address-value">{{
                          countryName(addr.country_code)
                        }}</span>
                      </div>
                    }
                    @if (addr.postal_code) {
                      <div class="address-row">
                        <span class="address-label">C.P.</span>
                        <span class="address-value">{{
                          addr.postal_code
                        }}</span>
                      </div>
                    }
                    @if (addr.phone_number) {
                      <div class="address-row">
                        <span class="address-label">Teléfono</span>
                        <span class="address-value phone">
                          <app-icon name="phone" [size]="13" />
                          {{ addr.phone_number }}
                        </span>
                      </div>
                    }
                  </div>
                }
              </div>
            </section>
          }

          <!-- CITA: la fecha y el horario de cada reserva del pedido -->
          @if (data.order.bookings?.length) {
            <section class="order-section" data-testid="order-bookings">
              <div class="section-header">
                <app-icon name="calendar-check" [size]="18" />
                <h2>{{ data.order.bookings!.length === 1 ? 'Tu cita' : 'Tus citas' }}</h2>
              </div>
              @for (booking of data.order.bookings; track booking.id) {
                <div
                  class="item-row"
                  [class.item-row--cancelled]="isBookingCancelled(booking)"
                  data-testid="order-booking"
                >
                  <div class="item-info">
                    <div class="item-name-row">
                      <span class="item-name">{{ booking.product_name }}</span>
                      @if (isBookingCancelled(booking)) {
                        <app-badge variant="warning" size="sm">
                          <app-icon name="x-circle" [size]="11" />
                          Cancelada
                        </app-badge>
                      }
                    </div>
                    <span class="item-variant">{{ bookingSchedule(booking) }}</span>
                  </div>
                </div>
              }
            </section>
          }

          <!-- PRODUCTOS -->
          <section class="order-section">
            <div class="section-header">
              <app-icon name="shopping-bag" [size]="18" />
              <h2>Productos</h2>
            </div>
            <!-- Pantalla: tarjetas compartidas (app-item-list). Impresión:
                 se conservan las filas originales (.items-print). -->
            <div class="items-screen">
              <app-item-list
                [data]="itemRows()"
                [cardConfig]="itemCardConfig"
                [rowClass]="itemRowClass"
                size="sm"
              />
            </div>
            <div class="items items-print">
              @for (
                item of itemRows();
                track item.order_item_id ?? $index
              ) {
                <!--
                  E2 — el item cancelado se queda en su posicion original
                  (Nancy: "el cliente necesita ver que cancelo en el sitio
                  donde lo pidio"). Precio y total OCULTOS: un numero tachado
                  sigue siendo un numero que el ojo suma. El nombre va
                  tachado pero legible (sin bajar el contraste al maximo).
                  El motivo solo se pinta si aporta — vacio o prefijo
                  "legacy:" de la ruta vieja de compatibilidad, oculto.
                -->
                <div
                  class="item-row"
                  [class.item-row--cancelled]="isItemCancelled(item)"
                >
                  <div class="item-thumb">
                    @if (item.variant_image_url || item.image_url) {
                      <img
                        [appImage]="item.variant_image_url || item.image_url"
                        [imageSizes]="item.variant_image_url ? item.variant_image_url_sizes : item.image_url_sizes"
                        [thumbnail]="item.thumbnail_url"
                        [display]="thumbDisplay"
                        [alt]="item.product_name"
                      />
                    } @else {
                      <div class="thumb-placeholder">
                        <app-icon name="image" [size]="18" />
                      </div>
                    }
                  </div>
                  <div class="item-info">
                    <div class="item-name-row">
                      <span class="item-name">{{ item.product_name }}</span>
                      @if (isItemCancelled(item)) {
                        <app-badge variant="warning" size="sm">
                          <app-icon name="x-circle" [size]="11" />
                          Cancelado
                        </app-badge>
                      }
                    </div>
                    @if (item.variant_sku || variantText(item)) {
                      <span class="item-variant">
                        @if (item.variant_sku) {
                          SKU: {{ item.variant_sku }}
                        }
                        @if (item.variant_sku && variantText(item)) {
                          ·
                        }
                        @if (variantText(item)) {
                          {{ variantText(item) }}
                        }
                      </span>
                    }
                    @for (addon of item.addons ?? []; track $index) {
                      <span class="item-variant">+ {{ addon }}</span>
                    }
                    @if (noteText(item)) {
                      <span class="item-note">
                        <app-icon name="file-text" [size]="11" />
                        Nota: {{ noteText(item) }}
                      </span>
                    }
                    @if (!isItemCancelled(item)) {
                      <span class="item-qty"
                        >{{ item.quantity }} ×
                        {{ item._unit_price | currency }}</span
                      >
                    }
                    @if (
                      isItemCancelled(item) && hasVisibleCancellationReason(item)
                    ) {
                      <span class="item-cancellation-reason">
                        {{ item.cancellation_reason }}
                      </span>
                    }
                    @if (kitchenStateFor(item); as ks) {
                      <span
                        class="kitchen-line"
                        [class.kitchen-line--flash]="
                          isKitchenFlashing(item.product_name)
                        "
                      >
                        <app-badge
                          [variant]="kitchenBadgeVariant(ks)"
                          size="xs"
                        >
                          <app-icon name="flame" [size]="10" />
                          {{ kitchenPrepLine(ks) }}
                        </app-badge>
                      </span>
                    }
                  </div>
                  @if (!isItemCancelled(item)) {
                    <strong class="item-total">{{
                      item._line_total | currency
                    }}</strong>
                  }
                </div>
              }
            </div>
          </section>

          <!-- Slot embebido: la cuenta proyecta su tarjeta de envío
               justo debajo de Productos. En guest standalone no se
               proyecta nada (vista intacta). -->
          @if (embedded()) {
            <ng-content select="[data-slot=after-products]" />
          }

          <!-- MÉTODO DE PAGO (multipago ordenado peor-primero) -->
          @if (paymentsWorstFirst(data.order.payments); as payments) {
            @if (payments.length) {
              <section class="order-section">
                <div class="section-header">
                  <app-icon name="credit-card" [size]="18" />
                  <h2>Método de pago</h2>
                </div>
                <div class="payment-list">
                  @for (p of payments; track p.payment_id ?? p.method ?? $index) {
                    <div class="payment-block">
                      <div class="payment-head">
                        <span class="payment-method">{{
                          p.method || 'Pago'
                        }}</span>
                        @if (p.amount != null) {
                          <span class="payment-amount">{{
                            p.amount | currency
                          }}</span>
                        }
                        <app-badge
                          [variant]="getPaymentStateVariant(p.state)"
                          size="sm"
                          badgeStyle="outline"
                          >{{ getPaymentStateLabel(p.state) }}</app-badge
                        >
                      </div>
                      <!-- COMPROBANTE (paso 9): ver si has_receipt, cargar si falta -->
                      @if (p.payment_id != null) {
                        <div
                          class="payment-receipt"
                          [class.payment-receipt--btn]="p.has_receipt"
                        >
                          @if (p.has_receipt) {
                            <app-button
                              variant="outline"
                              size="sm"
                              (clicked)="viewReceipt(p)"
                              [disabled]="
                                loadingReceiptId() === p.payment_id
                              "
                              [loading]="loadingReceiptId() === p.payment_id"
                            >
                              <app-icon
                                slot="icon"
                                name="receipt"
                                [size]="14"
                              />
                              {{
                                loadingReceiptId() === p.payment_id
                                  ? 'Cargando...'
                                  : 'Ver comprobante'
                              }}
                            </app-button>
                          } @else if (
                            receiptUploadAllowed(data.order.state, p)
                          ) {
                            <div class="receipt-upload">
                              <span class="receipt-upload-label">
                                ¿Pagaste por transferencia? Adjunta tu
                                comprobante para acelerar la confirmación:
                              </span>
                              <app-file-upload-dropzone
                                label="Toca aquí o arrastra tu comprobante"
                                helperText="JPG, PNG, WebP o PDF · máximo 5 MB"
                                accept=".jpg,.jpeg,.png,.webp,.pdf"
                                icon="upload-cloud"
                                [disabled]="uploadingReceiptId() !== null"
                                (fileSelected)="onReceiptFile(p, $event)"
                              />
                              @if (uploadingReceiptId() === p.payment_id) {
                                <span class="receipt-uploading"
                                  >Subiendo comprobante…</span
                                >
                              }
                            </div>
                          }
                        </div>
                      }
                    </div>
                  }
                </div>
              </section>
            }
          }

          <!-- TOTALES -->
          <!-- Precios con impuesto incluido (lo que el cliente vio al
               comprar): Subtotal = suma de líneas brutas, sin desglose de
               impuestos ni subtotal neto. -->
          <section class="order-section totals-panel">
            <div class="total-row">
              <span>Subtotal</span>
              <span>{{ grossSubtotal() | currency }}</span>
            </div>

            @for (
              p of data.order.applied_promotions || [];
              track p.code ?? p.name ?? $index
            ) {
              <div class="total-row discount">
                <span class="discount-label">
                  <app-icon name="tag" [size]="14" />
                  {{ p.name || p.code }}
                </span>
                <span>-{{ p.discount_amount | currency }}</span>
              </div>
            }

            @for (
              c of data.order.applied_coupons || [];
              track c.code
            ) {
              <div class="total-row discount">
                <span class="discount-label">
                  <app-icon name="ticket" [size]="14" />
                  {{ c.code }}
                </span>
                <span>-{{ c.discount_applied | currency }}</span>
              </div>
            }

            @if (
              data.order.discount_amount > 0 &&
              !data.order.applied_promotions?.length &&
              !data.order.applied_coupons?.length
            ) {
              <div class="total-row discount">
                <span class="discount-label">
                  <app-icon name="tag" [size]="14" />
                  Descuento
                </span>
                <span>-{{ data.order.discount_amount | currency }}</span>
              </div>
            }

            <!-- Atención en el local (mesa, estación): sin envío que mostrar -->
            @if (!(data.order.delivery_type === 'direct_delivery' && !data.order.shipping_cost)) {
              <div class="total-row">
                <span>Envío</span>
                <span>{{
                  data.order.shipping_cost === 0
                    ? 'Gratis'
                    : (data.order.shipping_cost | currency)
                }}</span>
              </div>
            }
            <div class="total-row grand">
              <span>Total</span>
              <span>{{ data.order.grand_total | currency }}</span>
            </div>
          </section>

          <!-- RESEÑAS: experiencia de compra + productos -->
          @if (reviewStatus(); as rs) {
            @if (rs.order_review; as myReview) {
              <section class="review-card" aria-label="Tu calificación">
                <h2 class="review-title">Tu calificación</h2>
                <div class="review-stars" [attr.aria-label]="myReview.rating + ' de 5 estrellas'">
                  @for (n of reviewStars; track n) {
                    <app-icon
                      name="star"
                      [size]="18"
                      [class]="n <= myReview.rating ? 'text-warning fill-warning' : 'text-gray-300'"
                    />
                  }
                </div>
                @if (myReview.quick_tag) {
                  <span class="review-tag">{{ quickTagLabel(myReview.quick_tag) }}</span>
                }
                @if (myReview.comment) {
                  <p class="review-comment">{{ myReview.comment }}</p>
                }
              </section>
            } @else if (rs.can_review_experience) {
              <section class="review-card" aria-label="Califica tu compra">
                <h2 class="review-title">Califica tu compra</h2>
                <p class="review-sub">Cuéntanos cómo fue tu experiencia de compra.</p>
                <app-button variant="primary" size="sm" (clicked)="openExperienceModal('order_detail')">
                  Calificar
                </app-button>
              </section>
            }

            @if (reviewableItems().length) {
              <section class="review-card" aria-label="Reseña tus productos">
                <h2 class="review-title">Reseña tus productos</h2>
                <ul class="review-items">
                  @for (ri of reviewableItems(); track ri.product_id) {
                    <li class="review-item">
                      @if (ri.image_url) {
                        <img class="review-thumb" [appImage]="ri.image_url" [imageSizes]="ri.image_url_sizes" [thumbnail]="ri.thumbnail_url" [display]="thumbDisplay" [alt]="ri.product_name" />
                      } @else {
                        <span class="review-thumb review-thumb--empty"><app-icon name="image" [size]="16" /></span>
                      }
                      <span class="review-item-name">{{ ri.product_name }}</span>
                      @if (ri.can_review) {
                        <app-button variant="outline" size="sm" (clicked)="openProductModal(ri)">Reseñar</app-button>
                      } @else if (ri.review) {
                        <span class="review-done">
                          Ya reseñado
                          <span class="review-stars">
                            @for (n of reviewStars; track n) {
                              <app-icon
                                name="star"
                                [size]="12"
                                [class]="n <= ri.review.rating ? 'text-warning fill-warning' : 'text-gray-300'"
                              />
                            }
                          </span>
                        </span>
                      } @else if (ri.reason === 'not_delivered') {
                        <span class="review-hint">Disponible cuando recibas tu pedido</span>
                      }
                    </li>
                  }
                </ul>
              </section>
            }
          }

        </div>

        <app-order-experience-review-modal
          [(isOpen)]="showExperienceModal"
          [token]="reviewToken() || null"
          [orderId]="orderId()"
          [source]="experienceSource()"
          (submitted)="onExperienceSubmitted($event)"
          (dismissed)="onExperienceDismissed()"
        />
        <app-order-product-review-modal
          [(isOpen)]="showProductModal"
          [token]="reviewToken() || null"
          [orderId]="orderId()"
          [item]="productModalItem()"
          (submitted)="reloadReviewStatus()"
        />

        <!-- VISOR DE COMPROBANTE (paso 9, patrón admin order-details) -->
        <app-modal
          [isOpen]="showReceiptModal()"
          (closed)="closeReceiptModal()"
          title="Comprobante de pago"
          size="xl"
          customClasses="guest-receipt-preview-modal"
        >
          @if (receiptPreview(); as receipt) {
            <div class="guest-receipt-preview-shell">
              @if (receipt.kind === 'image') {
                <img
                  [src]="receipt.url"
                  alt="Comprobante de pago adjunto"
                  class="guest-receipt-image"
                />
              } @else {
                <iframe
                  [src]="receipt.safeUrl"
                  title="Comprobante de pago adjunto"
                  class="guest-receipt-frame"
                ></iframe>
              }
            </div>
          } @else {
            <div class="guest-receipt-empty">
              <app-icon name="file-text" [size]="28" />
              <p>No hay un comprobante cargado para previsualizar.</p>
            </div>
          }

          <div slot="footer" class="guest-receipt-footer">
            <app-button variant="outline" (clicked)="closeReceiptModal()">
              Cerrar
            </app-button>
          </div>
        </app-modal>
      }
    </div>
  `,
  styles: [
    `
      .guest-order-page {
        min-height: 60vh;
        display: flex;
        justify-content: center;
        padding: 1rem;
      }

      .guest-order-card {
        width: min(760px, 100%);
        background: var(--color-surface);
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg);
        padding: clamp(1rem, 3vw, 2rem);
        box-shadow: var(--shadow-sm);
      }

      .printable-order {
        display: flex;
        flex-direction: column;
        gap: 1.25rem;
      }

      /* ---- Loading / Error states ---- */
      .state-card {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.75rem;
        text-align: center;
      }

      .state-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 56px;
        height: 56px;
        border-radius: var(--radius-md);
      }

      .state-icon.error {
        color: var(--color-error);
        background: var(--color-error-light);
      }

      .state-title {
        margin: 0;
        font-size: var(--fs-xl);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
      }

      .muted {
        color: var(--color-text-secondary);
        font-size: var(--fs-sm);
      }

      /* ---- Hero header (mirror del checkout) ---- */
      .order-header-hero {
        position: relative;
        overflow: hidden;
        display: flex;
        align-items: center;
        gap: 0.875rem;
        padding: 0.75rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg);
        background: var(--color-surface);
        transition: border-color 0.4s ease;
      }

      .order-header-hero::before {
        content: '';
        position: absolute;
        inset: 0;
        width: var(--fill, 0%);
        background: linear-gradient(
          90deg,
          rgba(var(--color-success-rgb), 0.06),
          rgba(var(--color-success-rgb), 0.2)
        );
        transition:
          width 0.6s cubic-bezier(0.22, 1, 0.36, 1),
          background 0.4s ease;
        pointer-events: none;
        z-index: 0;
      }

      .order-header-hero > * {
        position: relative;
        z-index: 1;
      }

      .order-header-hero.is-complete {
        border-color: rgba(var(--color-success-rgb), 0.5);
      }

      .order-header-hero.is-complete::before {
        width: 100%;
        background: linear-gradient(
          90deg,
          rgba(var(--color-success-rgb), 0.16),
          rgba(var(--color-success-rgb), 0.3)
        );
      }

      .hero-badge {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: 44px;
        height: 44px;
        border-radius: var(--radius-md);
        color: var(--vx-primary-text, var(--color-primary));
        background: var(--color-primary-light);
        transition:
          color 0.4s ease,
          background 0.4s ease;
      }

      .is-complete .hero-badge {
        color: var(--vx-success-text, var(--color-success));
        background: var(--color-success-light);
      }

      .hero-text {
        display: flex;
        flex-direction: column;
        gap: 0.15rem;
        min-width: 0;
      }

      .hero-eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 0.3rem;
        font-size: 10px;
        font-weight: 800;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--color-text-secondary);
      }

      .is-complete .hero-eyebrow {
        color: var(--vx-success-text, var(--color-success));
      }

      .hero-title {
        margin: 0;
        font-size: var(--fs-xl);
        font-weight: var(--fw-bold);
        line-height: 1.1;
        color: var(--color-text-primary);
      }

      .hero-store {
        font-size: var(--fs-sm);
        color: var(--color-text-secondary);
      }

      .order-header-hero app-badge {
        margin-left: auto;
        flex-shrink: 0;
      }

      /* ---- Success banner ---- */
      .success-banner {
        display: flex;
        align-items: center;
        gap: 0.6rem;
        padding: 0.75rem 1rem;
        border: 1px solid var(--color-success);
        border-radius: var(--radius-md);
        background: var(--color-success-light);
        color: var(--color-text-primary);
        font-size: var(--fs-sm);
      }

      .store-chat {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 0.5rem;
        min-height: 44px;
        padding: 0.6rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-surface);
        color: var(--color-text-primary);
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        text-align: center;
        text-decoration: none;
      }

      .store-chat:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }

      .success-banner app-icon {
        color: var(--vx-success-text, var(--color-success));
        flex-shrink: 0;
      }

      /* ---- Meta grid (recessed) ---- */
      .meta-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 1rem;
        padding: 1rem 1.25rem;
        border-radius: var(--radius-lg);
        background: var(--color-background);
      }

      .meta-cell {
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
        align-items: flex-start;
      }

      .meta-label {
        font-size: var(--fs-xs);
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--color-text-muted);
      }

      .meta-value {
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .meta-value.accent {
        color: var(--vx-primary-text, var(--color-primary));
        font-size: var(--fs-lg);
      }

      /* ---- Section header ---- */
      .section-header {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        margin-bottom: 0.75rem;
        color: var(--vx-primary-text, var(--color-primary));
      }

      .section-header h2 {
        margin: 0;
        font-size: var(--fs-lg);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      /* ---- Address ---- */
      .address-block {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }

      /* Tarjeta de dirección (mismo lenguaje que payment-block). */
      .address-card {
        display: flex;
        flex-direction: column;
        padding: 0.375rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-background);
      }

      .address-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 1rem;
        padding: 0.5rem 0;
        font-size: var(--fs-sm);
      }

      .address-row + .address-row {
        border-top: 1px solid var(--color-border);
      }

      .address-label {
        flex-shrink: 0;
        color: var(--color-text-secondary);
      }

      .address-value {
        min-width: 0;
        text-align: right;
        color: var(--color-text-primary);
      }

      .address-value.strong {
        font-weight: var(--fw-semibold);
      }

      .address-value.phone {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
      }

      .addr-line {
        margin: 0;
        color: var(--color-text-primary);
        font-size: var(--fs-sm);
      }

      .addr-line.strong {
        font-weight: var(--fw-semibold);
      }

      .addr-line.muted {
        color: var(--color-text-secondary);
      }

      .addr-line.phone {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
      }

      /* ---- Items ---- */
      .items {
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        overflow: hidden;
      }

      .item-row {
        display: flex;
        align-items: center;
        gap: 0.875rem;
        padding: 0.75rem 1rem;
        border-bottom: 1px solid var(--color-border);
      }

      .item-row:last-child {
        border-bottom: 0;
      }

      // E2 — soft cancel: precio OCULTO (no tachado), nombre tachado pero
      // legible. Sin bajar el contraste al maximo para que el cliente pueda
      // seguir leyendo que ese es el plato que pidio.
      .item-row--cancelled .item-name {
        text-decoration: line-through;
        text-decoration-color: color-mix(
          in srgb,
          var(--color-text-secondary) 70%,
          transparent
        );
        text-decoration-thickness: 1.5px;
      }

      .item-cancellation-reason {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        font-style: italic;
        margin-top: 0.125rem;
      }

      .item-thumb {
        flex-shrink: 0;
        width: 60px;
        height: 60px;
        border-radius: var(--radius-md);
        overflow: hidden;
        border: 1px solid var(--color-border);
        background: var(--color-background);
      }

      .item-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }

      .thumb-placeholder {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        height: 100%;
        color: var(--color-text-muted);
      }

      .item-info {
        display: flex;
        flex-direction: column;
        gap: 0.15rem;
        flex: 1;
        min-width: 0;
      }

      .item-name {
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .item-variant {
        font-size: var(--fs-xs);
        color: var(--color-text-muted);
      }

      .item-note {
        display: flex;
        align-items: flex-start;
        gap: 0.25rem;
        font-size: var(--fs-xs);
        font-style: italic;
        color: var(--color-text-muted);
        overflow-wrap: anywhere;
      }

      .item-qty {
        font-size: var(--fs-sm);
        color: var(--color-text-secondary);
      }

      .item-total {
        flex-shrink: 0;
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
        white-space: nowrap;
      }

      /* ---- Live pill (paso 9: estado del stream SSE) ---- */
      .order-header-hero .hero-aside {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        align-self: flex-start;
        gap: 0.4rem;
        margin-left: auto;
        flex-shrink: 0;
      }

      .order-header-hero .live-pill {
        padding: 0.2rem 0.5rem;
        gap: 0.3rem;
        font-size: 11px;
        white-space: nowrap;
      }

      .live-pill {
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;
        align-self: flex-start;
        padding: 0.3rem 0.75rem;
        border: 1px solid var(--color-border);
        border-radius: 999px;
        background: var(--color-background);
        font-size: var(--fs-xs);
        font-weight: var(--fw-semibold);
        color: var(--color-text-secondary);
      }

      .live-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--color-warning);
        animation: live-pulse 1.6s ease-in-out infinite;
      }

      .live-dot.is-open {
        background: var(--color-success);
      }

      @keyframes live-pulse {
        0%,
        100% {
          opacity: 1;
        }
        50% {
          opacity: 0.35;
        }
      }

      /* ---- Payment ---- */
      .payment-block {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        padding: 0.875rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-background);
      }

      .payment-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
      }

      .payment-method {
        font-weight: var(--fw-medium);
        color: var(--color-text-primary);
      }

      .payment-list {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
      }

      /* ---- Comprobante (paso 9) ---- */
      .payment-receipt {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        padding-top: 0.75rem;
        border-top: 1px dashed var(--color-border);
      }

      .receipt-upload {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
      }

      .receipt-upload-label {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
      }

      .receipt-uploading {
        font-size: var(--fs-xs);
        font-weight: var(--fw-semibold);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .guest-receipt-preview-shell {
        display: flex;
        justify-content: center;
        max-height: 70vh;
        overflow: auto;
      }

      .guest-receipt-image {
        max-width: 100%;
        max-height: 70vh;
        object-fit: contain;
        border-radius: var(--radius-md);
      }

      .guest-receipt-frame {
        width: 100%;
        min-height: 70vh;
        border: 0;
        border-radius: var(--radius-md);
      }

      .guest-receipt-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.5rem;
        padding: 2rem 1rem;
        color: var(--color-text-secondary);
        font-size: var(--fs-sm);
        text-align: center;
      }

      .guest-receipt-footer {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 0.5rem;
      }

      /* ---- ETA banner (paso 8) ---- */
      .eta-banner {
        display: flex;
        align-items: flex-start;
        gap: 0.6rem;
        padding: 0.75rem 1rem;
        border: 1px solid var(--color-primary);
        border-radius: var(--radius-md);
        background: var(--color-primary-light);
        color: var(--color-text-primary);
        font-size: var(--fs-sm);
      }

      .eta-banner app-icon {
        color: var(--vx-primary-text, var(--color-primary));
        flex-shrink: 0;
        margin-top: 0.1rem;
      }

      .eta-text {
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
      }

      .eta-line {
        font-weight: var(--fw-semibold);
      }

      .eta-note {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
      }

      /* ---- Kitchen badge per dish (paso 8, paleta KDS vía app-badge) ---- */
      .kitchen-line {
        display: flex;
        margin-top: 0.2rem;
      }

      /* Paso 9: pulso breve cuando el SSE cambia el estado del plato. Se
         apaga vía clase (signal prefersReducedMotion) y vía media query. */
      .kitchen-line--flash {
        animation: kitchen-flash 2.4s ease-out 1;
        border-radius: var(--radius-sm);
      }

      @keyframes kitchen-flash {
        0% {
          background: rgba(var(--color-warning-rgb), 0.35);
        }
        100% {
          background: transparent;
        }
      }

      /* ---- Totals ---- */
      .totals-panel {
        padding: 1.25rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg);
        background: var(--color-background);
      }

      .total-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 1rem;
        padding: 0.4rem 0;
        font-size: var(--fs-sm);
        color: var(--color-text-secondary);
      }

      .total-row.discount {
        color: var(--vx-success-text, var(--color-success));
      }

      .discount-label {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
      }

      .total-row.grand {
        margin-top: 0.4rem;
        padding-top: 0.85rem;
        border-top: 1px solid var(--color-border);
        font-size: var(--fs-xl);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
      }

      .total-row.grand span:last-child {
        color: var(--vx-primary-text, var(--color-primary));
      }

      /* ---- Actions ---- */
      .actions {
        display: flex;
        justify-content: flex-end;
        gap: 0.75rem;
      }

      /* ---- Toolbar superior: acciones a la izquierda, pill en vivo a la derecha ---- */
      .order-toolbar {
        display: flex;
        align-items: center;
        gap: 0.75rem;
      }

      .order-toolbar .actions {
        flex: 1;
        justify-content: flex-start;
        flex-wrap: wrap;
      }

      .order-toolbar .live-pill {
        align-self: center;
        margin-left: auto;
        flex-shrink: 0;
      }

      /* ---- Spinner ---- */
      .spinner {
        width: 42px;
        height: 42px;
        border: 4px solid var(--color-border);
        border-top-color: var(--color-primary);
        border-radius: 50%;
        animation: spin 1s linear infinite;
      }

      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }

      /* Paso 10: entrada de la tarjeta solo en compra recién
         confirmada ('justPurchased'). Curva tw-card-in de
         table-welcome-wizard, con keyframes propios porque los estilos de
         aquel componente no cargan en esta ruta. */
      .card-enter {
        animation: guest-card-in 0.35s ease-out;
      }

      @keyframes guest-card-in {
        from {
          opacity: 0;
          transform: translateY(12px) scale(0.98);
        }
        to {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
      }

      /* Paso 9: respeta prefers-reduced-motion en spinner y pulsos en
         vivo (el flash de cocina además no se marca vía signal). */
      @media (prefers-reduced-motion: reduce) {
        .spinner,
        .live-dot,
        .card-enter,
        .kitchen-line--flash {
          animation: none !important;
        }
      }

      /* ---- Responsive ---- */
      @media (max-width: 720px) {
        .meta-grid {
          grid-template-columns: 1fr;
        }

        .actions {
          flex-direction: column;
        }

        .order-toolbar {
          flex-direction: column;
          align-items: stretch;
        }

        .order-toolbar .live-pill {
          align-self: flex-start;
          margin-left: 0;
        }

        .order-header-hero {
          flex-wrap: wrap;
        }

        .order-header-hero app-badge {
          margin-left: 0;
        }
      }

      /* ---- Toolbar buttons ---- */
      .tool-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.4rem;
        min-height: 40px;
        padding: 0 0.9rem;
        border-radius: var(--radius-md);
        font-size: var(--fs-sm);
        font-weight: var(--fw-medium);
        cursor: pointer;
        transition: opacity 0.15s ease;
      }

      .tool-btn:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }

      .tool-btn--print {
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-primary);
      }

      .tool-btn--whatsapp {
        border: 1px solid #25d366;
        background: #25d366;
        color: var(--dark-on-fill, #fff);
      }

      .tool-btn--whatsapp:hover {
        opacity: 0.9;
      }

      .payment-amount {
        display: none;
      }

      .hero-sub {
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
        min-width: 0;
      }

      .hero-badge-mobile {
        display: none;
      }

      /* ---- Pantalla vs impresión de ítems ---- */
      .items-print {
        display: none;
      }

      :host ::ng-deep .guest-item-cancelled .card-title {
        text-decoration: line-through;
        text-decoration-thickness: 1.5px;
      }

      /* ---- Móvil compacto (solo pantalla) ---- */
      @media (max-width: 640px) {
        .guest-order-page {
          padding: 0.5rem;
        }

        .guest-order-card {
          padding: 0.75rem;
        }

        .printable-order {
          gap: 0.6rem;
        }

        .order-header-hero {
          flex-wrap: nowrap;
          gap: 0.6rem;
          padding: 0.45rem 0.65rem;
          max-height: 76px;
        }

        .hero-badge {
          width: 34px;
          height: 34px;
        }

        .hero-text {
          flex: 1;
          gap: 0;
        }

        .hero-eyebrow {
          font-size: 9px;
        }

        .hero-title {
          font-size: var(--fs-sm);
          line-height: 1.15;
          overflow-wrap: anywhere;
        }

        .hero-sub {
          flex-wrap: wrap;
          row-gap: 0.1rem;
        }

        .hero-store {
          font-size: var(--fs-xs);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 40vw;
        }

        .hero-badge-desktop {
          display: none;
        }

        .order-header-hero .hero-badge-mobile {
          display: inline-flex;
          margin-left: 0;
        }

        .order-header-hero {
          max-height: 80px;
        }

        .success-banner {
          gap: 0.4rem;
          padding: 0.5rem 0.65rem;
          font-size: var(--fs-xs);
          line-height: 1.25;
        }

        .success-banner app-icon ::ng-deep svg {
          width: 14px;
          height: 14px;
        }

        .order-toolbar {
          flex-direction: row;
          align-items: center;
          flex-wrap: nowrap;
          gap: 0.4rem;
        }

        .order-toolbar .actions {
          flex: 1;
          min-width: 0;
          flex-direction: row;
          flex-wrap: nowrap;
          gap: 0.4rem;
        }

        .tool-btn {
          min-height: 40px;
        }

        .tool-btn--print {
          width: 40px;
          padding: 0;
          flex-shrink: 0;
        }

        .tool-btn-text {
          display: none;
        }

        .tool-btn--whatsapp {
          flex: 1;
          min-width: 0;
          padding: 0 0.6rem;
          font-size: var(--fs-xs);
          white-space: nowrap;
        }

        .order-toolbar .live-pill {
          align-self: center;
          margin-left: 0;
          padding: 0.3rem 0.5rem;
          gap: 0.3rem;
          font-size: 11px;
          white-space: nowrap;
        }

        .meta-grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 0.4rem 0.75rem;
          padding: 0.5rem 0.75rem;
        }

        .meta-cell {
          gap: 0.1rem;
        }

        .meta-label {
          font-size: 10px;
        }

        .meta-value {
          font-size: var(--fs-xs);
        }

        .meta-value.accent {
          font-size: var(--fs-sm);
        }

        .eta-banner {
          gap: 0.4rem;
          padding: 0.35rem 0.6rem;
          font-size: var(--fs-xs);
          line-height: 1.3;
          align-items: center;
        }

        .eta-note {
          font-size: 11px;
          line-height: 1.3;
        }

        .eta-banner app-icon ::ng-deep svg {
          width: 15px;
          height: 15px;
        }

        .eta-text {
          gap: 0;
        }

        .payment-block {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto;
          align-items: center;
          gap: 0.3rem 0.6rem;
          padding: 0.5rem 0.7rem;
        }

        .payment-head {
          display: contents;
        }

        .payment-method {
          grid-column: 1;
          grid-row: 1;
          min-width: 0;
          font-size: var(--fs-sm);
          overflow-wrap: anywhere;
        }

        .payment-amount {
          grid-column: 2;
          grid-row: 1;
          display: inline;
          font-size: var(--fs-sm);
          font-weight: var(--fw-semibold);
          color: var(--color-text-primary);
          white-space: nowrap;
        }

        .payment-head app-badge {
          grid-column: 1;
          grid-row: 2;
          justify-self: start;
        }

        .payment-receipt {
          grid-column: 1 / -1;
          grid-row: 3;
          gap: 0.3rem;
          padding-top: 0.4rem;
        }

        .payment-receipt--btn {
          grid-column: 2;
          grid-row: 2;
          padding-top: 0;
          border-top: 0;
        }

        .section-header {
          margin-bottom: 0.5rem;
        }

        .section-header h2 {
          font-size: var(--fs-base);
        }

        .totals-panel {
          padding: 0.75rem;
        }
      }

      /* ---- Print ---- */
      @media print {
        .items-screen {
          display: none !important;
        }
        .items-print {
          display: block !important;
        }
        .no-print {
          display: none !important;
        }
        .guest-order-page {
          padding: 0;
        }
        .guest-order-card {
          box-shadow: none;
          border: 0;
        }
      }

      .review-card {
        margin-top: 1rem;
        padding: 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg, 12px);
        background: var(--color-surface);
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        align-items: flex-start;
      }
      .review-title {
        margin: 0;
        font-size: 1rem;
        font-weight: 700;
        color: var(--color-text-primary);
      }
      .review-sub,
      .review-comment {
        margin: 0;
        font-size: 0.875rem;
        color: var(--color-text-secondary);
      }
      .review-stars {
        display: inline-flex;
        gap: 0.125rem;
      }
      .review-tag {
        font-size: 0.8125rem;
        font-weight: 600;
        color: var(--vx-primary-text, var(--color-primary));
      }
      .review-items {
        list-style: none;
        margin: 0;
        padding: 0;
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }
      .review-item {
        display: flex;
        align-items: center;
        gap: 0.75rem;
        flex-wrap: wrap;
      }
      .review-thumb {
        width: 40px;
        height: 40px;
        border-radius: var(--radius-md);
        object-fit: cover;
        flex-shrink: 0;
        background: var(--color-background);
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .review-item-name {
        flex: 1 1 8rem;
        min-width: 0;
        font-size: 0.875rem;
        color: var(--color-text-primary);
      }
      .review-done,
      .review-hint {
        font-size: 0.75rem;
        color: var(--color-text-muted);
        display: inline-flex;
        align-items: center;
        gap: 0.375rem;
      }
      @media print {
        .review-card {
          display: none;
        }
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GuestOrderSummaryComponent implements OnInit {
  protected readonly thumbDisplay = IMAGE_DISPLAY.thumb;
  private readonly route = inject(ActivatedRoute);
  private readonly checkoutService = inject(CheckoutService);
  private readonly accountService = inject(AccountService);
  private readonly tenantFacade = inject(TenantFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly voucherPrint = inject(GuestOrderPrintService);
  private readonly sanitizer = inject(DomSanitizer);
  /** Público: el template lee `connectionState()` / `prefersReducedMotion()`. */
  readonly sse = inject(GuestOrderSseService);
  private readonly orderReviews = inject(OrderReviewsService);

  readonly loading = signal(true);
  readonly error = signal(false);
  /**
   * Modo embebido (detalle de cuenta): la orden ya viene cargada por el
   * padre vía `summaryInput` — no hay token de ruta, fetch, SSE ni
   * comprobantes (endpoints guest con token). En guest standalone ambos
   * quedan en default y todo sigue igual.
   */
  readonly embedded = input(false);
  readonly summaryInput = input<GuestOrderSummary | null>(null);
  readonly physicalProgressAllowed = input(true);
  /** Embebido: id de la orden para las reseñas (endpoints JWT por orderId). */
  readonly orderId = input<number | null>(null);
  readonly purchaseConfirmed = input<boolean | null>(null);
  /**
   * En embebido el padre es dueño de los datos: tras subir un
   * comprobante se emite para que recargue la orden (en guest
   * standalone se actualiza in-place sin refetch).
   */
  readonly receiptUploaded = output<number>();
  readonly addiResolved = output<void>();
  private readonly fetchedSummary = signal<GuestOrderSummary | null>(null);
  readonly summary = computed(
    () => this.summaryInput() ?? this.fetchedSummary(),
  );
  /**
   * QUI-1486 — avance que ve el cliente. Mientras la página siga abierta no
   * retrocede, salvo cancelación o devolución.
   */
  readonly progress = shownOrderProgress(() => {
    const order = this.summary()?.order;
    if (!order) return null;
    return {
      order: order.order_number,
      next:
        order.progress ??
        orderProgressFromState(order.state, order.shipping_address != null),
    };
  });
  /** QUI-1406: the order waits for Addi's notice, or shows why it was not paid. */
  readonly paidWithAddi = computed(() =>
    (this.summary()?.order.payments ?? []).some((payment) => payment.method_type === 'addi'),
  );
  private readonly routePurchaseConfirmed = signal(false);
  /** Volvió de Wompi por redirección: la compra cuenta cuando el pago entra. */
  private readonly routeWompiReturn = signal(false);
  /** QUI-1543: Addi aprobó un pago que salió desde este navegador. */
  private readonly addiApproved = signal(false);
  readonly justPurchased = computed(() => {
    if (this.addiApproved()) return true;
    if (this.embedded()) return this.purchaseConfirmed() === true;
    return (
      this.purchaseConfirmed() ??
      (this.routePurchaseConfirmed() ||
        (this.routeWompiReturn() && this.isPaid(this.summary()?.order.payments)))
    );
  });

  // QUI-1543 — cierre: calificación y, al enviarla o cerrarla, WhatsApp.
  private readonly whatsappMessage = inject(WhatsappOrderMessageService);
  /** Embebido: lo que el mensaje necesita y el resumen de cuenta no trae. */
  readonly buyer = input<{ name?: string; bookings?: GuestOrderBooking[] } | null>(null);
  /** Chat de la tienda con el pedido escrito; '' si no hay que enviar al cliente. */
  readonly storeChatUrl = computed(() => {
    const data = this.summary();
    if (!data || !this.justPurchased() || !this.whatsappMessage.enabled()) return '';
    if (['cancelled', 'refunded'].includes(data.order.state)) return '';
    return this.buildStoreChatUrl(data);
  });
  private readonly reviewFailed = signal(false);
  private storeChatOpened = false;
  private storeChatTimer: ReturnType<typeof setTimeout> | null = null;

  // Paso 9 — visor de comprobante (patrón admin order-details).
  readonly receiptPreview = signal<GuestReceiptPreview | null>(null);
  readonly showReceiptModal = signal(false);
  readonly loadingReceiptId = signal<number | null>(null);
  // Paso 9 — subida tardía (un pago a la vez).
  readonly uploadingReceiptId = signal<number | null>(null);
  // Paso 9 — platos con pulso "actualizado" (product_name → visible).
  readonly kitchenFlash = signal<Readonly<Record<string, boolean>>>({});

  /**
   * Contrato de archivo idéntico al checkout (`payment-instructions-modal`):
   * JPEG/PNG/WebP/PDF, 5 MB. El backend re-valida (413/422); esto es UX
   * temprana con los mismos mensajes.
   */
  private readonly RECEIPT_ALLOWED_MIME = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];
  private readonly RECEIPT_MAX_SIZE = 5 * 1024 * 1024;

  private token = '';
  /** Token de ruta como signal: lo leen el effect y el template de reseñas. */
  readonly reviewToken = signal('');

  // Reseñas (experiencia de compra + productos)
  readonly reviewStatus = signal<OrderReviewStatus | null>(null);
  readonly reviewStars = [1, 2, 3, 4, 5];
  readonly reviewableItems = computed(() =>
    (this.reviewStatus()?.items ?? []).filter(
      (ri) => ri.reason !== 'no_customer' && ri.reason !== 'reviews_disabled',
    ),
  );
  readonly showExperienceModal = signal(false);
  readonly showProductModal = signal(false);
  readonly experienceSource = signal<OrderReviewSource>('order_detail');
  readonly productModalItem = signal<OrderReviewStatusItem | null>(null);
  private reviewLoadedKey: string | null = null;
  private reviewAutoOpenDone = false;
  private reviewAutoOpenTimer: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;

  // Signal de moneda: forzamos change detection en el card (data-currency)
  // para que el pipe impuro `| currency` no se quede pegado en el fallback `$`.
  readonly currencyCode = this.currencyService.currencyCode;

  constructor() {
    // Reseñas — carga del status una vez por token/orderId cuando hay summary.
    effect(() => {
      const summary = this.summary();
      if (!summary) return;
      const token = this.reviewToken();
      const orderId = this.orderId();
      const base = token ? `t:${token}` : orderId != null ? `o:${orderId}` : null;
      if (!base) return;
      const key = `${base}|${summary.order?.state ?? ''}`;
      untracked(() => {
        if (this.reviewLoadedKey === key) return;
        this.reviewLoadedKey = key;
        this.reloadReviewStatus();
      });
    });

    // Reseñas — auto-apertura 1 s después de la confirmación de compra.
    effect(() => {
      const status = this.reviewStatus();
      if (!this.justPurchased() || !status?.can_review_experience) return;
      untracked(() => {
        if (this.reviewAutoOpenDone) return;
        if (this.isReviewDismissed(status.order_id)) return;
        this.reviewAutoOpenDone = true;
        this.reviewAutoOpenTimer = setTimeout(() => {
          this.reviewAutoOpenTimer = null;
          this.openExperienceModal('order_confirmation');
        }, 1000);
      });
    });
    this.destroyRef.onDestroy(() => {
      if (this.reviewAutoOpenTimer) clearTimeout(this.reviewAutoOpenTimer);
      if (this.storeChatTimer) clearTimeout(this.storeChatTimer);
    });

    // QUI-1543 — sin calificación pendiente (ya calificó, la cerró antes, no
    // aplica o no cargó) el cliente pasa igual al WhatsApp de la tienda.
    effect(() => {
      if (!this.storeChatUrl()) return;
      const status = this.reviewStatus();
      const failed = this.reviewFailed();
      untracked(() => {
        const nothingToReview =
          !!status &&
          (!status.can_review_experience || this.isReviewDismissed(status.order_id));
        if (failed || nothingToReview) {
          this.goToStoreChat();
        } else if (!status && !this.storeChatTimer) {
          this.storeChatTimer = setTimeout(() => {
            if (!this.reviewStatus()) this.goToStoreChat();
          }, 8000);
        }
      });
    });

    // Paso 9 — fusión SSE→summary. El effect solo depende de los signals
    // vivos del servicio; `summary` se lee/escribe vía `untracked` para no
    // crear un loop (escribir summary no re-dispara el effect).
    effect(() => {
      // Embebido: el padre trae la orden ya actualizada — nada que fusionar.
      if (this.embedded()) return;
      // Deps deliberadas: cualquier evento vivo re-ejecuta la fusión.
      this.sse.orderState();
      this.sse.progress();
      this.sse.deliveryType();
      this.sse.kitchenByProduct();
      this.sse.paymentsLive();
      this.sse.eta();
      untracked(() => this.fuseLiveState());
    });
  }

  ngOnInit(): void {
    this.currencyService.loadCurrency();
    this.routePurchaseConfirmed.set(
      this.route.snapshot.queryParamMap.get('success') === 'true',
    );
    this.routeWompiReturn.set(
      this.route.snapshot.queryParamMap.get('wompi_callback') === 'true',
    );

    // Embebido: sin token de ruta ni fetch — el padre alimenta `summaryInput`.
    if (this.embedded()) {
      this.loading.set(false);
      return;
    }

    const token = this.route.snapshot.paramMap.get('token') || '';
    if (!token) {
      this.error.set(true);
      this.loading.set(false);
      return;
    }
    this.token = token;
    this.reviewToken.set(token);

    // Sin token válido no hay suscripción (el servicio también lo exige).
    const storeId =
      this.tenantFacade.getCurrentDomainConfig()?.store_id ?? null;
    this.sse.connect(token, storeId, () => this.refreshLiveState());
    this.destroyRef.onDestroy(() => {
      this.sse.disconnect();
      this.clearFlashTimer();
    });

    this.checkoutService
      .getGuestOrderSummary(token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.fetchedSummary.set(response.data);
          // El snapshot SSE pudo llegar ANTES que el REST: la fusión del
          // effect ya se saltó ese caso (summary null), así que se re-aplica
          // explícitamente sobre el summary recién llegado.
          this.fuseLiveState();
          this.loading.set(false);
        },
        error: () => {
          // R8-F3 — sin summary (token 404) el stream nunca rendirá: se
          // cierra para no quemar reconexiones contra un token inválido.
          this.sse.disconnect();
          this.error.set(true);
          this.loading.set(false);
        },
      });
  }

  /** Consulta de respaldo mientras no hay conexión en vivo. */
  private refreshLiveState(): void {
    this.checkoutService
      .getGuestOrderSummary(this.token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) =>
          this.sse.applyOrder(data?.order as unknown as Record<string, unknown>),
        // Sin red: la siguiente revisión lo intenta de nuevo.
        error: () => undefined,
      });
  }

  /** La preparación ya empezó aunque el pago siga pendiente. */
  preparationStarted(): boolean {
    const progress = this.progress();
    return progress != null && orderStageRank(progress.stage) > 0;
  }

  // ==========================================================================
  // RESEÑAS
  // ==========================================================================

  reloadReviewStatus(): void {
    const token = this.reviewToken();
    const orderId = this.orderId();
    const status$ = token
      ? this.orderReviews.getStatusByToken(token)
      : orderId != null
        ? this.orderReviews.getStatusByOrder(orderId)
        : null;
    if (!status$) return;
    status$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (status) => this.reviewStatus.set(status),
      // Las reseñas son un extra: si falla el status, la tarjeta no se muestra.
      error: () => {
        this.reviewStatus.set(null);
        this.reviewFailed.set(true);
      },
    });
  }

  quickTagLabel(tag: OrderReview['quick_tag']): string {
    return tag ? ORDER_REVIEW_QUICK_TAG_LABELS[tag] : '';
  }

  openExperienceModal(source: OrderReviewSource): void {
    this.experienceSource.set(source);
    this.showExperienceModal.set(true);
  }

  openProductModal(item: OrderReviewStatusItem): void {
    this.productModalItem.set(item);
    this.showProductModal.set(true);
  }

  onExperienceSubmitted(review: OrderReview): void {
    const current = this.reviewStatus();
    if (current) {
      this.reviewStatus.set({
        ...current,
        order_review: review,
        can_review_experience: false,
      });
    }
    this.reloadReviewStatus();
    this.goToStoreChat();
  }

  onExperienceDismissed(): void {
    const id = this.reviewStatus()?.order_id;
    if (id != null) {
      try {
        localStorage.setItem(`vx_order_review_dismissed_${id}`, '1');
      } catch {
        /* almacenamiento no disponible: se ignora */
      }
    }
    this.goToStoreChat();
  }

  // ==========================================================================
  // CIERRE EN WHATSAPP (QUI-1543)
  // ==========================================================================

  /** Token del invitado o id de la orden de cuenta. */
  private orderKey(): string {
    return this.reviewToken() || String(this.orderId() ?? '');
  }

  onAddiApproved(): void {
    if (startedAddiHere(this.orderKey())) this.addiApproved.set(true);
  }

  /** Pasa al chat de la tienda una sola vez por pedido, en la misma pestaña. */
  private goToStoreChat(): void {
    const url = this.storeChatUrl();
    if (!url || this.storeChatOpened || wasSentToWhatsapp(this.orderKey())) return;
    this.rememberStoreChat();
    this.whatsappMessage.open(url);
  }

  rememberStoreChat(): void {
    this.storeChatOpened = true;
    markSentToWhatsapp(this.orderKey());
  }

  private isPaid(payments?: GuestOrderPayment[] | null): boolean {
    return (payments ?? []).some((p) =>
      ['succeeded', 'captured', 'paid'].includes(p.state),
    );
  }

  private buildStoreChatUrl(data: GuestOrderSummary): string {
    const { order, customer } = data;
    const addr = order.shipping_address;
    const pickup = order.delivery_type === 'pickup';
    const address = addr
      ? [this.addressStreet(addr), this.addressCity(addr)].filter(Boolean).join(', ')
      : '';
    const items = (order.items ?? []).filter((i) => !i.cancelled_at);
    const bookings = (this.buyer()?.bookings ?? order.bookings ?? []).filter(
      (b) => !this.isBookingCancelled(b),
    );
    return this.whatsappMessage.chatUrl(
      {
        order_number: String(order.order_number),
        total: order.grand_total,
        discount_amount: this.grossDiscount(order),
        shipping_cost: order.shipping_cost,
        items: items.map((i) => ({
          name: i.product_name,
          variant_sku: i.variant_sku ?? null,
          variant_attributes: i.variant_attributes,
          addons: i.addons,
          quantity: i.quantity,
          total_price: i.line_total_gross ?? i.total_price,
        })),
      },
      {
        customerName:
          this.buyer()?.name ||
          [customer?.first_name, customer?.last_name].filter(Boolean).join(' '),
        contactPhone: addr?.phone_number || customer?.phone || undefined,
        deliveryLines: [
          pickup && this.showsPhysicalProgress() ? '*Entrega:* Recoger en tienda' : '',
          !pickup && address ? '*Entrega:* Domicilio' : '',
          !pickup && address ? `*Dirección:* ${address}` : '',
          ...bookings.map(
            (b) => `*Reserva:* ${[b.product_name, this.bookingSchedule(b)].filter(Boolean).join(' · ')}`,
          ),
        ],
        payment: this.paymentText(order),
        // Rescate sin tarifa; con el pago por acordar el envío sí tiene valor.
        pendingShipping: order.channel === 'whatsapp' && order.delivery_type === 'other',
      },
    );
  }

  /**
   * Descuento CON impuesto, el que vio el cliente. `discount_amount` va sin
   * impuesto y no cuadra con productos y total, que sí lo llevan.
   */
  private grossDiscount(order: GuestOrderData): number {
    if (!(Number(order.discount_amount) > 0)) return 0;
    const beforeDiscount =
      sumGrossSubtotal(order.items) + Number(order.shipping_cost ?? 0);
    return Math.max(
      0,
      Math.round((beforeDiscount - Number(order.grand_total)) * 100) / 100,
    );
  }

  /** «Transferencia (comprobante enviado)», «Wompi (pagado)»… */
  private paymentText(order: GuestOrderData): string {
    const active = (order.payments ?? []).filter(
      (p) => !['failed', 'cancelled', 'refunded'].includes(p.state),
    );
    if (!active.length) {
      return Number(order.grand_total) > 0 ? 'por acordar con la tienda' : 'sin cobro';
    }
    return active
      .map((p) => {
        const paid =
          this.isPaid([p]) || (p.method_type === 'addi' && this.addiApproved());
        const state = paid ? 'pagado' : p.has_receipt ? 'comprobante enviado' : 'pendiente';
        return `${p.method || 'Pago'} (${state})`;
      })
      .join(', ');
  }

  private isReviewDismissed(orderId: number): boolean {
    try {
      return localStorage.getItem(`vx_order_review_dismissed_${orderId}`) !== null;
    } catch {
      return false;
    }
  }

  print(): void {
    const summary = this.summary();
    if (!summary) return;
    // CP-853-fix (paso 4): el voucher respeta los mismos opt-outs que la
    // vista (etaVisible / trackingShown).
    const orders =
      this.tenantFacade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.orders;
    this.voucherPrint.printVoucher(summary, {
      hidePrepEta:
        !this.physicalProgressAllowed() ||
        !this.showsPhysicalProgress() ||
        orders?.hide_prep_eta === true,
      // QUI-1062: un pedido de solo servicios o reservas nunca imprime la
      // barra de seguimiento.
      hideTracking:
        !this.showsPhysicalProgress() ||
        orders?.hide_tracking_progress === true,
    });
  }

  whatsappEnabled(): boolean {
    const config = this.tenantFacade.getCurrentDomainConfig();
    return !!config?.customConfig?.ecommerce?.checkout?.whatsapp_checkout;
  }

  sendToWhatsApp(data: GuestOrderSummary): void {
    const config = this.tenantFacade.getCurrentDomainConfig();
    const phone = (
      config?.customConfig?.ecommerce?.checkout?.whatsapp_number || ''
    ).replace(/\D/g, '');
    if (!phone) {
      this.toast.warning('La tienda no tiene un WhatsApp configurado');
      return;
    }

    const storeName =
      config?.store_name || data.store?.name || 'la tienda';
    // CP-tienda-checkout-whatsapp (anotación 7): mensaje de CONSULTA con los
    // datos de la orden para que la tienda la identifique sin repreguntar.
    const itemLines = (data.order.items ?? [])
      .map(
        (i) =>
          `  - ${i.product_name}${i.variant_sku ? ' (' + i.variant_sku + ')' : ''} x${i.quantity}` +
          (i.addons ?? []).map((addon) => `\n    + ${addon}`).join(''),
      )
      .join('\n');
    const message = encodeURIComponent(
      buildOrderInquiryMessage({
        storeName,
        orderNumber: data.order.order_number,
        stateLabel: this.getStateLabel(data.order.state),
        itemLines,
        totalLabel: this.currencyService.format(
          Number(data.order.grand_total || 0),
        ),
      }),
    );
    window.open(`https://wa.me/${phone}?text=${message}`, '_blank');
  }

  // ==========================================================================
  // STATE HELPERS — order_state_enum (9 estados)
  // ==========================================================================

  getStateLabel(state: string): string {
    const labels: Record<string, string> = {
      draft: 'En proceso', // cuenta abierta de mesa o estación de servicio
      created: 'Creada',
      pending_payment: 'Pendiente de pago',
      processing: 'En proceso',
      shipped: 'Enviada',
      pending_delivery: 'Pendiente de entrega',
      delivered: 'Entregada',
      finished: 'Finalizada',
      cancelled: 'Cancelada',
      refunded: 'Reembolsada',
    };
    return labels[state] || state;
  }

  getStateVariant(state: string): BadgeVariant {
    const variants: Record<string, BadgeVariant> = {
      delivered: 'success',
      finished: 'success',
      processing: 'primary',
      shipped: 'primary',
      pending_delivery: 'primary',
      pending_payment: 'warning',
      created: 'warning',
      draft: 'warning',
      cancelled: 'error',
      refunded: 'info',
    };
    return variants[state] || 'neutral';
  }

  getStateIcon(state: string): IconName {
    const icons: Record<string, IconName> = {
      draft: 'clock',
      created: 'clock',
      pending_payment: 'clock',
      processing: 'loader-2',
      shipped: 'truck',
      pending_delivery: 'truck',
      delivered: 'check-circle',
      finished: 'check-circle',
      cancelled: 'circle-x',
      refunded: 'coins',
    };
    return icons[state] || 'clock';
  }

  // ==========================================================================
  // PAGO — mapa completo de 8 estados + multipago peor-primero (paso 8)
  // ==========================================================================

  getPaymentStateLabel(state: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      authorized: 'Autorizado',
      succeeded: 'Pagado',
      captured: 'Pagado',
      paid: 'Pagado',
      failed: 'Fallido',
      partially_refunded: 'Reembolso parcial',
      refunded: 'Reembolsado',
      cancelled: 'Cancelado',
      // Alias legacy: el enum anterior usaba `partial`.
      partial: 'Parcial',
    };
    return labels[state] || state;
  }

  getPaymentStateVariant(state: string): BadgeVariant {
    const variants: Record<string, BadgeVariant> = {
      succeeded: 'success',
      captured: 'success',
      paid: 'success',
      pending: 'warning',
      authorized: 'primary',
      partially_refunded: 'info',
      refunded: 'info',
      partial: 'info',
      failed: 'error',
      cancelled: 'neutral',
    };
    return variants[state] || 'neutral';
  }

  /**
   * Severidad peor-primero para multipago. `captured`/`paid`/`partial` no
   * están en la lista del plan: se rankean junto a `succeeded` (pagado) y
   * `partially_refunded` respectivamente para que ningún estado quede sin
   * ranking y el badge agregado nunca elija al azar.
   */
  private paymentSeverity(state: string): number {
    const order = [
      'failed',
      'pending',
      'authorized',
      'partially_refunded',
      'cancelled',
      'refunded',
      'succeeded',
    ];
    const legacyAlias: Record<string, string> = {
      captured: 'succeeded',
      paid: 'succeeded',
      partial: 'partially_refunded',
    };
    const idx = order.indexOf(legacyAlias[state] ?? state);
    return idx === -1 ? order.length : idx;
  }

  /** Pagos ordenados peor-primero (copia; no muta el summary). */
  paymentsWorstFirst(
    payments?: GuestOrderPayment[] | null,
  ): GuestOrderPayment[] {
    return [...(payments ?? [])].sort(
      (a, b) => this.paymentSeverity(a.state) - this.paymentSeverity(b.state),
    );
  }

  /** Estado agregado del pago: el peor de todos (o null sin pagos). */
  worstPaymentState(payments?: GuestOrderPayment[] | null): string | null {
    const sorted = this.paymentsWorstFirst(payments);
    return sorted.length ? sorted[0].state : null;
  }

  /** True si el pago sigue pendiente (dispara la nota del ETA). */
  isPaymentPending(order: GuestOrderData): boolean {
    const worst = this.worstPaymentState(order.payments);
    if (worst) return worst === 'pending';
    // Sin filas de pago (p.ej. canal WhatsApp): el estado de la orden manda.
    return order.state === 'pending_payment';
  }

  // ==========================================================================
  // ETA — persistido o prep_minutes_max, tras hide_prep_eta (paso 8)
  // ==========================================================================

  /**
   * Opt-out `ecommerce.orders.hide_prep_eta` (paso 7): ausente ⇒ visible,
   * se lee con `!== true`. Además exige al menos una fuente de ETA.
   */
  /**
   * Calle de la dirección fluida: línea1 + línea2 unidas por coma.
   * Vacío si no hay ninguna (el template omite el separador).
   */
  addressStreet(addr: GuestOrderAddress): string {
    return [addr.address_line1, addr.address_line2]
      .filter((p) => !!p)
      .join(', ');
  }

  /**
   * Ciudad de la tarjeta de dirección: ciudad + dpto unidos por coma.
   */
  addressCity(addr: GuestOrderAddress): string {
    return [addr.city, addr.state_province]
      .filter((p) => !!p)
      .join(', ');
  }

  /** La tarjeta solo se pinta si hay al menos un dato de dirección. */
  hasAddressContent(addr: GuestOrderAddress): boolean {
    return !!(
      addr.address_line1 ||
      addr.address_line2 ||
      addr.city ||
      addr.state_province ||
      addr.country_code ||
      addr.postal_code ||
      addr.phone_number
    );
  }

  /** Nombre del país en español; si no es ISO-2 o falla, el valor original. */
  countryName(code?: string | null): string {
    const raw = (code ?? '').trim();
    if (!/^[A-Za-z]{2}$/.test(raw)) return raw;
    try {
      return (
        new Intl.DisplayNames(['es'], { type: 'region' }).of(
          raw.toUpperCase(),
        ) || raw
      );
    } catch {
      return raw;
    }
  }

  // ==========================================================================
  // ÍTEMS — adaptación a app-item-list (tarjetas compartidas)
  // ==========================================================================

  /** View-model de las líneas para `app-item-list` (no muta el summary). */
  readonly itemRows = computed(() =>
    (this.summary()?.order.items ?? []).map((item) => {
      const cancelled = this.isItemCancelled(item);
      const parts: string[] = [];
      if (item.variant_sku) parts.push(`SKU: ${item.variant_sku}`);
      const variant = this.variantText(item);
      if (variant) parts.push(variant);
      for (const addon of item.addons ?? []) parts.push(`+ ${addon}`);
      if (cancelled && this.hasVisibleCancellationReason(item)) {
        parts.push(String(item.cancellation_reason).trim());
      }
      const ks = this.kitchenStateFor(item);
      if (ks) parts.push(this.kitchenPrepLine(ks));
      return {
        ...item,
        _image: item.variant_image_url || item.image_url || null,
        _subtitle: parts.join(' · '),
        _cancelled: cancelled,
        _unit_price: this.unitPriceOf(item),
        _line_total: this.lineTotalOf(item),
        _badge: cancelled ? 'cancelled' : null,
      };
    }),
  );

  /** Variante legible ("Color: Rojo · Talla: M"); nunca JSON ni objeto. */
  variantText(item: { variant_attributes?: unknown }): string {
    return parseVariantAttributes(item.variant_attributes)
      .map((a) => {
        const name = a.name ? a.name.charAt(0).toUpperCase() + a.name.slice(1) : '';
        return name ? `${name}: ${a.value}` : a.value;
      })
      .join(' · ');
  }

  noteText(item: { notes?: string | null }): string {
    return bookingNoteText(item.notes) ?? '';
  }

  readonly itemRowClass = (item: { _cancelled?: boolean }): string =>
    item._cancelled ? 'guest-item-cancelled' : '';

  /**
   * E2: la línea cancelada oculta precio y total (un número tachado sigue
   * siendo un número que el ojo suma); el nombre va tachado vía CSS.
   */
  readonly itemCardConfig: ItemListCardConfig = {
    titleKey: 'product_name',
    subtitleKey: '_subtitle',
    subtitleTransform: (item) => item._subtitle,
    noteTransform: (item) => this.noteText(item),
    avatarKey: '_image',
    avatarShape: 'square',
    avatarFallbackIcon: 'package',
    badgeKey: '_badge',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: () => 'Cancelado',
    detailKeys: [
      {
        key: 'quantity',
        label: 'Cantidad',
        transform: (v, item) => (item?._cancelled ? '—' : String(v)),
      },
      {
        key: '_unit_price',
        label: 'Precio unit.',
        transform: (v, item) =>
          item?._cancelled
            ? '—'
            : this.currencyService.format(Number(v) || 0),
      },
    ],
    footerKey: '_line_total',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (v, item) =>
      item?._cancelled ? '' : this.currencyService.format(Number(v) || 0),
  };

  etaVisible(): boolean {
    if (!this.physicalProgressAllowed()) return false;
    if (!this.showsPhysicalProgress()) return false;
    const config = this.tenantFacade.getCurrentDomainConfig();
    if (config?.customConfig?.ecommerce?.orders?.hide_prep_eta === true) {
      return false;
    }
    const order = this.summary()?.order;
    if (!order) return false;
    return order.estimated_ready_at != null || this.etaMinutes(order) != null;
  }

  /**
   * QUI-1062 — un pedido de solo servicios o reservas no se prepara ni se
   * entrega: no debe mostrar barra de seguimiento ni tiempo estimado.
   *
   * Reglas: cuentan solo las líneas vivas (no canceladas); un ítem sin
   * `product_type` se trata como físico (compatibilidad con pedidos
   * heredados) y un pedido sin desglose de ítems no se puede afirmar que sea
   * de solo servicios, así que conserva la barra.
   */
  private showsPhysicalProgress(): boolean {
    const items = this.summary()?.order?.items;
    if (!items?.length) return true;
    return items.some(
      (item) => item.cancelled_at == null && item.product_type !== 'service',
    );
  }

  /**
   * Paso 10 — opt-out `ecommerce.orders.hide_tracking_progress` (paso 7):
   * ausente ⇒ la barra se muestra, se lee con `!== true`.
   */
  trackingShown(): boolean {
    if (!this.physicalProgressAllowed()) return false;
    if (!this.showsPhysicalProgress()) return false;
    const config = this.tenantFacade.getCurrentDomainConfig();
    if (
      config?.customConfig?.ecommerce?.orders?.hide_tracking_progress === true
    ) {
      return false;
    }
    return this.summary() != null;
  }

  /**
   * CP-853-fix (paso 4): público porque el template lo usa en `baseMinutes`.
   * MAX de preparación por ítem, ya resuelto por el backend (variante, luego
   * producto, luego `operations.default_preparation_time_minutes`); null si
   * la tienda no configuró ninguna fuente.
   */
  etaMinutes(order: GuestOrderData): number | null {
    const m = order.prep_minutes_max;
    return typeof m === 'number' && Number.isFinite(m) ? m : null;
  }

  /** "Tiempo estimado: ~X min" + hora persistida si existe. */
  etaLabel(order: GuestOrderData): string {
    const parts: string[] = [];
    const minutes = this.etaMinutes(order);
    if (minutes != null) parts.push(`~${minutes} min`);
    const readyAt = this.formatReadyTime(order.estimated_ready_at);
    if (readyAt) parts.push(`listo aprox. ${readyAt}`);
    return `Tiempo estimado: ${parts.join(' · ') || '—'}`;
  }

  /**
   * `estimated_ready_at` es un instante: se muestra en la hora local del
   * lector (quien consulta su pedido), igual que el voucher impreso.
   */
  private formatReadyTime(iso?: string | null): string {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleTimeString('es-CO', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  // ==========================================================================
  // COCINA — port del admin order-details (kitchenStateFor/Label/Badge) (paso 8)
  // ==========================================================================

  /**
   * El backend ya resolvió la regla in-flight (`kitchenStatusFor`, paso 3),
   * así que aquí solo se desempaqueta: null/ausente = plato no disparado,
   * sin badge. Sin deep-link al KDS: el guest no ve nada interno.
   */
  kitchenStateFor(item: GuestOrderItem): string | null {
    if (this.summary()?.order.progress?.kitchen === false) return null;
    return item.kitchen_status ?? null;
  }

  /** Labels ES, idénticos al admin (QUI-761: + vencido). */
  kitchenStateLabel(status: string): string {
    switch (status) {
      case 'pending':
        return 'Pendiente';
      case 'in_preparation':
        return 'En preparación';
      case 'ready':
      // Entregado en cocina = salió de cocina, no que llegó al cliente.
      case 'delivered':
        return 'Listo';
      case 'cancelled':
        return 'Cancelado';
      case 'expired':
        return 'Vencido';
      default:
        return status;
    }
  }

  /**
   * Release-853 regresión (paso 3): el badge del ítem anteponía siempre
   * "Preparación: " a `kitchenStateLabel`, y para `in_preparation` eso
   * quedaba "Preparación: En preparación" — el label ya dice lo mismo que
   * el prefijo. Se omite el prefijo solo en ese caso; el resto de estados
   * (Pendiente/Listo/Entregado/Cancelado) sí lo necesita para dar contexto
   * de que es el estado de cocina del plato. El voucher impreso
   * (`guest-order-print.service.ts`) replica esta misma regla.
   */
  kitchenPrepLine(status: string): string {
    const label = this.kitchenStateLabel(status);
    return status === 'in_preparation' ? label : `Preparación: ${label}`;
  }

  /**
   * Paleta KDS del admin mapeada a variantes de `app-badge`:
   * pending→neutral, in_preparation→warning, ready→success,
   * delivered→info, cancelled→error, expired→neutral.
   */
  kitchenBadgeVariant(status: string): BadgeVariant {
    switch (status) {
      case 'pending':
        return 'neutral';
      case 'in_preparation':
        return 'warning';
      case 'ready':
        return 'success';
      case 'delivered':
        return 'info';
      case 'cancelled':
        return 'error';
      case 'expired':
        return 'neutral';
      default:
        return 'neutral';
    }
  }

  /** Precio unitario con impuesto incluido (fallback al neto legado). */
  unitPriceOf(item: GuestOrderItem): number {
    return Number(item.unit_price_gross ?? item.unit_price) || 0;
  }

  /** Total de línea con impuesto incluido (fallback al neto legado). */
  lineTotalOf(item: GuestOrderItem): number {
    return Number(item.line_total_gross ?? item.total_price) || 0;
  }

  /** Subtotal con impuesto: suma de líneas brutas no canceladas. */
  readonly grossSubtotal = computed(() =>
    sumGrossSubtotal(this.summary()?.order.items),
  );

  // === E2 — helpers de cancelación de línea =================================

  bookingSchedule(booking: GuestOrderBooking): string {
    return formatBookingSchedule(booking.date, booking.start_time, booking.end_time);
  }

  /** A cancelled or no-show booking is no longer an appointment: shown struck through as "Cancelada". */
  isBookingCancelled(booking: GuestOrderBooking): boolean {
    return booking.status === 'cancelled' || booking.status === 'no_show';
  }

  /**
   * True si el item fue cancelado (soft cancel vía D2). El backend persiste
   * `cancelled_at` en order_items; el cliente ve el item en su posición
   * original, tachado, con distintivo 'Cancelado'.
   */
  isItemCancelled(item: GuestOrderItem): boolean {
    return !!item.cancelled_at;
  }

  /**
   * El motivo se muestra al cliente SOLO si aporta. Filtra:
   *  - Vacío / null / solo espacios.
   *  - Marcador interno `legacy:` que dejó la ruta vieja de compatibilidad
   *    (no aporta al cliente, le confunde más).
   *  - Marcadores internos equivalentes que un operador con prisa haya podido
   *    dejar y que NO comunican al cliente por qué se canceló.
   */
  hasVisibleCancellationReason(item: GuestOrderItem): boolean {
    const reason = (item.cancellation_reason ?? '').trim();
    if (!reason) return false;
    if (reason.startsWith('legacy:')) return false;
    return true;
  }

  // ==========================================================================
  // PASO 9 — SSE en vivo: fusión de signals + pill + flash de cocina
  // ==========================================================================

  /** La pill solo existe mientras el stream está activo o reintentando. */
  sseLiveVisible(): boolean {
    const state = this.sse.connectionState();
    return (
      state === 'open' ||
      state === 'connecting' ||
      state === 'reconnecting' ||
      state === 'error'
    );
  }

  sseLiveLabel(): string {
    switch (this.sse.connectionState()) {
      case 'open':
        return 'En vivo';
      case 'connecting':
        return 'Conectando…';
      case 'reconnecting':
      case 'error':
        return 'Reconectando…';
      default:
        return '';
    }
  }

  isKitchenFlashing(productName: string): boolean {
    if (this.sse.prefersReducedMotion()) return false;
    return this.kitchenFlash()[productName] === true;
  }

  /**
   * Funde los signals vivos del SSE en una COPIA del summary (nunca muta en
   * sitio: zoneless reacciona al `set`). Sin summary aún (REST pendiente) no
   * hay nada que fusionar — el `ngOnInit` re-aplica al llegar el REST.
   *
   * Solo toca estado vivo: `order.state`, `delivery_type`, ETA, cocina por
   * plato y pagos. Totales/cliente/tienda/factura son inmutables del REST.
   */
  private fuseLiveState(): void {
    const current = untracked(() => this.summary());
    if (!current) return;

    const liveState = this.sse.orderState();
    const liveProgress = this.sse.progress();
    const liveDelivery = this.sse.deliveryType();
    const liveKitchen = this.sse.kitchenByProduct();
    const livePayments = this.sse.paymentsLive();
    const liveEta = this.sse.eta();

    const order: GuestOrderData = {
      ...current.order,
      items: current.order.items.map((item) => {
        // CP-853-fix (paso 5): cocina por línea de orden — product_name
        // solo cuando el id falta.
        const live = liveKitchen[item.order_item_id ?? item.product_name];
        if (live == null || live === item.kitchen_status) return item;
        return { ...item, kitchen_status: live };
      }),
      payments: (current.order.payments ?? []).map((p) => {
        const live = livePayments.find((l) => l.payment_id === p.payment_id);
        if (!live) return p;
        // CP-853-fix (paso 5): el live solo ENCIENDE has_receipt — un false
        // rancio del snapshot/evento nunca apaga una subida confirmada.
        const hasReceipt = live.has_receipt === true ? true : p.has_receipt;
        if (live.state === p.state && hasReceipt === p.has_receipt) {
          return p;
        }
        return { ...p, state: live.state, has_receipt: hasReceipt };
      }),
    };
    if (liveState) order.state = liveState;
    if (liveProgress) order.progress = liveProgress;
    if (liveDelivery) order.delivery_type = liveDelivery;
    if (liveEta) {
      order.estimated_ready_at = liveEta.estimated_ready_at;
      order.estimated_delivered_at = liveEta.estimated_delivered_at;
      order.prep_minutes_max = liveEta.prep_minutes_max;
    }

    // Pulso "actualizado" en los platos cuyo estado SÍ cambió (no en el
    // primer snapshot: ahí REST y SSE coinciden y no hay nada que anunciar).
    const changed = order.items
      .filter((item, i) => {
        const prev = current.order.items[i];
        return (
          prev &&
          prev.product_name === item.product_name &&
          prev.kitchen_status !== item.kitchen_status
        );
      })
      .map((item) => item.product_name);
    if (changed.length > 0) {
      this.markKitchenFlash(changed);
    }

    this.fetchedSummary.set({ ...current, order });
  }

  private markKitchenFlash(productNames: string[]): void {
    if (this.sse.prefersReducedMotion()) return;
    const next: Record<string, boolean> = { ...this.kitchenFlash() };
    for (const name of productNames) next[name] = true;
    this.kitchenFlash.set(next);
    this.clearFlashTimer();
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      this.kitchenFlash.set({});
    }, 2500);
  }

  private clearFlashTimer(): void {
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
  }

  // ==========================================================================
  // PASO 9 — Comprobante: visor (URL firmada) + carga tardía
  // ==========================================================================

  /**
   * Abre el visor con URL firmada fresca (TTL 5 min — se pide en cada
   * apertura, igual que el admin). `kind` por content-type del HEAD.
   */
  async viewReceipt(payment: GuestOrderPayment): Promise<void> {
    const paymentId = payment.payment_id;
    if (paymentId == null) return;
    if (!this.embedded() && !this.token) return;

    this.loadingReceiptId.set(paymentId);
    try {
      const res = await firstValueFrom(
        this.embedded()
          ? this.accountService.getPaymentReceiptUrl(paymentId)
          : this.checkoutService.getGuestPaymentReceiptUrl(
              this.token,
              paymentId,
            ),
      );
      this.receiptPreview.set({
        url: res.data.url,
        safeUrl: this.sanitizer.bypassSecurityTrustResourceUrl(res.data.url),
        kind: this.receiptPreviewKind(res.data.content_type, res.data.url),
      });
      this.showReceiptModal.set(true);
    } catch {
      this.toast.error(
        'No se pudo abrir el comprobante. Inténtalo de nuevo.',
        'Error',
      );
    } finally {
      this.loadingReceiptId.set(null);
    }
  }

  closeReceiptModal(): void {
    this.showReceiptModal.set(false);
    this.receiptPreview.set(null);
  }

  private receiptPreviewKind(
    contentType: string | null,
    url: string,
  ): 'image' | 'pdf' {
    const ct = (contentType ?? '').toLowerCase();
    if (ct.startsWith('image/')) return 'image';
    if (ct.includes('pdf')) return 'pdf';
    // Fallback por extensión (misma regla del admin).
    const source = url.split('?')[0].toLowerCase();
    if (/\.(jpe?g|png|webp)$/.test(source)) return 'image';
    return 'pdf';
  }

  /**
   * R8-F1 — espejo frontend del gate de `uploadGuestPaymentReceipt`: el
   * dropzone solo existe cuando NI la orden NI el pago están en estado
   * terminal. El backend re-valida (la fuente de verdad es el 400); esto
   * evita mostrar una subida que siempre fallaría.
   */
  receiptUploadAllowed(
    orderState: string,
    payment: GuestOrderPayment,
  ): boolean {
    // Misma regla en guest y embebido (la cuenta tiene sus endpoints).
    const terminalOrder = ['cancelled', 'refunded', 'finished', 'delivered'];
    const terminalPayment = ['succeeded', 'captured', 'refunded', 'cancelled'];
    if (terminalOrder.includes(orderState)) return false;
    if (terminalPayment.includes(payment.state)) return false;
    // Account payloads always provide canonical type; preserve legacy standalone
    // payloads without that additive field, but never infer type from display_name.
    if (this.embedded() || payment.method_type != null) {
      return payment.method_type === 'bank_transfer';
    }
    return true;
  }

  /**
   * Carga tardía desde el dropzone inline. Valida el mismo contrato del
   * checkout (MIME/5MB, mismos mensajes) antes de subir; al éxito refresca
   * `has_receipt` en el summary sin refetch y el botón "Ver comprobante"
   * reemplaza al dropzone.
   */
  async onReceiptFile(
    payment: GuestOrderPayment,
    file: File,
  ): Promise<void> {
    const paymentId = payment.payment_id;
    if (paymentId == null) return;
    if (!this.embedded() && !this.token) return;
    const order = this.summary()?.order;
    const currentPayment = order?.payments?.find(p => p.payment_id === paymentId);
    if (!order || !currentPayment || !this.receiptUploadAllowed(order.state, currentPayment) || this.uploadingReceiptId() !== null) return;

    if (file.size > this.RECEIPT_MAX_SIZE) {
      this.toast.error('El archivo supera los 5 MB permitidos.', 'Error');
      return;
    }
    if (!this.RECEIPT_ALLOWED_MIME.includes(file.type)) {
      this.toast.error(
        'Formato no admitido. Usa JPG, PNG, WebP o PDF.',
        'Error',
      );
      return;
    }

    this.uploadingReceiptId.set(paymentId);
    try {
      const res = await firstValueFrom(
        this.embedded()
          ? this.accountService.uploadPaymentReceipt(paymentId, file)
          : this.checkoutService.uploadGuestPaymentReceipt(
              this.token,
              paymentId,
              file,
            ),
      );
      if (this.embedded()) {
        this.receiptUploaded.emit(paymentId);
      } else {
        this.refreshPaymentReceipt(
          paymentId,
          res.data.has_receipt,
          res.data.receipt_content_type,
        );
        // CP-853-fix (paso 5): la subida confirmada gana sobre el SSE — se
        // refleja también en el estado vivo para que la fusión no la revierta.
        this.sse.markReceiptUploaded(paymentId, res.data.has_receipt);
      }
      this.toast.success(
        res.message ??
          'Comprobante recibido. La tienda lo revisará para confirmar tu pago.',
        'Comprobante adjunto',
      );
    } catch (err: unknown) {
      this.toast.error(this.uploadErrorMessage(err), 'Error');
    } finally {
      this.uploadingReceiptId.set(null);
    }
  }

  /**
   * Refresca `has_receipt` del pago en una copia del summary (inmutable).
   * El template reacciona: el dropzone se reemplaza por "Ver comprobante".
   */
  private refreshPaymentReceipt(
    paymentId: number,
    hasReceipt: boolean,
    contentType: string | null,
  ): void {
    const current = this.summary();
    if (!current) return;
    this.fetchedSummary.set({
      ...current,
      order: {
        ...current.order,
        payments: (current.order.payments ?? []).map((p) =>
          p.payment_id === paymentId
            ? { ...p, has_receipt: hasReceipt, receipt_content_type: contentType }
            : p,
        ),
      },
    });
  }

  /**
   * El backend habla claro (400 "Este medio de pago no recibe comprobante",
   * 413/422 de tamaño/MIME): se propaga su mensaje cuando existe.
   */
  private uploadErrorMessage(err: unknown): string {
    const message = (err as { error?: { message?: unknown } })?.error?.message;
    if (typeof message === 'string' && message.trim()) return message;
    if (err instanceof Error && err.message) return err.message;
    return 'No se pudo subir el comprobante. Inténtalo de nuevo.';
  }
}
