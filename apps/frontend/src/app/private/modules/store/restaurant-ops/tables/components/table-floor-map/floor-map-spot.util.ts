/** QUI-1390 — dónde queda la mesa que enfoca el buscador. Funciones puras. */

import { FLOOR_CARD, FLOOR_DETAIL, FLOOR_FIT } from './floor-map-motion.util';
import type { FloorView } from './floor-map-travel.util';

/** Parte del mapa que se ve, sin lo que tapan el teclado o el borde de la pantalla. */
export interface FloorArea {
  width: number;
  top: number;
  bottom: number;
}

export interface FloorPanel {
  right: number;
  bottom: number;
}

/** Aire alrededor de la mesa enfocada. */
const FOCUS_GAP = 16;
/** Alto mínimo de la lista: una fila y media, para que se note que sigue. */
const LIST_MIN_HEIGHT = 74;
/** Aire mínimo cuando el teclado casi no deja espacio. */
const TIGHT_GAP = 6;

/** La mesa enfocada cabe al lado del buscador, sin pasar por debajo. */
function fitsBeside(width: number, panelRight: number): boolean {
  return width - panelRight >= FLOOR_CARD.width + FOCUS_GAP * 2;
}

/**
 * Alto disponible para la lista. Con una mesa enfocada le deja su lugar, y si
 * ni una mesa legible cabe debajo, la lista se guarda (0) hasta que haya espacio.
 */
export function searchListRoom(
  area: FloorArea,
  panel: { right: number; listTop: number },
  hasFocus: boolean,
): number {
  const room = area.bottom - panel.listTop - FOCUS_GAP;
  if (!hasFocus || fitsBeside(area.width, panel.right)) return Math.max(LIST_MIN_HEIGHT, room);
  const readable = FLOOR_CARD.height * FLOOR_DETAIL.readableZoom + FOCUS_GAP;
  if (room - readable < LIST_MIN_HEIGHT) return 0;
  return Math.max(LIST_MIN_HEIGHT, room - FLOOR_CARD.height - FOCUS_GAP);
}

/**
 * Dónde queda el centro de la mesa enfocada y con qué acercamiento: en el
 * centro de lo visible si el buscador no la tapa; si no, debajo o al lado.
 */
export function focusSpot(area: FloorArea, panel: FloorPanel): FloorView {
  const { width, height } = FLOOR_CARD;
  const centerX = area.width / 2;
  const centerY = (area.top + area.bottom) / 2;
  const clearOfPanel =
    centerX - width / 2 >= panel.right + FOCUS_GAP || centerY - height / 2 >= panel.bottom + FOCUS_GAP;
  const below = area.bottom - panel.bottom;
  const beside = !clearOfPanel && below < height + FOCUS_GAP * 2 && fitsBeside(area.width, panel.right);
  const top = clearOfPanel || beside ? area.top : panel.bottom;
  const left = beside ? panel.right : 0;
  const fitWith = (gap: number): number =>
    Math.min((area.width - left - gap * 2) / width, (area.bottom - top - gap * 2) / height);
  const { readableZoom } = FLOOR_DETAIL;
  // Sin espacio para leerla bien, se ve más pequeña pero completa.
  const fit = Math.max(fitWith(FOCUS_GAP), Math.min(readableZoom, fitWith(TIGHT_GAP)));
  return {
    x: (left + area.width) / 2,
    y: (top + area.bottom) / 2,
    zoom: Math.min(1, Math.max(FLOOR_FIT.minZoom, fit)),
  };
}
