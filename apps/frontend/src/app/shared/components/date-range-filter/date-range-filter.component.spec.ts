import { TestBed } from '@angular/core/testing';
import { DateRangeFilterComponent, DateRangeFilter } from './date-range-filter.component';

/**
 * «Esta semana / Este mes / Este año»: en reportes terminan hoy (no hay datos
 * futuros); en agendas (`presetRange="fullPeriod"`) cubren el periodo completo
 * para no perder citas y pedidos programados después de hoy.
 */
describe('DateRangeFilterComponent — presetRange', () => {
  // Miércoles 18 de noviembre de 2026 (la semana arranca el domingo 15).
  const NOW = new Date(2026, 10, 18, 10, 30);

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(NOW);
    TestBed.configureTestingModule({ imports: [DateRangeFilterComponent] });
  });

  afterEach(() => jasmine.clock().uninstall());

  function emitted(preset: string, presetRange?: 'toDate' | 'fullPeriod'): DateRangeFilter {
    const fixture = TestBed.createComponent(DateRangeFilterComponent);
    if (presetRange) fixture.componentRef.setInput('presetRange', presetRange);
    let value: DateRangeFilter | undefined;
    fixture.componentInstance.valueChange.subscribe((v) => (value = v));
    fixture.componentInstance.onPresetChange(preset);
    return value!;
  }

  it('por defecto (reportes) los presets del periodo actual terminan hoy', () => {
    expect(emitted('thisWeek')).toEqual({ start_date: '2026-11-15', end_date: '2026-11-18', preset: 'thisWeek' });
    expect(emitted('thisMonth')).toEqual({ start_date: '2026-11-01', end_date: '2026-11-18', preset: 'thisMonth' });
    expect(emitted('thisYear')).toEqual({ start_date: '2026-01-01', end_date: '2026-11-18', preset: 'thisYear' });
  });

  it('con fullPeriod (agenda) cubren hasta el cierre de la semana, el mes y el año', () => {
    expect(emitted('thisWeek', 'fullPeriod')).toEqual({ start_date: '2026-11-15', end_date: '2026-11-21', preset: 'thisWeek' });
    expect(emitted('thisMonth', 'fullPeriod')).toEqual({ start_date: '2026-11-01', end_date: '2026-11-30', preset: 'thisMonth' });
    expect(emitted('thisYear', 'fullPeriod')).toEqual({ start_date: '2026-01-01', end_date: '2026-12-31', preset: 'thisYear' });
  });

  it('fullPeriod no cambia los presets cerrados ni los de un día', () => {
    expect(emitted('today', 'fullPeriod')).toEqual(emitted('today'));
    expect(emitted('lastWeek', 'fullPeriod')).toEqual(emitted('lastWeek'));
    expect(emitted('lastMonth', 'fullPeriod')).toEqual(emitted('lastMonth'));
    expect(emitted('lastYear', 'fullPeriod')).toEqual(emitted('lastYear'));
  });
});

/**
 * QUI-1018: un rango personalizado con el inicio después del fin no se emite
 * (los reportes responderían 400 y la pantalla quedaría con cifras de otro
 * período); en su lugar se muestra el motivo en línea. Los rangos válidos, el
 * mismo día y los presets se emiten igual que siempre.
 */
describe('DateRangeFilterComponent — rango invertido (QUI-1018)', () => {
  const INVERTED_MESSAGE = 'La fecha de inicio no puede ser posterior a la fecha de fin.';
  const NOVEMBER: DateRangeFilter = { start_date: '2026-11-01', end_date: '2026-11-30', preset: 'custom' };

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [DateRangeFilterComponent] });
  });

  function setup(value: DateRangeFilter = NOVEMBER) {
    const fixture = TestBed.createComponent(DateRangeFilterComponent);
    fixture.componentRef.setInput('value', value);
    const emitted: DateRangeFilter[] = [];
    fixture.componentInstance.valueChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    const message = (): string | null => {
      fixture.detectChanges();
      const el: HTMLElement | null = fixture.nativeElement.querySelector('[data-testid="date-range-inverted"]');
      return el?.textContent?.trim() ?? null;
    };
    return { fixture, cmp: fixture.componentInstance, emitted, message };
  }

  it('no emite un rango invertido y muestra el mensaje en línea', () => {
    const { cmp, emitted, message } = setup();
    cmp.onStartDateChange('2026-12-15');
    expect(emitted).toEqual([]);
    expect(message()).toBe(INVERTED_MESSAGE);

    cmp.onEndDateChange('2026-10-01');
    expect(emitted).toEqual([]);
    expect(message()).toBe(INVERTED_MESSAGE);
  });

  it('emite el rango en cuanto vuelve a ser válido y quita el mensaje', () => {
    const { cmp, emitted, message } = setup();
    cmp.onStartDateChange('2026-12-15');
    cmp.onEndDateChange('2026-12-31');
    expect(emitted).toEqual([{ start_date: '2026-12-15', end_date: '2026-12-31', preset: 'custom' }]);
    expect(message()).toBeNull();
  });

  it('un rango válido y el mismo día se emiten igual que antes, sin mensaje', () => {
    const { cmp, emitted, message } = setup();
    cmp.onStartDateChange('2026-11-10');
    cmp.onEndDateChange('2026-11-10');
    expect(emitted).toEqual([
      { start_date: '2026-11-10', end_date: '2026-11-30', preset: 'custom' },
      { start_date: '2026-11-10', end_date: '2026-11-10', preset: 'custom' },
    ]);
    expect(message()).toBeNull();
  });

  it('conserva la fecha elegida aunque el padre reenvíe el mismo rango en un objeto nuevo', () => {
    // options-dropdown reconstruye `value` en cada render: sin la guarda, el
    // rango válido anterior pisaba la fecha recién elegida y ocultaba el aviso.
    const { fixture, cmp, message } = setup();
    cmp.onStartDateChange('2026-12-15');
    fixture.componentRef.setInput('value', { ...NOVEMBER });
    fixture.detectChanges();
    expect(cmp.customStartDate()).toBe('2026-12-15');
    expect(message()).toBe(INVERTED_MESSAGE);
  });

  it('un cambio real del padre sí reemplaza el rango invertido pendiente', () => {
    const { fixture, cmp, message } = setup();
    cmp.onStartDateChange('2026-12-15');
    fixture.componentRef.setInput('value', { start_date: '2026-10-01', end_date: '2026-10-31', preset: 'lastMonth' });
    fixture.detectChanges();
    expect(cmp.customStartDate()).toBe('2026-10-01');
    expect(cmp.selectedPreset()).toBe('lastMonth');
    expect(message()).toBeNull();
  });
});
