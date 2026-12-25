/** QUI-1391 — qué parte del salón enfoca cada flecha. Funciones puras. */

import { FLOOR_CARD, FLOOR_FIT, FLOOR_FOCUS } from './floor-map-motion.util';
import { type FloorView, sameView } from './floor-map-travel.util';

export type FloorDirection = 'up' | 'down' | 'left' | 'right';

/** Centro de una mesa en el plano dibujado, sin acercamiento. */
export interface FloorPoint {
  x: number;
  y: number;
}

export interface FloorSize {
  width: number;
  height: number;
}

/** Lo que hizo la última flecha. */
export interface FloorStep {
  direction: FloorDirection;
  from: FloorView;
  to: FloorView;
}

type Axis = 'x' | 'y';

const axisOf = (direction: FloorDirection): Axis => (direction === 'left' || direction === 'right' ? 'x' : 'y');

const CARD: Record<Axis, number> = { x: FLOOR_CARD.width, y: FLOOR_CARD.height };
/** Margen de redondeo, en medidas del plano. */
const EPSILON = 1;

const spanOf = (tables: readonly FloorPoint[], axis: Axis): number => {
  const at = tables.map((t) => t[axis]);
  return Math.max(...at) - Math.min(...at) + CARD[axis];
};

const middleOf = (tables: readonly FloorPoint[], axis: Axis): number => {
  const at = tables.map((t) => t[axis]);
  return (Math.max(...at) + Math.min(...at)) / 2;
};

const roomOf = (size: FloorSize, axis: Axis): number =>
  Math.max(1, axis === 'x' ? size.width - FLOOR_FIT.paddingX * 2 : size.height - FLOOR_FIT.paddingTop - FLOOR_FIT.paddingBottom);

/** Centro del espacio libre de la pantalla: ahí quedan las mesas enfocadas. */
const screenMiddle = (size: FloorSize): FloorPoint => ({
  x: size.width / 2,
  y: (size.height + FLOOR_FIT.paddingTop - FLOOR_FIT.paddingBottom) / 2,
});

/** Acercamiento con el que ese tamaño cabe completo, sin tope. */
const fitSpan = (span: FloorSize, size: FloorSize): number =>
  Math.min(roomOf(size, 'x') / span.width, roomOf(size, 'y') / span.height);

const fitOf = (tables: readonly FloorPoint[], size: FloorSize): number =>
  fitSpan({ width: spanOf(tables, 'x'), height: spanOf(tables, 'y') }, size);

/** Acercamiento de «Encuadrar» para lo que ocupan las mesas, sin alejar más que `minZoom`. */
export function frameZoom(span: FloorSize, size: FloorSize, minZoom: number): number {
  return Math.max(minZoom, Math.min(1, fitSpan(span, size)));
}

/** Acercamiento del plano completo, el mismo de «Encuadrar». */
export function wholeFloorZoom(tables: readonly FloorPoint[], size: FloorSize): number {
  return frameZoom({ width: spanOf(tables, 'x'), height: spanOf(tables, 'y') }, size, FLOOR_FIT.minZoom);
}

/**
 * Dónde partir las mesas ya ordenadas: donde las dos partes ocupan menos, sin
 * contar el vacío entre ellas. No separa mesas de una misma fila algo torcida.
 */
function cutOf(sorted: readonly FloorPoint[], axis: Axis): number | null {
  const last = sorted.length - 1;
  const best = (minGap: number): number | null => {
    let cut: number | null = null;
    let size = Infinity;
    let uneven = Infinity;
    for (let i = 1; i <= last; i++) {
      if (sorted[i][axis] - sorted[i - 1][axis] < minGap) continue;
      const larger = Math.max(
        sorted[i - 1][axis] - sorted[0][axis],
        sorted[last][axis] - sorted[i][axis],
      );
      const difference = Math.abs(sorted.length - 2 * i);
      if (larger < size - EPSILON || (larger < size + EPSILON && difference < uneven)) {
        cut = i;
        size = larger;
        uneven = difference;
      }
    }
    return cut;
  };
  // Mesas en escalera, sin filas claras: se parte igual si ocupan más de dos.
  return best(CARD[axis] / 2) ?? (spanOf(sorted, axis) > CARD[axis] * 2 ? best(EPSILON) : null);
}

/**
 * Partes del salón en un eje, en orden: primero mitades y, si una mitad no cabe
 * en `reach`, mitades de ella.
 */
function partsOf(tables: readonly FloorPoint[], axis: Axis, reach: number): FloorPoint[][] {
  const sorted = [...tables].sort((a, b) => a[axis] - b[axis]);
  const split = (part: FloorPoint[], force: boolean): FloorPoint[][] => {
    if (!force && spanOf(part, axis) <= reach + EPSILON) return [part];
    const cut = cutOf(part, axis);
    return cut === null ? [part] : [...split(part.slice(0, cut), false), ...split(part.slice(cut), false)];
  };
  return split(sorted, true);
}

/** Mesas que se ven completas en un eje con el centro de la vista en `center`. */
const visibleAround = (tables: readonly FloorPoint[], axis: Axis, center: number, reach: number): FloorPoint[] =>
  tables.filter((t) => Math.abs(t[axis] - center) + CARD[axis] / 2 <= reach / 2 + EPSILON);

/**
 * Vista a la que lleva una flecha, a partir de lo que se está viendo.
 *
 *  - Plano completo: acerca a esa mitad, siempre de forma notoria. Si se arrastró y
 *    ya no se ven todas, conserva en el otro eje las mesas que se están viendo.
 *  - Ya acercado: pasa a la parte siguiente con el mismo acercamiento. Si en ese
 *    eje aún no se había elegido lado, ajusta el acercamiento a la esquina.
 *  - En el borde: un paso más cerca, hasta un tamaño cómodo.
 *
 * El otro eje conserva su centro, siempre sobre mesas. `null` si no hay mesas.
 *
 * `previous` es la flecha anterior: si esta es su contraria, o si por falta de mesas
 * aquella ya cambió de franja en este eje (→ que salta a la fila de arriba), se
 * conserva el acercamiento. Repetir la misma nunca mueve el mapa hacia atrás.
 */
export function focusFloorPart(
  tables: readonly FloorPoint[],
  view: FloorView,
  size: FloorSize,
  direction: FloorDirection,
  previous: FloorStep | null = null,
): FloorView | null {
  if (tables.length === 0) return null;
  const axis = axisOf(direction);
  const cross: Axis = axis === 'x' ? 'y' : 'x';
  const forward = direction === 'right' || direction === 'down';
  const middle = screenMiddle(size);
  const reach = (on: Axis, zoom: number): number => roomOf(size, on) / zoom;
  // El mismo corte de todo el salón cuando también parte la franja: así la flecha
  // contraria llega al otro borde aunque una fila esté algo torcida o incompleta.
  const partsIn = (set: readonly FloorPoint[], limit: number): FloorPoint[][] => {
    const shared = partsOf(tables, axis, limit)
      .map((part) => part.filter((t) => set.includes(t)))
      .filter((part) => part.length > 0);
    return shared.length > 1 ? shared : partsOf(set, axis, limit);
  };
  const last = (parts: FloorPoint[][]): FloorPoint[] => parts[forward ? parts.length - 1 : 0];
  const whole = wholeFloorZoom(tables, size);
  const closest = Math.max(FLOOR_FOCUS.maxZoom, whole * FLOOR_FOCUS.firstStep);

  const lookAt = (part: readonly FloorPoint[], zoom: number, keep: number): FloorView => {
    let shown = part;
    if (spanOf(part, cross) > reach(cross, zoom) + EPSILON) {
      shown = visibleAround(part, cross, keep, reach(cross, zoom));
      if (shown.length === 0) {
        const nearest = part.reduce((a, b) => (Math.abs(b[cross] - keep) < Math.abs(a[cross] - keep) ? b : a));
        shown = [nearest, ...visibleAround(part, cross, nearest[cross], reach(cross, zoom))];
      }
    }
    const at = { [axis]: middleOf(part, axis), [cross]: middleOf(shown, cross) } as Record<Axis, number>;
    return { x: middle.x - at.x * zoom, y: middle.y - at.y * zoom, zoom };
  };

  const isWhole = (from: FloorView): boolean => from.zoom <= whole * FLOOR_FOCUS.wholeMargin;
  // Con el acercamiento del plano completo: la mitad del salón o, si al arrastrarlo
  // quedaron mesas por fuera, la mitad de las que se ven.
  const crossKeep = (from: FloorView): number => {
    const seenIn = (set: readonly FloorPoint[], on: Axis): FloorPoint[] =>
      set.filter((t) => {
        const at = t[on] * from.zoom + from[on];
        const half = (CARD[on] / 2) * from.zoom - EPSILON;
        return at - half >= 0 && at + half <= (on === 'x' ? size.width : size.height);
      });
    const across = seenIn(tables, cross);
    if (across.length === tables.length) return middleOf(tables, cross);
    const seen = seenIn(across, axis);
    return seen.length > 0 ? middleOf(seen, cross) : (middle[cross] - from[cross]) / from.zoom;
  };

  if (isWhole(view)) {
    const halves = partsOf(tables, axis, Infinity);
    const fit = Math.min(...halves.map((half) => fitOf(half, size)));
    const zoom = Math.min(closest, Math.max(whole * FLOOR_FOCUS.firstStep, fit));
    return lookAt(last(partsOf(tables, axis, reach(axis, zoom))), zoom, crossKeep(view));
  }

  const center: Record<Axis, number> = {
    x: (middle.x - view.x) / view.zoom,
    y: (middle.y - view.y) / view.zoom,
  };
  const slack = CARD[axis] * 0.4;
  const follows = !!previous && sameView(previous.to, view);
  const strayed =
    follows &&
    axisOf(previous.direction) === cross &&
    !isWhole(previous.from) &&
    Math.abs(center[axis] - (middle[axis] - previous.from[axis]) / previous.from.zoom) > slack;
  // La contraria inmediata siempre conserva el acercamiento.
  const reversed = follows && axisOf(previous.direction) === axis && previous.direction !== direction;
  const repeated = follows && previous.direction === direction;
  const keepsZoom = strayed || reversed;
  if (reversed) {
    // Si la anterior enfocó una mitad de todo el salón, la contraria va a la otra
    // mitad completa, aunque quede en diagonal y no comparta filas ni columnas.
    const halves = partsOf(tables, axis, reach(axis, view.zoom));
    if (halves.length === 2) {
      const [here, there] = forward ? halves : [halves[1], halves[0]];
      const keep = isWhole(previous.from) ? crossKeep(previous.from) : middleOf(tables, cross);
      if (sameView(view, lookAt(here, view.zoom, keep))) return lookAt(there, view.zoom, keep);
    }
  }
  const isAhead = (part: readonly FloorPoint[]): boolean =>
    (middleOf(part, axis) - center[axis]) * (forward ? 1 : -1) > slack;
  const nextOf = (set: readonly FloorPoint[]): FloorPoint[] | undefined => {
    const parts = partsIn(set, reach(axis, view.zoom));
    return (forward ? parts : parts.reverse()).find(isAhead);
  };

  // Las mesas de la franja que se está viendo: arriba y luego derecha es la
  // esquina de arriba a la derecha, aunque abajo haya otras más a la derecha.
  const visible = visibleAround(tables, cross, center[cross], reach(cross, view.zoom));
  // Con el mapa entre franjas cuenta también la mesa algo cortada: basta su centro.
  const near = tables.filter((t) => Math.abs(t[cross] - center[cross]) <= reach(cross, view.zoom) / 2 + EPSILON);
  const band =
    partsOf(tables, cross, reach(cross, view.zoom)).find(
      (part) => Math.abs(middleOf(part, cross) - center[cross]) <= CARD[cross] * 0.1,
    ) ?? (near.length > 0 ? near : tables);

  const next = nextOf(band);
  if (next) {
    const halves = partsIn(band, Infinity);
    // Si faltan mesas, el centro de la franja no es el de la mitad del salón: estar
    // sobre esa mitad ya es haber elegido lado, y la contraria no debe acercar.
    const onHalf = partsOf(tables, axis, Infinity).some((half) => Math.abs(middleOf(half, axis) - center[axis]) <= slack);
    const undecided =
      !keepsZoom &&
      !onHalf &&
      halves.length === 2 &&
      halves.every((half) => spanOf(half, axis) <= reach(axis, view.zoom) + EPSILON) &&
      middleOf(halves[0], axis) < center[axis] - slack &&
      middleOf(halves[1], axis) > center[axis] + slack;
    if (!undecided) return lookAt(next, view.zoom, center[cross]);
    const fit = Math.min(closest, ...halves.map((half) => fitOf(half, size)));
    return lookAt(last(halves), Math.max(view.zoom, fit), center[cross]);
  }

  // En la franja no hay más mesas hacia ese lado, pero en otra sí: va a ellas y
  // toma su altura, para no quedar mirando el hueco. Si ya se ven, es el borde.
  const sign = forward ? 1 : -1;
  const seen = visibleAround(visible, axis, center[axis], reach(axis, view.zoom));
  const ahead = tables.filter((t) => (t[axis] - center[axis]) * sign > slack);
  if (ahead.some((t) => !seen.includes(t))) {
    // Con el corte de todo el salón: un grupo que cabe completo no se separa.
    const groups = partsOf(tables, axis, reach(axis, view.zoom))
      .map((part) => part.filter((t) => ahead.includes(t)))
      .filter((part) => part.length > 0);
    return lookAt(groups[forward ? 0 : groups.length - 1], view.zoom, center[cross]);
  }

  // Con una sola fila no hay otro lado que acercar: se queda donde está.
  const hasSides = partsOf(tables, axis, Infinity).length > 1;
  const zoom = hasSides && !keepsZoom ? Math.max(view.zoom, Math.min(closest, view.zoom * FLOOR_FOCUS.nextStep)) : view.zoom;
  // Ya en el borde y en el tope: repetir la flecha no lo mueve ni un poco.
  if (repeated && zoom === view.zoom) return view;
  const edge = last(partsIn(band, reach(axis, zoom)));
  if ((middleOf(edge, axis) - center[axis]) * sign >= -EPSILON) return lookAt(edge, zoom, center[cross]);
  // Repetir la flecha nunca devuelve el mapa: acerca sin perder el lado ganado,
  // o se queda si así no cabría ninguna mesa. Si a mano se dejó el mapa fuera de
  // las mesas, vuelve a ellas.
  const kept = visibleAround(band, axis, center[axis], reach(axis, zoom));
  if (kept.length === 0) return seen.length > 0 || repeated ? view : lookAt(edge, zoom, center[cross]);
  return { ...lookAt(kept, zoom, center[cross]), [axis]: middle[axis] - center[axis] * zoom };
}
