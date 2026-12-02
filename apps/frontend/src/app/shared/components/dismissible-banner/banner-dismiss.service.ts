import { Injectable, computed, inject, signal } from '@angular/core';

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

/**
 * Persists "close" (snooze) and "don't show again" (forever) decisions for
 * dashboard banners, per user and per store/organization.
 *
 * Storage is browser-local on purpose (frontend-only change): the key is
 * `vendix:banner-dismiss:<userId>:<store-<id>|org-<id>>:<bannerId>` and the
 * value is a JSON `BannerDismissRecord`. Reads tolerate corrupt JSON and an
 * unavailable storage (private mode, quota, SSR): the banner simply shows.
 */
@Injectable({ providedIn: 'root' })
export class BannerDismissService {
  private readonly auth = inject(AuthFacade);

  /** Bumped on every write so `isDismissed` computeds re-evaluate. */
  private readonly revision = signal(0);

  /** `<userId>:<scope>` for the active context, or null without a user. */
  private readonly contextKey = computed<string | null>(() => {
    const userId = this.auth.userId();
    if (userId === null || userId === undefined) return null;
    const storeId = this.auth.userStore()?.id;
    const orgId = this.auth.userOrganization()?.id;
    const scope =
      storeId !== null && storeId !== undefined
        ? `store-${storeId}`
        : orgId !== null && orgId !== undefined
          ? `org-${orgId}`
          : 'global';
    return `${userId}:${scope}`;
  });

  storageKey(bannerId: string): string | null {
    const ctx = this.contextKey();
    return ctx ? `${BANNER_DISMISS_KEY_PREFIX}:${ctx}:${bannerId}` : null;
  }

  /**
   * Reactive check: call it inside a `computed()` and it re-evaluates when
   * the user/store changes or a dismissal is written.
   */
  isDismissed(bannerId: string, version = '', now = Date.now()): boolean {
    this.revision();
    const key = this.storageKey(bannerId);
    if (!key) return false;
    return [
      this.read(this.storage('local'), key),
      this.read(this.storage('session'), key),
    ].some((record) => this.silences(record, version, now));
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
    const key = this.storageKey(bannerId);
    const storage = this.storage(kind);
    if (key && storage) {
      try {
        storage.setItem(key, JSON.stringify(record));
      } catch {
        // Quota or privacy mode: the in-memory fallback below still hides it.
      }
    }
    if (key) this.memory.set(key, record);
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
