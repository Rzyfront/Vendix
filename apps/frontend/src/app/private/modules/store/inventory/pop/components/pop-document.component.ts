import { DecimalPipe } from '@angular/common';
import { Component, ElementRef, forwardRef, inject, output, signal } from '@angular/core';
import { FormsModule, NgModel } from '@angular/forms';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';
import { VexFabClearDirective } from '../../../../../../shared/components/vex-floating-avatar/vex-fab-clear.directive';
import { CurrencyInputDirective } from '../../../../../../shared/directives/currency-input.directive';
import { listenLineCellKeys } from '../../../../../../shared/utils/line-cell-keys.util';
import { restoreNgModel } from '../../../../../../shared/utils/restore-ng-model.util';
import type { PopCartItem } from '../services/pop-cart.service';
import { LineTaxesEditorComponent } from './line-taxes-editor/line-taxes-editor.component';
import {
  POP_CART_ACTIONS,
  POP_CART_HEADER_NOTICES,
  POP_CART_LINE_COSTS,
  POP_CART_LINE_DISCOUNT,
  POP_CART_LINE_QUANTITY,
  POP_CART_LINE_STOCK,
  POP_CART_TOTALS,
} from './pop-cart-parts.template';
import { PopCartComponent } from './pop-cart.component';

/**
 * QUI-1224 — los ítems de la compra en tabla, con los totales y botones de
 * siempre. Es la MISMA orden (`PopCartComponent`): costos, descuentos, impuestos
 * por línea y avisos salen de ahí; aquí solo cambia la plantilla.
 */
@Component({
  selector: 'app-pop-document',
  standalone: true,
  imports: [
    ButtonComponent,
    CurrencyInputDirective,
    DecimalPipe,
    FormsModule,
    IconComponent,
    InputComponent,
    LineTaxesEditorComponent,
    QuantityControlComponent,
    ToggleComponent,
    TooltipComponent,
    VexFabClearDirective,
  ],
  providers: [
    { provide: PopCartComponent, useExisting: forwardRef(() => PopDocumentComponent) },
  ],
  styleUrls: [
    '../../../../../../shared/styles/order-document.scss',
    './pop-document.component.scss',
  ],
  template: `
    <article class="doc" aria-label="Ítems de la compra">
      <div class="doc__lines">
        <div class="lines" role="table" aria-label="Productos de la compra">
          <div class="lines__head" role="row">
            <span role="columnheader">#</span>
            <span role="columnheader">Código</span>
            <span role="columnheader">Producto</span>
            <span role="columnheader">Cantidad y unidad</span>
            <span role="columnheader" class="num">Costo unitario</span>
            <span role="columnheader">Descuento</span>
            <span role="columnheader" class="num">Impuesto</span>
            <span role="columnheader" class="num">Subtotal</span>
            <span role="columnheader"><span class="sr-only">Quitar</span></span>
          </div>
          @if (isEmpty()) {
            <p class="lines__empty" role="status">
              La compra no tiene productos. Escanea, escribe un código o abre la
              búsqueda con <kbd>F2</kbd>.
            </p>
          }
          @for (item of cartState()?.items; track item.id; let i = $index) {
            <div
              class="line"
              role="row"
              [attr.data-line-id]="item.id"
              [class.is-active]="activeLineId() === item.id"
              (click)="activeLineId.set(item.id)"
              (focusin)="activeLineId.set(item.id)"
            >
              <span class="line__index" role="cell">{{ i + 1 }}</span>
              <span class="line__code" role="cell" [title]="lineCode(item)">{{
                lineCode(item) || '—'
              }}</span>
              <div class="line__product" role="cell">
                <span class="line__name">
                  <strong>{{ item.product.name }}</strong>
                  @if (item.variant) {
                    <span>{{ item.variant.name || item.variant.sku }}</span>
                  }
                </span>
${POP_CART_LINE_STOCK}
${POP_CART_LINE_COSTS}
                <button type="button" class="line__link" (click)="openConfigModal(item)">
                  {{ getConfigDisplayText(item) }}
                </button>
              </div>
              <div class="line__qty" role="cell" (focusout)="showRealQuantity($event, item)">
${POP_CART_LINE_QUANTITY}
              </div>
              <div class="line__price num" role="cell">
                <input
                  appCurrencyInput
                  #costField="ngModel"
                  class="cell-input num"
                  [selectOnFocus]="true"
                  [ngModel]="item.unit_cost"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="onCostTyped($event)"
                  (blur)="commitCost(item, costField)"
                  [attr.aria-label]="'Costo unitario de ' + item.product.name"
                  [attr.aria-describedby]="item.unit_cost > 0 ? null : 'sin-costo-' + item.id"
                />
                @if (!(item.unit_cost > 0)) {
                  <small class="line__pending" [id]="'sin-costo-' + item.id">Sin costo</small>
                }
              </div>
              <div class="line__discount" role="cell">
${POP_CART_LINE_DISCOUNT}
              </div>
              <div class="line__tax num" role="cell">
                @if (hasVat()) {
                  <button
                    type="button"
                    class="line__taxes"
                    [class.is-warning]="!!item.tax_needs_review"
                    [attr.aria-expanded]="openTaxesId() === item.id"
                    [attr.aria-label]="'Impuestos de ' + item.product.name"
                    (click)="toggleTaxes(item)"
                  >
                    {{
                      item.tax_needs_review
                        ? 'Confirmar'
                        : formatCurrency(itemDerived(item).tax_amount)
                    }}
                    <app-icon
                      [name]="openTaxesId() === item.id ? 'chevron-up' : 'chevron-down'"
                      [size]="12"
                    ></app-icon>
                  </button>
                } @else {
                  —
                }
              </div>
              <strong class="line__total num" role="cell">{{ formatCurrency(item.total) }}</strong>
              <span class="line__remove" role="cell">
                <button
                  type="button"
                  class="icon-btn"
                  title="Quitar (Supr)"
                  [attr.aria-label]="'Quitar ' + item.product.name + ' de la compra'"
                  (click)="$event.stopPropagation(); removeFromCart(item.id)"
                >
                  <app-icon name="trash-2" [size]="15"></app-icon>
                </button>
              </span>
              @if (hasVat() && openTaxesId() === item.id) {
                <div class="line__tax-editor" role="cell">
                  <app-line-taxes-editor
                    [taxes]="taxEditorRows(item)"
                    [unitPrice]="item.unit_cost"
                    [quantity]="item.quantity"
                    [discountAmount]="itemOwnDiscount(item)"
                    [pricesIncludeTax]="itemEffectiveInclude(item)"
                    [needsReview]="!!item.tax_needs_review"
                    (taxesChange)="onItemTaxesChange(item, $event)"
                    (pricesIncludeTaxChange)="onItemIncludeToggle(item, $event)"
                  ></app-line-taxes-editor>
                </div>
              }
            </div>
          }
        </div>
      </div>

      <footer class="doc__footer">
        <div class="doc__benefits">
          <div class="doc__notices">
${POP_CART_HEADER_NOTICES}
          </div>
          @if (!isEmpty()) {
            <button type="button" class="line__link" (click)="clearCart()">Vaciar la compra</button>
          }
          <p class="doc__keys" aria-label="Atajos de teclado">
            <span><kbd>F2</kbd> Buscar</span>
            <span><kbd>↑</kbd><kbd>↓</kbd> Línea</span>
            <span><kbd>F8</kbd> Cantidad</span>
            <span><kbd>Supr</kbd> Quitar</span>
            <span><kbd>F9</kbd> Crear + Recibir</span>
          </p>
        </div>
        <div class="doc__totals-box" appVexFabClear>
${POP_CART_TOTALS}
        </div>
        <div class="doc__actions" appVexFabClear>
${POP_CART_ACTIONS}
        </div>
      </footer>
    </article>
  `,
})
export class PopDocumentComponent extends PopCartComponent {
  private readonly documentHost = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly activeLineId = signal<string | null>(null);
  readonly openTaxesId = signal<string | null>(null);
  /** Código leído con el cursor dentro de una celda de la tabla. */
  readonly codeScanned = output<string>();
  private typedCost: number | null = null;

  constructor() {
    super();
    this.destroyRef.onDestroy(
      listenLineCellKeys(this.documentHost.nativeElement, {
        getDraft: () => this.typedCost,
        setDraft: (draft) => (this.typedCost = draft),
        onScan: (code) => this.codeScanned.emit(code),
        onArrow: (step) => this.moveActiveLine(step),
      }),
    );
  }

  lineCode(item: PopCartItem): string {
    // El listado trae `sku`; una compra guardada o escaneada, `code`.
    const product: PopCartItem['product'] & { sku?: string | null } = item.product;
    return item.variant?.sku || product.sku || product.code || '';
  }

  toggleTaxes(item: PopCartItem): void {
    this.openTaxesId.update((open) => (open === item.id ? null : item.id));
  }

  onCostTyped(value: number | null): void {
    this.typedCost = value;
  }

  /** Al salir de la celda: cada tecla recalculaba la orden entera. */
  commitCost(item: PopCartItem, field: NgModel): void {
    const cost = this.typedCost;
    this.typedCost = null;
    if (cost === null || cost === item.unit_cost) {
      restoreNgModel(field, item.unit_cost);
      return;
    }
    this.updateCost(item.id, cost);
  }

  /** El peso se guarda con cada tecla: el «0» de «0,5» o de un código no borra la línea. */
  override updateQuantity(itemId: string, quantity: number): void {
    if (quantity > 0) super.updateQuantity(itemId, quantity);
  }

  /** Un peso vacío o en cero no se guardó: vuelve el que tiene la línea. */
  showRealQuantity(event: Event, item: PopCartItem): void {
    const field = event.target as HTMLInputElement;
    if (field.type !== 'number' || Number(field.value) > 0) return;
    field.value = String(item.quantity);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // En tableta el toque puede no quitar el cursor de la celda: lo escrito se
  // guarda antes de que la pantalla lea la compra.
  override onSaveDraft(): void {
    this.commitTyped();
    super.onSaveDraft();
  }

  override onSubmitOrder(): void {
    this.commitTyped();
    super.onSubmitOrder();
  }

  override onCreateAndReceive(): void {
    this.commitTyped();
    super.onCreateAndReceive();
  }

  private commitTyped(): void {
    const active = document.activeElement as HTMLElement | null;
    if (active?.matches('input, textarea, select')) active.blur();
  }

  /** Atajos de la compra; la pantalla ya comprobó que no hay ventanas abiertas. */
  handleShortcut(event: KeyboardEvent): boolean {
    if (event.key === 'F8') {
      this.focusQuantity();
      return true;
    }
    if (event.key === 'F9') {
      this.commitTyped();
      if (
        !this.isEmpty() &&
        !this.loading() &&
        !this.readOnly() &&
        !this.submitBlock() &&
        !this.receiveBlock()
      ) {
        this.onCreateAndReceive();
      }
      return true;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, select, [contenteditable="true"]')) return false;
    if (event.key === 'ArrowDown') return this.moveActiveLine(1);
    if (event.key === 'ArrowUp') return this.moveActiveLine(-1);
    const active = this.activeLineId();
    if (event.key === 'Delete' && active) {
      // Sostenida no sigue borrando: una pulsación, una línea.
      if (event.repeat) return true;
      const items = this.cartState()?.items ?? [];
      const index = items.findIndex((item) => item.id === active);
      this.activeLineId.set((items[index + 1] ?? items[index - 1])?.id ?? null);
      this.removeFromCart(active);
      return true;
    }
    return false;
  }

  private focusQuantity(): void {
    const items = this.cartState()?.items ?? [];
    const line = items.find((item) => item.id === this.activeLineId()) ?? items[0];
    if (!line) return;
    this.activeLineId.set(line.id);
    const field = this.lineElement(line.id)?.querySelector<HTMLInputElement>('.line__qty input');
    field?.focus();
    field?.select();
  }

  private moveActiveLine(step: 1 | -1): boolean {
    const items = this.cartState()?.items ?? [];
    if (items.length === 0) return false;
    const current = items.findIndex((item) => item.id === this.activeLineId());
    const next =
      current < 0
        ? step > 0
          ? 0
          : items.length - 1
        : Math.min(items.length - 1, Math.max(0, current + step));
    this.activeLineId.set(items[next].id);
    this.lineElement(items[next].id)?.scrollIntoView?.({ block: 'nearest' });
    return true;
  }

  private lineElement(lineId: string): HTMLElement | null {
    const lines = this.documentHost.nativeElement.querySelectorAll<HTMLElement>('.line');
    return Array.from(lines).find((line) => line.dataset['lineId'] === lineId) ?? null;
  }
}
