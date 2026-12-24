import { Component, computed, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CurrencyPipe } from '../../pipes/currency';
import { ButtonComponent } from '../button/button.component';
import {
  InputButtonOption,
  InputButtonsComponent,
} from '../input-buttons/input-buttons.component';
import { ModalComponent } from '../modal/modal.component';
import { ToggleComponent } from '../toggle/toggle.component';

export interface PendingTaxLine {
  line_id: number;
  name: string;
  /** Valor neto de la línea (cantidad × costo, ya con descuento). */
  net_total: number;
}

/** `details` del error `PO_TAX_UNCONFIRMED_001`. */
export interface PendingPurchaseTax {
  purchase_order_id: number;
  order_number: string | null;
  total_amount: number;
  lines: PendingTaxLine[];
}

export interface LineTaxAnswer {
  line_id: number;
  /** Porcentaje; `0` = la persona dijo que no lleva IVA. */
  tax_rate: number;
  /** El costo guardado ya traía el IVA: se extrae y el total no cambia. */
  prices_include_tax?: true;
}

/** Pregunta el IVA de las líneas que nadie ha confirmado en una orden. */
@Component({
  selector: 'app-purchase-tax-confirm-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    CurrencyPipe,
    InputButtonsComponent,
    ModalComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="¿Esta compra lleva IVA?"
      [subtitle]="pending().order_number ?? ''"
      size="md"
      (cancel)="dismissed.emit()"
    >
      <div class="flex flex-col gap-4">
        @if (pending().lines.length > 1) {
          <app-input-buttons
            label="Toda la compra"
            customContainerClass="h-11"
            [options]="options"
            [ngModel]="commonRate()"
            (ngModelChange)="chooseAll($event)"
          />
        }
        <ul class="flex flex-col divide-y divide-[var(--color-border)]">
          @for (line of pending().lines; track line.line_id) {
            <li
              class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <div class="min-w-0 sm:flex-1">
                <p class="break-words text-sm font-medium text-[var(--color-text-primary)]">
                  {{ line.name }}
                </p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  {{ includesTax(line.line_id) ? 'Costo con IVA' : 'Costo sin IVA' }}: {{ line.net_total | currency }}
                </p>
              </div>
              <app-input-buttons
                class="w-full sm:w-64"
                customContainerClass="h-11"
                [options]="options"
                [ngModel]="rates()[line.line_id] ?? ''"
                (ngModelChange)="choose(line.line_id, $event)"
              />
            </li>
          }
        </ul>
        @if (anyTaxed()) {
          <div class="flex min-h-11 items-center justify-between gap-4">
            <span class="text-sm text-[var(--color-text-primary)]">
              El costo ya incluye IVA
            </span>
            <app-toggle
              ariaLabel="El costo ya incluye IVA"
              [checked]="taxIncluded()"
              (toggled)="taxIncluded.set($event)"
            />
          </div>
        }
        <div
          class="flex items-center justify-between text-sm font-semibold text-[var(--color-text-primary)]"
        >
          <span>Total con IVA</span>
          <span data-testid="tax-confirm-total">{{ total() | currency }}</span>
        </div>
      </div>

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="close()">Cancelar</app-button>
        <app-button variant="primary" [disabled]="!complete()" (clicked)="save()">
          Guardar y aprobar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class PurchaseTaxConfirmModalComponent {
  readonly pending = input.required<PendingPurchaseTax>();
  readonly isOpen = model(true);

  readonly saved = output<LineTaxAnswer[]>();
  /** Cerrada sin responder: no es «no lleva IVA». */
  readonly dismissed = output<void>();

  readonly options: InputButtonOption[] = [
    { value: '0', label: 'No lleva' },
    { value: '5', label: '5 %' },
    { value: '19', label: '19 %' },
  ];

  readonly rates = signal<Record<number, string>>({});

  /** El costo guardado ya traía el IVA (p. ej. copiado de la factura). */
  readonly taxIncluded = signal(false);

  readonly anyTaxed = computed(() =>
    this.pending().lines.some((l) => Number(this.rates()[l.line_id] ?? 0) > 0),
  );

  readonly complete = computed(() =>
    this.pending().lines.every((l) => !!this.rates()[l.line_id]),
  );

  /** La tasa que comparten todas las líneas, o vacío si difieren. */
  readonly commonRate = computed(() => {
    const [first, ...rest] = this.pending().lines.map(
      (l) => this.rates()[l.line_id] ?? '',
    );
    return first && rest.every((r) => r === first) ? first : '';
  });

  /** El IVA se suma al costo guardado, salvo que ya lo incluya; igual que en el servidor. */
  readonly total = computed(() =>
    this.pending().lines.reduce((sum, l) => {
      if (this.includesTax(l.line_id)) return sum;
      const rate = Number(this.rates()[l.line_id] ?? 0);
      return sum + Math.round(Number(l.net_total) * rate) / 100;
    }, Number(this.pending().total_amount)),
  );

  includesTax(lineId: number): boolean {
    return this.taxIncluded() && Number(this.rates()[lineId] ?? 0) > 0;
  }

  choose(lineId: number, rate: string): void {
    this.rates.update((r) => ({ ...r, [lineId]: rate }));
  }

  chooseAll(rate: string): void {
    this.rates.set(
      Object.fromEntries(this.pending().lines.map((l) => [l.line_id, rate])),
    );
  }

  save(): void {
    if (!this.complete()) return;
    this.saved.emit(
      this.pending().lines.map((l) => ({
        line_id: l.line_id,
        tax_rate: Number(this.rates()[l.line_id]),
        ...(this.includesTax(l.line_id) && { prices_include_tax: true as const }),
      })),
    );
  }

  close(): void {
    this.dismissed.emit();
  }
}
