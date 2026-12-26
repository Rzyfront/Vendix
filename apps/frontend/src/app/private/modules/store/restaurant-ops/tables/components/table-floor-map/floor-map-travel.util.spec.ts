import { FLOOR_MOTION } from './floor-map-motion.util';
import { FloorTravel, travelEase } from './floor-map-travel.util';

describe('floor-map-travel.util (QUI-1391)', () => {
  const at = (x: number, y = 0, zoom = 1) => ({ x, y, zoom });

  it('arranca enseguida, frena suave y nunca se pasa', () => {
    expect(travelEase(0)).toBe(0);
    expect(travelEase(1)).toBe(1);
    expect(travelEase(0.25)).toBeGreaterThan(0.3);
    expect(1 - travelEase(0.9)).toBeLessThan(0.001);
    for (let p = 0.01; p <= 1; p += 0.01) expect(travelEase(p)).toBeGreaterThanOrEqual(travelEase(p - 0.01));
  });

  it('llega exacto al destino en el tiempo previsto', () => {
    const travel = new FloorTravel();
    travel.start(at(0), at(100, 50, 2));
    expect(travel.current()).toEqual(at(0));
    travel.advance(FLOOR_MOTION.travelMs - 1);
    expect(travel.active).toBeTrue();
    expect(travel.advance(1)).toEqual(at(100, 50, 2));
    expect(travel.active).toBeFalse();
  });

  it('al cambiar de rumbo conserva posición y velocidad, y termina en el último destino', () => {
    const travel = new FloorTravel();
    travel.start(at(0), at(1000));
    const a = travel.advance(80).x;
    const b = travel.advance(4).x;
    travel.start(at(-999), at(1000, 600));
    expect(travel.current()).toEqual(at(b));
    const c = travel.advance(4);
    // Sigue casi a la misma velocidad: ni frena en seco ni salta.
    expect(Math.abs(c.x - b - (b - a))).toBeLessThan(2);
    expect(c.y).toBeGreaterThan(0);
    expect(c.y).toBeLessThan(5);
    expect(travel.advance(FLOOR_MOTION.travelMs)).toEqual(at(1000, 600));
  });

  it('devolverse a mitad de camino no rebota más allá del inicio', () => {
    const travel = new FloorTravel();
    travel.start(at(0), at(1000));
    travel.advance(100);
    travel.start(at(0), at(0));
    while (travel.active) {
      const { x } = travel.advance(8);
      expect(x).toBeGreaterThanOrEqual(-0.001);
      expect(x).toBeLessThanOrEqual(1000);
    }
  });
});
