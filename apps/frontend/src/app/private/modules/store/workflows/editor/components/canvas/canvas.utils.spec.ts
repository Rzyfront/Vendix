import {
  WorkflowAiDef,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  WorkflowTriggerDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import {
  CANVAS_MAX,
  CANVAS_NODE_H,
  CANVAS_NODE_W,
  SLOT_COLUMNS,
  STAGE_PALETTE,
  STAGE_TONE,
  TRIGGER_NODE_H,
  TRIGGER_NODE_W,
  clampPoint,
  computeCanvas,
  connectStages,
  setTransitionWhen,
  dropPosition,
  edgeId,
  insertStagesAfter,
  insertedAfter,
  missingPositions,
  nextFreePosition,
  nodeAt,
  outcomesOf,
  positionsForNew,
  triggerNodeKey,
  withTriggerPositions,
  withSwitchBranches,
} from './canvas.utils';

function def(stages: WorkflowStageDef[]): WorkflowDefinitionV1 {
  return {
    schema: 'vendix.workflow/v1',
    key: 'compras',
    name: 'Compras',
    fields: [{ key: 'monto', type: 'money', label: 'Monto' }],
    stages,
  } as WorkflowDefinitionV1;
}

const stages: WorkflowStageDef[] = [
  {
    key: 'pedir',
    name: 'Pedir',
    type: 'form',
    start: true,
    ui: { x: 40, y: 60 },
    transitions: [{ on: 'submit', to: 'jefe' }],
  },
  {
    key: 'jefe',
    name: 'Jefe',
    type: 'approval',
    transitions: [
      { on: 'approve', to: 'gerencia', when: { all: [{ field: 'monto', op: 'gt', value: 2000000 }] } },
      { on: 'approve', to: 'fin' },
      { on: 'reject', to: 'fin' },
    ],
  },
  { key: 'gerencia', name: 'Gerencia', type: 'approval', transitions: [] },
  { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
];

describe('canvas.utils', () => {
  it('uses the saved ui position and the automatic layout for stages without it', () => {
    const model = computeCanvas(def(stages));
    const pedir = model.nodes.find((n) => n.key === 'pedir');
    const jefe = model.nodes.find((n) => n.key === 'jefe');
    expect(pedir).toEqual(jasmine.objectContaining({ x: 40, y: 60, placed: true, start: true }));
    expect(jefe?.placed).toBeFalse();
    expect(jefe?.x).toBeGreaterThan(0);
  });

  it('draws one edge per transition labelled with the outcome and the condition', () => {
    const model = computeCanvas(def(stages));
    expect(model.edges.length).toBe(4);
    const conditional = model.edges.find((e) => e.id === edgeId('jefe', 0));
    expect(conditional?.label).toBe('Aprobar · Monto es mayor que 2.000.000');
    expect(conditional?.conditional).toBeTrue();
    expect(model.edges.find((e) => e.id === edgeId('jefe', 2))?.label).toBe('Rechazar');
  });

  it('skips edges whose target no longer exists', () => {
    const broken = stages.map((s) => (s.key === 'pedir' ? { ...s, transitions: [{ on: 'submit', to: 'nada' }] } : s));
    expect(computeCanvas(def(broken)).edges.some((e) => e.from === 'pedir')).toBeFalse();
  });

  it('a drag override moves only that node and grows the surface', () => {
    const model = computeCanvas(def(stages), { key: 'pedir', x: 3000, y: 10 });
    expect(model.nodes.find((n) => n.key === 'pedir')?.x).toBe(3000);
    expect(model.width).toBeGreaterThan(3000 + CANVAS_NODE_W);
  });

  it('missingPositions lists only the nodes on automatic layout', () => {
    const missing = missingPositions(computeCanvas(def(stages)));
    expect(Object.keys(missing).sort()).toEqual(['fin', 'gerencia', 'jefe']);
  });

  it('clamps coordinates to the contract range', () => {
    expect(clampPoint({ x: -5, y: 30000.4 })).toEqual({ x: 0, y: CANVAS_MAX });
    expect(clampPoint({ x: Number.NaN, y: 12.6 })).toEqual({ x: 0, y: 13 });
    expect(dropPosition({ x: 10, y: 10 })).toEqual({ x: 0, y: 0 });
  });

  it('nextFreePosition skips occupied slots', () => {
    const first = nextFreePosition([]);
    const second = nextFreePosition([first]);
    expect(second).not.toEqual(first);
    expect(Math.abs(second.x - first.x) >= CANVAS_NODE_W || Math.abs(second.y - first.y) >= CANVAS_NODE_H).toBeTrue();
  });

  it('nextFreePosition wraps new steps after SLOT_COLUMNS so they stay in view', () => {
    const placed: { x: number; y: number }[] = [];
    for (let i = 0; i < SLOT_COLUMNS + 1; i++) placed.push(nextFreePosition(placed));
    const maxX = Math.max(...placed.map((p) => p.x));
    expect(placed[SLOT_COLUMNS].x).toBe(placed[0].x);
    expect(placed[SLOT_COLUMNS].y).toBeGreaterThan(placed[0].y);
    expect(maxX + CANVAS_NODE_W).toBeLessThan(800);
  });

  it('nodeAt finds the node under the pointer, topmost first', () => {
    const nodes = computeCanvas(def(stages)).nodes;
    const pedir = nodes[0];
    expect(nodeAt(nodes, { x: pedir.x + 5, y: pedir.y + 5 })?.key).toBe('pedir');
    expect(nodeAt(nodes, { x: -50, y: -50 })).toBeNull();
  });

  it('outcomesOf follows the contract (end has none)', () => {
    expect(outcomesOf({ key: 'a', name: 'A', type: 'approval' })).toEqual(['approve', 'reject']);
    expect(outcomesOf({ key: 'f', name: 'F', type: 'end' })).toEqual([]);
  });

  it('outcomesOf de un paso de IA depende de su revisión humana', () => {
    const ai: WorkflowAiDef = { task: 'classify', instructions: 'x', inputs: ['a'], outputs: ['b'] };
    expect(outcomesOf({ key: 'i', name: 'I', type: 'ai', ai })).toEqual(['auto']);
    expect(outcomesOf({ key: 'i', name: 'I', type: 'ai', ai: { ...ai, review: true } })).toEqual(['approve', 'reject']);
  });

  it('QUI-1094: la paleta ofrece los nodos de IA LLM y Decisión IA como pasos de IA con su tarea', () => {
    const ai = STAGE_PALETTE.filter((e) => e.type === 'ai');
    expect(ai.map((e) => [e.id, e.label, e.aiTask])).toEqual([
      ['ai:draft', 'LLM', 'draft'],
      ['ai:classify', 'Decisión IA', 'classify'],
      ['ai:transcribe', 'Transcripción', 'transcribe'],
      ['ai:speak', 'Voz', 'speak'],
    ]);
    expect(ai.every((e) => e.hint.length > 0)).toBeTrue();
    expect(STAGE_TONE.ai.chip.length).toBeGreaterThan(0);
    // Every other type keeps exactly one entry, with a unique id.
    expect(new Set(STAGE_PALETTE.map((e) => e.id)).size).toBe(STAGE_PALETTE.length);
    expect(STAGE_PALETTE.find((e) => e.type === 'form')?.id).toBe('form');
  });

  describe('connectStages', () => {
    it('adds a transition for an outcome that has none yet', () => {
      const result = connectStages(stages[2], 'approve', 'fin');
      expect(result).toEqual({ transitions: [{ on: 'approve', to: 'fin' }], index: 0 });
    });

    it('appends after the conditional branches of the outcome', () => {
      const only: WorkflowStageDef = {
        ...stages[1],
        transitions: [{ on: 'approve', to: 'gerencia', when: { all: [{ field: 'monto', op: 'gt', value: 1 }] } }],
      };
      expect(connectStages(only, 'approve', 'fin')?.index).toBe(1);
    });

    it('rejects an identical unconditional connection', () => {
      expect(connectStages(stages[0], 'submit', 'jefe')).toBeNull();
    });

    it('keeps the default last: a new branch goes before the default of its outcome', () => {
      const result = connectStages(stages[1], 'approve', 'pedir');
      expect(result?.index).toBe(1);
      expect(result?.transitions.map((t) => `${t.on}>${t.to}`)).toEqual([
        'approve>gerencia',
        'approve>pedir',
        'approve>fin',
        'reject>fin',
      ]);
    });

    it('refuses past the per-stage limit', () => {
      const many: WorkflowStageDef = {
        ...stages[0],
        transitions: Array.from({ length: 20 }, (_, i) => ({ on: 'submit', to: `x${i}` })),
      };
      expect(connectStages(many, 'submit', 'fin')).toBeNull();
    });
  });

  it('setTransitionWhen moves a branch that gets a condition ahead of the default of its outcome', () => {
    const when = { all: [{ field: 'monto', op: 'gt' as const, value: 2000000 }] };
    const transitions = [
      { on: 'approve', to: 'done' },
      { on: 'reject', to: 'fin' },
      { on: 'approve', to: 'gerencia' },
    ];
    const out = setTransitionWhen(transitions, 2, when);
    expect(out.transitions).toEqual([
      { on: 'approve', to: 'gerencia', when },
      { on: 'reject', to: 'fin' },
      { on: 'approve', to: 'done' },
    ]);
    expect(out.index).toBe(0);
  });

  it('setTransitionWhen clearing a condition sends that branch after the conditional ones', () => {
    const when = { all: [{ field: 'monto', op: 'gt' as const, value: 1 }] };
    const out = setTransitionWhen(
      [{ on: 'approve', to: 'a', when }, { on: 'approve', to: 'b', when }],
      0,
      undefined,
    );
    expect(out.transitions.map((t) => t.to)).toEqual(['b', 'a']);
    expect(out.index).toBe(1);
    expect(out.transitions[1].when).toBeUndefined();
  });
});

describe('insertStagesAfter (QUI-1225 · insertar después del nodo seleccionado)', () => {
  const a: WorkflowStageDef = {
    key: 'a',
    name: 'A',
    type: 'form',
    start: true,
    assignee: { kind: 'initiator' },
    transitions: [{ on: 'submit', to: 'z' }],
  };
  const z: WorkflowStageDef = { key: 'z', name: 'Z', type: 'end', outcome: 'completed' };
  const form: WorkflowStageDef = {
    key: 'n1',
    name: 'N1',
    type: 'form',
    assignee: { kind: 'initiator' },
    transitions: [{ on: 'submit', to: 'n2' }],
  };
  const auto: WorkflowStageDef = { key: 'n2', name: 'N2', type: 'automatic' };

  it('splices the new chain when the selected stage has exactly one transition', () => {
    const out = insertStagesAfter([a, z], 'a', [form, auto]);
    expect(out.map((s) => s.key)).toEqual(['a', 'z', 'n1', 'n2']);
    expect(out[0].transitions).toEqual([{ on: 'submit', to: 'n1' }]);
    expect(out[3].transitions).toEqual([{ on: 'auto', to: 'z' }]);
    expect(out[2].transitions).toEqual([{ on: 'submit', to: 'n2' }]);
  });

  it('keeps the condition and label of the spliced transition on the selected side', () => {
    const when = { all: [{ field: 'x', op: 'is_true' as const }] };
    const sel: WorkflowStageDef = { ...a, transitions: [{ on: 'submit', to: 'z', when, label: 'ok' }] };
    const out = insertStagesAfter([sel, z], 'a', [auto]);
    expect(out[0].transitions).toEqual([{ on: 'submit', to: 'n2', when, label: 'ok' }]);
    expect(out[2].transitions).toEqual([{ on: 'auto', to: 'z' }]);
  });

  it('adds a transition selected -> first when the selected stage has none', () => {
    const sel: WorkflowStageDef = { ...a, transitions: [] };
    const out = insertStagesAfter([sel], 'a', [form, auto]);
    expect(out[0].transitions).toEqual([{ on: 'submit', to: 'n1' }]);
    expect(out[1].transitions).toEqual([{ on: 'submit', to: 'n2' }]);
    expect(out[2].transitions).toBeUndefined();
  });

  it('splices the single default of the first outcome when the selected stage has several exits (no shadowed route)', () => {
    const sel: WorkflowStageDef = {
      ...a,
      type: 'approval',
      transitions: [
        { on: 'approve', to: 'z' },
        { on: 'reject', to: 'z' },
      ],
    };
    const out = insertStagesAfter([sel, z], 'a', [auto]);
    expect(out[0].transitions?.map((t) => `${t.on}>${t.to}`)).toEqual(['approve>n2', 'reject>z']);
    expect(out[2].transitions).toEqual([{ on: 'auto', to: 'z' }]);
    expect(insertedAfter(out, 'a', 'n2')).toBeTrue();
  });

  it('keeps the conditional exits of the outcome and splices only its default', () => {
    const when = { all: [{ field: 'monto', op: 'gt' as const, value: 5 }] };
    const sel: WorkflowStageDef = {
      ...a,
      type: 'approval',
      transitions: [
        { on: 'approve', to: 'g', when },
        { on: 'approve', to: 'z' },
        { on: 'reject', to: 'z' },
      ],
    };
    const out = insertStagesAfter([sel, z], 'a', [form, auto]);
    expect(out[0].transitions).toEqual([
      { on: 'approve', to: 'g', when },
      { on: 'approve', to: 'n1' },
      { on: 'reject', to: 'z' },
    ]);
    expect(out[3].transitions).toEqual([{ on: 'auto', to: 'z' }]);
  });

  it('adds the default of the first outcome when that outcome has only other exits', () => {
    const sel: WorkflowStageDef = {
      ...a,
      type: 'approval',
      transitions: [
        { on: 'reject', to: 'z' },
        { on: 'reject', to: 'a', when: { all: [{ field: 'x', op: 'is_true' as const }] } },
      ],
    };
    const out = insertStagesAfter([sel, z], 'a', [auto]);
    expect(out[0].transitions?.map((t) => `${t.on}>${t.to}`)).toEqual(['reject>z', 'reject>a', 'approve>n2']);
  });

  it('leaves the new stages unconnected (and insertedAfter says so) when the outcome has no single default', () => {
    const sel: WorkflowStageDef = {
      ...a,
      type: 'approval',
      transitions: [
        { on: 'approve', to: 'z' },
        { on: 'approve', to: 'a' },
      ],
    };
    const out = insertStagesAfter([sel, z], 'a', [auto]);
    expect(out[0]).toBe(sel);
    expect(out[2].transitions).toBeUndefined();
    expect(insertedAfter(out, 'a', 'n2')).toBeFalse();
  });

  it('only appends without a selection, an unknown key or an end stage', () => {
    expect(insertStagesAfter([a, z], null, [auto]).map((s) => s.key)).toEqual(['a', 'z', 'n2']);
    expect(insertStagesAfter([a, z], 'ghost', [auto])[0]).toBe(a);
    const out = insertStagesAfter([a, z], 'z', [auto]);
    expect(out[1]).toBe(z);
    expect(out[1].transitions).toBeUndefined();
  });

  it('does not mutate its input', () => {
    const input = [a, z];
    insertStagesAfter(input, 'a', [form, auto]);
    expect(a.transitions).toEqual([{ on: 'submit', to: 'z' }]);
    expect(input.length).toBe(2);
  });
});

describe('withSwitchBranches (QUI-1225 · Switch de la biblioteca)', () => {
  const sw: WorkflowStageDef = { key: 'sw', name: 'Switch', type: 'automatic' };

  it('adds two incomplete conditional exits and an empty «si no» last', () => {
    expect(withSwitchBranches(sw).transitions).toEqual([
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: '' },
    ]);
  });

  it('keeps a spliced default as the «si no»', () => {
    const spliced = { ...sw, transitions: [{ on: 'auto', to: 'z' }] };
    expect(withSwitchBranches(spliced).transitions).toEqual([
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: '', when: { all: [] } },
      { on: 'auto', to: 'z' },
    ]);
  });

  it('leaves a stage without outcomes untouched', () => {
    const end: WorkflowStageDef = { key: 'f', name: 'F', type: 'end', outcome: 'completed' };
    expect(withSwitchBranches(end)).toBe(end);
  });
});

describe('positionsForNew', () => {
  it('uses the next free slots without a drop point', () => {
    const out = positionsForNew([], 2);
    expect(out.length).toBe(2);
    expect(out[1]).not.toEqual(out[0]);
  });

  it('puts the first node at the drop point and the rest to its right', () => {
    const out = positionsForNew([], 2, { x: 100, y: 80 });
    expect(out[0]).toEqual({ x: 100, y: 80 });
    expect(out[1].x).toBeGreaterThan(100 + CANVAS_NODE_W);
    expect(out[1].y).toBe(80);
  });
});

describe('QUI-1258 · disparadores en el lienzo', () => {
  const flow = (triggers: WorkflowTriggerDef[], list = stages): WorkflowDefinitionV1 => ({ ...def(list), triggers });
  const manual: WorkflowTriggerDef = { id: 'a', kind: 'manual' };
  const sale: WorkflowTriggerDef = { id: 'b', kind: 'event', event: 'order.paid' };

  it('un flujo viejo conserva el dibujo de sus pasos: todo se corre a la derecha y los disparadores quedan antes del inicio', () => {
    const before = computeCanvas(def(stages));
    const after = computeCanvas(flow([manual, sale]));
    const shifts = after.nodes.map((n, i) => [n.x - before.nodes[i].x, n.y - before.nodes[i].y]);
    expect(new Set(shifts.map(String)).size).toBe(1);
    const start = after.nodes.find((n) => n.start)!;
    for (const t of after.triggers) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x + TRIGGER_NODE_W).toBeLessThan(start.x);
      expect(t.path!.endsWith(`${start.x} ${start.y + CANVAS_NODE_H / 2}`)).toBeTrue();
      expect(t.entryName).toBe('Pedir');
    }
    expect(Math.abs(after.triggers[0].y - after.triggers[1].y)).toBeGreaterThanOrEqual(TRIGGER_NODE_H);
  });

  it('al guardar las posiciones el dibujo queda igual y ya nada se corre', () => {
    const shown = computeCanvas(flow([manual, sale]));
    const positions = missingPositions(shown);
    const saved = computeCanvas({
      ...flow(withTriggerPositions([manual, sale], positions)!),
      stages: stages.map((s) => ({ ...s, ui: positions[s.key] })),
    });
    expect(saved.nodes.map((n) => [n.x, n.y])).toEqual(shown.nodes.map((n) => [n.x, n.y]));
    expect(saved.triggers.map((t) => [t.x, t.y])).toEqual(shown.triggers.map((t) => [t.x, t.y]));
    expect(missingPositions(saved)).toEqual({});
  });

  it('respeta la posición y la etapa de cada disparador; un formulario público no se conecta', () => {
    const { triggers } = computeCanvas(
      flow([{ ...sale, ui: { x: 10, y: 400 }, to: 'gerencia' }, { id: 'c', kind: 'public_form', ui: { x: 10, y: 480 } }]),
    );
    expect(triggers[0]).toEqual(
      jasmine.objectContaining({ x: 10, y: 400, entryKey: 'gerencia', label: 'Venta pagada', detail: 'Ventas', connectable: true }),
    );
    expect(triggers[1].connectable).toBeFalse();
  });

  it('una etapa a la que solo llega un disparador no se ve inalcanzable', () => {
    const list = [...stages, { key: 'suelta', name: 'Suelta', type: 'form', transitions: [] } as unknown as WorkflowStageDef];
    const unreachable = (d: WorkflowDefinitionV1) => computeCanvas(d).nodes.filter((n) => n.unreachable).map((n) => n.key);
    expect(unreachable(flow([manual], list))).toEqual(['suelta']);
    expect(unreachable(flow([manual, { ...sale, to: 'suelta' }], list))).toEqual([]);
  });

  it('mover un disparador no mueve lo demás', () => {
    const rest = computeCanvas(flow([manual, sale]));
    const drag = computeCanvas(flow([manual, sale]), { key: triggerNodeKey('b'), x: 700, y: 300 });
    expect(drag.triggers[1]).toEqual(jasmine.objectContaining({ x: 700, y: 300 }));
    expect(drag.nodes).toEqual(rest.nodes);
    expect(drag.triggers[0]).toEqual(rest.triggers[0]);
  });

  it('sin etapa inicial muestra el nodo sin flecha y agranda el tablero si hace falta', () => {
    const { triggers, height } = computeCanvas(flow([{ ...manual, ui: { x: 0, y: 900 } }], []));
    expect(triggers[0].path).toBeNull();
    expect(height).toBeGreaterThan(900 + TRIGGER_NODE_H);
  });
});
