import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import {
  WORKFLOW_AGENT_LIMITS,
  WorkflowStageDef,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowEditorLookups } from '../../../workflow-editor-lookups.service';
import { WorkflowEditorStore } from '../../../workflow-editor.store';
import { defaultAgent } from '../../../workflow-editor.utils';
import { StageAgentConfigComponent } from './stage-agent-config.component';

const STAGE: WorkflowStageDef = {
  key: 'responder',
  name: 'Responder con IA',
  type: 'ai_agent',
  agent: defaultAgent(),
  transitions: [],
};

describe('StageAgentConfigComponent (QUI-1215)', () => {
  let fixture: ComponentFixture<StageAgentConfigComponent>;
  let stage: WorkflowStageDef;
  let store: { updateStage: jasmine.Spy; draft: () => null };

  async function render(initial: WorkflowStageDef = STAGE) {
    stage = initial;
    store = {
      draft: () => null,
      updateStage: jasmine.createSpy('updateStage').and.callFake((_key: string, change: (s: WorkflowStageDef) => WorkflowStageDef) => {
        stage = change(stage);
        fixture.componentRef.setInput('stage', stage);
      }),
    };
    await TestBed.configureTestingModule({
      imports: [StageAgentConfigComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
        { provide: WorkflowEditorStore, useValue: store },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        {
          provide: WorkflowEditorLookups,
          useValue: { roles: () => [], groups: () => [] },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(StageAgentConfigComponent);
    fixture.componentRef.setInput('stage', stage);
    await fixture.whenStable();
  }
  const el = () => fixture.nativeElement as HTMLElement;

  it('shows rules with their counter, resources, the reply cap and the outputs', async () => {
    await render();
    expect(el().textContent).toContain('Reglas e instrucciones');
    expect(el().querySelector('[data-testid="agent-rules-counter"]')?.textContent).toContain(
      `/ ${WORKFLOW_AGENT_LIMITS.max_rules}`,
    );
    expect(el().textContent).toContain('La IA solo los consulta.');
    expect(el().textContent).toContain('Tope de respuestas por conversación');
    expect(el().textContent).toContain('Vuelve a cero cuando un asesor retoma la IA');
    const outputs = el().querySelector('[data-testid="agent-outputs"]')?.textContent ?? '';
    for (const label of ['Respondió', 'Sin respuesta', 'Pasó a una persona', 'Terminó el turno', 'Tope o sin tokens', 'Ventana de 24 h cerrada', 'Error']) {
      expect(outputs).toContain(label);
    }
    expect(outputs).toContain('Las salidas que no conectes siguen la principal.');
  });

  it('editing the rules and the reply cap updates the agent', async () => {
    await render();
    const cmp = fixture.componentInstance;
    cmp.patch({ rules: 'Solo responde horarios.' });
    expect(stage.agent?.rules).toBe('Solo responde horarios.');
    cmp.setCap('25');
    expect(stage.agent?.replies_cap).toBe(25);
    cmp.setCap('9999');
    expect(stage.agent?.replies_cap).toBe(WORKFLOW_AGENT_LIMITS.max_replies_cap);
    cmp.setCap('');
    expect(stage.agent?.replies_cap).toBe(WORKFLOW_AGENT_LIMITS.max_replies_cap);
  });

  it('keeps resources optional and history within its bounds', async () => {
    await render();
    const cmp = fixture.componentInstance;
    cmp.setResources('Horario: 8 a 6');
    expect(stage.agent?.resources).toBe('Horario: 8 a 6');
    cmp.setResources('');
    expect(stage.agent && 'resources' in stage.agent).toBeFalse();
    cmp.setHistory('80');
    expect(stage.agent?.history_messages).toBe(WORKFLOW_AGENT_LIMITS.max_history);
    cmp.setHistory('');
    expect(stage.agent && 'history_messages' in stage.agent).toBeFalse();
  });

  it('adds a tool in «Pide permiso», and marks read tools as «Solo consulta»', async () => {
    await render();
    const tools = el().querySelector('app-stage-ai-tools');
    expect(tools).not.toBeNull();
    fixture.componentInstance.setTools({ tools: [{ capability: 'vendix.catalog.search_products', mode: 'ask' }] });
    expect(stage.agent?.tools).toEqual([{ capability: 'vendix.catalog.search_products', mode: 'ask' }]);
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="ai-tool-read-only"]')?.textContent).toContain('Solo consulta');
  });

  it('handoff shows «Asignar a» and writes fixed.to', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), tools: [{ capability: 'vendix.whatsapp.handoff', mode: 'ask' }] } });
    expect(el().querySelector('[data-testid="ai-tool-handoff-assignee"]')?.textContent).toContain('Asignar a');
    fixture.debugElement
      .query((d) => d.name === 'app-assignee-editor')
      .componentInstance.valueChange.emit({ kind: 'role', role_key: 'ventas' });
    expect(stage.agent?.tools).toEqual([
      { capability: 'vendix.whatsapp.handoff', mode: 'ask', fixed: { to: { kind: 'role', role_key: 'ventas' } } },
    ]);
  });
});
