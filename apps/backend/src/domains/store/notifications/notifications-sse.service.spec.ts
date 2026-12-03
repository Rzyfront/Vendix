import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Subject } from 'rxjs';
import {
  NOTIFICATIONS_SSE_BUS_CHANNEL,
  NotificationsSseService,
} from './notifications-sse.service';
import { SseNotificationPayload } from './interfaces/notification-events.interface';
import {
  SSE_BUS_REDIS_CHANNEL,
  SseBusService,
} from '../../../common/sse-bus/sse-bus.service';
import {
  FakeRedisPubSub,
  flushPromises,
} from '../../../testing/fake-redis-pubsub';

describe('NotificationsSseService', () => {
  let service: NotificationsSseService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [NotificationsSseService],
    }).compile();

    service = module.get<NotificationsSseService>(NotificationsSseService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // Per-user refcount regression (SSE heap-leak fix, Tier 1 / Paso 3).
  //
  // Before the fix, `unsubscribeUser` completed + deleted the SHARED per-user
  // subject on the FIRST close, so the first tab/device disconnect killed
  // targeted events for that user's remaining open connections. The subject
  // must survive until the LAST connection closes.
  // ---------------------------------------------------------------------------
  describe('per-user subject refcount', () => {
    it('returns the SAME subject for repeated getOrCreateForUser (same store,user)', () => {
      const a = service.getOrCreateForUser(1, 10);
      const b = service.getOrCreateForUser(1, 10);
      expect(b).toBe(a);
    });

    it('keeps the subject alive after the FIRST of two unsubscribes, and tears it down on the LAST', () => {
      // Two connections (e.g. two tabs) for store 1 / user 10 → 2 refs.
      const subject = service.getOrCreateForUser(1, 10);
      service.getOrCreateForUser(1, 10);

      // Observe completion via the public API (no reliance on internals).
      let completed = false;
      subject.subscribe({ complete: () => (completed = true) });

      // First disconnect: one ref remains → subject MUST stay alive.
      service.unsubscribeUser(1, 10);
      expect(completed).toBe(false);
      const userSubjects = (service as any).userSubjects as Map<
        number,
        Map<number, Subject<SseNotificationPayload>>
      >;
      expect(userSubjects.get(1)?.get(10)).toBe(subject);

      // A late-arriving targeted push still reaches the surviving connection.
      const received: SseNotificationPayload[] = [];
      subject.subscribe({ next: (p) => received.push(p) });
      const payload = {
        type: 'booking_check_in',
      } as unknown as SseNotificationPayload;
      service.pushToUser(1, 10, payload);
      expect(received).toContain(payload);

      // Second (last) disconnect: refcount hits 0 → subject completes AND is
      // removed from the Map.
      service.unsubscribeUser(1, 10);
      expect(completed).toBe(true);
      expect((service as any).userSubjects.get(1)).toBeUndefined();
      expect((service as any).userSubscriberCounts.get(1)).toBeUndefined();
    });

    it('a fresh getOrCreateForUser after full teardown yields a NEW subject', () => {
      const first = service.getOrCreateForUser(1, 10);
      service.unsubscribeUser(1, 10);
      const second = service.getOrCreateForUser(1, 10);
      expect(second).not.toBe(first);
    });

    it('is defensive when unsubscribeUser is called without a matching subscription', () => {
      expect(() => service.unsubscribeUser(99, 999)).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // QUI-949 — cross-process delivery. The SSE tabs live in the API process;
  // jobs and crons emit from the worker process (and blue/green keeps two APIs
  // alive for a while). Both processes share one (fake) Redis.
  // ---------------------------------------------------------------------------
  describe('cross-process delivery through the SSE bus (QUI-949)', () => {
    const originalRole = process.env.VENDIX_PROCESS_ROLE;
    let hub: FakeRedisPubSub;
    let buses: SseBusService[];
    let warn: jest.SpyInstance;

    const startProcess = async (
      role: 'api' | 'worker' | 'all',
    ): Promise<NotificationsSseService> => {
      if (role === 'all') delete process.env.VENDIX_PROCESS_ROLE;
      else process.env.VENDIX_PROCESS_ROLE = role;
      const bus = new SseBusService(hub.client());
      bus.onModuleInit();
      buses.push(bus);
      await flushPromises();
      return new NotificationsSseService(bus);
    };

    const collect = (subject: Subject<SseNotificationPayload>) => {
      const received: SseNotificationPayload[] = [];
      subject.subscribe({ next: (p) => received.push(p) });
      return received;
    };

    const payload = (id: number): SseNotificationPayload => ({
      id,
      type: 'membership_expiring',
      title: 'Membresía por vencer',
      body: 'Vence en 3 días',
      data: { customer_id: 5 },
      created_at: '2026-12-03T10:00:00.000Z',
    });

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

    it('push from the worker reaches the store subject in the API, and no other store', async () => {
      const api = await startProcess('api');
      const worker = await startProcess('worker');
      const store1 = collect(api.getOrCreate(1));
      const store2 = collect(api.getOrCreate(2));

      worker.push(1, payload(101));
      await flushPromises();

      expect(store1).toEqual([payload(101)]);
      expect(store2).toEqual([]);
    });

    it('pushToUser from the worker reaches only that user of that store', async () => {
      const api = await startProcess('api');
      const worker = await startProcess('worker');
      const store1 = collect(api.getOrCreate(1));
      const user10store1 = collect(api.getOrCreateForUser(1, 10));
      const user11store1 = collect(api.getOrCreateForUser(1, 11));
      const user10store2 = collect(api.getOrCreateForUser(2, 10));

      worker.pushToUser(1, 10, payload(102));
      await flushPromises();

      expect(user10store1).toEqual([payload(102)]);
      expect(user11store1).toEqual([]);
      expect(user10store2).toEqual([]);
      // Targeted, never broadcast to the store.
      expect(store1).toEqual([]);
    });

    it('an event emitted by one API reaches the tabs of the other API once (blue/green)', async () => {
      const blue = await startProcess('api');
      const green = await startProcess('api');
      const onBlue = collect(blue.getOrCreate(1));
      const onGreen = collect(green.getOrCreate(1));

      green.push(1, payload(103));
      await flushPromises();

      expect(onBlue).toEqual([payload(103)]);
      expect(onGreen).toEqual([payload(103)]);
    });

    it('a single all-in-one process (dev) delivers each event exactly once', async () => {
      const all = await startProcess('all');
      const store1 = collect(all.getOrCreate(1));
      const user10 = collect(all.getOrCreateForUser(1, 10));

      all.push(1, payload(104));
      all.pushToUser(1, 10, payload(105));
      await flushPromises();

      expect(store1).toEqual([payload(104)]);
      expect(user10).toEqual([payload(105)]);
      expect(hub.published).toHaveLength(2);
    });

    it('keeps the local delivery and never throws when Redis is down', async () => {
      const api = await startProcess('api');
      const store1 = collect(api.getOrCreate(1));
      const user10 = collect(api.getOrCreateForUser(1, 10));
      hub.publishError = new Error('ECONNREFUSED');

      expect(() => {
        api.push(1, payload(106));
        api.pushToUser(1, 10, payload(107));
      }).not.toThrow();
      await flushPromises();

      expect(store1).toEqual([payload(106)]);
      expect(user10).toEqual([payload(107)]);
    });

    it('drops bus messages without a valid store, user or payload', async () => {
      const api = await startProcess('api');
      const store1 = collect(api.getOrCreate(1));
      const user10 = collect(api.getOrCreateForUser(1, 10));
      const send = (data: unknown) =>
        hub.inject(
          SSE_BUS_REDIS_CHANNEL,
          JSON.stringify({
            v: 1,
            src: 'other-process',
            ch: NOTIFICATIONS_SSE_BUS_CHANNEL,
            data,
          }),
        );

      send(null);
      send({ scope: 'store', store_id: '1', payload: payload(1) });
      send({ scope: 'store', store_id: 0, payload: payload(1) });
      send({ scope: 'store', store_id: 1.5, payload: payload(1) });
      send({ scope: 'store', store_id: 1, payload: null });
      send({ scope: 'store', store_id: 1, payload: [payload(1)] });
      send({ scope: 'user', store_id: 1, payload: payload(1) });
      send({ scope: 'user', store_id: 1, user_id: '10', payload: payload(1) });
      send({ scope: 'everyone', store_id: 1, payload: payload(1) });

      expect(store1).toEqual([]);
      expect(user10).toEqual([]);
    });

    it('keeps the per-store refcount: one tab closing does not cut remote events to the other', async () => {
      const api = await startProcess('api');
      const worker = await startProcess('worker');
      const subject = api.getOrCreate(1);
      api.getOrCreate(1);
      const received = collect(subject);

      api.unsubscribe(1);
      worker.push(1, payload(108));
      await flushPromises();

      expect(received).toEqual([payload(108)]);
    });
  });
});
