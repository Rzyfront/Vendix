import { RequestContextService } from '../../../common/context/request-context.service';
import { AIChatService } from './ai-chat.service';

/** QUI-1380: Vex por WhatsApp solo consulta y gasta el cupo de la tienda. */
const context = {
  store_id: 5,
  organization_id: 2,
  user_id: 9,
  is_super_admin: false,
  is_owner: true,
  roles: ['owner'],
  permissions: ['store:analytics:read'],
};
const ASK = {
  question: '¿Cuánto vendí ayer?',
  title: 'Consulta por WhatsApp',
  surface: 'whatsapp',
  tools: ['get_sales_report'],
  channel_rules: 'reglas',
  idle_ms: 1000,
  max_iterations: 10,
  timeout_seconds: 90,
};

function build(cut: object | null = null, recent: object | null = { id: 11 }) {
  const rows: any[] = [];
  const runAgent = jest.fn().mockResolvedValue({ content: ' Vendiste $1 ', total_tokens: 40, cost_usd: 0.01, tools_used: [] });
  const service = Object.assign(Object.create(AIChatService.prototype), {
    prisma: {
      ai_messages: { create: jest.fn(async ({ data }: any) => rows.push(data)) },
      ai_conversations: { findFirst: jest.fn().mockResolvedValue(recent), update: jest.fn() },
    },
    aiAgent: { runAgent },
    eventEmitter: { emit: jest.fn() },
    assertVexTurnAccess: jest.fn(),
    assertTurnAiPool: jest.fn(),
    guardTurn: jest.fn().mockResolvedValue(cut),
    compactVexHistory: jest.fn(async (conversation: unknown) => ({ conversation, frame: null })),
    createConversation: jest.fn().mockResolvedValue({ id: 12 }),
    getConversation: jest.fn(async (id: number) => ({ id, store_id: 5, user_id: 9, metadata: { agent_key: 'vex' }, messages: [] })),
    resolveChatAgent: jest.fn().mockResolvedValue({ key: 'vex', app_key: 'vex_assistant' }),
    resolveAgentLoopArgs: jest.fn().mockReturnValue({
      app_key: 'vex_assistant',
      agent_key: 'vex',
      max_iterations: 40,
      plan_approval: {},
      block_sink: {},
    }),
    buildVexVariables: jest.fn().mockResolvedValue({ business_metrics: 'Ingresos: $9', store_memory: 'm' }),
  });
  return { service, runAgent, rows, ask: (over = {}, permissions = context.permissions) => RequestContextService.run({ ...context, permissions } as never, () => service.askFromChannel({ ...ASK, ...over })) };
}

describe('AIChatService.askFromChannel', () => {
  it('corre con la lista cerrada, sin aprobación de planes ni tarea durable', async () => {
    const t = build();
    expect(await t.ask()).toEqual({
      reply: 'Vendiste $1',
      out_of_scope: false,
      conversation_id: 11,
      proposal: null,
    });
    const params = t.runAgent.mock.calls[0][0];
    expect(params).toMatchObject({ goal: ASK.question, tools: ['get_sales_report'], max_iterations: 10, agent_key: 'vex' });
    for (const key of ['plan_approval', 'block_sink', 'durable', 'plan', 'stream_id']) expect(params).not.toHaveProperty(key);
    expect(params.messages.at(-1)).toEqual({ role: 'system', content: 'reglas' });
    expect(t.rows.map((row) => [row.role, row.content, row.cost_usd])).toEqual([
      ['user', ASK.question, undefined],
      ['assistant', 'Vendiste $1', 0.01],
    ]);
  });

  it('un cambio propuesto se devuelve sin aplicar', async () => {
    const t = build();
    const step = { step_id: 's1', tool: 'update_product', arguments: { product_id: 1 } };
    t.runAgent.mockResolvedValue({ content: '', total_tokens: 1, tools_used: [], pending_plan: { steps: [step, step, step] } });
    expect(await t.ask()).toMatchObject({ proposal: { tool: 'update_product', arguments: { product_id: 1 }, others: 2 } });
  });

  it('sin permiso de analíticas el modelo no recibe el resumen de ventas', async () => {
    const t = build();
    await t.ask();
    expect(t.runAgent.mock.calls[0][0].variables).toEqual({ business_metrics: 'Ingresos: $9', store_memory: 'm' });
    await t.ask({}, ['store:orders:read']);
    expect(t.runAgent.mock.calls[1][0].variables).toEqual({ business_metrics: '', store_memory: 'm' });
  });

  it('una lista vacía no abre todas las herramientas', async () => {
    const t = build();
    await expect(t.ask({ tools: [] })).rejects.toMatchObject({ errorCode: 'AI_AGENT_004' });
    expect(t.runAgent).not.toHaveBeenCalled();
  });

  it('fuera de tema no llama al modelo', async () => {
    const t = build({ action: 'redirect', verdict: 'off_topic', reply: 'Solo tu negocio.', tokens: 5, cost_usd: 0 });
    expect(await t.ask()).toEqual({
      reply: 'Solo tu negocio.',
      out_of_scope: true,
      conversation_id: 11,
      proposal: null,
    });
    expect(t.runAgent).not.toHaveBeenCalled();
  });

  it('sin acceso o sin cupo no se guarda ni se gasta nada', async () => {
    for (const gate of ['assertVexTurnAccess', 'assertTurnAiPool']) {
      const t = build();
      t.service[gate].mockRejectedValue(new Error('no'));
      await expect(t.ask()).rejects.toThrow('no');
      expect(t.rows).toEqual([]);
      expect(t.runAgent).not.toHaveBeenCalled();
    }
  });

  it('tras un rato sin preguntas empieza otra conversación, marcada como de WhatsApp', async () => {
    const t = build(null, null);
    await t.ask();
    expect(t.service.createConversation).toHaveBeenCalledWith(
      { title: 'Consulta por WhatsApp', agent_key: 'vex' },
      { surface: 'whatsapp' },
    );
  });
});
