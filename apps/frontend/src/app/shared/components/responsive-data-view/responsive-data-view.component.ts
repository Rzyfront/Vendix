import { Component, input, model, output, signal, computed } from '@angular/core';
import { outputFromObservable } from '@angular/core/rxjs-interop';
import { Subject } from 'rxjs';

import { TableComponent } from '../table/table.component';
import { ItemListComponent } from '../item-list/item-list.component';
import { EmptyStateComponent } from '../empty-state/empty-state.component';
import {
  TableColumn,
  TableAction,
  TableSize,
  SortDirection,
  TableActionsDisplay,
  RowSelectionState,
} from '../table/table.component';
import {
  ItemListCardConfig,
  ItemListSize,
} from '../item-list/item-list.interfaces';

// Re-export types for consumer convenience
export type {
  TableColumn,
  TableAction,
  TableSize,
  SortDirection,
  TableActionsDisplay,
  RowSelectionState,
};
export type { ItemListCardConfig, ItemListSize };

/**
 * ResponsiveDataViewComponent
 *
 * A wrapper component that automatically switches between:
 * - TableComponent for desktop views (>= 768px)
 * - ItemListComponent for mobile views (< 768px)
 *
 * This provides optimal UX across all device sizes.
 */
@Component({
  selector: 'app-responsive-data-view',
  standalone: true,
  imports: [TableComponent, ItemListComponent, EmptyStateComponent],
  template: `
    <!-- Empty State (shared between desktop and mobile) -->
    @if (!loading() && data().length === 0) {
      <app-empty-state
        [icon]="emptyIcon()"
        [title]="emptyTitle() || emptyMessage()"
        [description]="emptyDescription() || ''"
        [actionButtonText]="emptyActionText() || 'Crear Nuevo'"
        [actionButtonIcon]="emptyActionIcon() || 'plus'"
        [showActionButton]="showEmptyAction()"
        [showRefreshButton]="showEmptyRefresh()"
        [showClearFilters]="showEmptyClearFilters()"
        (actionClick)="emptyActionClick.emit()"
        (refreshClick)="emptyRefreshClick.emit()"
        (clearFiltersClick)="emptyClearFiltersClick.emit()"
      ></app-empty-state>
    }
    
    <!-- Desktop: Table (hidden on mobile) -->
    @if (data().length > 0 || loading()) {
      <div class="hidden md:block">
        <app-table
          [data]="data()"
          [columns]="columns()"
          [actions]="actions()"
          [size]="tableSize()"
          [loading]="loading()"
          [emptyMessage]="emptyMessage()"
          [showHeader]="showHeader()"
          [striped]="striped()"
          [hoverable]="hoverable()"
          [bordered]="bordered()"
          [compact]="compact()"
          [sortable]="sortable()"
          [actionsDisplay]="actionsDisplay()"
          [rowClass]="rowClass()"
          [selectable]="selectable()"
          [rowIdKey]="rowIdKey()"
          [rowLabelKey]="rowLabelKey()"
          [rowFocusable]="isRowFocusable()"
          [(selectedIds)]="selectedIds"
          (sort)="sort.emit($event)"
          (rowClick)="rowClick$.next($event)"
        ></app-table>
      </div>
    }
    
    <!-- Mobile: Item List (hidden on desktop) -->
    @if (data().length > 0 || loading()) {
      <div class="block md:hidden">
        <app-item-list
          [data]="data()"
          [cardConfig]="cardConfig()"
          [actions]="mobileActions() ?? actions()"
          [loading]="loading()"
          [emptyMessage]="emptyMessage()"
          [emptyIcon]="emptyIcon()"
          [size]="itemListSize()"
          [directActionsCount]="mobileDirectActionsCount()"
          [actionsDisplay]="actionsDisplay()"
          [rowClass]="rowClass()"
          [selectable]="selectable()"
          [rowIdKey]="rowIdKey()"
          [rowLabelKey]="rowLabelKey()"
          [rowFocusable]="isRowFocusable()"
          [(selectedIds)]="selectedIds"
          (itemClick)="rowClick$.next($event)"
          (actionClick)="actionClick.emit($event)"
        ></app-item-list>
      </div>
    }
    `,
  styles: [`
    :host {
      display: block;
    }
  `],
})
export class ResponsiveDataViewComponent {
  // Data
  readonly data = input<any[]>([]);

  // Table configuration
  readonly columns = input<TableColumn[]>([]);
  readonly tableSize = input<TableSize>('md');
  readonly showHeader = input(true);
  readonly striped = input(false);
  readonly hoverable = input(true);
  readonly bordered = input(false);
  readonly compact = input(false);
  readonly sortable = input(false);
  /** `dropdown` (por defecto): un solo botón «⋯» por fila o tarjeta. */
  readonly actionsDisplay = input<TableActionsDisplay>('dropdown');

  // Item List configuration
  readonly cardConfig = input.required<ItemListCardConfig>();
  readonly itemListSize = input<ItemListSize>('md');
  readonly emptyIcon = input('inbox');

  // Shared configuration
  readonly actions = input<TableAction[]>();
  /** Optional actions for mobile cards; desktop always uses `actions`. */
  readonly mobileActions = input<TableAction[]>();
  /** Direct action count for mobile cards; only applies with `actionsDisplay="buttons"`. */
  readonly mobileDirectActionsCount = input(2);
  readonly rowClass = input<(item: any, index: number) => string | undefined | null>(
    () => undefined
  );
  readonly loadingInput = input(false, { alias: 'loading' });
  private readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());
  readonly emptyMessage = input('No hay datos disponibles');

  // --- Multi-selection (opt-in, additive) ---
  // Pure pass-through to BOTH children. `selectedIds` is bound two-way so the
  // desktop table and the mobile card list share one selection, which therefore
  // survives the desktop <-> mobile breakpoint switch. Default `false` keeps the
  // rendered DOM of both children byte-identical to the pre-feature output.
  readonly selectable = input<boolean>(false);
  /** Key (dot notation supported) that identifies a row. */
  readonly rowIdKey = input<string>('id');
  /**
   * Clave que identifica la fila/tarjeta en el nombre accesible de los botones
   * de acción. Se pasa tal cual a `app-table` y a `app-item-list`, para que el
   * lector de pantalla diga lo mismo en escritorio y en móvil.
   */
  readonly rowLabelKey = input<string | null>(null);
  /** Abrir la fila o tarjeta también con el teclado; sin valor, sí cuando alguien escucha `rowClick`. */
  readonly rowFocusable = input<boolean | undefined>(undefined);
  readonly selectedIds = model<Set<string | number>>(new Set<string | number>());

  // Empty state enhanced inputs
  readonly emptyTitle = input<string>();
  readonly emptyDescription = input<string>();
  readonly emptyActionText = input<string>();
  readonly emptyActionIcon = input<string>();
  readonly showEmptyAction = input(false);
  readonly showEmptyClearFilters = input(false);
  readonly showEmptyRefresh = input(false);

  // Events
  readonly sort = output<{
    column: string;
    direction: SortDirection;
}>();
  /** `Subject` y no `output()`: tabla y tarjetas solo son clicables si alguien escucha. */
  protected readonly rowClick$ = new Subject<any>();
  readonly rowClick = outputFromObservable(this.rowClick$);
  readonly actionClick = output<{
    action: TableAction;
    item: any;
}>();
  readonly emptyActionClick = output<void>();
  readonly emptyClearFiltersClick = output<void>();
  readonly emptyRefreshClick = output<void>();

  protected isRowFocusable(): boolean {
    return this.rowFocusable() ?? this.rowClick$.observed;
  }
}
