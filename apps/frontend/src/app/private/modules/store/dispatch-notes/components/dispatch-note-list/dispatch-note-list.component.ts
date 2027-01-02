import {
  Component,
  DestroyRef,
  inject,
  Injector,
  output,
  signal,
  computed,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';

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

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  isShippingDispatchNote,
  ROUTE_DRIVER_PREVAILS_HINT,
} from '../../utils/dispatch-shipping.util';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { receiveBlockedMessage, voidBlockedMessage } from '../../utils/receipt-in-progress.util';
import {
  STATUS_LABELS,
  STATUS_COLORS,
  DIRECTION_LABELS,
  SUBTYPE_LABELS,
  SUBTYPE_COLORS,
  SUBTYPE_BG_CLASSES,
  REASON_LABELS,
} from '../../constants/dispatch-note.constants';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';
import { AssignRouteModalComponent } from '../assign-route-modal/assign-route-modal.component';
import { InvoiceModalComponent } from '../invoice-modal/invoice-modal.component';
import {
  DispatchNote,
  DispatchNoteStatus,
  DispatchNoteDirection,
  DispatchNoteSubtype,
  DispatchNoteReason,
} from '../../interfaces/dispatch-note.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../shared/services/import-entry';
import {
  ListUrlConfig,
  ListUrlStateService, lastPageIfEmptied,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { extractApiError } from '../../../../../../shared/utils/http-error.util';
import {
  canCloseWithoutCollection,
  canCollectAndClose,
  CLOSE_ERROR,
  CLOSE_LABEL,
  CLOSE_MESSAGE,
  CLOSE_SUCCESS,
  COLLECT_AND_CLOSE_ERROR,
  COLLECT_AND_CLOSE_LABEL,
  COLLECT_AND_CLOSE_SUCCESS,
} from '../../utils/dispatch-collection.util';
import {
  CARD_TERMINAL_DUE_LABEL,
  cardTerminalDue,
} from '../../../planillas-rutas/utils/card-terminal-due.util';
import { isActiveRouteStop } from '../../utils/active-route-stop.util';
import { initialPageSize, pageSizeOptions } from '../../../../../../shared/utils/panel-reading.util';
import { tap } from 'rxjs';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';

/** QUI-1331 — filtros que se conservan al abrir un detalle y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/orders/dispatch-notes',
  rules: {
    status: urlOneOf(['draft', 'confirmed', 'delivered', 'received', 'invoiced', 'voided']),
    direction: urlOneOf(['outbound', 'inbound']),
    subtype: urlOneOf(['customer_delivery', 'customer_return', 'transfer_out', 'transfer_in', 'purchase_receipt']),
    reason: urlOneOf(['sale', 'sample', 'consignment', 'replacement_shipment', 'loan', 'transfer_to_consignee', 'defective', 'wrong_item', 'cancellation', 'warranty', 'overdelivery_return', 'returned_from_consignee', 'replenishment', 'rebalancing', 'normal_purchase', 'replacement_for_damage', 'sample_received']),
  },
};

@Component({
  selector: 'app-dispatch-note-list',
  standalone: true,
  imports: [
    FormsModule,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    PaginationComponent,
    EmptyStateComponent,
    CardComponent,
    AssignRouteModalComponent,
    InvoiceModalComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
  ],
  templateUrl: './dispatch-note-list.component.html',
  styleUrls: ['./dispatch-note-list.component.scss'],
})
export class DispatchNoteListComponent {
  private currencyService = inject(CurrencyFormatService);
  private dispatchNotesService = inject(DispatchNotesService);
  private printService = inject(DispatchNotePrintService);
  private readonly ticketPrint = inject(DispatchTicketPrintService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);
  private destroyed = false;
  private router = inject(Router);
  private injector = inject(Injector);
  private authFacade = inject(AuthFacade);
  /** «Importar»: las líneas de un archivo para una remisión nueva (importador). */
  protected readonly importEntry = injectImportEntry('document_lines', 'store:dispatch_notes:create');
  private listUrl = inject(ListUrlStateService);

  readonly viewDetail = output<DispatchNote>();
  readonly create = output<void>();
  readonly refresh = output<void>();

  // Data
  dispatch_notes = signal<DispatchNote[]>([]);
  loading = signal(false);
  total_items = signal(0);

  // Assign-route modal state
  readonly showAssignModal = signal(false);
  readonly assignTargetNote = signal<DispatchNote | null>(null);
  /** «Cobrar y cerrar»: same modal as the detail (amount + link to the order). */
  readonly showCollectModal = signal(false);
  readonly collectTargetNote = signal<DispatchNote | null>(null);

  // Pagination
  readonly filters = signal<{ page: number; limit: number }>({ page: 1, limit: initialPageSize(10) });
  readonly limitOptions = pageSizeOptions([10, 20, 50, 100], this.filters().limit);

  // Filter state
  search_term = signal('');
  selected_status = '';
  selected_direction = '';
  selected_subtype = '';
  selected_reason = '';

  // Filter configuration
  filter_configs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'draft', label: 'Borrador' },
        { value: 'confirmed', label: 'Confirmada' },
        { value: 'delivered', label: 'Entregada' },
        { value: 'received', label: 'Recibida' },
        { value: 'invoiced', label: 'Cerrada' },
        { value: 'voided', label: 'Anulada' },
      ],
    },
    {
      key: 'direction',
      label: 'Dirección',
      type: 'select',
      options: [
        { value: '', label: 'Todas las Direcciones' },
        { value: 'outbound', label: 'Salida' },
        { value: 'inbound', label: 'Entrada' },
      ],
    },
    {
      key: 'subtype',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Tipos' },
        { value: 'customer_delivery', label: 'Entrega a cliente' },
        { value: 'customer_return', label: 'Devolución de cliente' },
        { value: 'transfer_out', label: 'Traslado saliente' },
        { value: 'transfer_in', label: 'Traslado entrante' },
        { value: 'purchase_receipt', label: 'Recepción de compra' },
      ],
    },
    {
      key: 'reason',
      label: 'Razón',
      type: 'select',
      options: [
        { value: '', label: 'Todas las Razones' },
        { value: 'sale', label: 'Venta' },
        { value: 'sample', label: 'Muestra' },
        { value: 'consignment', label: 'Consignación' },
        { value: 'replacement_shipment', label: 'Envío de reposición' },
        { value: 'loan', label: 'Préstamo' },
        { value: 'transfer_to_consignee', label: 'Traslado a consignatario' },
        { value: 'defective', label: 'Producto defectuoso' },
        { value: 'wrong_item', label: 'Producto equivocado' },
        { value: 'cancellation', label: 'Cancelación' },
        { value: 'warranty', label: 'Garantía' },
        { value: 'overdelivery_return', label: 'Devolución por sobre-entrega' },
        { value: 'returned_from_consignee', label: 'Retorno de consignatario' },
        { value: 'replenishment', label: 'Reabastecimiento' },
        { value: 'rebalancing', label: 'Rebalanceo' },
        { value: 'normal_purchase', label: 'Compra normal' },
        { value: 'replacement_for_damage', label: 'Reposición por daño' },
        { value: 'sample_received', label: 'Muestra recibida' },
      ],
    },
  ];

  readonly filter_values = signal<FilterValues>({});

  // 'Operaciones masivas' solo se ofrece a quien puede imprimir, confirmar,
  // entregar o anular. Es `computed` para reaccionar al snapshot de permisos;
  // el backend sigue siendo el límite real de autorización.
  private readonly canBulk = computed(() =>
    this.authFacade.hasAnyPermission([
      'store:dispatch_notes:print',
      'store:dispatch_notes:confirm',
      'store:dispatch_notes:deliver',
      'store:dispatch_notes:void',
    ]),
  );

  /** Con una sola acción, «Nueva Remisión» sigue directa e «Importar» va a su izquierda. */
  protected readonly importBeside = computed(() => this.importEntry.visible() && !this.canBulk());

  readonly dropdown_actions = computed<DropdownAction[]>(() => {
    const canBulk = this.canBulk();
    const all: DropdownAction[] = [
      {
        label: 'Nueva Remisión',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      },
      ...(canBulk && this.importEntry.visible() ? [IMPORT_MENU_ACTION] : []),
      {
        label: 'Operaciones masivas',
        icon: 'list-checks',
        action: 'bulk-operations',
      },
    ];
    return all.filter((a) => (a.action === 'bulk-operations' ? canBulk : true));
  });

  // Table configuration
  table_columns: TableColumn[] = [
    {
      key: 'dispatch_number',
      label: 'No. Remisión',
      sortable: true,
      width: '130px',
      priority: 1,
    },
    {
      key: 'direction',
      label: 'Dir.',
      sortable: false,
      width: '90px',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          outbound: '#3b82f6',
          inbound: '#f59e0b',
        },
      },
      transform: (value: DispatchNoteDirection) =>
        DIRECTION_LABELS[value] ?? value ?? '—',
    },
    {
      key: 'subtype',
      label: 'Tipo',
      sortable: false,
      width: '130px',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: SUBTYPE_COLORS,
      },
      transform: (value: DispatchNoteSubtype) =>
        SUBTYPE_LABELS[value] ?? value ?? '—',
    },
    {
      key: 'customer_name',
      label: 'Cliente',
      sortable: true,
      defaultValue: '-',
      priority: 2,
    },
    {
      key: 'emission_date',
      label: 'Fecha',
      sortable: true,
      priority: 3,
      transform: (value: string) =>
        value ? formatDateOnlyUTC(value) : '-',
    },
    {
      key: 'agreed_delivery_date',
      label: 'Entrega Acordada',
      priority: 3,
      transform: (value: string) =>
        value ? formatDateOnlyUTC(value) : '-',
    },
    {
      key: 'grand_total',
      label: 'Total',
      align: 'right',
      priority: 1,
      transform: (value: any) => this.formatCurrency(value),
    },
    {
      key: 'card_due_amount',
      label: CARD_TERMINAL_DUE_LABEL,
      align: 'right',
      priority: 2,
      transform: (_value: any, row: DispatchNote) =>
        cardTerminalDue(row) > 0 ? this.formatCurrency(cardTerminalDue(row)) : '—',
    },
    {
      key: 'dispatch_route_stops',
      label: 'Ruta',
      priority: 2,
      transform: (_value: any, row: DispatchNote) =>
        this.activeRouteLabel(row),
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
      transform: (value: DispatchNoteStatus) => this.getStatusLabel(value),
    },
  ];

  table_actions: TableAction[] = [
    {
      label: 'Ver Detalle',
      icon: 'eye',
      action: (dn: DispatchNote) => this.viewDetail.emit(dn),
      variant: 'secondary',
    },
    {
      label: 'Confirmar',
      icon: 'check',
      action: (dn: DispatchNote) => this.confirmDispatchNote(dn),
      variant: 'primary',
      show: (dn: DispatchNote) => dn.status === 'draft',
    },
    {
      label: 'Entregar',
      icon: 'truck',
      action: (dn: DispatchNote) => this.deliverDispatchNote(dn),
      variant: 'primary',
      show: (dn: DispatchNote) => dn.status === 'confirmed' && dn.direction === 'outbound',
    },
    {
      label: 'Recibir',
      icon: 'package-check',
      action: (dn: DispatchNote) => this.receiveDispatchNote(dn),
      variant: 'primary',
      show: (dn: DispatchNote) => dn.status === 'confirmed' && dn.direction === 'inbound',
    },
    {
      label: 'Asignar a ruta',
      icon: 'map-pin',
      action: (dn: DispatchNote) => this.openAssignModal(dn),
      variant: 'secondary',
      show: (dn: DispatchNote) =>
        !this.activeRoute(dn) && ['draft', 'confirmed'].includes(dn.status),
    },
    {
      label: COLLECT_AND_CLOSE_LABEL,
      icon: 'hand-coins',
      action: (dn: DispatchNote) => this.invoiceDispatchNote(dn),
      variant: 'primary',
      show: (dn: DispatchNote) => canCollectAndClose(dn),
    },
    {
      label: CLOSE_LABEL,
      icon: 'circle-check',
      action: (dn: DispatchNote) => this.invoiceDispatchNote(dn),
      variant: 'primary',
      show: (dn: DispatchNote) => canCloseWithoutCollection(dn),
    },
    {
      label: 'Imprimir',
      icon: 'printer',
      action: (dn: DispatchNote) => this.printService.printDispatchNote(dn),
      variant: 'info',
      show: (dn: DispatchNote) => ['delivered', 'invoiced'].includes(dn.status),
    },
    {
      label: 'Anular',
      icon: 'x-circle',
      action: (dn: DispatchNote) => this.voidDispatchNote(dn),
      variant: 'danger',
      show: (dn: DispatchNote) => dn.status === 'confirmed',
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (dn: DispatchNote) => this.deleteDispatchNote(dn),
      variant: 'danger',
      // En una ruta no se puede eliminar: primero se quita su parada.
      show: (dn: DispatchNote) =>
        dn.status === 'draft' && !dn.dispatch_route_stops?.length,
    },
  ];

  card_config: ItemListCardConfig = {
    titleKey: 'dispatch_number',
    titleTransform: (item: any) => `#${item.dispatch_number}`,
    subtitleTransform: (item: any) => {
      const sub = item.subtype ? (SUBTYPE_LABELS[item.subtype as DispatchNoteSubtype] ?? '') : '';
      const name = item.customer_name || (item.supplier_id ? `Proveedor #${item.supplier_id}` : 'Sin cliente');
      return sub ? `${sub} · ${name}` : name;
    },
    noteTransform: (item: DispatchNote) =>
      cardTerminalDue(item) > 0
        ? `${CARD_TERMINAL_DUE_LABEL}: ${this.formatCurrency(cardTerminalDue(item))}`
        : null,
    avatarFallbackIcon: 'file-text',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: STATUS_COLORS,
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    footerKey: 'grand_total',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (val: any) => this.formatCurrency(val),
    detailKeys: [
      {
        key: 'direction',
        label: 'Dir.',
        transform: (val: any) =>
          val ? (DIRECTION_LABELS[val as DispatchNoteDirection] ?? val) : '—',
      },
      {
        key: 'emission_date',
        label: 'Fecha',
        transform: (val: any) =>
          val ? formatDateOnlyUTC(val) : '-',
      },
      {
        key: 'agreed_delivery_date',
        label: 'Entrega',
        transform: (val: any) =>
          val ? formatDateOnlyUTC(val) : '-',
      },
      {
        key: 'dispatch_route_stops',
        label: 'Ruta',
        transform: (_val: any, item: DispatchNote) =>
          this.activeRouteLabel(item),
        icon: 'truck',
      },
    ],
  };

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.search_term.set(search);
    this.filters.update((f) => ({ ...f, page }));
    this.applyFilterValues(values);
    this.loadDispatchNotes();
  }

  loadDispatchNotes(): void {
    this.loading.set(true);

    const query: any = {
      page: this.filters().page,
      limit: this.filters().limit,
    };
    if (this.selected_status) {
      query.status = this.selected_status;
    }
    if (this.selected_direction) {
      query.direction = this.selected_direction;
    }
    if (this.selected_subtype) {
      query.subtype = this.selected_subtype;
    }
    if (this.selected_reason) {
      query.reason = this.selected_reason;
    }
    if (this.search_term()) {
      query.search = this.search_term();
    }

    this.dispatchNotesService
      .getDispatchNotes(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          const notes = response.data || response;
          const arr = Array.isArray(notes) ? notes : [];
          const total =
            response.meta?.pagination?.total ??
            response.meta?.total ??
            response.pagination?.total ??
            arr.length;
          const last = lastPageIfEmptied(arr.length, total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.dispatch_notes.set(arr);
          this.total_items.set(total);
          this.loading.set(false);
        },
        error: (error: any) => {
          console.error('Error loading dispatch notes:', error);
          this.toastService.error(
            'Error al cargar las remisiones. Por favor intenta nuevamente.',
          );
          this.loading.set(false);
        },
      });
  }

  // Pagination
  readonly totalPages = computed(
    () => Math.ceil(this.total_items() / (this.filters().limit || 10)),
  );

  /** Deja los filtros en la URL y recarga la lista. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.search_term(),
      page: this.filters().page,
      values: this.filter_values(),
    });
    this.loadDispatchNotes();
  }

  private applyFilterValues(values: FilterValues): void {
    this.filter_values.set(values);
    this.selected_status = (values['status'] as string) || '';
    this.selected_direction = (values['direction'] as string) || '';
    this.selected_subtype = (values['subtype'] as string) || '';
    this.selected_reason = (values['reason'] as string) || '';
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  /**
   * Change the page size and reload from page 1.
   */
  onLimitChange(limit: number): void {
    this.filters.update((f) => ({ ...f, page: 1, limit }));
    this.saveAndLoad();
  }

  onSearchChange(term: string): void {
    this.search_term.set(term);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onFilterChange(values: FilterValues): void {
    this.applyFilterValues(values);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  clearFilters(): void {
    this.search_term.set('');
    this.applyFilterValues({});
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit(undefined);
        break;
      case 'bulk-operations':
        this.navigateToBulkPage();
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
    }
  }

  /** Entrada a la vista de operaciones masivas (`dispatch-notes/bulk`). */
  navigateToBulkPage(): void {
    void this.router.navigate(['/admin/orders/dispatch-notes/bulk']);
  }

  get hasFilters(): boolean {
    return !!(this.search_term() || this.selected_status || this.selected_direction || this.selected_subtype || this.selected_reason);
  }

  getEmptyStateTitle(): string {
    if (this.hasFilters) {
      return 'No se encontraron remisiones';
    }
    return 'No hay remisiones';
  }

  getEmptyStateDescription(): string {
    if (this.hasFilters) {
      return 'Intenta ajustar tus filtros para ver más resultados';
    }
    return 'Comienza creando tu primera remisión para despachar productos.';
  }

  // Actions
  async confirmDispatchNote(dn: DispatchNote): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Confirmar Remisión',
      message: `Confirmar la remisión ${dn.dispatch_number}?`,
      confirmText: 'Confirmar',
      cancelText: 'Volver',
    });
    if (!confirmed) return;

    // Sin `takeUntilDestroyed`: salir de la pantalla no debe dejarla sin tiquete.
    this.dispatchNotesService
      .confirm(dn.id)
      .subscribe({
        next: (confirmed) => {
          this.toastService.success('Remisión confirmada');
          void this.ticketPrint.printOnConfirm(confirmed);
          if (!this.destroyed) this.loadDispatchNotes();
        },
        error: (err: unknown) =>
          this.toastService.error(extractApiError(err).message || 'Error al confirmar la remisión'),
      });
  }

  async deliverDispatchNote(dn: DispatchNote): Promise<void> {
    // When the remisión has no active route, delivering is irreversible: the
    // goods leave the warehouse, stock is deducted and COGS is recorded. Warn
    // with a danger dialog before proceeding.
    const hasRoute = !!this.activeRoute(dn);
    const title = hasRoute ? 'Marcar como Entregada' : 'Entregar sin ruta';
    const message = hasRoute
      ? `Marcar la remisión ${dn.dispatch_number} como entregada?`
      : `Vas a entregar la remisión ${dn.dispatch_number} directamente, sin ruta. Esta acción no se puede deshacer: la mercancía sale de bodega, se descuenta el stock y se registra el costo de venta (COGS). ¿Continuar?`;
    const cancelText = hasRoute ? 'Volver' : 'Cancelar';
    const confirmVariant = hasRoute ? undefined : ('danger' as const);

    // QUI-1023 (34B): a shipment asks for the optional courier in the SAME
    // confirmation window (one dialog, never two). Any other remisión
    // (pickup, no shipping) keeps the plain confirmation, without the field.
    let courierName = '';
    if (isShippingDispatchNote(dn)) {
      const courier = await this.dialogService.prompt({
        title,
        message,
        label: 'Domiciliario (opcional)',
        placeholder: 'Ej. Juan Pérez',
        helperText: hasRoute
          ? ROUTE_DRIVER_PREVAILS_HINT
          : 'Se guarda en la remisión y aparece en el tiquete. Déjalo vacío si no aplica.',
        maxLength: 255,
        confirmText: 'Entregar',
        cancelText,
        confirmVariant,
      });
      if (courier === undefined) return;
      courierName = courier.trim();
      if (courierName.length > 255) {
        this.toastService.error('El nombre del domiciliario admite máximo 255 caracteres');
        return;
      }
    } else {
      const confirmed = await this.dialogService.confirm({
        title,
        message,
        confirmText: 'Entregar',
        cancelText,
        ...(confirmVariant ? { confirmVariant } : {}),
      });
      if (!confirmed) return;
    }

    this.dispatchNotesService
      .deliver(dn.id, courierName ? { courier_name: courierName } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión marcada como entregada');
          this.loadDispatchNotes();
        },
        error: () => this.toastService.error('Error al entregar la remisión'),
      });
  }

  async receiveDispatchNote(dn: DispatchNote): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Recibir Remisión',
      message: `Marcar la remisión ${dn.dispatch_number} como recibida?`,
      confirmText: 'Recibir',
      cancelText: 'Volver',
    });
    if (!confirmed) return;

    this.dispatchNotesService
      .receive(dn.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión marcada como recibida');
          this.loadDispatchNotes();
        },
        error: (err) =>
          this.toastService.error(
            receiveBlockedMessage(err) ?? 'Error al recibir la remisión',
          ),
      });
  }

  async invoiceDispatchNote(dn: DispatchNote): Promise<void> {
    if (canCloseWithoutCollection(dn)) {
      const confirmed = await this.dialogService.confirm({
        title: `${CLOSE_LABEL} ${dn.dispatch_number}`,
        message: CLOSE_MESSAGE,
        confirmText: CLOSE_LABEL,
        cancelText: 'Volver',
      });
      if (confirmed) this.runInvoice(dn.id, true);
      return;
    }
    // «Cobrar y cerrar» opens the detail modal with the fresh remisión: items,
    // up-to-date pending balance and the link to the order.
    this.dispatchNotesService
      .getDispatchNote(dn.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (fresh) => {
          if (!canCollectAndClose(fresh)) {
            this.toastService.warning('La remisión ya no tiene saldo por cobrar.');
            this.loadDispatchNotes();
            return;
          }
          this.collectTargetNote.set(fresh);
          this.showCollectModal.set(true);
        },
        error: (err) =>
          this.toastService.error(extractApiError(err).message || COLLECT_AND_CLOSE_ERROR),
      });
  }

  onCollectModalOpenChange(open: boolean): void {
    this.showCollectModal.set(open);
    if (!open) this.collectTargetNote.set(null);
  }

  /** The user confirmed «Cobrar y cerrar» in the modal. */
  onCollectConfirmed(): void {
    const dn = this.collectTargetNote();
    this.onCollectModalOpenChange(false);
    if (dn) this.runInvoice(dn.id, false, dn.order_id);
  }

  private runInvoice(id: number, closeOnly: boolean, collectOrderId?: number | null): void {
    const ticket = !closeOnly && collectOrderId ? this.injector.get(SaleTicketAutoPrintService) : null;
    const since = Date.now();
    this.dispatchNotesService
      .invoice(id)
      .pipe(
        // El pago se registra en un evento posterior a la respuesta.
        // Sin `collects_balance`, otro equipo ya la había cobrado y sacó su ticket.
        tap({
          next: (note) => {
            if (note?.collects_balance) void ticket?.afterCharge(collectOrderId, { dispatch: false, awaitPayment: true });
          },
          error: (error: unknown) =>
            void ticket?.recoverCharge(error, collectOrderId, { dispatch: false, awaitPayment: true, since }),
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.toastService.success(closeOnly ? CLOSE_SUCCESS : COLLECT_AND_CLOSE_SUCCESS);
          this.loadDispatchNotes();
        },
        // QUI-893 B3: "Abre tu caja para registrar pagos." / cuentas divididas.
        error: (err) =>
          this.toastService.error(
            extractApiError(err).message || (closeOnly ? CLOSE_ERROR : COLLECT_AND_CLOSE_ERROR),
          ),
      });
  }

  async voidDispatchNote(dn: DispatchNote): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Anular Remisión',
      message: `Anular la remisión ${dn.dispatch_number}? Esta acción no se puede deshacer.`,
      confirmText: 'Anular',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    this.dispatchNotesService
      .void(dn.id, { void_reason: 'Anulada por usuario' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión anulada');
          this.loadDispatchNotes();
        },
        error: (err) =>
          this.toastService.error(
            voidBlockedMessage(err) ?? 'Error al anular la remisión',
          ),
      });
  }

  async deleteDispatchNote(dn: DispatchNote): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Eliminar Remisión',
      message: `Eliminar la remisión ${dn.dispatch_number}? Esta acción no se puede deshacer.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    this.dispatchNotesService
      .remove(dn.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión eliminada');
          this.loadDispatchNotes();
        },
        error: () => this.toastService.error('Error al eliminar la remisión'),
      });
  }

  // Helpers
  formatCurrency(value: any): string {
    const num_value =
      typeof value === 'string' ? parseFloat(value) : value || 0;
    return this.currencyService.format(num_value);
  }

  getStatusLabel(status: DispatchNoteStatus): string {
    return STATUS_LABELS[status] || status;
  }

  /** Active assignment of a dispatch note to a dispatch route. Returns the
   *  non-released stop with the parent route summary, or `null` if the note
   *  is not currently assigned (e.g. confirmed and waiting to be assigned
   *  to a planilla, or fully released and never reassigned). */
  activeRoute(dn: DispatchNote): {
    stop_id: number;
    route_id: number;
    route_number: string;
    route_code?: string | null;
    stop_sequence: number;
    route_status: string;
  } | null {
    if (!dn.dispatch_route_stops || dn.dispatch_route_stops.length === 0) {
      return null;
    }
    const active = dn.dispatch_route_stops.find(isActiveRouteStop);
    if (!active || !active.route) return null;
    return {
      stop_id: active.id,
      route_id: active.route.id,
      route_number: active.route.route_number,
      route_code: active.route.route_code,
      stop_sequence: active.stop_sequence,
      route_status: active.route.status,
    };
  }

  activeRouteLabel(dn: DispatchNote): string {
    const a = this.activeRoute(dn);
    return a ? a.route_number : '—';
  }

  // ── Assign-route modal ─────────────────────────────
  /** Opens the assign-route modal for an orphan remisión. */
  openAssignModal(dn: DispatchNote): void {
    this.assignTargetNote.set(dn);
    this.showAssignModal.set(true);
  }

  onAssignModalOpenChange(open: boolean): void {
    this.showAssignModal.set(open);
    if (!open) {
      this.assignTargetNote.set(null);
    }
  }

  /** The remisión was assigned to a route → reload the list so the "Planilla"
   *  column reflects the new assignment. */
  onRouteAssigned(): void {
    this.loadDispatchNotes();
    this.refresh.emit();
  }

  /** Returns a clickable HTML string for the table cell. We bypass the
   *  component template (ResponsiveDataView renders plain text from
   *  `transform`) and surface the chip via a small event hook on row
   *  click. Keeping it as a string here means we still render something
   *  sensible when the user doesn't click. */
  // activeRouteCell kept for the card-view path below
}
