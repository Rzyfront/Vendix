import {
  Component,
  DestroyRef,
  TemplateRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Store } from '@ngrx/store';

import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';

import { AccountingService } from '../../services/accounting.service';
import {
  ClosePreflightResult,
  FiscalPeriod,
} from '../../interfaces/accounting.interface';
import {
  selectFiscalPeriods,
  selectFiscalPeriodsLoading,
} from '../../state/selectors/accounting.selectors';
import { closeFiscalPeriod, loadFiscalPeriods } from '../../state/actions/accounting.actions';
import { FiscalPeriodCreateComponent } from './fiscal-period-create/fiscal-period-create.component';
import { ClosePreflightModalComponent } from './close-preflight-modal.component';
import { CloseYearGuideModalComponent } from './close-year-guide-modal.component';
import {
  ReopenPeriodModalComponent,
  YEAR_LOCKED_TEXT,
  yearLockedNotice,
  canReopenFiscalPeriods,
  lockedYearsOf,
} from '../../../../../../shared/components/reopen-period-modal/reopen-period-modal.component';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  StatsComponent,
  ResponsiveDataViewComponent,
  OptionsDropdownComponent,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  DropdownAction,
} from '../../../../../../shared/components/index';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';

interface PeriodStats {
  total: number;
  open: number;
  closing: number;
  closed: number;
}

@Component({
  selector: 'vendix-fiscal-periods',
  standalone: true,
  imports: [
    CardComponent,
    StatsComponent,
    ResponsiveDataViewComponent,
    OptionsDropdownComponent,
    FiscalPeriodCreateComponent,
    ClosePreflightModalComponent,
    CloseYearGuideModalComponent,
    ReopenPeriodModalComponent,
    ButtonComponent,
    AlertBannerComponent,
    BadgeComponent,
    IconComponent,
    RouterLink,
  ],
  template: `
    <div class="w-full">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        @if (stats(); as stats) {
          <app-stats
            title="Total Periodos"
            [value]="stats.total"
            iconName="calendar"
            iconBgColor="bg-blue-100"
            iconColor="text-blue-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Abiertos"
            [value]="stats.open"
            iconName="unlock"
            iconBgColor="bg-emerald-100"
            iconColor="text-emerald-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="En Cierre"
            [value]="stats.closing"
            iconName="clock"
            iconBgColor="bg-amber-100"
            iconColor="text-amber-600"
            [clickable]="false"
          ></app-stats>
          <app-stats
            title="Cerrados"
            [value]="stats.closed"
            iconName="lock"
            iconBgColor="bg-gray-200"
            iconColor="text-gray-600"
            [clickable]="false"
          ></app-stats>
        }
      </div>

      <!-- Unified Container: Header + Data -->
      <app-card [responsive]="true" [padding]="false">
        <!-- Header -->
        <div
          class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px]
                    md:mt-0 md:static md:bg-transparent md:px-4 md:py-4 md:border-b md:border-border"
        >
          <div
            class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4"
          >
            <h2
              class="text-[13px] font-bold text-gray-600 tracking-wide
                       md:text-lg md:font-semibold md:text-text-primary"
            >
              Meses contables ({{ periods().length }})
            </h2>
            <div class="flex items-center gap-2 w-full md:w-auto">
              @if (canOpenCloseChecklist()) {
                <a
                  routerLink="/admin/fiscal/close"
                  class="text-sm text-primary underline"
                  data-testid="close-checklist-link"
                >
                  Ver qué falta para cerrar en Operación fiscal
                </a>
              }
              <app-button variant="outline" size="sm" (clicked)="is_guide_open.set(true)">
                Cómo cerrar el año 2026
              </app-button>
              <app-options-dropdown
                class="shadow-2xs md:shadow-none rounded-md"
                [actions]="dropdown_actions"
                (actionClick)="onActionClick($event)"
              ></app-options-dropdown>
            </div>
          </div>
        </div>

        <!-- Data Content -->
        <div class="relative p-2 md:p-4">
          @if (locked_years().length) {
            <app-alert-banner
              class="mb-3 block"
              variant="info"
              icon="lock"
              data-testid="year-locked-notice"
            >
              {{ yearLockedNotice(locked_years()) }}
            </app-alert-banner>
          }
          <app-responsive-data-view
            [data]="periods() || []"
            [columns]="columns()"
            [cardConfig]="card_config"
            [actions]="table_actions"
            [loading]="loading()"
            emptyMessage="No se encontraron periodos fiscales"
            emptyIcon="calendar"
          ></app-responsive-data-view>
        </div>
      </app-card>

      <!-- C1 (H12): closed-year badge in the «Año» column -->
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

      <!-- Close pre-check -->
      <vendix-close-preflight-modal
        [(isOpen)]="is_preflight_open"
        [period]="closing_period()"
        [result]="preflight_result()"
        [loading]="preflight_loading()"
        [errorMessage]="preflight_error()"
        (confirmed)="confirmClose()"
        (openGuide)="is_guide_open.set(true)"
      ></vendix-close-preflight-modal>

      <vendix-reopen-period-modal
        [(isOpen)]="is_reopen_open"
        [period]="reopening_period()"
        [loading]="reopen_loading()"
        [errorMessage]="reopen_error()"
        (confirmed)="confirmReopen($event)"
      ></vendix-reopen-period-modal>

      <vendix-close-year-guide-modal
        [(isOpen)]="is_guide_open"
      ></vendix-close-year-guide-modal>

      <!-- Create Modal -->
      <vendix-fiscal-period-create
        [(isOpen)]="is_create_modal_open"
      ></vendix-fiscal-period-create>
    </div>
  `,
})
export class FiscalPeriodsComponent {
  private store = inject(Store);
  private accounting = inject(AccountingService);
  private errors = inject(ApiErrorService);
  private toast = inject(ToastService);
  private destroyRef = inject(DestroyRef);

  // State via toSignal
  readonly periods = toSignal(this.store.select(selectFiscalPeriods), {
    initialValue: [] as FiscalPeriod[],
  });
  readonly loading = toSignal(this.store.select(selectFiscalPeriodsLoading), {
    initialValue: false,
  });

  // Stats computed from periods
  readonly stats = computed(() => {
    const periods = this.periods();
    return {
      total: periods.length,
      open: periods.filter((p) => p.status === 'open').length,
      closing: periods.filter((p) => p.status === 'closing').length,
      closed: periods.filter((p) => p.status === 'closed').length,
    };
  });

  readonly is_create_modal_open = signal(false);
  readonly is_preflight_open = signal(false);
  readonly is_guide_open = signal(false);
  readonly is_reopen_open = signal(false);
  readonly reopening_period = signal<FiscalPeriod | null>(null);
  readonly reopen_loading = signal(false);
  readonly reopen_error = signal<string | null>(null);
  private auth = inject(AuthFacade);

  /** C1 (Parte C) — solo owner/admin ven «Reabrir» (el backend lo exige igual). */
  readonly can_reopen = computed(() =>
    canReopenFiscalPeriods(this.auth.isOwner(), this.auth.userRoles()),
  );
  readonly closing_period = signal<FiscalPeriod | null>(null);
  readonly preflight_result = signal<ClosePreflightResult | null>(null);
  readonly preflight_loading = signal(false);
  readonly preflight_error = signal<string | null>(null);

  dropdown_actions: DropdownAction[] = [
    {
      label: 'Nuevo Periodo',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  /** C1 (H12) — un año cerrado es irreversible (C. Comercio art. 57). */
  readonly yearLockedText = YEAR_LOCKED_TEXT;
  readonly yearLockedNotice = yearLockedNotice;
  private menuFilter = inject(MenuFilterService);
  /** H17: same panel/permission layers the URL guard applies. */
  readonly canOpenCloseChecklist = (): boolean =>
    this.menuFilter.canOpenFiscalRoute('/admin/fiscal/close', 'store');
  private readonly yearLockedTpl = viewChild<TemplateRef<unknown>>('yearLockedTpl');

  /** Años cerrados presentes en el listado (para el aviso del art. 57). */
  readonly locked_years = computed(() => lockedYearsOf(this.periods()));

  readonly columns = computed<TableColumn[]>(() => [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'start_date',
      label: 'Fecha Inicio',
      priority: 1,
      transform: (val: any) => (val ? formatDateOnlyUTC(val) : ''),
    },
    {
      key: 'end_date',
      label: 'Fecha Fin',
      priority: 2,
      transform: (val: any) => (val ? formatDateOnlyUTC(val) : ''),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: {
          open: 'success',
          closing: 'warn',
          closed: 'neutral',
        },
      },
      transform: (val: any) => this.getStatusLabel(val),
    },
    {
      // C1 (Parte C): un año cerrado es irreversible (C. Comercio art. 57).
      key: 'year_locked',
      label: 'Año',
      align: 'center',
      priority: 2,
      template: this.yearLockedTpl(),
      transform: (val: boolean | null | undefined) => (val ? 'Año cerrado' : ''),
    },
  ]);

  table_actions: TableAction[] = [
    {
      label: 'Cerrar periodo',
      icon: 'lock',
      variant: 'secondary',
      action: (row: FiscalPeriod) => this.onClose(row),
      show: (row: FiscalPeriod) => row.status === 'open',
    },
    {
      label: 'Reabrir',
      icon: 'rotate-ccw',
      variant: 'secondary',
      action: (row: FiscalPeriod) => this.onReopen(row),
      show: (row: FiscalPeriod) =>
        row.status === 'closed' && !this.isYearLocked(row) && this.can_reopen(),
    },
  ];

  card_config: ItemListCardConfig = {
    titleKey: 'name',
    badgeKey: 'status',
    badgeConfig: {
      type: 'status',
      colorMap: {
        open: 'success',
        closing: 'warn',
        closed: 'neutral',
      },
    },
    badgeTransform: (val: any) => this.getStatusLabel(val),
    detailKeys: [
      {
        key: 'year_locked',
        label: 'Año',
        icon: 'lock',
        transform: (val: boolean | null | undefined) => (val ? 'Año cerrado' : '-'),
      },
      {
        key: 'start_date',
        label: 'Inicio',
        icon: 'calendar',
        transform: (val: any) => (val ? formatDateOnlyUTC(val) : '-'),
      },
      {
        key: 'end_date',
        label: 'Fin',
        icon: 'calendar',
        transform: (val: any) => (val ? formatDateOnlyUTC(val) : '-'),
      },
    ],
  };

  onActionClick(action: string): void {
    if (action === 'create') {
      this.is_create_modal_open.set(true);
    }
  }

  /** «Cerrar periodo»: run the pre-check first, then let the person confirm. */
  onClose(period: FiscalPeriod): void {
    this.closing_period.set(period);
    this.preflight_result.set(null);
    this.preflight_error.set(null);
    this.preflight_loading.set(true);
    this.is_preflight_open.set(true);
    this.accounting
      .getClosePreflight(period.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.preflight_result.set(res.data);
          this.preflight_loading.set(false);
        },
        error: (err) => {
          this.preflight_error.set(
            this.errors.humanize(err, 'No se pudo revisar el periodo antes de cerrarlo.'),
          );
          this.preflight_loading.set(false);
        },
      });
  }

  confirmClose(): void {
    const period = this.closing_period();
    if (!period) return;
    this.store.dispatch(closeFiscalPeriod({ id: period.id }));
    this.is_preflight_open.set(false);
  }

  isYearLocked(period: FiscalPeriod): boolean {
    return period.year_locked === true;
  }

  onReopen(period: FiscalPeriod): void {
    if (this.isYearLocked(period)) return;
    this.reopening_period.set(period);
    this.reopen_error.set(null);
    this.is_reopen_open.set(true);
  }

  confirmReopen(reason: string): void {
    const period = this.reopening_period();
    if (!period) return;
    this.reopen_loading.set(true);
    this.reopen_error.set(null);
    this.accounting
      .reopenFiscalPeriod(period.id, reason)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reopen_loading.set(false);
          this.is_reopen_open.set(false);
          this.toast.success('Mes reabierto');
          this.store.dispatch(loadFiscalPeriods());
        },
        error: (err) => {
          this.reopen_error.set(this.errors.humanize(err, 'No se pudo reabrir el mes.'));
          this.reopen_loading.set(false);
        },
      });
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      open: 'Abierto',
      closing: 'En Cierre',
      closed: 'Cerrado',
    };
    return labels[status] || status;
  }
}
