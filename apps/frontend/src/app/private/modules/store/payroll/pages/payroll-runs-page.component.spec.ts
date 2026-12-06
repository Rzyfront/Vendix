import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { BehaviorSubject, NEVER } from 'rxjs';
import { PayrollRunsPageComponent } from './payroll-runs-page.component';
import * as selectors from '../state/selectors/payroll.selectors';
import { loadPayrollRun } from '../state/actions/payroll.actions';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

describe('PayrollRunsPageComponent deep link (?run=)', () => {
  const setup = (run: string | null) => {
    const params = new BehaviorSubject(convertToParamMap(run ? { run } : {}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({
          selectors: [
            { selector: selectors.selectPayrollRuns, value: [] },
            { selector: selectors.selectPayrollRunsLoading, value: false },
            { selector: selectors.selectCurrentPayrollRun, value: null },
          ],
        }),
        provideMockActions(() => NEVER),
        { provide: ActivatedRoute, useValue: { queryParamMap: params } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `${v}` } },
      ],
    });
    const store = TestBed.inject(MockStore);
    spyOn(store, 'dispatch');
    const component = TestBed.runInInjectionContext(() => new PayrollRunsPageComponent());
    return { store, component };
  };

  it('opens the detail of the run named in the query string', () => {
    const { store, component } = setup('42');
    expect(store.dispatch).toHaveBeenCalledWith(loadPayrollRun({ id: 42 }));
    expect(component.isPayrollRunDetailModalOpen).toBeTrue();
  });

  it('without the param (or with a bad one) no detail opens', () => {
    const { store, component } = setup('abc');
    expect(store.dispatch).not.toHaveBeenCalledWith(jasmine.objectContaining({ type: loadPayrollRun.type }));
    expect(component.isPayrollRunDetailModalOpen).toBeFalse();
  });
});
