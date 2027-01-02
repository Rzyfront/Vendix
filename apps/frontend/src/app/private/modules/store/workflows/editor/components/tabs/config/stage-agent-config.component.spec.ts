import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import {
  WORKFLOW_AGENT_LIMITS,
  WorkflowStageDef,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowEditorLookups } from '../../../workflow-editor-lookups.service';
import { WorkflowEditorStore } from '../../../workflow-editor.store';
import { defaultAgent, outcomeText } from '../../../workflow-editor.utils';
import { AGENT_OUTPUT_EXPLANATION, StageAgentConfigComponent } from './stage-agent-config.component';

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
  let store: {
    updateStage: jasmine.Spy;
    draft: () => null;
    dirty: () => boolean;
    savingNow: () => boolean;
    definitionId: () => number | null;
  };

  async function render(initial: WorkflowStageDef = STAGE) {
    stage = initial;
    store = {
      draft: () => null,
      // QUI-1215 T13: «Probar con un mensaje de ejemplo» reads the save state.
      dirty: signal(false),
      savingNow: signal(false),
      definitionId: signal(7),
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

  it('QUI-1547 · «Al terminar» shows what each option does and turns on its tools', async () => {
    await render();
    const close = () => el().querySelector('[data-testid="agent-close"]')?.textContent ?? '';
    expect(close()).toContain('Al terminar');
    expect(close()).toContain('La IA sigue solo lo que escribiste en las reglas.');
    fixture.componentInstance.setClose('order');
    await fixture.whenStable();
    expect(stage.agent?.on_close).toBe('order');
    expect(stage.agent?.tools?.some((t) => t.capability === 'vendix.order.create' && t.mode === 'auto')).toBeTrue();
    expect(close()).toContain('Si no se puede crear, pasa el chat a una persona.');
    expect(close()).toContain('sin aviso a nadie');
    fixture.componentInstance.setClose('rules');
    await fixture.whenStable();
    expect(stage.agent && 'on_close' in stage.agent).toBeFalse();
    expect(close()).not.toContain('sin aviso a nadie');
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

  it('H16 · leaving the reply cap empty shows the saved value again on blur', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), replies_cap: 7 } });
    const host = fixture.debugElement.query(
      (d) => d.name === 'app-input' && d.componentInstance.label?.() === 'Tope de respuestas por conversación',
    );
    const box = host.nativeElement.querySelector('input') as HTMLInputElement;
    expect(box.value).toBe('7');
    box.value = '';
    box.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(box.value).toBe('');
    box.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(stage.agent?.replies_cap).toBe(7);
    expect(box.value).toBe('7');
  });

  const box = (label: string) =>
    fixture.debugElement
      .query((d) => d.name === 'app-input' && d.componentInstance.label?.() === label)
      .nativeElement.querySelector('input') as HTMLInputElement;

  it('r4 H7 · a blur on an unchanged reply cap does not save again', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), replies_cap: 7 } });
    const cap = box('Tope de respuestas por conversación');
    expect(cap.value).toBe('7');
    cap.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(store.updateStage).not.toHaveBeenCalled();
    expect(cap.value).toBe('7');
  });

  it('r4 H7 · restoring an emptied reply cap does not save again', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), replies_cap: 7 } });
    const cap = box('Tope de respuestas por conversación');
    cap.value = '';
    cap.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    cap.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(cap.value).toBe('7');
    expect(store.updateStage).not.toHaveBeenCalled();
  });

  it('r4 H7 · a history above the maximum is saved trimmed and the box shows the trimmed value on blur', async () => {
    // Already at the maximum: the trimmed value equals the saved one, so only the blur fixes the box.
    const max = WORKFLOW_AGENT_LIMITS.max_history;
    await render({ ...STAGE, agent: { ...defaultAgent(), history_messages: max } });
    const history = box('Mensajes de historial que lee');
    history.value = String(max + 49);
    history.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(stage.agent?.history_messages).toBe(max);
    history.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(history.value).toBe(String(max));
    expect(stage.agent?.history_messages).toBe(max);
  });

  it('r4 H7 · an empty history keeps the box empty on blur (the default applies)', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), history_messages: 12 } });
    const history = box('Mensajes de historial que lee');
    history.value = '';
    history.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    history.dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(history.value).toBe('');
    expect(stage.agent && 'history_messages' in stage.agent).toBeFalse();
  });

  it('marks read tools as «Solo consulta» and offers them only «La usa sola» / «No la usa» (H10)', async () => {
    await render();
    const tools = el().querySelector('app-stage-ai-tools');
    expect(tools).not.toBeNull();
    fixture.componentInstance.setTools({ tools: [{ capability: 'vendix.catalog.search_products', mode: 'auto' }] });
    expect(stage.agent?.tools).toEqual([{ capability: 'vendix.catalog.search_products', mode: 'auto' }]);
    await fixture.whenStable();
    el().querySelector<HTMLButtonElement>('[data-testid="ai-tool-toggle"]')!.click();
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="ai-tool-read-only"]')?.textContent).toContain('Solo consulta');
    const modes = Array.from(el().querySelectorAll<HTMLButtonElement>('[data-testid="ai-tool-mode"] button'));
    expect(modes.filter((b) => !b.disabled).map((b) => b.textContent?.trim())).toEqual(['La usa sola', 'No la usa']);
    expect(modes[0].disabled).toBeTrue();
  });

  it('handoff shows «Asignar a» and writes fixed.to', async () => {
    await render({ ...STAGE, agent: { ...defaultAgent(), tools: [{ capability: 'vendix.whatsapp.handoff', mode: 'ask' }] } });
    el().querySelector<HTMLButtonElement>('[data-testid="ai-tool-toggle"]')!.click();
    await fixture.whenStable();
    expect(el().querySelector('[data-testid="ai-tool-handoff-assignee"]')?.textContent).toContain('Asignar a');
    fixture.debugElement
      .query((d) => d.name === 'app-assignee-editor')
      .componentInstance.valueChange.emit({ kind: 'role', role_key: 'ventas' });
    expect(stage.agent?.tools).toEqual([
      { capability: 'vendix.whatsapp.handoff', mode: 'ask', fixed: { to: { kind: 'role', role_key: 'ventas' } } },
    ]);
  });

  it('review r2 H15: the outputs use the same labels as the transitions (one source)', () => {
    expect(AGENT_OUTPUT_EXPLANATION.map((o) => o.outcome)).toEqual([
      'replied', 'no_reply', 'handoff', 'ended', 'limit', 'window_closed', 'error',
    ]);
    for (const o of AGENT_OUTPUT_EXPLANATION) expect(o.label).toBe(outcomeText(o.outcome));
    expect(AGENT_OUTPUT_EXPLANATION[5].label).toBe('Ventana de 24 h cerrada');
  });
});
