import { Component, DestroyRef, inject, signal, computed } from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, of, switchMap } from 'rxjs';
import { ContractsService, ContractApiError } from './services/contracts.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { Contract, CONTRACT_STATUS_LABELS } from './interfaces/contract.interface';
import { AlertBannerComponent } from '../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../shared/components/empty-state/empty-state.component';
import { ListSearchBarComponent } from '../../../../shared/components/list-search-bar/list-search-bar.component';
import { PaginationComponent } from '../../../../shared/components/pagination/pagination.component';
import { ResponsiveDataViewComponent } from '../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { SpinnerComponent } from '../../../../shared/components/spinner/spinner.component';
import { StatsComponent } from '../../../../shared/components/stats/stats.component';
import type { ItemListCardConfig } from '../../../../shared/components/item-list/item-list.interfaces';
import type { DropdownAction, FilterConfig, FilterValues } from '../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import type { TableAction, TableColumn } from '../../../../shared/components/table/table.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied, urlOneOf } from '../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

const LIST_URL: ListUrlConfig = {
  path: '/admin/orders/contracts',
  rules: { status: urlOneOf(['draft', 'active', 'invoiced', 'cancelled']) },
};

@Component({
  selector: 'app-contracts',
  standalone: true,
  imports: [
    CardComponent,
    ButtonComponent,
    ResponsiveDataViewComponent,
    EmptyStateComponent,
    AlertBannerComponent,
    SpinnerComponent,
    StatsComponent,
    PaginationComponent,
    ListSearchBarComponent,
  ],
  template: `
    <div class="w-full [&_button]:min-h-11 [&_button]:min-w-11 [&_input]:!text-base [&_select]:!text-base [&_select]:!min-h-11 [&_.inputsearch-wrapper]:!min-h-11">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Total de contratos"
          [value]="totalItems()"
          smallText="Total de resultados"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        ></app-stats>
        <app-stats
          title="Vigentes"
          [value]="activeCount()"
          smallText="En esta página"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        ></app-stats>
        <app-stats
          title="Borradores"
          [value]="draftCount()"
          smallText="En esta página"
          iconName="file-text"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        ></app-stats>
        <app-stats
          title="Facturados"
          [value]="invoicedCount()"
          smallText="En esta página"
          iconName="receipt"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        ></app-stats>
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          label="Contratos"
          placeholder="Buscar contratos..."
          searchLabel="Buscar contratos por número o notas"
          [searchValue]="search()"
          (searchChange)="onSearch($event)"
          [actions]="dropdownActions()"
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          [isLoading]="loading()"
          triggerIcon="more-horizontal"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        />

        <div class="px-2 pb-2 pt-3 md:p-4">
          @if (loading()) {
            <div class="flex items-center justify-center py-20" role="status" aria-live="polite">
              <app-spinner size="lg"></app-spinner>
              <span class="sr-only">Cargando contratos</span>
            </div>
          } @else if (loadError()) {
            <app-alert-banner variant="danger" tone="token" heading="No se pudieron cargar los contratos">
              {{ loadError() }}
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="reload()">Reintentar</app-button>
              </div>
            </app-alert-banner>
          } @else if (contracts().length === 0 && hasActiveFilters()) {
            <app-empty-state
              icon="search"
              title="Sin resultados"
              description="No hay contratos que coincidan con la búsqueda o el estado seleccionado."
              [showActionButton]="false"
              [showClearFilters]="true"
              (clearFiltersClick)="clearFilters()"
            ></app-empty-state>
          } @else if (contracts().length === 0) {
            <app-empty-state
              icon="file-text"
              title="Sin contratos"
              description="Aún no hay contratos de obra. Se crean al aceptar una cotización con destino contrato."
              [showActionButton]="canCreateContractQuotation()"
              actionButtonText="Cotizar contrato"
              (actionClick)="startContractQuotation()"
            ></app-empty-state>
          } @else {
            <app-responsive-data-view
              [data]="contracts()"
              [columns]="columns"
              [actions]="rowActions"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              [sortable]="false"
              rowLabelKey="contract_number"
              emptyTitle="Sin contratos"
              emptyDescription="Aún no hay contratos de obra. Se crean al aceptar una cotización con destino contrato."
              (rowClick)="openContract($event)"
            ></app-responsive-data-view>
          }
          <app-pagination
            [currentPage]="page()"
            [totalPages]="totalPages()"
            [total]="totalItems()"
            [limit]="limit()"
            infoStyle="range"
            (pageChange)="onPageChange($event)"
          ></app-pagination>
        </div>
      </app-card>
    </div>
  `,
  styles: [],
})
export class ContractsComponent {
  private readonly contractsService = inject(ContractsService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly authFacade = inject(AuthFacade);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly queryRequests = new Subject<{ page: number; limit: number; search?: string; status?: string }>();

  readonly contracts = signal<Contract[]>([]);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly search = signal('');
  readonly statusFilter = signal('');
  readonly filterValues = signal<FilterValues>({ status: null });
  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly page = computed(() => this.filters().page);
  readonly limit = computed(() => this.filters().limit);
  readonly totalItems = signal(0);
  readonly totalPages = computed(() => Math.ceil(this.totalItems() / this.limit()));

  readonly activeCount = computed(() => this.contracts().filter((c) => c.status === 'active').length);
  readonly draftCount = computed(() => this.contracts().filter((c) => c.status === 'draft').length);
  readonly invoicedCount = computed(() => this.contracts().filter((c) => c.status === 'invoiced').length);
  readonly hasActiveFilters = computed(() => !!this.search().trim() || !!this.statusFilter());
  readonly canCreateContractQuotation = computed(() => {
    const permissions = this.authFacade.userPermissions();
    const roles = this.authFacade.userRoles();
    const isSuperAdmin = roles.includes('super_admin') || roles.includes('SUPER_ADMIN');
    return this.authFacade.storeIndustries().includes('construction') &&
      (isSuperAdmin || (permissions.includes('store:quotations:create') && permissions.includes('store:contracts:create')));
  });

  readonly filterConfigs: FilterConfig[] = [{
    key: 'status',
    label: 'Estado',
    type: 'select',
    options: [
      { value: '', label: 'Todos los estados' },
      { value: 'draft', label: 'Borrador' },
      { value: 'active', label: 'Vigente' },
      { value: 'invoiced', label: 'Facturado' },
      { value: 'cancelled', label: 'Cancelado' },
    ],
  }];

  readonly dropdownActions = computed<DropdownAction[]>(() => this.canCreateContractQuotation() ? [{
    label: 'Cotizar contrato',
    icon: 'file-text',
    action: 'contract-quotation',
    variant: 'primary',
  }] : []);

  readonly columns: TableColumn[] = [
    { key: 'contract_number', label: 'Contrato', priority: 0 },
    {
      key: 'contract_object', label: 'Objeto', priority: 2, defaultValue: 'No configurado',
      transform: (value: string | null | undefined) => value || 'No configurado',
    },
    {
      key: 'status', label: 'Estado', priority: 1, badge: true,
      badgeConfig: { type: 'status', size: 'sm' },
      badgeTransform: (value: Contract['status']) => CONTRACT_STATUS_LABELS[value] || value,
      transform: (value: Contract['status']) => CONTRACT_STATUS_LABELS[value] || value,
    },
    {
      key: 'grand_total', label: 'Total congelado', align: 'right', priority: 1, defaultValue: 'No configurado',
      transform: (value: number | null | undefined) => this.formatMoney(value),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'contract_number',
    subtitleTransform: (item: Contract) => item.contract_object || 'No configurado',
    badgeKey: 'status',
    badgeConfig: { type: 'status' as const, size: 'sm' as const },
    badgeTransform: (value: Contract['status']) => CONTRACT_STATUS_LABELS[value] || value,
    detailKeys: [
      { key: 'quotation_id', label: 'Cotización origen', defaultValue: 'No configurado', transform: (value: number | null | undefined) => value == null ? 'No configurado' : `#${value}` },
    ],
    footerKey: 'grand_total',
    footerLabel: 'Total congelado',
    footerDefaultValue: 'No configurado',
    footerTransform: (value: number | null | undefined) => this.formatMoney(value),
  };

  readonly rowActions: TableAction[] = [{
    label: 'Ver contrato',
    icon: 'eye',
    variant: 'primary',
    action: (contract: Contract) => this.openContract(contract),
  }];

  constructor() {
    this.queryRequests.pipe(
      switchMap((query) => this.contractsService.getContracts(query).pipe(
        catchError((error: ContractApiError | Error) => of({ requestError: error })),
      )),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((result) => {
      this.loading.set(false);
      if ('requestError' in result) {
        this.contracts.set([]);
        this.totalItems.set(0);
        this.loadError.set(result.requestError?.message ?? 'Error al cargar los contratos');
        return;
      }
      const last = lastPageIfEmptied(result.data?.length ?? 0, result.pagination?.total, this.page(), this.limit());
      if (last) {
        this.onPageChange(last);
        return;
      }
      this.contracts.set(result.data ?? []);
      this.totalItems.set(result.pagination?.total ?? 0);
      this.filters.update((filters) => ({ ...filters, page: result.pagination?.page ?? filters.page }));
    });

    const { search, page, values } = this.listUrl.read(LIST_URL);
    this.search.set(search);
    this.statusFilter.set(String(values['status'] ?? ''));
    this.filterValues.set({ status: values['status'] ?? null });
    this.filters.update((filters) => ({ ...filters, page }));
    this.reload();
  }

  statusLabel(contract: Contract): string {
    return CONTRACT_STATUS_LABELS[contract.status] || contract.status;
  }

  onSearch(term: string): void {
    this.search.set(term ?? '');
    this.filters.update((filters) => ({ ...filters, page: 1 }));
    this.saveAndReload();
  }

  onStatusChange(event: Event): void {
    const status = (event.target as HTMLSelectElement).value;
    this.statusFilter.set(status);
    this.filterValues.set({ status: status || null });
    this.filters.update((filters) => ({ ...filters, page: 1 }));
    this.saveAndReload();
  }

  onFilterChange(values: FilterValues): void {
    const status = typeof values['status'] === 'string' ? values['status'] : '';
    this.statusFilter.set(status);
    this.filterValues.set({ status: status || null });
    this.filters.update((filters) => ({ ...filters, page: 1 }));
    this.saveAndReload();
  }

  clearFilters(): void {
    this.search.set('');
    this.statusFilter.set('');
    this.filterValues.set({ status: null });
    this.filters.update((filters) => ({ ...filters, page: 1 }));
    this.saveAndReload();
  }

  onActionClick(action: string): void {
    if (action === 'contract-quotation') this.startContractQuotation();
  }

  openContract(contract: Contract): void {
    void this.router.navigate(['/admin/orders/contracts', contract.id]);
  }

  formatMoney(value: number | null | undefined): string {
    return value === null || value === undefined ? 'No configurado' : this.currencyService.format(value);
  }

  onPageChange(page: number): void {
    this.filters.update((filters) => ({ ...filters, page }));
    this.saveAndReload();
  }

  startContractQuotation(): void {
    if (!this.canCreateContractQuotation()) return;
    void this.router.navigate(['/admin/orders/quotations'], { queryParams: { destination: 'contract' } });
  }

  private saveAndReload(): void {
    this.listUrl.write(LIST_URL, {
      search: this.search().trim(),
      page: this.page(),
      values: { status: this.statusFilter() },
    });
    this.reload();
  }

  reload(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.queryRequests.next({
      page: this.page(),
      limit: this.limit(),
      ...(this.search().trim() && { search: this.search().trim() }),
      ...(this.statusFilter() && { status: this.statusFilter() }),
    });
  }
}
