import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';

import { SubscriptionBannerComponent } from './subscription-banner.component';
import { SubscriptionFacade } from '../../../core/store/subscription';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { StoreSubscriptionService } from '../../../private/modules/store/subscription/services/store-subscription.service';
import { phoneLayout } from '../../testing/phone-layout';
import { DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX } from '../dismissible-banner/dismissible-banner.component';
import { chooseInBannerModal } from '../../testing/banner-dismiss-modal.testing';

const KEY = 'vendix:banner-dismiss:7:store-3:subscription-status';

describe('SubscriptionBannerComponent (banner compacto descartable)', () => {
  const uiState = signal<any>({ kind: 'grace_soft', daysRemaining: 3, daysOverdue: 2 });
  const facadeStub = {
    subscriptionUiState: uiState,
    scheduledCancelAt: signal<string | null>(null),
    status: signal<string>('grace_soft'),
    autoRenewWarning: signal<any>(null),
    current: signal<any>({ plan_id: 9, current_period_end: '2026-12-01T00:00:00.000Z' }),
    bannerLevel: signal<string>('warning'),
    contextChanged: jasmine.createSpy('contextChanged'),
  };
  const userStore$ = new BehaviorSubject<any>({ id: 3 });
  const authStub = {
    userStore$,
    isOwner: signal(true),
    hasAnyRole: () => true,
    userId: signal<number | null>(7),
    userStore: signal<any>({ id: 3 }),
    userOrganization: signal<any>({ id: 1 }),
    selectedAppType: signal<string>('STORE_ADMIN'),
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    uiState.set({ kind: 'grace_soft', daysRemaining: 3, daysOverdue: 2 });
    facadeStub.current.set({ plan_id: 9, current_period_end: '2026-12-01T00:00:00.000Z' });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: SubscriptionFacade, useValue: facadeStub },
        { provide: AuthFacade, useValue: authStub },
        {
          provide: StoreSubscriptionService,
          useValue: { getPaymentMethods: () => of({ success: true, data: [] }) },
        },
      ],
    });
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });

  async function mount() {
    const fixture = TestBed.createComponent(SubscriptionBannerComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
    };
    return { fixture, el, settle };
  }

  const hideForever = async (
    fixture: { detectChanges(): void },
    el: HTMLElement,
    settle: () => Promise<void>,
  ) => {
    chooseInBannerModal(() => fixture.detectChanges(), el, { forever: true });
    await settle();
  };

  it('QUI-1286: «No volver a mostrar» en gracia suave guarda estado + periodo', async () => {
    const { fixture, el, settle } = await mount();
    expect(el.querySelector('.dismissible-banner--warning')).not.toBeNull();
    await hideForever(fixture, el, settle);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const raw = JSON.parse(localStorage.getItem(KEY)!);
    expect(raw).toEqual(
      jasmine.objectContaining({
        type: 'forever',
        version: 'grace_soft:2026-12-01T00:00:00.000Z:',
      }),
    );
  });

  it('oculto en gracia suave: sigue oculto en gracia suave y vuelve al pasar a gracia dura', async () => {
    const { fixture, el, settle } = await mount();
    await hideForever(fixture, el, settle);
    uiState.set({ kind: 'grace_soft', daysRemaining: 2, daysOverdue: 3 });
    await settle();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    uiState.set({ kind: 'grace_hard', daysRemaining: 1, daysOverdue: 6 });
    await settle();
    expect(el.querySelector('.dismissible-banner--danger')).not.toBeNull();
  });

  it('plan reactivado que en un ciclo nuevo vuelve a gracia: el aviso vuelve a salir', async () => {
    const { fixture, el, settle } = await mount();
    await hideForever(fixture, el, settle);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    facadeStub.current.set({ plan_id: 9, current_period_end: '2027-01-01T00:00:00.000Z' });
    await settle();
    expect(el.querySelector('.dismissible-banner--warning')).not.toBeNull();
  });

  it('«Recordar mañana» lo pospone 1 día para ese estado', async () => {
    const { fixture, el, settle } = await mount();
    chooseInBannerModal(() => fixture.detectChanges(), el, { remind: 'Mañana' });
    await settle();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const raw = JSON.parse(localStorage.getItem(KEY)!);
    expect(raw.type).toBe('snoozed');
    expect((new Date(raw.until).getTime() - new Date(raw.at).getTime()) / 86_400_000).toBe(1);
  });

  it('en reposo muestra el CTA corto «Pagar» hacia el pago', async () => {
    uiState.set({ kind: 'grace_hard', daysRemaining: 1, daysOverdue: 6 });
    const { el } = await mount();
    const primary = el.querySelector(
      '.dismissible-banner__primary a[bannerPrimary]',
    ) as HTMLAnchorElement;
    expect(primary.textContent?.trim()).toBe('Pagar');
    expect(primary.getAttribute('href')).toBe('/admin/subscription/payment');
    expect(primary.getAttribute('aria-label')).toBe('Pagar ahora');
  });

  const PHONE_CONTROLS = [
    '.dismissible-banner__close',
    '.dismissible-banner__toggle',
    '[bannerPrimary]',
  ];

  for (const width of [320, 360]) {
    it(`gracia crítica con «Pagar» cabe en 60 px a ${width} px`, async () => {
      uiState.set({ kind: 'grace_hard', daysRemaining: 1, daysOverdue: 6 });
      const { el } = await mount();
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const result = await phoneLayout(banner, {
        root: '.dismissible-banner',
        controls: PHONE_CONTROLS,
        width,
      });
      expect(result.viewportWidth).toBe(width);
      expect(result.height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(result.clipped).toEqual([]);
    });

    it(`cancelación programada con «Gestionar» cabe en 60 px a ${width} px`, async () => {
      uiState.set({ kind: 'expiring_soon', daysUntilRenewal: 12 });
      facadeStub.scheduledCancelAt.set('2027-01-15T00:00:00Z');
      facadeStub.status.set('active');
      try {
        const { el } = await mount();
        const primary = el.querySelector(
          '.dismissible-banner__primary a[bannerPrimary]',
        ) as HTMLAnchorElement;
        expect(primary.textContent?.trim()).toBe('Gestionar');
        const banner = el.querySelector('.dismissible-banner') as HTMLElement;
        expect(banner.classList).toContain('dismissible-banner--warning');
        const result = await phoneLayout(banner, {
          root: '.dismissible-banner',
          controls: PHONE_CONTROLS,
          width,
        });
        expect(result.viewportWidth).toBe(width);
        expect(result.height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
        expect(result.clipped).toEqual([]);
      } finally {
        facadeStub.scheduledCancelAt.set(null);
        facadeStub.status.set('grace_soft');
      }
    });
  }
});
