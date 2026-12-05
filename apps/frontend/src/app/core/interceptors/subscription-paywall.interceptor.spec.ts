import { TestBed } from '@angular/core/testing';
import {
  HttpClient,
  provideHttpClient,
  withInterceptors,
} from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Router } from '@angular/router';
import {
  ASK_ADMIN_LINE,
  COMPLETE_SETUP_LABEL,
  subscriptionPaywallInterceptor,
} from './subscription-paywall.interceptor';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { ERROR_MESSAGES } from '../utils/error-messages';
import { SubscriptionAccessService } from '../services/subscription-access.service';
import { StoreAvailabilityService } from '../services/store-availability.service';
import { environment } from '../../../environments/environment';

const TARGET_URL = `${environment.apiUrl}/store/products`;
const DEV_MESSAGE = 'Plan retired — choose an active plan to continue';

describe('subscriptionPaywallInterceptor — SUBSCRIPTION_011 (plan retired)', () => {
  let httpMock: HttpTestingController;
  let http: HttpClient;
  let openPaywall: jasmine.Spy;
  let routerStub: { url: string };

  beforeEach(() => {
    openPaywall = jasmine.createSpy('openPaywall');
    routerStub = { url: '/admin/products' };

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([subscriptionPaywallInterceptor])),
        provideHttpClientTesting(),
        { provide: SubscriptionAccessService, useValue: { openPaywall } },
        {
          provide: StoreAvailabilityService,
          useValue: { reopen: jasmine.createSpy('reopen') },
        },
        { provide: Router, useValue: routerStub },
      ],
    });

    httpMock = TestBed.inject(HttpTestingController);
    http = TestBed.inject(HttpClient);
  });

  afterEach(() => {
    httpMock.verify();
  });

  /**
   * Fires a failed write and returns the error the caller received, so we can
   * assert the interceptor still rethrows.
   */
  function failWith(
    code: string,
    status = 402,
    details: Record<string, unknown> = { subscription_state: 'suspended' },
  ): unknown {
    let caught: unknown = null;
    http.post(TARGET_URL, {}).subscribe({
      next: () => undefined,
      error: (err: unknown) => (caught = err),
    });
    httpMock
      .expectOne(TARGET_URL)
      .flush(
        { statusCode: status, error_code: code, message: DEV_MESSAGE, details },
        { status, statusText: 'Payment Required' },
      );
    return caught;
  }

  it('opens the paywall for SUBSCRIPTION_011 (402 blocking, same as 008/009)', () => {
    failWith('SUBSCRIPTION_011');

    expect(openPaywall).toHaveBeenCalledTimes(1);
    expect(openPaywall).toHaveBeenCalledWith('SUBSCRIPTION_011', DEV_MESSAGE, {
      subscription_state: 'suspended',
    });
  });

  it('treats 011 exactly like 008 and 009 — same call shape for all three', () => {
    const calls: unknown[][] = [];
    for (const code of [
      'SUBSCRIPTION_008',
      'SUBSCRIPTION_009',
      'SUBSCRIPTION_011',
    ]) {
      openPaywall.calls.reset();
      failWith(code);
      expect(openPaywall).toHaveBeenCalledTimes(1);
      calls.push(openPaywall.calls.mostRecent().args.slice(1));
    }

    // Message + details are forwarded identically; only the code differs.
    expect(calls[0]).toEqual(calls[2]);
    expect(calls[1]).toEqual(calls[2]);
  });

  it('rethrows the original error so callers can still handle it', () => {
    const caught = failWith('SUBSCRIPTION_011') as { status?: number } | null;

    expect(caught).toBeTruthy();
    expect(caught?.status).toBe(402);
  });

  it('suppresses the duplicate modal when already on the plan catalog', () => {
    routerStub.url = '/admin/subscription/plans';

    failWith('SUBSCRIPTION_011');

    expect(openPaywall).not.toHaveBeenCalled();
  });

  it('suppresses the duplicate modal when already on the plan picker', () => {
    routerStub.url = '/admin/subscription/picker';

    failWith('SUBSCRIPTION_011');

    expect(openPaywall).not.toHaveBeenCalled();
  });

  it('still opens on the dunning board — a retired plan is not a dunning case', () => {
    routerStub.url = '/admin/subscription/dunning';

    failWith('SUBSCRIPTION_011');

    expect(openPaywall).toHaveBeenCalledWith(
      'SUBSCRIPTION_011',
      DEV_MESSAGE,
      jasmine.anything(),
    );
  });
});

describe('subscriptionPaywallInterceptor — 008/009 behavior is unchanged', () => {
  let httpMock: HttpTestingController;
  let http: HttpClient;
  let openPaywall: jasmine.Spy;
  let routerStub: { url: string };

  beforeEach(() => {
    openPaywall = jasmine.createSpy('openPaywall');
    routerStub = { url: '/admin/products' };

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([subscriptionPaywallInterceptor])),
        provideHttpClientTesting(),
        { provide: SubscriptionAccessService, useValue: { openPaywall } },
        {
          provide: StoreAvailabilityService,
          useValue: { reopen: jasmine.createSpy('reopen') },
        },
        { provide: Router, useValue: routerStub },
      ],
    });

    httpMock = TestBed.inject(HttpTestingController);
    http = TestBed.inject(HttpClient);
  });

  afterEach(() => {
    httpMock.verify();
  });

  function failWith(code: string): void {
    http.post(TARGET_URL, {}).subscribe({
      next: () => undefined,
      error: () => undefined,
    });
    httpMock.expectOne(TARGET_URL).flush(
      {
        statusCode: 402,
        error_code: code,
        message: 'Subscription suspended due to unpaid balance',
        details: { subscription_state: 'suspended' },
      },
      { status: 402, statusText: 'Payment Required' },
    );
  }

  it('opens the paywall for 008 outside the dunning board', () => {
    failWith('SUBSCRIPTION_008');
    expect(openPaywall).toHaveBeenCalledTimes(1);
  });

  it('opens the paywall for 009 outside the dunning board', () => {
    failWith('SUBSCRIPTION_009');
    expect(openPaywall).toHaveBeenCalledTimes(1);
  });

  it('keeps suppressing 008 on the dunning board', () => {
    routerStub.url = '/admin/subscription/dunning';
    failWith('SUBSCRIPTION_008');
    expect(openPaywall).not.toHaveBeenCalled();
  });

  it('keeps suppressing 009 on the dunning board', () => {
    routerStub.url = '/admin/subscription/dunning';
    failWith('SUBSCRIPTION_009');
    expect(openPaywall).not.toHaveBeenCalled();
  });

  it('does not suppress 008 on the plan catalog (its destination is dunning)', () => {
    routerStub.url = '/admin/subscription/plans';
    failWith('SUBSCRIPTION_008');
    expect(openPaywall).toHaveBeenCalledTimes(1);
  });

  it('ignores codes outside the blocking set', () => {
    failWith('ORD_001');
    expect(openPaywall).not.toHaveBeenCalled();
  });
});

describe('subscriptionPaywallInterceptor — WORKFLOW_PLAN_LIMIT_REACHED (P7.1)', () => {
  let httpMock: HttpTestingController;
  let http: HttpClient;
  let openPaywall: jasmine.Spy;

  beforeEach(() => {
    openPaywall = jasmine.createSpy('openPaywall');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([subscriptionPaywallInterceptor])),
        provideHttpClientTesting(),
        { provide: SubscriptionAccessService, useValue: { openPaywall } },
        { provide: StoreAvailabilityService, useValue: { reopen: jasmine.createSpy('reopen') } },
        { provide: Router, useValue: { url: '/admin/workflows' } },
      ],
    });
    httpMock = TestBed.inject(HttpTestingController);
    http = TestBed.inject(HttpClient);
  });

  afterEach(() => httpMock.verify());

  it('opens the paywall with the limit details and rethrows the error', () => {
    const details = { limit: 'monthly_instances', used: 3, cap: 3, period: '2026-11' };
    let caught: unknown = null;
    http.post(`${environment.apiUrl}/store/workflows/start`, {}).subscribe({
      error: (e: unknown) => (caught = e),
    });
    httpMock
      .expectOne(`${environment.apiUrl}/store/workflows/start`)
      .flush(
        { statusCode: 402, error_code: 'WORKFLOW_PLAN_LIMIT_REACHED', message: 'm', details },
        { status: 402, statusText: 'Payment Required' },
      );
    expect(openPaywall).toHaveBeenCalledOnceWith('WORKFLOW_PLAN_LIMIT_REACHED', 'm', details);
    expect(caught).toBeTruthy();
  });
});


/**
 * F2-R15 (R4): the plan allows the emission but data is missing. The backend
 * answers `INVOICING_*` / `PAYROLL_PROVIDER_002` with `details.pending`; one
 * guided toast points who manages the fiscal setup to the first pending
 * screen, and tells anyone else to ask the administrator.
 */
describe('subscriptionPaywallInterceptor — F2 data blocks with details.pending', () => {
  let httpMock: HttpTestingController;
  let http: HttpClient;
  let openPaywall: jasmine.Spy;
  let guidedWarning: jasmine.Spy;
  let navigateByUrl: jasmine.Spy;
  let manages: boolean;
  const MESSAGE =
    'Así no va a funcionar la emisión: falta el certificado digital y la habilitación ante la DIAN en producción.';
  const pending = [
    { key: 'dian.certificate', label: 'Certificado digital', action_route: '/admin/invoicing/activation' },
    { key: 'dian.enablement', label: 'Habilitación ante la DIAN en producción', action_route: '/admin/invoicing/activation' },
  ];

  beforeEach(() => {
    openPaywall = jasmine.createSpy('openPaywall');
    guidedWarning = jasmine.createSpy('guidedWarning');
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    manages = true;
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([subscriptionPaywallInterceptor])),
        provideHttpClientTesting(),
        { provide: SubscriptionAccessService, useValue: { openPaywall } },
        { provide: StoreAvailabilityService, useValue: { reopen: jasmine.createSpy('reopen') } },
        { provide: Router, useValue: { url: '/admin/invoicing/invoices', navigateByUrl } },
        { provide: ToastService, useValue: { guidedWarning } },
        {
          provide: AuthFacade,
          useValue: {
            hasAnyRole: () => manages,
            hasPermission: () => false,
            selectedAppType: () => 'STORE_ADMIN',
          },
        },
      ],
    });
    httpMock = TestBed.inject(HttpTestingController);
    http = TestBed.inject(HttpClient);
  });

  afterEach(() => httpMock.verify());

  function fail(code: string, details: Record<string, unknown>): unknown {
    let caught: unknown = null;
    const url = `${environment.apiUrl}/store/invoicing/12/send`;
    http.patch(url, {}).subscribe({ error: (e: unknown) => (caught = e) });
    httpMock
      .expectOne(url)
      .flush(
        { statusCode: 403, error_code: code, message: MESSAGE, details },
        { status: 403, statusText: 'Forbidden' },
      );
    return caught;
  }

  it('fiscal manager ⇒ «Completar configuración» to pending[0].action_route, error rethrown', () => {
    const caught = fail('INVOICING_ENABLEMENT_001', { pending, wizard_url: '/admin/fiscal/wizard' });

    expect(caught).toBeTruthy();
    expect(guidedWarning).toHaveBeenCalledTimes(1);
    const [message, options] = guidedWarning.calls.mostRecent().args;
    expect(message).toBe(MESSAGE);
    expect(options.action.label).toBe(COMPLETE_SETUP_LABEL);
    options.action.onClick();
    expect(navigateByUrl).toHaveBeenCalledWith('/admin/invoicing/activation');
    expect(openPaywall).not.toHaveBeenCalled();
  });

  it('anyone else ⇒ «Pídele al administrador…», no action', () => {
    manages = false;
    fail('INVOICING_AREA_001', { pending: [pending[0]] });

    expect(guidedWarning).toHaveBeenCalledOnceWith(MESSAGE, { suffix: ASK_ADMIN_LINE });
    expect(ASK_ADMIN_LINE).toBe('Pídele al administrador que complete la configuración fiscal.');
  });

  it('payroll data block (PAYROLL_PROVIDER_002) uses the same toast', () => {
    fail('PAYROLL_PROVIDER_002', {
      pending: [{ key: 'dian.payroll_enablement', label: 'Habilitación de nómina electrónica', action_route: '/admin/invoicing/dian-config/payroll' }],
    });
    guidedWarning.calls.mostRecent().args[1].action.onClick();
    expect(navigateByUrl).toHaveBeenCalledWith('/admin/invoicing/dian-config/payroll');
  });

  it('same codes without pending (older backend) ⇒ no guided toast (unchanged)', () => {
    fail('INVOICING_ENABLEMENT_001', { environment: 'test', enablement_status: 'testing' });
    expect(guidedWarning).not.toHaveBeenCalled();
  });

  it('PLAN_MODULE_NOT_INCLUDED never gets the data toast (the plan goes first, DT-4)', () => {
    fail('PLAN_MODULE_NOT_INCLUDED', { reason: 'emission', family: 'invoicing', document: 'invoice', pending });
    expect(guidedWarning).not.toHaveBeenCalled();
  });

  it('ERROR_MESSAGES has a fallback for PLAN_MODULE_NOT_INCLUDED', () => {
    expect(ERROR_MESSAGES['PLAN_MODULE_NOT_INCLUDED']).toBeTruthy();
  });
});
