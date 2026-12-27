import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Action, Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject } from 'rxjs';

import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import * as AccountingActions from '../../../../accounting/state/actions/accounting.actions';
import { ReportsActions } from '../../../state/reports.actions';
import { selectExporting } from '../../../state/reports.selectors';
import { AccountingReportPageComponent } from './accounting-report-page.component';

@Component({ selector: 'app-alert-banner', template: '<ng-content />' })
class AlertStub {
  readonly variant = input('');
  readonly icon = input('');
}

@Component({ selector: 'app-empty-state', template: '{{ title() }}' })
class EmptyStub {
  readonly mode = input('empty');
  readonly icon = input('');
  readonly title = input('');
  readonly description = input('');
  readonly showActionButton = input(true);
  readonly linkLabel = input('');
  readonly linkRoute = input('');
  readonly retry = output<void>();
}

@Component({ selector: 'vendix-export-button', template: '' })
class ExportStub {
  readonly loading = input(false);
  readonly disabled = input(false);
  readonly export = output<void>();
}

class ViewStub {
  readonly selectedPeriodId = signal<number | null>(null);
  readonly loadReport = jasmine.createSpy('loadReport');
  onPeriodChange(value: number): void {
    this.selectedPeriodId.set(value);
  }
}

@Component({ selector: 'vendix-trial-balance', template: '<ng-content />' })
class TrialStub extends ViewStub {}
@Component({ selector: 'vendix-balance-sheet', template: '<ng-content />' })
class BalanceStub extends ViewStub {}
@Component({ selector: 'vendix-income-statement', template: '<ng-content />' })
class IncomeStub extends ViewStub {}
@Component({ selector: 'vendix-general-ledger', template: '<ng-content />' })
class LedgerStub extends ViewStub {
  readonly selectedAccountId = signal<number | null>(null);
}

/** QUI-1420 · Como contador, quiero ver y descargar los reportes desde Reportes › Contabilidad. */
describe('AccountingReportPageComponent (QUI-1420)', () => {
  let actions: Subject<Action>;
  let dispatch: jasmine.Spy;
  let fixture: ComponentFixture<AccountingReportPageComponent>;

  const period = (id: number, start_date: string, end_date: string) =>
    ({ id, name: `P${id}`, start_date, end_date, status: 'open' }) as never;
  const periods = [
    period(6, '2020-01-01', '2020-01-31'),
    period(7, '2020-02-01', '2099-12-31'),
  ];

  function open(reportId: string): void {
    actions = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({ selectors: [{ selector: selectExporting, value: false }] }),
        { provide: Actions, useValue: new Actions(actions) },
        { provide: ActivatedRoute, useValue: { snapshot: { data: { reportId } } } },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
      ],
    });
    TestBed.overrideComponent(AccountingReportPageComponent, {
      set: {
        imports: [AlertStub, EmptyStub, ExportStub, TrialStub, BalanceStub, IncomeStub, LedgerStub],
      },
    });
    dispatch = spyOn(TestBed.inject(Store), 'dispatch');
    fixture = TestBed.createComponent(AccountingReportPageComponent);
  }

  async function answer(action: Action): Promise<void> {
    actions.next(action);
    await fixture.whenStable();
  }

  const find = <T>(selector: string): T | undefined =>
    fixture.debugElement.query((de) => de.name === selector)?.componentInstance as T | undefined;

  for (const [reportId, selector] of [
    ['trial-balance', 'vendix-trial-balance'],
    ['balance-sheet', 'vendix-balance-sheet'],
    ['income-statement', 'vendix-income-statement'],
  ]) {
    it(`${reportId}: abre en el período vigente y queda listo para descargar`, async () => {
      open(reportId);
      expect(dispatch).toHaveBeenCalledWith(AccountingActions.loadFiscalPeriods());
      await answer(AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: periods }));

      expect(find<ViewStub>(selector)!.selectedPeriodId()).toBe(7);
      expect(dispatch).toHaveBeenCalledWith(ReportsActions.setFiscalPeriod({ fiscalPeriodId: 7 }));
      const button = find<ExportStub>('vendix-export-button')!;
      expect(button.disabled()).toBeFalse();
      button.export.emit();
      expect(dispatch).toHaveBeenCalledWith(ReportsActions.exportReport());
    });
  }

  it('al cambiar el período, la descarga usa el nuevo', async () => {
    open('trial-balance');
    await answer(AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: periods }));
    find<ViewStub>('vendix-trial-balance')!.onPeriodChange(6);
    await fixture.whenStable();
    expect(dispatch).toHaveBeenCalledWith(ReportsActions.setFiscalPeriod({ fiscalPeriodId: 6 }));
  });

  it('el libro mayor se descarga solo con una cuenta elegida', async () => {
    open('general-ledger');
    expect(dispatch).toHaveBeenCalledWith(AccountingActions.loadAccounts());
    await answer(AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: periods }));
    const button = find<ExportStub>('vendix-export-button')!;
    expect(button.disabled()).toBeTrue();

    find<LedgerStub>('vendix-general-ledger')!.selectedAccountId.set(11);
    await fixture.whenStable();
    expect(button.disabled()).toBeFalse();
    expect(dispatch).toHaveBeenCalledWith(
      ReportsActions.setDataFilters({ filters: { account_id: '11' } }),
    );
  });

  it('sin períodos creados lo dice, sin mostrar un reporte vacío', async () => {
    open('trial-balance');
    await answer(AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: [] }));
    expect(find<EmptyStub>('app-empty-state')!.title()).toBe('Aún no hay meses contables');
    expect(find('vendix-trial-balance')).toBeUndefined();
  });

  it('si el reporte falla, avisa en español y quita las cifras anteriores', async () => {
    open('trial-balance');
    await answer(AccountingActions.loadFiscalPeriodsSuccess({ fiscal_periods: periods }));
    dispatch.calls.reset();
    await answer(AccountingActions.loadTrialBalanceFailure({ error: 'Validation failed' }));
    expect(fixture.nativeElement.textContent).toContain('No pudimos cargar el reporte');
    expect(dispatch).toHaveBeenCalledWith(AccountingActions.clearReports());
  });
});
