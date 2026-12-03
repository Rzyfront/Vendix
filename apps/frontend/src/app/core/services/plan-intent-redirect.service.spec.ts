import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../store/auth/auth.facade';
import { ConfigFacade } from '../store/config';
import { EnvironmentSwitchService } from './environment-switch.service';
import { PlanIntentService, PLAN_INTENT_STORAGE_KEY } from './plan-intent.service';
import {
  PARTNER_PANEL_ON_ENTER_KEY,
  PARTNER_PANEL_SWITCH_FAILED,
  PlanIntentRedirectService,
} from './plan-intent-redirect.service';
import { PlanIntentStoreChooser } from './plan-intent-store-chooser.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import { StoreSubscriptionService } from '../../private/modules/store/subscription/services/store-subscription.service';
import { PublicPlansService } from '../../public/pricing/services/public-plans.service';

describe('PlanIntentRedirectService', () => {
  let service: PlanIntentRedirectService;
  let intents: PlanIntentService;
  let router: jasmine.SpyObj<Router>;
  let envSwitch: jasmine.SpyObj<EnvironmentSwitchService>;
  let logout: jasmine.Spy;
  let chooser: jasmine.SpyObj<PlanIntentStoreChooser>;
  let subs: jasmine.SpyObj<StoreSubscriptionService>;
  let orgStores: { getAllStores: jasmine.Spy };
  let environment: string;
  let toast: jasmine.SpyObj<ToastService>;
  let currentUser: any;

  const PLANS = [
    { id: 11, code: 'emp-m', name: 'Emprendedor', billing_cycle: 'monthly', plan_group_code: 'emp', base_price: 10 },
    { id: 12, code: 'emp-a', name: 'Emprendedor', billing_cycle: 'annual', plan_group_code: 'emp', base_price: 100 },
  ];

  beforeEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    environment = 'STORE_ADMIN';
    toast = jasmine.createSpyObj('ToastService', ['error', 'info', 'show']);
    sessionStorage.removeItem(PARTNER_PANEL_ON_ENTER_KEY);
    currentUser = {
      id: 7,
      roles: ['owner'],
      organizations: { onboarding: true },
      main_store_id: 5,
      store: { id: 5, slug: 'centro' },
    };
    router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.resolveTo(true);
    logout = jasmine.createSpy('logout');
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
        { provide: ToastService, useValue: toast },
        {
          provide: ConfigFacade,
          useValue: { getCurrentConfig: () => ({ domainConfig: { environment } }) },
        },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated: () => true,
            getCurrentUser: () => currentUser,
            logout,
          },
        },
      ],
    });
  });

  it('partner panel requested: after the wizard it opens the partner app once, without checkout (P2.3, K11)', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    const loadPage = spyOn(service as any, 'loadPage');
    intents.capture({ plan: 'vendix-api', cycle: 'annual', checkoutOnEnter: true });

    service.requestPartnerPanelAfterOnboarding();

    expect(intents.read()).toBeNull();
    expect(await service.openAfterOnboarding()).toBe('partner-panel');
    // K11: the session moves to the partner app before the page reloads.
    expect(envSwitch.performEnvironmentSwitch).toHaveBeenCalledOnceWith('API_PARTNER_ADMIN');
    // environment.partnerPanelUrl = '/admin': the partner app (S18).
    expect(loadPage).toHaveBeenCalledWith('/admin');
    expect(toast.info).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    // The layout calling it again after a reload does not repeat it.
    expect(await service.openAfterOnboarding()).toBe('none');
    expect(loadPage).toHaveBeenCalledTimes(1);
    expect(envSwitch.performEnvironmentSwitch).toHaveBeenCalledTimes(1);
  });

  it('openPartnerPanel switches the session to API_PARTNER_ADMIN, then loads the route as a page (K11)', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    const order: string[] = [];
    envSwitch.performEnvironmentSwitch.and.callFake(async (env) => {
      order.push(`switch:${env}`);
      return true;
    });
    (router as any).navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    const loadPage = spyOn(service as any, 'loadPage').and.callFake((url: string) =>
      order.push(`load:${url}`),
    );
    await service.openPartnerPanel('/admin');
    expect(order).toEqual(['switch:API_PARTNER_ADMIN', 'load:/admin']);
    expect(loadPage).toHaveBeenCalledOnceWith('/admin');
    expect((router as any).navigateByUrl).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('openPartnerPanel never reloads into the organization panel when the switch fails', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    envSwitch.performEnvironmentSwitch.and.rejectWith(new Error('Forbidden'));
    const loadPage = spyOn(service as any, 'loadPage');
    await service.openPartnerPanel('/admin');
    expect(loadPage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(PARTNER_PANEL_SWITCH_FAILED);
    expect(logout).toHaveBeenCalled();
  });

  it('openPartnerPanel without a configured panel only shows the notice', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    const loadPage = spyOn(service as any, 'loadPage');
    await service.openPartnerPanel('');
    expect(loadPage).not.toHaveBeenCalled();
    expect(envSwitch.performEnvironmentSwitch).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });

  it('does nothing without an intent that has a plan', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({});
    expect(await service.openPurchase('login')).toBe('none');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('active on the same plan: shows «Ya tienes este plan» with a button to the panel, forgets the plan and does not open checkout (P6)', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    subs.getCurrent.and.returnValue(
      of({ success: true, data: { state: 'active', plan_id: '12', plan_code: 'emp-a' } } as any),
    );
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('already-active');
    expect(intents.read()).toBeNull();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(toast.show).toHaveBeenCalledTimes(1);
    const shown = toast.show.calls.mostRecent().args[0];
    expect(shown.title).toBe('Ya tienes este plan');
    expect(shown.action?.label).toBe('Ir al panel');
    shown.action!.onClick();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/dashboard']);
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

  it('archived plan after a login: the catalog opens once, not on every login', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    spyOn(intents, 'hydrateFromServer').and.callFake(async () => intents.read());
    intents.capture({ plan: 'gone', cycle: 'annual' });
    expect(await service.openAfterLogin(currentUser)).toBe('plans-fallback');
    expect(await service.openAfterLogin(currentUser)).toBe('none');
    expect(router.navigate).toHaveBeenCalledTimes(1);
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

  it('stores cannot be listed: does not guess the store, warns and keeps the plan', async () => {
    // Before, a failed listing fell back to the current store: a multi-store
    // owner could pay for the wrong one without being asked.
    orgStores.getAllStores.and.returnValue(throwError(() => ({ status: 500 })));
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openPurchase('login')).toBe('cancelled');
    expect(toast.error).toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(envSwitch.performEnvironmentSwitch).not.toHaveBeenCalled();
    expect(intents.read()?.plan).toBe('emp-a');
  });

  it('login opens the checkout once; after a decline the next login does not reopen it', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    const hydrate = spyOn(intents, 'hydrateFromServer').and.callFake(async () => intents.read());
    intents.capture({ plan: 'emp-a', cycle: 'annual' });

    expect(await service.openAfterLogin(currentUser)).toBe('checkout');
    expect(intents.read()?.login_prompted).toBeTrue();
    // the person declined/closed the checkout and logs in again
    expect(await service.openAfterLogin(currentUser)).toBe('none');
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(hydrate).toHaveBeenCalledTimes(2);

    // an explicit ?plan= link (reminder e-mail) offers it again
    intents.captureFromQuery(new Map([['plan', 'emp-a'], ['cycle', 'annual']]) as any);
    expect(await service.openAfterLogin(currentUser)).toBe('checkout');
  });

  it('login uses the plan restored from the server (chosen on another device)', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    spyOn(intents, 'hydrateFromServer').and.callFake(async () =>
      intents.capture({ plan: 'emp-m', cycle: 'monthly' }),
    );
    expect(await service.openAfterLogin(currentUser)).toBe('checkout');
    expect(router.navigate).toHaveBeenCalledWith(
      ['/admin/subscription/checkout', '11'],
      { queryParams: { from: 'login' } },
    );
  });

  it('login of a non-owner never opens a checkout', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    expect(await service.openAfterLogin({ ...currentUser, roles: ['cashier'] })).toBe('none');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('reminder link with the session already open: the panel opens the checkout as a login', async () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    const params = new Map([['plan', 'emp-a'], ['cycle', 'annual']]);
    expect(service.resumeFromLink(params as any)).toBeTrue();
    expect(intents.read()?.checkout_on_enter).toBeTrue();

    expect(await service.openAfterOnboarding()).toBe('checkout');
    expect(router.navigate).toHaveBeenCalledWith(
      ['/admin/subscription/checkout', '12'],
      { queryParams: { from: 'login' } },
    );
    expect(await service.openAfterOnboarding()).toBe('none');
  });

  it('reminder link ignored for non-owners or without a plan', () => {
    intents = TestBed.inject(PlanIntentService);
    service = TestBed.inject(PlanIntentRedirectService);
    expect(service.resumeFromLink(new Map() as any)).toBeFalse();
    currentUser = { ...currentUser, roles: ['cashier'] };
    expect(service.resumeFromLink(new Map([['plan', 'emp-a']]) as any)).toBeFalse();
    expect(intents.read()).toBeNull();
  });
});
