import { Injectable, Logger, Optional } from '@nestjs/common';
import { Subject } from 'rxjs';
import { SseNotificationPayload } from './interfaces/notification-events.interface';
import { SseBusService } from '../../../common/sse-bus/sse-bus.service';

/** Logical channel of the store notifications hub on the cross-process bus. */
export const NOTIFICATIONS_SSE_BUS_CHANNEL = 'notifications';

/** What `push` / `pushToUser` send to the other processes (QUI-949). */
export type NotificationsBusMessage =
  | { scope: 'store'; store_id: number; payload: SseNotificationPayload }
  | {
      scope: 'user';
      store_id: number;
      user_id: number;
      payload: SseNotificationPayload;
    };

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * Validates a message received from another process. The store and user ids
 * are the isolation key (same as the local maps), so anything that is not a
 * positive integer is dropped. The payload shape is free-form today (KDS,
 * tables, Vexi… multiplex on this hub), so only "is an object" is required.
 */
export function parseNotificationsBusMessage(
  data: unknown,
): NotificationsBusMessage | null {
  if (typeof data !== 'object' || data === null) return null;
  const o = data as Record<string, unknown>;
  const payload = o.payload;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  if (!isId(o.store_id)) return null;
  if (o.scope === 'store') {
    return {
      scope: 'store',
      store_id: o.store_id,
      payload: payload as SseNotificationPayload,
    };
  }
  if (o.scope === 'user' && isId(o.user_id)) {
    return {
      scope: 'user',
      store_id: o.store_id,
      user_id: o.user_id,
      payload: payload as SseNotificationPayload,
    };
  }
  return null;
}

/**
 * Store SSE hub. Every `push` / `pushToUser` is delivered to the subjects of
 * this process at once and also published on the cross-process bus, so a job
 * running in the worker (or the other API during a blue/green deploy) reaches
 * the tabs connected here (QUI-949). See `SseBusService` for the no-duplicate
 * and Redis-down rules. Without the bus (unit tests) it is local-only, as before.
 */
@Injectable()
export class NotificationsSseService {
  private readonly logger = new Logger(NotificationsSseService.name);
  // Per-store subject (broadcast). Used when we want all connected users of a
  // store to receive the event (e.g. order created → all cashiers see it).
  private subjects = new Map<number, Subject<SseNotificationPayload>>();
  private subscriberCounts = new Map<number, number>();
  // Per-store × per-user subject (targeted). Used for notifications that
  // belong to a single user (e.g. "your appointment is starting now" → only
  // the assigned provider sees the bell + hears the sound).
  private userSubjects = new Map<
    number,
    Map<number, Subject<SseNotificationPayload>>
  >();
  // Refcount per (store, user), mirroring `subscriberCounts` for the
  // per-store subject. Without it, the FIRST tab/device disconnect of a user
  // would `complete()` + `delete()` the SHARED per-user subject, killing
  // targeted events for that same user's other still-open connections.
  private userSubscriberCounts = new Map<number, Map<number, number>>();

  constructor(@Optional() private readonly bus?: SseBusService) {
    this.bus?.register(NOTIFICATIONS_SSE_BUS_CHANNEL, (data) => {
      const message = parseNotificationsBusMessage(data);
      if (!message) return;
      if (message.scope === 'user') {
        this.deliverToUser(message.store_id, message.user_id, message.payload);
      } else {
        this.deliverToStore(message.store_id, message.payload);
      }
    });
  }

  getOrCreate(store_id: number): Subject<SseNotificationPayload> {
    if (!this.subjects.has(store_id)) {
      this.subjects.set(store_id, new Subject());
      this.subscriberCounts.set(store_id, 0);
    }
    this.subscriberCounts.set(
      store_id,
      (this.subscriberCounts.get(store_id) || 0) + 1,
    );
    return this.subjects.get(store_id)!;
  }

  push(store_id: number, payload: SseNotificationPayload) {
    this.deliverToStore(store_id, payload);
    this.bus?.publish(NOTIFICATIONS_SSE_BUS_CHANNEL, {
      scope: 'store',
      store_id,
      payload,
    } satisfies NotificationsBusMessage);
  }

  /**
   * Targeted push to a single user within a store. Returns silently if the
   * user is not currently connected via SSE — web-push delivery is handled
   * separately by `NotificationsPushService.sendToUser`.
   */
  pushToUser(
    store_id: number,
    user_id: number,
    payload: SseNotificationPayload,
  ): void {
    this.deliverToUser(store_id, user_id, payload);
    this.bus?.publish(NOTIFICATIONS_SSE_BUS_CHANNEL, {
      scope: 'user',
      store_id,
      user_id,
      payload,
    } satisfies NotificationsBusMessage);
  }

  /** Local fan-out only: the tabs of this process subscribed to the store. */
  private deliverToStore(
    store_id: number,
    payload: SseNotificationPayload,
  ): void {
    const subject = this.subjects.get(store_id);
    if (subject && !subject.closed) {
      subject.next(payload);
    }
  }

  /** Local fan-out only: the tabs of this process of that (store, user). */
  private deliverToUser(
    store_id: number,
    user_id: number,
    payload: SseNotificationPayload,
  ): void {
    const byUser = this.userSubjects.get(store_id);
    const subject = byUser?.get(user_id);
    if (subject && !subject.closed) {
      subject.next(payload);
    }
  }

  /**
   * Register a per-user subject so `pushToUser` can later target it.
   * Returns the created Subject — the caller wraps it as an Observable.
   */
  getOrCreateForUser(
    store_id: number,
    user_id: number,
  ): Subject<SseNotificationPayload> {
    let byUser = this.userSubjects.get(store_id);
    if (!byUser) {
      byUser = new Map();
      this.userSubjects.set(store_id, byUser);
    }
    if (!byUser.has(user_id)) {
      byUser.set(user_id, new Subject());
    }
    // Increment the per-user refcount (create the store bucket lazily).
    let counts = this.userSubscriberCounts.get(store_id);
    if (!counts) {
      counts = new Map();
      this.userSubscriberCounts.set(store_id, counts);
    }
    counts.set(user_id, (counts.get(user_id) || 0) + 1);
    return byUser.get(user_id)!;
  }

  /**
   * Decrement the per-user subscriber count and clean up when zero. Called
   * by the controller on `req.on('close')`. Only the LAST connection for a
   * given (store, user) completes and removes the shared Subject — earlier
   * closes (other tabs/devices of the same user) just decrement the count so
   * the remaining connections keep receiving targeted events.
   */
  unsubscribeUser(store_id: number, user_id: number): void {
    const counts = this.userSubscriberCounts.get(store_id);
    const remaining = (counts?.get(user_id) ?? 1) - 1;
    if (remaining > 0) {
      counts!.set(user_id, remaining);
      return;
    }

    // Last subscriber for this user closed — drop the refcount entry and
    // tear down the shared per-user subject.
    if (counts) {
      counts.delete(user_id);
      if (counts.size === 0) {
        this.userSubscriberCounts.delete(store_id);
      }
    }

    const byUser = this.userSubjects.get(store_id);
    if (!byUser) return;
    const subject = byUser.get(user_id);
    if (subject) {
      subject.complete();
      byUser.delete(user_id);
    }
    if (byUser.size === 0) {
      this.userSubjects.delete(store_id);
    }
  }

  unsubscribe(store_id: number): void {
    const count = (this.subscriberCounts.get(store_id) || 1) - 1;
    if (count <= 0) {
      this.logger.log(
        `All subscribers disconnected for store ${store_id}, cleaning up Subject`,
      );
      this.removeStore(store_id);
      this.subscriberCounts.delete(store_id);
    } else {
      this.subscriberCounts.set(store_id, count);
    }
  }

  removeStore(store_id: number) {
    const subject = this.subjects.get(store_id);
    if (subject) {
      subject.complete();
      this.subjects.delete(store_id);
    }
    const byUser = this.userSubjects.get(store_id);
    if (byUser) {
      for (const sub of byUser.values()) {
        sub.complete();
      }
      this.userSubjects.delete(store_id);
    }
    // Drop any residual per-user refcounts for this store so a full
    // teardown does not leak the counter map.
    this.userSubscriberCounts.delete(store_id);
  }
}
