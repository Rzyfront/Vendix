import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';

import {
  CardComponent,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  InputsearchComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../shared/components/index';
import { FiscalOnboardingService } from './fiscal-onboarding.service';
import {
  FISCAL_ONBOARDING_STATE_COLORS,
  FISCAL_ONBOARDING_STATE_LABELS,
  FiscalOnboardingPlan,
  FiscalOnboardingQuery,
  FiscalOnboardingRow,
  FiscalOnboardingState,
  FiscalOnboardingSummary,
} from './fiscal-onboarding.interface';

/** Age buckets of the onboarding, in days since it started. */
const AGE_BUCKETS: Record<string, { min_days?: number; max_days?: number }> = {
  '0-7': { max_days: 7 },
  '8-30': { min_days: 8, max_days: 30 },
  '31-90': { min_days: 31, max_days: 90 },
  '91+': { min_days: 91 },
};

const PAGE_SIZE = 20;

/**
 * QUI-1082 — Súper admin › Fiscal › Onboarding fiscal.
 *
 * Lista las tiendas (u organizaciones, cuando declaran como una sola) que
 * empezaron su configuración fiscal, con el estado derivado del onboarding y
 * la señal «configuró facturación pero su plan no emite» (oportunidad de
 * upgrade). Solo lectura: la acción lleva a la ficha del tenant.
 */
@Component({
  selector: 'app-fiscal-onboarding',
  standalone: true,
  imports: [
    CardComponent,
    EmptyStateComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  template: `
    <h1 class="sr-only">Onboarding fiscal</h1>
    <div class="flex flex-col gap-6">
      <div class="stats-container">
        <app-stats
          title="En onboarding"
          [value]="summary()?.total ?? 0"
          smallText="Empezaron su configuración fiscal"
          iconName="clipboard-check"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
          [loading]="isLoading() && !summary()"
        ></app-stats>
        <app-stats
          title="Emitiendo"
          [value]="summary()?.by_state?.operating ?? 0"
          smallText="Habilitados y con resolución"
          iconName="shield-check"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
          [loading]="isLoading() && !summary()"
        ></app-stats>
        <app-stats
          title="Requieren atención"
          [value]="summary()?.by_state?.attention ?? 0"
          smallText="Certificado o habilitación vencidos"
          iconName="alert-triangle"
          iconBgColor="bg-red-100"
          iconColor="text-red-600"
          [loading]="isLoading() && !summary()"
        ></app-stats>
        <app-stats
          title="Oportunidad de upgrade"
          [value]="summary()?.upgrade_opportunity ?? 0"
          smallText="Su plan no incluye la emisión"
          iconName="trending-up"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
          [clickable]="true"
          [loading]="isLoading() && !summary()"
          (click)="showUpgradeOpportunities()"
        ></app-stats>
      </div>

      <app-card [padding]="false" overflow="visible">
        <div
          class="p-2 md:px-6 md:py-4 border-b border-[var(--color-border)] flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between"
        >
          <div class="flex-1 min-w-0">
            <h3 class="text-lg font-semibold text-text-primary">
              Onboarding fiscal
            </h3>
            <p class="hidden sm:block text-xs text-text-secondary mt-0.5">
              Tiendas y organizaciones que empezaron su configuración de
              facturación electrónica
            </p>
          </div>
          <div
            class="flex flex-col sm:flex-row items-stretch sm:items-center gap-4 w-full sm:w-auto"
          >
            <div class="w-full sm:w-60">
              <app-inputsearch
                placeholder="Buscar tienda u organización..."
                size="sm"
                (searchChange)="onSearchChange($event)"
              ></app-inputsearch>
            </div>
            <app-options-dropdown
              [filters]="filterConfigs()"
              [filterValues]="filterValues()"
              [actions]="dropdownActions"
              [isLoading]="isLoading()"
              (filterChange)="onFilterChange($event)"
              (clearAllFilters)="clearFilters()"
              (actionClick)="onActionClick($event)"
            ></app-options-dropdown>
          </div>
        </div>

        <div class="relative min-h-[400px] p-2 md:p-4">
          @if (isLoading()) {
            <div
              class="absolute inset-0 bg-surface/50 z-10 flex items-center justify-center"
            >
              <div
                class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
              ></div>
            </div>
          }

          @if (!isLoading() && rows().length === 0) {
            <div class="p-8 flex justify-center w-full">
              <app-empty-state
                icon="clipboard-check"
                [mode]="hasFilters() ? 'filtered' : 'empty'"
                [title]="
                  hasFilters()
                    ? 'Ningún tenant coincide con los filtros'
                    : 'Ningún tenant ha empezado su configuración fiscal'
                "
                [description]="
                  hasFilters()
                    ? 'Prueba con otros filtros o límpialos.'
                    : 'Aquí aparecerán las tiendas y organizaciones apenas creen su configuración DIAN.'
                "
                [showActionButton]="false"
                [showClearFilters]="hasFilters()"
                (clearFiltersClick)="clearFilters()"
              ></app-empty-state>
            </div>
          }

          @if (!isLoading() && rows().length > 0) {
            <app-responsive-data-view
              [data]="rows()"
              [columns]="tableColumns"
              [actions]="tableActions"
              [cardConfig]="cardConfig"
              [loading]="isLoading()"
              [hoverable]="true"
              [striped]="true"
              size="md"
              (rowClick)="openTenant($event)"
            ></app-responsive-data-view>
          }
        </div>

        @if (!isLoading() && rows().length > 0) {
          <div
            class="px-6 py-4 border-t border-border bg-muted/30 flex justify-center"
          >
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="pageSize"
              infoStyle="range"
              (pageChange)="onPageChange($event)"
            />
          </div>
        }
      </app-card>
    </div>
  `,
})
export class FiscalOnboardingComponent implements OnInit {
  private readonly service = inject(FiscalOnboardingService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly pageSize = PAGE_SIZE;

  readonly rows = signal<FiscalOnboardingRow[]>([]);
  readonly summary = signal<FiscalOnboardingSummary | null>(null);
  readonly plans = signal<FiscalOnboardingPlan[]>([]);
  readonly total = signal(0);
  readonly totalPages = signal(1);
  readonly page = signal(1);
  readonly isLoading = signal(false);
  readonly search = signal('');
  readonly filterValues = signal<FilterValues>({});

  readonly hasFilters = computed(
    () =>
      !!this.search() ||
      Object.values(this.filterValues()).some(
        (v) => v !== null && v !== undefined && v !== '',
      ),
  );

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los estados' },
        ...(Object.keys(FISCAL_ONBOARDING_STATE_LABELS) as FiscalOnboardingState[]).map(
          (state) => ({ value: state, label: FISCAL_ONBOARDING_STATE_LABELS[state] }),
        ),
      ],
    },
    {
      key: 'plan',
      label: 'Plan',
      type: 'select',
      options: [
        { value: '', label: 'Todos los planes' },
        ...this.plans().map((p) => ({ value: p.code, label: p.name })),
      ],
    },
    {
      key: 'environment',
      label: 'Ambiente DIAN',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'test', label: 'Pruebas' },
        { value: 'production', label: 'Producción' },
      ],
    },
    {
      key: 'age',
      label: 'Antigüedad',
      type: 'select',
      options: [
        { value: '', label: 'Cualquiera' },
        { value: '0-7', label: 'Hasta 7 días' },
        { value: '8-30', label: '8 a 30 días' },
        { value: '31-90', label: '31 a 90 días' },
        { value: '91+', label: 'Más de 90 días' },
      ],
    },
    {
      key: 'upgrade_opportunity',
      label: 'Emisión del plan',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'true', label: 'Su plan no incluye la emisión' },
        { value: 'false', label: 'Su plan la incluye o no aplica' },
      ],
    },
    {
      key: 'scope',
      label: 'Alcance fiscal',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'STORE', label: 'Por tienda' },
        { value: 'ORGANIZATION', label: 'Por organización' },
      ],
    },
    {
      key: 'include_non_production',
      label: 'Organizaciones',
      type: 'select',
      options: [
        { value: '', label: 'Solo producción' },
        { value: 'true', label: 'Incluir demo y pruebas' },
      ],
    },
  ]);

  readonly dropdownActions: DropdownAction[] = [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
  ];

  readonly tableColumns: TableColumn[] = [
    {
      key: 'store_name',
      label: 'Tienda / organización',
      width: '180px',
      priority: 1,
      transform: (_value: string | null, row?: FiscalOnboardingRow) =>
        this.tenantName(row),
    },
    {
      key: 'organization_name',
      label: 'Organización',
      width: '150px',
      priority: 3,
    },
    {
      key: 'state',
      label: 'Estado',
      width: '150px',
      align: 'center',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: FISCAL_ONBOARDING_STATE_COLORS,
      },
      transform: (value: FiscalOnboardingState) =>
        FISCAL_ONBOARDING_STATE_LABELS[value] ?? value,
    },
    {
      key: 'environment',
      label: 'Ambiente',
      width: '100px',
      align: 'center',
      priority: 2,
      transform: (value: string) =>
        value === 'production' ? 'Producción' : 'Pruebas',
    },
    {
      key: 'plans',
      label: 'Plan',
      width: '140px',
      priority: 2,
      transform: (value: FiscalOnboardingPlan[]) => this.planNames(value),
    },
    {
      key: 'plan_includes_emission',
      label: 'Emisión del plan',
      width: '150px',
      align: 'center',
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (value: boolean | null) =>
          value === false ? '#f59e0b' : value === true ? '#22c55e' : '#94a3b8',
      },
      transform: (value: boolean | null) => this.emissionLabel(value),
    },
    {
      key: 'days_since_start',
      label: 'Antigüedad',
      width: '100px',
      align: 'center',
      priority: 2,
      transform: (value: number) => this.ageLabel(value),
    },
    {
      key: 'attention_reason',
      label: 'Observación',
      width: '160px',
      priority: 3,
      defaultValue: '—',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'store_name',
    titleTransform: (row: FiscalOnboardingRow) => this.tenantName(row),
    subtitleKey: 'organization_name',
    badgeKey: 'state',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: FISCAL_ONBOARDING_STATE_COLORS,
    },
    badgeTransform: (value: FiscalOnboardingState) =>
      FISCAL_ONBOARDING_STATE_LABELS[value] ?? value,
    detailKeys: [
      {
        key: 'environment',
        label: 'Ambiente',
        transform: (v: string) => (v === 'production' ? 'Producción' : 'Pruebas'),
      },
      {
        key: 'plans',
        label: 'Plan',
        transform: (v: FiscalOnboardingPlan[]) => this.planNames(v),
      },
      {
        key: 'plan_includes_emission',
        label: 'Emisión',
        transform: (v: boolean | null) => this.emissionLabel(v),
      },
      {
        key: 'days_since_start',
        label: 'Antigüedad',
        transform: (v: number) => this.ageLabel(v),
      },
    ],
    footerKey: 'attention_reason',
    footerTransform: (v: string | null) => v ?? '',
  };

  readonly tableActions: TableAction[] = [
    {
      label: 'Ver ficha',
      icon: 'eye',
      variant: 'primary',
      tooltip: 'Abrir la ficha del tenant',
      action: (row: FiscalOnboardingRow) => this.openTenant(row),
    },
  ];

  ngOnInit(): void {
    this.load();
  }

  onSearchChange(term: string): void {
    this.search.set(term.trim());
    this.page.set(1);
    this.load();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    this.page.set(1);
    this.load();
  }

  clearFilters(): void {
    this.filterValues.set({});
    this.search.set('');
    this.page.set(1);
    this.load();
  }

  onActionClick(action: string): void {
    if (action === 'refresh') this.load();
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  showUpgradeOpportunities(): void {
    this.onFilterChange({ ...this.filterValues(), upgrade_opportunity: 'true' });
  }

  openTenant(row: FiscalOnboardingRow): void {
    if (row.scope === 'STORE' && row.store_id) {
      void this.router.navigate(['/super-admin/stores', row.store_id]);
    } else {
      void this.router.navigate([
        '/super-admin/organizations',
        row.organization_id,
      ]);
    }
  }

  private load(): void {
    this.isLoading.set(true);
    this.service
      .list(this.buildQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.rows.set(result.data);
          this.total.set(result.total);
          this.totalPages.set(result.totalPages);
          this.summary.set(result.summary);
          this.plans.set(result.plans);
          this.isLoading.set(false);
        },
        error: () => {
          this.rows.set([]);
          this.isLoading.set(false);
          this.toast.error('No se pudo cargar el onboarding fiscal');
        },
      });
  }

  private buildQuery(): FiscalOnboardingQuery {
    const values = this.filterValues();
    const pick = (key: string): string | undefined => {
      const value = values[key];
      return typeof value === 'string' && value !== '' ? value : undefined;
    };
    const age = pick('age');
    const upgrade = pick('upgrade_opportunity');
    return {
      page: this.page(),
      limit: PAGE_SIZE,
      search: this.search() || undefined,
      state: pick('state') as FiscalOnboardingState | undefined,
      plan: pick('plan'),
      environment: pick('environment') as FiscalOnboardingQuery['environment'],
      scope: pick('scope') as FiscalOnboardingQuery['scope'],
      ...(age ? AGE_BUCKETS[age] : {}),
      upgrade_opportunity: upgrade === undefined ? undefined : upgrade === 'true',
      include_non_production: pick('include_non_production') === 'true' || undefined,
    };
  }

  private tenantName(row?: FiscalOnboardingRow): string {
    if (!row) return '';
    return row.scope === 'ORGANIZATION'
      ? `${row.organization_name} (organización)`
      : (row.store_name ?? row.organization_name);
  }

  private planNames(plans: FiscalOnboardingPlan[] | null | undefined): string {
    return plans?.length ? plans.map((p) => p.name).join(' · ') : 'Sin plan';
  }

  private emissionLabel(value: boolean | null): string {
    if (value === false) return 'No incluida · upgrade';
    if (value === true) return 'Incluida';
    return 'No aplica';
  }

  private ageLabel(days: number): string {
    if (!days) return 'Hoy';
    return days === 1 ? '1 día' : `${days} días`;
  }
}
