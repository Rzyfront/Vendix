import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AI_CAPABILITIES } from '../../../../../../shared/constants/ai-capabilities';
import { AIPlanMatrixComponent } from '../../components/ai-plan-matrix/ai-plan-matrix.component';
import { SubscriptionAdminService } from '../../services/subscription-admin.service';
import { PlanFormComponent } from './plan-form.component';

const GIB = 1024 ** 3;

describe('PlanFormComponent: Límites de Flujos (P7.1)', () => {
  const service = {
    getPlanById: jasmine.createSpy('getPlanById'),
    updatePlan: jasmine.createSpy('updatePlan'),
    createPlan: jasmine.createSpy('createPlan'),
    getPlans: jasmine.createSpy('getPlans'),
  };

  let fixture: ComponentFixture<PlanFormComponent>;

  function setup(planId: string | null, plan?: Record<string, unknown>) {
    service.getPlanById.calls.reset();
    service.updatePlan.calls.reset();
    service.createPlan.calls.reset();
    service.getPlans.calls.reset();
    service.getPlans.and.returnValue(
      of({ success: true, data: [], meta: { total: 0, page: 1, limit: 100, totalPages: 0 } }),
    );
    service.getPlanById.and.returnValue(of({ success: true, data: plan }));
    service.updatePlan.and.returnValue(of({ success: true }));
    service.createPlan.and.returnValue(of({ success: true }));
    TestBed.configureTestingModule({
      imports: [PlanFormComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: SubscriptionAdminService, useValue: service },
        { provide: ToastService, useValue: { warning: jasmine.createSpy(), error: jasmine.createSpy() } },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap(planId ? { id: planId } : {}) } },
        },
      ],
    });
    fixture = TestBed.createComponent(PlanFormComponent);
    return fixture.componentInstance;
  }

  const stored = (over: Record<string, unknown> = {}) => ({
    code: 'pro',
    name: 'Pro',
    plan_type: 'base',
    state: 'active',
    setup_fee: null,
    is_free: false,
    ai_feature_flags: {},
    feature_matrix: [],
    pricings: [{ id: 1, billing_cycle: 'monthly', price: 10, currency_code: 'COP', is_default: true }],
    ...over,
  });

  it('has the "Límites de Flujos" tab', () => {
    const cmp = setup(null);
    expect(cmp.tabs.some((t) => t.id === 'workflows' && t.label === 'Límites de Flujos')).toBeTrue();
  });

  it('a new plan with an empty section sends workflow_limits: null', () => {
    const cmp = setup(null);
    cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
    cmp.onSubmit();
    expect(service.createPlan).toHaveBeenCalledTimes(1);
    expect(service.createPlan.calls.mostRecent().args[0].workflow_limits).toBeNull();
  });

  it('loads the stored limits (null key = Sin límite, bytes = GB) and saves them back unchanged', () => {
    const limits = { monthly_instances: 500, monthly_http_calls: null, storage_bytes: 5 * GIB };
    const cmp = setup('7', stored({ workflow_limits: limits }));
    expect(cmp.limitsForm.getRawValue().monthly_instances).toEqual({ value: 500, unlimited: false });
    expect(cmp.limitsForm.getRawValue().monthly_http_calls.unlimited).toBeTrue();
    expect(cmp.limitsForm.getRawValue().storage_bytes.value).toBe(5);
    cmp.onSubmit();
    expect(service.updatePlan.calls.mostRecent().args[1].workflow_limits).toEqual(limits);
  });

  it('a number typed in the field is saved (the input hands the control text)', async () => {
    const cmp = setup('7', stored());
    cmp.activeTab.set('workflows');
    fixture.detectChanges();
    await fixture.whenStable();
    const input = fixture.nativeElement.querySelector(
      '[data-testid="workflow-limits-section"] input',
    ) as HTMLInputElement;
    input.value = '750';
    input.dispatchEvent(new Event('input'));
    cmp.onSubmit();
    expect(service.updatePlan.calls.mostRecent().args[1].workflow_limits).toEqual({
      monthly_instances: 750,
    });
  });

  it('clearing every line of a stored plan sends null so the defaults apply again', () => {
    const cmp = setup('7', stored({ workflow_limits: { monthly_instances: 500 } }));
    cmp.limitsForm.controls.monthly_instances.setValue({ value: null, unlimited: false });
    cmp.onSubmit();
    expect(service.updatePlan.calls.mostRecent().args[1].workflow_limits).toBeNull();
  });

  it('a negative or out-of-range line is shown instead of saved as the platform value', () => {
    const cmp = setup('7', stored({ workflow_limits: { monthly_instances: 500 } }));
    const toast = TestBed.inject(ToastService) as unknown as { error: jasmine.Spy };
    cmp.limitsForm.controls.monthly_instances.setValue({ value: '-5', unlimited: false });
    cmp.limitsForm.controls.monthly_http_calls.setValue({ value: 3_000_000_000, unlimited: false });
    cmp.onSubmit();
    expect(service.updatePlan).not.toHaveBeenCalled();
    expect(cmp.activeTab()).toBe('workflows');
    expect(toast.error.calls.mostRecent().args[0]).toContain('«Solicitudes por mes», «Llamadas HTTP por mes»');
  });

  it('a small storage cap is saved back with its exact bytes', () => {
    const limits = { storage_bytes: 100 * 1024 ** 2 };
    const cmp = setup('7', stored({ workflow_limits: limits }));
    cmp.onSubmit();
    expect(service.updatePlan.calls.mostRecent().args[1].workflow_limits).toEqual(limits);
  });

  it('a new plan sends the complete catalog list in ai_entitlements and no ai_feature_flags', () => {
    const cmp = setup(null);
    cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
    cmp.onSubmit();
    const payload = service.createPlan.calls.mostRecent().args[0] as unknown as Record<string, unknown>;
    const rows = payload['ai_entitlements'] as { agent_key: string; capability_key: string; enabled: boolean }[];
    expect(rows.map((r) => `${r.agent_key}.${r.capability_key}`)).toEqual(
      AI_CAPABILITIES.map((c) => `${c.agent_key}.${c.capability_key}`),
    );
    expect(rows.find((r) => r.agent_key === 'vex' && r.capability_key === 'agent')!.enabled).toBeFalse();
    expect('ai_feature_flags' in payload).toBeFalse();
  });

  it('saving a stored plan keeps its rows and fills the missing ones, never dropping a capability', () => {
    const cmp = setup(
      '7',
      stored({
        ai_entitlements: [
          { agent_key: 'vex', capability_key: 'agent', enabled: true, cap_value: 200, on_limit: 'warn' },
        ],
      }),
    );
    cmp.onSubmit();
    const rows = service.updatePlan.calls.mostRecent().args[1].ai_entitlements!;
    expect(rows.length).toBe(AI_CAPABILITIES.length);
    expect(rows[0]).toEqual(
      { agent_key: 'vex', capability_key: 'agent', enabled: true, cap_value: 200, on_limit: 'warn' },
    );
  });

  describe('QUI-680b: emisión electrónica (tri-estado)', () => {
    it('a new plan starts «Sin definir» and sends electronic_emission_enabled: null', () => {
      const cmp = setup(null);
      expect(cmp.form.controls.electronic_emission.value).toBe('undefined');
      cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
      cmp.onSubmit();
      const payload = service.createPlan.calls.mostRecent().args[0] as Record<string, unknown>;
      expect(payload['electronic_emission_enabled']).toBeNull();
      expect('electronic_emission' in payload).toBeFalse();
    });

    it('a stored NULL is saved back as NULL, never as false', () => {
      const cmp = setup('7', stored({ electronic_emission_enabled: null }));
      expect(cmp.form.controls.electronic_emission.value).toBe('undefined');
      cmp.onSubmit();
      expect(service.updatePlan.calls.mostRecent().args[1]['electronic_emission_enabled']).toBeNull();
    });

    it('loads true/false and saves the option the admin picks', () => {
      const included = setup('7', stored({ electronic_emission_enabled: true }));
      expect(included.form.controls.electronic_emission.value).toBe('included');
      included.form.controls.electronic_emission.setValue('not_included');
      included.onSubmit();
      expect(service.updatePlan.calls.mostRecent().args[1]['electronic_emission_enabled']).toBeFalse();

      TestBed.resetTestingModule();
      const notIncluded = setup('8', stored({ electronic_emission_enabled: false }));
      expect(notIncluded.form.controls.electronic_emission.value).toBe('not_included');
      notIncluded.form.controls.electronic_emission.setValue('included');
      notIncluded.onSubmit();
      expect(service.updatePlan.calls.mostRecent().args[1]['electronic_emission_enabled']).toBeTrue();
    });
  });

  describe('QUI-1092: interruptores del plan', () => {
    it('un plan nuevo arranca con Vex encendido y contabilidad automática apagada, y los envía', () => {
      const cmp = setup(null);
      expect(cmp.form.controls.vex_editor_enabled.value).toBeTrue();
      expect(cmp.form.controls.auto_accounting_enabled.value).toBeFalse();
      cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
      cmp.onSubmit();
      const payload = service.createPlan.calls.mostRecent().args[0] as Record<string, unknown>;
      expect(payload['vex_editor_enabled']).toBeTrue();
      expect(payload['auto_accounting_enabled']).toBeFalse();
      // Flujos con IA: sin interruptor nuevo, es el ítem existente del feature_matrix.
      expect(payload).not.toEqual(jasmine.objectContaining({ ai_workflow_nodes_enabled: jasmine.anything() }));
      expect('ai_workflow_nodes_enabled' in cmp.form.controls).toBeFalse();
    });

    it('carga los valores guardados y guarda lo que el admin cambia', () => {
      const cmp = setup('7', stored({ vex_editor_enabled: false, auto_accounting_enabled: true }));
      expect(cmp.form.controls.vex_editor_enabled.value).toBeFalse();
      expect(cmp.form.controls.auto_accounting_enabled.value).toBeTrue();
      cmp.form.controls.vex_editor_enabled.setValue(true);
      cmp.form.controls.auto_accounting_enabled.setValue(false);
      cmp.onSubmit();
      const payload = service.updatePlan.calls.mostRecent().args[1] as Record<string, unknown>;
      expect(payload['vex_editor_enabled']).toBeTrue();
      expect(payload['auto_accounting_enabled']).toBeFalse();
    });
  });

  it('QUI-1522: «Validación automática de pagos con IA» arranca apagada, carga lo guardado y se envía', () => {
    const fresh = setup(null);
    expect(fresh.form.controls.auto_payment_validation_enabled.value).toBeFalse();
    fresh.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
    fresh.onSubmit();
    expect((service.createPlan.calls.mostRecent().args[0] as Record<string, unknown>)['auto_payment_validation_enabled']).toBeFalse();

    TestBed.resetTestingModule();
    const cmp = setup('7', stored({ auto_payment_validation_enabled: true }));
    expect(cmp.form.controls.auto_payment_validation_enabled.value).toBeTrue();
    cmp.onSubmit();
    expect((service.updatePlan.calls.mostRecent().args[1] as Record<string, unknown>)['auto_payment_validation_enabled']).toBeTrue();
  });

  describe('PR A planes: impuesto, términos y plan de API', () => {
    it('un plan nuevo arranca exento, sin términos y sin plan de API, y los envía', () => {
      const cmp = setup(null);
      expect(cmp.form.controls.tax_rate_pct.value).toBe(0);
      expect(cmp.form.controls.terms_text.value).toBe('');
      expect(cmp.form.controls.is_api_plan.value).toBeFalse();
      cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
      cmp.onSubmit();
      const payload = service.createPlan.calls.mostRecent().args[0] as Record<string, unknown>;
      expect(payload['tax_rate_pct']).toBe(0);
      expect(payload['terms_text']).toBe('');
      expect(payload['is_api_plan']).toBeFalse();
    });

    it('carga los valores guardados y guarda lo que el admin cambia', () => {
      const cmp = setup(
        '7',
        stored({ tax_rate_pct: 0, terms_text: 'Términos v1', terms_version: 1, is_api_plan: false }),
      );
      expect(cmp.form.controls.terms_text.value).toBe('Términos v1');
      expect(cmp.termsVersion()).toBe(1);
      cmp.form.patchValue({ tax_rate_pct: 19, terms_text: 'Términos v2', is_api_plan: true });
      cmp.onSubmit();
      const payload = service.updatePlan.calls.mostRecent().args[1] as Record<string, unknown>;
      expect(payload['tax_rate_pct']).toBe(19);
      expect(payload['terms_text']).toBe('Términos v2');
      expect(payload['is_api_plan']).toBeTrue();
    });

    it('un plan de API se guarda con la IA apagada (plan de IA y capacidades)', () => {
      const cmp = setup('7', stored({ is_ai_plan: true, is_api_plan: false }));
      cmp.form.patchValue({ is_api_plan: true });
      cmp.onSubmit();
      const payload = service.updatePlan.calls.mostRecent().args[1] as Record<string, any>;
      expect(payload['is_api_plan']).toBeTrue();
      expect(payload['is_ai_plan']).toBeFalse();
      expect(payload['ai_entitlements'].length).toBeGreaterThan(0);
      expect(payload['ai_entitlements'].every((r: any) => r.enabled === false)).toBeTrue();
    });

    it('un plan que no es de API conserva su IA', () => {
      const cmp = setup('7', stored({ is_ai_plan: true, is_api_plan: false }));
      cmp.onSubmit();
      const payload = service.updatePlan.calls.mostRecent().args[1] as Record<string, any>;
      expect(payload['is_ai_plan']).toBeTrue();
      expect(payload['ai_entitlements'].some((r: any) => r.enabled === true)).toBeTrue();
    });

    it('un impuesto fuera de 0-100 no se guarda', () => {
      const cmp = setup('7', stored());
      cmp.form.controls.tax_rate_pct.setValue(120);
      cmp.onSubmit();
      expect(service.updatePlan).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1297 (m2 + m3): tope mensual de voz en edición y validación de campo vacío', () => {
    const voiceCapOf = (cmp: PlanFormComponent) =>
      cmp
        .aiEntitlements()
        .filter((r) => r.capability_key === 'voice_readout')
        .map((r) => r.cap_value);

    it('m2: vaciar «Minutos de voz al mes» no pisa el tope con 60 s (1 min) y bloquea guardar', async () => {
      const cmp = setup(
        '7',
        stored({
          ai_tier: 'potenciada',
          ai_entitlements: [
            { agent_key: 'vex', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vex', capability_key: 'voice_readout', enabled: true, cap_value: 9000, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'voice_readout', enabled: true, cap_value: 9000, on_limit: 'block' },
          ],
        }),
      );
      const toast = TestBed.inject(ToastService) as unknown as { error: jasmine.Spy };
      cmp.activeTab.set('ai-matrix');
      fixture.detectChanges();
      await fixture.whenStable();

      const input = fixture.nativeElement.querySelector(
        '[data-testid="ai-shared-voice-cap"] input[type="number"]',
      ) as HTMLInputElement;
      expect(input).not.toBeNull();
      input.value = '';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();

      expect(voiceCapOf(cmp)).toEqual([9000, 9000]);
      expect(cmp.sharedVoiceInvalid()).toBeTrue();

      cmp.onSubmit();
      expect(service.updatePlan).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalled();
    });

    it('m3: cambiar ai_tier en edición actualiza el tope si coincidía con el del nivel anterior', () => {
      const cmp = setup(
        '7',
        stored({
          plan_type: 'promotional',
          is_promotional: true,
          ai_tier: 'esencial',
          ai_entitlements: [
            { agent_key: 'vex', capability_key: 'voice_readout', enabled: true, cap_value: 1800, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'voice_readout', enabled: true, cap_value: 1800, on_limit: 'block' },
          ],
        }),
      );

      cmp.form.controls.ai_tier.setValue('potenciada');

      expect(cmp.pendingTierVoiceChange()).toBeNull();
      expect(voiceCapOf(cmp)).toEqual([9000, 9000]);
    });

    it('m3: cambiar ai_tier en edición propone confirmación si el tope actual era personalizado', () => {
      const cmp = setup(
        '7',
        stored({
          ai_tier: 'esencial',
          ai_entitlements: [
            { agent_key: 'vex', capability_key: 'voice_readout', enabled: true, cap_value: 3600, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'voice_readout', enabled: true, cap_value: 3600, on_limit: 'block' },
          ],
        }),
      );

      cmp.form.controls.ai_tier.setValue('turbo');

      expect(cmp.pendingTierVoiceChange()).toEqual(
        jasmine.objectContaining({ tier: 'turbo', nextMinutes: 300, currentMinutes: 60 }),
      );
      expect(voiceCapOf(cmp)).toEqual([3600, 3600]);

      cmp.confirmTierVoiceCapChange();
      expect(cmp.pendingTierVoiceChange()).toBeNull();
      expect(voiceCapOf(cmp)).toEqual([18000, 18000]);
    });

    async function openMatrix(cmp: PlanFormComponent): Promise<AIPlanMatrixComponent> {
      cmp.activeTab.set('ai-matrix');
      fixture.detectChanges();
      await fixture.whenStable();
      return fixture.debugElement.query(By.directive(AIPlanMatrixComponent))
        .componentInstance as AIPlanMatrixComponent;
    }

    const sharedVoiceInput = () =>
      fixture.nativeElement.querySelector(
        '[data-testid="ai-shared-voice-cap"] input[type="number"]',
      ) as HTMLInputElement | null;

    it('r3 MAJOR-1: plan nuevo Turbo, encender la voz de Vex conserva 300 min (18000 s), no 30', async () => {
      const cmp = setup(null);
      cmp.form.patchValue({ code: 'nuevo', name: 'Nuevo' });
      cmp.form.controls.ai_tier.setValue('turbo');
      const matrix = await openMatrix(cmp);
      matrix.setEnabled('vex.agent', true);
      matrix.setEnabled('vexi.agent', true);

      matrix.setEnabled('vex.voice_readout', true);
      fixture.detectChanges();
      await fixture.whenStable();

      const vexVoice = cmp
        .aiEntitlements()
        .find((r) => r.agent_key === 'vex' && r.capability_key === 'voice_readout');
      expect(vexVoice?.enabled).toBeTrue();
      expect(vexVoice?.cap_value).toBe(18000);
      expect(matrix.sharedVoiceCap()?.inputValue).toBe('300');
      // ngModel writes the field on the next cycle.
      await fixture.whenStable();
      fixture.detectChanges();
      expect(sharedVoiceInput()?.value).toBe('300');

      matrix.setEnabled('vexi.voice_readout', true);
      expect(voiceCapOf(cmp)).toEqual([18000, 18000]);

      cmp.onSubmit();
      const sent = service.createPlan.calls.mostRecent().args[0] as {
        ai_entitlements: { capability_key: string; cap_value: number | null }[];
      };
      expect(
        sent.ai_entitlements
          .filter((r) => r.capability_key === 'voice_readout')
          .map((r) => r.cap_value),
      ).toEqual([18000, 18000]);
    });

    it('r3 MAJOR-1: plan nuevo Potenciada, encender la voz arranca en 150 min (9000 s)', async () => {
      const cmp = setup(null);
      cmp.form.controls.ai_tier.setValue('potenciada');
      const matrix = await openMatrix(cmp);
      matrix.setEnabled('vexi.agent', true);

      matrix.setEnabled('vexi.voice_readout', true);

      expect(
        cmp
          .aiEntitlements()
          .find((r) => r.agent_key === 'vexi' && r.capability_key === 'voice_readout')?.cap_value,
      ).toBe(9000);
    });

    it('r3 MAJOR-1: desmarcar «Sin límite» en un plan Potenciada vuelve a 150 min, no a 30', async () => {
      const cmp = setup(
        '7',
        stored({
          ai_tier: 'potenciada',
          ai_entitlements: [
            { agent_key: 'vex', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vex', capability_key: 'voice_readout', enabled: true, cap_value: 9000, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'voice_readout', enabled: true, cap_value: 9000, on_limit: 'block' },
          ],
        }),
      );
      const matrix = await openMatrix(cmp);

      matrix.setSharedVoiceUnlimited(true);
      expect(voiceCapOf(cmp)).toEqual([null, null]);

      matrix.setSharedVoiceUnlimited(false);
      expect(voiceCapOf(cmp)).toEqual([9000, 9000]);
    });

    it('r3 MAJOR-1: encender la voz conserva un tope elegido a mano que ya traía la fila', async () => {
      const cmp = setup(
        '7',
        stored({
          ai_tier: 'esencial',
          ai_entitlements: [
            { agent_key: 'vex', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vex', capability_key: 'voice_readout', enabled: false, cap_value: 2400, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'agent', enabled: true, cap_value: null, on_limit: 'block' },
            { agent_key: 'vexi', capability_key: 'voice_readout', enabled: false, cap_value: 2400, on_limit: 'block' },
          ],
        }),
      );
      const matrix = await openMatrix(cmp);

      matrix.setEnabled('vex.voice_readout', true);

      expect(voiceCapOf(cmp)).toEqual([2400, 2400]);
    });
  });
});
