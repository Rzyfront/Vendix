import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { registerLocaleData } from '@angular/common';
import localeEsCo from '@angular/common/locales/es-CO';
import { TestBed, ComponentFixture } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { PlanStepComponent } from './plan-step.component';
import { PublicPlansService } from '../../../../public/pricing/services/public-plans.service';
import {
  PLAN_INTENT_STORAGE_KEY,
  PlanIntentService,
} from '../../../../core/services/plan-intent.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { PlanIntentRedirectService } from '../../../../core/services/plan-intent-redirect.service';

registerLocaleData(localeEsCo, 'es-CO');

const feat = (label: string) => ({ key: label, label, enabled: true });

const PLANS = [
  { id: 1, code: 'vendix-impulsa', name: 'Vendix Impulsa', billing_cycle: 'monthly', plan_group_code: 'impulsa', base_price: 50000, currency: 'COP', features: [feat('POS en la nube'), feat('Inventario')] },
  { id: 2, code: 'emp-m', name: 'Emprendedor', billing_cycle: 'monthly', plan_group_code: 'emp', base_price: 90000, currency: 'COP', features: [] },
  { id: 3, code: 'emp-a', name: 'Emprendedor', billing_cycle: 'annual', plan_group_code: 'emp', base_price: 900000, currency: 'COP', features: [] },
  { id: 4, code: 'vendix-api', name: 'API', billing_cycle: 'annual', plan_group_code: 'api', base_price: 100000, currency: 'COP', features: [] },
  { id: 5, code: 'promo', name: 'Promo', billing_cycle: 'annual', plan_group_code: 'promo', base_price: 10, currency: 'COP', is_promotional: true, features: [] },
];

describe('PlanStepComponent', () => {
  let fixture: ComponentFixture<PlanStepComponent>;
  let intents: PlanIntentService;
  let authenticated = false;
  let router: jasmine.SpyObj<Router>;
  let redirect: jasmine.SpyObj<PlanIntentRedirectService>;

  async function create(): Promise<HTMLElement> {
    fixture = TestBed.createComponent(PlanStepComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    // the step waits for the server copy of the plan before preselecting
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const text = (el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ');
  const button = (el: HTMLElement, label: string) =>
    Array.from(el.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes(label),
    ) as HTMLButtonElement | undefined;

  beforeEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    router = jasmine.createSpyObj('Router', ['navigateByUrl']);
    router.navigateByUrl.and.resolveTo(true);
    redirect = jasmine.createSpyObj('PlanIntentRedirectService', [
      'requestPartnerPanelAfterOnboarding',
    ]);
    TestBed.configureTestingModule({
      imports: [PlanStepComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: router },
        { provide: PlanIntentRedirectService, useValue: redirect },
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data: PLANS }) } },
        {
          provide: AuthFacade,
          useValue: {
            isAuthenticated: () => authenticated,
            getCurrentUser: () => ({ id: 7 }),
          },
        },
      ],
    });
    intents = TestBed.inject(PlanIntentService);
  });

  afterEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    authenticated = false;
  });

  it('preselects the plan chosen on another device (read from the server)', async () => {
    authenticated = true;
    const hydrate = spyOn(intents, 'hydrateFromServer').and.callFake(async () =>
      intents.capture({ plan: 'emp-a', cycle: 'annual' }),
    );
    const el = await create();
    expect(hydrate).toHaveBeenCalled();
    expect(button(el, 'Pagar Emprendedor')).toBeTruthy();
    expect(el.querySelector('[data-plan-id="3"][aria-pressed="true"]')).toBeTruthy();
  });

  it('pricing source: «Pagar <plan>» is primary with the intent preselected, and the trial link is small', async () => {
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    const el = await create();
    expect(button(el, 'Pagar Emprendedor')).toBeTruthy();
    expect(button(el, 'Continuar con la prueba gratuita')).toBeUndefined();
    expect(button(el, 'Quiero la prueba gratis')).toBeTruthy();
    expect(el.querySelector('[data-plan-id="3"][aria-pressed="true"]')).toBeTruthy();
  });

  it('does not list promotional plans', async () => {
    const el = await create();
    expect(el.querySelector('[data-plan-id="5"]')).toBeNull();
  });

  it('P15: the API plan is not in the plan list of a normal registration', async () => {
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    const el = await create();
    expect(el.querySelector('[data-plan-id="3"]')).toBeTruthy();
    expect(el.querySelector('[data-plan-id="4"]')).toBeNull();
    expect(text(el)).not.toContain('Pagas cada comercio al agregarlo');
  });

  it('variant (b), direct registration: plans with none marked and a small «Quiero la prueba gratis»', async () => {
    intents.capture({ source: 'direct' });
    const el = await create();
    expect(el.querySelectorAll('[data-plan-id]').length).toBeGreaterThan(0);
    expect(el.querySelector('[data-plan-id][aria-pressed="true"]')).toBeNull();
    expect(button(el, 'Continuar con la prueba gratuita')).toBeUndefined();
    expect(button(el, 'Pagar')).toBeUndefined();
    expect(button(el, 'Quiero la prueba gratis')).toBeTruthy();
    // choosing a plan offers to pay it
    (el.querySelector('[data-plan-id="3"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(button(el, 'Pagar Emprendedor')).toBeTruthy();
  });

  it('no remembered intent at all behaves as direct registration (b)', async () => {
    const el = await create();
    expect(button(el, 'Continuar con la prueba gratuita')).toBeUndefined();
    expect(button(el, 'Quiero la prueba gratis')).toBeTruthy();
  });

  it('«Pagar» captures the choice with checkout_on_enter and continues', async () => {
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    const el = await create();
    const next = jasmine.createSpy('next');
    fixture.componentInstance.continued.subscribe(next);
    button(el, 'Pagar Emprendedor')!.click();
    expect(intents.read()).toEqual(
      jasmine.objectContaining({ plan: 'emp-a', cycle: 'annual', checkout_on_enter: true }),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('«Quiero la prueba gratis» continues WITHOUT forgetting the remembered plan (S1: the reminder e-mail needs it)', async () => {
    intents.capture({ plan: 'emp-a', cycle: 'annual' });
    const el = await create();
    const next = jasmine.createSpy('next');
    fixture.componentInstance.continued.subscribe(next);
    button(el, 'Quiero la prueba gratis')!.click();
    expect(intents.read()).toEqual(
      jasmine.objectContaining({ plan: 'emp-a', cycle: 'annual' }),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('trial source: «Continuar con la prueba gratuita» is the main button and plans show a secondary «Pagar»', async () => {
    intents.capture({});
    const el = await create();
    const trial = button(el, 'Continuar con la prueba gratuita')!;
    expect(trial).toBeTruthy();
    expect(button(el, 'Quiero la prueba gratis')).toBeUndefined();
    expect(el.querySelectorAll('[data-plan-id]').length).toBeGreaterThan(0);
    const next = jasmine.createSpy('next');
    fixture.componentInstance.continued.subscribe(next);
    trial.click();
    expect(intents.read()).toBeNull();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('shows what the trial includes using the features of «Vendix Impulsa»', async () => {
    intents.capture({});
    const el = await create();
    expect(text(el)).toContain('POS en la nube');
    expect(text(el)).toContain('Vendix Impulsa');
  });

  it('API plan: explains per-business billing, offers the partner panel and no trial link', async () => {
    intents.capture({ plan: 'vendix-api', cycle: 'annual' });
    const el = await create();
    expect(text(el)).toContain(
      'Pagas cada comercio al agregarlo para empezar a emitir. No hay prueba gratis.',
    );
    expect(text(el)).not.toContain('El plan API se paga por cada comercio que conectes');
    expect(button(el, 'Entrar al panel de aliado')).toBeTruthy();
    expect(button(el, 'Quiero la prueba gratis')).toBeUndefined();
    expect(button(el, 'Continuar con la prueba gratuita')).toBeUndefined();
    expect(button(el, 'Pagar API')).toBeUndefined();
  });

  it('API plan flagged by the endpoint (is_api_plan, any code): same partner mode, plan shown alone', async () => {
    TestBed.resetTestingModule();
    const flagged = [
      ...PLANS.filter((p) => p.id !== 4),
      { id: 8, code: 'aliados', name: 'Factura API', billing_cycle: 'annual', plan_group_code: 'fa', base_price: 100000, currency: 'COP', is_api_plan: true, features: [] },
    ];
    TestBed.configureTestingModule({
      imports: [PlanStepComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Router, useValue: router },
        { provide: PlanIntentRedirectService, useValue: redirect },
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data: flagged }) } },
        { provide: AuthFacade, useValue: { isAuthenticated: () => false, getCurrentUser: () => ({ id: 7 }) } },
      ],
    });
    TestBed.inject(PlanIntentService).capture({ plan: 'aliados', cycle: 'annual' });
    const el = await create();
    expect(text(el)).toContain(
      'Pagas cada comercio al agregarlo para empezar a emitir. No hay prueba gratis.',
    );
    expect(el.querySelector('[data-testid="api-plan-card"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="plan-list"]')).toBeNull();
    expect(button(el, 'Quiero la prueba gratis')).toBeUndefined();
  });

  it('«Entrar al panel de aliado» completes the wizard first: emits continued and defers the panel (P2.3)', async () => {
    intents.capture({ plan: 'vendix-api', cycle: 'annual' });
    const el = await create();
    let continued = 0;
    fixture.componentInstance.continued.subscribe(() => continued++);

    button(el, 'Entrar al panel de aliado')!.click();

    expect(continued).toBe(1);
    expect(redirect.requestPartnerPanelAfterOnboarding).toHaveBeenCalledTimes(1);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });
});
