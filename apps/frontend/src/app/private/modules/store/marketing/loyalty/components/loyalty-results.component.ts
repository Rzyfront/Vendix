import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { EChartsOption } from 'echarts';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  ButtonComponent,
  ChartComponent,
  EmptyStateComponent,
  StatsComponent,
} from '../../../../../../shared/components';
import { DateRangeFilterComponent } from '../../../../../../shared/components/date-range-filter/date-range-filter.component';
import type { DateRangeFilter } from '../../../../../../shared/interfaces/date-range-filter.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { formatStoreDate, rangeDay, storeToday } from '../../../../../../shared/utils/date.util';
import { ExportButtonComponent } from '../../../analytics/components/export-button/export-button.component';
import { LoyaltyService, type LoyaltyResults } from '../services/loyalty.service';

const NO_DATA = 'Sin datos';

/** `2026-12-03` → `03/12/2026`; `2026-12` → `12/2026`. */
const readable = (period: string) => period.split('-').reverse().join('/');
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const decimal = (value: number) => value.toLocaleString('es-CO', { maximumFractionDigits: 1 });

/** Tab «Resultados»: what the card left and what it cost, in this store. */
@Component({
  selector: 'app-loyalty-results',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    ChartComponent,
    DateRangeFilterComponent,
    EmptyStateComponent,
    ExportButtonComponent,
    StatsComponent,
  ],
  host: { class: 'block space-y-4' },
  template: `
    <div class="flex flex-wrap items-center justify-between gap-3">
      <vendix-date-range-filter
        [calendar]="true"
        [timezone]="timezone()"
        [value]="range()"
        (valueChange)="pick($event)"
      />
      <vendix-export-button
        [loading]="exporting()"
        [disabled]="!results()?.has_data"
        (export)="download()"
      />
    </div>

    @if (error()) {
      <div
        class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface p-4"
        role="alert"
      >
        <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (results(); as view) {
      @if (!view.has_data) {
        <section class="rounded-2xl border border-border bg-surface">
          <app-empty-state
            icon="award"
            title="Sin datos"
            description="En estas fechas la tarjeta todavía no estaba activa en esta tienda."
            [showActionButton]="false"
          />
        </section>
      } @else {
        <div class="stats-container" [attr.aria-busy]="loading()" [class.opacity-60]="loading()">
          <app-stats
            title="Tarjetas activas"
            [value]="view.summary.active_cards"
            smallText="Con movimiento en 90 días"
            iconName="award"
          />
          <app-stats
            title="Premios entregados"
            [value]="view.summary.rewards"
            [smallText]="change(view.summary.growth.rewards)"
            iconName="gift"
          />
          <app-stats
            title="Volvió en 30 días"
            [value]="cameBack()"
            [smallText]="cameBackNote()"
            iconName="refresh-cw"
          />
          <app-stats
            title="Vendido a clientes con tarjeta"
            [value]="money(view.summary.sales_amount)"
            [smallText]="change(view.summary.growth.sales_amount)"
            iconName="dollar-sign"
          />
        </div>

        <p class="text-xs text-text-secondary" data-testid="loyalty-not-a-cause">
          Son {{ sales(view.summary.sales) }} a clientes que tienen la tarjeta, sin impuestos ni
          devoluciones. No quiere decir que la tarjeta las haya causado.
        </p>

        <div class="grid gap-4 lg:grid-cols-2">
          <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="loyalty-cost">
            <h3 id="loyalty-cost" class="text-sm font-semibold text-text-primary">
              Lo que costaron los premios
            </h3>
            <dl class="mt-3 grid grid-cols-2 gap-4">
              <div>
                <dt class="text-xs text-text-secondary">Costo para la tienda</dt>
                <dd class="text-lg font-semibold text-text-primary" data-testid="loyalty-rewards-cost">
                  {{ cost(view.summary.rewards_cost) }}
                </dd>
              </div>
              <div>
                <dt class="text-xs text-text-secondary">Valor descontado</dt>
                <dd class="text-lg font-semibold text-text-primary">
                  {{ money(view.summary.rewards_discount) }}
                </dd>
              </div>
            </dl>
            <p class="mt-3 text-xs text-text-secondary">
              Un producto cuenta por lo que le costó a la tienda; un descuento o un saldo a favor, por
              su valor. El valor descontado es lo que se dejó de cobrar: no se suma al costo.
            </p>
            @if (view.summary.rewards_without_cost; as missing) {
              <app-alert-banner class="mt-3 block" variant="warning" icon="alert-triangle">
                {{ rewards(missing) }} sin costo registrado: no
                {{ missing === 1 ? 'está sumado' : 'están sumados' }}. Escribe el costo en el producto
                para los próximos.
              </app-alert-banner>
            }
            @if (otherStores(); as note) {
              <p class="mt-3 text-xs text-text-secondary" data-testid="loyalty-other-stores">{{ note }}</p>
            }
          </section>

          <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="loyalty-stamps">
            <h3 id="loyalty-stamps" class="text-sm font-semibold text-text-primary">Sellos entregados</h3>
            <p class="mt-3 text-lg font-semibold text-text-primary" data-testid="loyalty-stamps-total">
              {{ view.summary.stamps.total }}
            </p>
            <p class="mt-1 text-xs text-text-secondary">
              {{ view.summary.stamps.purchase }} por compras, {{ view.summary.stamps.welcome }} de
              regalo al activar y {{ view.summary.stamps.returned }} menos por devoluciones.
            </p>
            <p class="mt-3 text-xs text-text-secondary">
              A mano se agregaron {{ view.summary.stamps.manual_added }} y se quitaron
              {{ view.summary.stamps.manual_removed }}. No están en el total.
            </p>
          </section>
        </div>

        <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="loyalty-series">
          <h3 id="loyalty-series" class="text-sm font-semibold text-text-primary">
            Vendido a clientes con tarjeta,
            {{ view.series.granularity === 'month' ? 'por mes' : 'por día' }}
          </h3>
          @if (view.summary.sales) {
            <app-chart [options]="chart()" size="medium" />
          } @else {
            <p class="mt-3 text-sm text-text-secondary">No hubo ventas con tarjeta en estas fechas.</p>
          }
        </section>

        <section class="rounded-2xl border border-border bg-surface" aria-labelledby="loyalty-cashiers">
          <h3 id="loyalty-cashiers" class="p-4 text-sm font-semibold text-text-primary">Por cajero</h3>
          @if (view.cashiers.length) {
            <div class="overflow-x-auto" tabindex="0" role="region" aria-labelledby="loyalty-cashiers">
              <table class="w-full min-w-[44rem] text-sm" data-testid="loyalty-cashiers">
                <thead class="border-y border-border text-xs text-text-secondary">
                  <tr>
                    <th scope="col" class="px-4 py-2 text-left font-medium">Quién cobró o entregó</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Ventas</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Vendido</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Premios</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Costo</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Descontado</th>
                    <th scope="col" class="px-4 py-2 text-right font-medium">Sellos a mano</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border text-text-primary">
                  @for (row of view.cashiers; track row.key) {
                    <tr>
                      <th scope="row" class="px-4 py-3 text-left font-medium">{{ row.name }}</th>
                      <td class="px-4 py-3 text-right tabular-nums">{{ row.sales }}</td>
                      <td class="px-4 py-3 text-right tabular-nums">{{ money(row.sales_amount) }}</td>
                      <td class="px-4 py-3 text-right tabular-nums">{{ row.rewards }}</td>
                      <td class="px-4 py-3 text-right tabular-nums">{{ cost(row.rewards_cost) }}</td>
                      <td class="px-4 py-3 text-right tabular-nums">{{ money(row.discount) }}</td>
                      <td class="px-4 py-3 text-right tabular-nums">{{ row.manual_stamps }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          } @else {
            <p class="px-4 pb-4 text-sm text-text-secondary">Nadie cobró con tarjeta ni entregó premios.</p>
          }
        </section>

        <section class="rounded-2xl border border-border bg-surface" aria-labelledby="loyalty-unusual">
          <div class="p-4">
            <h3 id="loyalty-unusual" class="text-sm font-semibold text-text-primary">
              Tarjetas con actividad inusual
            </h3>
            <p class="mt-1 text-xs text-text-secondary">
              3 compras o más con la misma tarjeta en un día. Puede ser normal: revísalo antes de
              sacar conclusiones.
            </p>
          </div>
          @if (view.unusual.rows.length) {
            <ul class="divide-y divide-border border-t border-border" data-testid="loyalty-unusual">
              @for (row of view.unusual.rows; track row.card_id + row.day) {
                <li class="flex flex-wrap items-center gap-x-4 gap-y-1 p-4 text-sm">
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-semibold text-text-primary">{{ row.customer_name }}</span>
                    <span class="block text-xs text-text-secondary">
                      {{ readable(row.day) }}{{ row.phone ? ' · ' + row.phone : '' }} · Cobró:
                      {{ row.collectors }}
                    </span>
                  </span>
                  <span class="text-right text-text-primary">
                    <span class="block font-semibold">{{ row.purchases }} compras</span>
                    <span class="block text-xs text-text-secondary">
                      {{ stamps(row.stamps) }} · {{ money(row.amount) }}
                    </span>
                  </span>
                </li>
              }
            </ul>
            @if (view.unusual.total > view.unusual.rows.length) {
              <p class="border-t border-border p-4 text-xs text-text-secondary">
                Mostrando {{ view.unusual.rows.length }} de {{ view.unusual.total }}. El archivo de Excel
                las trae todas.
              </p>
            }
          } @else {
            <p class="px-4 pb-4 text-sm text-text-secondary">Ninguna en estas fechas.</p>
          }
        </section>

        @if (view.campaigns.length) {
          <section class="rounded-2xl border border-border bg-surface" aria-labelledby="loyalty-campaigns">
            <h3 id="loyalty-campaigns" class="p-4 text-sm font-semibold text-text-primary">
              Campañas enviadas a la tarjeta
            </h3>
            <ul class="divide-y divide-border border-t border-border">
              @for (row of view.campaigns; track row.id) {
                <li class="flex flex-wrap items-center gap-x-4 gap-y-1 p-4 text-sm">
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-semibold text-text-primary">{{ row.name }}</span>
                    <span class="block text-xs text-text-secondary">{{ storeDate(row.sent_at) }}</span>
                  </span>
                  <span class="text-text-primary">
                    La recibieron {{ row.sent }} · compraron en los 7 días siguientes {{ row.came_back }}
                  </span>
                </li>
              }
            </ul>
          </section>
        }
      }
    } @else {
      <p class="text-sm text-text-secondary" role="status">Cargando…</p>
    }
  `,
})
export class LoyaltyResultsComponent implements OnInit {
  readonly timezone = input.required<string>();

  private readonly api = inject(LoyaltyService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly downloads = inject(ReportDownloadService);
  private readonly destroyRef = inject(DestroyRef);

  readonly range = signal<DateRangeFilter>({ start_date: '', end_date: '' });
  readonly results = signal<LoyaltyResults | null>(null);
  readonly loading = signal(false);
  readonly exporting = signal(false);
  readonly error = signal<string | null>(null);
  private run = 0;

  readonly cameBack = computed(() => {
    const percent = this.results()?.summary.came_back.percent;
    return percent == null ? NO_DATA : `${decimal(percent)} %`;
  });
  readonly cameBackNote = computed(() => {
    const group = this.results()?.summary.came_back;
    if (!group) return '';
    const dates = `del ${readable(group.from)} al ${readable(group.to)}`;
    return group.cards
      ? `${group.returned} de ${group.cards} que compraron ${dates}`
      : `Nadie compró ${dates}`;
  });
  /** With several stores, whose prize is whose. */
  readonly otherStores = computed(() => {
    const summary = this.results()?.summary;
    if (!summary) return '';
    const { from_other_stores: received, given_elsewhere } = summary;
    return [
      received.rewards
        ? `${this.rewards(received.rewards)} de otra sede ${received.rewards === 1 ? 'se entregó' : 'se entregaron'} aquí: ${this.cost(received.cost)}, ya incluido en el costo.`
        : '',
      given_elsewhere
        ? `${this.rewards(given_elsewhere)} de esta tienda ${given_elsewhere === 1 ? 'se entregó' : 'se entregaron'} en otra sede.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
  });
  readonly chart = computed<EChartsOption>(() => {
    const points = this.results()?.series.points ?? [];
    const color = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim();
    return {
      tooltip: { trigger: 'axis', valueFormatter: (value) => this.money(Number(value)) },
      grid: { left: 8, right: 8, top: 16, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: points.map(({ period }) => readable(period)) },
      yAxis: { type: 'value', axisLabel: { formatter: (value: number) => this.money(value) } },
      series: [
        {
          name: 'Vendido',
          type: 'bar',
          barMaxWidth: 32,
          itemStyle: { color, borderRadius: [4, 4, 0, 0] },
          data: points.map(({ sales_amount }) => sales_amount),
        },
      ],
    };
  });

  protected readonly readable = readable;

  ngOnInit(): void {
    const today = storeToday(this.timezone());
    this.range.set({ start_date: `${today.slice(0, 7)}-01`, end_date: today, preset: 'thisMonth' });
    this.load();
  }

  pick(range: DateRangeFilter): void {
    this.range.set(range);
    this.load();
  }

  load(): void {
    const run = ++this.run;
    this.loading.set(true);
    this.error.set(null);
    this.api
      .results(this.days())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (results) => {
          if (run !== this.run) return;
          this.results.set(results);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          if (run !== this.run) return;
          // The old figures under the new dates would be a lie.
          this.results.set(null);
          this.error.set(parseApiError(error).userMessage);
          this.loading.set(false);
        },
      });
  }

  download(): void {
    this.downloads.download(
      this.api.exportResults(this.days()),
      { base: 'resultados_fidelidad', range: this.range(), dayOnly: true },
      this.exporting,
    );
  }

  protected money(value: number): string {
    return this.currency.format(value);
  }

  protected cost(value: number | null): string {
    return value == null ? NO_DATA : this.money(value);
  }

  protected change(percent: number | null): string {
    if (percent == null) return 'Sin base para comparar';
    if (percent === 0) return 'Igual que el periodo anterior';
    return `${decimal(Math.abs(percent))} % ${percent > 0 ? 'más' : 'menos'} que el periodo anterior`;
  }

  protected rewards(count: number): string {
    return plural(count, 'premio', 'premios');
  }

  protected sales(count: number): string {
    return plural(count, 'venta', 'ventas');
  }

  protected stamps(count: number): string {
    return plural(count, 'sello', 'sellos');
  }

  protected storeDate(value: string): string {
    return formatStoreDate(value, this.timezone());
  }

  private days() {
    const { start_date, end_date } = this.range();
    return { date_from: rangeDay(start_date), date_to: rangeDay(end_date) };
  }
}
