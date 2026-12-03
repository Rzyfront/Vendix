import { Logger } from '@nestjs/common';
import {
  FakeRedisPubSub,
  flushPromises,
} from '../../testing/fake-redis-pubsub';
import { SSE_BUS_REDIS_CHANNEL, SseBusService } from './sse-bus.service';

describe('SseBusService (QUI-949)', () => {
  const originalRole = process.env.VENDIX_PROCESS_ROLE;
  let hub: FakeRedisPubSub;
  let buses: SseBusService[];
  let warn: jest.SpyInstance;

  /** One process: its own bus on the shared fake Redis, booted with `role`. */
  const startProcess = async (
    role: 'api' | 'worker' | 'all',
  ): Promise<SseBusService> => {
    if (role === 'all') delete process.env.VENDIX_PROCESS_ROLE;
    else process.env.VENDIX_PROCESS_ROLE = role;
    const bus = new SseBusService(hub.client());
    bus.onModuleInit();
    buses.push(bus);
    await flushPromises();
    return bus;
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
    jest.useRealTimers();
    warn.mockRestore();
    if (originalRole === undefined) delete process.env.VENDIX_PROCESS_ROLE;
    else process.env.VENDIX_PROCESS_ROLE = originalRole;
  });

  it('delivers to the local handlers an event published by another process', async () => {
    const worker = await startProcess('worker');
    const api = await startProcess('api');
    const received: unknown[] = [];
    api.register('notifications', (data) => received.push(data));

    worker.publish('notifications', { store_id: 1, hello: 'world' });
    await flushPromises();

    expect(received).toEqual([{ store_id: 1, hello: 'world' }]);
  });

  it('drops the echo of its own events, so the emitter delivers only once', async () => {
    const all = await startProcess('all');
    const received: unknown[] = [];
    all.register('notifications', (data) => received.push(data));

    all.publish('notifications', { store_id: 1 });
    await flushPromises();

    expect(hub.published).toHaveLength(1);
    expect(received).toEqual([]);
  });

  it('only hands an event to the handlers of its channel', async () => {
    const worker = await startProcess('worker');
    const api = await startProcess('api');
    const notifications: unknown[] = [];
    const production: unknown[] = [];
    api.register('notifications', (data) => notifications.push(data));
    api.register('production', (data) => production.push(data));

    worker.publish('production', { id: 7 });
    await flushPromises();

    expect(production).toEqual([{ id: 7 }]);
    expect(notifications).toEqual([]);
  });

  it('drops malformed messages and keeps listening', async () => {
    const api = await startProcess('api');
    const received: unknown[] = [];
    api.register('notifications', (data) => received.push(data));
    const envelope = (patch: Record<string, unknown>) =>
      JSON.stringify({
        v: 1,
        src: 'other',
        ch: 'notifications',
        data: {},
        ...patch,
      });

    const garbage = [
      'not json',
      '[]',
      'null',
      envelope({ v: 2 }),
      envelope({ src: '' }),
      envelope({ src: 42 }),
      envelope({ ch: '' }),
      JSON.stringify({ v: 1, src: 'other', ch: 'notifications' }),
    ];
    expect(() =>
      garbage.forEach((raw) => hub.inject(SSE_BUS_REDIS_CHANNEL, raw)),
    ).not.toThrow();
    expect(received).toEqual([]);

    hub.inject(SSE_BUS_REDIS_CHANNEL, envelope({ data: { ok: true } }));
    expect(received).toEqual([{ ok: true }]);
  });

  it('never throws to the emitter when Redis rejects the publish, and logs it throttled', async () => {
    const worker = await startProcess('worker');
    hub.publishError = new Error('ECONNREFUSED');

    expect(() => {
      worker.publish('notifications', { store_id: 1 });
      worker.publish('notifications', { store_id: 1 });
      worker.publish('notifications', { store_id: 1 });
    }).not.toThrow();
    await flushPromises();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('ECONNREFUSED');
  });

  it('never throws to the emitter when the event cannot be serialized', async () => {
    const worker = await startProcess('worker');

    expect(() =>
      worker.publish('notifications', { amount: BigInt(1) }),
    ).not.toThrow();
    expect(hub.published).toEqual([]);
  });

  it('does not subscribe in a worker-only process', async () => {
    await startProcess('worker');

    expect(hub.duplicates).toBe(0);
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);
  });

  it('subscribes as soon as Redis comes back when it was down at boot', async () => {
    hub.goDown();
    await startProcess('api');
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);

    hub.goUp();
    await flushPromises();

    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(1);
  });

  it('re-subscribes by itself after Redis reconnects, without ioredis autoResubscribe', async () => {
    const worker = await startProcess('worker');
    const api = await startProcess('api');
    const received: unknown[] = [];
    api.register('notifications', (data) => received.push(data));
    expect(hub.duplicateOptions).toEqual([{ autoResubscribe: false }]);

    hub.goDown();
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);
    hub.goUp();
    await flushPromises();
    worker.publish('notifications', { store_id: 1 });
    await flushPromises();

    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(1);
    expect(received).toEqual([{ store_id: 1 }]);
  });

  it('retries with backoff when SUBSCRIBE fails on a ready connection', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    hub.subscribeFailures = 2;
    await startProcess('api');
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);

    jest.advanceTimersByTime(1_000);
    await flushPromises();
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);

    jest.advanceTimersByTime(2_000);
    await flushPromises();
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(1);
  });

  it('closes its dedicated connection on module destroy', async () => {
    const api = await startProcess('api');
    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(1);

    await api.onModuleDestroy();

    expect(hub.subscriberCount(SSE_BUS_REDIS_CHANNEL)).toBe(0);
  });
});
