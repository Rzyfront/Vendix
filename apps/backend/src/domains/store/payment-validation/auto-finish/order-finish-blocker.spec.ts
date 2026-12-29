import { finishBlocker, finishBlockerText, type FinishFacts } from './order-finish-blocker';

const line = (over: Record<string, unknown> = {}) => ({
  cancelled_at: null, delivered_at: null, quantity: 1, refunded_qty: 0, skip_kds: false, product_name: 'Camisa',
  fulfillment_destination: null, service_line_kind: null, products: { product_type: 'physical' }, kitchen_ticket_items: [],
  ...over,
});
const facts = (over: Record<string, unknown> = {}): FinishFacts =>
  ({
    state: 'processing', channel: 'pos', delivery_type: 'direct_delivery', industries: ['retail'], on_credit: false, closing_pending: false,
    settled: true, transfers: [], scheduled: false, on_open_route: false, lines: [line()], ...over,
  }) as unknown as FinishFacts;
const delivered = line({ delivered_at: new Date() });

describe('finishBlocker (QUI-1489)', () => {
  it.each([
    ['venta de mostrador pagada', {}, null],
    ['entregada', { state: 'delivered', channel: 'ecommerce', delivery_type: 'home_delivery' }, null],
    ['todas las líneas entregadas', { channel: 'ecommerce', delivery_type: 'pickup', lines: [delivered] }, null],
    ['ya finalizada', { state: 'finished' }, 'closed'],
    ['cancelada', { state: 'cancelled' }, 'closed'],
    ['con saldo', { state: 'delivered', settled: false }, 'payment'],
    ['otra transferencia por verificar', { state: 'delivered', transfers: ['pending'] }, 'verification'],
    ['una transferencia que no llegó', { state: 'delivered', transfers: ['rejected'] }, 'not_arrived'],
    ['cobro sin terminar de cerrar', { closing_pending: true }, 'settling'],
    ['enviada', { state: 'shipped' }, 'delivery'],
    ['pagada con envío, sin despachar', { state: 'pending_delivery', delivery_type: 'home_delivery' }, 'dispatch'],
    ['cuenta de mesa o de huésped todavía abierta', { state: 'draft' }, 'open_account'],
    ['de contado, a mitad del cobro', { state: 'pending_payment' }, 'settling'],
    ['crédito de mostrador saldado', { state: 'pending_payment', on_credit: true }, null],
    ['crédito saldado y entregado', { state: 'created', on_credit: true, delivery_type: 'pickup', lines: [delivered] }, null],
    ['crédito saldado sin entregar', { state: 'created', on_credit: true, delivery_type: 'pickup' }, 'delivery'],
    ['crédito saldado a domicilio', { state: 'pending_payment', on_credit: true, delivery_type: 'home_delivery' }, 'dispatch'],
    ['crédito con saldo', { state: 'created', on_credit: true, settled: false }, 'payment'],
    ['ruta abierta', { state: 'delivered', on_open_route: true }, 'dispatch'],
    ['domicilio sin despachar', { channel: 'ecommerce', delivery_type: 'home_delivery' }, 'dispatch'],
    ['por recoger', { channel: 'ecommerce', delivery_type: 'pickup' }, 'delivery'],
    ['una línea sin entregar', { delivery_type: 'pickup', lines: [delivered, line()] }, 'delivery'],
    ['pedido programado', { scheduled: true }, 'delivery'],
    ['producto por producir', { lines: [line({ fulfillment_destination: 'production' })] }, 'delivery'],
    ['mostrador de restaurante sin nada de cocina', { industries: ['restaurant'] }, null],
    ['mostrador de restaurante con un plato servido sin marcar', {
      industries: ['restaurant'],
      lines: [line(), line({ products: { product_type: 'prepared' }, kitchen_ticket_items: [{ status: 'expired' }] })],
    }, 'delivery'],
    ['mesa sin marcar entregado', { industries: ['restaurant'], delivery_type: 'dine_in' }, 'delivery'],
  ])('%s', (_name, over, expected) => {
    expect(finishBlocker(facts(over))).toBe(expected);
  });

  it('un plato que sigue en cocina espera, y entregado ya no', () => {
    const dish = (status: string) =>
      facts({
        industries: ['restaurant'], delivery_type: 'dine_in',
        lines: [line({ products: { product_type: 'prepared' }, kitchen_ticket_items: [{ status }], delivered_at: status === 'delivered' ? new Date() : null })],
      });
    expect(finishBlocker(dish('in_preparation'))).toBe('kitchen');
    expect(finishBlocker(dish('delivered'))).toBeNull();
  });

  it('dice por qué sigue abierta', () => {
    expect(finishBlockerText('delivery')).toBe('Pago validado · Falta entregar');
    expect(finishBlockerText('verification')).toBe('Falta verificar una transferencia');
    expect(finishBlockerText('open_account')).toBe('Pago validado · La cuenta sigue abierta');
    expect(finishBlockerText('closed')).toBe('');
  });
});
