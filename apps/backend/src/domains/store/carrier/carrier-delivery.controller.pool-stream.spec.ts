import { MessageEvent } from '@nestjs/common';
import { EventEmitter } from 'events';
import { Subscription } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { CarrierDeliveryController } from './carrier-delivery.controller';
import { CarrierPoolSseService } from './carrier-pool-sse.service';

/**
 * QUI-660 — el stream del pool aplica `isSseEventForUser` con el `user_id`
 * del contexto: los avisos dirigidos (route_assigned/unassigned) solo llegan a
 * su repartidor; `pool_changed` sigue llegando a todos.
 */
describe('CarrierDeliveryController.poolStream — filtro por repartidor (QUI-660)', () => {
  const STORE_ID = 10;
  const ME = 5;
  const OTHER = 6;

  let sse: CarrierPoolSseService;
  let controller: CarrierDeliveryController;
  let req: EventEmitter;
  let sub: Subscription | undefined;
  let received: unknown[];

  beforeEach(() => {
    sse = new CarrierPoolSseService();
    controller = new CarrierDeliveryController({} as any, {} as any, sse);
    req = new EventEmitter();
    received = [];
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      user_id: ME,
    } as any);
    sub = controller
      .poolStream(req as any)
      .subscribe((e: MessageEvent) => received.push(JSON.parse(e.data as string)));
  });

  afterEach(() => {
    sub?.unsubscribe();
    req.emit('close');
    jest.restoreAllMocks();
  });

  it('no emite un route_assigned dirigido a otro repartidor', () => {
    sse.push(STORE_ID, {
      type: 'route_assigned',
      route_id: 300,
      route_number: 'PLN-300',
      driver_user_id: OTHER,
    });
    expect(received).toEqual([]);
  });

  it('emite el route_assigned dirigido a mí', () => {
    const payload = {
      type: 'route_assigned',
      route_id: 300,
      route_number: 'PLN-300',
      driver_user_id: ME,
    };
    sse.push(STORE_ID, payload);
    expect(received).toEqual([payload]);
  });

  it('pool_changed (sin destinatario) llega a todos', () => {
    sse.push(STORE_ID, { type: 'pool_changed' });
    expect(received).toEqual([{ type: 'pool_changed' }]);
  });

  it('no recibe eventos de otra tienda', () => {
    sse.getOrCreate(99);
    sse.push(99, { type: 'pool_changed' });
    expect(received).toEqual([]);
  });
});
