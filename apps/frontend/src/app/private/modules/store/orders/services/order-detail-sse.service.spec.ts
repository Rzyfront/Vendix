import { TestBed } from '@angular/core/testing';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import { OrderDetailSseService } from './order-detail-sse.service';
import { applyProductionOrderStatus } from '../utils/production-order-live.util';
import type { Order } from '../interfaces/order.interface';

/**
 * Como operador en el detalle de una orden con líneas de Producción, quiero
 * que el chip de cada orden de producción cambie de estado (iniciar,
 * completar, cancelar) sin recargar la página.
 *
 * El SSE del detalle recibe `order.production_status_changed` del canal de la
 * tienda, lo filtra por la orden abierta y el estado se aplica a la línea.
 */
describe('OrderDetailSseService — order.production_status_changed', () => {
  let service: OrderDetailSseService;
  let lastInstance: any;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  class EventSourceStub {
    url: string;
    onopen: ((ev?: any) => void) | null = null;
    onmessage: ((ev: any) => void) | null = null;
    onerror: ((ev?: any) => void) | null = null;
    close = jasmine.createSpy('close');
    constructor(url: string) {
      this.url = url;
      lastInstance = this;
    }
  }

  const message = (data: Record<string, unknown>) => ({
    data: JSON.stringify({
      id: 1,
      type: data['kind'],
      data,
      created_at: '2026-12-01T12:00:00.000Z',
    }),
  });

  beforeEach(() => {
    lastInstance = undefined;
    (globalThis as any).EventSource = EventSourceStub;
    TestBed.configureTestingModule({
      providers: [
        OrderDetailSseService,
        {
          provide: StreamTicketService,
          useValue: {
            streamUrl: (url: string) => Promise.resolve(`${url}?stream_ticket=t`),
            isAuthError: () => false,
          },
        },
      ],
    });
    service = TestBed.inject(OrderDetailSseService);
  });

  afterEach(() => {
    service.disconnect();
    delete (globalThis as any).EventSource;
  });

  it('entrega el cambio de estado de la OP de la orden abierta como evento relevante', async () => {
    service.connect(914);
    await flush();
    lastInstance.onmessage(
      message({
        order_id: 914,
        kind: 'order.production_status_changed',
        production_order_id: 55,
        status: 'completed',
      }),
    );

    const evt = service.lastRelevantEvent();
    expect(evt?.kind).toBe('order.production_status_changed');
    expect(evt?.order_id).toBe(914);
    expect(evt?.raw).toEqual(
      jasmine.objectContaining({ production_order_id: 55, status: 'completed' }),
    );
  });

  it('ignora el cambio de una OP de otra orden de la tienda', async () => {
    service.connect(914);
    await flush();
    lastInstance.onmessage(
      message({
        order_id: 777,
        kind: 'order.production_status_changed',
        production_order_id: 56,
        status: 'cancelled',
      }),
    );

    expect(service.lastRelevantEvent()).toBeNull();
  });

  it('disconnect() limpia el último evento para no recargar la siguiente orden', async () => {
    service.connect(914);
    await flush();
    lastInstance.onmessage(
      message({
        order_id: 914,
        kind: 'order.production_status_changed',
        production_order_id: 55,
        status: 'completed',
      }),
    );
    expect(service.lastRelevantEvent()).not.toBeNull();

    service.disconnect();

    expect(service.lastRelevantEvent()).toBeNull();
  });

  /** Forma real del aviso de cocina en `/store/orders/stream`: sin `data`. */
  const kitchen = (type: string, order_id: number) => ({
    data: JSON.stringify({ type, ticket: { order_id }, ts: 1 }),
  });

  it('QUI-1368: la Barra marca listo → avisa solo a la orden abierta, sin recarga completa', async () => {
    service.connect(914);
    await flush();
    lastInstance.onopen();
    expect(service.kitchenChange()).toBe(0);
    lastInstance.onmessage(kitchen('ticket.ready', 777));
    lastInstance.onmessage(kitchen('ticket.otro', 914));
    expect(service.kitchenChange()).toBe(0);
    lastInstance.onmessage(kitchen('ticket.ready', 914));
    expect(service.kitchenChange()).toBe(1);
    expect(service.lastRelevantEvent()).toBeNull();

    service.disconnect();
    expect(service.kitchenChange()).toBe(0);
  });

  it('QUI-1368: al volver de un corte pide releer lo que pasó sin conexión', async () => {
    jasmine.clock().install();
    try {
      service.connect(914);
      await flush();
      lastInstance.onopen();
      const first = lastInstance;
      first.onerror();
      jasmine.clock().tick(1_000);
      await flush();
      expect(lastInstance).not.toBe(first);
      expect(service.kitchenChange()).toBe(0);
      lastInstance.onopen();
      expect(service.kitchenChange()).toBe(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});

describe('applyProductionOrderStatus — badge en vivo', () => {
  const order = {
    id: 914,
    order_items: [
      { id: 1, production_order: { id: 55, order_number: 'OP-55', status: 'in_progress' } },
      { id: 2, production_order: { id: 56, order_number: 'OP-56', status: 'draft' } },
      { id: 3, production_order: null },
    ],
  } as unknown as Order;

  it('cambia solo la línea de esa OP al estado recibido', () => {
    const next = applyProductionOrderStatus(order, 55, 'completed');

    expect(next).not.toBe(order);
    expect(next.order_items?.[0].production_order?.status).toBe('completed');
    expect(next.order_items?.[1]).toBe(order.order_items![1]);
    expect(next.order_items?.[2]).toBe(order.order_items![2]);
    expect(order.order_items?.[0].production_order?.status).toBe('in_progress');
  });

  it('una OP cancelada se quita de la línea (igual que al recargar), sin chip rojo', () => {
    const next = applyProductionOrderStatus(order, 56, 'cancelled');

    expect(next.order_items?.[1].production_order).toBeNull();
    expect(next.order_items?.[0]).toBe(order.order_items![0]);
  });

  it('devuelve la misma orden si el estado no cambia o la OP no está en la orden', () => {
    expect(applyProductionOrderStatus(order, 55, 'in_progress')).toBe(order);
    expect(applyProductionOrderStatus(order, 999, 'completed')).toBe(order);
  });
});
