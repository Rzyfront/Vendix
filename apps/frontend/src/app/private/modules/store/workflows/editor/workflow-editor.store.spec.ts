import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { WORKFLOW_LIMITS, WorkflowDefinitionV1, WorkflowStageDef } from '../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowsApiService } from '../services/workflows-api.service';
import { WorkflowEditorStore } from './workflow-editor.store';
import { WHATSAPP_TEMPLATE_ACTION } from './workflow-editor.utils';

/** Every `node_key` of the WhatsApp template actions of a stage, in order. */
function nodeKeys(stage: WorkflowStageDef | undefined): string[] {
  return [...(stage?.on_enter ?? []), ...(stage?.on_complete ?? [])]
    .filter((a) => a.action === WHATSAPP_TEMPLATE_ACTION)
    .map((a) => String((a as { map: Record<string, unknown> }).map['node_key']));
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
      map: { node_key: 'n_original', customer_id: '{{instance.customer_id}}' },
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

  it('al duplicar una etapa, la copia recibe un node_key nuevo y la original conserva el suyo', () => {
    store.duplicateStage('avisar');

    const stages = store.draft()!.stages;
    const original = stages.find((s) => s.key === 'avisar');
    const copy = stages.find((s) => s.key !== 'avisar' && s.key !== 'fin');
    expect(nodeKeys(original)).toEqual(['n_original']);
    expect(nodeKeys(copy).length).toBe(1);
    expect(nodeKeys(copy)[0]).not.toBe('n_original');
    expect(nodeKeys(copy)[0]).toMatch(/^n_[0-9a-f]{16}$/);
    // The rest of the action is copied as it was.
    const copied = copy!.on_enter![0] as { map: Record<string, unknown> };
    expect(copied.map['customer_id']).toBe('{{instance.customer_id}}');
    // Other actions keep their map untouched.
    expect(copy!.on_enter![1]).toEqual(avisar.on_enter![1]);
  });

  it('una definición que repite un node_key (propuesta de Vex o panel JSON) deja el primero y renueva los demás', () => {
    const repeated = { ...avisar, key: 'avisar_2', start: undefined } as WorkflowStageDef;
    store.replaceDraft(definition([avisar, repeated, fin]));

    const stages = store.draft()!.stages;
    expect(nodeKeys(stages[0])).toEqual(['n_original']);
    expect(nodeKeys(stages[1]).length).toBe(1);
    expect(nodeKeys(stages[1])[0]).not.toBe('n_original');
  });

  it('sin node_key repetidos, la definición entra tal cual', () => {
    const other = {
      ...avisar,
      key: 'otra',
      start: undefined,
      on_enter: [{ action: WHATSAPP_TEMPLATE_ACTION, map: { node_key: 'n_otra' } }],
    } as WorkflowStageDef;
    const def = definition([avisar, other, fin]);
    store.replaceDraft(def);

    expect(store.draft()).toEqual(def);
  });
});

describe('QUI-1225 · insertar nodos de la biblioteca', () => {
  let store: WorkflowEditorStore;
  const inicio = {
    key: 'inicio',
    name: 'Inicio',
    type: 'form',
    start: true,
    assignee: { kind: 'initiator' },
    transitions: [{ on: 'submit', to: 'fin' }],
  } as unknown as WorkflowStageDef;

  beforeEach(() => {
    const api = {
      getDefinition: () => of({ id: 7, name: 'Flujo' }),
      getDraft: () => of({ definition: definition([inicio, fin]), draft_updated_at: '2026-12-07T00:00:00Z' }),
      saveDraft: () => of({ draft_updated_at: '2026-12-07T00:00:01Z' }),
    };
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), WorkflowEditorStore, { provide: WorkflowsApiService, useValue: api }],
    });
    store = TestBed.inject(WorkflowEditorStore);
    store.load(7);
  });

  it('addCapability inserta formulario y acción después de la etapa elegida en una sola edición y selecciona el formulario', () => {
    const key = store.addCapability('vendix.expense.create', 'inicio');
    const draft = store.draft()!;
    expect(key).toBe('crear_gasto');
    expect(store.selectedKey()).toBe('crear_gasto');
    expect(draft.fields.map((f) => f.key)).toContain('amount');
    const byKey = new Map(draft.stages.map((s) => [s.key, s]));
    expect(byKey.get('inicio')!.transitions).toEqual([{ on: 'submit', to: 'crear_gasto' }]);
    expect(byKey.get('crear_gasto')!.transitions).toEqual([{ on: 'submit', to: 'crear_gasto_accion' }]);
    expect(byKey.get('crear_gasto_accion')!.transitions).toEqual([{ on: 'auto', to: 'fin' }]);
  });

  it('addCapability sin etapa elegida solo agrega las etapas, sin conexión', () => {
    store.addCapability('vendix.expense.create');
    expect(store.draft()!.stages.find((s) => s.key === 'inicio')!.transitions).toEqual([{ on: 'submit', to: 'fin' }]);
  });

  it('addCapability con una capacidad desconocida no cambia el borrador', () => {
    const before = store.draft();
    expect(store.addCapability('vendix.no.existe', 'inicio')).toBe('');
    expect(store.draft()).toBe(before);
  });

  it('addStage con afterKey inserta la etapa en medio y sin afterKey se comporta como antes', () => {
    const wait = store.addStage('wait', undefined, { afterKey: 'inicio' });
    expect(store.draft()!.stages.find((s) => s.key === 'inicio')!.transitions).toEqual([{ on: 'submit', to: wait }]);
    expect(store.draft()!.stages.find((s) => s.key === wait)!.transitions).toEqual([{ on: 'elapsed', to: 'fin' }]);
    const loose = store.addStage('form');
    expect(store.draft()!.stages.find((s) => s.key === loose)!.transitions).toBeUndefined();
  });

  it('addStage acepta nombre y descripción de un nodo de la biblioteca (Switch)', () => {
    const key = store.addStage('automatic', undefined, { name: 'Switch', description: 'Una transición por condición.' });
    const stage = store.draft()!.stages.find((s) => s.key === key)!;
    expect(stage.name).toBe('Switch');
    expect(stage.type).toBe('automatic');
    expect(stage.description).toBe('Una transición por condición.');
  });

  it('el Switch crea dos salidas condicionadas incompletas y el «si no» hacia el destino anterior, y abre Transiciones', () => {
    const key = store.addStage('automatic', undefined, { afterKey: 'inicio', name: 'Switch', switchBranches: true });
    const stage = store.draft()!.stages.find((s) => s.key === key)!;
    expect(stage.transitions).toEqual([
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: 'fin' },
    ]);
    expect(store.draft()!.stages.find((s) => s.key === 'inicio')!.transitions).toEqual([{ on: 'submit', to: key }]);
    expect(store.selectedKey()).toBe(key);
    expect(store.activeTab()).toBe('transitions');
    const codes = store.issues().filter((i) => i.stage_key === key).map((i) => i.code);
    expect(codes).toContain('TRANSITION_TARGET_UNKNOWN');
    expect(codes).toContain('SHAPE_INVALID');
  });

  it('capabilityInsertError explica el límite de etapas y addCapability no inserta', () => {
    const filler = Array.from({ length: WORKFLOW_LIMITS.maxStages - 3 }, (_, i) => ({
      key: `e${i}`,
      name: `E${i}`,
      type: 'automatic',
    })) as unknown as WorkflowStageDef[];
    store.replaceDraft(definition([inicio, fin, ...filler]));
    expect(store.capabilityInsertError('vendix.expense.create')).toBe(
      `Este nodo agrega 2 etapas y un flujo admite hasta ${WORKFLOW_LIMITS.maxStages}.`,
    );
    const before = store.draft();
    expect(store.addCapability('vendix.expense.create', 'inicio')).toBe('');
    expect(store.draft()).toBe(before);
  });

  it('capabilityInsertError explica el límite de campos', () => {
    const fields = Array.from({ length: WORKFLOW_LIMITS.maxFields }, (_, i) => ({ key: `c${i}`, type: 'text', label: `C${i}` }));
    store.replaceDraft({ ...definition([inicio, fin]), fields } as unknown as WorkflowDefinitionV1);
    expect(store.capabilityInsertError('vendix.expense.create')).toMatch(
      new RegExp(`^Este nodo agrega \\d+ campos y un flujo admite hasta ${WORKFLOW_LIMITS.maxFields}\\.$`),
    );
  });

  it('capabilityInsertError es null cuando cabe', () => {
    expect(store.capabilityInsertError('vendix.expense.create')).toBeNull();
  });
});

describe('QUI-1252 · disparadores desde la biblioteca', () => {
  let store: WorkflowEditorStore;

  beforeEach(() => {
    const api = {
      getDefinition: () => of({ id: 7, name: 'Flujo' }),
      // No `triggers`: the editor and the backend read it as «Inicio manual» only.
      getDraft: () => of({ definition: definition([avisar, fin]), draft_updated_at: '2026-12-14T00:00:00Z' }),
      saveDraft: () => of({ draft_updated_at: '2026-12-14T00:00:01Z' }),
    };
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), WorkflowEditorStore, { provide: WorkflowsApiService, useValue: api }],
    });
    store = TestBed.inject(WorkflowEditorStore);
    store.load(7);
  });

  it('agrega «Venta creada» a triggers[] con la misma forma del panel y la deja seleccionada', () => {
    const result = store.addTrigger('event:order.created');
    expect(result.status).toBe('added');
    expect(store.draft()!.triggers).toEqual([{ kind: 'manual' }, { kind: 'event', event: 'order.created' }]);
    expect(store.triggerSelection()).toBe('event:order.created');
    expect(store.selectedTriggerNode()?.entry.label).toBe('Venta creada');
    expect(store.dirty()).toBeTrue();
  });

  it('un disparador que ya está en el flujo se selecciona sin duplicarlo', () => {
    store.addTrigger('event:whatsapp.message_received');
    store.selectTrigger(null);
    const again = store.addTrigger('event:whatsapp.message_received');
    expect(again.status).toBe('exists');
    expect(store.draft()!.triggers!.filter((t) => t.kind === 'event').length).toBe(1);
    expect(store.triggerSelection()).toBe('event:whatsapp.message_received');
  });

  it('elegir una etapa cierra el disparador y quitarlo lo saca de triggers[]; el inicio manual se queda', () => {
    store.addTrigger('webhook');
    store.selectStage('fin');
    expect(store.triggerSelection()).toBeNull();
    store.selectTrigger('webhook');
    store.removeTrigger('webhook');
    expect(store.draft()!.triggers).toEqual([{ kind: 'manual' }]);
    expect(store.triggerSelection()).toBeNull();
    store.removeTrigger('manual');
    expect(store.draft()!.triggers).toEqual([{ kind: 'manual' }]);
  });

  it('«Fecha de un registro» abre su configuración sin escribir un disparador incompleto', () => {
    const result = store.addTrigger('record_date');
    expect(result.status).toBe('configure');
    expect(store.triggerSelection()).toBe('record_date:new');
    expect(store.draft()!.triggers).toBeUndefined();
  });

  it('al llegar al máximo de horarios no agrega otro y lo explica', () => {
    for (let i = 0; i < WORKFLOW_LIMITS.maxSchedules; i++) expect(store.addTrigger('schedule').status).toBe('added');
    const blocked = store.addTrigger('schedule');
    expect(blocked).toEqual({ status: 'blocked', reason: `Un flujo admite hasta ${WORKFLOW_LIMITS.maxSchedules} horarios programados.` });
    expect(store.draft()!.triggers!.filter((t) => t.kind === 'schedule').length).toBe(WORKFLOW_LIMITS.maxSchedules);
  });
});
