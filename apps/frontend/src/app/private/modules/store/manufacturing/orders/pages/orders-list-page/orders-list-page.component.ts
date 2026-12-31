import { Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { Params, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import {
  CardComponent,
  DialogService,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  ModalComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatDateOnlyUTC, formatPanelDateTime } from '../../../../../../../shared/utils/date.util';

import {
  ManufacturingOrderStatus,
  ORDER_STATUS_COLORS,
  ORDER_STATUS_LABELS,
  ProductionListOrder,
  ProductionListQuery,
  ProductionListSite,
  ProductionOrigin,
} from '../../../interfaces';
import {
  ALL_PLANTS,
  ManufacturingFormulasService,
  ManufacturingOrdersService,
  SessionPlantSelection,
  resolveOrdersEntry,
} from '../../../services';
import type { ProductionSession } from '../../../../restaurant-ops/production/interfaces/production-session.interface';
import { ProductionOrdersService } from '../../../../restaurant-ops/production/services/production-orders.service';
import { ProductionSessionService } from '../../../../restaurant-ops/production/services/production-session.service';
import { ProductionSseService } from '../../../../restaurant-ops/production/services/production-sse.service';
import { formatYieldQuantity } from '../../../../restaurant-ops/production/services/yield-unit.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlDate,
  urlId,
  urlOneOf,
} from '../../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';
import { PlantPickerComponent } from '../../components/plant-picker/plant-picker.component';
import { KitchenOrderActions } from '../../services/kitchen-order-actions';
import {
  PRODUCE_PERMISSIONS,
  SITE_ROUTES,
  formatQuantity,
  originLabel,
  productionSites,
} from '../../utils/orders-list.util';

const STATUSES = Object.keys(ORDER_STATUS_LABELS) as ManufacturingOrderStatus[];
const ORIGINS: readonly ProductionOrigin[] = ['order', 'stock'];
const anyId = urlId();

const LIST_URL: ListUrlConfig = {
  path: '/admin/manufacturing/orders',
  rules: {
    status: urlOneOf(STATUSES),
    product_id: urlId(),
    origin: urlOneOf(ORIGINS),
    // QUI-1065: mismo nombre que la sesión de producción.
    plant_id: { accepts: (value) => value === ALL_PLANTS || anyId.accepts(value) },
    due_start: urlDate(),
    due_end: urlDate(),
  },
};

const isKitchen = (row: ProductionListOrder) => row.site === 'kitchen';
const isOpenKitchen = (row: ProductionListOrder) =>
  isKitchen(row) && (row.status === 'draft' || row.status === 'in_progress');

/**
 * QUI-1532 — the one list of production orders, kitchen and plant together.
 * With several active plants the plant is chosen first (like the KDS station):
 * that opens the production session in it and filters the list.
 */
@Component({
  selector: 'app-manufacturing-orders-list-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    CardComponent,
    IconComponent,
    ListSearchBarComponent,
    ModalComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    PlantPickerComponent,
  ],
  providers: [KitchenOrderActions],
  templateUrl: './orders-list-page.component.html',
})
export class OrdersListPageComponent implements OnInit {
  private readonly ordersService = inject(ManufacturingOrdersService);
  private readonly formulasService = inject(ManufacturingFormulasService);
  private readonly session = inject(ProductionSessionService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toastService = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sse = inject(ProductionSseService);
  private readonly kitchen = inject(KitchenOrderActions);

  /** `loading` until the plants are known: neither list nor picker flashes. */
  readonly view = signal<'loading' | 'choose' | 'list'>('loading');
  readonly plants = this.session.plants;
  /** Plant the list is filtered by; `all` = every plant; null = nothing to choose. */
  readonly plant = signal<SessionPlantSelection>(null);
  /** The session is being opened or closed. */
  readonly switching = signal(false);
  /** Board to open once the plant is chosen («Producción activa» without session). */
  private boardAfterPick: ProductionListSite | null = null;

  readonly sites = computed(() =>
    productionSites(this.auth.storeIndustries(), (p) => this.auth.hasPermission(p)),
  );
  /** Store with kitchen and plant: «Nueva orden» asks which one. */
  readonly choosingSite = signal(false);
  readonly siteOptions: ReadonlyArray<{ site: ProductionListSite; icon: string; label: string }> = [
    { site: 'plant', icon: 'factory', label: 'Con una fórmula' },
    { site: 'kitchen', icon: 'chef-hat', label: 'Con una receta de cocina' },
  ];

  readonly orders = signal<ProductionListOrder[]>([]);
  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);

  readonly searchTerm = signal('');
  readonly statusFilter = signal<ManufacturingOrderStatus | null>(null);
  readonly productFilter = signal<number | null>(null);
  readonly originFilter = signal<ProductionOrigin | null>(null);
  readonly dateFrom = signal<string | null>(null);
  readonly dateTo = signal<string | null>(null);
  /** Filters of the bar. The plant is not one of them: it has its own entry. */
  filterValues: FilterValues = {};

  private readonly productOptions = signal<{ value: string; label: string }[]>([]);

  readonly totalPages = computed(
    () => Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );
  readonly hasFilters = computed(
    () =>
      this.searchTerm().length > 0 ||
      this.statusFilter() !== null ||
      this.productFilter() !== null ||
      this.originFilter() !== null ||
      this.dateFrom() !== null ||
      this.dateTo() !== null,
  );

  readonly subtitle = computed(() => {
    const plant = this.plant();
    if (this.view() !== 'list' || plant == null) return 'Planea, lanza y completa tu producción';
    if (plant === ALL_PLANTS) return 'Todas las plantas';
    return `Planta: ${this.plants().find((p) => p.id === plant)?.name ?? `#${plant}`}`;
  });

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    if (this.view() !== 'list') return [];
    const sites = this.sites();
    const busy = this.switching();
    const day = (site: ProductionListSite, label: string): StickyHeaderActionButton => ({
      id: `day:${site}`,
      label,
      icon: 'clipboard-list',
      variant: 'outline',
    });
    return [
      ...(this.plants().length > 1
        ? [
            {
              id: 'change-plant',
              label: 'Cambiar de planta',
              icon: 'arrow-left-right',
              variant: 'outline' as const,
              disabled: busy,
            },
          ]
        : []),
      ...(sites.length > 1
        ? [day('kitchen', 'Lista de cocina'), day('plant', 'Lista de planta')]
        : [
            {
              id: `active:${sites[0]}`,
              label: 'Producción activa',
              icon: 'timer',
              variant: 'outline' as const,
              loading: busy,
              disabled: busy,
            },
            day(sites[0], 'Lista de producción'),
          ]),
      { id: 'create', label: 'Nueva orden', icon: 'plus', variant: 'primary' },
    ];
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        ...STATUSES.map((s) => ({ value: s, label: ORDER_STATUS_LABELS[s] })),
      ],
    },
    {
      key: 'product_id',
      label: 'Producto',
      type: 'select',
      options: [{ value: '', label: 'Todos' }, ...this.productOptions()],
    },
    {
      key: 'origin',
      label: 'Origen',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'order', label: 'Pedidos' },
        { value: 'stock', label: 'Almacén' },
      ],
    },
    {
      key: 'due',
      label: 'Fecha de creación',
      type: 'date-range',
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
      showPresets: true,
    },
  ]);

  readonly dropdownActions: DropdownAction[] = [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    { label: 'Nueva orden', icon: 'plus', action: 'create', variant: 'primary' },
  ];

  readonly tableColumns: TableColumn[] = [
    {
      key: 'order_number',
      label: 'Orden',
      priority: 1,
      transform: (_: unknown, row: ProductionListOrder) => this.orderLabel(row),
    },
    {
      key: 'product',
      label: 'Producto',
      priority: 1,
      transform: (_: unknown, row: ProductionListOrder) => this.productLabel(row),
    },
    {
      key: 'planned_qty',
      label: 'Cantidad',
      priority: 2,
      transform: (v: number | string, row: ProductionListOrder) => this.quantity(v, row),
    },
    {
      key: 'produced_qty',
      label: 'Producido',
      priority: 3,
      transform: (v: number | string | null | undefined, row: ProductionListOrder) =>
        v == null ? '—' : this.quantity(v, row),
    },
    {
      key: 'plant',
      label: 'Planta',
      priority: 2,
      transform: (_: unknown, row: ProductionListOrder) => this.plantLabel(row),
    },
    {
      key: 'sale_order',
      label: 'Origen',
      priority: 2,
      transform: (_: unknown, row: ProductionListOrder) => originLabel(row),
    },
    {
      key: 'due_date',
      label: 'Entrega',
      priority: 3,
      transform: (v: string | Date | null | undefined) => (v ? formatDateOnlyUTC(v) : '—'),
    },
    {
      key: 'created_at',
      label: 'Creada',
      priority: 3,
      transform: (v: string | Date) => this.storeDay(v),
    },
    {
      key: 'status',
      label: 'Estado',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (v: ManufacturingOrderStatus) => ORDER_STATUS_COLORS[v],
      },
      transform: (v: ManufacturingOrderStatus) => ORDER_STATUS_LABELS[v] ?? String(v),
    },
  ];

  /** Kitchen orders are worked from the row, as always; plant ones from their detail. */
  readonly tableActions = computed<TableAction[] | undefined>(() => {
    if (!this.sites().includes('kitchen')) return undefined;
    const busyId = this.kitchen.processingId();
    const disabled = (row: ProductionListOrder) => busyId === row.id;
    const reload = () => this.loadOrders();
    return [
      {
        label: 'Crear receta',
        icon: 'alert-triangle',
        variant: 'secondary',
        show: (row: ProductionListOrder) =>
          isKitchen(row) &&
          (row.production_recipe_state === 'missing' || row.production_recipe_state === 'inactive'),
        action: (row: ProductionListOrder) => this.openCreateRecipe(row),
      },
      {
        label: 'Iniciar',
        icon: 'play',
        variant: 'primary',
        show: (row: ProductionListOrder) => isKitchen(row) && row.status === 'draft',
        disabled,
        action: (row: ProductionListOrder) => void this.kitchen.start(row, reload),
      },
      {
        label: 'Completar',
        icon: 'check',
        variant: 'primary',
        show: isOpenKitchen,
        disabled,
        action: (row: ProductionListOrder) => void this.kitchen.complete(row, reload),
      },
      {
        label: 'Cancelar',
        icon: 'x',
        variant: 'danger',
        show: isOpenKitchen,
        disabled,
        action: (row: ProductionListOrder) => void this.kitchen.cancel(row, reload),
      },
    ];
  });

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product',
    titleTransform: (row: ProductionListOrder) => this.productLabel(row),
    subtitleKey: 'order_number',
    subtitleTransform: (row: ProductionListOrder) => this.orderLabel(row),
    avatarFallbackIcon: 'factory',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorFn: (v: ManufacturingOrderStatus) => ORDER_STATUS_COLORS[v],
    },
    badgeTransform: (v: ManufacturingOrderStatus) => ORDER_STATUS_LABELS[v] ?? String(v),
    detailKeys: [
      {
        key: 'planned_qty',
        label: 'Cantidad',
        icon: 'package',
        transform: (v: number | string, row?: ProductionListOrder) =>
          row ? this.quantity(v, row) : formatQuantity(v),
      },
      {
        key: 'plant',
        label: 'Planta',
        icon: 'factory',
        transform: (_: unknown, row?: ProductionListOrder) => (row ? this.plantLabel(row) : '—'),
      },
      {
        key: 'sale_order',
        label: 'Origen',
        icon: 'shopping-bag',
        transform: (_: unknown, row?: ProductionListOrder) => (row ? originLabel(row) : '—'),
      },
      {
        key: 'due_date',
        label: 'Entrega',
        icon: 'clock',
        transform: (v: string | Date | null | undefined) => (v ? formatDateOnlyUTC(v) : '—'),
      },
    ],
  };

  ngOnInit(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    const { plant_id: fromLink, ...filterValues } = values;
    this.searchTerm.set(search);
    this.applyFilterValues(filterValues);
    this.filters.update((f) => ({ ...f, page }));
    this.loadProductOptions();
    // Another screen (or device) moved an order: refresh without a spinner.
    this.sse.listen(
      this.destroyRef,
      () => {
        if (this.view() === 'list') this.loadOrders(true);
      },
      undefined,
      this.sites().includes('kitchen') ? 'restaurant' : 'manufacturing',
    );
    this.session
      .refresh()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) =>
          this.enter(
            fromLink as string | undefined,
            session?.state === 'active' ? session.plant_id : null,
          ),
        error: (error: unknown) => {
          // Without the plants the list still works, unfiltered.
          this.toastService.error(
            typeof error === 'string' ? error : 'No se pudieron cargar las plantas',
          );
          this.openList(null);
        },
      });
  }

  private enter(fromLink: string | undefined, sessionPlantId: number | null): void {
    const entry = resolveOrdersEntry(this.plants(), fromLink, sessionPlantId);
    if (entry === 'choose') this.view.set('choose');
    else this.openList(entry.plant, String(entry.plant ?? '') !== (fromLink ?? ''));
  }

  private openList(plant: SessionPlantSelection, writeUrl = false): void {
    this.plant.set(plant);
    this.view.set('list');
    if (writeUrl) this.saveAndLoad();
    else this.loadOrders();
  }

  /** «Cambiar de planta»: back to the cards; the session changes on choosing. */
  changePlant(): void {
    this.boardAfterPick = null;
    this.view.set('choose');
  }

  async pickPlant(choice: number | typeof ALL_PLANTS): Promise<void> {
    if (this.switching()) return;
    const board = this.boardAfterPick;
    if (choice !== ALL_PLANTS && this.canProduce()) {
      if (!(await this.openSessionIn(choice))) return;
    }
    this.boardAfterPick = null;
    if (choice !== this.plant()) this.filters.update((f) => ({ ...f, page: 1 }));
    this.openList(choice, true);
    if (board && choice !== ALL_PLANTS) this.goTo(SITE_ROUTES[board].active);
  }

  /**
   * Leaves the production session of the day open in that plant. A session open
   * in another plant is closed first, after confirming. `false` = stay here.
   */
  private async openSessionIn(plantId: number): Promise<boolean> {
    // Read again: the session may have been closed or opened in another tab.
    this.switching.set(true);
    let current: ProductionSession | null;
    try {
      current = await firstValueFrom(this.session.refresh());
    } catch (error) {
      this.toastService.error(
        typeof error === 'string' ? error : 'No se pudo consultar la sesión de producción',
      );
      return false;
    } finally {
      this.switching.set(false);
    }
    const active = current?.state === 'active' ? current : null;
    if (active?.plant_id === plantId) return true;
    if (active) {
      const ok = await this.dialog.confirm({
        title: 'Cambiar de planta',
        message: `Se cierra tu sesión de producción${active.plant ? ` en «${active.plant.name}»` : ''} y se abre una en «${this.plants().find((p) => p.id === plantId)?.name ?? ''}».`,
        confirmText: 'Cambiar',
        cancelText: 'Volver',
      });
      if (!ok) return false;
    }
    this.switching.set(true);
    try {
      if (active) await firstValueFrom(this.session.close(active.id));
      this.session.selectPlant(plantId);
      await firstValueFrom(this.session.start('plant'));
      this.toastService.success('Sesión de producción iniciada');
      return true;
    } catch (error) {
      this.toastService.error(
        typeof error === 'string' ? error : 'No se pudo iniciar la sesión de producción',
      );
      return false;
    } finally {
      this.switching.set(false);
    }
  }

  private canProduce(): boolean {
    return PRODUCE_PERMISSIONS.some((p) => this.auth.hasPermission(p));
  }

  /**
   * QUI-1098 «Producción activa»: opens the board, starting the session of the
   * day first when there is none. With several plants and none chosen, it asks.
   */
  async openActiveBoard(site: ProductionListSite): Promise<void> {
    if (this.switching()) return;
    if (this.session.canProduce() || !this.canProduce()) {
      this.goTo(SITE_ROUTES[site].active);
      return;
    }
    const plant = this.plant();
    if (this.plants().length > 1 && typeof plant !== 'number') {
      this.boardAfterPick = site;
      this.view.set('choose');
      return;
    }
    this.switching.set(true);
    try {
      if (typeof plant === 'number') this.session.selectPlant(plant);
      await firstValueFrom(this.session.start(site));
      this.toastService.success('Sesión de producción iniciada');
      this.goTo(SITE_ROUTES[site].active);
    } catch (error) {
      this.toastService.error(
        typeof error === 'string' ? error : 'No se pudo iniciar la sesión de producción',
      );
    } finally {
      this.switching.set(false);
    }
  }

  private loadProductOptions(): void {
    this.formulasService
      .listProducts()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) =>
          this.productOptions.set(
            rows
              .filter((p) => p.product_type !== 'service')
              .map((p) => ({ value: String(p.id), label: p.name })),
          ),
        error: () => {
          // El filtro por producto es opcional: se omite en silencio.
        },
      });
  }

  loadOrders(silent = false): void {
    if (!silent) this.isLoading.set(true);
    const query: ProductionListQuery = {
      page: this.filters().page,
      limit: this.filters().limit,
    };
    const status = this.statusFilter();
    const product = this.productFilter();
    const origin = this.originFilter();
    const plant = this.plant();
    const from = this.dateFrom();
    const to = this.dateTo();
    if (this.searchTerm()) query.search = this.searchTerm();
    if (status) query.status = status;
    if (product != null) query.product_id = product;
    if (origin) query.origin = origin;
    if (typeof plant === 'number') query.plant_id = plant;
    if (from) query.date_from = from;
    if (to) query.date_to = to;

    this.ordersService
      .listAll(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = response.data ?? [];
          const last = lastPageIfEmptied(data.length, response.meta?.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.orders.set(data);
          this.totalItems.set(response.meta?.total ?? data.length);
          this.isLoading.set(false);
        },
        error: (error) => {
          this.toastService.error(
            typeof error === 'string'
              ? error
              : 'Error al cargar las órdenes de producción',
          );
          this.isLoading.set(false);
        },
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
    const status = values['status'] as ManufacturingOrderStatus | undefined;
    this.statusFilter.set(status && STATUSES.includes(status) ? status : null);
    const product = Number(values['product_id']);
    this.productFilter.set(Number.isFinite(product) && product > 0 ? product : null);
    const origin = values['origin'] as ProductionOrigin | undefined;
    this.originFilter.set(origin && ORIGINS.includes(origin) ? origin : null);
    this.dateFrom.set((values['due_start'] as string | undefined) || null);
    this.dateTo.set((values['due_end'] as string | undefined) || null);
  }

  /** Búsqueda, filtros, planta y página en la URL: sobreviven a abrir un registro y volver. */
  private saveAndLoad(): void {
    const plant = this.plant();
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.filters().page,
      values: { ...this.filterValues, ...(plant != null ? { plant_id: String(plant) } : {}) },
    });
    this.loadOrders();
  }

  /** The plant stays: it is where the person works, not a filter. */
  clearFilters(): void {
    this.searchTerm.set('');
    this.applyFilterValues({});
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    const [id, site] = action.split(':') as [string, ProductionListSite | undefined];
    if (id === 'create') this.createOrder();
    if (id === 'refresh') this.loadOrders();
    if (id === 'change-plant') this.changePlant();
    if (id === 'day' && site) this.goTo(SITE_ROUTES[site].day);
    if (id === 'active' && site) void this.openActiveBoard(site);
  }

  onRowClick(order: ProductionListOrder): void {
    void this.router.navigate([SITE_ROUTES[order.site].detail, order.id]);
  }

  createOrder(): void {
    const sites = this.sites();
    if (sites.length > 1) this.choosingSite.set(true);
    else this.createIn(sites[0]);
  }

  createIn(site: ProductionListSite): void {
    this.choosingSite.set(false);
    this.goTo(SITE_ROUTES[site].create);
  }

  /** Opens a sibling screen in the plant being worked. */
  private goTo(path: string): void {
    const plant = this.plant();
    const queryParams: Params = plant != null ? { plant_id: plant } : {};
    void this.router.navigate([path], { queryParams });
  }

  private openCreateRecipe(order: ProductionListOrder): void {
    if (!order.product_id) return;
    const variantId = order.product_variant_id ?? order.product_variant?.id ?? null;
    void this.router.navigate(['/admin/restaurant-ops/recipes/new'], {
      queryParams: {
        product_id: order.product_id,
        ...(variantId != null ? { product_variant_id: variantId } : {}),
        returnUrl: this.router.url,
      },
    });
  }

  emptyTitle(): string {
    return this.hasFilters()
      ? 'Ninguna orden coincide con tus filtros'
      : 'Aún no tienes órdenes de producción';
  }

  emptyDescription(): string {
    return this.hasFilters()
      ? 'Ajusta los filtros o la búsqueda para encontrar órdenes.'
      : 'Crea la primera a partir de una fórmula o una receta.';
  }

  private orderLabel(row: ProductionListOrder): string {
    return row.order_number || `#${row.id}`;
  }

  private productLabel(row: ProductionListOrder): string {
    return ProductionOrdersService.displayName(
      row.product?.name ?? `Producto #${row.product_id}`,
      row.product_variant?.name,
    );
  }

  /** An order without plant belongs to the default one. */
  private plantLabel(row: ProductionListOrder): string {
    return row.plant?.name ?? this.plants().find((p) => p.is_default)?.name ?? '—';
  }

  private quantity(value: number | string, row: ProductionListOrder): string {
    return formatYieldQuantity(value, row.recipe?.yield_unit, formatQuantity(value));
  }

  /** `created_at` is an instant: its calendar day in the timezone of the store. */
  private storeDay(value: string | Date): string {
    return formatPanelDateTime(value, this.settings.timezone(), {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }
}
