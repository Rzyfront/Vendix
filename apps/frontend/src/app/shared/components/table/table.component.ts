import {
  Component,
  TemplateRef,
  ChangeDetectionStrategy,
  input,
  model,
  output,
  signal,
  computed,
} from '@angular/core';
import { outputFromObservable } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { Subject } from 'rxjs';
import { IconComponent } from '../icon/icon.component';
import { RowActionsMenuComponent } from '../row-actions-menu/row-actions-menu.component';
import { TooltipComponent, type TooltipColor } from '../tooltip/tooltip.component';
import { AppImageDirective } from '../../directives/app-image.directive';
import { findDetailAction } from './table-actions.util';
import { RowClickDirective } from '../../directives/row-click.directive';

export interface TableColumn {
  key: string;
  label: string;
  sortable?: boolean;
  width?: string;
  /** La columna se queda con el ancho que sobra de la tabla (opt-in). */
  grow?: boolean;
  align?: 'left' | 'center' | 'right';
  template?: TemplateRef<any>;
  transform?: (value: any, item?: any) => string;
  cellClass?: (value: any, item?: any) => string;
  cellStyle?: (value: any, item?: any) => Record<string, string>;
  defaultValue?: string;
  badge?: boolean;
  badgeConfig?: {
    type?: 'status' | 'custom';
    colorKey?: string; // For status type, maps to predefined colors
    colorMap?: Record<string, string>; // For custom mapping of values to colors
    /**
     * Custom resolver that returns a color string (named CSS color, hex, or
     * rgb) for the given value. Takes precedence over `colorMap` when present.
     * Used for threshold-style coloring (e.g. "0 → red, >0 → green").
     */
    colorFn?: (value: any, item?: any) => string | null | undefined;
    size?: 'sm' | 'md' | 'lg';
  };
  priority?: number; // Priority for responsiveness: 0 (high) to infinite (low). Default logic applies if not set.
  type?: 'text' | 'image'; // Type of content to display
  imageClick?: (item: any, event: MouseEvent) => void;
  badgeTransform?: (value: any) => string; // Transform value for badge display
}

export interface TableAction {
  label: string | ((item: any) => string);
  icon?: string | ((item: any) => string);
  action: (item: any) => void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'success' | 'warning' | 'info' | 'gaming' | 'royal' | 'muted' | 'order-pending' | 'order-processing' | 'order-ready' | 'order-delivered' | 'order-cancelled' | ((item: any) => string);
  disabled?: (item: any) => boolean;
  show?: (item: any) => boolean;
  /**
   * Ayuda breve. En el menú «⋯» es la línea pequeña bajo la etiqueta; como botón
   * suelto, el texto al pasar el cursor (si falta, la etiqueta).
   */
  tooltip?: string | ((item: any) => string);
  /** Por qué no se puede usar; el menú lo muestra en lugar de `tooltip` si está deshabilitada. */
  disabledReason?: string | ((item: any) => string);
  /** Muestra la etiqueta junto al icono; por defecto el botón es solo icono. */
  showLabel?: boolean;
  /** Render the shared app-tooltip around the action button. */
  tooltipComponent?: boolean;
  /** Force the shared tooltip open after an action click; undefined keeps hover behavior. */
  tooltipColor?: TooltipColor | ((item: any) => TooltipColor);
  /**
   * Abre el detalle del registro: el clic en la fila (y Enter/Espacio) hace lo
   * mismo. Con varias marcadas gana la primera visible y habilitada de la fila.
   */
  opensDetail?: boolean;
}

export type TableSize = 'sm' | 'md' | 'lg';
export type SortDirection = 'asc' | 'desc' | null;
export type TableActionsDisplay = 'buttons' | 'dropdown';

/**
 * Tri-state of the "select all visible" header checkbox.
 * - `none`: no visible row is selected.
 * - `some`: at least one but not every visible row is selected (indeterminate).
 * - `all`: every visible row is selected.
 */
export type RowSelectionState = 'none' | 'some' | 'all';

@Component({
  selector: 'app-table',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppImageDirective, CommonModule, IconComponent, RowActionsMenuComponent, RowClickDirective, TooltipComponent],
  templateUrl: './table.component.html',
  styleUrl: './table.component.scss',
})
export class TableComponent {
  // --- Inputs ---
  readonly data = input<any[]>([]);
  readonly columns = input<TableColumn[]>([]);
  readonly actions = input<TableAction[] | undefined>(undefined);
  readonly size = input<TableSize>('md');
  readonly loading = input<boolean>(false);
  readonly emptyMessage = input<string>('No hay datos disponibles');
  readonly showHeader = input<boolean>(true);
  readonly striped = input<boolean>(false);
  readonly hoverable = input<boolean>(true);
  readonly bordered = input<boolean>(false);
  readonly compact = input<boolean>(false);
  readonly sortable = input<boolean>(false);
  /** `dropdown` (por defecto): un solo botón «⋯» por fila con todas sus acciones. */
  readonly actionsDisplay = input<TableActionsDisplay>('dropdown');
  readonly customClasses = input<string>('');
  readonly rowClass = input<(item: any, index: number) => string | undefined | null>(
    () => undefined
  );

  // --- Multi-selection (opt-in, additive) ---
  // `selectable` defaults to false: while it stays false the template renders
  // exactly the same DOM it rendered before this feature existed (no extra
  // <th>, no extra <td>, no checkbox, no new class).
  readonly selectable = input<boolean>(false);
  /** Key (dot notation supported) that identifies a row. */
  readonly rowIdKey = input<string>('id');
  /**
   * Clave de la fila que la IDENTIFICA para quien no ve la tabla.
   *
   * Las acciones tienen nombre accesible —«Eliminar»— pero no dicen de QUÉ. Sobre 15 filas un lector de
   * pantalla anuncia «Eliminar» quince veces, y «Eliminar» es destructivo. Con
   * esta clave el nombre accesible pasa a ser «Eliminar: Estándar DIAN».
   *
   * Ausente ⇒ el nombre accesible es la etiqueta sola, exactamente lo que ya
   * derivaba del `title`: ningún consumidor cambia por no declararla.
   */
  readonly rowLabelKey = input<string | null>(null);
  /**
   * La fila recibe foco con Tab, y Enter/Espacio la abren. Sin valor lo decide
   * la tabla: sí, cuando alguien escucha `rowClick`.
   */
  readonly rowFocusable = input<boolean | undefined>(undefined);
  /**
   * Two-way selection state. The PARENT owns it, so it survives pagination and
   * breakpoint switches. Never mutated in place — every change publishes a NEW
   * Set, otherwise signal-based change detection would not react.
   */
  readonly selectedIds = model<Set<string | number>>(new Set<string | number>());

  // --- Outputs ---
  readonly sort = output<{ column: string; direction: SortDirection }>();
  /** `Subject` y no `output()` para saber si alguien escucha el clic de la fila. */
  private readonly rowClick$ = new Subject<any>();
  readonly rowClick = outputFromObservable(this.rowClick$);

  // --- Internal state ---
  readonly sortColumn = signal<string | null>(null);
  readonly sortDirection = signal<SortDirection>(null);

  // --- Computed ---
  readonly tableClasses = computed(() => {
    const baseClasses = [
      'w-full',
      'border-collapse',
      'bg-surface',
      'overflow-hidden',
    ];

    const sizeClasses: Record<TableSize, string[]> = {
      sm: ['text-xs'],
      md: ['text-sm'],
      lg: ['text-base'],
    };

    const classes = [...baseClasses, ...sizeClasses[this.size()]];

    if (this.bordered()) {
      classes.push('border', 'border-border');
    }

    const custom = this.customClasses();
    if (custom) {
      classes.push(custom);
    }

    return classes.join(' ');
  });

  readonly headerClasses = computed(() => {
    const baseClasses = [
      'bg-muted/20',
      'font-semibold',
      'text-text-primary',
      'border-b',
      'border-border',
    ];

    const sizeClasses: Record<TableSize, string[]> = {
      sm: ['px-3', 'py-2'],
      md: ['px-4', 'py-3'],
      lg: ['px-6', 'py-4'],
    };

    return [...baseClasses, ...sizeClasses[this.size()]].join(' ');
  });

  onSort(column: TableColumn): void {
    if (!this.sortable() || !column.sortable) {
      return;
    }

    const currentColumn = this.sortColumn();
    const currentDirection = this.sortDirection();

    if (currentColumn === column.key) {
      // Cambiar dirección: asc -> desc -> null
      if (currentDirection === 'asc') {
        this.sortDirection.set('desc');
      } else if (currentDirection === 'desc') {
        this.sortDirection.set(null);
        this.sortColumn.set(null);
      } else {
        this.sortDirection.set('asc');
      }
    } else {
      this.sortColumn.set(column.key);
      this.sortDirection.set('asc');
    }

    this.sort.emit({
      column: this.sortColumn()!,
      direction: this.sortDirection()!,
    });
  }

  onRowClick(item: any): void {
    this.rowClick$.next(item);
    findDetailAction(this.actions(), item)?.action(item);
  }

  /** La fila abre algo: la escucha el padre o tiene una acción `opensDetail`. */
  isRowClickable(item: any): boolean {
    return (
      (this.rowFocusable() ?? this.rowClick$.observed) ||
      !!findDetailAction(this.actions(), item)
    );
  }

  // ─── Multi-selection helpers ──────────────────────────────────────────
  /** Resolve the selection key of a row (`null` when the row has no usable id). */
  getRowId(item: any): string | number | null {
    const id = this.getNestedValue(item, this.rowIdKey());
    if (id === null || id === undefined || id === '') {
      return null;
    }
    return id as string | number;
  }

  isRowSelected(item: any): boolean {
    const id = this.getRowId(item);
    return id === null ? false : this.selectedIds().has(id);
  }

  toggleRow(item: any): void {
    const id = this.getRowId(item);
    if (id === null) {
      return;
    }
    // New Set on every mutation: mutating in place does not notify the signal.
    const next = new Set(this.selectedIds());
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    this.selectedIds.set(next);
  }

  /** Ids of the rows currently rendered (the page slice given in `data`). */
  readonly visibleRowIds = computed<(string | number)[]>(() => {
    const ids: (string | number)[] = [];
    for (const item of this.data()) {
      const id = this.getRowId(item);
      if (id !== null) {
        ids.push(id);
      }
    }
    return ids;
  });

  /** Tri-state computed over the VISIBLE rows only, never the whole universe. */
  readonly headerSelectionState = computed<RowSelectionState>(() => {
    const ids = this.visibleRowIds();
    if (ids.length === 0) {
      return 'none';
    }
    const selected = this.selectedIds();
    let hits = 0;
    for (const id of ids) {
      if (selected.has(id)) {
        hits++;
      }
    }
    if (hits === 0) {
      return 'none';
    }
    return hits === ids.length ? 'all' : 'some';
  });

  /**
   * Add/remove every VISIBLE id, preserving ids selected on other pages: the
   * parent paginates, so an id outside `data()` must never be dropped here.
   */
  toggleAllVisible(): void {
    const ids = this.visibleRowIds();
    if (ids.length === 0) {
      return;
    }
    const next = new Set(this.selectedIds());
    if (this.headerSelectionState() === 'all') {
      for (const id of ids) {
        next.delete(id);
      }
    } else {
      for (const id of ids) {
        next.add(id);
      }
    }
    this.selectedIds.set(next);
  }

  onImageClick(column: TableColumn, item: any, event: MouseEvent): void {
    if (!column.imageClick || !this.getNestedValue(item, column.key)) {
      return;
    }
    event.stopPropagation();
    column.imageClick(item, event);
  }

  executeAction(action: TableAction, item: any): void {
    if (action.disabled?.(item)) {
      return;
    }
    action.action(item);
  }

  isActionVisible(action: TableAction, item: any): boolean {
    return action.show ? action.show(item) : true;
  }

  isActionDisabled(action: TableAction, item: any): boolean {
    return action.disabled ? action.disabled(item) : false;
  }

  getActionLabel(action: TableAction, item: any): string {
    return typeof action.label === 'function'
      ? action.label(item)
      : action.label;
  }

  /**
   * Nombre accesible del botón de acción: la etiqueta más la fila, cuando la
   * fila se puede nombrar. Ver `rowLabelKey`.
   */
  getActionAccessibleName(action: TableAction, item: any): string {
    const label = this.getActionLabel(action, item);
    const name = this.getRowLabel(item);
    return name ? `${label}: ${name}` : label;
  }

  /** Nombre de la fila según `rowLabelKey`; vacío si no se declaró o no tiene. */
  getRowLabel(item: any): string {
    const key = this.rowLabelKey();
    if (!key) return '';
    const raw = this.getNestedValue(item, key);
    return raw === null || raw === undefined ? '' : String(raw).trim();
  }

  getActionTooltip(action: TableAction, item: any): string {
    if (action.tooltip) {
      return typeof action.tooltip === 'function'
        ? action.tooltip(item)
        : action.tooltip;
    }
    return this.getActionLabel(action, item);
  }

  getActionTooltipColor(action: TableAction, item: any): TooltipColor {
    return typeof action.tooltipColor === 'function'
      ? action.tooltipColor(item)
      : action.tooltipColor ?? 'ai';
  }

  getActionIcon(action: TableAction, item: any): string {
    const icon =
      typeof action.icon === 'function' ? action.icon(item) : action.icon;
    return icon || '';
  }

  getSortIcon(column: TableColumn): string {
    if (this.sortColumn() !== column.key) {
      return 'M7 16l-4-4m0 0l4-4m-4 4h18';
    }

    if (this.sortDirection() === 'asc') {
      return 'M5 15l7-7 7 7';
    }

    return 'M19 9l-7 7-7-7';
  }

  getRowClasses(index: number): string {
    const baseClasses = [
      'border-b',
      'border-border',
      'transition-colors',
      'duration-150',
    ];

    const sizeClasses: Record<TableSize, string[]> = {
      sm: ['px-3', 'py-2'],
      md: ['px-4', 'py-3'],
      lg: ['px-6', 'py-4'],
    };

    if (this.striped() && index % 2 !== 0) {
      baseClasses.push('bg-muted/10');
    }

    if (this.hoverable()) {
      baseClasses.push('hover:bg-muted/20');
    }

    return [...baseClasses, ...sizeClasses[this.size()]].join(' ');
  }

  getCellClasses(column: TableColumn): string {
    const alignClasses: Record<string, string[]> = {
      left: ['text-left'],
      center: ['text-center'],
      right: ['text-right'],
    };

    const widthClass = column.width ? [`w-[${column.width}]`] : [];
    const visibilityClasses = this.getResponsiveClasses(column);
    const typeClass = column.type ? [`cell-type-${column.type}`] : [];

    return [
      ...alignClasses[column.align || 'left'],
      ...widthClass,
      ...visibilityClasses,
      ...typeClass,
    ].join(' ');
  }

  /**
   * Get responsive visibility classes based on column priority or index
   */
  getResponsiveClasses(column: TableColumn): string[] {
    const classes: string[] = [];
    const cols = this.columns();

    // Find index of column to determine implicit priority
    const index = cols.indexOf(column);
    const totalColumns = cols.length;

    // Explicit priority Logic
    if (column.priority !== undefined) {
      // Priority 1: Always visible (implied default)
      // Priority 2: Hidden on mobile
      if (column.priority >= 2) {
        classes.push('hidden-mobile');
      }
      // Priority 3: Hidden on tablet
      if (column.priority >= 3) {
        classes.push('hidden-tablet');
      }
      return classes;
    }

    // Default Implicit Priority Logic (if no priority set)
    // Keep first 2 columns always visible
    // Hide columns with high index on mobile
    if (totalColumns > 3) {
      if (index >= 3) {
        // 4th column and beyond hidden on mobile
        classes.push('hidden-mobile');
      }
      if (index >= 5) {
        // 6th column and beyond hidden on tablet
        classes.push('hidden-tablet');
      }
    }

    return classes;
  }

  getActionClasses(action: TableAction, item: any): string {
    const variant = typeof action.variant === 'function' ? action.variant(item) : (action.variant || 'ghost');
    const disabled = this.isActionDisabled(action, item);
    return `action-${variant}${disabled ? ' action-disabled' : ''}${action.showLabel ? ' action-labeled' : ''}`;
  }

  /**
   * Get nested value from object using dot notation
   */
  getNestedValue(obj: any, path: string): any {
    if (!path || !obj) return obj;

    const keys = path.split('.');
    let current = obj;

    for (const key of keys) {
      if (current === null || current === undefined) {
        return undefined;
      }
      current = current[key];
    }

    return current;
  }

  /**
   * Get CSS classes for badge based on configuration
   */
  getBadgeClasses(column: TableColumn, value: any): string {
    if (!column.badgeConfig) {
      // Default badge class if no config
      return 'status-badge-default';
    }

    const baseClass = 'status-badge';
    const sizeClass = `status-badge-${column.badgeConfig.size || 'md'}`;

    if (column.badgeConfig.type === 'status') {
      // For status type, use predefined color classes
      // Apply transform if exists to get display value, but use original for class
      const originalValue = value; // Use original value for CSS class

      // Handle UserState enum values and common status strings
      let statusValue = String(originalValue)?.toLowerCase() || 'default';

      // Handle boolean values for active/inactive status
      if (typeof originalValue === 'boolean') {
        statusValue = originalValue ? 'active' : 'inactive';
      }

      // Map common status variations to standard CSS classes
      const statusMap: Record<string, string> = {
        active: 'active',
        enabled: 'active',
        inactive: 'inactive',
        disabled: 'inactive',
        pending_verification: 'pending',
        pending: 'pending',
        requires_configuration: 'pending',
        suspended: 'suspended',
        archived: 'draft',
        draft: 'draft',
        posted: 'completed',
        voided: 'error',
        completed: 'completed',
        finished: 'completed',
        cancelled: 'error',
        error: 'error',
        warning: 'warning',
        approved: 'completed',
        rejected: 'suspended',
        paid: 'active',
        refunded: 'warning',
      };

      const colorClass = `status-${statusMap[statusValue] || 'default'}`;
      return `${baseClass} ${colorClass} ${sizeClass}`;
    } else if (
      column.badgeConfig.type === 'custom' &&
      (column.badgeConfig.colorMap || column.badgeConfig.colorFn)
    ) {
      // For custom type, we'll use inline styles instead of CSS classes
      return `${baseClass} ${sizeClass} status-badge-custom`;
    }

    return `${baseClass} ${sizeClass}`;
  }

  /**
   * Get background color for custom badges
   */
  getBadgeBackgroundColor(column: TableColumn, value: any, item?: any): string | null {
    if (
      column.badgeConfig?.type === 'custom' &&
      (column.badgeConfig.colorMap || column.badgeConfig.colorFn)
    ) {
      const color = this.getBadgeColorFromMap(column, value, item);
      if (color) {
        // Convert the color to a soft/transparent version for background
        return this.makeColorSoft(color);
      }
    }
    return null;
  }

  /**
   * Get text color for custom badges
   */
  getBadgeTextColor(column: TableColumn, value: any, item?: any): string | null {
    if (
      column.badgeConfig?.type === 'custom' &&
      (column.badgeConfig.colorMap || column.badgeConfig.colorFn)
    ) {
      return this.getBadgeColorFromMap(column, value, item);
    }
    return null;
  }

  /**
   * Get border color for custom badges
   */
  getBadgeBorderColor(column: TableColumn, value: any, item?: any): string | null {
    if (
      column.badgeConfig?.type === 'custom' &&
      (column.badgeConfig.colorMap || column.badgeConfig.colorFn)
    ) {
      const color = this.getBadgeColorFromMap(column, value, item);
      if (color) {
        // Make border slightly more transparent than text
        return this.makeColorMoreTransparent(color);
      }
    }
    return null;
  }

  /**
   * Get color from the color map based on value
   * This method applies the column transform function if it exists before looking up the color
   */
  private getBadgeColorFromMap(column: TableColumn, value: any, item?: any): string | null {
    // colorFn wins over colorMap when both are provided
    if (column.badgeConfig?.colorFn) {
      const fnColor = column.badgeConfig.colorFn(value, item);
      if (fnColor) return fnColor;
    }
    if (column.badgeConfig?.colorMap) {
      // Apply transform function to get display value if exists
      const displayValue = column.transform
        ? column.transform(value, item)
        : value;

      // First try exact match with original value
      const exactValue = String(value);
      if (column.badgeConfig.colorMap[exactValue]) {
        return column.badgeConfig.colorMap[exactValue];
      }

      // Then try case-insensitive match with original value
      const valueStr = String(value).toLowerCase();
      if (column.badgeConfig.colorMap[valueStr]) {
        return column.badgeConfig.colorMap[valueStr];
      }

      // If we have a transform function, also try matching the transformed value
      if (column.transform && displayValue !== value) {
        const displayValueStr = String(displayValue).toLowerCase();
        if (column.badgeConfig.colorMap[displayValueStr]) {
          return column.badgeConfig.colorMap[displayValueStr];
        }
      }

      // Try to handle numeric values by converting to categories if applicable
      if (typeof value === 'number') {
        if (value >= 4) {
          // high rating
          return (
            column.badgeConfig.colorMap['high'] ||
            column.badgeConfig.colorMap['excellent'] ||
            column.badgeConfig.colorMap['good'] ||
            null
          );
        } else if (value >= 3) {
          // medium rating
          return (
            column.badgeConfig.colorMap['medium'] ||
            column.badgeConfig.colorMap['average'] ||
            null
          );
        } else {
          // low rating
          return (
            column.badgeConfig.colorMap['low'] ||
            column.badgeConfig.colorMap['poor'] ||
            null
          );
        }
      }

      // Handle string values that might contain numbers
      if (typeof value === 'string' && !isNaN(Number(value))) {
        const numValue = Number(value);
        if (numValue >= 4) {
          return (
            column.badgeConfig.colorMap['high'] ||
            column.badgeConfig.colorMap['excellent'] ||
            column.badgeConfig.colorMap['good'] ||
            null
          );
        } else if (numValue >= 3) {
          return (
            column.badgeConfig.colorMap['medium'] ||
            column.badgeConfig.colorMap['average'] ||
            null
          );
        } else {
          return (
            column.badgeConfig.colorMap['low'] ||
            column.badgeConfig.colorMap['poor'] ||
            null
          );
        }
      }
    }
    return null;
  }

  /**
   * Make a color softer by reducing its opacity
   */
  private makeColorSoft(color: string): string {
    // Convert hex to rgba with lower opacity
    if (color.startsWith('#')) {
      return this.hexToRgba(color, 0.15);
    } else if (color.startsWith('rgb') || color.startsWith('rgba')) {
      return color.replace(/[\d.]+\)$/, '0.15)');
    }
    return `color-mix(in srgb, ${color} 15%, transparent)`;
  }

  /**
   * Make a color slightly more transparent
   */
  private makeColorMoreTransparent(color: string): string {
    if (color.startsWith('#')) {
      return this.hexToRgba(color, 0.3);
    } else if (color.startsWith('rgb') || color.startsWith('rgba')) {
      return color.replace(/[\d.]+\)$/, '0.3)');
    }
    return `color-mix(in srgb, ${color} 30%, transparent)`;
  }

  /**
   * Convert hex color to rgba
   */
  private hexToRgba(hex: string, alpha: number): string {
    // Remove # if present
    hex = hex.replace('#', '');

    // Parse r, g, b values
    let r = 0,
      g = 0,
      b = 0;
    if (hex.length === 6) {
      r = parseInt(hex.substring(0, 2), 16);
      g = parseInt(hex.substring(2, 4), 16);
      b = parseInt(hex.substring(4, 6), 16);
    } else if (hex.length === 3) {
      r = parseInt(hex.substring(0, 1) + hex.substring(0, 1), 16);
      g = parseInt(hex.substring(1, 2) + hex.substring(1, 2), 16);
      b = parseInt(hex.substring(2, 3) + hex.substring(2, 3), 16);
    }

    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
}
