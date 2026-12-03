import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AnalyticsRefreshService } from '../../../shared/services/analytics-refresh.service';
import { AnalyticsService, ProfitLossSummary } from '../../services/analytics.service';
import { ProfitLossComponent } from './profit-loss.component';

/**
 * QUI-1018: Analíticas → Estado de resultados swallowed the 400 of an inverted
 * range and kept the previous period's figures under the new range. Now the
 * toast says why and figures from another range are dropped.
 */
describe('ProfitLossComponent — load errors (QUI-1018)', () => {
  const INVERTED_MESSAGE = 'La fecha de inicio no puede ser posterior a la fecha de fin.';
  const SUMMARY = {
    revenue: { operating_revenue: 1000 },
    costs: { cost_of_goods_sold: 400, gross_profit: 600 },
    refunds: { total_refunds: 0 },
    bottom_line: { net_profit: 500 },
  } as unknown as ProfitLossSummary;

  let getSummary: jasmine.Spy<(query: unknown) => Observable<unknown>>;
  let toastError: jasmine.Spy;

  const invertedRange400 = (): Observable<never> =>
    throwError(
      () =>
        new HttpErrorResponse({
          status: 400,
          error: {
            error_code: 'SYS_VALIDATION_001',
            message: 'Validation failed',
            details: { validationErrors: [INVERTED_MESSAGE] },
          },
        }),
    );

  beforeEach(() => {
    getSummary = jasmine.createSpy('getProfitLossSummary').and.returnValue(of({ data: SUMMARY }));
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [ProfitLossComponent],
      providers: [
        { provide: AnalyticsService, useValue: { getProfitLossSummary: getSummary } },
        { provide: ToastService, useValue: { error: toastError } },
        { provide: AnalyticsRefreshService, useValue: { refreshSignal: signal(0) } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: String, formatChartAxis: String },
        },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({}) } } },
      ],
    });
    // Only the load logic is under test: no charts, cards or dropdown.
    TestBed.overrideComponent(ProfitLossComponent, { set: { template: '', imports: [] } });
  });

  function loadedComponent(): ProfitLossComponent {
    const cmp = TestBed.createComponent(ProfitLossComponent).componentInstance;
    cmp.loadData();
    expect(cmp.data()).toBe(SUMMARY);
    return cmp;
  }

  it('shows the reason of a rejected range and drops figures of the previous range', () => {
    const cmp = loadedComponent();
    getSummary.and.returnValue(invertedRange400());

    cmp.onFilterChange({
      date_range_start: '2026-11-30',
      date_range_end: '2026-11-01',
      date_range_preset: 'custom',
    });

    expect(toastError).toHaveBeenCalledOnceWith(INVERTED_MESSAGE);
    expect(cmp.data()).toBeNull();
    expect(cmp.revenueCostsChartOptions()).toEqual({});
    expect(cmp.profitSummaryChartOptions()).toEqual({});
    expect(cmp.loading()).toBeFalse();
  });

  it('keeps the figures when a refresh of the same range fails', () => {
    const cmp = loadedComponent();
    getSummary.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'Internal server error' } })),
    );

    cmp.refresh();

    expect(toastError).toHaveBeenCalledOnceWith('Error al cargar el estado de resultados');
    expect(cmp.data()).toBe(SUMMARY);
  });
});
