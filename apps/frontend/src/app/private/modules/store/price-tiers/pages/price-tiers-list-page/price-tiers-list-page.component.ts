import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  CardComponent,
  DialogService,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components/index';

import { PriceTier, PriceTierKind } from '../../interfaces';
import { PriceTiersService, PriceTierCacheService } from '../../services';
import { describePriceTierRule } from '../../utils/price-tier-rule.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

interface PriceTiersStats {
  total: number;
  active: number;
  inactive: number;
  package_units: number;
}

const LIST_URL: ListUrlConfig = {
  path: '/admin/price-tiers',
  rules: {
    is_active: urlOneOf(['true', 'false']),
    kind: urlOneOf(['customer_tier', 'sale_unit']),
  },
};

@Component({
  selector: 'app-price-tiers-list-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ImportModuleNoticeComponent,
  ],
  templateUrl: './price-tiers-list-page.component.html',
  styleUrl: './price-tiers-list-page.component.scss',
})
export class PriceTiersListPageComponent implements OnInit {
  private readonly priceTiersService = inject(PriceTiersService);
  private readonly priceTierCache = inject(PriceTierCacheService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly router = inject(Router);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly destroyRef = inject(DestroyRef);

  readonly priceTiers = signal<PriceTier[]>([]);
  readonly stats = signal<PriceTiersStats>({
    total: 0,
    active: 0,
    inactive: 0,
    package_units: 0,
  });

  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);

  readonly searchTerm = signal('');
  readonly statusFilter = signal<'all' | 'active' | 'inactive'>('all');
  /** `null` = ambos ejes. La lista de administración los muestra juntos con la
   * columna Tipo; el filtro permite aislar uno. */
  readonly kindFilter = signal<PriceTierKind | null>(null);
  filterValues: FilterValues = {};

  readonly totalPages = computed(() =>
    Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'is_active',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'true', label: 'Activas' },
        { value: 'false', label: 'Inactivas' },
      ],
    },
    {
      key: 'kind',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'customer_tier', label: 'Tarifas de cliente' },
        { value: 'sale_unit', label: 'Unidades de venta' },
      ],
    },
  ];

  /** «Importar» (importador), al final del menú. */
  protected readonly importEntry = injectImportEntry('price_tier_overrides');

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Nueva Tarifa',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
    ...(this.importEntry.visible() ? [IMPORT_MENU_ACTION] : []),
  ]);

  readonly tableColumns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'kind',
      label: 'Tipo',
      priority: 1,
      width: '150px',
      transform: (value: string | null) =>
        value === 'sale_unit' ? 'Unidad de venta' : 'Tarifa de cliente',
    },
    {
      key: 'code',
      label: 'Código',
      defaultValue: '-',
      width: '120px',
      priority: 2,
    },
    {
      key: 'discount_percentage',
      label: 'Regla de precio',
      priority: 1,
      transform: (_value: unknown, tier?: PriceTier) =>
        (tier && describePriceTierRule(tier)) ?? 'Sin ajuste',
    },
    {
      key: 'is_default',
      label: 'Por Defecto',
      priority: 3,
      transform: (value: boolean) => (value ? 'Sí' : 'No'),
    },
    {
      key: 'units_per_package',
      label: 'Empaque',
      priority: 3,
      transform: (value: number | string | null) => {
        const units = value == null ? 0 : Number(value);
        return Number.isFinite(units) && units >= 2 ? `Caja x${units}` : '—';
      },
    },
    {
      key: 'sort_order',
      label: 'Orden',
      sortable: true,
      width: '80px',
      priority: 3,
    },
    {
      key: 'is_active',
      label: 'Estado',
      priority: 1,
      transform: (value: boolean) => (value ? 'Activa' : 'Inactiva'),
      badge: true,
      badgeConfig: { type: 'status' },
    },
  ];

  readonly tableActions = computed<TableAction[]>(() => [
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      action: (item: PriceTier) => this.editTier(item),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (item: PriceTier) => this.confirmDelete(item),
    },
  ]);

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'code',
    avatarFallbackIcon: 'tag',
    avatarShape: 'square',
    badgeKey: 'is_active',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: boolean) => (val ? 'Activa' : 'Inactiva'),
    detailKeys: [
      {
        key: 'discount_percentage',
        label: 'Regla de precio',
        icon: 'percent',
        transform: (_v: unknown, tier?: PriceTier) =>
          (tier && describePriceTierRule(tier)) ?? 'Sin ajuste',
      },
      { key: 'sort_order', label: 'Orden', icon: 'arrow-up-down' },
      {
        key: 'units_per_package',
        label: 'Empaque',
        icon: 'box',
        transform: (v: number | string | null) => {
          const units = v == null ? 0 : Number(v);
          return Number.isFinite(units) && units >= 2
            ? `Caja x${units}`
            : 'Por unidad';
        },
      },
    ],
  };

  ngOnInit(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.searchTerm.set(search);
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page }));
    this.loadTiers();
  }

  loadTiers(): void {
    this.isLoading.set(true);

    const query: Record<string, unknown> = {
      page: this.filters().page,
      limit: this.filters().limit,
    };

    if (this.searchTerm()) {
      query['search'] = this.searchTerm();
    }
    if (this.statusFilter() === 'active') {
      query['is_active'] = true;
    } else if (this.statusFilter() === 'inactive') {
      query['is_active'] = false;
    }
    if (this.kindFilter()) {
      query['kind'] = this.kindFilter();
    }

    this.priceTiersService
      .listPaginated(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = response.data ?? [];
          const last = lastPageIfEmptied(data.length, response.meta?.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.priceTiers.set(data);
          this.totalItems.set(
            response.meta?.total ?? data.length,
          );
          this.recalculateStats(data);
          this.isLoading.set(false);
        },
        error: (error) => {
          this.toastService.error(
            typeof error === 'string' ? error : 'Error al cargar las tarifas',
          );
          this.isLoading.set(false);
        },
      });
  }

  private recalculateStats(list: PriceTier[]): void {
    this.stats.set({
      total: this.totalItems(),
      active: list.filter((t) => t.is_active).length,
      inactive: list.filter((t) => !t.is_active).length,
      package_units: list.filter((t) => t.is_package_unit).length,
    });
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues): void {
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  private applyFilterValues(values: FilterValues): void {
    this.filterValues = values;
    const isActiveValue = values['is_active'] as string | undefined;
    if (isActiveValue === 'true') {
      this.statusFilter.set('active');
    } else if (isActiveValue === 'false') {
      this.statusFilter.set('inactive');
    } else {
      this.statusFilter.set('all');
    }
    const kindValue = values['kind'] as PriceTierKind | '' | undefined;
    this.kindFilter.set(kindValue ? kindValue : null);
  }

  /** Búsqueda, filtros y página en la URL: sobreviven a abrir un registro y volver. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.filters().page,
      values: this.filterValues,
    });
    this.loadTiers();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.statusFilter.set('all');
    this.kindFilter.set(null);
    this.filterValues = {};
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.createTier();
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
      case 'refresh':
        this.loadTiers();
        break;
    }
  }

  createTier(): void {
    this.router.navigate(['/admin/price-tiers/new']);
  }

  editTier(tier: PriceTier): void {
    this.router.navigate(['/admin/price-tiers', tier.id, 'edit']);
  }

  onRowClick(tier: PriceTier): void {
    this.editTier(tier);
  }

  confirmDelete(tier: PriceTier): void {
    if (tier.is_default) {
      this.toastService.warning(
        'No puedes eliminar la tarifa por defecto. Marca otra tarifa como predeterminada primero.',
      );
      return;
    }
    this.dialogService
      .confirm({
        title: 'Eliminar Tarifa',
        message: `¿Eliminar "${tier.name}"? Esta acción se puede revertir desde la vista de tarifas eliminadas.`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (confirmed) {
          this.deleteTier(tier);
        }
      });
  }

  private deleteTier(tier: PriceTier): void {
    this.priceTiersService
      .remove(tier.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Tarifa eliminada correctamente');
          this.priceTierCache.invalidate();
          this.loadTiers();
        },
        error: (error) => {
          this.toastService.error(
            typeof error === 'string' ? error : 'Error al eliminar la tarifa',
          );
        },
      });
  }

  get hasFilters(): boolean {
    return this.searchTerm().length > 0 || this.statusFilter() !== 'all';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna tarifa coincide con tus filtros'
      : 'No tienes tarifas registradas';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Ajusta los filtros o la búsqueda para encontrar tarifas.'
      : 'Crea tu primera tarifa para empezar a aplicar precios diferenciados.';
  }
}
