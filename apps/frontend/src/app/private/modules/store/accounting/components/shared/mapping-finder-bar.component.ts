import { Component, computed, input, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
} from '../../../../../../shared/components/index';
import {
  MappingCriteria,
  PUC_CLASS_LABELS,
  hasMappingCriteria,
  pucClassLabel,
} from './accounting-finder';

export interface MappingGroupOption {
  key: string;
  label: string;
}

/**
 * Search box + filters (flow, state, PUC class) + expand/collapse for the
 * account mappings, shared by the store and organization screens. The parent
 * owns the criteria (two-way `criteria`) and does the filtering.
 */
@Component({
  selector: 'vendix-mapping-finder-bar',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
  ],
  template: `
    <div class="flex flex-col gap-2">
      <div class="flex w-full items-center gap-2">
        <app-inputsearch
          class="flex-1 rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:max-w-md md:shadow-none"
          size="sm"
          placeholder="Buscar concepto, código o cuenta..."
          ariaLabel="Buscar concepto, código o cuenta"
          [debounceTime]="250"
          [ngModel]="criteria().search ?? ''"
          (searchChange)="setSearch($event)"
        />
        <app-options-dropdown
          class="rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none"
          [adaptive]="true"
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          [isLoading]="loading()"
          title="Filtros"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clear()"
        />
      </div>

      <div class="flex flex-wrap items-center gap-2">
        @if (invalidCount() > 0) {
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors"
            [class]="
              criteria().state === 'invalid'
                ? 'border-error bg-error text-white'
                : 'border-error bg-error-light text-error hover:opacity-80'
            "
            [attr.aria-pressed]="criteria().state === 'invalid'"
            (click)="toggleState('invalid')"
          >
            <app-icon name="alert-triangle" [size]="12" />
            {{ invalidCount() }} con cuenta inválida
          </button>
        }
        @if (unassignedCount() > 0) {
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors"
            [class]="
              criteria().state === 'unassigned'
                ? 'border-warning bg-warning text-white'
                : 'border-warning bg-warning-light text-warning hover:opacity-80'
            "
            [attr.aria-pressed]="criteria().state === 'unassigned'"
            (click)="toggleState('unassigned')"
          >
            <app-icon name="circle-alert" [size]="12" />
            {{ unassignedCount() }} sin cuenta
          </button>
        }
        <span class="text-xs text-text-secondary">
          {{ resultCount() }} de {{ totalCount() }} conceptos
        </span>
        <div class="ml-auto flex items-center gap-1">
          @if (active()) {
            <app-button variant="ghost" size="sm" (clicked)="clear()">
              <app-icon name="filter-x" [size]="14" slot="icon" />
              Limpiar
            </app-button>
          }
          <app-button variant="ghost" size="sm" (clicked)="expandAll.emit()">
            <app-icon name="folder-open" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Expandir todo</span>
          </app-button>
          <app-button variant="ghost" size="sm" (clicked)="collapseAll.emit()">
            <app-icon name="folder" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Colapsar todo</span>
          </app-button>
        </div>
      </div>
    </div>
  `,
})
export class MappingFinderBarComponent {
  readonly criteria = model<MappingCriteria>({});
  readonly groups = input<MappingGroupOption[]>([]);
  readonly loading = input(false);
  readonly invalidCount = input(0);
  readonly unassignedCount = input(0);
  readonly resultCount = input(0);
  readonly totalCount = input(0);

  readonly expandAll = output<void>();
  readonly collapseAll = output<void>();

  readonly active = computed(() => hasMappingCriteria(this.criteria()));

  readonly filterValues = computed<FilterValues>(() => {
    const c = this.criteria();
    return {
      group: c.group || null,
      state: c.state || null,
      class_code: c.class_code || null,
    };
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'group',
      label: 'Flujo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los flujos' },
        ...this.groups().map((g) => ({ value: g.key, label: g.label })),
      ],
    },
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'unassigned', label: 'Sin cuenta asignada' },
        { value: 'invalid', label: 'Cuenta inválida o inactiva' },
        { value: 'ok', label: 'Correctos' },
      ],
    },
    {
      key: 'class_code',
      label: 'Clase de cuenta',
      type: 'select',
      options: [
        { value: '', label: 'Todas' },
        ...Object.keys(PUC_CLASS_LABELS).map((digit) => ({
          value: digit,
          label: pucClassLabel(digit),
        })),
      ],
    },
  ]);

  setSearch(search: string): void {
    this.criteria.update((c) => ({ ...c, search }));
  }

  onFilterChange(values: FilterValues): void {
    this.criteria.update((c) => ({
      ...c,
      group: String(values['group'] ?? ''),
      state: String(values['state'] ?? '') as MappingCriteria['state'],
      class_code: String(values['class_code'] ?? ''),
    }));
  }

  toggleState(state: 'invalid' | 'unassigned'): void {
    this.criteria.update((c) => ({ ...c, state: c.state === state ? '' : state }));
  }

  clear(): void {
    this.criteria.set({});
  }
}
