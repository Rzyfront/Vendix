import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  BANNER_DISMISS_KEY_PREFIX,
  BannerDismissService,
  DAY_MS,
} from './banner-dismiss.service';

describe('BannerDismissService', () => {
  const userId = signal<number | null>(7);
  const userStore = signal<{ id: number } | null>({ id: 3 });
  const userOrganization = signal<{ id: number } | null>({ id: 1 });
  let service: BannerDismissService;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    userId.set(7);
    userStore.set({ id: 3 });
    userOrganization.set({ id: 1 });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userId, userStore, userOrganization } },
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
    userStore.set(null);
    expect(service.storageKey('fiscal-obligation')).toBe(
      `${BANNER_DISMISS_KEY_PREFIX}:7:org-1:fiscal-obligation`,
    );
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
});
