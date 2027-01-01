import { toStockUnitsByFactor } from '@money-kernel/uom-conversion';
import {
  Component,
  ElementRef,
  NO_ERRORS_SCHEMA,
  OnInit,
  input,
  output,
  inject,
  effect,
  signal,
  computed,
  DestroyRef,
  viewChild,
  untracked,
} from '@angular/core';
import { Subject, distinctUntilChanged, firstValueFrom, of } from 'rxjs';
import { map, switchMap, catchError } from 'rxjs/operators';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Store } from '@ngrx/store';

import {
  IconComponent,
  ButtonComponent,
  InputsearchComponent,
  ToastService,
  DialogService,
  OptionsDropdownComponent,
  FilterConfig,
  FilterValues,
  BadgeComponent,
} from '../../../../../shared/components';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import {
  FREE_SERVICE_LABEL,
  isFreeService,
  showsFreeServiceLabel,
} from '../../../../../shared/utils/free-service.util';
import { Router } from '@angular/router';

import {
  OPTIONS_ON_SAVED_ORDER_MESSAGE,
  PosCartService,
} from '../services/pos-cart.service';
import {
  PosProductService,
  PosProductVariant,
  Product,
  PosProductsLoadError,
  SearchFilters,
  SearchRankMeta,
  SearchResult,
  isPosProductsLoadError,
} from '../services/pos-product.service';
import {
  DEFAULT_POS_PRODUCT_SORT,
  POS_PRODUCT_SORT_OPTIONS,
  PosProductSortPreferenceService,
  toPosProductSort,
  type PosProductSortChoice,
} from '../services/pos-product-sort-preference.service';
import { PosScaleService } from '../services/pos-scale.service';
import { POS_PRODUCT_PICKER_MODALS } from './pos-product-picker-modals.template';
import { trackConsumedSearch } from '../utils/pos-consumed-search.util';
import {
  PosSaleUnitService,
  PosSaleUnitConfig,
} from '../services/pos-sale-unit.service';
import { ManualWeighResult } from './pos-manual-weight-modal.component';
import {
  capturesInSaleUnit,
  MAX_WEIGH_AMOUNT,
  priceUnitLabel,
  weighMaxFor,
} from '../utils/manual-weigh.util';
import { availableStockLabel } from '../utils/product-card-stock.util';
import { findExactMatch } from '../utils/product-code-match.util';
import { PRESENTATION_ON_TABLE_MESSAGE } from '../utils/line-units.util';
import {
  REGISTER_REQUIRED_MESSAGE,
  isRegisterStockGateActive,
} from '../utils/register-stock-gate.util';
import { PosRestaurantIntegrationService } from '../services/pos-restaurant-integration.service';
import { PosVariantSelectorComponent } from './pos-variant-selector/pos-variant-selector.component';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { PosOptionSelectorComponent } from './pos-option-selector/pos-option-selector.component';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  PosOptionSelection,
  PosProductOptionGroup,
  PosProductOptionsService,
} from '../services/pos-product-options.service';
import { PosStockSourcingModalComponent } from './pos-stock-sourcing-modal.component';
import { PosSerialSelectionModalComponent } from './pos-serial-selection-modal/pos-serial-selection-modal.component';
import {
  PosCategoryPill,
  PosCategoryPillsComponent,
} from './pos-category-pills/pos-category-pills.component';
import { CategoriesService } from '../../products/services/categories.service';
import { MultiSelectorOption } from '../../../../../shared/components/multi-selector/multi-selector.component';
import { SerialNumbersService } from '../../serial-numbers/services/serial-numbers.service';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { PosApiService } from '../services/pos-api.service';
import { StockSourcingSuggestionResponse } from '../models/sourcing.model';
import { posProductNeedsSchedule } from '../utils/pos-service-schedule.util';
import { tableLineOptionIds } from '../models/cart.model';
import { environment } from '../../../../../../environments/environment';
import {
  selectAccessToken,
  selectUser,
  selectStoreSettings,
} from '../../../../../core/store/auth/auth.selectors';
import {
  ProductQueryDto,
  Brand,
  ProductCategory,
} from '../../products/interfaces';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY } from '../../../../../shared/utils/image-sizes.util';

/**
 * Minimal typed view of an active order-scope promotion, mapped from the
 * `/store/promotions/active` response. Only the fields the grid chip needs.
 */
interface ActiveOrderPromotion {
  id: number;
  name: string;
  type: 'percentage' | 'fixed_amount';
  value: number;
  minPurchaseAmount: number | null;
  /**
   * Backend-defined priority that determines this promo as the winner. Per
   * Edward's winner-takes-all design, the LOWEST priority number wins
   * (priority 1 = highest importance). Tie-broken by lowest id. Optional
   * for back-compat with older backend versions.
   */
  priority?: number;
}

/**
 * CP-pos-smart-search · E.1 — request paginado de la grilla. `seq` es la
 * identidad monótona del stream: el handler dropea respuestas cuya `seq`
 * ya fue superseded (F-058).
 */
interface ProductsPageRequest {
  filters: SearchFilters;
  page: number;
  append: boolean;
  seq: number;
}

/**
 * CP-pos-smart-search · E.1 — espejo frontend de `STOPWORDS_ES_SEARCH`
 * (backend: `common/utils/search-text.util.ts`, forma normalizada sin
 * acentos). Solo para decidir el hint F-099/ERR-20; el filtrado real es
 * backend. Si el backend añade stopwords, este set se re-sincroniza.
 */
const POS_SEARCH_STOPWORDS_ES: ReadonlySet<string> = new Set([
  'a', 'al', 'ante', 'aquel', 'aquella', 'aquellas', 'aquellos', 'bajo',
  'cabe', 'como', 'con', 'contra', 'cual', 'cuales', 'cuando', 'de',
  'del', 'desde', 'donde', 'durante', 'e', 'el', 'ella', 'ellas', 'ello',
  'ellos', 'en', 'entre', 'esa', 'esas', 'ese', 'eso', 'esos', 'esta',
  'estas', 'este', 'estos', 'hacia', 'hasta', 'la', 'las', 'le', 'les',
  'lo', 'los', 'mas', 'mediante', 'mi', 'mis', 'muy', 'ni', 'nos', 'o',
  'para', 'pero', 'por', 'porque', 'que', 'se', 'segun', 'sin', 'sobre',
  'su', 'sus', 'tan', 'te', 'tras', 'tu', 'tus', 'u', 'un', 'una',
  'unas', 'unos', 'versus', 'vs', 'y',
]);

/** Normalización mínima espejo de `normalizeSearchText` (solo hint UI). */
function normalizeHintText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * True cuando la query solo trae stopwords (`de la`) — el backend cae al
 * fallback frase-legacy (ERR-20) y la UI debe mostrar el hint F-099.
 */
function isStopwordsOnlyQuery(query: string): boolean {
  const tokens = normalizeHintText(query)
    .split(/[^a-z0-9ñ]+/)
    .filter((token) => token.length > 0);
  return (
    tokens.length > 0 &&
    tokens.every((token) => POS_SEARCH_STOPWORDS_ES.has(token))
  );
}

/** True cuando la query trae 2+ tokens (copy de vacío multi-token, F-064). */
function isMultiTokenQuery(query: string): boolean {
  return query.trim().split(/\s+/).filter(Boolean).length >= 2;
}

/**
 * QUI-648 / QUI-1277 — presentación que resolvió el código escaneado, o null
 * si el producto se agregó por toque o búsqueda.
 */
export function scannedPriceTierIdOf(product: {
  scanned_price_tier_id?: number | null;
}): number | null {
  const id = Number(product?.scanned_price_tier_id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : null;
}

@Component({
  selector: 'app-pos-product-selection',
  standalone: true,
  imports: [
    AppImageDirective,
    FormsModule,
    IconComponent,
    ButtonComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    CurrencyPipe,
    PosVariantSelectorComponent,
    PosOptionSelectorComponent,
    PosStockSourcingModalComponent,
    PosSerialSelectionModalComponent,
    BadgeComponent,
    PosCategoryPillsComponent,
  ],
  schemas: [NO_ERRORS_SCHEMA],
  template: `
    <div
      class="h-full flex flex-col bg-slate-50 min-w-0 overflow-hidden w-full"
    >
      <!-- Products Header -->
      <div
        class="px-3 lg:px-4 py-2.5 bg-white border-b border-slate-200/80 shrink-0 shadow-2xs product-header"
      >
        <!-- Single header row: count badge + search + filters -->
        <div class="flex items-center gap-2 lg:gap-3 w-full">
          <!-- Input de búsqueda -->
          <app-inputsearch
            class="flex-1"
            size="md"
            placeholder="Buscar por nombre, SKU o código de barras…"
            ariaLabel="Buscar productos"
            [debounceTime]="300"
            [autofocus]="false"
            [ngModel]="searchQuery()"
            (ngModelChange)="searchQuery.set($event)"
            (searchChange)="onSearch($event)"
            (enter)="onSearchEnter()"
          />

          <!-- Componente de filtros -->
          <app-options-dropdown
            [adaptive]="true"
            [filters]="filterConfigs"
            [filterValues]="filterValues()"
            [isLoading]="loading()"
            title="Filtros"
            triggerLabel="Filtros"
            (filterChange)="onOptionsFilterChange($event)"
            (clearAllFilters)="onClearFilters()"
            class="shrink-0 pos-filters-dropdown"
          ></app-options-dropdown>

          <!-- Ítem libre (Stitch PSVERSION0001; abre el modal compartido vía POS) -->
          <button
            type="button"
            class="h-10 sm:h-11 w-10 sm:w-auto px-0 sm:px-3.5 bg-white border border-primary/30 text-primary hover:bg-primary/10 text-xs font-bold rounded-xl transition-colors shadow-2xs shrink-0 flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            (click)="openCustomItemModal.emit()"
            [disabled]="!canCreateCustomItems()"
            title="Agregar ítem manual"
            aria-label="Agregar ítem libre"
          >
            <app-icon name="plus" [size]="16"></app-icon>
            <span class="hidden sm:inline">Ítem libre</span>
          </button>

          <!-- Botón de cola de clientes (si hay cola activa con turnos) -->
          @if (queueEnabled() && queueCount() > 0) {
            <button
              class="relative flex items-center justify-center w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-accent/10 hover:bg-accent/20 transition-colors border border-accent/30 shrink-0"
              (click)="openQueueModal.emit()"
              title="Cola de clientes ({{ queueCount() }})"
              [attr.aria-label]="
                'Cola de clientes, ' + queueCount() + ' en espera'
              "
            >
              <app-icon name="users" [size]="18" class="text-accent"></app-icon>
              <span
                class="absolute -top-1.5 -right-1.5 min-w-[20px] h-5 flex items-center justify-center rounded-full bg-accent text-white text-xs font-bold px-1"
              >
                {{ queueCount() }}
              </span>
            </button>
          }
        </div>

        <!-- Barra táctil de categorías (Stitch PSVERSION0001 paso 2).
             Escribe al mismo filtro category_id que el dropdown Filtros.
             QUI-1315: las que más vende la tienda (todas, en fila
             compacta desplazable, visible también en celular). -->
        @if (topCategoriesStatus() === 'loading' || categoryPills().length > 1) {
          <app-pos-category-pills
            [categories]="categoryPills()"
            [loading]="topCategoriesStatus() === 'loading'"
            [selectedId]="selectedCategory()?.id ?? ''"
            [totalCount]="totalResults()"
            (categorySelected)="onCategoryPillSelected($event)"
          />
        }

        <!-- General order-scope promotion notice. Order-scope auto-apply
             promotions discount the WHOLE order (not a single product), so
             they cannot be surfaced on a per-product card — they get one
             discreet view-level chip here. Source: /store/promotions/active
             filtered to scope='order' && is_auto_apply. -->
        @if (orderPromoNotice(); as notice) {
          <div class="mt-2 flex">
            <app-badge
              variant="success"
              size="sm"
              badgeStyle="outline"
              class="min-w-0"
            >
              <app-icon name="ticket" [size]="13" class="mr-1 shrink-0" />
              <span class="truncate max-w-[220px] sm:max-w-[360px]">{{
                notice
              }}</span>
            </app-badge>
          </div>
        }

        <!-- E.1 — hint stopwords (F-099/ERR-20): la query solo trae palabras
             comunes y el backend cae al fallback frase-legacy. -->
        @if (showStopwordsHint()) {
          <p class="mt-2 text-xs text-neutral-600" role="note">
            Palabras muy comunes: prueba con palabras del producto, ej. 'aceite
            casa'.
          </p>
        }

        <!-- E.1 — chip orden degradado (F-011/ERR-17): visible + dismissible
             cuando meta.search.degraded. Total honesto, orden aproximado. -->
        @if (showDegradedChip()) {
          <div class="mt-2 flex">
            <app-badge
              variant="warning"
              size="sm"
              badgeStyle="outline"
              class="min-w-0"
            >
              <app-icon
                name="alert-triangle"
                [size]="13"
                class="mr-1 shrink-0"
              />
              <span class="truncate max-w-[220px] sm:max-w-[360px]">
                Muchos resultados: orden aproximado. Agrega más palabras.
              </span>
              <button
                type="button"
                class="ml-1 flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-full p-0.5 hover:bg-warning/20"
                aria-label="Descartar aviso de orden aproximado"
                (click)="degradedDismissed.set(true)"
              >
                <app-icon name="x" [size]="12"></app-icon>
              </button>
            </app-badge>
          </div>
        }

      </div>

      <!-- Products Content -->
      <div
        #productsScroll
        tabindex="-1"
        class="flex-1 overflow-y-auto min-h-0 p-3 lg:p-4 relative z-0 outline-none"
        (pointerdown)="onGridPointerDown()"
        (pointerup)="onGridPointerUp()"
        (pointercancel)="onGridPointerUp()"
      >
        <!-- Loading State: spinner full SOLO en primera carga (F-056). Con
             grilla previa, la búsqueda refresca sin destruir (ver overlay). -->
        @if (loading() && filteredProducts().length === 0 && !loadError()) {
          <div class="p-8 text-center" role="status">
            <div
              class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
            ></div>
            <p class="mt-2 text-neutral-600">Cargando productos...</p>
          </div>
        }

        <!-- E.1 — banner de error página 1 (F-036/F-065): mensaje por causa +
             reintento. Jamás se pinta como vacío: si hay grilla previa se
             conserva debajo (dimmeada). Sin toast duplicado. -->
        @if (loadError(); as err) {
          <div
            class="mb-3 flex items-center gap-3 rounded-card border border-error/40 bg-error/10 px-3 py-2.5"
            role="alert"
          >
            <app-icon
              name="alert-triangle"
              [size]="18"
              class="text-error shrink-0"
            ></app-icon>
            <p class="flex-1 text-xs sm:text-sm text-text-primary">
              {{ err.message }}
            </p>
            <app-button
              variant="outline"
              size="sm"
              customClasses="shrink-0"
              ariaLabel="Reintentar cargar productos"
              (clicked)="retryLoad()"
            >
              Reintentar
            </app-button>
          </div>
        }

        <!-- Empty State -->
        @if (
          registerRequired() ||
          (!loading() &&
            !searching() &&
            !loadError() &&
            filteredProducts().length === 0)
        ) {
          <div
            class="flex flex-col items-center justify-center h-64 text-center p-8"
          >
            <div
              class="w-20 h-20 rounded-2xl flex items-center justify-center mb-4"
              style="background-color: var(--color-primary-light)"
            >
              <app-icon
                name="package-open"
                [size]="36"
                color="var(--color-primary)"
              ></app-icon>
            </div>
            <h3 class="text-lg font-semibold text-text-primary mb-2">
              {{ getEmptyStateTitle() }}
            </h3>
            <p class="text-sm text-neutral-600 mb-4 max-w-xs mx-auto">
              {{ getEmptyStateDescription() }}
            </p>
            <!-- E.1 (F-100) — la acción cumple lo que promete: con filtros
                 activos limpia ambos scopes, no solo el texto. -->
            @if (showEmptyAction()) {
              <app-button
                variant="outline"
                size="md"
                (clicked)="onEmptyAction()"
              >
                {{ emptyActionLabel() }}
              </app-button>
            }
          </div>
        }

        <!-- Modern Compact Products Grid. La grilla previa persiste durante
             búsquedas (dim + overlay "Buscando…", F-056/F-067): swap atómico
             al responder, nunca flash a vacío. -->
        @if (filteredProducts().length > 0 && !registerRequired()) {
          <!-- Mobile Product Cards: Stitch Horizontal Compact Format (lg:hidden) -->
          <div
            role="list"
            aria-label="Resultados de productos móviles"
            [attr.aria-busy]="searching()"
            [class.opacity-60]="searching()"
            class="flex flex-col gap-2 lg:hidden transition-opacity duration-150"
          >
            @for (
              product of filteredProducts();
              track trackByProductId($index, product)
            ) {
              <article
                role="listitem"
                tabindex="0"
                [attr.aria-label]="productCardLabel(product)"
                [attr.aria-disabled]="isProductCardUnavailable(product) || null"
                (click)="onProductCardClick(product)"
                (keydown)="onProductCardKeydown($event, product)"
                class="flex flex-row items-center p-2 rounded-xl bg-white border border-slate-200/90 shadow-2xs gap-2.5 hover:border-primary active:scale-[0.99] transition-all cursor-pointer group select-none"
                [class.opacity-50]="isProductCardUnavailable(product)"
                [class.cursor-not-allowed]="isProductCardUnavailable(product)"
                [class.border-primary]="cartQtyFor(product.id) > 0"
                [class.bg-primary/2]="cartQtyFor(product.id) > 0"
              >
                <!-- Thumbnail -->
                <div
                  class="w-14 h-14 rounded-lg bg-slate-50 border border-slate-100 flex items-center justify-center shrink-0 overflow-hidden p-1 relative"
                >
                  @if (product.image_url || product.image) {
                    <img
                      [appImage]="product.image_url || product.image"
                      display="112px"
                      [alt]="product.name"
                      class="w-full h-full object-contain mix-blend-multiply group-hover:scale-105 transition-transform"
                      (error)="onImageError($event)"
                    />
                  } @else {
                    <app-icon
                      name="image"
                      [size]="20"
                      class="text-slate-400"
                    ></app-icon>
                  }

                  @if (product.pricing_type === 'weight') {
                    <div
                      class="absolute bottom-0.5 left-0.5 px-1 py-0.2 rounded text-[8px] font-bold bg-blue-700 text-white"
                    >
                      Peso
                    </div>
                  }
                </div>

                <!-- Info -->
                <div class="flex-1 min-w-0 pr-1 leading-tight">
                  <div class="flex items-center gap-1.5">
                    <h3
                      class="text-xs font-bold text-slate-800 truncate group-hover:text-primary transition-colors"
                      [title]="product.name"
                    >
                      {{ product.name }}
                    </h3>
                    @if (product.has_variants) {
                      <span
                        class="text-[9px] font-semibold text-primary bg-primary/10 border border-primary/20 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        Variantes
                      </span>
                    } @else if (isProductCardUnavailable(product)) {
                      <span
                        class="text-[9px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        Agotado
                      </span>
                    } @else if (isProductOversellCandidate(product)) {
                      <span class="text-[9px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded-full shrink-0">Sobreventa</span>
                    } @else if (isProductLowStock(product)) {
                      <span
                        class="text-[9px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        Últimas {{ product.stock }}
                      </span>
                    } @else {
                      <!-- QUI-986: con inventario muestra la cantidad, como en escritorio. -->
                      <span
                        class="text-[9px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        {{ availableStockLabel(product, stockUnitCode(product)) }}
                      </span>
                    }
                    @if (product.active_promotion) {
                      <span
                        class="text-[9px] font-semibold text-emerald-800 bg-emerald-100 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        {{ product.active_promotion.badge_label }}
                      </span>
                    } @else if (isSaleOnly(product)) {
                      <!-- B5/B14 — oferta directa sin promoción auto-aplicada:
                           no hay "precio regular" seguro para tachar (ver
                           isSaleOnly), así que sólo se muestra la insignia. -->
                      <span
                        class="text-[9px] font-semibold text-emerald-800 bg-emerald-100 px-1.5 py-0.2 rounded-full shrink-0"
                      >
                        Oferta
                      </span>
                    }
                  </div>

                  <p class="text-[10px] text-slate-400 truncate mt-0.5">
                    {{
                      product.description ||
                      product.category?.name ||
                      (product.sku ? 'SKU: ' + product.sku : '')
                    }}
                  </p>

                  <div class="text-xs font-black text-slate-900 mt-1 flex items-baseline gap-1.5">
                    @if (product.variants_price?.from) {
                      <span class="text-[10px] font-normal text-slate-500">Desde</span>
                    }
                    @if (hasGenuinePromotion(product)) {
                      <span>{{ promotionalPrice(product) | currency }}</span>
                      <span class="text-[10px] text-slate-400 line-through font-normal">
                        {{ regularPrice(product) | currency }}
                      </span>
                    } @else if (showsFreeServiceLabel(product)) {
                      <span>{{ freeServiceLabel }}</span>
                    } @else {
                      <span>{{ promotionalPrice(product) | currency }}</span>
                    }
                    @if (product.pricing_type === 'weight') {
                      <span class="text-[10px] font-normal text-slate-500">
                        /{{ priceUnitSuffix(product) }}
                      </span>
                    }
                    @if (product.has_multiple_price_tiers === true) {
                      <span class="text-[9px] font-semibold text-primary bg-primary/10 px-1 rounded">
                        Tiers
                      </span>
                    }
                  </div>
                </div>

                <!-- Add Button / Count Badge -->
                <button
                  type="button"
                  class="w-8 h-8 rounded-full flex items-center justify-center shadow-2xs active:scale-95 transition-all shrink-0 cursor-pointer"
                  [class]="
                    cartQtyFor(product.id) > 0
                      ? 'bg-primary text-white shadow-primary/30'
                      : 'bg-slate-100 hover:bg-primary hover:text-white text-slate-700'
                  "
                  [disabled]="isProductCardUnavailable(product)"
                  (click)="$event.stopPropagation(); onProductCardClick(product)"
                  [attr.aria-label]="'Agregar ' + product.name + ' al carrito'"
                >
                  @if (cartQtyFor(product.id) > 0) {
                    <span class="text-[11px] font-bold">{{ cartQtyFor(product.id) }}</span>
                  } @else {
                    <app-icon name="plus" [size]="16"></app-icon>
                  }
                </button>
              </article>
            }

            @if (loadingMore()) {
              @for (slot of loadMoreSkeletonSlots; track $index) {
                <div
                  aria-hidden="true"
                  class="h-16 rounded-xl bg-white border border-slate-100 p-2 flex items-center gap-2.5 animate-pulse"
                >
                  <div class="w-14 h-14 rounded-lg bg-slate-100 shrink-0"></div>
                  <div class="flex-1 space-y-1.5">
                    <div class="h-3 w-1/2 bg-slate-100 rounded"></div>
                    <div class="h-2.5 w-3/4 bg-slate-100 rounded"></div>
                    <div class="h-3 w-1/4 bg-slate-100 rounded"></div>
                  </div>
                  <div class="w-8 h-8 rounded-full bg-slate-100 shrink-0"></div>
                </div>
              }
            }
          </div>

          <!-- Desktop Product Cards: Traditional Grid (hidden lg:grid) -->
          <div
            role="list"
            aria-label="Resultados de productos"
            [attr.aria-busy]="searching()"
            [class.opacity-60]="searching()"
            class="hidden lg:grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-2 sm:gap-3 transition-opacity duration-150"
          >
            <!-- Modern Product Card (iOS-style) -->
            @for (
              product of filteredProducts();
              track trackByProductId($index, product)
            ) {
              <div
                role="listitem"
                tabindex="0"
                [attr.aria-label]="productCardLabel(product)"
                [attr.aria-disabled]="
                  isProductCardUnavailable(product) || null
                "
                (click)="onProductCardClick(product)"
                (keydown)="onProductCardKeydown($event, product)"
                class="group relative bg-white border border-slate-200/90 rounded-2xl shadow-2xs hover:shadow-md transition-all duration-200 cursor-pointer product-card flex flex-col justify-between overflow-hidden"
                [class]="
                  isProductCardUnavailable(product)
                    ? 'is-unavailable opacity-60 cursor-not-allowed'
                    : 'cursor-pointer hover:border-primary'
                "
                [class.is-selected]="
                  selectedProductForVariant()?.id === product.id
                "
                [class.is-in-cart]="cartQtyFor(product.id) > 0"
              >
                <!-- Product Image or Icon -->
                <div
                  class="aspect-square bg-slate-50 relative overflow-hidden rounded-t-2xl shrink-0"
                >
                  <!-- Product Image -->
                  @if (product.image_url || product.image) {
                    <img
                      [appImage]="product.image_url || product.image"
                      [display]="IMAGE_DISPLAY.card"
                      [coverRatio]="1"
                      [alt]="product.name"
                      class="w-full h-full object-cover"
                      (error)="onImageError($event)"
                    />
                  }
                  <!-- Default Icon when no image -->
                  @if (!product.image && !product.image_url) {
                    <div
                      class="absolute inset-0 flex items-center justify-center"
                    >
                      <div
                        class="w-12 h-12 rounded-lg bg-primary/10 flex items-center justify-center"
                      >
                        <app-icon
                          name="image"
                          [size]="24"
                          class="text-primary/60"
                        ></app-icon>
                      </div>
                    </div>
                  }
                  <!-- Stitch PSVERSION0001 — badge circular En Carrito (Soft style) -->
                  @if (cartQtyFor(product.id) > 0) {
                    <div
                      class="absolute top-2.5 left-2.5 z-10 w-7 h-7 rounded-full bg-primary/10 text-primary border border-primary/20 flex items-center justify-center shadow-2xs backdrop-blur-xs"
                      [title]="cartQtyFor(product.id) + ' en carrito'"
                    >
                      <app-icon name="shopping-cart" [size]="13"></app-icon>
                    </div>
                  }
                  <!-- Stock Badge -->
                  @if (
                    product.track_inventory !== false && !product.has_variants
                  ) {
                    @if (isProductOversellCandidate(product)) {
                      <app-badge variant="warning" size="xs" badgeStyle="solid" class="absolute top-2 right-2 z-[1]">SOBREVENTA</app-badge>
                    } @else if (product.is_available === false) {
                      <app-badge
                        variant="error"
                        size="xs"
                        badgeStyle="solid"
                        class="absolute top-2 right-2 z-[1]"
                      >
                        AGOTADO
                      </app-badge>
                    } @else if (isProductLowStock(product)) {
                      <app-badge
                        variant="warning"
                        size="xs"
                        badgeStyle="solid"
                        class="absolute top-2 right-2 z-[1]"
                      >
                        Últimas {{ product.stock }}
                      </app-badge>
                    } @else {
                      <app-badge
                        variant="success"
                        size="xs"
                        badgeStyle="solid"
                        class="absolute top-2 right-2 z-[1]"
                      >
                        {{ availableStockLabel(product, stockUnitCode(product)) }}
                      </app-badge>
                    }
                  } @else if (product.track_inventory === false) {
                    <app-badge
                      variant="info"
                      size="xs"
                      badgeStyle="solid"
                      class="absolute top-2 right-2 z-[1]"
                    >
                      Disponible
                    </app-badge>
                  }
                  <!-- Promotion Badge — backend-resolved auto promotion. -->
                  @if (product.active_promotion) {
                    <app-badge
                      variant="success"
                      size="xs"
                      badgeStyle="solid"
                      class="absolute bottom-2 right-2 z-[1] promo-badge"
                    >
                      {{ product.active_promotion.badge_label }}
                    </app-badge>
                  } @else if (isSaleOnly(product)) {
                    <!-- B5/B14 — oferta directa sin promoción: sin tachado
                         (ver isSaleOnly), sólo insignia. -->
                    <app-badge
                      variant="success"
                      size="xs"
                      badgeStyle="solid"
                      class="absolute bottom-2 right-2 z-[1] promo-badge"
                    >
                      Oferta
                    </app-badge>
                  }
                  <!-- Variant Indicator -->
                  @if (product.has_variants) {
                    <div
                      class="absolute top-2 px-1.5 py-1 rounded-md text-[10px] font-semibold backdrop-blur-md bg-black/60 border border-white/10 flex items-center gap-1 z-[1]"
                      [class.left-11]="cartQtyFor(product.id) > 0"
                      [class.left-2]="cartQtyFor(product.id) === 0"
                    >
                      <app-icon
                        name="layers"
                        [size]="12"
                        [color]="'#ffffff'"
                      ></app-icon>
                      <span class="text-white">{{
                        product.product_variants?.length
                      }}</span>
                    </div>
                  }
                  <!-- Weight Product Badge -->
                  @if (product.pricing_type === 'weight') {
                    <div
                      class="absolute bottom-2 left-2 px-1.5 py-1 rounded-md text-[10px] font-semibold bg-blue-700 border border-white/10 flex items-center gap-1 z-[1]"
                    >
                      <app-icon
                        name="scale"
                        class="text-white"
                        [size]="12"
                        [color]="'currentColor'"
                      ></app-icon>
                      <span class="text-white">Peso</span>
                    </div>
                  }
                </div>
                <!-- Product Info -->
                <div class="p-3 flex flex-col justify-between flex-1">
                  <!-- Name & Description/SKU slot: columna con wrap y alto fijo.
                       Si el nombre ocupa 2 líneas, la descripción/SKU no cabe,
                       salta a una segunda columna y queda oculta entera. -->
                  <div class="h-10 overflow-hidden flex flex-col flex-wrap content-start">
                    <h3
                      class="w-full shrink-0 font-bold text-xs sm:text-sm text-slate-800 group-hover:text-primary transition-colors line-clamp-2 leading-tight"
                      [title]="product.name"
                    >
                      {{ product.name }}
                    </h3>
                    @if (product.description) {
                      <p
                        class="w-full shrink-0 text-[11px] text-slate-400 mt-0.5 truncate leading-tight"
                        [title]="product.description"
                      >
                        {{ product.description }}
                      </p>
                    } @else if (product.sku) {
                      <p
                        class="w-full shrink-0 text-[11px] text-slate-400 font-mono mt-0.5 truncate leading-tight"
                        [title]="'SKU: ' + product.sku"
                      >
                        SKU: {{ product.sku }}
                      </p>
                    }
                  </div>

                  <!-- Bottom Section: Price and compact add button -->
                  <div
                    class="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-1.5"
                  >
                    <!-- Price -->
                    <div class="flex flex-col min-w-0">
                      @if (product.variants_price?.from) {
                        <span class="text-[10px] text-slate-500 leading-tight">Desde</span>
                      }
                      @if (hasGenuinePromotion(product)) {
                        <div class="flex items-baseline gap-1 flex-wrap">
                          <span
                            class="text-slate-900 font-black text-sm sm:text-base leading-tight truncate"
                            [title]="promotionalPrice(product) | currency"
                          >
                            {{ promotionalPrice(product) | currency }}
                            @if (product.pricing_type === 'weight') {
                              <span
                                class="text-[10px] font-normal text-slate-500"
                                >/{{ priceUnitSuffix(product) }}</span
                              >
                            }
                          </span>
                          <span
                            class="text-[10px] sm:text-xs text-slate-400 line-through"
                          >
                            {{ regularPrice(product) | currency }}
                          </span>
                        </div>
                      } @else if (showsFreeServiceLabel(product)) {
                        <span
                          class="text-slate-900 font-black text-sm sm:text-base leading-tight truncate"
                          [title]="freeServiceLabel"
                        >
                          {{ freeServiceLabel }}
                        </span>
                      } @else {
                        <span
                          class="text-slate-900 font-black text-sm sm:text-base leading-tight truncate"
                          [title]="promotionalPrice(product) | currency"
                        >
                          {{ promotionalPrice(product) | currency }}
                          @if (product.pricing_type === 'weight') {
                            <span
                              class="text-[10px] font-normal text-slate-500"
                              >/{{ priceUnitSuffix(product) }}</span
                            >
                          }
                        </span>
                      }
                      @if (product.has_multiple_price_tiers === true) {
                        <span class="mt-0.5 inline-flex w-fit items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.2 text-[9px] font-semibold text-primary">
                          <app-icon name="tags" [size]="10"></app-icon>
                          Precios por nivel
                        </span>
                      }
                    </div>

                    <!-- Small, soft add button matching cart trash button size -->
                    @if (!isProductCardUnavailable(product)) {
                      <button
                        type="button"
                        class="shrink-0 w-6 h-6 sm:w-7 sm:h-7 rounded-md bg-primary/10 hover:bg-primary text-primary hover:text-white border border-primary/20 transition-colors flex items-center justify-center cursor-pointer shadow-2xs"
                        (click)="
                          $event.stopPropagation(); onAddToCart(product)
                        "
                        [attr.aria-label]="
                          'Agregar ' + product.name + ' al carrito'
                        "
                        title="Agregar al carrito"
                      >
                        <app-icon name="plus" [size]="14"></app-icon>
                      </button>
                    }
                  </div>
                </div>
              </div>
            }

            <!-- E.1 — skeletons de append (página 2+): la grilla existente
                 queda intacta; solo la cola muestra carga. -->
            @if (loadingMore()) {
              @for (slot of loadMoreSkeletonSlots; track $index) {
                <div
                  aria-hidden="true"
                  class="bg-surface border border-border rounded-2xl overflow-hidden"
                >
                  <div class="aspect-square bg-muted/40 animate-pulse"></div>
                  <div class="p-2 space-y-1.5">
                    <div class="h-3 rounded bg-muted/40 animate-pulse"></div>
                    <div
                      class="h-3 w-2/3 rounded bg-muted/40 animate-pulse"
                    ></div>
                  </div>
                </div>
              }
            }
          </div>

          <!-- E.1 — overlay "Buscando…" (F-067): la grilla previa dimmeada
               sigue visible; el cajero nunca ve flash a vacío. -->
          @if (searching()) {
            <div
              class="sticky top-2 z-[5] mx-auto mt-2 w-fit flex items-center gap-2 rounded-full border border-border bg-surface/95 px-3 py-1.5 text-xs text-neutral-600 shadow-card"
              role="status"
            >
              <span
                class="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary border-t-transparent"
              ></span>
              Buscando…
            </div>
          }

          <!-- QUI-1534 — en celular y tableta, el resto de la lista. -->
          @if (hasMoreResults() || loadingMore()) {
            <button
              #loadMoreButton
              type="button"
              class="lg:hidden mt-3 min-h-11 w-full rounded-xl border border-primary/30 bg-white px-4 py-2.5 text-sm font-bold text-primary shadow-2xs disabled:cursor-wait disabled:opacity-70"
              [disabled]="loadingMore()"
              [attr.aria-busy]="loadingMore()"
              (click)="loadMore()"
            >
              {{ loadMoreText() }}
            </button>
          }
        }
      </div>

      <!-- E.1 — live-region (F-061): anuncia carga, conteo, vacío, total y
           appends al lector de pantalla. -->
      <div class="sr-only" role="status" aria-live="polite">
        {{ liveMessage() }}
      </div>
    </div>

${POS_PRODUCT_PICKER_MODALS}
  `,
  styles: [
    `
      :host {
        display: block;
        height: 100%;
        min-height: 0;
        overflow: hidden;
      }

      .scrollbar-hide::-webkit-scrollbar {
        display: none;
      }
      .scrollbar-hide {
        -ms-overflow-style: none;
        scrollbar-width: none;
      }

      /* iOS-style header blur */
      .product-header {
        background: rgba(var(--color-surface-rgb, 255, 255, 255), 0.85);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        position: relative;
        z-index: 10;
      }

      :host ::ng-deep .pos-filters-dropdown .options-dropdown-trigger {
        border-radius: 0.75rem !important;
      }

      @media (max-width: 639px) {
        :host ::ng-deep .pos-filters-dropdown .options-dropdown-trigger {
          min-width: 40px !important;
          width: 40px !important;
          height: 40px !important;
          padding: 0 !important;
          justify-content: center !important;

          .trigger-label-text,
          .chevron-icon {
            display: none !important;
          }
        }
      }

      /* Clamp utilities for text truncation */
      .line-clamp-1 {
        display: -webkit-box;
        -webkit-line-clamp: 1;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }

      .line-clamp-2 {
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }

      /* iOS-style product cards */
      .product-card {
        transition: all 0.15s cubic-bezier(0.4, 0, 0.2, 1);
        -webkit-tap-highlight-color: transparent;
      }

      .product-card:active {
        transform: scale(0.97);
      }

      @media (hover: hover) {
        .product-card:hover {
          box-shadow: 0 4px 14px -2px rgba(0, 0, 0, 0.08);
        }

        .product-card:active {
          transform: scale(0.98);
        }
      }

      .promo-badge {
        transition: opacity 0.15s ease;
      }

      /* Price styling */
      .price-primary {
        color: var(--vx-primary-text, var(--color-primary));
        font-weight: var(--fw-bold);
      }

      /* Stitch paso 2 — estados de card. Van AL FINAL para que ganen al
         hover (igual especificidad, manda el orden): selected + hover
         muestra el anillo, no la sombra de hover. */
      .product-card:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .product-card button:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      /* Estado selected: la card cuyo selector de variantes esta abierto.
         Anillo doble para no depender solo del color. */
      .product-card.is-selected {
        border-color: var(--color-primary);
        box-shadow:
          0 0 0 2px var(--color-surface),
          0 0 0 5px var(--color-primary);
      }

      /* Stitch PSVERSION0001 paso 3 — estado en-carrito: anillo primario suave */
      .product-card.is-in-cart {
        border-color: var(--color-primary);
        box-shadow:
          0 0 0 2px var(--color-surface),
          0 0 0 3px rgba(var(--color-primary-rgb, 16, 185, 129), 0.25);
      }

      /* Estado sin-stock: la imagen en grises refuerza el badge AGOTADO en
         texto (distinguible sin depender solo del color). */
      .product-card.is-unavailable img {
        filter: grayscale(1);
      }
    `,
  ],
})
export class PosProductSelectionComponent implements OnInit {
  protected readonly IMAGE_DISPLAY = IMAGE_DISPLAY;

  /** CP-pos-smart-search · E.1 — tamaño de página fijo de la grilla POS. */
  private static readonly GRID_PAGE_SIZE = 20;
  protected destroyRef = inject(DestroyRef);
  readonly loading = signal(false);
  readonly searchQuery = signal('');
  readonly selectedCategory = signal<any>(null);
  readonly selectedBrand = signal<any>(null);
  readonly filteredProducts = signal<any[]>([]);
  readonly categories = signal<any[]>([]);
  /** QUI-1315 — categorías principales (ya ordenadas por ventas en backend). */
  readonly topCategoryPills = signal<PosCategoryPill[]>([]);
  readonly topCategoriesStatus = signal<'loading' | 'ready' | 'error'>(
    'loading',
  );
  /** QUI-1315 — «Todos» + categorías principales de la barra compacta. */
  readonly categoryPills = computed<PosCategoryPill[]>(() =>
    this.resolveCategoryPills(),
  );
  readonly brands = signal<any[]>([]);
  addingToCart = new Set<string>();

  // ─── E.1 — paginación backend-exhaustiva + estados UI ──────────────────────
  /** Total real del backend (`meta.total`), nunca el largo de página. */
  readonly totalResults = signal(0);
  /** Última página confirmada por el backend. */
  readonly currentPage = signal(1);
  /** Búsqueda fresca con grilla previa: dim + overlay, sin destruir. */
  readonly searching = signal(false);
  /** Append página 2+ en curso: skeletons en cola, botón persistente. */
  readonly loadingMore = signal(false);
  /** Contrato observabilidad ADR-08 (`meta.search`), null sin search. */
  readonly searchMeta = signal<SearchRankMeta | null>(null);
  /** El cajero descartó el chip de orden aproximado (revive por búsqueda). */
  readonly degradedDismissed = signal(false);
  /** Error página 1 (banner + retry, F-036/F-065). */
  readonly loadError = signal<PosProductsLoadError | null>(null);
  /** El último append falló: la barra ofrece reintento (F-036). */
  readonly appendFailed = signal(false);
  /** Mensaje de la live-region (F-061). */
  readonly liveMessage = signal('');
  /** Slots fijos de skeletons de append. */
  readonly loadMoreSkeletonSlots = [0, 1, 2, 3];

  readonly isSearchActive = computed(() => this.searchQuery().trim().length > 0);

  readonly hasActiveFilters = computed(() => {
    const cat = this.selectedCategory();
    const brand = this.selectedBrand();
    return (
      (cat != null && cat.id !== '') || (brand != null && brand.id !== '')
    );
  });

  readonly remainingCount = computed(() =>
    Math.max(0, this.totalResults() - this.filteredProducts().length),
  );

  readonly hasMoreResults = computed(() => this.remainingCount() > 0);

  readonly showDegradedChip = computed(
    () =>
      (this.searchMeta()?.degraded ?? false) &&
      !this.degradedDismissed() &&
      this.filteredProducts().length > 0,
  );

  readonly showStopwordsHint = computed(() =>
    isStopwordsOnlyQuery(this.searchQuery()),
  );

  /**
   * Stitch PSVERSION0001 paso 3 — qty en carrito por product_id. Suma
   * `quantity` de todas las líneas del producto (variantes incluidas);
   * los ítems libres (`itemType === 'custom'`) no tienen product_id y se
   * ignoran. Lee `PosCartService.cartItems` (computed) así que el badge
   * "En Carrito" reacciona sin flicker ni suscripciones manuales.
   */
  readonly cartQtyByProductId = computed(() => {
    const map = new Map<string, number>();
    for (const item of this.cartService.cartItems()) {
      if (item.itemType === 'custom') continue;
      const id = item.product?.id;
      if (id == null || id === '') continue;
      const key = String(id);
      map.set(key, (map.get(key) ?? 0) + (Number(item.quantity) || 0));
    }
    return map;
  });

  /** Copy exacto del contador (F-066/F-098). Vacío cuando no hay total. */
  readonly counterText = computed(() => {
    const total = this.totalResults();
    if (total === 0 || this.loadError() != null) return '';
    const shown = this.filteredProducts().length;
    const base = `Mostrando ${shown} de ${total}`;
    return this.isSearchActive() && this.sortBy() === 'featured'
      ? `${base} · mejores coincidencias primero`
      : base;
  });

  /** Copy exacto del botón cargar-más / retry (F-066/F-036). */
  readonly loadMoreText = computed(() => {
    if (this.loadingMore()) return 'Cargando…';
    if (this.appendFailed()) return 'Reintentar cargar más';
    return `Cargar más (${this.remainingCount()} restantes)`;
  });

  /** Línea terminal cuando se agotó la paginación (F-066). */
  readonly showTerminalLine = computed(
    () =>
      this.totalResults() >
        PosProductSelectionComponent.GRID_PAGE_SIZE &&
      !this.hasMoreResults() &&
      !this.loadingMore() &&
      this.filteredProducts().length > 0,
  );

  readonly terminalText = computed(
    () => `Se muestran los ${this.totalResults()} resultados`,
  );

  /** Acción del vacío = promesa (F-100): limpia lo que limita el listado. */
  readonly showEmptyAction = computed(
    () =>
      !this.registerRequired() &&
      (this.searchQuery().trim().length > 0 || this.hasActiveFilters()),
  );

  readonly emptyActionLabel = computed(() => {
    const hasSearch = this.searchQuery().trim().length > 0;
    const hasFilters = this.hasActiveFilters();
    if (hasSearch && hasFilters) return 'Limpiar búsqueda y filtros';
    if (hasFilters) return 'Limpiar filtros';
    return 'Limpiar búsqueda';
  });

  // Variant selection state
  readonly showVariantSelector = signal(false);
  readonly selectedProductForVariant = signal<any>(null);

  // Add-ons (adiciones): only active when `product_options.enabled` is on.
  private readonly productOptionsEnabled = signal(false);
  private readonly productOptionsService = inject(PosProductOptionsService);
  readonly optionSelector = signal<{
    product: any;
    variant: PosProductVariant | null;
    groups: PosProductOptionGroup[];
    basePrice: number;
    /** QUI-1224 — cantidad pedida desde la vista en tabla (1 si no viene). */
    quantity?: number;
  } | null>(null);
  /** QUI-1224 — cantidad que espera a que se elija la variante. */
  private variantQuantity = 1;

  // Stock sourcing modal state — surfaced when in-scope stock is insufficient
  // and `pos_stock_scope === 'main_location'`.
  readonly showSourcingModal = signal(false);
  readonly sourcingResponse = signal<StockSourcingSuggestionResponse | null>(
    null,
  );
  readonly sourcingProductName = signal<string>('');
  readonly sourcingVariantLabel = signal<string>('');

  // Scale/weight settings from store
  readonly scaleEnabled = signal(false);
  readonly defaultWeightUnit = signal<'kg' | 'g' | 'lb'>('kg');

  /**
   * Unidad que nombra el precio de un producto de peso en la tarjeta: la
   * misma con la que se cobra (ver `priceUnitLabel`). Un peso legado con
   * stock en g y escala 1 se cobra por la unidad de la báscula, no por g.
   */
  priceUnitSuffix(product: Product): string {
    const config = this.saleUnitService.configFor(product);
    return priceUnitLabel(
      this.saleUnitService.saleUnitsFor(product)[0]?.code,
      config.captureUnit?.code,
      config.unitsPerCapture,
      this.defaultWeightUnit(),
    );
  }
  readonly allowManualWeightEntry = signal(true);
  readonly lowStockThreshold = signal(10);
  /** QUI-986: label of the mobile card's availability badge. */
  readonly availableStockLabel = availableStockLabel;

  /**
   * QUI-978: unidad de inventario de un producto medido (g, ml, mm) para que
   * la tarjeta diga «1.000 g disponibles»; vacío si va por pieza.
   */
  stockUnitCode(product: Product): string | null {
    const unit = this.saleUnitService.configFor(product).stockUnit;
    return unit && unit.dimension !== 'count' ? unit.code : null;
  }
  readonly allowNegativeStock = computed(() => this.cartService.allowNegativeStock());

  // Filter configuration for the options dropdown
  filterConfigs: FilterConfig[] = [
    {
      key: 'category_id',
      label: 'Categoría',
      type: 'select',
      options: [{ value: '', label: 'Todas las Categorías' }],
      placeholder: 'Seleccionar categoría',
    },
    {
      key: 'brand_id',
      label: 'Marca',
      type: 'select',
      options: [{ value: '', label: 'Todas las Marcas' }],
      placeholder: 'Seleccionar marca',
    },
    {
      key: 'sort_by',
      label: 'Ordenar por',
      type: 'select',
      options: [...POS_PRODUCT_SORT_OPTIONS],
      defaultValue: DEFAULT_POS_PRODUCT_SORT,
      // Cambia el orden, no lo que se ve: no cuenta como filtro activo.
      countsAsActive: false,
    },
  ];

  private readonly sortPreference = inject(PosProductSortPreferenceService);
  /** QUI-1527 — orden elegido por el usuario; sin elegir, menor precio. */
  readonly sortBy = signal<PosProductSortChoice>(this.sortPreference.read());

  // Current filter values
  readonly filterValues = signal<FilterValues>(this.sortFilterValues());

  readonly refreshTrigger = input<number>(0);
  readonly selectedCustomer = input<any>(null);
  readonly queueEnabled = input<boolean>(false);
  readonly queueCount = input<number>(0);
  readonly canCreateCustomItems = input<boolean>(true);
  /** POS order editor: the search never lists plans (SERVICE_PLAN_030). */
  readonly excludePlans = input<boolean>(false);

  readonly productSelected = output<any>();
  readonly productAddedToCart = output<{ product: any; quantity: number }>();
  readonly bookingRequired = output<any>();
  readonly openCustomerModal = output<void>();
  readonly openQueueModal = output<void>();
  readonly openCustomItemModal = output<void>();

  private searchSubject$ = new Subject<string>(); // LEGÍTIMO — distinctUntilChanged search stream (debounce ya vive dentro de app-inputsearch)
  // E.1 — stream único de carga paginada (switchMap + seq, F-058).
  private productsRequest$ = new Subject<ProductsPageRequest>(); // LEGÍTIMO — switchMap paginación con cancelación
  private requestSeq = 0;
  /** Query con la que se pidió la última página 1 (fast path Enter, F-053). */
  protected lastLoadedQuery = '';

  /**
   * R7 — texto del buscador que ya produjo un alta al carrito (Enter del
   * buscador, clic en tarjeta o escaneo). Mientras el buscador conserve ese
   * texto, su Enter no vuelve a agregar: en el POS abre el cobro.
   */
  readonly consumedQuery = trackConsumedSearch(
    () =>
      this.cartService
        .cartItems()
        .reduce((sum, item) => sum + (Number(item.quantity) || 0), 0),
    () => this.searchQuery(),
  );
  /** Puntero abajo sobre la grilla: difiere reemplazos (F-055). */
  private gridPointerDown = false;
  /** Set fresco diferido por tap-stability, aplicado en pointerup. */
  private pendingReplace: { products: any[]; total: number } | null = null;
  private readonly gridScroll =
    viewChild<ElementRef<HTMLDivElement>>('productsScroll');
  private readonly loadMoreButton =
    viewChild<ElementRef<HTMLButtonElement>>('loadMoreButton');
  private hostRef = inject(ElementRef);
  private productService = inject(PosProductService);
  private categoriesService = inject(CategoriesService);
  protected cartService = inject(PosCartService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private router = inject(Router);
  private store = inject(Store);
  private menuFilter = inject(MenuFilterService);
  private currencyService = inject(CurrencyFormatService);
  /** QUI-1160: servicio de $0 se muestra «Sin costo». */
  protected readonly isFreeService = isFreeService;
  /** QUI-1160 pulido: plan, variantes o tarifa de estación muestran su precio. */
  protected readonly showsFreeServiceLabel = showsFreeServiceLabel;
  protected readonly freeServiceLabel = FREE_SERVICE_LABEL;
  private scaleService = inject(PosScaleService);
  private saleUnitService = inject(PosSaleUnitService);
  private restaurantIntegration = inject(PosRestaurantIntegrationService);
  private serialNumbersService = inject(SerialNumbersService);
  private cashRegisterService = inject(PosCashRegisterService);
  private posApiService = inject(PosApiService);

  /**
   * QUI-1006 — "Bodega de la caja" sin caja abierta: el POS no lista productos
   * ni agrega ítems hasta que el cajero inicie caja. Con otros alcances es
   * siempre `false` (sin cambio).
   */
  readonly registerRequired = computed(() =>
    isRegisterStockGateActive(
      this.productService.getPosStockScope(),
      this.cashRegisterService.activeSession(),
    ),
  );

  // ─── Order-scope promotion notice ──────────────────────────────────────────
  /**
   * Active auto-apply promotions whose scope is the WHOLE order. These never
   * appear as a per-product `active_promotion` (that field is product/category
   * only), so the grid surfaces them as a single view-level chip.
   */
  readonly orderScopePromotions = signal<ActiveOrderPromotion[]>([]);

  /**
   * Human-readable chip label for the WINNER active order-scope promotion
   * (backend returns them ordered by priority desc, but per the
   * winner-takes-all convention from Edward's design, priority 1 = highest
   * importance, so we pick the LOWEST priority number). Tie-broken by
   * lowest id. With a "+N" suffix when more than one is active. Null
   * when none is active.
   */
  readonly orderPromoNotice = computed<string | null>(() => {
    const promos = this.orderScopePromotions();
    if (promos.length === 0) return null;
    const top = promos.reduce((best, current) => {
      const currentP = current.priority ?? 0;
      const bestP = best.priority ?? 0;
      if (
        currentP < bestP ||
        (currentP === bestP && current.id < best.id)
      ) {
        return current;
      }
      return best;
    });
    const name = (top.name ?? '').trim();
    const head = name ? `Promoción de orden: ${name}` : 'Promoción de orden activa';
    const benefit = this.orderPromoBenefitLabel(top);
    const detail = benefit ? `${head} · ${benefit}` : head;
    return promos.length > 1 ? `${detail} (+${promos.length - 1})` : detail;
  });

  constructor() {
    this.checkAuthState();
    this.loadScaleSettings();
    this.initializeCategories();
    this.initializeBrands();
    this.setupSearchSubscription();
    this.setupProductsStream();
    this.loadOrderScopePromotions();

    // E.1 review fix — `untracked()`: `filterProducts()` lee
    // `filteredProducts()` (hasPrevious) y cada respuesta hace `.set()` con
    // array fresco. Sin `untracked`, el effect rastrea esa lectura y cada
    // respuesta lo re-dispara: tormenta de ~300 reqs hasta agotar el throttle
    // (medido en vivo: 301 llamadas en 17s). El effect debe reaccionar SOLO
    // a su trigger, jamás a su propio resultado.
    //
    // QUI-1396 — la primera carga la hace `ngOnInit`; aquí solo cuenta un
    // cambio. El contador ya viene en > 0 cuando la grilla se vuelve a montar.
    let lastRefreshTrigger: number | undefined;
    effect(() => {
      const trigger = this.refreshTrigger();
      const changed =
        lastRefreshTrigger !== undefined && trigger !== lastRefreshTrigger;
      lastRefreshTrigger = trigger;
      if (changed) untracked(() => this.loadProducts());
    });

    // "Bodega de la caja": the backend scopes the grid to the warehouse of the
    // operator's open register, so opening, switching or closing the register
    // must refetch. Keyed on the open session id so unrelated session updates
    // (totals, status polling) never retrigger; the first run is the initial
    // load issued in `ngOnInit`.
    // Entering or leaving the order editor changes whether plans are listed:
    // refetch on change only (the first run is the initial load).
    let lastExcludePlans: boolean | undefined;
    effect(() => {
      const exclude = this.excludePlans();
      if (lastExcludePlans === undefined) {
        lastExcludePlans = exclude;
        return;
      }
      if (exclude === lastExcludePlans) return;
      lastExcludePlans = exclude;
      untracked(() => this.loadProducts());
    });

    let lastRegisterSessionKey: number | null | undefined;
    effect(() => {
      const session = this.cashRegisterService.activeSession();
      const key = session?.status === 'open' ? session.id : null;
      if (lastRegisterSessionKey === undefined) {
        lastRegisterSessionKey = key;
        return;
      }
      if (key === lastRegisterSessionKey) return;
      lastRegisterSessionKey = key;
      if (this.productService.getPosStockScope() === 'register_location') {
        untracked(() => this.loadProducts());
      }
    });
  }

  /** Una sola carga inicial, ya con los inputs (`excludePlans`) puestos. */
  ngOnInit(): void {
    this.loadProducts();
  }

  private initializeCategories(): void {
    const allCategory = { id: '', name: 'Todos', icon: 'grid' };
    this.categories.set([allCategory]);
    this.selectedCategory.set(allCategory);
    this.loadCategories();
    this.loadTopCategories();
  }

  /**
   * QUI-1315 — mismo cálculo que la lista de Productos
   * (`GET /store/categories/top-selling`): ventas de 90 días de la tienda;
   * sin ventas, número de productos. Si falla, la barra sigue con las
   * categorías de la tienda en su orden normal (no bloquea la grilla).
   */
  private loadTopCategories(): void {
    this.topCategoriesStatus.set('loading');
    this.categoriesService
      .getTopSellingCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (top) => {
          this.topCategoryPills.set(
            top.map((cat) => ({ id: String(cat.id), name: cat.name })),
          );
          this.topCategoriesStatus.set('ready');
        },
        error: () => this.topCategoriesStatus.set('error'),
      });
  }

  private resolveCategoryPills(): PosCategoryPill[] {
    const all: PosCategoryPill = { id: '', name: 'Todos' };
    switch (this.topCategoriesStatus()) {
      case 'ready':
        return [all, ...this.topCategoryPills()];
      case 'error':
        return [
          all,
          ...this.categories()
            .filter((cat) => cat.id !== '')
            .map((cat) => ({ id: String(cat.id), name: cat.name })),
        ];
      default:
        return [all];
    }
  }

  /**
   * QUI-1315 — resuelve un id de categoría: primero la lista del menú
   * Filtros (primeras 10 del backend) y, si no está, las píldoras (una
   * categoría principal puede quedar fuera de esas 10). Sin id o sin
   * coincidencia → «Todos».
   */
  private findCategory(categoryId: string): PosCategoryPill {
    if (!categoryId) return this.categories()[0];
    return (
      this.categories().find((c) => c.id === categoryId) ??
      this.categoryPills().find((c) => c.id === categoryId) ??
      this.categories()[0]
    );
  }

  private initializeBrands(): void {
    const allBrand = {
      id: '',
      name: 'Todas',
      slug: 'all',
      store_id: 0,
      created_at: new Date(),
      updated_at: new Date(),
    };
    this.brands.set([allBrand]);
    this.selectedBrand.set(allBrand);
    this.loadBrands();
  }

  private loadCategories(): void {
    this.productService
      .getCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (categories) => {
          const backendCategories = categories.map((cat) => ({
            id: cat.id.toString(),
            name: cat.name,
            icon: 'tag',
          }));
          this.categories.set([this.categories()[0], ...backendCategories]);
          this.updateFilterOptions();
        },
        error: (error) => {},
      });
  }

  private loadBrands(): void {
    this.productService
      .getBrands()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (brands) => {
          const backendBrands = brands.map((brand) => ({
            ...brand,
            id: brand.id.toString(),
          }));
          this.brands.set([this.brands()[0], ...backendBrands]);
          this.updateFilterOptions();
        },
        error: (error) => {},
      });
  }

  private updateFilterOptions(): void {
    const categoryFilter = this.filterConfigs.find(
      (f) => f.key === 'category_id',
    );
    if (categoryFilter) {
      categoryFilter.options = [
        { value: '', label: 'Todas las Categorías' },
        ...this.categories()
          .filter((c) => c.id !== '')
          .map((cat) => ({
            value: cat.id.toString(),
            label: cat.name,
          })),
      ];
    }

    const brandFilter = this.filterConfigs.find((f) => f.key === 'brand_id');
    if (brandFilter) {
      brandFilter.options = [
        { value: '', label: 'Todas las Marcas' },
        ...this.brands()
          .filter((b) => b.id !== '')
          .map((brand) => ({
            value: brand.id.toString(),
            label: brand.name,
          })),
      ];
    }

    this.filterConfigs = [...this.filterConfigs];
  }

  private setupSearchSubscription(): void {
    this.searchSubject$
      .pipe(
        distinctUntilChanged(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((query) => {
        this.searchQuery.set(query);
        this.filterProducts();
      });
  }

  /**
   * E.1 (F-058) — UN solo stream de carga con `switchMap`: cada request nuevo
   * cancela el anterior en vuelo, así una respuesta stale jamás pisa el rank
   * de la query visible. La guarda `seq` cubre la ventana ya-entregada.
   */
  private setupProductsStream(): void {
    this.productsRequest$
      .pipe(
        switchMap((req) =>
          this.productService
            .searchProducts(
              req.filters,
              req.page,
              PosProductSelectionComponent.GRID_PAGE_SIZE,
            )
            .pipe(
              map((result: SearchResult) => ({
                req,
                result,
                error: null as PosProductsLoadError | null,
              })),
              catchError((error: unknown) =>
                of({
                  req,
                  result: null as SearchResult | null,
                  error: isPosProductsLoadError(error)
                    ? error
                    : ({
                        message: 'Error al cargar productos',
                        status: 0,
                      } as PosProductsLoadError),
                }),
              ),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ req, result, error }) => {
        if (req.seq !== this.requestSeq) return;
        if (error != null || result == null) {
          this.handleProductsError(req, error);
          return;
        }
        this.handleProductsResult(req, result);
      });
  }

  loadProducts(): void {
    this.loading.set(true);
    this.filterProducts();
  }

  /** Limpiar filtros no toca el orden: es una preferencia del usuario. */
  private sortFilterValues(): FilterValues {
    return { sort_by: this.sortBy() };
  }

  /**
   * E.1 — construye los filtros del request. El orden es 100% backend: manda
   * el de «Ordenar por» (QUI-1527), que sin elegir es menor precio primero,
   * también con búsqueda, categoría o marca (QUI-1535). El
   * cliente jamás re-ordena (cero `.sort()` sobre resultados).
   */
  private buildProductFilters(): SearchFilters {
    const filters: SearchFilters = {
      pos_optimized: true,
      include_stock: true,
      // El POS es un canal de venta: nunca muestra insumos puros ni productos
      // marcados como no-vendibles. Filtro universal (no gateado por industria)
      // para ser consistente con catálogo, mesas y menú, que ya aplican
      // is_sellable=true en el backend. Seguro en retail: la columna es
      // NOT NULL DEFAULT TRUE, así que solo oculta lo marcado a propósito.
      is_sellable: true,
    };
    if (this.excludePlans()) {
      filters.exclude_plans = true;
    }

    const searchTerm = this.searchQuery().trim();
    if (searchTerm) {
      filters.query = searchTerm;
    }

    const selectedCat = this.selectedCategory();
    const hasCategoryFilter = !!selectedCat && selectedCat.id !== '';
    if (hasCategoryFilter) {
      filters.category = selectedCat!.id;
    }

    const selectedBr = this.selectedBrand();
    const hasBrandFilter = !!selectedBr && selectedBr.id !== '';
    if (hasBrandFilter) {
      filters.brand = selectedBr!.id.toString();
    }

    // «Destacados y más vendidos»: destacados → más vendidos (30 días) → resto
    // de menor a mayor precio. Con búsqueda, categoría o marca no se antepone
    // nada: escondería el resultado buscado (con texto manda el parecido).
    const sort = this.sortBy();
    if (sort !== 'featured') {
      filters.sort_by = sort;
    } else if (!searchTerm && !hasCategoryFilter && !hasBrandFilter) {
      filters.featured_first = true;
      filters.best_selling_first = true;
      filters.sort_by = 'price_asc';
    }

    return filters;
  }

  /**
   * E.1 — búsqueda fresca (página 1, reemplaza). Loading no-destructivo
   * (F-056/F-067): spinner full solo sin grilla previa; con previa, dim +
   * overlay "Buscando…" hasta el swap atómico.
   */
  private filterProducts(): void {
    // QUI-1006 — sin caja bajo "Bodega de la caja" no se pide catálogo: la
    // grilla queda vacía con el mensaje de iniciar caja. Subir el seq descarta
    // cualquier respuesta en vuelo de la caja anterior.
    if (this.registerRequired()) {
      this.requestSeq += 1;
      this.pendingReplace = null;
      this.filteredProducts.set([]);
      this.totalResults.set(0);
      this.currentPage.set(1);
      this.loadError.set(null);
      this.appendFailed.set(false);
      this.loading.set(false);
      this.searching.set(false);
      this.loadingMore.set(false);
      return;
    }
    const hasPrevious = this.filteredProducts().length > 0;
    this.requestSeq += 1;
    this.lastLoadedQuery = this.searchQuery().trim();
    this.currentPage.set(1);
    this.loadError.set(null);
    this.appendFailed.set(false);
    this.degradedDismissed.set(false);
    this.pendingReplace = null;
    this.loading.set(!hasPrevious);
    this.searching.set(hasPrevious);
    this.announce(
      this.searchQuery().trim() ? 'Buscando productos…' : 'Cargando productos…',
    );
    this.productsRequest$.next({
      filters: this.buildProductFilters(),
      page: 1,
      append: false,
      seq: this.requestSeq,
    });
  }

  /**
   * E.1 — página 2+ (F-057): CONCATENA al final, sin duplicados por id,
   * preservando el orden backend de cada página. También sirve de retry tras
   * un append fallido (la página no avanzó, se re-pide la misma).
   */
  loadMore(): void {
    if (this.registerRequired()) return;
    if (this.loadingMore() || this.loading() || this.searching()) return;
    if (!this.hasMoreResults() && !this.appendFailed()) return;
    // F-037 — clamp: la aritmética de paginación jamás emite page<1.
    const nextPage = Math.max(1, Math.floor(this.currentPage() + 1) || 1);
    this.requestSeq += 1;
    this.appendFailed.set(false);
    this.loadingMore.set(true);
    this.announce('Cargando más productos…');
    this.productsRequest$.next({
      filters: this.buildProductFilters(),
      page: nextPage,
      append: true,
      seq: this.requestSeq,
    });
  }

  /** Retry del banner de error página 1: re-pide con los mismos filtros. */
  retryLoad(): void {
    if (this.loading() || this.searching()) return;
    this.filterProducts();
  }

  private handleProductsResult(
    req: ProductsPageRequest,
    result: SearchResult,
  ): void {
    // E.1 review fix — un éxito posterior (retry, nueva búsqueda) limpia el
    // banner: sin esto el error viejo convivía con resultados frescos.
    this.loadError.set(null);
    this.searchMeta.set(result.searchMeta);
    this.totalResults.set(result.total);
    this.currentPage.set(result.page);
    this.loading.set(false);
    this.searching.set(false);
    this.loadingMore.set(false);
    this.appendFailed.set(false);

    if (req.append) {
      // Dedupe defensivo cross-página por id (orden backend intacto).
      const merged = this.removeDuplicateProducts([
        ...this.filteredProducts(),
        ...(result.products || []),
      ]);
      this.filteredProducts.set(merged);
      this.announce(`Mostrando ${merged.length} de ${result.total}`);
      // F-010 — si el botón se agota bajo el foco, destino determinista.
      if (merged.length >= result.total) {
        this.moveFocusFromExhaustedLoadMore();
      }
      return;
    }

    // F-055 tap-stability: con el puntero abajo sobre la grilla, el reemplazo
    // espera al pointerup en vez de mover el card bajo el dedo.
    if (this.gridPointerDown) {
      this.pendingReplace = {
        products: result.products || [],
        total: result.total,
      };
      return;
    }
    this.applyFreshProducts(result.products || [], result.total);
  }

  private handleProductsError(
    req: ProductsPageRequest,
    error: PosProductsLoadError | null,
  ): void {
    const failure: PosProductsLoadError = error ?? {
      message: 'Error al cargar productos',
      status: 0,
    };
    this.loading.set(false);
    this.searching.set(false);
    this.loadingMore.set(false);
    this.pendingReplace = null;

    if (req.append) {
      // F-036 — error p≥2: items intactos + toast por causa + retry en barra.
      this.appendFailed.set(true);
      this.toastService.error(failure.message);
      this.announce(`Error al cargar más productos: ${failure.message}`);
      return;
    }
    // F-036/F-065 — error página 1: banner por causa + retry. Jamás se pinta
    // como vacío: la grilla previa (si hay) se conserva debajo del banner.
    this.loadError.set(failure);
    this.announce(`Error al cargar productos: ${failure.message}`);
  }

  /**
   * Aplica un set fresco (página 1): reemplazo atómico + reset de scroll
   * (F-093, el rank-1 queda en viewport) + anuncio de conteo (F-061).
   */
  private applyFreshProducts(products: any[], total: number): void {
    const uniqueProducts = this.removeDuplicateProducts(products);
    this.filteredProducts.set(uniqueProducts);
    this.resetGridScroll();
    const query = this.searchQuery().trim();
    if (uniqueProducts.length === 0) {
      this.announce(
        query ? 'No se encontraron productos' : 'No hay productos disponibles',
      );
    } else if (query) {
      this.announce(`${total} resultados para '${query}'`);
    } else {
      this.announce(`${total} productos`);
    }
  }

  /**
   * Load active auto-apply order-scope promotions for the view-level chip.
   * Uses the same admin endpoint the cart already relies on
   * (`/store/promotions/active`). Failures are non-critical — the chip simply
   * stays hidden. Managed subscribe (takeUntilDestroyed) → signal, consistent
   * with the rest of this component's data loads.
   */
  private loadOrderScopePromotions(): void {
    this.posApiService
      .getActivePromotions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const raw = response?.data ?? response ?? [];
          const list: any[] = Array.isArray(raw) ? raw : [];
          const orderPromos = list
            .filter((p) => p?.scope === 'order' && p?.is_auto_apply === true)
            .map(
              (p): ActiveOrderPromotion => ({
                id: Number(p.id),
                name: String(p.name ?? ''),
                type: p.type === 'fixed_amount' ? 'fixed_amount' : 'percentage',
                value: Number(p.value ?? 0),
                minPurchaseAmount:
                  p.min_purchase_amount != null
                    ? Number(p.min_purchase_amount)
                    : null,
                // Mirror the backend's priority field so the frontend
                // winner-takes-all reduce below picks the correct winner
                // (lowest priority number = highest importance, per
                // Edward's design convention).
                priority: Number(p.priority ?? 0),
              }),
            );
          this.orderScopePromotions.set(orderPromos);
        },
        error: () => {
          this.orderScopePromotions.set([]);
        },
      });
  }

  /**
   * Concise benefit fragment for an order-scope promotion chip:
   * `-10%` for percentage, `-$5.000` for a fixed amount. Empty when the value
   * is not a usable positive number.
   */
  private orderPromoBenefitLabel(promo: ActiveOrderPromotion): string {
    const value = Number(promo.value);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (promo.type === 'percentage') {
      return `-${value}%`;
    }
    return `-${this.formatPrice(value)}`;
  }

  onSearch(searchTerm: string): void {
    this.searchSubject$.next(searchTerm);
  }

  onClearSearch(): void {
    this.searchQuery.set('');
    this.searchSubject$.next('');
  }

  /**
   * E.1 (F-053) — fast path teclado: Enter en el buscador agrega el rank-1
   * actual (o abre el selector si tiene variantes). Si el input trae texto
   * más nuevo que lo cargado (debounce pendiente), primero dispara la
   * búsqueda inmediata en vez de agregar un rank-1 stale. Con el buscador
   * vacío, o con un texto que ya agregó (`consumedQuery`), Enter no agrega:
   * en el POS ese Enter abre el cobro (R7).
   */
  onSearchEnter(): void {
    const current = this.searchQuery().trim();
    if (!current || this.consumedQuery.blocks(current)) return;
    if (current !== this.lastLoadedQuery) {
      this.searchSubject$.next(current);
      return;
    }
    if (this.loading() || this.searching()) return;
    if (!this.filteredProducts().length) return;
    const match = this.loadedMatch(current);
    if (match === null) {
      void this.addBestMatchFromServer(current);
      return;
    }
    void this.addFromSearch(match, current);
  }

  private async addFromSearch(product: any, query: string): Promise<void> {
    if (this.isProductCardUnavailable(product)) {
      this.toastService.info(
        product === this.filteredProducts()[0]
          ? 'El primer resultado está agotado'
          : 'El producto que escribiste está agotado',
      );
      return;
    }
    // Mientras el alta sigue en curso, otro Enter con este texto no
    // agrega otra unidad ni abre el cobro antes de tiempo.
    this.consumedQuery.beginAdd(query);
    try {
      await this.onAddToCart(product);
    } finally {
      this.consumedQuery.endAdd();
    }
  }

  /**
   * QUI-1527 — quedan resultados sin cargar y ninguno a la vista tiene ese
   * código. La búsqueda por parecido pone el código exacto de primero, así que
   * se consulta antes de agregar. Si no se puede confirmar, no se agrega nada.
   */
  private async addBestMatchFromServer(query: string): Promise<void> {
    this.consumedQuery.beginAdd(query);
    const target = await this.confirmMatch(query);
    this.consumedQuery.endAdd();
    if (target) await this.addFromSearch(target, query);
  }

  /** El del código o nombre exacto o, si no lo hay, el primero que se ve. */
  protected async confirmMatch(query: string): Promise<any> {
    let result: SearchResult | null;
    try {
      result = await firstValueFrom(
        this.productService
          .searchProducts(
            { ...this.buildProductFilters(), sort_by: undefined },
            1,
            PosProductSelectionComponent.GRID_PAGE_SIZE,
          )
          .pipe(takeUntilDestroyed(this.destroyRef)),
        { defaultValue: null },
      );
    } catch {
      this.toastService.error(
        'No se pudo confirmar el producto. Intenta de nuevo.',
      );
      return undefined;
    }
    // El cajero ya escribió otra cosa (o salió): ese Enter no agrega nada.
    if (!result || this.searchQuery().trim() !== query) return undefined;
    return findExactMatch(result.products, query) ?? this.filteredProducts()[0];
  }

  /**
   * Lo que elige Enter entre lo ya cargado; `null` si hay que confirmarlo con
   * `confirmMatch`: la grilla no empieza por lo más parecido (salvo con
   * «Destacados y más vendidos»), así que el código o nombre exacto puede estar más abajo.
   */
  protected loadedMatch(query: string): any {
    const products = this.filteredProducts();
    if (this.sortBy() === 'featured') return products[0];
    const exact = findExactMatch(products, query);
    if (!exact && this.hasMoreResults()) return null;
    return exact ?? products[0];
  }

  /**
   * E.1 (F-100/ERR-02) — acción del vacío: limpia exactamente lo que limita
   * el listado (texto, filtros o ambos) y confirma la recuperación.
   */
  onEmptyAction(): void {
    const hadFilters = this.hasActiveFilters();
    this.searchQuery.set('');
    this.filterValues.set(this.sortFilterValues());
    this.selectedCategory.set(this.categories()[0]);
    this.selectedBrand.set(this.brands()[0]);
    this.searchSubject$.next('');
    if (hadFilters) {
      this.toastService.info('Mostrando todos los productos');
    }
  }

  /** E.1 (F-055) — el puntero baja sobre la grilla: pineear el set visible. */
  onGridPointerDown(): void {
    this.gridPointerDown = true;
  }

  /** E.1 (F-055) — al soltar, aplicar el reemplazo diferido (si hay). */
  onGridPointerUp(): void {
    if (!this.gridPointerDown) return;
    this.gridPointerDown = false;
    const pending = this.pendingReplace;
    this.pendingReplace = null;
    if (pending) {
      this.applyFreshProducts(pending.products, pending.total);
    }
  }

  /**
   * Clic o toque en una tarjeta (o su botón «+»): agrega y, con puntero fino,
   * devuelve el foco al buscador. Así la tarjeta no se queda con el foco y el
   * Enter siguiente abre el cobro en vez de sumar otra unidad (R7). En tablet
   * táctil no se enfoca el input para no abrir el teclado virtual.
   */
  onProductCardClick(product: any): void {
    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
      this.focusSearch();
    }
    void this.onAddToCart(product);
  }

  /**
   * E.1 (F-009/F-095) — cards operables por teclado: Enter/Espacio agrega.
   * Agotados focuseables pero no agregables (aria-disabled + aviso).
   */
  onProductCardKeydown(event: KeyboardEvent, product: any): void {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (this.isProductCardUnavailable(product)) {
      this.toastService.info('Producto agotado');
      return;
    }
    void this.onAddToCart(product);
  }

  /**
   * E.1 (F-009/F-095) — nombre accesible del card: nombre + precio +
   * disponibilidad en texto (no solo color/opacidad).
   */
  productCardLabel(product: any): string {
    const name = String(product?.name ?? 'Producto');
    const variants = product?.variants_price;
    const amount = this.formatPrice(
      Number(variants?.price ?? product?.final_price ?? product?.price ?? 0),
    );
    const price = variants?.from ? `Desde ${amount}` : amount;
    if (this.isProductCardUnavailable(product)) {
      return `${name}, ${price}, Agotado`;
    }
    if (this.allowNegativeStock() && product.track_inventory !== false && Number(product?.stock ?? 0) <= 0 && !product.has_variants) {
      return `${name}, ${price}, Sin existencias; se permite sobreventa`;
    }
    const stock = Number(product?.stock ?? 0);
    // Stitch PSVERSION0001 paso 3 — el badge "En Carrito (N)" también se
    // anuncia en texto para lector de pantalla.
    const inCart = this.cartQtyFor(product?.id);
    const cartSuffix = inCart > 0 ? `, ${inCart} en carrito` : '';
    return `${name}, ${price}, ${stock} disponibles${cartSuffix}`;
  }

  /**
   * Stitch PSVERSION0001 paso 3 — qty del producto en el ticket
   * (0 si ausente). Lee el computed `cartQtyByProductId`, así que las
   * lecturas desde el template son reactivas en zoneless.
   */
  cartQtyFor(productId: string | number | null | undefined): number {
    if (productId == null || productId === '') return 0;
    return this.cartQtyByProductId().get(String(productId)) ?? 0;
  }

  /** E.1 (F-061) — publica un anuncio en la live-region polite. */
  private announce(message: string): void {
    this.liveMessage.set(message);
  }

  /** E.1 (F-093) — cada set fresco arranca con el rank-1 en viewport. */
  private resetGridScroll(): void {
    this.gridScroll()?.nativeElement?.scrollTo({ top: 0 });
  }

  /**
   * E.1 (F-010) — cuando la última página agota el botón bajo el foco de
   * teclado, el foco va al contenedor de resultados (destino determinista)
   * en vez de caer a `<body>`.
   */
  private moveFocusFromExhaustedLoadMore(): void {
    const button = this.loadMoreButton()?.nativeElement;
    if (button != null && document.activeElement === button) {
      setTimeout(() => {
        this.gridScroll()?.nativeElement?.focus({ preventScroll: true });
      }, 0);
    }
  }

  protected readonly searchInput = viewChild(InputsearchComponent);

  /**
   * CP-pos-checkout-enter-focus (step A.2) — devuelve el foco al buscador de
   * productos. No-op total si el input no está montado; nunca lanza.
   */
  focusSearch(initialChar?: string): void {
    try {
      this.searchInput()?.focusInput(initialChar);
    } catch {
      // El foco nunca debe romper un flujo de cierre.
    }
  }

  /**
   * Tras un escaneo resuelto, el buscador muestra el producto que entró al
   * carrito en lugar de los dígitos que tecleó el lector (que no encuentran
   * nada). El texto queda seleccionado: el siguiente escaneo lo reemplaza.
   */
  showScannedProduct(name: string): void {
    const query = name?.trim();
    if (!query) return;
    this.searchInput()?.setValue(query, { select: true });
    this.searchQuery.set(query);
    this.searchSubject$.next(query);
  }

  isVisible(): boolean {
    const el = this.hostRef.nativeElement as HTMLElement;
    return !!(
      el &&
      (el.offsetWidth > 0 ||
        el.offsetHeight > 0 ||
        (typeof el.getClientRects === 'function' && el.getClientRects().length > 0))
    );
  }

  onCategoryChange(event: any): void {
    const categoryId = event.target.value;
    const category = this.categories().find((c) => c.id === categoryId);
    this.selectedCategory.set(category || this.categories()[0]);
    this.filterProducts();
  }

  onSelectCategory(category: any): void {
    this.selectedCategory.set(category);
    // Stitch PSVERSION0001 paso 2 — las pills escriben la misma señal que
    // el dropdown Filtros: el dropdown refleja lo elegido en la barra.
    const categoryId = category?.id != null ? String(category.id) : '';
    const current = this.filterValues();
    if (categoryId) {
      this.filterValues.set({ ...current, category_id: categoryId });
    } else if ('category_id' in current) {
      const { category_id: _dropped, ...rest } = current;
      this.filterValues.set(rest);
    }
    this.filterProducts();
  }

  /**
   * Stitch PSVERSION0001 paso 2 — selección desde la barra de pills.
   * Revive `onSelectCategory`: resuelve el id a la categoría y filtra igual
   * que el dropdown (misma señal, mismo request).
   */
  onCategoryPillSelected(categoryId: string): void {
    this.onSelectCategory(this.findCategory(categoryId));
  }

  onSelectBrand(brand: Brand): void {
    this.selectedBrand.set(brand);
    this.filterProducts();
  }

  onOptionsFilterChange(values: FilterValues): void {
    const sort = toPosProductSort(values['sort_by']);
    this.filterValues.set({ ...values, sort_by: sort });
    if (sort !== this.sortBy()) {
      this.sortBy.set(sort);
      this.sortPreference.save(sort);
    }

    const categoryId = values['category_id'] as string;
    const brandId = values['brand_id'] as string;

    this.selectedCategory.set(this.findCategory(categoryId));

    if (brandId) {
      this.selectedBrand.set(
        this.brands().find((b) => b.id.toString() === brandId) ||
          this.brands()[0],
      );
    } else {
      this.selectedBrand.set(this.brands()[0]);
    }

    this.filterProducts();
  }

  onClearFilters(): void {
    this.filterValues.set(this.sortFilterValues());
    this.selectedCategory.set(this.categories()[0]);
    this.selectedBrand.set(this.brands()[0]);
    this.filterProducts();
  }

  onFilterChange(filters: ProductQueryDto): void {
    if (filters.category_id) {
      this.selectedCategory.set(
        this.categories().find(
          (c) => c.id === filters.category_id!.toString(),
        ) || this.categories()[0],
      );
    } else {
      this.selectedCategory.set(this.categories()[0]);
    }

    if (filters.brand_id) {
      this.selectedBrand.set(
        this.brands().find(
          (b) => b.id.toString() === filters.brand_id!.toString(),
        ) || this.brands()[0],
      );
    } else {
      this.selectedBrand.set(this.brands()[0]);
    }

    if (filters.search !== undefined && filters.search !== this.searchQuery()) {
      this.searchQuery.set(filters.search);
    }

    this.filterProducts();
  }

  getCategoryClass(category: any): string {
    const baseClass =
      'border-border bg-surface text-neutral-600 hover:border-primary hover:text-primary hover:bg-[var(--color-primary-light)] transition-colors';
    const selectedClass =
      // Stitch paso 11 — bg-primary-light no existe en tailwind.config (compilaba
      // a nada); forma arbitraria para que el estado seleccionado tenga fondo.
      'border-primary bg-[var(--color-primary-light)] text-primary shadow-card';

    return this.selectedCategory()?.id === category.id
      ? selectedClass
      : baseClass;
  }

  onSelectProduct(product: any): void {
    this.productSelected.emit(product);
  }

  /**
   * E.4 (F-069) — evento CTR-por-posición. Solo bajo search activo (sin
   * search no hay rank que evaluar): query-hash + posición 1-based en la
   * grilla visible + total backend + rank_mode/layer. Silencioso siempre.
   */
  private emitSearchSelection(product: any): void {
    const query = this.searchQuery().trim();
    const meta = this.searchMeta();
    if (!query || !meta) return;
    const position =
      this.filteredProducts().findIndex(
        (p: any) => p?.id === product?.id,
      ) + 1;
    if (position < 1 || !Number.isFinite(product?.id)) return;
    this.productService
      .logSearchSelection({
        query,
        position,
        product_id: product.id,
        result_count: this.totalResults(),
        rank_mode: meta.rank_mode,
        layer: meta.layer,
        surface: 'pos_web',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe();
  }

  isProductCardUnavailable(product: any): boolean {
    if (product.effective_track_inventory === false) return false;
    if (product.track_inventory === false) return false;

    if (this.allowNegativeStock()) return false;

    if (product.has_variants) {
      const variants = product.product_variants ?? [];
      if (!variants.length) return false;
      return variants.every((v: any) => v.is_available === false);
    }

    if (typeof product.is_available === 'boolean') {
      return !product.is_available;
    }
    return product.stock === 0;
  }

  isProductOversellCandidate(product: any): boolean {
    return this.allowNegativeStock() &&
      !product.has_variants &&
      product.effective_track_inventory !== false &&
      product.track_inventory !== false &&
      Number(product.stock ?? 0) <= 0;
  }

  private warnIfOversold(product: Product, variant?: PosProductVariant): void {
    const item = this.cartService.cartState().items.find((candidate) =>
      String(candidate.product.id) === String(product.id) &&
      Number(candidate.variant_id ?? 0) === Number(variant?.id ?? 0),
    );
    if (!item) return;
    const warning = this.cartService.getOversellWarningForItem(item);
    if (warning) this.toastService.warning(warning);
  }

  /**
   * FAB de "agregar" anclado a la esquina inferior derecha de la imagen.
   * La visibilidad la gobierna `.add-fab` en los styles del componente:
   * oculto hasta el hover en punteros con hover, siempre visible en táctil.
   * No se emiten utilidades de opacity/scale aquí para no competir con esas reglas.
   */
  getAddButtonClass(product: any): string {
    void product;
    // Stitch paso 11 — fondo success-700 (contraste no-texto ≥3:1); primary fallaba.
    return 'add-fab absolute bottom-2 right-2 z-[2] w-8 h-8 rounded-full flex items-center justify-center bg-[var(--color-success-700)] text-[color:var(--dark-on-fill,var(--color-text-on-primary))] hover:brightness-110';
  }

  /**
   * `quantity` (QUI-1224) solo lo pasa la vista en tabla; la gráfica agrega de
   * a uno, como siempre. Un servicio agendado es una reserva: no lo usa.
   */
  async onAddToCart(product: any, quantity: number = 1): Promise<void> {
    if (this.blockedWithoutRegister()) return;
    // E.4 (F-069) — al tope: la elección ya se hizo aunque el flujo derive
    // (variantes/booking/precio). Fire-and-forget, jamás bloquea la venta.
    this.emitSearchSelection(product);
    // QUI-1160: un servicio puede valer $0 («Sin costo»); solo los productos
    // siguen exigiendo un precio de venta mayor a 0.
    if (product.price <= 0 && !isFreeService(product)) {
      this.dialogService
        .confirm({
          title: 'Precio no configurado',
          message:
            'Este producto no tiene un precio de venta válido (0 o menor). Debes configurar el precio antes de agregarlo al carrito.',
          confirmText: 'Configurar producto',
          cancelText: 'Cancelar',
        })
        .then((confirmed) => {
          if (confirmed) {
            this.router.navigate([`/admin/products/edit/${product.id}`]);
          }
        });
      return;
    }

    // Intercept products with variants — open selector modal
    if (product.has_variants && product.product_variants?.length > 0) {
      this.variantQuantity = quantity;
      this.showVariantSelector.set(true);
      this.selectedProductForVariant.set(product);
      return;
    }

    // CP-POS-SVC-BOOKING-001 — A bookable service (or a station rental) opens the
    // scheduler to configure date, time, provider and location before adding to cart.
    // QUI-1156: a service that is not bookable goes straight to the cart, no agenda.
    if (posProductNeedsSchedule(product)) {
      this.bookingRequired.emit({ product, variant: null });
      return;
    }

    if (await this.openOptionSelectorIfNeeded(product, null, quantity)) return;

    await this.addToCartNormal(product, quantity);
  }

  /**
   * Add-ons: when the setting is on and the product has option groups, opens the
   * selector and returns true (the line is added from `onOptionsConfirmed`).
   * Returns false — and changes nothing — when there are no groups or the
   * setting is off, so the regular flow continues exactly as before.
   * QUI-1277: the same selector serves counter sales, open tables and scheduled
   * orders; the server validates the same rules in every channel.
   */
  private async openOptionSelectorIfNeeded(
    product: any,
    variant: PosProductVariant | null,
    quantity: number = 1,
  ): Promise<boolean> {
    if (!this.productOptionsEnabled()) return false;
    // QUI-1001: add-ons follow their industry rule (`products_option_groups`,
    // restaurant only); other industries add the plain product.
    if (!this.menuFilter.industryAllowsModule('products_option_groups')) return false;
    if (product.pricing_type === 'weight' || this.requiresSerials(product)) {
      return false;
    }
    const productId = Number(product.id);
    if (!Number.isFinite(productId)) return false;

    let groups: PosProductOptionGroup[];
    try {
      groups = await firstValueFrom(
        this.productOptionsService.getGroupsForProduct(productId),
      );
    } catch {
      // QUI-1277: sin los grupos no se sabe si hay uno obligatorio; no se
      // agrega el producto.
      this.toastService.error(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
      return true;
    }
    if (groups.length === 0) return false;

    // N2 (PR #1003): un pedido ya guardado no puede llevar adiciones nuevas
    // (PUT /items y el editor no las persisten). Con grupos opcionales el
    // producto entra solo, igual que en mesa; con un grupo obligatorio no se
    // puede vender sin adiciones y se avisa sin agregar nada.
    // QUI-1277: la cuenta abierta de una mesa sí las recibe, por su propio
    // endpoint (`onOptionsConfirmed`).
    if (
      this.cartService.cartState().linkedOrderId != null &&
      this.linkedTableSession() == null
    ) {
      const required = groups.some(
        (group) => group.is_required || Number(group.min_select ?? 0) > 0,
      );
      if (!required) return false;
      this.toastService.error(OPTIONS_ON_SAVED_ORDER_MESSAGE);
      return true;
    }

    const basePrice = Number(
      variant?.final_price ?? product.final_price ?? product.price ?? 0,
    );
    this.optionSelector.set({
      product,
      variant,
      groups,
      basePrice: Number.isFinite(basePrice) ? basePrice : 0,
      quantity,
    });
    return true;
  }

  onOptionSelectorClosed(): void {
    this.optionSelector.set(null);
  }

  onOptionsConfirmed(selection: PosOptionSelection): void {
    const pending = this.optionSelector();
    this.optionSelector.set(null);
    if (!pending) return;
    const { product, variant, quantity = 1 } = pending;

    this.addingToCart.add(product.id);
    const tableSession = this.linkedTableSession();
    if (tableSession) {
      if (scannedPriceTierIdOf(product) != null) {
        // La cuenta de la mesa guarda unidades sueltas: la caja se cobraría como una.
        this.addingToCart.delete(product.id);
        this.toastService.warning(PRESENTATION_ON_TABLE_MESSAGE);
        return;
      }
      this.addOptionsToOpenTable(tableSession, product, variant, selection, quantity);
      return;
    }
    // QUI-1277 — el código escaneado era el de una presentación: la línea con
    // adiciones conserva esa presentación, igual que sin selector (QUI-648).
    const scannedTierId = scannedPriceTierIdOf(product);
    this.cartService
      .addToCart({
        product,
        quantity,
        ...(variant ? { variant } : {}),
        ...(scannedTierId != null ? { scannedPriceTierId: scannedTierId } : {}),
        option_ids: selection.option_ids,
        option_labels: selection.labels,
        ...(selection.option_notes?.length ? { option_notes: selection.option_notes } : {}),
        option_delta: selection.delta,
        option_delta_parts: selection.delta_parts,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          this.toastService.success(`${product.name} agregado al carrito`);
          this.warnIfOversold(product, variant ?? undefined);
          this.productAddedToCart.emit({ product, quantity });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.handleAddToCartError(error, product, variant ?? undefined, quantity);
        },
      });
  }

  /** Sesión de mesa cuya cuenta es el pedido que está editando el carrito. */
  private linkedTableSession() {
    const orderId = this.cartService.cartState().linkedOrderId;
    const session = this.restaurantIntegration.currentTableSession();
    return orderId != null && session?.order_id === orderId ? session : null;
  }

  /** La cuenta ya vive en el servidor: se agrega allí y se recarga el carrito. */
  private addOptionsToOpenTable(
    session: { id: number; order_id: number },
    product: any,
    variant: PosProductVariant | null,
    selection: PosOptionSelection,
    quantity: number,
  ): void {
    this.restaurantIntegration
      .addItemsToTableSession(session.id, [
        {
          product_id: Number(product.id),
          quantity,
          ...(variant ? { product_variant_id: Number(variant.id) } : {}),
          ...tableLineOptionIds({ option_ids: selection.option_ids, product }),
          ...(selection.option_notes?.length ? { option_notes: selection.option_notes } : {}),
        },
      ])
      .pipe(
        switchMap(() => this.cartService.adoptOrder(session.order_id)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          this.toastService.success(`${product.name} agregado a la mesa`);
          this.productAddedToCart.emit({ product, quantity });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.toastService.error(
            typeof error === 'string'
              ? error
              : error?.message || 'No se pudo agregar el producto a la mesa',
          );
        },
      });
  }

  /**
   * `scannedProduct`: la variante la leyó el lector. Entra una unidad y la
   * elección que el cajero tenga abierta en la ventana sigue esperando.
   */
  async onVariantSelected(
    variant: PosProductVariant,
    scannedProduct?: Product,
  ): Promise<void> {
    const quantity = scannedProduct ? 1 : this.variantQuantity;
    const product = scannedProduct ?? this.selectedProductForVariant();
    if (!scannedProduct) this.onVariantSelectorClosed();

    if (!product) return;
    if (this.blockedWithoutRegister()) return;

    if (posProductNeedsSchedule(product)) {
      this.bookingRequired.emit({ product, variant });
      return;
    }

    if (await this.openOptionSelectorIfNeeded(product, variant, quantity)) return;

    const scannedTierId = scannedPriceTierIdOf(product);

    // If product is weight-based and scale is enabled, prompt for weight
    const isWeightProduct =
      scannedTierId == null &&
      product.pricing_type === 'weight' &&
      this.scaleEnabled();
    if (isWeightProduct) {
      const variantPrice =
        variant.final_price ?? variant.price_override ?? product.final_price;
      const captured = await this.captureWeighAmount({
        product,
        saleUnit: this.saleUnitService.configFor(product),
        price: variantPrice,
        priceUnitQuantity: Number(product.price_unit_quantity ?? 1) || 1,
        fallbackUnitCode: this.defaultWeightUnit(),
        title: 'Ingresar peso',
        confirmText: 'Agregar',
        weighOnly: true,
      });
      if (!captured) return;

      // El peso viaja en la unidad del precio (la principal): lo digitado
      // en otra unidad ya viene convertido (QUI-978).
      const weight = captured.principalAmount;
      const unit = captured.principalCode;
      if (weight > 999) {
        this.toastService.warning('El peso máximo permitido es 999 ' + unit);
        return;
      }

      // Unidades de stock por unidad pesada, igual que el alta sin variante
      // (`addWeightProductToCart`): sin esto la pesada con variante seguía
      // contando 1. El servidor recalcula el número al cobrar.
      const stockUnitsPerWeightUnit = await this.saleUnitService.stockUnitsPerUnit(
        product,
        unit,
      );

      this.addingToCart.add(product.id);
      this.cartService
        .addToCart({
          product,
          quantity: 1,
          variant,
          weight,
          weight_unit: unit,
          stock_units_per_weight_unit: stockUnitsPerWeightUnit,
          // PR #1062 ronda 4 — el tiquete dice lo pesado ("300 g").
          weighed_as: { code: captured.unitCode, amount: captured.amount },
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.addingToCart.delete(product.id);
            const variantLabel =
              variant.attributes?.map((a) => a.attribute_value).join(' / ') ||
              '';
            this.toastService.success(
              `${product.name} (${variantLabel}) ${weight} ${unit} agregado al carrito`,
            );
            this.warnIfOversold(product, variant);
            this.productAddedToCart.emit({ product, quantity: 1 });
          },
          error: (error) => {
            this.addingToCart.delete(product.id);
            this.handleAddToCartError(error, product, variant, 1);
          },
        });
      return;
    }

    // E.1: add to cart without committing serials yet; Para llevar captures
    // them in the Cobro step immediately before the payment transaction.
    this.addingToCart.add(product.id);

    this.cartService
      .addToCart({
        product,
        quantity,
        variant,
        // El código leído era el de una caja: entra la caja, no la unidad.
        ...(scannedTierId != null ? { scannedPriceTierId: scannedTierId } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          const variantLabel =
            variant.attributes?.map((a) => a.attribute_value).join(' / ') || '';
          this.toastService.success(
            `${product.name} (${variantLabel}) agregado al carrito`,
          );
          this.warnIfOversold(product, variant);
          this.productAddedToCart.emit({ product, quantity });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.handleAddToCartError(error, product, variant, quantity);
        },
      });
  }

  onVariantSelectorClosed(): void {
    this.variantQuantity = 1;
    this.showVariantSelector.set(false);
    this.selectedProductForVariant.set(null);
  }

  /** Códigos con los que el backend rechaza por stock (QUI-559). */
  private static readonly STOCK_ERROR_CODES = [
    'INV_STOCK_002',
    'INV_STOCK_INSUFFICIENT_LINES',
    'POS_STOCK_INSUFFICIENT_001',
  ];

  /**
   * Detect when the add-to-cart rejection was caused by insufficient stock.
   *
   * Two shapes reach here: an `Error` thrown by the cart service (its
   * `.message` includes "Stock insuficiente") and an `HttpErrorResponse` from
   * the backend. QUI-559: for the latter, `error.message` is the transport
   * description, so matching it by text silently failed and the cashier got a
   * plain toast instead of the sourcing-suggestion modal — the `error_code`
   * is the reliable signal, with the text kept as the cart-service fallback.
   */
  private isInsufficientStockError(error: any): boolean {
    const { code, message } = extractApiError(error);
    if (code && PosProductSelectionComponent.STOCK_ERROR_CODES.includes(code)) {
      return true;
    }
    const msg = (message ?? String(error ?? '')).toString();
    return msg.toLowerCase().includes('stock insuficiente');
  }

  /** Razón de negocio del rechazo, nunca el texto de transporte de Angular. */
  private addToCartErrorMessage(error: any): string {
    return (
      extractApiError(error).message ?? 'Error al agregar producto al carrito'
    );
  }

  /**
   * Try to surface a sourcing-suggestion modal when add-to-cart was rejected
   * due to insufficient stock under the `main_location` POS scope.
   * Falls back to a plain warning toast otherwise.
   */
  /**
   * QUI-1006 — puerta común de todo "agregar" (toque, variante, escaneo,
   * etiqueta de peso): bajo "Bodega de la caja" sin caja abierta avisa y
   * corta antes de tocar el carrito.
   */
  blockedWithoutRegister(): boolean {
    if (!this.registerRequired()) return false;
    this.toastService.warning(REGISTER_REQUIRED_MESSAGE);
    return true;
  }

  private handleAddToCartError(
    error: any,
    product: any,
    variant?: PosProductVariant,
    quantity: number = 1,
  ): void {
    const isStockError = this.isInsufficientStockError(error);
    const scope = this.productService.getPosStockScope();

    if (!isStockError || scope !== 'main_location') {
      this.toastService.warning(
        this.addToCartErrorMessage(error),
      );
      return;
    }

    const productId = Number(product?.id);
    if (!Number.isFinite(productId)) {
      this.toastService.warning(
        this.addToCartErrorMessage(error),
      );
      return;
    }

    this.productService
      .getStockSourcingSuggestion({
        product_id: productId,
        product_variant_id: variant?.id ?? null,
        quantity,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          // If by the time we asked there is in-scope stock, just inform the
          // cashier — the cart-service local cache is stale relative to the
          // backend. They can re-tap "add to cart".
          if (response.suggestion === 'available') {
            this.toastService.info(
              'Hay stock disponible; intenta agregar nuevamente.',
            );
            return;
          }
          const variantLabel =
            variant?.attributes?.map((a) => a.attribute_value).join(' / ') ||
            '';
          this.sourcingResponse.set(response);
          this.sourcingProductName.set(product?.name ?? '');
          this.sourcingVariantLabel.set(variantLabel);
          this.showSourcingModal.set(true);
        },
        error: () => {
          // Endpoint failed — fall back to the original error message.
          this.toastService.warning(
            this.addToCartErrorMessage(error),
          );
        },
      });
  }

  onSourcingModalClosed(): void {
    this.sourcingResponse.set(null);
    this.sourcingProductName.set('');
    this.sourcingVariantLabel.set('');
  }

  // ─── QUI-431: serial-number selection for serialized products ───────────────
  /** True when the serial-selection modal is visible. */
  readonly serialModalOpen = signal(false);
  /** Product name shown in the serial modal. */
  readonly serialModalProductName = signal<string>('');
  /** Quantity of serials the line requires. */
  readonly serialModalQuantity = signal<number>(1);
  /** Available in_stock serials (id + serial) as selector options. */
  readonly serialModalOptions = signal<MultiSelectorOption[]>([]);
  /** True while the available-serials request is loading. */
  readonly serialModalLoading = signal(false);
  /** Resolver captured at open time; invoked with the cashier's choice or null. */
  private serialResolver:
    | ((result: { serialIds: number[]; freeTextSerials: string[] } | null) => void)
    | null = null;

  /**
   * Opens the serial-selection modal for a serialized product and resolves with
   * the cashier's choice (pool ids + free-text) or null if cancelled. The pool
   * is fetched from the active cash-register session's location; when no
   * location is resolvable, the modal still allows free-text entry.
   */
  private askSerialSelection(
    product: any,
    quantity: number,
    variantId?: number,
  ): Promise<{ serialIds: number[]; freeTextSerials: string[] } | null> {
    return new Promise((resolve) => {
      this.serialResolver = resolve;
      this.serialModalProductName.set(String(product?.name ?? ''));
      this.serialModalQuantity.set(quantity > 0 ? quantity : 1);
      this.serialModalOptions.set([]);
      this.serialModalOpen.set(true);

      const productId = Number(product?.id);
      // The register's location override is the POS source-of-truth location for
      // the in_stock pool lookup. Falls back to the register's nested location id.
      const session = this.cashRegisterService.getActiveSessionSnapshot();
      const locationId =
        session?.register?.location_id ?? session?.register?.location?.id ?? null;

      // Pool lookup needs both product and location; without a location we keep
      // the modal open in free-text-only mode (backend resolves/creates rows).
      if (!Number.isFinite(productId) || locationId == null) {
        return;
      }

      this.serialModalLoading.set(true);
      this.serialNumbersService
        .listAvailable({
          product_id: productId,
          location_id: locationId,
          product_variant_id: variantId,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (serials) => {
            this.serialModalOptions.set(
              serials.map((s) => ({
                value: s.id,
                label: s.serial_number,
              })),
            );
            this.serialModalLoading.set(false);
          },
          error: () => {
            // Non-fatal: fall back to free-text entry only.
            this.serialModalOptions.set([]);
            this.serialModalLoading.set(false);
          },
        });
    });
  }

  /** Modal callback — resolve with the cashier's selection and close. */
  onSerialConfirmed(result: {
    serialIds: number[];
    freeTextSerials: string[];
  }): void {
    const resolver = this.serialResolver;
    this.serialResolver = null;
    this.serialModalOpen.set(false);
    if (resolver) resolver(result);
  }

  /** Modal callback — cashier cancelled; resolve with null (abort add). */
  onSerialCancelled(): void {
    const resolver = this.serialResolver;
    this.serialResolver = null;
    this.serialModalOpen.set(false);
    if (resolver) resolver(null);
  }

  /** True when the product requires per-unit serial numbers. */
  private requiresSerials(product: any): boolean {
    return product?.requires_serial_numbers === true;
  }

  private async addToCartNormal(product: any, quantity: number = 1): Promise<void> {
    if (product.effective_track_inventory !== false && product.track_inventory !== false) {
      if (product.stock > 0 && this.isProductLowStock(product)) {
        this.toastService.warning(
          `Producto con existencias bajo (${product.stock} unidades restantes)`,
        );
      }

      if (Number(product.stock ?? 0) <= 0 && !this.allowNegativeStock()) {
        this.toastService.warning(
          `No puedes agregar ${product.name}: no hay unidades disponibles. Actualiza el inventario o pide habilitar «Permitir sobreventa» en Configuración → Inventario y compras.`,
        );
        return;
      }
    }

    // QUI-648 — el código pistoleado era el de una PRESENTACIÓN. La línea entra
    // con esa presentación ya aplicada y no se le pregunta nada al cajero: si
    // tuviera que elegir la unidad después de pistolear, el código de barras no
    // habría resuelto nada. `PosCartService` resuelve la tarifa y la aplica.
    const scannedTierId = scannedPriceTierIdOf(product);
    if (scannedTierId != null) {
      this.addingToCart.add(product.id);
      this.cartService
        .addToCart({
          product,
          quantity,
          scannedPriceTierId: scannedTierId,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.addingToCart.delete(product.id);
            this.toastService.success(
              `${product.name} agregado al carrito en la presentación pistoleada`,
            );
            this.warnIfOversold(product);
            this.productAddedToCart.emit({ product, quantity });
          },
          error: (error) => {
            this.addingToCart.delete(product.id);
            this.handleAddToCartError(error, product, undefined, quantity);
          },
        });
      return;
    }

    // Check if product is sold by weight and scale is enabled
    const isWeightProduct =
      product.pricing_type === 'weight' && this.scaleEnabled();

    // QUI-648 — cómo se MIDE el producto decide cómo se CAPTURA la línea.
    //
    // Dos poblaciones pagan la consulta de detalle que completa el contrato de
    // venta: el producto de balanza (que ya iba a abrir un modal) y el que
    // declara presentaciones (que es donde vive el catálogo medido). El resto
    // —la inmensa mayoría, vendida por pieza— resuelve en memoria y no dispara
    // una sola petición extra, que es lo que un POS de escaneo necesita.
    // QUI-978 — el que declara unidad de stock también resuelve async: con el
    // catálogo aún sin cargar, `configFor` devolvía PIEZA y el primer toque de
    // un medido entraba como 1 unidad mínima ($25 por 1 g) sin abrir el pesado.
    const declaresPresentations =
      product.has_multiple_price_tiers === true ||
      (product.enabled_price_tier_ids?.length ?? 0) > 0;
    const saleUnit =
      isWeightProduct || declaresPresentations || product.stock_uom_id != null
        ? await this.saleUnitService.resolveFor(product)
        : this.saleUnitService.configFor(product);

    // Solo se captura en unidad de venta cuando ESA unidad existe y es distinta
    // de la mínima (metros sobre milímetros, kilos sobre gramos). Un producto
    // cuya unidad de stock ya es la de venta —"unidad", precio por unidad— se
    // agrega de un toque como siempre: preguntarle la cantidad al cajero ahí
    // sería una regresión, no una mejora.
    // PR #1062 ronda 5 (H3): también con varias UoMs de venta declaradas,
    // aunque la principal sea la de stock (escala 1): sin el modal nunca se
    // ofrecían lb/kg y el toque agregaba 1 g.
    if (
      capturesInSaleUnit(
        saleUnit.stockUnit != null,
        saleUnit.unitsPerCapture,
        this.saleUnitService.saleUnitsFor(product).length,
      )
    ) {
      const captured = await this.captureSaleQuantity(
        product,
        saleUnit,
        isWeightProduct,
      );
      if (!captured) return;
      this.addMeasuredProductToCart(product, captured);
      return;
    }

    // For weight products, require weight input
    if (isWeightProduct) {
      const captured = await this.captureWeighAmount({
        product,
        saleUnit: this.saleUnitService.configFor(product),
        price: product.final_price,
        priceUnitQuantity: Number(product.price_unit_quantity ?? 1) || 1,
        fallbackUnitCode: this.defaultWeightUnit(),
        title: 'Ingresar peso',
        confirmText: 'Agregar',
        weighOnly: true,
      });
      if (!captured) return;

      if (captured.principalAmount > 999) {
        this.toastService.warning(
          'El peso máximo permitido es 999 ' + captured.principalCode,
        );
        return;
      }

      await this.addWeightProductToCart(product, captured);
      return;
    }

    // QUI-999 — no stock-vs-KDS prompt anymore: a non-producible prepared
    // dish always goes to KDS, and a producible line picks "Del stock / A
    // producción" on the cart line (the cart service sets its skipKds).

    // E.1: add to cart without committing serials yet; Para llevar captures
    // them in the Cobro step immediately before the payment transaction.

    // Regular unit product
    this.addingToCart.add(product.id);

    this.cartService
      .addToCart({
        product: product,
        quantity,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          this.toastService.success(`${product.name} agregado al carrito`);
          this.warnIfOversold(product);
          this.productAddedToCart.emit({ product, quantity });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.handleAddToCartError(error, product, undefined, quantity);
        },
      });
  }

  /**
   * QUI-648 — captura de una línea medida, en la UNIDAD DE VENTA.
   *
   * El cajero pide "3 metros" o pesa 2,35 kg; la conversión a la unidad mínima
   * (milímetros, gramos) es interna y es lo único que viaja al backend. La
   * balanza dejó de ser un modo del producto: es uno de los dos métodos de
   * captura de esta misma pantalla, y por eso la línea que produce es una línea
   * de cantidad normal y no una línea de peso con `quantity = 1`.
   *
   * Devuelve `null` cuando el cajero cancela o la captura no es válida.
   */
  private async captureSaleQuantity(
    product: any,
    saleUnit: PosSaleUnitConfig,
    preferScale: boolean,
    knownWeightKg?: number,
  ): Promise<{
    quantity: number;
    amount: number;
    unitCode: string;
    stockUnitsPerSaleUnit: number;
    priceUnitCode: string;
    byScale: boolean;
  } | null> {
    const unitCode = saleUnit.captureUnit?.code ?? saleUnit.stockUnit!.code;
    const weighable =
      saleUnit.stockUnit?.dimension === 'mass' && this.scaleEnabled();
    const useScale = preferScale || weighable;

    // QUI-978 — la captura (báscula o el nuevo modal manual) ya resuelve la
    // unidad ELEGIDA y trae la cantidad convertida a stock: acá solo se
    // valida el mínimo y se anota la unidad para el ticket.
    const captured = await this.captureWeighAmount({
      product,
      saleUnit,
      price: product.final_price ?? 0,
      priceUnitQuantity: Number(product.price_unit_quantity ?? 1) || 1,
      fallbackUnitCode: unitCode,
      title: `Cantidad en ${unitCode}`,
      confirmText: 'Agregar',
      allowScale: useScale,
      knownWeightKg,
      availableStock: this.saleUnitStockCap(product),
    });
    if (!captured) return null;

    // PR #1062 ronda 5 (H1) — el tope se mide en la principal, igual que el
    // pesado legado y el modal (`exceedsWeighMax`): 1.500 g con principal kg
    // son 1,5 kg y pasan. Este chequeo solo cubre la lectura de báscula, que
    // no pasa por el modal. Solo en masa (ronda 6, R1): 1.200 m de cable pasan.
    const maxAmount = weighMaxFor(saleUnit.stockUnit?.dimension);
    if (maxAmount != null && captured.principalAmount > maxAmount) {
      this.toastService.warning(
        `La cantidad máxima permitida es ${maxAmount} ${captured.principalCode}`,
      );
      return null;
    }

    const quantity = captured.stockQuantity;
    if (quantity <= 0) {
      // Redondear a cero sería vender aire: se le dice al cajero cuál es el
      // mínimo real en vez de aceptar una línea sin mercancía detrás.
      this.toastService.warning(
        `La cantidad mínima es 1 ${saleUnit.stockUnit!.code} (${captured.unitCode}).`,
      );
      return null;
    }

    return {
      quantity,
      amount: captured.amount,
      unitCode: captured.unitCode,
      stockUnitsPerSaleUnit:
        captured.unitFactor && captured.unitFactor > 0
          ? captured.unitFactor
          : Math.max(1, Math.round(quantity / captured.amount)),
      // La automática (la del precio), no la elegida: para "Base: $X/…".
      priceUnitCode: unitCode,
      byScale:
        knownWeightKg == null && useScale && this.scaleService.isConnected(),
    };
  }

  /** Agrega una línea medida ya convertida a la unidad mínima del producto. */
  private addMeasuredProductToCart(
    product: any,
    captured: {
      quantity: number;
      amount: number;
      unitCode: string;
      stockUnitsPerSaleUnit: number;
      priceUnitCode: string;
      byScale: boolean;
    },
  ): void {
    this.addingToCart.add(product.id);

    this.cartService
      .addToCart({
        product,
        quantity: captured.quantity,
        capturedByScale: captured.byScale,
        // QUI-978 — la unidad ELEGIDA (no la automática) para el ticket.
        sale_unit_override: {
          code: captured.unitCode,
          stock_units_per_sale_unit: captured.stockUnitsPerSaleUnit,
          price_unit_code: captured.priceUnitCode,
        },
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          this.toastService.success(
            `${product.name} (${captured.amount} ${captured.unitCode}) agregado al carrito`,
          );
          this.warnIfOversold(product);
          this.productAddedToCart.emit({
            product,
            quantity: captured.quantity,
          });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.handleAddToCartError(
            error,
            product,
            undefined,
            captured.quantity,
          );
        },
      });
  }

  /**
   * Etiqueta de balanza etiquetadora: agrega un producto de peso con el peso
   * (kg) leído del código de barras, sin abrir modal ni leer la báscula.
   * Mismas ramas, validaciones de stock y toasts que `onAddToCart`.
   */
  async addWeightProductWithKnownWeight(
    product: any,
    weightKg: number,
  ): Promise<void> {
    if (this.blockedWithoutRegister()) return;
    if (
      !(weightKg > 0) ||
      product?.pricing_type !== 'weight' ||
      !this.scaleEnabled()
    ) {
      this.toastService.warning('No se pudo agregar el producto por peso');
      return;
    }
    if (product.price <= 0) {
      this.toastService.warning(
        `${product.name} no tiene un precio de venta válido`,
      );
      return;
    }

    const saleUnit = await this.saleUnitService.resolveFor(product);

    if (
      capturesInSaleUnit(
        saleUnit.stockUnit != null,
        saleUnit.unitsPerCapture,
        this.saleUnitService.saleUnitsFor(product).length,
      )
    ) {
      const measured = await this.captureSaleQuantity(
        product,
        saleUnit,
        true,
        weightKg,
      );
      if (!measured) return;
      this.addMeasuredProductToCart(product, measured);
      return;
    }

    const captured = await this.captureWeighAmount({
      product,
      saleUnit: this.saleUnitService.configFor(product),
      price: product.final_price,
      priceUnitQuantity: Number(product.price_unit_quantity ?? 1) || 1,
      fallbackUnitCode: this.defaultWeightUnit(),
      title: 'Ingresar peso',
      confirmText: 'Agregar',
      weighOnly: true,
      knownWeightKg: weightKg,
    });
    if (!captured) return;

    if (captured.principalAmount > 999) {
      this.toastService.warning(
        'El peso máximo permitido es 999 ' + captured.principalCode,
      );
      return;
    }

    await this.addWeightProductToCart(product, captured);
  }

  private async addWeightProductToCart(
    product: any,
    captured: ManualWeighResult,
  ): Promise<void> {
    this.addingToCart.add(product.id);

    // QUI-978 — el peso viaja en la unidad del precio (la principal):
    // `resolveLineUnits` multiplica `finalPrice × weight` en frontend y
    // backend, así que mandar gramos con precio por kilo cobraría de más.
    const weight = captured.principalAmount;
    const unit = captured.principalCode;
    const totalPrice = product.final_price * weight;
    // Unidades de stock por unidad pesada, para que el cobro descuente la
    // pesada real (0,180 kg ⇒ 180 g) y no 1. Solo con unidad de stock
    // declarada; sin ella queda null y el descuento sigue como siempre.
    const stockUnitsPerWeightUnit = await this.saleUnitService.stockUnitsPerUnit(
      product,
      unit,
    );

    this.cartService
      .addToCart({
        product: product,
        quantity: 1,
        weight: weight,
        weight_unit: unit,
        // PR #1062 ronda 4 — el tiquete dice lo pesado ("300 g").
        weighed_as: { code: captured.unitCode, amount: captured.amount },
        stock_units_per_weight_unit: stockUnitsPerWeightUnit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.addingToCart.delete(product.id);
          this.toastService.success(
            `${product.name} (${weight} ${unit}) agregado al carrito - ${this.formatPrice(totalPrice)}`,
          );
          this.warnIfOversold(product);
          this.productAddedToCart.emit({ product, quantity: 1 });
        },
        error: (error) => {
          this.addingToCart.delete(product.id);
          this.handleAddToCartError(error, product, undefined, 1);
        },
      });
  }

  /**
   * QUI-978 — captura de peso/cantidad multi-UoM (báscula o manual).
   *
   * Reemplaza al `dialogService.prompt` con `defaultValue: '1.0'` que abría
   * siempre en "1" y no dejaba borrarlo. El cajero pesa en cualquiera de las
   * UoMs de venta del producto (la principal por defecto); sin declaradas,
   * una sola unidad con el comportamiento histórico. Los factores viajan
   * POR UNIDAD DE STOCK para que el redondeo a stock sea directo.
   */
  private async captureWeighAmount(opts: {
    product: any;
    saleUnit: PosSaleUnitConfig | null;
    price: number;
    priceUnitQuantity: number;
    fallbackUnitCode: string;
    title: string;
    confirmText: string;
    /** Peso legado: sin conversión a stock ni exigencia de stock. */
    weighOnly?: boolean;
    /**
     * Intentar la báscula cuando está conectada. El flujo medido lo apaga
     * para no-masa (la báscula pesa, no mide metros).
     */
    allowScale?: boolean;
    /**
     * Peso ya conocido (etiqueta de balanza etiquetadora), en kg: se salta
     * báscula y modal y devuelve la captura equivalente.
     */
    knownWeightKg?: number;
    /**
     * QUI-1148 — unidades de stock disponibles: la caja/docena que no alcanza
     * completa sale deshabilitada en el modal. Omitido/null = sin tope.
     */
    availableStock?: number | null;
  }): Promise<ManualWeighResult | undefined> {
    const perCapture =
      opts.saleUnit && opts.saleUnit.unitsPerCapture > 1
        ? opts.saleUnit.unitsPerCapture
        : 1;
    const units = await this.saleUnitService.weighModalUnits(
      opts.product,
      opts.fallbackUnitCode,
      perCapture,
    );
    const principal = units.find((u) => u.isPrincipal) ?? units[0];
    const pricePerStockUnit =
      opts.price / (opts.priceUnitQuantity > 0 ? opts.priceUnitQuantity : 1);
    const priceMessage = `${opts.product.name}\nPrecio: ${this.formatPrice(pricePerStockUnit * principal.factorToBase)}/${principal.code}`;

    if (opts.knownWeightKg != null) {
      // Misma conversión (y redondeo a 3 decimales) que la lectura de báscula.
      const amount = await this.saleUnitService.convertScaleReading(
        opts.knownWeightKg,
        'kg',
        principal.code,
      );
      return {
        amount,
        unitCode: principal.code,
        principalAmount: amount,
        principalCode: principal.code,
        stockQuantity: toStockUnitsByFactor(amount, principal.factorToBase, 1) ?? 0,
        unitFactor: principal.factorToBase,
      };
    }

    if (opts.allowScale !== false && this.scaleService.isConnected()) {
      // La báscula emite en SU unidad configurada (PR #1062, error 2): la
      // lectura se convierte a la principal antes de cobrar y descontar.
      const scaleUnit = this.scaleService.readingUnit();
      const reading = await this.scaleService.showWeightModal({
        title: 'Lectura de Báscula',
        message: priceMessage,
        weightUnit: scaleUnit,
        allowManualFallback: this.allowManualWeightEntry(),
      });
      if (reading === undefined) return undefined;
      const amount = await this.saleUnitService.convertScaleReading(
        reading,
        scaleUnit,
        principal.code,
      );
      return {
        amount,
        unitCode: principal.code,
        principalAmount: amount,
        principalCode: principal.code,
        stockQuantity: toStockUnitsByFactor(amount, principal.factorToBase, 1) ?? 0,
        unitFactor: principal.factorToBase,
      };
    }

    // `allow_manual_weight_entry` gobierna el PESADO (masa sin báscula). Una
    // medida que no es masa (metros, litros; `allowScale === false`) siempre
    // se digita: en develop abría el prompt sin este gate (QUI-648).
    if (opts.allowScale === false || this.allowManualWeightEntry()) {
      const result = await this.scaleService.showManualWeightModal({
        title: opts.title,
        message: priceMessage,
        units,
        // Peso legado: el precio va por la principal y no hay unidad de stock
        // con la que multiplicar (factor 1): el total vivo sale de la
        // principal. Con stock por unidad mínima, de las unidades de stock.
        pricePerStockUnit: opts.weighOnly ? null : pricePerStockUnit,
        pricePerPrincipal: opts.weighOnly
          ? pricePerStockUnit * principal.factorToBase
          : undefined,
        stockUnitCode: opts.weighOnly
          ? ''
          : (opts.saleUnit?.stockUnit?.code ?? ''),
        confirmText: opts.confirmText,
        enforceStockQuantity: !opts.weighOnly,
        availableStock: opts.weighOnly ? null : (opts.availableStock ?? null),
        // El peso legado siempre es masa; el resto, según su unidad de stock.
        maxAmount: opts.weighOnly
          ? MAX_WEIGH_AMOUNT
          : weighMaxFor(opts.saleUnit?.stockUnit?.dimension),
      });
      if (!result) return undefined;
      // Factor exacto de la unidad elegida (unidades de stock por unidad),
      // para no deducirlo de una cantidad ya redondeada.
      const chosen = units.find((u) => u.code === result.unitCode);
      return { ...result, unitFactor: chosen?.factorToBase };
    }

    this.toastService.warning(
      'Báscula no conectada y pesado manual deshabilitado',
    );
    return undefined;
  }

  async toggleScaleConnection(): Promise<void> {
    if (this.scaleService.isConnected()) {
      await this.scaleService.disconnect();
      this.toastService.info('Báscula desconectada');
    } else {
      const connected = await this.scaleService.connect();
      if (connected) {
        this.toastService.success('Báscula conectada');
      } else {
        this.toastService.warning('No se pudo conectar la báscula');
      }
    }
  }

  get scaleConnectionStatus() {
    return this.scaleService.status();
  }

  get showScaleButton(): boolean {
    return this.scaleEnabled() && this.scaleService.isWebSerialSupported();
  }

  onImageError(event: any): void {
    // Hide broken image and show default icon
    event.target.style.display = 'none';
  }

  trackByProductId(index: number, product: any): string {
    return product.id;
  }

  private removeDuplicateProducts(products: any[]): any[] {
    if (!products || products.length === 0) {
      return [];
    }

    const seen = new Set<string>();
    const uniqueProducts = products.filter((product) => {
      if (
        !product ||
        product.id === undefined ||
        product.id === null ||
        product.id === ''
      ) {
        return false;
      }

      const productId = product.id;
      if (seen.has(productId)) {
        return false;
      }
      seen.add(productId);
      return true;
    });

    return uniqueProducts;
  }

  getEmptyStateTitle(): string {
    if (this.registerRequired()) return REGISTER_REQUIRED_MESSAGE;
    const query = this.searchQuery().trim();
    // E.1 (F-064) — vacío multi-token con eco: el typo se distingue del cero
    // real y el cajero ve qué corregir.
    if (query && isMultiTokenQuery(query)) {
      return `Sin resultados para '${query}'`;
    }
    if (query) {
      return 'No se encontraron productos';
    }
    return 'No hay productos disponibles';
  }

  getEmptyStateDescription(): string {
    if (this.registerRequired()) {
      return 'La tienda vende desde la bodega de la caja: abre tu caja para ver su inventario.';
    }
    const query = this.searchQuery().trim();
    if (query && isMultiTokenQuery(query)) {
      return 'Revisa la ortografía o prueba con menos palabras.';
    }
    if (query) {
      return 'Intenta buscar con otros términos o cambia la categoría.';
    }
    return 'Los productos aparecerán aquí cuando estén disponibles.';
  }

  protected formatPrice(amount: number): string {
    return this.currencyService.format(amount);
  }

  /**
   * True cuando hay una promoción auto-aplicada resuelta por backend
   * (`active_promotion`) que efectivamente descuenta por debajo de
   * `final_price`. Sólo en este caso `product.final_price` sigue siendo el
   * precio REGULAR (sin promo) y es seguro tacharlo como "antes".
   */
  hasGenuinePromotion(product: any): boolean {
    const variants = product?.variants_price;
    if (variants) return variants.price < variants.regular_price;
    const promo = product?.active_promotion;
    return !!promo && Number(promo.promotional_price) < Number(product.final_price);
  }

  /** Precio sin promoción; con variantes, el de la más barata (QUI-1535). */
  regularPrice(product: any): number {
    return Number(product?.variants_price?.regular_price ?? product?.final_price ?? 0);
  }

  /**
   * B5/B14 — oferta directa (`is_on_sale` + `sale_price`) SIN promoción
   * auto-aplicada. A diferencia de `hasGenuinePromotion`, aquí
   * `product.final_price` YA sale resuelto sobre `sale_price` en el backend
   * (`calculateFinalPrice`): no existe en el payload un "precio regular"
   * independiente para tachar, y reconstruirlo en cliente sobre `base_price`
   * + impuestos repite el riesgo ya documentado de divergir del truncado
   * DIAN del kernel. Por eso este caso no tacha nada — sólo insignia
   * "Oferta" (ver plantilla).
   */
  isSaleOnly(product: any): boolean {
    if (this.hasGenuinePromotion(product)) return false;
    const salePrice = Number(product?.sale_price);
    const basePrice = Number(product?.price ?? product?.base_price);
    return (
      Number.isFinite(salePrice) &&
      salePrice > 0 &&
      Number.isFinite(basePrice) &&
      salePrice < basePrice &&
      product?.is_on_sale === true
    );
  }

  /**
   * Resolve the promotional unit price for a card. Prefer the
   * backend-resolved `active_promotion.promotional_price`; otherwise fall
   * back to `final_price`, que el backend ya resuelve sobre `sale_price` +
   * impuestos cuando el producto está en oferta (B5/B14 — antes devolvía
   * `sale_price` crudo, neto y sin impuesto, subestimando el precio grande).
   */
  promotionalPrice(product: any): number {
    if (product?.variants_price) return Number(product.variants_price.price);
    const promo = product?.active_promotion;
    if (promo && Number.isFinite(Number(promo.promotional_price))) {
      return Number(promo.promotional_price);
    }
    return Number(product?.final_price ?? 0);
  }

  /**
   * QUI-1148 — piezas disponibles para el selector de unidad del alta; `null`
   * con sobreventa permitida o producto sin inventario (sin tope).
   */
  private saleUnitStockCap(product: any): number | null {
    if (this.allowNegativeStock()) return null;
    if (
      product?.effective_track_inventory === false ||
      product?.track_inventory === false
    ) {
      return null;
    }
    const stock = Number(product?.stock ?? product?.stock_quantity);
    return Number.isFinite(stock) ? stock : null;
  }

  isProductLowStock(product: any): boolean {
    const stock = Number(product?.stock ?? product?.stock_quantity ?? 0);
    return stock > 0 && stock <= this.getProductLowStockThreshold(product);
  }

  private getProductLowStockThreshold(product: any): number {
    const productThreshold = Number(product?.minStock);
    if (Number.isFinite(productThreshold) && productThreshold >= 0) {
      return productThreshold;
    }

    const configuredThreshold = Number(this.lowStockThreshold());
    return Number.isFinite(configuredThreshold) && configuredThreshold >= 0
      ? configuredThreshold
      : 10;
  }

  private loadScaleSettings(): void {
    this.store
      .select(selectStoreSettings)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((storeSettings: any) => {
        this.productOptionsEnabled.set(
          storeSettings?.product_options?.enabled === true,
        );
        const threshold = Number(storeSettings?.inventory?.low_stock_threshold);
        this.lowStockThreshold.set(
          Number.isFinite(threshold) && threshold >= 0 ? threshold : 10,
        );

        if (storeSettings?.pos?.scale) {
          this.scaleEnabled.set(storeSettings.pos.scale.enabled ?? false);
          this.defaultWeightUnit.set(
            storeSettings.pos.scale.default_weight_unit || 'kg',
          );
          this.scaleService.setReadingUnit(
            storeSettings.pos.scale.default_weight_unit,
          );
          this.allowManualWeightEntry.set(
            storeSettings.pos.scale.allow_manual_weight_entry ?? true,
          );

          if (storeSettings.pos.scale.device) {
            this.scaleService.configure(storeSettings.pos.scale.device);
          }
        }
      });
  }

  private checkAuthState(): void {
    // Use store selectors instead of direct localStorage access
    this.store
      .select(selectAccessToken)
      .pipe(takeUntilDestroyed())
      .subscribe((token: any) => {
        if (!token) {
          this.toastService.error(
            'No estás autenticado. Por favor, inicia sesión.',
          );
        }
      });

    this.store
      .select(selectUser)
      .pipe(takeUntilDestroyed())
      .subscribe((user: any) => {
        // User data handled by store
      });

    // Keep store check for now since it's critical for POS
    const currentStore = localStorage.getItem('current_store');
    if (currentStore) {
      try {
        JSON.parse(currentStore);
      } catch (e) {
        // Error parsing current store
      }
    }
  }
}
