import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { AnalyticsService, ProfitLossSummary } from '../analytics/services/analytics.service';
import { HOME_PANEL_ID } from './home-panels/home-panel-memory.service';
import { DashboardComponent } from './dashboard.component';
import { StoreDashboardService } from './services/store-dashboard.service';

/**
 * QUI-1018: an inverted custom range on the store dashboard. The three range
 * queries would answer 400, so the dashboard does not send them: the figures
 * and the trend label stay on the last valid range and a toast says why. A
 * rejected query never labels figures from another period, an English
 * validation text never reaches the toast, and an inverted range is never
 * fixed (persisted) nor restored.
 */
describe('DashboardComponent — inverted range (QUI-1018)', () => {
  const STORE_ID = '7';
  const STORAGE_KEY = `vendix_dashboard_preset_${STORE_ID}`;
  const INVERTED_MESSAGE = 'La fecha de inicio no puede ser posterior a la fecha de fin.';
  const SUMMARY = { cash: { income: 1000 } } as unknown as ProfitLossSummary;

  let getSummary: jasmine.Spy<(query: unknown) => Observable<unknown>>;
  let toastError: jasmine.Spy;
  let fixture: ComponentFixture<DashboardComponent>;

  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY);
    getSummary = jasmine.createSpy('getProfitLossSummary').and.returnValue(of({ data: SUMMARY }));
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        provideRouter([]),
        { provide: AuthFacade, useValue: { userStore$: of({ id: STORE_ID }), userStore: () => ({ id: STORE_ID }), userId: () => 1 } },
        { provide: HOME_PANEL_ID, useValue: 'summary' },
        {
          provide: AnalyticsService,
          useValue: {
            getProfitLossSummary: getSummary,
            getSalesTrends: () => of({ data: [] }),
            getSalesByChannel: () => of({ data: [] }),
            getInventorySummary: () => of({ data: { low_stock_count: 0, out_of_stock_count: 0 } }),
          },
        },
        { provide: StoreDashboardService, useValue: { getDashboardStats: () => of({}) } },
        { provide: ToastService, useValue: { error: toastError } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, formatCompact: String, formatChartAxis: String },
        },
      ],
    });
    // Only the range/load logic is under test: no cards, charts or dropdown.
    TestBed.overrideComponent(DashboardComponent, { set: { template: '', imports: [] } });
  });

  afterEach(() => localStorage.removeItem(STORAGE_KEY));

  /** Creates the dashboard and runs its bootstrap (store known → first load). */
  function boot(): DashboardComponent {
    fixture = TestBed.createComponent(DashboardComponent);
    fixture.detectChanges();
    expect(getSummary).toHaveBeenCalledTimes(1);
    return fixture.componentInstance;
  }

  function pickRange(cmp: DashboardComponent, start: string, end: string, fixed = false): void {
    cmp.onDateFilterChange({
      preset: 'custom',
      start_date: start,
      end_date: end,
      fix_period: fixed ? 'true' : null,
    });
    fixture.detectChanges();
  }

  it('does not query an inverted range: figures and label stay on the last valid range', () => {
    const cmp = boot();
    pickRange(cmp, '2026-11-01', '2026-11-30');
    expect(getSummary).toHaveBeenCalledTimes(2);
    const validLabel = cmp.dateRangeLabel();

    pickRange(cmp, '2026-11-30', '2026-11-01');

    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(toastError).toHaveBeenCalledOnceWith(INVERTED_MESSAGE);
    expect(cmp.profitLoss()).toBe(SUMMARY);
    expect(cmp.dateRangeLabel()).toBe(validLabel);
  });

  it('a rejected query shows a presentable reason and puts the label back', () => {
    const cmp = boot();
    const validLabel = cmp.dateRangeLabel();
    getSummary.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            error: {
              error_code: 'SYS_VALIDATION_001',
              details: { validationErrors: ['date_preset must be one of the following values'] },
            },
          }),
      ),
    );

    pickRange(cmp, '2026-10-01', '2026-10-31');

    // English class-validator text is not shown; the generic copy is.
    expect(toastError).toHaveBeenCalledOnceWith('Error al cargar el resumen');
    expect(cmp.profitLoss()).toBe(SUMMARY);
    expect(cmp.dateRangeLabel()).toBe(validLabel);
  });

  it('never fixes an inverted range: the last valid fixed range is kept', () => {
    const cmp = boot();
    pickRange(cmp, '2026-11-01', '2026-11-30', true);
    const valid = localStorage.getItem(STORAGE_KEY);
    expect(JSON.parse(valid!)).toEqual({ preset: 'custom', start_date: '2026-11-01', end_date: '2026-11-30' });

    pickRange(cmp, '2026-11-30', '2026-11-01', true);

    expect(localStorage.getItem(STORAGE_KEY)).toBe(valid);
  });

  it('ignores an inverted range fixed before the guard: opens on the default period', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ preset: 'custom', start_date: '2026-11-30', end_date: '2026-11-01' }),
    );

    const cmp = boot();

    expect(cmp.selectedPreset()).toBe('today');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('keeps the chosen period when coming back, without pinning it', () => {
    const cmp = boot();
    pickRange(cmp, '2026-11-01', '2026-11-30');
    fixture.destroy();
    getSummary.calls.reset();

    expect(boot().dateRange()).toEqual(
      jasmine.objectContaining({ preset: 'custom', start_date: '2026-11-01', end_date: '2026-11-30' }),
    );
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('an inverted range is not brought back: it opens on the default period', () => {
    pickRange(boot(), '2026-11-30', '2026-11-01');
    fixture.destroy();
    getSummary.calls.reset();
    toastError.calls.reset();

    expect(boot().selectedPreset()).toBe('today');
    expect(toastError).not.toHaveBeenCalled();
  });
});
