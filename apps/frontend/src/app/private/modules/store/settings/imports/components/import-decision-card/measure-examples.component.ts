import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** One product of the card «¿Se vende por peso?»: what the file says and how it is loaded, as the server converts it. */
export interface ImportMeasureExample {
  name: string;
  quantity: number;
  unit: string;
  stock_quantity: number;
  stock_unit: string;
  price: number | null;
  price_unit: string;
  cost: number | null;
  stock_cost: number | null;
  stock_value: number | null;
  /** The cost kept is the one of the file, to the last cent. */
  exact: boolean;
}

const figure = (value: number): string => value.toLocaleString('es-CO', { maximumFractionDigits: 6 });

/** How the products sold by weight or measure end up, before the person confirms it. */
@Component({
  selector: 'app-import-measure-examples',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <ul class="flex flex-col gap-2" [attr.aria-label]="copy.caption">
      @for (item of items(); track $index) {
        <li class="rounded-xl border border-border text-xs text-text-primary" data-testid="measure-example">
          <p class="break-words px-3 pt-2 font-semibold">{{ item.name }}</p>
          <dl class="pb-1">
            @for (row of item.rows; track row.key) {
              <div class="flex items-baseline justify-between gap-3 px-3 py-1" [attr.data-row]="row.key">
                <dt class="min-w-0 text-text-secondary">{{ row.label }}</dt>
                <dd class="text-right tabular-nums">{{ row.value }}</dd>
              </div>
            }
          </dl>
          @if (!item.exact) {
            <p class="px-3 pb-2 text-warning" data-testid="measure-inexact">{{ copy.inexact }}</p>
          }
        </li>
      }
    </ul>
  `,
})
export class ImportMeasureExamplesComponent {
  private readonly currency = inject(CurrencyFormatService);

  readonly examples = input.required<readonly ImportMeasureExample[]>();
  readonly copy = IMPORT_REVIEW_COPY.measure;

  readonly items = computed(() =>
    this.examples().map((example) => ({
      name: example.name,
      exact: example.exact,
      rows: [
        {
          key: 'quantity',
          label: this.copy.quantity,
          value: `${figure(example.quantity)} ${example.unit} = ${figure(example.stock_quantity)} ${example.stock_unit}`,
        },
        ...this.money('price', this.copy.price, example.price, example.price_unit),
        ...this.money('cost', this.copy.cost, example.cost, example.price_unit),
        ...this.money('stock_cost', this.copy.stockCost, example.stock_cost, example.stock_unit),
        ...this.money('value', this.copy.value, example.stock_value),
      ],
    })),
  );

  private money(key: string, label: string, amount: number | null, unit?: string): { key: string; label: string; value: string }[] {
    if (amount === null) return [];
    // The cents of a gram count even where the currency is shown without them.
    const text = Number.isInteger(amount) ? this.currency.format(amount) : this.currency.format(amount, 2);
    return [{ key, label, value: unit ? `${text} / ${unit}` : text }];
  }
}
