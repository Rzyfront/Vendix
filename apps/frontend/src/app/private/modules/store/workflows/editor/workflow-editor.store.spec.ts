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

    expect(store.draft()!.stages).toEqual(def.stages);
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

describe('QUI-1258 · disparadores del flujo', () => {
  let store: WorkflowEditorStore;
  let saved: WorkflowDefinitionV1 | undefined;

  function open(draft: WorkflowDefinitionV1): void {
    saved = undefined;
    const api = {
      getDefinition: () => of({ id: 7, name: 'Flujo' }),
      getDraft: () => of({ definition: draft, draft_updated_at: '2026-12-14T00:00:00Z' }),
      saveDraft: (_id: number, d: WorkflowDefinitionV1) => {
        saved = d;
        return of({ draft_updated_at: '2026-12-14T00:00:01Z' });
      },
    };
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), WorkflowEditorStore, { provide: WorkflowsApiService, useValue: api }],
    });
    store = TestBed.inject(WorkflowEditorStore);
    store.load(7);
  }

  it('un flujo viejo abre con su inicio manual como nodo y la regla apagada, sin quedar con cambios', async () => {
    open({ ...definition([avisar, fin]), triggers: [{ kind: 'event', event: 'order.created' }] } as WorkflowDefinitionV1);
    expect(store.draft()!.triggers!.map((t) => t.kind)).toEqual(['manual', 'event']);
    expect(store.draft()!.triggers!.every((t) => !!t.id)).toBeTrue();
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 0 });
    expect(store.dirty()).toBeFalse();
    await store.saveNow();
    expect(saved).toBeUndefined();
  });

  it('un flujo nuevo sin inicio manual abre tal cual: no se le devuelve', () => {
    open({
      ...definition([avisar, fin]),
      entry: { no_repeat_hours: 24 },
      triggers: [{ id: 'a', kind: 'event', event: 'order.created' }],
    } as WorkflowDefinitionV1);
    expect(store.draft()!.triggers!.length).toBe(1);
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 24 });
  });

  it('agrega varios disparadores, abre el último y los guarda con su lugar', async () => {
    open(definition([avisar, fin]));
    store.addTrigger('order.paid', { x: 10, y: 20 });
    const id = store.addTrigger('whatsapp.message_received');
    expect(store.triggerSelection()).toBe(id);
    expect(store.selectedTrigger()).toEqual({ id, kind: 'event', event: 'whatsapp.message_received' });
    await store.saveNow();
    expect(saved!.triggers!.map((t) => (t.kind === 'event' ? t.event : t.kind))).toEqual([
      'manual', 'order.paid', 'whatsapp.message_received',
    ]);
    expect(saved!.triggers![1].ui).toEqual({ x: 10, y: 20 });
  });

  it('elegir una etapa cierra el disparador; cualquiera se quita, también el inicio manual', () => {
    open(definition([avisar, fin]));
    const manual = store.draft()!.triggers![0].id!;
    store.selectTrigger(manual);
    store.selectStage('fin');
    expect(store.triggerSelection()).toBeNull();
    store.selectTrigger(manual);
    store.removeTrigger(manual);
    expect(store.draft()!.triggers).toEqual([]);
    expect(store.triggerSelection()).toBeNull();
  });

  it('la etapa donde entra sigue los renombres, vuelve al inicio si se elimina y no se guarda si es la inicial', () => {
    open(definition([avisar, { ...avisar, key: 'cobrar', name: 'Cobrar', start: undefined } as WorkflowStageDef, fin]));
    const id = store.addTrigger('order.paid');
    const to = () => store.draft()!.triggers!.find((t) => t.id === id)!.to;
    store.setTriggerStage(id, 'cobrar');
    store.renameStageKey('cobrar', 'cobro');
    expect(to()).toBe('cobro');
    store.setTriggerStage(id, 'avisar');
    expect(to()).toBeUndefined();
    store.setTriggerStage(id, 'cobro');
    store.deleteStage('cobro');
    expect(to()).toBeUndefined();
  });

  it('la regla se limita a horas enteras entre 0 y un año', () => {
    open(definition([avisar, fin]));
    store.setNoRepeatHours(12.7);
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 12 });
    store.setNoRepeatHours(-3);
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 0 });
    store.setNoRepeatHours(1e9);
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: WORKFLOW_LIMITS.maxNoRepeatHours });
  });

  it('un JSON en el formato anterior conserva la ventana del flujo', () => {
    open(definition([avisar, fin]));
    store.setNoRepeatHours(48);
    store.replaceDraft(definition([avisar, fin]));
    expect(store.draft()!.entry).toEqual({ no_repeat_hours: 48 });
    expect(store.draft()!.triggers!.map((t) => t.kind)).toEqual(['manual']);
  });

  it('avisa el paso que usa un dato que no traen todos sus disparadores, y por cuál no llega', () => {
    const notificar = {
      ...avisar,
      assignee: { kind: 'role', role: 'manager' },
      on_enter: [{ action: 'notify', to: { kind: 'role', role: 'manager' }, message: 'Total {{fields.total}}' }],
    } as unknown as WorkflowStageDef;
    open({
      ...definition([notificar, fin]),
      schema: 'vendix.workflow/v1',
      fields: [{ key: 'total', type: 'money', label: 'Total' }],
      entry: { no_repeat_hours: 24 },
      triggers: [{ id: 'a', kind: 'event', event: 'order.paid', map: { total: '{{event.grand_total}}' } }],
    } as unknown as WorkflowDefinitionV1);
    expect(store.dataWarnings()).toEqual([]);
    store.addTrigger('whatsapp.message_received');
    const [warning] = store.dataWarningsByStage().get('avisar') ?? [];
    expect(warning?.message).toContain('«Total»');
    expect(warning?.message).toContain('Mensaje de WhatsApp recibido');
    expect(store.dataWarningAt('avisar', 'total')).toBe('No llega por «Mensaje de WhatsApp recibido»');
  });

  it('un problema de un disparador abre ese disparador', () => {
    open(definition([avisar, fin]));
    const id = store.addTrigger('webhook');
    store.selectTrigger(null);
    store.goToIssue({ code: 'TRIGGER_INVALID', path: 'triggers[1].to', message: 'x' });
    expect(store.triggerSelection()).toBe(id);
  });
});
