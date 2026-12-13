import {
  Component,
  DestroyRef,
  TemplateRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subject, combineLatest } from 'rxjs';
import { startWith, switchMap } from 'rxjs/operators';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  BadgeComponent,
  CardComponent,
  IconComponent,
  FilterConfig,
  FilterValues,
  InputsearchComponent,
  ItemListCardConfig,
  OptionsDropdownComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/index';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
// C1 (Parte C): one «Reabrir mes» modal and one owner/admin rule for both panels.
import {
  ReopenPeriodModalComponent,
  YEAR_LOCKED_TEXT,
  yearLockedNotice,
  canReopenFiscalPeriods,
  lockedYearsOf,
} from '../../../../../../shared/components/reopen-period-modal/reopen-period-modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import {
  FiscalPeriodRow,
  OrgAccountingService,
} from '../../services/org-accounting.service';

@Component({
  selector: 'vendix-org-fiscal-periods',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    CardComponent,
    IconComponent,
    ReopenPeriodModalComponent,
    RouterLink,
    InputsearchComponent,
    OptionsDropdownComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Meses contables"
          [value]="rows().length"
          smallText="Meses registrados"
          iconName="calendar"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Abiertos"
          [value]="openCount()"
          smallText="Reciben asientos"
          iconName="unlock"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Cerrados"
          [value]="closedCount()"
          smallText="Bloqueados"
          iconName="lock"
          iconBgColor="bg-gray-100"
          iconColor="text-gray-500"
          [loading]="loading()"
        />
        <app-stats
          title="Movimientos contables"
          [value]="entryCount()"
          smallText="Registros asociados"
          iconName="file-text"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudieron cargar los periodos">
          {{ msg }}
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px] md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
        >
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
            <div>
              <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
                Meses contables ({{ filteredRows().length }})
              </h2>
              <p class="hidden text-sm text-text-secondary md:block">
                Meses contables del alcance fiscal seleccionado.
              </p>
              @if (canOpenCloseChecklist()) {
                <a
                  routerLink="/admin/fiscal/close"
                  class="text-sm text-primary underline"
                  data-testid="close-checklist-link"
                >
                  Ver qué falta para cerrar en Operación fiscal
                </a>
              }
            </div>

            <div class="flex w-full items-center gap-2 md:w-auto">
              <app-inputsearch
                class="flex-1 rounded-md shadow-2xs md:w-72 md:shadow-none"
                size="sm"
                placeholder="Buscar periodo o año..."
                [debounceTime]="300"
                (search)="onSearch($event)"
              />

              <app-options-dropdown
                class="rounded-md shadow-2xs md:shadow-none"
                [filters]="filterConfigs"
                [filterValues]="filterValues()"
                [isLoading]="loading()"
                triggerLabel="Filtros"
                triggerIcon="filter"
                (filterChange)="onFilterChange($event)"
                (clearAllFilters)="clearFilters()"
              />
            </div>
          </div>
        </div>

        <div class="px-2 pb-2 pt-3 md:p-4">
          @if (lockedYears().length) {
            <app-alert-banner
              class="mb-3 block"
              variant="info"
              icon="lock"
              data-testid="year-locked-notice"
            >
              {{ yearLockedNotice(lockedYears()) }}
            </app-alert-banner>
          }
          <app-responsive-data-view
            [data]="filteredRows()"
            [columns]="tableColumns()"
            [cardConfig]="cardConfig"
            [actions]="tableActions"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin periodos"
            emptyMessage="Sin periodos"
            emptyDescription="No hay periodos fiscales configurados para el alcance seleccionado."
            emptyIcon="calendar"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters()"
            (emptyClearFiltersClick)="clearFilters()"
          />
        </div>
      </app-card>

      <!-- C1 (H13): closed-year badge in the «Estado del año» column -->
      <ng-template #yearLockedTpl let-item>
        @if (item?.year_locked) {
          <span [attr.title]="yearLockedText" data-testid="year-locked-badge">
            <app-badge variant="neutral" size="sm">
              <app-icon name="lock" [size]="12" class="mr-1" />
              Año cerrado
            </app-badge>
          </span>
        }
      </ng-template>

      <vendix-reopen-period-modal
        [(isOpen)]="reopenOpen"
        [period]="reopeningPeriod()"
        [loading]="reopenLoading()"
        [errorMessage]="reopenError()"
        (confirmed)="confirmReopen($event)"
      />
    </div>
  `,
})
export class OrgFiscalPeriodsComponent {
  private readonly service = inject(OrgAccountingService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthFacade);
  private readonly reload$ = new Subject<void>();
  private readonly storeId = signal<string | null>(null);

  readonly loading = signal(true);
  readonly rows = signal<FiscalPeriodRow[]>([]);
  readonly errorMessage = signal<string | null>(null);
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});

  // C1 (Parte C) — «Reabrir» (owner/admin, motivo >= 20) and the closed year.
  readonly yearLockedText = YEAR_LOCKED_TEXT;
  readonly yearLockedNotice = yearLockedNotice;
  private readonly menuFilter = inject(MenuFilterService);
  /** H17: same panel/permission layers the URL guard applies. */
  readonly canOpenCloseChecklist = (): boolean =>
    this.menuFilter.canOpenFiscalRoute('/admin/fiscal/close', 'organization');
  readonly reopenOpen = signal(false);
  readonly reopeningPeriod = signal<FiscalPeriodRow | null>(null);
  readonly reopenLoading = signal(false);
  readonly reopenError = signal<string | null>(null);
  readonly canReopen = computed(() =>
    canReopenFiscalPeriods(this.auth.isOwner(), this.auth.userRoles()),
  );
  readonly lockedYears = computed(() => lockedYearsOf(this.rows()));
  private readonly yearLockedTpl = viewChild<TemplateRef<unknown>>('yearLockedTpl');

  readonly openCount = computed(() => this.rows().filter((row) => row.status !== 'closed').length);
  readonly closedCount = computed(() => this.rows().filter((row) => row.status === 'closed').length);
  readonly entryCount = computed(() =>
    this.rows().reduce((sum, row) => sum + Number(row._count?.accounting_entries || 0), 0),
  );

  readonly filteredRows = computed(() => {
    const search = this.searchTerm().trim().toLowerCase();
    const status = this.filterValues()['status'] as string | undefined;
    return this.rows().filter((row) => {
      if (status && row.status !== status) return false;
      if (!search) return true;
      return [
        row.name,
        this.periodYear(row),
        row.status,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search));
    });
  });

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'open', label: 'Abierto' },
        { value: 'closed', label: 'Cerrado' },
      ],
    },
  ];

  readonly tableColumns = computed<TableColumn[]>(() => [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1, defaultValue: '—' },
    {
      key: 'period_year',
      label: 'Año',
      align: 'center',
      priority: 1,
      transform: (_value, row) => this.periodYear(row),
    },
    {
      key: 'start_date',
      label: 'Inicio',
      align: 'center',
      priority: 2,
      transform: (value) => this.formatDate(value),
    },
    {
      key: 'end_date',
      label: 'Fin',
      align: 'center',
      priority: 2,
      transform: (value) => this.formatDate(value),
    },
    {
      key: '_count.accounting_entries',
      label: 'Movimientos contables',
      align: 'right',
      priority: 3,
      transform: (value) => String(value || 0),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: { open: 'success', closed: 'default' },
      },
      transform: (value) => this.statusLabel(String(value || '')),
    },
    {
      key: 'year_locked',
      label: 'Estado del año',
      align: 'center',
      priority: 2,
      template: this.yearLockedTpl(),
      transform: (value) => (value ? 'Año cerrado' : ''),
    },
  ]);

  readonly tableActions: TableAction[] = [
    {
      label: 'Reabrir',
      icon: 'rotate-ccw',
      variant: 'secondary',
      action: (row: FiscalPeriodRow) => this.onReopen(row),
      show: (row: FiscalPeriodRow) =>
        row.status === 'closed' && row.year_locked !== true && this.canReopen(),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleTransform: (item) => `Año ${this.periodYear(item)}`,
    avatarFallbackIcon: 'calendar',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'status',
      colorMap: { open: 'success', closed: 'default' },
    },
    badgeTransform: (value) => this.statusLabel(String(value || '')),
    detailKeys: [
      {
        key: 'year_locked',
        label: 'Estado del año',
        icon: 'lock',
        transform: (value) => (value ? 'Año cerrado' : 'Abierto'),
      },
      { key: 'start_date', label: 'Inicio', icon: 'calendar', transform: (value) => this.formatDate(value) },
      { key: 'end_date', label: 'Fin', icon: 'calendar', transform: (value) => this.formatDate(value) },
      { key: '_count.accounting_entries', label: 'Movimientos contables', icon: 'file-text', transform: (value) => String(value || 0) },
    ],
  };

  constructor() {
    combineLatest([this.route.queryParamMap, this.reload$.pipe(startWith(undefined))])
      .pipe(
        switchMap(([params]) => {
          this.loading.set(true);
          this.errorMessage.set(null);
          const storeId = params.get('store_id');
          this.storeId.set(storeId);
          return this.service.getFiscalPeriods(
            storeId ? { store_id: storeId } : undefined,
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (res) => {
          this.rows.set(res?.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar los periodos fiscales.'),
          );
          this.rows.set([]);
          this.loading.set(false);
        },
      });
  }

  onReopen(row: FiscalPeriodRow): void {
    if (row.year_locked === true || !this.canReopen()) return;
    this.reopeningPeriod.set(row);
    this.reopenError.set(null);
    this.reopenOpen.set(true);
  }

  confirmReopen(reason: string): void {
    const row = this.reopeningPeriod();
    if (!row) return;
    const storeId = this.storeId();
    this.reopenLoading.set(true);
    this.reopenError.set(null);
    this.service
      .reopenFiscalPeriod(row.id, reason, storeId ? { store_id: storeId } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reopenLoading.set(false);
          this.reopenOpen.set(false);
          this.toast.success('Mes reabierto');
          this.reload$.next();
        },
        error: (err) => {
          this.reopenError.set(this.errors.humanize(err, 'No se pudo reabrir el mes.'));
          this.reopenLoading.set(false);
        },
      });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
  }

  hasActiveFilters(): boolean {
    return !!(this.searchTerm() || this.filterValues()['status']);
  }

  periodYear(row: FiscalPeriodRow): string {
    if (row.period_year) return String(row.period_year);
    if (!row.start_date) return '—';
    return String(new Date(row.start_date).getUTCFullYear());
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  statusLabel(status: string): string {
    return status === 'closed' ? 'Cerrado' : status === 'open' ? 'Abierto' : status || '-';
  }
}
