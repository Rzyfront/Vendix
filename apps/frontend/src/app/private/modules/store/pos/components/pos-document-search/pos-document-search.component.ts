import {
  Component,
  ElementRef,
  computed,
  effect,
  forwardRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
} from '../../../../../../shared/components';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import type {
  PosProductVariant,
  Product,
} from '../../services/pos-product.service';
import { PosBarcodeService } from '../../services/pos-barcode.service';
import { posProductNeedsSchedule } from '../../utils/pos-service-schedule.util';
import { PosOptionSelectorComponent } from '../pos-option-selector/pos-option-selector.component';
import { POS_PRODUCT_PICKER_MODALS } from '../pos-product-picker-modals.template';
import { PosProductSelectionComponent } from '../pos-product-selection.component';
import { PosSerialSelectionModalComponent } from '../pos-serial-selection-modal/pos-serial-selection-modal.component';
import { PosStockSourcingModalComponent } from '../pos-stock-sourcing-modal.component';
import { PosVariantSelectorComponent } from '../pos-variant-selector/pos-variant-selector.component';

/** Preferencia de este equipo: mostrar u ocultar las fotos en la ventana. */
export const DOCUMENT_SEARCH_IMAGES_KEY = 'vendix.pos.documentSearch.showImages';
/** Coincidencias que se ofrecen bajo la barra mientras se escribe. */
const SUGGESTION_LIMIT = 7;
/** Cada cuánto se revisa si el cajero terminó la ventana del producto anterior. */
const PICKER_POLL_MS = 50;

/** Un código: sin espacios y con algún número. Los nombres se buscan como siempre. */
const CODE_PATTERN = /^(?=.*\d)\S{4,}$/;

interface PickedProduct {
  product: Product;
  quantity: number;
}

/**
 * QUI-1224 — buscador del POS en tabla: una barra (código, nombre o lector) y la
 * ventana para elegir varios productos con su cantidad.
 *
 * Es el MISMO motor del catálogo gráfico (`PosProductSelectionComponent`): solo
 * cambia la plantilla. Precios, variantes, adiciones, balanza, seriales, stock y
 * avisos salen de ahí.
 */
@Component({
  selector: 'app-pos-document-search',
  standalone: true,
  imports: [
    AppImageDirective,
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    InputsearchComponent,
    ModalComponent,
    OptionsDropdownComponent,
    PosOptionSelectorComponent,
    PosSerialSelectionModalComponent,
    PosStockSourcingModalComponent,
    PosVariantSelectorComponent,
    QuantityControlComponent,
  ],
  providers: [
    {
      provide: PosProductSelectionComponent,
      useExisting: forwardRef(() => PosDocumentSearchComponent),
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
          ariaLabel="Agregar producto a la orden"
          [debounceTime]="250"
          [ngModel]="searchQuery()"
          (ngModelChange)="onInlineText($event)"
          (searchChange)="onSearch($event)"
          (enter)="onSearchEnter()"
          (escape)="suggestionsOpen.set(false)"
          (keydown.arrowdown)="focusSuggestion($event, 0)"
        />
        <app-button
          variant="outline"
          size="sm"
          customClasses="doc-search__btn"
          ariaLabel="Buscar productos (F2)"
          (clicked)="openPicker()"
        >
          <app-icon slot="icon" name="list" [size]="15"></app-icon>
          Buscar productos
          <kbd class="doc-search__kbd">F2</kbd>
        </app-button>
        @if (canCreateCustomItems()) {
          <app-button
            variant="ghost"
            size="sm"
            ariaLabel="Agregar ítem libre"
            (clicked)="openCustomItemModal.emit()"
          >
            <app-icon slot="icon" name="plus" [size]="15"></app-icon>
            <span class="doc-search__long">Ítem libre</span>
          </app-button>
        }
        @if (queueEnabled() && queueCount() > 0) {
          <app-button
            variant="ghost"
            size="sm"
            [ariaLabel]="'Cola de clientes, ' + queueCount() + ' en espera'"
            (clicked)="openQueueModal.emit()"
          >
            <app-icon slot="icon" name="users" [size]="15"></app-icon>
            {{ queueCount() }}
          </app-button>
        }
      </div>

      @if (showSuggestions()) {
        <div
          class="doc-search__suggestions"
          data-testid="document-suggestions"
          (mousedown)="$event.preventDefault()"
        >
          @if (loadError(); as err) {
            <p class="doc-search__hint" role="alert">
              {{ err.message }}
              <button type="button" class="doc-search__link" (click)="retryLoad()">
                Reintentar
              </button>
            </p>
          } @else if (loading() || searching()) {
            <p class="doc-search__hint" role="status">Buscando…</p>
          } @else if (registerRequired() || suggestions().length === 0) {
            <p class="doc-search__hint" role="status">
              {{ getEmptyStateDescription() }}
            </p>
          } @else {
            @for (product of suggestions(); track product.id; let i = $index) {
              <button
                #suggestion
                type="button"
                class="doc-search__suggestion"
                [disabled]="isProductCardUnavailable(product)"
                [attr.aria-label]="productCardLabel(product)"
                (click)="onSuggestionPicked(product)"
                (keydown.arrowdown)="focusSuggestion($event, i + 1)"
                (keydown.arrowup)="focusSuggestion($event, i - 1)"
                (keydown.escape)="closeSuggestions()"
              >
                <span class="doc-search__code">{{ product.sku || '—' }}</span>
                <span class="doc-search__name">{{ product.name }}</span>
                <span class="doc-search__stock">{{ stockText(product) }}</span>
                <span class="doc-search__price">{{ product.variants_price?.from ? 'Desde ' : '' }}{{ priceOf(product) | currency }}</span>
              </button>
            }
          }
        </div>
      }
    </div>

    @if (orderPromoNotice(); as notice) {
      <app-badge variant="success" size="sm" badgeStyle="outline" class="doc-search__promo">
        {{ notice }}
      </app-badge>
    }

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
            [ngModel]="searchQuery()"
            (ngModelChange)="searchQuery.set($event)"
            (searchChange)="onSearch($event)"
            (enter)="onPickerEnter()"
          />
          <app-options-dropdown
            [filters]="filterConfigs"
            [filterValues]="filterValues()"
            [isLoading]="loading()"
            title="Filtros"
            triggerLabel="Filtros"
            (filterChange)="onOptionsFilterChange($event)"
            (clearAllFilters)="onClearFilters()"
          ></app-options-dropdown>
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

        @if (loadError(); as err) {
          <p class="picker__notice" role="alert">
            {{ err.message }}
            <button type="button" class="doc-search__link" (click)="retryLoad()">
              Reintentar
            </button>
          </p>
        }

        @if (loading() && filteredProducts().length === 0) {
          <p class="picker__notice" role="status">Cargando productos…</p>
        } @else if (registerRequired() || filteredProducts().length === 0) {
          @if (!loadError()) {
            <div class="picker__notice" role="status">
              <strong>{{ getEmptyStateTitle() }}</strong>
              <span>{{ getEmptyStateDescription() }}</span>
              @if (showEmptyAction()) {
                <button type="button" class="doc-search__link" (click)="onEmptyAction()">
                  {{ emptyActionLabel() }}
                </button>
              }
            </div>
          }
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
              <span role="columnheader" class="num">Precio</span>
              <span role="columnheader" class="center">Cantidad</span>
            </div>
            @for (product of filteredProducts(); track trackByProductId($index, product)) {
              @let quantity = pickedQuantity(product);
              <div
                class="picker__row"
                role="row"
                [class.is-picked]="quantity > 0"
                [class.is-unavailable]="isProductCardUnavailable(product)"
              >
                @if (showImages()) {
                  <span class="picker__photo" role="cell">
                    @if (product.image_url || product.image) {
                      <img
                        [appImage]="product.image_url || product.image"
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
                  @if (product.has_variants) {
                    <small>Se elige la variante al agregar</small>
                  } @else if (needsSchedule(product)) {
                    <small>Se agenda al agregar</small>
                  }
                </span>
                <span class="picker__stock" role="cell">{{ stockText(product) }}</span>
                <span class="picker__price num" role="cell">{{ product.variants_price?.from ? 'Desde ' : '' }}{{
                  priceOf(product) | currency
                }}</span>
                <span class="picker__qty" role="cell">
                  @if (quantity === 0) {
                    <button
                      type="button"
                      class="picker__add"
                      [disabled]="isProductCardUnavailable(product)"
                      [attr.aria-label]="'Elegir ' + product.name"
                      (click)="setPicked(product, 1)"
                    >
                      <app-icon name="plus" [size]="14"></app-icon>
                      Elegir
                    </button>
                  } @else {
                    @if (isSingleUnitPick(product)) {
                      <span class="picker__one">1</span>
                    } @else {
                      <app-quantity-control
                        [value]="quantity"
                        [min]="1"
                        [max]="maxPickQuantity(product)"
                        [editable]="true"
                        size="sm"
                        (valueChange)="setPicked(product, $event)"
                      ></app-quantity-control>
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
            <span>{{ counterText() }}</span>
            @if (hasMoreResults() || appendFailed()) {
              <button
                type="button"
                class="doc-search__link"
                [disabled]="loadingMore()"
                (click)="loadMore()"
              >
                {{ loadMoreText() }}
              </button>
            }
          </div>
        }
      </div>

      <div slot="footer" class="picker__footer">
        <span class="picker__summary" aria-live="polite">{{ pickedSummary() }}</span>
        <app-button variant="outline" size="sm" (clicked)="closePicker()">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          size="sm"
          [disabled]="pickedCount() === 0"
          (clicked)="confirmPicked()"
        >
          Agregar a la orden
        </app-button>
      </div>
    </app-modal>

    <div class="sr-only" role="status" aria-live="polite">{{ liveMessage() }}</div>

${POS_PRODUCT_PICKER_MODALS}
  `,
})
export class PosDocumentSearchComponent extends PosProductSelectionComponent {
  /**
   * La agenda de un servicio la abre la pantalla del POS, no este componente:
   * mientras esté abierta, el siguiente producto elegido espera su turno.
   */
  readonly isReservationOpen = input<() => boolean>(() => false);

  /**
   * Código leído con el lector apagado en Configuración: llega como texto con
   * Enter antes de que cargue la búsqueda. La pantalla lo resuelve igual que
   * una lectura y avisa con `codeSettled`.
   */
  readonly codeEntered = output<string>();

  readonly pickerOpen = signal(false);
  readonly suggestionsOpen = signal(false);
  readonly showImages = signal(readShowImages());
  /** Se están agregando los productos elegidos en la ventana. */
  readonly addingPicked = signal(false);

  private readonly picked = signal<ReadonlyMap<string, PickedProduct>>(new Map());
  private readonly pickerInput = viewChild<InputsearchComponent>('pickerInput');
  private readonly documentHost = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly barcodeService = inject(PosBarcodeService);
  /** Altas con variante que siguen en curso (consultan adiciones o balanza). */
  private pendingVariantAdds = 0;
  /** Un Enter de la ventana sigue confirmando el producto: otro no suma dos. */
  private confirmingPick = false;
  private destroyed = false;

  readonly suggestions = computed<Product[]>(() =>
    this.filteredProducts().slice(0, SUGGESTION_LIMIT),
  );

  readonly showSuggestions = computed(() => {
    const query = this.searchQuery().trim();
    return (
      this.suggestionsOpen() &&
      !this.pickerOpen() &&
      query.length > 0 &&
      query !== this.consumedQuery()
    );
  });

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

    // Un producto ya entró con este texto: queda seleccionado para que el
    // siguiente código o nombre lo reemplace sin borrar a mano.
    effect(() => {
      const consumed = this.consumedQuery();
      untracked(() => {
        if (!consumed || this.pickerOpen()) return;
        this.suggestionsOpen.set(false);
        const field = this.inlineField();
        if (field && document.activeElement === field && field.value.trim() === consumed) {
          field.select();
        }
      });
    });
  }

  // ── Barra ────────────────────────────────────────────────────────────────

  onInlineText(text: string): void {
    this.searchQuery.set(text);
    this.suggestionsOpen.set(text.trim().length > 0);
  }

  override onSearchEnter(): void {
    const code = this.searchQuery().trim();
    if (
      this.barcodeService.enabled() ||
      code === this.lastLoadedQuery ||
      this.consumedQuery.blocks(code) ||
      !CODE_PATTERN.test(code)
    ) {
      super.onSearchEnter();
      return;
    }
    // Otro Enter con este código no agrega de nuevo; la siguiente lectura lo reemplaza.
    this.consumedQuery.beginAdd(code);
    this.inlineField()?.select();
    this.onSearch(code);
    this.codeEntered.emit(code);
  }

  /** ¿La barra sigue mostrando ese código? (`false`: ya se está leyendo otro). */
  holdsCode(code: string): boolean {
    return this.inlineField()?.value.trim() === code;
  }

  codeSettled(): void {
    this.consumedQuery.endAdd();
  }

  onSuggestionPicked(product: Product): void {
    this.closeSuggestions();
    void this.onAddToCart(product);
  }

  closeSuggestions(): void {
    this.suggestionsOpen.set(false);
    this.focusSearch();
  }

  /** Flechas: del buscador a la lista y de vuelta. */
  focusSuggestion(event: Event, index: number): void {
    if (!this.showSuggestions()) return;
    event.preventDefault();
    if (index < 0) {
      this.focusSearch();
      return;
    }
    const buttons = this.documentHost.nativeElement.querySelectorAll<HTMLButtonElement>(
      '.doc-search__suggestion:not(:disabled)',
    );
    buttons[Math.min(index, buttons.length - 1)]?.focus();
  }

  onSearchFocusOut(event: FocusEvent): void {
    const box = event.currentTarget as HTMLElement;
    const next = event.relatedTarget as Node | null;
    if (!next || !box.contains(next)) this.suggestionsOpen.set(false);
  }

  stockText(product: Product): string {
    if (product.has_variants) return 'Según variante';
    if (this.isProductCardUnavailable(product)) return 'Agotado';
    return this.availableStockLabel(product, this.stockUnitCode(product));
  }

  /** El mismo precio que muestra la tarjeta del catálogo gráfico. */
  priceOf(product: Product): number {
    return product.variants_price || this.hasGenuinePromotion(product)
      ? this.promotionalPrice(product)
      : Number(product.final_price ?? product.price ?? 0);
  }

  // ── Ventana de selección múltiple ────────────────────────────────────────

  openPicker(): void {
    if (this.pickerOpen() || this.addingPicked()) return;
    this.suggestionsOpen.set(false);
    // El texto que ya agregó un producto no sirve para buscar el siguiente.
    if (this.searchQuery().trim() === this.consumedQuery()) this.onClearSearch();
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
    this.onClearSearch();
  }

  toggleImages(): void {
    const next = !this.showImages();
    this.showImages.set(next);
    try {
      localStorage.setItem(DOCUMENT_SEARCH_IMAGES_KEY, next ? '1' : '0');
    } catch {
      // Sin almacenamiento la preferencia dura lo que dure la pantalla.
    }
  }

  needsSchedule(product: Product): boolean {
    return posProductNeedsSchedule(product);
  }

  /**
   * De a uno: un servicio agendado es una reserva y lo que se pesa o se mide
   * pide su cantidad exacta al entrar.
   */
  isSingleUnitPick(product: Product): boolean {
    return (
      posProductNeedsSchedule(product) ||
      product.pricing_type === 'weight' ||
      this.stockUnitCode(product) !== null
    );
  }

  maxPickQuantity(product: Product): number | null {
    if (
      this.allowNegativeStock() ||
      product.has_variants ||
      product.effective_track_inventory === false ||
      product.track_inventory === false
    ) {
      return null;
    }
    const stock = Math.floor(Number(product.stock ?? 0));
    return stock > 0 ? stock : null;
  }

  pickedQuantity(product: Product): number {
    return this.picked().get(String(product.id))?.quantity ?? 0;
  }

  setPicked(product: Product, quantity: number): void {
    const next = new Map(this.picked());
    if (quantity > 0) {
      next.set(String(product.id), {
        product,
        quantity: this.isSingleUnitPick(product) ? 1 : quantity,
      });
    } else {
      next.delete(String(product.id));
    }
    this.picked.set(next);
  }

  /** Enter en la ventana: elige el del código o nombre escrito, o el primero; si ya está, suma uno. */
  async onPickerEnter(): Promise<void> {
    const query = this.searchQuery().trim();
    if (!query) {
      if (this.pickedCount() > 0) this.confirmPicked();
      return;
    }
    if (query !== this.lastLoadedQuery) {
      this.onSearch(query);
      return;
    }
    if (this.loading() || this.searching() || this.confirmingPick) return;
    let first: Product | undefined | null = this.loadedMatch(query);
    if (first === null) {
      this.confirmingPick = true;
      first = (await this.confirmMatch(query)) as Product | undefined;
      this.confirmingPick = false;
      if (!this.pickerOpen()) return;
    }
    if (!first || this.isProductCardUnavailable(first)) return;
    const max = this.maxPickQuantity(first);
    const wanted = this.pickedQuantity(first) + 1;
    this.setPicked(first, max === null ? wanted : Math.min(wanted, max));
    this.pickerInput()?.setValue('');
    this.onClearSearch();
  }

  confirmPicked(): void {
    const lines = [...this.picked().values()];
    if (lines.length === 0) return;
    this.closePicker();
    void this.addPicked(lines);
  }

  /**
   * Uno por uno y por el camino de siempre (`onAddToCart`). Primero los que
   * entran solos; después los que abren su propia ventana (variante, agenda,
   * adiciones, peso), cada uno cuando se cierra la del anterior.
   */
  private async addPicked(lines: PickedProduct[]): Promise<void> {
    if (this.blockedWithoutRegister()) return;
    const asks = ({ product }: PickedProduct) =>
      product.has_variants || this.isSingleUnitPick(product);
    this.addingPicked.set(true);
    try {
      for (const line of [
        ...lines.filter((candidate) => !asks(candidate)),
        ...lines.filter(asks),
      ]) {
        if (this.destroyed) return;
        await this.onAddToCart(line.product, line.quantity);
        await this.untilSettled();
      }
    } finally {
      if (!this.destroyed) this.addingPicked.set(false);
    }
  }

  override async onVariantSelected(
    variant: PosProductVariant,
    scannedProduct?: Product,
  ): Promise<void> {
    this.pendingVariantAdds++;
    try {
      await super.onVariantSelected(variant, scannedProduct);
    } finally {
      this.pendingVariantAdds--;
    }
  }

  private async untilSettled(): Promise<void> {
    while (!this.destroyed && this.isAskingCashier()) {
      await new Promise((resolve) => setTimeout(resolve, PICKER_POLL_MS));
    }
  }

  private isAskingCashier(): boolean {
    return (
      this.pendingVariantAdds > 0 ||
      this.addingToCart.size > 0 ||
      this.showVariantSelector() ||
      this.optionSelector() !== null ||
      this.showSourcingModal() ||
      this.serialModalOpen() ||
      this.isReservationOpen()()
    );
  }

  private inlineField(): HTMLInputElement | null {
    return this.documentHost.nativeElement.querySelector<HTMLInputElement>(
      '.doc-search__input input',
    );
  }
}

function readShowImages(): boolean {
  try {
    return localStorage.getItem(DOCUMENT_SEARCH_IMAGES_KEY) === '1';
  } catch {
    return false;
  }
}
