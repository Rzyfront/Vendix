import { isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';

import { AuthFacade } from '../store/auth/auth.facade';

/** How notices sound to one person on one device; `null` = what the store chose. */
export interface NoticeSoundPreference {
  enabled: boolean;
  /** 0-100. */
  volume: number | null;
  sound_id: string | null;
}

export const FACTORY_NOTICE_SOUND: Readonly<NoticeSoundPreference> = {
  enabled: true,
  volume: null,
  sound_id: null,
};

const STORAGE_PREFIX = 'vendix_notice_sound:';

/** A damaged or missing value counts as the factory one. */
export function readNoticeSound(raw: string | null): NoticeSoundPreference {
  try {
    const saved = JSON.parse(raw ?? 'null') as Partial<NoticeSoundPreference> | null;
    const { volume, sound_id } = saved ?? {};
    return {
      enabled: saved?.enabled !== false,
      volume: typeof volume === 'number' && volume >= 0 && volume <= 100 ? volume : null,
      sound_id: typeof sound_id === 'string' && sound_id ? sound_id : null,
    };
  } catch {
    return { ...FACTORY_NOTICE_SOUND };
  }
}

/**
 * QUI-1395 · The sound of the notices depends on the device, so it stays on it
 * and does not follow the account. The key carries the user: on a shared
 * tablet nobody changes the sound of another person.
 */
@Injectable({ providedIn: 'root' })
export class NoticeSoundPreferenceService {
  private readonly auth = inject(AuthFacade);
  /** Bumped on every save, here or in another tab: `localStorage` is not reactive. */
  private readonly saved = signal(0);

  private readonly key = computed(() => {
    const id = this.auth.user()?.id;
    return id ? `${STORAGE_PREFIX}${id}` : null;
  });

  readonly current = computed<NoticeSoundPreference>(() => {
    this.saved();
    const key = this.key();
    return readNoticeSound(key && this.storage((store) => store.getItem(key)));
  });

  readonly isFactory = computed(() => {
    const { enabled, volume, sound_id } = this.current();
    return enabled && volume === null && sound_id === null;
  });

  constructor() {
    // The landing is prerendered on a server, without `window`.
    if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
    // `storage` only fires in the other tabs of the device; without key, all was cleared.
    const refresh = ({ key }: StorageEvent) => {
      if (key === null || key === this.key()) this.saved.update((count) => count + 1);
    };
    window.addEventListener('storage', refresh);
    inject(DestroyRef).onDestroy(() => window.removeEventListener('storage', refresh));
  }

  update(change: Partial<NoticeSoundPreference>): void {
    const key = this.key();
    if (!key) return;
    const next = JSON.stringify({ ...this.current(), ...change });
    this.storage((store) => store.setItem(key, next));
    this.saved.update((count) => count + 1);
  }

  reset(): void {
    const key = this.key();
    if (!key) return;
    this.storage((store) => store.removeItem(key));
    this.saved.update((count) => count + 1);
  }

  /** Private windows and full storage throw: the store sound applies then. */
  private storage<T>(use: (store: Storage) => T): T | null {
    try {
      return use(localStorage);
    } catch {
      return null;
    }
  }
}
