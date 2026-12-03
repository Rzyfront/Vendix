import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Actions } from '@ngrx/effects';
import { EMPTY, of } from 'rxjs';
import { OnboardingModalComponent } from './onboarding-modal.component';
import { OnboardingWizardService } from '../../../core/services/onboarding-wizard.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { ToastService } from '../toast/toast.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { PlanIntentRedirectService } from '../../../core/services/plan-intent-redirect.service';
import { PLAN_INTENT_STORAGE_KEY } from '../../../core/services/plan-intent.service';
import { PublicPlansService } from '../../../public/pricing/services/public-plans.service';

const PLANS = [
  { id: 2, code: 'emp-m', name: 'Emprendedor', billing_cycle: 'monthly', plan_group_code: 'emp', base_price: 90000, currency: 'COP', features: [] },
  { id: 8, code: 'aliados', name: 'Factura API', billing_cycle: 'annual', plan_group_code: 'fa', base_price: 100000, currency: 'COP', is_api_plan: true, features: [] },
];

/**
 * Onboarding del aliado (S3, K8, D16, D17, P9 = A): con el plan de API recordado
 * el modal entra en modo aliado (sin «Tienda/Organización» ni pasos de tienda) y
 * al terminar llama al endpoint nuevo; con otro plan el registro normal no cambia.
 *
 * La plantilla se compila en AOT al cargar este archivo; los tests ejercitan la
 * lógica con la plantilla vacía para no montar los pasos hijos.
 */
describe('OnboardingModalComponent · modo aliado', () => {
  let wizard: jasmine.SpyObj<OnboardingWizardService>;
  let redirect: jasmine.SpyObj<PlanIntentRedirectService>;
  let step = 1;

  async function create() {
    const fixture = TestBed.createComponent(OnboardingModalComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    return fixture.componentInstance;
  }

  beforeEach(() => {
    localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    step = 1;
    wizard = jasmine.createSpyObj('OnboardingWizardService', [
      'getWizardStatus',
      'goToStep',
      'nextStep',
      'previousStep',
      'setupApiPartner',
      'getAppType',
      'setAppType',
    ]) as any;
    (wizard as any).currentStep = jasmine.createSpy('currentStep').and.callFake(() => step);
    (wizard as any).currentStep$ = of(1);
    wizard.getWizardStatus.and.returnValue(of({ success: true, data: {} }));
    wizard.goToStep.and.callFake((s: number) => (step = s));
    wizard.setupApiPartner.and.returnValue(of({ success: true }));
    redirect = jasmine.createSpyObj('PlanIntentRedirectService', ['openAfterOnboarding']);
    redirect.openAfterOnboarding.and.resolveTo('none');

    TestBed.configureTestingModule({
      imports: [OnboardingModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: OnboardingWizardService, useValue: wizard },
        { provide: Actions, useValue: EMPTY },
        {
          provide: AuthFacade,
          useValue: {
            user$: of(null),
            isAuthenticated: () => false,
            getCurrentUser: () => ({ id: 7 }),
            refreshUser: () => undefined,
          },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']) },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: PlanIntentRedirectService, useValue: redirect },
        {
          provide: PublicPlansService,
          useValue: {
            list$: of({ success: true, data: PLANS }),
            terms$: () => of({ success: true, data: { terms_text: 'Texto del plan', terms_version: 3 } }),
          },
        },
      ],
    });
    TestBed.overrideComponent(OnboardingModalComponent, {
      set: { template: '', imports: [], styleUrls: [], styles: [] },
    });
  });

  /** Plan recordado antes de abrir el modal (lo que deja /precios o el registro). */
  function remember(plan: string, cycle: string) {
    localStorage.setItem(
      PLAN_INTENT_STORAGE_KEY,
      JSON.stringify({ plan, cycle, source: 'pricing', chosen_at: new Date().toISOString() }),
    );
  }

  afterEach(() => localStorage.removeItem(PLAN_INTENT_STORAGE_KEY));

  it('plan de API recordado: entra en modo aliado, sin «Tienda/Organización» y con los pasos del aliado', async () => {
    remember('aliados', 'annual');

    const modal = await create();

    expect(modal.isPartnerMode()).toBeTrue();
    expect(modal.businessType()).toBeNull();
    expect(modal.steps().map((s) => s.title)).toEqual([
      'Verifica tu email',
      'Tu información',
      'Tu empresa',
      'Términos y Condiciones',
      'Tu plan',
    ]);
    expect(wizard.goToStep).toHaveBeenCalledWith(2);
    expect(modal.canGoBack()).toBeFalse();
  });

  it('registro normal (otro plan o sin plan): no entra en modo aliado y no cambia', async () => {
    remember('emp-m', 'monthly');

    const modal = await create();

    expect(modal.isPartnerMode()).toBeFalse();
    expect(modal.steps()).toEqual([]);
    expect(wizard.goToStep).not.toHaveBeenCalled();
    expect(modal.detectingPartner()).toBeFalse();
  });

  it('al terminar «Tu plan» llama al endpoint del aliado con NIT, razón social y términos', async () => {
    remember('aliados', 'annual');
    const modal = await create();
    modal.partnerForm.patchValue({
      legal_name: 'Aliado S.A.S.',
      tax_id: '900123456-7',
      terms_accepted: true,
    });

    modal.nextStepFromPlan();
    await new Promise((resolve) => setTimeout(resolve));

    expect(wizard.setupApiPartner).toHaveBeenCalledWith({
      legal_name: 'Aliado S.A.S.',
      tax_id: '900123456-7',
      plan_id: 8,
      terms_accepted: true,
      terms_version: 3,
    });
    expect(redirect.openAfterOnboarding).toHaveBeenCalledTimes(1);
  });

  it('en modo aliado «Tu empresa» exige razón social, NIT y la casilla de términos', async () => {
    remember('aliados', 'annual');
    const modal = await create();
    modal.currentStep.set(4);

    modal.nextStep();
    expect(wizard.nextStep).not.toHaveBeenCalled();

    modal.partnerForm.patchValue({ legal_name: 'Aliado S.A.S.', tax_id: '900123456-7' });
    modal.nextStep();
    expect(wizard.nextStep).not.toHaveBeenCalled();

    modal.partnerForm.patchValue({ terms_accepted: true });
    modal.nextStep();
    expect(wizard.nextStep).toHaveBeenCalledTimes(1);
  });
});
