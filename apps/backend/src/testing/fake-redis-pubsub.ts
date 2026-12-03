import type Redis from 'ioredis';

type MessageListener = (channel: string, raw: string) => void;

/**
 * QUI-949 — in-memory stand-in for a Redis server, only for pub/sub. Every
 * `client()` behaves like one ioredis client of one process: `publish` reaches
 * every `duplicate()` subscribed to the channel, across all clients of the hub.
 * A `duplicate()` emits `ready` once connected, like ioredis; `goDown()` drops
 * every subscription (lost sockets) and `goUp()` emits `ready` again.
 * No network, no real Redis.
 */
export class FakeRedisPubSub {
  private readonly subscribers = new Map<string, Set<FakeSubscriber>>();
  private readonly connections = new Set<FakeSubscriber>();
  private up = true;
  /** When set, the next `publish` calls reject with this error. */
  publishError: Error | null = null;
  /** When set, `subscribe` rejects this many times before succeeding. */
  subscribeFailures = 0;
  duplicates = 0;
  /** Options passed to each `duplicate()`, in order. */
  readonly duplicateOptions: unknown[] = [];
  readonly published: Array<{ channel: string; raw: string }> = [];

  client(): Redis {
    const client = {
      publish: (channel: string, raw: string): Promise<number> => {
        if (this.publishError) return Promise.reject(this.publishError);
        this.published.push({ channel, raw });
        const subs = [...(this.subscribers.get(channel) ?? [])];
        for (const sub of subs) sub.deliver(channel, raw);
        return Promise.resolve(subs.length);
      },
      duplicate: (options?: unknown): Redis => {
        this.duplicates += 1;
        this.duplicateOptions.push(options);
        const sub = new FakeSubscriber(this);
        this.connections.add(sub);
        if (this.up) void Promise.resolve().then(() => sub.emit('ready'));
        return sub as unknown as Redis;
      },
    };
    return client as unknown as Redis;
  }

  /** Raw message straight on the wire, as another (maybe broken) publisher would. */
  inject(channel: string, raw: string): void {
    for (const sub of [...(this.subscribers.get(channel) ?? [])]) {
      sub.deliver(channel, raw);
    }
  }

  /** Redis goes away: every subscriber connection loses its subscriptions. */
  goDown(): void {
    this.up = false;
    for (const set of this.subscribers.values()) set.clear();
  }

  /** Redis is back: every open subscriber connection reconnects (`ready`). */
  goUp(): void {
    this.up = true;
    for (const sub of this.connections) sub.emit('ready');
  }

  isUp(): boolean {
    return this.up;
  }

  subscriberCount(channel: string): number {
    return this.subscribers.get(channel)?.size ?? 0;
  }

  /** @internal */
  add(channel: string, sub: FakeSubscriber): void {
    let set = this.subscribers.get(channel);
    if (!set) {
      set = new Set();
      this.subscribers.set(channel, set);
    }
    set.add(sub);
  }

  /** @internal */
  remove(sub: FakeSubscriber): void {
    this.connections.delete(sub);
    for (const set of this.subscribers.values()) set.delete(sub);
  }
}

class FakeSubscriber {
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  disconnected = false;

  constructor(private readonly hub: FakeRedisPubSub) {}

  on(event: string, listener: (...args: any[]) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  subscribe(channel: string): Promise<number> {
    if (!this.hub.isUp()) {
      return Promise.reject(
        new Error('Reached the max retries per request limit'),
      );
    }
    if (this.hub.subscribeFailures > 0) {
      this.hub.subscribeFailures -= 1;
      return Promise.reject(new Error('Connection is closed.'));
    }
    this.hub.add(channel, this);
    return Promise.resolve(1);
  }

  disconnect(): void {
    this.disconnected = true;
    this.hub.remove(this);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  deliver(channel: string, raw: string): void {
    const listeners = this.listeners.get('message') as
      | Set<MessageListener>
      | undefined;
    for (const listener of [...(listeners ?? [])]) listener(channel, raw);
  }
}

/** Lets pending promise callbacks (subscribe/publish) settle. */
export const flushPromises = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
