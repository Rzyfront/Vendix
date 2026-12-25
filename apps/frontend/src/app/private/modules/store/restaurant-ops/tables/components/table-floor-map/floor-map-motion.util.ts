/** QUI-1388 — movimiento y nivel de detalle del plano de mesas. Funciones puras. */

/** Todo lo ajustable del movimiento del plano, en un solo lugar. */
export const FLOOR_MOTION = {
  /** Rueda del mouse o dos dedos en el panel: acercamiento por px (antes 0.0015). */
  wheelZoomPerPx: 0.003,
  /** Pellizco en el panel táctil: llega como rueda con Ctrl y deltas muy pequeños. */
  pinchZoomPerPx: 0.01,
  /** Tope por evento, para que un mouse acelerado no salte de un extremo al otro. */
  maxZoomExponent: 0.4,
  /** Px por línea cuando el navegador mide la rueda en líneas (Firefox). */
  wheelLinePx: 32,

  /** Tramo final del arrastre con el que se mide la velocidad al soltar. */
  releaseWindowMs: 80,
  /** Si el dedo se quedó quieto este tiempo antes de soltar, no hay impulso. */
  releaseIdleMs: 50,
  /** Velocidades en px/ms: por debajo de la mínima el mapa se queda quieto. */
  minGlideSpeed: 0.2,
  maxGlideSpeed: 4,
  stopGlideSpeed: 0.02,
  /** Suavidad del frenado: recorre velocidad × este tiempo (4 px/ms ≈ 1200 px). */
  glideDecayMs: 300,
  /** Tope por cuadro, para que un tirón del equipo no haga saltar el mapa. */
  maxGlideFrameMs: 48,

  /** Pausa tras la que un gesto de rueda se da por terminado. */
  wheelIdleMs: 160,

  /** Viaje a otra vista (flechas, buscador, «Encuadrar»); la curva está en `travelEase`. */
  travelMs: 320,
  /** Pausa al escribir tras la que el buscador mueve el mapa. */
  typingIdleMs: 280,
  /** La misma pausa si coinciden varias mesas: con «1» puede faltar el «2» de la 12. */
  typingBranchIdleMs: 550,
} as const;

/** Lo que enfocan las flechas (QUI-1391). */
export const FLOOR_FOCUS = {
  /** Lo mínimo que acerca la primera flecha desde el plano completo. */
  firstStep: 1.4,
  /** Lo que acerca repetir la flecha en el borde. */
  nextStep: 1.5,
  /** Tamaño cómodo de lectura: las flechas no acercan más. */
  maxZoom: 1,
  /** Hasta este margen sobre el encuadre se considera plano completo. */
  wholeMargin: 1.15,
} as const;

/** Encuadre: aire a cada lado (arriba caben el buscador y la barra) y acercamiento mínimo. */
export const FLOOR_FIT = { paddingX: 20, paddingTop: 72, paddingBottom: 20, minZoom: 0.115 } as const;

/** Acercamiento desde el que se ve cada nivel; el margen evita el parpadeo. */
export const FLOOR_DETAIL = {
  // A más de `margin` por debajo de `readableZoom`: abrir el plano, o volver a esa
  // vista desde lejos, nunca cae en el nivel lejano por centésimas.
  midFrom: 0.57,
  fullFrom: 0.66,
  margin: 0.02,
  /** Con menos acercamiento la letra no se lee: el plano nunca abre por debajo. */
  readableZoom: 0.6,
  /** Con el teclado del celular encima, lo mínimo que se cede para ver también la lista. */
  tightZoom: 0.46,
} as const;

/** Tamaño visible de la mesa (px) con el mapa al 100 %. */
export const FLOOR_CARD = { width: 280, height: 224 } as const;

/**
 * Las posiciones se guardan en medidas lógicas (mesa de 150 × 116) y se dibujan
 * multiplicadas por este factor; al arrastrar se divide. Así un plano guardado
 * conserva su forma y su separación. Toda medida lógica que se pinte lo usa.
 * Va con `FLOOR_CARD`: si cambia uno, el otro cambia en la misma proporción.
 */
export const FLOOR_DRAW_SCALE = 1.872;

/** `far`: nombre, valor y estado, en grande. `mid`: más tiempo y cliente. `full`: todo. */
export type FloorDetail = 'far' | 'mid' | 'full';

const LEVELS: readonly FloorDetail[] = ['far', 'mid', 'full'];

/** Nivel de detalle; cerca de un límite conserva el que ya se veía. */
export function floorDetailOf(zoom: number, previous?: FloorDetail): FloorDetail {
  const levelAt = (z: number): number =>
    z >= FLOOR_DETAIL.fullFrom ? 2 : z >= FLOOR_DETAIL.midFrom ? 1 : 0;
  if (!previous) return LEVELS[levelAt(zoom)];
  const current = LEVELS.indexOf(previous);
  const up = levelAt(zoom - FLOOR_DETAIL.margin);
  const down = levelAt(zoom + FLOOR_DETAIL.margin);
  return LEVELS[up > current ? up : down < current ? down : current];
}

/** Factor de acercamiento de un evento de rueda, sea mouse o panel táctil. */
export function wheelZoomFactor(
  ev: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>,
  pageHeight: number,
): number {
  const unit = ev.deltaMode === 1 ? FLOOR_MOTION.wheelLinePx : ev.deltaMode === 2 ? pageHeight : 1;
  const perPx = ev.ctrlKey ? FLOOR_MOTION.pinchZoomPerPx : FLOOR_MOTION.wheelZoomPerPx;
  const max = FLOOR_MOTION.maxZoomExponent;
  return Math.exp(Math.max(-max, Math.min(max, -ev.deltaY * unit * perPx)));
}

export interface PanSample {
  x: number;
  y: number;
  t: number;
}

/** Velocidad (px/ms) con la que se soltó el mapa; `null` si no lleva impulso. */
export function releaseVelocity(
  samples: readonly PanSample[],
  now: number,
): { x: number; y: number } | null {
  const last = samples[samples.length - 1];
  if (!last || now - last.t > FLOOR_MOTION.releaseIdleMs) return null;
  const first = samples.find((s) => last.t - s.t <= FLOOR_MOTION.releaseWindowMs);
  if (!first || first === last || last.t <= first.t) return null;
  const x = (last.x - first.x) / (last.t - first.t);
  const y = (last.y - first.y) / (last.t - first.t);
  const speed = Math.hypot(x, y);
  if (speed < FLOOR_MOTION.minGlideSpeed) return null;
  const limit = Math.min(1, FLOOR_MOTION.maxGlideSpeed / speed);
  return { x: x * limit, y: y * limit };
}

export interface FloorBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Límite del desplazamiento en un eje: el centro de la vista no se sale de las
 * mesas, y si todas caben pueden quedar en cualquier parte de la vista.
 * `from` y `to` son los bordes del contenido ya acercado.
 */
export function clampPan(pan: number, from: number, to: number, view: number): number {
  const min = Math.min(view / 2 - to, -from);
  const max = Math.max(view / 2 - from, view - to);
  return Math.min(max, Math.max(min, pan));
}

/**
 * Lo mismo cuando la vista de partida ya pasaba el límite por `excess` px (el
 * buscador baja la mesa para que la lista no la tape): no salta al límite, solo
 * deja de alejarse de él.
 */
export function easePan(pan: number, limited: number, excess: number): number {
  return limited + Math.min(Math.max(excess, 0), Math.max(Math.min(excess, 0), pan - limited));
}
