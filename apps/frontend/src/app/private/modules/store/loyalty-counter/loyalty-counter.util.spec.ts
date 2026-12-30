import type { LoyaltySaleResult } from './loyalty-counter.model';
import {
  hasRewardProduct,
  isCardPhone,
  isLoyaltyCardCode,
  isLoyaltyRewardCode,
  prizeText,
  reasonText,
  saleSummary,
} from './loyalty-counter.util';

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

  it('distingue un celular de un fijo o un número incompleto', () => {
    for (const phone of ['3001234567', '300 123 4567', '+57 300 123 4567', '573001234567', '+1 415 555 0100']) {
      expect(isCardPhone(phone)).withContext(phone).toBeTrue();
    }
    for (const phone of ['6012345678', '300123', '+57 601 234 5678', '', null, undefined]) {
      expect(isCardPhone(phone)).withContext(String(phone)).toBeFalse();
    }
  });

  it('resume en una línea lo que dejó la venta', () => {
    const prize = { reward_type: 'product', reward_value: null, max_discount: null, product_name: 'Hamburguesa' };
    const sale = {
      status: 'done', has_card: true, stamps: 1, reason: null, reason_facts: null,
      card: { stamps_balance: 4, stamps_required: 8 }, rewards: [],
    } as unknown as LoyaltySaleResult;
    expect(saleSummary(sale, money)).toBe('Sumó 1 sello. Tarjeta de fidelidad: 4 de 8');
    expect(saleSummary({ ...sale, rewards: [prize] } as unknown as LoyaltySaleResult, money)).toContain('Ganó: Hamburguesa gratis');
    const facts = { min_purchase: 15000, amount_per_stamp: null, last_stamp_at: null };
    expect(saleSummary({ ...sale, stamps: 0, reason: 'below_minimum', reason_facts: facts } as LoyaltySaleResult, money)).toContain(
      'No sumó: compra menor a $15.000',
    );
    expect(saleSummary({ ...sale, status: 'pending' }, money)).toBeNull();
    expect(saleSummary({ ...sale, card: null } as LoyaltySaleResult, money)).toBeNull();
  });
});
