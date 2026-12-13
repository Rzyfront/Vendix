import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  CardComponent,
  EmptyStateComponent,
  InputComponent,
  ResponsiveDataViewComponent,
  ScrollableTabsComponent,
  SpinnerComponent,
  StickyHeaderComponent,
} from '../../../../../../shared/components';
import type {
  ItemListCardConfig,
  ScrollableTab,
  StickyHeaderActionButton,
  TableColumn,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmAdsService } from '../shared/crm-ads.service';
import { CrmAdsGroupBy, CrmAdsMetrics, CrmAdsReport, CrmAdsReportRow } from '../shared/crm-ads.interface';
import { formatDateOnly, formatRoas } from '../shared/crm.utils';
import { CrmAdsManageModalComponent } from './crm-ads-manage-modal.component';

const GROUP_TABS: ScrollableTab[] = [
  { id: 'ad', label: 'Por anuncio', icon: 'megaphone' },
  { id: 'campaign', label: 'Por campaña', icon: 'tag' },
];

const DEFAULT_WINDOW_DAYS = 30;
const EMPTY = '—';

/**
 * Clientes → Anuncios: results of Meta «Click to WhatsApp» ads, by ad or by
 * campaign label. Attribution rule (also enforced by the API): opportunities
 * and sales (delivered or finished orders, amount without VAT) of the customer
 * within the window since their first chat for that ad.
 */
@Component({
  selector: 'app-crm-ads',
  standalone: true,
  imports: [
    FormsModule,
    CardComponent,
    EmptyStateComponent,
    InputComponent,
    ResponsiveDataViewComponent,
    ScrollableTabsComponent,
    SpinnerComponent,
    StickyHeaderComponent,
    CrmAdsManageModalComponent,
  ],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Anuncios"
        subtitle="Cuántos chats, clientes y ventas trajo cada anuncio de Meta."
        icon="megaphone"
        [actions]="headerActions()"
        (actionClicked)="manageOpen.set(true)"
      ></app-sticky-header>

      <app-card>
        <div class="mb-4 flex flex-col gap-3">
          <app-scrollable-tabs
            [tabs]="tabs"
            [activeTab]="groupBy()"
            size="sm"
            ariaLabel="Agrupar resultados"
            (tabChange)="setGroupBy($event)"
          ></app-scrollable-tabs>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <app-input
              label="Desde"
              type="date"
              [ngModel]="dateFrom()"
              (ngModelChange)="setDate('from', $event)"
            ></app-input>
            <app-input
              label="Hasta"
              type="date"
              [error]="rangeInvalid() ? 'Debe ser igual o posterior a «Desde».' : undefined"
              [ngModel]="dateTo()"
              (ngModelChange)="setDate('to', $event)"
            ></app-input>
            <app-input
              label="Ventana (días)"
              type="number"
              [min]="1"
              [max]="365"
              [ngModel]="windowDays()"
              [error]="windowError() ?? undefined"
              (ngModelChange)="setWindow($event)"
            ></app-input>
          </div>
          <p class="text-xs text-text-secondary">
            Se cuentan las oportunidades y ventas (pedidos entregados o finalizados, monto sin IVA)
            del cliente dentro de la ventana desde su primer chat por ese anuncio.
          </p>
          @if (report(); as r) {
            <p class="text-xs font-semibold text-text-primary">
              Chats del {{ dateOnly(r.date_from) }} al {{ dateOnly(r.date_to) }} · ventana de
              {{ r.window_days }} días
            </p>
          }
        </div>

        @if (error()) {
          <app-empty-state
            icon="alert-triangle"
            title="No pudimos cargar el reporte"
            [description]="error()!"
            [showActionButton]="false"
            [showRefreshButton]="true"
            (refreshClick)="load()"
          ></app-empty-state>
        } @else if (loading() && !report()) {
          <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
        } @else {
          @if (report(); as r) {
            @if (r.rows.length) {
              <dl
                class="mb-4 grid grid-cols-2 gap-3 rounded-2xl border border-border bg-surface p-3 text-sm sm:grid-cols-4 lg:grid-cols-5"
                aria-label="Totales"
              >
                @for (item of totals(); track item.label) {
                  <div class="flex flex-col gap-0.5">
                    <dt class="text-xs font-semibold text-text-secondary">{{ item.label }}</dt>
                    <dd class="font-bold text-text-primary">{{ item.value }}</dd>
                  </div>
                }
              </dl>
            }
          }
          <!-- Pagination exception: aggregated report, one row per ad/campaign. -->
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns()"
            [cardConfig]="cardConfig()"
            [loading]="loading()"
            emptyIcon="megaphone"
            emptyTitle="Sin resultados de anuncios"
            emptyDescription="Cuando un cliente escriba desde un anuncio de Meta, aparecerá aquí."
          ></app-responsive-data-view>

        }
      </app-card>

      @if (canManage()) {
        <app-crm-ads-manage-modal
          [(isOpen)]="manageOpen"
          (changed)="load()"
        ></app-crm-ads-manage-modal>
      }
    </section>
  `,
})
export class CrmAdsComponent {
  private readonly api = inject(CrmAdsService);
  private readonly auth = inject(AuthFacade);
  private readonly currency = inject(CurrencyFormatService);

  protected readonly tabs = GROUP_TABS;
  protected readonly groupBy = signal<CrmAdsGroupBy>('ad');
  protected readonly dateFrom = signal('');
  protected readonly dateTo = signal('');
  protected readonly windowDays = signal<number>(DEFAULT_WINDOW_DAYS);
  protected readonly windowError = signal<string | null>(null);
  protected readonly dateOnly = formatDateOnly;
  protected readonly report = signal<CrmAdsReport | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly manageOpen = signal(false);
  private requestSeq = 0;

  protected readonly canManage = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_campaigns:send'),
  );
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() =>
    this.canManage()
      ? [{ id: 'manage', label: 'Administrar anuncios', icon: 'settings', variant: 'outline' }]
      : [],
  );
  protected readonly rows = computed(() => this.report()?.rows ?? []);
  /** `YYYY-MM-DD` strings compare in calendar order. */
  protected readonly rangeInvalid = computed(
    () => !!this.dateFrom() && !!this.dateTo() && this.dateFrom() > this.dateTo(),
  );

  /** Rebuilt when the store currency resolves, so formatted amounts repaint. */
  protected readonly columns = computed<TableColumn[]>(() => {
    this.currency.resolution();
    const money = (v: string | null) => this.money(v);
    const label = this.groupBy() === 'ad' ? 'Anuncio' : 'Campaña';
    return [
      { key: 'label', label, priority: 0 },
      { key: 'chats', label: 'Chats', align: 'right', priority: 1 },
      { key: 'new_customers', label: 'Clientes nuevos', align: 'right', priority: 2 },
      { key: 'opportunities', label: 'Oportunidades', align: 'right', priority: 3 },
      { key: 'sales_count', label: 'Ventas', align: 'right', priority: 1 },
      { key: 'sales_amount', label: 'Monto vendido', align: 'right', transform: money, priority: 1 },
      { key: 'investment', label: 'Inversión', align: 'right', transform: money, priority: 4 },
      { key: 'cost_per_chat', label: 'Costo por chat', align: 'right', transform: money, priority: 5 },
      { key: 'cost_per_sale', label: 'Costo por venta', align: 'right', transform: money, priority: 5 },
      { key: 'roas', label: 'Retorno', align: 'right', transform: (v: string | null) => formatRoas(v), priority: 4 },
    ];
  });

  protected readonly cardConfig = computed<ItemListCardConfig>(() => {
    this.currency.resolution();
    const money = (v: string | null) => this.money(v);
    return {
      titleKey: 'label',
      subtitleTransform: (row: CrmAdsReportRow) =>
        this.groupBy() === 'ad' && row.campaign_name ? `Campaña: ${row.campaign_name}` : '',
      avatarFallbackIcon: 'megaphone',
      detailKeys: [
        { key: 'chats', label: 'Chats' },
        { key: 'new_customers', label: 'Clientes nuevos' },
        { key: 'opportunities', label: 'Oportunidades' },
        { key: 'sales_count', label: 'Ventas' },
        { key: 'investment', label: 'Inversión', transform: money },
        { key: 'cost_per_chat', label: 'Costo por chat', transform: money },
        { key: 'cost_per_sale', label: 'Costo por venta', transform: money },
        { key: 'roas', label: 'Retorno', transform: (v: string | null) => formatRoas(v) },
      ],
      footerKey: 'sales_amount',
      footerLabel: 'Monto vendido',
      footerTransform: money,
      footerStyle: 'prominent',
    };
  });

  protected readonly totals = computed(() => {
    this.currency.resolution();
    const t: CrmAdsMetrics | undefined = this.report()?.totals;
    if (!t) return [];
    return [
      { label: 'Chats', value: String(t.chats) },
      { label: 'Clientes nuevos', value: String(t.new_customers) },
      { label: 'Oportunidades', value: String(t.opportunities) },
      { label: 'Ventas', value: String(t.sales_count) },
      { label: 'Monto vendido', value: this.money(t.sales_amount) },
      { label: 'Inversión', value: this.money(t.investment) },
      { label: 'Costo por chat', value: this.money(t.cost_per_chat) },
      { label: 'Costo por venta', value: this.money(t.cost_per_sale) },
      { label: 'Retorno', value: formatRoas(t.roas) },
    ];
  });

  constructor() {
    void this.load();
  }

  protected setGroupBy(id: string): void {
    const group: CrmAdsGroupBy | null = id === 'ad' || id === 'campaign' ? id : null;
    if (!group || group === this.groupBy()) return;
    this.groupBy.set(group);
    void this.load();
  }

  protected setDate(which: 'from' | 'to', value: string | null): void {
    (which === 'from' ? this.dateFrom : this.dateTo).set(value ?? '');
    void this.load();
  }

  protected setWindow(value: unknown): void {
    const n = Number(value);
    if (value === '' || value === null || !Number.isInteger(n) || n < 1 || n > 365) {
      this.windowError.set('Escribe un número entero de 1 a 365.');
      return;
    }
    this.windowError.set(null);
    this.windowDays.set(n);
    void this.load();
  }

  async load(): Promise<void> {
    // An inverted range is flagged on «Hasta»; the last valid report stays.
    if (this.rangeInvalid()) return;
    const seq = ++this.requestSeq;
    this.loading.set(true);
    this.error.set(null);
    try {
      const report = await firstValueFrom(
        this.api.report({
          group_by: this.groupBy(),
          date_from: this.dateFrom() || undefined,
          date_to: this.dateTo() || undefined,
          window_days: this.windowDays(),
        }),
      );
      if (seq === this.requestSeq) this.report.set(report);
    } catch (e) {
      if (seq === this.requestSeq) this.error.set(parseApiError(e).userMessage);
    } finally {
      if (seq === this.requestSeq) this.loading.set(false);
    }
  }

  /** Null means «no data» and shows a dash, never 0. */
  private money(value: string | null | undefined): string {
    if (value === null || value === undefined || value === '') return EMPTY;
    const n = Number(value);
    return Number.isFinite(n) ? this.currency.format(n) : EMPTY;
  }
}
