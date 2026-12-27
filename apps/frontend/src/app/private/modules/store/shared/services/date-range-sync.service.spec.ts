import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';

import { reportPeriodNote, reportRange } from '../../reports/utils/report-period.util';
import { DateRangeSyncService } from './date-range-sync.service';

const NO_PARAMS = convertToParamMap({});

describe('DateRangeSyncService (QUI-1353)', () => {
  let service: DateRangeSyncService;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    service = TestBed.inject(DateRangeSyncService);
  });

  it('sin rango elegido cada vista usa su valor por defecto', () => {
    expect(service.dateRange().preset).toBe('thisMonth');
    expect(service.initialRange(NO_PARAMS)).toBeNull();
  });

  it('el rango elegido en una vista abre la siguiente, con su hora', () => {
    const chosen = {
      start_date: '2026-12-01T08:00',
      end_date: '2026-12-09T18:00',
      preset: 'custom' as const,
    };
    service.setDateRange(chosen);
    expect(service.initialRange(NO_PARAMS)).toEqual(chosen);
  });
});

describe('reportRange', () => {
  const range = {
    start_date: '2026-12-01T08:00',
    end_date: '2026-12-09T18:00',
    preset: 'custom' as const,
  };

  it('conserva la hora salvo en los reportes que cuentan por día', () => {
    expect(reportRange({ requiresDateRange: true }, range)).toEqual(range);
    expect(reportRange({ requiresDateRange: true, periodMode: 'day' }, range)).toEqual({
      start_date: '2026-12-01',
      end_date: '2026-12-09',
      preset: 'custom',
    });
    expect(reportRange({ requiresDateRange: false }, range)).toBeUndefined();
  });

  it('avisa cuando la hora no aplica', () => {
    expect(reportPeriodNote({ requiresDateRange: true })).toBe('');
    expect(reportPeriodNote({ requiresDateRange: true, periodMode: 'day' })).toContain('días completos');
  });
});
