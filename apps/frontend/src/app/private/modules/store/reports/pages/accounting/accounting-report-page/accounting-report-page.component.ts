import { Component, Signal, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';

import { isPresentableApiMessage } from '../../../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  EmptyStateComponent,
} from '../../../../../../../shared/components';
import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import { currentStoreDay } from '../../../../../../../shared/utils/date.util';
import { BalanceSheetComponent } from '../../../../accounting/components/reports/balance-sheet/balance-sheet.component';
import { GeneralLedgerComponent } from '../../../../accounting/components/reports/general-ledger/general-ledger.component';
import { IncomeStatementComponent } from '../../../../accounting/components/reports/income-statement/income-statement.component';
import { currentFiscalPeriod } from '../../../../accounting/components/reports/shared/current-fiscal-period';
import { TrialBalanceComponent } from '../../../../accounting/components/reports/trial-balance/trial-balance.component';
import * as AccountingActions from '../../../../accounting/state/actions/accounting.actions';
import { ExportButtonComponent } from '../../../../analytics/components/export-button/export-button.component';
import { ReportsActions } from '../../../state/reports.actions';
import { selectExporting } from '../../../state/reports.selectors';

/** Lo que esta página usa de cada pantalla de Contabilidad › Reportes. */
interface AccountingReportView {
  readonly selectedPeriodId: Signal<number | null>;
  /** Solo el libro mayor pide cuenta. */
  readonly selectedAccountId?: Signal<number | null>;
  onPeriodChange(value: number): void;
  loadReport(): void;
}

/**
 * Reportes › Contabilidad: muestra la misma pantalla de Contabilidad ›
 * Reportes, abierta en el período vigente y con descarga a Excel. El período y
 * la cuenta elegidos se copian al estado de Reportes, de donde los toma la
 * descarga (el botón y Vexi).
 */
@Component({
  selector: 'app-accounting-report-page',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BalanceSheetComponent,
    EmptyStateComponent,
    ExportButtonComponent,
    GeneralLedgerComponent,
    IncomeStatementComponent,
    TrialBalanceComponent,
  ],
  template: `
    @if (error(); as message) {
      <app-alert-banner variant="danger" icon="alert-triangle" class="mb-3">{{ message }}</app-alert-banner>
    }
    @switch (periodsStatus()) {
      @case ('loading') {
        <div class="flex justify-center py-16" role="status" aria-label="Cargando">
          <div class="h-8 w-8 animate-spin rounded-full border-b-2 border-[var(--color-primary)]"></div>
        </div>
      }
      @case ('failed') {
        <app-empty-state
          mode="error"
          title="No pudimos cargar los meses contables"
          (retry)="loadPeriods()"
        />
      }
      @case ('empty') {
        <app-empty-state
          icon="calendar"
          title="Aún no hay meses contables"
          description="Crea el primero en Contabilidad para ver este reporte."
          [showActionButton]="false"
          linkLabel="Ir a Meses contables"
          linkRoute="/admin/accounting/fiscal-periods"
        />
      }
      @case ('ready') {
        @switch (reportId) {
          @case ('trial-balance') {
            <vendix-trial-balance #view>
              <vendix-export-button reportActions [loading]="exporting()" [disabled]="!canExport()" (export)="exportReport()" />
            </vendix-trial-balance>
          }
          @case ('balance-sheet') {
            <vendix-balance-sheet #view>
              <vendix-export-button reportActions [loading]="exporting()" [disabled]="!canExport()" (export)="exportReport()" />
            </vendix-balance-sheet>
          }
          @case ('income-statement') {
            <vendix-income-statement #view>
              <vendix-export-button reportActions [loading]="exporting()" [disabled]="!canExport()" (export)="exportReport()" />
            </vendix-income-statement>
          }
          @case ('general-ledger') {
            <vendix-general-ledger #view>
              <vendix-export-button reportActions [loading]="exporting()" [disabled]="!canExport()" (export)="exportReport()" />
            </vendix-general-ledger>
          }
        }
      }
    }
  `,
})
export class AccountingReportPageComponent {
  private readonly store = inject(Store);
  private readonly actions$ = inject(Actions);
  private readonly timezone = inject(STORE_TIMEZONE);

  readonly reportId = inject(ActivatedRoute).snapshot.data['reportId'] as string;
  readonly exporting = toSignal(this.store.select(selectExporting), { initialValue: false });
  readonly periodsStatus = signal<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  readonly error = signal<string | null>(null);

  private readonly currentPeriodId = signal<number | null>(null);
  private readonly view = viewChild<AccountingReportView>('view');

  readonly canExport = computed(() => {
    const view = this.view();
    return (
      !!view?.selectedPeriodId() && (!view.selectedAccountId || !!view.selectedAccountId())
    );
  });

  constructor() {
    this.listen();

    this.store.dispatch(ReportsActions.selectReport({ reportId: this.reportId }));
    // Nada de una visita anterior: ni cifras, ni período, ni cuenta.
    this.store.dispatch(AccountingActions.clearReports());
    this.store.dispatch(ReportsActions.setFiscalPeriod({ fiscalPeriodId: null }));
    this.store.dispatch(ReportsActions.setDataFilters({ filters: {} }));
    if (this.reportId === 'general-ledger') {
      this.store.dispatch(AccountingActions.loadAccounts());
    }
    this.loadPeriods();

    // Al aparecer la pantalla, abre en el período vigente.
    effect(() => {
      const view = this.view();
      const periodId = this.currentPeriodId();
      if (view && periodId) untracked(() => view.onPeriodChange(periodId));
    });

    effect(() => {
      const view = this.view();
      if (!view) return;
      const fiscalPeriodId = view.selectedPeriodId();
      const accountId = view.selectedAccountId?.() ?? null;
      untracked(() => {
        this.store.dispatch(ReportsActions.setFiscalPeriod({ fiscalPeriodId }));
        this.store.dispatch(
          ReportsActions.setDataFilters({
            filters: accountId ? { account_id: String(accountId) } : {},
          }),
        );
      });
    });
  }

  loadPeriods(): void {
    this.periodsStatus.set('loading');
    this.store.dispatch(AccountingActions.loadFiscalPeriods());
  }

  exportReport(): void {
    this.store.dispatch(ReportsActions.exportReport());
  }

  private listen(): void {
    this.actions$
      .pipe(ofType(AccountingActions.loadFiscalPeriodsSuccess), takeUntilDestroyed())
      .subscribe(({ fiscal_periods }) => {
        const current = currentFiscalPeriod(fiscal_periods, currentStoreDay(this.timezone()));
        this.currentPeriodId.set(current?.id ?? null);
        this.periodsStatus.set(current ? 'ready' : 'empty');
      });

    this.actions$
      .pipe(ofType(AccountingActions.loadFiscalPeriodsFailure), takeUntilDestroyed())
      .subscribe(() => this.periodsStatus.set('failed'));

    // «Actualizar» del encabezado de Reportes.
    this.actions$
      .pipe(ofType(ReportsActions.loadReportData), takeUntilDestroyed())
      .subscribe(() => this.view()?.loadReport());

    this.actions$
      .pipe(
        ofType(
          AccountingActions.loadTrialBalance,
          AccountingActions.loadBalanceSheet,
          AccountingActions.loadIncomeStatement,
          AccountingActions.loadGeneralLedger,
        ),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.error.set(null));

    this.actions$
      .pipe(
        ofType(
          AccountingActions.loadTrialBalanceFailure,
          AccountingActions.loadBalanceSheetFailure,
          AccountingActions.loadIncomeStatementFailure,
          AccountingActions.loadGeneralLedgerFailure,
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ error }) => this.fail(error, 'No pudimos cargar el reporte. Inténtalo de nuevo.'));

    this.actions$
      .pipe(ofType(AccountingActions.loadAccountsFailure), takeUntilDestroyed())
      .subscribe(() => this.error.set('No pudimos cargar las cuentas. Recarga la página.'));
  }

  /** Sin las cifras anteriores: no corresponden al período elegido. */
  private fail(error: unknown, fallback: string): void {
    this.error.set(isPresentableApiMessage(error) ? error : fallback);
    this.store.dispatch(AccountingActions.clearReports());
  }
}
