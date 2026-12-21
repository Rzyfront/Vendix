import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import type { WorkflowDefinitionV1 } from '../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowAiPlanService } from '../../services/workflow-ai-plan.service';
import { VexFlowDesignService, VexFlowStreamChunk } from '../../services/vex-flow-design.service';
import { VexFlowChatPanelComponent } from './vex-flow-chat-panel.component';
import { VexPanelPresenceService } from '../../../../../../shared/components/vex-floating-avatar/vex-panel-presence.service';

function flow(stages: number): WorkflowDefinitionV1 {
  return {
    schema: 'vendix.workflow/v1',
    key: 'compras',
    name: 'Compras',
    fields: [],
    stages: Array.from({ length: stages }, (_, i) => ({ key: `s${i}`, name: `S${i}`, type: 'form' })),
  } as unknown as WorkflowDefinitionV1;
}

describe('VexFlowChatPanelComponent (QUI-1094 Diseñar con Vex)', () => {
  let fixture: ComponentFixture<VexFlowChatPanelComponent>;
  let service: jasmine.SpyObj<VexFlowDesignService>;
  let aiPlan: jasmine.SpyObj<WorkflowAiPlanService>;
  let stream$: Subject<VexFlowStreamChunk>;
  let drafts: WorkflowDefinitionV1[];

  async function setup(allowed: boolean) {
    stream$ = new Subject<VexFlowStreamChunk>();
    drafts = [];
    service = jasmine.createSpyObj('VexFlowDesignService', ['createStreamIntent', 'stream', 'discardLast']);
    service.createStreamIntent.and.returnValue(
      of({ conversation_id: 77, stream_id: 'stream-1', history_depth: 0, can_discard: false }),
    );
    service.stream.and.returnValue(stream$.asObservable());
    service.discardLast.and.returnValue(
      of({ ok: true, definition_id: 7, definition: flow(2), summary: 'Deshecho: x', history_depth: 0, can_discard: false }),
    );
    aiPlan = jasmine.createSpyObj('WorkflowAiPlanService', ['allowVexDesign', 'openVexDesignPaywall']);
    aiPlan.allowVexDesign.and.returnValue(allowed);

    await TestBed.configureTestingModule({
      imports: [VexFlowChatPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexFlowDesignService, useValue: service },
        { provide: WorkflowAiPlanService, useValue: aiPlan },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(VexFlowChatPanelComponent);
    fixture.componentRef.setInput('definitionId', 7);
    fixture.componentRef.setInput('draft', flow(2));
    fixture.componentInstance.draftChanged.subscribe((d) => drafts.push(d));
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;

  it('envía el pedido con el borrador del editor y pinta en vivo cada cambio de Vex', async () => {
    await setup(true);
    expect(el().querySelector('[data-testid="vex-flow-empty"]')).toBeTruthy();

    fixture.componentInstance.sendPrompt('Agrega un paso de IA que clasifique');
    fixture.detectChanges();

    expect(service.createStreamIntent).toHaveBeenCalledWith(7, {
      content: 'Agrega un paso de IA que clasifique',
      draft: flow(2),
      conversationId: null,
    });
    expect(service.stream).toHaveBeenCalledWith(7, 77, 'stream-1');

    stream$.next({ type: 'tool_call', tool: { name: 'vex_flow_apply' } });
    stream$.next({
      type: 'flow_draft',
      op: 'apply',
      definition_id: 7,
      definition: flow(3),
      summary: 'Agregué el paso de IA Clasificar',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({ type: 'text', content: 'Listo, agregué el paso.' });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(drafts.length).toBe(1);
    expect(drafts[0].stages.length).toBe(3);
    expect(el().querySelector('[data-testid="vex-flow-changes"]')?.textContent).toContain(
      'Agregué el paso de IA Clasificar',
    );
    expect(el().querySelector('[data-testid="vex-flow-msg-assistant"]')?.textContent).toContain(
      'Listo, agregué el paso.',
    );
    expect(el().querySelector('[data-testid="vex-flow-undo"]')).toBeTruthy();
    expect(fixture.componentInstance.streaming()).toBeFalse();
  });

  it('oculta el botón flotante de Vex mientras el panel está montado y lo vuelve a mostrar al cerrarse', async () => {
    await setup(true);
    const presence = TestBed.inject(VexPanelPresenceService);
    expect(presence.anyOpen()).toBeTrue();

    fixture.destroy();
    expect(presence.anyOpen()).toBeFalse();
  });

  it('ignora un borrador de otro flujo', async () => {
    await setup(true);
    fixture.componentInstance.sendPrompt('Cambia algo');
    stream$.next({ type: 'flow_draft', definition_id: 99, definition: flow(5), summary: 'x' });
    expect(drafts.length).toBe(0);
  });

  it('«Deshacer» revierte el último cambio y lo devuelve al lienzo', async () => {
    await setup(true);
    fixture.componentInstance.sendPrompt('Cambia algo');
    stream$.next({ type: 'flow_draft', definition_id: 7, definition: flow(3), summary: 'x', can_discard: true });
    stream$.next({ type: 'done' });
    fixture.detectChanges();

    fixture.componentInstance.undo();

    expect(service.discardLast).toHaveBeenCalledWith(7, 77, flow(2));
    expect(drafts[drafts.length - 1].stages.length).toBe(2);
    expect(fixture.componentInstance.canDiscard()).toBeFalse();
  });

  it('«Deshacer» tras una edición manual conserva el borrador del editor', async () => {
    await setup(true);
    fixture.componentInstance.sendPrompt('Cambia algo');
    stream$.next({ type: 'flow_draft', definition_id: 7, definition: flow(3), summary: 'x', can_discard: true });
    stream$.next({ type: 'done' });
    fixture.componentRef.setInput('draft', flow(4));
    fixture.detectChanges();
    service.discardLast.and.returnValue(
      of({
        ok: true,
        kept_editor_draft: true,
        definition_id: 7,
        definition: flow(4),
        summary: 'Editaste el flujo después del último cambio de Vex.',
        history_depth: 0,
        can_discard: false,
      }),
    );
    const before = drafts.length;

    fixture.componentInstance.undo();

    expect(service.discardLast).toHaveBeenCalledWith(7, 77, flow(4));
    expect(drafts.length).toBe(before);
    expect(fixture.componentInstance.canDiscard()).toBeFalse();
  });

  it('sin un switch del plan (nodos de IA o Vex en los editores) abre el paywall y no llama a Vex', async () => {
    await setup(false);
    fixture.componentInstance.sendPrompt('Agrega un paso de IA');
    expect(aiPlan.allowVexDesign).toHaveBeenCalled();
    expect(service.createStreamIntent).not.toHaveBeenCalled();
  });

  it('un error de plan en el stream abre el paywall del switch apagado', async () => {
    await setup(true);
    fixture.componentInstance.sendPrompt('Agrega un paso de IA');
    stream$.next({ type: 'error', error: 'Sin plan', code: 'PLAN_MODULE_NOT_INCLUDED' });
    fixture.detectChanges();
    expect(aiPlan.openVexDesignPaywall).toHaveBeenCalled();
    expect(el().querySelector('[data-testid="vex-flow-error"]')?.textContent).toContain('Sin plan');
  });

  it('hotfix iconos: el botón Enviar lleva el ícono por el slot y, mientras Vex responde, solo el spinner', async () => {
    await setup(true);
    const send = () => el().querySelector('[data-testid="vex-flow-send"]') as HTMLElement;
    expect(send().querySelector('.btn-icon app-icon')).not.toBeNull();
    expect(send().querySelector('.btn-text app-icon')).toBeNull();

    fixture.componentInstance.sendPrompt('Agrega un paso de IA');
    fixture.detectChanges();
    expect(fixture.componentInstance.streaming()).toBeTrue();
    expect(send().querySelector('app-icon')).toBeNull();
    expect(send().querySelector('svg.animate-spin')).not.toBeNull();
  });
});
