import { Logger } from '@nestjs/common';
import { ProductionSseService } from './production-sse.service';
import {
  SSE_BUS_REDIS_CHANNEL,
  SseBusService,
} from '../../../common/sse-bus/sse-bus.service';
import {
  FakeRedisPubSub,
  flushPromises,
} from '../../../testing/fake-redis-pubsub';

describe('ProductionSseService (QUI-1002)', () => {
  const payload = (store_id: number, id = 1) =>
    ({
      type: 'production_order.updated',
      store_id,
      id,
      order_id: null,
      status: 'draft',
      started_at: null,
      produced_at: null,
      estimated_minutes: null,
    }) as any;

  it('pushes the event of a store only to that store subscribers', () => {
    const service = new ProductionSseService();
    const a: unknown[] = [];
    const b: unknown[] = [];
    service.getOrCreate(1).subscribe((e) => a.push(e));
    service.getOrCreate(2).subscribe((e) => b.push(e));

    service.onProductionOrderUpdated(payload(1, 10));

    expect(a).toEqual([payload(1, 10)]);
    expect(b).toEqual([]);
  });

  it('ignores events when nobody listens to that store', () => {
    const service = new ProductionSseService();
    expect(() => service.onProductionOrderUpdated(payload(9))).not.toThrow();
  });

  it('keeps the shared subject alive until the last subscriber unsubscribes', () => {
    const service = new ProductionSseService();
    const seen: unknown[] = [];
    service.getOrCreate(1).subscribe((e) => seen.push(e));
    service.getOrCreate(1);
    service.unsubscribe(1);
    service.onProductionOrderUpdated(payload(1, 3));
    expect(seen).toHaveLength(1);

    service.unsubscribe(1);
    service.onProductionOrderUpdated(payload(1, 4));
    expect(seen).toHaveLength(1);
  });

  it('QUI-1013 r1: with a filter the stream only sends the accepted events (Planta, restricted user)', async () => {
    const service = new ProductionSseService();
    const req = { on: jest.fn() };
    const seen: string[] = [];
    const sub = service
      .stream(1, req, Promise.resolve((p) => p.plant_id === 2))
      .subscribe((e) => seen.push(e.data));
    await Promise.resolve();
    await Promise.resolve();

    service.onProductionOrderUpdated({ ...payload(1, 10), plant_id: 1 });
    service.onProductionOrderUpdated({ ...payload(1, 11), plant_id: 2 });
    service.onProductionOrderUpdated({ ...payload(1, 12), plant_id: null });

    expect(seen.map((d) => JSON.parse(d).id)).toEqual([11]);
    expect(req.on).toHaveBeenCalledWith('close', expect.any(Function));
    sub.unsubscribe();
  });

  it('without a filter the stream sends every event of the store (Producción)', () => {
    const service = new ProductionSseService();
    const seen: string[] = [];
    const sub = service.stream(1, { on: jest.fn() }).subscribe((e) => seen.push(e.data));
    service.onProductionOrderUpdated({ ...payload(1, 10), plant_id: 1 });
    service.onProductionOrderUpdated(payload(1, 11));
    expect(seen).toHaveLength(2);
    sub.unsubscribe();
  });

  // QUI-949 — `payment-timeout-cleanup` (a cron of the worker) cancels the
  // production orders of an unpaid sale; the Producción / Planta tabs live in
  // the API process.
  describe('cross-process delivery through the SSE bus (QUI-949)', () => {
    const originalRole = process.env.VENDIX_PROCESS_ROLE;
    let hub: FakeRedisPubSub;
    let buses: SseBusService[];
    let warn: jest.SpyInstance;

    const startProcess = async (
      role: 'api' | 'worker',
    ): Promise<ProductionSseService> => {
      process.env.VENDIX_PROCESS_ROLE = role;
      const bus = new SseBusService(hub.client());
      bus.onModuleInit();
      buses.push(bus);
      await flushPromises();
      return new ProductionSseService(bus);
    };

    beforeEach(() => {
      hub = new FakeRedisPubSub();
      buses = [];
      warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });

    afterEach(async () => {
      for (const bus of buses) await bus.onModuleDestroy();
      warn.mockRestore();
      if (originalRole === undefined) delete process.env.VENDIX_PROCESS_ROLE;
      else process.env.VENDIX_PROCESS_ROLE = originalRole;
    });

    it('an update emitted in the worker reaches the store tabs of the API once, and no other store', async () => {
      const api = await startProcess('api');
      const worker = await startProcess('worker');
      const a: unknown[] = [];
      const b: unknown[] = [];
      api.getOrCreate(1).subscribe((e) => a.push(e));
      api.getOrCreate(2).subscribe((e) => b.push(e));

      worker.onProductionOrderUpdated({
        ...payload(1, 10),
        status: 'cancelled',
      });
      await flushPromises();

      expect(a).toEqual([{ ...payload(1, 10), status: 'cancelled' }]);
      expect(b).toEqual([]);
    });

    it('keeps the local delivery and never throws when Redis is down', async () => {
      const api = await startProcess('api');
      const seen: unknown[] = [];
      api.getOrCreate(1).subscribe((e) => seen.push(e));
      hub.publishError = new Error('ECONNREFUSED');

      expect(() => api.onProductionOrderUpdated(payload(1, 11))).not.toThrow();
      await flushPromises();

      expect(seen).toEqual([payload(1, 11)]);
    });

    it('drops bus messages that are not a valid production update', async () => {
      const api = await startProcess('api');
      const seen: unknown[] = [];
      api.getOrCreate(1).subscribe((e) => seen.push(e));
      const send = (data: unknown) =>
        hub.inject(
          SSE_BUS_REDIS_CHANNEL,
          JSON.stringify({
            v: 1,
            src: 'other-process',
            ch: 'production',
            data,
          }),
        );

      send({ store_id: 1, payload: { ...payload(1, 12), type: 'other' } });
      send({ store_id: 1, payload: { ...payload(1, 12), id: '12' } });
      send({ store_id: 1, payload: { ...payload(1, 12), status: 3 } });
      send({ store_id: 1, payload: { ...payload(1, 12), order_id: -1 } });
      send({ store_id: 1, payload: { ...payload(1, 12), started_at: 5 } });
      send({ store_id: '1', payload: payload(1, 12) });
      send({ store_id: 1, payload: null });

      send({ store_id: 1, payload: { ...payload(1, 12), plant_id: '2' } });
      send({ store_id: 1, payload: { ...payload(1, 12), plant_id: 0 } });

      expect(seen).toEqual([]);
    });

    it('QUI-1013 r1: the plant of an update survives the bus, so the Planta filter still applies', async () => {
      const api = await startProcess('api');
      const worker = await startProcess('worker');
      const seen: unknown[] = [];
      api.getOrCreate(1).subscribe((e) => seen.push(e));

      worker.onProductionOrderUpdated({ ...payload(1, 13), plant_id: 2 });
      worker.onProductionOrderUpdated({ ...payload(1, 14), plant_id: null });
      worker.onProductionOrderUpdated(payload(1, 15));
      await flushPromises();

      expect(seen).toEqual([
        { ...payload(1, 13), plant_id: 2 },
        { ...payload(1, 14), plant_id: null },
        payload(1, 15),
      ]);
    });
  });
});
