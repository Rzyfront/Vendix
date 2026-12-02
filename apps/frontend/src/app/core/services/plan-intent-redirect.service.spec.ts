import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../store/auth/auth.facade';
import { ConfigFacade } from '../store/config';
import { EnvironmentSwitchService } from './environment-switch.service';
import { PlanIntentService, PLAN_INTENT_STORAGE_KEY } from './plan-intent.service';
import { PlanIntentRedirectService } from './plan-intent-redirect.service';
import { PlanIntentStoreChooser } from './plan-intent-store-chooser.service';
import { StoreSubscriptionService } from '../../private/modules/store/subscription/services/store-subscription.service';
import { PublicPlansService } from '../../public/pricing/services/public-plans.service';

describe('PlanIntentRedirectService', () => {
  let service: PlanIntentRedirectService;
  let intents: PlanIntentService;
  let router: jasmine.SpyObj<Router>;
  let envSwitch: jasmine.SpyObj<EnvironmentSwitchService>;
  let chooser: jasmine.SpyObj<PlanIntentStoreChooser>;
  let subs: jasmine.SpyObj<StoreSubscriptionService>;
  let orgStores: { getAllStores: jasmine.Spy };
  let environment: string;

  const PLANS = [
    { id: 11, code: 'emp-m', name: 'Emprendedor', billing_cycle: 'monthly', plan_group_code: 'emp', base_price: 10 },
    { id: 12, code: 'emp-a', name: 'Emprendedor', billing_cycle: 'annual', plan_group_code: 'emp', base_price: 100 },
  ];

  beforeEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    environment = 'STORE_ADMIN';
    router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.resolveTo(true);
    envSwitch = jasmine.createSpyObj('EnvironmentSwitchService', ['performEnvironmentSwitch']);
    envSwitch.performEnvironmentSwitch.and.resolveTo(true);
    chooser = jasmine.createSpyObj('PlanIntentStoreChooser', ['choose']);
    subs = jasmine.createSpyObj('StoreSubscriptionService', ['getCurrent', 'getPlans']);
    subs.getPlans.and.returnValue(of({ success: true, data: PLANS } as any));
    subs.getCurrent.and.returnValue(of({ success: true, data: { state: 'trial', plan_id: '1' } } as any));
    orgStores = { getAllStores: spyOn(PlanIntentService.prototype, 'listPurchaseStores') };
    orgStores.getAllStores.and.returnValue(of([{ id: 5, name: 'Centro', slug: 'centro' }] as any));

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: router },
        { provide: EnvironmentSwitchService, useValue: envSwitch },
        { provide: StoreSubscriptionService, useValue: subs },
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data: PLANS }) } },
        { provide: PlanIntentStoreChooser, useValue: chooser },
        {
          provide: ConfigFacade,
          useValue: { getCurrentConfig: () => ({ domainConfig: { environment } }) },
        },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated: () => true,
            getCurrentUser: () => ({ main_store_id: 5, store: { id: 5, slug: 'centro' } }),
          },
        },
      ],
    });
  });

  it('does nothing without an intent that has a plan', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({});
    expect(await service.openPurchase('login')).toBe('none');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('active on the same plan: clears the intent and does not open checkout', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    subs.getCurrent.and.returnValue(
      of({ success: true, data: { state: 'active', plan_id: '12', plan_code: 'emp-a' } } as any),
    );
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('already-active');
    expect(intents.read()).toBeNull();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('different plan: navigates to the checkout of the resolved plan row', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-m', cycle: 'annual' });
    expect(await service.openPurchase('onboarding')).toBe('checkout');
    expect(router.navigate).toHaveBeenCalledWith(
      ['/admin/subscription/checkout', '12'],
      { queryParams: { from: 'onboarding' } },
    );
    // reloading must not reopen the checkout on its own
    expect(intents.read()?.checkout_on_enter).toBeFalsy();
    expect(intents.read()?.plan).toBe('emp-m');
  });

  it('openAfterOnboarding opens the checkout only once (wizard and layout race)', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-m', cycle: 'annual', checkoutOnEnter: true });
    const [first, second] = await Promise.all([
      service.openAfterOnboarding(),
      service.openAfterOnboarding(),
    ]);
    expect([first, second].sort()).toEqual(['checkout', 'none']);
    expect(router.navigate).toHaveBeenCalledTimes(1);
  });

  it('openAfterOnboarding without «Pagar» does nothing', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-m', cycle: 'annual' });
    expect(await service.openAfterOnboarding()).toBe('none');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('more than one store: asks which one (last used first) and switches when another is chosen', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    orgStores.getAllStores.and.returnValue(
      of([
        { id: 1, name: 'Norte', slug: 'norte' },
        { id: 5, name: 'Centro', slug: 'centro' },
      ] as any),
    );
    chooser.choose.and.resolveTo({ id: 1, name: 'Norte', slug: 'norte' });
    intents.capture({ plan: 'emp-a', cycle: 'annual' });

    expect(await service.openPurchase('login')).toBe('checkout');

    const offered = chooser.choose.calls.mostRecent().args[0];
    expect(offered.map((s) => s.slug)).toEqual(['centro', 'norte']);
    expect(envSwitch.performEnvironmentSwitch).toHaveBeenCalledWith('STORE_ADMIN', 'norte');
  });

  it('more than one store, current one chosen: no environment switch', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    orgStores.getAllStores.and.returnValue(
      of([
        { id: 1, name: 'Norte', slug: 'norte' },
        { id: 5, name: 'Centro', slug: 'centro' },
      ] as any),
    );
    chooser.choose.and.resolveTo({ id: 5, name: 'Centro', slug: 'centro' });
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    await service.openPurchase('login');
    expect(envSwitch.performEnvironmentSwitch).not.toHaveBeenCalled();
  });

  it('keeps the intent when the chooser is dismissed', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    orgStores.getAllStores.and.returnValue(
      of([
        { id: 1, name: 'Norte', slug: 'norte' },
        { id: 5, name: 'Centro', slug: 'centro' },
      ] as any),
    );
    chooser.choose.and.resolveTo(null);
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('cancelled');
    expect(intents.read()?.plan).toBe('emp-a');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('archived/unknown plan: falls back to the plan catalog with the original query', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'gone', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('plans-fallback');
    expect(router.navigate).toHaveBeenCalledWith(['/admin/subscription/plans'], {
      queryParams: { plan: 'gone', cycle: 'annual' },
    });
  });

  it('org admin with a single store: switches to it before opening checkout', async () => {
    environment = 'ORG_ADMIN';
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    await service.openPurchase('login');
    expect(envSwitch.performEnvironmentSwitch).toHaveBeenCalledWith('STORE_ADMIN', 'centro');
    expect(chooser.choose).not.toHaveBeenCalled();
  });

  it('store listing forbidden: continues with the current store', async () => {
    orgStores.getAllStores.and.returnValue(throwError(() => ({ status: 403 })));
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('checkout');
    expect(chooser.choose).not.toHaveBeenCalled();
  });
});
