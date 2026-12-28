import { HttpRequest } from '@angular/common/http';
import { chargedOrderId } from './charged-here.interceptor';

const API = 'https://api.test/api/store';
const post = (path: string, body: unknown = {}) => new HttpRequest<unknown>('POST', `${API}${path}`, body);

describe('chargedOrderId (QUI-1465)', () => {
  it('recognizes the charge of the POS and of a table', () => {
    const body = { data: { order: { id: 900 }, payment: { id: 1 } } };
    expect(chargedOrderId(post('/payments/pos'), body)).toBe(900);
    expect(chargedOrderId(post('/payments/pos'), { data: { order: { id: 900 }, payments: [{}] } })).toBe(900);
  });

  it('a saved draft is not a charge', () => {
    expect(chargedOrderId(post('/payments/pos'), { data: { order: { id: 900 }, payment: null } })).toBeNull();
  });

  it('recognizes the charge of an order that already exists', () => {
    expect(chargedOrderId(post('/payments', { orderId: 901 }), { data: { success: true } })).toBe(901);
    expect(chargedOrderId(post('/orders/902/flow/pay'), {})).toBe(902);
    expect(chargedOrderId(post('/orders/903/split/accounts/4/pay'), {})).toBe(903);
  });

  it('ignores everything else', () => {
    expect(chargedOrderId(post('/payments/bank-accounts', { orderId: 1 }), {})).toBeNull();
    expect(chargedOrderId(post('/orders/902/flow/ship'), {})).toBeNull();
    expect(chargedOrderId(new HttpRequest<unknown>('GET', `${API}/payments`), {})).toBeNull();
  });
});
