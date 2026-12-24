import {
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
} from '../../../../../../shared/components/index';
import {
  PUC_CLASS_LABELS,
  PucAccountLike,
  PucCriteria,
  PucNode,
  buildAccountTree,
  collectParentIds,
  filterAccountTree,
  hasPucCriteria,
  highlightParts,
  pucClassLabel,
  readSessionFilters,
  writeSessionFilters,
} from './accounting-finder';

export type PucTreeAccount = PucAccountLike & {
  account_type?: string | null;
};

const TYPE_LABELS: Record<string, string> = {
  asset: 'Activo',
  liability: 'Pasivo',
  equity: 'Patrimonio',
  income: 'Ingresos',
  revenue: 'Ingresos',
  expense: 'Gasto',
  cost: 'Costo',
};

/**
 * Chart of accounts (PUC) as a tree with search by code or name (highlighted,
 * hierarchy opened down to each match), combinable filters remembered for the
 * session, and expand/collapse all. Shared by the store and organization
 * screens; `editable` adds the edit/delete actions the store screen has.
 */
@Component({
  selector: 'vendix-puc-tree',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    FormsModule,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
  ],
  template: `
    <!-- Search and filters -->
    <div class="flex flex-col gap-2 px-2 pb-2 md:px-4 md:pt-3">
      <div class="flex w-full items-center gap-2">
        <app-inputsearch
          class="flex-1 rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:max-w-md md:shadow-none"
          size="sm"
          placeholder="Buscar por código o nombre..."
          ariaLabel="Buscar cuenta por código o nombre"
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
        <ng-content select="[pucTreeActions]"></ng-content>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-xs text-text-secondary">
          @if (active()) {
            {{ result().match_count }} de {{ accounts().length }} cuentas coinciden
          } @else {
            {{ accounts().length }} cuentas
          }
        </span>
        <div class="ml-auto flex items-center gap-1">
          @if (active()) {
            <app-button variant="ghost" size="sm" (clicked)="clear()">
              <app-icon name="filter-x" [size]="14" slot="icon" />
              Limpiar
            </app-button>
          }
          <app-button variant="ghost" size="sm" (clicked)="expandAll()">
            <app-icon name="folder-open" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Expandir todo</span>
          </app-button>
          <app-button variant="ghost" size="sm" (clicked)="collapseAll()">
            <app-icon name="folder" [size]="14" slot="icon" />
            <span class="hidden sm:inline">Colapsar todo</span>
          </app-button>
        </div>
      </div>
    </div>

    <!-- Tree -->
    <div class="relative p-2 md:p-4 md:pt-2">
      @if (loading()) {
        <div
          class="absolute inset-0 bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)] z-10 flex items-center justify-center"
        >
          <div
            class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
          ></div>
        </div>
      }

      <div
        class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-3 bg-[var(--color-surface-secondary)] rounded-lg
               text-xs font-semibold text-text-secondary uppercase tracking-wider mb-1"
      >
        <div class="col-span-2">Código</div>
        <div [class]="editable() ? 'col-span-4' : 'col-span-5'">Nombre</div>
        <div class="col-span-1">Tipo</div>
        <div class="col-span-1 text-center">Naturaleza</div>
        <div class="col-span-1 text-center">Estado</div>
        <div class="col-span-1 text-center">Asientos</div>
        <div class="col-span-1 text-center">Movimientos</div>
        @if (editable()) {
          <div class="col-span-1 text-right">Acciones</div>
        }
      </div>

      @if (result().nodes.length === 0 && !loading()) {
        <app-empty-state
          [icon]="active() ? 'search' : 'book-open'"
          [title]="active() ? 'Sin resultados' : 'No hay cuentas'"
          [description]="
            active()
              ? 'Ninguna cuenta coincide con la búsqueda o los filtros.'
              : emptyDescription()
          "
          [showActionButton]="false"
          [showRefreshButton]="false"
          [showClearFilters]="active()"
          (clearFiltersClick)="clear()"
        />
      } @else {
        <div class="divide-y divide-border">
          @for (node of result().nodes; track node.id) {
            <ng-container
              *ngTemplateOutlet="row; context: { $implicit: node, depth: 0 }"
            ></ng-container>
          }
        </div>
      }
    </div>

    <ng-template #row let-node let-depth="depth">
      <!-- Mobile card -->
      <div
        class="md:hidden p-3 my-1 bg-[var(--color-surface)] rounded-2xl shadow-[0_2px_8px_rgba(0,0,0,0.07)]"
        [style.margin-left.px]="depth * 12 + 4"
        [style.margin-right.px]="4"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            @if (node.children.length) {
              <button
                type="button"
                class="p-1 hover:bg-[var(--color-surface-secondary)] rounded"
                [attr.aria-expanded]="isExpanded(node.id)"
                [attr.aria-label]="(isExpanded(node.id) ? 'Colapsar ' : 'Expandir ') + node.name"
                (click)="toggle(node.id)"
              >
                <app-icon
                  [name]="isExpanded(node.id) ? 'chevron-down' : 'chevron-right'"
                  [size]="14"
                ></app-icon>
              </button>
            } @else {
              <span class="w-6 shrink-0"></span>
            }
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="text-xs font-mono text-text-secondary">
                  <ng-container
                    *ngTemplateOutlet="marked; context: { $implicit: node.code }"
                  ></ng-container>
                </span>
                <span class="text-[15px] font-bold text-text-primary truncate">
                  <ng-container
                    *ngTemplateOutlet="marked; context: { $implicit: node.name }"
                  ></ng-container>
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 mt-1">
                <span
                  class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded"
                  [class]="natureClass(node.nature)"
                  >{{ natureLabel(node.nature) }}</span
                >
                @if (node.is_active === false) {
                  <span
                    class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-error-light text-error"
                    >Inactiva</span
                  >
                }
                @if (node.accepts_entries) {
                  <span
                    class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-[var(--color-surface-secondary)] text-text-secondary"
                    >Auxiliar</span
                  >
                }
                @if (node.has_movements) {
                  <span
                    class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-[var(--color-info-light)] text-[var(--color-info)]"
                    >Con movimientos</span
                  >
                }
              </div>
            </div>
          </div>
          @if (editable()) {
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="p-1.5 rounded border border-[var(--color-info)] bg-[var(--color-info-light)] text-[var(--color-info)] hover:opacity-80"
                [attr.aria-label]="'Editar ' + node.name"
                (click)="edit.emit(node)"
              >
                <app-icon name="edit" [size]="14"></app-icon>
              </button>
              @if (node.accepts_entries && !node.children.length) {
                <button
                  type="button"
                  class="p-1.5 rounded border border-error bg-error-light text-error hover:opacity-80"
                  [attr.aria-label]="'Eliminar ' + node.name"
                  (click)="remove.emit(node)"
                >
                  <app-icon name="trash-2" [size]="14"></app-icon>
                </button>
              }
            </div>
          }
        </div>
      </div>

      <!-- Desktop row -->
      <div
        class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2.5 items-center hover:bg-[var(--color-surface-secondary)] transition-colors"
      >
        <div
          class="col-span-2 flex items-center gap-1"
          [style.padding-left.px]="depth * 16"
        >
          @if (node.children.length) {
            <button
              type="button"
              class="p-0.5 hover:bg-[var(--color-surface-secondary)] rounded"
              [attr.aria-expanded]="isExpanded(node.id)"
              [attr.aria-label]="(isExpanded(node.id) ? 'Colapsar ' : 'Expandir ') + node.name"
              (click)="toggle(node.id)"
            >
              <app-icon
                [name]="isExpanded(node.id) ? 'chevron-down' : 'chevron-right'"
                [size]="14"
              ></app-icon>
            </button>
          } @else {
            <span class="w-5 shrink-0"></span>
          }
          <span class="text-sm font-mono text-gray-600">
            <ng-container
              *ngTemplateOutlet="marked; context: { $implicit: node.code }"
            ></ng-container>
          </span>
        </div>
        <div
          class="text-sm text-text-primary font-medium truncate"
          [class]="editable() ? 'col-span-4' : 'col-span-5'"
          [style.padding-left.px]="depth * 8"
        >
          <ng-container
            *ngTemplateOutlet="marked; context: { $implicit: node.name }"
          ></ng-container>
        </div>
        <div class="col-span-1 text-xs text-gray-600 truncate">
          {{ typeLabel(node.account_type) }}
        </div>
        <div class="col-span-1 text-center">
          <span class="text-xs px-2 py-0.5 rounded-full" [class]="natureClass(node.nature)">
            {{ natureLabel(node.nature) }}
          </span>
        </div>
        <div class="col-span-1 text-center">
          <span
            class="text-xs px-2 py-0.5 rounded-full"
            [class]="
              node.is_active !== false
                ? 'bg-success-light text-success'
                : 'bg-[var(--color-surface-secondary)] text-text-secondary'
            "
          >
            {{ node.is_active !== false ? 'Activa' : 'Inactiva' }}
          </span>
        </div>
        <div class="col-span-1 text-center">
          @if (node.accepts_entries) {
            <app-icon name="check" [size]="16" class="text-success"></app-icon>
          } @else {
            <app-icon name="minus" [size]="16" class="text-text-secondary"></app-icon>
          }
        </div>
        <div class="col-span-1 text-center">
          @if (node.has_movements) {
            <app-icon name="check" [size]="16" class="text-[var(--color-info)]"></app-icon>
          } @else {
            <app-icon name="minus" [size]="16" class="text-text-secondary"></app-icon>
          }
        </div>
        @if (editable()) {
          <div class="col-span-1 flex items-center justify-end gap-1">
            <button
              type="button"
              class="p-1.5 hover:bg-[var(--color-surface-secondary)] rounded text-text-secondary hover:text-[var(--color-primary)]"
              [attr.aria-label]="'Editar ' + node.name"
              (click)="edit.emit(node)"
            >
              <app-icon name="edit" [size]="14"></app-icon>
            </button>
            @if (node.accepts_entries && !node.children.length) {
              <button
                type="button"
                class="p-1.5 hover:bg-error-light rounded text-text-secondary hover:text-error"
                [attr.aria-label]="'Eliminar ' + node.name"
                (click)="remove.emit(node)"
              >
                <app-icon name="trash-2" [size]="14"></app-icon>
              </button>
            }
          </div>
        }
      </div>

      @if (node.children.length && isExpanded(node.id)) {
        @for (child of node.children; track child.id) {
          <ng-container
            *ngTemplateOutlet="row; context: { $implicit: child, depth: depth + 1 }"
          ></ng-container>
        }
      }
    </ng-template>

    <!-- Kept on one line: any whitespace here would split the word on screen. -->
    <ng-template #marked let-text
      >@for (part of parts(text); track $index) {@if (part.hit) {<mark class="rounded bg-warning-light text-text-primary">{{ part.text }}</mark>} @else {<span>{{ part.text }}</span>}}</ng-template
    >
  `,
})
export class PucTreeComponent<T extends PucTreeAccount = PucTreeAccount> {
  /** Flat chart of accounts; the hierarchy is rebuilt from `parent_id`. */
  readonly accounts = input<T[]>([]);
  readonly loading = input(false);
  readonly editable = input(false);
  /** Session key so each screen remembers its own filters. */
  readonly memoryKey = input.required<string>();
  readonly emptyDescription = input('Crea tu primera cuenta para comenzar.');

  readonly edit = output<T>();
  readonly remove = output<T>();

  readonly criteria = signal<PucCriteria>({});
  readonly expanded_ids = signal<Set<number>>(new Set());
  private restored = false;

  readonly tree = computed(() => buildAccountTree(this.accounts()));
  readonly result = computed(() => filterAccountTree(this.tree(), this.criteria()));
  readonly active = computed(() => hasPucCriteria(this.criteria()));

  readonly filterValues = computed<FilterValues>(() => {
    const c = this.criteria();
    return {
      class_code: c.class_code || null,
      group_code: c.group_code || null,
      nature: c.nature || null,
      status: c.status || null,
      accepts_entries: c.accepts_entries || null,
      movements: c.movements || null,
    };
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const codes = this.accounts().map((a) => String(a.code ?? ''));
    const classes = [...new Set(codes.map((c) => c.charAt(0)).filter((c) => /\d/.test(c)))].sort();
    const class_code = this.criteria().class_code;
    const names = new Map(this.accounts().map((a) => [String(a.code), a.name]));
    const groups = [
      ...new Set(
        codes
          .filter((c) => c.length >= 2 && (!class_code || c.startsWith(class_code)))
          .map((c) => c.slice(0, 2)),
      ),
    ].sort();
    return [
      {
        key: 'class_code',
        label: 'Clase',
        type: 'select',
        options: [
          { value: '', label: 'Todas' },
          ...classes.map((digit) => ({
            value: digit,
            label: PUC_CLASS_LABELS[digit] ? pucClassLabel(digit) : `${digit} · ${names.get(digit) ?? ''}`,
          })),
        ],
      },
      {
        key: 'group_code',
        label: 'Grupo',
        type: 'select',
        options: [
          { value: '', label: 'Todos' },
          ...groups.map((code) => ({
            value: code,
            label: names.has(code) ? `${code} · ${names.get(code)}` : code,
          })),
        ],
      },
      {
        key: 'nature',
        label: 'Naturaleza',
        type: 'select',
        options: [
          { value: '', label: 'Todas' },
          { value: 'debit', label: 'Débito' },
          { value: 'credit', label: 'Crédito' },
        ],
      },
      {
        key: 'status',
        label: 'Estado',
        type: 'select',
        options: [
          { value: '', label: 'Todas' },
          { value: 'active', label: 'Activas' },
          { value: 'inactive', label: 'Inactivas' },
        ],
      },
      {
        key: 'accepts_entries',
        label: 'Acepta movimientos',
        type: 'select',
        options: [
          { value: '', label: 'Todas' },
          { value: 'yes', label: 'Sí (auxiliares)' },
          { value: 'no', label: 'No (agrupación)' },
        ],
      },
      {
        key: 'movements',
        label: 'Movimientos',
        type: 'select',
        options: [
          { value: '', label: 'Todas' },
          { value: 'with', label: 'Con movimientos' },
          { value: 'without', label: 'Sin movimientos' },
        ],
      },
    ];
  });

  constructor() {
    // Restore the session filters once the screen knows its key, then keep
    // them in sync.
    effect(() => {
      const key = this.memoryKey();
      const criteria = this.criteria();
      if (!this.restored) {
        this.restored = true;
        const saved = readSessionFilters<PucCriteria>(key, {});
        if (hasPucCriteria(saved)) {
          untracked(() => this.criteria.set(saved));
          return;
        }
      }
      writeSessionFilters(key, criteria);
    });

    // Open the hierarchy down to every match.
    effect(() => {
      const ids = this.result().expand_ids;
      if (ids.size === 0) return;
      untracked(() =>
        this.expanded_ids.update((current) => new Set([...current, ...ids])),
      );
    });
  }

  setSearch(search: string): void {
    this.criteria.update((c) => ({ ...c, search }));
  }

  onFilterChange(values: FilterValues): void {
    this.criteria.update((c) => {
      const class_code = String(values['class_code'] ?? '');
      let group_code = String(values['group_code'] ?? '');
      // A group from another class would hide everything.
      if (group_code && class_code && !group_code.startsWith(class_code)) group_code = '';
      return {
        ...c,
        class_code,
        group_code,
        nature: String(values['nature'] ?? '') as PucCriteria['nature'],
        status: String(values['status'] ?? '') as PucCriteria['status'],
        accepts_entries: String(values['accepts_entries'] ?? '') as PucCriteria['accepts_entries'],
        movements: String(values['movements'] ?? '') as PucCriteria['movements'],
      };
    });
  }

  clear(): void {
    this.criteria.set({});
  }

  isExpanded(id: number): boolean {
    return this.expanded_ids().has(id);
  }

  toggle(id: number): void {
    this.expanded_ids.update((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  expandAll(): void {
    this.expanded_ids.set(collectParentIds(this.result().nodes as PucNode<T>[]));
  }

  collapseAll(): void {
    this.expanded_ids.set(new Set());
  }

  parts(text: string | null | undefined) {
    return highlightParts(String(text ?? ''), this.criteria().search ?? '');
  }

  typeLabel(type: string | null | undefined): string {
    return TYPE_LABELS[String(type ?? '')] || '—';
  }

  natureLabel(nature: string | null | undefined): string {
    return nature === 'credit' ? 'Crédito' : nature === 'debit' ? 'Débito' : '—';
  }

  natureClass(nature: string | null | undefined): string {
    return nature === 'credit'
      ? 'bg-success-light text-success'
      : 'bg-[var(--color-info-light)] text-[var(--color-info)]';
  }
}
