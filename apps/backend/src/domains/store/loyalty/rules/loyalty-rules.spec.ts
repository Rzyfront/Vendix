import { cardExpiresAt, expiredCorrection, expiredFromSale, nextCardStep, rewardExpiresAt } from './card-cycle';
import type { LoyaltyEarnRules, LoyaltySaleFacts, LoyaltySaleLine } from './loyalty-rules.types';
import { qualifyingAmount, qualifyingUnits } from './sale-base';
import { type LoyaltyEarnContext, owedStamps } from './sale-stamps';

/** Programa de los ejemplos (plan §4.5): 8 sellos, mínima $15.000, espera 4 horas. */
const PROGRAM: LoyaltyEarnRules = {
  earn_mode: 'purchase',
  min_purchase: 15_000,
  amount_per_stamp: null,
  max_stamps_per_sale: 1,
  cooldown_minutes: 240,
};
const REQUIRED = 8;
const NOON = new Date('2027-07-05T17:00:00Z');
const at = (hours: number) => new Date(NOON.getTime() + hours * 3_600_000);

const line = (net_amount: number, over: Partial<LoyaltySaleLine> = {}): LoyaltySaleLine => ({
  quantity: 1, net_amount, refunded_quantity: 0, refunded_amount: 0, reward_units: 0, earns: false,
  ...over,
});
const returned = (net_amount: number) => line(net_amount, { refunded_quantity: 1, refunded_amount: net_amount });
const sale = (lines: LoyaltySaleLine[], over: Partial<LoyaltySaleFacts> = {}): LoyaltySaleFacts => ({
  void: false, balance_due: 0, paid_at: NOON, lines, undelivered_amount: 0, ...over,
});
const owed = (
  facts: LoyaltySaleFacts,
  rules: Partial<LoyaltyEarnRules> = {},
  context: Partial<LoyaltyEarnContext> = {},
) =>
  owedStamps(facts, { type: 'order', id: 2 }, { ...PROGRAM, ...rules }, {
    stamped: [], multiplier: 1, card_full: false, ...context,
  });
const result = (stamps: number, reason: string | null = null) => expect.objectContaining({ stamps, reason });

/** La tarjeta con sus premios, con la misma regla que usa el libro. */
function settle(balance: number, unused_rewards: number) {
  for (;;) {
    const step = nextCardStep({
      balance, stamps_required: REQUIRED, card_full: false, has_unused_reward: unused_rewards > 0,
    });
    if (!step) return { balance, unused_rewards };
    balance += step === 'complete' ? -REQUIRED : REQUIRED;
    unused_rewards += step === 'complete' ? 1 : -1;
  }
}

describe('Reglas de los sellos (QUI-1492) — los 14 ejemplos del plan', () => {
  const BURGER = 22_000;
  const LEMONADE = 8_000;

  it('1 · hamburguesa $22.000 + limonada $8.000: 1 sello', () => {
    expect(owed(sale([line(BURGER), line(LEMONADE)]))).toEqual({
      stamps: 1, reason: null, qualifying_amount: 30_000,
    });
  });

  it('2 · compra de $12.000: nada, menor a $15.000', () => {
    expect(owed(sale([line(12_000)]))).toEqual(result(0, 'below_minimum'));
  });

  it('3 · $30.000 a las 12:00 y $25.000 a las 14:00: 1 y 0', () => {
    const first = { source: { type: 'order' as const, id: 1 }, paid_at: NOON };
    expect(owed(sale([line(30_000)]))).toEqual(result(1));
    const second = sale([line(25_000)], { paid_at: at(2) });
    expect(owed(second, {}, { stamped: [first] })).toEqual(result(0, 'cooldown'));
    expect(owed({ ...second, paid_at: at(4) }, {}, { stamped: [first] })).toEqual(result(1));
  });

  it('4 · $30.000 en dos pagos: 1, no 2', () => {
    expect(owed(sale([line(30_000)], { balance_due: 10_000 }))).toEqual(result(0, 'not_paid'));
    expect(owed(sale([line(30_000)]))).toEqual(result(1));
  });

  it('5 · crédito de $100.000: el sello llega con el último abono', () => {
    const debts = [100_000, 60_000, 20_000, 0];
    expect(debts.map((balance_due) => owed(sale([line(100_000)], { balance_due })).stamps)).toEqual([0, 0, 0, 1]);
  });

  it('6 · devuelven la limonada: quedan $22.000 y se conserva', () => {
    expect(owed(sale([line(BURGER), returned(LEMONADE)]))).toEqual({
      stamps: 1, reason: null, qualifying_amount: 22_000,
    });
  });

  it('7 · devuelven la hamburguesa: quedan $8.000 y se pierde', () => {
    expect(owed(sale([returned(BURGER), line(LEMONADE)]))).toEqual({
      stamps: 0, reason: 'below_minimum', qualifying_amount: 8_000,
    });
  });

  it('8 · productos por $14.000 y envío de $6.000: el envío no cuenta', () => {
    expect(owed(sale([line(14_000)]))).toEqual(result(0, 'below_minimum'));
  });

  it('9 · $18.000 con cupón de $4.000: base de $14.000', () => {
    expect(owed(sale([line(14_000)]))).toEqual({
      stamps: 0, reason: 'below_minimum', qualifying_amount: 14_000,
    });
  });

  it('10 · 1 por cada $20.000: $65.000 da 3 y devolver $30.000 deja 1', () => {
    const rules = { earn_mode: 'amount' as const, amount_per_stamp: 20_000, max_stamps_per_sale: 10 };
    expect(owed(sale([line(65_000)]), rules)).toEqual(result(3));
    const partly = sale([line(65_000, { quantity: 13, refunded_quantity: 6, refunded_amount: 30_000 })]);
    expect(owed(partly, rules)).toEqual({ stamps: 1, reason: null, qualifying_amount: 35_000 });
  });

  it('11 · 7 de 8 y una compra: premio y tarjeta nueva en 0', () => {
    expect(settle(7 + 1, 0)).toEqual({ balance: 0, unused_rewards: 1 });
  });

  it('12 · anulan esa compra sin usar el premio: vuelve a 7 de 8', () => {
    expect(settle(0 - 1, 1)).toEqual({ balance: 7, unused_rewards: 0 });
  });

  it('13 · la anulan con el premio usado: queda en −1', () => {
    expect(settle(0 - 1, 0)).toEqual({ balance: -1, unused_rewards: 0 });
  });

  it('14 · doble sello: 2', () => {
    expect(owed(sale([line(30_000)]), {}, { multiplier: 2 })).toEqual(result(2));
  });
});

describe('Reglas de los sellos — casos límite', () => {
  it('una venta en $0, anulada o sin pagar no da sello aunque no haya mínima', () => {
    const rules = { min_purchase: 0 };
    expect(owed(sale([line(0)], { paid_at: null }), rules)).toEqual(result(0, 'zero_sale'));
    expect(owed(sale([line(30_000)], { void: true }), rules)).toEqual(result(0, 'sale_void'));
    expect(owed(sale([line(30_000)], { paid_at: null }), rules)).toEqual(result(0, 'not_paid'));
  });

  it('un centavo de redondeo no cuesta el sello, cien pesos sí', () => {
    expect(owed(sale([line(14_999.99)]))).toEqual(result(1));
    expect(owed(sale([line(14_900)]))).toEqual(result(0, 'below_minimum'));
    const rules = { earn_mode: 'amount' as const, amount_per_stamp: 20_000, max_stamps_per_sale: 9 };
    expect(owed(sale([line(39_999.99)]), rules)).toEqual(result(2));
  });

  it('la espera no mira ventas posteriores; si empatan, va primero la de menor número', () => {
    const rival = (id: number, hours = 0) => [{ source: { type: 'order' as const, id }, paid_at: at(hours) }];
    expect(owed(sale([line(30_000)]), {}, { stamped: rival(1, 1) })).toEqual(result(1));
    expect(owed(sale([line(30_000)]), {}, { stamped: rival(3) })).toEqual(result(1));
    expect(owed(sale([line(30_000)]), {}, { stamped: rival(1) })).toEqual(result(0, 'cooldown'));
  });

  it('por producto: no cuentan los demás, lo devuelto, lo que quedó en $0 ni la unidad del premio', () => {
    const rules = { earn_mode: 'product' as const, max_stamps_per_sale: 5 };
    const earns = true;
    const units = (lines: LoyaltySaleLine[]) => owed(sale(lines), rules).stamps;
    expect(units([line(66_000, { quantity: 3, earns }), line(8_000)])).toBe(3);
    expect(units([line(66_000, { quantity: 3, earns, refunded_quantity: 1, refunded_amount: 22_000 })])).toBe(2);
    expect(units([line(0, { earns }), line(20_000)])).toBe(0);
    expect(units([line(44_000, { quantity: 3, earns, reward_units: 1 })])).toBe(2);
    expect(units([line(220_000, { quantity: 10, earns })])).toBe(5);
    expect(owed(sale([line(30_000)]), rules)).toEqual(result(0, 'no_products'));
  });

  it('lo que la ruta no entregó baja la base y las unidades', () => {
    const facts = sale([line(66_000, { quantity: 3, earns: true })], { undelivered_amount: 22_000 });
    expect(qualifyingAmount(facts)).toBe(44_000);
    expect(qualifyingUnits(facts)).toBe(2);
    // Un centavo de redondeo no cuesta una unidad.
    const three = (undelivered_amount: number) =>
      qualifyingUnits(sale([line(50_000, { quantity: 3, earns: true })], { undelivered_amount }));
    expect([33_333.33, 33_333.34, 33_334].map(three)).toEqual([1, 1, 0]);
  });

  it('lo que sobra al completar queda para la siguiente, y alcanza para más de un premio', () => {
    expect(settle(10, 0)).toEqual({ balance: 2, unused_rewards: 1 });
    expect(settle(17, 0)).toEqual({ balance: 1, unused_rewards: 2 });
  });

  it('si el programa termina al completar, no hay otro premio', () => {
    const card = { stamps_required: 8, has_unused_reward: true, card_full: true };
    expect(nextCardStep({ ...card, balance: 9 })).toBeNull();
    expect(nextCardStep({ ...card, balance: -1 })).toBe('void_reward');
  });

  it('el premio vence a las 11:59 p. m. de la tienda', () => {
    // 10 p. m. en Bogotá ya es el día siguiente en UTC.
    const earned = new Date('2027-07-06T03:00:00Z');
    expect(rewardExpiresAt(earned, 30, 'America/Bogota').toISOString()).toBe('2027-08-05T04:59:59.999Z');
  });

  it('la tarjeta vence por meses sin comprar; sin ese ajuste, nunca', () => {
    expect(cardExpiresAt(NOON, null)).toBeNull();
    expect(cardExpiresAt(new Date('2027-08-31T17:00:00Z'), 6)!.toISOString()).toBe('2028-02-29T17:00:00.000Z');
  });

  it('al vencer se van los sellos más nuevos: los que ya gastó un premio no vencieron', () => {
    // 8 compras dieron un premio y después vencieron 3 sueltos.
    expect(expiredFromSale(1, { expired: 3, later: 10 })).toBe(0);
    expect(expiredFromSale(1, { expired: 3, later: 2 })).toBe(1);
    // De los 3 de esta compra, 1 completó la tarjeta y 2 quedaron en la siguiente.
    expect(expiredFromSale(3, { expired: 2, later: 0 })).toBe(2);
  });

  it('devolver una compra con sellos vencidos no deja debiendo, y volver a pagarla no los revive', () => {
    expect(expiredCorrection(-1, { expired: 5, restored: 0 })).toBe(1);
    expect(expiredCorrection(-3, { expired: 2, restored: 0 })).toBe(2);
    expect(expiredCorrection(1, { expired: 4, restored: 1 })).toBe(-1);
    expect(expiredCorrection(1, { expired: 5, restored: 0 }) + 0).toBe(0);
  });
});
