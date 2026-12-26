import { bookingOrderPaid, paymentsKept } from './booking-order-paid.util';

const order = (order_effect: 'owed' | 'discount', grand_total: number) => ({
  grand_total,
  tip_amount: 0,
  payments: [
    { id: 1, amount: 100000, withheld_amount: 0, state: 'partially_refunded' },
    { id: 2, amount: 20000, withheld_amount: 0, state: 'pending' },
  ],
  refunds: [
    {
      state: 'completed', amount: 20000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      order_effect, order_discount_amount: order_effect === 'discount' ? 20000 : null, refund_items: [],
    },
  ],
});

describe('bookingOrderPaid (QUI-1397)', () => {
  it('«lo sigue debiendo»: lo devuelto vuelve a deberse y no cuenta para el mínimo', () => {
    expect(bookingOrderPaid(order('owed', 100000))).toEqual({ paidCents: 8000000, owedCents: 2000000, minimumCents: 8000000 });
  });

  it('como descuento: nada se debe y el mínimo sigue cumplido', () => {
    expect(bookingOrderPaid(order('discount', 80000))).toEqual({ paidCents: 8000000, owedCents: 0, minimumCents: 10000000 });
  });

  it('sin devoluciones el saldo es el total menos lo pagado', () => {
    expect(bookingOrderPaid({ ...order('owed', 150000), refunds: [] })).toEqual({ paidCents: 10000000, owedCents: 5000000, minimumCents: 10000000 });
  });

  it('el resumen de cobro muestra lo que queda de cada pago', () => {
    expect(paymentsKept(order('owed', 100000)).map((row) => row.amount)).toEqual([80000, 20000]);
    const all = order('owed', 100000);
    all.refunds[0].amount = 100000;
    expect(paymentsKept(all).map((row) => row.id)).toEqual([2]);
  });
});
