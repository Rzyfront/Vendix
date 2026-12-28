import {
  Component,
  inject,
  DestroyRef,
  signal,
  computed } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';


import { PayrollService } from '../services/payroll.service';
import { warnPendingSettlementEntry } from '../utils/settlement-feedback.util';
import {
  PayrollSettlement,
  SettlementExpenseChoice,
  SettlementStats } from '../interfaces/payroll.interface';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { openDocumentFromQuery } from '../../../../../shared/utils/open-document-from-query.util';
import { StatsComponent } from '../../../../../shared/components/stats/stats.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import { FilterValues } from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';

import { SettlementListComponent } from '../components/settlements/settlement-list/settlement-list.component';
import { SettlementCreateComponent } from '../components/settlements/settlement-create/settlement-create.component';
import { SettlementDetailComponent } from '../components/settlements/settlement-detail/settlement-detail.component';
import { SettlementExpenseMonthModalComponent } from '../components/settlements/settlement-expense-month-modal/settlement-expense-month-modal.component';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'vendix-payroll-settlements-page',
  standalone: true,
  imports: [
    StatsComponent,
    PaginationComponent,
    SettlementListComponent,
    SettlementCreateComponent,
    SettlementDetailComponent,
    SettlementExpenseMonthModalComponent
],
  template: `
    <div class="w-full">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container !mb-0 md:!mb-8 sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Total"
          [value]="totalSettlements()"
          [smallText]="'Bruto: ' + currencyService.format(stats()?.total_gross || 0)"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>

        <app-stats
          title="Calculadas"
          [value]="stats()?.by_status?.['calculated']?.count || 0"
          smallText="Pendientes de revisión"
          iconName="calculator"
          iconBgColor="bg-indigo-100"
          iconColor="text-indigo-600"
        ></app-stats>

        <app-stats
          title="Aprobadas"
          [value]="stats()?.by_status?.['approved']?.count || 0"
          smallText="Listas para pago"
          iconName="check-circle"
          iconBgColor="bg-yellow-100"
          iconColor="text-yellow-600"
        ></app-stats>

        <app-stats
          title="Pagadas"
          [value]="stats()?.by_status?.['paid']?.count || 0"
          [smallText]="'Neto: ' + currencyService.format(stats()?.total_net || 0)"
          iconName="banknote"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>
      </div>

      <!-- List Component -->
      <app-settlement-list
        [settlements]="settlements()"
        [isLoading]="loading()"
        (search)="onSearch($event)"
        (filter)="onFilterChange($event)"
        (create)="openCreateModal()"
        (view)="viewSettlement($event)"
        (approve)="openApproval($event)"
        (pay)="onPay($event)"
        (cancel)="onCancel($event)"
      ></app-settlement-list>

      <!-- Pagination -->
      <div class="mt-4 flex justify-center">
        <app-pagination
          [currentPage]="filters().page"
          [totalPages]="totalPages()"
          [total]="totalItems()"
          [limit]="filters().limit"
          (pageChange)="onPageChange($event)"
        />
      </div>

      <!-- Create Modal -->
      <app-settlement-create
        [(isOpen)]="isCreateModalOpen"
        (created)="onSettlementCreated()"
      ></app-settlement-create>

      <!-- Detail Modal -->
      <app-settlement-detail
        [(isOpen)]="isDetailModalOpen"
        [settlement]="selectedSettlement()"
        (updated)="onSettlementUpdated()"
      ></app-settlement-detail>

      <!-- QUI-1454: mes del gasto antes de aprobar desde el listado -->
      <app-settlement-expense-month-modal
        [isOpen]="approvalOpen()"
        (isOpenChange)="approvalOpen.set($event)"
        [settlement]="approvingSettlement()"
        [loading]="approvalLoading()"
        (confirmed)="onApprove(approvingSettlement()!, $event)"
      ></app-settlement-expense-month-modal>
    </div>
  ` })
export class PayrollSettlementsPageComponent {
  private payrollService = inject(PayrollService);
  protected currencyService = inject(CurrencyFormatService);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);
// State
  settlements = signal<PayrollSettlement[]>([]);
  stats = signal<SettlementStats | null>(null);
  loading = signal(false);

  // Filters + pagination
  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.totalItems() / this.filters().limit)),
  );

  private searchTerm = '';
  private statusFilter = '';

  // Modal state
  isCreateModalOpen = false;
  readonly isDetailModalOpen = signal(false);
  readonly selectedSettlement = signal<PayrollSettlement | null>(null);

  readonly approvalOpen = signal(false);
  readonly approvalLoading = signal(false);
  readonly approvingSettlement = signal<PayrollSettlement | null>(null);

  totalSettlements = computed(() => {
    const s = this.stats();
    if (!s?.by_status) return 0;
    return Object.values(s.by_status).reduce((sum, entry) => sum + (entry?.count || 0), 0);
  });

  constructor() {
    this.currencyService.loadCurrency();
    this.loadSettlements();
    this.loadStats();
    // FT1: «Documento origen» of a journal entry → ?settlementId=<id>.
    openDocumentFromQuery('settlementId', (id) => this.payrollService.getSettlement(id), (settlement) =>
      this.viewSettlement(settlement),
    );

    this.destroyRef.onDestroy(() => {
    });
  }

  loadSettlements(): void {
    this.loading.set(true);
    const query: Record<string, any> = {
      page: this.filters().page,
      limit: this.filters().limit,
    };
    if (this.searchTerm) query['search'] = this.searchTerm;
    if (this.statusFilter) query['status'] = this.statusFilter;

    this.payrollService
      .getSettlements(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.settlements.set(res.data || []);
          this.totalItems.set(res.meta?.total ?? (res.data?.length ?? 0));
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
          this.toastService.show({
            variant: 'error',
            description: 'Error cargando liquidaciones' });
        } });
  }

  loadStats(): void {
    this.payrollService
      .getSettlementStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.stats.set(res.data) });
  }

  onSearch(term: string): void {
    this.searchTerm = term;
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.loadSettlements();
  }

  onFilterChange(values: FilterValues): void {
    this.statusFilter = (values['status'] as string) || '';
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.loadSettlements();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.loadSettlements();
  }

  openCreateModal(): void {
    this.isCreateModalOpen = true;
  }

  viewSettlement(settlement: PayrollSettlement): void {
    this.selectedSettlement.set(settlement);
    this.isDetailModalOpen.set(true);
    this.payrollService
      .getSettlement(settlement.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.selectedSettlement.set(res.data) });
  }

  onSettlementCreated(): void {
    this.loadSettlements();
    this.loadStats();
  }

  onSettlementUpdated(): void {
    this.loadSettlements();
    this.loadStats();
  }

  openApproval(settlement: PayrollSettlement): void {
    this.approvingSettlement.set(settlement);
    this.approvalOpen.set(true);
  }

  onApprove(settlement: PayrollSettlement, expense: SettlementExpenseChoice): void {
    this.approvalLoading.set(true);
    this.payrollService
      .approveSettlement(settlement.id, expense)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.toastService.show({
            variant: 'success',
            description: 'Liquidación aprobada' });
          warnPendingSettlementEntry(this.toastService, res.data);
          this.approvalLoading.set(false);
          this.approvalOpen.set(false);
          this.onSettlementUpdated();
        },
        error: (error: unknown) => {
          this.approvalLoading.set(false);
          this.toastService.show({
            variant: 'error',
            description: parseApiError(error).userMessage });
        } });
  }

  onPay(settlement: PayrollSettlement): void {
    this.payrollService
      .paySettlement(settlement.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.toastService.show({
            variant: 'success',
            description: 'Liquidación pagada' });
          warnPendingSettlementEntry(this.toastService, res.data);
          this.onSettlementUpdated();
        },
        error: () =>
          this.toastService.show({
            variant: 'error',
            description: 'Error al pagar' }) });
  }

  onCancel(settlement: PayrollSettlement): void {
    this.payrollService
      .cancelSettlement(settlement.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.show({
            variant: 'success',
            description: 'Liquidación cancelada' });
          this.onSettlementUpdated();
        },
        error: () =>
          this.toastService.show({
            variant: 'error',
            description: 'Error al cancelar' }) });
  }
}
