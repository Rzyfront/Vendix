import { orderNetTotal, refundedStillOwed } from './order-net-total.util';

describe('orderNetTotal', () => {
  const refund = (amount: number, items: [number, string | null][], state = 'completed'): any => ({
    state,
    amount,
    refund_items: items.map(([refund_amount, cancelled_at]) => ({
      refund_amount,
      order_items: { cancelled_at },
    })),
  });
  const CANCELLED = '2026-12-15T10:00:00Z';

  it('reembolso antes de entregar: 100 con 30 devueltos queda en 70', () => {
    expect(orderNetTotal(70, [refund(30, [[30, CANCELLED]])])).toBe(70);
  });

  it('devolución completa antes de entregar queda en 0', () => {
    expect(orderNetTotal(0, [refund(100, [[100, CANCELLED]])])).toBe(0);
  });

  it('reembolso tras la entrega se sigue restando', () => {
    expect(orderNetTotal(100, [refund(30, [[30, null]])])).toBe(70);
  });

  it('suma ambos tipos: 30 antes y 20 después sobre 100 quedan 50', () => {
    expect(orderNetTotal(70, [refund(30, [[30, CANCELLED]]), refund(20, [[20, null]])])).toBe(50);
  });

  it('el envío devuelto se sigue restando', () => {
    // 100 de productos + 10 de envío; devuelve 30 de producto y 3 de envío.
    expect(orderNetTotal(80, [refund(33, [[30, CANCELLED]])])).toBe(77);
  });

  it('ignora reembolsos que aún no movieron dinero', () => {
    expect(orderNetTotal(100, [refund(30, [[30, null]], 'pending_approval')])).toBe(100);
  });

  it('QUI-1397 — dinero devuelto como descuento ya salió del total; sin elegir se resta como siempre', () => {
    const money = (amount: number, order_discount_amount: number): any => ({
      state: 'completed', amount, order_discount_amount, refund_items: [],
    });
    expect(orderNetTotal(80, [money(20, 20)])).toBe(80);
    expect(orderNetTotal(100, [money(20, 0)])).toBe(80);
  });

  it('QUI-1397 — lo que el cliente sigue debiendo no baja el neto; si el pedido se cancela, sí', () => {
    const owed: any = { state: 'completed', amount: 20, order_effect: 'owed', order_discount_amount: 0, refund_items: [] };
    expect(orderNetTotal(100, [owed], 'finished')).toBe(100);
    expect(refundedStillOwed([owed, { ...owed, state: 'processing' }], 'finished')).toBe(20);
    expect(orderNetTotal(100, [owed, refund(80, [[80, null]])], 'cancelled')).toBe(0);
    expect(refundedStillOwed([owed], 'cancelled')).toBe(0);
  });
});
