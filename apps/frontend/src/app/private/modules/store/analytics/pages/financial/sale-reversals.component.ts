import { Component, DestroyRef, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
} from '../../../../../../shared/components';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  ScrollableTab,
  ScrollableTabsComponent,
} from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import type { TableAction } from '../../../../../../shared/components/table/table.component';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  ListUrlConfig,
  ListUrlStateService,
  urlDate,
  urlId,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import {
  formatPanelDateTime,
  getDefaultEndDate,
  getDefaultStartDate,
} from '../../../../../../shared/utils/date.util';
import {
  CashSessionOptionRow,
  cashSessionOptionLabel,
} from '../../../shared/utils/cash-session-option.util';
import { AnalyticsRefreshService, Refreshable } from '../../../shared/services/analytics-refresh.service';
import { dateRangeToQueryParams } from '../../../shared/utils/date-range-params.util';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { ExportButtonComponent } from '../../components/export-button/export-button.component';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  AnalyticsService,
  ReversalDetailRow,
  ReversalMovement,
  ReversalSale,
  ReversalView,
  SaleReversalsSummary,
} from '../../services/analytics.service';
import { comparisonLabelFor } from '../../utils/comparison-label.util';
import { ReversalGroupsComponent } from './reversal-groups.component';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

type ReportTab = ReversalView | 'review';

const NO_RECORD = 'Sin registro';

const STAGE_LABELS: Record<string, string> = {
  delivered: 'Ya entregado',
  ready: 'Ya estaba listo',
  sent: 'Después de enviar',
  before_send: 'Antes de enviar',
};

const FOOD_LABELS: Record<string, string> = {
  lost: 'Se perdió',
  returned: 'Volvió a inventario',
};

/** Same groups as the backend (`reversal-reason.util.ts`). */
const REASON_OPTIONS = [
  { value: 'customer_change', label: 'Cliente cambió de opinión' },
  { value: 'service_error', label: 'Error al tomar o cobrar el pedido' },
  { value: 'out_of_stock', label: 'Agotado' },
  { value: 'delay', label: 'Demora' },
  { value: 'bad_condition', label: 'Producto en mal estado' },
  { value: 'duplicate', label: 'Pedido o cobro doble' },
  { value: 'test', label: 'Prueba' },
  { value: 'other', label: 'Otro' },
  { value: 'automatic', label: 'Automática del sistema' },
  { value: 'none', label: 'Sin motivo' },
];

const EXCLUDE_OPTIONS = [
  { value: 'test', label: 'Pruebas' },
  { value: 'bulk', label: 'Masivas o de soporte' },
  { value: 'automatic', label: 'Automáticas del sistema' },
];

/** QUI-1378 */
const DELIVERY_OPTIONS = [
  { value: 'not_prepared', label: 'No se preparó' },
  { value: 'prepared', label: 'Se preparó' },
  { value: 'delivered', label: 'Se entregó' },
];

const MULTI_KEYS = ['person_user_id', 'reason_category', 'delivery_state', 'exclude'] as const;
type MultiKey = (typeof MULTI_KEYS)[number];

const noMulti = (): Record<MultiKey, string[]> => ({
  person_user_id: [],
  reason_category: [],
  delivery_state: [],
  exclude: [],
});

const DATE_PRESETS: NonNullable<DateRangeFilter['preset']>[] = [
  'today', 'yesterday', 'day', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'thisYear', 'lastYear', 'custom',
];

/** QUI-1374: período, filtros, pestaña y página viajan en la URL para volver desde una orden. */
const URL_STATE: ListUrlConfig = {
  path: '/admin/analytics/financial/reversals',
  rules: {
    start_date: urlDate(),
    end_date: urlDate(),
    preset: urlOneOf(DATE_PRESETS),
    // «0» es «Sin registro».
    person_user_id: { accepts: (value) => /^\d{1,9}$/.test(value), multi: true },
    reason_category: urlOneOf(REASON_OPTIONS.map((option) => option.value), true),
    delivery_state: urlOneOf(DELIVERY_OPTIONS.map((option) => option.value), true),
    exclude: urlOneOf(EXCLUDE_OPTIONS.map((option) => option.value), true),
    cash_session_id: urlId(),
    unexplained: urlOneOf(['true']),
    tab: urlOneOf(['sales', 'cancellations', 'kitchen', 'refunds', 'review']),
  },
};

/**
 * QUI-1349 — one report that starts from the sales: what was cancelled and
 * refunded in each one, when, how much, why and who did it.
 */
@Component({
  selector: 'vendix-sale-reversals',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    ExportButtonComponent,
    IconComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    ReversalGroupsComponent,
    RouterLink,
    ScrollableTabsComponent,
    StatsComponent,
  ],
  styles: [
    `
      :host {
        display: block;
        margin: -16px;
        @media (min-width: 768px) { margin: -24px; }
      }
      :host ::ng-deep .stats-container { padding: 0; margin: 0; }
    `,
  ],
  templateUrl: './sale-reversals.component.html',
})
export class SaleReversalsComponent implements OnInit, Refreshable {
  private readonly analyticsService = inject(AnalyticsService);
  private readonly analyticsRefresh = inject(AnalyticsRefreshService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly downloads = inject(ReportDownloadService);
  private readonly router = inject(Router);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly urlState = inject(ListUrlStateService);

  /** Rango compartido con las demás vistas de Analíticas y Reportes. */
  readonly dateRange = inject(DateRangeSyncService).dateRange;
  /** QUI-1402 — «Reembolsos» tiene lo que se resolvió sin devolver dinero. */
  readonly refundsParams = computed(() => dateRangeToQueryParams(this.dateRange()));
  private readonly multi = signal(noMulti());
  /** QUI-1378 — with a session chosen, the period does not apply. */
  private readonly cashSessionId = signal<string | null>(null);
  private readonly unexplained = signal(false);
  private readonly cashSessions = signal<CashSessionOptionRow[]>([]);

  readonly loading = signal(true);
  readonly summary = signal<SaleReversalsSummary | null>(null);
  readonly summaryError = signal(false);
  readonly exporting = signal(false);

  readonly activeTab = signal<ReportTab>('sales');
  readonly sales = signal<ReversalSale[]>([]);
  readonly details = signal<ReversalDetailRow[]>([]);
  readonly listLoading = signal(true);
  readonly listError = signal(false);
  readonly listLimit = initialPageSize(20);
  readonly listPage = signal(1);
  readonly listTotal = signal(0);
  readonly listTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.listTotal() / this.listLimit)),
  );
  /** Names seen so far: a chosen person keeps its name when the period changes. */
  private readonly people = signal<ReadonlyMap<string, string>>(new Map());

  /** A newer load cancels the previous one. */
  private summarySub?: Subscription;
  private listSub?: Subscription;

  readonly tabs = computed<ScrollableTab[]>(() => [
    { id: 'sales', label: 'Por venta', icon: 'receipt' },
    { id: 'cancellations', label: 'Cancelaciones', icon: 'circle-x' },
    ...(this.summary()?.is_restaurant
      ? [{ id: 'kitchen', label: 'Cocina', icon: 'chef-hat' }]
      : []),
    { id: 'refunds', label: 'Devoluciones', icon: 'undo-2' },
    { id: 'review', label: 'Para revisar', icon: 'eye' },
  ]);

  // ---------------------------------------------------------------- cards

  readonly rateLabel = computed(() => {
    const rate = this.summary()?.cancellations.rate;
    if (this.cashSessionId()) return '—';
    return rate === null || rate === undefined ? 'Sin ventas' : this.percent(rate);
  });
  readonly cancelledHint = computed(() => this.growthLabel(this.summary()?.cancellations.amount_growth));
  readonly refundedHint = computed(() => this.growthLabel(this.summary()?.refunds.amount_growth));
  readonly cancelledCountHint = computed(() => {
    const c = this.summary()?.cancellations;
    return c ? `${c.items} productos en ${c.sales} ventas` : '';
  });
  readonly refundDelayLabel = computed(() =>
    this.duration(this.summary()?.refunds.median_minutes_since_payment ?? null),
  );

  // -------------------------------------------------------------- filters

  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const names = new Map(this.people());
    for (const id of this.multi().person_user_id) {
      if (!names.has(id)) names.set(id, `Usuario #${id}`);
    }
    return [
      { key: 'date_range', type: 'date-range', calendar: true, withTime: true, label: 'Período' },
      {
        key: 'person_user_id',
        type: 'multi-select',
        label: 'Quién lo hizo',
        placeholder: 'Todas las personas',
        options: [...names].map(([value, label]) => ({ value, label })),
      },
      {
        key: 'reason_category',
        type: 'multi-select',
        label: 'Motivo',
        placeholder: 'Todos los motivos',
        options: REASON_OPTIONS,
      },
      {
        key: 'cash_session_id',
        type: 'select',
        label: 'Sesión de caja',
        placeholder: 'Todas',
        searchable: true,
        options: this.sessionOptions(),
        helpText: this.cashSessionId() ? 'Se ve toda la sesión, sin importar el período' : undefined,
      },
      {
        key: 'delivery_state',
        type: 'multi-select',
        label: 'Estado de entrega',
        placeholder: 'Todos',
        options: DELIVERY_OPTIONS,
      },
      {
        key: 'unexplained',
        type: 'select',
        label: 'Entregados sin explicación',
        placeholder: 'Se muestran todas',
        options: [{ value: 'true', label: 'Solo sin explicación' }],
      },
      {
        key: 'exclude',
        type: 'multi-select',
        label: 'Sin contar',
        placeholder: 'Se cuentan todas',
        options: EXCLUDE_OPTIONS,
      },
    ];
  });

  private readonly sessionOptions = computed(() => {
    const tz = this.settingsFacade.timezone();
    const options = this.cashSessions().map((s) => ({
      value: String(s.id),
      label: cashSessionOptionLabel(s, tz),
    }));
    // The session can come from a closing outside the period on screen.
    const chosen = this.cashSessionId();
    return chosen && !options.some((o) => o.value === chosen)
      ? [{ value: chosen, label: `Sesión #${chosen}` }, ...options]
      : options;
  });

  readonly filterValues = computed<FilterValues>(() => {
    const range = this.dateRange();
    return {
      date_range_start: range.start_date || null,
      date_range_end: range.end_date || null,
      date_range_preset: range.preset || null,
      ...this.multi(),
      cash_session_id: this.cashSessionId(),
      unexplained: this.unexplained() ? 'true' : null,
    };
  });

  /** The same filters for the totals, the detail and the file. */
  private query(): Record<string, unknown> {
    const multi = this.multi();
    const query: Record<string, unknown> = { date_range: this.dateRange() };
    for (const key of MULTI_KEYS) {
      if (multi[key].length) query[key] = multi[key].join(',');
    }
    if (this.cashSessionId()) query['cash_session_id'] = this.cashSessionId();
    if (this.unexplained()) query['unexplained'] = 'true';
    return query;
  }

  onFilterChange(values: FilterValues): void {
    const start = values['date_range_start'] as string | null;
    const end = values['date_range_end'] as string | null;
    if (start && end) {
      this.dateRange.set({
        start_date: start,
        end_date: end,
        preset: (values['date_range_preset'] || 'custom') as DateRangeFilter['preset'],
      });
    }
    const list = (key: MultiKey): string[] => {
      const value = values[key];
      return Array.isArray(value) ? value : [];
    };
    this.multi.set({
      person_user_id: list('person_user_id'),
      reason_category: list('reason_category'),
      delivery_state: list('delivery_state'),
      exclude: list('exclude'),
    });
    this.cashSessionId.set((values['cash_session_id'] as string | null) || null);
    this.unexplained.set(values['unexplained'] === 'true');
    this.loadCashSessions();
    this.loadData();
  }

  onClearAllFilters(): void {
    this.dateRange.set({
      start_date: getDefaultStartDate(),
      end_date: getDefaultEndDate(),
      preset: 'thisMonth',
    });
    this.multi.set(noMulti());
    this.cashSessionId.set(null);
    this.unexplained.set(false);
    this.loadCashSessions();
    this.loadData();
  }

  // --------------------------------------------------------------- detail

  readonly rowActions: TableAction[] = [
    {
      label: 'Ver orden',
      icon: 'eye',
      variant: 'ghost',
      opensDetail: true,
      action: (row: ReversalDetailRow) => this.router.navigate(['/admin/orders', row.order_id]),
    },
  ];

  readonly columns = computed<TableColumn[]>(() => {
    const date = (key: string, label: string, priority = 1): TableColumn => ({
      key,
      label,
      priority,
      defaultValue: '-',
      transform: (value: string) => this.dateTime(value),
    });
    const money = (key: string, label: string, priority = 1): TableColumn => ({
      key,
      label,
      priority,
      align: 'right',
      defaultValue: NO_RECORD,
      transform: (value: number) => this.money(value),
    });
    const order: TableColumn = { key: 'order_number', label: 'Orden', priority: 1 };
    const seller: TableColumn = { key: 'seller_name', label: 'Mesero o cajero', priority: 2 };
    const reason: TableColumn = {
      key: 'reason_label',
      label: 'Motivo',
      priority: 1,
      transform: (_: string, row: ReversalDetailRow) => this.reasonText(row),
    };
    const product: TableColumn = {
      key: 'product_name',
      label: 'Producto',
      priority: 1,
      transform: (_: string, row: ReversalDetailRow) => this.productLabel(row),
    };
    switch (this.activeTab()) {
      case 'kitchen':
        return [
          {
            key: 'stage',
            label: 'Cuándo',
            priority: 1,
            transform: (value: string) => STAGE_LABELS[value] ?? value,
          },
          order,
          product,
          money('amount', 'Valor'),
          seller,
          date('delivered_at', 'Entrega', 2),
          date('at', 'Cancelación'),
          { key: 'person_name', label: 'Canceló', priority: 1 },
          reason,
          {
            key: 'food',
            label: 'Comida',
            priority: 3,
            defaultValue: '-',
            transform: (value: string) => FOOD_LABELS[value] ?? value,
          },
          money('cost', 'Costo', 3),
        ];
      case 'refunds':
        return [
          date('at', 'Fecha'),
          order,
          product,
          money('amount', 'Devuelto'),
          reason,
          { key: 'person_name', label: 'Devolvió', priority: 1 },
          { key: 'collector_name', label: 'Cobró', priority: 2, defaultValue: NO_RECORD },
          { key: 'refund_method', label: 'Medio', priority: 2, defaultValue: NO_RECORD },
          {
            key: 'minutes_since_payment',
            label: 'Después del cobro',
            priority: 3,
            defaultValue: NO_RECORD,
            transform: (value: number) => this.duration(value),
          },
        ];
      default:
        return [
          date('at', 'Fecha'),
          order,
          product,
          money('amount', 'Valor'),
          reason,
          { key: 'person_name', label: 'Canceló', priority: 1 },
          seller,
          { key: 'table_name', label: 'Mesa', priority: 3, defaultValue: '-' },
        ];
    }
  });

  readonly cardConfig = computed<ItemListCardConfig>(() => ({
    titleKey: 'product_name',
    titleTransform: (row: ReversalDetailRow) => this.productLabel(row),
    subtitleTransform: (row: ReversalDetailRow) => row.order_number,
    detailKeys: this.columns()
      .filter((c) => !['product_name', 'order_number', 'amount'].includes(c.key))
      .map((c) => ({ key: c.key, label: c.label, defaultValue: c.defaultValue, transform: c.transform })),
    footerKey: 'amount',
    footerLabel: this.activeTab() === 'refunds' ? 'Devuelto' : 'Valor',
    footerTransform: (value: number) => this.money(value),
  }));

  saleLine(sale: ReversalSale): string {
    return [
      sale.sold_at ? this.dateTime(sale.sold_at) : null,
      sale.customer_name,
      sale.table_name,
      `Atendió: ${sale.seller_name}`,
      sale.collector_name ? `Cobró: ${sale.collector_name}` : null,
      sale.payment_methods.join(', ') || null,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  movementLine(m: ReversalMovement): string {
    return [
      this.dateTime(m.at),
      m.person_name,
      this.reasonText(m),
      m.delivered_at ? `Entregado ${this.dateTime(m.delivered_at)}` : null,
      m.refund_method,
      m.unexplained ? 'Sin explicación' : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  productLabel(m: ReversalMovement): string {
    // A refund already lists its products with their quantities.
    return m.kind === 'refund' || m.scope === 'order'
      ? m.product_name
      : `${m.quantity} × ${m.product_name}`;
  }

  /** What was written; without it, the group it falls in («Sin motivo»). */
  private reasonText(m: ReversalMovement): string {
    return m.reason?.trim() || m.reason_label;
  }

  /** `at` and friends are instants: render them in the STORE timezone. */
  dateTime(value: string): string {
    return formatPanelDateTime(value, this.settingsFacade.timezone());
  }

  private money(value: number): string {
    return this.currencyService.format(Number(value) || 0);
  }

  private percent(value: number): string {
    return `${value.toFixed(1).replace('.', ',')} %`;
  }

  private growthLabel(growth: number | null | undefined): string {
    if (!this.summary() || this.cashSessionId()) return '';
    const previous = comparisonLabelFor(this.dateRange().preset);
    if (growth === null || growth === undefined) return `Sin datos de ${previous} para comparar`;
    return `${growth > 0 ? '+' : ''}${this.percent(growth)} vs ${previous}`;
  }

  private duration(minutes: number | null): string {
    if (minutes === null) return NO_RECORD;
    if (minutes < 60) return `${minutes} min`;
    if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    return `${Math.round(minutes / 1440)} días`;
  }

  // ----------------------------------------------------------------- data

  constructor() {
    // La señal es global: un «Actualizar» anterior a esta pantalla no cuenta.
    const initial = this.analyticsRefresh.refreshSignal();
    effect(() => {
      if (this.analyticsRefresh.refreshSignal() !== initial) untracked(() => this.loadData());
    });
  }

  ngOnInit(): void {
    this.restoreFromUrl();
    this.currencyService.loadCurrency();
    this.loadCashSessions();
    this.loadSummary();
    this.loadList();
  }

  private restoreFromUrl(): void {
    const { values, page } = this.urlState.read(URL_STATE);
    const { start_date, end_date, preset, tab } = values as Record<string, string | undefined>;
    if (start_date && end_date) {
      this.dateRange.set({ start_date, end_date, preset: preset as DateRangeFilter['preset'] });
    }
    const list = (key: MultiKey): string[] => (values[key] as string[] | undefined) ?? [];
    this.multi.set({
      person_user_id: list('person_user_id'),
      reason_category: list('reason_category'),
      delivery_state: list('delivery_state'),
      exclude: list('exclude'),
    });
    this.cashSessionId.set((values['cash_session_id'] as string | undefined) ?? null);
    this.unexplained.set(values['unexplained'] === 'true');
    if (tab) this.activeTab.set(tab as ReportTab);
    this.listPage.set(page);
  }

  private saveToUrl(): void {
    const { start_date, end_date, preset } = this.dateRange();
    this.urlState.write(URL_STATE, {
      search: '',
      page: this.listPage(),
      values: {
        start_date,
        end_date,
        preset: preset ?? null,
        ...this.multi(),
        cash_session_id: this.cashSessionId(),
        unexplained: this.unexplained() ? 'true' : null,
        tab: this.activeTab() === 'sales' ? null : this.activeTab(),
      },
    });
  }

  refresh(): void {
    this.loadData();
  }

  loadData(): void {
    this.loadSummary();
    this.listPage.set(1);
    this.saveToUrl();
    this.loadList();
  }

  private sessionsSub?: Subscription;
  private sessionsRange = '';

  /** Sessions of the period, for the filter. */
  private loadCashSessions(): void {
    const { start_date, end_date } = this.dateRange();
    const range = `${start_date}|${end_date}`;
    if (range === this.sessionsRange) return;
    this.sessionsRange = range;
    this.sessionsSub?.unsubscribe();
    this.sessionsSub = this.analyticsService
      .getCashSessionOptions({ date_from: start_date, date_to: end_date })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (sessions) => this.cashSessions.set(sessions),
        error: () => {
          this.sessionsRange = '';
          this.cashSessions.set([]);
        },
      });
  }

  loadSummary(): void {
    this.summarySub?.unsubscribe();
    this.loading.set(true);
    this.summaryError.set(false);
    this.summarySub = this.analyticsService
      .getSaleReversalsSummary(this.query())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const summary = response?.data ?? null;
          this.summary.set(summary);
          if (summary) {
            this.people.update((known) => {
              const next = new Map(known);
              for (const p of summary.people) next.set(String(p.id), p.name);
              return next;
            });
            // «Cocina» puede venir en la URL de una tienda que no es restaurante.
            if (!this.tabs().some((tab) => tab.id === this.activeTab())) this.selectTab('sales');
          }
          this.loading.set(false);
        },
        error: () => {
          this.summary.set(null);
          this.summaryError.set(true);
          this.loading.set(false);
        },
      });
  }

  loadList(): void {
    this.listSub?.unsubscribe();
    const view = this.activeTab();
    if (view === 'review') return;
    this.listLoading.set(true);
    this.listError.set(false);
    this.listSub = this.analyticsService
      .getSaleReversalsList<ReversalSale | ReversalDetailRow>({
        ...this.query(),
        view,
        page: this.listPage(),
        limit: this.listLimit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const rows = response?.data ?? [];
          this.sales.set(view === 'sales' ? (rows as ReversalSale[]) : []);
          this.details.set(view === 'sales' ? [] : (rows as ReversalDetailRow[]));
          this.listTotal.set(response?.meta?.total ?? 0);
          // La página de la URL pudo quedarse sin filas: se muestra la última que existe.
          if (this.listPage() > this.listTotalPages()) {
            this.onPageChange(this.listTotalPages());
            return;
          }
          this.listLoading.set(false);
        },
        error: () => {
          this.sales.set([]);
          this.details.set([]);
          this.listTotal.set(0);
          this.listError.set(true);
          this.listLoading.set(false);
        },
      });
  }

  selectTab(id: string): void {
    if (id === this.activeTab()) return;
    this.activeTab.set(id as ReportTab);
    // Rows of the previous tab have other columns: never show them under this one.
    this.sales.set([]);
    this.details.set([]);
    this.listTotal.set(0);
    this.listPage.set(1);
    this.saveToUrl();
    this.loadList();
  }

  onPageChange(page: number): void {
    this.listPage.set(page);
    this.saveToUrl();
    this.loadList();
  }

  exportReport(): void {
    // Con una sesión el período no aplica: el archivo se llama como la sesión.
    const session = this.cashSessionId();
    const base = 'devoluciones_y_cancelaciones';
    this.downloads.download(
      this.analyticsService.exportReport('financial/reversals', this.query()),
      session
        ? { base: `${base}_sesion_${session}`, range: null }
        : { base, range: this.dateRange() },
      this.exporting,
    );
  }
}
