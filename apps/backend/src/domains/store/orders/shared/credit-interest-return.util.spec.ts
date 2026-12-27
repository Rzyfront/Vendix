import {
  type CreditInterest,
  type InterestAnswers,
  afterInterestDecision,
  agreedInterestCents,
  decideInterest,
  interestOfReturn,
  openInterest,
  planInterestForgiveness,
} from './credit-interest-return.util';

/**
 * QUI-1398 — como cajero, al devolver una venta a crédito quiero que solo se muevan los
 * intereses de lo devuelto, para que varias devoluciones nunca quiten ni devuelvan más
 * intereses de los que hay.
 */
const state = (extra: Partial<CreditInterest> = {}): CreditInterest => ({
  agreed: 100_000_00, balance: 0, paid_beyond_sale: 0,
  forgiven: 0, kept_owed: 0, refunded: 0, kept_paid: 0, ...extra,
});

describe('intereses al devolver una venta a crédito', () => {
  it('lo pagado cubre primero la venta y después los intereses', () => {
    expect(openInterest(state({ balance: 600_000_00 }))).toEqual({ owed: 100_000_00, paid: 0 });
    expect(openInterest(state({ balance: 60_000_00, paid_beyond_sale: 40_000_00 })))
      .toEqual({ owed: 60_000_00, paid: 40_000_00 });
    expect(openInterest(state({ paid_beyond_sale: 100_000_00 }))).toEqual({ owed: 0, paid: 100_000_00 });
  });

  it('lo que ya se decidió no se vuelve a preguntar', () => {
    expect(openInterest(state({ balance: 100_000_00, kept_owed: 25_000_00 }))).toEqual({ owed: 75_000_00, paid: 0 });
    expect(openInterest(state({ balance: 100_000_00, kept_owed: 100_000_00 }))).toEqual({ owed: 0, paid: 0 });
    expect(openInterest(state({ paid_beyond_sale: 100_000_00, refunded: 30_000_00, kept_paid: 70_000_00 })))
      .toEqual({ owed: 0, paid: 0 });
  });

  const answers: InterestAnswers[] = [
    { interest_owed: 'forgive', interest_paid: 'refund' },
    { interest_owed: 'forgive', interest_paid: 'keep' },
    { interest_owed: 'keep', interest_paid: 'refund' },
    { interest_owed: 'keep', interest_paid: 'keep' },
  ];
  it.each(answers)('muchas parciales suman exactamente el total (%j)', (answer) => {
    // 7 unidades de valores distintos y montos que no dan partes cerradas.
    const values = [333_33, 1, 999_99, 50_000, 7, 123_45, 88_888];
    let current = state({ agreed: 100_001, balance: 33_334, paid_beyond_sale: 66_667 });
    let left = values.reduce((sum, value) => sum + value, 0);
    let [owed, paid] = [0, 0];
    values.forEach((value, index) => {
      const part = interestOfReturn(current, { value, left, is_last: index === values.length - 1 });
      expect(part.owed).toBeGreaterThanOrEqual(0);
      expect(part.paid).toBeGreaterThanOrEqual(0);
      owed += part.owed;
      paid += part.paid;
      expect(owed).toBeLessThanOrEqual(33_334);
      expect(paid).toBeLessThanOrEqual(66_667);
      current = afterInterestDecision(current, decideInterest(part, answer));
      left -= value;
    });
    expect([owed, paid]).toEqual([33_334, 66_667]);
    expect(openInterest(current)).toEqual({ owed: 0, paid: 0 });
    expect(current.balance).toBe(answer.interest_owed === 'forgive' ? 0 : 33_334);
  });

  it('sin respuesta no se decide nada', () => {
    expect(decideInterest({ owed: 5, paid: 7 }, {}))
      .toEqual({ forgiven: 0, kept_owed: 0, refunded: 0, kept_paid: 0 });
  });

  it('en el crédito libre los intereses salen del total y no pasan de la tasa', () => {
    const free = { interest_rate: 0.1, sale_cents: 1_000_000_00, forgiven: 0, installments: [] };
    expect(agreedInterestCents({ ...free, total_with_interest: 1_100_000 })).toBe(100_000_00);
    // «Modificar» bajó la venta sin tocar el crédito: lo demás no son intereses.
    expect(agreedInterestCents({ ...free, sale_cents: 500_000_00, total_with_interest: 1_100_000 }))
      .toBeLessThanOrEqual(50_100_00);
    expect(agreedInterestCents({ ...free, total_with_interest: null })).toBe(0);
    expect(agreedInterestCents({ ...free, interest_rate: null, total_with_interest: 1_100_000 })).toBe(0);
  });

  it('quitar intereses baja las últimas cuotas y no toca el capital del plan', () => {
    const row = (installment_number: number, state: string, amount_paid: number) => ({
      id: installment_number, installment_number, state, amount: 275_000, capital_amount: 250_000,
      interest_amount: 25_000, amount_paid, remaining_balance: 275_000 - amount_paid,
    });
    const rows = [row(1, 'paid', 275_000), row(2, 'paid', 275_000), row(3, 'paid', 275_000), row(4, 'partial', 215_000)];
    const changes = planInterestForgiveness(rows, 60_000_00);
    const after = rows.map((item) => ({ ...item, ...changes.find((change) => change.id === item.id) }));
    const sum = (key: 'capital_amount' | 'interest_amount' | 'remaining_balance') =>
      after.reduce((total, item) => total + item[key], 0);
    expect(sum('remaining_balance')).toBe(0);
    expect(sum('interest_amount')).toBe(40_000);
    expect(sum('capital_amount')).toBe(1_000_000);
    expect(changes.find((change) => change.id === 4)?.settled).toBe(true);
  });
});
