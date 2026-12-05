import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { AuthFacade } from '../store/auth/auth.facade';
import { AuthService } from './auth.service';
import { PLAN_INTENT_STORAGE_KEY, PlanIntentService } from './plan-intent.service';
import {
  PLAN_INTENT_TTL_MS,
  isApiPlan,
  resolvePartnerPanelUrl,
  resolveIntendedPlan,
} from './plan-intent.util';

describe('PlanIntentService', () => {
  let service: PlanIntentService;
  let http: HttpTestingController;
  let authenticated: boolean;
  let currentUserId: number;

  beforeEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    authenticated = true;
    currentUserId = 7;
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated: () => authenticated,
            getCurrentUser: () => ({ id: currentUserId }),
          },
        },
      ],
    });
    service = TestBed.inject(PlanIntentService);
    http = TestBed.inject(HttpTestingController);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-02T10:00:00Z'));
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
  });

  it('captures source "pricing" when a plan is present', () => {
    const intent = service.capture({ plan: 'emprendedor-annual', cycle: 'annual' });
    expect(intent.source).toBe('pricing');
    expect(intent.plan).toBe('emprendedor-annual');
    expect(intent.cycle).toBe('annual');
    expect(JSON.parse(localStorage.getItem(PLAN_INTENT_STORAGE_KEY)!).plan).toBe(
      'emprendedor-annual',
    );
  });

  it('captures source "trial" without a plan', () => {
    const intent = service.capture({});
    expect(intent.source).toBe('trial');
    expect(intent.plan).toBeNull();
  });

  it('keeps chosen_at when the same plan+cycle is captured again', () => {
    const first = service.capture({ plan: 'p1', cycle: 'monthly' });
    jasmine.clock().mockDate(new Date('2026-12-03T10:00:00Z'));
    const again = service.capture({ plan: 'p1', cycle: 'monthly' });
    expect(again.chosen_at).toBe(first.chosen_at);
    const other = service.capture({ plan: 'p2', cycle: 'monthly' });
    expect(other.chosen_at).not.toBe(first.chosen_at);
  });

  it('expires after 7 days: read() clears it and returns null', () => {
    service.capture({ plan: 'p1', cycle: 'annual' });
    jasmine.clock().mockDate(new Date(Date.now() + PLAN_INTENT_TTL_MS - 1000));
    expect(service.read()?.plan).toBe('p1');
    jasmine.clock().mockDate(new Date(Date.now() + 2000));
    expect(service.read()).toBeNull();
    expect(localStorage.getItem(PLAN_INTENT_STORAGE_KEY)).toBeNull();
  });

  it('survives AuthService.clearAllAuthData() (session wipe on register)', () => {
    service.capture({ plan: 'p1', cycle: 'annual' });
    const auth = Object.create(AuthService.prototype) as AuthService;
    auth.clearAllAuthData();
    expect(service.read()?.plan).toBe('p1');
  });

  it('captureFromQuery: login without ?plan keeps the existing intent; register always stores one', () => {
    service.capture({ plan: 'p1', cycle: 'annual' });
    const none = { get: () => null };
    expect(service.captureFromQuery(none)?.plan).toBe('p1');
    // J12: sin plan ni intent es registro directo; J13: ?intent=trial es la prueba
    expect(service.captureFromQuery(none, { always: true })?.source).toBe('direct');
    const trial = { get: (k: string) => (k === 'intent' ? 'trial' : null) };
    expect(service.captureFromQuery(trial, { always: true })).toEqual(
      jasmine.objectContaining({ plan: null, source: 'trial' }),
    );
    const withPlan = { get: (k: string) => ({ plan: 'p2', cycle: 'monthly' } as any)[k] ?? null };
    expect(service.captureFromQuery(withPlan)).toEqual(
      jasmine.objectContaining({ plan: 'p2', cycle: 'monthly', source: 'pricing' }),
    );
  });

  it('clear() removes the stored intent', () => {
    service.capture({ plan: 'p1' });
    service.clear();
    expect(service.read()).toBeNull();
  });

  it('syncToServer() PUTs plan, billing_cycle and source when authenticated', () => {
    service.capture({ plan: 'p1', cycle: 'annual' });
    service.syncToServer().subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/auth/intended-plan'));
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual({
      plan: 'p1',
      billing_cycle: 'annual',
      source: 'pricing',
    });
    req.flush({ success: true, data: {} });
  });

  it('syncToServer() does nothing when unauthenticated or without a plan', () => {
    authenticated = false;
    service.capture({ plan: 'p1' });
    service.syncToServer().subscribe();
    authenticated = true;
    service.capture({});
    service.syncToServer().subscribe();
    http.expectNone((r) => r.url.endsWith('/auth/intended-plan'));
    expect(true).toBeTrue();
  });

  it('clearOnServer() sends DELETE', () => {
    service.clearOnServer().subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/auth/intended-plan'));
    expect(req.request.method).toBe('DELETE');
    req.flush({ success: true });
  });

  describe('hydrateFromServer (otro dispositivo, otro usuario, ya comprado)', () => {
    const URL_RE = (u: string) => u.endsWith('/auth/intended-plan');

    it('restores the plan chosen on another device (verified the e-mail elsewhere)', async () => {
      const pending = service.hydrateFromServer();
      http.expectOne((r) => r.method === 'GET' && URL_RE(r.url)).flush({
        data: {
          plan: 'emprendedor',
          billing_cycle: 'annual',
          source: 'pricing',
          chosen_at: '2026-12-01T10:00:00.000Z',
        },
      });
      const intent = await pending;
      expect(intent).toEqual(
        jasmine.objectContaining({ plan: 'emprendedor', cycle: 'annual', user_id: 7 }),
      );
      expect(service.read()?.plan).toBe('emprendedor');
    });

    it('drops a local intent left by another user on a shared browser', async () => {
      service.capture({ plan: 'pro' });
      localStorage.setItem(
        PLAN_INTENT_STORAGE_KEY,
        JSON.stringify({ ...service.read(), user_id: 99 }),
      );
      const pending = service.hydrateFromServer();
      http.expectOne((r) => r.method === 'GET' && URL_RE(r.url)).flush({ data: null });
      expect(await pending).toBeNull();
      expect(service.read()).toBeNull();
    });

    it('forgets a bound local intent the server no longer has (bought or chose the trial)', async () => {
      service.capture({ plan: 'pro' });
      localStorage.setItem(
        PLAN_INTENT_STORAGE_KEY,
        JSON.stringify({ ...service.read(), user_id: 7 }),
      );
      const pending = service.hydrateFromServer();
      http.expectOne((r) => r.method === 'GET' && URL_RE(r.url)).flush({ data: null });
      expect(await pending).toBeNull();
      expect(service.read()).toBeNull();
    });

    it('adopts and syncs a plan captured before signing in (newest choice wins)', async () => {
      service.capture({ plan: 'pro', cycle: 'monthly' });
      const pending = service.hydrateFromServer();
      const put = http.expectOne((r) => r.method === 'PUT' && URL_RE(r.url));
      expect(put.request.body.plan).toBe('pro');
      put.flush({ data: {} });
      const intent = await pending;
      expect(intent?.plan).toBe('pro');
      expect(intent?.user_id).toBe(7);
      http.expectNone((r) => r.method === 'GET');
    });

    it('keeps the local flags when the server has the same plan', async () => {
      service.capture({ plan: 'pro', cycle: 'monthly', loginPrompted: true });
      localStorage.setItem(
        PLAN_INTENT_STORAGE_KEY,
        JSON.stringify({ ...service.read(), user_id: 7 }),
      );
      const pending = service.hydrateFromServer();
      http.expectOne((r) => r.method === 'GET' && URL_RE(r.url)).flush({
        data: {
          plan: 'pro',
          billing_cycle: 'monthly',
          source: 'pricing',
          chosen_at: '2026-12-01T10:00:00.000Z',
        },
      });
      expect((await pending)?.login_prompted).toBeTrue();
    });

    it('a failed request leaves the local copy untouched', async () => {
      service.capture({ plan: 'pro' });
      localStorage.setItem(
        PLAN_INTENT_STORAGE_KEY,
        JSON.stringify({ ...service.read(), user_id: 7 }),
      );
      const pending = service.hydrateFromServer();
      http
        .expectOne((r) => r.method === 'GET' && URL_RE(r.url))
        .flush(null, { status: 500, statusText: 'boom' });
      expect((await pending)?.plan).toBe('pro');
    });
  });

  it('consumeCheckoutOnEnter returns the origin only once', () => {
    service.capture({ plan: 'pro', checkoutOnEnter: true, checkoutFrom: 'login' });
    expect(service.consumeCheckoutOnEnter()).toBe('login');
    expect(service.consumeCheckoutOnEnter()).toBeNull();
    service.capture({ plan: 'pro', checkoutOnEnter: true });
    expect(service.consumeCheckoutOnEnter()).toBe('onboarding');
  });

});

describe('plan-intent.util', () => {
  const rows = [
    { id: 1, code: 'emp-m', billing_cycle: 'monthly', plan_group_code: 'emp' },
    { id: 2, code: 'emp-a', billing_cycle: 'annual', plan_group_code: 'emp' },
    { id: 3, code: 'pro-a', billing_cycle: 'annual', plan_group_code: 'pro' },
  ];

  it('resolves by code, by id and by group+cycle', () => {
    expect(resolveIntendedPlan(rows, { plan: 'emp-a' })?.id).toBe(2);
    expect(resolveIntendedPlan(rows, { plan: '3' })?.id).toBe(3);
    expect(resolveIntendedPlan(rows, { plan: 'emp-m', cycle: 'annual' })?.id).toBe(2);
    expect(resolveIntendedPlan(rows, { plan: 'pro-a', cycle: 'monthly' })?.id).toBe(3);
    expect(resolveIntendedPlan(rows, { plan: 'gone' })).toBeNull();
    expect(resolveIntendedPlan(rows, { plan: null })).toBeNull();
  });

  it('detects API plans only on whole code tokens', () => {
    expect(isApiPlan({ code: 'vendix-api' })).toBeTrue();
    expect(isApiPlan({ code: 'api_partner' })).toBeTrue();
    expect(isApiPlan({ code: 'rapid-plan' })).toBeFalse();
  });

  it('the plan field decides over the code when the backend sends it (P2.3)', () => {
    expect(isApiPlan({ code: 'aliados', is_api_plan: true })).toBeTrue();
    expect(isApiPlan({ code: 'vendix-api', is_api_plan: false })).toBeFalse();
    expect(isApiPlan({ code: 'vendix-api', is_api_plan: null })).toBeTrue();
  });

  it('partner panel URL: empty or missing means there is no panel yet (P2.3)', () => {
    expect(resolvePartnerPanelUrl('')).toBeNull();
    expect(resolvePartnerPanelUrl('   ')).toBeNull();
    expect(resolvePartnerPanelUrl(null)).toBeNull();
    expect(resolvePartnerPanelUrl(' /partner ')).toBe('/partner');
  });
});
