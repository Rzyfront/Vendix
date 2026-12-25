import { FLOOR_CARD } from './floor-map-motion.util';
import { focusSpot, searchListRoom } from './floor-map-spot.util';

describe('floor-map-spot.util (QUI-1390)', () => {
  it('la mesa enfocada va al centro si el buscador no la tapa; si no, debajo o al lado', () => {
    const wide = focusSpot({ width: 1200, top: 0, bottom: 600 }, { right: 336, bottom: 400 });
    expect(wide).toEqual({ x: 600, y: 300, zoom: 1 });
    // Celular: queda debajo de la lista.
    const phone = focusSpot({ width: 360, top: 0, bottom: 560 }, { right: 350, bottom: 200 });
    expect(phone).toEqual({ x: 180, y: 380, zoom: 1 });
    // Pantalla media con una lista larga: al lado.
    const beside = focusSpot({ width: 640, top: 0, bottom: 420 }, { right: 336, bottom: 400 });
    expect(beside.x).toBe(488);
  });

  it('con el teclado del celular abierto la mesa cabe entre la lista y el teclado', () => {
    const area = { width: 360, top: 0, bottom: 290 };
    const room = searchListRoom(area, { right: 350, listTop: 58 }, true);
    const spot = focusSpot(area, { right: 350, bottom: 58 + room });
    const half = (FLOOR_CARD.height * spot.zoom) / 2;
    expect(spot.zoom).toBeGreaterThanOrEqual(0.6);
    expect(spot.y - half).toBeGreaterThanOrEqual(58 + room);
    expect(spot.y + half).toBeLessThanOrEqual(area.bottom);
    // Sin mesa enfocada, la lista usa todo el alto visible.
    expect(searchListRoom(area, { right: 350, listTop: 58 }, false)).toBe(216);
  });
});
