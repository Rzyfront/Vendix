/** QUI-1390 — dónde queda la mesa que enfoca el buscador. Funciones puras. */

import { FLOOR_CARD, FLOOR_DETAIL } from './floor-map-motion.util';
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

/** La mesa enfocada cabe al lado del buscador, sin pasar por debajo. */
function fitsBeside(width: number, panelRight: number): boolean {
  return width - panelRight >= FLOOR_CARD.width + FOCUS_GAP * 2;
}

/** Alto disponible para la lista: con una mesa enfocada, le deja su lugar. */
export function searchListRoom(
  area: FloorArea,
  panel: { right: number; listTop: number },
  hasFocus: boolean,
): number {
  const room = area.bottom - panel.listTop - FOCUS_GAP;
  const card = hasFocus && !fitsBeside(area.width, panel.right) ? FLOOR_CARD.height + FOCUS_GAP : 0;
  return Math.max(LIST_MIN_HEIGHT, room - card);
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
  const fit = Math.min(
    (area.width - left - FOCUS_GAP * 2) / width,
    (area.bottom - top - FOCUS_GAP * 2) / height,
  );
  return {
    x: (left + area.width) / 2,
    y: (top + area.bottom) / 2,
    zoom: Math.min(1, Math.max(FLOOR_DETAIL.readableZoom, fit)),
  };
}
