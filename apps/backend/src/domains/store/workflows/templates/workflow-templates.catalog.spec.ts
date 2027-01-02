import { validateWorkflowDefinition } from '@common/workflows/contract';
import {
  WORKFLOW_TEMPLATES,
  WORKFLOW_TEMPLATE_CATEGORIES,
} from './workflow-templates.catalog';

/** Same role keys the publish path reads from `roles` for any store. */
const SYSTEM_ROLES = ['owner', 'admin', 'manager', 'supervisor', 'employee'];

const EXPECTED_KEYS = [
  'compras-aprobacion-monto',
  'gastos-reembolsos',
  'anticipos',
  'vacaciones-permisos',
  'contratacion',
  'retiro-empleado',
  'alta-proveedor',
  'renovacion-contratos',
  'pqr',
  'cierre-caja',
  'conciliacion-mensual',
  'solicitud-pago',
  'atencion-inicial-whatsapp',
];

describe('workflow templates catalog', () => {
  it('has exactly the 12 Administration templates plus the WhatsApp one', () => {
    expect(WORKFLOW_TEMPLATES.map((t) => t.key)).toEqual(EXPECTED_KEYS);
  });

  it('has unique keys and the definition key matches the template key', () => {
    const keys = WORKFLOW_TEMPLATES.map((t) => t.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const t of WORKFLOW_TEMPLATES) expect(t.definition.key).toBe(t.key);
  });

  it('describes every template for the gallery', () => {
    for (const t of WORKFLOW_TEMPLATES) {
      expect(t.name.length).toBeGreaterThan(2);
      expect(t.category.length).toBeGreaterThan(2);
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.icon).toMatch(/^[a-z0-9-]+$/);
      expect(t.definition.name).toBe(t.name);
    }
  });

  it('lists the categories without duplicates', () => {
    expect(WORKFLOW_TEMPLATE_CATEGORIES).toEqual([
      'Compras',
      'Finanzas',
      'Talento humano',
      'Legal',
      'Servicio al cliente',
    ]);
  });

  it.each(EXPECTED_KEYS)('%s passes the publish validation with no errors', (key) => {
    const t = WORKFLOW_TEMPLATES.find((x) => x.key === key)!;
    const result = validateWorkflowDefinition(t.definition, {
      roleKeys: SYSTEM_ROLES,
      groupKeys: [],
      userIds: [],
      publishedTemplateKeys: [],
      flowKeys: [],
      secretNames: [],
      collections: {},
    });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('uses the parallel and wait stages where the process needs them', () => {
    const types = (key: string) =>
      WORKFLOW_TEMPLATES.find((t) => t.key === key)!.definition.stages.map((s) => s.type);
    expect(types('contratacion')).toContain('parallel');
    expect(types('retiro-empleado')).toContain('parallel');
    expect(types('renovacion-contratos')).toContain('wait');
  });

  it('pqr classifies and drafts with AI, a person reviews the draft and the case never dead-ends', () => {
    const def = WORKFLOW_TEMPLATES.find((t) => t.key === 'pqr')!.definition;
    const stage = (key: string) => def.stages.find((s) => s.key === key)!;
    expect(def.stages.map((s) => s.key)).toEqual([
      'radicacion', 'clasificar', 'clasificar_manual', 'redactar', 'revision', 'cerrada', 'cerrada_sin_respuesta',
    ]);
    expect(stage('clasificar')).toMatchObject({
      name: 'Clasificar con IA',
      type: 'ai',
      ai: { task: 'classify', outputs: ['tipo'] },
    });
    // r1: without quota or with a failed answer the required type is picked by hand.
    expect(stage('clasificar').ai?.on_error).toEqual({ then: 'route', route_to: 'clasificar_manual' });
    expect(stage('clasificar_manual')).toMatchObject({
      type: 'form',
      form: { fields: ['tipo'] },
      assignee: { kind: 'role', role_key: 'employee' },
      transitions: [{ on: 'submit', to: 'redactar' }],
    });
    expect(stage('redactar')).toMatchObject({
      name: 'Redactar respuesta con IA',
      type: 'ai',
      ai: { task: 'draft', outputs: ['respuesta'], review: true },
      assignee: { kind: 'role', role_key: 'employee' },
      due: { hours: 72 },
    });
    expect(stage('revision').transitions?.find((t) => t.on === 'return')?.to).toBe('redactar');
    const reachable = new Set(def.stages.flatMap((s) => (s.transitions ?? []).map((t) => t.to)));
    expect(reachable.has('cerrada_sin_respuesta')).toBe(true);
  });
  // QUI-1215 B (P5 A): only configurable WhatsApp nodes, no fixed goal or tone.
  it('atención inicial por WhatsApp answers unassigned chats with the AI node and hands off on limit or error', () => {
    const t = WORKFLOW_TEMPLATES.find((x) => x.key === 'atencion-inicial-whatsapp')!;
    expect(t.name).toBe('Atención inicial por WhatsApp');
    expect(t.definition.triggers).toEqual([
      expect.objectContaining({
        kind: 'event',
        event: 'whatsapp.message_received',
        whatsapp: expect.objectContaining({ only_unassigned: true }),
      }),
    ]);
    const stage = (k: string) => t.definition.stages.find((s) => s.key === k)!;
    const agent = stage('responder').agent!;
    expect(stage('responder')).toMatchObject({ type: 'ai_agent', start: true });
    expect(agent.replies_cap).toBe(10);
    expect(Object.keys(agent)).not.toEqual(expect.arrayContaining(['goal', 'tone']));
    // Nothing that writes runs by itself except passing the chat or ending the turn.
    const auto = (agent.tools ?? []).filter((x) => x.mode === 'auto').map((x) => x.capability);
    expect(auto).toEqual([
      'vendix.whatsapp.reply_template',
      'vendix.catalog.search_products',
      'vendix.customer.orders_status',
      'vendix.customer.bookings_status',
      'vendix.customer.balance',
      'vendix.whatsapp.handoff',
      'vendix.whatsapp.end_turn',
    ]);
    // QUI-1547: out of the box it creates nothing: a person gets the data and confirms.
    expect(agent.on_close).toBe('handoff');
    const to = (on: string) => stage('responder').transitions?.find((x) => x.on === on)?.to;
    expect(to('limit')).toBe('pasar');
    expect(to('error')).toBe('pasar');
    expect(to('replied')).toBe('fin');
    expect(stage('pasar').on_enter?.[0]).toMatchObject({ action: 'vendix.whatsapp.handoff' });
  });
});
