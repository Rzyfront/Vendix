import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { Subscription } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  TableColumn,
} from '../../../../../../shared/components';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DateRangeFilter } from '../../interfaces/analytics.interface';
import {
  AnalyticsService,
  RefundsSummary,
  ReturnWithoutRefundRow,
} from '../../services/analytics.service';

/** Same names as the exported sheet «Sin devolver dinero». */
const decisionLabel = (row: ReturnWithoutRefundRow): string => {
  if (row.decision === 'customer_assumes') return 'Lo asumió el cliente';
  if (row.replacement_status === 'delivered') return 'Repuesto';
  return row.replacement_status === 'pending' ? 'Por reponer' : 'Ya no se repone';
};

/** QUI-1402 — returns settled by replacing or by the customer, and what they cost the store. */
@Component({
  selector: 'vendix-returns-without-refund',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    PaginationComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    @if (total() > 0 || error()) {
      <app-card shadow="none" [padding]="false" overflow="hidden" [showHeader]="true" data-testid="returns-without-refund">
        <div slot="header" class="results-header flex flex-col">
          <span class="text-sm font-bold text-text-primary">Devoluciones sin devolver dinero</span>
          <span class="text-xs text-text-secondary">Lo repuesto y lo que asumió el cliente</span>
        </div>
        <div class="p-4 space-y-4">
          @if (summary(); as s) {
            <dl class="grid grid-cols-2 gap-3 md:grid-cols-4">
              <div class="rounded-xl border border-primary/25 bg-primary/10 p-3">
                <dt class="text-xs font-semibold text-primary-on-tint">Asumió la tienda</dt>
                <dd class="text-lg font-bold text-text-primary" data-testid="returns-store-cost">{{ s.store_cost | currency }}</dd>
              </div>
              <div class="rounded-xl border border-border p-3">
                <dt class="text-xs font-semibold text-text-secondary">Unidades repuestas</dt>
                <dd class="text-lg font-bold text-text-primary">{{ s.replaced_units }}</dd>
              </div>
              <div class="rounded-xl border border-border p-3">
                <dt class="text-xs font-semibold text-text-secondary">Por reponer</dt>
                <dd class="text-lg font-bold text-text-primary">{{ s.pending_units }}</dd>
              </div>
              <div class="rounded-xl border border-border p-3">
                <dt class="text-xs font-semibold text-text-secondary">Asumió el cliente</dt>
                <dd class="text-lg font-bold text-text-primary">{{ s.customer_units }}</dd>
              </div>
            </dl>
          }
          @if (error()) {
            <app-alert-banner variant="danger" icon="alert-circle">
              No se pudo cargar el detalle.
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
              </div>
            </app-alert-banner>
          } @else {
            <app-responsive-data-view
              [data]="rows()"
              [columns]="columns"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              [striped]="true"
              tableSize="sm"
              emptyIcon="rotate-ccw"
              emptyMessage="No hay devoluciones en este período"
            ></app-responsive-data-view>
          }
          <app-pagination
            [currentPage]="page()"
            [totalPages]="totalPages()"
            [total]="total()"
            [limit]="limit"
            infoStyle="range"
            (pageChange)="goTo($event)"
          ></app-pagination>
        </div>
      </app-card>
    }
  `,
})
export class ReturnsWithoutRefundComponent {
  private readonly analytics = inject(AnalyticsService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);

  readonly dateRange = input.required<DateRangeFilter>();
  /** Every new summary (period change, refresh) reloads the list. */
  readonly summary = input<RefundsSummary['without_refund'] | null>(null);

  readonly limit = initialPageSize(20);
  readonly rows = signal<ReturnWithoutRefundRow[]>([]);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly totalPages = computed(() => Math.max(1, Math.ceil(this.total() / this.limit)));

  readonly columns: TableColumn[] = [
    { key: 'created_at', label: 'Fecha', priority: 1, transform: (v: string) => this.date(v) },
    { key: 'order_number', label: 'Orden', priority: 1 },
    { key: 'product_name', label: 'Producto', priority: 1 },
    { key: 'quantity', label: 'Unidades', align: 'right', priority: 2 },
    {
      key: 'decision',
      label: 'Decisión',
      priority: 1,
      transform: (_: string, row?: ReturnWithoutRefundRow) => (row ? decisionLabel(row) : ''),
    },
    { key: 'reason', label: 'Motivo', priority: 3, defaultValue: 'Sin motivo' },
    { key: 'decided_by', label: 'Quién decidió', priority: 3, defaultValue: '-' },
    {
      key: 'store_cost',
      label: 'Asumió la tienda',
      align: 'right',
      priority: 1,
      transform: (v: number) => this.currency.format(Number(v) || 0),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'product_name',
    titleTransform: (row: ReturnWithoutRefundRow) => `${row.quantity} × ${row.product_name}`,
    subtitleTransform: (row: ReturnWithoutRefundRow) => `${row.order_number} · ${decisionLabel(row)}`,
    avatarFallbackIcon: 'rotate-ccw',
    detailKeys: [
      { key: 'created_at', label: 'Fecha', transform: (v: string) => this.date(v) },
      { key: 'reason', label: 'Motivo', defaultValue: 'Sin motivo' },
      { key: 'decided_by', label: 'Quién decidió', defaultValue: '-' },
    ],
    footerKey: 'store_cost',
    footerLabel: 'Asumió la tienda',
    footerTransform: (v: number) => this.currency.format(Number(v) || 0),
  };

  private request?: Subscription;

  constructor() {
    effect((onCleanup) => {
      if (!this.summary()) return;
      untracked(() => {
        this.page.set(1);
        this.load();
      });
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  goTo(page: number): void {
    this.page.set(page);
    this.load();
  }

  load(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(false);
    this.request = this.analytics
      .getReturnsWithoutRefundList({ date_range: this.dateRange(), page: this.page(), limit: this.limit })
      .subscribe({
        next: (response) => {
          this.rows.set(response?.data ?? []);
          this.total.set(response?.meta?.total ?? 0);
          this.loading.set(false);
        },
        error: () => {
          this.rows.set([]);
          this.total.set(0);
          this.error.set(true);
          this.loading.set(false);
        },
      });
  }

  /** `created_at` is an instant: shown in the store timezone. */
  private date(value: string): string {
    return value ? formatPanelDateTime(value, this.settings.timezone()) : '-';
  }
}
