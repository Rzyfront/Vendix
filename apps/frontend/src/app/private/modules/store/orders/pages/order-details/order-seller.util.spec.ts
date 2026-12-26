import {
  canCorrectOrderSeller,
  orderCollectorNames,
  paymentCollectorLabel,
  receivableCollectionLabel,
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

  it('«Cobrado por» incluye a quienes recibieron abonos en Cartera', () => {
    const abono = (id: number, name: string) => ({
      id,
      amount: 50000,
      payment_date: '2026-12-01T00:00:00Z',
      payment_method: 'cash',
      collector: { kind: 'user' as const, user_id: id, name },
    });
    const order = {
      payments: [],
      receivable_collections: [abono(3, 'Juan Paz'), abono(4, 'Luisa Gil')],
    };
    expect(orderCollectorNames(order)).toEqual(['Juan Paz', 'Luisa Gil']);
  });

  it('QUI-1360: el abono con saldo a favor lo dice y no cuenta como cobro de nadie', () => {
    const abono = {
      id: 5, amount: 20000, payment_date: '2026-12-01T00:00:00Z', payment_method: null,
      collector: { kind: 'user' as const, user_id: 3, name: 'Juan Paz' },
    };
    const credit = { ...abono, from_customer_credit: true };
    expect(receivableCollectionLabel(credit)).toBe('Saldo a favor');
    expect(receivableCollectionLabel(abono)).toBe('Juan Paz');
    expect(orderCollectorNames({ payments: [], receivable_collections: [credit] })).toEqual([]);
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
