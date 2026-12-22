import { currentSaleRefunds, isEmptiedOrder, retainedOrderMoney } from './emptied-order.util';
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

  it('separa los reembolsos de la venta anterior, salvo en una orden cancelada', () => {
    const payments = [{ id: 1, state: 'cancelled' }, { id: 2, state: 'succeeded' }];
    const refunds = [{ payment_id: 1 }, { payment_id: 2 }, { payment_id: null }];
    expect(currentSaleRefunds(refunds, order({ state: 'processing', payments })).length).toBe(2);
    expect(currentSaleRefunds(refunds, order({ state: 'cancelled', payments })).length).toBe(3);
  });
});
