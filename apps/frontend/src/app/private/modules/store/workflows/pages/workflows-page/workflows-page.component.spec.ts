import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { NEVER, Observable, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/index';
import { WorkflowAiPlanService } from '../../services/workflow-ai-plan.service';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { WorkflowsPageComponent } from './workflows-page.component';
import { WhatsappPriorityModalComponent } from './whatsapp-priority-modal.component';
import { By } from '@angular/platform-browser';

const row = { id: 3, key: 'compras', name: 'Compras', status: 'active', published_version: { version: 2 } };
const list = (rows: unknown[]) => ({ data: rows, meta: { total: rows.length } });

describe('WorkflowsPageComponent', () => {
  let fixture: ComponentFixture<WorkflowsPageComponent>;
  let api: jasmine.SpyObj<WorkflowsApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let aiPlan: jasmine.SpyObj<WorkflowAiPlanService>;
  let permissions: string[];

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const render = async () => {
    // Not whenStable: the shared currency service keeps an HTTP request open.
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };

  beforeEach(() => {
    api = jasmine.createSpyObj('WorkflowsApiService', [
      'listDefinitions',
      'listInstances',
      'publishDefinition',
      'setDefinitionEnabled',
      'createDefinition',
    ]);
    api.listDefinitions.and.returnValue(of(list([row])) as never);
    api.listInstances.and.returnValue(of(list([])) as never);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    aiPlan = jasmine.createSpyObj('WorkflowAiPlanService', ['openPaywall', 'allowAiNode']);
    permissions = ['store:workflows:design'];
    TestBed.configureTestingModule({
      imports: [WorkflowsPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: WorkflowsApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: WorkflowAiPlanService, useValue: aiPlan },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (p: string) => permissions.includes(p) },
        },
        provideRouter([]),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
      ],
    });
    fixture = TestBed.createComponent(WorkflowsPageComponent);
  });

  it('mientras carga la lista no muestra el estado vacío', async () => {
    api.listDefinitions.and.returnValue(NEVER as never);
    await render();
    expect(fixture.componentInstance.loading()).toBeTrue();
    expect(text()).toContain('Cargando');
  });

  it('sin flujos invita a crear el primero', async () => {
    api.listDefinitions.and.returnValue(of(list([])) as never);
    await render();
    expect(fixture.componentInstance.totalItems()).toBe(0);
    expect(fixture.nativeElement.querySelector('app-empty-state')).not.toBeNull();
  });

  it('con flujos llena la lista', async () => {
    await render();
    expect(fixture.componentInstance.definitions().map((d) => d.id)).toEqual([3]);
    expect(fixture.componentInstance.totalItems()).toBe(1);
  });

  it('un error de carga avisa y no se queda cargando', async () => {
    api.listDefinitions.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'x' } })) as never,
    );
    await render();
    expect(toast.error).toHaveBeenCalled();
    expect(fixture.componentInstance.loading()).toBeFalse();
  });

  it('un flujo publicado se ve como publicado y ofrece iniciar solicitud', async () => {
    await render();
    const c = fixture.componentInstance;
    const view = c.definitionRows()[0];
    expect(view.status_badge).toBe('active');
    const start = c.definitionActions.find((a) => a.label === 'Iniciar solicitud');
    expect((start?.show as (r: unknown) => boolean)(view)).toBeTrue();
    // QUI-1258: sin el disparador «Inicio manual» no se ofrece.
    expect((start?.show as (r: unknown) => boolean)({ ...view, manual_start: false })).toBeFalse();
  });

  it('las métricas piden los estados que el backend acepta (active, nunca published)', async () => {
    await render();
    const statuses = api.listDefinitions.calls.allArgs().map(([q]) => q?.status);
    expect(statuses).toContain('active');
    expect(statuses).not.toContain('published' as never);
  });

  it('publicar dice la versión; republicar sin cambios lo dice también', async () => {
    await render();
    const c = fixture.componentInstance;
    api.publishDefinition.and.returnValue(of({ version: 2, unchanged: false }) as never);
    c.publish(row as never);
    expect(toast.success).toHaveBeenCalledWith('Versión 2 publicada');
    api.publishDefinition.and.returnValue(of({ version: 2, unchanged: true }) as never);
    c.publish(row as never);
    expect(toast.success).toHaveBeenCalledWith('Sin cambios: la versión 2 sigue vigente');
  });

  it('si el validador rechaza la publicación abre la lista de errores por etapa', async () => {
    await render();
    const c = fixture.componentInstance;
    api.publishDefinition.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: {
              error_code: 'WORKFLOW_INVALID',
              message: 'Definición inválida',
              details: {
                errors: [{ message: 'La etapa "Aprobación jefe" no tiene responsable.' }],
              },
            },
          }),
      ) as never,
    );
    c.publish(row as never);
    expect(c.issuesOpen()).toBeTrue();
    expect(c.issues().join(' ')).toContain('no tiene responsable');
  });

  it('al destruir la pantalla cancela la petición en curso', async () => {
    let cancelled = 0;
    api.listDefinitions.and.returnValue(new Observable(() => () => cancelled++) as never);
    await render();
    const inFlight = api.listDefinitions.calls.count();
    expect(inFlight).toBeGreaterThan(0);
    expect(cancelled).toBe(0);
    fixture.destroy();
    expect(cancelled).toBe(inFlight);
  });

  it('apagar un flujo llama al interruptor, lo marca apagado y avisa', async () => {
    await render();
    const c = fixture.componentInstance;
    api.setDefinitionEnabled.and.returnValue(of({ ...row, is_enabled: false }) as never);
    c.setEnabled(c.definitionRows()[0], false);
    expect(api.setDefinitionEnabled).toHaveBeenCalledWith(3, false);
    expect(c.definitions()[0].is_enabled).toBeFalse();
    expect(c.definitionRows()[0].enabled_text).toBe('Apagado');
    expect(toast.success).toHaveBeenCalled();
  });

  it('si el servidor rechaza el interruptor, la fila vuelve a como estaba', async () => {
    await render();
    const c = fixture.componentInstance;
    api.setDefinitionEnabled.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 403, error: { message: 'Sin permiso' } })) as never,
    );
    c.setEnabled(c.definitionRows()[0], false);
    expect(c.definitions()[0].is_enabled).not.toBeFalse();
    expect(toast.error).toHaveBeenCalled();
  });

  it('un flujo apagado muestra la insignia "Apagado" en la lista', async () => {
    api.listDefinitions.and.returnValue(of(list([{ ...row, is_enabled: false }])) as never);
    await render();
    expect(text()).toContain('Apagado');
  });

  describe('QUI-1094: flujo con nodos de IA y plan sin el interruptor', () => {
    const locked = { ...row, is_enabled: true, ai_plan_locked: true };

    it('se ve inactivo con el aviso de mejorar plan', async () => {
      api.listDefinitions.and.returnValue(of(list([locked])) as never);
      await render();
      const view = fixture.componentInstance.definitionRows()[0];
      expect(view.status_badge).toBe('ai_locked');
      expect(view.enabled_text).toContain('nodos de IA');
      expect(text()).toContain('Inactivo · mejora tu plan');
    });

    it('intentar encenderlo abre el paywall y no llama al servidor', async () => {
      api.listDefinitions.and.returnValue(of(list([locked])) as never);
      await render();
      const c = fixture.componentInstance;
      c.setEnabled(c.definitionRows()[0], true);
      expect(api.setDefinitionEnabled).not.toHaveBeenCalled();
      expect(aiPlan.openPaywall).toHaveBeenCalled();
    });

    it('se puede apagar aunque esté bloqueado por plan', async () => {
      api.listDefinitions.and.returnValue(of(list([locked])) as never);
      api.setDefinitionEnabled.and.returnValue(of({ ...locked, is_enabled: false }) as never);
      await render();
      const c = fixture.componentInstance;
      expect(c.definitionRows()[0].enabled).toBeTrue();
      c.setEnabled(c.definitionRows()[0], false);
      expect(api.setDefinitionEnabled).toHaveBeenCalledWith(locked.id, false);
      expect(aiPlan.openPaywall).not.toHaveBeenCalled();
      expect(c.definitionRows()[0].enabled).toBeFalse();
    });

    it('un flujo sin nodos de IA no cambia', async () => {
      await render();
      const view = fixture.componentInstance.definitionRows()[0];
      expect(view.status_badge).toBe('active');
      expect(view.enabled).toBeTrue();
    });
  });

  it('"Nuevo flujo" pide solo el nombre y abre el editor del flujo creado', async () => {
    await render();
    const c = fixture.componentInstance;
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    c.onHeaderAction('new');
    expect(c.newOpen()).toBeTrue();
    c.onNewCreated({ ...row, id: 9 } as never);
    expect(router.navigate).toHaveBeenCalledWith(['/admin/workflows', 9, 'edit']);
  });

  it('P5.7: el encabezado solo trae las acciones de la pantalla; los submódulos están en el Sidebar', async () => {
    await render();
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
    for (const id of ['inbox', 'board', 'templates', 'records', 'connectors', 'integrations']) {
      fixture.componentInstance.onHeaderAction(id);
    }
    expect(router.navigate).not.toHaveBeenCalled();
  });

  const wa = { listens_whatsapp: true, can_design: true };

  it('H14: «Prioridad de WhatsApp» aparece con 2+ flujos de WhatsApp diseñables y el permiso de diseñar', async () => {
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas' }])) as never,
    );
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['priority', 'import', 'new']);
  });

  it('r2 H12: con 3 flujos y uno solo de WhatsApp no se ofrece «Prioridad de WhatsApp»', async () => {
    api.listDefinitions.and.returnValue(
      of(
        list([
          { ...row, ...wa },
          { ...row, id: 4, name: 'Ventas', listens_whatsapp: false, can_design: true },
          { ...row, id: 5, name: 'Pagos', listens_whatsapp: false, can_design: true },
        ]),
      ) as never,
    );
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
  });

  it('r2 H12: un flujo de WhatsApp que la persona no puede diseñar no cuenta', async () => {
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, id: 4, name: 'Ventas', listens_whatsapp: true, can_design: false }])) as never,
    );
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
  });

  it('H14: sin store:workflows:design no se ofrece «Prioridad de WhatsApp»', async () => {
    permissions = [];
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas' }])) as never,
    );
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
  });

  it('r4 H8: con más de 100 flujos cuenta también los de WhatsApp de las páginas siguientes', async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ ...row, id: 100 + i, name: `Flujo ${i}` }));
    api.listDefinitions.and.callFake(((q?: { page?: number; limit?: number }) => {
      if (q?.limit !== 100) return of(list([row]));
      return q.page === 2
        ? of({ data: [{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas' }], meta: { total: 102 } })
        : of({ data: others, meta: { total: 102 } });
    }) as never);
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['priority', 'import', 'new']);
  });

  it('r4 H8: tras importar un segundo flujo de WhatsApp aparece «Prioridad de WhatsApp» sin recargar', async () => {
    api.listDefinitions.and.returnValue(of(list([{ ...row, ...wa }])) as never);
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas' }])) as never,
    );
    fixture.componentInstance.onCreated();
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['priority', 'import', 'new']);
  });

  it('r4 H8: al guardar la prioridad se vuelve a contar (un flujo archivado en otra pestaña ya no cuenta)', async () => {
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas' }])) as never,
    );
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['priority', 'import', 'new']);
    api.listDefinitions.and.returnValue(
      of(list([{ ...row, ...wa }, { ...row, ...wa, id: 4, name: 'Ventas', status: 'archived' }])) as never,
    );
    const modal = fixture.debugElement.query(By.directive(WhatsappPriorityModalComponent));
    (modal.componentInstance as WhatsappPriorityModalComponent).saved.emit();
    await render();
    expect(fixture.componentInstance.headerActions.map((a) => a.id)).toEqual(['import', 'new']);
  });
});
