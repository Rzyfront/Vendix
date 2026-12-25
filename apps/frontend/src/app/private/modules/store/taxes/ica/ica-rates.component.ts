import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IcaRateRow, IcaResolvedRate, IcaService } from './services/ica.service';
import {
  AlertBannerComponent,
  InputsearchComponent,
  PaginationComponent,
} from '../../../../../shared/components/index';
import { StatsComponent } from '../../../../../shared/components/stats/stats.component';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { IcaReportSectionComponent } from './components/ica-report-section.component';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;

@Component({
  selector: 'app-ica-rates',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    StatsComponent,
    IcaReportSectionComponent,
    AlertBannerComponent,
    InputsearchComponent,
    PaginationComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats -->
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Tarifa Actual"
          [value]="rateLabel()"
          smallText="Tarifa resuelta para tu tienda"
          iconName="percent"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
        ></app-stats>
        <app-stats
          title="Municipio"
          [value]="storeRate()?.municipality_name || 'No configurado'"
          smallText="Municipio de la tienda"
          iconName="map-pin"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
        ></app-stats>
        <app-stats
          title="ICA del Mes"
          [value]="monthIca()"
          smallText="Mes en curso"
          iconName="trending-up"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
        ></app-stats>
        <app-stats
          title="ICA del Año"
          [value]="yearIca()"
          smallText="Año en curso"
          iconName="calendar"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
        ></app-stats>
      </div>

      @if (rateError(); as msg) {
        <app-alert-banner variant="warning" heading="No se pudo resolver la tarifa ICA de tu tienda" class="mt-4 block">
          {{ msg }}
        </app-alert-banner>
      } @else if (storeRate(); as rate) {
        @if (rate.status === 'SIMPLE_REGIME') {
          <app-alert-banner variant="info" heading="ICA en el Régimen Simple" class="mt-4 block">
            {{ rate.note }}
          </app-alert-banner>
        } @else {
          <app-alert-banner variant="info" heading="Tarifa ICA de tu tienda" class="mt-4 block">
            Municipio: <strong>{{ rate.municipality_name }}</strong>
            | Código: {{ rate.municipality_code }}
            | Tarifa: <strong>{{ rate.rate_per_mil }}‰</strong>
          </app-alert-banner>
        }
      } @else if (rateResolved()) {
        <app-alert-banner variant="warning" heading="Sin tarifa ICA configurada" class="mt-4 block">
          No hay una tarifa ICA para el municipio y la actividad de tu tienda. Revisa tus datos fiscales.
        </app-alert-banner>
      }

      <!-- Report by Period -->
      <app-ica-report-section></app-ica-report-section>

      <!-- Rates Table -->
      <div class="bg-[var(--color-surface)] rounded-lg shadow mt-4">
        <div class="p-4 border-b border-border flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <h2 class="text-lg font-semibold text-text-primary">Tarifas ICA por Municipio ({{ total() }})</h2>
          <app-inputsearch
            class="w-full md:flex-1"
            size="sm"
            placeholder="Buscar municipio, departamento o CIIU..."
            [debounceTime]="300"
            (search)="onSearch($event)"
          />
        </div>

        @if (loadError(); as msg) {
          <app-alert-banner variant="danger" heading="No se pudieron cargar las tarifas ICA" class="m-4 block">
            {{ msg }}
          </app-alert-banner>
        } @else {
          <div class="overflow-x-auto">
            <table class="panel-list-table min-w-full divide-y divide-[var(--color-border)]">
              <thead class="bg-[var(--color-surface-secondary)]">
                <tr>
                  <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase">Municipio</th>
                  <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase hidden md:table-cell">Departamento</th>
                  <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase hidden md:table-cell">CIIU</th>
                  <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Tarifa ‰</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-[var(--color-border)]">
                @for (rate of rates(); track rate.id) {
                  <tr class="hover:bg-[var(--color-surface-secondary)]">
                    <td class="px-4 py-3 text-sm">{{ rate.municipality_name }} <span class="text-text-secondary">({{ rate.municipality_code }})</span></td>
                    <td class="px-4 py-3 text-sm hidden md:table-cell">{{ rate.department_name }}</td>
                    <td class="px-4 py-3 text-sm hidden md:table-cell">{{ rate.ciiu_code || 'General' }}</td>
                    <td class="px-4 py-3 text-sm text-right font-medium">{{ rate.rate_per_mil }}‰</td>
                  </tr>
                }
                @empty {
                  <tr>
                    <td colspan="4" class="px-4 py-8 text-center text-text-secondary">
                      @if (loadingRates()) { Cargando tarifas... } @else if (searchTerm()) { No hay tarifas que coincidan con la búsqueda } @else { No hay tarifas ICA disponibles }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <div class="p-3">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="pageSize"
              infoStyle="range"
              (pageChange)="onPageChange($event)"
            ></app-pagination>
          </div>
        }
      </div>
    </div>
  `,
})
export class IcaRatesComponent {
  private service = inject(IcaService);
  private currencyService = inject(CurrencyFormatService);
  private errors = inject(ApiErrorService);
  private destroyRef = inject(DestroyRef);

  readonly pageSize = initialPageSize(PAGE_SIZE);

  readonly rates = signal<IcaRateRow[]>([]);
  readonly storeRate = signal<IcaResolvedRate | null>(null);
  readonly rateResolved = signal(false);
  readonly rateError = signal<string | null>(null);
  readonly monthIca = signal('—');
  readonly yearIca = signal('—');
  readonly loadError = signal<string | null>(null);
  readonly loadingRates = signal(false);
  readonly searchTerm = signal('');
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);

  readonly rateLabel = computed(() => {
    const rate = this.storeRate();
    if (rate?.status === 'SIMPLE_REGIME') return 'No aplica';
    return rate?.rate_per_mil != null ? `${rate.rate_per_mil}‰` : 'N/A';
  });

  constructor() {
    this.loadRates();
    this.service
      .resolveStoreRate()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.storeRate.set(res.data || null);
          this.rateResolved.set(true);
        },
        error: (err) => {
          this.rateError.set(
            this.errors.humanize(err, 'No se pudo resolver la tarifa ICA de tu tienda.'),
          );
        },
      });
    this.loadIcaTotals();
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.page.set(1);
    this.loadRates();
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.loadRates();
  }

  private loadRates(): void {
    this.loadingRates.set(true);
    this.loadError.set(null);
    this.service
      .getRates({
        page: this.page(),
        limit: this.pageSize,
        search: this.searchTerm().trim() || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.rates.set(res.data || []);
          this.total.set(res.meta?.total ?? 0);
          this.totalPages.set(
            res.meta?.totalPages ?? 0,
          );
          this.loadingRates.set(false);
        },
        error: (err) => {
          this.rates.set([]);
          this.total.set(0);
          this.totalPages.set(0);
          this.loadError.set(
            this.errors.humanize(err, 'No se pudieron cargar las tarifas ICA.'),
          );
          this.loadingRates.set(false);
        },
      });
  }

  private loadIcaTotals(): void {
    const now = new Date();
    const monthPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const yearPeriod = `${now.getUTCFullYear()}`;

    this.service
      .getReport(monthPeriod)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => this.monthIca.set(this.figure(res.data)),
        error: () => this.monthIca.set('—'),
      });

    this.service
      .getReport(yearPeriod)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => this.yearIca.set(this.figure(res.data)),
        error: () => this.yearIca.set('—'),
      });
  }

  /** Never shows a figure the backend declined to compute. */
  private figure(report: any): string {
    if (report?.ica_not_applicable) return 'No aplica';
    if ((report?.warnings ?? []).some((w: any) => w.code === 'ICA_RATE_NOT_CONFIGURED')) {
      return 'Sin tarifa';
    }
    return this.currencyService.format(Number(report?.total_ica) || 0, 0);
  }
}
