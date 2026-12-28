import type { Order } from '../../orders/interfaces/order.interface';
import { toCreditSaleReplacement } from './credit-sale-replacement.util';

describe('toCreditSaleReplacement (QUI-1341)', () => {
  const cuotas = (...due_dates: string[]) =>
    due_dates.map((due_date, i) => ({ installment_number: i + 1, due_date }));
  const order = (over: Record<string, unknown> = {}) =>
    ({
      id: 10,
      order_number: 'ORD-10',
      customer_id: 7,
      state: 'pending_payment',
      payment_form: '2',
      credit_type: 'installments',
      total_paid: 40,
      payments: [],
      refunds: [],
      order_installments: cuotas('2026-01-01', '2026-01-31', '2026-03-02'),
      available_actions: [{ code: 'replace_credit_sale', enabled: true }],
      ...over,
    }) as unknown as Order;

  it('trae cliente, abonos por devolver y condiciones de crédito', () => {
    expect(toCreditSaleReplacement(order({ interest_rate: '0.24', interest_type: 'compound' }))).toEqual({
      id: 10,
      order_number: 'ORD-10',
      customer_id: 7,
      refund: 40,
      customer_credit: 0,
      terms: {
        type: 'installments', numInstallments: 3, frequency: 'monthly', interestRate: 24, interestType: 'compound',
      },
    });
  });

  it('QUI-1398: no anuncia que devuelve los intereses que ya se devolvieron', () => {
    const returned = order({
      total_paid: 1_040_000,
      refunds: [{ state: 'completed', amount: 1_000_000, interest_refund: 40_000 }],
    });
    expect(toCreditSaleReplacement(returned)!.refund).toBe(0);
  });

  it('reconoce la frecuencia de las cuotas y no la inventa con una sola', () => {
    const frequency = (...dates: string[]) =>
      toCreditSaleReplacement(order({ order_installments: cuotas(...dates) }))!.terms.frequency;
    expect(frequency('2026-01-01', '2026-01-08')).toBe('weekly');
    expect(frequency('2026-01-01', '2026-01-15')).toBe('biweekly');
    expect(frequency('2026-01-31', '2026-02-28')).toBe('monthly');
    expect(frequency('2026-01-01')).toBeUndefined();
  });

  it('una tasa menor al 1 % no se convierte en otra', () => {
    const rate = (interest_rate: number) =>
      toCreditSaleReplacement(order({ interest_rate }))!.terms.interestRate;
    expect(rate(0.005)).toBe(0.005);
    expect(rate(0.015)).toBe(1.5);
    expect(rate(0)).toBe(0);
  });

  it('crédito libre: sin cuotas', () => {
    expect(
      toCreditSaleReplacement(order({ credit_type: 'free', order_installments: [] }))!.terms,
    ).toEqual({ type: 'free' });
  });

  it('nada si el servidor no la ofrece', () => {
    const blocked = [{ code: 'replace_credit_sale', enabled: false, reason: 'ORD_INVOICED_LOCKED_001' }];
    expect(toCreditSaleReplacement(order({ available_actions: blocked }))).toBeNull();
    expect(toCreditSaleReplacement(order({ available_actions: [] }))).toBeNull();
    expect(toCreditSaleReplacement(order({ customer_id: null }))).toBeNull();
  });
});
