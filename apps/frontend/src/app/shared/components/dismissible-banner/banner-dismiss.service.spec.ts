import { TestBed } from '@angular/core/testing';
import { computed, provideZonelessChangeDetection, signal } from '@angular/core';

import { of } from 'rxjs';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AuthService } from '../../../core/services/auth.service';
import {
  BANNER_DISMISS_KEY_PREFIX,
  BannerDismissService,
  DAY_MS,
} from './banner-dismiss.service';

describe('BannerDismissService', () => {
  const userId = signal<number | null>(7);
  const userStore = signal<{ id: number } | null>({ id: 3 });
  const userOrganization = signal<{ id: number } | null>({ id: 1 });
  const selectedAppType = signal<string | null>('STORE_ADMIN');
  let service: BannerDismissService;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    userId.set(7);
    userStore.set({ id: 3 });
    userOrganization.set({ id: 1 });
    selectedAppType.set('STORE_ADMIN');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userId, userStore, userOrganization, selectedAppType } },
      ],
    });
    service = TestBed.inject(BannerDismissService);
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });

  it('uses the key vendix:banner-dismiss:<userId>:<store|org>:<bannerId>', () => {
    expect(service.storageKey('fiscal-obligation')).toBe(
      `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:fiscal-obligation`,
    );
  });

  it('ORG_ADMIN scopes by organization even when the session carries a store', () => {
    selectedAppType.set('ORG_ADMIN');
    userStore.set({ id: 3 });
    expect(service.storageKey('fiscal-obligation')).toBe(
      `${BANNER_DISMISS_KEY_PREFIX}:7:org-1:fiscal-obligation`,
    );
    service.dismissForever('fiscal-obligation', 'invoicing');
    selectedAppType.set('STORE_ADMIN');
    expect(service.storageKey('fiscal-obligation')).toBe(
      `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:fiscal-obligation`,
    );
    expect(service.isDismissed('fiscal-obligation', 'invoicing')).toBeFalse();
  });

  it('only SUPER_ADMIN persists under global', () => {
    selectedAppType.set('SUPER_ADMIN');
    expect(service.storageKey('promo')).toBe(`${BANNER_DISMISS_KEY_PREFIX}:7:global:promo`);
  });

  it('an unresolved store/organization is memory-only (never a shared global key)', () => {
    // STORE_ADMIN with the `stores` array fallback.
    userStore.set([{ id: 3 }, { id: 4 }] as unknown as { id: number });
    expect(service.storageKey('promo')).toBeNull();
    service.dismissForever('promo');
    expect(service.isDismissed('promo')).toBeTrue();
    expect(localStorage.length).toBe(0);
    // ORG_ADMIN without organization, and the default/unknown panel.
    selectedAppType.set('ORG_ADMIN');
    userOrganization.set(null);
    expect(service.storageKey('promo')).toBeNull();
    selectedAppType.set(null);
    expect(service.storageKey('promo')).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('an X pressed while unscoped survives when the store or organization resolves', () => {
    userStore.set(null);
    TestBed.tick();
    expect(service.storageKey('promo')).toBeNull();
    service.snooze('promo', 'v1', DAY_MS);
    service.snooze('sub', 'grace', 'session');
    userStore.set({ id: 3 });
    TestBed.tick();
    expect(service.isDismissed('promo', 'v1')).toBeTrue();
    expect(service.isDismissed('sub', 'grace')).toBeTrue();
    expect(
      JSON.parse(localStorage.getItem(`${BANNER_DISMISS_KEY_PREFIX}:7:store-3:promo`)!).type,
    ).toBe('snoozed');
    expect(sessionStorage.getItem(`${BANNER_DISMISS_KEY_PREFIX}:7:store-3:sub`)).not.toBeNull();

    // Same for an organization panel, and for an anonymous unscoped X.
    selectedAppType.set('ORG_ADMIN');
    userOrganization.set(null);
    userId.set(null);
    TestBed.tick();
    service.dismissForever('org-promo');
    userId.set(7);
    userOrganization.set({ id: 1 });
    TestBed.tick();
    expect(service.isDismissed('org-promo')).toBeTrue();
    expect(localStorage.getItem(`${BANNER_DISMISS_KEY_PREFIX}:7:org-1:org-promo`)).not.toBeNull();
  });

  it('snoozeUntil records an absolute deadline that expires like any snooze', () => {
    const until = Date.now() + 1000;
    service.snoozeUntil('fiscal', 'payroll', until);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('fiscal')!)!);
    expect(raw.type).toBe('snoozed');
    expect(new Date(raw.until).getTime()).toBe(until);
    expect(service.isDismissed('fiscal', 'payroll', until - 1)).toBeTrue();
    expect(service.isDismissed('fiscal', 'payroll', until + 1)).toBeFalse();
  });

  it('without a user id the X works in memory only (anon) and nothing is persisted', () => {
    userId.set(null);
    expect(service.storageKey('promo')).toBeNull();
    service.snooze('promo', 'v1', DAY_MS);
    expect(service.isDismissed('promo', 'v1')).toBeTrue();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('when the user id arrives, anon dismissals of the same scope move to the persisted key', () => {
    userId.set(null);
    TestBed.tick();
    service.snooze('promo', 'v1', DAY_MS);
    service.snooze('sub', 'grace', 'session');
    userId.set(7);
    TestBed.tick();
    expect(service.isDismissed('promo', 'v1')).toBeTrue();
    expect(service.isDismissed('sub', 'grace')).toBeTrue();
    const promo = JSON.parse(localStorage.getItem(service.storageKey('promo')!)!);
    expect(promo.type).toBe('snoozed');
    expect(sessionStorage.getItem(service.storageKey('sub')!)).not.toBeNull();
    // Another store is another scope: nothing migrated there.
    userStore.set({ id: 4 });
    expect(service.isDismissed('promo', 'v1')).toBeFalse();
  });

  it('snooze hides the banner until the snooze expires', () => {
    service.snooze('promo', 'v1', 7 * DAY_MS);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('promo')!)!);
    expect(raw.type).toBe('snoozed');
    expect(raw.version).toBe('v1');
    expect(service.isDismissed('promo', 'v1')).toBeTrue();
    expect(service.isDismissed('promo', 'v1', Date.now() + 8 * DAY_MS)).toBeFalse();
  });

  it('dismissForever persists and never expires for the same version', () => {
    service.dismissForever('promo', 'v1');
    expect(service.isDismissed('promo', 'v1', Date.now() + 365 * DAY_MS)).toBeTrue();
  });

  it('a banner that forbids "forever" and caps snoozes ignores stored records beyond its rules (QUI-1286)', () => {
    const limits = { allowForever: false, maxSnoozeMs: 15 * DAY_MS };
    const key = service.storageKey('fiscal-obligation')!;
    const at = new Date().toISOString();
    // A "forever" record of the critical notice (written outside the modal).
    localStorage.setItem(key, JSON.stringify({ type: 'forever', at, version: 'invoicing:critical' }));
    expect(service.isDismissed('fiscal-obligation', 'invoicing:critical')).toBeTrue();
    expect(
      service.isDismissed('fiscal-obligation', 'invoicing:critical', undefined, 'invoicing:critical', limits),
    ).toBeFalse();
    // A snooze until 2099 counts only up to `at + 15 days`.
    localStorage.setItem(
      key,
      JSON.stringify({ type: 'snoozed', at, until: '2099-01-01T00:00:00.000Z', version: 'invoicing:critical' }),
    );
    const check = (now: number) =>
      service.isDismissed('fiscal-obligation', 'invoicing:critical', now, 'invoicing:critical', limits);
    expect(check(Date.now() + 14 * DAY_MS)).toBeTrue();
    expect(check(Date.now() + 16 * DAY_MS)).toBeFalse();
  });

  it('a new content version shows the banner again', () => {
    service.dismissForever('fiscal-obligation', 'payroll');
    expect(service.isDismissed('fiscal-obligation', 'invoicing,payroll')).toBeFalse();
  });

  it('is scoped per store and per user', () => {
    service.dismissForever('promo');
    userStore.set({ id: 4 });
    expect(service.isDismissed('promo')).toBeFalse();
    userStore.set({ id: 3 });
    userId.set(8);
    expect(service.isDismissed('promo')).toBeFalse();
    userId.set(7);
    expect(service.isDismissed('promo')).toBeTrue();
  });

  it('session snooze lives in sessionStorage, not localStorage', () => {
    service.snooze('subscription-status', 'grace_soft:', 'session');
    const key = service.storageKey('subscription-status')!;
    expect(localStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem(key)).not.toBeNull();
    expect(service.isDismissed('subscription-status', 'grace_soft:')).toBeTrue();
  });

  it('tolerates corrupt JSON (banner shows)', () => {
    localStorage.setItem(service.storageKey('promo')!, '{not json');
    expect(service.isDismissed('promo')).toBeFalse();
  });

  it('tolerates an unavailable localStorage and still hides for this page life', () => {
    spyOn(Storage.prototype, 'getItem').and.throwError('denied');
    spyOn(Storage.prototype, 'setItem').and.throwError('denied');
    expect(service.isDismissed('promo')).toBeFalse();
    expect(() => service.dismissForever('promo')).not.toThrow();
    expect(service.isDismissed('promo')).toBeTrue();
  });

  it('re-reads dismissals written by another tab (storage event)', () => {
    const key = service.storageKey('promo')!;
    expect(service.isDismissed('promo')).toBeFalse();
    localStorage.setItem(key, JSON.stringify({ type: 'forever', at: new Date().toISOString(), version: '' }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(service.isDismissed('promo')).toBeTrue();
  });
});

describe('BannerDismissService snooze expiry (fake clock)', () => {
  /** Moves the fake clock in steps, flushing effects so timers re-arm. */
  function advance(ms: number): void {
    const step = 30 * 60_000;
    for (let left = ms; left > 0; left -= step) {
      jasmine.clock().tick(Math.min(step, left));
      TestBed.tick();
    }
  }

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-01T10:00:00Z'));
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: {
            userId: signal(7),
            userStore: signal({ id: 3 }),
            userOrganization: signal({ id: 1 }),
            selectedAppType: signal('STORE_ADMIN'),
          },
        },
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    localStorage.clear();
  });

  it('a snoozed banner shows again when `until` passes, without reloading', () => {
    const service = TestBed.inject(BannerDismissService);
    const dismissed = computed(() => service.isDismissed('fiscal-obligation', 'invoicing:critical'));
    service.snooze('fiscal-obligation', 'invoicing:critical', DAY_MS);
    TestBed.tick(); // the effect arms the expiry timer
    expect(service.nextExpiry()).toBe(Date.now() + DAY_MS);
    expect(dismissed()).toBeTrue();
    advance(DAY_MS - 60_000);
    expect(dismissed()).toBeTrue();
    advance(2 * 60_000);
    expect(dismissed()).toBeFalse();
  });
});

describe('BannerDismissService · decisión guardada en la cuenta (QUI-1286)', () => {
  const userId = signal<number | null>(7);
  const userStore = signal<{ id: number } | null>({ id: 3 });
  const userOrganization = signal<{ id: number } | null>({ id: 1 });
  const selectedAppType = signal<string | null>('STORE_ADMIN');
  const userSettings = signal<{ config: Record<string, unknown> } | null>(null);
  let saveBannerDismissals: jasmine.Spy;
  let bannerDismissalsSynced: jasmine.Spy;

  function setup(initialConfig: Record<string, unknown> = {}) {
    localStorage.clear();
    sessionStorage.clear();
    userId.set(7);
    userStore.set({ id: 3 });
    userOrganization.set({ id: 1 });
    selectedAppType.set('STORE_ADMIN');
    userSettings.set({ config: initialConfig });
    // The fake server merges like the backend and echoes the account map.
    saveBannerDismissals = jasmine.createSpy('saveBannerDismissals').and.callFake(
      (items: Array<{ scope: string; banner_id: string; [k: string]: unknown }>) => {
        const current = (userSettings()?.config['banner_dismissals'] ?? {}) as Record<string, unknown>;
        const next = { ...current };
        for (const { scope, banner_id, ...record } of items) next[`${scope}:${banner_id}`] = record;
        return of({ success: true, data: { banner_dismissals: next } });
      },
    );
    bannerDismissalsSynced = jasmine
      .createSpy('bannerDismissalsSynced')
      .and.callFake((map: Record<string, unknown>) =>
        userSettings.update((s) => ({ config: { ...(s?.config ?? {}), banner_dismissals: map } })),
      );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: {
            userId,
            userStore,
            userOrganization,
            selectedAppType,
            userSettings,
            bannerDismissalsSynced,
          },
        },
        { provide: AuthService, useValue: { saveBannerDismissals } },
      ],
    });
    return TestBed.inject(BannerDismissService);
  }

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });

  it('"No volver a mostrar" se guarda en la cuenta con la tienda como alcance', () => {
    const service = setup();
    service.dismissForever('resolution-missing', 'store:3');
    expect(saveBannerDismissals).toHaveBeenCalledTimes(1);
    const [items] = saveBannerDismissals.calls.mostRecent().args;
    expect(items[0]).toEqual(
      jasmine.objectContaining({
        scope: 'store-3',
        banner_id: 'resolution-missing',
        type: 'forever',
        version: 'store:3',
      }),
    );
    expect(bannerDismissalsSynced).toHaveBeenCalled();
  });

  it('en otro equipo (navegador vacío) la decisión de la cuenta lo mantiene oculto', () => {
    const service = setup({
      banner_dismissals: {
        'store-3:dashboard-incomplete-cost': { type: 'forever', at: '2026-12-01T00:00:00.000Z', version: '' },
      },
    });
    expect(localStorage.length).toBe(0);
    expect(service.isDismissed('dashboard-incomplete-cost', 'texto nuevo', undefined, '')).toBeTrue();
  });

  it('ocultarlo en una tienda no lo oculta en otra', () => {
    const service = setup({
      banner_dismissals: {
        'store-3:fiscal-obligation': { type: 'forever', at: '2026-12-01T00:00:00.000Z', version: 'suggestion' },
      },
    });
    expect(service.isDismissed('fiscal-obligation', 'accounting', undefined, 'suggestion')).toBeTrue();
    userStore.set({ id: 4 });
    expect(service.isDismissed('fiscal-obligation', 'accounting', undefined, 'suggestion')).toBeFalse();
  });

  it('una posposición de la cuenta vence y el aviso vuelve', () => {
    const now = Date.parse('2026-12-17T12:00:00.000Z');
    const service = setup({
      banner_dismissals: {
        'store-3:subscription-status': {
          type: 'snoozed',
          at: '2026-12-10T12:00:00.000Z',
          until: '2026-12-17T12:00:00.000Z',
          version: 'grace_soft:2026-12-01:',
        },
      },
    });
    expect(service.isDismissed('subscription-status', 'grace_soft:2026-12-01:', now - 1)).toBeTrue();
    expect(service.isDismissed('subscription-status', 'grace_soft:2026-12-01:', now + 1)).toBeFalse();
    // Otro estado (gracia dura) no queda silenciado por la decisión anterior.
    expect(service.isDismissed('subscription-status', 'grace_hard:2026-12-01:', now - 1)).toBeFalse();
  });

  it('migra una vez a la cuenta lo que este navegador ya había ocultado', () => {
    const service = setup();
    // Written before the first effect run (before decisions lived in the account).
    localStorage.setItem(
      `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:weekly-report`,
      JSON.stringify({ type: 'forever', at: '2026-12-01T00:00:00.000Z', version: '2026-11-24' }),
    );
    localStorage.setItem(
      `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:old-snooze`,
      JSON.stringify({ type: 'snoozed', at: '2020-01-01T00:00:00.000Z', until: '2020-01-02T00:00:00.000Z' }),
    );
    TestBed.tick();
    expect(saveBannerDismissals).toHaveBeenCalledTimes(1);
    const [items] = saveBannerDismissals.calls.mostRecent().args;
    expect(items.map((i: { banner_id: string }) => i.banner_id)).toEqual(['weekly-report']);
    TestBed.tick();
    expect(saveBannerDismissals).toHaveBeenCalledTimes(1);
    expect(service.isDismissed('weekly-report', '2026-11-24')).toBeTrue();
  });
});
