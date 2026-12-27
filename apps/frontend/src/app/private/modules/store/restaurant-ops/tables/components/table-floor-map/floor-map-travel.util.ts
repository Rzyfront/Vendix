/** QUI-1391 — viaje animado del plano: lo usan las flechas, «Encuadrar» y quien enfoque una mesa. */

import { FLOOR_MOTION } from './floor-map-motion.util';

/** Lo que se ve del plano: desplazamiento en px de pantalla y acercamiento. */
export interface FloorView {
  x: number;
  y: number;
  zoom: number;
}

/** Avance del viaje (0 a 1): arranca enseguida, frena suave y nunca se pasa. */
export function travelEase(progress: number): number {
  const p = Math.min(1, Math.max(0, progress));
  return 1 - (1 - p) ** 4 * (1 + 4 * p);
}

export function sameView(a: FloorView, b: FloorView): boolean {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.zoom - b.zoom) < 0.001;
}

/**
 * Cada cambio de rumbo es un tramo que se suma a los que siguen en curso. Así el
 * mapa gira sin saltos de posición ni de velocidad, y llega a tiempo al último destino.
 */
export class FloorTravel {
  private legs: Array<{ x: number; y: number; zoom: number; elapsed: number }> = [];
  private target: FloorView = { x: 0, y: 0, zoom: 1 };

  get active(): boolean {
    return this.legs.length > 0;
  }

  /** `from` solo cuenta si el mapa está quieto; en viaje sale de donde va. */
  start(from: FloorView, to: FloorView): void {
    const base = this.active ? this.target : from;
    this.legs.push({ x: to.x - base.x, y: to.y - base.y, zoom: to.zoom - base.zoom, elapsed: 0 });
    this.target = to;
  }

  /** Avanza `ms` y devuelve lo que se ve en ese instante. */
  advance(ms: number): FloorView {
    for (const leg of this.legs) leg.elapsed += ms;
    this.legs = this.legs.filter((leg) => leg.elapsed < FLOOR_MOTION.travelMs);
    return this.current();
  }

  current(): FloorView {
    const view = { ...this.target };
    for (const leg of this.legs) {
      const left = 1 - travelEase(leg.elapsed / FLOOR_MOTION.travelMs);
      view.x -= leg.x * left;
      view.y -= leg.y * left;
      view.zoom -= leg.zoom * left;
    }
    return view;
  }

  stop(): void {
    this.legs = [];
  }
}
