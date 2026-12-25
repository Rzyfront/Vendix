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
    const beside = focusSpot({ width: 680, top: 0, bottom: 420 }, { right: 336, bottom: 400 });
    expect(beside.x).toBe(508);
  });

  it('con el teclado abierto la mesa cabe entera, con 1 o con muchas filas en la lista', () => {
    for (const bottom of [120, 130, 150, 180, 200, 220, 240, 266, 267, 290, 328, 400]) {
      for (const listHeight of [52, 104, 520]) {
        const area = { width: 358, top: 0, bottom };
        const panelBottom = 58 + Math.min(listHeight, searchListRoom(area, { right: 348, listTop: 58 }, true));
        const { y, zoom } = focusSpot(area, { right: 348, bottom: panelBottom });
        const half = (FLOOR_CARD.height * zoom) / 2;
        const name = `${bottom} px, lista de ${listHeight}`;
        expect(y - half).withContext(name).toBeGreaterThanOrEqual(panelBottom + 5.9);
        expect(y + half).withContext(name).toBeLessThanOrEqual(bottom - 5.9);
        // Desde 180 px la mesa se ve al menos del tamaño de siempre: 101 px de alto.
        if (bottom >= 180) expect(half * 2).withContext(name).toBeGreaterThanOrEqual(101);
      }
    }
  });

  it('la lista se guarda si no cabe junto a la mesa enfocada, y vuelve con espacio', () => {
    const panel = { right: 350, listTop: 58 };
    expect(searchListRoom({ width: 360, top: 0, bottom: 220 }, panel, true)).toBe(0);
    expect(searchListRoom({ width: 360, top: 0, bottom: 220 }, panel, false)).toBe(146);
    const area = { width: 360, top: 0, bottom: 290 };
    const room = searchListRoom(area, { right: 350, listTop: 58 }, true);
    const spot = focusSpot(area, { right: 350, bottom: 58 + room });
    const half = (FLOOR_CARD.height * spot.zoom) / 2;
    expect(half * 2).toBeGreaterThanOrEqual(103);
    expect(spot.y - half).toBeGreaterThanOrEqual(58 + room);
    expect(spot.y + half).toBeLessThanOrEqual(area.bottom);
    // Sin mesa enfocada, la lista usa todo el alto visible.
    expect(searchListRoom(area, { right: 350, listTop: 58 }, false)).toBe(216);
  });
});
