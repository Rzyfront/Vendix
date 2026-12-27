import { ChangeDetectionStrategy, Component, computed, input, model, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
  ToggleComponent,
} from '../../../../../../../shared/components/index';
import {
  FlowChannelFilter,
  FlowCriteria,
  FlowStatusFilter,
  hasFlowCriteria,
} from './notification-flow-finder';
import { NotificationFlowAudience, NotificationFlowModule } from './notification-flows.interface';

/**
 * QUI-1196 · Search box, combinable filters (module, active channel, state,
 * «Requiere atención»), clear, inactive modules switch and expand/collapse
 * for one section of notices. The parent owns the criteria and filters.
 */
@Component({
  selector: 'app-notification-flow-finder-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    ToggleComponent,
  ],
  template: `
    <div class="flex flex-col gap-2">
      <div class="flex w-full items-center gap-2">
        <app-inputsearch
          class="flex-1 rounded-md shadow-sm md:max-w-md md:shadow-none"
          size="sm"
          placeholder="Buscar aviso: cancelación, proveedor, mesa..."
          ariaLabel="Buscar aviso por nombre, descripción o palabra clave"
          [debounceTime]="150"
          [ngModel]="criteria().search ?? ''"
          (searchChange)="setSearch($event)"
        />
        <app-options-dropdown
          class="rounded-md shadow-sm md:shadow-none"
          [adaptive]="true"
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          title="Filtros"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clear()"
        />
      </div>

      <div class="flex flex-wrap items-center gap-2">
        @if (attentionCount() > 0) {
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors"
            [class]="
              criteria().attention
                ? 'border-warning bg-warning-light font-semibold text-warning ring-1 ring-warning'
                : 'border-warning bg-warning-light text-warning hover:opacity-80'
            "
            [attr.aria-pressed]="!!criteria().attention"
            (click)="toggleAttention()"
          >
            <app-icon name="alert-triangle" [size]="12" />
            {{ attentionCount() }} {{ attentionCount() === 1 ? 'requiere' : 'requieren' }} atención
          </button>
        }
        <span class="text-xs text-text-secondary" aria-live="polite">
          {{ resultCount() }} de {{ totalCount() }} avisos
        </span>
        <!-- The toggle names itself (ariaLabel); a <label> around a custom element labels nothing. -->
        <div class="inline-flex items-center gap-2 text-xs text-text-secondary">
          <app-toggle
            [checked]="showInactive()"
            ariaLabel="Mostrar también módulos no activos"
            (changed)="showInactive.set($event)"
          />
          <!-- The visible text also switches it; the toggle button is what assistive tech reads. -->
          <span aria-hidden="true" class="cursor-pointer select-none" (click)="showInactive.set(!showInactive())">
            Mostrar también módulos no activos
          </span>
        </div>
        <div class="ml-auto flex items-center gap-1">
          @if (active()) {
            <app-button variant="ghost" size="sm" (clicked)="clear()">
              <app-icon name="filter-x" [size]="14" slot="icon" />
              Limpiar
            </app-button>
          }
          <app-button variant="ghost" size="sm" ariaLabel="Expandir todo" (clicked)="expandAll.emit()">
            <app-icon name="folder-open" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Expandir todo</span>
          </app-button>
          <app-button variant="ghost" size="sm" ariaLabel="Colapsar todo" (clicked)="collapseAll.emit()">
            <app-icon name="folder" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Colapsar todo</span>
          </app-button>
        </div>
      </div>
    </div>
  `,
})
export class NotificationFlowFinderBarComponent {
  readonly criteria = model<FlowCriteria>({});
  readonly showInactive = model(false);
  readonly audience = input.required<NotificationFlowAudience>();
  readonly modules = input<NotificationFlowModule[]>([]);
  readonly attentionCount = input(0);
  readonly resultCount = input(0);
  readonly totalCount = input(0);

  readonly expandAll = output<void>();
  readonly collapseAll = output<void>();

  readonly active = computed(() => hasFlowCriteria(this.criteria()));

  /** The search box keeps its own last emitted text (`distinctUntilChanged`); see `clear()`. */
  private readonly searchBox = viewChild(InputsearchComponent);

  readonly filterValues = computed<FilterValues>(() => {
    const c = this.criteria();
    return {
      module: c.module || null,
      channel: c.channel || null,
      status: c.status || null,
      attention: c.attention ? 'yes' : null,
    };
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'module',
      label: 'Módulo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los módulos' },
        ...this.modules().map((m) => ({ value: m.key, label: m.label })),
      ],
    },
    {
      key: 'channel',
      label: 'Canal activo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los canales' },
        { value: 'in_app', label: this.audience() === 'admin' ? 'Aplicación (campana)' : 'Cuenta del cliente' },
        { value: 'email', label: 'Correo' },
        ...(this.audience() === 'customer' ? [{ value: 'whatsapp', label: 'WhatsApp' }] : []),
      ],
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'active', label: 'Activos' },
        { value: 'inactive', label: 'Inactivos' },
      ],
    },
    {
      key: 'attention',
      label: 'Requiere atención',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'yes', label: 'Solo los que requieren atención' },
      ],
    },
  ]);

  setSearch(search: string): void {
    this.criteria.update((c) => ({ ...c, search }));
  }

  onFilterChange(values: FilterValues): void {
    this.criteria.update((c) => ({
      ...c,
      module: String(values['module'] ?? ''),
      channel: String(values['channel'] ?? '') as FlowChannelFilter | '',
      status: String(values['status'] ?? '') as FlowStatusFilter | '',
      attention: values['attention'] === 'yes',
    }));
  }

  toggleAttention(): void {
    this.criteria.update((c) => ({ ...c, attention: !c.attention }));
  }

  /**
   * Clears the text and every filter. The box is emptied through `setValue`,
   * which goes through its search stream: writing '' via `[ngModel]` alone
   * leaves the previous text as the last emitted value, so typing the same
   * search again would be swallowed by `distinctUntilChanged` and not filter.
   */
  clear(): void {
    this.searchBox()?.setValue('');
    this.criteria.set({});
  }
}
