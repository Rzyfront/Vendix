import {
  canCorrectOrderSeller,
  orderCollectorNames,
  paymentCollectorLabel,
} from './order-seller.util';
import type { Payment } from '../../interfaces/order.interface';

const pay = (collector: Payment['collector']) => ({ collector }) as Payment;

describe('order-seller.util (QUI-1284)', () => {
  it('«Cobrado por» junta nombres distintos de pagos recibidos', () => {
    const order = {
      payments: [
        pay({ kind: 'user', user_id: 1, name: 'Ana Ruiz' }),
        pay({ kind: 'user', user_id: 1, name: 'Ana Ruiz' }),
        pay({ kind: 'online', user_id: null, name: null }),
        pay(null),
      ],
    };
    expect(orderCollectorNames(order)).toEqual(['Ana Ruiz', 'En línea']);
    expect(orderCollectorNames({ payments: [pay(null)] })).toEqual([]);
    expect(orderCollectorNames(null)).toEqual([]);
  });

  it('cada pago dice quién lo cobró; sin recibir no dice nada', () => {
    expect(paymentCollectorLabel(pay({ kind: 'unrecorded', user_id: null, name: null }))).toBe('Sin registro');
    expect(paymentCollectorLabel(pay({ kind: 'user', user_id: 2, name: 'Juan Paz' }))).toBe('Juan Paz');
    expect(paymentCollectorLabel(pay(null))).toBeNull();
  });

  it('el botón «Corregir vendedor» exige permiso y función encendida', () => {
    expect(canCorrectOrderSeller(true, true)).toBeTrue();
    expect(canCorrectOrderSeller(false, true)).toBeFalse();
    expect(canCorrectOrderSeller(true, false)).toBeFalse();
    expect(canCorrectOrderSeller(true, undefined)).toBeFalse();
  });
});
