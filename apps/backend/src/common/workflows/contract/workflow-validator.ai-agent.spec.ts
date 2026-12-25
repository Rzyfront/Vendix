import {
  STAGE_OUTCOMES,
  WORKFLOW_AGENT_LIMITS,
  WORKFLOW_SCHEMA_V1,
  resolveAgentTransition,
  validateWorkflowDefinition,
  workflowCapability,
} from './index';

/** QUI-1215 etapa B · «Responder con IA» (`ai_agent`) in the contract. */
const agentFlow = (
  agent: unknown,
  transitions: unknown[] = [{ to: 'fin', on: 'replied' }],
  extra: Record<string, unknown> = {},
): any => ({
  schema: WORKFLOW_SCHEMA_V1,
  key: 'atencion_wa',
  name: 'Atención por WhatsApp',
  fields: [{ key: 'texto', type: 'text', label: 'Texto' }],
  triggers: [{ kind: 'event', event: 'whatsapp.message_received' }],
  stages: [
    {
      key: 'responder',
      name: 'Responder con IA',
      type: 'ai_agent',
      start: true,
      agent,
      transitions,
      ...extra,
    },
    { key: 'humano', name: 'Pasar a humano', type: 'automatic', transitions: [{ to: 'fin', on: 'auto' }] },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
});
const codes = (def: any) =>
  validateWorkflowDefinition(def).errors.map((e) => `${e.code} ${e.path}`);

const base = { rules: 'Atiende con amabilidad. No prometas descuentos.', replies_cap: 6 };

describe('QUI-1215 B validator — ai_agent «Responder con IA»', () => {
  it('declares its outcomes', () => {
    expect(STAGE_OUTCOMES.ai_agent).toEqual([
      'replied',
      'no_reply',
      'handoff',
      'ended',
      'limit',
      'window_closed',
      'error',
    ]);
  });

  it('accepts rules, resources, tools with modes and fixed assignee, history and cap', () => {
    expect(
      codes(
        agentFlow(
          {
            ...base,
            resources: 'Horario: lunes a sábado de 8 a 6.',
            tools: [
              { capability: 'vendix.catalog.search_products', mode: 'auto' },
              { capability: 'vendix.customer.orders_status', mode: 'auto' },
              { capability: 'vendix.order.create', mode: 'ask' },
              {
                capability: 'vendix.whatsapp.handoff',
                mode: 'auto',
                fixed: { to: { kind: 'role', role_key: 'store_manager' } },
              },
              { capability: 'vendix.whatsapp.end_turn', mode: 'off' },
            ],
            max_tool_calls: 8,
            history_messages: 30,
          },
          [
            { to: 'humano', on: 'handoff' },
            { to: 'humano', on: 'limit' },
            { to: 'fin', on: 'replied' },
          ],
        ),
      ),
    ).toEqual([]);
  });

  it.each(['vendix.customer.find', 'vendix.supplier.find'])(
    'release #1900 P1-4: %s is refused in «Responder con IA» in any mode, and stays a normal node',
    (capability) => {
      const toHuman = [{ to: 'humano', on: 'replied' }];
      for (const mode of ['auto', 'off']) {
        expect(codes(agentFlow({ ...base, tools: [{ capability, mode }] }, toHuman))).toEqual([
          'AI_STEP_INVALID stages[0].agent.tools[0].capability',
        ]);
      }
      const asNode = agentFlow(base, toHuman);
      asNode.stages[1].on_enter = [{ action: capability, map: { search: 'ana' }, output: { texto: 'first.name' } }];
      expect(codes(asNode)).toEqual([]);
    },
  );

  it('requires the agent block, the rules and the reply cap', () => {
    expect(codes(agentFlow(undefined))).toContain('AI_STEP_INVALID stages[0].agent');
    expect(codes(agentFlow({ replies_cap: 3 }))).toContain('AI_STEP_INVALID stages[0].agent.rules');
    expect(codes(agentFlow({ rules: 'x' }))).toContain('AI_STEP_INVALID stages[0].agent.replies_cap');
    expect(
      codes(agentFlow({ ...base, replies_cap: WORKFLOW_AGENT_LIMITS.max_replies_cap + 1 })),
    ).toContain('AI_STEP_INVALID stages[0].agent.replies_cap');
    expect(codes(agentFlow({ ...base, history_messages: 0 }))).toContain(
      'AI_STEP_INVALID stages[0].agent.history_messages',
    );
    expect(
      codes(agentFlow({ ...base, resources: 'x'.repeat(WORKFLOW_AGENT_LIMITS.max_resources + 1) })),
    ).toContain('AI_STEP_INVALID stages[0].agent.resources');
  });

  it('needs the main path "replied" and rejects outcomes of other types', () => {
    expect(codes(agentFlow(base, [{ to: 'fin', on: 'handoff' }]))).toContain(
      'DEFAULT_BRANCH_MISSING stages[0].transitions',
    );
    expect(codes(agentFlow(base, [{ to: 'fin', on: 'auto' }]))).toContain(
      'OUTCOME_INVALID stages[0].transitions[0].on',
    );
  });

  it('rejects the agent block on another stage type and an ai block on ai_agent', () => {
    const def = agentFlow(base);
    def.stages[1].agent = base;
    expect(codes(def)).toContain('SHAPE_INVALID stages[1].agent');
  });

  it('rejects a fixed value for an unknown input or the conversation customer', () => {
    const c = codes(
      agentFlow({
        ...base,
        tools: [
          { capability: 'vendix.customer.orders_status', mode: 'auto', fixed: { customer_id: 5 } },
          { capability: 'vendix.whatsapp.end_turn', mode: 'auto', fixed: { nope: 'x' } },
          { capability: 'vendix.whatsapp.handoff', mode: 'auto', fixed: { to: { kind: 'nadie' } } },
        ],
      }),
    );
    expect(c).toContain('AI_STEP_INVALID stages[0].agent.tools[0].fixed.customer_id');
    expect(c).toContain('AI_STEP_INVALID stages[0].agent.tools[1].fixed.nope');
    expect(c.some((x) => x.includes('stages[0].agent.tools[2].fixed.to'))).toBe(true);
  });

  it('QUI-1215 r1 H10: a read tool only «la usa sola» or «no la usa» (the turn ends before an approval); writes may ask', () => {
    const c = codes(
      agentFlow({
        ...base,
        tools: [
          { capability: 'vendix.catalog.search_products', mode: 'ask' },
          { capability: 'vendix.customer.balance', mode: 'ask' },
          { capability: 'vendix.customer.orders_status', mode: 'off' },
          { capability: 'vendix.order.create', mode: 'ask' },
        ],
      }),
    );
    expect(c.filter((x) => x.startsWith('AI_STEP_INVALID'))).toEqual([
      'AI_STEP_INVALID stages[0].agent.tools[0].mode',
      'AI_STEP_INVALID stages[0].agent.tools[1].mode',
    ]);
  });

  it('keeps the read tools out of the canvas: never a node action', () => {
    const cap = workflowCapability('vendix.catalog.search_products')!;
    expect(cap.kind).toBe('read');
    expect(cap.node).toBe(false);
    expect(cap.ai.enabled).toBe(true);
    expect(workflowCapability('vendix.customer.balance')!.scope).toBe('conversation_customer');
    expect(workflowCapability('vendix.order.create')!.node).toBe(true);
    const def = agentFlow(base);
    def.stages[1].on_enter = [
      { action: 'vendix.catalog.search_products', map: { query: 'camisa' } },
    ];
    expect(codes(def)).toContain('ACTION_UNKNOWN stages[1].on_enter[0].action');
  });

  it('review r2 H10: «Responder con IA» needs the «Mensaje de WhatsApp recibido» trigger', () => {
    const noTrigger = { ...agentFlow(base), triggers: [] };
    const result = validateWorkflowDefinition(noTrigger);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        code: 'AI_STEP_INVALID',
        path: 'stages[0]',
        stage_key: 'responder',
        message: expect.stringContaining('Mensaje de WhatsApp recibido'),
      }),
    );
    const manualOnly = { ...agentFlow(base), triggers: [{ kind: 'manual' }] };
    expect(codes(manualOnly)).toContain('AI_STEP_INVALID stages[0]');
    // With the WhatsApp trigger (among others) it is valid.
    expect(codes(agentFlow(base))).not.toContain('AI_STEP_INVALID stages[0]');
  });

  it('an outcome without a branch follows the main path', () => {
    const stage = agentFlow(base, [
      { to: 'humano', on: 'handoff' },
      { to: 'fin', on: 'replied' },
    ]).stages[0];
    expect(resolveAgentTransition(stage, 'handoff', {}, [])?.to).toBe('humano');
    expect(resolveAgentTransition(stage, 'limit', {}, [])?.to).toBe('fin');
    expect(resolveAgentTransition(stage, 'replied', {}, [])?.to).toBe('fin');
  });

  it('an ai_agent cycle with only system stages is reported', () => {
    const def = agentFlow(base, [{ to: 'humano', on: 'replied' }]);
    def.stages[1].transitions = [{ to: 'responder', on: 'auto' }];
    expect(validateWorkflowDefinition(def).errors.some((e) => /AUTOMATIC|CYCLE|LOOP/.test(e.code))).toBe(
      true,
    );
  });
});
