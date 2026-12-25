import {
  Component,
  DestroyRef,
  inject,
  input,
  output,
  signal,
  OnInit,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  TableColumn,
  TableAction,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  ListSearchBarComponent,
  FilterConfig,
  FilterValues,
  DropdownAction,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
  SelectorComponent,
  SelectorOption,
  IconComponent,
  ButtonComponent,
} from '../../../../../../shared/components/index';

import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { AssignCarrierModalComponent } from '../assign-carrier-modal/assign-carrier-modal.component';
import { canAssignCarrier } from '../../utils/carrier-assignment.util';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { formatStoreDate } from '../../../../../../shared/utils/date.util';
import {
  DispatchRoute,
  DispatchRouteStatus,
} from '../../interfaces/planilla.interface';
import { initialPageSize, pageSizeOptions } from '../../../../../../shared/utils/panel-reading.util';

const STATUS_LABELS: Record<DispatchRouteStatus, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En ruta',
  closed: 'Cerrada',
  voided: 'Anulada',
};

// Custom-badge colorMap: TableComponent/ItemListComponent resolve these to
// INLINE styles (soft background + solid text + faint border), so values MUST be
// 7-char hex colors — Tailwind class strings produce invalid inline styles and
// render colorless badges. Semantic, WCAG-AA-friendly status palette.
const STATUS_COLORS: Record<string, string> = {
  draft: '#6b7280', // gray-500 — sin despachar
  dispatched: '#2563eb', // blue-600 — despachada
  in_transit: '#4f46e5', // indigo-600 — en ruta
  closed: '#059669', // emerald-600 — cerrada
  voided: '#dc2626', // red-600 — anulada
};

/** QUI-1331 — filtros que se conservan al abrir un detalle y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/orders/rutas',
  rules: {
    status: urlOneOf(['draft', 'dispatched', 'in_transit', 'closed', 'voided']),
    pending_close: urlOneOf(['true']),
  },
};

@Component({
  selector: 'app-planillas-list',
  standalone: true,
  imports: [
    FormsModule,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    PaginationComponent,
    EmptyStateComponent,
    CardComponent,
    SelectorComponent,
    AssignCarrierModalComponent,
    IconComponent,
    ButtonComponent,
  ],
  template: `
    <div class="md:space-y-4">
      <app-card
        [responsive]="true"
        [padding]="false"
        overflow="visible"
      >
        <!-- Search Section -->
        <app-list-search-bar
          label="Rutas"
          [total]="totalItems()"
          itemsName="rutas"
          placeholder="Buscar por número, ruta o conductor..."
          [debounceTime]="1000"
          [searchValue]="search()"
          (termChange)="onSearchChange($event)"
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          [actions]="dropdownActions"
          [isLoading]="loading()"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        />

        <!-- QUI-1124: aviso de rutas pendientes de cierre. Se ve mientras haya
             alguna (o mientras el filtro esté activo) y filtra al hacer clic. -->
        @if (pendingCloseCount() > 0 || pendingCloseOnly()) {
          <div
            class="mx-2 mt-2 md:mx-6 md:mt-4 flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 md:flex-row md:items-center md:justify-between"
            role="status"
            data-testid="pending-close-banner"
          >
            <div class="flex items-center gap-2">
              <app-icon name="alert-triangle" [size]="16" class="shrink-0 text-amber-600"></app-icon>
              <span>
                @if (pendingCloseOnly()) {
                  Mostrando solo las rutas pendientes de cierre: siguen abiertas después de su fecha planeada.
                } @else {
                  {{ pendingCloseCount() }}
                  {{ pendingCloseCount() === 1 ? 'ruta pendiente' : 'rutas pendientes' }}
                  de cierre: siguen abiertas después de su fecha planeada.
                }
              </span>
            </div>
            <app-button
              variant="outline"
              size="sm"
              data-testid="pending-close-toggle"
              (clicked)="togglePendingClose()"
            >
              {{ pendingCloseOnly() ? 'Ver todas' : 'Ver pendientes' }}
            </app-button>
          </div>
        }

        <!-- Loading State -->
        @if (loading()) {
          <div class="p-4 md:p-6 text-center">
            <div
              class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
            ></div>
            <p class="mt-2 text-text-secondary">Cargando rutas...</p>
          </div>
        }

        <!-- Empty State -->
        @if (!loading() && routes().length === 0) {
          <app-empty-state
            icon="truck"
            [title]="emptyStateTitle()"
            [description]="emptyStateDescription()"
            actionButtonText="Nueva Ruta"
            [showActionButton]="!hasFilters()"
            [showClearFilters]="hasFilters()"
            (actionClick)="create.emit()"
            (clearFiltersClick)="clearFilters()"
          ></app-empty-state>
        }

        <!-- Routes List -->
        @if (!loading() && routes().length > 0) {
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="routes()"
              [columns]="tableColumns"
              [actions]="tableActions"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              [sortable]="true"
              (rowClick)="viewDetail.emit($event)"
            ></app-responsive-data-view>

            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="totalItems()"
              [limit]="limit()"
              infoStyle="range"
              (pageChange)="goToPage($event)"
            ></app-pagination>

            <!-- Page-size selector (system app-selector) -->
            <div class="flex items-center justify-end gap-2 mt-2 text-xs text-text-secondary">
              <label for="planillas-limit" class="shrink-0">Por página:</label>
              <app-selector
                [id]="'planillas-limit'"
                size="sm"
                class="w-20"
                [options]="limitSelectorOptions"
                [ngModel]="limit()"
                (ngModelChange)="onLimitChange($event)"
              ></app-selector>
            </div>
          </div>
        }
      </app-card>

      @if (assignTarget(); as target) {
        <app-assign-carrier-modal
          [isOpen]="true"
          (isOpenChange)="!$event && assignTarget.set(null)"
          [route]="target"
          (assigned)="onCarrierAssigned()"
        />
      }
    </div>
  `,
})
export class PlanillasListComponent implements OnInit {
  private readonly service = inject(PlanillasRutasService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly listUrl = inject(ListUrlStateService);
  /** Fecha de la ruta en el día de la tienda; las guardadas solo con el día no se corren. */
  private readonly storeTimezone = inject(STORE_TIMEZONE);

  /** QUI-1124: rutas pendientes de cierre según `GET stats` (lo pasa el padre). */
  readonly pendingCloseCount = input<number>(0);

  readonly viewDetail = output<DispatchRoute>();
  readonly create = output<void>();
  readonly refresh = output<void>();

  readonly routes = signal<DispatchRoute[]>([]);
  readonly loading = signal(false);
  readonly page = signal(1);
  readonly totalPages = signal(1);
  readonly totalItems = signal(0);
  readonly search = signal('');
  readonly statusFilter = signal<DispatchRouteStatus | ''>('');
  /** QUI-1124: solo rutas abiertas con fecha planeada anterior a hoy. */
  readonly pendingCloseOnly = signal(false);
  readonly filterValues = signal<FilterValues>({});
  /** Route whose carrier is being assigned (QUI-660); null = modal closed. */
  readonly assignTarget = signal<DispatchRoute | null>(null);

  readonly limit = signal(initialPageSize(20));
  readonly limitOptions = pageSizeOptions([10, 20, 50, 100], this.limit());
  readonly limitSelectorOptions: SelectorOption[] = this.limitOptions.map(
    (n) => ({ value: n, label: String(n) }),
  );

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'draft', label: 'Borrador' },
        { value: 'dispatched', label: 'Despachada' },
        { value: 'in_transit', label: 'En ruta' },
        { value: 'closed', label: 'Cerrada' },
        { value: 'voided', label: 'Anulada' },
      ],
    },
  ];

  readonly dropdownActions: DropdownAction[] = [
    {
      label: 'Nueva Ruta',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
    {
      label: 'Refrescar',
      icon: 'refresh-cw',
      action: 'refresh',
      variant: 'outline',
    },
  ];

  readonly tableColumns: TableColumn[] = [
    {
      // Número correlativo de la ruta (PLN…). Distinto del código libre.
      key: 'route_number',
      label: 'N° ruta',
      sortable: true,
      width: '140px',
      priority: 1,
    },
    {
      // `route_code` es el código corto que el usuario captura como «Código de
      // ruta» (p. ej. RI02), no el nombre.
      key: 'route_code',
      label: 'Código',
      defaultValue: '—',
      priority: 3,
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: STATUS_COLORS,
      },
      transform: (value: DispatchRouteStatus) => this.getStatusLabel(value),
    },
    {
      key: 'driver_user',
      label: 'Conductor',
      priority: 2,
      transform: (_: any, row?: DispatchRoute) =>
        row ? this.getDriverName(row) : '—',
    },
    {
      key: 'vehicle',
      label: 'Vehículo',
      priority: 3,
      transform: (value: DispatchRoute['vehicle']) => value?.plate || '—',
    },
    {
      key: '_count',
      label: 'Paradas',
      align: 'right',
      priority: 3,
      transform: (_: any, row?: DispatchRoute) =>
        String(row?._count?.stops ?? row?.stops?.length ?? 0),
    },
    {
      key: 'total_to_collect',
      label: 'A recaudar',
      align: 'right',
      priority: 1,
      transform: (value: any) => this.formatCurrency(value),
    },
    {
      key: 'planned_date',
      label: 'Fecha',
      sortable: true,
      priority: 2,
      transform: (value: string) => (value ? formatStoreDate(value, this.storeTimezone() ?? 'America/Bogota') : '—'),
    },
  ];

  readonly tableActions: TableAction[] = [
    {
      label: 'Ver Detalle',
      icon: 'eye',
      action: (route: DispatchRoute) => this.viewDetail.emit(route),
      variant: 'secondary',
    },
    {
      label: 'Asignar a repartidor',
      icon: 'user-check',
      action: (route: DispatchRoute) => this.assignTarget.set(route),
      variant: 'ghost',
      show: (route: DispatchRoute) => canAssignCarrier(route),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'route_number',
    titleTransform: (item: DispatchRoute) => item.route_number,
    subtitleTransform: (item: DispatchRoute) =>
      item.route_code ? `Ruta ${item.route_code}` : this.getDriverName(item),
    avatarFallbackIcon: 'truck',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: STATUS_COLORS,
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    footerKey: 'total_to_collect',
    footerLabel: 'A recaudar',
    footerStyle: 'prominent',
    footerTransform: (val: any) => this.formatCurrency(val),
    detailKeys: [
      {
        key: 'driver_user',
        label: 'Conductor',
        transform: (_: any, row?: DispatchRoute) =>
          row ? this.getDriverName(row) : '—',
      },
      {
        key: 'vehicle',
        label: 'Vehículo',
        transform: (val: DispatchRoute['vehicle']) => val?.plate || '—',
      },
      {
        key: '_count',
        label: 'Paradas',
        transform: (_: any, row?: DispatchRoute) =>
          String(row?._count?.stops ?? row?.stops?.length ?? 0),
      },
      {
        key: 'planned_date',
        label: 'Fecha',
        transform: (val: any) => (val ? formatStoreDate(val, this.storeTimezone() ?? 'America/Bogota') : '—'),
      },
    ],
  };

  ngOnInit() {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    const { pending_close, ...filterValues } = values;
    this.search.set(search);
    this.page.set(page);
    this.filterValues.set(filterValues);
    this.statusFilter.set((values['status'] as DispatchRouteStatus) || '');
    this.pendingCloseOnly.set(pending_close === 'true');
    this.load();
  }

  onCarrierAssigned(): void {
    this.assignTarget.set(null);
    this.load();
  }

  load() {
    this.loading.set(true);
    this.service
      .list({
        page: this.page(),
        limit: this.limit(),
        search: this.search() || undefined,
        status: (this.statusFilter() || undefined) as DispatchRouteStatus,
        pending_close: this.pendingCloseOnly() || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const last = lastPageIfEmptied(res.data.length, res.pagination.total, this.page(), this.limit());
          if (last) {
            this.page.set(last);
            this.saveAndLoad();
            return;
          }
          this.routes.set(res.data);
          this.totalPages.set(res.pagination.totalPages);
          this.totalItems.set(res.pagination.total);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  /** Deja los filtros en la URL y recarga la lista. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.search(),
      page: this.page(),
      values: {
        ...this.filterValues(),
        pending_close: this.pendingCloseOnly() ? 'true' : null,
      },
    });
    this.load();
  }

  onSearchChange(term: string) {
    this.search.set(term);
    this.page.set(1);
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues) {
    this.filterValues.set(values);
    this.statusFilter.set((values['status'] as DispatchRouteStatus) || '');
    this.page.set(1);
    this.saveAndLoad();
  }

  /** QUI-1124: activa o quita el filtro de rutas pendientes de cierre. */
  togglePendingClose() {
    this.pendingCloseOnly.update((on) => !on);
    this.page.set(1);
    this.saveAndLoad();
  }

  clearFilters() {
    this.search.set('');
    this.statusFilter.set('');
    this.pendingCloseOnly.set(false);
    this.filterValues.set({});
    this.page.set(1);
    this.saveAndLoad();
  }

  onActionClick(action: string) {
    if (action === 'create') {
      this.create.emit();
    } else if (action === 'refresh') {
      this.refresh.emit();
    }
  }

  /**
   * Change the page size (limit) and reload the list from page 1.
   */
  onLimitChange(limit: number): void {
    this.limit.set(limit);
    this.page.set(1);
    this.saveAndLoad();
  }

  goToPage(p: number) {
    if (p < 1 || p > this.totalPages()) return;
    this.page.set(p);
    this.saveAndLoad();
  }

  hasFilters(): boolean {
    return !!(this.search() || this.statusFilter() || this.pendingCloseOnly());
  }

  emptyStateTitle(): string {
    return this.hasFilters()
      ? 'No se encontraron rutas'
      : 'No hay rutas';
  }

  emptyStateDescription(): string {
    return this.hasFilters()
      ? 'Intenta ajustar tus filtros para ver más resultados'
      : 'Comienza creando tu primera ruta.';
  }

  getDriverName(route: DispatchRoute): string {
    if (route.driver_user) {
      const name = `${route.driver_user.first_name ?? ''} ${route.driver_user.last_name ?? ''}`.trim();
      if (!name) return '—';
      // QUI-660: routes the carrier assembled from the pool vs panel routes.
      return route.is_carrier_route ? `${name} (Repartos)` : name;
    }
    if (route.external_driver_name) {
      return `${route.external_driver_name} (ext.)`;
    }
    return '—';
  }

  getStatusLabel(status: DispatchRouteStatus): string {
    return STATUS_LABELS[status] || status;
  }

  formatCurrency(value: any): string {
    const num_value =
      typeof value === 'string' ? parseFloat(value) : value || 0;
    return this.currencyService.format(num_value);
  }
}
