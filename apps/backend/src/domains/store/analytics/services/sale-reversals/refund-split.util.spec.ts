import { type RefundPayout, type RefundToSplit, splitRefund } from './refund-split.util';
import type { SalePayment } from './sale-reversals.types';

const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);
const CASH: SalePayment = { id: 1, at: at('10:00'), amount: 60000, method: 'Efectivo', is_cash: true };
const CARD: SalePayment = { id: 2, at: at('10:00'), amount: 40000, method: 'Tarjeta', is_cash: false };
const sale = (payments: SalePayment[]) => ({ payments });
const refund = (partial: Partial<RefundToSplit> = {}): RefundToSplit => ({
  id: 9, created_at: at('12:00'), amount: 100000, withholding: 0, refund_method: 'original_payment',
  payment_id: 1, payment_method: 'Efectivo', payment_is_cash: true, ...partial,
});
const payout = (partial: Partial<RefundPayout> = {}): RefundPayout => ({
  order_id: 1, reference: 'refund:9', payment_id: 1, method: 'Efectivo', amount: 60000,
  in_cash: true, created_at: at('12:00'), ...partial,
});
const BOTH = { other: 40000, cash: 60000, unrecorded: 0, paid_by: ['Efectivo', 'Tarjeta'] };

describe('QUI-1378 · reparto de una devolución entre efectivo y otros medios', () => {
  it('venta mixta: da igual cuál se cobró primero', () => {
    expect(splitRefund(refund(), sale([CASH, CARD]), [payout()])).toMatchObject(BOTH);
    const cardFirst = [{ ...CARD, id: 1 }, { ...CASH, id: 2 }];
    const linkedToCard = refund({ payment_id: 1, payment_method: 'Tarjeta', payment_is_cash: false });
    expect(splitRefund(linkedToCard, sale(cardFirst), [payout({ payment_id: 2 })])).toMatchObject(BOTH);
  });

  it('sin movimientos de caja sigue la regla de la devolución: primero el efectivo', () => {
    expect(splitRefund(refund(), sale([CASH, CARD]), [])).toMatchObject(BOTH);
    expect(splitRefund(refund({ amount: 50000 }), sale([CASH, CARD]), [])).toMatchObject({
      other: 0, paid_by: ['Efectivo'],
    });
    // An earlier refund already used the cash.
    const before = payout({ reference: 'refund:8', created_at: at('11:00') });
    expect(splitRefund(refund({ amount: 40000 }), sale([CASH, CARD]), [before])).toMatchObject({
      other: 40000, paid_by: ['Tarjeta'],
    });
  });

  it('con movimientos de los otros medios, el resto fue efectivo', () => {
    const card = payout({ payment_id: 2, method: 'Tarjeta', amount: 40000, in_cash: false });
    expect(splitRefund(refund(), sale([CASH, CARD]), [card])).toMatchObject(BOTH);
  });

  it('la retención no es dinero que salió', () => {
    const transfer = refund({ withholding: 2500, refund_method: 'bank_transfer' });
    expect(splitRefund(transfer, sale([CASH]), []).other).toBe(97500);
    expect(splitRefund(refund({ withholding: 2500 }), sale([CASH, CARD]), [payout()]).other).toBe(37500);
  });

  it('todo en efectivo nunca es «otros medios», aunque saliera de otra caja', () => {
    expect(splitRefund(refund(), sale([{ ...CASH, amount: 100000 }]), []).other).toBe(0);
    expect(splitRefund(refund({ refund_method: 'cash' }), sale([CASH, CARD]), []).other).toBe(0);
  });

  it('cancelar una venta mixta deja una devolución por medio: la de tarjeta es toda tarjeta', () => {
    const leg = refund({ amount: 40000, payment_id: 2, payment_method: 'Tarjeta', payment_is_cash: false });
    // Its origin rules, not the state of the sale: it may have been reactivated.
    expect(splitRefund({ ...leg, from_cancellation: true }, sale([CASH, CARD]), [])).toMatchObject({
      other: 40000, paid_by: ['Tarjeta'],
    });
    // An ordinary refund still gives the cash back first.
    expect(splitRefund(leg, sale([CASH, CARD]), [])).toMatchObject({ other: 0, paid_by: ['Efectivo'] });
  });

  it('devolver solo dinero del pago con datáfono de una venta mixta no cuenta como efectivo', () => {
    const own = refund({
      amount: 20000, payment_id: 2, payment_method: 'Tarjeta', payment_is_cash: false,
      from_card_terminal: true,
    });
    expect(splitRefund(own, sale([CASH, CARD]), [])).toEqual({
      other: 20000, cash: 0, unrecorded: 0, paid_by: ['Tarjeta'],
    });
  });

  it('un abono de Cartera se devuelve entero por el medio con que se recibió', () => {
    const abono: SalePayment = { id: null, at: at('11:00'), amount: 40000, method: 'Transferencia', is_cash: false };
    const leg = refund({
      amount: 40000, payment_id: null, ar_payment_id: 5, payment_method: 'Transferencia', payment_is_cash: false,
    });
    const credit = sale([{ ...CASH, amount: 20000 }, abono]);
    expect(splitRefund(leg, credit, [])).toMatchObject({ other: 40000, paid_by: ['Transferencia'] });
    expect(
      splitRefund({ ...leg, payment_method: 'Efectivo', payment_is_cash: true }, credit, []),
    ).toMatchObject({ other: 0, cash: 40000, unrecorded: 40000, paid_by: ['Efectivo'] });
    // Its cash left a cash register: the report does not ask for it again.
    expect(
      splitRefund({ ...leg, payment_method: 'Efectivo', payment_is_cash: true }, credit, [
        payout({ payment_id: null, amount: 40000 }),
      ]),
    ).toMatchObject({ other: 0, cash: 40000, unrecorded: 0, paid_by: ['Efectivo'] });
    // Closed by hand later: what left the cash register rules.
    expect(splitRefund(leg, credit, [payout({ payment_id: null, amount: 40000 })]).other).toBe(0);
  });

  it('una devolución normal se reparte solo entre los pagos de la venta, no entre sus abonos', () => {
    const abono: SalePayment = { id: null, at: at('11:00'), amount: 40000, method: 'Efectivo', is_cash: true };
    expect(splitRefund(refund(), sale([CASH, CARD, abono]), [])).toMatchObject(BOTH);
  });

  it('con varios medios que no son efectivo y sin registro, no se inventa cuál', () => {
    const nequi = { ...CARD, id: 3, method: 'Nequi' };
    const { other, paid_by } = splitRefund(
      refund({ amount: 140000 }), sale([CASH, CARD, nequi]), [payout()],
    );
    expect(other).toBe(80000);
    expect(paid_by).toEqual(['Efectivo', 'Medio de pago original']);
  });
});
