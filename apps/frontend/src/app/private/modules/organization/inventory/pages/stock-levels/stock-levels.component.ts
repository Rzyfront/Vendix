import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, map, of, switchMap } from 'rxjs';

import {
  AlertBannerComponent,
  CardComponent,
  InputsearchComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
} from '../../../../../../shared/components/index';
import {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown';
import {
  OrgInventoryService,
  OrgStockLevelFilterOptions,
  OrgStockLevelQuery,
  OrgStockLevelRow,
  OrgStockLevelSummary,
} from '../../services/org-inventory.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';

/**
 * ORG_ADMIN — Niveles de Stock consolidados.
 *
 * Read-only, mobile-first list aligned to the canonical pattern
 * (vendix-frontend-standard-module): sticky stats + sticky search +
 * `app-card [responsive]=true [padding]=false` + ResponsiveDataView.
 *
 * Pagination, filters, sorting and totals are resolved by the backend over the
 * whole organization; this page only holds the rows it is showing.
 */
@Component({
  selector: 'vendix-org-stock-levels',
  standalone: true,
  imports: [
    AlertBannerComponent,
    CardComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <!-- Stats Grid: sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Total SKUs"
          [value]="stats().total"
          smallText="Productos en stock"
          iconName="boxes"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
        />

        <app-stats
          title="Disponible"
          [value]="stats().available"
          smallText="Unidades disponibles"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
        />

        <app-stats
          title="Reservado"
          [value]="stats().reserved"
          smallText="Unidades reservadas"
          iconName="clock"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
        />

        <app-stats
          title="Sin stock"
          [value]="stats().outOfStock"
          smallText="SKUs en cero"
          iconName="alert-triangle"
          iconBgColor="bg-red-100"
          iconColor="text-red-500"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar el stock">
          {{ msg }}
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <!-- Search + Filters: sticky below stats on mobile, normal on desktop -->
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px] md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div
            class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4"
          >
            <h2
              class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary"
            >
              Niveles de stock ({{ total() }})
            </h2>

            <div class="flex items-center gap-2 w-full md:w-auto">
              <app-inputsearch
                class="flex-1 md:w-64 shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
                size="sm"
                placeholder="Buscar producto, tienda o ubicación..."
                [debounceTime]="300"
                (search)="onSearch($event)"
              />

              <app-options-dropdown
                class="shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
                [filters]="filterConfigs()"
                [filterValues]="filterValues()"
                [isLoading]="loading()"
                (filterChange)="onFilterChange($event)"
                (clearAllFilters)="clearFilters()"
              />
            </div>
          </div>

        </div>

        <!-- Table / Cards: stays mounted while loading to keep the sort state -->
        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="items()"
            [columns]="tableColumns"
            [cardConfig]="cardConfig"
            [actions]="tableActions"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin niveles de stock"
            emptyMessage="Sin niveles de stock"
            emptyDescription="Aún no hay productos registrados con stock."
            emptyIcon="boxes"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters()"
            (sort)="onSort($event)"
            (emptyClearFiltersClick)="clearFilters()"
          />

          @if (totalPages() > 1) {
            <div class="mt-4 flex justify-center">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="totalPages()"
                [total]="total()"
                [limit]="limit()"
                infoStyle="none"
                (pageChange)="changePage($event)"
              />
            </div>
          }
        </div>
      </app-card>
    </div>
  `,
})
export class OrgStockLevelsComponent {
  private readonly service = inject(OrgInventoryService);
  private readonly errors = inject(ApiErrorService);
  private readonly destroyRef = inject(DestroyRef);

  // ─── Source data ─────────────────────────────────────────────────────────
  readonly loading = signal(true);
  readonly items = signal<OrgStockLevelRow[]>([]);
  readonly errorMessage = signal<string | null>(null);

  // ─── Filters ─────────────────────────────────────────────────────────────
  readonly searchTerm = signal('');
  readonly storeFilter = signal<number | null>(null);
  readonly locationFilter = signal<number | null>(null);
  readonly onlyOutOfStock = signal(false);
  readonly filterValues = signal<FilterValues>({});

  private readonly filterOptions = signal<OrgStockLevelFilterOptions>({
    stores: [],
    locations: [],
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const { stores, locations } = this.filterOptions();
    const storeId = this.storeFilter();
    const visibleLocations =
      storeId == null
        ? locations
        : locations.filter((l) => l.store_id === storeId);

    return [
      {
        key: 'store_id',
        label: 'Tienda',
        type: 'select',
        options: [
          { value: '', label: 'Todas las tiendas' },
          ...stores.map((store) => ({
            value: String(store.id),
            label: store.name,
          })),
        ],
      },
      {
        key: 'location_id',
        label: 'Ubicación',
        type: 'select',
        options: [
          { value: '', label: 'Todas las ubicaciones' },
          ...visibleLocations.map((location) => ({
            value: String(location.id),
            // Several stores name their location the same way.
            label: location.store_name
              ? `${location.name} · ${location.store_name}`
              : location.name,
          })),
        ],
      },
      {
        key: 'only_out_of_stock',
        label: 'Disponibilidad',
        type: 'select',
        options: [
          { value: '', label: 'Todos' },
          { value: 'true', label: 'Solo sin stock' },
        ],
      },
    ];
  });

  // ─── Pagination and sorting (server-side) ────────────────────────────────
  readonly page = signal(1);
  readonly limit = signal(25);
  readonly total = signal(0);
  private readonly sort = signal<
    Pick<OrgStockLevelQuery, 'sort_by' | 'sort_order'>
  >({});

  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.total() / this.limit())),
  );

  // ─── Stats (whole filtered inventory, computed by the backend) ───────────
  private readonly summary = signal<OrgStockLevelSummary | null>(null);

  readonly stats = computed(() => {
    const summary = this.summary();
    return {
      total: summary?.total ?? '—',
      available: summary?.available_quantity ?? '—',
      reserved: summary?.reserved_quantity ?? '—',
      outOfStock: summary?.out_of_stock ?? '—',
    };
  });

  readonly hasActiveFilters = computed(
    () =>
      !!this.searchTerm() ||
      this.storeFilter() != null ||
      this.locationFilter() != null ||
      this.onlyOutOfStock(),
  );

  // ─── Table columns (desktop) ─────────────────────────────────────────────
  readonly tableColumns: TableColumn[] = [
    {
      key: 'product_name',
      label: 'Producto',
      sortable: true,
      priority: 1,
      transform: (value, item) =>
        value || (item?.product_id ? `#${item.product_id}` : '—'),
    },
    {
      key: 'variant_name',
      label: 'Variante',
      priority: 3,
      transform: (value) => value || '—',
    },
    {
      key: 'store_name',
      label: 'Tienda',
      sortable: true,
      priority: 2,
      transform: (value) => value || '—',
    },
    {
      key: 'location_name',
      label: 'Ubicación',
      priority: 3,
      transform: (value) => value || '—',
    },
    {
      key: 'quantity',
      label: 'Cantidad',
      align: 'right',
      priority: 2,
      transform: (_value, item) => this.quantityDisplay(item),
    },
    {
      key: 'reserved_quantity',
      label: 'Reservado',
      align: 'right',
      priority: 3,
      transform: (value) => String(this.asNumber(value)),
    },
    {
      key: 'available_quantity',
      label: 'Disponible',
      align: 'right',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (value) =>
          this.asNumber(value) <= 0 ? '#ef4444' : '#22c55e',
      },
      badgeTransform: (value) => String(this.asNumber(value)),
    },
  ];

  // Read-only by design.
  readonly tableActions = [];

  // ─── Mobile card config ──────────────────────────────────────────────────
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product_name',
    titleTransform: (item: OrgStockLevelRow) =>
      item.product_name || (item.product_id ? `#${item.product_id}` : '—'),
    subtitleKey: 'variant_name',
    subtitleTransform: (item: OrgStockLevelRow) => item.variant_name || '',
    avatarFallbackIcon: 'boxes',
    avatarShape: 'square',
    badgeKey: 'available_quantity',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorFn: (value) => (this.asNumber(value) <= 0 ? '#ef4444' : '#22c55e'),
    },
    badgeTransform: (value) => String(this.asNumber(value)),
    footerKey: 'store_name',
    footerLabel: 'Tienda',
    footerTransform: (value) => String(value || '—'),
    detailKeys: [
      {
        key: 'location_name',
        label: 'Ubicación',
        icon: 'map-pin',
        transform: (value) => String(value || '—'),
      },
      {
        key: 'quantity',
        label: 'Total',
        transform: (_value, item) => this.quantityDisplay(item),
      },
      {
        key: 'reserved_quantity',
        label: 'Reservado',
        transform: (value) => String(this.asNumber(value)),
      },
    ],
  };

  // switchMap: a late answer of a previous filter never overwrites the current.
  private readonly reloadList$ = new Subject<void>();
  private readonly reloadSummary$ = new Subject<void>();
  private filterOptionsRequested = false;

  constructor() {
    this.reloadList$
      .pipe(
        switchMap(() =>
          this.service
            .getStockLevels({
              ...this.filterQuery(),
              ...this.sort(),
              page: this.page(),
              limit: this.limit(),
            })
            .pipe(
              map((res) => ({ res, err: null as unknown })),
              catchError((err: unknown) => of({ res: null, err })),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ res, err }) => {
        if (!res) {
          console.error('[OrgStockLevels] load failed', err);
          this.items.set([]);
          this.total.set(0);
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudo cargar el stock.'),
          );
          this.loading.set(false);
          return;
        }

        this.total.set(res.meta?.total ?? res.data?.length ?? 0);
        // The inventory shrank while paging: show the last page that exists.
        if (this.page() > this.totalPages()) {
          this.page.set(this.totalPages());
          this.loadList();
          return;
        }
        this.items.set(res.data ?? []);
        this.loading.set(false);
      });

    this.reloadSummary$
      .pipe(
        switchMap(() =>
          this.service.getStockLevelsSummary(this.filterQuery()).pipe(
            map((res) => res.data),
            catchError((err: unknown) => {
              console.error('[OrgStockLevels] summary failed', err);
              return of(null);
            }),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((summary) => this.summary.set(summary));

    this.reload();
  }

  // ─── Data loading ────────────────────────────────────────────────────────
  private filterQuery(): OrgStockLevelQuery {
    return {
      store_id: this.storeFilter() ?? undefined,
      location_id: this.locationFilter() ?? undefined,
      search: this.searchTerm().trim() || undefined,
      only_out_of_stock: this.onlyOutOfStock() || undefined,
    };
  }

  private loadList(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.reloadList$.next();
  }

  /** Loaded once; a failed load is repeated on the next reload. */
  private loadFilterOptions(): void {
    if (this.filterOptionsRequested) return;
    this.filterOptionsRequested = true;
    this.service
      .getStockLevelFilterOptions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.filterOptions.set(res.data),
        error: (err) => {
          this.filterOptionsRequested = false;
          console.error('[OrgStockLevels] filter options failed', err);
        },
      });
  }

  /** Filters changed: first page and new totals. */
  private reload(): void {
    this.loadFilterOptions();
    this.page.set(1);
    this.loadList();
    this.reloadSummary$.next();
  }

  // ─── Event handlers ──────────────────────────────────────────────────────
  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.reload();
  }

  onFilterChange(values: FilterValues): void {
    const storeId = this.parseIdValue(values['store_id']);
    let locationId = this.parseIdValue(values['location_id']);

    // A location of another store would leave the list empty with no reason.
    const location = this.filterOptions().locations.find(
      (l) => l.id === locationId,
    );
    if (storeId != null && location && location.store_id !== storeId) {
      locationId = null;
      values = { ...values, location_id: '' };
    }

    this.filterValues.set(values);
    this.storeFilter.set(storeId);
    this.locationFilter.set(locationId);
    this.onlyOutOfStock.set(values['only_out_of_stock'] === 'true');
    this.reload();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.storeFilter.set(null);
    this.locationFilter.set(null);
    this.onlyOutOfStock.set(false);
    this.filterValues.set({});
    this.reload();
  }

  changePage(page: number): void {
    this.page.set(page);
    this.loadList();
  }

  onSort(event: { column: string; direction: 'asc' | 'desc' | null }): void {
    const sortable =
      event.column === 'product_name' || event.column === 'store_name';
    this.sort.set(
      event.direction && sortable
        ? {
            sort_by: event.column as OrgStockLevelQuery['sort_by'],
            sort_order: event.direction,
          }
        : {},
    );
    this.page.set(1);
    this.loadList();
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /**
   * Modelo B: ingredients display the sealed unit count (e.g. "9") instead of
   * the raw total in minimum units (e.g. 9680 ml). When the open container has
   * a remainder, a discreet "(+1 abierto)" hint is appended. Non-ingredients
   * (sealed_units == null) fall back to the raw quantity unchanged.
   */
  quantityDisplay(item?: OrgStockLevelRow): string {
    if (item?.sealed_units != null) {
      const sealed = this.asNumber(item.sealed_units);
      const open = this.asNumber(item.open_remaining);
      return open > 0 ? `${sealed} (+1 abierto)` : `${sealed}`;
    }
    return String(this.asNumber(item?.quantity));
  }

  private asNumber(v: number | string | undefined | null): number {
    if (v === null || v === undefined) return 0;
    return typeof v === 'number' ? v : Number(v) || 0;
  }

  private parseIdValue(raw: string | string[] | null | undefined): number | null {
    if (raw == null) return null;
    if (Array.isArray(raw)) {
      const first = raw[0];
      if (!first) return null;
      const n = Number(first);
      return isNaN(n) ? null : n;
    }
    if (raw === '') return null;
    const n = Number(raw);
    return isNaN(n) ? null : n;
  }
}
