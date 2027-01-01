/* Test doubles of the load runner (u2-05). The `-spec.ts` suffix keeps this
 * file out of the production build (`tsconfig.build.json` excludes
 * `**\/*spec.ts`) and out of jest's test match (`.spec.ts`). */
import { EventEmitter } from 'events';
import type { Prisma } from '@prisma/client';
import { IMPORT_CANCEL_CLEAR } from '../common/import-cancel-signal';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import {
  IMPORT_LOCK_ACQUIRE_ALL,
  IMPORT_LOCK_RELEASE_ALL,
  IMPORT_LOCK_RENEW_ALL,
} from './import-apply-lock.service';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplySignals,
  ImportApplyTransactions,
} from './import-apply.ports';
import type { ImportApplyDb } from './import-apply.repository';

interface Entry {
  value: string | Set<string>;
  expires_at: number | null;
}

/**
 * In-memory Redis with the commands the lock services use. `eval` runs the
 * SAME scripts by identity (the importer's three) or by shape (the legacy
 * compare-and-delete of `BulkUploadJobLockService`), with Redis semantics.
 */
export class FakeRedis {
  private readonly data = new Map<string, Entry>();
  now = 1_000_000;

  advance(ms: number): void {
    this.now += ms;
  }

  private live(key: string): Entry | undefined {
    const entry = this.data.get(key);
    if (entry && entry.expires_at !== null && entry.expires_at <= this.now) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  private str(key: string): string | null {
    const entry = this.live(key);
    return entry && typeof entry.value === 'string' ? entry.value : null;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<'OK' | null> {
    const upper = args.map((a) => String(a).toUpperCase());
    if (upper.includes('NX') && this.live(key)) return null;
    const ex = upper.indexOf('EX');
    const ttl = ex >= 0 ? Number(args[ex + 1]) : null;
    this.data.set(key, { value, expires_at: ttl === null ? null : this.now + ttl * 1000 });
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    return this.str(key);
  }

  async exists(key: string): Promise<number> {
    return this.live(key) ? 1 : 0;
  }

  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const key of keys) if (this.live(key) && this.data.delete(key)) n += 1;
    return n;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.live(key);
    if (!entry) return -2;
    if (entry.expires_at === null) return -1;
    return Math.ceil((entry.expires_at - this.now) / 1000);
  }

  async smembers(key: string): Promise<string[]> {
    const entry = this.live(key);
    return entry && entry.value instanceof Set ? [...entry.value] : [];
  }

  private expire(key: string, seconds: number): void {
    const entry = this.live(key);
    if (entry) entry.expires_at = this.now + seconds * 1000;
  }

  private sadd(key: string, member: string): void {
    const entry = this.live(key);
    if (entry && entry.value instanceof Set) entry.value.add(member);
    else this.data.set(key, { value: new Set([member]), expires_at: null });
  }

  private srem(key: string, member: string): void {
    const entry = this.live(key);
    if (entry && entry.value instanceof Set) {
      entry.value.delete(member);
      if (entry.value.size === 0) this.data.delete(key);
    }
  }

  async eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> {
    const keys = args.slice(0, numKeys);
    const argv = args.slice(numKeys);
    if (script === IMPORT_CANCEL_CLEAR) {
      const v = this.str(keys[0]);
      return v !== null && argv.includes(v) ? this.del(keys[0]) : 0;
    }
    if (script === IMPORT_LOCK_ACQUIRE_ALL) {
      const locks = keys.slice(0, -1);
      for (const [i, key] of locks.entries()) {
        const v = this.str(key);
        if (v !== null && v !== argv[0]) return [i + 1, v];
      }
      for (const key of locks) {
        await this.set(key, argv[0], 'EX', Number(argv[1]));
        this.sadd(keys[keys.length - 1], key);
      }
      this.expire(keys[keys.length - 1], Number(argv[1]));
      return [0, ''];
    }
    if (script === IMPORT_LOCK_RENEW_ALL) {
      let lost = 0;
      for (const key of keys.slice(0, -1)) {
        const v = this.str(key);
        if (v === argv[0]) this.expire(key, Number(argv[1]));
        else if (v === null) await this.set(key, argv[0], 'EX', Number(argv[1]));
        else lost += 1;
      }
      this.expire(keys[keys.length - 1], Number(argv[1]));
      return lost;
    }
    if (script === IMPORT_LOCK_RELEASE_ALL) {
      let deleted = 0;
      for (const key of keys.slice(0, -1)) {
        if (this.str(key) === argv[0]) deleted += await this.del(key);
        this.srem(keys[keys.length - 1], key);
      }
      return deleted;
    }
    if (numKeys === 1 && script.includes("redis.call('del', KEYS[1])")) {
      // Legacy compare-and-delete (`bulk-upload-job-lock.service.ts`).
      return this.str(keys[0]) === argv[0] ? this.del(keys[0]) : 0;
    }
    throw new Error('FakeRedis: unknown script');
  }
}

/**
 * Transactions as SAVEPOINTs of the harness transaction: a failing `fn` rolls
 * back exactly what it wrote, like a real `$transaction` would.
 */
export class SavepointTransactions extends ImportApplyTransactions {
  private seq = 0;
  constructor(private readonly tx: Prisma.TransactionClient) {
    super();
  }

  base(): ImportApplyDb {
    return this.tx;
  }

  async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, _options: ImportTransactionOptions): Promise<T> {
    void _options;
    this.seq += 1;
    const sp = `import_apply_spec_${this.seq}`;
    await this.tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
    try {
      const result = await fn(this.tx);
      await this.tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      await this.tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw error;
    }
  }
}

export class FixedPermissions extends ImportApplyPermissionsReader {
  /** Permissions in another store (organization runs); default `granted`. */
  readonly byStore = new Map<number, readonly string[] | 'all'>();
  constructor(public granted: readonly string[] | 'all') {
    super();
  }
  async current(snapshot: ImportJobSnapshot, storeId?: number): Promise<readonly string[] | 'all'> {
    const store = storeId ?? snapshot.store_id;
    return this.byStore.get(store) ?? this.granted;
  }
}

export class ManualSignals extends ImportApplySignals {
  shutdown = false;
  cancelled = new Set<string>();
  shutdownRequested(): boolean {
    return this.shutdown;
  }
  async cancelRequested(publicId: string): Promise<boolean> {
    return this.cancelled.has(publicId);
  }
}

/** Fake clock: `sleep` never waits; `tick` is called by spec handlers. */
export class FakeClock extends ImportApplyClock {
  constructor(public current = Date.UTC(2026, 11, 14, 12, 0, 0)) {
    super();
  }
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
  async sleep(ms: number): Promise<void> {
    this.current += ms;
  }
}

/** A queue that keeps nothing: its jobs are handed to the runner by the spec. */
class FakeQueue extends EventEmitter {
  constructor(readonly name: string) {
    super();
  }
  add = async () => ({ id: '1' });
  getJob = async () => null;
  upsertJobScheduler = async () => undefined;
  run = async () => undefined;
  close = async () => undefined;
}

/** `jest.mock('bullmq', …)`: the Nest graph with queues and no Redis. */
export const bullmqDouble = () => ({
  ...jest.requireActual('bullmq'),
  Queue: FakeQueue,
  Worker: FakeQueue,
  QueueEvents: FakeQueue,
  FlowProducer: FakeQueue,
});
