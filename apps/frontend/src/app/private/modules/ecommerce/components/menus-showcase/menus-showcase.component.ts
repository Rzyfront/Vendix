import {
  Component,
  ChangeDetectionStrategy,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { Router, RouterModule } from '@angular/router';
import { NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';

import {
  CatalogService,
  EcommerceProduct,
  MenuItem,
  MenuNextAvailable,
  PublicMenu,
} from '../../services/catalog.service';
import {
  formatNextAvailableDetailed,
  NextAvailableDetailed,
} from '../../services/next-available.util';
import { NextAvailableNoticeComponent } from '../next-available-notice';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { WishlistService } from '../../services/wishlist.service';
import { TableContextService } from '../../services/table-context.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ADD_TO_ORDER_LABEL } from '../../services/store-ui.service';
import { ProductQuickViewModalComponent } from '../product-quick-view-modal/product-quick-view-modal.component';
import { ViewFocusDirective } from '../../directives/view-focus.directive';

/**
 * Compact "Cartas" summary rendered on the storefront home. Fully self-gating:
 * the public `/ecommerce/catalog/menus` endpoint returns no menus for
 * non-restaurant stores, so the component renders nothing in that case.
 *
 * Renders ONE block per available carta, COMPLETE and grouped by section
 * (QUI-1291): every section with available dishes and all of its dishes, no
 * cap. Rendering is progressive: the first sections (counted across the
 * cartas shown, up to `EAGER_SECTIONS` sections and `EAGER_DISHES` dishes)
 * render at once; the rest go in `@defer` blocks
 * (viewport or timer) whose placeholder is a skeleton with the same grid and
 * card count, so the page does not jump when they arrive. The data itself
 * comes in the single `/menus` request already made today.
 *
 * When no carta is available right now, it
 * renders exactly one fallback block: the carta with the globally-smallest
 * `next_available` delta (same formula as backend `nextAvailableWindow`),
 * with its dishes listed (capped at `limit`) and the Agregar button disabled.
 *
 * Off-schedule dish filtering is FIXED (always `is_available_now`); the old
 * `availabilityDisplay` knob is gone — it only governs `/cartas` now.
 */
interface CartaBlock {
  menu: PublicMenu;
  dishes: MenuItem[];
}

/** Sección de la carta disponible, lista para el home (QUI-1291). */
export interface CartaSectionBlock {
  id: number;
  name: string;
  dishes: MenuItem[];
  /** false → se renderiza en diferido (`@defer`) con placeholder de altura estable. */
  eager: boolean;
}

/** Carta disponible ahora, completa y agrupada por secciones (QUI-1291). */
export interface AvailableCartaBlock {
  menu: PublicMenu;
  sections: CartaSectionBlock[];
}

/**
 * Secciones que se pintan de inmediato. Una carta de hasta este número de
 * secciones carga completa de una vez; en una más grande el resto se difiere.
 */
export const EAGER_SECTIONS = 4;

/**
 * Tope de platos que se pintan de inmediato (además del de secciones), para
 * que una carta con secciones muy largas no dispare el DOM inicial. La primera
 * sección siempre se pinta de inmediato; las siguientes, mientras el total
 * acumulado no pase de este número. Una carta de 3 secciones y 20 platos sigue
 * cargando completa de una vez.
 */
export const EAGER_DISHES = 24;

/** Tarjetas esqueleto que se muestran mientras llega la respuesta de `/menus`. */
export const LOADING_SKELETON_CARDS = 8;

@Component({
  selector: 'app-menus-showcase',
  standalone: true,
  imports: [
    RouterModule,
    NgTemplateOutlet,
    CurrencyPipe,
    ButtonComponent,
    BadgeComponent,
    IconComponent,
    NextAvailableNoticeComponent,
    ProductQuickViewModalComponent,
    ViewFocusDirective,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (is_loading()) {
      <!-- Mientras llega /menus el bloque conserva su altura (QUI-1291): así
           el diferido del inicio no pasa de un hueco a nada y luego a la carta. -->
      <section class="menus-section menus-section--loading" aria-hidden="true">
        <div class="section-header">
          <h2>{{ title() || 'Nuestras cartas' }}</h2>
          <p class="subtitle">
            {{ subtitle() || 'Descubre los platos disponibles según el horario' }}
          </p>
        </div>
        <div class="dishes-grid">
          @for (i of loading_skeletons; track i) {
            <ng-container [ngTemplateOutlet]="dishSkeleton" />
          }
        </div>
      </section>
    } @else if (renderCartas().length || fallbackMenu()) {
      <section class="menus-section">
        <div class="section-header">
          <h2>{{ title() || 'Nuestras cartas' }}</h2>
          <p class="subtitle">
            {{ subtitle() || 'Descubre los platos disponibles según el horario' }}
          </p>
        </div>

        <!-- Shared dish card template (used by available + fallback blocks).
             Visualmente alineado a <app-product-card>: imagen 1:1 con badges
             overlay + botón quick-add flotante, nombre y precio. Sin stepper de
             cantidad — el quick-add agrega qty=1 (o abre el selector si el
             plato tiene variantes o adiciones, igual que el product-card).
             QUI-1309: tocar la tarjeta hace lo mismo que el botón de agregar;
             el detalle se abre con el ojo. -->
        <ng-template #dishCard let-dish="dish">
          <article
            class="dish-card"
            appViewFocus
            [class.dish-card--off]="!dish.is_available_now || !!dish.is_sold_out"
            [class.dish-card--sold-out]="!!dish.is_sold_out"
          >
            @if (canQuickAdd(dish) || canViewDetail(dish)) {
              <button
                type="button"
                class="card-hit"
                data-testid="dish-card-hit"
                [attr.aria-label]="dishCardLabel(dish)"
                [attr.aria-haspopup]="canQuickAdd(dish) && needsSelector(dish) ? 'dialog' : null"
                [attr.aria-disabled]="canQuickAdd(dish) && quickAddBusy() ? 'true' : null"
                (click)="onCardClick($event, dish)"
              ></button>
            }
            <div class="dish-image">
              @if (dish.product?.image_url) {
                <img
                  [src]="dish.product?.image_url"
                  [alt]="dish.product?.name"
                  loading="lazy"
                />
              } @else {
                <div class="dish-image__placeholder">🍽️</div>
              }

              @if (dish.is_sold_out) {
                <app-badge
                  class="dish-badge"
                  variant="error"
                  size="sm"
                  badgeStyle="solid"
                >
                  Agotado
                </app-badge>
              } @else if (!dish.is_available_now) {
                <app-badge
                  class="dish-badge"
                  variant="warning"
                  size="sm"
                  badgeStyle="outline"
                >
                  Disponible {{ formatNext(dish.next_available) }}
                </app-badge>
                @if (nextAvailableFor(dish.next_available); as dishNext) {
                  <app-next-available-notice [next]="dishNext" />
                }
              } @else if (dish.product?.has_variants) {
                <div class="dish-variant-badge">
                  {{ dish.product?.variant_count }} variantes
                </div>
              }

              <!-- Acciones Like + Compartir (espejo de .card-actions de
                   product-card). Top-right, aparecen on-hover / focus. -->
              <div class="card-actions">
                <app-button
                  variant="ghost"
                  size="sm"
                  customClasses="action-btn"
                  [class.active]="isInWishlist(dish.product?.id)"
                  [ariaLabel]="isInWishlist(dish.product?.id) ? 'Quitar de favoritos' : 'Agregar a favoritos'"
                  [ariaPressed]="isInWishlist(dish.product?.id)"
                  (clicked)="onWishlistClick($event, dish)"
                >
                  <app-icon slot="icon" name="heart" [size]="18" />
                </app-button>
                <app-button
                  variant="ghost"
                  size="sm"
                  customClasses="action-btn"
                  ariaLabel="Compartir plato"
                  (clicked)="onShareClick($event, dish)"
                >
                  <app-icon slot="icon" name="share" [size]="18" />
                </app-button>
              </div>

              @if (
                dish.is_available_now &&
                !dish.is_sold_out &&
                !tableContext.hideDineInPurchase()
              ) {
                <button
                  type="button"
                  class="dish-quick-btn"
                  [attr.aria-label]="quickLabel()"
                  [attr.aria-haspopup]="needsSelector(dish) ? 'dialog' : null"
                  [attr.aria-disabled]="quickAddBusy() ? 'true' : null"
                  [title]="quickLabel()"
                  (click)="onQuickAdd($event, dish)"
                >
                  <app-icon name="shopping-cart" [size]="17" />
                  <span class="dish-quick-label" aria-hidden="true">{{ quickLabel() }}</span>
                </button>
              }
            </div>
            <div class="dish-body">
              <h3 class="dish-name">{{ dish.product?.name }}</h3>
              @if (show_shipping_badge()) {
                <div class="shipping-badge">
                  <app-icon name="truck" [size]="12" />
                  <span>Envío disponible</span>
                </div>
              }
              <div class="dish-price">
                <span
                  class="price"
                  [class.sale-price]="dish.product?.is_on_sale"
                >
                  {{ dishPrice(dish) | currency }}
                </span>
                @if (dish.product?.is_on_sale && dish.product?.regular_final_price != null && dish.product.regular_final_price > dishPrice(dish)) {
                  <span class="original-price">
                    {{ dish.product.regular_final_price | currency }}
                  </span>
                }
              </div>
              @if (canViewDetail(dish)) {
                <a
                  class="detail-btn"
                  data-testid="dish-view-detail-btn"
                  [routerLink]="['/products', dish.product?.slug]"
                  [attr.aria-label]="'Ver detalle de ' + (dish.product?.name ?? 'el plato')"
                  title="Ver detalle"
                  (click)="$event.stopPropagation()"
                >
                  <app-icon name="eye" [size]="16" />
                </a>
              }
            </div>
          </article>
        </ng-template>

        <ng-template #sectionTpl let-section="section">
          <div class="carta-section">
            <h4 class="carta-section__name">{{ section.name }}</h4>
            <div class="dishes-grid">
              @for (dish of section.dishes; track dish.id) {
                <ng-container
                  [ngTemplateOutlet]="dishCard"
                  [ngTemplateOutletContext]="{ dish: dish }"
                />
              }
            </div>
          </div>
        </ng-template>

        @if (renderCartas().length) {
          @for (carta of renderCartas(); track carta.menu.id) {
            <div class="carta-block">
              <div class="carta-header">
                <h3 class="carta-name">{{ carta.menu.name }}</h3>
                <app-badge variant="success">Disponible ahora</app-badge>
              </div>
              @for (section of carta.sections; track section.id) {
                @if (section.eager) {
                  <ng-container
                    [ngTemplateOutlet]="sectionTpl"
                    [ngTemplateOutletContext]="{ section: section }"
                  />
                } @else {
                  <!-- Diferida: al acercarse con el scroll o a los 3 s. El
                       placeholder repite nombre, grilla y número de tarjetas
                       para que la altura no cambie al llegar el contenido. -->
                  @defer (on viewport; on timer(3s)) {
                    <ng-container
                      [ngTemplateOutlet]="sectionTpl"
                      [ngTemplateOutletContext]="{ section: section }"
                    />
                  } @placeholder {
                    <div
                      class="carta-section carta-section--placeholder"
                      aria-hidden="true"
                    >
                      <h4 class="carta-section__name">{{ section.name }}</h4>
                      <div class="dishes-grid">
                        @for (dish of section.dishes; track dish.id) {
                          <ng-container [ngTemplateOutlet]="dishSkeleton" />
                        }
                      </div>
                    </div>
                  }
                }
              }
            </div>
          }
          <div class="carta-cta">
            <app-button variant="outline" [routerLink]="['/cartas']">
              Ver nuestras cartas
            </app-button>
          </div>
        } @else if (fallbackMenu(); as fb) {
          <div class="carta-block carta-block--fallback">
            <div class="carta-header">
              <h3 class="carta-name">{{ fb.menu.name }}</h3>
              <app-badge variant="warning">
                Disponible {{ formatNext(fb.menu.next_available) }}
              </app-badge>
              @if (nextAvailableFor(fb.menu.next_available); as fbNext) {
                <app-next-available-notice [next]="fbNext" />
              }
            </div>
            <div class="dishes-grid">
              @for (dish of fb.dishes; track dish.id) {
                <ng-container
                  [ngTemplateOutlet]="dishCard"
                  [ngTemplateOutletContext]="{ dish: dish }"
                />
              }
            </div>
            <div class="carta-cta">
              <app-button variant="outline" [routerLink]="['/cartas']">
                Ver carta completa
              </app-button>
            </div>
          </div>
        }
      </section>
    }

    <!-- QUI-1290: selector de variantes / adiciones sin salir de la carta. -->
    @if (selectorSlug(); as slug) {
      <app-product-quick-view-modal
        [isOpen]="true"
        [productSlug]="slug"
        [addLabel]="quickLabel()"
        (closed)="selectorSlug.set(null)"
        (addedToCart)="onSelectorAdded()"
      />
    }

    <!-- Tarjeta esqueleto: misma proporción que .dish-card (imagen 1:1 +
         cuerpo con 2 líneas de nombre y precio; más alto si va el badge de
         envío) para que el cambio a la tarjeta real no mueva la página. -->
    <ng-template #dishSkeleton>
      <div
        class="dish-skeleton"
        [class.dish-skeleton--shipping]="show_shipping_badge()"
      >
        <div class="dish-skeleton__image"></div>
        <div class="dish-skeleton__body">
          <div class="dish-skeleton__line"></div>
          <div class="dish-skeleton__line dish-skeleton__line--short"></div>
        </div>
      </div>
    </ng-template>
  `,
  styles: [
    `
      .menus-section {
        padding: 0 1rem 1.25rem;
        max-width: 1200px;
        margin: 0 auto;
      }
      @media (min-width: 768px) {
        .menus-section {
          padding-bottom: 2rem;
        }
      }
      .section-header {
        text-align: center;
        margin-bottom: 1.75rem;
      }
      .section-header h2 {
        font-size: 1.75rem;
        font-weight: 700;
        margin: 0.25rem 0;
      }
      .section-header .subtitle {
        color: #6b7280;
        margin: 0;
      }
      .carta-block {
        margin-bottom: 2rem;
      }
      .carta-block:last-child,
      .carta-block:has(+ .carta-cta) {
        margin-bottom: 0;
      }
      .carta-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        margin-bottom: 1rem;
        flex-wrap: wrap;
      }
      .carta-name {
        font-size: 1.25rem;
        font-weight: 700;
        margin: 0;
      }
      .carta-cta {
        text-align: center;
        margin-top: 1rem;
      }
      .carta-section {
        margin-bottom: 1.5rem;
      }
      .carta-section:last-child {
        margin-bottom: 0;
      }
      .carta-section__name {
        font-size: var(--fs-md);
        font-weight: 700;
        color: var(--color-text-primary);
        margin: 0 0 0.75rem;
      }
      /* Esqueleto de sección diferida: misma grilla y proporciones que
         .dish-card (imagen 1:1 + cuerpo) para que el cambio a contenido real
         no mueva la página. */
      .dish-skeleton {
        display: flex;
        flex-direction: column;
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.18);
        overflow: hidden;
        background: var(--color-surface);
      }
      .dish-skeleton__image {
        aspect-ratio: 1;
        background: var(--color-background);
      }
      /* 2 líneas de nombre (~2.3rem) + precio (~1.8rem) + padding (~1.7rem). */
      .dish-skeleton__body {
        min-height: 5.85rem;
        padding: 0.82rem 0.85rem 0.9rem;
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
      }
      .dish-skeleton__line {
        height: 0.75rem;
        border-radius: 999px;
        background: var(--color-background);
      }
      .dish-skeleton__line--short {
        width: 45%;
      }
      /* + badge «Envío disponible» (~1.25rem con su separación). */
      .dish-skeleton--shipping .dish-skeleton__body {
        min-height: 7.1rem;
      }
      /* Espejo del grid canónico del ecommerce (.products-grid del home):
         mobile-first con 2 columnas fijas en móvil, escalando en desktop, para
         que las cards de carta se comporten igual que el resto de cards. */
      .dishes-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 1rem 0.75rem;
      }
      @media (min-width: 768px) {
        .dishes-grid {
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 1.5rem;
        }
      }
      @media (min-width: 1100px) {
        .dishes-grid {
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 2rem 1.75rem;
        }
      }
      @media (min-width: 1320px) {
        .dishes-grid {
          grid-template-columns: repeat(5, minmax(0, 1fr));
        }
      }

      /* --- dish-card: espejo visual de .product-card --- */
      .dish-card {
        position: relative;
        display: flex;
        flex-direction: column;
        height: 100%;
        background-color: var(--color-surface);
        border-radius: 8px;
        border: 1px solid rgba(148, 163, 184, 0.18);
        overflow: hidden;
        text-decoration: none;
        color: inherit;
        cursor: pointer;
        box-shadow: 0 1px 2px rgba(15, 23, 42, 0.035);
        -webkit-tap-highlight-color: transparent;
        transition:
          border-color 0.15s cubic-bezier(0.4, 0, 0.2, 1),
          background-color 0.15s cubic-bezier(0.4, 0, 0.2, 1),
          box-shadow 0.15s cubic-bezier(0.4, 0, 0.2, 1),
          transform 0.15s cubic-bezier(0.4, 0, 0.2, 1);
      }
      .dish-card:hover,
      .dish-card:focus-within {
        background-color: var(--color-background);
        box-shadow: 0 18px 38px -28px rgba(15, 23, 42, 0.5);
        transform: translateY(-2px);
        border-color: rgba(148, 163, 184, 0.34);
      }
      .dish-card:active {
        transform: scale(0.97);
      }
      .dish-card--off {
        opacity: 0.7;
      }
      /* F2 — Plato agotado: además de opacidad, anula el cursor y el transform
         de hover para comunicar "no comprable". Los botones internos (Like /
         Compartir) conservan su pointer-events porque 'card-actions' y los
         'app-button' restablecen su propio cursor. routerLink ya es null. */
      .dish-card--sold-out {
        cursor: default;
      }
      .dish-card--sold-out:hover {
        transform: none;
      }

      .dish-image {
        position: relative;
        aspect-ratio: 1;
        background: var(--color-background);
        overflow: hidden;
        border-bottom: 1px solid rgba(148, 163, 184, 0.12);
      }
      .dish-image img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: center;
        transition: transform 0.35s ease;
      }
      .dish-card:hover .dish-image img {
        transform: scale(1.025);
      }
      .dish-image__placeholder {
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 3rem;
        color: var(--color-text-muted);
        background: var(--color-background);
      }

      .dish-badge {
        position: absolute;
        top: 0.55rem;
        left: 0.55rem;
        z-index: 1;
      }

      /* QUI-1309: botón que cubre la tarjeta; los controles quedan encima. */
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
      }
      .card-hit:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.55);
        outline-offset: -2px;
      }
      .card-hit[aria-disabled='true'] {
        cursor: progress;
      }
      /* Las etiquetas sobre la imagen no reciben el toque: pasa a la tarjeta. */
      .dish-badge,
      .dish-variant-badge {
        pointer-events: none;
      }
      .dish-variant-badge {
        position: absolute;
        bottom: 0.58rem;
        left: 0.58rem;
        z-index: 1;
        padding: 0.24rem 0.48rem;
        border-radius: 999px;
        font-size: 10px;
        font-weight: var(--fw-semibold);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        background: rgba(var(--color-surface-rgb), 0.88);
        color: var(--color-text-primary);
        border: 1px solid rgba(148, 163, 184, 0.24);
      }

      .dish-quick-btn {
        position: absolute;
        right: 0.6rem;
        bottom: 0.6rem;
        z-index: 2;
        width: 36px;
        height: 36px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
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
      }
      .dish-card:hover .dish-quick-btn,
      .dish-quick-btn:focus-visible {
        opacity: 1;
        transform: translateY(0);
      }
      .dish-quick-btn:hover {
        color: var(--color-primary);
        background: var(--color-surface);
        border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
        transform: translateY(-1px) scale(1.02);
      }
      .dish-quick-btn:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.42);
        outline-offset: 2px;
      }
      .dish-quick-btn[aria-disabled='true'] {
        color: var(--color-text-secondary);
        cursor: not-allowed;
        filter: opacity(0.55);
      }

      .dish-body {
        position: relative;
        padding: 0.82rem 0.85rem 0.9rem;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 0.24rem;
      }
      /* QUI-1309: ojo «Ver detalle», siempre visible, abajo a la derecha. */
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
          border-color 0.15s ease;
      }
      .detail-btn:hover {
        color: var(--color-primary);
        border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
      }
      .detail-btn:focus-visible {
        outline: 2px solid rgba(var(--color-primary-rgb, 59, 130, 246), 0.42);
        outline-offset: 2px;
      }
      .dish-name {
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
      .dish-price {
        margin-top: auto;
        padding-top: 0.28rem;
        padding-right: 2.4rem;
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 0.35rem;
      }
      .dish-price .price {
        font-size: var(--fs-md);
        font-weight: var(--fw-bold);
        color: var(--color-text-primary);
      }
      .dish-price .price.sale-price {
        color: var(--color-success);
      }
      .dish-price .original-price {
        font-size: var(--fs-xs);
        color: var(--color-text-muted);
        text-decoration: line-through;
      }

      .card-actions {
        position: absolute;
        top: 0.55rem;
        right: 0.55rem;
        display: flex;
        flex-direction: column;
        gap: 0.38rem;
        z-index: 3;
        opacity: 0;
        transform: translateY(-4px);
        transition: opacity var(--transition-fast), transform var(--transition-fast);
      }
      .dish-card:hover .card-actions,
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
      }
      :host ::ng-deep .action-btn:hover {
        background: var(--color-surface) !important;
        color: var(--color-primary) !important;
      }
      :host ::ng-deep .action-btn.active {
        color: var(--color-error) !important;
        background: var(--color-error-light) !important;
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
      }
      .shipping-badge span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      @media (max-width: 480px) {
        .dish-quick-btn {
          opacity: 1;
          transform: translateY(0);
        }
        .card-actions {
          top: 0.45rem;
          right: 0.45rem;
          gap: 0.3rem;
          opacity: 1;
          transform: none;
        }
        .detail-btn {
          right: 0.45rem;
          bottom: 0.5rem;
          width: 30px;
          height: 30px;
        }
        .dish-price {
          padding-right: 2.1rem;
        }
      }

      /* QUI-1290: el círculo se expande en píldora con el texto (ancho + opacidad,
         sin empujar nada: el botón es absoluto). En computador por hover / foco de
         teclado; en celular cuando el plato está en el foco de la pantalla
         (directiva appViewFocus). */
      .dish-quick-btn {
        width: auto;
        min-width: 36px;
        max-width: calc(100% - 1.2rem);
        padding: 0 9px;
        font-size: var(--fs-xs, 0.75rem);
        font-weight: var(--fw-semibold, 600);
        line-height: 1;
        white-space: nowrap;

        app-icon {
          flex-shrink: 0;
        }
      }

      .dish-card:hover .dish-quick-btn,
      .dish-card:focus-within .dish-quick-btn {
        opacity: 1;
        transform: translateY(0);
        color: var(--color-primary, #2f6f4e);
        border-color: rgba(var(--color-primary-rgb, 59, 130, 246), 0.32);
      }

      .dish-quick-label {
        display: inline-block;
        max-width: 0;
        margin-left: 0;
        opacity: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        transition:
          max-width 0.22s ease,
          margin-left 0.22s ease,
          opacity 0.18s ease;
      }

      .dish-card:hover .dish-quick-label,
      .dish-card:focus-within .dish-quick-label {
        max-width: 11rem;
        margin-left: 0.4rem;
        opacity: 1;
      }

      @media (hover: none), (pointer: coarse) {
        .dish-quick-btn {
          opacity: 1;
          transform: none;
        }

        .dish-card.is-view-focus .dish-quick-label {
          max-width: 11rem;
          margin-left: 0.4rem;
          opacity: 1;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .dish-quick-btn,
        .dish-quick-label {
          transition: none;
        }
      }

      /* Sin animación: en celular la píldora queda visible directo. */
      @media (prefers-reduced-motion: reduce) and (hover: none),
        (prefers-reduced-motion: reduce) and (pointer: coarse) {
        .dish-quick-label {
          max-width: 11rem;
          margin-left: 0.4rem;
          opacity: 1;
        }
      }

      /* QUI-1290: la píldora expandida ocupa la fila inferior; la etiqueta
         «N variantes» se desvanece mientras tanto para no quedar tapada. */
      .dish-variant-badge {
        transition: opacity 0.18s ease;
      }

      .dish-card:hover .dish-variant-badge,
      .dish-card:focus-within .dish-variant-badge {
        opacity: 0;
      }

      @media (hover: none), (pointer: coarse) {
        .dish-card.is-view-focus .dish-variant-badge {
          opacity: 0;
        }

        /* Tarjetas angostas (2 columnas en celular): píldora más compacta para que
           el texto completo quepa sin cortarse. */
        .dish-quick-btn {
          max-width: calc(100% - 0.9rem);
          padding: 0 8px;
          font-size: 0.6875rem;
        }

        .dish-card.is-view-focus .dish-quick-label {
          margin-left: 0.3rem;
        }
      }

      /* Sin animación en celular la píldora está siempre abierta: la etiqueta sube
         sobre la fila de la píldora y queda visible. */
      @media (prefers-reduced-motion: reduce) and (hover: none),
        (prefers-reduced-motion: reduce) and (pointer: coarse) {
        .dish-variant-badge,
        .dish-card:hover .dish-variant-badge,
        .dish-card:focus-within .dish-variant-badge,
        .dish-card.is-view-focus .dish-variant-badge {
          bottom: calc(0.6rem + 36px + 0.35rem);
          opacity: 1;
        }

        .dish-quick-label {
          margin-left: 0.3rem;
        }
      }
    `,
  ],
})
export class MenusShowcaseComponent implements OnInit {
  readonly title = input<string>('');
  readonly subtitle = input<string>('');
  /** Tope de platos del aviso «sin carta disponible ahora» (fallback). La
   *  carta disponible se muestra completa (QUI-1291). */
  readonly limit = input<number>(8);
  /** Muestra el badge "Envío disponible" en cada plato (espejo del input
   *  homónimo de <app-product-card>). Lo provee el home desde el store setting. */
  readonly show_shipping_badge = input<boolean>(false);

  /** Igual que <app-product-card>: el toggle pasa por el home para preservar
   *  el gate de auth (openLoginModal) y los toasts. El estado de fill del
   *  corazón se lee del WishlistService compartido (suscripción abajo). */
  readonly toggle_wishlist = output<EcommerceProduct>();
  readonly share = output<EcommerceProduct>();

  private readonly catalogService = inject(CatalogService);
  private readonly cartService = inject(CartService);
  private readonly productOptions = inject(EcommerceProductOptionsService);
  /** QR-mode-aware visibility (Step 7) — consumed by the dish-quick-btn
   *  template to hide purchase CTAs when the active scan mode forbids it. */
  protected readonly tableContext = inject(TableContextService);
  private readonly wishlistService = inject(WishlistService);
  private readonly toastService = inject(ToastService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  /** QUI-1290: slug del plato cuyo selector de variantes/adiciones está abierto. */
  readonly selectorSlug = signal<string | null>(null);

  /** «Agregar a mi cuenta» en mesa QR; si no, «Agregar a la orden». */
  quickLabel(): string {
    if (this.tableContext.isOpenTab()) return 'Agregar a mi cuenta';
    return ADD_TO_ORDER_LABEL;
  }

  /**
   * QUI-1309: un agregado de la tienda va en camino; un segundo toque (doble
   * toque en el celular) no agrega otra vez.
   */
  readonly addingToCart = signal(false);

  /** Un plato se está enviando (tienda o mesa): los demás botones rápidos esperan. */
  quickAddBusy(): boolean {
    if (this.addingToCart()) return true;
    return this.tableContext.isOpenTab() && this.tableContext.isAddingOrder();
  }

  /**
   * QUI-1309: tocar la tarjeta agrega el plato (mismo criterio que el botón).
   * En la cuenta de mesa por QR no: ahí agregar envía el plato a la cuenta (y
   * a cocina) sin que el comensal pueda quitarlo, así que el toque abre el
   * detalle y agregar sigue siendo el botón «Agregar a mi cuenta».
   */
  canQuickAdd(item: MenuItem): boolean {
    return (
      !!item.product &&
      item.is_available_now &&
      !item.is_sold_out &&
      !this.tableContext.hideDineInPurchase() &&
      !this.tableContext.isOpenTab()
    );
  }

  /** QUI-1309: el detalle se abre con el ojo; un plato agotado no lo ofrece (como antes). */
  canViewDetail(item: MenuItem): boolean {
    return !item.is_sold_out && !!item.product?.slug;
  }

  /** Nombre accesible del botón que cubre la tarjeta. */
  dishCardLabel(item: MenuItem): string {
    const name = item.product?.name ?? 'el plato';
    return this.canQuickAdd(item)
      ? `${this.quickLabel()}: ${name}`
      : `Ver detalle de ${name}`;
  }

  /**
   * QUI-1309: tocar la tarjeta hace lo mismo que el botón de agregar. En la
   * cuenta de mesa por QR, o si el plato no se puede agregar (fuera de
   * horario, mesa sin compra en línea), abre el detalle como antes.
   */
  onCardClick(event: Event, item: MenuItem): void {
    if (this.canQuickAdd(item)) {
      this.onQuickAdd(event, item);
      return;
    }
    this.onViewDetail(event, item);
  }

  /** QUI-1309: el ojo abre la vista de detalle completa. */
  onViewDetail(event: Event, item: MenuItem): void {
    this.stopCardNav(event);
    const slug = item.product?.slug;
    if (!slug || item.is_sold_out) return;
    this.router.navigate(['/products', slug]);
  }

  /** El plato tiene algo que elegir antes de agregarse. */
  needsSelector(item: MenuItem): boolean {
    return (
      !!item.product &&
      (!!item.product.has_variants ||
        this.productOptions.hasOptions(item.product.id))
    );
  }

  /** El selector ya agregó (mesa o carrito); solo se confirma. */
  onSelectorAdded(): void {
    this.selectorSlug.set(null);
    if (!this.tableContext.isOpenTab()) this.confirmAdded();
  }

  private confirmAdded(): void {
    this.toastService.success('Plato agregado a la orden');
  }

  private readonly menus = signal<PublicMenu[]>([]);
  /** true hasta que responde `/menus` (o falla): se pinta el esqueleto. */
  readonly is_loading = signal(true);
  protected readonly loading_skeletons = Array.from(
    { length: LOADING_SKELETON_CARDS },
    (_, i) => i,
  );
  /** Store-local "now" decomposition from the backend response (NOT a client
   * clock) — used to compute the next-available delta for the fallback carta. */
  private readonly now = signal<{
    day_of_week: number;
    minutes: number;
  } | null>(null);

  /** Store IANA timezone, used to compute the human "Vuelve el Sábado a las
   *  08:00" labels. Comes from the `/ecommerce/catalog/menus` response so
   *  we don't depend on TenantFacade being ready. */
  private readonly storeTimezone = signal<string | null>(null);

  /** Product_ids actualmente en favoritos — fuente de verdad compartida con
   *  el home vía WishlistService (signal singleton). Alimenta el fill del
   *  corazón del dish-card sin que el padre pase `in_wishlist` por plato. */
  private readonly wishlist_ids = signal<Set<number>>(new Set());

  /**
   * Cartas disponibles ahora, completas y agrupadas por sección (QUI-1291):
   * cada sección con sus platos disponibles, sin tope. Quedan `eager` las
   * primeras secciones (contadas a lo largo de las cartas mostradas) mientras
   * no pasen de `EAGER_SECTIONS` secciones ni de `EAGER_DISHES` platos
   * acumulados (la primera siempre); desde la primera diferida, el resto
   * también se difiere para conservar el orden. Solo se incluyen secciones y cartas
   * con ≥1 plato disponible (los platos fuera de horario siguen ocultos en el
   * home, como antes).
   */
  readonly renderCartas = computed<AvailableCartaBlock[]>(() => {
    const out: AvailableCartaBlock[] = [];
    let eager_sections = 0;
    let eager_dishes = 0;
    let deferring = false;
    for (const menu of this.menus()) {
      if (!menu.is_available_now) continue;
      const sections: CartaSectionBlock[] = [];
      for (const section of menu.sections ?? []) {
        const dishes = (section.items ?? []).filter(
          (item) => !!item.product && item.is_available_now,
        );
        if (dishes.length === 0) continue;
        const eager =
          !deferring &&
          eager_sections < EAGER_SECTIONS &&
          (eager_sections === 0 ||
            eager_dishes + dishes.length <= EAGER_DISHES);
        if (eager) {
          eager_sections++;
          eager_dishes += dishes.length;
        } else {
          deferring = true;
        }
        sections.push({ id: section.id, name: section.name, dishes, eager });
      }
      if (sections.length === 0) continue;
      out.push({ menu, sections });
    }
    return out;
  });

  /**
   * Cuando ninguna carta está disponible ahora, la carta activa con el
   * `next_available` de menor delta global (fórmula idéntica a
   * `nextAvailableWindow` del backend, computada en cliente con el `now` de
   * la respuesta). `dishes` son todos los platos de esa carta (off-schedule)
   * para listarlos deshabilitados en el preview. Null si no hay `now` o no
   * hay cartas con `next_available`.
   */
  readonly fallbackMenu = computed<CartaBlock | null>(() => {
    if (this.renderCartas().length > 0) return null;
    const now = this.now();
    if (!now) return null;
    const cap = this.limit();
    let best: { block: CartaBlock; delta: number } | null = null;
    for (const menu of this.menus()) {
      if (!menu.is_active) continue;
      const na = menu.next_available;
      if (!na) continue;
      const delta = this.deltaToNext(na, now);
      const dishes: MenuItem[] = [];
      for (const section of menu.sections ?? []) {
        for (const item of section.items ?? []) {
          if (!item.product) continue;
          dishes.push(item);
        }
      }
      if (dishes.length === 0) continue;
      const block: CartaBlock = { menu, dishes: dishes.slice(0, cap) };
      if (!best || delta < best.delta) best = { block, delta };
    }
    return best ? best.block : null;
  });

  readonly showFallback = computed(
    () => this.renderCartas().length === 0 && this.fallbackMenu() !== null,
  );

  ngOnInit(): void {
    this.catalogService
      .getMenus()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.now.set(res.data?.now ?? null);
          this.storeTimezone.set(res.data?.store_timezone ?? null);
          this.menus.set(res.data?.menus ?? []);
          this.is_loading.set(false);
        },
        error: () => {
          this.now.set(null);
          this.storeTimezone.set(null);
          this.menus.set([]);
          this.is_loading.set(false);
        },
      });

    // Fuente de verdad compartida con el home: el WishlistService expone el
    // estado via `wishlist$` (toObservable de su signal). Mantener un Set de
    // product_ids para el fill del corazón del dish-card.
    this.wishlistService.wishlist$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((wishlist) => {
        const ids = new Set<number>(
          (wishlist?.items ?? []).map((i) => i.product_id),
        );
        this.wishlist_ids.set(ids);
      });
  }

  /**
   * Delta en minutos hasta la próxima apertura de una carta, replicando
   * `nextAvailableWindow` del backend (`catalog.service.ts:1336-1339`):
   * `dayDiff = (na.day_of_week - now.day_of_week + 7) % 7`,
   * `delta = dayDiff*1440 + (start - now.minutes)`, wrap semanal si <= 0.
   */
  private deltaToNext(
    na: MenuNextAvailable,
    now: { day_of_week: number; minutes: number },
  ): number {
    const [h, m] = na.start_time.split(':').map(Number);
    const start = h * 60 + m;
    const dayDiff = (na.day_of_week - now.day_of_week + 7) % 7;
    let delta = dayDiff * 1440 + (start - now.minutes);
    if (delta <= 0) delta += 7 * 1440; // 10080
    return delta;
  }

  dishPrice(item: MenuItem): number {
    const p = item.product;
    if (!p) return 0;
    return p.final_price ?? (p.is_on_sale && p.sale_price != null ? p.sale_price : p.base_price);
  }

  /** Formatea `{día} HH:mm` a partir de un `MenuNextAvailable` (o "pronto"). */
  formatNext(na: MenuNextAvailable | null): string {
    if (!na) return 'pronto';
    const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const day = days[na.day_of_week] ?? '';
    return `${day} ${na.start_time}`.trim();
  }

  /**
   * Builds the structured payload expected by `<app-next-available-notice>` for
   * a dish, menu or section. Returns null when `next_available` is missing or
   * malformed (the notice block renders nothing in that case).
   */
  nextAvailableFor(na: MenuNextAvailable | null): NextAvailableDetailed | null {
    return formatNextAvailableDetailed(na, this.storeTimezone(), new Date());
  }

  /** Stops the wrapping card `<a>` from navigating when interacting with buy controls. */
  stopCardNav(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
  }

  /** Fill del corazón — lee del WishlistService compartido. */
  isInWishlist(product_id: number | undefined): boolean {
    return product_id != null && this.wishlist_ids().has(product_id);
  }

  /** Toggle favoritos — delega al home (gate de auth + toasts). Espejo del
   *  `onWishlistClick` de product-card, que emite `toggle_wishlist`. */
  onWishlistClick(event: Event, item: MenuItem): void {
    this.stopCardNav(event);
    const product = this.toEcommerceProduct(item);
    if (product) this.toggle_wishlist.emit(product);
  }

  /** Compartir — delega al home (abre el share-modal con el producto). Espejo
   *  del `onShareClick` de product-card. */
  onShareClick(event: Event, item: MenuItem): void {
    this.stopCardNav(event);
    const product = this.toEcommerceProduct(item);
    if (product) this.share.emit(product);
  }

  /** Construye un EcommerceProduct mínimo a partir del MenuItemProduct del
   *  plato — suficiente para el share-modal (name, slug, image_url, final_price)
   *  y para el toggle de wishlist (id). `MenuItemProduct` es un subset de
   *  `EcommerceProduct`, así que rellenamos los campos que el endpoint de
   *  cartas no devuelve con defaults seguros (sin inventario/marca). */
  private toEcommerceProduct(item: MenuItem): EcommerceProduct | null {
    const p = item.product;
    if (!p) return null;
    const on_sale = !!p.is_on_sale && p.sale_price != null;
    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      description: null,
      base_price: p.base_price,
      sale_price: p.sale_price ?? undefined,
      is_on_sale: on_sale,
      sku: null,
      stock_quantity: null,
      available_stock: null,
      is_available: item.is_available_now && !item.is_sold_out,
      final_price: on_sale ? p.sale_price! : p.base_price,
      image_url: p.image_url,
      brand: null,
      categories: [],
      variant_count: p.variant_count,
    };
  }

  /** Quick action del dish-card (espejo del quick-cart-btn de product-card):
   * los platos con variantes enrutan al detalle para elegir opción (el carrito
   * los rechaza sin `product_variant_id`); los platos simples se agregan con
   * qty fija de 1 — al carrito ecommerce, o a la mesa en sesión dine-in open_tab. */
  onQuickAdd(event: Event, item: MenuItem): void {
    this.stopCardNav(event);
    if (this.quickAddBusy()) return;
    if (!item.is_available_now || item.is_sold_out) return;
    if (
      item.product &&
      (item.product.has_variants ||
        this.productOptions.hasOptions(item.product.id))
    ) {
      // QUI-1290: el selector se abre aquí, sin ir al detalle.
      const slug = item.product?.slug;
      if (slug) this.selectorSlug.set(slug);
      return;
    }
    this.addToCartOrTab(item);
  }

  /** Adds a non-variant dish (qty=1) to the cart — or, in a dine-in `open_tab`
   * session, straight to the diner's table tab. Backend rejects off-schedule
   * dishes (422 MENU_ITEM_NOT_AVAILABLE_NOW), so the button is already gated
   * by `is_available_now`; this is a defensive guard. The mesa-vs-cart
   * chokepoint + mesa success/error toast live in `cartService.addProduct`
   * (D3); this method only adds the cart-path success toast here. */
  private addToCartOrTab(item: MenuItem): void {
    const product = item.product;
    if (!product || !item.is_available_now) return;
    const qty = 1;
    const isMesa = this.tableContext.isOpenTab();
    const result = this.cartService.addProduct(product.id, qty);
    if (isMesa) {
      // Sin suscripción el POST no sale. `addProduct` ya avisa éxito y error.
      if (result) result.subscribe();
      return;
    }
    const done = () => this.confirmAdded();
    if (result) {
      this.addingToCart.set(true);
      result.pipe(finalize(() => this.addingToCart.set(false))).subscribe({
        next: done,
        error: (err) => this.toastService.error(parseApiError(err).userMessage),
      });
    } else if (!this.tableContext.isActive()) {
      // Invitado: el carrito local se actualiza en el acto. Con mesa activa
      // sin cuenta abierta `addProduct` no agrega nada: no se confirma.
      done();
    }
  }
}
