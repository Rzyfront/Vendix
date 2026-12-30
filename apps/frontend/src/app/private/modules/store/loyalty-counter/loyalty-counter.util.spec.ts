import { hasRewardProduct, isLoyaltyCardCode, isLoyaltyRewardCode, prizeText, reasonText } from './loyalty-counter.util';

const money = (value: number) => `$${value.toLocaleString('es-CO')}`;

describe('Tarjeta de fidelidad: códigos y textos (QUI-1492)', () => {
  it('reconoce la tarjeta y ningún código de producto', () => {
    expect(isLoyaltyCardCode('VXF0123456789ABCDEF')).toBeTrue();
    expect(isLoyaltyCardCode(' vxf0123456789abcdef ')).toBeTrue();
    for (const code of ['7702001044504', 'VXF', 'VXF-100', 'VXF0123456789ABCDE', 'VXF0123456789ABCDEFG', '']) {
      expect(isLoyaltyCardCode(code)).withContext(code).toBeFalse();
    }
  });

  it('distingue el premio de un cupón', () => {
    expect(isLoyaltyRewardCode('PREMIO-ABCD2345')).toBeTrue();
    for (const code of ['PREMIO', 'PREMIO-10', 'BIENVENIDA', null, undefined]) {
      expect(isLoyaltyRewardCode(code)).toBeFalse();
    }
  });

  it('el producto del premio cuenta con su variante', () => {
    const lines = [{ product_id: 1, variant_id: 5, quantity: 1, total: 100 }];
    expect(hasRewardProduct(lines, { product_id: 1, variant_id: null })).toBeTrue();
    expect(hasRewardProduct(lines, { product_id: 1, variant_id: 6 })).toBeFalse();
    expect(hasRewardProduct([], { product_id: null, variant_id: null })).toBeTrue();
  });

  it('dice qué gana', () => {
    const prize = { reward_value: null, max_discount: null, product_name: null };
    expect(prizeText({ ...prize, reward_type: 'product', product_name: 'Hamburguesa' }, money)).toBe('Hamburguesa gratis');
    expect(prizeText({ ...prize, reward_type: 'percent', reward_value: '20.00', max_discount: '9000' }, money)).toBe(
      '20 % de descuento, hasta $9.000',
    );
    expect(prizeText({ ...prize, reward_type: 'fixed', reward_value: '5000' }, money)).toBe('$5.000 de descuento');
  });

  it('dice por qué no sumó', () => {
    const now = Date.parse('2026-12-30T15:00:00Z');
    const facts = { min_purchase: 15000, amount_per_stamp: null, last_stamp_at: '2026-12-30T12:30:00Z' };
    expect(reasonText('below_minimum', facts, money, now)).toBe('No suma: compra menor a $15.000');
    expect(reasonText('cooldown', facts, money, now)).toBe('No suma: ya sumó un sello hace 2 horas');
    expect(reasonText(null, null, money, now)).toBeNull();
  });
});
