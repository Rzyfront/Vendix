import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, type Observable } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  FilterConfig,
  FilterValues,
  IconComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { formatDateOnlyUTC } from '../../../../../shared/utils/date.util';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { PENDING_WITHHOLDINGS_CONFIRM } from '../../../store/payroll/constants/pending-withholdings';
import { OrgFiscalPlanNoticeComponent } from '../../shared/components/org-fiscal-plan-notice.component';
import { OrgPayrollNavComponent } from '../components/org-payroll-nav.component';
import { OrgPayrollRunCreateModalComponent } from '../components/org-payroll-run-create-modal.component';
import {
  OrgDianSendResult,
  OrgPayrollOpsService,
  OrgPayrollRun,
  OrgPayrollRunCreate,
  OrgWithholdingsPendingRun,
} from '../services/org-payroll-ops.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

const STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  sent: 'Enviada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  paid: 'Pagada',
  cancelled: 'Cancelada',
};

type RunAction = 'calculate' | 'approve' | 'mark-paid' | 'cancel' | 'send';

const DONE_MESSAGES: Partial<Record<RunAction, string>> = {
  approve: 'Nómina aprobada',
  'mark-paid': 'Nómina marcada como pagada',
};

/**
 * F7b · F7-R12..R15, R17: payroll runs of the organization. One run per period
 * in ORGANIZATION mode, with its costs by the primary store of each employee.
 * Calculating, approving and «Marcar pagada» never ask for the plan; only the
 * DIAN transmission does, employee by employee.
 */
@Component({
  selector: 'app-org-payroll-runs',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    ListSearchBarComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    OrgFiscalPlanNoticeComponent,
    OrgPayrollNavComponent,
    OrgPayrollRunCreateModalComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Nóminas"
          [value]="pagination().total"
          smallText="Según filtros"
          iconName="banknote"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Neto"
          [value]="formatMoney(totalNet())"
          smallText="De las nóminas listadas"
          iconName="dollar-sign"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
      </div>

      <app-org-payroll-nav />
      <app-org-fiscal-plan-notice family="payroll" [storeId]="null" />

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar la nómina">{{ msg }}</app-alert-banner>
      }

      <!-- QUI-1144: runs of every store blocked until their withholding is regularized (QUI-1125). -->
      @if (pendingWithholdings().length) {
        <app-alert-banner
          variant="warning"
          heading="Retención por regularizar ({{ pendingWithholdings().length }})"
          class="block mb-3"
          data-testid="org-withholdings-pending"
        >
          <p class="text-sm">
            Estas nóminas se aprobaron antes de que Vendix registrara la retención en la fuente de la nómina, así que su
            retención no está en la declaración de retenciones. Tu contador la registra una sola vez con
            «Regularizar retención» (igual que desde la tienda); después las que están por pagar se pueden marcar como pagadas.
            No cambia el pago ni los asientos contables y queda registro de quién lo hizo.
          </p>
          <ul class="mt-2 flex flex-col gap-2">
            @for (run of pendingWithholdings(); track run.id) {
              <li class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                <span class="text-sm">
                  <span class="font-semibold">{{ run.payroll_number }}</span>
                  · {{ run.store?.name || 'Organización' }} · {{ formatPeriod(run) }} · {{ statusLabel(run.status) }}
                  · Retención {{ formatMoney(run.total_retention) }}
                </span>
                @if (run.withholdings_cutoff_unverifiable) {
                  <span class="text-xs text-text-secondary">
                    No se puede verificar el corte de retención; contacta a soporte.
                  </span>
                } @else if (canManage()) {
                  <app-button
                    variant="primary"
                    size="sm"
                    [loading]="regularizingId() === run.id"
                    [disabled]="regularizingId() !== null"
                    (clicked)="regularize(run)"
                  >
                    Regularizar retención
                  </app-button>
                }
              </li>
            }
          </ul>
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <app-list-search-bar
          label="Nóminas"
          placeholder="Buscar número de nómina..."
          (searchChange)="onSearch($event)"
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          [isLoading]="loading()"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
        >
          <ng-container ngProjectAs="[barEnd]">
            @if (canCreate()) {
              <app-button [iconOnlyMobile]="true" ariaLabel="Nueva nómina" variant="primary" size="sm" (clicked)="createOpen.set(true)">
                <app-icon name="plus" [size]="16" slot="icon"></app-icon>
                Nueva nómina
              </app-button>
            }
          </ng-container>
        </app-list-search-bar>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="runs()"
            [columns]="columns"
            [actions]="actions()"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            emptyTitle="Sin nóminas"
            emptyMessage="Sin nóminas"
            emptyDescription="No hay nóminas para los filtros seleccionados."
            emptyIcon="banknote"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters()"
            (rowClick)="select($event)"
            (emptyClearFiltersClick)="clearFilters()"
          />
          <div class="mt-4 flex justify-center">
            <app-pagination
              [currentPage]="pagination().page"
              [totalPages]="pagination().totalPages"
              [total]="pagination().total"
              [limit]="pagination().limit"
              infoStyle="none"
              (pageChange)="changePage($event)"
            />
          </div>
        </div>
      </app-card>

      @if (selected(); as run) {
        <app-card customClasses="mt-3">
          <div class="flex flex-col gap-1">
            <h3 class="text-base font-semibold text-text-primary">{{ run.payroll_number }}</h3>
            <p class="text-sm text-text-secondary">
              {{ formatPeriod(run) }} · {{ run.store?.name || 'Organización' }} · {{ statusLabel(run.status) }}
            </p>
          </div>

          @if (run.withholdings_regularization_required) {
            <app-alert-banner
              variant="warning"
              [heading]="run.status === 'paid'
                ? 'La retención de esta nómina pagada no está registrada'
                : 'Esta nómina necesita regularizar su retención antes de pagarse'"
              class="block mt-3"
            >
              <p class="text-sm">
                Se aprobó antes de que Vendix registrara la retención en la fuente de la nómina. Tu contador la registra
                una sola vez con «Regularizar retención»; no cambia el pago ni los asientos contables.
              </p>
              @if (canManage()) {
                <div class="mt-2">
                  <app-button
                    variant="primary"
                    size="sm"
                    [loading]="regularizingId() === run.id"
                    [disabled]="regularizingId() !== null"
                    (clicked)="regularize(run)"
                  >
                    Regularizar retención
                  </app-button>
                </div>
              }
            </app-alert-banner>
          }
          @if (run.withholdings_cutoff_unverifiable) {
            <app-alert-banner variant="danger" heading="No se puede verificar el corte de retención" class="block mt-3">
              Contacta a soporte. Mientras tanto esta nómina no se puede marcar como pagada ni regularizar su retención.
            </app-alert-banner>
          }

          @if (run.withholdings_pending) {
            <app-alert-banner
              variant="warning"
              heading="La retención de esta nómina no llegó a la declaración de retenciones"
              class="block mt-3"
              data-testid="org-withholdings-not-recorded"
            >
              @if (run.status === 'paid') {
                La nómina ya está pagada y no se vuelve a intentar: tu contador debe sumarla al presentar la declaración.
              } @else {
                Antes de marcarla como pagada, revisa que haya un solo concepto activo «Salarios y pagos laborales», tipo
                «Retefuente» y aplica a «Otros», en Contabilidad → Retenciones y declaraciones → Retención en la
                fuente{{ run.store_id ? ' (elige la tienda de esta nómina en «Establecimiento»)' : '' }}. El código es
                libre y la tasa no cambia lo ya retenido. Se vuelve a intentar al marcarla como pagada y quedará
                en la declaración del mes en que se registre.
              }
            </app-alert-banner>
          }

          @if (run.store_breakdown; as breakdown) {
            @if (breakdown.pending.length) {
              <app-alert-banner variant="warning" heading="Pendientes" class="block mt-3">
                <ul class="list-disc pl-5">
                  @for (item of breakdown.pending; track item.employee_id) {
                    <li>{{ item.message }}</li>
                  }
                </ul>
              </app-alert-banner>
            }
            <div class="mt-3 overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="text-left text-text-secondary">
                    <th class="py-2 pr-3">Tienda</th>
                    <th class="py-2 pr-3 text-right">Empleados</th>
                    <th class="py-2 pr-3 text-right">Devengado</th>
                    <th class="py-2 pr-3 text-right">Costo empleador</th>
                    <th class="py-2 text-right">Neto</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of breakdown.stores; track row.store_id) {
                    <tr class="border-t border-border">
                      <td class="py-2 pr-3">{{ row.store_name }}</td>
                      <td class="py-2 pr-3 text-right">{{ row.employee_count }}</td>
                      <td class="py-2 pr-3 text-right">{{ formatMoney(row.total_earnings) }}</td>
                      <td class="py-2 pr-3 text-right">{{ formatMoney(row.total_employer_costs) }}</td>
                      <td class="py-2 text-right">{{ formatMoney(row.total_net_pay) }}</td>
                    </tr>
                  }
                  @if (breakdown.unassigned; as row) {
                    <tr class="border-t border-border">
                      <td class="py-2 pr-3">{{ row.label }}</td>
                      <td class="py-2 pr-3 text-right">{{ row.employee_count }}</td>
                      <td class="py-2 pr-3 text-right">{{ formatMoney(row.total_earnings) }}</td>
                      <td class="py-2 pr-3 text-right">{{ formatMoney(row.total_employer_costs) }}</td>
                      <td class="py-2 text-right">{{ formatMoney(row.total_net_pay) }}</td>
                    </tr>
                  }
                  <tr class="border-t border-border font-semibold">
                    <td class="py-2 pr-3">Total de la organización</td>
                    <td class="py-2 pr-3 text-right">{{ breakdown.totals.employee_count }}</td>
                    <td class="py-2 pr-3 text-right">{{ formatMoney(breakdown.totals.total_earnings) }}</td>
                    <td class="py-2 pr-3 text-right">{{ formatMoney(breakdown.totals.total_employer_costs) }}</td>
                    <td class="py-2 text-right">{{ formatMoney(breakdown.totals.total_net_pay) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          }
        </app-card>
      }

      <app-org-payroll-run-create-modal
        [(isOpen)]="createOpen"
        [requiresStore]="requiresStore()"
        [stores]="stores()"
        [submitting]="saving()"
        (save)="createRun($event)"
      />
    </div>
  `,
})
export class OrgPayrollRunsComponent {
  private readonly api = inject(OrgPayrollOpsService);
  private readonly auth = inject(AuthFacade);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly storesService = inject(OrganizationStoresService);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly runs = signal<OrgPayrollRun[]>([]);
  readonly stores = signal<Array<{ id: number; name: string }>>([]);
  readonly selected = signal<OrgPayrollRun | null>(null);
  readonly lastSend = signal<OrgDianSendResult | null>(null);
  readonly pagination = signal({ page: 1, limit: initialPageSize(10), total: 0, totalPages: 0 });
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly createOpen = signal(false);
  /** QUI-1144: runs of every store whose withholding must be regularized. */
  readonly pendingWithholdings = signal<OrgWithholdingsPendingRun[]>([]);
  readonly regularizingId = signal<number | null>(null);

  readonly canCreate = computed(() => this.auth.hasPermission('organization:payroll:runs:create'));
  readonly canManage = computed(() => this.auth.hasPermission('organization:payroll:runs:manage'));
  readonly requiresStore = computed(() => this.auth.fiscalScope() === 'STORE');
  readonly totalNet = computed(() =>
    this.runs().reduce((sum, run) => sum + Number(run.total_net_pay ?? 0), 0),
  );
  readonly pendingIds = computed(
    () =>
      new Set(
        this.pendingWithholdings()
          .filter((run) => run.withholdings_regularization_required)
          .map((run) => run.id),
      ),
  );
  readonly hasActiveFilters = computed(
    () => !!this.searchTerm() || Object.values(this.filterValues()).some((v) => v !== '' && v != null),
  );

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'store_id',
      label: 'Establecimiento',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        ...this.stores().map((store) => ({ value: String(store.id), label: store.name })),
      ],
    },
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label })),
      ],
    },
  ]);

  readonly columns: TableColumn[] = [
    { key: 'payroll_number', label: 'Número', priority: 1 },
    {
      key: 'period_start',
      label: 'Periodo',
      priority: 1,
      transform: (_value, item) => (item ? this.formatPeriod(item as OrgPayrollRun) : ''),
    },
    { key: 'store.name', label: 'Tienda', priority: 3, defaultValue: 'Organización' },
    {
      key: 'total_net_pay',
      label: 'Neto',
      align: 'right',
      priority: 1,
      transform: (value) => this.formatMoney(value),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: { type: 'status' },
      transform: (value) => this.statusLabel(String(value ?? '')),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'payroll_number',
    subtitleTransform: (item) => this.formatPeriod(item as OrgPayrollRun),
    avatarFallbackIcon: 'banknote',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: { type: 'status' },
    badgeTransform: (value) => this.statusLabel(String(value ?? '')),
    footerKey: 'total_net_pay',
    footerLabel: 'Neto',
    footerStyle: 'prominent',
    footerTransform: (value) => this.formatMoney(value),
    detailKeys: [
      { key: 'store.name', label: 'Tienda', icon: 'store', transform: (value) => value || 'Organización' },
    ],
  };

  /** Row actions follow the run status and the write permission. */
  readonly actions = computed<TableAction[]>(() => {
    if (!this.canManage()) return [];
    const act = (label: string, icon: string, kind: RunAction, statuses: string[]): TableAction => ({
      label,
      icon,
      variant: kind === 'cancel' ? 'danger' : 'primary',
      show: (row: OrgPayrollRun) => statuses.includes(row.status),
      action: (row: OrgPayrollRun) => void this.runAction(row, kind),
    });
    return [
      act('Calcular', 'calculator', 'calculate', ['draft']),
      act('Aprobar', 'check', 'approve', ['calculated']),
      {
        ...act('Transmitir a la DIAN', 'send', 'send', []),
        // QUI-1417: only with electronic payroll enabled, like the store.
        show: (row: OrgPayrollRun) =>
          row.can_transmit === true && ['approved', 'paid'].includes(row.status),
      },
      act('Marcar pagada', 'banknote', 'mark-paid', ['approved', 'sent', 'accepted']),
      {
        label: 'Regularizar retención',
        icon: 'receipt',
        variant: 'primary',
        show: (row: OrgPayrollRun) => this.pendingIds().has(row.id),
        action: (row: OrgPayrollRun) => void this.regularize(row),
      },
      act('Cancelar', 'x', 'cancel', ['draft', 'calculated', 'approved']),
    ];
  });

  constructor() {
    this.storesService
      .getStores({ limit: 200 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.stores.set(
            ((res?.data ?? []) as Array<{ id: number; name: string }>).map((s) => ({
              id: s.id,
              name: s.name,
            })),
          ),
        error: () => undefined,
      });
    this.load();
  }

  formatMoney(value: unknown): string {
    return this.currency.format(Number(value ?? 0));
  }

  statusLabel(status: string): string {
    return STATUS_LABELS[status] ?? status;
  }

  formatPeriod(run: Pick<OrgPayrollRun, 'period_start' | 'period_end'>): string {
    return `${formatDateOnlyUTC(run.period_start)} - ${formatDateOnlyUTC(run.period_end)}`;
  }

  /** QUI-1144: refreshes «Retención por regularizar» (all stores, or the filtered one). */
  loadPendingWithholdings(): void {
    this.api
      .listWithholdingsPending({ store_id: this.filterValues()['store_id'] as string | undefined })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.pendingWithholdings.set(res.data ?? []),
        error: () => this.pendingWithholdings.set([]),
      });
  }

  /**
   * QUI-1144: «Regularizar retención» from the organization, with the same
   * confirmation and optional note as the store detail.
   */
  async regularize(run: Pick<OrgPayrollRun, 'id' | 'payroll_number'>): Promise<void> {
    const note = await this.dialog.prompt({
      title: 'Regularizar retención',
      message:
        `Se registrará una sola vez la retención en la fuente de la nómina ${run.payroll_number} ` +
        'para que llegue a la declaración de retenciones. No cambia el pago ni los asientos contables.',
      label: 'Nota (opcional)',
      placeholder: 'p. ej. revisado con el contador',
      maxLength: 500,
      confirmText: 'Sí, registrar la retención',
      cancelText: 'No, volver',
    });
    if (note === undefined) return;
    this.regularizingId.set(run.id);
    this.api
      .regularizeWithholdings(run.id, note)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.regularizingId.set(null);
          this.toast.success('Retención regularizada. Ya puedes marcar la nómina como pagada.');
          this.load();
          if (this.selected()?.id === run.id) this.refreshSelected(run.id, null);
        },
        error: (err) => {
          this.regularizingId.set(null);
          this.toast.error(this.errors.humanize(err, 'No se pudo regularizar la retención.'));
        },
      });
  }

  load(): void {
    this.loadPendingWithholdings();
    this.loading.set(true);
    this.errorMessage.set(null);
    const { page, limit } = this.pagination();
    const filters = this.filterValues();
    this.api
      .listRuns({
        page,
        limit,
        search: this.searchTerm(),
        store_id: filters['store_id'],
        status: filters['status'],
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.runs.set(res.data ?? []);
          const meta = res.meta ?? {};
          this.pagination.update((p) => ({
            ...p,
            total: meta.total ?? res.data?.length ?? 0,
            totalPages: meta.total_pages ?? 1,
          }));
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(this.errors.humanize(err, 'No se pudieron cargar las nóminas.'));
          this.loading.set(false);
        },
      });
  }

  select(run: OrgPayrollRun): void {
    this.lastSend.set(null);
    this.api
      .getRun(run.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.selected.set(res.data),
        error: (err) =>
          this.toast.error(this.errors.humanize(err, 'No se pudo abrir la nómina.')),
      });
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.load();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.load();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
    this.pagination.update((p) => ({ ...p, page: 1 }));
    this.load();
  }

  changePage(page: number): void {
    this.pagination.update((p) => ({ ...p, page }));
    this.load();
  }

  createRun(dto: OrgPayrollRunCreate): void {
    this.saving.set(true);
    this.api
      .createRun(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.createOpen.set(false);
          this.toast.success('Nómina creada.');
          this.load();
        },
        error: (err) => {
          this.saving.set(false);
          // e.g. «Ya existe la nómina de diciembre de 2026 de la organización.»
          this.toast.error(this.errors.humanize(err, 'No se pudo crear la nómina.'));
        },
      });
  }

  /** Not shown in the template: only guards `runAction`. */
  private checkingPayment = false;

  private async runAction(run: OrgPayrollRun, kind: RunAction): Promise<void> {
    if (kind === 'cancel') {
      const ok = await this.dialog.confirm({
        title: 'Cancelar nómina',
        message: `¿Cancelar la nómina ${run.payroll_number}?`,
        confirmText: 'Cancelar nómina',
        cancelText: 'Volver',
        confirmVariant: 'danger',
      });
      if (!ok) return;
    }
    if (kind === 'mark-paid') {
      // A second click while the run is being checked must not ask twice.
      if (this.checkingPayment) return;
      this.checkingPayment = true;
      try {
        if (!(await this.confirmPendingWithholdings(run.id))) return;
      } finally {
        this.checkingPayment = false;
      }
    }
    this.saving.set(true);
    const request$: Observable<{ data: OrgPayrollRun | OrgDianSendResult }> =
      kind === 'send' ? this.api.sendRun(run.id) : this.api.runAction(run.id, kind);
    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.saving.set(false);
        const warnings = res.data?.accounting_warnings ?? [];
        if (kind === 'send') {
          this.lastSend.set(res.data as OrgDianSendResult);
          this.toast.success('Nómina enviada a la DIAN.');
        } else {
          this.toast.success(DONE_MESSAGES[kind] ?? 'Listo.');
        }
        // Retención pendiente o mes cerrado, igual que en la tienda.
        for (const warning of warnings) {
          this.toast.warning(warning, 'Revisa la contabilidad', 12000);
        }
        this.load();
        this.refreshSelected(run.id, kind === 'send' ? (res.data as OrgDianSendResult) : null);
      },
      error: (err) => {
        this.saving.set(false);
        this.toast.error(this.errors.humanize(err, 'No se pudo completar la acción.'));
      },
    });
  }

  /**
   * QUI-1417: like the store, paying with the withholding still pending needs
   * a confirmation. The list does not carry it: the run is read again, and it
   * is not paid if that fails.
   */
  private async confirmPendingWithholdings(id: number): Promise<boolean> {
    try {
      const { data } = await firstValueFrom(this.api.getRun(id));
      if (!data.withholdings_pending) return true;
    } catch (err) {
      this.toast.error(this.errors.humanize(err, 'No se pudo revisar la nómina antes de pagarla.'));
      return false;
    }
    return this.dialog.confirm(PENDING_WITHHOLDINGS_CONFIRM);
  }

  private refreshSelected(id: number, send: OrgDianSendResult | null): void {
    this.api
      .getRun(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.selected.set(res.data);
          if (send) this.lastSend.set(send);
        },
        error: () => undefined,
      });
  }
}
