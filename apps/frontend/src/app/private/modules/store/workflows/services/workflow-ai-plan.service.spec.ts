import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { ToastService } from '../../../../../shared/components/index';
import { WorkflowAiPlanService } from './workflow-ai-plan.service';

describe('WorkflowAiPlanService (QUI-1094 sobre los interruptores de QUI-1092)', () => {
  let svc: WorkflowAiPlanService;
  let paywall: jasmine.SpyObj<PlanPaywallService>;
  let toast: jasmine.SpyObj<ToastService>;
  const aiSwitch = signal<boolean | null>(null);
  const vexSwitch = signal<boolean | null>(null);
  const planSwitch = jasmine.createSpy('planSwitch').and.callFake((key: string) => {
    if (key === 'ai_workflow_nodes_enabled') return aiSwitch();
    if (key === 'vex_editor_enabled') return vexSwitch();
    return null;
  });

  beforeEach(() => {
    aiSwitch.set(null);
    vexSwitch.set(null);
    planSwitch.calls.reset();
    paywall = jasmine.createSpyObj('PlanPaywallService', ['requireFeature']);
    // Same contract as PlanPaywallService.requireFeature: open only on false.
    paywall.requireFeature.and.callFake((feature: string) =>
      feature === 'vex_editor' ? vexSwitch() !== false : aiSwitch() !== false,
    );
    toast = jasmine.createSpyObj('ToastService', ['info']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccessGateService, useValue: { planSwitch } },
        { provide: PlanPaywallService, useValue: paywall },
        { provide: ToastService, useValue: toast },
      ],
    });
    svc = TestBed.inject(WorkflowAiPlanService);
  });

  it('lee el interruptor ai_workflow_nodes_enabled con AccessGateService.planSwitch', () => {
    svc.aiNodesEnabled();
    expect(planSwitch).toHaveBeenCalledWith('ai_workflow_nodes_enabled');
  });

  it('true: deja usar los nodos de IA sin paywall', () => {
    aiSwitch.set(true);
    expect(svc.aiNodesEnabled()).toBeTrue();
    expect(svc.allowAiNode()).toBeTrue();
  });

  it('null (prueba o acceso exclusivo): deja usar los nodos de IA', () => {
    aiSwitch.set(null);
    expect(svc.aiNodesEnabled()).toBeTrue();
    expect(svc.allowAiNode()).toBeTrue();
  });

  it('false: bloquea y abre el paywall de la función ai_workflow_nodes', () => {
    aiSwitch.set(false);
    expect(svc.aiNodesEnabled()).toBeFalse();
    expect(svc.allowAiNode()).toBeFalse();
    expect(paywall.requireFeature).toHaveBeenCalledWith('ai_workflow_nodes');
  });

  describe('«Diseñar con Vex» (nodos de IA + Vex en los editores de diseño)', () => {
    it('los dos encendidos o sin definir: habilitado, sin paywall', () => {
      for (const [ai, vex] of [[true, true], [null, null], [true, null]] as const) {
        aiSwitch.set(ai);
        vexSwitch.set(vex);
        expect(svc.vexDesignEnabled()).toBeTrue();
        expect(svc.vexDesignHint()).toBe('Diseña el flujo conversando con Vex');
        expect(svc.allowVexDesign()).toBeTrue();
      }
      expect(planSwitch).toHaveBeenCalledWith('vex_editor_enabled');
    });

    it('sin «Vex en los editores de diseño»: candado y paywall de vex_editor', () => {
      aiSwitch.set(true);
      vexSwitch.set(false);
      expect(svc.vexDesignEnabled()).toBeFalse();
      expect(svc.vexDesignHint()).toBe('Tu plan no incluye Vex en los editores de diseño');
      expect(svc.allowVexDesign()).toBeFalse();
      expect(paywall.requireFeature).toHaveBeenCalledWith('vex_editor');
    });

    it('sin nodos de IA: paywall de IA Business primero, como antes, sin pedir el de vex_editor', () => {
      aiSwitch.set(false);
      vexSwitch.set(false);
      expect(svc.vexDesignEnabled()).toBeFalse();
      expect(svc.vexDesignHint()).toBe('Disponible en los planes con IA Business');
      expect(svc.allowVexDesign()).toBeFalse();
      expect(paywall.requireFeature).toHaveBeenCalledOnceWith('ai_workflow_nodes');
    });

    it('openVexDesignPaywall abre el paywall del switch apagado; con los dos leídos encendidos, un aviso', () => {
      aiSwitch.set(true);
      vexSwitch.set(false);
      svc.openVexDesignPaywall();
      expect(paywall.requireFeature).toHaveBeenCalledWith('vex_editor');
      expect(toast.info).not.toHaveBeenCalled();

      vexSwitch.set(true);
      svc.openVexDesignPaywall();
      expect(toast.info).toHaveBeenCalled();
    });
  });

  it('openPaywall abre el paywall con false; si el panel aún lee el interruptor encendido, muestra un aviso', () => {
    aiSwitch.set(false);
    svc.openPaywall();
    expect(paywall.requireFeature).toHaveBeenCalledWith('ai_workflow_nodes');
    expect(toast.info).not.toHaveBeenCalled();

    aiSwitch.set(true);
    svc.openPaywall();
    expect(toast.info).toHaveBeenCalled();
  });
});
