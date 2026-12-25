/**
 * QUI-1387 — geometría del plano de mesas, sin Angular: tamaño y espacio propio
 * de cada mesa, «Alinear mesas», lugar libre más cercano y guías de arrastre.
 */

/** Geometría base de cada mesa en coordenadas del lienzo (px). */
export const TABLE_W = 150;
export const TABLE_H = 116;
/** Espacio propio alrededor de cada mesa. */
export const GRID_GAP = 24;
export const AUTO_COLS = 5;

/** Distancia mínima entre orígenes de dos mesas vecinas. */
export const STEP_X = TABLE_W + GRID_GAP;
export const STEP_Y = TABLE_H + GRID_GAP;

export interface TablePoint {
  id: number;
  x: number;
  y: number;
}

export interface XY {
  x: number;
  y: number;
}

/** Dos mesas en la misma fila (o columna) si sus centros distan hasta esto. */
const ROW_TOLERANCE = STEP_Y * 0.5;
/** Menor que medio paso, para no fundir columnas de un plano en zigzag. */
const COLUMN_TOLERANCE = STEP_X * 0.4;
/** Desde aquí una separación deja de ser «la normal» y es un pasillo. */
const AISLE_RATIO = 1.35;
/** Separaciones con menos diferencia que esta son la misma. */
const SAME_RATIO = 1.15;
const MAX_PASSES = 40;

/** ¿Las mesas se tocan o invaden el espacio propio de la otra? */
export function invadesSpace(a: XY, b: XY): boolean {
  return Math.abs(a.x - b.x) < STEP_X && Math.abs(a.y - b.y) < STEP_Y;
}

// ------------------------------------------------------------------
// Lugar libre más cercano
// ------------------------------------------------------------------

/**
 * Menor desplazamiento que deja al bloque `moving` (rígido) fuera del espacio
 * propio de todas las mesas `fixed`. Exacto: para cada altura candidata calcula
 * los tramos horizontales ocupados y toma el hueco más cercano.
 */
export function nearestFreeOffset(moving: XY[], fixed: XY[]): XY {
  if (!moving.some((m) => fixed.some((f) => invadesSpace(m, f)))) {
    return { x: 0, y: 0 };
  }
  // Nunca se empuja una mesa fuera del borde superior o izquierdo del lienzo.
  const minDx = -Math.max(0, Math.min(...moving.map((m) => m.x)));
  const minDy = -Math.max(0, Math.min(...moving.map((m) => m.y)));

  const heights = new Set<number>([0]);
  for (const m of moving) {
    for (const f of fixed) {
      heights.add(f.y - STEP_Y - m.y);
      heights.add(f.y + STEP_Y - m.y);
    }
  }
  const candidates = [...heights]
    .filter((dy) => dy >= minDy)
    .sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);

  let best: XY = { x: 0, y: 0 };
  let bestCost = Infinity;
  for (const dy of candidates) {
    if (Math.abs(dy) >= bestCost) break;
    const blocked: Array<[number, number]> = [];
    for (const m of moving) {
      for (const f of fixed) {
        if (Math.abs(m.y + dy - f.y) < STEP_Y) {
          blocked.push([f.x - STEP_X - m.x, f.x + STEP_X - m.x]);
        }
      }
    }
    const dx = nearestOutside(blocked, minDx);
    const cost = Math.hypot(dx, dy);
    if (cost < bestCost) {
      bestCost = cost;
      best = { x: dx, y: dy };
    }
  }
  return best;
}

/** Valor más cercano a 0 (y no menor que `min`) fuera de los tramos abiertos. */
function nearestOutside(blocked: Array<[number, number]>, min: number): number {
  let right = 0;
  let left = 0;
  const sorted = [...blocked].sort((a, b) => a[0] - b[0]);
  for (const [from, to] of sorted) {
    if (from < right && right < to) right = to;
  }
  sorted.sort((a, b) => b[1] - a[1]);
  for (const [from, to] of sorted) {
    if (from < left && left < to) left = from;
  }
  return left >= min && -left <= right ? left : right;
}

/** Dónde queda una mesa al soltarla: ahí mismo o en el hueco más cercano. */
export function nearestFreeSpot(point: XY, others: XY[]): XY {
  const offset = nearestFreeOffset([point], others);
  return { x: point.x + offset.x, y: point.y + offset.y };
}

// ------------------------------------------------------------------
// Guías de arrastre
// ------------------------------------------------------------------

export interface DragGuides {
  x: number;
  y: number;
  /** Líneas por el centro de las mesas emparejadas (px del lienzo). */
  vertical: { at: number; from: number; to: number } | null;
  horizontal: { at: number; from: number; to: number } | null;
}

/**
 * Atrae la mesa arrastrada a la columna o fila de una vecina, o a la separación
 * normal junto a una de su misma fila o columna, si está a `threshold` o menos.
 */
export function snapToNeighbors(
  point: XY,
  others: XY[],
  threshold: number,
): DragGuides {
  const snapAxis = (main: 'x' | 'y', cross: 'x' | 'y'): number => {
    const step = main === 'x' ? STEP_X : STEP_Y;
    const crossStep = main === 'x' ? STEP_Y : STEP_X;
    let value = point[main];
    let bestDistance = threshold;
    let bestCross = Infinity;
    for (const other of others) {
      const crossDistance = Math.abs(other[cross] - point[cross]);
      const targets =
        crossDistance < crossStep
          ? [other[main] - step, other[main], other[main] + step]
          : [other[main]];
      for (const target of targets) {
        if (target < 0) continue;
        const distance = Math.abs(target - point[main]);
        if (
          distance < bestDistance ||
          (distance === bestDistance && crossDistance < bestCross)
        ) {
          bestDistance = distance;
          bestCross = crossDistance;
          value = target;
        }
      }
    }
    return value;
  };

  const x = snapAxis('x', 'y');
  const y = snapAxis('y', 'x');
  const column = others.filter((o) => o.x === x).map((o) => o.y);
  const row = others.filter((o) => o.y === y).map((o) => o.x);
  return {
    x,
    y,
    vertical: column.length
      ? {
          at: x + TABLE_W / 2,
          from: Math.min(y, ...column),
          to: Math.max(y, ...column) + TABLE_H,
        }
      : null,
    horizontal: row.length
      ? {
          at: y + TABLE_H / 2,
          from: Math.min(x, ...row),
          to: Math.max(x, ...row) + TABLE_W,
        }
      : null,
  };
}

// ------------------------------------------------------------------
// Alinear mesas
// ------------------------------------------------------------------

/**
 * Empareja filas, columnas y separaciones de `tables` conservando su
 * distribución: cada mesa sigue en su fila y en su orden, y los pasillos y
 * grupos separados se mantienen. `fixed` son las mesas que no se alinean: no se
 * mueven y el resultado respeta su espacio.
 *
 * Es estable: alinear un resultado ya alineado devuelve las mismas posiciones.
 */
export function alignTables(
  tables: TablePoint[],
  fixed: XY[] = [],
): TablePoint[] {
  if (tables.length === 0) return [];
  let current = spreadStacks(
    tables.map((t) => ({ id: t.id, x: Math.round(t.x), y: Math.round(t.y) })),
  );
  // Emparejar puede acercar dos columnas hasta volverlas la misma, así que se
  // repite hasta que una pasada no mueve nada.
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = alignPass(current);
    const stable = next.every(
      (t, i) => t.x === current[i].x && t.y === current[i].y,
    );
    current = next;
    if (stable) break;
  }
  const offset = nearestFreeOffset(current, fixed);
  return current.map((t) => ({
    id: t.id,
    x: t.x + offset.x,
    y: t.y + offset.y,
  }));
}

/**
 * Muchas mesas exactamente en el mismo punto se abren en cuadrícula, para que no
 * formen una sola fila larguísima. Unas pocas quedan una al lado de la otra.
 */
function spreadStacks(tables: TablePoint[]): TablePoint[] {
  const keyOf = (t: XY) => `${t.x}:${t.y}`;
  const total = new Map<string, number>();
  for (const t of tables) total.set(keyOf(t), (total.get(keyOf(t)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return tables.map((t) => {
    const key = keyOf(t);
    if (total.get(key)! <= AUTO_COLS) return t;
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    return {
      id: t.id,
      x: t.x + (index % AUTO_COLS) * STEP_X,
      y: t.y + Math.floor(index / AUTO_COLS) * STEP_Y,
    };
  });
}

function alignPass(tables: TablePoint[]): TablePoint[] {
  const rowOf = groupRows(tables);
  const ys = placeRows(tables, rowOf);
  const xs = placeColumns(tables, rowOf);
  return tables.map((t, i) => ({ id: t.id, x: xs[i], y: ys[i] }));
}

/** Una está más «debajo» que «al lado» de la otra: no pueden compartir fila. */
function isStacked(a: XY, b: XY): boolean {
  return Math.abs(a.y - b.y) / STEP_Y > Math.abs(a.x - b.x) / STEP_X;
}

/** Fila de cada mesa. Primero une vecinas (filas inclinadas), luego alturas. */
function groupRows(tables: TablePoint[]): number[] {
  const groups = new Groups(tables.length, (i, j) =>
    isStacked(tables[i], tables[j]),
  );
  const links: Array<{ i: number; j: number; dy: number; dx: number }> = [];
  for (let i = 0; i < tables.length; i++) {
    for (let j = i + 1; j < tables.length; j++) {
      const dx = Math.abs(tables[i].x - tables[j].x);
      const dy = Math.abs(tables[i].y - tables[j].y);
      if (dx <= STEP_X * 1.6 && dy <= ROW_TOLERANCE) links.push({ i, j, dy, dx });
    }
  }
  links.sort((a, b) => a.dy - b.dy || a.dx - b.dx || a.i - b.i || a.j - b.j);
  for (const { i, j } of links) groups.join(i, j);
  groups.joinByDistance(
    tables.map((t) => t.y),
    ROW_TOLERANCE,
  );
  return groups.labels();
}

function placeRows(tables: TablePoint[], rowOf: number[]): number[] {
  const rows = buildTracks(
    tables.map((t) => t.y),
    rowOf,
  );
  const gaps = rows
    .slice(1)
    .map((row, i) => Math.max(STEP_Y, Math.round(row.mean - rows[i].mean)));
  const even = evenGaps(gaps);
  const result = new Array<number>(tables.length).fill(0);
  let y = Math.round(rows[0].mean);
  rows.forEach((row, i) => {
    if (i > 0) y += even.get(gaps[i - 1])!;
    for (const member of row.members) result[member] = y;
  });
  return result;
}

function placeColumns(tables: TablePoint[], rowOf: number[]): number[] {
  // Cada fila en su orden, con las encimadas ya separadas: así una columna no
  // puede invertir el orden de dos mesas vecinas.
  const rows = new Map<number, number[]>();
  rowOf.forEach((row, i) => rows.set(row, [...(rows.get(row) ?? []), i]));
  const spread = tables.map((t) => t.x);
  for (const members of rows.values()) {
    members.sort(
      (a, b) => tables[a].x - tables[b].x || tables[a].id - tables[b].id,
    );
    for (let i = 1; i < members.length; i++) {
      spread[members[i]] = Math.max(
        spread[members[i]],
        spread[members[i - 1]] + STEP_X,
      );
    }
  }

  // Una columna nunca tiene dos mesas de la misma fila.
  const groups = new Groups(tables.length, (i, j) => rowOf[i] === rowOf[j]);
  groups.joinByDistance(spread, COLUMN_TOLERANCE);
  const columns = buildTracks(spread, groups.labels());
  const columnOf = new Array<number>(tables.length).fill(0);
  columns.forEach((column, c) =>
    column.members.forEach((member) => (columnOf[member] = c)),
  );

  // Vecina de la izquierda de cada mesa dentro de su fila.
  const neighbors: Array<{ left: number; right: number; gap: number }> = [];
  for (const members of rows.values()) {
    for (let i = 1; i < members.length; i++) {
      neighbors.push({
        left: columnOf[members[i - 1]],
        right: columnOf[members[i]],
        gap: spread[members[i]] - spread[members[i - 1]],
      });
    }
  }
  const even = evenGaps(neighbors.map((n) => n.gap));
  const step = even.size ? Math.min(...even.values()) : STEP_X;
  // Si las únicas vecinas están a un pasillo de distancia, ese pasillo no sirve
  // de medida para ubicar las columnas que no tienen vecina en su fila.
  const unit = step > STEP_X * AISLE_RATIO ? STEP_X : step;

  const xs: number[] = [];
  columns.forEach((column, c) => {
    if (c === 0) {
      xs.push(Math.round(column.mean));
      return;
    }
    let x = -Infinity;
    let anchored = false;
    for (const n of neighbors) {
      if (n.right !== c) continue;
      const gap = even.get(n.gap)!;
      if (gap === step || n.left === c - 1) {
        x = Math.max(x, xs[n.left] + gap);
        anchored = true;
      } else {
        // Pasillo con columnas de otras filas en medio: ellas dan la distancia.
        x = Math.max(x, xs[n.left] + Math.min(gap, Math.round(unit * 1.5)));
      }
    }
    const distance = column.mean - columns[c - 1].mean;
    if (!anchored) {
      const gap =
        distance < unit * 0.75
          ? Math.round(unit / 2)
          : distance <= unit * AISLE_RATIO
            ? unit
            : Math.round(distance);
      x = Math.max(x, xs[c - 1] + gap);
    }
    // Una columna nunca pasa al otro lado de la anterior ni se funde con ella.
    xs.push(
      Math.max(x, xs[c - 1] + Math.min(Math.round(distance), Math.round(unit / 2))),
    );
  });
  return columnOf.map((c) => xs[c]);
}

/**
 * Agrupa separaciones parecidas y asigna a cada una la menor de su grupo. El
 * primer grupo es la separación normal; los demás son pasillos.
 */
function evenGaps(gaps: number[]): Map<number, number> {
  const result = new Map<number, number>();
  const sorted = [...new Set(gaps)].sort((a, b) => a - b);
  let start = sorted[0];
  let previous = start;
  let isNormal = true;
  for (const gap of sorted) {
    const breaks = isNormal
      ? gap > start * AISLE_RATIO && gap > previous * SAME_RATIO
      : gap > start * SAME_RATIO;
    if (breaks) {
      start = gap;
      isNormal = false;
    }
    result.set(gap, start);
    previous = gap;
  }
  return result;
}

interface Track {
  mean: number;
  members: number[];
}

/** Filas o columnas ordenadas por su posición media. */
function buildTracks(values: number[], labels: number[]): Track[] {
  const byLabel = new Map<number, number[]>();
  labels.forEach((label, i) =>
    byLabel.set(label, [...(byLabel.get(label) ?? []), i]),
  );
  return [...byLabel.values()]
    .map((members) => ({
      members,
      mean: members.reduce((sum, i) => sum + values[i], 0) / members.length,
    }))
    .sort((a, b) => a.mean - b.mean || a.members[0] - b.members[0]);
}

/** Agrupación que nunca junta dos mesas incompatibles. */
class Groups {
  private readonly members: Array<number[] | null>;
  private readonly label: number[];
  private readonly conflicts: (i: number, j: number) => boolean;

  constructor(size: number, conflicts: (i: number, j: number) => boolean) {
    this.conflicts = conflicts;
    this.members = Array.from({ length: size }, (_, i) => [i]);
    this.label = Array.from({ length: size }, (_, i) => i);
  }

  join(i: number, j: number): boolean {
    const a = this.label[i];
    const b = this.label[j];
    if (a === b) return false;
    const first = this.members[a]!;
    const second = this.members[b]!;
    if (first.some((m) => second.some((n) => this.conflicts(m, n)))) return false;
    for (const n of second) this.label[n] = a;
    first.push(...second);
    this.members[b] = null;
    return true;
  }

  /** Une los grupos más cercanos primero, hasta `tolerance` entre sus medias. */
  joinByDistance(values: number[], tolerance: number): void {
    let joined = true;
    while (joined) {
      joined = false;
      const tracks = buildTracks(values, this.label);
      const pairs: Array<{ a: number; b: number; distance: number }> = [];
      for (let i = 0; i < tracks.length; i++) {
        for (let j = i + 1; j < tracks.length; j++) {
          const distance = tracks[j].mean - tracks[i].mean;
          if (distance > tolerance) break;
          pairs.push({
            a: tracks[i].members[0],
            b: tracks[j].members[0],
            distance,
          });
        }
      }
      pairs.sort((p, q) => p.distance - q.distance);
      for (const { a, b } of pairs) {
        if (this.join(a, b)) {
          joined = true;
          break;
        }
      }
    }
  }

  labels(): number[] {
    return [...this.label];
  }
}
