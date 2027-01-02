import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import {
  FilterConfig,
  FilterValues,
  InputsearchComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { formatPanelDateTime } from '../../../../../shared/utils/date.util';
import {
  ReceivedCertificateRow,
  ReceivedCertificatesQuery,
} from '../interfaces/received-certificate.interface';
import { WithholdingReceivedCertificatesService } from '../services/withholding-received-certificates.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

/**
 * Certificate status colors. The table looks the badge up by `String(value)`
 * (`true`/`false`); the mobile card maps a boolean to `active`/`inactive`.
 */
const STATUS_COLORS = {
  true: '#16a34a',
  false: '#d97706',
  active: '#16a34a',
  inactive: '#d97706',
};

/**
 * "Certificados recibidos de clientes" (QUI-576): sales where a withholding
 * agent customer withheld (role='suffered'), with the total withheld and
 * whether its withholding certificate was attached to the order. Search by
 * order/customer, filter by certificate status and sale date; the file is
 * downloaded with this module's endpoint (`withholding:read`, signed URL, 5
 * minutes), so an accountant without order permissions can open it.
 */
@Component({
  selector: 'app-withholding-received-certificates',
  standalone: true,
  imports: [
    ResponsiveDataViewComponent,
    PaginationComponent,
    OptionsDropdownComponent,
    InputsearchComponent,
  ],
  template: `
    <div class="bg-[var(--color-surface)] rounded-lg shadow">
      <div class="p-4 border-b border-border">
        <div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div class="min-w-0">
            <h2 class="text-lg font-semibold text-text-primary">
              Certificados recibidos de clientes
            </h2>
            <p class="text-xs text-text-secondary">
              Ventas donde el cliente agente retenedor practicó retención y su certificado.
            </p>
          </div>
          <div class="flex items-center gap-2 w-full md:flex-1">
            <app-inputsearch
              class="flex-1 shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
              size="sm"
              placeholder="Buscar por orden o cliente..."
              [debounceTime]="300"
              (searchChange)="onSearchChange($event)"
            ></app-inputsearch>
            <app-options-dropdown
              class="shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
              [adaptive]="true"
              [filters]="filterConfigs"
              [filterValues]="filterValues()"
              [isLoading]="loading()"
              (filterChange)="onFilterChange($event)"
              (clearAllFilters)="onFilterChange({})"
            />
          </div>
        </div>
      </div>

      <div class="p-2 md:p-4">
        <app-responsive-data-view
          [data]="rows()"
          [columns]="columns"
          [cardConfig]="cardConfig"
          [actions]="actions"
          [loading]="loading()"
          emptyMessage="Sin ventas con retención del cliente"
          emptyTitle="No hay certificados por recibir"
          emptyDescription="Aquí aparecen las ventas a clientes agentes retenedores que practicaron retención."
        />
        <app-pagination
          [currentPage]="page()"
          [totalPages]="totalPages()"
          [total]="totalItems()"
          [limit]="limit"
          infoStyle="range"
          (pageChange)="onPageChange($event)"
        ></app-pagination>
      </div>
    </div>
  `,
})
export class WithholdingReceivedCertificatesComponent {
  private readonly service = inject(WithholdingReceivedCertificatesService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly rows = signal<ReceivedCertificateRow[]>([]);
  readonly loading = signal(false);
  readonly totalItems = signal(0);
  readonly page = signal(1);
  readonly limit = initialPageSize(10);
  readonly search = signal('');
  readonly filterValues = signal<FilterValues>({});
  private readonly downloading = signal<number | null>(null);

  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.limit) || 1);
  private readonly timezone = computed(() => this.settings.timezone());

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Certificado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'with', label: 'Con certificado' },
        { value: 'without', label: 'Sin certificado' },
      ],
    },
    {
      key: 'range',
      label: 'Fecha de la venta',
      type: 'date-range',
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
    },
  ];

  readonly columns: TableColumn[] = [
    { key: 'order_number', label: 'Orden', priority: 1 },
    {
      key: 'order_date',
      label: 'Fecha',
      priority: 2,
      transform: (value: string | null) => this.dateText(value),
    },
    {
      key: 'customer',
      label: 'Cliente',
      priority: 1,
      transform: (value: ReceivedCertificateRow['customer']) => this.customerText(value),
    },
    {
      key: 'withholding_amount',
      label: 'Retención',
      align: 'right',
      priority: 1,
      transform: (value: number) => this.formatCurrency(value),
    },
    {
      key: 'has_certificate',
      label: 'Certificado',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: { type: 'custom', colorMap: STATUS_COLORS },
      transform: (value: boolean) => this.statusLabel(value),
    },
    {
      key: 'certificate',
      label: 'Archivo',
      priority: 3,
      transform: (value: ReceivedCertificateRow['certificate']) =>
        value ? `${value.original_name} · ${this.dateTimeText(value.uploaded_at)}` : '—',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'order_number',
    subtitleKey: 'customer',
    subtitleTransform: (item: ReceivedCertificateRow) => this.customerText(item.customer),
    avatarFallbackIcon: 'file-text',
    avatarShape: 'square',
    badgeKey: 'has_certificate',
    badgeConfig: { type: 'status', size: 'sm', colorMap: STATUS_COLORS },
    badgeTransform: (value: boolean) => this.statusLabel(value),
    detailKeys: [
      {
        key: 'order_date',
        label: 'Fecha',
        icon: 'calendar',
        transform: (value: string | null) => this.dateText(value),
      },
      {
        key: 'certificate',
        label: 'Archivo',
        icon: 'paperclip',
        transform: (value: ReceivedCertificateRow['certificate']) =>
          value?.original_name ?? 'Sin certificado',
      },
    ],
    footerKey: 'withholding_amount',
    footerLabel: 'Retención',
    footerStyle: 'prominent',
    footerTransform: (value: number) => this.formatCurrency(value),
  };

  readonly actions: TableAction[] = [
    {
      label: 'Descargar certificado',
      icon: 'download',
      variant: 'ghost',
      show: (item: ReceivedCertificateRow) => item.has_certificate,
      disabled: (item: ReceivedCertificateRow) => this.downloading() === item.order_id,
      action: (item: ReceivedCertificateRow) => this.download(item),
    },
    {
      label: 'Ver orden',
      icon: 'eye',
      variant: 'ghost',
      opensDetail: true,
      action: (item: ReceivedCertificateRow) =>
        void this.router.navigate(['/admin/orders', item.order_id]),
    },
  ];

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    const query: ReceivedCertificatesQuery = { page: this.page(), limit: this.limit };
    const search = this.search().trim();
    if (search) query.search = search;
    const { status, range_start, range_end } = this.filterValues();
    if (status === 'with' || status === 'without') query.status = status;
    if (typeof range_start === 'string' && range_start) query.date_from = range_start;
    if (typeof range_end === 'string' && range_end) query.date_to = range_end;

    this.service
      .listReceived(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.rows.set(response.data ?? []);
          this.totalItems.set(response.meta?.total ?? 0);
          this.loading.set(false);
        },
        error: () => {
          this.rows.set([]);
          this.totalItems.set(0);
          this.loading.set(false);
        },
      });
  }

  onSearchChange(term: string): void {
    this.search.set(term ?? '');
    this.page.set(1);
    this.load();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    this.page.set(1);
    this.load();
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  private download(item: ReceivedCertificateRow): void {
    const fileId = item.certificate?.file_id;
    if (!fileId || this.downloading() !== null) return;
    this.downloading.set(item.order_id);
    this.service
      .certificateDownloadUrl(item.order_id, fileId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.downloading.set(null);
          window.open(result.url, '_blank', 'noopener');
        },
        error: () => {
          this.downloading.set(null);
          this.toast.error('No pudimos abrir el certificado. Inténtalo de nuevo.');
        },
      });
  }

  private customerText(customer: ReceivedCertificateRow['customer']): string {
    if (!customer) return '—';
    return customer.document_number
      ? `${customer.name} · ${customer.document_number}`
      : customer.name;
  }

  private statusLabel(value: boolean): string {
    return value ? 'Con certificado' : 'Sin certificado';
  }

  /** Con hora: el filtro permite elegirla. */
  private dateText(value: string | null): string {
    return value ? this.dateTimeText(value) : '—';
  }

  private dateTimeText(value: string): string {
    return formatPanelDateTime(value, this.timezone());
  }

  /** Store default currency format (with decimals), same as the order detail. */
  private formatCurrency(value: number | string): string {
    return this.currencyService.format(Number(value) || 0);
  }
}
