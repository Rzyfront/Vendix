import { isOrderRefundableNow, refundUnavailableMessage } from './order-refund-availability.util';
import type { Order } from '../../interfaces/order.interface';

describe('isOrderRefundableNow — QUI-1210 S4.2', () => {
  const order = (state: string, refundEnabled?: boolean) =>
    ({
      state,
      available_actions:
        refundEnabled === undefined
          ? []
          : [{ code: 'refund', label_key: 'ORD_ACTION_REFUND', enabled: refundEnabled }],
    }) as unknown as Pick<Order, 'state' | 'available_actions'>;

  for (const state of ['delivered', 'finished']) {
    it(`una orden ${state} se reembolsa como hoy`, () => {
      expect(isOrderRefundableNow(order(state))).toBe(true);
    });
  }

  for (const state of ['created', 'pending_payment', 'processing', 'shipped', 'pending_delivery']) {
    it(`una orden ${state} pagada por completo se reembolsa aunque no esté entregada`, () => {
      expect(isOrderRefundableNow(order(state, true))).toBe(true);
    });
  }

  it('una orden en curso con abono (refund deshabilitado por el servidor) no abre el reembolso', () => {
    expect(isOrderRefundableNow(order('processing', false))).toBe(false);
    expect(refundUnavailableMessage(order('processing', false))).toContain('no está pagada por completo');
  });

  for (const state of ['draft', 'cancelled', 'refunded']) {
    it(`una orden ${state} no se reembolsa`, () => {
      expect(isOrderRefundableNow(order(state, true))).toBe(false);
    });
  }

  it('sin orden no hay reembolso', () => {
    expect(isOrderRefundableNow(null)).toBe(false);
  });
});
