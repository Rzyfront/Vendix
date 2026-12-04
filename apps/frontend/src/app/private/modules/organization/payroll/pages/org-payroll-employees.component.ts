import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  FilterConfig,
  FilterValues,
  IconComponent,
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
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { OrgPayrollNavComponent } from '../components/org-payroll-nav.component';
import { OrgEmployeeFormModalComponent } from '../components/org-employee-form-modal.component';
import { OrgEmployeeStoreModalComponent } from '../components/org-employee-store-modal.component';
import {
  OrgEmployee,
  OrgEmployeeCreate,
  OrgPayrollOpsService,
} from '../services/org-payroll-ops.service';

const STATUS_LABELS: Record<string, string> = {
  active: 'Activo',
  inactive: 'Inactivo',
  terminated: 'Retirado',
};

/**
 * F7b · F7-R6, F7-R17: employees of the whole organization. The «Tienda»
 * column shows the store NAME (never an id) and the list filters by
 * establishment. Writes need the organization write permissions.
 */
@Component({
  selector: 'app-org-payroll-employees',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    OrgPayrollNavComponent,
    OrgEmployeeFormModalComponent,
    OrgEmployeeStoreModalComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Empleados"
          [value]="pagination().total"
          smallText="Según filtros"
          iconName="users"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Sin tienda"
          [value]="withoutStoreCount()"
          smallText="Asigna su tienda principal"
          iconName="store"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
      </div>

      <app-org-payroll-nav />

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar la nómina">{{ msg }}</app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <div class="sticky top-[99px] z-10 bg-background px-2 py-1.5 -mt-[5px] md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border">
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
            <h2 class="text-[13px] font-bold text-gray-600 tracking-wide md:text-lg md:font-semibold md:text-text-primary">
              Empleados ({{ pagination().total }})
            </h2>
            <div class="flex w-full items-center gap-2 md:w-auto">
              <app-inputsearch
                class="flex-1 rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:w-72 md:shadow-none"
                size="sm"
                placeholder="Buscar nombre, documento o código..."
                [debounceTime]="300"
                (search)="onSearch($event)"
              />
              <app-options-dropdown
                class="rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none"
                [filters]="filterConfigs()"
                [filterValues]="filterValues()"
                [isLoading]="loading()"
                triggerLabel="Filtros"
                triggerIcon="filter"
                (filterChange)="onFilterChange($event)"
                (clearAllFilters)="clearFilters()"
              />
              @if (canCreate()) {
                <app-button variant="primary" size="sm" (clicked)="createOpen.set(true)">
                  <app-icon name="plus" [size]="16" slot="icon"></app-icon>
                  Nuevo empleado
                </app-button>
              }
            </div>
          </div>
        </div>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="employees()"
            [columns]="columns"
            [actions]="actions()"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            emptyTitle="Sin empleados"
            emptyMessage="Sin empleados"
            emptyDescription="No hay empleados para los filtros seleccionados."
            emptyIcon="users"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters()"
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

      <app-org-employee-form-modal
        [(isOpen)]="createOpen"
        [stores]="stores()"
        [submitting]="saving()"
        (save)="createEmployee($event)"
      />
      <app-org-employee-store-modal
        [(isOpen)]="storeModalOpen"
        [employeeName]="editing() ? fullName(editing()!) : ''"
        [currentStoreId]="editing()?.primary_store?.id ?? null"
        [stores]="stores()"
        [submitting]="saving()"
        (save)="assignStore($event)"
      />
    </div>
  `,
})
export class OrgPayrollEmployeesComponent {
  private readonly api = inject(OrgPayrollOpsService);
  private readonly auth = inject(AuthFacade);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly storesService = inject(OrganizationStoresService);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly employees = signal<OrgEmployee[]>([]);
  readonly stores = signal<Array<{ id: number; name: string }>>([]);
  readonly pagination = signal({ page: 1, limit: 10, total: 0, totalPages: 0 });
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly createOpen = signal(false);
  readonly storeModalOpen = signal(false);
  readonly editing = signal<OrgEmployee | null>(null);

  readonly canCreate = computed(() => this.auth.hasPermission('organization:payroll:employees:create'));
  readonly canUpdate = computed(() => this.auth.hasPermission('organization:payroll:employees:update'));
  readonly withoutStoreCount = computed(() => this.employees().filter((e) => !e.primary_store).length);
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
        { value: 'active', label: 'Activos' },
        { value: 'inactive', label: 'Inactivos' },
        { value: 'terminated', label: 'Retirados' },
      ],
    },
  ]);

  readonly columns: TableColumn[] = [
    {
      key: 'first_name',
      label: 'Empleado',
      sortable: false,
      priority: 1,
      transform: (_value, item) => (item ? this.fullName(item as OrgEmployee) : ''),
    },
    { key: 'document_number', label: 'Documento', priority: 3 },
    { key: 'position', label: 'Cargo', priority: 3, defaultValue: '—' },
    { key: 'store_name', label: 'Tienda', priority: 1, defaultValue: 'Sin tienda' },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 2,
      badgeConfig: { type: 'status' },
      transform: (value) => STATUS_LABELS[String(value)] ?? String(value ?? ''),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'first_name',
    titleTransform: (item) => this.fullName(item as OrgEmployee),
    subtitleKey: 'position',
    avatarFallbackIcon: 'user',
    badgeKey: 'status',
    badgeConfig: { type: 'status' },
    badgeTransform: (value) => STATUS_LABELS[String(value)] ?? String(value ?? ''),
    detailKeys: [
      { key: 'store_name', label: 'Tienda', icon: 'store', transform: (value) => value || 'Sin tienda' },
      { key: 'document_number', label: 'Documento', icon: 'credit-card' },
    ],
  };

  readonly actions = computed<TableAction[]>(() =>
    this.canUpdate()
      ? [
          {
            label: 'Asignar tienda',
            icon: 'store',
            variant: 'primary',
            action: (row: OrgEmployee) => this.openStoreModal(row),
          },
        ]
      : [],
  );

  constructor() {
    this.loadStores();
    this.load();
  }

  fullName(employee: OrgEmployee): string {
    return `${employee.first_name} ${employee.last_name}`.trim();
  }

  private loadStores(): void {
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
        error: (err) =>
          this.errorMessage.set(this.errors.humanize(err, 'No se pudieron cargar las tiendas.')),
      });
  }

  load(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    const { page, limit } = this.pagination();
    const filters = this.filterValues();
    this.api
      .listEmployees({
        page,
        limit,
        search: this.searchTerm(),
        store_id: filters['store_id'],
        status: filters['status'],
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.employees.set(res.data ?? []);
          const meta = res.meta ?? {};
          this.pagination.update((p) => ({
            ...p,
            total: meta.total ?? res.data?.length ?? 0,
            totalPages: meta.total_pages ?? 1,
          }));
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(this.errors.humanize(err, 'No se pudieron cargar los empleados.'));
          this.loading.set(false);
        },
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

  openStoreModal(employee: OrgEmployee): void {
    this.editing.set(employee);
    this.storeModalOpen.set(true);
  }

  createEmployee(dto: OrgEmployeeCreate): void {
    this.saving.set(true);
    this.api
      .createEmployee(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.createOpen.set(false);
          this.toast.success('Empleado creado.');
          this.load();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudo crear el empleado.'));
        },
      });
  }

  assignStore(store_id: number): void {
    const employee = this.editing();
    if (!employee) return;
    this.saving.set(true);
    this.api
      .assignPrimaryStore(employee.id, store_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.storeModalOpen.set(false);
          this.toast.success('Tienda principal actualizada.');
          this.load();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudo asignar la tienda.'));
        },
      });
  }
}
