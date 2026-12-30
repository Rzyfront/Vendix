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

  const sold = (id: number, product_id: number, line_total: number, discount: number, extra: object = {}): SoldLine => ({
    id, product_id, product_variant_id: null, quantity: 1, line_total, discount, returned: 0, ...extra,
  });
  const back = { returned: 1 };
  const prize = (discount_gross: number | null = 22_000) => ({ ...burger, max_units: 1, discount_gross });

  describe('cuándo vuelve', () => {
    it('devolver solo la limonada no lo devuelve; la hamburguesa sí', () => {
      expect(isRewardReturned([sold(1, 1, 22_000, 22_000), sold(2, 2, 8_000, 0, back)], prize())).toBe(false);
      expect(isRewardReturned([sold(1, 1, 22_000, 22_000, back), sold(2, 2, 8_000, 0)], prize())).toBe(true);
    });

    it('la línea del premio es la que quedó en $0, no otra hamburguesa pagada', () => {
      const lines = [sold(1, 1, 22_000, 0, back), sold(2, 1, 22_000, 22_000)];
      expect(rewardedLine(lines, prize())?.id).toBe(2);
      expect(isRewardReturned(lines, prize())).toBe(false);
    });

    describe('dos renglones del mismo producto a distinto precio', () => {
      /** Dos con queso y dos sencillas, descontadas como al cobrar. */
      const sale = (promotion: (total: number) => number, price = burger.final_price, extra: object = {}) => {
        const totals = [52_000, 44_000];
        const promotions = totals.map(promotion);
        const discounts = rewardDiscountByLine(
          totals.map((total, i) => line(1, total, { quantity: 2, promotion_discount: promotions[i] })),
          { ...burger, final_price: price },
          1,
        );
        return {
          given: discounts.reduce((sum, value) => sum + value, 0),
          winner: 1 + discounts.findIndex((value) => value > 0),
          lines: totals.map((total, i) =>
            sold(i + 1, 1, total, promotions[i] + discounts[i], { quantity: 2, ...extra }),
          ),
        };
      };

      it.each([
        ['sin promoción', () => 0],
        ['con promoción en las dos', (total: number) => total / 2],
        ['con promoción mayor en la que no lleva el premio', (total: number) => (total === 52_000 ? 30_000 : 0)],
        ['con promoción en la que sí lo lleva', (total: number) => (total === 44_000 ? 2_000 : 0)],
        ['con promoción de valor fijo repartida', (total: number) => (total * 60_000) / 96_000],
      ])('%s: es la que se descontó', (_name, promotion) => {
        const { lines, given, winner } = sale(promotion);
        expect(rewardedLine(lines, prize(given))?.id).toBe(winner);
        expect(rewardedLine([...lines].reverse(), prize(given))?.id).toBe(winner);
      });

      it('sigue siendo la misma si el catálogo cambia de precio después', () => {
        const { lines, given, winner } = sale((total) => total / 2, 20_000, { catalog_price: 20_000 });
        expect(rewardedLine(lines, prize(given))?.id).toBe(winner);
      });

      it('sin valor anotado usa la que tiene descuento', () => {
        expect(rewardedLine(sale(() => 0).lines, prize(null))?.id).toBe(2);
      });
    });

    it('un premio de valor vuelve cuando vuelve toda la venta', () => {
      expect(isRewardReturned([sold(1, 1, 22_000, 5_000, back), sold(2, 2, 8_000, 0)], null)).toBe(false);
      expect(isRewardReturned([sold(1, 1, 22_000, 5_000, back), sold(2, 2, 8_000, 0, back)], null)).toBe(true);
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
