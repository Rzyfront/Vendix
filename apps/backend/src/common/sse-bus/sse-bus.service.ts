import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

/** The one Redis channel every process publishes to and every API listens on. */
export const SSE_BUS_REDIS_CHANNEL = 'vendix:sse:bus';

/** What travels through Redis. `src` is the publishing process instance. */
export interface SseBusEnvelope {
  v: 1;
  src: string;
  ch: string;
  data: unknown;
}

/** Local delivery of one logical channel; receives the raw `data` to validate. */
export type SseBusHandler = (data: unknown) => void;

const RESUBSCRIBE_MIN_MS = 1_000;
const RESUBSCRIBE_MAX_MS = 30_000;
/** At most one warning per kind of failure in this window, with a count. */
const WARN_INTERVAL_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Defensive parse of a bus message; anything unexpected is dropped. */
export function parseSseBusEnvelope(raw: string): SseBusEnvelope | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.src !== 'string' || value.src === '') return null;
  if (typeof value.ch !== 'string' || value.ch === '') return null;
  if (!('data' in value)) return null;
  return { v: 1, src: value.src, ch: value.ch, data: value.data };
}

/**
 * QUI-949 — fan-out of live SSE events across processes.
 *
 * Production runs the API and the worker as separate processes, and blue/green
 * deploys keep two APIs alive for a while. The SSE hubs keep their RxJS
 * subjects in process memory, so an event emitted by a job in the worker (or by
 * the other API) never reached the tabs connected to this API.
 *
 * Delivery rule, chosen so nothing arrives twice and nothing depends on Redis:
 * the emitting service delivers to its own subjects immediately and also calls
 * `publish`; every message carries this process instance id and the subscriber
 * drops the ones it published itself. A single process (`all`, dev) therefore
 * delivers exactly once, and when Redis is down the local delivery of today
 * keeps working.
 *
 * Only processes that serve HTTP subscribe (one dedicated connection, because
 * a connection in subscriber mode cannot run other commands), and they
 * re-subscribe on every reconnect. A worker-only process just publishes.
 * Publishing never throws and never blocks the caller.
 */
@Injectable()
export class SseBusService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SseBusService.name);
  /** Identifies this process instance in every published message. */
  readonly instanceId = randomUUID();
  private readonly handlers = new Map<string, Set<SseBusHandler>>();
  private readonly warnings = new Map<
    string,
    { at: number; suppressed: number }
  >();
  private subscriber: Redis | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RESUBSCRIBE_MIN_MS;
  private destroyed = false;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  onModuleInit(): void {
    // A worker-only process serves no HTTP, so nobody here reads the streams.
    // Same rule as `resolveVendixProcessRole` (app.module.ts, not imported to
    // avoid a cycle): only an exact `worker` opts out.
    const role = (process.env.VENDIX_PROCESS_ROLE ?? '').trim().toLowerCase();
    if (role === 'worker') return;
    this.startSubscriber();
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    this.clearRetry();
    const subscriber = this.subscriber;
    this.subscriber = null;
    if (!subscriber) return;
    subscriber.removeAllListeners();
    subscriber.on('error', () => undefined);
    // `disconnect` closes at once; `quit` would wait on a Redis that may be down.
    subscriber.disconnect();
  }

  /** Registers the local delivery of `channel` for messages from other processes. */
  register(channel: string, handler: SseBusHandler): void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
  }

  /**
   * Sends `data` to the other processes. Best effort: a serialization or Redis
   * failure is logged (throttled) and swallowed, never thrown to the emitter.
   */
  publish(channel: string, data: unknown): void {
    try {
      const envelope: SseBusEnvelope = {
        v: 1,
        src: this.instanceId,
        ch: channel,
        data,
      };
      const raw = JSON.stringify(envelope);
      void this.redis
        .publish(SSE_BUS_REDIS_CHANNEL, raw)
        .catch((error: unknown) => this.warnPublish(channel, error));
    } catch (error) {
      this.warnPublish(channel, error);
    }
  }

  private startSubscriber(): void {
    // `autoResubscribe: false`: on reconnect ioredis would re-send SUBSCRIBE
    // without a `catch`, and if that command then fails the rejection is
    // unhandled, which crashes Node. We subscribe ourselves on every `ready`
    // (first connect and each reconnect), with the rejection handled.
    const subscriber = this.redis.duplicate({ autoResubscribe: false });
    this.subscriber = subscriber;
    subscriber.on('message', (channel: string, raw: string) =>
      this.onMessage(channel, raw),
    );
    // Without a listener ioredis prints every reconnect error; keep it throttled.
    subscriber.on('error', (error: Error) =>
      this.warn('connection', `SSE bus connection error: ${error.message}`),
    );
    subscriber.on('ready', () => {
      this.retryDelay = RESUBSCRIBE_MIN_MS;
      this.subscribe(subscriber);
    });
  }

  /**
   * SUBSCRIBE on the dedicated connection. A failure (Redis dropped right
   * after `ready`, ACL error…) is retried with backoff; a later `ready` retries
   * at once. Subscribing twice to a channel is harmless.
   */
  private subscribe(subscriber: Redis): void {
    if (this.destroyed || this.subscriber !== subscriber) return;
    this.clearRetry();
    subscriber
      .subscribe(SSE_BUS_REDIS_CHANNEL)
      .then(() => {
        this.retryDelay = RESUBSCRIBE_MIN_MS;
      })
      .catch((error: unknown) => {
        if (this.destroyed || this.subscriber !== subscriber) return;
        this.warn(
          'subscribe',
          `SSE bus could not subscribe, retrying in ${this.retryDelay} ms: ${errorMessage(error)}`,
        );
        this.clearRetry();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.subscribe(subscriber);
        }, this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, RESUBSCRIBE_MAX_MS);
      });
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private onMessage(channel: string, raw: string): void {
    if (channel !== SSE_BUS_REDIS_CHANNEL) return;
    const envelope = parseSseBusEnvelope(raw);
    if (!envelope) {
      this.warn('malformed', 'SSE bus dropped a malformed message');
      return;
    }
    // Already delivered locally by the emitter: dropping the echo avoids twins.
    if (envelope.src === this.instanceId) return;
    const handlers = this.handlers.get(envelope.ch);
    if (!handlers) return;
    for (const handler of handlers) {
      try {
        handler(envelope.data);
      } catch (error) {
        this.warn(
          `handler:${envelope.ch}`,
          `SSE bus handler for "${envelope.ch}" failed: ${errorMessage(error)}`,
        );
      }
    }
  }

  private warnPublish(channel: string, error: unknown): void {
    this.warn(
      'publish',
      `SSE bus could not publish on "${channel}" (local delivery unaffected): ${errorMessage(error)}`,
    );
  }

  /** Logs the first failure of a kind, then at most once per window with a count. */
  private warn(key: string, message: string): void {
    const now = Date.now();
    const last = this.warnings.get(key);
    if (last && now - last.at < WARN_INTERVAL_MS) {
      last.suppressed += 1;
      return;
    }
    const suppressed = last?.suppressed
      ? ` (${last.suppressed} similar since the last warning)`
      : '';
    this.warnings.set(key, { at: now, suppressed: 0 });
    this.logger.warn(`${message}${suppressed}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
