import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Observable, Subject, filter, from, interval, map, merge, switchMap } from 'rxjs';
import {
  PRODUCTION_ORDER_UPDATED_EVENT,
  type ProductionOrderUpdatedPayload,
} from './production-order-events';
import { SseBusService } from '../../../common/sse-bus/sse-bus.service';

/** Logical channel of the production hub on the cross-process bus. */
export const PRODUCTION_SSE_BUS_CHANNEL = 'production';

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isIsoOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/**
 * Validates a production update received from another process (QUI-949) and
 * rebuilds it field by field, so nothing beyond the known contract reaches
 * the tabs. `store_id` is the isolation key, as in the local map.
 */
export function parseProductionBusMessage(
  data: unknown,
): { store_id: number; payload: ProductionOrderUpdatedPayload } | null {
  if (typeof data !== 'object' || data === null) return null;
  const { store_id, payload } = data as Record<string, unknown>;
  if (!isId(store_id)) return null;
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (p.type !== PRODUCTION_ORDER_UPDATED_EVENT) return null;
  if (!isId(p.store_id) || !isId(p.id)) return null;
  if (typeof p.status !== 'string') return null;
  if (p.order_id !== null && !isId(p.order_id)) return null;
  if (!isIsoOrNull(p.started_at) || !isIsoOrNull(p.produced_at)) return null;
  if (
    p.estimated_minutes !== null &&
    !(
      typeof p.estimated_minutes === 'number' &&
      Number.isFinite(p.estimated_minutes)
    )
  ) {
    return null;
  }
  // QUI-1013 r1: the Planta stream filters by plant, so the plant must
  // survive the bus (absent = the emitter did not read it).
  if (p.plant_id !== undefined && p.plant_id !== null && !isId(p.plant_id)) {
    return null;
  }
  return {
    store_id,
    payload: {
      type: PRODUCTION_ORDER_UPDATED_EVENT,
      store_id: p.store_id,
      id: p.id,
      order_id: p.order_id,
      status: p.status,
      started_at: p.started_at,
      produced_at: p.produced_at,
      estimated_minutes: p.estimated_minutes,
      ...(p.plant_id !== undefined && { plant_id: p.plant_id }),
    },
  };
}

/**
 * QUI-1002 — one RxJS Subject per store for the live production stream.
 * Separate from NotificationsSseService on purpose: these events never create
 * notifications. Subscriber counting mirrors the notifications service so the
 * last disconnect tears the subject down.
 *
 * QUI-949 — updates are also published on the cross-process bus: a cron of the
 * worker (`payment-timeout-cleanup`) cancels the production orders of unpaid
 * sales, and the tabs live in the API process. Local delivery stays immediate.
 */
@Injectable()
export class ProductionSseService {
  private readonly logger = new Logger(ProductionSseService.name);
  private subjects = new Map<number, Subject<ProductionOrderUpdatedPayload>>();
  private subscriberCounts = new Map<number, number>();

  constructor(@Optional() private readonly bus?: SseBusService) {
    this.bus?.register(PRODUCTION_SSE_BUS_CHANNEL, (data) => {
      const message = parseProductionBusMessage(data);
      if (message) this.deliver(message.store_id, message.payload);
    });
  }

  getOrCreate(store_id: number): Subject<ProductionOrderUpdatedPayload> {
    if (!this.subjects.has(store_id)) {
      this.subjects.set(store_id, new Subject());
      this.subscriberCounts.set(store_id, 0);
    }
    this.subscriberCounts.set(store_id, (this.subscriberCounts.get(store_id) || 0) + 1);
    return this.subjects.get(store_id)!;
  }

  push(store_id: number, payload: ProductionOrderUpdatedPayload): void {
    this.deliver(store_id, payload);
    this.bus?.publish(PRODUCTION_SSE_BUS_CHANNEL, { store_id, payload });
  }

  /** Local fan-out only: the tabs of this process subscribed to the store. */
  private deliver(
    store_id: number,
    payload: ProductionOrderUpdatedPayload,
  ): void {
    const subject = this.subjects.get(store_id);
    if (subject && !subject.closed) {
      subject.next(payload);
    }
  }

  @OnEvent(PRODUCTION_ORDER_UPDATED_EVENT)
  onProductionOrderUpdated(payload: ProductionOrderUpdatedPayload): void {
    if (payload?.store_id == null) return;
    this.push(payload.store_id, payload);
  }

  /**
   * The SSE body of one connection: live `production_order.updated` events
   * plus a 30 s heartbeat. The subscription is released when the request
   * closes. Shared by Producción (`store/production-orders/stream`) and Planta
   * (`store/manufacturing/orders/stream`), each behind its own industry guard.
   *
   * `accept` (QUI-1013 r1) filters the events of the connection, e.g. Planta
   * drops other plants' orders for a user restricted to some plants. It may
   * resolve later: the subscription and its release are registered first.
   */
  stream(
    store_id: number,
    req: { on(event: 'close', listener: () => void): unknown },
    accept?: Promise<(payload: ProductionOrderUpdatedPayload) => boolean>,
  ): Observable<MessageEvent> {
    const subject = this.getOrCreate(store_id);
    req.on('close', () => this.unsubscribe(store_id));
    const events$: Observable<ProductionOrderUpdatedPayload> = accept
      ? from(accept).pipe(switchMap((keep) => subject.pipe(filter(keep))))
      : subject;
    const live$ = events$.pipe(
      map((payload) => ({ data: JSON.stringify(payload) }) as MessageEvent),
    );
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ data: `: heartbeat ${Date.now()}` }) as MessageEvent),
    );
    return merge(live$, heartbeat$);
  }

  unsubscribe(store_id: number): void {
    const count = (this.subscriberCounts.get(store_id) || 1) - 1;
    if (count <= 0) {
      this.logger.log(`All production subscribers disconnected for store ${store_id}`);
      const subject = this.subjects.get(store_id);
      if (subject) {
        subject.complete();
        this.subjects.delete(store_id);
      }
      this.subscriberCounts.delete(store_id);
    } else {
      this.subscriberCounts.set(store_id, count);
    }
  }
}
