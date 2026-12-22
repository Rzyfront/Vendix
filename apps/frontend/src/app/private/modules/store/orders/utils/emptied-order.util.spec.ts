import { customerCreditMoney, isEmptiedOrder, retainedOrderMoney } from './emptied-order.util';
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
});
