import type { RefundInterest } from '../../../domains/store/orders/order-flow/services/refund-calculation.service';
import {
  interestAnswersOf,
  interestChanges,
  interestQuestion,
  refundInterestProblem,
} from './refund-interest.util';

/** QUI-1398 — Vex pregunta por los intereses de una venta a crédito; nunca decide. */
const interest = (extra: Partial<RefundInterest> = {}): RefundInterest => ({
  owed: 60_000, paid: 40_000, forgiven: 0, kept_owed: 0, refunded: 0, kept_paid: 0,
  balance: 60_000, balance_after: 60_000, customer_refund: 1_000_000, ...extra,
});
const seen = { owed: 60_000, paid: 40_000 };

describe('intereses en refund_order y preview_refund', () => {
  it('pregunta solo lo que aplica', () => {
    expect(interestQuestion(interest()).preguntas).toHaveLength(2);
    expect(interestQuestion(interest({ owed: 0 })).preguntas).toEqual([expect.stringContaining('ya pagó')]);
    expect(interestQuestion(interest({ paid: 0 })).preguntas).toEqual([expect.stringContaining('aún debe')]);
  });

  it('sin respuesta, con una sola o sin los montos vistos, no reembolsa', () => {
    expect(refundInterestProblem(interest(), {})).toMatch(/los que aún debe.*los que ya pagó/);
    expect(refundInterestProblem(interest(), { interest_owed: 'keep' })).toContain('los que ya pagó');
    const both = { interest_owed: 'forgive', interest_paid: 'refund' } as const;
    expect(refundInterestProblem(interest(), both)).toContain('interest_seen');
    expect(refundInterestProblem(interest(), { ...both, interest_seen: { owed: 1, paid: 40_000 } })).toBeTruthy();
    expect(refundInterestProblem(interest(), { ...both, interest_seen: seen })).toBeNull();
  });

  it('sin intereses no pide nada', () => {
    expect(refundInterestProblem(undefined, {})).toBeNull();
    expect(interestAnswersOf({ order_id: 1 })).toEqual({});
    expect(interestChanges(undefined)).toEqual([]);
  });

  it('la aprobación dice cuánto se devuelve y cuánto queda debiendo', () => {
    const rows = interestChanges(interest({ forgiven: 60_000, refunded: 40_000, balance_after: 0, customer_refund: 1_040_000 }));
    expect(rows.map((row) => [row.field, row.to])).toEqual([
      ['intereses_quitados', 60_000], ['intereses_devueltos', 40_000],
      ['total_al_cliente', 1_040_000], ['queda_debiendo', 0],
    ]);
  });
});
