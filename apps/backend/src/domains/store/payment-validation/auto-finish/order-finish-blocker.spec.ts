import { finishBlocker, finishBlockerText, type FinishFacts } from './order-finish-blocker';

const line = (over: Record<string, unknown> = {}) => ({
  cancelled_at: null, delivered_at: null, quantity: 1, refunded_qty: 0, skip_kds: false, product_name: 'Camisa',
  fulfillment_destination: null, service_line_kind: null, products: { product_type: 'physical' }, kitchen_ticket_items: [],
  ...over,
});
const facts = (over: Record<string, unknown> = {}): FinishFacts =>
  ({
    state: 'processing', channel: 'pos', delivery_type: 'direct_delivery', industries: ['retail'], closing_pending: false,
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
    ['en ruta', { state: 'shipped' }, 'dispatch'],
    ['ruta abierta', { state: 'delivered', on_open_route: true }, 'dispatch'],
    ['domicilio sin despachar', { channel: 'ecommerce', delivery_type: 'home_delivery' }, 'dispatch'],
    ['por recoger', { channel: 'ecommerce', delivery_type: 'pickup' }, 'delivery'],
    ['una línea sin entregar', { delivery_type: 'pickup', lines: [delivered, line()] }, 'delivery'],
    ['pedido programado', { scheduled: true }, 'delivery'],
    ['producto por producir', { lines: [line({ fulfillment_destination: 'production' })] }, 'delivery'],
    ['mostrador de restaurante sin marcar entregado', { industries: ['restaurant'] }, 'delivery'],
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
    expect(finishBlockerText('closed')).toBe('');
  });
});
