import { clampPan, FLOOR_CARD, FLOOR_DETAIL, FLOOR_DRAW_SCALE, FLOOR_FIT, FLOOR_MOTION, floorDetailOf, releaseVelocity, wheelZoomFactor } from './floor-map-motion.util';

describe('floor-map-motion.util (QUI-1388)', () => {
  it('cambia de nivel solo al pasar el margen del límite', () => {
    expect(floorDetailOf(0.5)).toBe('far');
    expect(floorDetailOf(0.6)).toBe('mid');
    expect(floorDetailOf(1)).toBe('full');
    expect(floorDetailOf(0.58, 'far')).toBe('far');
    expect(floorDetailOf(0.56, 'mid')).toBe('mid');
    expect(floorDetailOf(0.65, 'full')).toBe('full');
    expect(floorDetailOf(0.63, 'full')).toBe('mid');
    // Encuadrar salta de un extremo al otro sin quedarse en el medio.
    expect(floorDetailOf(1, 'far')).toBe('full');
    expect(floorDetailOf(0.4, 'full')).toBe('far');
  });

  it('el acercamiento legible del buscador nunca cae en el nivel lejano, venga del nivel que venga', () => {
    for (const previous of [undefined, 'far', 'mid', 'full'] as const) {
      expect(floorDetailOf(FLOOR_DETAIL.readableZoom, previous)).withContext(`${previous}`).toBe('mid');
      // Ni siquiera con una centésima menos.
      expect(floorDetailOf(FLOOR_DETAIL.readableZoom - 0.01, previous)).withContext(`${previous}`).toBe('mid');
    }
  });

  it('la mesa, su separación y el plano completo crecen juntos: el salón conserva su forma', () => {
    // Medidas anteriores: mesa de 216 × 172, factor 1,44 y acercamiento mínimo de 0,15.
    const growth = FLOOR_DRAW_SCALE / 1.44;
    expect(growth).toBeCloseTo(1.3, 5);
    expect(FLOOR_CARD.width / 216).toBeCloseTo(growth, 1);
    expect(FLOOR_CARD.height / 172).toBeCloseTo(growth, 1);
    // «Encuadrar» sigue alcanzando a mostrar los salones más grandes.
    expect(FLOOR_FIT.minZoom * growth).toBeLessThanOrEqual(0.15);
  });

  it('normaliza la rueda en px, líneas y páginas, y limita cada evento', () => {
    const wheel = (deltaY: number, deltaMode = 0, ctrlKey = false) =>
      wheelZoomFactor({ deltaY, deltaMode, ctrlKey }, 600);
    expect(wheel(-100)).toBeCloseTo(Math.exp(0.3), 5);
    expect(wheel(-3, 1)).toBeCloseTo(Math.exp(3 * 32 * 0.003), 5);
    expect(wheel(-1, 2)).toBeCloseTo(Math.exp(FLOOR_MOTION.maxZoomExponent), 5);
    expect(wheel(5000)).toBeCloseTo(Math.exp(-FLOOR_MOTION.maxZoomExponent), 5);
    // El pellizco del panel táctil manda valores pequeños.
    expect(wheel(-4, 0, true)).toBeCloseTo(Math.exp(0.04), 5);
    // Acercar y alejar lo mismo vuelve al punto de partida.
    expect(wheel(-40) * wheel(40)).toBeCloseTo(1, 10);
  });

  it('solo da impulso a un arrastre soltado en movimiento, con tope', () => {
    const drag = (stepPx: number) => [0, 16, 32, 48].map((t, i) => ({ x: i * stepPx, y: 0, t }));
    expect(releaseVelocity(drag(16), 50)).toEqual({ x: 1, y: 0 });
    expect(releaseVelocity(drag(400), 50)!.x).toBeCloseTo(FLOOR_MOTION.maxGlideSpeed, 5);
    expect(releaseVelocity(drag(1), 50)).toBeNull();
    expect(releaseVelocity(drag(16), 200)).toBeNull();
    expect(releaseVelocity([], 0)).toBeNull();
    expect(releaseVelocity(drag(16).slice(0, 1), 1)).toBeNull();
  });

  it('el centro de la vista no se sale de las mesas; si caben, se mueven dentro de ella', () => {
    // Contenido de 2000 px en una vista de 400.
    expect(clampPan(-500, 0, 2000, 400)).toBe(-500);
    expect(clampPan(900, 0, 2000, 400)).toBe(200);
    expect(clampPan(-9000, 0, 2000, 400)).toBe(-1800);
    // Una mesa sola, de 100 a 200.
    expect(clampPan(999, 100, 200, 400)).toBe(200);
    expect(clampPan(-999, 100, 200, 400)).toBe(-100);
  });
});
