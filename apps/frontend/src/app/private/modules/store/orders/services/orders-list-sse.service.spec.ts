import { TestBed } from '@angular/core/testing';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import { OrdersListSseService } from './orders-list-sse.service';

/**
 * QUI-777: spec del cliente SSE de la lista de Órdenes de Venta. Mockeamos
 * `EventSource` global para no abrir una conexión real. Probamos:
 *  - parseo del payload canónico `order.status_changed` desde el subject
 *    compartido por tienda;
 *  - parseo de `order.created` en `lastCreatedEvent` (sin tocar
 *    `lastRelevantEvent`) — CP-orders-sales-sse-realtime;
 *  - filtrado de OTROS tipos de evento (`ticket.*`, notificaciones,
 *    `order.items.updated`, etc.) — esta vista consume `order.status_changed`
 *    y `order.created`;
 *  - idempotencia del signal `lastRelevantEvent` (puede sobrescribirse con
 *    el mismo evento);
 *  - manejo de heartbeat (líneas que empiezan con ":");
 *  - manejo de token ausente (no abre conexión).
 *
 * Patrón tomado de OrderDetailSseService (mismo archivo): reemplazo el
 * global EventSource con un stub que captura `onmessage` / `onerror` para
 * invocarlos manualmente.
 */
describe('OrdersListSseService — QUI-777', () => {
  let service: OrdersListSseService;

  // Stub del EventSource. Captura las callbacks para invocarlas en test.
  // El proyecto usa Jasmine (no Jest), así que evitamos `jest.fn()` y
  // tipamos el stub como cualquier `any` con los hooks que necesitamos.
  let lastInstance: any;
  let ticketCounter: number;
  let streamUrlSpy: jasmine.Spy;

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

  beforeEach(() => {
    // `lastInstance` es module-level: sin reset, el test "sin token" ve el
    // stub del test anterior y falla por polución entre tests.
    lastInstance = undefined;
    ticketCounter = 0;
    // `globalThis` en vez de `global`: el spec corre en Chrome (Karma),
    // donde `global` de Node no existe y tumbaba los 13 tests en beforeEach.
    (globalThis as any).EventSource = EventSourceStub;
    streamUrlSpy = jasmine
      .createSpy('streamUrl')
      .and.callFake((url: string) =>
        Promise.resolve(`${url}?stream_ticket=ticket-${++ticketCounter}`),
      );
    TestBed.configureTestingModule({
      providers: [
        OrdersListSseService,
        {
          provide: StreamTicketService,
          useValue: {
            streamUrl: streamUrlSpy,
            isAuthError: (err: unknown) =>
              typeof err === 'object' &&
              err !== null &&
              'status' in err &&
              ((err as { status?: unknown }).status === 401 ||
                (err as { status?: unknown }).status === 403),
          },
        },
      ],
    });
    service = TestBed.inject(OrdersListSseService);
  });

  afterEach(() => {
    try {
      service.disconnect();
    } catch {
      // beforeEach pudo fallar antes de crear el servicio.
    }
    delete (globalThis as any).EventSource;
  });

  it('abre el SSE con stream_ticket efímero en query string al conectar (nunca JWT)', async () => {
    service.connect();
    await flush();
    expect(lastInstance).toBeTruthy();
    expect(lastInstance.url).toContain('/store/orders/stream');
    expect(lastInstance.url).toContain('stream_ticket=ticket-1');
    expect(lastInstance.url).not.toContain('token=');
    expect(service.connectionState()).toBe('connecting');
  });

  it('connect() es idempotente: llamar dos veces seguidas abre un solo EventSource', async () => {
    service.connect();
    await flush();
    const firstInstance = lastInstance;
    service.connect();
    await flush();
    // La segunda llamada es no-op (no se reemplaza el EventSource vivo).
    expect(lastInstance).toBe(firstInstance);
    expect(streamUrlSpy).toHaveBeenCalledTimes(1);
  });

  it('onmessage con order.status_changed actualiza lastRelevantEvent', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 1,
        type: 'order.status_changed',
        created_at: '2026-09-03T10:00:00.000Z',
        data: {
          order_id: 42,
          kind: 'order.status_changed',
          old_state: 'processing',
          new_state: 'delivered',
          order_number: 'ORD-2026-001',
        },
      }),
    });
    const evt = service.lastRelevantEvent();
    expect(evt).toBeTruthy();
    expect(evt?.data.order_id).toBe(42);
    expect(evt?.data.new_state).toBe('delivered');
    expect(evt?.data.old_state).toBe('processing');
    expect(evt?.data.order_number).toBe('ORD-2026-001');
  });

  it('onmessage con order.created actualiza lastCreatedEvent sin tocar lastRelevantEvent', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 2,
        type: 'order.created',
        created_at: '2026-09-03T10:00:00.000Z',
        data: {
          order_id: 99,
          kind: 'order.created',
          order_number: 'ORD-2026-099',
          grand_total: 45000,
          currency: 'COP',
        },
      }),
    });
    // El canal de estado no se contamina con eventos de creacion.
    expect(service.lastRelevantEvent()).toBeNull();
    const created = service.lastCreatedEvent();
    expect(created).toBeTruthy();
    expect(created?.data.order_id).toBe(99);
    expect(created?.data.order_number).toBe('ORD-2026-099');
    // El último evento del subject sí se registra para debug/UI.
    expect(service.lastEvent()).toBeTruthy();
  });

  it('onmessage con order.created SIN order_id numerico se ignora', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 3,
        type: 'order.created',
        created_at: '2026-09-03T10:00:00.000Z',
        data: { kind: 'order.created' },
      }),
    });
    expect(service.lastCreatedEvent()).toBeNull();
    expect(service.lastRelevantEvent()).toBeNull();
    expect(service.lastEvent()).toBeNull();
  });

  it('acepta ticket KDS solo con id numérico y emite hidratación separada', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 4,
        type: 'ticket.created',
        ts: '2026-09-03T10:00:00.000Z',
        ticket: { order_id: 99 },
      }),
    });
    expect(service.hydrationEvents()).toEqual([{ id: 4, type: 'ticket.created', order_id: 99 }]);
    expect(service.lastRelevantEvent()).toBeNull();
    expect(service.lastCreatedEvent()).toBeNull();
  });

  it('acepta order.items.updated y descarta tickets desconocidos o con id inválido', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    const send = (payload: unknown) => lastInstance.onmessage?.({ data: JSON.stringify(payload) });
    send({ id: 1, type: 'ticket.created', ticket: { order_id: '99' } });
    expect(service.hydrationEvents()).toEqual([]);
    send({ id: 2, type: 'ticket.foreign', ticket: { order_id: 99 } });
    expect(service.hydrationEvents()).toEqual([]);
    send({ id: 3, type: 'order.items.updated', data: { order_id: 101 } });
    expect(service.hydrationEvents()).toEqual([{ id: 3, type: 'order.items.updated', order_id: 101 }]);
    send({ id: 4, type: 'order.items.updated', data: { order_id: 0 } });
    expect(service.hydrationEvents()).toEqual([{ id: 3, type: 'order.items.updated', order_id: 101 }]);
  });

  it('conserva eventos de órdenes distintas recibidos en ráfaga', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({ data: JSON.stringify({ type: 'ticket.created', ticket: { order_id: 10 } }) });
    lastInstance.onmessage?.({ data: JSON.stringify({ type: 'ticket.ready', ticket: { order_id: 11 } }) });
    expect(service.hydrationEvents().map((event) => event.order_id)).toEqual([10, 11]);
  });

  it('emite una señal al recuperar la conexión después de una caída y pide ticket nuevo', async () => {
    jasmine.clock().install();
    try {
      service.connect();
      await flush();
      lastInstance.onopen?.();
      expect(service.recoveredConnection()).toBe(0);
      lastInstance.onerror?.();
      jasmine.clock().tick(1_000);
      await flush();
      expect(lastInstance.url).toContain('stream_ticket=ticket-2');
      lastInstance.onopen?.();
      expect(service.recoveredConnection()).toBe(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('no reporta reconexión por un connect intencional después de disconnect', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    service.disconnect();
    service.connect();
    await flush();
    lastInstance.onopen?.();
    expect(service.recoveredConnection()).toBe(0);
  });

  it('ignora otros tipos del subject compartido', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({ data: JSON.stringify({ type: 'notification.new', data: { order_id: 99 } }) });
    expect(service.lastRelevantEvent()).toBeNull();
    expect(service.lastCreatedEvent()).toBeNull();
    expect(service.lastEvent()).toBeNull();
  });

  it('onmessage con heartbeat (línea que empieza con ":") se ignora', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({ data: ': heartbeat 1234' });
    expect(service.lastRelevantEvent()).toBeNull();
    expect(service.lastEvent()).toBeNull();
  });

  it('onmessage con payload malformado se ignora sin throw', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    expect(() =>
      lastInstance.onmessage?.({ data: 'no es JSON' }),
    ).not.toThrow();
    expect(service.lastRelevantEvent()).toBeNull();
  });

  it('onmessage con new_state FUERA del union OrderState se descarta (defensivo contra typos del backend)', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 99,
        type: 'order.status_changed',
        created_at: '2026-09-03T10:00:00.000Z',
        data: {
          order_id: 42,
          kind: 'order.status_changed',
          old_state: 'processing',
          new_state: 'inventado_por_typo',
          order_number: 'ORD-2026-001',
        },
      }),
    });
    // El servicio filtra antes de propagar — el upsert downstream nunca ve
    // un valor fuera del union `OrderState`. Esto cierra la grieta donde un
    // cast `as OrderState` en el componente silenciaba un bug del backend.
    expect(service.lastRelevantEvent()).toBeNull();
  });

  it('onmessage con new_state que SÍ está en el union actualiza lastRelevantEvent', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    lastInstance.onmessage?.({
      data: JSON.stringify({
        id: 100,
        type: 'order.status_changed',
        created_at: '2026-09-03T10:00:00.000Z',
        data: {
          order_id: 50,
          kind: 'order.status_changed',
          old_state: 'processing',
          new_state: 'shipped',
          order_number: 'ORD-2026-050',
        },
      }),
    });
    const evt = service.lastRelevantEvent();
    expect(evt).toBeTruthy();
    expect(evt?.data.new_state).toBe('shipped');
  });

  it('onerror cierra la conexión y programa reconexión (backoff exponencial)', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    expect(service.connectionState()).toBe('open');

    lastInstance.onerror?.();

    expect(service.connectionState()).toBe('reconnecting');
    expect(lastInstance.close).toHaveBeenCalled();
  });

  it('cuando el ticket responde 401: connect() cierra silenciosamente sin abrir EventSource', async () => {
    streamUrlSpy.and.returnValue(Promise.reject({ status: 401 }));
    service.connect();
    await flush();
    expect(lastInstance).toBeUndefined();
    expect(service.connectionState()).toBe('idle');
  });

  it('disconnect() cierra el EventSource y limpia el timer de reconexión', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    expect(service.connectionState()).toBe('open');

    service.disconnect();

    expect(lastInstance.close).toHaveBeenCalled();
    expect(service.connectionState()).toBe('closed');
  });

  it('QUI-1328: listChanged sube con órdenes, pagos, despacho, cocina y mesas; con lo ajeno no', async () => {
    service.connect();
    await flush();
    lastInstance.onopen?.();
    const send = (payload: unknown) =>
      lastInstance.onmessage?.({ data: JSON.stringify(payload) });
    for (const type of [
      'order.created',
      'order.status_changed',
      'order.list_updated',
      'ticket.ready',
      'item_added',
      'session_opened',
    ]) {
      const before = service.listChanged();
      send({ id: 1, type, data: { order_id: 4 }, ticket: { order_id: 4 } });
      expect(service.listChanged()).withContext(type).toBe(before + 1);
    }
    const before = service.listChanged();
    send({ id: 2, type: 'table_call_waiter', data: { table_id: 1 } });
    send({ id: 3, type: 'new_customer', data: {} });
    lastInstance.onmessage?.({ data: ': heartbeat 1' });
    expect(service.listChanged()).toBe(before);
  });
});
