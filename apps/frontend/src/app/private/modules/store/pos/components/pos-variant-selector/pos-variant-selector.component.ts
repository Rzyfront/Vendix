import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  DOCUMENT,
  ElementRef,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { BadgeComponent, IconComponent } from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { Product, PosProductVariant } from '../../services/pos-product.service';
import { PosCartService } from '../../services/pos-cart.service';
import { PriceResolverService } from '../../../../../../shared/services/pricing';
import { PosProductMissingVariantsBannerComponent } from '../pos-product-missing-variants-banner/pos-product-missing-variants-banner.component';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';

/** Stock state of one variant, already resolved for the template. */
type VariantStockState = 'untracked' | 'in-stock' | 'low' | 'sold-out';

interface VariantView {
  variant: PosProductVariant;
  label: string;
  /** Tapping adds it to the cart (sold out only when the store allows overselling). */
  selectable: boolean;
  stockState: VariantStockState;
  /** Sold out but still sellable because the store allows overselling. */
  oversell: boolean;
  finalPrice: number;
  compareAtPrice: number | null;
  onSale: boolean;
  inCartQty: number;
}

/**
 * POS variant selector (QUI-1211 redesign).
 *
 * Tapping a variant adds it to the cart right away, as before. Phones get a
 * list; tablet and desktop (`md:`, 768 px and up, the POS phone breakpoint)
 * get a card grid. Sold-out variants
 * carry the «Agotado» badge and are tappable only when the store allows
 * overselling (`PosCartService.allowNegativeStock`). Closes with the visible
 * close button, the Escape key or a tap on the backdrop. Focus is trapped in
 * the dialog and returns to the element that opened it when it goes away.
 */
@Component({
  selector: 'app-pos-variant-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AppImageDirective,
    BadgeComponent,
    IconComponent,
    CurrencyPipe,
    PosProductMissingVariantsBannerComponent,
  ],
  host: {
    '(document:keydown.escape)': 'onClose()',
    '(document:keydown)': 'onTrapFocus($event)',
  },
  template: `
    <div
      class="fixed inset-0 z-50 flex items-center justify-center p-4"
      data-testid="variant-selector-overlay"
      (click)="onClose()"
    >
      <div class="absolute inset-0 bg-black/50 backdrop-blur-sm"></div>

      <!-- max-h-[85vh]: no height token exists for modals (sibling POS modals use the same vh cap). -->
      <div
        class="relative bg-surface rounded-2xl shadow-lg border border-border w-full max-w-md md:max-w-2xl lg:max-w-3xl max-h-[85vh] flex flex-col overflow-hidden z-10"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pos-variant-selector-title"
        #dialog
        data-testid="variant-selector-dialog"
        (click)="$event.stopPropagation()"
      >
        <!-- Header: the product -->
        <div class="px-4 md:px-5 py-4 border-b border-border flex items-start gap-3">
          <div
            data-testid="variant-selector-product-thumb"
            class="w-12 h-12 shrink-0 rounded-xl overflow-hidden bg-surface-secondary border border-border flex items-center justify-center"
          >
            @if (productImage(); as src) {
              <img [appImage]="src" display="112px" [alt]="product().name" class="w-full h-full object-cover" />
            } @else {
              <app-icon name="layers" [size]="20" class="text-text-secondary"></app-icon>
            }
          </div>

          <div class="flex-1 min-w-0">
            <h3
              id="pos-variant-selector-title"
              class="text-base md:text-lg font-bold text-text-primary leading-snug line-clamp-2 break-words"
              [title]="product().name"
            >
              {{ product().name }}
            </h3>
            <p class="text-xs text-text-secondary mt-0.5" data-testid="variant-selector-summary">
              {{ summary() }}
            </p>
          </div>

          <button
            #closeButton
            type="button"
            (click)="onClose()"
            aria-label="Cerrar selección de variante"
            title="Cerrar (Esc)"
            data-testid="variant-selector-close"
            class="h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-md border border-border bg-surface text-text-primary hover:border-text-secondary hover:bg-text-secondary/10 active:scale-95 motion-reduce:transform-none transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
          >
            <app-icon name="x" [size]="16" class="text-text-primary"></app-icon>
          </button>
        </div>

        <!-- Options -->
        <div class="flex-1 overflow-y-auto p-3 md:p-4">
          @if (variants().length === 0) {
            <app-pos-product-missing-variants-banner
              [productName]="product().name"
              [showEditButton]="true"
              (editClick)="onEditProduct()"
            />
          } @else {
            <p id="pos-variant-selector-hint" class="text-xs font-semibold text-text-secondary mb-2 md:mb-3">
              Toca una variante para agregarla al carrito
            </p>
          }

          <div
            data-testid="variant-selector-options"
            class="flex flex-col gap-2 md:grid md:grid-cols-2 lg:grid-cols-3 md:gap-3"
          >
            @for (view of variantViews(); track view.variant.id) {
              <button
                type="button"
                data-testid="variant-option"
                class="relative w-full flex items-center gap-3 p-3 rounded-2xl border bg-surface text-left transition md:flex-col md:items-stretch md:gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                [class]="optionStateClasses(view)"
                [disabled]="!view.selectable"
                aria-describedby="pos-variant-selector-hint"
                (click)="onSelectVariant(view.variant)"
              >
                <!-- Image (always on phones, on cards only when the product has variant images) -->
                <div
                  data-testid="variant-option-thumb"
                  class="w-14 h-14 shrink-0 rounded-xl overflow-hidden bg-surface-secondary border border-border flex items-center justify-center md:w-full md:h-auto md:aspect-video"
                  [class]="hasVariantImages() ? '' : 'md:hidden'"
                >
                  @if (view.variant.image_url) {
                    <img
                      [appImage]="view.variant.image_url"
                      display="(max-width: 767px) 112px, (max-width: 1023px) 300px, 240px"
                      [alt]="view.label"
                      class="w-full h-full object-cover"
                      [class.grayscale]="view.stockState === 'sold-out'"
                      loading="lazy"
                    />
                  } @else {
                    <app-icon name="package" [size]="20" class="text-text-secondary"></app-icon>
                  }
                </div>

                <!-- Name, SKU and badges (badges live here so they wrap instead of squeezing the name) -->
                <div class="flex-1 min-w-0" data-testid="variant-option-info">
                  <p
                    class="text-sm font-semibold text-text-primary leading-snug line-clamp-2 break-words"
                    [title]="view.label"
                  >
                    {{ view.label }}
                  </p>
                  @if (view.variant.sku) {
                    <p class="text-xs text-text-secondary font-mono mt-0.5 truncate" [title]="view.variant.sku">
                      {{ view.variant.sku }}
                    </p>
                  }
                  <div class="mt-1.5 flex flex-wrap items-center gap-1" data-testid="variant-option-badges">
                    @switch (view.stockState) {
                      @case ('sold-out') {
                        <app-badge variant="error" size="xs" data-testid="variant-option-sold-out">Agotado</app-badge>
                        @if (view.oversell) {
                          <app-badge variant="warning" size="xs">Sobreventa</app-badge>
                        }
                      }
                      @case ('low') {
                        <app-badge variant="warning" size="xs">Últimas {{ view.variant.stock }}</app-badge>
                      }
                      @case ('in-stock') {
                        <app-badge variant="success" size="xs">{{ view.variant.stock }} disp.</app-badge>
                      }
                      @default {
                        <app-badge variant="info" size="xs">Disponible</app-badge>
                      }
                    }
                    @if (view.onSale) {
                      <app-badge variant="success" size="xs">Oferta</app-badge>
                    }
                    @if (view.inCartQty > 0) {
                      <span
                        data-testid="variant-option-in-cart"
                        class="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary-on-tint"
                      >
                        <app-icon name="shopping-cart" [size]="12" class="text-primary"></app-icon>
                        {{ view.inCartQty }} en carrito
                      </span>
                    }
                  </div>
                </div>

                <!-- Price: neutral like the POS product grid; the strikethrough is the sale signal -->
                <div class="flex flex-col items-end shrink-0 md:items-start" data-testid="variant-option-price">
                  <span class="text-base font-bold text-text-primary">
                    {{ view.finalPrice | currency }}
                  </span>
                  @if (view.compareAtPrice; as compareAt) {
                    <span class="text-xs text-text-secondary line-through">
                      {{ compareAt | currency }}
                    </span>
                  }
                </div>
              </button>
            }
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: contents;
      }
    `,
  ],
})
export class PosVariantSelectorComponent {
  private priceResolver = inject(PriceResolverService);
  private cartService = inject(PosCartService);

  readonly product = input.required<Product>();
  readonly variants = input.required<PosProductVariant[]>();
  readonly variantSelected = output<PosProductVariant>();
  readonly closed = output<void>();
  readonly editProductRequested = output<string | number>();

  private readonly closeButton =
    viewChild<ElementRef<HTMLButtonElement>>('closeButton');
  private readonly dialog = viewChild<ElementRef<HTMLElement>>('dialog');
  private readonly document = inject(DOCUMENT);

  constructor() {
    // Remember who opened the dialog (product card, search box) so focus goes
    // back there instead of <body>: on <body>, Enter would open checkout (R7).
    const document = this.document;
    const opener = document.activeElement;
    inject(DestroyRef).onDestroy(() => {
      if (
        opener instanceof HTMLElement &&
        opener !== document.body &&
        opener.isConnected
      ) {
        opener.focus();
      }
    });
    // Keyboard users land on the dialog (Escape / Enter work without hunting).
    afterNextRender(() => this.closeButton()?.nativeElement.focus());
  }

  /**
   * Keeps Tab / Shift+Tab inside the dialog (same approach as `app-modal`).
   * Hand-rolled on purpose: `CdkTrapFocus` (`@angular/cdk/a11y`) pushed the
   * production AOT build over the compiler worker heap limit (OOM in CI).
   */
  onTrapFocus(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const dialog = this.dialog()?.nativeElement;
    if (!dialog) return;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.getClientRects().length > 0);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = this.document.activeElement;
    const inside = active instanceof HTMLElement && dialog.contains(active);
    if (event.shiftKey ? active === first || !inside : active === last || !inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  readonly productImage = computed<string | null>(() => {
    const product = this.product();
    return product.image_url || product.image || null;
  });

  readonly hasVariantImages = computed(() =>
    (this.variants() ?? []).some((variant) => !!variant.image_url),
  );

  /** "3 variantes · Talla, Color" — what the cashier is choosing between. */
  readonly summary = computed(() => {
    const variants = this.variants() ?? [];
    const count = variants.length;
    const countLabel = `${count} ${count === 1 ? 'variante' : 'variantes'}`;
    const attributeNames: string[] = [];
    for (const variant of variants) {
      for (const attribute of variant.attributes ?? []) {
        const name = attribute.attribute_name?.trim();
        if (name && !attributeNames.includes(name)) attributeNames.push(name);
      }
    }
    return attributeNames.length
      ? `${countLabel} · ${attributeNames.join(', ')}`
      : countLabel;
  });

  /** Quantity already in the cart per variant id of this product. */
  private readonly inCartByVariantId = computed(() => {
    const productId = String(this.product().id);
    const map = new Map<number, number>();
    for (const item of this.cartService.cartItems()) {
      if (item.itemType === 'custom') continue;
      if (String(item.product?.id ?? '') !== productId) continue;
      const variantId = Number(item.variant_id ?? 0);
      if (!variantId) continue;
      map.set(variantId, (map.get(variantId) ?? 0) + (Number(item.quantity) || 0));
    }
    return map;
  });

  readonly variantViews = computed<VariantView[]>(() => {
    const inCart = this.inCartByVariantId();
    return (this.variants() ?? []).map((variant) => {
      const stockState = this.getStockState(variant);
      const resolution = this.getVariantPriceResolution(variant);
      return {
        variant,
        label: this.getVariantLabel(variant),
        selectable: this.isVariantAvailable(variant),
        stockState,
        oversell: stockState === 'sold-out' && this.cartService.allowNegativeStock(),
        finalPrice: this.getVariantFinalPrice(variant),
        compareAtPrice: this.getVariantCompareAtPrice(variant),
        onSale: resolution.isOnSale,
        inCartQty: inCart.get(Number(variant.id)) ?? 0,
      };
    });
  });

  optionStateClasses(view: VariantView): string {
    if (!view.selectable) {
      return 'border-border opacity-60 cursor-not-allowed';
    }
    const inCart =
      view.inCartQty > 0 ? 'border-primary ring-1 ring-primary/25' : 'border-border';
    return `${inCart} cursor-pointer hover:border-primary hover:shadow-sm active:scale-95 motion-reduce:transform-none`;
  }

  /** Check if a variant is available considering track_inventory */
  isVariantAvailable(variant: PosProductVariant): boolean {
    if (!this.doesVariantTrackInventory(variant)) return true;
    if (this.cartService.allowNegativeStock()) return true;
    if (typeof variant.is_available === 'boolean') {
      return variant.is_available;
    }
    return variant.stock > 0;
  }

  doesVariantTrackInventory(variant: PosProductVariant): boolean {
    if (typeof variant.effective_track_inventory === 'boolean') {
      return variant.effective_track_inventory;
    }
    return (
      variant.track_inventory_override ?? this.product().track_inventory ?? true
    );
  }

  isVariantLowStock(variant: PosProductVariant): boolean {
    return (
      variant.stock > 0 && variant.stock <= this.getProductLowStockThreshold()
    );
  }

  private getStockState(variant: PosProductVariant): VariantStockState {
    if (!this.doesVariantTrackInventory(variant)) return 'untracked';
    // Without overselling, "sold out" is exactly "not tappable" (backend
    // is_available wins); with overselling it is "no stock left".
    const outOfStock = Number(variant.stock ?? 0) <= 0;
    const soldOut = this.cartService.allowNegativeStock()
      ? outOfStock
      : typeof variant.is_available === 'boolean'
        ? !variant.is_available
        : outOfStock;
    if (soldOut) return 'sold-out';
    return this.isVariantLowStock(variant) ? 'low' : 'in-stock';
  }

  private getProductLowStockThreshold(): number {
    const threshold = Number(this.product().minStock);
    return Number.isFinite(threshold) && threshold >= 0 ? threshold : 10;
  }

  /** Get price resolution for a variant using PriceResolverService */
  getVariantPriceResolution(variant: PosProductVariant) {
    const productLike = this.toProductLike(this.product());
    const variantLike = this.toVariantLike(variant);
    return this.priceResolver.resolve(productLike, variantLike);
  }

  getVariantFinalPrice(variant: PosProductVariant): number {
    return Number(variant.final_price ?? this.getVariantPriceResolution(variant).unitPrice);
  }

  getVariantCompareAtPrice(variant: PosProductVariant): number | null {
    const resolution = this.getVariantPriceResolution(variant);
    if (!resolution.isOnSale) return null;
    // A server final price includes tax; never strike a locally resolved net
    // price beside it. Older responses without final_price stay net-to-net.
    const before = variant.final_price != null
      ? Number(variant.regular_final_price)
      : Number(resolution.compareAtPrice);
    return Number.isFinite(before) && before > this.getVariantFinalPrice(variant)
      ? before
      : null;
  }

  getVariantLabel(variant: PosProductVariant): string {
    if (variant.attributes && variant.attributes.length > 0) {
      return variant.attributes.map((a) => a.attribute_value).join(' / ');
    }
    return variant.sku || `Variante #${variant.id}`;
  }

  onSelectVariant(variant: PosProductVariant): void {
    if (!this.isVariantAvailable(variant)) return;
    this.variantSelected.emit(variant);
  }

  onClose(): void {
    this.closed.emit();
  }

  onEditProduct(): void {
    this.editProductRequested.emit(this.product().id);
    this.onClose();
  }

  /** Convert Product to ProductLike */
  private toProductLike(product: Product): any {
    return {
      id: product.id,
      base_price: product.price,
      is_on_sale: product.is_on_sale ?? false,
      sale_price: product.sale_price ?? null,
      track_inventory: product.track_inventory ?? true,
    };
  }

  /** Convert PosProductVariant to VariantLike */
  private toVariantLike(variant: PosProductVariant): any {
    return {
      id: variant.id,
      price_override: variant.price_override ?? null,
      is_on_sale: variant.is_on_sale ?? false,
      sale_price: variant.sale_price ?? null,
      track_inventory_override: variant.track_inventory_override ?? null,
    };
  }
}
