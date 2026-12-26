import { Component, computed, forwardRef, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { PAYMENT_TERM_LABELS } from '../utils/payment-terms.util';
import { PopHeaderComponent } from './pop-header.component';
import { PopOrderConfigModalComponent } from './pop-order-config-modal.component';

/** Preferencia de este equipo: datos de la compra abiertos o resumidos. */
export const PURCHASE_HEADER_KEY = 'vendix.pop.document.headerOpen';
const CUSTOM_TERMS = 'custom';

/**
 * QUI-1224 — datos de la compra a la vista (proveedor, bodega, fechas, condiciones
 * de pago, envío y notas) en vez de la tarjeta con ventana aparte.
 *
 * Es el MISMO encabezado (`PopHeaderComponent`): carga proveedores y bodegas y
 * escribe en el carrito como siempre. La ventana de configuración sigue aquí
 * porque la usa el envío y la abren los avisos de «falta proveedor o bodega».
 */
@Component({
  selector: 'app-pop-document-header',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    PopOrderConfigModalComponent,
    SelectorComponent,
  ],
  providers: [
    {
      provide: PopHeaderComponent,
      useExisting: forwardRef(() => PopDocumentHeaderComponent),
    },
  ],
  styleUrl: '../../../../../../shared/styles/order-document.scss',
  styles: `
    :host {
      height: auto;
    }
  `,
  template: `
    <header class="doc__title">
      <div class="doc__heading">
        <h1>Orden de compra</h1>
      </div>
    </header>

    <section class="doc__data" aria-label="Datos de la compra">
      <button
        type="button"
        class="doc__toggle"
        aria-controls="pop-document-fields"
        [attr.aria-expanded]="headerOpen()"
        (click)="toggleHeader()"
      >
        <app-icon [name]="headerOpen() ? 'chevron-up' : 'chevron-down'" [size]="15"></app-icon>
        <strong>Datos de la compra</strong>
        @if (!headerOpen()) {
          <span class="doc__resume" data-testid="purchase-resume">{{ headerSummary() }}</span>
        }
      </button>

      @if (headerOpen()) {
        <div class="doc__fields" id="pop-document-fields">
          <div class="field field--customer">
            <label class="field__label" for="pop-document-supplier">Proveedor</label>
            <div class="field__lookup">
              <app-selector
                [id]="'pop-document-supplier'"
                class="field__grow"
                size="sm"
                placeholder="Busca el proveedor"
                searchPlaceholder="Nombre o código"
                [searchable]="true"
                [options]="supplierOptions()"
                [value]="selectedSupplierId()"
                (valueChange)="onSupplierChange($event)"
              ></app-selector>
              <button
                type="button"
                class="icon-btn field__side"
                title="Crear proveedor"
                aria-label="Crear proveedor"
                (click)="openSupplierModal.emit()"
              >
                <app-icon name="plus" [size]="15"></app-icon>
              </button>
            </div>
          </div>
          <div class="field">
            <span class="field__label">Documento</span>
            <span class="field__value" data-testid="purchase-supplier-id">{{
              supplierDocument() || '—'
            }}</span>
          </div>
          <div class="field">
            <label class="field__label" for="pop-document-location">Bodega</label>
            <div class="field__lookup">
              <app-selector
                [id]="'pop-document-location'"
                class="field__grow"
                size="sm"
                placeholder="Dónde entra"
                [options]="locationOptions()"
                [value]="selectedLocationId()"
                (valueChange)="onLocationChange($event)"
              ></app-selector>
              <button
                type="button"
                class="icon-btn field__side"
                title="Crear bodega"
                aria-label="Crear bodega"
                (click)="openWarehouseModal.emit()"
              >
                <app-icon name="plus" [size]="15"></app-icon>
              </button>
            </div>
          </div>
          <div class="field">
            <label class="field__label" for="pop-document-terms">Condiciones de pago</label>
            <app-selector
              [id]="'pop-document-terms'"
              size="sm"
              [options]="paymentTermOptions"
              [value]="paymentTermPreset()"
              (valueChange)="onPaymentTermChange($event)"
            ></app-selector>
            @if (paymentTermPreset() === customTerms) {
              <input
                class="cell-input"
                type="text"
                maxlength="100"
                placeholder="Escribe las condiciones"
                aria-label="Condiciones de pago personalizadas"
                [value]="cartState().paymentTerms ?? ''"
                (change)="onCustomTerms($event)"
              />
            }
          </div>
          <div class="field">
            <label class="field__label" for="pop-document-date">Fecha</label>
            <input
              id="pop-document-date"
              class="cell-input"
              type="date"
              [value]="orderDate()"
              (change)="onOrderDateChange(inputValue($event))"
            />
          </div>
          <div class="field">
            <label class="field__label" for="pop-document-expected">Entrega esperada</label>
            <input
              id="pop-document-expected"
              class="cell-input"
              type="date"
              [min]="minExpectedDate()"
              [value]="expectedDate()"
              (change)="onExpectedDateChange(inputValue($event))"
            />
          </div>
          <div class="field">
            <span class="field__label">Envío y flete</span>
            <app-button variant="outline" size="sm" [fullWidth]="true" (clicked)="openConfigModal()">
              {{ shippingLabel() || 'Configurar' }}
            </app-button>
          </div>
          <div class="field">
            <label class="field__label" for="pop-document-notes">Notas</label>
            <input
              id="pop-document-notes"
              class="cell-input"
              type="text"
              maxlength="1000"
              placeholder="Nota para la compra"
              [value]="cartState().notes ?? ''"
              (change)="onNotes($event)"
            />
          </div>
        </div>
      }
    </section>

    <app-pop-order-config-modal
      [(isOpen)]="configModalOpen"
      [supplierOptions]="supplierOptions()"
      [locationOptions]="locationOptions()"
      [shippingMethodOptions]="shippingMethodOptions()"
      [selectedSupplierId]="selectedSupplierId()"
      [selectedLocationId]="selectedLocationId()"
      [orderDate]="orderDate()"
      [expectedDate]="expectedDate()"
      [shippingMethod]="shippingMethod()"
      [minExpectedDate]="minExpectedDate()"
      [shippingCost]="shippingCost()"
      [shippingCostAllocation]="shippingCostAllocation()"
      (supplierChange)="onSupplierChange($event)"
      (locationChange)="onLocationChange($event)"
      (orderDateChange)="onOrderDateChange($event)"
      (expectedDateChange)="onExpectedDateChange($event)"
      (shippingMethodChange)="onShippingMethodChange($event)"
      (shippingCostChange)="onShippingCostChange($event)"
      (shippingCostAllocationChange)="onShippingCostAllocationChange($event)"
      (openSupplierModal)="openSupplierModal.emit()"
      (openWarehouseModal)="openWarehouseModal.emit()"
      (done)="onConfigModalDone()"
    ></app-pop-order-config-modal>
  `,
})
export class PopDocumentHeaderComponent extends PopHeaderComponent {
  protected readonly customTerms = CUSTOM_TERMS;
  readonly headerOpen = signal(readHeaderOpen());
  readonly cartState = toSignal(this.popCartService.cartState$, {
    initialValue: this.popCartService.currentState,
  });

  readonly paymentTermOptions: SelectorOption[] = [
    { value: '', label: 'Sin definir' },
    ...Object.entries(PAYMENT_TERM_LABELS).map(([value, label]) => ({ value, label })),
  ];
  /** «Personalizado» recién elegido, antes de escribir el texto. */
  private readonly writingTerms = signal(false);

  readonly paymentTermPreset = computed(() => {
    if (this.writingTerms()) return CUSTOM_TERMS;
    const terms = this.cartState().paymentTerms;
    if (!terms) return '';
    const preset = Object.entries(PAYMENT_TERM_LABELS).find(([, label]) => label === terms);
    return preset?.[0] ?? CUSTOM_TERMS;
  });

  readonly supplierDocument = computed(
    () =>
      this.suppliers().find((supplier) => supplier.id === this.selectedSupplierId())?.tax_id ??
      '',
  );

  readonly headerSummary = computed(() =>
    [
      this.getSupplierName() || 'Falta el proveedor',
      this.supplierDocument(),
      this.getLocationName() || 'Falta la bodega',
      this.orderDateLabel(),
      this.cartState().paymentTerms,
      this.cartState().notes ? `Nota: ${this.cartState().notes}` : '',
    ]
      .filter(Boolean)
      .join(' · '),
  );

  toggleHeader(): void {
    const open = !this.headerOpen();
    this.headerOpen.set(open);
    try {
      localStorage.setItem(PURCHASE_HEADER_KEY, open ? '1' : '0');
    } catch {
      // Sin almacenamiento la preferencia dura lo que dure la pantalla.
    }
  }

  onPaymentTermChange(value: string | number | null): void {
    const preset = String(value ?? '');
    this.writingTerms.set(preset === CUSTOM_TERMS);
    if (preset === CUSTOM_TERMS) return;
    this.popCartService.setPaymentTerms(
      PAYMENT_TERM_LABELS[preset as keyof typeof PAYMENT_TERM_LABELS] ?? undefined,
    );
  }

  onCustomTerms(event: Event): void {
    this.writingTerms.set(false);
    this.popCartService.setPaymentTerms(this.inputValue(event).trim() || undefined);
  }

  onNotes(event: Event): void {
    this.popCartService.setNotes(this.inputValue(event));
  }

  protected inputValue(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }
}

function readHeaderOpen(): boolean {
  try {
    const saved = localStorage.getItem(PURCHASE_HEADER_KEY);
    if (saved !== null) return saved === '1';
  } catch {
    // Sin almacenamiento manda el tamaño de la pantalla.
  }
  return typeof window === 'undefined' || window.innerWidth >= 768;
}
