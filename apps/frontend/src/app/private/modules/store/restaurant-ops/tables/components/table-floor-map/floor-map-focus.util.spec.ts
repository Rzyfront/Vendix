import { focusFloorPart, type FloorDirection, type FloorPoint, type FloorStep, wholeFloorZoom } from './floor-map-focus.util';
import { FLOOR_CARD, FLOOR_DRAW_SCALE, FLOOR_FIT, FLOOR_FOCUS } from './floor-map-motion.util';
import type { FloorView } from './floor-map-travel.util';

describe('floor-map-focus.util (QUI-1391)', () => {
  const size = { width: 1000, height: 600 };
  /** Centro del espacio libre, sin el aire del encuadre. */
  const middleYOf = (height: number) => (height + FLOOR_FIT.paddingTop - FLOOR_FIT.paddingBottom) / 2;
  const middleY = middleYOf(size.height);
  const DIRECTIONS: FloorDirection[] = ['up', 'down', 'left', 'right'];

  /** Los salones de prueba se escriben para una mesa de 216 × 172 y crecen con ella. */
  const GROWTH = FLOOR_DRAW_SCALE / 1.44;
  const at = (x: number, y: number): FloorPoint => ({ x: x * GROWTH, y: y * GROWTH });
  const grid = (cols: number, rows: number, x0 = 0, y0 = 0): FloorPoint[] =>
    Array.from({ length: cols * rows }, (_, i) => at(x0 + 108 + (i % cols) * 250, y0 + 86 + Math.floor(i / cols) * 202));
  const whole = (tables: FloorPoint[]): FloorView => {
    const zoom = wholeFloorZoom(tables, size);
    const mid = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
    return {
      x: size.width / 2 - mid(tables.map((t) => t.x)) * zoom,
      y: middleY - mid(tables.map((t) => t.y)) * zoom,
      zoom,
    };
  };
  const press = (tables: FloorPoint[], from: FloorView, ...keys: FloorDirection[]): FloorView =>
    keys.reduce((view, key) => focusFloorPart(tables, view, size, key)!, from);
  const visible = (tables: FloorPoint[], v: FloorView, screen = size): FloorPoint[] =>
    tables.filter((t) => {
      const x = t.x * v.zoom + v.x;
      const y = t.y * v.zoom + v.y;
      const w = (FLOOR_CARD.width / 2) * v.zoom - 1;
      const h = (FLOOR_CARD.height / 2) * v.zoom - 1;
      return x - w >= 0 && x + w <= screen.width && y - h >= 0 && y + h <= screen.height;
    });
  /** Centro de la vista, en las medidas en que se escriben los salones. */
  const center = (v: FloorView, screen = size) => ({
    x: (screen.width / 2 - v.x) / v.zoom / GROWTH,
    y: (middleYOf(screen.height) - v.y) / v.zoom / GROWTH,
  });

  const ROOMS: Record<string, FloorPoint[]> = {
    'una mesa': grid(1, 1),
    'una fila': grid(12, 1),
    'una columna': grid(1, 9),
    'muy ancho': grid(14, 2),
    'muy alto': grid(2, 12),
    'cien mesas': grid(10, 10),
    'dos por dos': grid(2, 2),
    'en L': [...grid(3, 6), ...grid(6, 2, 750, 808)],
    'dos grupos lejanos': [...grid(3, 2), ...grid(2, 2, 5000, 4000)],
    'en escalera': Array.from({ length: 12 }, (_, i) => at(108 + i * 90, 86 + i * 70)),
    'fila algo torcida': Array.from({ length: 6 }, (_, i) => at(108 + i * 250, 86 + (i % 3) * 12)),
  };

  for (const [name, tables] of Object.entries(ROOMS)) {
    it(`${name}: desde el plano completo cada flecha acerca de verdad, hacia su lado`, () => {
      const start = whole(tables);
      const from = center(start);
      for (const key of DIRECTIONS) {
        const to = press(tables, start, key);
        expect(to.zoom).withContext(key).toBeGreaterThanOrEqual(start.zoom * FLOOR_FOCUS.firstStep - 1e-9);
        const at = center(to);
        const ahead = { up: from.y - at.y, down: at.y - from.y, left: from.x - at.x, right: at.x - from.x }[key];
        expect(ahead).withContext(key).toBeGreaterThanOrEqual(-1);
      }
    });

    it(`${name}: cualquier recorrido deja mesas completas a la vista y no se acerca de más`, () => {
      const max = Math.max(FLOOR_FOCUS.maxZoom, whole(tables).zoom * FLOOR_FOCUS.firstStep);
      let seed = 7;
      let view = whole(tables);
      for (let i = 0; i < 300; i++) {
        seed = (seed * 16807) % 2147483647;
        view = press(tables, view, DIRECTIONS[seed % 4]);
        expect(visible(tables, view).length).withContext(`paso ${i}`).toBeGreaterThan(0);
        expect(view.zoom).toBeLessThanOrEqual(max + 1e-9);
      }
    });

    it(`${name}: repetir una flecha llega al borde y ahí se queda`, () => {
      for (const key of DIRECTIONS) {
        const end = press(tables, whole(tables), ...Array<FloorDirection>(40).fill(key));
        const again = press(tables, end, key);
        expect(again.zoom).withContext(key).toBeCloseTo(end.zoom, 6);
        expect(again.x).withContext(key).toBeCloseTo(end.x, 3);
        expect(again.y).withContext(key).toBeCloseTo(end.y, 3);
      }
    });
  }

  it('arriba y luego abajo pasa de una mitad a la otra con el mismo acercamiento', () => {
    const tables = grid(4, 6);
    const up = press(tables, whole(tables), 'up');
    const seenUp = visible(tables, up);
    for (const t of tables.slice(0, 12)) expect(seenUp).toContain(t);
    const down = press(tables, up, 'down');
    const seenDown = visible(tables, down);
    for (const t of tables.slice(12)) expect(seenDown).toContain(t);
    expect(down.zoom).toBe(up.zoom);
    expect(press(tables, down, 'up').y).toBeCloseTo(up.y, 3);
  });

  it('con una mesa corrida unos píxeles, la contraria llega al otro borde con el mismo acercamiento', () => {
    for (const [cols, rows] of [[5, 3], [3, 5], [2, 3], [3, 3]]) {
      for (let moved = 0; moved < cols * rows; moved++) {
        for (const by of [-5, 5]) {
          const straight = grid(cols, rows);
          const tables = straight.map((t, i) => (i === moved ? { x: t.x + by, y: t.y + by } : t));
          for (const [go, back] of [['down', 'up'], ['up', 'down'], ['right', 'left'], ['left', 'right']] as const) {
            const there = press(tables, whole(tables), go);
            const again = press(tables, there, back);
            const direct = press(tables, whole(tables), back);
            const axis = go === 'up' || go === 'down' ? 'y' : 'x';
            const context = `${cols}x${rows}, mesa ${moved}, ${by} px, ${go}`;
            expect(again.zoom).withContext(context).toBeCloseTo(there.zoom, 6);
            expect(Math.abs(center(again)[axis] - center(direct)[axis])).withContext(context).toBeLessThan(10);
          }
        }
      }
    }
  });

  it('si faltan mesas en la cuadrícula, la contraria conserva el acercamiento', () => {
    const wide = { width: 1100, height: 560 };
    const tables = grid(7, 4).filter((_, i) => ![9, 10, 17, 18].includes(i));
    // «Encuadrar» en ese recuadro: el centro del salón en el centro de la vista.
    const zoom = wholeFloorZoom(tables, wide);
    const start = { x: wide.width / 2 - (108 + 3 * 250) * GROWTH * zoom, y: middleYOf(wide.height) - (86 + 1.5 * 202) * GROWTH * zoom, zoom };
    for (const [go, back] of [['right', 'left'], ['left', 'right']] as const) {
      const there = focusFloorPart(tables, start, wide, go)!;
      const again = focusFloorPart(tables, there, wide, back)!;
      expect(again.zoom).withContext(go).toBeCloseTo(there.zoom, 6);
      const moved = (there.x - again.x) * (go === 'right' ? -1 : 1);
      expect(moved).withContext(go).toBeGreaterThan(100);
    }
  });

  it('si → saltó de fila porque ahí no había mesas, ↑ y ↓ conservan el acercamiento', () => {
    const small = { width: 560, height: 480 };
    // Cuatro mesas arriba y una sola abajo a la izquierda.
    const tables = grid(4, 2).slice(0, 5);
    const zoom = wholeFloorZoom(tables, small);
    const start = { x: small.width / 2 - (108 + 1.5 * 250) * GROWTH * zoom, y: middleYOf(small.height) - (86 + 101) * GROWTH * zoom, zoom };
    const walk = (...keys: FloorDirection[]): FloorView[] => {
      let previous: FloorStep | null = null;
      return keys.map((direction) => {
        const from: FloorView = previous?.to ?? start;
        const to = focusFloorPart(tables, from, small, direction, previous)!;
        previous = { direction, from, to };
        return to;
      });
    };
    const [down, right, up, again] = walk('down', 'right', 'up', 'up');
    expect(right.y).toBeGreaterThan(down.y + 50);
    expect(up.zoom).toBeCloseTo(down.zoom, 6);
    // Repetirla ya es pedir más cerca.
    expect(again.zoom).toBeGreaterThan(up.zoom * 1.1);
    const back = walk('down', 'right', 'down')[2];
    expect(back.zoom).toBeCloseTo(down.zoom, 6);
    expect(back.y).toBeLessThan(right.y - 50);
  });

  describe('salones incompletos, como «Mis mesas»', () => {
    const without = (cols: number, rows: number, ...missing: number[]) => grid(cols, rows).filter((_, i) => !missing.includes(i + 1));
    const only = (cols: number, rows: number, ...kept: number[]) => grid(cols, rows).filter((_, i) => kept.includes(i + 1));
    const GAPS: Record<string, FloorPoint[]> = {
      '3x3 sin la mesa 6': without(3, 3, 6),
      '3x3 sin la mesa 4': without(3, 3, 4),
      '3x3 sin la mesa 2': without(3, 3, 2),
      '4x4 sin la mesa 8': without(4, 4, 8),
      '5x3 sin la mesa 10': without(5, 3, 10),
      '3 salteadas': only(5, 4, 1, 9, 12),
      '5 salteadas': only(5, 4, 5, 11, 12, 18, 19),
      '7 salteadas': only(5, 4, 2, 4, 6, 10, 13, 17, 20),
      '10 salteadas': only(5, 4, 1, 3, 4, 7, 8, 10, 11, 14, 17, 20),
      'dos zonas en diagonal': [...grid(3, 2), ...grid(3, 2, 750, 404)],
      'diagonal con la zona de arriba más angosta': [...grid(2, 2), ...grid(4, 2, 500, 404)],
      // Mesas corridas a mano, sin filas ni columnas exactas.
      'muy torcido': [
        [111, 115], [383, 97], [607, 105], [884, 81], [1112, 73], [99, 264], [385, 292],
        [584, 288], [1108, 311], [606, 512], [831, 461], [136, 664], [609, 669], [836, 697],
      ].map(([x, y]) => at(x, y)),
    };
    const SCREENS = [[360, 420], [560, 360], [700, 400], [1100, 560], [1500, 700]].map(([width, height]) => ({ width, height }));
    const OPPOSITE: Record<FloorDirection, FloorDirection> = { up: 'down', down: 'up', left: 'right', right: 'left' };

    /** Recorre las flechas como el plano: cada una sabe cuál fue la anterior. */
    const walk = (tables: FloorPoint[], screen: typeof size, keys: FloorDirection[]): FloorView[] => {
      const zoom = wholeFloorZoom(tables, screen);
      const mid = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
      const views: FloorView[] = [
        { x: screen.width / 2 - mid(tables.map((t) => t.x)) * zoom, y: middleYOf(screen.height) - mid(tables.map((t) => t.y)) * zoom, zoom },
      ];
      let previous: FloorStep | null = null;
      for (const direction of keys) {
        const from: FloorView = views[views.length - 1];
        const to: FloorView = focusFloorPart(tables, from, screen, direction, previous)!;
        previous = { direction, from, to };
        views.push(to);
      }
      return views;
    };

    for (const [name, tables] of Object.entries(GAPS)) {
      it(`${name}: repetir una flecha nunca devuelve el mapa, no aleja y termina quieta`, () => {
        for (const screen of SCREENS) {
          for (const key of DIRECTIONS) {
            for (const before of [null, ...DIRECTIONS.filter((d) => d !== key)]) {
              const axis = key === 'up' || key === 'down' ? 'y' : 'x';
              const sign = key === 'down' || key === 'right' ? 1 : -1;
              const middle = (v: FloorView) => center(v, screen)[axis];
              const views = walk(tables, screen, [...(before ? [before] : []), ...Array<FloorDirection>(14).fill(key)]);
              const context = `${screen.width}x${screen.height}, ${before ?? 'plano completo'}, ${key}`;
              for (let i = before ? 2 : 1; i < views.length; i++) {
                expect((middle(views[i]) - middle(views[i - 1])) * sign).withContext(`${context}, ${i}`).toBeGreaterThan(-1.5);
                expect(views[i].zoom).withContext(`${context}, ${i}`).toBeGreaterThanOrEqual(views[i - 1].zoom);
              }
              expect(views[views.length - 1]).withContext(context).toEqual(views[views.length - 2]);
            }
          }
        }
      });

      it(`${name}: tras combinar dos flechas, la contraria de cualquiera conserva el acercamiento`, () => {
        for (const screen of SCREENS) {
          for (const a of DIRECTIONS) {
            for (const b of DIRECTIONS.filter((d) => d !== a && d !== OPPOSITE[a])) {
              for (const back of [OPPOSITE[a], OPPOSITE[b]]) {
                const views = walk(tables, screen, [a, b, back]);
                expect(views[3].zoom).withContext(`${screen.width}, ${a}, ${b}, ${back}`).toBeCloseTo(views[2].zoom, 6);
              }
            }
          }
        }
      });
    }

    for (const [name, tables] of Object.entries({
      'dos zonas en diagonal': GAPS['dos zonas en diagonal'],
      'diagonal hacia el otro lado': [...grid(3, 2, 750), ...grid(3, 2, 0, 404)],
      'con un pasillo entre zonas': [...grid(3, 2), ...grid(3, 2, 1100, 700)],
      'con la zona de arriba más angosta': GAPS['diagonal con la zona de arriba más angosta'],
    })) {
      it(`${name}: la contraria muestra las mismas mesas que ir directo a esa mitad, ida y vuelta`, () => {
        for (const screen of SCREENS) {
          const seen = (v: FloorView) => visible(tables, v, screen);
          for (const key of DIRECTIONS) {
            const back = OPPOSITE[key];
            const views = walk(tables, screen, [key, back, key]);
            const context = `${screen.width}x${screen.height}, ${key}`;
            expect(seen(views[2])).withContext(context).toEqual(seen(walk(tables, screen, [back])[1]));
            expect(seen(views[3])).withContext(context).toEqual(seen(views[1]));
            expect(views[2].zoom).withContext(context).toBeCloseTo(views[1].zoom, 6);
          }
        }
      });
    }

    it('dos zonas en diagonal: arriba y luego abajo pasa de las seis de arriba a las seis de abajo', () => {
      const tables = GAPS['dos zonas en diagonal'];
      for (const screen of SCREENS.filter((s) => s.width >= 1100)) {
        for (const keys of [['up', 'down'], ['left', 'right']] as FloorDirection[][]) {
          const [, first, second] = walk(tables, screen, keys);
          expect(visible(tables, first, screen)).toEqual(tables.slice(0, 6));
          expect(visible(tables, second, screen)).toEqual(tables.slice(6));
        }
      }
    });

    it('3x3 sin la mesa 6: → repetida va a una mesa de la derecha y no al hueco', () => {
      const screen = { width: 700, height: 400 };
      const last = walk(GAPS['3x3 sin la mesa 6'], screen, Array<FloorDirection>(6).fill('right')).pop()!;
      const { x, y } = center(last, screen);
      expect(x).toBeCloseTo(608, 3);
      expect(Math.min(Math.abs(y - 86), Math.abs(y - 490))).toBeLessThan(1);
    });
  });

  it('arriba y luego derecha enfoca la esquina superior derecha', () => {
    const tables = grid(10, 10);
    const view = press(tables, whole(tables), 'up', 'right');
    const seen = visible(tables, view);
    for (const t of tables.filter((_, i) => i < 50 && i % 10 >= 5)) expect(seen).toContain(t);
    const at = center(view);
    expect(at.x).toBeCloseTo(108 + 7 * 250, 3);
    expect(at.y).toBeCloseTo(86 + 2 * 202, 3);
  });

  it('en un salón muy ancho, arriba centra la fila de arriba y conserva el centro a lo ancho', () => {
    const tables = grid(14, 2);
    const start = whole(tables);
    const at = center(press(tables, start, 'up'));
    expect(at.y).toBeCloseTo(86, 3);
    expect(at.x).toBeCloseTo(center(start).x, 3);
    expect(center(press(tables, start, 'up', 'down')).y).toBeCloseTo(288, 3);
  });

  it('en un salón en L, la esquina sale de las mesas de esa franja', () => {
    const tables = ROOMS['en L'];
    const at = center(press(tables, whole(tables), 'up', 'right'));
    expect(at.y).toBeLessThan(700);
    expect(at.x).toBeLessThan(750);
  });

  it('repetir la flecha en el borde acerca un paso, hasta el tope', () => {
    const tables = grid(10, 10);
    const one = press(tables, whole(tables), 'up');
    const two = press(tables, one, 'up');
    expect(two.zoom).toBeCloseTo(one.zoom * FLOOR_FOCUS.nextStep, 6);
    expect(press(tables, two, 'up', 'up', 'up', 'up').zoom).toBe(FLOOR_FOCUS.maxZoom);
  });

  it('con una sola fila, arriba y abajo no siguen acercando; a los lados sí la recorre', () => {
    const tables = grid(12, 1);
    const up = press(tables, whole(tables), 'up');
    expect(press(tables, up, 'down')).toEqual(up);
    expect(center(press(tables, up, 'right')).x).toBeGreaterThan(center(up).x);
  });

  it('parte por las mesas y no por el espacio vacío, sin separar una fila torcida', () => {
    const far = [...grid(4, 3), at(400, 9000)];
    expect(visible(far, press(far, whole(far), 'down'))).toEqual([far[12]]);
    expect(visible(far, press(far, whole(far), 'up')).length).toBe(12);
    const row = ROOMS['fila algo torcida'];
    expect(center(press(row, whole(row), 'up')).y).toBeCloseTo(98, 3);
  });

  describe('tras arrastrar el plano completo, sin acercarlo', () => {
    const wide = { width: 1500, height: 700 };
    const framed = (tables: FloorPoint[], screen: typeof size): FloorView => {
      const zoom = wholeFloorZoom(tables, screen);
      const mid = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
      return { x: screen.width / 2 - mid(tables.map((t) => t.x)) * zoom, y: middleYOf(screen.height) - mid(tables.map((t) => t.y)) * zoom, zoom };
    };
    const edges = (tables: FloorPoint[], axis: 'x' | 'y') => {
      const half = (axis === 'x' ? FLOOR_CARD.width : FLOOR_CARD.height) / 2;
      const at = tables.map((t) => t[axis]);
      return [Math.min(...at) - half, Math.max(...at) + half];
    };
    const CASES: Array<[number, number, typeof size]> = [
      [6, 4, wide], [8, 3, wide], [10, 4, wide], [14, 2, { width: 1000, height: 600 }], [4, 6, wide], [3, 9, size],
    ];

    for (const [cols, rows, screen] of CASES) {
      it(`${cols} × ${rows}: la flecha del otro eje conserva las mesas que se ven`, () => {
        const tables = grid(cols, rows);
        const start = framed(tables, screen);
        let hidden = 0;
        for (const axis of ['x', 'y'] as const) {
          const length = axis === 'x' ? screen.width : screen.height;
          const [from, to] = edges(tables, axis);
          for (const edge of [from, to]) {
            // Lo más lejos que deja el arrastre: el borde de las mesas en la mitad de la pantalla.
            const dragged = { ...start, [axis]: length / 2 - edge * start.zoom };
            const seen = visible(tables, dragged, screen);
            const lines = new Set(seen.map((t) => t[axis]));
            // En ese eje pueden caber todas aunque se arrastre: no se perdió ninguna de vista.
            if (seen.length === tables.length) continue;
            hidden++;
            for (const key of (axis === 'x' ? ['up', 'down'] : ['left', 'right']) as FloorDirection[]) {
              const view = focusFloorPart(tables, dragged, screen, key)!;
              const after = new Set(visible(tables, view, screen).map((t) => t[axis]));
              const context = `${axis}, ${edge}, ${key}`;
              // Si al acercar caben todas, siguen todas; si no, solo quedan de las que se veían.
              const room = axis === 'x' ? length - FLOOR_FIT.paddingX * 2 : length - FLOOR_FIT.paddingTop - FLOOR_FIT.paddingBottom;
              const [first, last] = edges(seen, axis);
              const kept = (last - first) * view.zoom <= room ? [...lines].every((l) => after.has(l)) : [...after].every((l) => lines.has(l));
              expect(kept).withContext(context).toBeTrue();
              expect(after.size).withContext(context).toBeGreaterThan(0);
              expect(view.zoom).withContext(context).toBeGreaterThanOrEqual(start.zoom * FLOOR_FOCUS.firstStep - 1e-9);
            }
          }
        }
        expect(hidden).toBeGreaterThan(0);
      });
    }

    it('si aún se ven todas las mesas, la flecha hace lo mismo que sin arrastrar', () => {
      const tables = grid(2, 6);
      const start = framed(tables, wide);
      const dragged = { ...start, x: start.x + 300 };
      expect(visible(tables, dragged, wide).length).toBe(12);
      for (const key of DIRECTIONS) {
        expect(focusFloorPart(tables, dragged, wide, key)).toEqual(focusFloorPart(tables, start, wide, key));
      }
    });

    it('la contraria conserva las columnas y muestra lo mismo que ir directo a esa mitad', () => {
      const tables = grid(6, 4);
      const start = framed(tables, wide);
      const dragged = { ...start, x: wide.width / 2 - edges(tables, 'x')[1] * start.zoom };
      const up = focusFloorPart(tables, dragged, wide, 'up')!;
      const down = focusFloorPart(tables, up, wide, 'down', { direction: 'up', from: dragged, to: up })!;
      expect(visible(tables, down, wide)).toEqual(visible(tables, focusFloorPart(tables, dragged, wide, 'down')!, wide));
      expect(down.zoom).toBeCloseTo(up.zoom, 6);
    });
  });

  it('un acercamiento hecho a mano se conserva al pasar de parte', () => {
    const tables = grid(10, 10);
    const manual = { x: -100, y: -100, zoom: 2 };
    const to = press(tables, manual, 'right');
    expect(to.zoom).toBe(2);
    expect(center(to).x).toBeGreaterThan(center(manual).x);
  });

  it('con el mapa entre filas, la flecha va a la mesa que se ve de ese lado aunque esté algo cortada', () => {
    const screen = { width: 700, height: 400 };
    const tables = [at(118, 78), at(610, 86), at(847, 76)];
    const to = focusFloorPart(tables, { x: 177, y: 78, zoom: 1 / GROWTH }, screen, 'left')!;
    expect(center(to, screen).x).toBeCloseTo(118, 3);
    expect(center(to, screen).y).toBeCloseTo(78, 3);
  });

  it('sin mesas no hay nada que enfocar', () => {
    expect(focusFloorPart([], { x: 0, y: 0, zoom: 1 }, size, 'up')).toBeNull();
  });
});
