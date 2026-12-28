/**
 * Panel izquierdo de la edición masiva de clientes: buscar, filtrar y
 * seleccionar.
 *
 * ## Quién es dueño de la selección
 *
 * El `Set` de ids NO vive aquí: llega como `model` desde la página. Por eso la
 * selección sobrevive a cambiar de página y de filtro, y el stack de la derecha
 * puede mostrar clientes que ya no están en la página cargada.
 *
 * ## Las cuatro acciones de selección
 *
 * 1. **Seleccionar la página visible** — cliente, tri-estado.
 * 2. **Seleccionar los N del filtro** — la resuelve la PÁGINA con
 *    `GET /bulk-edit/ids`: "todos" no puede significar "los que cargué".
 * 3. **Invertir la página** — cliente.
 * 4. **Limpiar** — cliente.
 *
 * ## Filtros
 *
 * Los pinta `app-bulk-customer-filters` (QUI-1411); aquí solo se guarda la
 * búsqueda por texto y se avisa a la página.
 */

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  model,
  output,
} from '@angular/core';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputsearchComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  type ItemListCardConfig,
  type TableColumn,
} from '../../../../../shared/components/index';
import type { RowSelectionState } from '../../../../../shared/components/table/table.component';
import {
  BulkCustomerFilters,
  BulkCustomerRow,
  EMPTY_BULK_CUSTOMER_FILTERS,
} from './bulk-edit-customers.interface';
import { BulkCustomerFiltersComponent } from './bulk-customer-filters.component';
import {
  EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
  activeCustomerFilters,
  type BulkCustomerFilterCatalogs,
} from './bulk-customer-filters.util';
import { CUSTOMER_STATE_LABELS } from './bulk-editable-customer-fields.constant';
import { customerContactLabel } from '../../../../../shared/utils/customer-display-name.util';

/** `Ana Díaz` / `Acme S.A.S.` / teléfono o correo si no tiene nombre. */
export function displayCustomerName(
  row: Pick<
    BulkCustomerRow,
    'first_name' | 'last_name' | 'legal_name' | 'person_type' | 'phone' | 'email'
  > | null | undefined,
): string {
  if (!row) return '';
  const legal = (row.legal_name ?? '').trim();
  if (row.person_type === 'JURIDICA' && legal) return legal;
  const natural = `${row.first_name ?? ''} ${row.last_name ?? ''}`.trim();
  return natural || legal || customerContactLabel(row);
}

@Component({
  selector: 'app-bulk-customer-selection-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    BulkCustomerFiltersComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    InputsearchComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  templateUrl: './bulk-customer-selection-panel.component.html',
})
export class BulkCustomerSelectionPanelComponent {
  /** Página actual de resultados. */
  readonly rows = input<BulkCustomerRow[]>([]);
  readonly fetching = input<boolean>(false);
  readonly pickingAll = input<boolean>(false);
  /** Total de clientes que cumplen el filtro (`meta.total`). */
  readonly total = input<number>(0);
  readonly page = input<number>(1);
  readonly limit = input<number>(20);
  readonly totalPages = input<number>(0);
  /** `true` si `GET /ids` recortó la selección por su tope. */
  readonly capped = input<boolean>(false);
  readonly cappedLimit = input<number>(0);

  /** Listas de los filtros, resueltas por la página. */
  readonly catalogs = input<BulkCustomerFilterCatalogs>(
    EMPTY_BULK_CUSTOMER_FILTER_CATALOGS,
  );

  /** Selección compartida. La página es la dueña. */
  readonly selectedIds = model<Set<string | number>>(
    new Set<string | number>(),
  );
  /** Filtros compartidos. */
  readonly filters = model<BulkCustomerFilters>({
    ...EMPTY_BULK_CUSTOMER_FILTERS,
  });

  readonly selectAllFiltered = output<void>();
  readonly pageChanged = output<number>();
  readonly refreshRequested = output<void>();
  readonly filtersChange = output<BulkCustomerFilters>();

  /** Ids de la página visible. Base de las acciones resueltas en cliente. */
  readonly pageIds = computed<number[]>(() => this.rows().map((row) => row.id));

  readonly pageSelectionState = computed<RowSelectionState>(() => {
    const ids = this.pageIds();
    if (ids.length === 0) {
      return 'none';
    }
    const selected = this.selectedIds();
    let hits = 0;
    for (const id of ids) {
      if (selected.has(id)) hits += 1;
    }
    if (hits === 0) return 'none';
    return hits === ids.length ? 'all' : 'some';
  });

  readonly selectedCount = computed<number>(() => this.selectedIds().size);

  readonly hasActiveFilters = computed<boolean>(
    () =>
      !!this.filters().search.trim() ||
      activeCustomerFilters(this.filters(), this.catalogs(), String).length > 0,
  );

  readonly columns: TableColumn[] = [
    {
      // `id` y no `first_name`: la tabla compartida no aplica `transform`
      // cuando el valor de la columna está vacío, y una persona jurídica tiene
      // `first_name = ''` → se vería «—» en vez de su razón social.
      key: 'id',
      label: 'Cliente',
      priority: 1,
      transform: (_value: unknown, row?: BulkCustomerRow) =>
        displayCustomerName(row),
    },
    {
      key: 'document_number',
      label: 'Documento',
      priority: 2,
      transform: (_value: unknown, row?: BulkCustomerRow) =>
        row?.document_number || 'Sin documento',
    },
    {
      key: 'price_tier_name',
      label: 'Tarifa',
      priority: 2,
      defaultValue: 'Sin tarifa',
      transform: (value: unknown) => (value ? String(value) : 'Sin tarifa'),
    },
    {
      key: 'city',
      label: 'Ciudad',
      priority: 3,
      defaultValue: '—',
      transform: (value: unknown) => (value ? String(value) : '—'),
    },
    {
      key: 'state',
      label: 'Estado',
      priority: 3,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: stateColor,
      },
      transform: stateLabel,
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'id',
    titleTransform: (item: BulkCustomerRow) => displayCustomerName(item),
    subtitleKey: 'document_number',
    subtitleTransform: (item: BulkCustomerRow) =>
      item?.document_number || 'Sin documento',
    avatarFallbackIcon: 'user',
    avatarShape: 'circle',
    badgeKey: 'state',
    badgeConfig: { type: 'custom', size: 'sm', colorFn: stateColor },
    badgeTransform: stateLabel,
    detailKeys: [
      {
        key: 'price_tier_name',
        label: 'Tarifa',
        icon: 'tag',
        transform: (value: unknown) => (value ? String(value) : 'Sin tarifa'),
      },
      {
        key: 'city',
        label: 'Ciudad',
        icon: 'map-pin',
        transform: (value: unknown) => (value ? String(value) : '—'),
      },
    ],
  };

  // ───────────────────────────────────────────────────────────────────────────
  // Selección
  // ───────────────────────────────────────────────────────────────────────────

  onTogglePage(): void {
    const ids = this.pageIds();
    if (ids.length === 0) return;
    const next = new Set(this.selectedIds());
    if (this.pageSelectionState() === 'all') {
      ids.forEach((id) => next.delete(id));
    } else {
      ids.forEach((id) => next.add(id));
    }
    this.selectedIds.set(next);
  }

  onInvertPage(): void {
    const ids = this.pageIds();
    if (ids.length === 0) return;
    const next = new Set(this.selectedIds());
    for (const id of ids) {
      if (next.has(id)) next.delete(id);
      else next.add(id);
    }
    this.selectedIds.set(next);
  }

  onClearSelection(): void {
    this.selectedIds.set(new Set<string | number>());
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Filtros
  // ───────────────────────────────────────────────────────────────────────────

  onSearch(term: string): void {
    this.applyFilters({ ...this.filters(), search: term ?? '' });
  }

  onClearFilters(): void {
    this.applyFilters({ ...EMPTY_BULK_CUSTOMER_FILTERS });
  }

  applyFilters(filters: BulkCustomerFilters): void {
    this.filters.set(filters);
    this.filtersChange.emit(filters);
  }
}

function stateLabel(value: unknown): string {
  const state = String(value ?? '');
  return CUSTOMER_STATE_LABELS[state] ?? state;
}

function stateColor(value: unknown): string {
  if (value === 'inactive') return '#a1a1aa';
  return value === 'suspended' ? '#dc2626' : '#16a34a';
}
