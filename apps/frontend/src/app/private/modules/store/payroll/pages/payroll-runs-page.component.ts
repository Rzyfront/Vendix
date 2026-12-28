import { Component, inject, DestroyRef, signal } from '@angular/core';
import { toSignal , takeUntilDestroyed} from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { Store } from '@ngrx/store';
import { Actions, ofType } from '@ngrx/effects';
import { Observable } from 'rxjs';
import { filter } from 'rxjs/operators';

import {
  loadPayrollRuns,
  loadPayrollRunStats,
  loadPayrollRun,
  loadPayrollRunFailure,
  cancelPayrollRunSuccess } from '../state/actions/payroll.actions';
import {
  selectPayrollRuns,
  selectPayrollRunsLoading,
  selectCurrentPayrollRun } from '../state/selectors/payroll.selectors';
import { PayrollRun } from '../interfaces/payroll.interface';

import { PayrollStatsComponent } from '../components/payroll-stats/payroll-stats.component';
import { PayrollRunListComponent } from '../components/payroll-runs/payroll-run-list/payroll-run-list.component';
import { PayrollRunCreateComponent } from '../components/payroll-runs/payroll-run-create/payroll-run-create.component';
import { PayrollRunDetailComponent } from '../components/payroll-runs/payroll-run-detail/payroll-run-detail.component';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { reloadOnPageSizeChange } from '../../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'vendix-payroll-runs-page',
  standalone: true,
  imports: [
    PayrollStatsComponent,
    PayrollRunListComponent,
    PayrollRunCreateComponent,
    PayrollRunDetailComponent,
  ],
  template: `
    <div class="w-full">
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <vendix-payroll-stats view="payroll-runs"></vendix-payroll-stats>
      </div>

      <app-payroll-run-list
        [payrollRuns]="payrollRuns() || []"
        [loading]="payrollRunsLoading() || false"
        (create)="openPayrollRunCreateModal()"
        (detail)="viewPayrollRun($event)"
        (refresh)="refreshPayrollRuns()"
      ></app-payroll-run-list>

      <vendix-payroll-run-create
        [(isOpen)]="isPayrollRunCreateModalOpen"
      ></vendix-payroll-run-create>

      <vendix-payroll-run-detail
        [(isOpen)]="isPayrollRunDetailModalOpen"
        [payrollRun]="selectedPayrollRun()"
        [loadFailed]="detailLoadFailed()"
        (retryLoad)="loadOpenRun()"
      ></vendix-payroll-run-detail>
    </div>
  ` })
export class PayrollRunsPageComponent {
  private store = inject(Store);
  private actions$ = inject(Actions);
  private currencyService = inject(CurrencyFormatService);
  private destroyRef = inject(DestroyRef);
  private route = inject(ActivatedRoute);
  /** Run the detail shows; answers of any other run are ignored. */
  private openRunId: number | null = null;
readonly payrollRuns = toSignal(this.store.select(selectPayrollRuns), {
    initialValue: [] as PayrollRun[] });
  readonly payrollRunsLoading = toSignal(
    this.store.select(selectPayrollRunsLoading),
    { initialValue: false },
  );

  isPayrollRunCreateModalOpen = false;
  readonly isPayrollRunDetailModalOpen = signal(false);
  /** List row while the detail loads, then the detail itself. */
  readonly selectedPayrollRun = signal<PayrollRun | null>(null);
  readonly detailLoadFailed = signal(false);

  constructor() {
    this.currencyService.loadCurrency();
    this.store.dispatch(loadPayrollRuns());
    reloadOnPageSizeChange(() => this.store.dispatch(loadPayrollRuns()));
    this.store.dispatch(loadPayrollRunStats());

    this.store
      .select(selectCurrentPayrollRun)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        filter((run): run is PayrollRun => run !== null),
      )
      .subscribe((run) => {
        if (this.isPayrollRunDetailModalOpen() && this.openRunId === run.id) {
          this.selectedPayrollRun.set(run);
        }
      });

    // Deep link from the reports: `/admin/payroll/runs?run=<id>` opens that run.
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const id = Number(params.get('run'));
        if (Number.isInteger(id) && id > 0) {
          this.openDetail(id, null);
        }
      });

    this.actions$
      .pipe(ofType(cancelPayrollRunSuccess), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.isPayrollRunDetailModalOpen.set(false);
      });

    this.actions$
      .pipe(ofType(loadPayrollRunFailure), takeUntilDestroyed(this.destroyRef))
      .subscribe(({ id }) => {
        if (id === this.openRunId) this.detailLoadFailed.set(true);
      });

    this.destroyRef.onDestroy(() => {
    });
  }

  openPayrollRunCreateModal(): void {
    this.isPayrollRunCreateModalOpen = true;
  }

  viewPayrollRun(payrollRun: PayrollRun): void {
    this.openDetail(payrollRun.id, payrollRun);
  }

  loadOpenRun(): void {
    if (this.openRunId === null) return;
    this.detailLoadFailed.set(false);
    this.store.dispatch(loadPayrollRun({ id: this.openRunId }));
  }

  private openDetail(id: number, row: PayrollRun | null): void {
    this.openRunId = id;
    this.selectedPayrollRun.set(row);
    this.isPayrollRunDetailModalOpen.set(true);
    this.loadOpenRun();
  }

  refreshPayrollRuns(): void {
    this.store.dispatch(loadPayrollRuns());
    this.store.dispatch(loadPayrollRunStats());
  }
}
