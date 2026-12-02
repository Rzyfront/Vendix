import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { ToastService } from '../../../../../shared/components/index';
import { WorkflowAiPlanService } from './workflow-ai-plan.service';

describe('WorkflowAiPlanService (QUI-1094)', () => {
  let svc: WorkflowAiPlanService;
  let http: HttpTestingController;
  let paywall: jasmine.SpyObj<PlanPaywallService>;
  let toast: jasmine.SpyObj<ToastService>;

  const caps = (ai: boolean) => ({
    ai_nodes_enabled: ai,
    vexi_editor_enabled: ai,
    current_plan: { code: 'emprendedor-pro-mensual', name: 'Emprendedor', cycle: 'monthly' },
    required_plans: [{ code: 'ia-business-mensual', name: 'IA Business', price: 1, currency: 'COP', cycle: 'monthly' }],
    upgrade_url: '/admin/subscription/plans?plan=ia-business-mensual&cycle=monthly&from=ai_workflow_nodes',
  });

  beforeEach(() => {
    paywall = jasmine.createSpyObj('PlanPaywallService', ['showFromApi']);
    toast = jasmine.createSpyObj('ToastService', ['info']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PlanPaywallService, useValue: paywall },
        { provide: ToastService, useValue: toast },
      ],
    });
    svc = TestBed.inject(WorkflowAiPlanService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const load = (ai: boolean) => {
    svc.ensureLoaded();
    http.expectOne((r) => r.url.endsWith('/store/workflows/ai-plan')).flush({ data: caps(ai) });
  };

  it('mientras no sabe el plan deja usar el nodo (el backend decide)', () => {
    expect(svc.allowAiNode()).toBeTrue();
    expect(paywall.showFromApi).not.toHaveBeenCalled();
  });

  it('con IA Business deja agregar nodos de IA', () => {
    load(true);
    expect(svc.aiNodesEnabled()).toBeTrue();
    expect(svc.allowAiNode()).toBeTrue();
  });

  it('sin el interruptor abre el paywall de IA Business y no deja usar el nodo', () => {
    load(false);
    paywall.showFromApi.and.returnValue(true);
    expect(svc.allowAiNode()).toBeFalse();
    expect(paywall.showFromApi).toHaveBeenCalledWith(
      jasmine.objectContaining({
        module: 'ai_workflow_nodes',
        required_plans: [jasmine.objectContaining({ name: 'IA Business' })],
      }),
    );
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('si el paywall ya se mostró en la sesión, avisa con un toast', () => {
    load(false);
    paywall.showFromApi.and.returnValue(false);
    svc.allowAiNode();
    expect(toast.info).toHaveBeenCalledWith(jasmine.stringContaining('IA Business'));
  });

  it('carga una sola vez', () => {
    load(true);
    svc.ensureLoaded();
    http.expectNone((r) => r.url.endsWith('/store/workflows/ai-plan'));
    expect(svc.capabilities()?.ai_nodes_enabled).toBeTrue();
  });
});
