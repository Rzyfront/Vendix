import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  DateRangePickerComponent,
  IconComponent,
  InputButtonsComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
  type InputButtonOption,
  type SelectorOption,
} from '../../../../../shared/components/index';
import type { DateRange } from '../../../../../shared/components/date-range-picker/date-range-picker.component';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import type {
  BulkCustomerFilters,
  BulkFilterMatch,
} from './bulk-edit-customers.interface';
import {
  EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
  activeCustomerFilters,
  clearedCustomerFilters,
  customerFilterMatch,
  customerFilterOptions,
  customerFilterValues,
  visibleCustomerFilterDefs,
  withCustomerFilterValues,
  type ActiveCustomerFilter,
  type BulkCustomerFilterCatalogs,
  type BulkCustomerFilterDef,
  type BulkFilterValue,
} from './bulk-customer-filters.util';

interface FilterRow {
  def: BulkCustomerFilterDef;
  options: SelectorOption[];
  values: BulkFilterValue[];
  match: BulkFilterMatch | null;
}

type SpentKey = 'spent_min' | 'spent_max';

/**
 * QUI-1411 — filtros de la edición masiva de clientes y las etiquetas de lo que
 * está activo. Los de siempre quedan a la vista en computador; en celular todos
 * van detrás del botón. Solo presenta: el dueño de los filtros es quien lo usa.
 */
@Component({
  selector: 'app-bulk-customer-filters',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ButtonComponent,
    DateRangePickerComponent,
    IconComponent,
    InputButtonsComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
  ],
  host: { class: 'block' },
  template: `
    <div class="flex flex-col gap-2">
      <app-button
        variant="outline"
        size="sm"
        data-testid="bulk-customer-filters-toggle"
        [fullWidth]="true"
        [ariaPressed]="open()"
        (clicked)="toggle()"
      >
        <app-icon slot="icon" name="sliders-horizontal" [size]="14" />
        {{ open() ? 'Ocultar filtros' : 'Más filtros' }}
        @if (active().length) {
          ({{ active().length }})
        }
      </app-button>

      <div
        class="grid-cols-1 gap-2 sm:grid-cols-2"
        [class.grid]="open()"
        [class.hidden]="!open()"
        [class.md:grid]="!open()"
        data-testid="bulk-customer-filters-panel"
      >
        @for (row of rows(); track row.def.key) {
          @switch (row.def.kind) {
            @case ('list') {
              <div class="flex min-w-0 flex-col gap-1">
                <app-multi-selector
                  size="sm"
                  [label]="row.def.label"
                  [placeholder]="placeholderOf(row.def)"
                  [options]="row.options"
                  [ngModel]="row.values"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="onValues(row.def, $event)"
                />
                @if (row.match) {
                  <app-input-buttons
                    [options]="matchOptions"
                    [ngModel]="row.match"
                    [ngModelOptions]="{ standalone: true }"
                    (ngModelChange)="onMatch(row.def, $event)"
                  />
                }
              </div>
            }
            @case ('yes-no') {
              <app-selector
                size="sm"
                [label]="row.def.label"
                [options]="row.options"
                [value]="row.values[0] ?? ''"
                (valueChange)="onSingle(row.def, $event)"
              />
            }
            @case ('dates') {
              <app-date-range-picker
                class="block"
                [label]="row.def.label"
                [block]="true"
                [withTime]="true"
                [initialFrom]="rangeOf(row.def).from"
                [initialTo]="rangeOf(row.def).to"
                (dateRangeChange)="onRange(row.def, $event)"
              />
            }
            @case ('amount') {
              <div class="grid grid-cols-2 gap-2">
                <app-input
                  size="sm"
                  label="Ha comprado desde"
                  placeholder="Mínimo"
                  [currency]="true"
                  [ngModel]="filters().spent_min"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="onSpentTyped('spent_min', $event)"
                  (inputBlur)="commitSpent()"
                />
                <app-input
                  size="sm"
                  label="Hasta"
                  placeholder="Máximo"
                  [currency]="true"
                  [ngModel]="filters().spent_max"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="onSpentTyped('spent_max', $event)"
                  (inputBlur)="commitSpent()"
                />
              </div>
            }
          }
        }
      </div>

      @if (active().length) {
        <div
          class="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Filtros activos"
        >
          @for (filter of active(); track filter.id) {
            <button
              type="button"
              class="inline-flex min-h-8 max-w-full items-center gap-1 rounded-full border border-primary-200 bg-primary-50 px-2.5 py-1 text-xs font-medium text-primary-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              data-testid="bulk-customer-active-filter"
              [attr.aria-label]="'Quitar filtro ' + filter.label"
              (click)="remove(filter)"
            >
              <span class="truncate">{{ filter.label }}</span>
              <app-icon name="x" [size]="12" class="shrink-0" />
            </button>
          }
          @if (active().length > 1) {
            <app-button variant="ghost" size="xsm" (clicked)="clear()">
              Quitar todos
            </app-button>
          }
        </div>
      }
    </div>
  `,
})
export class BulkCustomerFiltersComponent {
  private readonly currency = inject(CurrencyFormatService);

  readonly filters = input.required<BulkCustomerFilters>();
  readonly catalogs = input<BulkCustomerFilterCatalogs>(
    EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
  );

  readonly filtersChange = output<BulkCustomerFilters>();

  readonly open = signal(false);

  readonly matchOptions: InputButtonOption[] = [
    { value: 'any', label: 'Cumple alguno' },
    { value: 'all', label: 'Cumple todos' },
  ];

  readonly active = computed(() =>
    activeCustomerFilters(this.filters(), this.catalogs(), (amount) =>
      this.currency.format(amount),
    ),
  );

  readonly rows = computed<FilterRow[]>(() => {
    const catalogs = this.catalogs();
    const filters = this.filters();
    return visibleCustomerFilterDefs(catalogs)
      .filter((def) => this.open() || def.primary)
      .map((def) => ({
        def,
        options: [
          ...(def.kind === 'yes-no'
            ? [{ value: '', label: def.placeholder }]
            : []),
          ...customerFilterOptions(def, catalogs),
        ],
        values: customerFilterValues(filters, def),
        match: customerFilterMatch(filters, def),
      }));
  });

  /** Montos escritos que aún no se aplican: se filtra al salir del campo. */
  private spentDraft: Partial<Record<SpentKey, number | null>> = {};

  toggle(): void {
    this.open.update((open) => !open);
  }

  placeholderOf(def: BulkCustomerFilterDef): string {
    return def.kind === 'list' ? def.placeholder : '';
  }

  rangeOf(def: BulkCustomerFilterDef): DateRange {
    const filters = this.filters();
    return def.kind === 'dates'
      ? { from: filters[def.from] || null, to: filters[def.to] || null }
      : { from: null, to: null };
  }

  onSingle(def: BulkCustomerFilterDef, value: string | number | null): void {
    this.onValues(def, value === null || value === '' ? [] : [value]);
  }

  onValues(def: BulkCustomerFilterDef, values: BulkFilterValue[]): void {
    this.filtersChange.emit(
      withCustomerFilterValues(this.filters(), def, values ?? []),
    );
  }

  onMatch(def: BulkCustomerFilterDef, match: string): void {
    if (def.kind !== 'list' || !def.match) return;
    this.filtersChange.emit({
      ...this.filters(),
      [def.match]: match === 'all' ? 'all' : 'any',
    });
  }

  onRange(def: BulkCustomerFilterDef, { from, to }: DateRange): void {
    if (def.kind !== 'dates') return;
    this.filtersChange.emit({
      ...this.filters(),
      [def.from]: from ?? '',
      [def.to]: to ?? '',
    });
  }

  onSpentTyped(key: SpentKey, value: unknown): void {
    const amount =
      value === null || value === undefined || value === '' ? NaN : Number(value);
    this.spentDraft[key] = Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  commitSpent(): void {
    const draft = this.spentDraft;
    this.spentDraft = {};
    const filters = this.filters();
    const next = { ...filters, ...draft };
    if (
      next.spent_min !== filters.spent_min ||
      next.spent_max !== filters.spent_max
    ) {
      this.filtersChange.emit(next);
    }
  }

  remove(active: ActiveCustomerFilter): void {
    this.filtersChange.emit(active.remaining);
  }

  clear(): void {
    this.filtersChange.emit(clearedCustomerFilters(this.filters()));
  }
}
