import {
  DestroyRef,
  Injectable,
  Injector,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AuthService } from '../../../core/services/auth.service';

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

/**
 * Rules a banner imposes on stored dismissals (e.g. legal-obligation notices:
 * no "don't show again", snooze capped at 15 days).
 */
export interface BannerDismissLimits {
  allowForever?: boolean;
  maxSnoozeMs?: number | null;
}

export const BANNER_DISMISS_KEY_PREFIX = 'vendix:banner-dismiss';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BANNER_SNOOZE_MS = 7 * DAY_MS;

/** Remind-me-later choices offered by the close modal (QUI-1286). */
export const BANNER_REMIND_OPTIONS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: 'Mañana', ms: DAY_MS },
  { label: 'En una semana', ms: 7 * DAY_MS },
  { label: 'En un mes', ms: 30 * DAY_MS },
];

/** Max items per account sync request (same cap as the backend DTO). */
const ACCOUNT_SYNC_BATCH = 50;

/** Upper bound between expiry re-checks (sleep, clock changes, drift). */
export const BANNER_EXPIRY_RECHECK_MAX_MS = 60 * 60 * 1000;

/** Body item of `PUT /auth/banner-dismissals`. */
interface BannerAccountItem {
  scope: string;
  banner_id: string;
  type: BannerDismissType;
  at: string;
  until?: string;
  version?: string;
}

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
 * QUI-1286: the decision lives in the user's ACCOUNT
 * (`user_settings.config.banner_dismissals`, key `<scope>:<bannerId>`, saved
 * with `PUT /auth/banner-dismissals`), so it applies on every device. The
 * browser keeps a copy under
 * `vendix:banner-dismiss:<userId>:<store-<id>|org-<id>|global>:<bannerId>`
 * (JSON `BannerDismissRecord`) so the banner hides at once and offline;
 * either copy silences it. Records written only in this browser before
 * QUI-1286 are uploaded once per context (`migrateLocalToAccount`).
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
  /** `AuthService` is resolved lazily: only when there is an account to sync. */
  private readonly injector = inject(Injector);

  /** Contexts (`<userId>:<scope>`) whose browser records were uploaded. */
  private readonly migratedContexts = new Set<string>();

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
      const accountPrefix = `${this.context().scope}:`;
      for (const [key, record] of Object.entries(this.accountRecords())) {
        if (key.startsWith(accountPrefix)) records.push(record);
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

    // QUI-1286: upload what this browser already hid (before decisions lived
    // in the account) once the account settings and the context are known.
    effect(() => {
      const ctx = this.context();
      const settings = this.auth.userSettings?.();
      if (!ctx.persist || !settings || this.migratedContexts.has(ctx.key)) return;
      this.migratedContexts.add(ctx.key);
      untracked(() => this.migrateLocalToAccount(ctx));
    });
  }

  /** Decisions saved in the user's account, keyed `<scope>:<bannerId>`. */
  private accountRecords(): Record<string, BannerDismissRecord> {
    const raw = this.auth.userSettings?.()?.config?.banner_dismissals;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, BannerDismissRecord> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (this.isRecord(value)) out[key] = value;
    }
    return out;
  }

  private accountRecord(bannerId: string): BannerDismissRecord | null {
    if (!this.context().persist) return null;
    return this.accountRecords()[`${this.context().scope}:${bannerId}`] ?? null;
  }

  private migrateLocalToAccount(ctx: BannerContext): void {
    const prefix = `${BANNER_DISMISS_KEY_PREFIX}:${ctx.key}:`;
    const storage = this.storage('local');
    const account = this.accountRecords();
    const now = Date.now();
    const items: BannerAccountItem[] = [];
    for (const key of this.storageKeys(storage, prefix)) {
      const record = this.read(storage, key);
      if (!record || !this.stillSilences(record, now)) continue;
      const bannerId = key.slice(prefix.length);
      const saved = account[`${ctx.scope}:${bannerId}`];
      if (saved && (saved.at ?? '') >= (record.at ?? '')) continue;
      items.push(this.toAccountItem(ctx.scope, bannerId, record));
    }
    if (items.length > 0) this.pushToAccount(items.slice(0, ACCOUNT_SYNC_BATCH));
  }

  private stillSilences(record: BannerDismissRecord, now: number): boolean {
    if (record.type === 'forever') return true;
    if (!record.until) return false; // session-only snoozes stay local
    const until = new Date(record.until).getTime();
    return Number.isFinite(until) && until > now;
  }

  private toAccountItem(
    scope: string,
    bannerId: string,
    record: BannerDismissRecord,
  ): BannerAccountItem {
    const item: BannerAccountItem = {
      scope,
      banner_id: bannerId,
      type: record.type,
      at: record.at,
    };
    if (record.type === 'snoozed' && record.until) item.until = record.until;
    if (record.version) item.version = record.version;
    return item;
  }

  /** Saves in the account; the browser copy already hides the banner. */
  private pushToAccount(items: BannerAccountItem[]): void {
    let api: AuthService;
    try {
      api = this.injector.get(AuthService);
    } catch {
      return; // No HTTP stack (tests, SSR): the browser copy is enough.
    }
    api.saveBannerDismissals(items).subscribe({
      next: (response) => {
        const map = response?.data?.banner_dismissals;
        if (response?.success && map) this.auth.bannerDismissalsSynced(map);
      },
      // Network/server error: the browser copy keeps it hidden here.
      error: () => undefined,
    });
  }

  /** Sync one decision of the active context to the account. */
  private syncToAccount(bannerId: string, record: BannerDismissRecord): void {
    const ctx = this.context();
    // Only with the account settings loaded (a logged-in session).
    if (!ctx.persist || !this.auth.userSettings?.()) return;
    if (!this.stillSilences(record, Date.now())) return;
    this.pushToAccount([this.toAccountItem(ctx.scope, bannerId, record)]);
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
  isDismissed(
    bannerId: string,
    version = '',
    now?: number,
    foreverVersion: string = version,
    limits: BannerDismissLimits = {},
  ): boolean {
    this.revision();
    const at = now ?? this.now();
    const key = this.contextStorageKey(bannerId);
    if (!this.context().persist) {
      return this.silences(this.memory.get(key) ?? null, version, foreverVersion, at, limits);
    }
    return [
      this.accountRecord(bannerId),
      this.read(this.storage('local'), key),
      this.read(this.storage('session'), key),
    ].some((record) => this.silences(record, version, foreverVersion, at, limits));
  }

  /**
   * A snooze silences its own `version`; "don't show again" silences
   * `foreverVersion` (defaults to `version`) and, for records written before
   * QUI-1286, the current `version` too. Banners whose content changes often
   * (e.g. numbers in the text) pass a stable `foreverVersion` so the decision
   * is really definitive.
   *
   * `limits` enforces the banner's own rules on stored records too, wherever
   * they came from: with `allowForever=false` a "don't show again" never
   * silences it, and `maxSnoozeMs` caps a snooze at `at + maxSnoozeMs`.
   */
  private silences(
    record: BannerDismissRecord | null,
    version: string,
    foreverVersion: string,
    now: number,
    limits: BannerDismissLimits = {},
  ): boolean {
    if (!record) return false;
    if (record.type === 'forever') {
      if (limits.allowForever === false) return false;
      const recorded = record.version ?? '';
      return recorded === foreverVersion || recorded === version;
    }
    if ((record.version ?? '') !== version) return false;
    if (record.type === 'snoozed') {
      // Session snoozes have no `until`: they live as long as sessionStorage.
      if (!record.until) return true;
      let until = new Date(record.until).getTime();
      const max = limits.maxSnoozeMs;
      if (max !== null && max !== undefined && max > 0) {
        const at = new Date(record.at).getTime();
        until = Number.isFinite(at) ? Math.min(until, at + max) : Math.min(until, now);
      }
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
    this.syncToAccount(bannerId, record);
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
    const record: BannerDismissRecord = {
      type: 'forever',
      at: new Date().toISOString(),
      version,
    };
    this.write('local', this.contextStorageKey(bannerId), record);
    this.syncToAccount(bannerId, record);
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
      if (this.isRecord(parsed)) return parsed;
    } catch {
      // Corrupt JSON: treat as not dismissed.
    }
    return this.memory.get(key) ?? null;
  }

  private isRecord(value: unknown): value is BannerDismissRecord {
    return (
      !!value &&
      typeof value === 'object' &&
      ((value as BannerDismissRecord).type === 'snoozed' ||
        (value as BannerDismissRecord).type === 'forever')
    );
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
