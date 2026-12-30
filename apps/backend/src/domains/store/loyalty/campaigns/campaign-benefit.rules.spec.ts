import { movedTo, prizeTotal, windowProblem } from './campaign-benefit.rules';

const NOW = new Date('2027-07-05T17:00:00Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
const double = (starts: number, ends: number | null) => ({
  kind: 'double_stamp' as const, starts_at: at(starts), ends_at: ends === null ? null : at(ends), coupon_id: null,
});

describe('Beneficio de una campaña por la tarjeta (QUI-1492)', () => {
  it.each([
    [0, null, 'hasta cuándo'],
    [5, 5, 'después de empezar'],
    [0, 7 * 24 + 1, 'hasta 7 días'],
    [-10, -1, 'ya terminó'],
  ])('de %s h a %s h no sirve: %s', (starts, ends, text) => {
    expect(windowProblem(double(starts, ends), NOW)).toContain(text);
  });

  it('siete días justos sirven, y los otros beneficios no tienen horario', () => {
    expect(windowProblem(double(0, 7 * 24), NOW)).toBeNull();
    expect(windowProblem({ kind: 'early_reward', starts_at: NOW, ends_at: null, coupon_id: null }, NOW)).toBeNull();
  });

  it.each([
    ['adelantar: empieza con el envío y termina cuando se escogió', double(72, 96), 24, double(24, 96)],
    ['atrasar dentro de la vigencia: conserva el fin', double(0, 48), 24, double(24, 48)],
    ['atrasar después del fin: termina a la misma hora de otro día', double(-50, -48), 0, double(0, 24)],
    ['enviar justo al terminar: corre un día', double(0, 24), 24, double(24, 48)],
  ])('%s', (_, saved, sent, moved) => {
    expect(movedTo(saved, at(sent))).toEqual(moved);
  });

  it('adelantarla tanto que dure más de 7 días no se acepta', () => {
    expect(windowProblem(movedTo(double(72, 9 * 24), NOW), NOW)).toContain('hasta 7 días');
  });

  it('los otros beneficios también empiezan con el envío', () => {
    expect(movedTo({ kind: 'coupon', starts_at: at(-50), ends_at: null, coupon_id: 7 }, NOW)).toMatchObject({
      starts_at: NOW, coupon_id: 7,
    });
  });

  it('el costo: un sello por persona en el doble, un premio por persona en los demás', () => {
    expect(prizeTotal('double_stamp', 8_000, 10, 8)).toBe(10_000);
    expect(prizeTotal('early_reward', 8_000, 10, 8)).toBe(80_000);
    expect(prizeTotal('coupon', 3_000, 2, 1)).toBe(6_000);
    expect(prizeTotal('coupon', null, 2, 1)).toBeNull();
  });
});
