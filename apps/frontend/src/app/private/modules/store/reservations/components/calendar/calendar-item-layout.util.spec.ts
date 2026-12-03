import {
  CalendarLayoutBox,
  CalendarLayoutInput,
  DEFAULT_CALENDAR_LAYOUT,
  boxesOverlap,
  fullyCoveredKeys,
  layoutCalendarItems,
} from './calendar-item-layout.util';

// QUI-971 ronda 4 (regla del 3-dic): todo se ve, lo corto encima de lo largo.
// Columna de 24 h: top/height en % del día.
const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const pct = (min: number) => (min / 1440) * 100;

/** A daytime item; `headerHeight` 2 % ≈ 29 min of text band. */
const item = (
  key: string,
  start: string,
  end: string,
  extra: Partial<CalendarLayoutInput> = {},
): CalendarLayoutInput => ({
  key,
  top: pct(minutes(start)),
  height: pct(minutes(end) - minutes(start)),
  durationMinutes: minutes(end) - minutes(start),
  headerHeight: 2,
  ...extra,
});

type Placed = CalendarLayoutInput & CalendarLayoutBox;
const byKey = (placed: Placed[]) => Object.fromEntries(placed.map((p) => [p.key, p]));

/** Every overlapping pair: the shorter one is painted above the longer one. */
function expectShorterOnTop(placed: Placed[]): void {
  for (const a of placed) {
    for (const b of placed) {
      if (a === b || !boxesOverlap(a, b) || a.durationMinutes >= b.durationMinutes) continue;
      expect(a.layer).withContext(`${a.key} (más corta) encima de ${b.key}`).toBeGreaterThan(b.layer);
    }
  }
}

describe('calendar-item-layout.util (QUI-971 r4)', () => {
  describe('fullyCoveredKeys', () => {
    it('detects an item hidden behind another one (the check is not vacuous)', () => {
      const box = { left: 0, width: 100, overlapsBelow: false };
      const placed: Placed[] = [
        { ...item('abajo', '09:00', '10:00'), ...box, layer: 1 },
        { ...item('encima', '08:30', '10:30'), ...box, layer: 2 },
      ];
      expect(fullyCoveredKeys(placed)).toEqual(['abajo']);
    });

    it('detects an item hidden behind the union of several boxes', () => {
      const placed: Placed[] = [
        { ...item('abajo', '09:00', '10:00'), left: 0, width: 100, layer: 1, overlapsBelow: false },
        { ...item('izq', '09:00', '10:00'), left: 0, width: 60, layer: 2, overlapsBelow: true },
        { ...item('der', '09:00', '10:00'), left: 50, width: 50, layer: 3, overlapsBelow: true },
      ];
      expect(fullyCoveredKeys(placed)).toEqual(['abajo']);
    });
  });

  it('keeps every item at its real time and full width when nothing overlaps', () => {
    const input = [item('a', '09:00', '10:00'), item('b', '11:00', '12:00')];
    const placed = layoutCalendarItems(input);
    expect(placed.map((p) => [p.key, p.top, p.height, p.left, p.width, p.overlapsBelow])).toEqual([
      ['a', input[0].top, input[0].height, 0, 100, false],
      ['b', input[1].top, input[1].height, 0, 100, false],
    ]);
  });

  it('una larga de 2 días queda abajo y las cortas encima, desplazadas y a su hora', () => {
    // Día intermedio de una reserva de 2 días: ocupa toda la columna.
    const long = item('2-dias', '00:00', '00:00', { top: 0, height: 100, durationMinutes: 2880 });
    const shorts = [item('corte', '09:00', '10:00'), item('barba', '14:00', '14:30')];
    const placed = byKey(layoutCalendarItems([...shorts, long]));

    expect(placed['2-dias'].layer).toBe(1);
    expect(placed['2-dias'].left).toBe(0);
    for (const s of shorts) {
      expect(placed[s.key].layer).toBeGreaterThan(1);
      expect(placed[s.key].top).toBe(s.top);
      expect(placed[s.key].height).toBe(s.height);
      expect(placed[s.key].left).toBe(DEFAULT_CALENDAR_LAYOUT.indentPercent);
      expect(placed[s.key].overlapsBelow).toBeTrue();
    }
    expect(fullyCoveredKeys(Object.values(placed))).toEqual([]);
  });

  it('P1: 3 a las 9:00 (apilado), una a las 9:15 y otra a las 9:30 — ninguna se mueve ni se tapa', () => {
    // El apilado es un solo ítem con su banda de texto (3 filas ≈ 64 min).
    const stack = item('apilado-0900', '09:00', '10:00', { height: pct(64), headerHeight: pct(64) });
    const at0915 = item('0915', '09:15', '10:15');
    const at0930 = item('0930', '09:30', '10:30');
    const placed = byKey(layoutCalendarItems([stack, at0915, at0930]));

    expect(placed['0915'].top).toBe(at0915.top);
    expect(placed['0930'].top).toBe(at0930.top);
    expect(placed['0915'].top).not.toBe(placed['0930'].top);
    expect(placed['apilado-0900'].left).toBe(0);
    expect(placed['0915'].left).toBeGreaterThan(placed['apilado-0900'].left);
    expect(placed['0930'].left).toBeGreaterThan(placed['0915'].left);
    expect(placed['0930'].width).toBeGreaterThanOrEqual(DEFAULT_CALENDAR_LAYOUT.minWidthPercent - 1e-9);
    expect(fullyCoveredKeys(Object.values(placed))).toEqual([]);
  });

  it('items of the same span not grouped still spread out instead of hiding', () => {
    const placed = layoutCalendarItems([
      item('a', '09:00', '10:00'),
      item('b', '09:00', '10:00'),
      item('c', '09:00', '10:00'),
    ]);
    expect(new Set(placed.map((p) => p.left)).size).toBe(3);
    expect(fullyCoveredKeys(placed)).toEqual([]);
  });

  it('cruces parciales: la más corta encima y todas visibles', () => {
    const input = [
      item('a', '09:00', '11:00'),
      item('b', '10:00', '10:30'),
      item('c', '10:15', '12:00'),
      item('d', '11:30', '12:30'),
    ];
    const placed = layoutCalendarItems(input);
    const p = byKey(placed);

    expect(placed.map((x) => x.top)).toEqual(input.map((x) => x.top));
    expect([p['a'].layer, p['c'].layer, p['d'].layer, p['b'].layer]).toEqual([1, 2, 3, 4]);
    // b empieza antes que c: la tapa en su banda de texto → sangría ancha.
    expect(p['b'].left).toBe(p['c'].left + DEFAULT_CALENDAR_LAYOUT.headerIndentPercent);
    expectShorterOnTop(placed);
    expect(fullyCoveredKeys(placed)).toEqual([]);
  });

  it('indents wider when the item on top covers the text band of the one below', () => {
    const p = byKey(
      layoutCalendarItems([
        item('larga', '09:00', '11:00'),
        item('en-texto', '09:10', '09:40'),
        item('en-cuerpo', '10:00', '10:30'),
      ]),
    );
    expect(p['en-texto'].left).toBe(DEFAULT_CALENDAR_LAYOUT.headerIndentPercent);
    expect(p['en-cuerpo'].left).toBe(DEFAULT_CALENDAR_LAYOUT.indentPercent);
  });

  it('the result does not depend on the input order', () => {
    const input = [item('a', '09:00', '11:00'), item('b', '10:00', '10:30'), item('c', '10:15', '12:00')];
    const forward = byKey(layoutCalendarItems(input));
    const backward = byKey(layoutCalendarItems([...input].reverse()));
    for (const key of ['a', 'b', 'c']) {
      expect(backward[key].left).toBe(forward[key].left);
      expect(backward[key].layer).toBe(forward[key].layer);
    }
  });

  it('deep cascades shrink to the minimum width and still leave every item a strip', () => {
    // 10 items, each one 20 min later and 10 min shorter: all overlap.
    const input = Array.from({ length: 10 }, (_, i) => {
      const start = 8 * 60 + i * 20;
      const duration = 300 - i * 10;
      return {
        key: `i${i}`,
        top: pct(start),
        height: pct(duration),
        durationMinutes: duration,
        headerHeight: 2,
      };
    });
    const placed = layoutCalendarItems(input);
    for (const p of placed) {
      expect(p.width).toBeGreaterThanOrEqual(DEFAULT_CALENDAR_LAYOUT.minWidthPercent - 1e-9);
    }
    for (let i = 1; i < placed.length; i++) {
      expect(placed[i].left).toBeGreaterThan(placed[i - 1].left);
    }
    expect(fullyCoveredKeys(placed)).toEqual([]);
  });

  it('P2-2: una cadena de cruces (60 min cada 30 min) no acumula sangría', () => {
    // 8:00–9:00, 8:30–9:30, … 17:30–18:30: cada una solo se cruza con sus vecinas.
    const input = Array.from({ length: 20 }, (_, i) => {
      const start = 8 * 60 + i * 30;
      const hhmm = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
      return item(`c${i}`, hhmm(start), hhmm(start + 60));
    });
    const placed = layoutCalendarItems(input);

    expect(placed.map((p) => p.top)).toEqual(input.map((x) => x.top));
    // Alterna dos carriles: sin sangría / una sola sangría. Nunca escala.
    for (const [i, p] of placed.entries()) {
      if (i % 2 === 0) expect(p.left).withContext(p.key).toBe(0);
      else expect(p.left).withContext(p.key).toBeGreaterThan(0);
      expect(p.left).withContext(p.key).toBeLessThanOrEqual(DEFAULT_CALENDAR_LAYOUT.headerIndentPercent);
    }
    expect(fullyCoveredKeys(placed)).toEqual([]);
  });

  it('todas visibles: 300 columnas aleatorias (reservas de varios días incluidas)', () => {
    // Deterministic PRNG (mulberry32) so a failure is reproducible.
    let seed = 971;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let column = 0; column < 300; column++) {
      const count = 1 + Math.floor(random() * 12);
      const input: CalendarLayoutInput[] = Array.from({ length: count }, (_, i) => {
        const multiDay = random() < 0.15;
        const start = multiDay ? 0 : Math.floor(random() * 1380);
        const duration = multiDay ? 1440 * (1 + Math.floor(random() * 3)) : 10 + Math.floor(random() * 300);
        const drawn = Math.min(duration, 1440 - start);
        return {
          key: `c${column}-${i}`,
          top: pct(start),
          height: pct(drawn),
          durationMinutes: duration,
          headerHeight: random() * 5,
        };
      });
      const placed = layoutCalendarItems(input);
      expect(fullyCoveredKeys(placed)).withContext(`columna ${column}`).toEqual([]);
      expectShorterOnTop(placed);
      placed.forEach((p, i) => {
        expect(p.top).toBe(input[i].top);
        expect(p.height).toBe(input[i].height);
        expect(p.width).toBeGreaterThanOrEqual(DEFAULT_CALENDAR_LAYOUT.minWidthPercent - 1e-9);
      });
    }
  });
});
