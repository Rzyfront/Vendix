import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';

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
 * Without a user id (session still hydrating) dismissals live only in memory
 * under an `anon` context, so the X still works for this page life but
 * nothing is persisted under a shared anonymous key.
 *
 * Snoozes expire reactively: a `now` signal is refreshed by a timer at the
 * nearest pending `until` (at most every hour), on `visibilitychange` and on
 * `focus`; the `storage` event re-reads dismissals written by other tabs.
 */
@Injectable({ providedIn: 'root' })
export class BannerDismissService {
  private readonly auth = inject(AuthFacade);

  /** Bumped on every write (or cross-tab change) so computeds re-evaluate. */
  private readonly revision = signal(0);

  /** Wall clock used by `isDismissed`; refreshed when a snooze may expire. */
  private readonly now = signal(Date.now());

  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private expiryAt: number | null = null;

  constructor() {
    const win = typeof window !== 'undefined' ? window : null;
    const doc = typeof document !== 'undefined' ? document : null;
    const refresh = () => this.refreshNow();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(BANNER_DISMISS_KEY_PREFIX)) {
        this.revision.update((n) => n + 1);
        this.refreshNow();
      }
    };
    win?.addEventListener('focus', refresh);
    win?.addEventListener('storage', onStorage);
    doc?.addEventListener('visibilitychange', refresh);
    inject(DestroyRef).onDestroy(() => {
      win?.removeEventListener('focus', refresh);
      win?.removeEventListener('storage', onStorage);
      doc?.removeEventListener('visibilitychange', refresh);
      this.clearExpiryTimer();
    });
  }

  /** `<userId>:<scope>` for the active panel; `persist` is false without a user. */
  private readonly context = computed<{ key: string; persist: boolean }>(() => {
    const userId = this.auth.userId();
    const scope = this.activeScope();
    if (userId === null || userId === undefined) {
      return { key: `anon:${scope}`, persist: false };
    }
    return { key: `${userId}:${scope}`, persist: true };
  });

  private activeScope(): string {
    const appType = this.auth.selectedAppType();
    if (appType === 'ORG_ADMIN') {
      const orgId = this.auth.userOrganization()?.id;
      return orgId !== null && orgId !== undefined ? `org-${orgId}` : 'global';
    }
    if (appType === 'STORE_ADMIN') {
      const store = this.auth.userStore();
      // `selectUserStore` may fall back to the `stores` array: never a scope.
      const storeId = Array.isArray(store) ? undefined : store?.id;
      return storeId !== null && storeId !== undefined ? `store-${storeId}` : 'global';
    }
    return 'global';
  }

  /** Key in memory (always) — prefixed like the persisted one. */
  private contextStorageKey(bannerId: string): string {
    return `${BANNER_DISMISS_KEY_PREFIX}:${this.context().key}:${bannerId}`;
  }

  /** Persisted key for the active context, or null without a user. */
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

  /** Re-reads the clock; computeds depending on `isDismissed` re-evaluate. */
  private refreshNow(): void {
    this.clearExpiryTimer();
    this.now.set(Date.now());
  }

  /** Arms one timer at the nearest pending expiry (capped to an hour). */
  private scheduleExpiry(until: number): void {
    if (this.expiryAt !== null && this.expiryAt <= until) return;
    this.clearExpiryTimer();
    this.expiryAt = until;
    const delay = Math.min(
      Math.max(until - Date.now(), 0) + 50,
      BANNER_EXPIRY_RECHECK_MAX_MS,
    );
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.expiryAt = null;
      this.now.set(Date.now());
    }, delay);
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.expiryAt = null;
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
      const active = Number.isFinite(until) && until > now;
      if (active) this.scheduleExpiry(until);
      return active;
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
      this.write('session', bannerId, record);
      return;
    }
    record.until = new Date(now + snooze).toISOString();
    this.write('local', bannerId, record);
  }

  dismissForever(bannerId: string, version = ''): void {
    this.write('local', bannerId, {
      type: 'forever',
      at: new Date().toISOString(),
      version,
    });
  }

  private write(
    kind: 'local' | 'session',
    bannerId: string,
    record: BannerDismissRecord,
  ): void {
    const key = this.contextStorageKey(bannerId);
    const storage = this.context().persist ? this.storage(kind) : null;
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

  /** Keeps the dismissal for this page life when storage is unavailable. */
  private readonly memory = new Map<string, BannerDismissRecord>();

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

  private storage(kind: 'local' | 'session'): Storage | null {
    try {
      return kind === 'local' ? globalThis.localStorage ?? null : globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  }
}
