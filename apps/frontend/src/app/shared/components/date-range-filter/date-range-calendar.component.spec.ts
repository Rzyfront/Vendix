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

  describe('atajo «24H» (QUI-1555)', () => {
    const tz = 'America/Bogota';
    const inputs = { timezone: tz, withTime: true, last24h: true, optional: true };
    const none: DateRangeFilter = { start_date: '', end_date: '' };
    const labels = () =>
      Array.from(host().querySelectorAll<HTMLButtonElement>('.range-shortcut')).map((b) =>
        b.textContent!.trim(),
      );
    const pick = (label: string) =>
      click(
        Array.from(host().querySelectorAll<HTMLButtonElement>('.range-shortcut')).find(
          (b) => b.textContent!.trim() === label,
        )!,
      );

    it('sólo sale donde se pide, junto a «Hoy»', async () => {
      await setup(none, { ...inputs, last24h: false });
      expect(labels()).not.toContain('24H');
      fixture.componentRef.setInput('last24h', true);
      await fixture.whenStable();
      expect(labels().slice(0, 3)).toEqual(['Hoy', '24H', 'Ayer']);
    });

    it('aplica de ayer a esta hora hasta ahora, con su nombre', async () => {
      await setup(none, inputs);
      await pick('24H');
      expect(host().querySelector('.range-shortcut--active')!.textContent!.trim()).toBe('24H');
      expect(q('date-range-summary')!.textContent).toContain('Últimas 24 horas');
      await click(q('date-range-apply'));
      const [range] = emitted;
      expect(range.preset).toBe('last24h');
      const hours = (Date.parse(range.end_date) - Date.parse(range.start_date)) / 3_600_000;
      expect(hours).toBe(24);
      fixture.componentRef.setInput('value', range);
      await fixture.whenStable();
      expect(q('date-range-trigger')!.textContent).toContain('24H');
    });

    it('sus horas no pasan a otro atajo ni a un día elegido a mano', async () => {
      await setup(none, inputs);
      await pick('24H');
      await pick('Hoy');
      await click(q('date-range-apply'));
      expect(emitted[0].preset).toBe('today');
      expect(emitted[0].start_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      await click(q('date-range-trigger'));
      await pick('24H');
      fixture.componentInstance.selectDay('2026-12-03');
      fixture.componentInstance.selectDay('2026-12-04');
      await click(q('date-range-apply'));
      expect(emitted[1]).toEqual({
        start_date: '2026-12-03',
        end_date: '2026-12-04',
        preset: 'custom',
      });
    });

    it('cambiar la hora a mano lo vuelve un rango fijo', async () => {
      await setup(none, inputs);
      await pick('24H');
      await setTime('date-range-start-time', '00:01');
      await click(q('date-range-apply'));
      expect(emitted[0].preset).toBe('custom');
      expect(emitted[0].start_date).toMatch(/T00:01$/);
    });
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

  describe('rango abierto (T30)', () => {
    const empty: DateRangeFilter = { start_date: '', end_date: '' };
    const both = { start_date: '2026-12-03', end_date: '2026-12-14' };
    const open = { optional: true, withTime: true };

    it('sólo «Desde»: aplica sin fin, con su hora, y el botón lo dice', async () => {
      await setup({ start_date: '2026-12-03', end_date: '' }, open);
      expect(q('date-range-trigger')!.textContent).toContain('Desde 3 dic 2026');
      expect(q('date-range-summary')!.textContent).toContain('sin fecha final');
      expect(q<HTMLInputElement>('date-range-end-time')!.disabled).toBeTrue();
      await setTime('date-range-start-time', '08:00');
      await click(day('2026-12-05'));
      await click(q('date-range-clear-end'));
      await click(q('date-range-apply'));
      expect(emitted).toEqual([
        { start_date: '2026-12-03T08:00', end_date: '', preset: 'custom' },
      ]);
    });

    it('un solo toque en un día vacío es «Desde»; un segundo cierra el rango', async () => {
      await setup(empty, open);
      fixture.componentInstance.selectDay('2026-12-03');
      await fixture.whenStable();
      expect(q('date-range-summary')!.textContent).toContain('Desde el 3 dic 2026');
      expect(q('date-range-summary')!.textContent).toContain('Para un solo día, tócalo otra vez.');
      fixture.componentInstance.selectDay('2026-12-14');
      await click(q('date-range-apply'));
      expect(emitted).toEqual([{ ...both, preset: 'custom' }]);
    });

    it('sólo «Hasta»: se elige primero, con su hora, y no exige inicio', async () => {
      await setup(empty, open);
      await click(q('date-range-pick-end'));
      fixture.componentInstance.selectDay('2026-12-14');
      await fixture.whenStable();
      expect(q('date-range-summary')!.textContent).toContain('sin fecha inicial');
      await setTime('date-range-end-time', '18:30');
      await click(q('date-range-apply'));
      expect(emitted).toEqual([
        { start_date: '', end_date: '2026-12-14T18:30', preset: 'custom' },
      ]);
    });

    it('quitar «Desde» de un rango completo deja sólo «Hasta»', async () => {
      await setup(both, open);
      await click(q('date-range-clear-start'));
      await click(q('date-range-apply'));
      expect(emitted).toEqual([{ start_date: '', end_date: '2026-12-14', preset: 'custom' }]);
    });

    it('cambiar un extremo elegido a propósito conserva el otro', async () => {
      await setup(both, open);
      await click(q('date-range-pick-start'));
      await click(day('2026-12-01'));
      await click(q('date-range-pick-end'));
      await click(day('2026-12-20'));
      await click(q('date-range-apply'));
      expect(emitted).toEqual([
        { start_date: '2026-12-01', end_date: '2026-12-20', preset: 'custom' },
      ]);
    });

    it('donde se exigen los dos extremos, un solo día vale por ese día', async () => {
      await setup({ start_date: '2026-12-01', end_date: '2026-12-05' }, {
        ...open,
        requireBothEnds: true,
      });
      expect(q('date-range-pick-start')).toBeNull();
      await click(day('2026-12-03'));
      await click(q('date-range-apply'));
      expect(emitted).toEqual([
        { start_date: '2026-12-03', end_date: '2026-12-03', preset: 'custom' },
      ]);
    });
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
