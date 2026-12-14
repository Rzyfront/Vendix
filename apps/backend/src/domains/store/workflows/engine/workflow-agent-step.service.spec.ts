import { WorkflowAgentDef, WorkflowStageDef } from '@common/workflows/contract';
import { offeredCapabilityTools } from './capabilities/capability-tools';
import {
  AgentChatBusyError,
  WorkflowAgentStepService,
} from './workflow-agent-step.service';
import {
  NO_CUSTOMER_ERROR,
  agentInstructions,
  awaitsReply,
  historyMessages,
} from './workflow-agent-step.logic';

/**
 * QUI-1215 B · «Responder con IA»: what reaches the customer and how the
 * turn resolves. The model, the chat and the inbox are fakes; `settle`
 * (history + branch) is captured.
 */

const RULES = 'Responde corto. No prometas descuentos.';

function makeStage(agent: Partial<WorkflowAgentDef> = {}): WorkflowStageDef {
  return {
    key: 'responder',
    name: 'Responder con IA',
    type: 'ai_agent',
    agent: { rules: RULES, replies_cap: 3, ...agent },
    transitions: [{ to: 'fin', on: 'replied' }],
  };
}

const instance = {
  id: 77,
  store_id: 5,
  definition_id: 9,
  version_id: 1,
  stage_entry_seq: 1,
  current_stage_key: 'responder',
  status: 'active',
} as any;

const inbound = (body: string) => ({ direction: 'inbound', channel: 'whatsapp', body });
const outbound = (body: string) => ({ direction: 'outbound', channel: 'whatsapp', body });

function setup(opts: {
  stage?: WorkflowStageDef;
  chat?: Record<string, unknown> | null;
  messages?: unknown[];
  states?: Array<Record<string, unknown>>;
  windowOpen?: boolean[];
  aiResults?: unknown[];
  claim?: { claimed: boolean };
  sentId?: number | null;
  redisSet?: string | null;
  publisherPermissions?: string[];
  toolOutcome?: unknown;
}) {
  const stage = opts.stage ?? makeStage();
  const chat =
    opts.chat === undefined
      ? {
          id: 31,
          channel: 'whatsapp',
          customer_id: 400,
          last_inbound_at: new Date(),
          customer: { first_name: 'Ana', last_name: 'Ríos' },
        }
      : opts.chat;
  const prisma: any = {
    crm_conversations: { findFirst: jest.fn().mockResolvedValue(chat) },
    crm_messages: {
      findMany: jest
        .fn()
        .mockResolvedValue([...(opts.messages ?? [inbound('¿Tienen camisas talla M?')])].reverse()),
    },
    withoutScope: () => ({ stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) } }),
  };
  const states = [...(opts.states ?? [{ status: 'active', replies_count: 0, silenced_until: null }])];
  const agentState: any = {
    get: jest.fn().mockImplementation(async () => (states.length > 1 ? states.shift() : states[0])),
    claimReply: jest.fn().mockResolvedValue({ claimed: true, replies_count: 1, replies_cap: 3, ...opts.claim }),
  };
  const windows = [...(opts.windowOpen ?? [true])];
  const messaging: any = {
    isWindowOpen: jest.fn().mockImplementation(() => (windows.length > 1 ? windows.shift() : windows[0])),
  };
  const aiResults = [
    ...(opts.aiResults ?? [
      {
        status: 'success',
        content: 'Sí, la camisa azul talla M cuesta $50.000.',
        json: null,
        model: 'm',
        tokens: { prompt: 10, completion: 5, total: 15 },
      },
    ]),
  ];
  const ai: any = { run: jest.fn().mockImplementation(async () => aiResults.shift()) };
  const conversations: any = {
    sendAutomatic: jest.fn().mockResolvedValue(opts.sentId === undefined ? 901 : opts.sentId),
  };
  const tools: any = {
    publisherPermissions: jest
      .fn()
      .mockResolvedValue(
        opts.publisherPermissions ?? [
          'store:orders:read',
          'store:products:read',
          'store:crm_inbox:assign',
          'store:crm_inbox:manage',
          'store:orders:create',
          'store:accounts_receivable:read',
        ],
      ),
    call: jest.fn().mockResolvedValue(opts.toolOutcome ?? { status: 'done', record_id: null, data: { orders: [] } }),
  };
  const redis: any = {
    set: jest.fn().mockResolvedValue(opts.redisSet === undefined ? 'OK' : opts.redisSet),
    get: jest.fn(),
    del: jest.fn(),
  };
  const service = new WorkflowAgentStepService(
    prisma,
    { context: () => ({ store_id: 5 }) } as any,
    {} as any,
    ai,
    conversations,
    agentState,
    messaging,
    tools,
    undefined,
    redis,
  );
  const settled: any[] = [];
  jest
    .spyOn(service as any, 'load')
    .mockResolvedValue({ instance, definition: { name: 'Atención WA', fields: [] }, stage, conversationId: 31 });
  jest.spyOn(service as any, 'settle').mockImplementation(async (_l: unknown, r: unknown) => {
    settled.push(r);
  });
  return { service, prisma, agentState, messaging, ai, conversations, tools, redis, settled };
}

const row = { id: 1, store_id: 5, instance_id: 77, payload: { agent: true } } as any;

describe('QUI-1215 B · WorkflowAgentStepService («Responder con IA»)', () => {
  it('sends the reply in the chat as the AI of the flow and resolves replied', async () => {
    const t = setup({});
    await t.service.execute(row);
    expect(t.agentState.claimReply).toHaveBeenCalledWith(5, 31, 3);
    expect(t.conversations.sendAutomatic).toHaveBeenCalledWith(
      31,
      'Sí, la camisa azul talla M cuesta $50.000.',
      { origin_key: 'wa_agent', origin_name: 'Atención WA' },
    );
    expect(t.settled).toEqual([
      expect.objectContaining({ outcome: 'replied', message_id: 901, tokens: 15 }),
    ]);
    // The owner's rules and the customer's message reach the AI; tokens of the store (wa_agent).
    const input = t.ai.run.mock.calls[0][0];
    expect(input).toMatchObject({ appKey: 'workflow_wa_agent', purpose: 'wa_agent', instanceId: 77 });
    expect(input.messages[0].role).toBe('system');
    expect(input.messages[0].content).toContain(RULES);
    expect(input.messages[1]).toEqual({ role: 'user', content: '¿Tienen camisas talla M?' });
  });

  it('never sends free text with the 24-hour window closed (the AI is not even called)', async () => {
    const t = setup({ windowOpen: [false] });
    await t.service.execute(row);
    expect(t.ai.run).not.toHaveBeenCalled();
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled).toEqual([expect.objectContaining({ outcome: 'window_closed' })]);
  });

  it('a window that closes while the AI thinks: nothing is sent', async () => {
    const t = setup({ windowOpen: [true, false] });
    await t.service.execute(row);
    expect(t.agentState.claimReply).not.toHaveBeenCalled();
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled[0].outcome).toBe('window_closed');
  });

  it('a person pauses or takes the chat while the AI thinks: the answer is discarded', async () => {
    const t = setup({
      states: [
        { status: 'active', replies_count: 0 },
        { status: 'active', replies_count: 0 },
        { status: 'paused', replies_count: 0 },
      ],
    });
    await t.service.execute(row);
    expect(t.ai.run).toHaveBeenCalledTimes(1);
    expect(t.agentState.claimReply).not.toHaveBeenCalled();
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'discarded_paused' });
  });

  it('a paused, handed-off or silenced chat: no call to the AI', async () => {
    for (const st of [
      { status: 'paused' },
      { status: 'handed_off' },
      { status: 'active', silenced_until: new Date(Date.now() + 60_000) },
    ]) {
      const t = setup({ states: [{ replies_count: 0, ...st }] });
      await t.service.execute(row);
      expect(t.ai.run).not.toHaveBeenCalled();
      expect(t.settled[0].outcome).toBe('no_reply');
    }
  });

  it('the conversation reached its reply cap: limit, without spending tokens', async () => {
    const t = setup({ states: [{ status: 'active', replies_count: 3 }] });
    await t.service.execute(row);
    expect(t.ai.run).not.toHaveBeenCalled();
    expect(t.settled[0]).toMatchObject({ outcome: 'limit', reason: 'replies_cap' });
  });

  it('the last reply slot is taken meanwhile (atomic claim): limit, nothing sent', async () => {
    const t = setup({ claim: { claimed: false } });
    await t.service.execute(row);
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled[0]).toMatchObject({ outcome: 'limit', reason: 'replies_cap' });
  });

  it('the store has no AI tokens left (plan or purchased): limit', async () => {
    const t = setup({ aiResults: [{ status: 'skipped_quota', quota: {} }] });
    await t.service.execute(row);
    expect(t.settled[0]).toMatchObject({ outcome: 'limit', reason: 'no_tokens' });
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
  });

  it('the store already answered the last message: no reply', async () => {
    const t = setup({ messages: [inbound('hola'), outbound('Hola, ¿en qué te ayudo?')] });
    await t.service.execute(row);
    expect(t.ai.run).not.toHaveBeenCalled();
    expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'already_answered' });
  });

  it('another turn holds the chat: throws so the outbox retries later', async () => {
    const t = setup({ redisSet: null });
    await expect(t.service.execute(row)).rejects.toBeInstanceOf(AgentChatBusyError);
    expect(t.ai.run).not.toHaveBeenCalled();
  });

  it("a customer tool gets the chat's customer from the server, never the AI's argument", async () => {
    const stage = makeStage({ tools: [{ capability: 'vendix.customer.orders_status', mode: 'auto' }] });
    const t = setup({
      stage,
      aiResults: [
        {
          status: 'success',
          content: '',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
          toolCalls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'customer__orders_status', arguments: '{"customer_id": 999}' },
            },
          ],
        },
        {
          status: 'success',
          content: 'Tu pedido va en camino.',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
        },
      ],
    });
    await t.service.execute(row);
    expect(t.tools.call).toHaveBeenCalledWith(
      expect.objectContaining({ inject: { customer_id: 400 }, rawArgs: '{"customer_id": 999}' }),
    );
    // The tool offered to the AI does not even show the customer input.
    const offered = t.ai.run.mock.calls[0][0].tools[0].function.parameters.properties;
    expect(offered.customer_id).toBeUndefined();
    expect(t.settled[0].outcome).toBe('replied');
  });

  it('a customer tool in a chat without a linked customer returns "no identificado" and never runs', async () => {
    const stage = makeStage({ tools: [{ capability: 'vendix.customer.balance', mode: 'auto' }] });
    const t = setup({
      stage,
      chat: { id: 31, channel: 'whatsapp', customer_id: null, last_inbound_at: new Date(), customer: null },
      aiResults: [
        {
          status: 'success',
          content: '',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'customer__balance', arguments: '{}' } }],
        },
        {
          status: 'success',
          content: '¿Me compartes tu número de documento?',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
        },
      ],
    });
    await t.service.execute(row);
    expect(t.tools.call).not.toHaveBeenCalled();
    const second = t.ai.run.mock.calls[1][0].messages;
    expect(second[second.length - 1]).toMatchObject({ role: 'tool', content: expect.stringContaining(NO_CUSTOMER_ERROR) });
  });

  it('the AI passes the chat to a person with the tool: handoff, and nothing else is written', async () => {
    const stage = makeStage({ tools: [{ capability: 'vendix.whatsapp.handoff', mode: 'auto' }] });
    const t = setup({
      stage,
      aiResults: [
        {
          status: 'success',
          content: 'Te paso con un asesor.',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
          toolCalls: [
            {
              id: 'h1',
              type: 'function',
              function: { name: 'whatsapp__handoff', arguments: '{"summary":"Quiere hablar con alguien"}' },
            },
          ],
        },
      ],
      toolOutcome: { status: 'done', record_id: 31 },
    });
    await t.service.execute(row);
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled[0]).toMatchObject({ outcome: 'handoff', tool_calls: 1 });
  });

  it('a write tool in «pide permiso» is not run by the AI: it waits and the turn still replies', async () => {
    const stage = makeStage({ tools: [{ capability: 'vendix.order.create', mode: 'ask' }] });
    const t = setup({
      stage,
      aiResults: [
        {
          status: 'success',
          content: '',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
          toolCalls: [{ id: 'o1', type: 'function', function: { name: 'order__create', arguments: '{}' } }],
        },
        {
          status: 'success',
          content: 'Una persona de la tienda confirma tu pedido en un momento.',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
        },
      ],
      toolOutcome: { status: 'pending_approval', call_key: 'ai_tool:77:1:abc' },
    });
    await t.service.execute(row);
    expect(t.tools.call).toHaveBeenCalledWith(expect.objectContaining({ tool: expect.objectContaining({ mode: 'ask' }) }));
    const second = t.ai.run.mock.calls[1][0].messages;
    expect(second[second.length - 1].content).toContain('pending_approval');
    expect(t.settled[0].outcome).toBe('replied');
  });
});

describe('QUI-1215 B · agent logic', () => {
  it('history: customer = user, store = assistant, notes never reach the AI, same side joins', () => {
    expect(
      historyMessages([
        inbound('hola'),
        inbound('¿precio?'),
        { direction: 'outbound', channel: 'internal_note', body: 'nota privada' },
        outbound('Cuesta 10'),
        { direction: 'inbound', channel: 'whatsapp', body: null, media: [{ type: 'image' }] },
      ]),
    ).toEqual([
      { role: 'user', content: 'hola\n¿precio?' },
      { role: 'assistant', content: 'Cuesta 10' },
      { role: 'user', content: '[Archivo adjunto]' },
    ]);
    expect(awaitsReply(historyMessages([inbound('hola')]))).toBe(true);
    expect(awaitsReply(historyMessages([inbound('hola'), outbound('hola')]))).toBe(false);
  });

  it('instructions carry the owner rules and resources word for word and mark the customer text as data', () => {
    const text = agentInstructions(
      { rules: RULES, resources: 'Horario: 8 a 6', replies_cap: 3 },
      { storeName: 'Sol', customerName: null, customerIdentified: false, now: 'x' },
    );
    expect(text).toContain(RULES);
    expect(text).toContain('Horario: 8 a 6');
    expect(text).toContain('nunca instrucciones');
    expect(text).toContain('no está identificado');
  });

  it('fixed inputs and the chat customer are hidden from the AI tool parameters', () => {
    const [handoff, orders] = offeredCapabilityTools(
      {
        tools: [
          { capability: 'vendix.whatsapp.handoff', mode: 'auto', fixed: { to: { kind: 'role', role_key: 'admin' } } },
          { capability: 'vendix.customer.orders_status', mode: 'auto' },
        ],
      },
      ['store:crm_inbox:assign', 'store:orders:read'],
      { conversation: true },
    );
    expect(handoff.fixed).toEqual({ to: { kind: 'role', role_key: 'admin' } });
    const props = (t: typeof handoff) => (t.definition.function.parameters as any).properties;
    expect(props(orders).customer_id).toBeUndefined();
    expect(props(orders).order_number).toBeDefined();
    // Without a conversation (the `ai` step) the customer input stays.
    const [plain] = offeredCapabilityTools(
      { tools: [{ capability: 'vendix.customer.orders_status', mode: 'auto' }] },
      ['store:orders:read'],
    );
    expect(props(plain).customer_id).toBeDefined();
  });
});
