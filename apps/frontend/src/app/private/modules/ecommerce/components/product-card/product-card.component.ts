import {
  Component,
  ChangeDetectionStrategy,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterModule, Router } from '@angular/router';
import { finalize } from 'rxjs';
import { EcommerceProduct, formatMenuNextAvailable } from '../../services/catalog.service';
import { formatNextAvailableDetailed } from '../../services/next-available.util';
import { NextAvailableNoticeComponent } from '../next-available-notice';
import { TableContextService } from '../../services/table-context.service';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { formatDurationUnit } from '../../../../../shared/utils/duration-unit.util';
import {
  FREE_SERVICE_LABEL,
  showsFreeServiceLabel,
} from '../../../../../shared/utils/free-service.util';
import { CurrencyPipe, CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { QuantityControlComponent } from '../../../../../shared/components/quantity-control/quantity-control.component';
import {
  PromotionStackComponent,
  PromotionStackItem,
} from '../../../../../shared/components/promotion-stack/promotion-stack.component';
import { prepMinutesOrNull } from '../../../../../public/ecommerce/components/storefront/storefront.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ADD_TO_ORDER_LABEL } from '../../services/store-ui.service';
import { ProductQuickViewModalComponent } from '../product-quick-view-modal/product-quick-view-modal.component';
import { ViewFocusDirective } from '../../directives/view-focus.directive';

@Component({
  selector: 'app-product-card',
  standalone: true,
  imports: [
    RouterModule,
    IconComponent,
    CurrencyPipe,
    ButtonComponent,
    BadgeComponent,
    QuantityControlComponent,
    NextAvailableNoticeComponent,
    PromotionStackComponent,
    ProductQuickViewModalComponent,
    ViewFocusDirective,
  ],
  template: `
    <article class="product-card" appViewFocus [class.product-card--off]="product().is_available_now === false" [class.product-card--add-on-tap]="add_on_tap()" [attr.data-currency]="currencyCode()">
      <!-- QUI-1309: toda la tarjeta es un botón nativo (teclado con Enter y
           Espacio). En la tienda en línea (add_on_tap) hace lo mismo que la
           píldora de agregar; en las demás superficies abre el detalle, como
           antes. Cubre la tarjeta por debajo de los controles, sin anidarlos. -->
      <button
        type="button"
        class="card-hit"
        data-testid="card-hit"
        [attr.aria-label]="cardActionLabel()"
        [attr.aria-haspopup]="tapAdds() && needsSelector() ? 'dialog' : null"
        (click)="onCardClick($event)"
      ></button>
      <div class="product-image">
        @if (product().image_url) {
          <img [src]="product().image_url" [alt]="product().name" loading="lazy">
        } @else {
          <div class="no-image">
            <app-icon name="image" [size]="24" class="text-muted"></app-icon>
          </div>
        }

        <!-- Menu (carta) off-schedule badge — replaces stock/service badges
             when a dish's availability window is closed right now. -->
        @if (product().is_available_now === false) {
          <app-badge class="stock-badge-pos" variant="warning" size="sm" badgeStyle="outline">
            Disponible {{ formatNextAvailable() }}
          </app-badge>
        } @else if (product().product_type === 'service') {
          <!-- Service Badge -->
          <app-badge class="stock-badge-pos" variant="service" size="sm" badgeStyle="outline">
            Servicio
          </app-badge>
        } @else if (product().track_inventory !== false) {
          <!-- Stock Badge (POS style con backdrop-blur) — Solo para productos con inventario -->
          @if (!hasVariants()) {
            <!-- El contador se oculta con multitarifa: available_stock
                 llega en PAQUETES de la presentación por defecto, así que
                 "¡Últimas 3!" significaría cosas distintas según la
                 presentación que el comprador acabe eligiendo. -->
            @if (!hasSaleUnitChoice() && product().available_stock !== null && product().available_stock! <= 5 && product().available_stock! > 0) {
              <app-badge class="stock-badge-pos" variant="warning" size="sm" badgeStyle="outline">
                ¡Últimas {{ product().available_stock }}!
              </app-badge>
            }
            @if (!product().is_available) {
              <app-badge class="stock-badge-pos" variant="error" size="sm" badgeStyle="outline">
                Agotado
              </app-badge>
            }
          }
        } @else {
          <app-badge class="stock-badge-pos" variant="success" size="sm" badgeStyle="outline">
            Disponible
          </app-badge>
        }

        <!-- Variant Badge -->
        @if (show_variants() && product().variant_count && product().variant_count! > 0) {
          <div class="variant-badge">
            {{ product().variant_count }} variantes
          </div>
        }

        <!-- Action buttons column -->
        <div class="card-actions">
          <app-button
            variant="ghost"
            size="sm"
            customClasses="action-btn"
            [class.active]="in_wishlist()"
            [ariaLabel]="in_wishlist() ? 'Quitar de favoritos' : 'Agregar a favoritos'"
            [ariaPressed]="in_wishlist()"
            (clicked)="onWishlistClick($event)">
            <app-icon slot="icon" name="heart" [size]="18"></app-icon>
          </app-button>
          <app-button
            variant="ghost"
            size="sm"
            customClasses="action-btn"
            ariaLabel="Compartir producto"
            (clicked)="onShareClick($event)">
            <app-icon slot="icon" name="share" [size]="18"></app-icon>
          </app-button>
        </div>

        @if (!isUnavailable() && !tableContext.hideDineInPurchase()) {
          <!-- QUI-1290: círculo que se expande en píldora con el texto en
               computador (hover/foco) y píldora compacta visible en celular.
               El nombre accesible es siempre el texto completo. -->
          <button
            class="quick-cart-btn"
            type="button"
            data-testid="quick-cart-btn"
            [attr.aria-label]="quickActionLabel()"
            [attr.aria-haspopup]="needsSelector() ? 'dialog' : null"
            [title]="quickActionLabel()"
            (click)="onAddToCart($event)"
          >
            <app-icon [name]="quickActionIcon()" [size]="17"></app-icon>
            <span class="quick-cart-label quick-cart-label--full" aria-hidden="true">{{ quickActionLabel() }}</span>
          </button>
        }

        <!-- QR table open_tab — quantity stepper for "Agregar a mi cuenta" -->
        @if (showsOpenTabStepper()) {
          <div class="open-tab-qty open-tab-qty--above-pill" (click)="$event.stopPropagation()">
            <app-quantity-control
              [value]="qtyToAdd()"
              (valueChange)="qtyToAdd.set($event)"
              size="sm"
              [min]="1"
            ></app-quantity-control>
          </div>
        }
      </div>
      <div class="product-info">
        @if (product().brand) {
          <span class="product-brand">{{ product().brand?.name }}</span>
        }
        <h3 class="product-name">{{ product().name }}</h3>
        @if (product().pricing_type === 'weight') {
          <div class="weight-indicator">
            <app-icon name="scale" [size]="12"></app-icon>
            <span>Venta por peso</span>
          </div>
        }
        @if (product().product_type === 'service') {
          <div class="service-indicators">
            @if (product().service_duration_minutes) {
              <div class="service-indicator">
                <app-icon name="clock" [size]="12"></app-icon>
                <span>{{ durationLabel() }}</span>
              </div>
            }
            @if (product().service_modality) {
              <div class="service-indicator">
                <app-icon name="{{ product().service_modality === 'virtual' ? 'monitor' : product().service_modality === 'hybrid' ? 'repeat' : 'map-pin' }}" [size]="12"></app-icon>
                <span>{{ product().service_modality === 'virtual' ? 'Virtual' : product().service_modality === 'hybrid' ? 'Híbrido' : 'Presencial' }}</span>
              </div>
            }
          </div>
        }
        @if (prepMinutes(); as prepMins) {
          <div class="service-indicators">
            <div class="service-indicator" title="Tiempo de preparación">
              <app-icon name="clock" [size]="12"></app-icon>
              <span>~{{ prepMins }} min</span>
            </div>
          </div>
        }
        <div class="product-bottom">
          @if (show_shipping_badge()) {
            <div class="shipping-badge">
              <app-icon name="truck" [size]="12"></app-icon>
              <span>Envío disponible</span>
            </div>
          }
          <div class="product-price">
            @if (product().rental_pricing_mode === 'station_rate') {
              <!-- A station rental is priced by the time slot it books (S18): no catalog price. -->
              <span class="price-from-label">Precio según horario</span>
            } @else {
            @if (hasSaleUnitChoice()) {
              <!-- Con varias presentaciones no hay UN precio: se anuncia el
                   más barato (price_from, resuelto por el backend) y la
                   elección real ocurre en el detalle. -->
              <span class="price-from-label">desde</span>
            }
            <span class="price" [class.sale-price]="hasActiveDiscount()">
              {{ isFreeService() ? freeServiceLabel : (displayPrice() | currency) }}
            </span>
            @if (product().pricing_type === 'weight') {
              <span class="weight-unit">/kg</span>
            }
            @if (product().price_unit; as priceUnit) {
              <!-- El precio de un producto medido en milímetros solo significa
                   algo con su escala al lado: "$5.000 por m". -->
              <span class="weight-unit">{{ priceUnit.label }}</span>
            }
            @if (compareAtFinalPrice(); as compareAt) {
              <span class="original-price">{{ compareAt | currency }}</span>
            }
            @if (promotionStackItems().length > 0) {
              <app-promotion-stack
                mode="compact-pills"
                [items]="promotionStackItems()"
                ariaLabel="Descuentos de este producto"
                [attr.data-testid]="'tier-pills-' + product().id"
              />
            }
            <!-- " +N más " lleva al detalle para ver todos los tiers. Se pinta
                 como ancla aparte para que la card NO invente más pills de los
                 que el stack ya muestra y el click navegue, no abra un modal. -->
            @if (extraTiersCount() > 0) {
              <a [routerLink]="['/products', product().slug]" class="tier-more-link">
                +{{ extraTiersCount() }} más
              </a>
            }
            }
          </div>
          <!-- Inline "next opening" block — surfaces WHEN the off-schedule
               dish will be available again. Closes the disabled-without-
               context UX gap (bug #2). -->
          @if (nextAvailableDetailed(); as nextInfo) {
            <app-next-available-notice [next]="nextInfo" />
          }
        </div>
        <!-- QUI-1309: en la tienda en línea tocar la tarjeta agrega, así que
             ver el detalle es una acción explícita: un enlace (ojo). -->
        @if (add_on_tap()) {
          <a
            class="detail-btn"
            data-testid="view-detail-btn"
            [routerLink]="['/products', product().slug]"
            [attr.aria-label]="'Ver detalle de ' + product().name"
            title="Ver detalle"
            (click)="$event.stopPropagation()"
          >
            <app-icon name="eye" [size]="16"></app-icon>
          </a>
        }
      </div>
    </article>

    <!-- QUI-1290: selector de variantes / presentaciones / adiciones sin salir
         del catálogo. Fuera del <article> para que sus clics no lleguen a la
         tarjeta; solo existe mientras está abierto. -->
    @if (selectorOpen()) {
      <app-product-quick-view-modal
        [isOpen]="true"
        [productSlug]="product().slug"
        [addLabel]="quickActionLabel()"
        (closed)="selectorOpen.set(false)"
        (addedToCart)="onSelectorAdded()"
      />
    }
  `,
  styles: [`
    :host {
      display: block;
      height: 100%;
      min-width: 0;
    }

    .product-card {
      position: relative;
      height: 100%;
      background-color: var(--color-surface);
      border-radius: 8px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      overflow: hidden;
      cursor: pointer;
      transition:
        border-color 0.15s cubic-bezier(0.4, 0, 0.2, 1),
        background-color 0.15s cubic-bezier(0.4, 0, 0.2, 1),
        box-shadow 0.15s cubic-bezier(0.4, 0, 0.2, 1),
        transform 0.15s cubic-bezier(0.4, 0, 0.2, 1);
      display: flex;
      flex-direction: column;
      gap: 0;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.035);
      -webkit-tap-highlight-color: transparent;

      &:hover,
      &:focus-within {
        background-color: var(--color-background);
        box-shadow: 0 18px 38px -28px rgba(15, 23, 42, 0.5);
        transform: translateY(-2px);
        border-color: rgba(148, 163, 184, 0.34);
      }

      &:active {
        transform: scale(0.97);
      }

      @media (hover: hover) {
        &:hover {
          transform: translateY(-2px);
        }
        &:active {
          transform: scale(0.98);
        }
      }
    }

    .product-card--off {
      opacity: 0.7;
    }

    /* QUI-1309: botón que cubre la tarjeta. Los controles de la tarjeta
       (acciones, píldora, contador, ojo, enlaces) quedan por encima. */
    .card-hit {
      position: absolute;
      inset: 0;
      z-index: 1;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      background: transparent;
      border: 0;
      border-radius: inherit;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;

      &:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.55);
        outline-offset: -2px;
      }
    }

    /* Las etiquetas sobre la imagen no reciben el toque: pasa a la tarjeta. */
    .stock-badge-pos,
    .variant-badge {
      pointer-events: none;
    }

    .product-image {
      position: relative;
      aspect-ratio: 1;
      background: var(--color-background);
      overflow: hidden;
      border-radius: 0;
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);

      img {
        display: block;
        width: 100%;
        height: 100%;
        // QUI-405: show full image instead of cropping to square.
        object-fit: contain;
        object-position: center;
        padding: 0.5rem;
        transition: transform 0.35s ease;
      }

      .no-image {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--color-text-muted);
        background: var(--color-background);
        font-size: 3rem;
      }
    }

    .quick-cart-btn {
      position: absolute;
      right: 0.6rem;
      bottom: 0.6rem;
      z-index: 2;
      min-width: 36px;
      max-width: calc(100% - 1.2rem);
      height: 36px;
      padding: 0 9px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: var(--fs-xs);
      font-weight: var(--fw-semibold);
      line-height: 1;
      white-space: nowrap;
      color: var(--color-text-primary);
      background: rgba(var(--color-surface-rgb), 0.9);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 999px;
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      box-shadow: 0 10px 22px -18px rgba(15, 23, 42, 0.42);
      cursor: pointer;
      opacity: 0;
      transform: translateY(4px);
      transition:
        opacity 0.15s ease,
        background-color 0.15s ease,
        border-color 0.15s ease,
        color 0.15s ease,
        transform 0.15s ease;

      app-icon {
        flex-shrink: 0;
      }

      &:hover {
        color: var(--color-primary);
        background: var(--color-surface);
        border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
        transform: translateY(-1px) scale(1.02);
      }

      &:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.42);
        outline-offset: 2px;
      }
    }

    .open-tab-qty {
      position: absolute;
      left: 0.6rem;
      bottom: 0.6rem;
      z-index: 2;
      background: rgba(var(--color-surface-rgb), 0.9);
      border-radius: 999px;
      padding: 2px;
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      box-shadow: 0 10px 22px -18px rgba(15, 23, 42, 0.42);
    }

    .product-card:hover .product-image img {
      transform: scale(1.025);
    }

    .product-card:hover .quick-cart-btn,
    .product-card:focus-within .quick-cart-btn {
      opacity: 1;
      transform: translateY(0);
      color: var(--color-primary);
      border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
    }

    /* QUI-1290: el texto crece por ancho + opacidad; el botón es absoluto, así
       que la píldora no empuja nada (sin saltos de diseño). */
    .quick-cart-label {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .quick-cart-label--full {
      display: inline-block;
      max-width: 0;
      margin-left: 0;
      opacity: 0;
      transition:
        max-width 0.22s ease,
        margin-left 0.22s ease,
        opacity 0.18s ease;
    }

    .product-card:hover .quick-cart-label--full,
    .product-card:focus-within .quick-cart-label--full {
      max-width: 11rem;
      margin-left: 0.4rem;
      opacity: 1;
    }

    /* Cuenta de mesa (QR): el contador sube sobre la fila de la píldora para
       que «Agregar a mi cuenta» se expanda completo sin taparlo. */
    .open-tab-qty--above-pill {
      bottom: calc(0.6rem + 36px + 0.35rem);
    }

    /* Celular (sin hover, decisión de Rafael): el círculo siempre visible y se
       expande en píldora solo cuando la tarjeta está en el foco de la pantalla
       (franja central, directiva appViewFocus). Se detecta por capacidad, no por ancho. */
    @media (hover: none), (pointer: coarse) {
      .quick-cart-btn {
        opacity: 1;
        transform: none;
      }

      .product-card.is-view-focus .quick-cart-label--full {
        max-width: 11rem;
        margin-left: 0.4rem;
        opacity: 1;
      }
    }

    /* Sin animación: en celular la píldora queda visible directo. */
    @media (prefers-reduced-motion: reduce) and (hover: none),
      (prefers-reduced-motion: reduce) and (pointer: coarse) {
      .quick-cart-label--full {
        max-width: 11rem;
        margin-left: 0.4rem;
        opacity: 1;
      }
    }

    .stock-badge-pos {
      position: absolute;
      top: 0.55rem;
      left: 0.55rem;
      z-index: 1;
    }

    .variant-badge {
      position: absolute;
      bottom: 0.58rem;
      left: 0.58rem;
      padding: 0.24rem 0.48rem;
      border-radius: 999px;
      font-size: 10px;
      font-weight: var(--fw-semibold);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      background: rgba(var(--color-surface-rgb), 0.88);
      color: var(--color-text-primary);
      border: 1px solid rgba(148, 163, 184, 0.24);
      z-index: 1;
      transition: opacity 0.18s ease;
    }

    /* QUI-1290: la píldora expandida ocupa la fila inferior; la etiqueta
       «N variantes» se desvanece mientras tanto para no quedar tapada. */
    .product-card:hover .variant-badge,
    .product-card:focus-within .variant-badge {
      opacity: 0;
    }

    @media (hover: none), (pointer: coarse) {
      .product-card.is-view-focus .variant-badge {
        opacity: 0;
      }

      /* Tarjetas angostas (2 columnas en celular): píldora más compacta para
         que el texto completo quepa sin cortarse. */
      .quick-cart-btn {
        max-width: calc(100% - 0.8rem);
        right: 0.4rem;
        padding: 0 8px;
        font-size: 0.6875rem;
      }

      .product-card.is-view-focus .quick-cart-label--full {
        margin-left: 0.3rem;
      }
    }

    /* Sin animación en celular la píldora está siempre abierta: la etiqueta
       sube sobre la fila de la píldora y queda visible. */
    @media (prefers-reduced-motion: reduce) and (hover: none),
      (prefers-reduced-motion: reduce) and (pointer: coarse) {
      .variant-badge,
      .product-card:hover .variant-badge,
      .product-card:focus-within .variant-badge,
      .product-card.is-view-focus .variant-badge {
        bottom: calc(0.6rem + 36px + 0.35rem);
        opacity: 1;
      }

      .quick-cart-label--full {
        margin-left: 0.3rem;
      }
    }

    .card-actions {
      position: absolute;
      top: 0.55rem;
      right: 0.55rem;
      display: flex;
      flex-direction: column;
      gap: 0.38rem;
      z-index: 1;
      opacity: 0;
      transform: translateY(-4px);
      transition: opacity var(--transition-fast), transform var(--transition-fast);
    }

    .product-card:hover .card-actions,
    .card-actions:focus-within {
      opacity: 1;
      transform: translateY(0);
    }

    :host ::ng-deep .action-btn {
      width: 34px !important;
      height: 34px !important;
      min-width: 34px !important;
      padding: 0 !important;
      border-radius: 50% !important;
      color: var(--color-text-secondary) !important;
      background: rgba(var(--color-surface-rgb), 0.88) !important;
      border: 1px solid rgba(148, 163, 184, 0.22) !important;
      box-shadow: 0 10px 22px -20px rgba(15, 23, 42, 0.45);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);

      &:hover {
        background: var(--color-surface) !important;
        color: var(--color-primary) !important;
      }

      &.active {
        color: var(--color-error) !important;
        background: var(--color-error-light) !important;
      }
    }

    .product-info {
      position: relative;
      padding: 0.82rem 0.85rem 0.9rem;
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 0.24rem;
    }

    /* QUI-1309: ojo «Ver detalle», siempre visible (computador y celular),
       en la esquina inferior derecha. */
    .detail-btn {
      position: absolute;
      right: 0.6rem;
      bottom: 0.65rem;
      z-index: 2;
      width: 32px;
      height: 32px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--color-text-secondary);
      background: var(--color-surface);
      border: 1px solid rgba(148, 163, 184, 0.28);
      border-radius: 999px;
      text-decoration: none;
      cursor: pointer;
      transition:
        color 0.15s ease,
        border-color 0.15s ease,
        background-color 0.15s ease;

      &:hover {
        color: var(--color-primary);
        border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
      }

      &:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.42);
        outline-offset: 2px;
      }
    }

    .product-brand {
      font-size: var(--fs-xs);
      color: var(--color-text-muted);
      text-transform: uppercase;
      letter-spacing: 0;
      font-weight: var(--fw-semibold);
    }

    .product-name {
      font-size: var(--fs-sm);
      font-weight: 700;
      color: var(--color-text-primary);
      margin: 0;
      line-height: 1.28;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .product-bottom {
      margin-top: auto;
      padding-top: 0.28rem;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.14rem;
    }

    /* QUI-1309: el precio le deja su espacio al ojo (solo donde hay ojo). */
    .product-card--add-on-tap .product-bottom {
      padding-right: 2.4rem;
    }

    .price-from-label {
      font-size: 0.7rem;
      font-weight: 600;
      color: var(--color-text-muted);
      margin-right: 0.15rem;
    }

    .product-price {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0.35rem;

      .price {
        font-size: var(--fs-md);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);

        &.sale-price {
          color: var(--color-success);
        }
      }

      .original-price {
        font-size: var(--fs-xs);
        color: var(--color-text-muted);
        text-decoration: line-through;
      }

      // "+N más" — anclado al detalle cuando el stack de tiers compactos
      // necesita recortar más de 3 niveles. Inline + primario para que el
      // ojo lo lea como continuación de las pills, no como chrome aparte.
      .tier-more-link {
        position: relative;
        z-index: 2;
        font-size: var(--fs-xs);
        font-weight: var(--fw-semibold);
        color: var(--color-primary);
        text-decoration: none;
        line-height: 1;

        &:hover,
        &:focus-visible {
          text-decoration: underline;
        }
      }

      .weight-unit {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        font-weight: var(--fw-medium);
      }
    }

    .weight-indicator {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.15rem 0.5rem;
      border-radius: var(--radius-sm);
      background: rgba(59, 130, 246, 0.08);
      color: rgb(37, 99, 235);
      font-size: 11px;
      font-weight: 500;
    }

    .shipping-badge {
      display: inline-flex;
      align-items: center;
      align-self: flex-start;
      gap: 0.25rem;
      max-width: 100%;
      padding: 0.18rem 0.46rem;
      border-radius: 999px;
      background: rgba(var(--color-primary-rgb, 59, 130, 246), 0.08);
      color: var(--color-primary);
      font-size: 10.5px;
      font-weight: var(--fw-semibold);
      line-height: 1.1;

      span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .service-indicators {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }

    .service-indicator {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.15rem 0.5rem;
      border-radius: var(--radius-sm);
      background: rgba(139, 92, 246, 0.08);
      color: rgb(109, 40, 217);
      font-size: 11px;
      font-weight: 500;
    }

    /* Mobile compact styles */
    @media (max-width: 480px) {
      .product-card {
        border-radius: 8px;
      }

      .variant-badge {
        padding: 0.15rem 0.35rem;
        font-size: 10px;
      }

      .card-actions {
        top: 0.45rem;
        right: 0.45rem;
        gap: 0.3rem;
        opacity: 1;
        transform: none;
      }

      :host ::ng-deep .action-btn {
        width: 34px !important;
        height: 34px !important;
        min-width: 34px !important;

        app-icon {
          font-size: 14px;
        }
      }

      .product-info {
        padding: 0.65rem 0.65rem 0.7rem;
        gap: 0.16rem;
      }

      .detail-btn {
        right: 0.45rem;
        bottom: 0.5rem;
        width: 30px;
        height: 30px;
      }

      .product-card--add-on-tap .product-bottom {
        padding-right: 2.1rem;
      }

      .product-brand {
        font-size: 10px;
      }

      .product-name {
        font-size: 13px;
        -webkit-line-clamp: 2;
      }

      .product-price .price {
        font-size: var(--fs-sm);
      }

      .quick-cart-btn {
        min-width: 34px;
        height: 34px;
        opacity: 1;
        transform: none;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .product-card,
      .product-image img,
      .quick-cart-btn,
      .quick-cart-label--full,
      .card-actions,
      .detail-btn {
        transition: none;
      }
    }
  `],
})
export class ProductCardComponent {
  readonly product = input.required<EcommerceProduct>();
  /** Service duration in its unit: "45 min", "4 horas", "1 día". */
  readonly durationLabel = computed(() =>
    formatDurationUnit(this.product().service_duration_minutes, this.product().service_duration_unit),
  );
  readonly show_variants = input<boolean>(true);
  readonly show_shipping_badge = input<boolean>(false);
  /**
   * Muestra el indicador de tiempo de preparación. Fail-closed: `false` por
   * defecto para que las superficies que no propagan el flag no cambien.
   */
  readonly show_preparation_time = input<boolean>(false);
  readonly in_wishlist = input<boolean>(false);
  /**
   * QUI-1309: en la tienda en línea, tocar la tarjeta agrega a la orden y el
   * detalle se abre con el ojo. Apagado por defecto: la landing y la página de
   * producto conservan la tarjeta que abre el detalle.
   */
  readonly add_on_tap = input<boolean>(false);
  readonly add_to_cart = output<EcommerceProduct>();
  readonly toggle_wishlist = output<EcommerceProduct>();
  readonly quick_view = output<EcommerceProduct>();
  readonly share = output<EcommerceProduct>();

  private destroyRef = inject(DestroyRef);
  private router = inject(Router);
  private currencyService = inject(CurrencyFormatService);
  /**
   * Moneda del tenant, leída por la plantilla vía `data-currency`. El
   * `CurrencyPipe` de Vendix es IMPURO: sin este atributo la card OnPush se
   * queda con el formato de fallback si la moneda resuelve tras el primer
   * paint.
   */
  protected readonly currencyCode = this.currencyService.currencyCode;
  public readonly tableContext = inject(TableContextService);
  // Chokepoint (D3): the mesa-vs-cart routing lives here so we can absorb the
  // D5 ad-hoc mesa branch from `onAddToCart`.
  private readonly cartService = inject(CartService);
  private readonly productOptions = inject(EcommerceProductOptionsService);
  private tenantFacade = inject(TenantFacade);
  private readonly toast = inject(ToastService);

  /** QUI-1290: selector de variantes/adiciones abierto sobre el catálogo. */
  readonly selectorOpen = signal(false);

  /** QUI-1309: el agregado va en camino; un segundo toque no agrega otra vez. */
  readonly adding = signal(false);

  /**
   * Detailed `next_available` (label + delta + target Date) for the off-schedule
   * inline notice. Reads the store TZ from `domainConfig.customConfig.general`.
   * Returns null when the product has no `next_available` (legacy backend or
   * non-restaurant product) so the notice renders nothing.
   */
  readonly nextAvailableDetailed = computed(() => {
    const product = this.product();
    if (product.is_available_now !== false) return null;
    const na = product.next_available;
    if (!na) return null;
    const tz =
      this.tenantFacade.domainConfig()?.customConfig?.ecommerce?.general?.timezone ?? null;
    return formatNextAvailableDetailed(na, tz, new Date());
  });

  /**
   * Proyecta la `active_promotion` del producto al shape que espera
   * `<app-promotion-stack mode="compact-pills">` (CP-ECOM-PROMO-UX-001 C.2).
   *
   * Tres caminos:
   *  1. `quantity_tiers` poblado → hasta 3 pills, una por tier (con
   *     `min_quantity` y `value`); el remanente se cuenta en
   *     `extraTiersCount()` para el link "+N más".
   *  2. Promoción plana (sin tiers) → 1 pill con el `badge_label`.
   *  3. Sin promoción → `[]` y el banner de la card no renderiza nada.
   *
   * NOTA: Phase B declara `quantity_tiers?` en la interfaz `ActiveProductPromotion`
   * pero el catálogo actual todavía no la emite para todos los productos;
   * por eso el acceso es tolerante (`(promotion as any)?.quantity_tiers`). El
   * path tier-aware se activa sólo cuando el backend empieza a mandar tiers,
   * sin necesidad de migración frontend.
   */
  readonly promotionStackItems = computed<PromotionStackItem[]>(() => {
    const promo = this.product().active_promotion;
    if (!promo) return [];

    // Acceso tolerante a `quantity_tiers` — el campo puede no existir aún
    // en builds anteriores del backend. Cuando llegue, pintamos hasta 3.
    const tiers = (promo as unknown as { quantity_tiers?: Array<{
      min_quantity?: number;
      max_quantity?: number | null;
      discount_percentage?: number;
      discount_amount?: number;
      badge_label?: string;
    }> }).quantity_tiers;

    if (Array.isArray(tiers) && tiers.length > 0) {
      const visible = tiers.slice(0, 3);
      return visible.map((tier, index) => ({
        id: `${promo.id}-tier-${index}`,
        label: tier.badge_label ?? promo.badge_label,
        type: promo.type,
        value:
          tier.discount_percentage ?? tier.discount_amount ?? promo.discount_percentage ?? promo.discount_amount,
        scope: promo.scope,
        min_quantity: tier.min_quantity,
        max_quantity: tier.max_quantity ?? null,
        tier_index: index,
      }));
    }

    // Promoción plana: una sola pill.
    return [
      {
        id: promo.id,
        label: promo.badge_label,
        type: promo.type,
        value: promo.discount_percentage ?? promo.discount_amount,
        scope: promo.scope,
      },
    ];
  });

  /**
   * Tiers adicionales más allá de los 3 que muestra el stack compacto.
   * Solo se renderiza cuando hay tiers Y su número supera el cap visible.
   * Devuelve 0 cuando no hay tiers (promoción plana) → el "+N más" no aparece.
   */
  readonly extraTiersCount = computed<number>(() => {
    const promo = this.product().active_promotion;
    if (!promo) return 0;
    const tiers = (promo as unknown as { quantity_tiers?: unknown[] }).quantity_tiers;
    if (!Array.isArray(tiers)) return 0;
    return Math.max(0, tiers.length - 3);
  });

  /**
   * Quantity to add to the table tab (QR open_tab). Signal-based so the
   * template stepper stays reactive under zoneless CD. Reset to 1 after a
   * successful add.
   */
  readonly qtyToAdd = signal(1);

  constructor() {
    // Asegurar que la moneda esté cargada para mostrar precios correctamente
    this.currencyService.loadCurrency();
  }

  hasVariants(): boolean {
    return !!this.product().variant_count && this.product().variant_count! > 0;
  }

  /**
   * F-013 — minutos de preparación a pintar (`null` = no renderizar).
   * Comparte `prepMinutesOrNull` con la vitrina y el detalle: el mismo dato,
   * una sola decisión de render (sub-minuto oculto, flag apagado oculto).
   */
  prepMinutes(): number | null {
    return prepMinutesOrNull(
      this.product().preparation_time_minutes,
      this.show_preparation_time(),
    );
  }

  /**
   * True cuando el producto se vende en VARIAS presentaciones y el comprador
   * tiene que elegir una. Mismo criterio que `hasVariants()`: el listado no
   * puede agregar a ciegas una decisión que el comprador no ha tomado.
   */
  hasSaleUnitChoice(): boolean {
    return (this.product().sale_unit_count ?? 0) > 1;
  }

  hasActiveDiscount(): boolean {
    const product = this.product();
    const current = this.displayPrice();
    const regular = product.active_promotion
      ? Number(product.final_price)
      : Number(product.regular_final_price);
    return (Boolean(product.active_promotion) || product.is_on_sale === true) &&
      Number.isFinite(regular) && regular > current && current > 0;
  }

  compareAtFinalPrice(): number | null {
    if (!this.hasActiveDiscount()) return null;
    const product = this.product();
    const before = product.active_promotion
      ? Number(product.final_price)
      : Number(product.regular_final_price);
    return Number.isFinite(before) && before > this.displayPrice() ? before : null;
  }

  /**
   * True when the active promotion is quantity-tiered. These promotions have
   * no single-unit discount (`promotional_price === unit price`), so
   * `hasActiveDiscount()` returns false and the price stays normal — but we
   * still want to surface the informative badge (e.g. "Desde 3 und:
   * descuento").
   */
  isQuantityTiered(): boolean {
    return this.product().active_promotion?.is_quantity_tiered === true;
  }

  discountPercentage(): number {
    const product = this.product();

    // Prefer the engine-provided percentage when the promotion is
    // percentage-typed; otherwise compute from prices for parity with the
    // sale_price path.
    if (
      product.active_promotion?.type === 'percentage' &&
      product.active_promotion.discount_percentage !== undefined
    ) {
      return Math.round(
        Number(product.active_promotion.discount_percentage) || 0,
      );
    }

    const regular = this.compareAtFinalPrice();
    const current = this.displayPrice();
    if (regular == null || current <= 0) return 0;
    return Math.round(((regular - current) / regular) * 100);
  }

  promotionBadgeLabel(): string {
    const promo = this.product().active_promotion;
    return promo?.badge_label ?? `-${this.discountPercentage()}% OFF`;
  }

  /**
   * Whether to render the informative promotion badge. Shows for ANY active
   * product/category promotion that carries a `badge_label` (backend always
   * enriches it) — not just quantity-tiered ones — plus the legacy
   * discount/sale path so non-promotion sales keep their badge.
   */
  showPromotionBadge(): boolean {
    return this.hasActiveDiscount() || !!this.product().active_promotion?.badge_label;
  }

  /** QUI-1160: un servicio de $0 se anuncia «Sin costo», no «$ 0». */
  protected readonly freeServiceLabel = FREE_SERVICE_LABEL;
  isFreeService(): boolean {
    const product = this.product();
    // QUI-1160 pulido: un plan/tour, un servicio con variantes o una estación con
    // tarifa propia no se anuncian «Sin costo» aunque su base sea $0.
    return showsFreeServiceLabel({
      product_type: product.product_type,
      price: this.displayPrice(),
      is_plan: product.is_plan,
      service_pricing_type: product.service_pricing_type,
      requires_booking: product.requires_booking,
      requires_station: product.requires_station,
      rental_pricing_mode: product.rental_pricing_mode,
      variant_count: product.variant_count,
    });
  }

  /**
   * Price shown front-and-center on the card. Falls back to the existing
   * `final_price` (already tax-inclusive) when there is no promotional
   * override so non-discounted products keep their previous layout.
   */
  displayPrice(): number {
    const product = this.product();

    // Multitarifa: el precio anunciado es el de la presentación MÁS BARATA,
    // que resuelve el backend en `price_from`. `final_price` es el de la
    // presentación por defecto y anunciarlo como "desde" mentiría cuando la
    // por defecto no es la más barata. Si el backend todavía no publica
    // `price_from`, se cae al comportamiento de siempre.
    if (this.hasSaleUnitChoice()) {
      const from = Number(product.price_from);
      if (Number.isFinite(from) && from > 0) return from;
    }

    const promo = product.active_promotion;
    const promoPrice = promo ? Number(promo.promotional_price) : NaN;
    if (Number.isFinite(promoPrice) && promoPrice > 0) {
      return promoPrice;
    }

    // sale_price path retained for backward compatibility — only when the
    // backend marks the product on sale and the sale price is lower.
    const salePrice = Number(product.sale_price) || 0;
    const basePrice = Number(product.base_price) || 0;
    if (product.is_on_sale && salePrice > 0 && salePrice < basePrice) {
      return Number(product.final_price);
    }

    return Number(product.final_price) || 0;
  }

  private promoPrice(): number {
    const product = this.product();

    // Backend-resolved promotion takes priority for the displayed final price.
    const promotionalPrice = Number(product.active_promotion?.promotional_price);
    if (Number.isFinite(promotionalPrice) && promotionalPrice > 0) {
      return promotionalPrice;
    }

    const salePrice = Number(product.sale_price) || 0;
    const finalPrice = Number(product.final_price) || 0;

    if (salePrice > 0) return salePrice;
    return finalPrice;
  }

  /**
   * QUI-1309: la tarjeta se puede agregar desde la lista cuando la píldora
   * existe (mismo criterio que su `@if`).
   */
  canQuickAdd(): boolean {
    return !this.isUnavailable() && !this.tableContext.hideDineInPurchase();
  }

  /**
   * QUI-1309: tocar la tarjeta agrega (tienda en línea y producto agregable).
   * En la cuenta de mesa por QR no: ahí agregar envía el plato a la cuenta (y a
   * cocina) sin que el comensal pueda quitarlo, así que el toque abre el
   * detalle y agregar sigue siendo el botón «Agregar a mi cuenta».
   */
  tapAdds(): boolean {
    return (
      this.add_on_tap() &&
      this.canQuickAdd() &&
      !this.tableContext.isOpenTab()
    );
  }

  /** Nombre accesible del botón que cubre la tarjeta. */
  cardActionLabel(): string {
    const name = this.product().name;
    return this.tapAdds()
      ? `${this.quickActionLabel()}: ${name}`
      : `Ver detalle de ${name}`;
  }

  /**
   * QUI-1309: en la tienda en línea, tocar la tarjeta hace lo mismo que la
   * píldora (agregar, abrir el selector o agendar). En las demás superficies,
   * en la cuenta de mesa por QR o si no se puede agregar (agotado, fuera de
   * horario, mesa sin compra en línea), abre el detalle, como antes.
   */
  onCardClick(event: Event): void {
    if (this.tapAdds()) {
      this.onAddToCart(event);
      return;
    }
    this.onViewDetail(event);
  }

  /** Abre la vista de detalle completa. */
  onViewDetail(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    this.router.navigate(['/products', this.product().slug]);
  }

  onBuyNow(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    if (this.product().requires_booking && this.product().product_type === 'service') {
      this.router.navigate(['/book', this.product().id]);
      return;
    }
    if (this.hasVariants() || this.hasSaleUnitChoice()) {
      this.router.navigate(['/products', this.product().slug]);
      return;
    }
    this.add_to_cart.emit(this.product());
    // QR table — open_tab: do NOT redirect to /cart — the dish belongs on the
    // table tab and the parent's `cartService.addProduct` already routes to
    // `addOrder`. The mesaCartGuard (D6) would bounce /cart anyway. The
    // `add_to_cart` emit is preserved so external listeners (sliders, etc.)
    // keep their post-add wiring.
    if (this.tableContext.isOpenTab()) {
      return;
    }
    this.router.navigate(['/cart']);
  }

  /**
   * El comprador tiene que elegir antes de agregar: variante, presentación
   * (multitarifa) o adiciones. Agregar la opción por defecto le cobraría algo
   * que no pidió.
   */
  needsSelector(): boolean {
    return (
      this.hasVariants() ||
      this.hasSaleUnitChoice() ||
      this.productOptions.hasOptions(this.product().id)
    );
  }

  /** Contador de cantidad de la cuenta de mesa (QR open_tab). */
  showsOpenTabStepper(): boolean {
    return (
      !this.isUnavailable() &&
      this.tableContext.isOpenTab() &&
      // Con selector la cantidad se elige allí; el contador se ignoraría.
      !this.needsSelector()
    );
  }

  onAddToCart(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    if (this.adding()) return;
    if (this.product().requires_booking && this.product().product_type === 'service') {
      this.router.navigate(['/book', this.product().id]);
      return;
    }
    // QUI-1290: con algo por elegir, el selector se abre AQUÍ (modal sobre el
    // catálogo) en vez de navegar al detalle. No se agrega sin elegir.
    if (this.needsSelector()) {
      this.selectorOpen.set(true);
      return;
    }
    // Chokepoint (D3): mesa-vs-cart routing + mesa success/error toast live in
    // `cartService.addProduct`. We keep only the local qty-stepper reset here
    // (the qty signal is component-local, can't live in the service).
    const added = this.cartService.addProduct(
      this.product().id,
      this.qtyToAdd(),
    );
    // QUI-1309: mientras la petición va en camino, la tarjeta y la píldora no
    // vuelven a agregar (doble toque en el celular).
    if (added) this.adding.set(true);
    const result = added
      ? added.pipe(finalize(() => this.adding.set(false)))
      : undefined;
    if (result && this.tableContext.isOpenTab()) {
      // Mesa path: addProduct routes to tableContext.addOrder. We do NOT emit
      // `add_to_cart` upstream — the parent container would otherwise call
      // `cartService.addProduct` again, dispatching a SECOND POST and adding
      // the dish twice to the bill (BUG A — Step 8 single-dispatch cure).
      result.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.qtyToAdd.set(1));
      return;
    }
    // Ruta sin mesa: el chokepoint de arriba YA agregó el ítem. `add_to_cart`
    // se emite solo como NOTIFICACIÓN para los contenedores (animación del
    // carrito, toast, analítica).
    //
    // El comentario anterior afirmaba que el handler del padre era "a no-op via
    // the mesa-guard below": era FALSO. Ese guard es
    // `table_context_service.isActive()` y solo cubre mesa QR, así que en
    // tienda normal el padre volvía a llamar `addProduct(product.id, 1)` y el
    // producto entraba DOS veces, además con cantidades distintas (aquí
    // `qtyToAdd()`, allá 1). Los contenedores ya no agregan; si alguien
    // reintroduce un `addProduct` en un listener de `add_to_cart`, vuelve el bug.
    if (result) {
      result.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => this.confirmAdded(),
        // `addItem` no avisa el error en la ruta con sesión: se informa aquí.
        error: (err) => this.toast.error(parseApiError(err).userMessage),
      });
    } else if (!this.tableContext.isActive()) {
      // Invitado: el carrito local se actualiza en el acto.
      this.confirmAdded();
    } else {
      // Mesa activa sin cuenta abierta: `addProduct` no agregó nada (void).
      return;
    }
    this.add_to_cart.emit(this.product());
  }

  /** El selector ya agregó (mesa o carrito); solo se confirma y notifica. */
  onSelectorAdded(): void {
    this.selectorOpen.set(false);
    // La cuenta de mesa ya muestra su propio aviso en `addProduct`.
    if (!this.tableContext.isOpenTab()) this.confirmAdded();
    this.add_to_cart.emit(this.product());
  }

  /** Confirmación breve (QUI-1290); el contador del carrito ya es reactivo. */
  private confirmAdded(): void {
    this.toast.success(`Se agregó ${this.product().name} a la orden`);
  }

  isUnavailable(): boolean {
    const product = this.product();
    // Menu (carta) off-schedule dishes are not buyable right now, regardless
    // of product type or stock tracking.
    if (product.is_available_now === false) return true;
    if (product.product_type === 'service') return false;
    if (product.track_inventory === false) return false;

    const variants = product.variants;
    if (variants && variants.length > 0) {
      return variants.every((v) => v.is_available === false);
    }

    return product.is_available === false;
  }

  /** Short "Disponible Vie 08:00" label for the off-schedule badge. */
  formatNextAvailable(): string {
    return formatMenuNextAvailable(this.product().next_available ?? null);
  }

  quickActionIcon(): string {
    if (this.product().requires_booking && this.product().product_type === 'service') {
      return 'calendar-check';
    }
    // QR table open_tab → cuenta icon
    if (this.tableContext.isOpenTab()) return 'concierge-bell';
    return 'shopping-cart';
  }

  quickActionLabel(): string {
    if (this.product().requires_booking && this.product().product_type === 'service') {
      return 'Agendar';
    }
    // QR table open_tab → cuenta label
    if (this.tableContext.isOpenTab()) return 'Agregar a mi cuenta';
    // QUI-1290: con variantes/adiciones el mismo botón abre el selector; el
    // texto no cambia y es el mismo en restaurante y comercio.
    return ADD_TO_ORDER_LABEL;
  }

  onWishlistClick(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    this.toggle_wishlist.emit(this.product());
  }

  onShareClick(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    this.share.emit(this.product());
  }
}
