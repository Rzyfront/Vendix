import {Component,
  OnInit,
  inject,
  signal,
  computed,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';



import { CarteraService } from '../../services/cartera.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AccountPayable,
  ApQueryParams,
  ApBankExportResult,
  CarteraDashboard} from '../../interfaces/cartera.interface';
import { bankExportSummary, downloadBankExport } from '../../utils/ap-bank-export.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { PayablePaymentModalComponent } from './payable-payment-modal.component';
import { PayableDetailModalComponent } from './payable-detail-modal.component';
import {
  CardComponent,
  StatsComponent,
  ListSearchBarComponent,
  ResponsiveDataViewComponent,
  PaginationComponent,
  EmptyStateComponent,
  DialogService,
  ToastService} from '../../../../../../shared/components/index';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import type {
  TableColumn,
  TableAction,
  ItemListCardConfig,
  FilterConfig,
  FilterValues,
  DropdownAction} from '../../../../../../shared/components/index';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { NO_SUPPLIER_NAME } from '../../utils/cartera-response.util';
import { injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportButtonComponent } from '../../../settings/imports/components/import-button/import-button.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';

@Component({
  selector: 'vendix-payables',
  standalone: true,
  imports: [
    PayablePaymentModalComponent,
    PayableDetailModalComponent,
    CardComponent,
    StatsComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    ImportButtonComponent,
    ImportModuleNoticeComponent,
  ],
  templateUrl: './payables.component.html'})
export class PayablesComponent implements OnInit {
  /** «Importar» (importador), a la izquierda de «Archivo bancario». */
  protected readonly importEntry = injectImportEntry('payables_opening');

  private destroyRef = inject(DestroyRef);
private carteraService = inject(CarteraService);
  private currencyService = inject(CurrencyFormatService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);

  // Data
  readonly payables = signal<AccountPayable[]>([]);
  readonly is_loading = signal(false);
  readonly dashboard = signal<CarteraDashboard | null>(null);

  // Pagination
  readonly meta = signal({ total: 0, page: 1, limit: initialPageSize(20), totalPages: 0 });

  // Filters
  readonly search_term = signal('');
  readonly filter_values = signal<FilterValues>({});
  readonly query_params = signal<ApQueryParams>({ page: 1, limit: initialPageSize(20) });

  // Modals
  readonly is_payment_modal_open = signal(false);
  readonly is_detail_modal_open = signal(false);
  readonly selected_payable = signal<AccountPayable | null>(null);

  // Priority badge map
  private priority_badge_map: Record<string, string> = {
    urgent: 'danger',
    high: 'warn',
    normal: 'info',
    low: 'muted'};

  // Filter configs
  filter_configs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'open', label: 'Abierta' },
        { value: 'partial', label: 'Parcial' },
        { value: 'overdue', label: 'Vencida' },
        { value: 'paid', label: 'Pagada' },
        { value: 'written_off', label: 'Castigada' },
        { value: 'cancelled', label: 'Cancelada' },
      ]},
    {
      key: 'priority',
      label: 'Prioridad',
      type: 'select',
      options: [
        { value: '', label: 'Todas las Prioridades' },
        { value: 'urgent', label: 'Urgente' },
        { value: 'high', label: 'Alta' },
        { value: 'normal', label: 'Normal' },
        { value: 'low', label: 'Baja' },
      ]},
  ];

  private readonly auth = inject(AuthFacade);

  // Dropdown actions (QUI-1113: archivo bancario para pagar a proveedores)
  dropdown_actions: DropdownAction[] = this.auth.hasPermission('store:accounts_payable:export')
    ? [{ label: 'Archivo bancario', icon: 'file-down', action: 'bank_export', variant: 'outline' }]
    : [];

  // Table columns
  columns: TableColumn[] = [
    {
      key: 'document_number',
      label: 'Documento',
      sortable: true,
      priority: 1,
      transform: (val: any) => val || '—'},
    {
      key: 'supplier.name',
      label: 'Proveedor',
      priority: 1,
      defaultValue: NO_SUPPLIER_NAME},
    {
      key: 'original_amount',
      label: 'Monto Original',
      sortable: true,
      align: 'right',
      priority: 2,
      transform: (val: any) => this.currencyService.format(Number(val) || 0)},
    {
      key: 'balance',
      label: 'Saldo',
      sortable: true,
      align: 'right',
      priority: 1,
      transform: (val: any) => this.currencyService.format(Number(val) || 0)},
    {
      key: 'due_date',
      label: 'Vencimiento',
      sortable: true,
      align: 'center',
      priority: 2,
      transform: (val: any) => (val ? formatDateOnlyUTC(val) : '—')},
    {
      key: 'priority',
      label: 'Prioridad',
      align: 'center',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'status',
        colorMap: {
          urgent: 'danger',
          high: 'warn',
          normal: 'info',
          low: 'default'}},
      transform: (val: string) => this.getPriorityLabel(val)},
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: {
          open: 'info',
          partial: 'warn',
          overdue: 'danger',
          paid: 'success',
          written_off: 'default',
          cancelled: 'default'}},
      transform: (val: string) => this.getStatusLabel(val)},
  ];

  // Card config for mobile
  card_config: ItemListCardConfig = {
    titleKey: 'document_number',
    subtitleTransform: (item: any) => item?.supplier?.name || NO_SUPPLIER_NAME,
    badgeKey: 'status',
    badgeConfig: {
      type: 'status',
      size: 'sm',
      colorMap: {
        open: 'info',
        partial: 'warn',
        overdue: 'danger',
        paid: 'success',
        written_off: 'default',
        cancelled: 'default'}},
    badgeTransform: (val: string) => this.getStatusLabel(val),
    detailKeys: [
      {
        key: 'due_date',
        label: 'Vencimiento',
        icon: 'calendar',
        transform: (val: any) => (val ? formatDateOnlyUTC(val) : '—')},
      {
        key: 'priority',
        label: 'Prioridad',
        icon: 'flag',
        transform: (val: any) => this.getPriorityLabel(val)},
    ],
    footerKey: 'balance',
    footerLabel: 'Saldo',
    footerStyle: 'prominent' as const,
    footerTransform: (val: any) =>
      this.currencyService.format(Number(val) || 0)};

  // Table actions
  table_actions: TableAction[] = [
    {
      label: 'Ver Detalle',
      icon: 'eye',
      variant: 'secondary',
      action: (row: AccountPayable) => this.openDetailModal(row)},
    {
      label: 'Registrar Pago',
      icon: 'banknote',
      variant: 'primary',
      action: (row: AccountPayable) => this.openPaymentModal(row),
      show: (row: AccountPayable) =>
        row.status !== 'paid' && row.status !== 'written_off' && row.status !== 'cancelled'},
    {
      label: 'Castigar',
      icon: 'x-circle',
      variant: 'danger',
      action: (row: AccountPayable) => this.confirmWriteOff(row),
      show: (row: AccountPayable) =>
        row.status !== 'paid' && row.status !== 'written_off' && row.status !== 'cancelled'},
  ];

  ngOnInit(): void {
    this.loadPayables();
    this.loadDashboard();
  }
loadPayables(): void {
    this.is_loading.set(true);
    this.carteraService
      .getPayables(this.query_params())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.payables.set(response.data);
          this.meta.set(response.meta);
          this.is_loading.set(false);
        },
        error: () => {
          this.is_loading.set(false);
        }});
  }

  loadDashboard(): void {
    this.carteraService
      .getApDashboard()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.dashboard.set(response.data);
        }});
  }

  // ── Filter handlers ──────────────────────────────────

  onSearchChange(term: string): void {
    this.search_term.set(term);
    this.query_params.set({ ...this.query_params(), search: term, page: 1 });
    this.loadPayables();
  }

  onFilterChange(values: FilterValues): void {
    this.filter_values.set({ ...values });
    this.query_params.set({
      ...this.query_params(),
      status: (values['status'] as string) || undefined,
      priority: (values['priority'] as string) || undefined,
      page: 1});
    this.loadPayables();
  }

  onClearFilters(): void {
    this.search_term.set('');
    this.filter_values.set({});
    this.query_params.set({ page: 1, limit: initialPageSize(20) });
    this.loadPayables();
  }

  onPageChange(page: number): void {
    this.query_params.set({ ...this.query_params(), page });
    this.loadPayables();
  }

  onSort(event: { sort_by: string; sort_order: 'asc' | 'desc' }): void {
    this.query_params.set({
      ...this.query_params(),
      sort_by: event.sort_by,
      sort_order: event.sort_order});
    this.loadPayables();
  }

  onRowClick(payable: AccountPayable): void {
    this.openDetailModal(payable);
  }

  // ── Modal management ──────────────────────────────────

  openPaymentModal(payable: AccountPayable): void {
    this.selected_payable.set(payable);
    this.is_payment_modal_open.set(true);
  }

  openDetailModal(payable: AccountPayable): void {
    this.selected_payable.set(payable);
    this.is_detail_modal_open.set(true);
  }

  onPaymentRegistered(): void {
    this.is_payment_modal_open.set(false);
    this.loadPayables();
    this.loadDashboard();
  }

  async confirmWriteOff(payable: AccountPayable): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Castigar Cuenta por Pagar',
      message: `¿Está seguro de que desea castigar la cuenta ${payable.document_number || '#' + payable.id}? Esta acción no se puede deshacer.`,
      confirmText: 'Castigar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger'});

    if (!confirmed) return;

    this.carteraService
      .writeOffAp(payable.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Cuenta castigada exitosamente');
          this.loadPayables();
          this.loadDashboard();
        },
        error: () => {
          this.toastService.error('Error al castigar la cuenta');
        }});
  }

  // ── Helpers ──────────────────────────────────────────

  readonly formatted_total_pending = computed(() =>
    this.currencyService.format(this.dashboard()?.total_pending || 0),
  );
  readonly formatted_total_overdue = computed(() =>
    this.currencyService.format(this.dashboard()?.total_overdue || 0),
  );
  readonly formatted_scheduled = computed(() =>
    this.currencyService.format(this.dashboard()?.total_scheduled || 0),
  );
  readonly formatted_paid_this_month = computed(() =>
    this.currencyService.format(this.dashboard()?.paid_this_month || 0),
  );

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      open: 'Abierta',
      partial: 'Parcial',
      overdue: 'Vencida',
      paid: 'Pagada',
      written_off: 'Castigada',
      cancelled: 'Cancelada'};
    return labels[status] || status;
  }

  getPriorityLabel(priority: string): string {
    const labels: Record<string, string> = {
      urgent: 'Urgente',
      high: 'Alta',
      normal: 'Normal',
      low: 'Baja'};
    return labels[priority] || priority;
  }

  get hasFilters(): boolean {
    const filterValues = this.filter_values();
    return !!(
      this.search_term() ||
      filterValues['status'] ||
      filterValues['priority']
    );
  }

  // ─── ARCHIVO BANCARIO (QUI-1113) ───────────────────────────
  onDropdownAction(action: string): void {
    if (action === 'bank_export') this.generateBankExport();
  }

  generateBankExport(): void {
    this.carteraService
      .batchExportAp()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.handleBankExport(res.data),
        error: (error) => {
          const { errorCode, userMessage } = parseApiError(error);
          this.toastService.error(errorCode ? userMessage : 'No se pudo generar el archivo bancario');
        },
      });
  }

  private handleBankExport(result: ApBankExportResult): void {
    if (result.count === 0) {
      this.toastService.warning(
        result.skipped.length
          ? 'Ninguna cuenta pendiente tiene la cuenta bancaria del proveedor registrada.'
          : 'No hay cuentas por pagar pendientes para el archivo bancario.',
      );
      return;
    }
    downloadBankExport(result);
    this.toastService.success(bankExportSummary(result, (v) => this.currencyService.format(v)));
    if (result.skipped.length) {
      this.toastService.warning(
        `${result.skipped.length} cuenta(s) quedaron por fuera porque el proveedor no tiene cuenta bancaria registrada.`,
      );
    }
  }
}
