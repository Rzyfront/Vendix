import { Component, computed, input, output } from '@angular/core';

import {
  CardComponent,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
} from '../../../../../../../shared/components/index';
import { IMPORT_MENU_ACTION } from '../../../../../../../shared/services/import-entry';
import { ImportModuleNoticeComponent } from '../../../../../store/settings/imports/components/import-module-notice/import-module-notice.component';
import {
  OrgAdjustment,
  OrgAdjustmentStatus,
  OrgAdjustmentType,
} from '../../../interfaces/org-adjustment.interface';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

interface AdjustmentRow extends OrgAdjustment {
  computed_status: OrgAdjustmentStatus;
}

const TYPE_LABELS: Record<OrgAdjustmentType, string> = {
  damage: 'Daño',
  loss: 'Pérdida',
  theft: 'Robo',
  expiration: 'Vencido',
  count_variance: 'Conteo',
  manual_correction: 'Corrección',
  initial_load: 'Carga inicial',
};

const STATUS_LABELS: Record<OrgAdjustmentStatus, string> = {
  pending: 'Por aprobar',
  approved: 'Aprobado',
  cancelled: 'Cancelado',
};

@Component({
  selector: 'app-org-adjustment-list',
  standalone: true,
  imports: [
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ImportModuleNoticeComponent,
  ],
  template: `
    <div class="md:space-y-4">
      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          label="Ajustes"
          placeholder="Buscar ajuste..."
          (searchChange)="onSearchChange($event)"
          [filters]="filterConfigs"
          [filterValues]="filterValues"
          [actions]="dropdownActions()"
          [isLoading]="isLoading()"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="onClearFilters()"
          (actionClick)="onActionClick($event)"
        />

        <app-import-module-notice
          target="org_inventory_adjustments"
          [canImport]="canImport()"
          (launch)="onActionClick(importAction)"
        />

        @if (isLoading()) {
          <div class="p-4 md:p-6 text-center">
            <div
              class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
            ></div>
            <p class="mt-2 text-text-secondary">Cargando ajustes...</p>
          </div>
        }

        @if (!isLoading() && rows().length === 0) {
          <app-empty-state
            icon="clipboard-list"
            [title]="emptyTitle()"
            [description]="emptyDescription()"
            actionButtonText="Crear ajuste"
            [showActionButton]="canCreate() && !hasFilters()"
            [showRefreshButton]="true"
            [showClearFilters]="hasFilters()"
            (actionClick)="onActionClick('create')"
            (refreshClick)="onActionClick('refresh')"
            (clearFiltersClick)="onClearFilters()"
          />
        }

        @if (!isLoading() && rows().length > 0) {
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="rows()"
              [columns]="tableColumns"
              [actions]="tableActions"
              [cardConfig]="cardConfig"
              [loading]="isLoading()"
              [sortable]="true"
              emptyMessage="No hay ajustes"
              emptyIcon="clipboard-list"
            />
            <div class="mt-4 flex justify-center">
              <app-pagination
                [currentPage]="paginationData().page"
                [totalPages]="paginationData().totalPages"
                [total]="paginationData().total"
                [limit]="paginationData().limit"
                infoStyle="none"
                (pageChange)="pageChange.emit($event)"
              />
            </div>
          </div>
        }
      </app-card>
    </div>
  `,
})
export class OrgAdjustmentListComponent {
  readonly adjustments = input.required<OrgAdjustment[]>();
  readonly isLoading = input(false);
  readonly canCreate = input(false);
  /** «Importar» (importador): hay una tienda donde abrirlo (SP33). */
  readonly canImport = input(false);
  readonly paginationData = input({
    page: 1,
    limit: initialPageSize(25),
    total: 0,
    totalPages: 0,
  });

  readonly search = output<string>();
  readonly filterChange = output<FilterValues>();
  readonly clearFilters = output<void>();
  readonly actionClick = output<string>();
  readonly viewDetail = output<OrgAdjustment>();
  readonly approve = output<OrgAdjustment>();
  readonly cancel = output<OrgAdjustment>();
  readonly pageChange = output<number>();

  protected readonly importAction = IMPORT_MENU_ACTION.action;

  searchTerm = '';
  filterValues: FilterValues = {};

  readonly rows = computed<AdjustmentRow[]>(() =>
    this.adjustments().map((a) => ({
      ...a,
      computed_status: this.deriveStatus(a),
    })),
  );

  filterConfigs: FilterConfig[] = [
    {
      key: 'type',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los tipos' },
        { value: 'damage', label: 'Daño' },
        { value: 'loss', label: 'Pérdida' },
        { value: 'theft', label: 'Robo' },
        { value: 'expiration', label: 'Vencido' },
        { value: 'count_variance', label: 'Conteo' },
        { value: 'manual_correction', label: 'Corrección' },
        { value: 'initial_load', label: 'Carga inicial' },
      ],
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'pending', label: 'Por aprobar' },
        { value: 'approved', label: 'Aprobado' },
      ],
    },
  ];

  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const actions: DropdownAction[] = [
      { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    ];
    if (this.canCreate()) {
      actions.push({
        label: 'Nuevo ajuste',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      });
    }
    if (this.canImport()) actions.push(IMPORT_MENU_ACTION);
    return actions;
  });

  tableColumns: TableColumn[] = [
    {
      key: 'created_at',
      label: 'Fecha',
      sortable: true,
      width: '120px',
      priority: 3,
      transform: (v: string) =>
        v ? new Date(v).toLocaleDateString('es-CO') : '-',
    },
    {
      key: 'products.name',
      label: 'Producto',
      sortable: true,
      defaultValue: '-',
      priority: 1,
    },
    {
      key: 'inventory_locations.name',
      label: 'Ubicación',
      defaultValue: '-',
      priority: 2,
      transform: (_: string, row: any) => this.locationLabel(row),
    },
    {
      key: 'adjustment_type',
      label: 'Tipo',
      priority: 2,
      transform: (v: OrgAdjustmentType) => TYPE_LABELS[v] ?? v,
    },
    {
      key: 'quantity_change',
      label: 'Cambio',
      align: 'right',
      priority: 1,
      transform: (v: number) => (v > 0 ? `+${v}` : `${v}`),
      cellStyle: (v: number) => ({
        color:
          v > 0
            ? 'var(--color-success)'
            : v < 0
              ? 'var(--color-error, #ef4444)'
              : '',
        'font-weight': v !== 0 ? '700' : '',
      }),
    },
    {
      key: 'computed_status',
      label: 'Estado',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          pending: '#f59e0b',
          approved: '#22c55e',
          cancelled: '#9ca3af',
        },
      },
      transform: (v: OrgAdjustmentStatus) => STATUS_LABELS[v] ?? v,
    },
  ];

  tableActions: TableAction[] = [
    {
      label: 'Ver detalle',
      icon: 'eye',
      variant: 'secondary',
      opensDetail: true,
      action: (item: OrgAdjustment) => this.viewDetail.emit(item),
    },
  ];

  cardConfig: ItemListCardConfig = {
    titleKey: 'products.name',
    titleTransform: (item: any) => item?.products?.name || 'Sin producto',
    subtitleKey: 'adjustment_type',
    subtitleTransform: (val: OrgAdjustmentType) => TYPE_LABELS[val] ?? val,
    badgeKey: 'computed_status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        pending: '#f59e0b',
        approved: '#22c55e',
        cancelled: '#9ca3af',
      },
    },
    badgeTransform: (val: OrgAdjustmentStatus) => STATUS_LABELS[val] ?? val,
    footerKey: 'quantity_change',
    footerLabel: 'Cambio',
    footerStyle: 'prominent',
    footerTransform: (val: number) => (val > 0 ? `+${val}` : `${val}`),
    detailKeys: [
      {
        key: 'created_at',
        label: 'Fecha',
        icon: 'calendar',
        transform: (val: string) =>
          val ? new Date(val).toLocaleDateString('es-CO') : '-',
      },
      {
        key: 'inventory_locations.name',
        label: 'Ubicación',
        icon: 'map-pin',
        transform: (_val: string, row: any) => this.locationLabel(row),
      },
    ],
  };

  readonly hasFilters = computed(
    () =>
      !!(
        this.searchTerm ||
        Object.keys(this.filterValues).some((k) => this.filterValues[k])
      ),
  );

  readonly emptyTitle = computed(() =>
    this.hasFilters()
      ? 'Ningún ajuste coincide con los filtros'
      : 'No hay ajustes registrados',
  );
  readonly emptyDescription = computed(() =>
    this.hasFilters()
      ? 'Intenta ajustar los términos de búsqueda o filtros'
      : 'Crea un nuevo ajuste con el botón +',
  );

  onSearchChange(term: string): void {
    this.searchTerm = term;
    this.search.emit(term);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues = values;
    this.filterChange.emit(values);
  }

  onClearFilters(): void {
    this.searchTerm = '';
    this.filterValues = {};
    this.clearFilters.emit();
  }

  onActionClick(action: string): void {
    this.actionClick.emit(action);
  }

  private deriveStatus(a: OrgAdjustment): OrgAdjustmentStatus {
    // Backend has no `status` column for adjustments; we derive it.
    if (a.approved_by_user_id != null) return 'approved';
    return 'pending';
  }

  private locationLabel(row: OrgAdjustment): string {
    const name = row.inventory_locations?.name ?? '-';
    if (row.inventory_locations?.is_central_warehouse) {
      return `Bodega Central · ${name}`;
    }
    return name;
  }
}
