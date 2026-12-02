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
  const planSwitch = jasmine
    .createSpy('planSwitch')
    .and.callFake((key: string) => (key === 'ai_workflow_nodes_enabled' ? aiSwitch() : null));

  beforeEach(() => {
    aiSwitch.set(null);
    planSwitch.calls.reset();
    paywall = jasmine.createSpyObj('PlanPaywallService', ['requireFeature']);
    // Same contract as PlanPaywallService.requireFeature: open only on false.
    paywall.requireFeature.and.callFake(() => aiSwitch() !== false);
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
