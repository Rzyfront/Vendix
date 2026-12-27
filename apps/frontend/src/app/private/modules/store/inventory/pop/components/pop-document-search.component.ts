import {
  Component,
  ElementRef,
  computed,
  forwardRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../../shared/components/inputsearch/inputsearch.component';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { PopBulkDataModalComponent } from './pop-bulk-data-modal.component';
import type { PopCartItem, PopProductVariant } from '../interfaces/pop-cart.interface';
import { variantPurchaseUnitCost } from '../utils/config-result-cart-fields.util';
import {
  PopProductConfigModalComponent,
  PopProductConfigResult,
} from './pop-product-config-modal.component';
import { PopProductSelectionComponent } from './pop-product-selection.component';

/** Preferencia de este equipo: mostrar u ocultar las fotos en la ventana. */
export const PURCHASE_SEARCH_IMAGES_KEY = 'vendix.pop.documentSearch.showImages';
const SUGGESTION_LIMIT = 7;
const PICKER_POLL_MS = 50;

type PopSearchVariant = Partial<Omit<PopProductVariant, 'sku'>> & {
  sku?: string | null;
  barcode?: string | null;
};

/** Lo que el listado de productos trae y este buscador usa. */
export interface PopSearchProduct {
  id: number;
  name: string;
  sku?: string | null;
  barcode?: string | null;
  image_url?: string | null;
  cost_price?: number | string | null;
  price?: number | string | null;
  stock_quantity?: number | string | null;
  track_inventory?: boolean;
  pricing_type?: string | null;
  requires_batch_tracking?: boolean;
  stock_uom_id?: number | null;
  purchase_uom_id?: number | null;
  is_ingredient?: boolean;
  is_sellable?: boolean;
  has_variants?: boolean;
  product_variants?: PopSearchVariant[] | null;
}

interface PickedProduct {
  product: PopSearchProduct;
  quantity: number;
  /** La variante dueña del código leído: su ventana abre con ella elegida. */
  variant?: PopProductVariant | null;
}

/**
 * El producto entra sin preguntas: la ventana «Configurar producto» no tendría
 * nada que decidir (sin variantes, lote, peso, unidades de medida ni insumo).
 */
export function canAddWithoutConfig(product: PopSearchProduct): boolean {
  return (
    !product.has_variants &&
    !product.product_variants?.length &&
    !product.requires_batch_tracking &&
    (product.pricing_type ?? 'unit') === 'unit' &&
    product.stock_uom_id == null &&
    product.purchase_uom_id == null &&
    !(product.is_ingredient === true && product.is_sellable !== true)
  );
}

/** Coincidencia exacta de código o código de barras, propia o de una variante. */
export function matchesCode(product: PopSearchProduct, code: string): boolean {
  return [product, ...(product.product_variants ?? [])].some((candidate) =>
    ownsCode(candidate, code),
  );
}

/** La variante dueña del código; `null` si el código es del producto. */
export function variantOfCode(product: PopSearchProduct, code: string): PopProductVariant | null {
  if (ownsCode(product, code)) return null;
  const variant = product.product_variants?.find((candidate) => ownsCode(candidate, code));
  return variant?.id != null ? (variant as PopProductVariant) : null;
}

function ownsCode(
  candidate: { sku?: string | null; barcode?: string | null },
  code: string,
): boolean {
  const wanted = code.trim().toLowerCase();
  return (
    !!wanted &&
    [candidate.sku, candidate.barcode].some((value) => value?.trim().toLowerCase() === wanted)
  );
}

/**
 * QUI-1224 — buscador de la compra en tabla: una barra (código, nombre o
 * lector) y la ventana para elegir varios productos con su cantidad.
 *
 * Es el MISMO motor del catálogo gráfico (`PopProductSelectionComponent`): la
 * línea la arma `onProductConfigConfirmed`, igual que al confirmar la ventana
 * «Configurar producto» sin cambiar nada.
 */
@Component({
  selector: 'app-pop-document-search',
  standalone: true,
  imports: [
    AppImageDirective,
    ButtonComponent,
    CurrencyPipe,
    FormsModule,
    IconComponent,
    InputsearchComponent,
    ModalComponent,
    OptionsDropdownComponent,
    PopBulkDataModalComponent,
    PopProductConfigModalComponent,
    QuantityControlComponent,
  ],
  providers: [
    {
      provide: PopProductSelectionComponent,
      useExisting: forwardRef(() => PopDocumentSearchComponent),
    },
  ],
  styleUrl: '../../../../../../shared/styles/order-document-search.scss',
  template: `
    <div class="doc-search" (focusout)="onSearchFocusOut($event)">
      <div class="doc-search__bar">
        <app-inputsearch
          class="doc-search__input"
          size="sm"
          placeholder="Escribe o escanea: código, nombre o código de barras"
          ariaLabel="Agregar producto a la compra"
          [debounceTime]="250"
          [ngModel]="term()"
          (ngModelChange)="onInlineText($event)"
          (searchChange)="onTermSearch()"
          (enter)="onSearchEnter()"
          (escape)="suggestionsOpen.set(false)"
          (keydown.arrowdown)="focusSuggestion($event, 0)"
        />
        <app-button
          variant="outline"
          size="sm"
          ariaLabel="Buscar productos (F2)"
          (clicked)="openPicker()"
        >
          <app-icon slot="icon" name="list" [size]="15"></app-icon>
          Buscar productos
          <kbd class="doc-search__kbd">F2</kbd>
        </app-button>
        <app-options-dropdown
          [actions]="dropdownActions()"
          triggerIcon="package-plus"
          triggerLabel="Opciones"
          title="Opciones"
          (actionClick)="onDropdownAction($event)"
        ></app-options-dropdown>
      </div>

      @if (showSuggestions()) {
        <div
          class="doc-search__suggestions"
          data-testid="purchase-suggestions"
          (mousedown)="$event.preventDefault()"
        >
          @if (searching()) {
            <p class="doc-search__hint" role="status">Buscando…</p>
          } @else if (suggestions().length === 0) {
            <p class="doc-search__hint" role="status">
              No encontramos productos con «{{ term().trim() }}».
            </p>
          } @else {
            @for (product of suggestions(); track product.id; let i = $index) {
              <button
                type="button"
                class="doc-search__suggestion"
                [attr.aria-label]="'Agregar ' + product.name"
                (click)="onSuggestionPicked(product)"
                (keydown.arrowdown)="focusSuggestion($event, i + 1)"
                (keydown.arrowup)="focusSuggestion($event, i - 1)"
                (keydown.escape)="closeSuggestions()"
              >
                <span class="doc-search__code">{{ product.sku || '—' }}</span>
                <span class="doc-search__name">{{ product.name }}</span>
                <span class="doc-search__stock">{{ stockText(product) }}</span>
                <span class="doc-search__price">
                  @if (costOf(product); as cost) {
                    {{ cost | currency }}
                  } @else {
                    Sin costo
                  }
                </span>
              </button>
            }
          }
        </div>
      }
    </div>

    <app-modal
      [isOpen]="pickerOpen()"
      (isOpenChange)="onPickerOpenChange($event)"
      title="Agregar productos"
      subtitle="Marca la cantidad de cada uno y agrégalos todos a la vez."
      size="xl"
      [fullScreenOnMobile]="true"
    >
      <div class="picker">
        <div class="picker__tools">
          <app-inputsearch
            #pickerInput
            class="picker__input"
            size="sm"
            placeholder="Nombre, código o código de barras"
            ariaLabel="Buscar productos"
            [debounceTime]="250"
            [ngModel]="term()"
            (ngModelChange)="term.set($event)"
            (searchChange)="onTermSearch()"
            (enter)="onPickerEnter()"
          />
          <button
            type="button"
            class="picker__images"
            [attr.aria-pressed]="showImages()"
            (click)="toggleImages()"
          >
            <app-icon [name]="showImages() ? 'image-off' : 'image'" [size]="15"></app-icon>
            {{ showImages() ? 'Ocultar fotos' : 'Mostrar fotos' }}
          </button>
        </div>

        @if (loading()) {
          <p class="picker__notice" role="status">Cargando productos…</p>
        } @else if (products().length === 0) {
          <div class="picker__notice" role="status">
            <strong>No se encontraron productos</strong>
            <span>Intenta buscar con otros términos.</span>
          </div>
        } @else {
          <div
            class="picker__table"
            role="table"
            aria-label="Productos"
            [class.picker__table--images]="showImages()"
            [class.is-busy]="searching()"
          >
            <div class="picker__head" role="row">
              @if (showImages()) {
                <span role="columnheader">Foto</span>
              }
              <span role="columnheader">Código</span>
              <span role="columnheader">Producto</span>
              <span role="columnheader">Existencias</span>
              <span role="columnheader" class="num">Costo</span>
              <span role="columnheader" class="center">Cantidad</span>
            </div>
            @for (product of products(); track product.id) {
              @let quantity = pickedQuantity(product);
              <div class="picker__row" role="row" [class.is-picked]="quantity > 0">
                @if (showImages()) {
                  <span class="picker__photo" role="cell">
                    @if (product.image_url) {
                      <img
                        [appImage]="product.image_url"
                        display="36px"
                        [alt]="product.name"
                        loading="lazy"
                        (error)="onImageError($event)"
                      />
                    } @else {
                      <app-icon name="image" [size]="16"></app-icon>
                    }
                  </span>
                }
                <span class="picker__code" role="cell">{{ product.sku || '—' }}</span>
                <span class="picker__name" role="cell">
                  <span>{{ product.name }}</span>
                  @if (!addsDirectly(product)) {
                    <small>Se configura al agregar</small>
                  }
                </span>
                <span class="picker__stock" role="cell">{{ stockText(product) }}</span>
                <span class="picker__price num" role="cell">
                  @if (costOf(product); as cost) {
                    {{ cost | currency }}
                  } @else {
                    Sin costo
                  }
                </span>
                <span class="picker__qty" role="cell">
                  @if (quantity === 0) {
                    <button
                      type="button"
                      class="picker__add"
                      [attr.aria-label]="'Elegir ' + product.name"
                      (click)="setPicked(product, 1)"
                    >
                      <app-icon name="plus" [size]="14"></app-icon>
                      Elegir
                    </button>
                  } @else {
                    @if (addsDirectly(product)) {
                      <app-quantity-control
                        [value]="quantity"
                        [min]="1"
                        [editable]="true"
                        size="sm"
                        (valueChange)="setPicked(product, $event)"
                      ></app-quantity-control>
                    } @else {
                      <span class="picker__one">1</span>
                    }
                    <button
                      type="button"
                      class="picker__clear"
                      [attr.aria-label]="'Quitar ' + product.name + ' de la selección'"
                      (click)="setPicked(product, 0)"
                    >
                      <app-icon name="x" [size]="14"></app-icon>
                    </button>
                  }
                </span>
              </div>
            }
          </div>
          <div class="picker__more">
            <span>{{ products().length }} de {{ totalProductsLabel() }} productos</span>
            @if (totalProducts() > products().length) {
              <span>Escribe el nombre o el código para encontrar los demás.</span>
            }
          </div>
        }
      </div>

      <div slot="footer" class="picker__footer">
        <span class="picker__summary" aria-live="polite">{{ pickedSummary() }}</span>
        <app-button variant="outline" size="sm" (clicked)="closePicker()">Cancelar</app-button>
        <app-button
          variant="primary"
          size="sm"
          [disabled]="pickedCount() === 0"
          (clicked)="confirmPicked()"
        >
          Agregar a la compra
        </app-button>
      </div>
    </app-modal>

    <app-pop-bulk-data-modal
      [isOpen]="bulkModalOpen()"
      (close)="bulkModalOpen.set(false)"
      (dataLoaded)="onBulkDataLoaded($event)"
    ></app-pop-bulk-data-modal>

    <app-pop-product-config-modal
      [isOpen]="configModalOpen()"
      [product]="configModalProduct()"
      [initialVariant]="configModalVariant()"
      (confirmed)="onProductConfigConfirmed($event)"
      (closed)="configModalOpen.set(false)"
    ></app-pop-product-config-modal>
  `,
})
export class PopDocumentSearchComponent extends PopProductSelectionComponent {
  readonly term = signal('');
  readonly pickerOpen = signal(false);
  readonly suggestionsOpen = signal(false);
  readonly showImages = signal(readShowImages());
  readonly configModalVariant = signal<PopProductVariant | null>(null);
  /** Texto al que corresponden los productos que ya llegaron. */
  private readonly loadedTerm = signal<string | null>(this.loading() ? null : '');
  private readonly searchFailed = signal(false);

  private readonly picked = signal<ReadonlyMap<number, PickedProduct>>(new Map());
  private readonly pickerInput = viewChild<InputsearchComponent>('pickerInput');
  private readonly documentHost = inject<ElementRef<HTMLElement>>(ElementRef);
  /** Códigos leídos que esperan sus resultados: dos lecturas seguidas entran las dos. */
  private readonly scanQueue: string[] = [];
  /** Altas en fila: una ventana «Configurar producto» a la vez. */
  private addChain: Promise<void> = Promise.resolve();
  private destroyed = false;

  readonly products = computed<PopSearchProduct[]>(() => this.filteredProducts());
  readonly suggestions = computed(() => this.products().slice(0, SUGGESTION_LIMIT));
  readonly searching = computed(
    () => !this.searchFailed() && this.loadedTerm() !== this.term().trim(),
  );
  readonly showSuggestions = computed(
    () => this.suggestionsOpen() && !this.pickerOpen() && this.term().trim().length > 0,
  );
  readonly pickedCount = computed(() => this.picked().size);
  readonly pickedSummary = computed(() => {
    const lines = [...this.picked().values()];
    if (lines.length === 0) return 'Ningún producto elegido';
    const units = lines.reduce((sum, line) => sum + line.quantity, 0);
    return `${lines.length} ${lines.length === 1 ? 'producto' : 'productos'} · ${units} en total`;
  });

  constructor() {
    super();
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  protected override onProductsSettled(loaded: boolean): void {
    // La primera carga la lanza el constructor de la base, antes de estos campos.
    if (!this.loadedTerm) return;
    this.searchFailed.set(!loaded);
    if (loaded) {
      this.loadedTerm.set(this.searchQuery);
      this.processScans();
      return;
    }
    // Sin resultados no se agrega nada: el texto vuelve para reintentar con Enter.
    const pending = this.scanQueue.splice(0);
    if (pending.length > 0 && !this.term().trim()) this.term.set(pending.shift() ?? '');
    if (pending.length > 0) {
      this.toastService.warning(`No se agregaron: ${pending.join(', ')}. Vuelve a leerlos.`);
    }
  }

  // ── Barra ────────────────────────────────────────────────────────────────

  onInlineText(text: string): void {
    this.term.set(text);
    this.suggestionsOpen.set(text.trim().length > 0);
  }

  /** Con lecturas en espera manda la fila; lo escrito se busca al terminarla. */
  onTermSearch(): void {
    if (this.scanQueue.length === 0) this.searchNow(this.term().trim());
  }

  onSearchEnter(): void {
    const code = this.term().trim();
    if (!code) return;
    this.term.set('');
    this.suggestionsOpen.set(false);
    this.readCode(code);
  }

  /** También llega aquí un código leído con el cursor en una celda de la tabla. */
  readCode(code: string): void {
    this.scanQueue.push(code);
    if (this.scanQueue.length === 1) this.processScans(true);
  }

  onSuggestionPicked(product: PopSearchProduct): void {
    this.resetTerm();
    this.focusSearch();
    this.enqueue([{ product, quantity: 1 }]);
  }

  closeSuggestions(): void {
    this.suggestionsOpen.set(false);
    this.focusSearch();
  }

  focusSuggestion(event: Event, index: number): void {
    if (!this.showSuggestions()) return;
    event.preventDefault();
    this.focusSuggestionAt(index);
  }

  private focusSuggestionAt(index: number): void {
    if (index < 0) {
      this.focusSearch();
      return;
    }
    const buttons = this.documentHost.nativeElement.querySelectorAll<HTMLButtonElement>(
      '.doc-search__suggestion',
    );
    buttons[Math.min(index, buttons.length - 1)]?.focus();
  }

  onSearchFocusOut(event: FocusEvent): void {
    const box = event.currentTarget as HTMLElement;
    const next = event.relatedTarget as Node | null;
    if (!next || !box.contains(next)) this.suggestionsOpen.set(false);
  }

  focusSearch(): void {
    this.documentHost.nativeElement
      .querySelector<HTMLInputElement>('.doc-search__input input')
      ?.focus();
  }

  stockText(product: PopSearchProduct): string {
    if (product.track_inventory === false) return 'Sin control de stock';
    return `${Number(product.stock_quantity ?? 0).toLocaleString('es-CO')} en stock`;
  }

  /** Costo de catálogo; 0 = no tiene. El precio de venta nunca se ofrece como costo. */
  costOf(product: PopSearchProduct): number {
    return Number(product.cost_price || 0);
  }

  addsDirectly(product: PopSearchProduct): boolean {
    return canAddWithoutConfig(product);
  }

  // ── Ventana de selección múltiple ────────────────────────────────────────

  openPicker(): void {
    if (this.pickerOpen() || this.configModalOpen()) return;
    this.suggestionsOpen.set(false);
    this.picked.set(new Map());
    this.pickerOpen.set(true);
    setTimeout(() => this.pickerInput()?.focusInput(), 0);
  }

  closePicker(): void {
    this.onPickerOpenChange(false);
  }

  onPickerOpenChange(open: boolean): void {
    this.pickerOpen.set(open);
    if (open) return;
    this.picked.set(new Map());
    this.resetTerm();
  }

  toggleImages(): void {
    const next = !this.showImages();
    this.showImages.set(next);
    try {
      localStorage.setItem(PURCHASE_SEARCH_IMAGES_KEY, next ? '1' : '0');
    } catch {
      // Sin almacenamiento la preferencia dura lo que dure la pantalla.
    }
  }

  pickedQuantity(product: PopSearchProduct): number {
    return this.picked().get(product.id)?.quantity ?? 0;
  }

  setPicked(product: PopSearchProduct, quantity: number): void {
    const next = new Map(this.picked());
    if (quantity > 0) {
      next.set(product.id, {
        product,
        quantity: canAddWithoutConfig(product) ? quantity : 1,
      });
    } else {
      next.delete(product.id);
    }
    this.picked.set(next);
  }

  /** Enter en la ventana: elige el primer resultado; si ya está, suma uno. */
  onPickerEnter(): void {
    const text = this.term().trim();
    if (!text) {
      this.confirmPicked();
      return;
    }
    if (this.loadedTerm() !== text) {
      this.searchNow(text);
      return;
    }
    const found = this.products().find((item) => matchesCode(item, text)) ?? this.products()[0];
    if (!found) return;
    this.setPicked(found, this.pickedQuantity(found) + 1);
    this.pickerInput()?.setValue('');
    this.resetTerm();
  }

  confirmPicked(): void {
    const lines = [...this.picked().values()];
    if (lines.length === 0) return;
    this.closePicker();
    // Primero los que entran solos; después los que abren su ventana.
    this.enqueue([
      ...lines.filter(({ product }) => canAddWithoutConfig(product)),
      ...lines.filter(({ product }) => !canAddWithoutConfig(product)),
    ]);
  }

  // ── Alta ─────────────────────────────────────────────────────────────────

  private enqueue(lines: PickedProduct[]): void {
    this.addChain = this.addChain.then(async () => {
      for (const { product, quantity, variant } of lines) {
        await this.untilConfigured();
        if (this.destroyed) return;
        this.addProduct(product, quantity, variant);
      }
    });
  }

  /** Sin costo de catálogo la línea entra en 0 y marcada, no con el precio de venta. */
  override onAddToCart(product: PopSearchProduct): void {
    super.onAddToCart(product);
    this.configModalProduct.update((prepared) => ({ ...prepared, cost: this.costOf(product) }));
  }

  /**
   * Aquí nadie confirma el costo: repetir un producto suma cantidad y conserva
   * el costo de su línea. Solo lo cambia uno escrito en «Configurar producto»
   * (distinto al de catálogo) o en otra unidad de compra.
   */
  protected override lineUnitCost(
    proposed: number,
    result: PopProductConfigResult,
    variant?: PopProductVariant | null,
  ): number {
    const product = this.configModalProduct();
    const line = this.lineOf(product.id, variant?.id);
    if (!line) return proposed;
    const lineUom = line.purchase_uom_id ?? null;
    if ((result.purchase_uom_id ?? lineUom) !== lineUom) return proposed;
    const catalogCost = variantPurchaseUnitCost(
      { cost_price: variant?.cost_price || product.cost_price },
      { ...result, unit_cost: 0 },
    );
    return proposed === catalogCost ? line.unit_cost : proposed;
  }

  private addProduct(
    product: PopSearchProduct,
    quantity: number,
    variant: PopProductVariant | null = null,
  ): void {
    this.configModalVariant.set(variant);
    // Prepara el producto y abre su ventana, como el catálogo gráfico.
    this.onAddToCart(product);
    if (!canAddWithoutConfig(product)) return;
    // Sin nada que decidir se confirma en el acto con lo que la ventana propone.
    this.onProductConfigConfirmed({
      quantity,
      unit_cost: this.costOf(product),
      pricing_type: 'unit',
      lot_info: undefined,
      purchase_uom_id: null,
      stock_uom_id: null,
    });
    if (this.lineOf(product.id)?.unit_cost === 0) {
      this.toastService.warning(`${product.name} no tiene costo: escríbelo en la línea.`);
    }
  }

  private lineOf(productId: number, variantId: number | null = null): PopCartItem | undefined {
    return this.cartService.currentState.items.find(
      (item) =>
        !item.is_prebulk &&
        item.product.id === productId &&
        (item.variant?.id ?? null) === variantId,
    );
  }

  private async untilConfigured(): Promise<void> {
    while (!this.destroyed && this.configModalOpen()) {
      await new Promise((resolve) => setTimeout(resolve, PICKER_POLL_MS));
    }
  }

  /** Atiende la primera lectura en espera si sus resultados ya llegaron. */
  private processScans(request = false): void {
    const code = this.scanQueue[0];
    if (code === undefined) return;
    if (this.loadedTerm() !== code) {
      if (request) this.searchNow(code);
      return;
    }
    this.scanQueue.shift();
    this.resolveScan(code);
    if (this.scanQueue.length > 0) {
      this.processScans(true);
      return;
    }
    // Lo escrito mientras se atendía la fila; vacío = catálogo inicial.
    this.searchNow(this.term().trim());
  }

  private resolveScan(code: string): void {
    const products = this.products();
    const exact = products.find((product) => matchesCode(product, code));
    const found = exact ?? (products.length === 1 ? products[0] : undefined);
    if (found) {
      this.enqueue([{ product: found, quantity: 1, variant: variantOfCode(found, code) }]);
      return;
    }
    if (products.length === 0) {
      this.toastService.warning(`No encontramos productos con «${code}».`);
      return;
    }
    // Un nombre con varias coincidencias: decide la persona, no el primero.
    if (!this.term().trim() && this.scanQueue.length === 0) {
      this.term.set(code);
      this.suggestionsOpen.set(true);
      setTimeout(() => this.focusSuggestionAt(0), 0);
    } else {
      this.toastService.warning(`«${code}» coincide con varios productos: búscalo y elígelo.`);
    }
  }

  private resetTerm(): void {
    this.term.set('');
    this.suggestionsOpen.set(false);
    if (this.scanQueue.length === 0) this.searchNow('');
  }

  /** Reemplaza cualquier búsqueda en curso (la base descarta la respuesta vieja). */
  private searchNow(text: string): void {
    if (this.loadedTerm() === text && this.searchQuery === text) return;
    this.searchQuery = text;
    this.filterProducts();
  }
}

function readShowImages(): boolean {
  try {
    return localStorage.getItem(PURCHASE_SEARCH_IMAGES_KEY) === '1';
  } catch {
    return false;
  }
}
