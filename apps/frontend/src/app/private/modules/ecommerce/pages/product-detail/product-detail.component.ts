import {
  Component,
  ChangeDetectionStrategy,
  OnInit,
  inject,
  DestroyRef,
  signal,
  computed,
  model,
  effect,
} from '@angular/core';
import { CommonModule, Location } from '@angular/common';
import { RouterModule, ActivatedRoute, Router } from '@angular/router';
import {
  FormsModule,
  ReactiveFormsModule,
  FormBuilder,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import {
  CatalogService,
  ProductDetail,
  ProductVariantDetail,
  EcommerceProduct,
  CatalogQuery,
  SaleUnitOption,
  formatMenuNextAvailable,
} from '../../services/catalog.service';
import { SaleUnitSelectorComponent } from '../../components/sale-unit-selector/sale-unit-selector.component';
import {
  EMPTY_OPTION_STATE,
  ProductOptionSelectorComponent,
  ProductOptionSelectorState,
} from '../../components/product-option-selector/product-option-selector.component';
import { formatNextAvailableDetailed } from '../../services/next-available.util';
import { NextAvailableNoticeComponent } from '../../components/next-available-notice';
import { AddProductOptions, CartService } from '../../services/cart.service';
import { StoreUiService } from '../../services/store-ui.service';
import { EcommerceReviewsService } from '../../services/reviews.service';
import { TableContextService } from '../../services/table-context.service';
import { PromotionsAnalyticsService } from '../../services/promotions-analytics.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { ProductCarouselComponent } from '../../components/product-carousel';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import { ProductQuickViewModalComponent } from '../../components/product-quick-view-modal';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { ImageLightboxComponent } from '../../../../../shared/components/image-lightbox/image-lightbox.component';
import { ShareModalComponent } from '../../components/share-modal/share-modal.component';
import {
  PriceResolverService,
  resolvePackSize,
} from '../../../../../shared/services/pricing';
import { prepMinutesOrNull } from '../../../../../public/ecommerce/components/storefront/storefront.component';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import {
  PromotionStackComponent,
  PromotionStackItem,
} from '../../../../../shared/components/promotion-stack/promotion-stack.component';
// F-225 (ADR-16): mismo kernel de dinero que `pos-cart.service.ts` — ver
// `apps/frontend/tsconfig.app.json` (`paths`). `Math.abs(diff) > 0.01`
// tolera EXACTAMENTE 1 centavo; la traducción fiel es
// `differsByAtLeastCents(a, b, 2)`, no el umbral por defecto (1).
import { differsByAtLeastCents } from '@money-kernel/money-compare';
import { formatDurationUnit } from '../../../../../shared/utils/duration-unit.util';
import { isBookedPlan } from '../../../../../shared/utils/plan-quote.util';
import { isBookableService, productDetailCtaLabels } from '../../utils/service-booking-cta.util';
import { isOrderFlowRoute } from '../../utils/store-order-flow.util';
import { StoreSeoService, productPageSeo } from '../../services/store-seo';
import { PlanPublicInfoComponent } from '../../components/plan-public-info/plan-public-info.component';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY, coverWidth, productImageSizes } from '../../../../../shared/utils/image-sizes.util';

@Component({
  selector: 'app-product-detail',
  standalone: true,
  imports: [
    AppImageDirective,
    CommonModule,
    RouterModule,
    FormsModule,
    ReactiveFormsModule,
    ProductCarouselComponent,
    SpinnerComponent,
    ProductQuickViewModalComponent,
    IconComponent,
    ButtonComponent,
    BadgeComponent,
    ImageLightboxComponent,
    ShareModalComponent,
    EmptyStateComponent,
    CurrencyPipe,
    NextAvailableNoticeComponent,
    SaleUnitSelectorComponent,
    PromotionStackComponent,
    ProductOptionSelectorComponent,
    PlanPublicInfoComponent,
  ],
  template: `
    <div class="product-detail-page" [attr.data-currency]="currencyCode()">
      @if (isLoading()) {
        <div class="loading-state">
          <app-spinner
            size="xl"
            text="Cargando producto..."
            [center]="true"
          ></app-spinner>
        </div>
      } @else if (product(); as p) {
        <div class="product-container">
          <!-- Breadcrumbs Compact -->
          <nav class="breadcrumbs">
            <a routerLink="/catalog">Catálogo</a>
            @if (p.categories && p.categories.length > 0) {
              <app-icon name="chevron-right" [size]="10" />
              <span>{{ p.categories[0].name }}</span>
            }
          </nav>

          <!-- Main Product Layout -->
          <div class="product-main-grid">
            <!-- Gallery -->
            <div class="product-gallery">
              <div class="main-image-wrapper">
                <button
                  type="button"
                  class="main-image-btn"
                  aria-label="Ampliar imagen"
                  (click)="openImageZoom()"
                >
                  <img
                    [appImage]="activeImageUrl() || p.image_url"
                    [imageSizes]="activeImageSizes()"
                    [display]="mainImageDisplay()"
                    [priority]="true"
                    [alt]="p.name"
                    class="main-image"
                  />
                  <span class="zoom-hint" aria-hidden="true">
                    <app-icon name="search" [size]="16" />
                  </span>
                </button>
              </div>
              @if (p.images && p.images.length > 1) {
                <div class="thumbnail-list">
                  @for (img of p.images; track img.id) {
                    <button
                      type="button"
                      class="thumbnail"
                      [class.active]="activeImageUrl() === img.image_url"
                      (click)="setActiveImage(img.image_url)"
                      (keydown.enter)="
                        setActiveImage(img.image_url); $event.preventDefault()
                      "
                      (keydown.space)="
                        setActiveImage(img.image_url); $event.preventDefault()
                      "
                    >
                      <img
                        [appImage]="img.image_url"
                        [imageSizes]="img.image_url_sizes"
                        [display]="imageDisplay.thumb"
                        [alt]="p.name"
                      />
                    </button>
                  }
                </div>
              }
            </div>

            <!-- Info Panel Minimalist -->
            <div class="product-info-panel">
              <!-- Marca + estado de stock: una sola fila de chips -->
              <div class="brand-line">
                @if (p.brand) {
                  <span class="brand-name">{{ p.brand.name }}</span>
                }
                <div class="stock-minimal">
                  @if (isOffSchedule()) {
                    <app-badge variant="warning">
                      Disponible {{ formatNextAvailable() }}
                    </app-badge>
                    @if (nextAvailableDetailed(); as nextInfo) {
                      <app-next-available-notice [next]="nextInfo" />
                    }
                  } @else if (isService()) {
                    <span class="s-dot service"></span>
                    <span class="s-text">Servicio disponible</span>
                  } @else if (isOnDemand()) {
                    <span class="s-dot on-demand"></span>
                    <span class="s-text">{{
                      product()?.stock_hidden ? 'Disponible' : 'Disponible bajo pedido'
                    }}</span>
                  } @else if (displayStock() === 0) {
                    <span class="s-dot err"></span>
                    <span class="s-text">Agotado</span>
                  } @else if (displayStock() <= 5) {
                    <span class="s-dot warn"></span>
                    <!-- Con una presentación empaquetada el contador está en
                         PAQUETES; decir "unidades" ahí engañaría al comprador. -->
                    <span class="s-text">{{
                      packSize() > 1 ? 'Pocos paquetes' : 'Pocas unidades'
                    }}</span>
                  } @else {
                    <span class="s-dot"></span>
                    <span class="s-text">En stock</span>
                  }
                </div>
              </div>

              <h1 class="product-title">{{ p.name }}</h1>

              @if (prepMinutes(p.preparation_time_minutes); as prepMins) {
                <div
                  class="prep-line flex items-center gap-1 text-sm text-text-muted my-1"
                  title="Tiempo de preparación"
                >
                  <app-icon name="clock" [size]="14" />
                  <span>~{{ prepMins }} min de preparación</span>
                </div>
              }

              <!-- Service Info Section -->
              @if (p.product_type === 'service') {
                <div class="service-info-section">
                  <span class="service-badge-detail">Servicio</span>
                  <div class="service-details">
                    @if (p.service_duration_minutes) {
                      <div class="service-detail-item">
                        <app-icon name="clock" [size]="14" />
                        <span>{{ durationLabel(p) }}</span>
                      </div>
                    }
                    @if (p.service_modality) {
                      <div class="service-detail-item">
                        <app-icon
                          [name]="
                            p.service_modality === 'virtual'
                              ? 'monitor'
                              : p.service_modality === 'hybrid'
                                ? 'repeat'
                                : 'map-pin'
                          "
                          [size]="14"
                        />
                        <span>{{
                          p.service_modality === 'virtual'
                            ? 'Virtual'
                            : p.service_modality === 'hybrid'
                              ? 'Híbrido'
                              : 'Presencial'
                        }}</span>
                      </div>
                    }
                    @if (p.requires_booking) {
                      <div class="service-detail-item">
                        <app-icon name="calendar-check" [size]="14" />
                        <span>Requiere reserva previa</span>
                      </div>
                    }
                  </div>
                </div>
              }

              <!-- QUI-1060 F2: un plan se cotiza por tamaño de grupo, no por cantidad. -->
              @if (!isPlan()) {
              <div class="price-section flex flex-col gap-2 my-2">
                <div class="price-qty-row">
                  <div class="price-line flex items-baseline flex-wrap gap-2">
                    @if (displayPriceLabel(); as label) {
                      <span class="text-sm text-text-muted font-medium mr-1">{{
                        label
                      }}</span>
                    }
                    @if (p.rental_pricing_mode === 'station_rate') {
                      <!-- A station rental is priced by the time slot it books (S18): no catalog price. -->
                      <span class="current-price text-xl md:text-2xl font-extrabold text-text-primary">Precio según horario</span>
                    } @else {
                      <span class="current-price text-2xl md:text-3xl font-extrabold text-text-primary">
                        {{ (hasActiveDiscount() ? effectiveUnitPrice() : currentUnitPrice()) | currency }}
                      </span>
                    }
                    @if (selectedPresentation(); as unit) {
                      <span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                        / {{ unit.name }}
                      </span>
                    } @else if (product()?.price_unit; as priceUnit) {
                      <span class="text-sm text-text-muted font-medium ml-1">{{
                        priceUnit.label
                      }}</span>
                    }
                    @if (hasActiveDiscount() || directSaleComparePrice() !== null) {
                      <span
                        class="original-price text-base text-text-muted line-through opacity-70 ml-1"
                      >
                        {{ (hasActiveDiscount() ? currentUnitPrice() : directSaleComparePrice()) | currency }}
                      </span>
                    }
                    @if (hasActiveDiscount() && activePromoDiscount()?.type === 'percentage') {
                      <span class="savings-pill inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full bg-emerald-500 text-white shadow-xs">
                        -{{ activePromoDiscount()?.value }}% OFF
                      </span>
                    }
                      @if (p.avg_rating) {
                        <div class="rating-line">
                          <div class="stars">
                            @for (s of [1, 2, 3, 4, 5]; track s) {
                              <app-icon
                                name="star"
                                [size]="14"
                                [class]="
                                  s <= p.avg_rating
                                    ? 'text-warning fill-warning'
                                    : 'text-gray-300'
                                "
                              />
                            }
                          </div>
                        <span class="count">({{ p.review_count }})</span>
                      </div>
                    }
                  </div>
                  @if (!hideDineInPurchase()) {
                    <!-- La cantidad cuenta PAQUETES de la presentación; el hint
                         "= N u." sólo informa, no multiplica dinero. -->
                    <div class="qty-stepper">
                      <div
                        class="inline-flex items-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]"
                      >
                        <button
                          type="button"
                          class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-l-lg text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                          [disabled]="quantity() <= 1"
                          aria-label="Disminuir cantidad"
                          (click)="decQuantity()"
                        >
                          <app-icon name="minus" [size]="14"></app-icon>
                        </button>
                        <span
                          class="min-w-[2rem] px-1 text-center text-sm font-semibold tabular-nums text-slate-900"
                          aria-live="polite"
                          >{{ quantity() }}</span
                        >
                        <button
                          type="button"
                          class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-r-lg text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                          [disabled]="quantity() >= quantityMax()"
                          aria-label="Aumentar cantidad"
                          (click)="incQuantity()"
                        >
                          <app-icon name="plus" [size]="14"></app-icon>
                        </button>
                      </div>
                      @if (packSize() > 1) {
                        <span class="qty-hint">= {{ quantity() * packSize() }} u.</span>
                      }
                    </div>
                  }
                </div>

                <!-- Dynamic Live Total & Savings breakdown when quantity > 1 or discount is active -->
                @if ((quantity() > 1) || hasActiveDiscount()) {
                  <div class="total-breakdown-card p-3 rounded-xl bg-surface border border-border/70 flex items-center justify-between gap-3 shadow-xs">
                    <div class="flex flex-col">
                      <span class="text-xs text-text-secondary font-medium">
                        Total por {{ quantity() }} {{ quantity() === 1 ? (selectedPresentation()?.name || 'unidad') : (selectedPresentation()?.name ? quantity() + ' ' + selectedPresentation()?.name : 'unidades') }}:
                      </span>
                      <div class="flex items-baseline gap-2">
                        <span class="text-xl font-bold text-[color:var(--vx-primary-text,var(--color-primary))]">
                          {{ totalFinalPrice() | currency }}
                        </span>
                        @if (hasActiveDiscount()) {
                          <span class="text-xs text-text-muted line-through">
                            {{ totalUndiscountedPrice() | currency }}
                          </span>
                        }
                      </div>
                    </div>

                    @if (hasActiveDiscount()) {
                      <div class="flex flex-col items-end">
                        <span class="text-[11px] font-bold uppercase tracking-wider text-emerald-600">
                          🎉 ¡Ahorro Aplicado!
                        </span>
                        <span class="text-sm font-extrabold text-emerald-600">
                          -{{ totalSavingsAmount() | currency }}
                        </span>
                      </div>
                    }
                  </div>
                }

                @if (
                  product()?.active_promotion?.quantity_tiers?.length ||
                  product()?.active_promotion?.badge_label
                ) {
                  <div class="promotion-ladder-wrap mt-1">
                    <app-promotion-stack
                      mode="expanded-cards"
                      [items]="expandedTierItems()"
                      [currentQuantity]="quantity()"
                      [unitsPerPackage]="packSize()"
                      [ariaLabel]="'Niveles de descuento por cantidad'"
                      data-testid="detail-promo-tier-ladder"
                      (promotionViewed)="onPromotionViewed($event)"
                      (promotionIntent)="onPromotionIntent($event)"
                      (tierSelected)="quantity.set($event.package_quantity)"
                    />
                  </div>
                }
              </div>
              } @else {
              <!-- Plan: precio y botón «Agendar» (a /book/:id); la ficha del plan va abajo. -->
              <div class="price-section flex flex-col gap-3 my-2" data-testid="plan-price-section">
                <span class="current-price text-2xl md:text-3xl font-extrabold text-text-primary" data-testid="plan-price">
                  {{ currentUnitPrice() | currency }}
                </span>
                <div class="buy-now-slot">
                  <app-button
                    variant="primary"
                    size="md"
                    [fullWidth]="true"
                    customClasses="btn-buy-now"
                    data-testid="plan-book-button"
                    (clicked)="onBookPlan(p)"
                  >
                    Agendar
                  </app-button>
                </div>
              </div>
              }

              <!-- Presentaciones de venta (multitarifa).
                   Por la regla QUI-648 un producto tiene presentaciones O
                   variantes, nunca ambas, así que este selector y el de
                   variantes de abajo no coexisten jamás: no hay convivencia
                   que diseñar. -->
              @if (hasSaleUnitChoice()) {
                <div class="options-group">
                  <label class="attr-group-label">Presentación</label>
                  <app-sale-unit-selector
                    [options]="saleUnits()"
                    [selectedTierId]="selectedTierId()"
                    (selectedTierIdChange)="onSaleUnitChange($event)"
                  />
                </div>
              }

              <!-- Options: Attribute-based groups -->
              @if (hasAttributeGroups()) {
                <div class="options-group">
                  @for (group of attributeGroups(); track group.name) {
                    <div class="attr-group">
                      <label class="attr-group-label">{{ group.name }}</label>
                      <div class="variants-btns">
                        @for (val of group.values; track val) {
                          <app-button
                            [variant]="
                              selectedAttributes()[group.name] === val
                                ? 'primary'
                                : 'outline'
                            "
                            size="sm"
                            customClasses="v-btn"
                            [disabled]="
                              !getAvailableValues(group.name).includes(val)
                            "
                            (clicked)="selectAttributeValue(group.name, val)"
                          >
                            {{ val }}
                            @if (
                              getPriceDiffForValue(group.name, val);
                              as diff
                            ) {
                              <span class="text-[10px] ml-1 opacity-80">
                                ({{ diff > 0 ? '+' : '' }}{{ diff | currency }})
                              </span>
                            }
                          </app-button>
                        }
                      </div>
                    </div>
                  }
                </div>
              } @else if (p.variants && p.variants.length > 0) {
                <!-- Fallback: flat variant buttons for products without attribute groups -->
                <div class="options-group">
                  <div class="variants-btns">
                    @for (v of p.variants; track v.id) {
                      <app-button
                        [variant]="
                          selectedVariantId() === v.id ? 'primary' : 'outline'
                        "
                        size="sm"
                        customClasses="v-btn"
                        [disabled]="!isVariantAvailable(v)"
                        (clicked)="selectVariant(v)"
                      >
                        {{ v.name }}
                        @if (v.final_price > variantBasePrice()) {
                          <span class="text-[10px] ml-1 opacity-80">
                            (+{{ v.final_price - variantBasePrice() | currency }})
                          </span>
                        }
                        @if (!isVariantAvailable(v)) {
                          <span class="text-[10px] opacity-60 ml-1"
                            >(Agotado)</span
                          >
                        }
                      </app-button>
                    }
                  </div>
                </div>
              }

              <!-- Adiciones (no pinta nada si el producto no tiene grupos) -->
              <app-product-option-selector
                [productId]="p.id"
                [quantity]="quantity()"
                (stateChange)="optionState.set($event)"
              />

              <!-- QUI-1060 F2: ficha del plan (precio por persona o paquete, itinerario); se agenda arriba. -->
              @if (isPlan()) {
                <app-plan-public-info [productId]="p.id" [productName]="p.name" [arrivalTime]="p.service_arrival_time" />
              }

              <!-- Purchase Section — QUI-1309: en la tienda en línea el botón
                   grande agrega a la orden y vuelve a la lista, y el pequeño
                   «Pagar» es la compra directa de siempre (agrega y va al
                   carrito). En la página de producto, la landing, servicios y
                   reservas sigue «Comprar ahora» (grande) / «Añadir». -->
              @if (!hideDineInPurchase() && !isPlan()) {
                <div
                  class="purchase-box"
                  [class.purchase-box--order]="orderFlow"
                  [class.purchase-box--single]="!showSecondaryCta()"
                >
                  <div class="buy-now-slot">
                    <app-button
                      variant="primary"
                      size="md"
                      [fullWidth]="true"
                      customClasses="btn-buy-now"
                      data-testid="primary-cta-button"
                      [disabled]="purchaseDisabled()"
                      [loading]="orderBusy()"
                      (clicked)="onPrimaryCta(p)"
                    >
                      {{ primaryCtaLabel() }}
                    </app-button>
                  </div>

                  @if (showSecondaryCta()) {
                    <app-button
                      variant="outline"
                      size="sm"
                      customClasses="btn-cart"
                      data-testid="secondary-cta-button"
                      [disabled]="purchaseDisabled() || orderBusy()"
                      (clicked)="onSecondaryCta(p)"
                    >
                      <app-icon slot="icon" [name]="secondaryCtaIcon()" [size]="18" />
                      <span class="btn-cart-label">{{ secondaryCtaLabel() }}</span>
                    </app-button>
                  }

                  <app-button
                    variant="outline"
                    size="sm"
                    customClasses="btn-share"
                    (clicked)="onShareClick()"
                  >
                    <app-icon slot="icon" name="share" [size]="18" />
                  </app-button>
                </div>

                <!-- Resumen de la elección. El nombre se pinta VERBATIM
                     ("2 Rollo 20 m"): derivar el plural español de un nombre
                     libre produce engendros como "Rollo 20 ms". -->
                @if (selectedPresentation(); as unit) {
                  <p class="sale-unit-line">
                    {{ quantity() }} {{ unit.name }}
                  </p>
                }
              }

              <!-- Vertical Flow: Categories & Description -->
              <div class="product-content-flow">
                <div class="info-section">
                  <h4 class="info-label">Categorías</h4>
                  <div class="cat-tags">
                    @for (cat of p.categories; track cat.id) {
                      <span class="cat-tag">{{ cat.name }}</span>
                    }
                  </div>
                </div>

                @if (p.description) {
                  <div class="info-section">
                    <h4 class="info-label">Descripción</h4>
                    <div class="desc-box">
                      <p
                        class="desc-text"
                        [class.expanded]="isDescriptionExpanded()"
                      >
                        {{ p.description }}
                      </p>
                      @if (p.description && p.description.length > 150) {
                        <app-button
                          variant="ghost"
                          size="sm"
                          customClasses="btn-more"
                          (clicked)="toggleDescription()"
                        >
                          {{
                            isDescriptionExpanded() ? 'Ver menos' : 'Leer más'
                          }}
                        </app-button>
                      }
                    </div>
                  </div>
                }
              </div>
            </div>
          </div>

          <app-image-lightbox
            [isOpen]="imageZoomOpen()"
            [currentImage]="zoomImageUrl()"
            [alt]="p.name"
            [title]="p.name"
            [showInfo]="true"
            [currentIndex]="zoomIndex()"
            [totalImages]="zoomGallery().length"
            (close)="closeImageZoom()"
            (previous)="zoomStep(-1)"
            (next)="zoomStep(1)"
          ></app-image-lightbox>

          <!-- Recommendations Carousel -->
          <app-product-carousel
            title="Productos sugeridos"
            [products]="recommendedProducts()"
            (quick_view)="onQuickView($event)"
          />

          <!-- Reviews Section -->
          @if (reviewsEnabled() === true) {
          <div class="reviews-section">
            <div class="rv-section-header">
              <h3 class="rv-section-title">
                Opiniones ({{ reviewsTotalCount() }})
              </h3>
              @if (canWriteReview()?.can_review && !reviewSubmitted()) {
                <button
                  type="button"
                  class="rv-write-btn"
                  aria-controls="rv-form-section"
                  (click)="openReviewForm()"
                >
                  <app-icon name="edit-2" [size]="16"></app-icon>
                  {{ showReviewForm() ? 'Ocultar formulario' : 'Escribir reseña' }}
                </button>
              } @else if (canWriteReview()?.reason === 'already_reviewed') {
                <span class="rv-tag rv-tag-info">Ya reseñaste</span>
              } @else if (canWriteReview()?.reason === 'no_purchase') {
                <span class="rv-tag rv-tag-warn">Compra para reseñar</span>
              } @else if (canWriteReview()?.reason === 'unauthenticated') {
                <!-- QUI-794 — antes el CTA desaparecía sin decir nada; ahora
                     el visitante ve el motivo y puede iniciar sesión. -->
                <span class="rv-tag rv-tag-info">Inicia sesión para reseñar</span>
              }
            </div>

            <!-- Rating Summary -->
            @if (reviewsTotalCount() > 0) {
              <div class="rv-summary">
                <div class="rv-summary-left">
                  <span class="rv-avg">{{ avgRating() }}</span>
                  <div class="rv-avg-stars">
                    @for (s of [1, 2, 3, 4, 5]; track s) {
                      <app-icon
                        name="star"
                        [size]="16"
                        [class]="
                          s <= avgRating()
                            ? 'text-warning fill-warning'
                            : 'text-gray-300'
                        "
                      />
                    }
                  </div>
                  <span class="rv-total"
                    >{{ reviewsTotalCount() }} opiniones</span
                  >
                </div>
                <div class="rv-bars">
                  @for (star of [5, 4, 3, 2, 1]; track star) {
                    <div class="rv-bar-row">
                      <span class="rv-bar-label">{{ star }}</span>
                      <app-icon
                        name="star"
                        [size]="10"
                        class="text-warning fill-warning"
                      />
                      <div class="rv-bar-track">
                        <div
                          class="rv-bar-fill"
                          [style.width.%]="
                            reviewsTotalCount() > 0
                              ? (ratingDistribution()[star] /
                                  reviewsTotalCount()) *
                                100
                              : 0
                          "
                        ></div>
                      </div>
                      <span class="rv-bar-count">{{
                        ratingDistribution()[star]
                      }}</span>
                    </div>
                  }
                </div>
              </div>
            }

            <!-- Sort controls -->
            @if (reviewsTotalCount() > 0) {
              <div class="rv-sort">
                <button
                  [class.active]="reviewsSortBy() === 'recent'"
                  (click)="onReviewsSortChange('recent')"
                >
                  Más recientes
                </button>
                <button
                  [class.active]="reviewsSortBy() === 'helpful'"
                  (click)="onReviewsSortChange('helpful')"
                >
                  Más útiles
                </button>
              </div>
            }

            <!-- Reviews List -->
            <div class="rv-list">
              @if (reviewsLoading()) {
                <div class="rv-loading">Cargando opiniones...</div>
              } @else {
                @for (review of latestReviews(); track review.id) {
                  <div class="rv-card">
                    <div class="rv-top">
                      <div class="rv-user-info">
                        <span class="rv-user"
                          >{{ review.users?.first_name }}
                          {{ review.users?.last_name }}</span
                        >
                        @if (review.verified_purchase) {
                          <span class="rv-verified">Compra verificada</span>
                        }
                      </div>
                      <div class="rv-stars">
                        @for (s of [1, 2, 3, 4, 5]; track s) {
                          <app-icon
                            name="star"
                            [size]="12"
                            [class]="
                              s <= review.rating
                                ? 'text-warning fill-warning'
                                : 'text-gray-300'
                            "
                          />
                        }
                      </div>
                    </div>
                    @if (review.title) {
                      <p class="rv-title-text">{{ review.title }}</p>
                    }
                    <p class="rv-text">{{ review.comment }}</p>
                    <div class="rv-footer">
                      <span class="rv-date">{{
                        review.created_at | date: 'mediumDate'
                      }}</span>
                      <div class="rv-helpful">
                        <span>{{ review.helpful_count || 0 }} útil</span>
                        <button
                          class="rv-vote-btn"
                          (click)="onVoteReview(review.id, true)"
                          title="Útil"
                        >
                          <app-icon name="thumbs-up" [size]="14" />
                        </button>
                        <button
                          class="rv-vote-btn"
                          (click)="onVoteReview(review.id, false)"
                          title="No útil"
                        >
                          <app-icon name="thumbs-down" [size]="14" />
                        </button>
                      </div>
                    </div>
                    @if (review.review_responses) {
                      <div class="rv-response">
                        <span class="rv-response-label"
                          >Respuesta del vendedor:</span
                        >
                        <p>{{ review.review_responses.content }}</p>
                      </div>
                    }
                  </div>
                } @empty {
                  <p class="rv-empty">
                    Aún no hay opiniones para este producto.
                  </p>
                }
              }
            </div>

            <!-- Pagination -->
            @if (reviewsTotalPages() > 1) {
              <div class="rv-pagination">
                @for (pg of [].constructor(reviewsTotalPages()); track $index) {
                  <button
                    class="rv-page-btn"
                    [class.active]="reviewsPage() === $index + 1"
                    (click)="onReviewsPageChange($index + 1)"
                  >
                    {{ $index + 1 }}
                  </button>
                }
              </div>
            }

            <!-- Write Review Form (collapsible: only visible after the
                 user clicks the "Escribir reseña" CTA) -->
            <div class="rv-form-section" id="rv-form-section">
              @if (reviewSubmitted()) {
                <div class="rv-submitted">
                  <app-icon
                    name="check-circle"
                    [size]="24"
                    class="text-green-500"
                  />
                  <p>Tu reseña fue publicada.</p>
                </div>
              } @else if (showReviewForm() && canWriteReview()?.can_review) {
                <h4 class="rv-form-title">Escribe tu opinión</h4>
                <form [formGroup]="reviewForm" (ngSubmit)="onSubmitReview()">
                  <div class="star-picker">
                    @for (s of [1, 2, 3, 4, 5]; track s) {
                      <app-icon
                        name="star"
                        [size]="24"
                        [class]="
                          s <= (reviewForm.get('rating')?.value ?? 0)
                            ? 'text-warning fill-warning cursor-pointer'
                            : 'text-gray-300 cursor-pointer'
                        "
                        (click)="reviewForm.get('rating')?.setValue(s)"
                      />
                    }
                  </div>
                  <input
                    type="text"
                    formControlName="title"
                    placeholder="Título (opcional)"
                    class="rv-input"
                  />
                  <textarea
                    formControlName="comment"
                    placeholder="Comparte tu opinión..."
                    class="rv-textarea"
                  ></textarea>
                  <app-button
                    type="submit"
                    variant="primary"
                    size="sm"
                    [fullWidth]="true"
                    [disabled]="reviewForm.invalid || reviewSubmitting()"
                  >
                    {{
                      reviewSubmitting() ? 'Enviando...' : 'Publicar opinión'
                    }}
                  </app-button>
                </form>
              } @else if (canWriteReview()?.reason === 'already_reviewed') {
                <p class="rv-info">
                  Ya has dejado una reseña para este producto.
                </p>
              } @else if (canWriteReview()?.reason === 'no_purchase') {
                <p class="rv-info">
                  Compra este producto para dejar una reseña.
                </p>
              } @else if (canWriteReview()?.reason === 'unauthenticated') {
                <!-- QUI-794 — mensaje explícito debajo del formulario para
                     que el visitante anónimo sepa que iniciando sesión puede
                     escribir (no es un bug, es un paso explícito). -->
                <p class="rv-info">
                  Inicia sesión para dejar una reseña de este producto.
                </p>
              }
              @if (reviewErrorMessage()) {
                <p class="rv-error">{{ reviewErrorMessage() }}</p>
              }
            </div>
          </div>
          }
        </div>
      } @else if (notFound()) {
        <app-empty-state
          icon="search-x"
          iconColor="warning"
          title="Producto no disponible"
          description="No encontramos este producto o ya no está disponible en la tienda. Es posible que haya sido retirado o que el enlace sea incorrecto."
          actionButtonText="Volver al catálogo"
          actionButtonIcon="arrow-left"
          [showActionButton]="true"
          (actionClick)="goToCatalog()"
        ></app-empty-state>
      } @else if (hasError()) {
        <app-empty-state
          icon="alert-triangle"
          iconColor="error"
          title="No pudimos cargar el producto"
          description="Ocurrió un problema al cargar este producto. Inténtalo de nuevo o vuelve al catálogo."
          actionButtonText="Reintentar"
          actionButtonIcon="refresh-cw"
          [showActionButton]="true"
          (actionClick)="retryLoad()"
        ></app-empty-state>
        <div class="empty-state-fallback-link">
          <app-button variant="ghost" size="sm" (clicked)="goToCatalog()">
            Volver al catálogo
          </app-button>
        </div>
      }
    </div>

    <!-- Quick View Modal -->
    <app-product-quick-view-modal
      [isOpen]="quickViewOpen()"
      [productSlug]="selectedProductSlug"
      (closed)="quickViewOpen.set(false)"
      (addedToCart)="onAddToCart($event)"
    />

    <!-- Share Modal -->
    <app-share-modal
      [(isOpen)]="shareModalOpen"
      [product]="productForShare()"
    />
  `,
  styles: [
    `
      .product-detail-page {
        max-width: 1100px;
        margin: 0 auto;
        padding: 1.5rem;
        font-family: inherit;
      }

      .empty-state-fallback-link {
        display: flex;
        justify-content: center;
        margin-top: -1rem;
        padding-bottom: 2rem;
      }

      .breadcrumbs {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        margin-bottom: 1.5rem;
        font-size: 0.75rem;
        color: var(--color-text-muted);
        a {
          color: inherit;
          text-decoration: none;
          &:hover {
            color: var(--vx-primary-text, var(--color-primary));
          }
        }
      }

      .product-main-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 3rem;
        margin-bottom: 3rem;
        @media (max-width: 800px) {
          grid-template-columns: 1fr;
          gap: 2rem;
        }
      }

      .main-image-wrapper {
        width: 100%;
        aspect-ratio: 1;
        background: var(--color-surface);
        border-radius: var(--radius-xl);
        overflow: hidden;
        img {
          width: 100%;
          height: 100%;
          object-fit: contain;
          padding: 1.5rem;
        }
      }

      .main-image-wrapper {
        position: relative;
      }
      .main-image-btn {
        display: block;
        width: 100%;
        height: 100%;
        padding: 0;
        margin: 0;
        border: 0;
        background: transparent;
        cursor: zoom-in;
        position: relative;
      }
      .zoom-hint {
        position: absolute;
        right: 0.6rem;
        bottom: 0.6rem;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 30px;
        height: 30px;
        border-radius: 50%;
        background: var(--color-surface);
        color: var(--color-text-secondary);
        border: 1px solid var(--color-border);
        box-shadow: var(--shadow-sm);
        opacity: 0.9;
        pointer-events: none;
      }

      .thumbnail-list {
        display: flex;
        gap: 0.75rem;
        margin-top: 1rem;
        .thumbnail {
          width: 70px;
          height: 70px;
          border-radius: var(--radius-md);
          overflow: hidden;
          border: 1px solid var(--color-border);
          background: transparent;
          padding: 0;
          cursor: pointer;
          transition: 0.2s;
          img {
            width: 100%;
            height: 100%;
            object-fit: contain;
            padding: 0.2rem;
          }
          &.active {
            border-color: var(--color-primary);
          }
        }
      }

      /* ─── Focus styles (a11y, CP-ECOM-PROMO-UX-001 R3-M3) ───
         Visible ring only for keyboard users via :focus-visible;
         mouse clicks do NOT trigger the outline. The outline
         color reuses the tenant primary brand token with a
         hardcoded fallback so the ring is always visible even if
         the tenant config hasn't defined --color-primary. */
      :focus-visible {
        outline: 2px solid var(--color-primary, #2ecc71);
        outline-offset: 2px;
      }

      .product-info-panel {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }

      .brand-line {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.5rem 0.75rem;
        justify-content: space-between;
      }
      .brand-name {
        font-size: 0.8rem;
        color: var(--vx-primary-text, var(--color-primary));
        font-weight: 700;
        text-transform: uppercase;
      }
      .product-title {
        font-size: 2.25rem;
        font-weight: 800;
        color: var(--color-text-primary);
        margin: 0;
        line-height: 1.2;
      }

      .rating-line {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        .stars {
          display: flex;
        }
        .count {
          font-size: 0.75rem;
          color: var(--color-text-muted);
        }
      }

      .price-qty-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        flex-wrap: nowrap;
        .price-line {
          flex: 1;
          min-width: 0;
        }
        .qty-stepper {
          flex: 0 0 auto;
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 0.15rem;
        }
        .qty-hint {
          font-size: var(--fs-xs);
          color: var(--color-text-secondary);
        }
      }

      .price-line {
        display: flex;
        align-items: baseline;
        gap: 1rem;
        margin: 0.5rem 0;
        .current-price,
        .sale-price {
          font-size: 2rem;
          font-weight: 800;
        }
        .sale-price {
          color: var(--color-error);
        }
        .original-price {
          font-size: 1.25rem;
          color: var(--color-text-muted);
          text-decoration: line-through;
        }
        .discount-badge {
          display: inline-flex;
          align-items: center;
          min-height: 20px;
          padding: 0.2rem 0.5rem;
          border-radius: 999px;
          background: var(--color-success-light);
          color: var(--vx-success-text, var(--color-success));
          font-size: var(--fs-xs);
          font-weight: var(--fw-bold);
          line-height: 1;
          white-space: nowrap;
          align-self: center;
        }
      }

      .options-group {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }
      .attr-group {
        display: flex;
        flex-direction: column;
        gap: 0.4rem;
      }
      .attr-group-label {
        font-size: 0.7rem;
        font-weight: 700;
        text-transform: uppercase;
        color: var(--color-text-muted);
        letter-spacing: 0.5px;
      }
      .variants-btns {
        display: flex;
        flex-wrap: wrap;
        gap: 0.5rem;
      }

      .sale-unit-line {
        margin: 0.4rem 0 0;
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--color-text-secondary);
      }

      .purchase-box {
        display: flex;
        flex-wrap: wrap;
        gap: 0.75rem;
        margin-top: 0.5rem;
        align-items: center;

        .buy-now-slot {
          order: 3;
          flex: 1 1 100%;
        }

        :host ::ng-deep .btn-cart {
          flex: 1;
        }

        :host ::ng-deep .btn-share {
          width: 40px !important;
          min-width: 40px !important;
          padding: 0 !important;
        }
      }

      /* QUI-1309: cuenta de mesa por QR (sin «Pagar»): el botón grande y
         compartir van en la misma fila. */
      .purchase-box--single .buy-now-slot {
        order: 1;
        flex: 1 1 0;
      }

      :host ::ng-deep .btn-buy-now {
        font-weight: 700;
        font-size: 1rem;
        padding: 0.85rem 1.5rem;
      }

      .service-info-section {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        padding: 0.75rem 1rem;
        background: rgba(139, 92, 246, 0.06);
        border: 1px solid rgba(139, 92, 246, 0.15);
        border-radius: var(--radius-lg);
      }
      .service-badge-detail {
        display: inline-flex;
        align-self: flex-start;
        padding: 0.2rem 0.6rem;
        border-radius: var(--radius-pill);
        font-size: 0.65rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        background: rgba(139, 92, 246, 0.15);
        color: color-mix(in srgb, rgb(109, 40, 217) var(--dark-ink-share, 100%), var(--color-text-primary));
      }
      .service-details {
        display: flex;
        flex-wrap: wrap;
        gap: 0.75rem;
      }
      .service-detail-item {
        display: flex;
        align-items: center;
        gap: 0.3rem;
        font-size: 0.8rem;
        color: var(--color-text-secondary);
      }

      .stock-minimal {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        font-size: 0.75rem;
        .s-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #22c55e;
          &.warn {
            background: #f59e0b;
          }
          &.err {
            background: #ef4444;
          }
          &.on-demand {
            background: #0ea5e9;
          }
          &.service {
            background: #8b5cf6;
          }
        }
        .s-text {
          color: var(--color-text-muted);
        }
      }

      .product-content-flow {
        margin-top: 1.5rem;
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        .info-section {
          display: flex;
          flex-direction: column;
          gap: 0.5rem;
        }
        .info-label {
          font-size: 0.75rem;
          font-weight: 700;
          text-transform: uppercase;
          color: var(--color-text-muted);
          letter-spacing: 0.5px;
          margin: 0;
        }
        .cat-tags {
          display: flex;
          flex-wrap: wrap;
          gap: 0.5rem;
        }
        .cat-tag {
          background: var(--color-background);
          padding: 0.2rem 0.6rem;
          border-radius: var(--radius-pill);
          font-size: 0.65rem;
          font-weight: 600;
          color: var(--color-text-secondary);
          border: 1px solid var(--color-border);
          white-space: nowrap;
        }
        .desc-box {
          position: relative;
        }
        .desc-text {
          font-size: 0.95rem;
          line-height: 1.6;
          color: var(--color-text-secondary);
          margin: 0;
          display: -webkit-box;
          -webkit-line-clamp: 3;
          -webkit-box-orient: vertical;
          overflow: hidden;
          &.expanded {
            display: block;
            -webkit-line-clamp: unset;
          }
        }
        :host ::ng-deep .btn-more {
          padding: 0 !important;
          height: auto !important;
          margin-top: 0.4rem;
        }
      }

      .reviews-section {
        margin-top: 4rem;
        padding-top: 2rem;
        border-top: 1px solid var(--color-border);
        .rv-section-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
          flex-wrap: wrap;
          margin-bottom: 1.5rem;
        }
        .rv-section-title {
          font-size: 1.25rem;
          font-weight: 800;
          margin: 0;
        }
        .rv-write-btn {
          display: inline-flex;
          align-items: center;
          gap: 0.4rem;
          padding: 0.55rem 1rem;
          background: var(--color-primary);
          color: var(--color-text-on-primary);
          border: 0;
          border-radius: var(--radius-lg);
          font-size: 0.875rem;
          font-weight: 600;
          cursor: pointer;
          transition: opacity 0.2s ease;
          &:hover { opacity: 0.9; }
        }
        .rv-tag {
          display: inline-block;
          padding: 0.3rem 0.7rem;
          font-size: 0.75rem;
          font-weight: 600;
          border-radius: var(--radius-md);
        }
        .rv-tag-info {
          background: var(--color-surface);
          color: var(--color-text-muted);
        }
        .rv-tag-warn {
          background: rgba(245, 158, 11, 0.12);
          color: var(--dark-ink-warning, #b45309);
        }
        .rv-summary {
          display: flex;
          gap: 2rem;
          margin-bottom: 2rem;
          padding: 1.5rem;
          background: var(--color-surface);
          border-radius: var(--radius-lg);
        }
        .rv-summary-left {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 0.25rem;
          min-width: 100px;
        }
        .rv-avg {
          font-size: 2.5rem;
          font-weight: 800;
          line-height: 1;
        }
        .rv-avg-stars {
          display: flex;
          gap: 2px;
        }
        .rv-total {
          font-size: 0.75rem;
          color: var(--color-text-muted);
        }
        .rv-bars {
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 0.35rem;
          justify-content: center;
        }
        .rv-bar-row {
          display: flex;
          align-items: center;
          gap: 0.5rem;
        }
        .rv-bar-label {
          font-size: 0.75rem;
          font-weight: 600;
          width: 12px;
          text-align: right;
        }
        .rv-bar-track {
          flex: 1;
          height: 8px;
          background: var(--color-border-light);
          border-radius: 4px;
          overflow: hidden;
        }
        .rv-bar-fill {
          height: 100%;
          background: var(--color-warning);
          border-radius: 4px;
          transition: width 0.3s ease;
        }
        .rv-bar-count {
          font-size: 0.7rem;
          color: var(--color-text-muted);
          width: 20px;
        }
        .rv-sort {
          display: flex;
          gap: 0.5rem;
          margin-bottom: 1.5rem;
          button {
            padding: 0.4rem 0.8rem;
            border-radius: var(--radius-md);
            border: 1px solid var(--color-border);
            background: transparent;
            font-size: 0.8rem;
            cursor: pointer;
            color: var(--color-text-secondary);
            &.active {
              background: var(--color-primary);
              color: var(--color-text-on-primary);
              border-color: var(--color-primary);
            }
          }
        }
        .rv-list {
          display: flex;
          flex-direction: column;
        }
        .rv-card {
          padding: 1rem 0;
          border-bottom: 1px solid var(--color-border-light);
        }
        .rv-top {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          margin-bottom: 0.4rem;
        }
        .rv-user-info {
          display: flex;
          flex-direction: column;
          gap: 0.15rem;
        }
        .rv-user {
          font-weight: 700;
          font-size: 0.9rem;
        }
        .rv-verified {
          font-size: 0.65rem;
          color: var(--vx-success-text, var(--color-success));
          font-weight: 600;
        }
        .rv-stars {
          display: flex;
          gap: 1px;
        }
        .rv-title-text {
          font-weight: 700;
          font-size: 0.875rem;
          margin: 0.25rem 0;
        }
        .rv-text {
          font-size: 0.875rem;
          color: var(--color-text-secondary);
          margin: 0.25rem 0 0;
        }
        .rv-footer {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-top: 0.5rem;
        }
        .rv-date {
          font-size: 0.7rem;
          color: var(--color-text-muted);
        }
        .rv-helpful {
          display: flex;
          align-items: center;
          gap: 0.5rem;
          font-size: 0.7rem;
          color: var(--color-text-muted);
        }
        .rv-vote-btn {
          background: none;
          border: 1px solid var(--color-border);
          border-radius: var(--radius-sm);
          padding: 0.2rem 0.4rem;
          cursor: pointer;
          display: flex;
          align-items: center;
          color: var(--color-text-muted);
          &:hover {
            background: var(--color-surface);
            color: var(--color-text-primary);
          }
        }
        .rv-response {
          margin-top: 0.75rem;
          padding: 0.75rem;
          background: var(--color-surface);
          border-radius: var(--radius-md);
          border-left: 3px solid var(--color-primary);
        }
        .rv-response-label {
          font-size: 0.75rem;
          font-weight: 700;
          color: var(--vx-primary-text, var(--color-primary));
          display: block;
          margin-bottom: 0.25rem;
        }
        .rv-response p {
          font-size: 0.8rem;
          margin: 0;
          color: var(--color-text-secondary);
        }
        .rv-empty {
          text-align: center;
          padding: 2rem;
          color: var(--color-text-muted);
          font-size: 0.9rem;
        }
        .rv-loading {
          text-align: center;
          padding: 2rem;
          color: var(--color-text-muted);
        }
        .rv-pagination {
          display: flex;
          justify-content: center;
          gap: 0.5rem;
          margin-top: 1.5rem;
        }
        .rv-page-btn {
          width: 32px;
          height: 32px;
          border-radius: var(--radius-md);
          border: 1px solid var(--color-border);
          background: transparent;
          cursor: pointer;
          font-size: 0.8rem;
          &.active {
            background: var(--color-primary);
            color: var(--color-text-on-primary);
            border-color: var(--color-primary);
          }
        }
        .rv-form-section {
          margin-top: 2rem;
          padding-top: 1.5rem;
          border-top: 1px solid var(--color-border-light);
        }
        .rv-form-title {
          font-size: 1rem;
          font-weight: 700;
          margin-bottom: 1rem;
        }
        .rv-input {
          width: 100%;
          padding: 0.6rem 0.75rem;
          border-radius: var(--radius-md);
          border: 1px solid var(--color-border);
          margin-bottom: 0.75rem;
          font-size: 0.875rem;
          background: var(--color-background);
        }
        .rv-textarea {
          width: 100%;
          height: 80px;
          padding: 0.75rem;
          border-radius: var(--radius-md);
          border: 1px solid var(--color-border);
          margin-bottom: 0.75rem;
          font-size: 0.875rem;
          resize: none;
          background: var(--color-background);
        }
        .star-picker {
          display: flex;
          gap: 0.25rem;
          margin-bottom: 1rem;
        }
        .rv-submitted {
          display: flex;
          align-items: center;
          gap: 0.75rem;
          padding: 1rem;
          background: var(--color-surface);
          border-radius: var(--radius-md);
          p {
            margin: 0;
            font-size: 0.875rem;
            color: var(--vx-success-text, var(--color-success));
          }
        }
        .rv-info {
          font-size: 0.875rem;
          color: var(--color-text-muted);
          padding: 1rem;
          background: var(--color-surface);
          border-radius: var(--radius-md);
        }
        .rv-error {
          font-size: 0.875rem;
          color: var(--color-error);
          margin: 0.75rem 0 0;
        }
      }

      /* ─── Mobile Compact ─── */
      @media (max-width: 640px) {
        .product-detail-page {
          padding: 0.75rem;
        }
        .breadcrumbs {
          margin-bottom: 0.75rem;
          font-size: 0.65rem;
        }
        .product-main-grid {
          gap: 1rem;
          margin-bottom: 1.5rem;
        }
        .main-image-wrapper {
          border-radius: var(--radius-lg);
        }
        .thumbnail-list {
          gap: 0.4rem;
          margin-top: 0.5rem;
        }
        .thumbnail-list .thumbnail {
          width: 50px;
          height: 50px;
        }
        .product-info-panel {
          gap: 0.4rem;
        }
        .brand-name {
          font-size: 0.65rem;
        }
        .product-title {
          font-size: 1.25rem;
          font-weight: 700;
        }
        .price-line {
          margin: 0.25rem 0;
        }
        .price-line .current-price {
          font-size: 1.35rem;
          font-weight: 700;
        }
        .price-line .original-price {
          font-size: 0.85rem;
        }
        .variants-btns {
          gap: 0.35rem;
        }
        .purchase-box {
          gap: 0.5rem;
          margin-top: 0.25rem;
        }
        .stock-minimal {
          font-size: 0.65rem;
        }
        .product-content-flow {
          margin-top: 1rem;
          gap: 1rem;
        }
        .product-content-flow .info-label {
          font-size: 0.65rem;
        }
        .product-content-flow .cat-tag {
          font-size: 0.6rem;
          padding: 0.15rem 0.4rem;
        }
        .product-content-flow .desc-text {
          font-size: 0.8rem;
          line-height: 1.5;
        }
        .reviews-section {
          margin-top: 2rem;
          padding-top: 1rem;
        }
        .reviews-section .rv-section-title {
          font-size: 1rem;
          margin-bottom: 0.75rem;
        }
        .reviews-section .rv-summary {
          flex-direction: column;
          gap: 1rem;
          padding: 1rem;
        }
        .reviews-section .rv-summary-left {
          flex-direction: row;
          gap: 0.75rem;
        }
        .reviews-section .rv-avg {
          font-size: 1.75rem;
        }
        .reviews-section .rv-textarea {
          height: 60px;
          font-size: 0.8rem;
        }
      }

      /* ─── Mobile: foto 1:1 cover + panel compacto + CTA protagonista ─── */
      @media (max-width: 768px) {
        .product-main-grid {
          gap: 0.75rem;
          margin-bottom: 1.25rem;
        }
        /* La caja de compra (sticky abajo) no puede subir por encima del
           borde superior de su panel. En tableta vertical una foto cuadrada a
           todo el ancho empuja el panel tan abajo que la caja quedaba bajo la
           barra al abrir el detalle: la foto se limita a 55vh y se centra. En
           celular el ancho manda y no cambia nada. */
        .main-image-wrapper {
          aspect-ratio: 1 / 1;
          width: min(100%, 55vh);
          margin-inline: auto;
        }
        .main-image-wrapper img.main-image {
          width: 100%;
          height: 100%;
          object-fit: cover;
          padding: 0;
        }
        .thumbnail-list {
          overflow-x: auto;
          margin-top: 0.4rem;
        }
        .thumbnail-list .thumbnail {
          flex: 0 0 auto;
          width: 44px;
          height: 44px;
        }

        .product-info-panel {
          gap: 0.35rem;
        }
        .brand-line {
          gap: 0.25rem 0.5rem;
          justify-content: flex-start;
        }
        .brand-name,
        .brand-line .stock-minimal {
          display: inline-flex;
          align-items: center;
          padding: 0.15rem 0.5rem;
          border-radius: var(--radius-pill);
          background: var(--color-surface);
          border: 1px solid var(--color-border);
          font-size: var(--fs-xs);
          line-height: 1.2;
        }
        .product-title {
          font-size: var(--fs-lg);
          line-height: 1.25;
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
        }
        .price-section {
          gap: 0.35rem !important;
          margin: 0.1rem 0 !important;
        }
        .price-line {
          margin: 0;
          gap: 0.35rem 0.6rem;
        }
        .price-line .rating-line {
          margin-left: auto;
          gap: 0.3rem;
        }
        .service-info-section {
          padding: 0.4rem 0.6rem;
          gap: 0.25rem;
        }
        .options-group {
          gap: 0.35rem;
        }
        .attr-group {
          flex-direction: row;
          align-items: center;
          gap: 0.5rem;
          min-width: 0;
        }
        .attr-group-label {
          flex: 0 0 auto;
          font-size: 0.65rem;
        }
        .variants-btns {
          flex-wrap: nowrap;
          overflow-x: auto;
          gap: 0.35rem;
          min-width: 0;
          padding-bottom: 2px;
          scrollbar-width: none;
        }
        .variants-btns::-webkit-scrollbar {
          display: none;
        }
        :host ::ng-deep .v-btn {
          flex: 0 0 auto;
          min-height: 30px !important;
          height: 30px !important;
          padding: 0 0.7rem !important;
          font-size: var(--fs-sm);
          white-space: nowrap;
        }

        /* QUI-1319: la caja se pega justo encima de la barra fija de abajo
           (carrito o mesa), que publica su alto real con el área segura del
           iPhone incluida; sin barra, el área segura la pone esta caja. */
        .purchase-box {
          position: sticky;
          bottom: var(--store-bottom-bar-height, 0px);
          z-index: 10;
          flex-wrap: nowrap;
          gap: 0.5rem;
          margin: 0.25rem -0.75rem 0;
          padding: 0.5rem 0.75rem;
          padding-bottom: calc(0.5rem + env(safe-area-inset-bottom, 0px));
          background: var(--color-surface);
          box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.08);
        }
        :host-context(.ecommerce-layout--bottom-bar) .purchase-box {
          padding-bottom: 0.5rem;
        }
        .purchase-box .buy-now-slot {
          order: 2;
          flex: 1 1 auto;
          min-width: 0;
        }
        :host ::ng-deep .purchase-box .btn-cart {
          order: 3;
          flex: 0 0 auto;
          width: 48px !important;
          min-width: 48px !important;
          height: 48px !important;
          padding: 0 !important;
        }
        :host ::ng-deep .purchase-box .btn-cart-label {
          display: none;
        }
        /* QUI-1309: en la tienda en línea el botón pequeño «Pagar» conserva
           su texto en celular. */
        :host ::ng-deep .purchase-box--order .btn-cart {
          width: auto !important;
          padding: 0 0.85rem !important;
          white-space: nowrap;
        }
        :host ::ng-deep .purchase-box--order .btn-cart-label {
          display: inline;
        }
        :host ::ng-deep .purchase-box .btn-share {
          display: none;
        }
        :host ::ng-deep .btn-buy-now {
          min-height: 48px !important;
          height: 48px;
          padding: 0 1rem;
          font-size: var(--fs-md, 1rem);
          font-weight: 700;
          width: 100%;
        }
        .sale-unit-line {
          margin: 0;
          font-size: var(--fs-xs);
        }
        .product-content-flow {
          margin-top: 0.5rem;
          gap: 0.75rem;
        }
      }
    `,
  ],
})
export class ProductDetailComponent implements OnInit {
  protected readonly imageDisplay = IMAGE_DISPLAY;
  /** Service duration in its unit: "45 min", "4 horas", "1 día". */
  protected durationLabel(p: { service_duration_minutes?: number | null; service_duration_unit?: string | null }): string | null {
    return formatDurationUnit(p.service_duration_minutes, p.service_duration_unit);
  }

  // SEO de la tienda: título, canonical único (/products/<slug>), og y JSON-LD
  // Product con su oferta real. El index.html compartido es neutro y no trae ninguno.
  private readonly storeSeo = inject(StoreSeoService);
  private readonly storeSeoOwner = {};
  private readonly storeSeoSync = effect(() => {
    const store = this.storeSeo.storeName();
    if (!store) return;
    if (this.notFound()) {
      this.storeSeo.apply(this.storeSeoOwner, {
        title: `Producto no disponible | ${store}`,
        description: `Este producto no está disponible en ${store}.`,
        canonicalPath: null,
        robots: 'noindex, follow',
        image: null,
        jsonLd: null,
      });
      return;
    }
    const product = this.product();
    if (!product) return;
    this.storeSeo.apply(
      this.storeSeoOwner,
      productPageSeo(product, store, this.storeSeo.origin, this.currencyFormat.currencyCode()),
    );
  });
  private readonly storeSeoCleanup = inject(DestroyRef).onDestroy(() =>
    this.storeSeo.release(this.storeSeoOwner),
  );
  // El layout oculta la barra vacía en servicios con reserva (y mientras el
  // producto carga, para que no parpadee).
  private readonly storeUi = inject(StoreUiService);
  private readonly storeUiCleanup = inject(DestroyRef).onDestroy(() =>
    this.storeUi.setProductDetailBookable(null),
  );

  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private catalogService = inject(CatalogService);
  private cartService = inject(CartService);
  private destroyRef = inject(DestroyRef);
  private fb = inject(FormBuilder);
  private reviewsService = inject(EcommerceReviewsService);
  private priceResolver = inject(PriceResolverService);
  private tenantFacade = inject(TenantFacade);
  private currencyFormat = inject(CurrencyFormatService);
  /** Single source of truth for QR-mode-aware purchase visibility (Step 7). */
  protected readonly tableContext = inject(TableContextService);
  private readonly location = inject(Location);
  private readonly toast = inject(ToastService);
  /**
   * QUI-1309: flujo de la tienda en línea («Agregar a la orden» + «Pagar»).
   * Solo lo activan las rutas de STORE_ECOMMERCE; la página de producto, la
   * landing, servicios y reservas comparten esta ficha y siguen con
   * «Comprar ahora» como botón principal.
   */
  readonly orderFlow = isOrderFlowRoute(this.route.snapshot?.data);
  /** QUI-1309: la petición de «Agregar a la orden» va en camino. */
  readonly addingToOrder = signal(false);
  /**
   * QUI-1309: ya se agregó y la ficha está volviendo a la lista. Sin esto, un
   * doble toque del invitado (carrito local, sin petición) o un toque después
   * de la respuesta del servidor agregaba otra vez y volvía atrás dos veces.
   */
  private readonly leavingToList = signal(false);
  /** QUI-1309: los botones de compra esperan (agregando o volviendo a la lista). */
  readonly orderBusy = computed(
    (): boolean => this.addingToOrder() || this.leavingToList(),
  );
  /**
   * QUI-1309: cuenta de mesa por QR en la tienda en línea. El plato va a la
   * cuenta de la mesa, así que no se muestra «Pagar»: ahí solo volvía a
   * agregar el plato y regresaba a la carta.
   */
  readonly showSecondaryCta = computed(
    (): boolean => !(this.orderFlow && this.tableContext.isOpenTab()),
  );
  /** Sink for `<app-promotion-stack>` outputs (CP-ECOM-PROMO-UX-001 G.1). */
  private readonly promotionsAnalytics = inject(PromotionsAnalyticsService);

  /**
   * Forward `promotionViewed` from the PDP tier ladder's expanded-cards
   * stack to the analytics sink. The stack fires this when an item
   * enters the viewport (50% threshold) — useful for funnel analytics
   * on tier visibility vs. tier conversion.
   */
  onPromotionViewed(event: {
    promotion_id: string | number;
    mode: string;
  }): void {
    this.promotionsAnalytics.trackViewed(event.promotion_id, event.mode);
  }

  /**
   * Forward `promotionIntent` from the PDP tier ladder when the buyer
   * crosses a tier boundary (the stack's `effect()` only emits when
   * `currentTier()` changes). The stack already de-duplicates repeats,
   * so this handler is a pure forwarder.
   */
  onPromotionIntent(event: {
    promotion_id: string | number;
    tier_index: number;
    quantity: number;
  }): void {
    this.promotionsAnalytics.trackIntent(
      event.promotion_id,
      event.tier_index,
      event.quantity,
    );
  }

  /**
   * Moneda del tenant, leída en la plantilla vía `data-currency`. El
   * `CurrencyPipe` de Vendix es IMPURO: sin un atributo que dependa de la
   * moneda, esta página OnPush no repinta los precios si la moneda resuelve
   * después del primer paint.
   */
  protected readonly currencyCode = this.currencyFormat.currencyCode;

  // States
  product = signal<ProductDetail | null>(null);
  isLoading = signal(true);
  hasError = signal(false);
  /** True when the product was not found / not available for ecommerce (HTTP 404). */
  notFound = signal(false);
  /**
   * Muestra el tiempo de preparación. Fail-closed: solo true cuando la
   * config pública trae el flag encendido; en error se queda apagado.
   */
  readonly show_preparation_time = signal(false);
  /** Last slug requested, used to retry after a generic load error. */
  private currentSlug: string | null = null;
  activeImageUrl = signal<string | null>(null);
  readonly activeImageSizes = computed(() =>
    productImageSizes(this.product(), this.activeImageUrl() || this.product()?.image_url),
  );
  /** En celular la foto llena un cuadrado y se recorta; en computador se ve entera. */
  protected readonly mainImageDisplay = computed(
    () => `${coverWidth('(max-width: 768px) 94vw', this.activeImageSizes(), 1)}, ${IMAGE_DISPLAY.detail}`,
  );
  selectedVariantId = signal<number | null>(null);
  isDescriptionExpanded = signal(false);

  // ── Zoom de la imagen principal (app-image-lightbox) ───────────────────
  readonly imageZoomOpen = signal(false);

  /** Galería completa; si no hay `images`, solo la imagen del producto. */
  readonly zoomGallery = computed<string[]>(() => {
    const p = this.product();
    if (!p) return [];
    const urls = (p.images ?? [])
      .map((img) => img.image_url)
      .filter((u): u is string => !!u);
    const active = this.activeImageUrl();
    if (active && !urls.includes(active)) urls.unshift(active);
    if (urls.length === 0 && p.image_url) urls.push(p.image_url);
    return urls;
  });

  readonly zoomIndex = computed<number>(() => {
    const idx = this.zoomGallery().indexOf(
      this.activeImageUrl() ?? this.product()?.image_url ?? '',
    );
    return idx >= 0 ? idx : 0;
  });

  readonly zoomImageUrl = computed<string>(
    () => this.zoomGallery()[this.zoomIndex()] ?? '',
  );

  openImageZoom(): void {
    if (this.zoomGallery().length === 0) return;
    this.imageZoomOpen.set(true);
  }

  closeImageZoom(): void {
    this.imageZoomOpen.set(false);
  }

  zoomStep(delta: number): void {
    const gallery = this.zoomGallery();
    const next = this.zoomIndex() + delta;
    if (next < 0 || next >= gallery.length) return;
    this.activeImageUrl.set(gallery[next]);
  }
  quantity = signal(1);

  // ── Multitarifa: presentaciones de venta ────────────────────────────────
  /**
   * `price_tiers.id` de la presentación elegida.
   *
   * Se siembra en el `next` del subscribe de `loadProduct`, NUNCA desde un
   * `effect()`: escribir una señal en un effect que alimenta `computed`s
   * leídos en el mismo tick es la trampa central de zoneless. El propio
   * `app-sale-unit-selector` tampoco auto-selecciona por la misma razón — el
   * padre siembra.
   */
  readonly selectedTierId = signal<number | null>(null);

  /** Presentaciones publicadas por el backend para este producto. */
  readonly saleUnits = computed<SaleUnitOption[]>(
    () => this.product()?.available_sale_units ?? [],
  );

  /**
   * True cuando el comprador DEBE elegir presentación.
   *
   * Se prefiere `sale_unit_count` (el contrato explícito del backend) y se
   * cae a la longitud del array si el detalle todavía no lo publica; además
   * se exige que haya opciones reales que pintar, porque un contador > 1 sin
   * array dejaría un hueco con etiqueta y sin chips.
   */
  readonly hasSaleUnitChoice = computed<boolean>(() => {
    const p = this.product();
    if (!p) return false;
    const count = p.sale_unit_count ?? this.saleUnits().length;
    return count > 1 && this.saleUnits().length > 1;
  });

  /**
   * Opción elegida, o `null` mientras no haya elección válida.
   *
   * `selectedTierId() === null` ya NO significa "no eligió": significa que
   * eligió la UNIDAD SUELTA, que el backend publica como una opción más con
   * `price_tier_id: null`. Por eso la búsqueda se hace siempre contra la lista
   * y no se corta antes: cortarla dejaba la unidad suelta sin precio ni stock
   * propios y el CTA bloqueado por la red de seguridad de `purchaseDisabled`.
   */
  readonly selectedSaleUnit = computed<SaleUnitOption | null>(() => {
    if (this.product()?.variants?.length) return null;
    const tierId = this.selectedTierId();
    return (
      this.saleUnits().find((unit) => unit.price_tier_id === tierId) ?? null
    );
  });

  /**
   * La elección SOLO cuando es una presentación de verdad (bulto, caja, rollo).
   *
   * La unidad suelta es la AUSENCIA de presentación: la línea viaja sin
   * `price_tier_id` y sin `saleUnitInfo`, exactamente igual que antes de que
   * existiera el selector. Distinguirlo acá es lo que evita que el carrito
   * etiquete "1 Unidad" una línea que siempre se llamó por el nombre del
   * producto.
   */
  readonly selectedPresentation = computed<SaleUnitOption | null>(() => {
    const unit = this.selectedSaleUnit();
    return unit && unit.price_tier_id !== null ? unit : null;
  });

  /**
   * packSize efectivo de la presentación elegida (>= 1).
   *
   * SÓLO se usa para stock, peso de envío y el texto "= N u.". Multiplicar
   * dinero por este número inflaría el cobro por el tamaño del empaque.
   */
  readonly packSize = computed<number>(() =>
    resolvePackSize(this.selectedSaleUnit()?.units_per_package ?? null),
  );

  // Attribute-based variant selection
  selectedAttributes = signal<Record<string, string>>({});

  /** Extract unique attribute groups from variants: [{name: 'Color', values: ['Rojo', 'Azul']}, ...] */
  attributeGroups = computed(() => {
    const p = this.product();
    if (!p?.variants?.length) return [];
    const groups: Record<string, Set<string>> = {};
    for (const v of p.variants) {
      if (v.attributes && typeof v.attributes === 'object') {
        for (const [key, val] of Object.entries(v.attributes)) {
          if (!groups[key]) groups[key] = new Set();
          groups[key].add(String(val));
        }
      }
    }
    return Object.entries(groups).map(([name, valuesSet]) => ({
      name,
      values: Array.from(valuesSet),
    }));
  });

  /** Whether the product uses attribute-based variant selection */
  hasAttributeGroups = computed(() => this.attributeGroups().length > 0);

  /** Variant that matches the current full attribute selection */
  matchedVariant = computed((): ProductVariantDetail | null => {
    const p = this.product();
    const sel = this.selectedAttributes();
    const groups = this.attributeGroups();
    if (!p?.variants?.length || !groups.length) return null;
    // Only match when all groups have a selection
    if (Object.keys(sel).length < groups.length) return null;
    return (
      p.variants.find((v) => {
        if (!v.attributes || typeof v.attributes !== 'object') return false;
        return groups.every(
          (g) => String(v.attributes[g.name]) === sel[g.name],
        );
      }) || null
    );
  });

  /** Get available values for a group given current selections on other groups */
  getAvailableValues(groupName: string): string[] {
    const p = this.product();
    if (!p?.variants?.length) return [];
    const sel = this.selectedAttributes();
    const otherSelections = Object.entries(sel).filter(
      ([k]) => k !== groupName,
    );
    const matching = p.variants.filter((v) => {
      if (!v.attributes || typeof v.attributes !== 'object') return false;
      return otherSelections.every(
        ([k, val]) => String(v.attributes[k]) === val,
      );
    });
    const available = new Set<string>();
    for (const v of matching) {
      if (v.attributes[groupName] && this.isVariantAvailable(v))
        available.add(String(v.attributes[groupName]));
    }
    return Array.from(available);
  }

  /** Price difference badge for a variant value */
  getPriceDiffForValue(groupName: string, value: string): number | null {
    const p = this.product();
    if (!p?.variants?.length) return null;
    const sel = { ...this.selectedAttributes(), [groupName]: value };
    const groups = this.attributeGroups();
    // Only show price diff when selection would be complete
    if (Object.keys(sel).length < groups.length) return null;
    const variant = p.variants.find((v) => {
      if (!v.attributes || typeof v.attributes !== 'object') return false;
      return groups.every((g) => String(v.attributes[g.name]) === sel[g.name]);
    });
    if (!variant) return null;
    const base = this.variantBasePrice();
    const diff = variant.final_price - base;
    return differsByAtLeastCents(variant.final_price, base, 2) ? diff : null;
  }

  /**
   * Referencia del "(+$x)" de cada opcion: la variante mas barata, no el
   * precio base del producto. Si todas las variantes cuestan lo mismo no se
   * muestra ninguna diferencia (antes salia "-$550.810" en todas porque el
   * base del producto no coincidia con ninguna variante).
   */
  readonly variantBasePrice = computed((): number => {
    const p = this.product();
    const prices = (p?.variants ?? [])
      .map((v) => Number(v.final_price))
      .filter((n) => Number.isFinite(n));
    return prices.length ? Math.min(...prices) : Number(p?.final_price ?? 0);
  });

  // Variant-aware computed signals
  selectedVariant = computed((): ProductVariantDetail | null => {
    // Prefer attribute-based matching
    const matched = this.matchedVariant();
    if (matched) return matched;
    // Fallback to direct ID selection (for variants without attributes)
    const p = this.product();
    const vid = this.selectedVariantId();
    if (!p || !vid || !p.variants?.length) return null;
    return p.variants.find((v) => v.id === vid) || null;
  });

  /** Price resolution using PriceResolverService */
  selectedPriceResolution = computed(() => {
    const p = this.product();
    if (!p) return null;
    const variant = this.selectedVariant();
    return this.priceResolver.resolve(
      {
        id: String(p.id),
        base_price: p.base_price,
        is_on_sale: p.is_on_sale ?? false,
        sale_price: p.sale_price ?? null,
        track_inventory: p.track_inventory ?? true,
      },
      variant ? {
        id: String(variant.id),
        price_override: variant.price_override ?? null,
        is_on_sale: variant.is_on_sale ?? false,
        sale_price: variant.sale_price ?? null,
        track_inventory_override: null,
      } : undefined
    );
  });

  readonly directSaleComparePrice = computed<number | null>(() => {
    if (!this.selectedPriceResolution()?.isOnSale) return null;
    const product = this.product();
    const variant = this.selectedVariant();
    const regular = variant?.regular_final_price ?? product?.regular_final_price;
    const current = this.currentUnitPrice();
    return regular != null && regular > current ? regular : null;
  });

  /** Minimum price across all variants */
  minVariantPrice = computed((): number => {
    const p = this.product();
    if (!p?.variants?.length) return p?.final_price || 0;
    return Math.min(...p.variants.map((v) => v.final_price));
  });

  displayPrice = computed((): number => {
    // Presentación elegida: su `price` YA es el precio del PAQUETE ENTERO con
    // impuesto, resuelto por el backend. El frontend nunca resuelve precios —
    // hacerlo obligaría a publicar descuentos y overrides (o sea, la política
    // comercial y los márgenes) a cualquiera que abra devtools.
    const unit = this.selectedSaleUnit();
    if (unit) return unit.price;
    const variant = this.selectedVariant();
    const p = this.product();
    if (variant) return variant.final_price;
    return p?.final_price || 0;
  });

  /** Show "Desde $X" when no variant is selected and prices differ */
  displayPriceLabel = computed((): string | null => {
    const variant = this.selectedVariant();
    const p = this.product();
    // Promoción quantity-tiered: el primer escalón define el mínimo para
    // empezar a obtener descuento. Pintar "Desde N und" deja claro al
    // comprador que una unidad suelta NO entra en la promo.
    const tiers = p?.active_promotion?.quantity_tiers;
    if (
      p?.active_promotion?.is_quantity_tiered === true &&
      Array.isArray(tiers) &&
      tiers.length > 0
    ) {
      const firstMin = tiers[0]?.min_quantity ?? 0;
      if (firstMin > 1) return `Desde ${firstMin} und`;
    }
    if (variant || !p?.variants?.length) return null;
    const prices = p.variants.map((v) => v.final_price);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    if (max - min < 0.01) return null;
    return 'Desde';
  });

  /**
   * True when the active promotion is quantity-tiered. These promotions have
   * no single-unit discount (`promotional_price === unit price`), so the price
   * stays normal, but we still surface the informative badge (e.g. "Desde 3
   * und: descuento"). Mirrors ProductCardComponent.isQuantityTiered().
   */
  isQuantityTiered = computed((): boolean => {
    return this.product()?.active_promotion?.is_quantity_tiered === true;
  });

  /** Informative label for the active promotion badge. */
  promotionBadgeLabel = computed((): string => {
    return this.product()?.active_promotion?.badge_label ?? '';
  });

  /** Unidades base acumuladas considerando unidades por presentación */
  readonly effectiveBaseUnits = computed<number>(() => {
    return (this.quantity() || 1) * this.packSize();
  });

  /** Precio unitario base de la presentación o variante seleccionada */
  readonly currentUnitPrice = computed<number>(() => {
    return this.displayPriceLabel() ? this.minVariantPrice() : this.displayPrice();
  });

  /** Subtotal sin descuentos por la cantidad seleccionada */
  readonly totalUndiscountedPrice = computed<number>(() => {
    return this.currentUnitPrice() * (this.quantity() || 1);
  });

  /** Porcentaje o monto de descuento activo según el tramo alcanzado */
  readonly activePromoDiscount = computed<{
    type: 'percentage' | 'fixed_amount';
    value: number;
    amount: number;
    tierLabel?: string;
  } | null>(() => {
    const promo = this.product()?.active_promotion;
    if (!promo) return null;
    const baseQty = this.effectiveBaseUnits();
    const undiscounted = this.totalUndiscountedPrice();

    if (promo.quantity_tiers && Array.isArray(promo.quantity_tiers) && promo.quantity_tiers.length > 0) {
      const sorted = [...promo.quantity_tiers].sort((a, b) => b.min_quantity - a.min_quantity);
      const match = sorted.find((t) => baseQty >= t.min_quantity && (!t.max_quantity || baseQty <= t.max_quantity));
      if (match) {
        const isFixed = match.type === 'fixed_amount';
        const amount = isFixed
          ? match.value * (this.quantity() || 1)
          : (undiscounted * match.value) / 100;
        return {
          type: isFixed ? 'fixed_amount' : 'percentage',
          value: match.value,
          amount: Math.min(undiscounted, amount),
          tierLabel: promo.badge_label,
        };
      }
      return null;
    }

    if (promo.discount_percentage && promo.discount_percentage > 0) {
      const amount = (undiscounted * promo.discount_percentage) / 100;
      return {
        type: 'percentage',
        value: promo.discount_percentage,
        amount: Math.min(undiscounted, amount),
        tierLabel: promo.badge_label,
      };
    }

    if (promo.discount_amount && promo.discount_amount > 0) {
      const amount = Math.min(undiscounted, promo.discount_amount * (this.quantity() || 1));
      return {
        type: 'fixed_amount',
        value: promo.discount_amount,
        amount,
        tierLabel: promo.badge_label,
      };
    }

    return null;
  });

  /** Total final a pagar tras aplicar el descuento del tramo */
  readonly totalFinalPrice = computed<number>(() => {
    const discount = this.activePromoDiscount()?.amount ?? 0;
    return Math.max(0, this.totalUndiscountedPrice() - discount);
  });

  /** Precio unitario efectivo con el descuento aplicado */
  readonly effectiveUnitPrice = computed<number>(() => {
    const qty = this.quantity() || 1;
    return this.totalFinalPrice() / qty;
  });

  /** Ahorro total acumulado */
  readonly totalSavingsAmount = computed<number>(() => {
    return this.activePromoDiscount()?.amount ?? 0;
  });

  /** ¿Hay descuento activo aplicado en la cantidad actual? */
  readonly hasActiveDiscount = computed<boolean>(() => {
    return this.totalSavingsAmount() > 0.01;
  });

  /**
   * Items para `<app-promotion-stack mode="expanded-cards">` en el detalle.
   *
   * Reglas (CP-ECOM-PROMO-UX-001 D.1):
   *  1. Hay `quantity_tiers` con entries → 1 item por tier, ordenados por
   *     `sort_order` (con `tier_index` 0..N-1 para que el stack pinte la
   *     escalera completa).
   *  2. No hay tiers pero sí `badge_label` → 1 item plano (promoción
   *     simple: percentage / fixed_amount sin escalera).
   *  3. No hay nada → `[]` (el template no renderiza el stack).
   *
   * `currentQuantity` del stack se alimenta con `quantity()` (la cantidad
   * actual del selector del comprador), así el stack resalta en vivo el
   * escalón actual según el comprador sube o baja la cantidad.
   */
  readonly expandedTierItems = computed<PromotionStackItem[]>(() => {
    const promo = this.product()?.active_promotion;
    if (!promo) return [];

    const tiers = promo.quantity_tiers;
    if (Array.isArray(tiers) && tiers.length > 0) {
      const sorted = [...tiers].sort(
        (a, b) => a.sort_order - b.sort_order,
      );
      return sorted.map((tier, index) => ({
        // `id` is a composite (real_promotion_id + "-detail-tier-" + index) so
        // the stack keeps stable per-tier identity across renders. The real
        // backend `promotion_id` is also exposed via `original_promotion_id`
        // for any downstream consumer (analytics, `promotionIntent`, etc.)
        // that needs to correlate the tier back to the parent promotion.
        id: `${promo.id}-detail-tier-${index}`,
        original_promotion_id: promo.id,
        label: promo.badge_label,
        type: promo.type,
        value: tier.value,
        scope: promo.scope,
        min_quantity: tier.min_quantity,
        max_quantity: tier.max_quantity ?? null,
        tier_index: index,
      }));
    }

    if (promo.badge_label) {
      return [
        {
          id: promo.id,
          label: promo.badge_label,
          type: promo.type,
          value:
            promo.discount_percentage ?? promo.discount_amount ?? undefined,
          scope: promo.scope,
        },
      ];
    }

    return [];
  });

  readonly quantityMax = computed((): number =>
    this.isOnDemand() ? 999 : this.displayStock() || 99,
  );

  decQuantity(): void {
    this.quantity.set(Math.max(1, this.quantity() - 1));
  }

  incQuantity(): void {
    this.quantity.set(Math.min(this.quantityMax(), this.quantity() + 1));
  }

  displayStock = computed((): number => {
    // Con presentación elegida el stock se mide en PAQUETES de ESA
    // presentación. `available_packages === null` significa "no rastrea
    // inventario" (NO agotado), de ahí el 999 en vez de 0.
    const unit = this.selectedSaleUnit();
    if (unit) return unit.available_packages ?? 999;

    const variant = this.selectedVariant();
    const p = this.product();
    if (variant && !this.variantTracksInventory(variant)) return 999;
    if (variant) return variant.available_stock ?? 0;
    if (p?.variants?.length) {
      return p.variants.reduce(
        (sum, v) =>
          sum +
          (this.variantTracksInventory(v) ? v.available_stock ?? 0 : 999),
        0,
      );
    }
    if (p && p.track_inventory === false) return 999;
    return p?.available_stock ?? 0;
  });

  /** Check if variant attributes are missing when product has variants with attributes */
  hasMissingVariantAttributes = computed((): boolean => {
    const p = this.product();
    if (!p?.variants?.length) return false;
    const groups = this.attributeGroups();
    if (!groups.length) return false;
    const sel = this.selectedAttributes();
    return Object.keys(sel).length < groups.length;
  });

  /** True when the product does not track inventory (bajo pedido / made-to-order) */
  isOnDemand = computed((): boolean => {
    const p = this.product();
    const variant = this.selectedVariant();
    if (variant) return !this.variantTracksInventory(variant);
    return p?.track_inventory === false;
  });

  /** True when the product is a service */
  isService = computed((): boolean => {
    const p = this.product();
    return p?.product_type === 'service';
  });

  /**
   * QUI-1162: only a bookable service says «Agendar»; a service that is not
   * bookable is bought like a product («Comprar ahora» / «Añadir»).
   */
  readonly ctaLabels = computed(() =>
    productDetailCtaLabels({
      bookableService: isBookableService(this.product()),
      service: this.isService(),
      outOfStock: !this.isOnDemand() && this.displayStock() === 0,
      orderFlow: this.orderFlow,
      openTab: this.tableContext.isOpenTab(),
    }),
  );

  /** QUI-1309: botón grande: «Agregar a la orden» en la tienda en línea; «Comprar ahora» en las demás. */
  readonly primaryCtaLabel = computed(() =>
    this.orderFlow ? this.ctaLabels().addToCart : this.ctaLabels().buyNow,
  );

  /** QUI-1309: botón pequeño: «Pagar» en la tienda en línea; «Añadir» en las demás. */
  readonly secondaryCtaLabel = computed(() =>
    this.orderFlow ? this.ctaLabels().buyNow : this.ctaLabels().addToCart,
  );

  /** QUI-1060 F2: plan (se consulta a la tienda, no se compra en línea). Per selected variant, like the server (`isPlanSale`). */
  readonly isPlan = computed((): boolean => isBookedPlan(this.product(), this.selectedVariant()));

  readonly selectedVariantUnavailable = computed((): boolean => {
    const variant = this.selectedVariant();
    return variant ? !this.isVariantAvailable(variant) : false;
  });

  /** True when a menu (carta) schedule marks the dish unavailable right now. */
  readonly isOffSchedule = computed(
    (): boolean => this.product()?.is_available_now === false,
  );

  /** Estado del selector de adiciones (sin grupos = no afecta nada). */
  readonly optionState = signal<ProductOptionSelectorState>(EMPTY_OPTION_STATE);

  readonly purchaseDisabled = computed((): boolean => {
    if (this.isOffSchedule()) return true;
    // Adiciones obligatorias pendientes.
    if (this.optionState().hasGroups && !this.optionState().valid) return true;
    if (this.hasMissingVariantAttributes()) return true;
    // Multitarifa: sin presentación elegida no hay precio ni escala que
    // cobrar. La preselección normalmente evita este estado; queda como red
    // de seguridad si TODAS las presentaciones llegan agotadas.
    if (this.hasSaleUnitChoice() && !this.selectedSaleUnit()) return true;
    if (this.isService()) return false;
    if (this.selectedVariantUnavailable()) return true;
    return !this.isOnDemand() && this.displayStock() === 0;
  });

  /** True when the active QR-mode forbids ordering right now — keeps the
   *  product-detail CTAs gated by the same rule as the other 4 surfaces.
   *  The template hides them outright (UX decision: ocultar > bloquear). */
  readonly hideDineInPurchase = computed(
    (): boolean => this.tableContext.hideDineInPurchase(),
  );

  /** Short "Disponible Vie 08:00" label for the off-schedule badge. */
  formatNextAvailable(): string {
    return formatMenuNextAvailable(this.product()?.next_available ?? null);
  }

  /**
   * F-013 — minutos de preparación a pintar (`null` = no renderizar).
   * Comparte `prepMinutesOrNull` con la vitrina y la card: el mismo dato,
   * una sola decisión de render (sub-minuto oculto, flag apagado oculto).
   */
  prepMinutes(value: number | string | null | undefined): number | null {
    return prepMinutesOrNull(value, this.show_preparation_time());
  }

  /** Structured payload for `<app-next-available-notice>`. Mirrors the
   *  same TZ-aware logic used by `menus-showcase` and `menus-page`. */
  readonly nextAvailableDetailed = computed(() => {
    const p = this.product();
    if (!p || p.is_available_now !== false) return null;
    const na = p.next_available ?? null;
    if (!na) return null;
    const tz =
      this.tenantFacade.domainConfig()?.customConfig?.ecommerce?.general?.timezone ?? null;
    return formatNextAvailableDetailed(na, tz, new Date());
  });

  // Quick View Modal
  readonly quickViewOpen = model<boolean>(false);
  selectedProductSlug: string | null = null;

  // Share Modal
  readonly shareModalOpen = model<boolean>(false);

  // Recommendations
  recommendedProducts = signal<EcommerceProduct[]>([]);

  // Review Form
  reviewForm = this.fb.group({
    rating: [5, [Validators.required, Validators.min(1), Validators.max(5)]],
    title: [''],
    comment: ['', [Validators.required, Validators.minLength(10)]],
  });

  // Reviews state
  reviewsList = signal<any[]>([]);
  reviewsLoading = signal(false);
  reviewsPage = signal(1);
  reviewsTotalPages = signal(1);
  reviewsTotalCount = signal(0);
  reviewsSortBy = signal<'recent' | 'helpful'>('recent');
  reviewsEnabled = signal<boolean | null>(null);
  ratingDistribution = signal<Record<number, number>>({
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
  });
  avgRating = signal(0);
  canWriteReview = signal<{ can_review: boolean; reason?: string } | null>(
    null,
  );
  reviewSubmitting = signal(false);
  reviewSubmitted = signal(false);
  reviewErrorMessage = signal<string | null>(null);
  /**
   * Controls the visibility of the review form. Hidden by default so
   * the form doesn't take up space in the reviews section. Toggled
   * via the "Escribir reseña" CTA in the section header.
   */
  showReviewForm = signal(false);

  // Computed
  latestReviews = computed(() => this.reviewsList());

  // Convert ProductDetail to EcommerceProduct for ShareModal
  productForShare = computed((): EcommerceProduct | null => {
    const p = this.product();
    if (!p) return null;
    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      description: p.description,
      base_price: p.base_price,
      final_price: p.final_price,
      is_on_sale: p.is_on_sale,
      image_url: p.image_url,
      image_url_sizes: p.image_url_sizes,
      stock_quantity: p.stock_quantity,
      brand: p.brand,
      categories: p.categories,
    } as EcommerceProduct;
  });

  ngOnInit(): void {
    this.route.params
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const slug = params['slug'];
        if (slug) this.loadProduct(slug);
      });
    this.catalogService
      .getPublicConfig()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.show_preparation_time.set(
            response.data?.ecommerce?.catalog?.show_preparation_time === true,
          );
        },
        error: () => {
          this.show_preparation_time.set(false);
        },
      });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  loadProduct(slug: string): void {
    this.currentSlug = slug;
    // La ficha se reutiliza al volver a otro producto: sus botones se reactivan.
    this.leavingToList.set(false);
    this.isLoading.set(true);
    this.hasError.set(false);
    this.notFound.set(false);
    // Aún no se sabe si es un servicio con reserva: la barra vacía espera.
    this.storeUi.setProductDetailBookable(null);
    this.resetReviewsState();
    this.catalogService.getProductBySlug(slug).subscribe({
      next: (response) => {
        if (response.success && response.data) {
          const product = response.data;
          this.product.set(product);
          this.storeUi.setProductDetailBookable(isBookableService(product));
          this.activeImageUrl.set(product.image_url);
          // Preselección de presentación AQUÍ, en el `next` de la carga, y no
          // en un `effect()`: escribir la señal desde un effect alimentaría
          // `selectedSaleUnit` / `packSize` / `displayPrice` en el mismo tick
          // en que se leen, que es la trampa que zoneless prohíbe.
          this.seedSaleUnit(product);
          if (product.variants?.length) {
            const firstVariant =
              product.variants.find((variant) =>
                this.isVariantAvailable(variant),
              ) ?? product.variants[0];
            this.selectedVariantId.set(firstVariant.id);
            this.resetActiveImageForVariant(firstVariant);
            // Initialize attribute-based selection from first variant's attributes
            if (
              firstVariant.attributes &&
              typeof firstVariant.attributes === 'object'
            ) {
              const attrs: Record<string, string> = {};
              for (const [k, v] of Object.entries(firstVariant.attributes)) {
                attrs[k] = String(v);
              }
              this.selectedAttributes.set(attrs);
            }
          }
          this.loadRecommendations(product);
          this.loadReviews(product.id);
          this.checkCanReview(product.id);
        } else {
          // success:false or empty payload → treat as not available.
          this.notFound.set(true);
          // Sin producto no hay reserva: la barra se comporta como siempre.
          this.storeUi.setProductDetailBookable(false);
        }
        this.isLoading.set(false);
      },
      error: (error) => {
        // A 404 means the product does not exist or is not available for
        // ecommerce → render a graceful "not available" empty state instead
        // of an empty <main>. parseApiError surfaces the backend error_code
        // for distinguishing not-found codes from other failures.
        const parsed = parseApiError(error);
        const status = error?.status;
        const isNotFound =
          status === 404 ||
          parsed.errorCode === 'PROD_NOT_FOUND_001' ||
          parsed.errorCode === 'PRODUCT_NOT_FOUND';
        if (isNotFound) {
          this.notFound.set(true);
        } else {
          this.hasError.set(true);
        }
        this.storeUi.setProductDetailBookable(false);
        this.isLoading.set(false);
      },
    });
  }

  /**
   * Siembra `selectedTierId` con la opción por defecto DISPONIBLE.
   *
   * Orden: `is_default` usable → primera usable → `null`. El backend marca
   * `is_default` en la opción que alimenta `final_price`: la presentación que
   * el comercio eligió, o la unidad suelta cuando no marcó ninguna. Así, si el
   * comerciante marca "Caja" por defecto, la vitrina abre en Caja.
   *
   * `null` como resultado del último tramo (todo agotado) cae en la unidad
   * suelta si el producto la ofrece —y ésa también está agotada, así que el CTA
   * queda bloqueado por stock— o en ninguna opción si no la ofrece.
   */
  private seedSaleUnit(product: ProductDetail): void {
    if (product.variants?.length) {
      this.selectedTierId.set(null);
      return;
    }
    const units = product.available_sale_units ?? [];
    if (units.length === 0) {
      this.selectedTierId.set(null);
      return;
    }
    // `available_packages === null` = no rastrea inventario, NO agotado.
    const usable = (u: SaleUnitOption) =>
      u.is_available !== false && u.available_packages !== 0;
    const chosen =
      units.find((u) => u.is_default && usable(u)) ?? units.find(usable);
    this.selectedTierId.set(chosen?.price_tier_id ?? null);
    this.quantity.set(1);
  }

  /**
   * Cambio de presentación desde el selector.
   *
   * La cantidad SIEMPRE vuelve a 1: no se convierten magnitudes. El POS sí
   * convierte (~25 líneas delicadas en `pos-cart.service.ts`) porque el
   * cajero ya capturó una medida física que no puede perder; aquí el
   * comprador acaba de tocar un chip y no ha capturado nada. Replicar esa
   * conversión sería el mayor riesgo de la fase, y está fuera de alcance.
   *
   * Se usa el par `[selectedTierId]` + `(selectedTierIdChange)` en vez del
   * azúcar `[(...)]` precisamente para tener este seam: con banana-in-a-box
   * la señal se escribiría sola y el reset de cantidad tendría que vivir en
   * un `effect()`, que es lo que zoneless prohíbe.
   */
  onSaleUnitChange(tierId: number | null): void {
    if (this.selectedTierId() === tierId) return;
    this.selectedTierId.set(tierId);
    this.quantity.set(1);
  }

  /** Retry loading the current product after a generic load error. */
  retryLoad(): void {
    if (this.currentSlug) this.loadProduct(this.currentSlug);
  }

  /** Navigate back to the storefront catalog. */
  goToCatalog(): void {
    this.router.navigate(['/catalog']);
  }

  loadRecommendations(product: ProductDetail): void {
    const query: CatalogQuery = { limit: 10, sort_by: 'newest' };
    if (product.categories?.length)
      query.category_id = product.categories[0].id;
    // CP-ECOM-PROMO-UX-001 R3-m2: pipe the request through
    // `takeUntilDestroyed(this.destroyRef)` so navigating away mid-fetch
    // doesn't leak — the response would otherwise arrive after destroy and
    // write to `recommendedProducts()` against a dead component.
    this.catalogService
      .getProducts(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.recommendedProducts.set(
            response.data.filter((p) => p.id !== product.id),
          );
        },
      });
  }

  loadReviews(productId: number): void {
    this.reviewsLoading.set(true);
    this.reviewErrorMessage.set(null);
    this.reviewsService
      .getProductReviews(productId, {
        page: this.reviewsPage(),
        limit: 5,
        sort_by: this.reviewsSortBy(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (res.success !== false) {
            if (res.enabled === false) {
              this.reviewsEnabled.set(false);
              this.clearReviews();
              this.reviewsLoading.set(false);
              return;
            }
            this.reviewsEnabled.set(true);
            this.reviewsList.set(res.reviews || []);
            this.reviewsTotalPages.set(res.meta?.totalPages || 1);
            this.reviewsTotalCount.set(res.total_count || 0);
            this.ratingDistribution.set(
              res.rating_distribution || { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
            );
            this.avgRating.set(res.avg_rating || 0);
          }
          this.reviewsLoading.set(false);
        },
        error: (error) => {
          const parsed = parseApiError(error);
          if (parsed.errorCode === 'REV_DISABLED_001') {
            this.reviewsEnabled.set(false);
            this.clearReviews();
          } else {
            this.reviewsEnabled.set(true);
            this.reviewErrorMessage.set(parsed.userMessage);
          }
          this.reviewsLoading.set(false);
        },
      });
  }

  checkCanReview(productId: number): void {
    this.reviewsService
      .canReview(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (res.success !== false) {
            this.canWriteReview.set(res.data);
            if (res.data?.reason === 'reviews_disabled') {
              this.reviewsEnabled.set(false);
              this.clearReviews();
            }
          }
        },
        error: (error) => {
          const parsed = parseApiError(error);
          if (parsed.errorCode === 'REV_DISABLED_001') {
            this.reviewsEnabled.set(false);
            this.clearReviews();
          }
        },
      });
  }

  /**
   * QUI-794 — la UI antes ocultaba el CTA del formulario sin decir POR QUÉ.
   * Ahora traduce cada `reason` del backend en un mensaje honesto que el
   * template muestra bajo la lista de reseñas:
   *
   *   unauthenticated     → "Inicia sesión para escribir una reseña"
   *   no_purchase         → "Necesitas una orden entregada para reseñar"
   *   already_reviewed    → "Ya escribiste una reseña para este producto"
   *   reviews_disabled    → null (la sección ya se oculta arriba)
   *   can_review: true    → null (el CTA del template es el mensaje)
   */
  reviewNotEligibleMessage(): string | null {
    const data = this.canWriteReview();
    if (!data || data.can_review) return null;
    switch (data.reason) {
      case 'unauthenticated':
        return 'Inicia sesión para escribir una reseña de este producto.';
      case 'no_purchase':
        return 'Necesitas una orden entregada de este producto para escribir una reseña.';
      case 'already_reviewed':
        return 'Ya escribiste una reseña para este producto.';
      default:
        return null;
    }
  }

  onReviewsPageChange(page: number): void {
    this.reviewsPage.set(page);
    const p = this.product();
    if (p) this.loadReviews(p.id);
  }

  onReviewsSortChange(sortBy: 'recent' | 'helpful'): void {
    this.reviewsSortBy.set(sortBy);
    this.reviewsPage.set(1);
    const p = this.product();
    if (p) this.loadReviews(p.id);
  }

  onVoteReview(reviewId: number, isHelpful: boolean): void {
    this.reviewErrorMessage.set(null);
    this.reviewsService
      .voteReview(reviewId, isHelpful)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          const p = this.product();
          if (p) this.loadReviews(p.id);
        },
        error: (error) => this.handleReviewActionError(error),
      });
  }

  setActiveImage(url: string): void {
    this.activeImageUrl.set(url);
  }

  private resetActiveImageForVariant(variant: ProductVariantDetail | null): void {
    const product = this.product();
    const mainImage = product?.images?.find((image) => image.is_main)?.image_url
      ?? product?.images?.[0]?.image_url
      ?? product?.image_url
      ?? null;
    this.activeImageUrl.set(variant?.image_url ?? mainImage);
  }

  selectVariant(variant: ProductVariantDetail): void {
    if (!this.isVariantAvailable(variant)) return;

    this.selectedVariantId.set(variant.id);
    this.resetActiveImageForVariant(variant);
    // Reset quantity if it exceeds variant stock (skip for on-demand products)
    const stock = variant.available_stock ?? variant.stock_quantity ?? 0;
    if (!this.isOnDemand() && this.quantity() > stock) {
      this.quantity.set(Math.max(1, stock));
    }
  }

  selectAttributeValue(groupName: string, value: string): void {
    if (!this.getAvailableValues(groupName).includes(value)) return;

    this.selectedAttributes.update((current) => {
      const next = { ...current };
      // Toggle off if re-clicking the same value
      if (next[groupName] === value) {
        delete next[groupName];
      } else {
        next[groupName] = value;
      }
      return next;
    });
    // If the matched variant is resolved, update the selected variant ID and image
    const matched = this.matchedVariant();
    if (matched) {
      this.selectedVariantId.set(matched.id);
      this.resetActiveImageForVariant(matched);
      const matchedStock = matched.available_stock ?? matched.stock_quantity ?? 0;
      if (!this.isOnDemand() && this.quantity() > matchedStock) {
        this.quantity.set(Math.max(1, matchedStock));
      }
    } else {
      this.selectedVariantId.set(null);
      this.resetActiveImageForVariant(null);
    }
  }

  toggleDescription(): void {
    this.isDescriptionExpanded.update((v) => !v);
  }

  onAddToCart(product: EcommerceProduct | ProductDetail): void {
    // For services that require booking, redirect to booking page
    if (
      'requires_booking' in product &&
      product.requires_booking &&
      'product_type' in product &&
      product.product_type === 'service'
    ) {
      this.router.navigate(['/book', product.id], {
        queryParams: this.selectedVariantId()
          ? { variant_id: this.selectedVariantId() }
          : undefined,
      });
      return;
    }
    // Chokepoint (D3): mesa-vs-cart routing lives in `cartService.addProduct`.
    // Se usa la SOBRECARGA de objeto para poder mandar la presentación
    // elegida; la forma posicional sigue disponible para el resto del app.
    const result = this.cartService.addProduct(
      product.id,
      this.quantity(),
      this.buildAddOptions(),
    );
    if (result) {
      result.subscribe();
    }
  }

  /**
   * QUI-1309 — botón grande «Agregar a la orden»: agrega con lo elegido
   * (variante, presentación, adiciones, cantidad) por el mismo camino que
   * «Añadir» y, si quedó agregado, vuelve a la lista de donde vino (carta,
   * inicio o catálogo). Un servicio con reserva va a agendar, como antes.
   */
  onAddToOrder(product: ProductDetail): void {
    if (this.orderBusy()) return;
    if (isBookableService(product)) {
      this.onAddToCart(product);
      return;
    }
    const result = this.cartService.addProduct(
      product.id,
      this.quantity(),
      this.buildAddOptions(),
    );
    if (result) {
      this.addingToOrder.set(true);
      result
        .pipe(
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.addingToOrder.set(false)),
        )
        .subscribe({
          next: (res: { success?: boolean } | null) => {
            if (this.tableContext.isOpenTab()) {
              // Mesa: `addProduct` ya avisó; `null` = el servidor rechazó.
              if (res?.success) this.goBackToList();
              return;
            }
            this.toast.success(`Se agregó ${product.name} a la orden`);
            this.goBackToList();
          },
          // La ruta con sesión no avisa el error: se informa y se queda aquí.
          error: (err) => this.toast.error(parseApiError(err).userMessage),
        });
      return;
    }
    // Mesa activa sin cuenta abierta: `addProduct` no agregó nada.
    if (this.tableContext.isActive()) return;
    // Invitado: el carrito local ya quedó actualizado.
    this.toast.success(`Se agregó ${product.name} a la orden`);
    this.goBackToList();
  }

  /**
   * Vuelve a la pantalla anterior de la tienda. Solo usa «atrás» cuando el
   * detalle se abrió desde otra pantalla de la tienda (una navegación de la
   * app que agregó su entrada al historial). Si se entró directo (enlace
   * compartido, recarga) o se llegó con atrás/adelante del navegador, no se
   * sabe qué hay antes en el historial (`navigationId` cuenta navegaciones, no
   * entradas): se va al inicio de la tienda.
   */
  private goBackToList(): void {
    this.leavingToList.set(true);
    const nav = this.router.lastSuccessfulNavigation;
    const openedFromStore =
      !!nav?.previousNavigation &&
      nav.trigger === 'imperative' &&
      !nav.extras?.replaceUrl &&
      !nav.extras?.skipLocationChange;
    if (openedFromStore) {
      this.location.back();
      return;
    }
    this.router.navigateByUrl('/');
  }

  /**
   * Ícono del botón pequeño. Tienda en línea («Pagar»): agenda para servicios
   * con reserva, pago para el resto. Demás superficies («Añadir»): carrito.
   */
  secondaryCtaIcon(): string {
    if (!this.orderFlow) return 'shopping-cart';
    return isBookableService(this.product()) ? 'calendar-check' : 'credit-card';
  }

  /** QUI-1309: botón grande de la ficha según la superficie. */
  onPrimaryCta(product: ProductDetail): void {
    if (this.orderFlow) {
      this.onAddToOrder(product);
      return;
    }
    this.onBuyNow(product);
  }

  /** QUI-1309: botón pequeño de la ficha según la superficie. */
  onSecondaryCta(product: ProductDetail): void {
    if (this.orderFlow) {
      this.onBuyNow(product);
      return;
    }
    this.onAddToCart(product);
  }

  onQuickView(product: EcommerceProduct): void {
    this.selectedProductSlug = product.slug;
    this.quickViewOpen.set(true);
  }
  onShareClick(): void {
    this.shareModalOpen.set(true);
  }

  /** A plan is always booked from /book/:id (people, date and the server quote). */
  onBookPlan(product: EcommerceProduct | ProductDetail): void {
    this.router.navigate(['/book', product.id]);
  }

  onBuyNow(product: ProductDetail): void {
    // For services that require booking, go to booking page
    if (this.isService() && product.requires_booking) {
      this.router.navigate(['/book', product.id], {
        queryParams: this.selectedVariantId()
          ? { variant_id: this.selectedVariantId() }
          : undefined,
      });
      return;
    }
    // For regular products or services without booking, add to cart and go to cart
    // Chokepoint (D3): mesa-vs-cart routing lives in `cartService.addProduct`.
    // Se usa la SOBRECARGA de objeto para poder mandar la presentación
    // elegida; la forma posicional sigue disponible para el resto del app.
    const result = this.cartService.addProduct(
      product.id,
      this.quantity(),
      this.buildAddOptions(),
    );
    if (result) {
      result.subscribe(() => this.router.navigate(['/cart']));
    } else {
      this.router.navigate(['/cart']);
    }
  }

  /**
   * Opciones de adición: variante O presentación (QUI-648 garantiza que nunca
   * coexisten). `saleUnitInfo.price` es el precio del PAQUETE ENTERO — el
   * carrito invitado lo cachea tal cual y multiplica por cantidad, jamás por
   * `units_per_package`.
   */
  private buildAddOptions(): AddProductOptions {
    const variant = this.selectedVariant();
    // Unidad suelta ⇒ `null`: ni `priceTierId` ni `saleUnitInfo`, que es
    // literalmente la línea de siempre.
    const unit = this.selectedPresentation();
    return {
      variantId: this.selectedVariantId() ?? undefined,
      variantInfo: variant
        ? { name: variant.name, sku: variant.sku, price: variant.final_price }
        : undefined,
      priceTierId: unit?.price_tier_id ?? undefined,
      saleUnitInfo: unit
        ? {
            name: unit.name,
            units_per_package: unit.units_per_package,
            price: unit.price,
          }
        : undefined,
      optionSelection: this.optionState().selection ?? undefined,
    };
  }

  private variantTracksInventory(variant: ProductVariantDetail): boolean {
    if (typeof variant.effective_track_inventory === 'boolean') {
      return variant.effective_track_inventory;
    }

    const productTracksInventory = this.product()?.track_inventory ?? true;
    return variant.track_inventory_override ?? productTracksInventory;
  }

  isVariantAvailable(variant: ProductVariantDetail): boolean {
    if (typeof variant.is_available === 'boolean') return variant.is_available;
    if (!this.variantTracksInventory(variant)) return true;
    return (variant.available_stock ?? variant.stock_quantity ?? 0) > 0;
  }

  /**
   * Toggles the review form. Triggered by the "Escribir reseña" CTA
   * in the reviews section header. The form is hidden by default and
   * becomes visible when the user clicks the button.
   */
  openReviewForm(): void {
    this.showReviewForm.set(!this.showReviewForm());
    if (this.showReviewForm()) {
      // Wait for Angular to render the form, then smooth-scroll it
      // into view and move focus to the first interactive field for
      // keyboard / screen-reader users (a11y: the CTA advertised this
      // section via aria-controls="rv-form-section").
      queueMicrotask(() => {
        const form = document.getElementById('rv-form-section');
        form?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const firstInput = form?.querySelector(
          'input, textarea, select',
        ) as HTMLElement | null;
        firstInput?.focus();
      });
    }
  }

  onSubmitReview(): void {
    if (this.reviewForm.invalid) return;
    const p = this.product();
    if (!p) return;
    this.reviewSubmitting.set(true);
    this.reviewErrorMessage.set(null);
    this.reviewsService
      .submitReview({
        product_id: p.id,
        rating: this.reviewForm.get('rating')?.value ?? 5,
        title: this.reviewForm.get('title')?.value || undefined,
        comment: this.reviewForm.get('comment')?.value ?? '',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reviewSubmitting.set(false);
          this.reviewSubmitted.set(true);
          this.reviewForm.reset({ rating: 5, comment: '', title: '' });
          this.loadReviews(p.id);
          this.checkCanReview(p.id);
        },
        error: (error) => {
          this.reviewSubmitting.set(false);
          this.handleReviewActionError(error);
        },
      });
  }

  private resetReviewsState(): void {
    this.reviewsEnabled.set(null);
    this.reviewErrorMessage.set(null);
    this.reviewSubmitted.set(false);
    this.canWriteReview.set(null);
    this.reviewsPage.set(1);
    this.reviewsSortBy.set('recent');
    this.clearReviews();
  }

  private clearReviews(): void {
    this.reviewsList.set([]);
    this.reviewsTotalPages.set(1);
    this.reviewsTotalCount.set(0);
    this.ratingDistribution.set({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });
    this.avgRating.set(0);
  }

  private handleReviewActionError(error: unknown): void {
    const parsed = parseApiError(error);
    if (parsed.errorCode === 'REV_DISABLED_001') {
      this.reviewsEnabled.set(false);
      this.clearReviews();
      return;
    }

    this.reviewErrorMessage.set(parsed.userMessage);
  }
}
