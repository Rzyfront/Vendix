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

  const blocked = (reason: string) =>
    ({
      state: 'processing',
      available_actions: [{ code: 'refund', label_key: 'ORD_ACTION_REFUND', enabled: false, reason }],
    }) as unknown as Order;

  it('orden facturada antes de entregar: dice que se corrige con nota crédito', () => {
    expect(isOrderRefundableNow(blocked('ORD_INVOICED_LOCKED_001'))).toBe(false);
    expect(refundUnavailableMessage(blocked('ORD_INVOICED_LOCKED_001'))).toContain('nota crédito');
  });

  it('entregada en parte con la ruta abierta: no pide cobrar un saldo que ya no existe', () => {
    const order = { ...blocked('REFUND_PRE_DELIVERY_NOT_FULLY_PAID_001'), state: 'shipped', written_off_amount: 30000 } as Order;
    expect(refundUnavailableMessage(order)).toContain('cuando la ruta se cierre');
    expect(refundUnavailableMessage({ ...order, written_off_amount: 0 })).toContain('no está pagada por completo');
  });

  it('cuenta abierta de un huésped de hotel: envía a la reserva', () => {
    const folio = { state: 'draft', lodging_folio: { id: 40 } } as unknown as Order;
    expect(isOrderRefundableNow(folio)).toBe(false);
    expect(refundUnavailableMessage(folio)).toContain('Hotelería');
  });

  it('orden con cuentas independientes: lo dice en lugar de pedir el saldo', () => {
    expect(refundUnavailableMessage(blocked('SPLIT_ACCOUNT_LOCKED'))).toContain('cuentas independientes');
  });
});
