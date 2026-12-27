import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  IconComponent,
  MultiSelectorComponent,
  SelectorComponent,
  type SelectorOption,
} from '../../../../../shared/components/index';
import {
  EMPTY_BULK_FILTER_CATALOGS,
  EMPTY_BULK_SELECTION_FILTERS,
  activeBulkFilters,
  filterOptions,
  filterValues,
  visibleFilterDefs,
  withFilterValues,
  withoutActiveFilter,
  type ActiveBulkFilter,
  type BulkFilterCatalogs,
  type BulkFilterDef,
  type BulkFilterKey,
  type BulkFilterValue,
  type BulkSelectionFilters,
} from './bulk-catalog-filters.util';

interface FilterRow {
  def: BulkFilterDef;
  options: SelectorOption[];
  values: BulkFilterValue[];
}

/**
 * QUI-1410 — botón «Filtros», su panel y las etiquetas de lo que está activo.
 * Solo presenta: el dueño de los filtros es quien lo usa, y las listas de la
 * tienda llegan por `catalogs`.
 */
@Component({
  selector: 'app-bulk-catalog-filters',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    MultiSelectorComponent,
    SelectorComponent,
  ],
  host: { class: 'block' },
  template: `
    <div class="flex flex-col gap-2">
      <app-button
        variant="outline"
        size="sm"
        data-testid="bulk-filters-toggle"
        [fullWidth]="true"
        [disabled]="disabled()"
        [ariaPressed]="open()"
        (clicked)="toggle()"
      >
        <app-icon slot="icon" name="sliders-horizontal" [size]="14" />
        {{ open() ? 'Ocultar filtros' : 'Más filtros' }}
        @if (active().length) {
          ({{ active().length }})
        }
      </app-button>

      @if (open()) {
        <div
          class="grid grid-cols-1 gap-2 rounded-xl border border-border bg-background p-3 sm:grid-cols-2"
          data-testid="bulk-filters-panel"
        >
          @for (row of rows(); track row.def.key) {
            @if (row.def.kind === 'state' || row.def.kind === 'yes-no') {
              <app-selector
                size="sm"
                [label]="row.def.label"
                [options]="row.options"
                [value]="row.values[0] ?? ''"
                [disabled]="disabled()"
                (valueChange)="onSingle(row.def, $event)"
              />
            } @else {
              <app-multi-selector
                size="sm"
                [label]="row.def.label"
                [placeholder]="row.def.placeholder"
                [options]="row.options"
                [disabled]="disabled()"
                [ngModel]="row.values"
                [ngModelOptions]="{ standalone: true }"
                (ngModelChange)="onMany(row.def, $event)"
              />
            }
          }
        </div>
      }

      @if (active().length) {
        <div
          class="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Filtros activos"
        >
          @for (filter of active(); track filter.id) {
            <button
              type="button"
              class="inline-flex min-h-8 max-w-full items-center gap-1 rounded-full border border-primary-200 bg-primary-50 px-2.5 py-1 text-xs font-medium text-primary-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50"
              data-testid="bulk-active-filter"
              [disabled]="disabled()"
              [attr.aria-label]="'Quitar filtro ' + filter.label"
              (click)="remove(filter)"
            >
              <span class="truncate">{{ filter.label }}</span>
              <app-icon name="x" [size]="12" class="shrink-0" />
            </button>
          }
          @if (showClear() && active().length > 1) {
            <app-button variant="ghost" size="xsm" (clicked)="clear()">
              Quitar todos
            </app-button>
          }
        </div>
      }
    </div>
  `,
})
export class BulkCatalogFiltersComponent {
  readonly filters = input.required<BulkSelectionFilters>();
  readonly catalogs = input<BulkFilterCatalogs>(EMPTY_BULK_FILTER_CATALOGS);
  /** Filtros que la pantalla ya ofrece aparte. Activos, se ven igual. */
  readonly hidden = input<readonly BulkFilterKey[]>([]);
  readonly showClear = input<boolean>(true);
  readonly disabled = input<boolean>(false);

  readonly filtersChange = output<BulkSelectionFilters>();
  /** Primera señal de uso: quien carga las listas puede esperar a ella. */
  readonly opened = output<void>();

  readonly open = signal(false);

  readonly active = computed(() =>
    activeBulkFilters(this.filters(), this.catalogs()),
  );

  readonly rows = computed<FilterRow[]>(() => {
    const catalogs = this.catalogs();
    const filters = this.filters();
    return visibleFilterDefs(catalogs)
      .filter((def) => !this.hidden().includes(def.key))
      .map((def) => ({
        def,
        options:
          def.kind === 'state' || def.kind === 'yes-no'
            ? [
                { value: '', label: def.placeholder },
                ...filterOptions(def, catalogs),
              ]
            : filterOptions(def, catalogs),
        values: filterValues(filters, def),
      }));
  });

  toggle(): void {
    this.open.update((open) => !open);
    if (this.open()) this.opened.emit();
  }

  onSingle(def: BulkFilterDef, value: string | number | null): void {
    this.onMany(def, value === null || value === '' ? [] : [value]);
  }

  onMany(def: BulkFilterDef, values: BulkFilterValue[]): void {
    this.filtersChange.emit(withFilterValues(this.filters(), def, values ?? []));
  }

  remove(active: ActiveBulkFilter): void {
    this.filtersChange.emit(withoutActiveFilter(this.filters(), active));
  }

  /** La búsqueda por texto tiene su propio campo: aquí no se toca. */
  clear(): void {
    this.filtersChange.emit({
      ...EMPTY_BULK_SELECTION_FILTERS,
      search: this.filters().search,
    });
  }
}
