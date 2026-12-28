import { HttpRequest } from '@angular/common/http';
import { chargedKey } from './charged-here.interceptor';

const API = 'https://api.test/api/store';
const post = (path: string, body: unknown = {}) => new HttpRequest<unknown>('POST', `${API}${path}`, body);

describe('chargedKey (QUI-1465)', () => {
  it('recognizes the charge of the POS and of a table', () => {
    const body = { data: { order: { id: 900 }, payment: { id: 1 } } };
    expect(chargedKey(post('/payments/pos'), body)).toBe(900);
    expect(chargedKey(post('/payments/pos'), { data: { order: { id: 900 }, payments: [{}] } })).toBe(900);
  });

  it('a saved draft is not a charge', () => {
    expect(chargedKey(post('/payments/pos'), { data: { order: { id: 900 }, payment: null } })).toBeNull();
  });

  it('recognizes the charge of an order that already exists', () => {
    expect(chargedKey(post('/payments', { orderId: 901 }), { data: { success: true } })).toBe(901);
    expect(chargedKey(post('/orders/902/flow/pay'), {})).toBe(902);
    expect(chargedKey(post('/orders/903/split/accounts/4/pay'), {})).toBe(903);
  });

  it('recognizes a payment confirmed at the table, in a split check or in a payment request', () => {
    expect(chargedKey(post('/table-sessions/4/payments/10/confirm'), {})).toBe('order_payment:10');
    expect(chargedKey(post('/orders/903/split/accounts/4/payments/11/confirm'), {})).toBe('order_payment:11');
    expect(chargedKey(post('/payment-requests/7/confirm'), {})).toBe('payment_request:7');
  });

  it('recognizes a payment request validated in Pagos, alone or with its bank notice', () => {
    const ref = encodeURIComponent('payment_request:7');
    expect(chargedKey(post(`/payment-center/payments/${ref}/validate`), {})).toBe('payment_request:7');
    expect(chargedKey(post('/payment-center/notices/3/link', { payment_ref: 'payment_request:8' }), {})).toBe(
      'payment_request:8',
    );
    // Aplicado desde la tarjeta de Vex.
    expect(chargedKey(post('/payment-checks/4/apply', { payment_ref: 'payment_request:9' }), {})).toBe('payment_request:9');
  });

  it('an order payment validated in Pagos keeps sounding at its register, and a rejection never sounds', () => {
    const order = encodeURIComponent('order_payment:10');
    expect(chargedKey(post(`/payment-center/payments/${order}/validate`), {})).toBeNull();
    expect(chargedKey(post('/payment-center/notices/3/link', { payment_ref: 'order_payment:10' }), {})).toBeNull();
    expect(chargedKey(post('/payment-center/payments/payment_request%3A7/reject'), {})).toBeNull();
  });

  it('ignores everything else', () => {
    expect(chargedKey(post('/payments/bank-accounts', { orderId: 1 }), {})).toBeNull();
    expect(chargedKey(post('/orders/902/flow/ship'), {})).toBeNull();
    expect(chargedKey(new HttpRequest<unknown>('GET', `${API}/payments`), {})).toBeNull();
  });
});
