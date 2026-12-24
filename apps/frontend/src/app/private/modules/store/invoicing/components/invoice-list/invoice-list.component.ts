import {
  Component,
  TemplateRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Store } from '@ngrx/store';
import { Observable } from 'rxjs';
import { toSignal } from '@angular/core/rxjs-interop';

import {
  Invoice,
  InvoiceRetryStatus,
} from '../../interfaces/invoice.interface';
import * as InvoicingActions from '../../state/actions/invoicing.actions';
import {
  selectSearch,
  selectStatusFilter,
  selectTypeFilter,
  selectDateFrom,
  selectDateTo,
  selectInvoicesMeta,
  selectPage,
} from '../../state/selectors/invoicing.selectors';

import {
  ListSearchBarComponent,
  ButtonComponent,
  TableColumn,
  TableAction,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
  IconComponent,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
  TooltipComponent,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { formatStoreDate, formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';

/**
 * COLOR DEL ESTADO DE LA FACTURA, en hexadecimal de 7 caracteres.
 *
 * ─── POR QUÉ HEX Y POR QUÉ `type: 'custom'` ─────────────────────────────────
 *
 * Antes esta tabla declaraba `type: 'status'` con nombres semánticos
 * (`'info'`, `'success'`, `'danger'`). Las dos superficies lo ignoraban, cada
 * una a su manera y sin un solo error:
 *
 * · **Escritorio** (`table.component.ts`) sólo mira `colorMap` cuando el tipo
 *   es `'custom'`. Con `'status'` resuelve la clase contra un diccionario
 *   interno fijo que NO conoce `validated`, `sent` ni `accepted` — es decir,
 *   los tres estados más frecuentes de una factura caían en `status-default` y
 *   se pintaban grises, indistinguibles de un borrador.
 * · **Móvil** (`item-list.component.ts`) sí lee el `colorMap`, pero escribe el
 *   valor crudo en `background-color` y `color`. `'success'` no es un color
 *   CSS válido: el navegador descarta la declaración y el badge queda sin
 *   pintar. Además la variante suave sólo se compone cuando el valor es un hex
 *   de 7 caracteres (`#RRGGBB` + alfa `26`/`40`).
 *
 * De ahí las dos reglas: `type: 'custom'` y hex de 7 caracteres. Un color en
 * `#RGB`, `rgb()` o un nombre CSS válido pintaría el texto pero dejaría el
 * fondo transparente.
 *
 * ─── POR QUÉ ESTOS COLORES ──────────────────────────────────────────────────
 *
 * El estado de una factura electrónica es información fiscal, no decoración:
 * `accepted` es el único que significa que la DIAN validó el documento, y
 * `rejected` el único que significa que hay un consecutivo autorizado quemado.
 * Se separan en verde y rojo sin ambigüedad. `validated` y `sent` son etapas
 * intermedias —el documento existe y aún no hay veredicto— y comparten el azul.
 * `voided` y `cancelled` no son lo mismo: anular es un acto fiscal con nota
 * crédito de por medio, cancelar es descartar un borrador, así que el primero
 * va en ámbar y el segundo en gris.
 */
const INVOICE_STATUS_COLORS: Record<string, string> = {
  draft: '#6b7280',
  validated: '#3b82f6',
  sent: '#3b82f6',
  accepted: '#22c55e',
  rejected: '#ef4444',
  voided: '#f59e0b',
  cancelled: '#9ca3af',
};

@Component({
  selector: 'app-invoice-list',
  standalone: true,
  imports: [
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    CardComponent,
    IconComponent,
    TooltipComponent
],
  templateUrl: './invoice-list.component.html',
})
export class InvoiceListComponent {
  readonly invoices = input<Invoice[]>([]);
  readonly loading = input<boolean>(false);

  readonly create = output<void>();
  readonly view = output<Invoice>();
  readonly refresh = output<void>();

  private store = inject(Store);
  private currencyService = inject(CurrencyFormatService);
  private storeSettingsFacade = inject(StoreSettingsFacade);

  /** Custom cell template for the DIAN retry-status chip (Paso 13). */
  readonly retryStatusTemplate =
    viewChild<TemplateRef<unknown>>('retryStatusTemplate');

  constructor() {
    // Wire the chip template into the column once the view resolves
    // (same pattern as reservation-list's serviceTemplate column).
    effect(() => {
      const tpl = this.retryStatusTemplate();
      if (tpl) {
        const retryCol = this.columns.find(
          (col) => col.key === 'retry_status',
        );
        if (retryCol) retryCol.template = tpl;
      }
    });
  }

  // Observables from store for current filter values
  search$: Observable<string> = this.store.select(selectSearch);
  statusFilter$: Observable<string> = this.store.select(selectStatusFilter);
  typeFilter$: Observable<string> = this.store.select(selectTypeFilter);
  meta$ = this.store.select(selectInvoicesMeta);
  readonly meta = toSignal(this.meta$, { initialValue: null as any });
  page$ = this.store.select(selectPage);

  // Local tracking for template binding
  // La búsqueda y los filtros viven en el store: al volver a la lista siguen
  // aplicados, así que la pantalla los lee de ahí y no de una copia vacía.
  readonly searchTerm = toSignal(this.search$, { initialValue: '' });
  private readonly status = toSignal(this.statusFilter$, { initialValue: '' });
  private readonly type = toSignal(this.typeFilter$, { initialValue: '' });
  private readonly dateFrom = toSignal(this.store.select(selectDateFrom), {
    initialValue: '',
  });
  private readonly dateTo = toSignal(this.store.select(selectDateTo), {
    initialValue: '',
  });
  private readonly datePreset = signal('');
  readonly filterValues = computed<FilterValues>(() => ({
    status: this.status(),
    invoice_type: this.type(),
    date_from: this.dateFrom(),
    date_to: this.dateTo(),
    issue_date_preset: this.datePreset(),
  }));

  // Filter configuration for the options dropdown
  filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'draft', label: 'Borrador' },
        { value: 'validated', label: 'Validada' },
        { value: 'sent', label: 'Enviada' },
        { value: 'accepted', label: 'Aceptada' },
        { value: 'rejected', label: 'Rechazada' },
        { value: 'cancelled', label: 'Cancelada' },
        { value: 'voided', label: 'Anulada' },
      ],
    },
    {
      key: 'invoice_type',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Tipos' },
        { value: 'sales_invoice', label: 'Factura de Venta' },
        { value: 'purchase_invoice', label: 'Factura de Compra' },
        { value: 'credit_note', label: 'Nota Crédito' },
        { value: 'debit_note', label: 'Nota Débito' },
        { value: 'export_invoice', label: 'Factura de Exportación' },
      ],
    },
    {
      key: 'issue_date',
      label: 'Fecha de emisión',
      type: 'date-range',
      startKey: 'date_from',
      endKey: 'date_to',
      calendar: true,
      emptyWhenUnset: true,
    },
  ];

  // Dropdown actions
  dropdownActions: DropdownAction[] = [
    {
      label: 'Nueva Factura',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  // Table actions
  tableActions: TableAction[] = [
    {
      label: 'Ver detalle',
      icon: 'eye',
      variant: 'primary',
      action: (row: Invoice) => this.view.emit(row),
    },
  ];

  // Table columns
  columns: TableColumn[] = [
    { key: 'invoice_number', label: 'N° Factura', sortable: true, priority: 1 },
    {
      key: 'invoice_type',
      label: 'Tipo',
      priority: 2,
      transform: (val: any) => this.getTypeLabel(val),
    },
    {
      key: 'customer_name',
      label: 'Cliente',
      sortable: true,
      priority: 1,
      transform: (_val: any, row?: any) => this.resolveInvoiceCustomerName(row),
    },
    {
      key: 'total_amount',
      label: 'Total',
      sortable: true,
      align: 'right',
      priority: 1,
      transform: (val: any) => this.currencyService.format(Number(val) || 0),
    },
    {
      key: 'issue_date',
      label: 'Fecha',
      sortable: true,
      align: 'center',
      priority: 2,
      transform: (val: any) =>
        val ? formatStoreDate(val, this.storeSettingsFacade.timezone()) : '',
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      // `badge: true` es lo que HABILITA la píldora. `table.component.html`
      // condiciona la rama del badge a esta bandera, no a `badgeConfig`: sin
      // ella la celda cae al render de texto plano y toda la configuración de
      // color de abajo queda muerta sin un solo aviso. Es lo que pasaba acá —
      // el estado fiscal de la factura se leía como texto gris corriente,
      // indistinguible de la descripción de al lado.
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: INVOICE_STATUS_COLORS,
      },
      transform: (val: any) => this.getStatusLabel(val),
    },
    {
      key: 'retry_status',
      label: 'Reintento DIAN',
      align: 'center',
      priority: 2,
      // Rendered via #retryStatusTemplate (wired in the constructor
      // effect); transform acts as plain-text fallback only.
      transform: (val: any) => this.getRetryChipLabel(val) || '—',
    },
  ];

  // Card Config for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'invoice_number',
    subtitleTransform: (item: any) => this.resolveInvoiceCustomerName(item),
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      colorMap: INVOICE_STATUS_COLORS,
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    footerKey: 'total_amount',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (val: any) => this.currencyService.format(Number(val) || 0),
    detailKeys: [
      {
        key: 'issue_date',
        label: 'Fecha',
        icon: 'calendar',
        transform: (val: any) =>
          val ? formatStoreDate(val, this.storeSettingsFacade.timezone()) : '-',
      },
      {
        key: 'invoice_type',
        label: 'Tipo',
        icon: 'file-text',
        transform: (val: any) => this.getTypeLabel(val),
      },
      {
        key: 'retry_status',
        label: 'Reintento DIAN',
        icon: 'refresh-cw',
        transform: (val: any) => this.getRetryChipLabel(val) || '—',
        infoIconTransform: (val: any) => this.getRetryChipIcon(val),
        infoIconVariantTransform: (val: any) => {
          const retry = val as InvoiceRetryStatus | null | undefined;
          if (!retry) return undefined;
          if (retry.status === 'failed') return 'danger';
          if (retry.status === 'pending' || retry.status === 'processing')
            return 'warning';
          return undefined;
        },
      },
    ],
  };

  // Event handlers — dispatch NgRx actions instead of local state
  onSearchChange(term: string): void {
    this.store.dispatch(InvoicingActions.setSearch({ search: term }));
  }

  onFilterChange(values: FilterValues): void {
    const statusFilter = (values['status'] as string) || '';
    const typeFilter = (values['invoice_type'] as string) || '';
    this.store.dispatch(InvoicingActions.setStatusFilter({ statusFilter }));
    this.store.dispatch(InvoicingActions.setTypeFilter({ typeFilter }));
    const dateFrom = (values['date_from'] as string) || '';
    const dateTo = (values['date_to'] as string) || '';
    this.datePreset.set((values['issue_date_preset'] as string) || '');
    if (dateFrom !== this.dateFrom() || dateTo !== this.dateTo()) {
      this.store.dispatch(InvoicingActions.setDateRange({ dateFrom, dateTo }));
    }
  }

  onClearFilters(): void {
    this.datePreset.set('');
    this.store.dispatch(InvoicingActions.clearFilters());
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit();
        break;
    }
  }

  onRowClick(invoice: Invoice): void {
    this.view.emit(invoice);
  }

  onPageChange(page: number): void {
    this.store.dispatch(InvoicingActions.setPage({ page }));
  }

  // Helpers

  /**
   * Nombre de cliente a mostrar en la lista, con cascada de fallback.
   *
   * `customer_name` es el SNAPSHOT congelado al emitir; queda en NULL cuando
   * la factura se creó por `customer_id` sin escribir el nombre a mano (bug
   * de persistencia en `invoicing.service.ts`, en corrección aparte). Sin
   * este fallback la columna mostraba "Sin cliente" para facturas que sí
   * tienen un cliente vinculado y emitido correctamente.
   */
  resolveInvoiceCustomerName(invoice: Invoice | null | undefined): string {
    const snapshot = invoice?.customer_name?.trim();
    if (snapshot) return snapshot;
    return customerDisplayName(invoice?.customer, 'Sin cliente');
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      validated: 'Validada',
      sent: 'Enviada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
      cancelled: 'Cancelada',
      voided: 'Anulada',
    };
    return labels[status] || status;
  }

  // ── DIAN retry chip helpers (Paso 13) ─────────────────────

  /** `true` when the invoice has an actionable retry state to surface. */
  hasRetryChip(retry: InvoiceRetryStatus | null | undefined): boolean {
    if (!retry) return false;
    return (
      retry.status === 'pending' ||
      retry.status === 'processing' ||
      retry.status === 'failed'
    );
  }

  getRetryChipLabel(retry: InvoiceRetryStatus | null | undefined): string {
    if (!retry) return '';
    if (retry.status === 'pending' || retry.status === 'processing') {
      return `Reintentando (${retry.attempts}/${retry.max_attempts})`;
    }
    if (retry.status === 'failed') return 'Reintentos agotados';
    return '';
  }

  getRetryChipClass(retry: InvoiceRetryStatus | null | undefined): string {
    if (retry?.status === 'failed') {
      return 'bg-error-light text-error';
    }
    return 'bg-warning-light text-warning';
  }

  getRetryChipIcon(
    retry: InvoiceRetryStatus | null | undefined,
  ): string | undefined {
    if (!retry) return undefined;
    if (retry.status === 'failed') return 'alert-circle';
    if (retry.status === 'pending' || retry.status === 'processing') {
      return 'refresh-cw';
    }
    return undefined;
  }

  getRetryTooltip(retry: InvoiceRetryStatus | null | undefined): string {
    if (!retry) return '';
    const parts: string[] = [];
    if (retry.last_error) {
      parts.push(`Último error: ${retry.last_error}`);
    }
    if (
      retry.next_retry_at &&
      (retry.status === 'pending' || retry.status === 'processing')
    ) {
      parts.push(
        `Próximo intento: ${this.formatRetryDateTime(retry.next_retry_at)}`,
      );
    }
    if (retry.status === 'failed') {
      parts.push(
        `Se agotaron los ${retry.max_attempts} reintentos automáticos.`,
      );
    }
    return parts.join(' · ') || 'Reintento de envío a DIAN';
  }

  /**
   * next_retry_at is a real timestamp (the time matters: backoff of
   * minutes/hours), so store-timezone display with explicit options is
   * the correct pattern per vendix-date-timezone (formatStoreDate/
   * formatDateOnlyUTC are for date-only fields). Previously rendered in the
   * BROWSER's local timezone (`toLocaleString` with no `timeZone`); now
   * sourced from `StoreSettingsFacade.timezone()` so the retry ETA agrees
   * with the store's clock rather than whoever is viewing the screen.
   */
  private formatRetryDateTime(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return formatStoreDateTime(value, this.storeSettingsFacade.timezone(), {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  getTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      sales_invoice: 'Venta',
      purchase_invoice: 'Compra',
      credit_note: 'Nota Crédito',
      debit_note: 'Nota Débito',
      export_invoice: 'Exportación',
    };
    return labels[type] || type;
  }

  get hasFilters(): boolean {
    return !!(
      this.searchTerm() ||
      this.filterValues()['status'] ||
      this.filterValues()['invoice_type'] ||
      this.filterValues()['date_from'] ||
      this.filterValues()['date_to']
    );
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna factura coincide con sus filtros'
      : 'No hay facturas registradas';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience creando su primera factura.';
  }
}
