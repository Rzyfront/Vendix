import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { WorkflowDefinitionV1, WorkflowStageDef } from '../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowsApiService } from '../services/workflows-api.service';
import { WorkflowEditorStore } from './workflow-editor.store';
import { WHATSAPP_TEMPLATE_ACTION } from './workflow-editor.utils';

/** Every `node_ref` of the WhatsApp template actions of a stage, in order. */
function nodeRefs(stage: WorkflowStageDef | undefined): string[] {
  return [...(stage?.on_enter ?? []), ...(stage?.on_complete ?? [])]
    .filter((a) => a.action === WHATSAPP_TEMPLATE_ACTION)
    .map((a) => String((a as { map: Record<string, unknown> }).map['node_ref']));
}

function definition(stages: WorkflowStageDef[]): WorkflowDefinitionV1 {
  return { key: 'flujo', name: 'Flujo', fields: [], stages } as unknown as WorkflowDefinitionV1;
}

const avisar: WorkflowStageDef = {
  key: 'avisar',
  name: 'Avisar',
  type: 'form',
  start: true,
  assignee: { kind: 'initiator' },
  on_enter: [
    {
      action: WHATSAPP_TEMPLATE_ACTION,
      map: { node_ref: 'ref-original', customer_id: '{{instance.customer_id}}' },
    },
    { action: 'vendix.whatsapp.send', map: { to: '+573001234567', template: 'hola', language: 'es' } },
  ],
  transitions: [{ on: 'submit', to: 'fin' }],
} as unknown as WorkflowStageDef;

const fin = { key: 'fin', name: 'Fin', type: 'end', outcome: 'approved' } as unknown as WorkflowStageDef;

describe('QUI-1132 · P2-2 · cada nodo «Enviar WhatsApp con plantilla» tiene su propia plantilla', () => {
  let store: WorkflowEditorStore;

  beforeEach(() => {
    const api = {
      getDefinition: () => of({ id: 7, name: 'Flujo' }),
      getDraft: () => of({ definition: definition([avisar, fin]), draft_updated_at: '2026-12-07T00:00:00Z' }),
      saveDraft: () => of({ draft_updated_at: '2026-12-07T00:00:01Z' }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        WorkflowEditorStore,
        { provide: WorkflowsApiService, useValue: api },
      ],
    });
    store = TestBed.inject(WorkflowEditorStore);
    store.load(7);
  });

  it('al duplicar una etapa, la copia recibe un node_ref nuevo y la original conserva el suyo', () => {
    store.duplicateStage('avisar');

    const stages = store.draft()!.stages;
    const original = stages.find((s) => s.key === 'avisar');
    const copy = stages.find((s) => s.key !== 'avisar' && s.key !== 'fin');
    expect(nodeRefs(original)).toEqual(['ref-original']);
    expect(nodeRefs(copy).length).toBe(1);
    expect(nodeRefs(copy)[0]).not.toBe('ref-original');
    expect(nodeRefs(copy)[0]).toMatch(/^[0-9a-f-]{36}$/);
    // The rest of the action is copied as it was.
    const copied = copy!.on_enter![0] as { map: Record<string, unknown> };
    expect(copied.map['customer_id']).toBe('{{instance.customer_id}}');
    // Other actions keep their map untouched.
    expect(copy!.on_enter![1]).toEqual(avisar.on_enter![1]);
  });

  it('una definición que repite un node_ref (propuesta de Vex o panel JSON) deja el primero y renueva los demás', () => {
    const repeated = { ...avisar, key: 'avisar_2', start: undefined } as WorkflowStageDef;
    store.replaceDraft(definition([avisar, repeated, fin]));

    const stages = store.draft()!.stages;
    expect(nodeRefs(stages[0])).toEqual(['ref-original']);
    expect(nodeRefs(stages[1]).length).toBe(1);
    expect(nodeRefs(stages[1])[0]).not.toBe('ref-original');
  });

  it('sin refs repetidos, la definición entra tal cual', () => {
    const other = {
      ...avisar,
      key: 'otra',
      start: undefined,
      on_enter: [{ action: WHATSAPP_TEMPLATE_ACTION, map: { node_ref: 'ref-otra' } }],
    } as WorkflowStageDef;
    const def = definition([avisar, other, fin]);
    store.replaceDraft(def);

    expect(store.draft()).toEqual(def);
  });
});
