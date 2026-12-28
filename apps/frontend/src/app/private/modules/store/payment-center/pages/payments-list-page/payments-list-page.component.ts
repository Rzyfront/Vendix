import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { Router } from '@angular/router';
import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  ListSearchBarComponent,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import type {
  ItemListCardConfig,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlDate,
  urlId,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import {
  CHANNEL_LABELS,
  METHOD_TYPE_LABELS,
  PaymentCenterFilters,
  PaymentCenterItem,
  PaymentCenterSummary,
  SOURCE_LABELS,
  STATE_LABELS,
  StoreBankAccount,
  VALIDATION_LABELS,
  VALIDATOR_LABELS,
} from '../../interfaces/payment-center.interface';
import { PaymentDisclaimerComponent } from '../../components/payment-disclaimer/payment-disclaimer.component';
import { PaymentCenterService } from '../../services/payment-center.service';
import { EXPORT_MAX_ROWS, PaymentExportService } from '../../services/payment-export.service';
import {
  bankAccountLabel,
  methodLabel,
  originLabel,
  stateLabel,
  stateVariant,
  listMatchText,
  validationColor,
  validationLabel,
  VARIANT_COLOR,
} from '../../utils/payment-center-view.util';
import { BankConnectionStripComponent } from '../../components/bank-connection-strip/bank-connection-strip.component';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;

/** Rangos de valor del filtro (E9): mínimo y máximo en pesos. */
export const AMOUNT_RANGES: Record<string, { min?: number; max?: number; label: string }> = {
  // Each lower border starts one cent above the previous upper border, so a
  // payment of exactly $100.000 belongs to a single range.
  up_to_100k: { max: 100_000, label: 'Hasta $100.000' },
  '100k_500k': { min: 100_000.01, max: 500_000, label: 'Más de $100.000 hasta $500.000' },
  '500k_2m': { min: 500_000.01, max: 2_000_000, label: 'Más de $500.000 hasta $2.000.000' },
  over_2m: { min: 2_000_000.01, label: 'Más de $2.000.000' },
};

export const SORTS: Record<string, Pick<PaymentCenterFilters, 'sort_by' | 'sort_order'> & { label: string }> = {
  recent: { sort_by: 'created_at', sort_order: 'desc', label: 'Más recientes' },
  oldest: { sort_by: 'created_at', sort_order: 'asc', label: 'Más antiguos' },
  amount_desc: { sort_by: 'amount', sort_order: 'desc', label: 'Mayor valor' },
  amount_asc: { sort_by: 'amount', sort_order: 'asc', label: 'Menor valor' },
};

/** QUI-1331 — filtros que se conservan al abrir un pago y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/payments/list',
  rules: {
    sort: urlOneOf(Object.keys(SORTS).filter((key) => key !== 'recent')),
    date_from: urlDate(),
    date_to: urlDate(),
    validation_state: urlOneOf(Object.keys(VALIDATION_LABELS), true),
    validation_source: urlOneOf(Object.keys(VALIDATOR_LABELS), true),
    state: urlOneOf(Object.keys(STATE_LABELS), true),
    source: urlOneOf(Object.keys(SOURCE_LABELS), true),
    method_type: urlOneOf(Object.keys(METHOD_TYPE_LABELS), true),
    channel: urlOneOf(Object.keys(CHANNEL_LABELS), true),
    bank_account_id: urlId(true),
    has_receipt: urlOneOf(['true', 'false']),
    amount_range: urlOneOf(Object.keys(AMOUNT_RANGES)),
  },
};

/**
 * Filter values of the dropdown → API filters (E9). «Pagado» also sends
 * `captured`, which the options hide to avoid two «Pagado» entries.
 */
export function paymentFiltersFromValues(values: FilterValues): Partial<PaymentCenterFilters> {
  const list = (key: string) => {
    const v = values[key];
    return Array.isArray(v) && v.length ? v.map(String) : undefined;
  };
  const one = (key: string) => {
    const v = values[key];
    return typeof v === 'string' && v ? v : undefined;
  };
  const sort = SORTS[one('sort') ?? 'recent'] ?? SORTS['recent'];
  const range = AMOUNT_RANGES[one('amount_range') ?? ''];
  const receipt = one('has_receipt');
  const states = list('state');
  return {
    date_from: one('date_from'),
    date_to: one('date_to'),
    validation_state: list('validation_state') as PaymentCenterFilters['validation_state'],
    validation_source: list('validation_source'),
    state: states?.includes('succeeded') && !states.includes('captured') ? [...states, 'captured'] : states,
    source: list('source') as PaymentCenterFilters['source'],
    method_type: list('method_type'),
    channel: list('channel'),
    bank_account_id: list('bank_account_id')?.map(Number),
    has_receipt: receipt === undefined ? null : receipt === 'true',
    amount_min: range?.min ?? null,
    amount_max: range?.max ?? null,
    sort_by: sort.sort_by,
    sort_order: sort.sort_order,
  };
}

const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

/**
 * Pestaña «Pagos» (QUI-1197, ticket 3-6): listado unificado de lo que la
 * tienda recibió (órdenes, anticipos, separe y reservas) con tarjetas de
 * resumen, filtros, búsqueda, orden, paginación y export a Excel.
 */
@Component({
  selector: 'app-payments-list-page',
  standalone: true,
  imports: [
    BankConnectionStripComponent,
    StatsComponent,
    CardComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    OptionsDropdownComponent,
    ListSearchBarComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    PaymentDisclaimerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payments-list-page.component.html',
})
export class PaymentsListPageComponent implements OnInit {
  private summarySub?: Subscription;
  private loadSub?: Subscription;
  private readonly api = inject(PaymentCenterService);
  private readonly exporter = inject(PaymentExportService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly restored = this.listUrl.read(LIST_URL);
  /** Búsqueda con la que se vuelve del detalle; después manda lo que se teclee. */
  readonly initialSearch = this.restored.search;

  readonly filters = signal<PaymentCenterFilters>({
    ...paymentFiltersFromValues(this.restored.values),
    search: this.restored.search || undefined,
    page: this.restored.page,
    limit: initialPageSize(PAGE_SIZE),
  });
  readonly filterValues = signal<FilterValues>({ sort: 'recent', ...this.restored.values });
  readonly rows = signal<Array<PaymentCenterItem & { validation_label: string }>>([]);
  readonly total = signal(0);
  readonly totalPages = signal(1);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly summary = signal<PaymentCenterSummary | null>(null);
  readonly summaryLoading = signal(false);
  readonly exporting = signal(false);
  private readonly bankAccounts = signal<StoreBankAccount[]>([]);

  readonly hasActiveFilters = computed(() => {
    const f = this.filters();
    return !!(
      f.search ||
      f.date_from ||
      f.date_to ||
      f.state?.length ||
      f.validation_state?.length ||
      f.validation_source?.length ||
      f.method_type?.length ||
      f.bank_account_id?.length ||
      f.source?.length ||
      f.channel?.length ||
      f.has_receipt != null ||
      f.amount_min != null ||
      f.amount_max != null
    );
  });

  /** «Total recibido» habla del periodo elegido; sin fechas, del mes en curso. */
  readonly periodText = computed(() => (this.filters().date_from || this.filters().date_to ? 'En el periodo elegido' : 'Este mes'));

  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const configs: FilterConfig[] = [
      { key: 'sort', label: 'Ordenar por', type: 'select', options: options(Object.fromEntries(Object.entries(SORTS).map(([k, v]) => [k, v.label]))), defaultValue: 'recent', countsAsActive: false },
      { key: 'date', label: 'Fecha', type: 'date-range', calendar: true, withTime: true, emptyWhenUnset: true, startKey: 'date_from', endKey: 'date_to', presetKey: 'date_preset' },
      { key: 'validation_state', label: 'Estado de validación', type: 'multi-select', options: options(VALIDATION_LABELS), placeholder: 'Todos' },
      { key: 'validation_source', label: 'Validado por', type: 'multi-select', options: options(VALIDATOR_LABELS), placeholder: 'Todos' },
      { key: 'state', label: 'Estado del pago', type: 'multi-select', options: options(this.stateOptions()), placeholder: 'Todos' },
      { key: 'source', label: 'Origen', type: 'multi-select', options: options(SOURCE_LABELS), placeholder: 'Todos' },
      { key: 'method_type', label: 'Método', type: 'multi-select', options: options(METHOD_TYPE_LABELS), placeholder: 'Todos' },
      { key: 'channel', label: 'Canal', type: 'multi-select', options: options(CHANNEL_LABELS), placeholder: 'Todos' },
      { key: 'has_receipt', label: 'Comprobante', type: 'select', options: [{ value: 'true', label: 'Con comprobante' }, { value: 'false', label: 'Sin comprobante' }], placeholder: 'Todos' },
      { key: 'amount_range', label: 'Rango de valor', type: 'select', options: options(Object.fromEntries(Object.entries(AMOUNT_RANGES).map(([k, v]) => [k, v.label]))), placeholder: 'Cualquier valor' },
    ];
    const accounts = this.bankAccounts();
    if (accounts.length) {
      configs.splice(7, 0, {
        key: 'bank_account_id',
        label: 'Cuenta de destino',
        type: 'multi-select',
        options: accounts.map((a) => ({ value: String(a.id), label: a.last4 ? `${a.name} ···${a.last4}` : a.name })),
        placeholder: 'Todas',
      });
    }
    return configs;
  });

  private readonly allColumns: TableColumn[] = [
    { key: 'created_at', label: 'Fecha', transform: (v) => this.formatDate(v) },
    { key: 'customer', label: 'Cliente', transform: (_v, item: PaymentCenterItem) => item.customer?.name || 'Sin cliente' },
    { key: 'origin', label: 'Origen', transform: (_v, item: PaymentCenterItem) => originLabel(item) },
    { key: 'method', label: 'Método', priority: 2, transform: (_v, item: PaymentCenterItem) => methodLabel(item) },
    { key: 'bank_account', label: 'Cuenta de destino', priority: 3, transform: (_v, item: PaymentCenterItem) => bankAccountLabel(item) },
    { key: 'amount', label: 'Valor', align: 'right', transform: (v) => this.currency.format(Number(v) || 0) },
    {
      key: 'state',
      label: 'Estado',
      badge: true,
      badgeConfig: { type: 'custom', colorFn: (v) => VARIANT_COLOR[stateVariant(v)] },
      badgeTransform: (v) => stateLabel(v),
      transform: (v) => stateLabel(v),
    },
    {
      key: 'validation_state',
      label: 'Validación',
      badge: true,
      badgeConfig: { type: 'custom', colorFn: (_v, item: PaymentCenterItem) => validationColor(item) },
      transform: (_v, item: PaymentCenterItem) => validationLabel(item),
    },
    {
      key: 'match',
      label: 'Asistente',
      priority: 2,
      transform: (_v, item: PaymentCenterItem) => listMatchText(item),
    },
    { key: 'has_receipt', label: 'Comprobante', align: 'center', priority: 2, transform: (v) => (v ? 'Sí' : 'No') },
  ];

  private readonly fullCardConfig: ItemListCardConfig = {
    titleKey: 'customer',
    titleTransform: (item: PaymentCenterItem) => item.customer?.name || 'Sin cliente',
    subtitleTransform: (item: PaymentCenterItem) => `${originLabel(item)} · ${this.formatDate(item.created_at)}`,
    // The shared card badge only gets the value of its key, so the text travels in the row.
    badgeKey: 'validation_label',
    badgeConfig: { type: 'custom', colorFn: (_v, item: PaymentCenterItem) => validationColor(item) },
    detailKeys: [
      { key: 'method', label: 'Método', icon: 'credit-card', transform: (_v, item: PaymentCenterItem) => methodLabel(item) },
      { key: 'state', label: 'Estado', icon: 'circle', transform: (v) => stateLabel(v) },
      { key: 'bank_account', label: 'Cuenta', icon: 'landmark', transform: (_v, item: PaymentCenterItem) => bankAccountLabel(item) },
      { key: 'has_receipt', label: 'Comprobante', icon: 'receipt', transform: (v) => (v ? 'Sí' : 'No') },
      { key: 'match', label: 'Asistente', icon: 'sparkles', transform: (_v, item: PaymentCenterItem) => listMatchText(item) },
    ],
    footerKey: 'amount',
    footerLabel: 'Valor',
    footerTransform: (v) => this.currency.format(Number(v) || 0),
    footerStyle: 'prominent',
  };

  readonly actions: TableAction[] = [
    { label: 'Ver detalle', icon: 'eye', variant: 'primary', action: (item: PaymentCenterItem) => this.open(item) },
  ];

  /** «Asistente» column only when the assistant is on (otherwise every row would say «Sin aviso»). */
  readonly assistantOn = signal(false);
  readonly columns = computed(() =>
    this.assistantOn() ? this.allColumns : this.allColumns.filter((c) => c.key !== 'match'),
  );
  readonly cardConfig = computed<ItemListCardConfig>(() =>
    this.assistantOn()
      ? this.fullCardConfig
      : { ...this.fullCardConfig, detailKeys: this.fullCardConfig.detailKeys?.filter((k) => k.key !== 'match') },
  );

  ngOnInit(): void {
    this.load();
    this.loadSummary();
    this.api
      .assistantEnabled()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((on) => this.assistantOn.set(on));
    this.api
      .bankAccounts()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (accounts) => this.setBankAccounts(accounts), error: () => this.setBankAccounts([]) });
  }

  /** Una cuenta del enlace que ya no existe no debe filtrar sin poder quitarse. */
  private setBankAccounts(accounts: StoreBankAccount[]): void {
    this.bankAccounts.set(accounts);
    const values = this.filterValues();
    const chosen = values['bank_account_id'];
    if (!Array.isArray(chosen) || !chosen.length) return;
    const known = chosen.filter((id) => accounts.some((account) => String(account.id) === id));
    if (known.length !== chosen.length) this.onFilterChange({ ...values, bank_account_id: known });
  }

  onSearch(term: string): void {
    this.patch({ search: term.trim() || undefined }, false);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    const changes = paymentFiltersFromValues(values);
    const datesChanged =
      (changes.date_from ?? null) !== (this.filters().date_from ?? null) ||
      (changes.date_to ?? null) !== (this.filters().date_to ?? null);
    this.patch(
      changes,
      datesChanged,
    );
  }

  clearFilters(): void {
    this.filterValues.set({ sort: 'recent' });
    this.filters.set({ page: 1, limit: initialPageSize(PAGE_SIZE), sort_by: 'created_at', sort_order: 'desc', search: this.filters().search });
    this.saveUrl();
    this.load();
    this.loadSummary();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveUrl();
    this.load();
  }

  open(item: PaymentCenterItem): void {
    void this.router.navigate(['/admin/payments/detail', item.ref], { state: { from: '/admin/payments/list' } });
  }

  goToQueue(): void {
    void this.router.navigate(['/admin/payments/queue']);
  }

  async exportExcel(): Promise<void> {
    if (this.exporting()) return;
    this.exporting.set(true);
    try {
      const result = await this.exporter.export(this.filters());
      if (!result.rows) this.toast.info('No hay pagos para exportar con estos filtros.');
      else if (result.truncated) this.toast.warning(`Se exportaron los primeros ${EXPORT_MAX_ROWS} pagos. Acota el rango de fechas para exportar el resto.`);
      else this.toast.success(`Exportaste ${result.rows} pagos`);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible exportar los pagos.');
    } finally {
      this.exporting.set(false);
    }
  }

  retry(): void {
    this.load();
    this.loadSummary();
  }

  money(value: number | null | undefined): string {
    return this.currency.format(Number(value) || 0);
  }

  private stateOptions(): Record<string, string> {
    const { captured: _captured, ...rest } = STATE_LABELS;
    return rest;
  }

  /** Cambia filtros, vuelve a la página 1 y recarga; el resumen solo si cambió el periodo. */
  private patch(changes: Partial<PaymentCenterFilters>, reloadSummary: boolean): void {
    this.filters.update((f) => ({ ...f, ...changes, page: 1 }));
    this.saveUrl();
    this.load();
    if (reloadSummary) this.loadSummary();
  }

  private saveUrl(): void {
    const { search, page } = this.filters();
    this.listUrl.write(LIST_URL, { search: search ?? '', page: page ?? 1, values: this.filterValues() });
  }

  private formatDate(value: unknown): string {
    return typeof value === 'string' && value ? formatPanelDateTime(value, this.storeSettings.timezone()) : '—';
  }

  private load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    // A newer load cancels the previous request, so a stale answer never wins.
    this.loadSub?.unsubscribe();
    this.loadSub = this.api
      .list(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const last = lastPageIfEmptied(result.data.length, result.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.rows.set(result.data.map((item) => ({ ...item, validation_label: validationLabel(item) })));
          this.total.set(result.total);
          this.totalPages.set(result.totalPages);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.rows.set([]);
          this.total.set(0);
          this.loading.set(false);
          this.loadError.set(extractApiErrorMessage(error) || 'No fue posible cargar los pagos.');
        },
      });
  }

  private loadSummary(): void {
    const { date_from, date_to } = this.filters();
    this.summaryLoading.set(true);
    // A newer load cancels the previous request, so a stale answer never wins.
    this.summarySub?.unsubscribe();
    this.summarySub = this.api
      .summary({ date_from, date_to })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (summary) => {
          this.summary.set(summary);
          this.summaryLoading.set(false);
        },
        error: () => {
          this.summary.set(null);
          this.summaryLoading.set(false);
        },
      });
  }
}

