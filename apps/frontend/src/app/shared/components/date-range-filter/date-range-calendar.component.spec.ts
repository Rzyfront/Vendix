import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DateRangeFilter } from '../../interfaces/date-range-filter.interface';
import { describeRange } from '../../utils/date-range-presets.util';
import { isInvertedDateRange } from '../../utils/date.util';
import { DateRangeCalendarComponent } from './date-range-calendar.component';

/** QUI-1353 / QUI-1354: calendario de rango con hora, atajos y teclado. */
describe('DateRangeCalendarComponent', () => {
  let fixture: ComponentFixture<DateRangeCalendarComponent>;
  let emitted: DateRangeFilter[];
  const host = () => fixture.nativeElement as HTMLElement;
  const q = <T extends HTMLElement>(id: string) =>
    host().querySelector<T>(`[data-testid="${id}"]`);
  const day = (key: string) => host().querySelector<HTMLButtonElement>(`[data-day="${key}"]`);

  async function setup(value: DateRangeFilter, inputs: Record<string, unknown> = {}) {
    await TestBed.configureTestingModule({
      imports: [DateRangeCalendarComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(DateRangeCalendarComponent);
    fixture.componentRef.setInput('value', value);
    for (const [key, input] of Object.entries(inputs)) fixture.componentRef.setInput(key, input);
    emitted = [];
    fixture.componentInstance.rangeChange.subscribe((range) => emitted.push(range));
    document.body.appendChild(host());
    await fixture.whenStable();
    q('date-range-trigger')!.click();
    await fixture.whenStable();
  }

  async function click(element: HTMLElement | null) {
    element!.click();
    await fixture.whenStable();
  }

  async function setTime(id: string, time: string) {
    const input = q<HTMLInputElement>(id)!;
    input.value = time;
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
  }

  afterEach(() => fixture.destroy());

  it('elige inicio y fin, pinta el rango y sólo aplica con «Aplicar»', async () => {
    await setup({ start_date: '2026-12-01', end_date: '2026-12-01' });
    await click(day('2026-12-03'));
    await click(day('2026-12-14'));
    expect(host().querySelectorAll('td.in-range').length).toBe(12);
    expect(q('date-range-summary')!.textContent).toContain('12 días');
    expect(emitted).toEqual([]);
    await click(q('date-range-apply'));
    expect(emitted).toEqual([
      { start_date: '2026-12-03', end_date: '2026-12-14', preset: 'custom' },
    ]);
    expect(host().querySelector('dialog')!.open).toBeFalse();
  });

  it('cerrar sin aplicar no cambia el rango', async () => {
    await setup({ start_date: '2026-12-01', end_date: '2026-12-01' });
    await click(day('2026-12-03'));
    fixture.componentInstance.close();
    await fixture.whenStable();
    expect(emitted).toEqual([]);
  });

  it('incluye la hora sólo cuando se cambia', async () => {
    await setup({ start_date: '2026-12-01', end_date: '2026-12-02' }, { withTime: true });
    await setTime('date-range-start-time', '08:00');
    await click(q('date-range-apply'));
    expect(emitted).toEqual([
      { start_date: '2026-12-01T08:00', end_date: '2026-12-02T23:59', preset: 'custom' },
    ]);
  });

  it('avisa y no deja aplicar si el inicio es posterior al fin', async () => {
    await setup({ start_date: '2026-12-01', end_date: '2026-12-01' }, { withTime: true });
    await setTime('date-range-start-time', '18:00');
    await setTime('date-range-end-time', '08:00');
    expect(q('date-range-inverted')).not.toBeNull();
    expect(q<HTMLButtonElement>('date-range-apply')!.disabled).toBeTrue();
    await click(q('date-range-apply'));
    expect(emitted).toEqual([]);
  });

  it('atajo «Últimos 7 días»: hoy incluido, en la zona de la tienda', async () => {
    const tz = 'America/Bogota';
    await setup({ start_date: '2026-12-01', end_date: '2026-12-01' }, { timezone: tz });
    const shortcut = Array.from(
      host().querySelectorAll<HTMLButtonElement>('.range-shortcut'),
    ).find((b) => b.textContent!.includes('7'));
    await click(shortcut!);
    await click(q('date-range-apply'));
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    const from = new Date(`${today}T12:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 6);
    expect(emitted[0].end_date).toBe(today);
    expect(emitted[0].start_date).toBe(from.toISOString().slice(0, 10));
  });

  it('se maneja con el teclado y cambia de mes al salirse', async () => {
    await setup({ start_date: '2026-12-30', end_date: '2026-12-30' });
    const months = host().querySelector('.range-months')!;
    for (const key of ['ArrowRight', 'ArrowDown']) {
      months.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await fixture.whenStable();
    }
    expect(day('2027-01-07')).not.toBeNull();
    expect(day('2027-01-07')!.getAttribute('tabindex')).toBe('0');
  });

  it('«Limpiar» quita el filtro sólo si el rango es opcional', async () => {
    await setup({ start_date: '2026-12-01', end_date: '2026-12-01' }, { optional: true });
    fixture.componentInstance.clear();
    await fixture.whenStable();
    await click(q('date-range-apply'));
    expect(emitted).toEqual([{ start_date: '', end_date: '' }]);
  });
});

describe('rango con hora (utilidades)', () => {
  it('compara fecha y hora; sin hora cuenta el día completo', () => {
    expect(isInvertedDateRange('2026-12-01', '2026-12-01')).toBeFalse();
    expect(isInvertedDateRange('2026-12-01T18:00', '2026-12-01')).toBeFalse();
    expect(isInvertedDateRange('2026-12-01T18:00', '2026-12-01T08:00')).toBeTrue();
    expect(isInvertedDateRange('2026-12-02', '2026-12-01T23:00')).toBeTrue();
  });
  it('describe el rango en una línea', () => {
    expect(describeRange('2026-12-01', '2026-12-12')).toBe('1 dic – 12 dic 2026');
    expect(describeRange('2026-12-01T08:00', '2026-12-12T18:30')).toBe('1 dic 08:00 – 12 dic 2026 18:30');
  });
});
