import { provideZonelessChangeDetection, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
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
  let events: Subject<unknown>;
  const userStore = signal<{ id: number } | null>({ id: 1 });

  const caps = (ai: boolean | null) => ({
    ai_workflow_nodes_enabled: ai,
    current_plan: { code: 'emprendedor-pro-mensual', name: 'Emprendedor', cycle: 'monthly' },
    required_plans: [{ code: 'ia-business-mensual', name: 'IA Business', price: 1, currency: 'COP', cycle: 'monthly' }],
    upgrade_url: '/admin/subscription/plans?plan=ia-business-mensual&cycle=monthly&from=ai_workflow_nodes',
  });

  beforeEach(() => {
    paywall = jasmine.createSpyObj('PlanPaywallService', ['showFromApi']);
    toast = jasmine.createSpyObj('ToastService', ['info']);
    events = new Subject<unknown>();
    userStore.set({ id: 1 });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PlanPaywallService, useValue: paywall },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { userStore } },
        { provide: Router, useValue: { events } },
      ],
    });
    svc = TestBed.inject(WorkflowAiPlanService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const isPlanCall = (r: { url: string }) => r.url.endsWith('/store/workflows/ai-plan');
  const load = (ai: boolean | null) => {
    svc.ensureLoaded();
    http.expectOne(isPlanCall).flush({ data: caps(ai) });
  };
  const navigate = (url: string) => events.next(new NavigationEnd(1, url, url));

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
    expect(svc.capabilities()?.ai_workflow_nodes_enabled).toBeTrue();
  });

  it('null (plan desconocido) cuenta como permitido', () => {
    load(null);
    expect(svc.aiNodesEnabled()).toBeTrue();
    expect(svc.allowAiNode()).toBeTrue();
    expect(paywall.showFromApi).not.toHaveBeenCalled();
  });

  it('al cambiar de tienda olvida el plan anterior y vuelve a consultarlo', () => {
    load(false);
    expect(svc.aiNodesEnabled()).toBeFalse();
    userStore.set({ id: 2 });
    expect(svc.capabilities()).toBeNull();
    expect(svc.aiNodesEnabled()).toBeTrue();
    load(true);
    expect(svc.aiNodesEnabled()).toBeTrue();
  });

  it('al volver del paywall/checkout vuelve a consultar el plan', () => {
    load(false);
    navigate('/admin/subscription/plans?plan=ia-business-mensual');
    navigate('/admin/subscription/checkout');
    svc.ensureLoaded();
    http.expectNone(isPlanCall);
    navigate('/admin/workflows');
    expect(svc.capabilities()).toBeNull();
    load(true);
    expect(svc.aiNodesEnabled()).toBeTrue();
  });

  it('navegar entre pantallas que no son de suscripción no invalida', () => {
    load(false);
    navigate('/admin/workflows');
    navigate('/admin/workflows/1/editor');
    svc.ensureLoaded();
    http.expectNone(isPlanCall);
    expect(svc.aiNodesEnabled()).toBeFalse();
  });
});
