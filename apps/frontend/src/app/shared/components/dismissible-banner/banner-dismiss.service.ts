import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';

export type BannerDismissType = 'snoozed' | 'forever';

/** How long the close (X) button hides a banner. */
export type BannerSnooze =
  /** Hidden until the browser tab/session ends (sessionStorage). */
  | 'session'
  /** Hidden for this many milliseconds (localStorage). */
  | number;

export interface BannerDismissRecord {
  type: BannerDismissType;
  /** ISO date when the user dismissed the banner. */
  at: string;
  /** ISO date when a snooze expires (only for `snoozed`). */
  until?: string;
  /**
   * Content version the dismissal applies to. When the banner's current
   * version differs (another obligation, period or notice), the old
   * dismissal no longer silences it.
   */
  version?: string;
}

export const BANNER_DISMISS_KEY_PREFIX = 'vendix:banner-dismiss';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BANNER_SNOOZE_MS = 7 * DAY_MS;

/** Upper bound between expiry re-checks (sleep, clock changes, drift). */
export const BANNER_EXPIRY_RECHECK_MAX_MS = 60 * 60 * 1000;

interface BannerContext {
  /** `<userId|anon>:<scope>` used in the storage/memory key. */
  key: string;
  /** `store-<id>`, `org-<id>`, `global` or `unscoped`. */
  scope: string;
  /** False without a user or without a resolvable scope: memory only. */
  persist: boolean;
}

/**
 * Persists "close" (snooze) and "don't show again" (forever) decisions for
 * dashboard banners, per user and per active panel (store or organization).
 *
 * Storage is browser-local on purpose (frontend-only change, no backend or
 * migration): the key is
 * `vendix:banner-dismiss:<userId>:<store-<id>|org-<id>|global>:<bannerId>`
 * and the value is a JSON `BannerDismissRecord`. A dismissal therefore
 * applies per user AND per browser; another device shows the banner again.
 * Reads tolerate corrupt JSON and an unavailable storage (private mode,
 * quota, SSR): the banner simply shows.
 *
 * The scope comes from the ACTIVE panel (`selectedAppType`), never from
 * whether `user.store` exists: an ORG_ADMIN session usually carries its main
 * store too, and its dismissals must not leak into that store's panel.
 *
 * Without a user id (session still hydrating), or when the store or
 * organization of the active panel cannot be resolved yet, dismissals live
 * only in memory, so the X still works for this page life but nothing is
 * persisted under a shared anonymous or `global` key. Only SUPER_ADMIN is a
 * truly global panel and persists under `global`. When the user id arrives,
 * in-memory dismissals of the same scope are migrated to the persisted key;
 * when the panel's store/organization resolves, `unscoped` dismissals of
 * this page life move to that scope.
 *
 * Snoozes expire reactively: `nextExpiry` (a pure computed) finds the nearest
 * pending `until` of the active context and an effect arms one timer there
 * (at most every hour); `visibilitychange` and `focus` also refresh `now`,
 * and the `storage` event re-reads dismissals written by other tabs.
 */
@Injectable({ providedIn: 'root' })
export class BannerDismissService {
  private readonly auth = inject(AuthFacade);

  /** Bumped on every write (or cross-tab change) so computeds re-evaluate. */
  private readonly revision = signal(0);

  /** Wall clock used by `isDismissed`; refreshed when a snooze may expire. */
  private readonly now = signal(Date.now());

  /** Keeps the dismissal for this page life when storage is unavailable. */
  private readonly memory = new Map<string, BannerDismissRecord>();

  /**
   * `<userId>:<scope>` for the active panel. `persist` is false without a
   * user or without a resolvable store/organization (memory only).
   */
  private readonly context = computed<BannerContext>(() => {
    const userId = this.auth.userId();
    const scope = this.activeScope();
    const hasUser = userId !== null && userId !== undefined;
    const owner = hasUser ? String(userId) : 'anon';
    if (scope === null) {
      return { key: `${owner}:unscoped`, scope: 'unscoped', persist: false };
    }
    return { key: `${owner}:${scope}`, scope, persist: hasUser };
  });

  /**
   * Nearest pending snooze expiry (epoch ms) of the active context, or null.
   * Pure: it only reads storage and memory; the timer lives in an effect.
   */
  readonly nextExpiry = computed<number | null>(() => {
    this.revision();
    const now = this.now();
    const prefix = `${BANNER_DISMISS_KEY_PREFIX}:${this.context().key}:`;
    const records: BannerDismissRecord[] = [];
    for (const [key, record] of this.memory) {
      if (key.startsWith(prefix)) records.push(record);
    }
    if (this.context().persist) {
      const storage = this.storage('local');
      for (const key of this.storageKeys(storage, prefix)) {
        const record = this.read(storage, key);
        if (record) records.push(record);
      }
    }
    let next: number | null = null;
    for (const record of records) {
      if (record.type !== 'snoozed' || !record.until) continue;
      const until = new Date(record.until).getTime();
      if (Number.isFinite(until) && until > now && (next === null || until < next)) {
        next = until;
      }
    }
    return next;
  });

  constructor() {
    const win = typeof window !== 'undefined' ? window : null;
    const doc = typeof document !== 'undefined' ? document : null;
    const refresh = () => this.now.set(Date.now());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(BANNER_DISMISS_KEY_PREFIX)) {
        this.revision.update((n) => n + 1);
        this.now.set(Date.now());
      }
    };
    win?.addEventListener('focus', refresh);
    win?.addEventListener('storage', onStorage);
    doc?.addEventListener('visibilitychange', refresh);
    inject(DestroyRef).onDestroy(() => {
      win?.removeEventListener('focus', refresh);
      win?.removeEventListener('storage', onStorage);
      doc?.removeEventListener('visibilitychange', refresh);
    });

    // One timer at the nearest pending expiry; re-armed whenever it changes.
    // Reads `now` too so a capped (1h) timer re-arms even if `until` is equal.
    effect((onCleanup) => {
      this.now();
      const until = this.nextExpiry();
      if (until === null) return;
      const delay = Math.min(
        Math.max(until - Date.now(), 0) + 50,
        BANNER_EXPIRY_RECHECK_MAX_MS,
      );
      const timer = setTimeout(() => this.now.set(Date.now()), delay);
      onCleanup(() => clearTimeout(timer));
    });

    // Keep what the user already closed in this page life when the context
    // resolves: anon → real user in the same scope, or `unscoped` → the store
    // or organization the panel resolves to (same session and same panel).
    let previous: BannerContext | null = null;
    effect(() => {
      const current = this.context();
      if (
        previous &&
        !previous.persist &&
        previous.key !== current.key &&
        (previous.scope === current.scope || previous.scope === 'unscoped')
      ) {
        this.migrateMemory(previous.key, current.key, current.persist);
      }
      previous = current;
    });
  }

  /** `store-<id>`, `org-<id>`, `global` (SUPER_ADMIN) or null if unresolved. */
  private activeScope(): string | null {
    const appType = this.auth.selectedAppType();
    if (appType === 'ORG_ADMIN') {
      const orgId = this.auth.userOrganization()?.id;
      return orgId !== null && orgId !== undefined ? `org-${orgId}` : null;
    }
    if (appType === 'STORE_ADMIN') {
      const store = this.auth.userStore();
      // `selectUserStore` may fall back to the `stores` array: never a scope.
      const storeId = Array.isArray(store) ? undefined : store?.id;
      return storeId !== null && storeId !== undefined ? `store-${storeId}` : null;
    }
    if (appType === 'SUPER_ADMIN') return 'global';
    return null;
  }

  /** Key in memory (always) — prefixed like the persisted one. */
  private contextStorageKey(bannerId: string): string {
    return `${BANNER_DISMISS_KEY_PREFIX}:${this.context().key}:${bannerId}`;
  }

  /** Persisted key for the active context, or null when memory-only. */
  storageKey(bannerId: string): string | null {
    return this.context().persist ? this.contextStorageKey(bannerId) : null;
  }

  /**
   * Reactive check: call it inside a `computed()` and it re-evaluates when
   * the user/store changes or a dismissal is written.
   */
  isDismissed(bannerId: string, version = '', now?: number): boolean {
    this.revision();
    const at = now ?? this.now();
    const key = this.contextStorageKey(bannerId);
    if (!this.context().persist) {
      return this.silences(this.memory.get(key) ?? null, version, at);
    }
    return [
      this.read(this.storage('local'), key),
      this.read(this.storage('session'), key),
    ].some((record) => this.silences(record, version, at));
  }

  private silences(
    record: BannerDismissRecord | null,
    version: string,
    now: number,
  ): boolean {
    if (!record) return false;
    if ((record.version ?? '') !== version) return false;
    if (record.type === 'forever') return true;
    if (record.type === 'snoozed') {
      // Session snoozes have no `until`: they live as long as sessionStorage.
      if (!record.until) return true;
      const until = new Date(record.until).getTime();
      return Number.isFinite(until) && until > now;
    }
    return false;
  }

  snooze(bannerId: string, version = '', snooze: BannerSnooze = DEFAULT_BANNER_SNOOZE_MS): void {
    const now = Date.now();
    const record: BannerDismissRecord = {
      type: 'snoozed',
      at: new Date(now).toISOString(),
      version,
    };
    if (snooze === 'session') {
      this.write('session', this.contextStorageKey(bannerId), record);
      return;
    }
    record.until = new Date(now + snooze).toISOString();
    this.write('local', this.contextStorageKey(bannerId), record);
  }

  /**
   * Snoozes until an absolute instant (epoch ms). Used to carry over a
   * deadline stored elsewhere (e.g. a legacy setting) so it expires
   * reactively like any other snooze.
   */
  snoozeUntil(bannerId: string, version: string, until: number): void {
    this.write('local', this.contextStorageKey(bannerId), {
      type: 'snoozed',
      at: new Date().toISOString(),
      until: new Date(until).toISOString(),
      version,
    });
  }

  dismissForever(bannerId: string, version = ''): void {
    this.write('local', this.contextStorageKey(bannerId), {
      type: 'forever',
      at: new Date().toISOString(),
      version,
    });
  }

  /** Moves in-memory records of `fromKey` to the `toKey` context. */
  private migrateMemory(fromKey: string, toKey: string, persist: boolean): void {
    const fromPrefix = `${BANNER_DISMISS_KEY_PREFIX}:${fromKey}:`;
    const toPrefix = `${BANNER_DISMISS_KEY_PREFIX}:${toKey}:`;
    for (const [key, record] of Array.from(this.memory)) {
      if (!key.startsWith(fromPrefix)) continue;
      const kind = record.type === 'snoozed' && !record.until ? 'session' : 'local';
      this.write(kind, toPrefix + key.slice(fromPrefix.length), record, persist);
      this.memory.delete(key);
    }
  }

  private write(
    kind: 'local' | 'session',
    key: string,
    record: BannerDismissRecord,
    persist = this.context().persist,
  ): void {
    const storage = persist ? this.storage(kind) : null;
    if (storage) {
      try {
        storage.setItem(key, JSON.stringify(record));
      } catch {
        // Quota or privacy mode: the in-memory fallback below still hides it.
      }
    }
    this.memory.set(key, record);
    this.revision.update((n) => n + 1);
  }

  private read(storage: Storage | null, key: string): BannerDismissRecord | null {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(key) ?? null;
    } catch {
      raw = null;
    }
    if (raw === null) return this.memory.get(key) ?? null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        ((parsed as BannerDismissRecord).type === 'snoozed' ||
          (parsed as BannerDismissRecord).type === 'forever')
      ) {
        return parsed as BannerDismissRecord;
      }
    } catch {
      // Corrupt JSON: treat as not dismissed.
    }
    return this.memory.get(key) ?? null;
  }

  /** Storage keys that start with `prefix` (this service's keys only). */
  private storageKeys(storage: Storage | null, prefix: string): string[] {
    if (!storage) return [];
    try {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key !== null && key.startsWith(prefix)) keys.push(key);
      }
      return keys;
    } catch {
      return [];
    }
  }

  private storage(kind: 'local' | 'session'): Storage | null {
    try {
      return kind === 'local' ? globalThis.localStorage ?? null : globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  }
}
