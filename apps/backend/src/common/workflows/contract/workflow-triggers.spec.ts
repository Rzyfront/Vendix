import {
  WORKFLOW_EVENT_CATALOG,
  WORKFLOW_EVENT_MODULES,
  WORKFLOW_TRIGGER_EVENTS,
  WorkflowDefinitionV1,
  WorkflowEventSpec,
  WorkflowTriggerDef,
  allowsManualStart,
  entryClaims,
  triggerStage,
  validateWorkflowDefinition,
} from './index';

/** Cobro: la venta (o el chat) entra en «Revisar» y sigue a «Avisar». */
function flow(
  triggers: WorkflowTriggerDef[],
  over: Partial<WorkflowDefinitionV1> = {},
): WorkflowDefinitionV1 {
  return {
    schema: 'vendix.workflow/v1',
    key: 'cobro',
    name: 'Cobro',
    fields: [
      { key: 'total', type: 'money', label: 'Total' },
      { key: 'nota', type: 'text', label: 'Nota' },
    ],
    stages: [
      {
        key: 'revisar',
        name: 'Revisar',
        type: 'approval',
        start: true,
        assignee: { kind: 'role', role_key: 'manager' },
        transitions: [
          { on: 'approve', to: 'avisar' },
          { on: 'reject', to: 'fin' },
        ],
      },
      {
        key: 'avisar',
        name: 'Avisar',
        type: 'approval',
        assignee: { kind: 'role', role_key: 'manager' },
        on_enter: [
          { action: 'notify', to: { kind: 'role', role_key: 'manager' }, message: 'Total {{fields.total}}' },
        ],
        transitions: [
          { on: 'approve', to: 'fin' },
          { on: 'reject', to: 'fin' },
        ],
      },
      { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
    ],
    triggers,
    entry: { no_repeat_hours: 24 },
    ...over,
  } as WorkflowDefinitionV1;
}
const paid: WorkflowTriggerDef = {
  id: 'venta',
  kind: 'event',
  event: 'order.paid',
  map: { total: '{{event.grand_total}}' },
};
const chat: WorkflowTriggerDef = { id: 'chat', kind: 'event', event: 'whatsapp.message_received' };
const dataWarnings = (d: WorkflowDefinitionV1) =>
  validateWorkflowDefinition(d).warnings.filter((w) => w.code === 'TRIGGER_DATA_MISSING');
const errors = (d: unknown) => validateWorkflowDefinition(d).errors.map((e) => `${e.code} ${e.path}`);

describe('QUI-1258 · registro de disparadores', () => {
  it('cada entrada trae lo que el editor y el motor necesitan', () => {
    const modules = WORKFLOW_EVENT_MODULES.map((m) => m.label as string);
    for (const [key, spec] of Object.entries(WORKFLOW_EVENT_CATALOG) as [string, WorkflowEventSpec][]) {
      expect({ key, module: modules.includes(spec.module), text: !!spec.label && !!spec.description }).toEqual({
        key,
        module: true,
        text: true,
      });
      if (!spec.kind) {
        expect({ key, business: (spec.business_id ?? []).length > 0 }).toEqual({ key, business: true });
        expect({ key, once: (spec.once_per ?? []).length > 0 }).toEqual({ key, once: true });
        const tokens = spec.tokens.map((t) => t.key);
        for (const once of spec.once_per ?? []) {
          expect({ key, missing: once.keys.filter((k) => !tokens.includes(k)) }).toEqual({ key, missing: [] });
        }
      }
    }
    expect(WORKFLOW_TRIGGER_EVENTS).not.toContain('manual');
    expect(WORKFLOW_TRIGGER_EVENTS).toContain('order.paid');
  });
});

describe('QUI-1258 · varios disparadores', () => {
  it('cada uno con su evento, su posición y el paso donde entra', () => {
    const d = flow([
      { id: 'mano', kind: 'manual', ui: { x: 0, y: 10 } },
      { ...paid, ui: { x: 10, y: 20 }, to: 'avisar' },
      chat,
    ]);
    expect(errors(d)).toEqual([]);
    expect(triggerStage(d, d.triggers![1])?.key).toBe('avisar');
    expect(triggerStage(d, d.triggers![2])?.key).toBe('revisar');
  });

  it('un flujo guardado antes (sin id, posición ni reglas de entrada) sigue siendo válido', () => {
    const old = flow([{ kind: 'manual' }, { kind: 'event', event: 'order.created' }]);
    delete old.entry;
    expect(validateWorkflowDefinition(old)).toMatchObject({ valid: true, errors: [] });
    expect(allowsManualStart(old)).toBe(true);
    expect(allowsManualStart({ ...old, triggers: [{ kind: 'event', event: 'order.created' }] })).toBe(true);
    expect(entryClaims(old, 'order.created', { order_id: 9 })).toEqual([]);
  });

  it('con reglas de entrada, el inicio manual es un disparador más', () => {
    expect(allowsManualStart(flow([paid]))).toBe(false);
    expect(allowsManualStart(flow([paid, { kind: 'manual' }]))).toBe(true);
  });

  it('rechaza entradas a pasos que no existen o finales, ids repetidos y ventanas fuera de rango', () => {
    expect(errors(flow([{ ...paid, to: 'nada' }]))).toContain('TRANSITION_TARGET_UNKNOWN triggers[0].to');
    expect(errors(flow([{ ...paid, to: 'fin' }]))).toContain('TRIGGER_INVALID triggers[0].to');
    expect(errors(flow([paid, { ...chat, id: 'venta' }]))).toContain('DUPLICATE_KEY triggers[1].id');
    expect(errors(flow([{ kind: 'manual' }, { kind: 'manual' }]))).toContain('SHAPE_INVALID triggers');
    expect(errors(flow([paid], { entry: { no_repeat_hours: -1 } }))).toContain('SHAPE_INVALID entry.no_repeat_hours');
    expect(errors(flow([paid], { entry: { no_repeat_hours: 1.5 } }))).toContain('SHAPE_INVALID entry.no_repeat_hours');
    expect(errors(flow([{ ...paid, extra: 1 } as never]))).toContain('SHAPE_INVALID triggers');
  });

  it('un evento no puede entrar en un paso de «quien inicia», aunque la etapa inicial sí lo sea', () => {
    const d = flow([{ kind: 'manual' }, { ...paid, to: 'avisar' }]);
    d.stages[0].assignee = { kind: 'initiator' };
    expect(errors(d)).toEqual([]);
    d.stages[1].assignee = { kind: 'initiator' };
    expect(errors(d)).toContain('ASSIGNEE_NOT_ALLOWED triggers[1]');
  });

  it('un paso al que solo se llega desde un disparador es alcanzable', () => {
    const d = flow([paid, { ...chat, to: 'avisar' }]);
    d.stages[0].transitions = [
      { on: 'approve', to: 'fin' },
      { on: 'reject', to: 'fin' },
    ];
    expect(errors(d)).toEqual([]);
    delete d.triggers![1].to;
    expect(errors(d)).toContain('UNREACHABLE_STAGE stages[1]');
  });

  it('avisa cuando nadie puede iniciar el flujo', () => {
    expect(validateWorkflowDefinition(flow([])).warnings.map((w) => w.path)).toContain('triggers');
  });
});

describe('QUI-1258 · a quién cuenta la regla «no repetir»', () => {
  it('la venta, el cliente y su chat; un chat sin cliente también cuenta', () => {
    expect(entryClaims(flow([paid]), 'order.paid', { order_id: 9 })).toEqual([{ entity: 'order', key: '9' }]);
    expect(entryClaims(flow([chat]), 'whatsapp.message_received', { customer_id: 4, conversation_id: 8 })).toEqual([
      { entity: 'conversation', key: '8' },
      { entity: 'customer', key: '4' },
    ]);
    expect(entryClaims(flow([chat]), 'whatsapp.message_received', { customer_id: null, conversation_id: 8 })).toEqual([
      { entity: 'conversation', key: '8' },
    ]);
  });

  it('no aplica apagada, a un inicio manual ni a los turnos de «Responder con IA»', () => {
    expect(entryClaims(flow([paid], { entry: { no_repeat_hours: 0 } }), 'order.paid', { order_id: 9 })).toEqual([]);
    expect(entryClaims(flow([{ kind: 'manual' }]), 'manual', {})).toEqual([]);
    const agent = flow([chat]);
    agent.stages[0] = { ...agent.stages[0], type: 'ai_agent' };
    expect(entryClaims(agent, 'whatsapp.message_received', { customer_id: 4, conversation_id: 8 })).toEqual([]);
  });
});

describe('QUI-1258 · eventos que cuentan el mismo registro', () => {
  const opened: WorkflowTriggerDef = { id: 'abre', kind: 'event', event: 'cash_session.opened' };
  const closed: WorkflowTriggerDef = { id: 'cierra', kind: 'event', event: 'cash_session.closed' };
  const shared = (d: WorkflowDefinitionV1) =>
    validateWorkflowDefinition(d).warnings.filter((w) => w.code === 'TRIGGER_ONCE_SHARED');

  it('avisa que con «No repetir» solo entra el primero', () => {
    const d = flow([opened, paid, closed]);
    expect(shared(d)).toEqual([
      expect.objectContaining({
        path: 'triggers[2]',
        message: expect.stringMatching(/^«.+» y «.+» cuentan la misma sesión de caja: con «No repetir» en 24 horas/),
      }),
    ]);
    expect(validateWorkflowDefinition(d).valid).toBe(true);
  });

  it('calla con la regla apagada, en un flujo viejo, con registros distintos o con el mismo evento', () => {
    expect(shared(flow([opened, closed], { entry: { no_repeat_hours: 0 } }))).toEqual([]);
    const old = flow([opened, closed]);
    delete old.entry;
    expect(shared(old)).toEqual([]);
    expect(shared(flow([paid, chat]))).toEqual([]);
    const date = { kind: 'record_date' as const, field: 'vence', days_before: 30 };
    expect(shared(flow([{ ...date, id: 'a' }, { ...date, id: 'b', days_before: 5 }]))).toEqual([]);
  });
});

describe('QUI-1258 · aviso de datos por disparador', () => {
  it('marca el paso que usa el total cuando WhatsApp no lo trae', () => {
    const w = dataWarnings(flow([paid, chat]));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ stage_key: 'avisar', path: 'stages[1]' });
    expect(w[0].message).toContain('usa «Total», que no llega por «Mensaje de WhatsApp recibido»');
    expect(validateWorkflowDefinition(flow([paid, chat])).valid).toBe(true);
  });

  it('no marca nada si todos lo traen, si hay un solo disparador o si ese disparador no llega al paso', () => {
    expect(dataWarnings(flow([paid, { ...chat, map: { total: '0' } }]))).toEqual([]);
    expect(dataWarnings(flow([paid]))).toEqual([]);
    const apart = flow([{ ...paid, to: 'avisar' }, chat]);
    apart.stages[0].transitions = [
      { on: 'approve', to: 'fin' },
      { on: 'reject', to: 'fin' },
    ];
    expect(dataWarnings(apart)).toEqual([]);
  });

  it('no marca el dato que una persona llenó antes en el flujo', () => {
    const d = flow([paid, chat]);
    d.stages[0].form = { fields: ['total'] };
    expect(dataWarnings(d)).toEqual([]);
  });

  it('lo que la etapa pide en su formulario no sirve al entrar: ahí avisa; después de llenarlo, no', () => {
    const own = flow([paid, chat]);
    own.stages[1].form = { fields: ['total'] };
    expect(dataWarnings(own)).toHaveLength(1);
    own.stages[1].on_enter = [
      { action: 'set_field', field: 'total', value: 0 },
      ...own.stages[1].on_enter!,
    ];
    expect(dataWarnings(own)).toEqual([]);

    const late = flow([paid, chat]);
    late.stages[1].form = { fields: ['total'] };
    late.stages[1].on_exit = late.stages[1].on_enter;
    delete late.stages[1].on_enter;
    expect(dataWarnings(late)).toEqual([]);
  });

  it('también mira condiciones, campos calculados y el registro de la solicitud; «está vacío» no cuenta', () => {
    const when = flow([paid, chat]);
    when.stages[1].on_enter = [];
    when.stages[1].transitions = [
      { on: 'approve', to: 'fin', when: { all: [{ field: 'total', op: 'gt', value: 100 }] } },
      { on: 'approve', to: 'fin' },
      { on: 'reject', to: 'fin' },
    ];
    expect(dataWarnings(when)).toHaveLength(1);
    (when.stages[1].transitions![0].when as any).all[0] = { field: 'total', op: 'is_empty' };
    expect(dataWarnings(when)).toEqual([]);

    const computed = flow([paid, chat]);
    computed.fields.push({ key: 'con_iva', type: 'money', label: 'Con IVA', compute: 'total * 2' });
    (computed.stages[1].on_enter![0] as any).message = '{{fields.con_iva}}';
    expect(dataWarnings(computed)[0].message).toContain('«Con IVA»');

    const subject = flow([paid, chat], { subject: { type: 'order' } });
    (subject.stages[1].on_enter![0] as any).message = 'Venta {{instance.subject_id}}';
    expect(dataWarnings(subject)[0].message).toContain('el registro de la solicitud');
  });

  it('con cualquier basura no lanza', () => {
    for (const bad of [{ stages: 1 }, { stages: [null], triggers: [null, 3] }, { triggers: [{ kind: 'event' }] }]) {
      expect(() => validateWorkflowDefinition(bad)).not.toThrow();
    }
  });
});
