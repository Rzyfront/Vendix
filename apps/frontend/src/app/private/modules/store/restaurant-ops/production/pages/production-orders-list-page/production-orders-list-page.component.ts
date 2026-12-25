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
import { firstValueFrom } from 'rxjs';

import {
  ButtonComponent,
  CardComponent,
  DialogService,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  ListSearchBarComponent,
  ItemListCardConfig,
  ModalComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../../shared/components/index';

import {
  ProductionOrder,
  ProductionOrderStatus,
  ProductionOrderStats,
} from '../../interfaces';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from '../../services';
import { productionErrorMessage } from '../../utils/production-action-guard.util';
import { formatYieldQuantity } from '../../services/yield-unit.util';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatStockWarningSummary } from '../../../../../../../core/utils/stock-shortage.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlOneOf,
} from '../../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

type StatusFilter = 'all' | ProductionOrderStatus;

const LIST_URL: ListUrlConfig = {
  path: '/admin/restaurant-ops/production',
  rules: { status: urlOneOf(['draft', 'in_progress', 'completed', 'cancelled']) },
};

@Component({
  selector: 'app-production-orders-list-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ModalComponent,
    ButtonComponent,
  ],
  templateUrl: './production-orders-list-page.component.html',
  styleUrl: './production-orders-list-page.component.scss',
})
export class ProductionOrdersListPageComponent implements OnInit {
  private readonly productionService = inject(ProductionOrdersService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly router = inject(Router);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sse = inject(ProductionSseService);
  private readonly settings = inject(StoreSettingsFacade);
  /** Production session of the day of the current user (QUI-1098). */
  private readonly productionSession = inject(ProductionSessionService);

  /** QUI-1098: «Producción activa» is resolving the session (blocks double clicks). */
  readonly openingActive = signal(false);
  /** QUI-1098: plant choice before opening the session (store with 2+ plants). */
  readonly plantPickOpen = signal(false);
  readonly plantPickId = signal<number | null>(null);
  readonly plants = this.productionSession.plants;

  readonly orders = signal<ProductionOrder[]>([]);
  readonly stats = signal<ProductionOrderStats>({
    draft: 0,
    in_progress: 0,
    completed: 0,
    cancelled: 0,
    total: 0,
    produced_today: 0,
    produced_week: 0,
    produced_month: 0,
  });

  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);
  /** Id of the order whose transition (start/complete/cancel) is in flight. */
  readonly processingId = signal<number | null>(null);

  readonly searchTerm = signal('');
  readonly statusFilter = signal<StatusFilter>('all');
  filterValues: FilterValues = {};

  readonly totalPages = computed(() =>
    Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'draft', label: 'En espera' },
        { value: 'in_progress', label: 'En producción' },
        { value: 'completed', label: 'Finalizada' },
        { value: 'cancelled', label: 'Cancelada' },
      ],
    },
  ];

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Nueva Producción',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ]);

  readonly tableColumns: TableColumn[] = [
    {
      key: 'product',
      label: 'Producto',
      sortable: false,
      priority: 1,
      transform: (_: unknown, row: ProductionOrder) =>
        row.product?.name
        ? ProductionOrdersService.displayName(row.product.name, row.product_variant?.name)
        : `Producción #${row.id}`,
    },
    {
      key: 'sale_order_number',
      label: 'Origen',
      sortable: false,
      priority: 2,
      transform: (_: unknown, row: ProductionOrder) => this.sourceLabel(row),
    },
    {
      key: 'planned_qty',
      label: 'Planeado',
      sortable: true,
      priority: 2,
      transform: (value: number | string | null, row: ProductionOrder) =>
        formatYieldQuantity(value, row.recipe?.yield_unit, this.formatNumber(value)),
    },
    {
      key: 'produced_qty',
      label: 'Producido',
      sortable: true,
      priority: 2,
      transform: (value: number | string | null | undefined, row: ProductionOrder) => {
        if (value == null) return '—';
        return formatYieldQuantity(value, row.recipe?.yield_unit, this.formatNumber(value));
      },
    },
    {
      key: 'status',
      label: 'Estado',
      priority: 1,
      sortable: true,
      transform: (value: ProductionOrderStatus) =>
        ProductionOrdersService.statusLabel(value),
      badge: true,
      badgeConfig: { type: 'status' },
    },
    {
      key: 'created_at',
      label: 'Creada',
      sortable: true,
      priority: 3,
      transform: (value: string | Date | null | undefined) =>
        value ? this.storeDay(value) : '—',
    },
    {
      key: 'produced_at',
      label: 'Producida',
      sortable: true,
      priority: 3,
      transform: (value: string | Date | null | undefined) =>
        value ? this.storeDay(value) : '—',
    },
  ];

  readonly tableActions = computed<TableAction[]>(() => {
    // Read the processing signal so actions recompute (and re-disable) while
    // a transition is in flight, keeping the row inert until it resolves.
    const busyId = this.processingId();
    const isBusy = (item: ProductionOrder) => busyId === item.id;
    return [
      {
        label: 'Crear receta',
        icon: 'alert-triangle',
        variant: 'secondary',
        show: (item: ProductionOrder) =>
          item.production_recipe_state === 'missing' ||
          item.production_recipe_state === 'inactive',
        action: (item: ProductionOrder) => this.openCreateRecipe(item),
      },
      {
        label: 'Iniciar',
        icon: 'play',
        variant: 'primary',
        show: (item: ProductionOrder) => item.status === 'draft',
        disabled: (item: ProductionOrder) => isBusy(item),
        action: (item: ProductionOrder) => this.startOrder(item),
      },
      {
        label: 'Completar',
        icon: 'check',
        variant: 'primary',
        show: (item: ProductionOrder) =>
          item.status === 'draft' || item.status === 'in_progress',
        disabled: (item: ProductionOrder) => isBusy(item),
        action: (item: ProductionOrder) => this.completeOrder(item),
      },
      {
        label: 'Cancelar',
        icon: 'x',
        variant: 'danger',
        show: (item: ProductionOrder) =>
          item.status === 'draft' || item.status === 'in_progress',
        disabled: (item: ProductionOrder) => isBusy(item),
        action: (item: ProductionOrder) => this.cancelOrder(item),
      },
    ];
  });

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product',
    titleTransform: (row: ProductionOrder) =>
      row.product?.name
        ? ProductionOrdersService.displayName(row.product.name, row.product_variant?.name)
        : `Producción #${row.id}`,
    subtitleKey: 'planned_qty',
    subtitleTransform: (row: ProductionOrder) =>
      formatYieldQuantity(row.planned_qty, row.recipe?.yield_unit, this.formatNumber(row.planned_qty)),
    avatarFallbackIcon: 'flame',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: ProductionOrderStatus) =>
      ProductionOrdersService.statusLabel(val),
    detailKeys: [
      {
        key: 'sale_order_number',
        label: 'Origen',
        icon: 'shopping-bag',
        transform: (_: unknown, row?: ProductionOrder) =>
          row ? this.sourceLabel(row) : '—',
      },
      {
        key: 'produced_qty',
        label: 'Producido',
        icon: 'package',
        transform: (v: number | string | null | undefined, row?: ProductionOrder) => {
          if (v == null) return '—';
          return formatYieldQuantity(v, row?.recipe?.yield_unit, this.formatNumber(v));
        },
      },
      {
        key: 'created_at',
        label: 'Creada',
        icon: 'clock',
        transform: (v: string | Date | null | undefined) =>
          v ? this.storeDay(v) : '—',
      },
    ],
  };

  /**
   * `created_at` / `produced_at` are instants: show the calendar day in the
   * store's timezone (an order created 17/11 23:01 Bogotá is the 17th, not
   * the UTC 18th).
   */
  private storeDay(value: string | Date): string {
    return formatPanelDateTime(value, this.settings.timezone(), {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }

  openCreateRecipe(order: ProductionOrder): void {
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

  ngOnInit(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.searchTerm.set(search);
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page }));
    this.loadOrders();
    this.loadStats();
    // Another screen (or device) moved an order: refresh without a spinner.
    this.sse.listen(this.destroyRef, () => {
      this.loadOrders(true);
      this.loadStats();
    });
  }

  loadOrders(silent = false): void {
    if (!silent) this.isLoading.set(true);

    const query: Record<string, unknown> = {
      page: this.filters().page,
      limit: this.filters().limit,
    };

    if (this.searchTerm()) {
      query['search'] = this.searchTerm();
    }
    if (this.statusFilter() !== 'all') {
      query['status'] = this.statusFilter();
    }

    this.productionService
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
          this.orders.set(data);
          this.totalItems.set(
            response.meta?.total ?? data.length,
          );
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

  private loadStats(): void {
    this.productionService
      .getStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => this.stats.set(data),
        error: () => {
          // Stats are non-critical — silently ignore.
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
    const raw = values['status'] as string | undefined;
    if (raw === 'draft' || raw === 'in_progress' || raw === 'completed' || raw === 'cancelled') {
      this.statusFilter.set(raw);
    } else {
      this.statusFilter.set('all');
    }
  }

  /** Búsqueda, filtros y página en la URL: sobreviven a abrir un registro y volver. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.filters().page,
      values: this.filterValues,
    });
    this.loadOrders();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.statusFilter.set('all');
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
        this.createOrder();
        break;
      case 'day':
        this.router.navigate(['/admin/restaurant-ops/production/day']);
        break;
      case 'active':
        void this.openActiveProduction();
        break;
      case 'refresh':
        this.loadOrders();
        this.loadStats();
        break;
    }
  }

  /**
   * QUI-1098 «Producción activa»: with the session of the day open it goes
   * straight to the board; without it, it opens the session like «Iniciar
   * producción del día» (idempotent on the server, an expired one is closed
   * first) and then enters. With 2+ plants the operator confirms the plant
   * first (preselected like the session bar), never skipping that choice.
   */
  async openActiveProduction(): Promise<void> {
    if (this.openingActive() || this.plantPickOpen()) return;
    this.openingActive.set(true);
    this.productionSession.useSite('kitchen');
    try {
      await firstValueFrom(this.productionSession.refresh());
    } catch (err) {
      this.openingActive.set(false);
      this.toastService.error(
        productionErrorMessage(err, 'No se pudo consultar tu sesión de producción'),
      );
      return;
    }
    if (this.productionSession.canProduce()) {
      this.openingActive.set(false);
      this.goToActiveBoard();
      return;
    }
    if (this.plants().length > 1) {
      this.plantPickId.set(this.productionSession.startPlantId());
      this.plantPickOpen.set(true);
      return;
    }
    this.startSessionAndEnter();
  }

  pickPlant(event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    this.plantPickId.set(Number.isFinite(value) && value > 0 ? value : null);
  }

  confirmPlantPick(): void {
    const plantId = this.plantPickId();
    if (plantId == null) {
      this.toastService.warning('Elige la planta en la que vas a producir');
      return;
    }
    this.productionSession.selectPlant(plantId);
    this.plantPickOpen.set(false);
    this.startSessionAndEnter();
  }

  /** Closing the modal (X / Escape) cancels; a close after confirming is ignored. */
  onPlantPickOpenChange(open: boolean): void {
    if (!open && this.plantPickOpen()) this.cancelPlantPick();
  }

  cancelPlantPick(): void {
    this.plantPickOpen.set(false);
    this.openingActive.set(false);
  }

  private startSessionAndEnter(): void {
    this.productionSession
      .start('kitchen')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.openingActive.set(false);
          this.toastService.success('Sesión de producción iniciada');
          this.goToActiveBoard();
        },
        error: (err: unknown) => {
          this.openingActive.set(false);
          this.toastService.error(
            productionErrorMessage(err, 'No se pudo iniciar la sesión de producción'),
          );
        },
      });
  }

  private goToActiveBoard(): void {
    void this.router.navigate(['/admin/restaurant-ops/production/active']);
  }

  onRowClick(order: ProductionOrder): void {
    this.router.navigate(['/admin/restaurant-ops/production/orders', order.id]);
  }

  /** "Venta #123" for orders born from a sale, "Manual" otherwise. */
  private sourceLabel(row: ProductionOrder): string {
    if (row.source !== 'order') return 'Manual';
    return row.sale_order_number ? `Venta ${row.sale_order_number}` : 'Venta';
  }

  createOrder(): void {
    this.router.navigate(['/admin/restaurant-ops/production/new']);
  }

  private async startOrder(order: ProductionOrder): Promise<void> {
    if (this.processingId() != null) return;
    // Coherence with complete()/cancel(): confirm before mutating.
    const ok = await this.dialogService.confirm({
      title: 'Iniciar producción',
      message: '¿Iniciar esta orden de producción?',
      confirmText: 'Iniciar',
      cancelText: 'Cancelar',
    });
    if (!ok) return;

    this.processingId.set(order.id);
    this.productionService
      .start(order.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Producción iniciada');
          this.processingId.set(null);
          this.loadOrders();
          this.loadStats();
        },
        error: (error) => {
          this.processingId.set(null);
          this.toastService.error(
            typeof error === 'string' ? error : 'Error al iniciar la producción',
          );
        },
      });
  }

  private async completeOrder(order: ProductionOrder): Promise<void> {
    if (order.source === 'order') {
      // Linked to a sale (T13): the quantity is the purchased one, no batch rounding.
      const ok = await this.dialogService.confirm({
        title: `Completar producción de ${order.product?.name ?? `#${order.id}`}`,
        message: `Se registrará lo producido (${this.formatNumber(order.planned_qty)}) y quedará reservado para el pedido${order.sale_order_number ? ' ' + order.sale_order_number : ''}.`,
        confirmText: 'Completar',
        cancelText: 'Cancelar',
      });
      if (!ok) return;
      this.submitComplete(order, Number(order.planned_qty));
      return;
    }
    // Production always runs whole recipe batches (QUI-965): the user types
    // how many times the recipe was made and the produced units are
    // batches × yield (a recipe that yields 10 run 3 times gives 30).
    const rawYield = Number(order.recipe?.yield_quantity);
    const yieldQty = Number.isFinite(rawYield) && rawYield > 0 ? rawYield : 1;
    const unit = order.recipe?.yield_unit ?? 'unidades';
    const plannedBatches = Math.max(
      1,
      Math.round(Number(order.planned_qty) / yieldQty),
    );
    this.dialogService
      .prompt({
        title: `Completar producción de ${order.product?.name ?? `#${order.id}`}`,
        message: `Indica cuántas tandas de la receta se hicieron (cada tanda rinde ${formatYieldQuantity(yieldQty, unit, this.formatNumber(yieldQty))}; planeado: ${formatYieldQuantity(order.planned_qty, unit, this.formatNumber(order.planned_qty))}). Al confirmar, se descuentan los insumos de la receta multiplicados por las tandas y se suma el stock del producto terminado.`,
        placeholder: 'Número de tandas',
        defaultValue: String(plannedBatches),
        confirmText: 'Completar y registrar stock',
        cancelText: 'Cancelar',
        inputType: 'number',
      })
      .then((value) => {
        if (value == null) return;
        const batches = Number(value);
        if (!Number.isInteger(batches) || batches < 1) {
          this.toastService.error(
            'Las tandas deben ser un número entero mayor o igual a 1',
          );
          return;
        }
        this.submitComplete(order, batches * yieldQty);
      });
  }

  private submitComplete(order: ProductionOrder, produced: number): void {
    this.processingId.set(order.id);
    this.productionService
      .complete(order.id, { produced_qty: produced })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (completed) => {
          this.toastService.success(
            'Producción completada: stock generado y consumos registrados',
          );
          if (completed?.stock_warnings?.length) {
            this.toastService.warning(
              formatStockWarningSummary(completed.stock_warnings),
            );
          }
          this.processingId.set(null);
          this.loadOrders();
          this.loadStats();
        },
        error: (error) => {
          this.processingId.set(null);
          this.toastService.error(
            typeof error === 'string'
              ? error
              : 'Error al completar la producción',
          );
        },
      });
  }

  private cancelOrder(order: ProductionOrder): void {
    this.dialogService
      .confirm({
        title: 'Cancelar producción',
        message: `¿Cancelar la producción de "${order.product?.name ?? `#${order.id}`}"? Esta acción no se puede deshacer.`,
        confirmText: 'Cancelar producción',
        cancelText: 'Volver',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.processingId.set(order.id);
        this.productionService
          .cancel(order.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toastService.success('Producción cancelada');
              this.processingId.set(null);
              this.loadOrders();
              this.loadStats();
            },
            error: (error) => {
              this.processingId.set(null);
              this.toastService.error(
                typeof error === 'string'
                  ? error
                  : 'Error al cancelar la producción',
              );
            },
          });
      });
  }

  get hasFilters(): boolean {
    return this.searchTerm().length > 0 || this.statusFilter() !== 'all';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna producción coincide con tus filtros'
      : 'Aún no tienes órdenes de producción';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Ajusta los filtros o la búsqueda para encontrar producciones.'
      : 'Crea tu primera orden de producción para generar stock de sub-recetas en lote.';
  }

  private formatNumber(value: number | string | null | undefined): string {
    if (value == null) return '0';
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return Number.isInteger(n) ? n.toString() : n.toFixed(2);
  }
}
