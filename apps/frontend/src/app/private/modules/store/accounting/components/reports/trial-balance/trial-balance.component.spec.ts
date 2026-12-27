import { Component, input, output, Pipe, PipeTransform } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { BehaviorSubject } from 'rxjs';

import { TrialBalanceComponent } from './trial-balance.component';
import {
  FiscalPeriod,
  TrialBalanceReport,
} from '../../../interfaces/accounting.interface';
import {
  selectFiscalPeriods,
  selectReportLoading,
  selectTrialBalance,
} from '../../../state/selectors/accounting.selectors';
import { loadTrialBalance } from '../../../state/actions/accounting.actions';

@Component({ selector: 'app-card', standalone: true, template: '<ng-content />' })
class CardStub {
  readonly responsive = input(false);
  readonly padding = input(true);
  readonly customClasses = input('');
}

@Component({ selector: 'app-button', standalone: true, template: '<ng-content />' })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly clicked = output<Event>();
}

@Component({ selector: 'app-icon', standalone: true, template: '' })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

// Mirrors the real SelectorComponent output: `valueChange` (NOT `selectionChange`).
@Component({
  selector: 'app-selector',
  standalone: true,
  template: '',
})
class SelectorStub {
  readonly options = input<unknown[]>([]);
  readonly placeholder = input('');
  readonly value = input<string | number | null>(null);
  readonly valueChange = output<string | number | null>();
}

@Component({
  selector: 'vendix-unposted-documents-notice',
  standalone: true,
  template: '',
})
class NoticeStub {
  readonly notice = input<unknown>(null);
  readonly fiscalPeriodId = input<number | null | undefined>(null);
}

@Pipe({ name: 'currency', standalone: true })
class CurrencyStubPipe implements PipeTransform {
  transform(value: number | null | undefined): string {
    return value === null || value === undefined ? '' : `$${value}`;
  }
}

describe('TrialBalanceComponent (RQ6.1)', () => {
  let fixture: ComponentFixture<TrialBalanceComponent>;
  let dispatch: jasmine.Spy;
  let report$: BehaviorSubject<TrialBalanceReport | null>;

  const periods: FiscalPeriod[] = [
    {
      id: 7,
      organization_id: 1,
      name: 'Febrero 2027',
      start_date: '2027-02-01',
      end_date: '2027-02-28',
      status: 'open',
      created_at: '',
      updated_at: '',
    },
  ];

  const report: TrialBalanceReport = {
    fiscal_period: null,
    basis: null,
    unposted_documents: null,
    accounts: [
      {
        account_id: 11,
        account_code: '110505',
        account_name: 'Caja general',
        account_type: 'asset',
        nature: 'debit',
        section: 'asset',
        total_debit: 100,
        total_credit: 0,
        balance: 100,
        signed_balance: 100,
      },
      {
        account_id: 41,
        account_code: '413505',
        account_name: 'Venta de mercancía',
        account_type: 'revenue',
        nature: 'credit',
        section: 'revenue',
        total_debit: 0,
        total_credit: 100,
        balance: -100,
        signed_balance: 100,
      },
    ],
    totals: {
      total_debit: 100,
      total_credit: 100,
      difference: 0,
      is_balanced: true,
    },
  };

  beforeEach(() => {
    report$ = new BehaviorSubject<TrialBalanceReport | null>(null);
    dispatch = jasmine.createSpy('dispatch');
    const store = {
      dispatch,
      select: (selector: unknown) => {
        if (selector === selectTrialBalance) return report$;
        if (selector === selectReportLoading) return new BehaviorSubject(false);
        if (selector === selectFiscalPeriods) return new BehaviorSubject(periods);
        throw new Error('unexpected selector');
      },
    };

    TestBed.configureTestingModule({
      imports: [TrialBalanceComponent],
      providers: [{ provide: Store, useValue: store }],
    });
    TestBed.overrideComponent(TrialBalanceComponent, {
      set: {
        imports: [
          CardStub,
          ButtonStub,
          IconStub,
          SelectorStub,
          NoticeStub,
          CurrencyStubPipe,
        ],
      },
    });
    fixture = TestBed.createComponent(TrialBalanceComponent);
    fixture.detectChanges();
  });

  it('dispatches loadTrialBalance with the chosen fiscal_period_id as soon as a period is selected', () => {
    const selector = fixture.debugElement.query(
      (de) => de.name === 'app-selector',
    );
    (selector.componentInstance as SelectorStub).valueChange.emit(7);

    expect(dispatch).toHaveBeenCalledWith(
      loadTrialBalance({ query: { fiscal_period_id: 7 } }),
    );
  });

  it('renders non-blank totals from the backend shape and no error', async () => {
    report$.next(report);
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Caja general');
    expect(text).toContain('TOTALES');
    expect(text).toContain('$100');
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('No hay datos');
  });
});
