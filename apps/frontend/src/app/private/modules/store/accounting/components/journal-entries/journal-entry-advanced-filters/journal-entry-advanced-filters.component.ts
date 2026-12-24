import { Component, computed, effect, input, output, signal } from '@angular/core';

import { ButtonComponent, IconComponent } from '../../../../../../../shared/components/index';
import {
  DateRangeFilter,
  DateRangeFilterComponent,
} from '../../../../../../../shared/components/date-range-filter/date-range-filter.component';
import { ThirdPartyPickerComponent } from '../../shared/third-party-picker/third-party-picker.component';
import { CostCenterFilterComponent } from '../../shared/cost-center-filter/cost-center-filter.component';
import { ACCOUNTING_FILTER_LABELS } from '../../shared/accounting-filter.labels';
import {
  EMPTY_ADVANCED_FILTERS,
  JournalEntryAdvancedFilters,
  countAdvancedFilters,
} from './journal-entry-advanced-filters.model';

export * from './journal-entry-advanced-filters.model';

@Component({
  selector: 'vendix-journal-entry-advanced-filters',
  standalone: true,
  imports: [ButtonComponent, DateRangeFilterComponent, IconComponent, ThirdPartyPickerComponent, CostCenterFilterComponent],
  template: `
    <div class="flex flex-col gap-2">
      <button
        type="button"
        class="self-start inline-flex items-center gap-1 text-xs font-medium text-[var(--color-primary)]"
        data-testid="advanced-filters-toggle"
        (click)="open.set(!open())"
      >
        <app-icon [name]="open() ? 'chevron-up' : 'sliders-horizontal'" [size]="14"></app-icon>
        {{ labels.more_filters }}
        @if (activeCount() > 0) {
          <span class="rounded-full bg-[var(--color-primary)] px-1.5 text-[10px] text-[var(--color-text-on-primary)]">
            {{ activeCount() }}
          </span>
        }
      </button>

      @if (open()) {
        <div
          class="grid grid-cols-1 gap-2 rounded-xl border border-border bg-[var(--color-surface)] p-3 md:grid-cols-4"
          data-testid="advanced-filters-panel"
        >
          <div class="md:col-span-2">
            <vendix-third-party-picker
              [scope]="scope()"
              [storeId]="storeId()"
              [value]="draft().third_party || null"
              (valueChange)="patch('third_party', $event ?? '')"
            ></vendix-third-party-picker>
          </div>
          <label class="flex flex-col text-xs text-text-secondary">
            {{ labels.account }}
            <input
              type="text"
              inputmode="numeric"
              class="mt-1 rounded-lg border border-border px-3 py-2 text-sm"
              data-testid="filter-account-code"
              [placeholder]="labels.account_placeholder"
              [value]="draft().account_code"
              (input)="patch('account_code', $any($event.target).value)"
            />
          </label>
          <label class="flex flex-col text-xs text-text-secondary">
            {{ labels.document_number }}
            <input
              type="text"
              class="mt-1 rounded-lg border border-border px-3 py-2 text-sm"
              data-testid="filter-document-number"
              [placeholder]="labels.document_number_placeholder"
              [title]="labels.document_number_hint"
              [value]="draft().source_document_number"
              (input)="patch('source_document_number', $any($event.target).value)"
            />
          </label>
          <div class="flex flex-col gap-1 text-xs text-text-secondary md:col-span-2">
            <span>{{ labels.date_range }}</span>
            <vendix-date-range-filter
              [value]="dateRange()"
              [calendar]="true"
              [stacked]="true"
              [emptyWhenUnset]="true"
              (valueChange)="onDateRange($event)"
            ></vendix-date-range-filter>
          </div>
          <label class="flex flex-col text-xs text-text-secondary">
            {{ labels.amount_min }}
            <input
              type="number"
              min="0"
              class="mt-1 rounded-lg border border-border px-3 py-2 text-sm"
              [value]="draft().amount_min"
              (input)="patch('amount_min', $any($event.target).value)"
            />
          </label>
          <label class="flex flex-col text-xs text-text-secondary">
            {{ labels.amount_max }}
            <input
              type="number"
              min="0"
              class="mt-1 rounded-lg border border-border px-3 py-2 text-sm"
              [value]="draft().amount_max"
              (input)="patch('amount_max', $any($event.target).value)"
            />
          </label>
          @if (scope() === 'store') {
            <vendix-cost-center-filter
              [value]="draft().cost_center ?? ''"
              (valueChange)="patch('cost_center', $event)"
            ></vendix-cost-center-filter>
          }
          <div class="flex items-end justify-end gap-2 md:col-span-4">
            <app-button variant="outline" size="sm" (clicked)="clear()">{{ labels.clear }}</app-button>
            <app-button variant="primary" size="sm" data-testid="advanced-filters-apply" (clicked)="apply()">
              {{ labels.apply }}
            </app-button>
          </div>
        </div>
      }
    </div>
  `,
})
export class JournalEntryAdvancedFiltersComponent {
  readonly scope = input<'store' | 'organization'>('store');
  readonly storeId = input<number | null>(null);
  /** Filtros aplicados (estado de la lista o de la URL). */
  readonly filters = input<JournalEntryAdvancedFilters>(EMPTY_ADVANCED_FILTERS);
  readonly filtersChange = output<JournalEntryAdvancedFilters>();

  protected readonly labels = ACCOUNTING_FILTER_LABELS;
  readonly open = signal(false);
  readonly draft = signal<JournalEntryAdvancedFilters>({ ...EMPTY_ADVANCED_FILTERS });
  readonly activeCount = computed(() => countAdvancedFilters(this.filters()));

  readonly dateRange = computed<DateRangeFilter | undefined>(() => {
    const { date_from, date_to } = this.draft();
    if (!date_from && !date_to) return undefined;
    return { start_date: date_from, end_date: date_to, preset: 'custom' };
  });

  constructor() {
    // El borrador sigue a los filtros aplicados (p. ej. al limpiar desde fuera).
    effect(() => this.draft.set({ ...EMPTY_ADVANCED_FILTERS, ...this.filters() }));
  }

  patch(key: keyof JournalEntryAdvancedFilters, value: string): void {
    this.draft.update((d) => ({ ...d, [key]: value ?? '' }));
  }

  onDateRange(range: DateRangeFilter): void {
    this.patch('date_from', range.start_date);
    this.patch('date_to', range.end_date);
  }

  apply(): void {
    this.filtersChange.emit({ ...this.draft() });
  }

  clear(): void {
    this.draft.set({ ...EMPTY_ADVANCED_FILTERS });
    this.filtersChange.emit({ ...EMPTY_ADVANCED_FILTERS });
  }
}
