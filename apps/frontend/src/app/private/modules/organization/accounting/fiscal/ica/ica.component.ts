import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs/operators';
import { catchError, map, of } from 'rxjs';

import {
  AlertBannerComponent,
  CardComponent,
  InputsearchComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableColumn,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import {
  IcaRate,
  IcaResolveResponse,
  IcaReportMunicipality,
  IcaReportPending,
  IcaReportResponse,
  IcaResolvedRate,
  IcaStoreResolution,
  IcaStoreStatus,
  OrgIcaService,
} from './services/org-ica.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;

function buildPeriodOptions(year: number): Array<{ value: string; label: string }> {
  const months = ['ene-feb', 'mar-abr', 'may-jun', 'jul-ago', 'sep-oct', 'nov-dic'];
  return [
    { value: String(year), label: `Año ${year}` },
    ...months.map((label, index) => ({ value: `${year}-B${index + 1}`, label: `${label} ${year}` })),
  ];
}

const csvCell = (value: string | number): string => `"${String(value).replace(/"/g, '""')}"`;

/** One line per store inside each municipality; names only, never ids. */
export function buildReportCsv(rows: IcaReportMunicipality[]): string {
  const header = ['Municipio', 'Código municipio', 'Tienda', 'Base', 'ICA', 'Tarifa ‰', 'Documentos'];
  const lines = rows.flatMap((row) =>
    row.stores.map((store) =>
      [row.municipality, row.municipality_code, store.store_name, store.base, store.ica_amount, store.rate_per_mil, store.invoice_count]
        .map(csvCell)
        .join(','),
    ),
  );
  return [header.map(csvCell).join(','), ...lines].join('\n');
}

const STATUS_LABELS: Record<IcaStoreStatus, string> = {
  RESOLVED: 'Tarifa resuelta',
  SIMPLE_REGIME: 'Régimen Simple: sin ICA independiente',
  PENDING_MUNICIPALITY: 'Pendiente: falta el municipio',
  RATE_NOT_CONFIGURED: 'Pendiente: sin tarifa configurada',
  UNAVAILABLE: 'No disponible',
};

/**
 * Organization-scoped ICA view.
 *
 * Maps the real contract of `GET /organization/taxes/ica/resolve`:
 * `{ scope: 'STORE', rate }` or `{ scope: 'ORGANIZATION', stores[] }`. A store
 * that cannot be resolved shows as pending with its readable name and never
 * empties the rest.
 */
@Component({
  selector: 'vendix-org-ica',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    CardComponent,
    InputsearchComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Tarifa Resuelta"
          [value]="rateLabel()"
          [smallText]="isConsolidated() ? 'Tarifas distintas por tienda' : 'Tarifa del alcance fiscal'"
          iconName="percent"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="resolving()"
        />
        <app-stats
          title="Municipios"
          [value]="municipalityLabel()"
          [smallText]="isConsolidated() ? 'Municipios con tarifa' : 'Municipio resuelto'"
          iconName="map-pin"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="resolving()"
        />
        <app-stats
          title="Tiendas Pendientes"
          [value]="pendingStores().length"
          smallText="Sin tarifa resuelta"
          iconName="alert-triangle"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="resolving()"
        />
        <app-stats
          title="Tarifas Disponibles"
          [value]="totalRates()"
          smallText="Tarifas municipales cargadas"
          iconName="list"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
      </div>

      @if (resolveError(); as msg) {
        <app-alert-banner variant="warning" heading="No se pudo resolver la tarifa ICA" class="mt-3 block">
          {{ msg }}
        </app-alert-banner>
      }

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudieron cargar las tarifas ICA" class="mt-3 block">
          {{ msg }}
        </app-alert-banner>
      }

      @if (resolvedRate(); as rate) {
        @if (rate.status === 'SIMPLE_REGIME') {
          <app-alert-banner variant="info" heading="ICA en el Régimen Simple" class="mt-3 block">
            {{ rate.note }}
          </app-alert-banner>
        } @else {
          <app-alert-banner variant="info" heading="Tarifa ICA del alcance fiscal" class="mt-3 block">
            Municipio: <strong>{{ rate.municipality_name }}</strong>
            | Código: {{ rate.municipality_code }}
            | Tarifa: <strong>{{ rate.rate_per_mil }}‰</strong>
          </app-alert-banner>
        }
      }

      <app-card [responsive]="true" [padding]="false" class="mt-3 block">
        <div class="flex flex-col gap-2 px-2 py-3 md:flex-row md:items-center md:justify-between md:px-6 md:py-4 md:border-b md:border-border">
          <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
            Declaración ICA por municipio ({{ reportRows().length }})
          </h2>
          <div class="flex flex-wrap items-center gap-2">
            <select
              class="rounded-lg border border-border bg-surface px-2 py-1.5 text-sm"
              aria-label="Periodo"
              data-testid="ica-report-period"
              [value]="period()"
              (change)="onPeriodChange($any($event.target).value)"
            >
              @for (option of periodOptions; track option.value) {
                <option [value]="option.value">{{ option.label }}</option>
              }
            </select>
            <select
              class="rounded-lg border border-border bg-surface px-2 py-1.5 text-sm"
              aria-label="Municipio"
              data-testid="ica-report-municipality"
              [value]="municipalityFilter()"
              (change)="onMunicipalityChange($any($event.target).value)"
            >
              <option value="">Todos los municipios</option>
              @for (option of municipalityOptions(); track option.code) {
                <option [value]="option.code">{{ option.name }}</option>
              }
            </select>
            <button
              type="button"
              class="rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-surface-hover disabled:opacity-50"
              data-testid="ica-report-export"
              [disabled]="reportRows().length === 0"
              (click)="exportReport()"
            >
              Exportar CSV
            </button>
          </div>
        </div>
        <div class="px-2 pb-3 pt-3 md:p-4">
          @if (reportError(); as msg) {
            <app-alert-banner variant="danger" heading="No se pudo generar el reporte ICA" class="mb-3 block">
              {{ msg }}
            </app-alert-banner>
          }
          @if (report()?.ica_not_applicable) {
            <app-alert-banner variant="info" heading="ICA en el Régimen Simple" class="mb-3 block">
              {{ report()?.note }}
            </app-alert-banner>
          }
          @for (item of reportPending(); track item.store_name) {
            <app-alert-banner variant="warning" heading="Tienda pendiente" class="mb-3 block">
              {{ item.message }}
            </app-alert-banner>
          }
          @for (row of reportRows(); track row.municipality_code) {
            <div class="mb-3 rounded-lg border border-border p-3" data-testid="ica-report-row">
              <div class="flex flex-wrap items-baseline justify-between gap-2">
                <strong>{{ row.municipality }} ({{ row.municipality_code }})</strong>
                <span class="text-sm text-text-secondary">
                  Base {{ row.base }} · ICA {{ row.ica_amount }} · {{ row.invoice_count }} documentos
                </span>
              </div>
              <ul class="mt-2 space-y-1 text-sm text-text-secondary">
                @for (store of row.stores; track store.store_name) {
                  <li data-testid="ica-report-store">
                    {{ store.store_name }}: base {{ store.base }} · ICA {{ store.ica_amount }}
                  </li>
                }
              </ul>
            </div>
          } @empty {
            @if (!reportLoading() && !reportError()) {
              <p class="text-sm text-text-secondary">Sin ICA causado en el periodo elegido.</p>
            }
          }
        </div>
      </app-card>

      @if (storeRows().length > 0) {
        <app-card [responsive]="true" [padding]="false" class="mt-3 block">
          <div class="px-2 py-3 md:px-6 md:py-4 md:border-b md:border-border">
            <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
              Tarifa ICA por tienda ({{ storeRows().length }})
            </h2>
          </div>
          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="storeRows()"
              [columns]="storeColumns"
              [cardConfig]="storeCardConfig"
              [loading]="resolving()"
              emptyTitle="Sin tiendas"
              emptyMessage="Sin tiendas"
              emptyDescription="No hay tiendas activas en la organización."
              emptyIcon="store"
              [showEmptyAction]="false"
            />
          </div>
        </app-card>
      }

      <app-card [responsive]="true" [padding]="false" class="mt-3 block">
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px] md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
            <div>
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                Tarifas ICA por Municipio ({{ totalRates() }})
              </h2>
              <p class="hidden text-sm text-text-secondary md:block">
                Tarifas ICA municipales aplicables al alcance fiscal seleccionado.
              </p>
            </div>

            <div class="flex w-full items-center gap-2 md:flex-1">
              <app-inputsearch
                class="flex-1 rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none"
                size="sm"
                placeholder="Buscar municipio, departamento o CIIU..."
                [debounceTime]="300"
                (search)="onSearch($event)"
              />
            </div>
          </div>
        </div>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="rates()"
            [columns]="tableColumns"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin tarifas"
            emptyMessage="Sin tarifas"
            emptyDescription="No hay tarifas ICA disponibles para el alcance fiscal seleccionado."
            emptyIcon="percent"
            [showEmptyAction]="false"
          />
          <div class="pt-3">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="totalRates()"
              [limit]="pageSize"
              infoStyle="range"
              (pageChange)="onPageChange($event)"
            />
          </div>
        </div>
      </app-card>
    </div>
  `,
})
export class OrgIcaComponent {
  private readonly service = inject(OrgIcaService);
  private readonly errors = inject(ApiErrorService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly pageSize = initialPageSize(PAGE_SIZE);

  /** F7-R19: ICA declaration by municipality with per-store detail. */
  readonly periodOptions = buildPeriodOptions(new Date().getUTCFullYear());
  readonly period = signal<string>(String(new Date().getUTCFullYear()));
  readonly municipalityFilter = signal('');
  readonly report = signal<IcaReportResponse | null>(null);
  readonly reportLoading = signal(false);
  readonly reportError = signal<string | null>(null);
  /** Options come from the unfiltered report so the filter never empties itself. */
  readonly municipalityOptions = signal<Array<{ code: string; name: string }>>([]);
  readonly reportRows = computed<IcaReportMunicipality[]>(() => this.report()?.municipalities ?? []);
  readonly reportPending = computed<IcaReportPending[]>(() => this.report()?.pending ?? []);

  readonly loading = signal(true);
  readonly resolving = signal(true);
  readonly rates = signal<IcaRate[]>([]);
  readonly resolution = signal<IcaResolveResponse | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly resolveError = signal<string | null>(null);
  readonly searchTerm = signal('');
  readonly page = signal(1);
  readonly totalRates = signal(0);
  readonly totalPages = signal(0);

  /** Rate of a single store / explicit store filter (`rate.*` of the contract). */
  readonly resolvedRate = computed<IcaResolvedRate | null>(
    () => this.resolution()?.rate ?? null,
  );

  readonly isConsolidated = computed(() => this.resolution()?.scope === 'ORGANIZATION');

  readonly storeRows = computed(() =>
    (this.resolution()?.stores ?? []).map((store) => ({
      ...store,
      store_label: store.store_name || 'Tienda sin nombre',
      municipality_label: store.rate?.municipality_name || '—',
      rate_label:
        store.rate?.rate_per_mil != null ? `${store.rate.rate_per_mil}‰` : '—',
      status_label: store.note || STATUS_LABELS[store.status] || '—',
    })),
  );

  readonly pendingStores = computed<IcaStoreResolution[]>(() => {
    const resolution = this.resolution();
    if (!resolution) return [];
    if (resolution.scope === 'ORGANIZATION') {
      return (resolution.stores ?? []).filter((s) => s.status !== 'RESOLVED');
    }
    const status = resolution.rate?.status;
    return status && status !== 'RESOLVED' && resolution.rate
      ? [
          {
            store_id: resolution.store_id ?? 0,
            store_name: null,
            status,
            municipality_code: resolution.rate.municipality_code,
            ciiu_code: resolution.rate.ciiu_code ?? null,
            rate: resolution.rate,
            note: resolution.rate.note ?? null,
          },
        ]
      : [];
  });

  readonly rateLabel = computed(() => {
    const resolution = this.resolution();
    if (!resolution) return 'N/A';
    if (resolution.scope === 'STORE') {
      const rate = resolution.rate;
      if (rate?.status === 'SIMPLE_REGIME') return 'No aplica';
      return rate?.rate_per_mil != null ? `${rate.rate_per_mil}‰` : 'N/A';
    }
    const distinct = new Set(
      (resolution.stores ?? [])
        .map((s) => s.rate?.rate_per_mil)
        .filter((value): value is number => value != null),
    );
    if (distinct.size === 0) return 'N/A';
    return distinct.size === 1 ? `${[...distinct][0]}‰` : 'Varias';
  });

  readonly municipalityLabel = computed(() => {
    const resolution = this.resolution();
    if (!resolution) return 'No configurado';
    if (resolution.scope === 'STORE') {
      return resolution.rate?.municipality_name || 'No configurado';
    }
    const names = new Set(
      (resolution.stores ?? [])
        .map((s) => s.rate?.municipality_name)
        .filter((value): value is string => !!value),
    );
    return names.size === 0 ? 'No configurado' : names.size === 1 ? [...names][0] : names.size;
  });

  readonly storeColumns: TableColumn[] = [
    { key: 'store_label', label: 'Tienda', priority: 1 },
    { key: 'municipality_label', label: 'Municipio', priority: 2 },
    { key: 'rate_label', label: 'Tarifa ‰', align: 'right', priority: 1 },
    { key: 'status_label', label: 'Estado', priority: 2 },
  ];

  readonly storeCardConfig: ItemListCardConfig = {
    titleKey: 'store_label',
    subtitleKey: 'municipality_label',
    avatarFallbackIcon: 'store',
    avatarShape: 'square',
    detailKeys: [
      { key: 'rate_label', label: 'Tarifa', icon: 'percent' },
      { key: 'status_label', label: 'Estado', icon: 'info' },
    ],
  };

  readonly tableColumns: TableColumn[] = [
    {
      key: 'municipality_name',
      label: 'Municipio',
      sortable: true,
      priority: 1,
      transform: (value, row) => `${value} (${row?.municipality_code ?? '—'})`,
    },
    { key: 'department_name', label: 'Departamento', priority: 3, defaultValue: '—' },
    {
      key: 'ciiu_code',
      label: 'CIIU',
      priority: 2,
      transform: (value) => (value ? String(value) : 'General'),
    },
    {
      key: 'rate_per_mil',
      label: 'Tarifa ‰',
      align: 'right',
      sortable: true,
      priority: 1,
      transform: (value) => `${value}‰`,
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'municipality_name',
    subtitleKey: 'municipality_code',
    avatarFallbackIcon: 'map-pin',
    avatarShape: 'square',
    detailKeys: [
      { key: 'department_name', label: 'Departamento', icon: 'globe', transform: (value) => String(value || '—') },
      { key: 'ciiu_code', label: 'CIIU', icon: 'hash', transform: (value) => (value ? String(value) : 'General') },
      { key: 'rate_per_mil', label: 'Tarifa', icon: 'percent', transform: (value) => `${value}‰` },
    ],
  };

  constructor() {
    this.route.queryParamMap
      .pipe(
        switchMap((params) => {
          this.storeFilter = params.get('store_id');
          this.resolveRate(this.storeFilter);
          this.loadReport();
          return this.loadRatesFor();
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => undefined);
  }

  private storeFilter: string | null = null;

  loadReport(): void {
    this.reportLoading.set(true);
    this.reportError.set(null);
    const municipality = this.municipalityFilter();
    this.service
      .getReport(this.period(), {
        store_id: this.storeFilter,
        municipality_code: municipality || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = res?.data ?? null;
          this.report.set(data);
          if (!municipality) {
            this.municipalityOptions.set(
              (data?.municipalities ?? []).map((row) => ({
                code: row.municipality_code,
                name: row.municipality,
              })),
            );
          }
          this.reportLoading.set(false);
        },
        error: (err) => {
          this.report.set(null);
          this.reportError.set(this.errors.humanize(err, 'No se pudo generar el reporte ICA.'));
          this.reportLoading.set(false);
        },
      });
  }

  onPeriodChange(period: string): void {
    this.period.set(period);
    this.municipalityFilter.set('');
    this.loadReport();
  }

  onMunicipalityChange(code: string): void {
    this.municipalityFilter.set(code);
    this.loadReport();
  }

  /** CSV of the rows on screen, so it honors the active period and municipality. */
  exportReport(): void {
    const rows = this.reportRows();
    if (rows.length === 0) return;
    const csv = buildReportCsv(rows);
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ica-${this.period()}${this.municipalityFilter() ? '-' + this.municipalityFilter() : ''}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  private loadRatesFor() {
    this.loading.set(true);
    this.errorMessage.set(null);
    return this.service
      .getRates({
        page: this.page(),
        limit: this.pageSize,
        search: this.searchTerm().trim() || undefined,
      })
      .pipe(
        map((res) => {
          this.rates.set(res?.data ?? []);
          this.totalRates.set(res?.meta?.total ?? 0);
          this.totalPages.set(res?.meta?.totalPages ?? res?.meta?.total_pages ?? 0);
          this.loading.set(false);
        }),
        catchError((err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar las tarifas ICA.'),
          );
          this.rates.set([]);
          this.totalRates.set(0);
          this.totalPages.set(0);
          this.loading.set(false);
          return of(undefined);
        }),
      );
  }

  private resolveRate(storeId: string | null): void {
    this.resolving.set(true);
    this.resolveError.set(null);
    this.service
      .resolveRate(storeId ? { store_id: storeId } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.resolution.set(res?.data ?? null);
          this.resolving.set(false);
        },
        error: (err) => {
          this.resolution.set(null);
          this.resolveError.set(
            this.errors.humanize(err, 'No se pudo resolver la tarifa ICA.'),
          );
          this.resolving.set(false);
        },
      });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
    this.page.set(1);
    this.loadRatesFor().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.loadRatesFor().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
  }
}
