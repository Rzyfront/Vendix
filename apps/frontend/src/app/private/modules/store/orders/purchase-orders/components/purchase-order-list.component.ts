import {
  Component,
  DestroyRef,
  inject,
  output,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { tap } from 'rxjs';

import {
  TableColumn,
  TableAction,
  DialogService,
  ToastService,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  ListSearchBarComponent,
  FilterConfig,
  FilterValues,
  DropdownAction,
  ButtonComponent,
  IconComponent,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
} from '../../../../../../shared/components/index';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { PurchaseTaxConfirmService } from '../../../../../../shared/components/purchase-tax-confirm-modal';

import { PurchaseOrdersService } from '../../../inventory/services';
import { SuppliersService } from '../../../inventory/services';
import {
  PurchaseOrder,
  PurchaseOrderStatus,
} from '../../../inventory/interfaces';
import { PurchaseOrderStats } from './purchase-order-stats.component';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlDate,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import { PurchaseOrderPrintService } from '../services/purchase-order-print.service';
import {
  PURCHASE_ORDER_SORT_DEFAULT,
  PURCHASE_ORDER_SORT_OPTIONS,
  PurchaseOrderSortDir,
  PurchaseOrderSortKey,
  buildSortValue,
  loadSortPreference,
  parseSortValue,
  saveSortPreference,
} from '../utils/purchase-order-sort.util';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

/** QUI-1331 — lo que se conserva al abrir una orden y volver. El orden ya se guarda aparte. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/orders/purchase-orders',
  rules: {
    status: urlOneOf(['draft', 'ordered', 'partial', 'received', 'cancelled']),
    start_date: urlDate(),
    end_date: urlDate(),
  },
};

@Component({
  selector: 'app-purchase-order-list',
  standalone: true,
  imports: [
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    EmptyStateComponent,
    PaginationComponent,
    CardComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
  ],
  templateUrl: './purchase-order-list.component.html',
  styleUrls: ['./purchase-order-list.component.scss'],
})
export class PurchaseOrderListComponent {
  /** «Importar» (importador), a la izquierda de «Nueva Orden de Compra». */
  protected readonly importEntry = injectImportEntry('purchase_orders');

  private currencyService = inject(CurrencyFormatService);
  private printService = inject(PurchaseOrderPrintService);
  private router = inject(Router);
  private destroyRef = inject(DestroyRef);
  private listUrl = inject(ListUrlStateService);

  readonly viewOrder = output<PurchaseOrder>();
  readonly create = output<void>();
  readonly refresh = output<void>();
  readonly statsUpdated = output<PurchaseOrderStats>();

  // Data
  readonly orders = signal<PurchaseOrder[]>([]);
  readonly suppliers = signal<any[]>([]);
  readonly loading = signal(false);
  readonly totalItems = signal(0);

  // Pagination
  filters = { page: 1, limit: initialPageSize(10) };

  /**
   * CP-ID-VNDX-2026-08-18-PO-PROD — F2.S5: ordenamiento con enum cerrado.
   * Backend rechaza cualquier sort_by fuera del enum.
   *
   * El sort ya no es un `<select>` suelto: vive dentro de
   * `app-options-dropdown` como una FilterConfig más (key `sortBy`, value
   * compuesto `campo:dirección`) y la elección se cachea en localStorage.
   * Default = "Más recientes primero" (`order_date:desc`).
   */
  readonly sortBy = signal<PurchaseOrderSortKey>('order_date');
  readonly sortDir = signal<PurchaseOrderSortDir>('desc');

  // Filter state
  searchTerm = '';
  selectedStatus = '';
  private dateRange: { start_date: string; end_date: string } | null = null;

  // Filter configuration for the options dropdown
  filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'draft', label: 'Borrador' },
        { value: 'ordered', label: 'Ordenada' },
        { value: 'partial', label: 'Parcial' },
        { value: 'received', label: 'Recibida' },
        { value: 'cancelled', label: 'Cancelada' },
      ],
    },
    {
      key: 'order_date',
      label: 'Fecha de la orden',
      type: 'date-range',
      startKey: 'start_date',
      endKey: 'end_date',
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
    },
    // El orden es un filtro más del dropdown. `defaultValue` es lo que el
    // padre restaura cuando el usuario pulsa "Limpiar" — nunca queda en null,
    // porque el listado siempre necesita un criterio de orden válido.
    {
      key: 'sortBy',
      label: 'Ordenar por',
      type: 'select',
      options: [...PURCHASE_ORDER_SORT_OPTIONS],
      placeholder: 'Más recientes primero',
      defaultValue: PURCHASE_ORDER_SORT_DEFAULT,
    },
  ];

  // Current filter values
  filterValues: FilterValues = {};

  // Dropdown actions
  dropdownActions: DropdownAction[] = [
    {
      label: 'Nueva Orden de Compra',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  // Table configuration
  table_columns: TableColumn[] = [
    {
      key: 'order_number',
      label: 'No. Orden',
      sortable: true,
      width: '120px',
      priority: 1,
    },
    {
      key: 'supplierName',
      label: 'Proveedor',
      sortable: true,
      defaultValue: '-',
      priority: 2,
    },
    {
      key: 'order_date',
      label: 'Fecha',
      sortable: true,
      priority: 3,
      transform: (value: string) =>
        value ? new Date(value).toLocaleDateString() : '-',
    },
    {
      key: 'expected_date',
      label: 'Entrega Esperada',
      priority: 3,
      transform: (value: string) =>
        value ? new Date(value).toLocaleDateString() : '-',
    },
    // CP-ID-VNDX-2026-08-18-PO-PROD — Anotación 3: badge dinámico por proximity.
    // Verde > 7d, amarillo 1-7d, naranja 0d (vence hoy), rojo < 0 (vencida),
    // gris null (sin plan). QUI-711: pagada ('paid') → verde "Pagada".
    // La clave apunta al campo derivado `next_payment_badge` (número de días,
    // 'paid' o null), calculado al cargar las órdenes, porque table.component
    // pasa solo `value` al colorFn (sin la fila).
    {
      key: 'next_payment_badge',
      label: 'Próximo pago',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (value: any) => {
          if (value === 'paid') return '#10b981';     // pagada: verde
          if (value === 'cancelled') return '#9ca3af'; // cancelada: gris, sin texto
          if (value === null || value === undefined || value === '') return '#9ca3af';
          const num = Number(value);
          if (!Number.isFinite(num)) return '#9ca3af';
          if (num < 0) return '#ef4444';   // vencida: rojo
          if (num === 0) return '#f97316';  // vence hoy: naranja
          if (num <= 7) return '#f59e0b';   // 1-7d: amarillo
          return '#10b981';                 // > 7d: verde
        },
      },
      transform: (value: any) => this.formatNextPaymentBadge(value),
      sortable: true,
    },
    {
      key: 'total_amount',
      label: 'Total',
      align: 'right',
      priority: 1,
      transform: (value: any) => this.formatCurrency(value),
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          draft: '#6b7280',
          submitted: '#f59e0b',
          approved: '#3b82f6',
          ordered: '#8b5cf6',
          partial: '#f97316',
          received: '#10b981',
          cancelled: '#ef4444',
        },
      },
      transform: (value: PurchaseOrderStatus) => this.getStatusLabel(value),
    },
  ];

  table_actions: TableAction[] = [
    {
      label: 'Ver',
      icon: 'eye',
      action: (order: PurchaseOrder) => this.viewOrderDetails(order),
      variant: 'secondary',
    },
    {
      label: 'Aprobar',
      icon: 'check-circle',
      action: (order: PurchaseOrder) => this.approveOrder(order),
      variant: 'primary',
      show: (order: PurchaseOrder) =>
        ['draft', 'submitted'].includes(order.status),
    },
    {
      label: 'Imprimir',
      icon: 'printer',
      action: (order: PurchaseOrder) => this.printService.printPurchaseOrder(order),
      variant: 'info',
      show: (order: PurchaseOrder) =>
        ['ordered', 'partial', 'received'].includes(order.status),
    },
    {
      label: 'Cancel Order',
      icon: 'x-circle',
      action: (order: PurchaseOrder) => this.cancelOrder(order),
      variant: 'danger',
      show: (order: PurchaseOrder) =>
        ['draft', 'submitted', 'approved', 'ordered'].includes(order.status),
    },
  ];

  // Card Config - mobile-first with prominent footer (no avatar needed for orders)
  // Note: titleTransform receives the FULL item, not the titleKey value
  cardConfig: ItemListCardConfig = {
    titleKey: 'order_number',
    titleTransform: (item: any) => `#${item.order_number}`,
    subtitleTransform: (item: any) => item.supplierName || 'Sin proveedor',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        draft: '#6b7280',
        submitted: '#f59e0b',
        approved: '#3b82f6',
        ordered: '#8b5cf6',
        partial: '#f97316',
        received: '#10b981',
        cancelled: '#ef4444',
      },
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    footerKey: 'total_amount',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (val: any) => this.formatCurrency(val),
    detailKeys: [
      {
        key: 'expected_date',
        label: 'Entrega',
        transform: (val: any) =>
          val ? new Date(val).toLocaleDateString() : '-',
      },
    ],
  };

  private readonly purchaseTaxConfirm = inject(PurchaseTaxConfirmService);

  constructor(
    private purchaseOrdersService: PurchaseOrdersService,
    private suppliersService: SuppliersService,
    private dialogService: DialogService,
    private toastService: ToastService,
  ) {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.searchTerm = search;
    this.filters.page = page;
    this.applyFilterValues(values);
    // Hidratar el orden desde el caché del cliente ANTES del primer load, para
    // no disparar dos peticiones (una con el default y otra con la preferencia).
    this.applySortValue(loadSortPreference() ?? PURCHASE_ORDER_SORT_DEFAULT);
    this.loadOrders();
    this.loadSuppliers();
  }

  private applyFilterValues(values: FilterValues): void {
    this.filterValues = values;
    this.selectedStatus = (values['status'] as string) || '';
    const start_date = (values['start_date'] as string) || '';
    const end_date = (values['end_date'] as string) || '';
    this.dateRange = start_date || end_date ? { start_date, end_date } : null;
  }

  /** Deja los filtros en la URL y recarga la lista. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm,
      page: this.filters.page,
      values: this.filterValues,
    });
    this.loadOrders();
  }

  /**
   * Sincroniza signals + `filterValues` a partir del value compuesto del
   * dropdown. Un value inválido cae al default dentro de `parseSortValue`,
   * así que el query param que sale de aquí siempre respeta el enum cerrado.
   */
  private applySortValue(value: string | null | undefined): void {
    const { sortBy, sortDir } = parseSortValue(value);
    this.sortBy.set(sortBy);
    this.sortDir.set(sortDir);
    // Reasignar el objeto (no mutarlo) para que el input signal del
    // options-dropdown vea el cambio y repinte el selector.
    this.filterValues = {
      ...this.filterValues,
      sortBy: buildSortValue(sortBy, sortDir),
    };
  }

  // Load orders with current filters
  loadOrders(): void {
    this.loading.set(true);

    const query: any = {
      page: this.filters.page,
      limit: this.filters.limit,
      sort_by: this.sortBy(),
      sort_order: this.sortDir(),
    };
    if (this.selectedStatus) {
      query.status = this.selectedStatus;
    }
    if (this.searchTerm) {
      query.search = this.searchTerm;
    }
    if (this.dateRange?.start_date) query.start_date = this.dateRange.start_date;
    if (this.dateRange?.end_date) query.end_date = this.dateRange.end_date;

    this.purchaseOrdersService
      .getPurchaseOrders(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const orders = response.data || response;
          const last = lastPageIfEmptied(Array.isArray(orders) ? orders.length : 0, response.meta?.pagination?.total ?? response.meta?.total, this.filters.page, this.filters.limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          // QUI-711: campo derivado por fila (el TableComponent no pasa la fila al colorFn).
          const parsedOrders: PurchaseOrder[] = (Array.isArray(orders) ? orders : []).map(
            (order: any) => ({
              ...order,
              // QUI-1087 (D13): una OC cancelada no muestra próximo pago.
              next_payment_badge:
                order.status === 'cancelled'
                  ? 'cancelled'
                  : order.payment_status === 'paid'
                    ? 'paid'
                    : (order.next_payment_due_in_days ?? null),
            }),
          );
          this.orders.set(parsedOrders);
          this.totalItems.set(
            response.meta?.pagination?.total ??
            response.meta?.total ??
            parsedOrders.length,
          );

          // Enrich orders with supplier names
          this.enrichOrdersWithSuppliers();

          this.loading.set(false);

          // Calculate and emit stats to parent
          this.calculateAndEmitStats();
        },
        error: (error: any) => {
          console.error('Error loading purchase orders:', error);
          this.toastService.error(
            'Error al cargar las órdenes de compra. Por favor intenta nuevamente.',
          );
          this.loading.set(false);
        },
      });
  }

  loadSuppliers(): void {
    this.suppliersService
      .getSuppliers()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          this.suppliers.set(response.data || response || []);
          // Enrich orders if they were loaded before suppliers
          if (this.orders().length > 0) {
            this.enrichOrdersWithSuppliers();
          }
        },
        error: (error: any) => {
          console.error('Error loading suppliers:', error);
        },
      });
  }

  private enrichOrdersWithSuppliers(): void {
    // Backend already includes suppliers data, just extract the name
    this.orders.update((orders) =>
      orders.map((order: any) => {
        // If suppliers object is already populated, use it
        if (order.suppliers && order.suppliers.name) {
          return {
            ...order,
            supplierName: order.suppliers.name,
          };
        }
        // Fallback to supplier map if needed
        const supplier = this.suppliers().find(
          (s: any) => s.id === order.supplier_id,
        );
        return {
          ...order,
          supplierName: supplier?.name || 'N/A',
        };
      }) as any,
    );
  }

  // Calculate stats from orders and emit to parent
  private calculateAndEmitStats(): void {
    const orders = this.orders();
    const stats: PurchaseOrderStats = {
      total: orders.length,
      pending: orders.filter((o) =>
        ['draft', 'submitted', 'approved', 'ordered', 'partial'].includes(
          o.status,
        ),
      ).length,
      received: orders.filter((o) => o.status === 'received').length,
      total_value: orders.reduce((sum, o) => {
        const amount =
          typeof o.total_amount === 'string'
            ? parseFloat(o.total_amount)
            : o.total_amount || 0;
        return sum + amount;
      }, 0),
    };
    this.statsUpdated.emit(stats);
  }

  // Pagination
  get totalPages(): number {
    return Math.ceil(this.totalItems() / (this.filters.limit || 10));
  }

  onPageChange(page: number): void {
    this.filters.page = page;
    this.saveAndLoad();
  }

  // Filter event handlers
  onSearchChange(term: string): void {
    this.searchTerm = term;
    this.filters.page = 1;
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues): void {
    this.applyFilterValues(values);

    // El sort viaja como un filtro más. "Limpiar" individual lo deja en null,
    // por eso se cae al default en vez de mandar un sort_by vacío al backend.
    const nextSort = (values['sortBy'] as string) || PURCHASE_ORDER_SORT_DEFAULT;
    const previousSort = buildSortValue(this.sortBy(), this.sortDir());
    this.applySortValue(nextSort);
    const appliedSort = buildSortValue(this.sortBy(), this.sortDir());
    if (appliedSort !== previousSort) {
      saveSortPreference(appliedSort);
    }

    this.filters.page = 1;
    this.saveAndLoad();
  }

  clearFilters(): void {
    this.searchTerm = '';
    this.selectedStatus = '';
    this.dateRange = null;
    this.filterValues = {};
    // El listado no puede quedarse sin criterio de orden: "Limpiar" restaura
    // el default declarado en la FilterConfig y lo persiste como preferencia.
    this.applySortValue(PURCHASE_ORDER_SORT_DEFAULT);
    saveSortPreference(PURCHASE_ORDER_SORT_DEFAULT);
    this.filters.page = 1;
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit();
        break;
    }
  }

  /**
   * `hasFilters` gobierna el empty-state y el botón "Limpiar filtros". El sort
   * queda deliberadamente FUERA: siempre tiene valor, y contarlo haría que la
   * lista vacía dijera siempre "ajusta tus filtros" aunque no hubiera ninguno.
   */
  get hasFilters(): boolean {
    return !!(this.searchTerm || this.selectedStatus || this.dateRange);
  }

  // Get empty state title based on filters
  getEmptyStateTitle(): string {
    if (this.hasFilters) {
      return 'No se encontraron órdenes de compra';
    }
    return 'No hay órdenes de compra';
  }

  // Get empty state description based on filters
  getEmptyStateDescription(): string {
    if (this.hasFilters) {
      return 'Intenta ajustar tus filtros para ver más resultados';
    }
    return 'Comienza creando tu primera orden de compra para reabastecer inventario.';
  }

  // Actions
  // Navigate to the dedicated full-page detail view (replaces the modal flow).
  viewOrderDetails(order: PurchaseOrder): void {
    this.router.navigate(['/admin/orders/purchase-orders', order.id]);
  }

  async approveOrder(order: PurchaseOrder): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Aprobar Orden de Compra',
      message: `¿Confirmas la aprobación de la orden ${order.order_number || '#' + order.id}? Quedará lista para recepción.`,
      confirmText: 'Aprobar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;

    let taxesSaved = false;
    this.purchaseTaxConfirm
      .approve(
        () => this.purchaseOrdersService.approvePurchaseOrder(order.id),
        (lines) =>
          this.purchaseOrdersService
            .confirmLineTaxes(order.id, lines)
            .pipe(tap(() => (taxesSaved = true))),
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (approved) => {
          if (!approved) return;
          this.toastService.success('Orden aprobada exitosamente');
          this.loadOrders();
        },
        error: (error: any) => {
          console.error('Error approving purchase order:', error);
          this.toastService.error(parseApiError(error).userMessage);
          // El IVA ya cambió el total aunque la aprobación no pasara.
          if (taxesSaved) this.loadOrders();
        },
      });
  }

  async cancelOrder(order: PurchaseOrder): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Cancelar Orden de Compra',
      message: `¿Estás seguro de que deseas cancelar la orden ${order.order_number}? Esta acción no se puede deshacer.`,
      confirmText: 'Cancelar Orden',
      cancelText: 'Volver',
    });

    if (confirmed) {
      this.purchaseOrdersService
        .cancelPurchaseOrder(order.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.toastService.success('Orden cancelada exitosamente');
            this.loadOrders();
          },
          error: (error: any) => {
            console.error('Error cancelling purchase order:', error);
            this.toastService.error(
              'Error al cancelar la orden. Por favor intenta nuevamente.',
            );
          },
        });
    }
  }

  // Helper methods
  formatCurrency(value: any): string {
    const numValue = typeof value === 'string' ? parseFloat(value) : value || 0;
    return this.currencyService.format(numValue);
  }

  getStatusLabel(status: PurchaseOrderStatus): string {
    const labels: Record<PurchaseOrderStatus, string> = {
      draft: 'Borrador',
      submitted: 'Enviada',
      approved: 'Aprobada',
      ordered: 'Ordenada',
      partial: 'Parcial',
      received: 'Recibida',
      cancelled: 'Cancelada',
    };
    return labels[status] || status;
  }

  /**
   * Bug 4 frontend — Etiqueta del badge de "Próximo pago" según días restantes.
   * Verde > 7d, amarillo 0–7d, rojo < 0 (vencida), gris si null.
   * QUI-711: 'paid' (OC totalmente pagada) → "Pagada" en verde.
   * QUI-1087: 'cancelled' (OC cancelada) → nada ("—"): no hay próximo pago.
   * Devuelve solo el label; el color va por CSS class del badge (negociado
   * en el colorMap de la columna: ok / soon / overdue / none).
   */
  formatNextPaymentBadge(
    days: number | 'paid' | 'cancelled' | null | undefined,
  ): string {
    if (days === 'cancelled') return '—';
    if (days === 'paid') return 'Pagada';
    if (days === null || days === undefined) return 'Sin plan';
    if (days < 0) return `Vencida hace ${Math.abs(days)}d`;
    if (days === 0) return 'Vence hoy';
    return `Vence en ${days}d`;
  }
}
