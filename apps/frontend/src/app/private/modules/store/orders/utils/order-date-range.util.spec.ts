import { formatOrderDateRange, parseOrderDateRange } from './order-date-range.util';
import { describeOpenRange } from '../../../../../shared/utils/date-range-presets.util';

const TODAY = '2026-12-23';

describe('order-date-range.util', () => {
  it('un atajo se recalcula con el día de la tienda', () => {
    expect(parseOrderDateRange('today', TODAY)).toEqual(
      jasmine.objectContaining({ start_date: TODAY, end_date: TODAY }),
    );
    expect(parseOrderDateRange('lastMonth', TODAY)).toEqual(
      jasmine.objectContaining({ start_date: '2026-11-01', end_date: '2026-11-30' }),
    );
  });

  it('«24H» va de ayer a esta hora hasta ahora y se guarda por su nombre', () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2027-01-02T07:00:00Z'));
    const range = parseOrderDateRange('last24h', '2027-01-02', 'America/Bogota')!;
    jasmine.clock().uninstall();
    expect(range).toEqual({
      start_date: '2027-01-01T02:00',
      end_date: '2027-01-02T02:00',
      preset: 'last24h',
    });
    const { start_date: start, end_date: end } = range;
    expect(formatOrderDateRange({ start, end, preset: 'last24h' }, '2027-01-02')).toBe('last24h');
    expect(formatOrderDateRange({ start, end, preset: 'custom' }, '2027-01-02')).toBe(
      '2027-01-01T02:00~2027-01-02T02:00',
    );
  });

  it('un rango con hora va y vuelve igual', () => {
    const text = formatOrderDateRange(
      { start: '2026-12-01T08:00', end: '2026-12-05T17:30', preset: 'custom' },
      TODAY,
    );
    expect(text).toBe('2026-12-01T08:00~2026-12-05T17:30');
    expect(parseOrderDateRange(text, TODAY)).toEqual({
      start_date: '2026-12-01T08:00',
      end_date: '2026-12-05T17:30',
      preset: 'custom',
    });
  });

  it('guarda el nombre del atajo sólo si las fechas son las suyas', () => {
    expect(formatOrderDateRange({ start: TODAY, end: TODAY, preset: 'today' }, TODAY)).toBe('today');
    expect(
      formatOrderDateRange({ start: '2026-12-20', end: TODAY, preset: 'today' }, TODAY),
    ).toBe(`2026-12-20~${TODAY}`);
  });

  it('un solo extremo va y vuelve igual', () => {
    for (const [start, end, text] of [
      ['2026-12-01T08:00', '', '2026-12-01T08:00~'],
      ['', '2026-12-05', '~2026-12-05'],
    ]) {
      expect(formatOrderDateRange({ start, end: end || null, preset: 'custom' }, TODAY)).toBe(text);
      expect(parseOrderDateRange(text, TODAY)).toEqual({
        start_date: start,
        end_date: end,
        preset: 'custom',
      });
    }
  });

  it('ignora lo vacío y lo que no entiende', () => {
    for (const value of [null, '', 'cualquiera', '~', '2026-13~x', '2026-12-01~2026-12-05T99:00', 'a~b~c']) {
      expect(parseOrderDateRange(value, TODAY)).withContext(String(value)).toBeNull();
    }
    expect(formatOrderDateRange({ start: null, end: '', preset: '' }, TODAY)).toBeUndefined();
  });
});

describe('describeOpenRange', () => {
  it('describe un rango guardado con un solo extremo', () => {
    expect(describeOpenRange('2026-12-01', '')).toMatch(/^Desde /);
    expect(describeOpenRange(null, '2026-12-01T10:30')).toMatch(/^Hasta .*10:30$/);
    expect(describeOpenRange('', '')).toBe('');
  });
});
