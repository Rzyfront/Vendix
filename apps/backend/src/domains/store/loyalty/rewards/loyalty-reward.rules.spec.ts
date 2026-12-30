import {
  isRewardReturned,
  releasedRewardExpiry,
  rewardDiscountByLine,
  rewardedLine,
  type SoldLine,
} from './loyalty-reward.rules';

/** QUI-1492 — cuánto descuenta el premio, en qué línea, y cuándo vuelve a la tarjeta. */
describe('Reglas del premio de fidelidad (QUI-1492)', () => {
  const burger = { product_id: 1, variant_id: null, final_price: 22_000 };
  const line = (product_id: number, line_total: number, extra: object = {}) => ({
    product_id, variant_id: null, quantity: 1, line_total, ...extra,
  });

  describe('cuánto descuenta', () => {
    it.each([
      ['hamburguesa y limonada', [line(1, 22_000), line(2, 8_000)], [22_000, 0]],
      ['tres hamburguesas: una', [line(1, 66_000, { quantity: 3 })], [22_000]],
      ['dos líneas iguales: una sola', [line(1, 22_000), line(1, 22_000)], [22_000, 0]],
      ['los adicionales se pagan', [line(1, 25_000)], [22_000]],
      ['después de su promoción', [line(1, 22_000, { promotion_discount: 4_400 })], [17_600]],
      ['otro producto: nada', [line(2, 8_000)], [0]],
      ['más barata que el catálogo: lo que vale', [line(1, 15_000)], [15_000]],
      ['por peso cuenta como una unidad', [line(1, 11_000, { quantity: 0.5, weight: 0.5 })], [11_000]],
    ])('%s', (_name, lines, expected) => {
      expect(rewardDiscountByLine(lines, burger, 1)).toEqual(expected);
    });

    it('solo cubre la variante prometida', () => {
      const double = { ...burger, variant_id: 9 };
      expect(
        rewardDiscountByLine([line(1, 22_000, { variant_id: 8 }), line(1, 22_000, { variant_id: 9 })], double, 1),
      ).toEqual([0, 22_000]);
    });
  });

  const sold = (id: number, product_id: number, total: number, discount: number, returned = 0): SoldLine => ({
    id, product_id, product_variant_id: null, quantity: 1, final_unit_price: total, total_price: total,
    discount_amount: discount, returned,
  });

  describe('cuándo vuelve', () => {
    it('devolver solo la limonada no lo devuelve; la hamburguesa sí', () => {
      expect(isRewardReturned([sold(1, 1, 22_000, 22_000), sold(2, 2, 8_000, 0, 1)], burger)).toBe(false);
      expect(isRewardReturned([sold(1, 1, 22_000, 22_000, 1), sold(2, 2, 8_000, 0)], burger)).toBe(true);
    });

    it('la línea del premio es la que quedó en $0, no otra hamburguesa pagada', () => {
      const lines = [sold(1, 1, 22_000, 0, 1), sold(2, 1, 22_000, 22_000)];
      expect(rewardedLine(lines, burger)?.id).toBe(2);
      expect(isRewardReturned(lines, burger)).toBe(false);
    });

    it('un premio de valor vuelve cuando vuelve toda la venta', () => {
      expect(isRewardReturned([sold(1, 1, 22_000, 5_000, 1), sold(2, 2, 8_000, 0)], null)).toBe(false);
      expect(isRewardReturned([sold(1, 1, 22_000, 5_000, 1), sold(2, 2, 8_000, 0, 1)], null)).toBe(true);
    });

    it('le queda su vencimiento o una semana, lo que sea más tarde', () => {
      const now = new Date('2026-06-10T00:00:00Z');
      const far = new Date('2026-07-10T00:00:00Z');
      expect(releasedRewardExpiry(far, now)).toEqual(far);
      expect(releasedRewardExpiry(new Date('2026-06-01T00:00:00Z'), now)).toEqual(new Date('2026-06-17T00:00:00Z'));
      expect(releasedRewardExpiry(null, now)).toBeNull();
    });
  });
});
