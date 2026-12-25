import {
  GRID_GAP,
  STEP_X,
  STEP_Y,
  TABLE_W,
  alignTables,
  invadesSpace,
  nearestFreeSpot,
  snapToNeighbors,
  type TablePoint,
} from './floor-layout.util';

const points = (...list: Array<[number, number]>): TablePoint[] =>
  list.map(([x, y], i) => ({ id: i + 1, x, y }));
const xy = (list: TablePoint[]) => list.map(({ x, y }) => [x, y]);

const expectClear = (list: TablePoint[]) => {
  const invaded = list.some((a, i) =>
    list.slice(i + 1).some((b) => invadesSpace(a, b)),
  );
  expect(invaded).withContext('mesas pegadas o encimadas').toBeFalse();
};
const expectStable = (list: TablePoint[]) =>
  expect(alignTables(list)).withContext('la segunda vez').toEqual(list);

/** Generador fijo: el mismo plano «al azar» en cada corrida. */
const seeded = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

describe('alignTables (QUI-1387)', () => {
  it('endereza 3 filas torcidas con las mismas mesas y el mismo orden', () => {
    const random = seeded(7);
    const crooked = Array.from({ length: 15 }, (_, i) => ({
      id: i + 1,
      x: Math.round(20 + (i % 5) * 190 + random() * 30),
      y: Math.round(20 + Math.floor(i / 5) * 155 + random() * 30),
    }));
    const result = alignTables(crooked);

    for (let row = 0; row < 3; row++) {
      const tables = result.slice(row * 5, row * 5 + 5);
      expect(new Set(tables.map((t) => t.y)).size).toBe(1);
      const gaps = tables.slice(1).map((t, i) => t.x - tables[i].x);
      expect(new Set(gaps).size).withContext('separación pareja').toBe(1);
      expect(gaps[0]).toBeGreaterThanOrEqual(STEP_X);
    }
    for (let column = 0; column < 5; column++) {
      const xs = [0, 1, 2].map((row) => result[row * 5 + column].x);
      expect(new Set(xs).size).toBe(1);
    }
    expect(result[0].y).toBeLessThan(result[5].y);
    expect(result[5].y).toBeLessThan(result[10].y);
    expectClear(result);
    expectStable(result);
  });

  it('endereza filas inclinadas sin mezclar sus mesas', () => {
    const result = alignTables(
      points(
        [0, 0], [180, 25], [350, 50], [530, 75], [700, 100],
        [0, 140], [180, 165], [350, 190], [530, 215], [700, 240],
      ),
    );
    expect(new Set(result.slice(0, 5).map((t) => t.y)).size).toBe(1);
    expect(new Set(result.slice(5).map((t) => t.y)).size).toBe(1);
    expect(result[5].y - result[0].y).toBe(STEP_Y);
  });

  it('conserva un pasillo ancho entre dos grupos', () => {
    const result = alignTables(
      points([0, 0], [170, 8], [600, 4], [780, 10], [0, 140], [170, 150], [604, 145], [775, 150]),
    );
    const [first, second, third, fourth] = result;
    expect(second.x - first.x).toBe(STEP_X);
    expect(fourth.x - third.x).toBe(STEP_X);
    expect(third.x - second.x - TABLE_W).toBeGreaterThan(250);
    expect(result.slice(4).map((t) => t.x)).toEqual(result.slice(0, 4).map((t) => t.x));
    expectClear(result);
    expectStable(result);
  });

  it('conserva el pasillo entre filas y el puesto vacío de una fila', () => {
    const result = alignTables(
      points([0, 0], [178, 6], [350, 0], [5, 400], [352, 405]),
    );
    expect(result[3].y - result[0].y).toBeGreaterThan(350);
    expect(result[3].x).toBe(result[0].x);
    expect(result[4].x).toBe(result[2].x);
  });

  it('conserva las filas en zigzag', () => {
    const result = alignTables(
      points([0, 0], [176, 4], [350, 0], [90, 142], [262, 140], [440, 146]),
    );
    expect(result[3].x).toBeGreaterThan(result[0].x);
    expect(result[3].x).toBeLessThan(result[1].x);
    expect(result[4].x - result[3].x).toBe(result[1].x - result[0].x);
    expectClear(result);
    expectStable(result);
  });

  it('deja en su lugar una mesa suelta', () => {
    expect(alignTables(points([437, 291]))).toEqual(points([437, 291]));
    const result = alignTables(points([0, 0], [180, 5], [0, 145], [180, 150], [900, 600]));
    expect(result[4].x).toBeGreaterThan(850);
    expect(result[4].y).toBeGreaterThan(550);
    expectStable(result);
  });

  it('separa las mesas pegadas y encimadas', () => {
    const result = alignTables(points([0, 0], [20, 10], [10, 100], [400, 0], [400, 0]));
    expectClear(result);
    expect(result[1].x - result[0].x).toBe(TABLE_W + GRID_GAP);
    expect(result[2].y).toBeGreaterThan(result[0].y);
    expectStable(result);
  });

  it('abre en cuadrícula muchas mesas puestas en el mismo punto', () => {
    const result = alignTables(points(...Array.from({ length: 12 }, (): [number, number] => [0, 0])));
    expect(new Set(result.map((t) => t.y)).size).toBe(3);
    expectClear(result);
    expectStable(result);
  });

  it('un plano ya parejo no se mueve', () => {
    const grid = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      x: (i % 5) * STEP_X,
      y: Math.floor(i / 5) * STEP_Y,
    }));
    expect(alignTables(grid)).toEqual(grid);
  });

  it('conserva un pasillo mediano entre columnas y entre filas', () => {
    const columns = points([0, 0], [174, 0], [404, 0], [578, 0]);
    expect(alignTables(columns)).toEqual(columns);
    const rows = points([0, 0], [0, 140], [0, 326], [0, 466]);
    expect(alignTables(rows)).toEqual(rows);
  });

  it('conserva un pasillo mediano aunque las mesas estén torcidas', () => {
    const random = seeded(33);
    for (let round = 0; round < 50; round++) {
      const crooked = Array.from({ length: 24 }, (_, i) => ({
        id: i + 1,
        x: Math.round(40 + (i % 6) * 184 + (i % 6 > 2 ? 66 : 0) + random() * 30),
        y: Math.round(40 + Math.floor(i / 6) * 150 + random() * 30),
      }));
      const [, b, c, d] = alignTables(crooked);
      expect(d.x - c.x).toBeGreaterThan(c.x - b.x + 40);
    }
  });

  describe('al alinear una parte', () => {
    const zoneA = points([0, 0], [160, 6], [320, 0], [0, 140], [160, 146], [320, 140]);
    const zoneB = points([494, 0], [668, 0], [494, 140], [668, 140]);
    const moveX = (list: TablePoint[], dx: number) => list.map((t) => ({ ...t, x: t.x + dx }));

    it('no la manda al otro lado de las demás si no cabe', () => {
      expect(alignTables(zoneA, zoneB)).toBeNull();
      const below = points([0, 284], [174, 284], [348, 284], [522, 284]);
      expect(alignTables(zoneA, [...zoneB, ...below])).toBeNull();
      expect(alignTables(points([0, 0], [150, 12]), points([200, 0], [374, 0]))).toBeNull();
    });

    it('la corre un poco si así cabe del mismo lado', () => {
      const fixed = moveX(zoneB, 100);
      const result = alignTables(moveX(zoneA, 100), fixed)!;
      expect(xy(result)).toEqual([[72, 0], [246, 0], [420, 0], [72, 140], [246, 140], [420, 140]]);
      expect(alignTables(result, fixed)).toEqual(result);
    });

    it('la mesa elegida sigue la columna recta de las demás', () => {
      const fixed = points([408, 170], [408, 310], [582, 30], [582, 310], [234, 30], [234, 170]);
      expect(xy(alignTables(points([400, 28], [590, 172]), fixed)!)).toEqual([[408, 30], [582, 170]]);
    });

    it('la que está encimada en una fija pasa al hueco más cercano', () => {
      const fixed = points([10, 10]);
      const result = alignTables(points([0, 0], [600, 5]), fixed)!;
      expect(result).not.toBeNull();
      expect(result.some((t) => invadesSpace(t, fixed[0]))).toBeFalse();
    });

    it('unas mesas al azar no saltan de fila, de columna ni de lado', () => {
      const random = seeded(20);
      let aligned = 0;
      for (let round = 0; round < 400; round++) {
        const plan = Array.from({ length: 20 }, (_, i) => ({
          id: i + 1,
          x: Math.round(20 + (i % 5) * 195 + random() * 30),
          y: Math.round(20 + Math.floor(i / 5) * 165 + random() * 30),
        }));
        const picked = new Set(Array.from({ length: 4 }, () => 1 + Math.floor(random() * 20)));
        const moving = plan.filter((t) => picked.has(t.id));
        const fixed = plan.filter((t) => !picked.has(t.id));
        const result = alignTables(moving, fixed);
        if (!result) continue;
        aligned++;
        // Entre las fijas puede haber poco espacio: esas no se tocan.
        expectClear(result);
        expect(result.some((t) => fixed.some((f) => invadesSpace(t, f)))).toBeFalse();
        expect(alignTables(result, fixed)).toEqual(result);
        result.forEach((t, i) => {
          expect(Math.abs(t.x - moving[i].x)).toBeLessThan(STEP_X / 2);
          expect(Math.abs(t.y - moving[i].y)).toBeLessThan(STEP_Y / 2);
        });
      }
      expect(aligned).toBeGreaterThan(380);
    });
  });

  it('en cualquier plano no encima, no invierte filas y es estable', () => {
    const random = seeded(1387);
    for (let round = 0; round < 300; round++) {
      const size = 1 + Math.floor(random() * 25);
      const width = 50 + random() * 2000;
      const height = 50 + random() * 1200;
      const tables = Array.from({ length: size }, (_, i) => ({
        id: i + 1,
        x: Math.floor(random() * width),
        y: Math.floor(random() * height),
      }));
      const result = alignTables(tables);
      expectClear(result);
      expectStable(result);
      const swapped = tables.some((a, i) =>
        tables.some(
          (b, j) => a.x < b.x && result[i].y === result[j].y && result[i].x >= result[j].x,
        ),
      );
      expect(swapped).toBeFalse();
    }
  });

  it('las mesas del centro no pasan al otro lado de las de la pared', () => {
    const plans = [
      points([0, 0], [900, 5], [200, 150], [400, 300], [600, 450], [0, 600], [900, 605]),
      points([20, 20], [700, 25], [180, 180], [340, 330], [500, 480]),
    ];
    for (const plan of plans) {
      const result = alignTables(plan);
      const wall = result[1].x;
      expect(wall - result[0].x).toBe(plan[1].x - plan[0].x);
      const center = result.slice(2, 5).map((t) => t.x);
      expect(center).toEqual([...center].sort((a, b) => a - b));
      expect(center[0]).toBeGreaterThan(result[0].x);
      expect(center[2]).toBeLessThan(wall);
      expectClear(result);
      expectStable(result);
    }
  });

  it('sin mesas encimadas, ninguna cambia de lado aunque estén en filas distintas', () => {
    const random = seeded(2167);
    for (let round = 0; round < 400; round++) {
      const size = 3 + Math.floor(random() * 15);
      const tables: TablePoint[] = [];
      for (let attempt = 0; attempt < 500 && tables.length < size; attempt++) {
        const spot = {
          id: tables.length + 1,
          x: Math.floor(random() * 1200),
          y: Math.floor(random() * 800),
        };
        if (!tables.some((t) => invadesSpace(t, spot))) tables.push(spot);
      }
      const result = alignTables(tables);
      const crossed = tables.some((a, i) =>
        tables.some((b, j) => a.x < b.x && result[i].x > result[j].x),
      );
      expect(crossed).withContext(JSON.stringify(tables)).toBeFalse();
      const width = (list: TablePoint[]) =>
        Math.max(...list.map((t) => t.x)) - Math.min(...list.map((t) => t.x)) + TABLE_W;
      expect(width(result)).toBeLessThan(width(tables) * 1.3);
      expectClear(result);
      expectStable(result);
    }
  });

  it('responde sin demora con 100 mesas', () => {
    const random = seeded(100);
    const tables = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      x: Math.floor(random() * 2000),
      y: Math.floor(random() * 1500),
    }));
    const start = performance.now();
    const result = alignTables(tables);
    expect(performance.now() - start).toBeLessThan(500);
    expect(result.length).toBe(100);
    expectClear(result);
  });
});

describe('nearestFreeSpot', () => {
  it('no mueve una mesa que ya tiene su espacio', () => {
    expect(nearestFreeSpot({ x: STEP_X, y: 0 }, [{ x: 0, y: 0 }])).toEqual({ x: STEP_X, y: 0 });
  });

  it('acomoda la que cae encima en el hueco más cercano', () => {
    expect(nearestFreeSpot({ x: 500, y: 620 }, [{ x: 500, y: 500 }])).toEqual({
      x: 500,
      y: 500 + STEP_Y,
    });
  });

  it('nunca la saca del borde del plano', () => {
    const spot = nearestFreeSpot({ x: 0, y: 0 }, [{ x: 10, y: 10 }]);
    expect(spot.x).toBeGreaterThanOrEqual(0);
    expect(spot.y).toBeGreaterThanOrEqual(0);
    expect(invadesSpace(spot, { x: 10, y: 10 })).toBeFalse();
  });

  it('salta un bloque lleno de mesas', () => {
    const others = Array.from({ length: 99 }, (_, i) => ({
      x: (i % 10) * STEP_X,
      y: Math.floor(i / 10) * STEP_Y,
    }));
    const spot = nearestFreeSpot({ x: 700, y: 560 }, others);
    expect(others.some((o) => invadesSpace(spot, o))).toBeFalse();
  });
});

describe('snapToNeighbors', () => {
  it('empareja con la columna y la fila cercanas y muestra las guías', () => {
    const result = snapToNeighbors({ x: 505, y: 296 }, [{ x: 500, y: 0 }, { x: 0, y: 300 }], 8);
    expect([result.x, result.y]).toEqual([500, 300]);
    expect(result.vertical).not.toBeNull();
    expect(result.horizontal).not.toBeNull();
  });

  it('ofrece la separación normal junto a una vecina de la misma fila', () => {
    const result = snapToNeighbors({ x: STEP_X + 5, y: 3 }, [{ x: 0, y: 0 }], 8);
    expect([result.x, result.y]).toEqual([STEP_X, 0]);
  });

  it('lejos de todas no mueve la mesa ni muestra guías', () => {
    expect(snapToNeighbors({ x: 700, y: 700 }, [{ x: 0, y: 0 }], 8)).toEqual({
      x: 700,
      y: 700,
      vertical: null,
      horizontal: null,
    });
  });
});
