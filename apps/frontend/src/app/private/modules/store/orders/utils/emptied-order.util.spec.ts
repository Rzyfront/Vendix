import {
  customerCreditMoney,
  isEmptiedOrder,
  keptInterestNotice,
  retainedOrderMoney,
} from './emptied-order.util';
import type { Order } from '../interfaces/order.interface';

const order = (over: Record<string, unknown>) => over as unknown as Order;

describe('emptied-order.util (QUI-1311)', () => {
  it('reconoce la mezcla de líneas canceladas y reembolsadas', () => {
    const order_items = [
      { quantity: 1, cancelled_at: '2026-12-01' },
      { quantity: 2, refunded_qty: 2 },
    ];
    expect(isEmptiedOrder(order({ state: 'delivered', order_items }))).toBeTrue();
    expect(isEmptiedOrder(order({ state: 'refunded', order_items }))).toBeTrue();
    expect(isEmptiedOrder(order({ state: 'finished', order_items }))).toBeFalse();
    expect(isEmptiedOrder(order({ state: 'cancelled', order_items }))).toBeFalse();
  });

  it('un reembolso parcial de la línea o una orden sin líneas no cuentan', () => {
    expect(
      isEmptiedOrder(order({ state: 'delivered', order_items: [{ quantity: 2, refunded_qty: 1 }] })),
    ).toBeFalse();
    expect(isEmptiedOrder(order({ state: 'created', order_items: [] }))).toBeFalse();
    expect(isEmptiedOrder(null)).toBeFalse();
  });

  it('calcula lo cobrado que falta devolver, sin contar pagos anulados', () => {
    expect(
      retainedOrderMoney(
        order({
          payments: [
            { id: 1, state: 'cancelled', amount: 90 },
            { id: 2, state: 'partially_refunded', amount: 110 },
          ],
          refunds: [
            { state: 'completed', amount: 90, payment_id: 1 },
            { state: 'completed', amount: 100, payment_id: 2 },
            { state: 'failed', amount: 10, payment_id: 2 },
          ],
        }),
      ),
    ).toBe(10);
    expect(retainedOrderMoney(null)).toBe(0);
  });

  it('dos pagos en efectivo ya devueltos y anulados no tapan un pago nuevo', () => {
    const paid = (notes: string | null, state = 'cancelled') => order({
      payments: [
        { id: 1, state, amount: 3000 },
        { id: 2, state, amount: 2000 },
        { id: 3, state: 'succeeded', amount: 8000 },
      ],
      refunds: [{ state: 'completed', amount: 5000, payment_id: null, notes }],
    });
    const notes = 'Cancelación; pagos en efectivo: 1, 2';
    expect(retainedOrderMoney(paid(notes))).toBe(8000);
    // Si esos pagos siguen contando, su devolución también.
    expect(retainedOrderMoney(paid(notes, 'refunded'))).toBe(8000);
    // Sin saber qué pagos cubrió, descuenta como siempre.
    expect(retainedOrderMoney(paid(null))).toBe(3000);
  });

  it('en una venta a crédito cuenta los abonos recibidos en Cartera', () => {
    const credit = { payment_form: '2', total_paid: 40, payments: [], refunds: [] };
    expect(retainedOrderMoney(order(credit))).toBe(40);
    expect(retainedOrderMoney(order({ ...credit, payment_form: '1' }))).toBe(0);
  });

  it('el sobrante de un abono en línea se queda a favor del cliente: no se devuelve', () => {
    const paid = (applied_amount: number, state = 'succeeded') => order({
      payment_form: '2',
      total_paid: applied_amount,
      payments: [{
        id: 1, state, amount: 100,
        gateway_response: { credit_payment_leg: true, reconciliation_required: true, applied_amount },
      }],
      refunds: [],
    });
    expect([retainedOrderMoney(paid(60)), customerCreditMoney(paid(60))]).toEqual([60, 40]);
    expect([retainedOrderMoney(paid(0)), customerCreditMoney(paid(0))]).toEqual([0, 100]);
    expect(customerCreditMoney(paid(0, 'pending'))).toBe(0);
    // De contado, lo que entró sin asentar sí se devuelve.
    const cash = order({
      payment_form: '1',
      payments: [{ id: 1, state: 'succeeded', amount: 50, gateway_response: { reconciliation_required: true } }],
    });
    expect([retainedOrderMoney(cash), customerCreditMoney(cash)]).toEqual([50, 0]);
  });

  it('QUI-1360: el sobrante ya devuelto no queda a favor ni se devuelve otra vez al cancelar', () => {
    const paid = order({
      payment_form: '2',
      total_paid: 60,
      payments: [{
        id: 1, state: 'succeeded', amount: 100,
        gateway_response: {
          credit_payment_leg: true, reconciliation_required: true, applied_amount: 60,
          surplus_resolutions: [{ kind: 'returned', amount: 40 }],
        },
      }],
      refunds: [],
    });
    expect([retainedOrderMoney(paid), customerCreditMoney(paid)]).toEqual([60, 0]);
  });

  describe('QUI-1398: intereses de una venta a crédito devuelta', () => {
    const credit = (refund: object, over: object = {}) => order({
      payment_form: '2',
      total_paid: 1_040_000,
      remaining_balance: 0,
      payments: [],
      refunds: [{ state: 'completed', amount: '1000000.00', ...refund }],
      ...over,
    });
    const format = (value: number) => `$${value}`;

    it('los intereses que ya se devolvieron no se anuncian otra vez', () => {
      expect(retainedOrderMoney(credit({ interest_refund: '40000.00' }))).toBe(0);
      expect(retainedOrderMoney(credit({ interest_kept_paid: '40000.00' }))).toBe(40_000);
    });

    it('cancelar avisa que cambia lo que se decidió', () => {
      expect(
        keptInterestNotice(
          credit({ interest_kept_owed: 60_000, interest_kept_paid: 40_000 }, { remaining_balance: 60_000 }),
          format,
        ),
      ).toBe(
        'Esto cambia lo que se decidió en la devolución: al cancelar, el cliente deja de deber $60000 de intereses y se le devuelven $40000 de intereses que ya pagó.',
      );
      // Los siguió debiendo y después los pagó.
      expect(keptInterestNotice(credit({ interest_kept_owed: 40_000 }), format)).toContain(
        'se le devuelven $40000',
      );
    });

    it('si se quitaron y devolvieron, no hay nada que avisar', () => {
      expect(
        keptInterestNotice(credit({ interest_refund: 40_000, interest_forgiven: 60_000 }), format),
      ).toBeNull();
      expect(keptInterestNotice(null, format)).toBeNull();
    });
  });
});
