import {
  PERIOD_PRESET_OPTIONS,
  getPeriodComparisonLabel,
  getPeriodPresetLabel,
  validateCustomRange,
} from './dashboard-period.util';

describe('dashboard-period.util', () => {
  it('offers the store dashboard presets, starting with "Hoy" and ending with "Personalizado"', () => {
    expect(PERIOD_PRESET_OPTIONS.map((o) => o.value)).toEqual([
      'today',
      'yesterday',
      'thisWeek',
      'lastWeek',
      'thisMonth',
      'lastMonth',
      'thisYear',
      'lastYear',
      'custom',
    ]);
    expect(getPeriodPresetLabel('today')).toBe('Hoy');
    expect(getPeriodPresetLabel('custom')).toBe('Personalizado');
    expect(getPeriodPresetLabel('nope')).toBe('');
  });

  it('names the previous comparable period per preset ("Hoy" vs "ayer")', () => {
    expect(getPeriodComparisonLabel('today')).toBe('ayer');
    expect(getPeriodComparisonLabel('yesterday')).toBe('día ant.');
    expect(getPeriodComparisonLabel('thisWeek')).toBe('semana ant.');
    expect(getPeriodComparisonLabel('lastWeek')).toBe('semana ant.');
    expect(getPeriodComparisonLabel('thisMonth')).toBe('mes ant.');
    expect(getPeriodComparisonLabel('lastMonth')).toBe('mes ant.');
    expect(getPeriodComparisonLabel('thisYear')).toBe('año ant.');
    expect(getPeriodComparisonLabel('lastYear')).toBe('año ant.');
    expect(getPeriodComparisonLabel('custom')).toBe('período ant.');
  });

  it('rejects a custom range without both dates', () => {
    expect(validateCustomRange('', '2026-12-03')).toEqual({
      valid: false,
      error: 'Elige la fecha de inicio y la fecha de fin.',
    });
    expect(validateCustomRange('2026-12-01', null).valid).toBeFalse();
    expect(validateCustomRange(undefined, undefined).valid).toBeFalse();
  });

  it('rejects a custom range whose start is after its end', () => {
    expect(validateCustomRange('2026-12-05', '2026-12-01')).toEqual({
      valid: false,
      error: 'La fecha de inicio no puede ser posterior a la fecha de fin.',
    });
  });

  it('accepts a valid custom range, including a single day', () => {
    expect(validateCustomRange('2026-12-01', '2026-12-03')).toEqual({
      valid: true,
      date_from: '2026-12-01',
      date_to: '2026-12-03',
    });
    expect(validateCustomRange('2026-12-03', '2026-12-03').valid).toBeTrue();
  });
});
