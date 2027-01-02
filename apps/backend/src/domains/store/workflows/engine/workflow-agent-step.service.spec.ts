import { WorkflowAgentDef, WorkflowStageDef, workflowCapability } from '@common/workflows/contract';
import { offeredCapabilityTools } from './capabilities/capability-tools';
import { CHAT_CUSTOMER_ERROR, CHAT_SAVE_ERROR } from './capabilities/chat-customer.guard';
import type { AgentTemplate } from './workflow-agent-templates.service';
import {
  AgentChatBusyError,
  WorkflowAgentStepService,
} from './workflow-agent-step.service';
import {
  AGENT_RESUME_NOTE,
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

const outcomes = (list: unknown[] = []) => list.reduce<jest.Mock>((fn, o) => fn.mockResolvedValueOnce(o), jest.fn());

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
  /** Customer messages that arrive while the AI thinks, one list per check. */
  newer?: unknown[][];
  /** Renewals of the chat lock: 1 = still ours, 0 = another turn took it. */
  renew?: number[];
  sendError?: Error;
  priorCalls?: unknown[];
  /** An outbound message newer than the history the turn read (review r4 H2). */
  answeredAfter?: { id: number } | null;
  /** QUI-1547: one outcome per tool call, in order. */
  toolOutcomes?: unknown[];
  templates?: AgentTemplate[];
  /** Review r6: orders and bookings already made in this chat, as the database has them. */
  orders?: Array<Record<string, unknown>>;
  bookings?: Array<Record<string, unknown>>;
  /** Review r24: the active products of the store. */
  products?: Array<Record<string, unknown>>;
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
  const newer = [...(opts.newer ?? [])];
  const prisma: any = {
    crm_conversations: { findFirst: jest.fn().mockResolvedValue(chat) },
    crm_messages: {
      findMany: jest.fn().mockImplementation(async (args: { where: any; take?: number }) => {
        // The history read (newest first), then the checks for newer customer messages.
        if (args.where.id) return newer.shift() ?? [];
        if (args.where.business_ref_type) {
          return [
            ...(opts.orders ?? []).map(() => ({ business_ref_type: 'order', business_ref_id: 1 })),
            ...(opts.bookings ?? []).map(() => ({ business_ref_type: 'booking', business_ref_id: 1 })),
          ];
        }
        // Honors the filters the turn asks for: internal notes, outbound messages that never left.
        const rows = (opts.messages ?? [inbound('¿Tienen camisas talla M?')]).filter(
          (m: any) =>
            !(args.where.channel?.not && m.channel === args.where.channel.not) &&
            !(args.where.NOT && m.direction === args.where.NOT.direction && m.status === args.where.NOT.status),
        );
        return [...rows].reverse().slice(0, args.take ?? rows.length);
      }),
      findFirst: jest.fn().mockResolvedValue(opts.answeredAfter ?? null),
    },
    withoutScope: () => ({ stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) } }),
    orders: { findMany: jest.fn().mockResolvedValue(opts.orders ?? []) },
    bookings: { findMany: jest.fn().mockResolvedValue(opts.bookings ?? []) },
    products: {
      findMany: jest.fn(async ({ where }: any) => (opts.products ?? []).filter((p: any) => (where.id.in ? where.id.in.includes(p.id) : p.id > where.id.gt))),
    },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
  };
  const states = [...(opts.states ?? [{ status: 'active', replies_count: 0, silenced_until: null }])];
  const agentState: any = {
    get: jest.fn().mockImplementation(async () => (states.length > 1 ? states.shift() : states[0])),
    claimReply: jest.fn().mockResolvedValue({ claimed: true, replies_count: 1, replies_cap: 3, ...opts.claim }),
    releaseReply: jest.fn().mockResolvedValue(undefined),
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
    addSystemNote: jest.fn().mockResolvedValue(1),
    sendAutomatic: opts.sendError
      ? jest.fn().mockRejectedValue(opts.sendError)
      : jest.fn().mockResolvedValue(opts.sentId === undefined ? 901 : opts.sentId),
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
          'store:crm_campaigns:send',
        ],
      ),
    call: outcomes(opts.toolOutcomes).mockResolvedValue(opts.toolOutcome ?? { status: 'done', record_id: null, data: { orders: [] } }),
    priorCalls: jest.fn().mockResolvedValue(opts.priorCalls ?? []),
    recordRefused: jest.fn().mockResolvedValue(undefined),
  };
  const renewals = [...(opts.renew ?? [1])];
  const redis: any = {
    set: jest.fn().mockResolvedValue(opts.redisSet === undefined ? 'OK' : opts.redisSet),
    // Renew (pexpire) answers from `renew`; release (del) answers 1.
    eval: jest.fn().mockImplementation(async (script: string) =>
      script.includes('pexpire') ? (renewals.length > 1 ? renewals.shift() : renewals[0]) : 1,
    ),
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
    { list: jest.fn().mockResolvedValue(opts.templates ?? []), designsOf: jest.fn().mockResolvedValue(new Map()) } as any,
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

  it("tells the AI the current date and time in the store's timezone, not UTC (review r2 H7)", async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T15:05:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const t = setup({});
      await t.service.execute(row);
      const system = t.ai.run.mock.calls[0][0].messages[0].content as string;
      // 15:05 UTC is 10:05 in Bogotá (UTC-5), Monday 14 December 2026.
      expect(system).toContain('Fecha y hora actual: lunes 14/12/2026 10:05 (America/Bogota)');
      expect(system).not.toContain('2026-12-14T15:05');
    } finally {
      jest.useRealTimers();
    }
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
          content: 'Tu pedido ORD-1 va en camino.',
          json: null,
          model: 'm',
          tokens: { prompt: 1, completion: 1, total: 2 },
        },
      ],
      toolOutcome: { status: 'done', record_id: null, data: { orders: [{ order_number: 'ORD-1', state: 'shipped' }] } },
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

  it('a write the AI makes on its own leaves an internal note in the chat; reads and replays do not (review r2 H11)', async () => {
    const stage = makeStage({
      tools: [
        { capability: 'vendix.order.create', mode: 'auto' },
        { capability: 'vendix.customer.orders_status', mode: 'auto' },
      ],
    });
    const call = (id: string, name: string) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    const results = (calls: unknown[]) => [
      { status: 'success', content: '', json: null, model: 'm', tokens: { prompt: 1, completion: 1, total: 2 }, toolCalls: calls },
      { status: 'success', content: 'Listo, tu pedido quedó creado.', json: null, model: 'm', tokens: { prompt: 1, completion: 1, total: 2 } },
    ];
    const label = workflowCapability('vendix.order.create')!.label;

    const t = setup({
      stage,
      aiResults: results([call('c1', 'order__create'), call('c2', 'customer__orders_status')]),
      toolOutcome: { status: 'done', record_id: 123 },
    });
    await t.service.execute(row);
    expect(t.conversations.addSystemNote).toHaveBeenCalledTimes(1);
    expect(t.conversations.addSystemNote).toHaveBeenCalledWith(
      31,
      `La IA usó «${label}» sin pedir permiso (registro #123).`,
      { business_ref_type: 'order', business_ref_id: 123 },
    );

    // A retried call that the ledger already had (repeated) writes no second note.
    const replay = setup({
      stage,
      aiResults: results([call('c1', 'order__create')]),
      toolOutcome: { status: 'done', record_id: 123, repeated: true },
    });
    await replay.service.execute(row);
    expect(replay.conversations.addSystemNote).not.toHaveBeenCalled();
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
  describe('review r1 fixes', () => {
    const ok = (content: string, toolCalls?: unknown[]) => ({
      status: 'success',
      content,
      json: null,
      model: 'm',
      tokens: { prompt: 1, completion: 1, total: 2 },
      ...(toolCalls ? { toolCalls } : {}),
    });

    it('H3: the AI chooses silence (empty answer): no_reply once, no retry, nothing sent', async () => {
      const t = setup({ aiResults: [ok('')] });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(1);
      expect(t.ai.run.mock.calls[0][0].allowEmpty).toBe(true);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled).toEqual([expect.objectContaining({ outcome: 'no_reply', reason: 'empty_answer', tokens: 2 })]);
    });

    it('H4: a second customer message arrives while the AI thinks: one answer to both', async () => {
      const t = setup({
        messages: [{ id: 10, ...inbound('hola') }],
        newer: [[{ id: 12, ...inbound('¿tienen camisas talla M?') }], []],
        aiResults: [ok('¡Hola! ¿En qué te ayudo?'), ok('Sí, la camisa talla M cuesta $50.000.')],
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(2);
      const second = t.ai.run.mock.calls[1][0].messages;
      expect(second[second.length - 1]).toEqual({ role: 'user', content: '¿tienen camisas talla M?' });
      // Looked for messages newer than the last one it had read.
      const checks = t.prisma.crm_messages.findMany.mock.calls.filter((c: any[]) => c[0].where.id);
      expect(checks.map((c: any[]) => c[0].where.id)).toEqual([{ gt: 10 }, { gt: 12 }]);
      expect(t.conversations.sendAutomatic).toHaveBeenCalledTimes(1);
      expect(t.conversations.sendAutomatic.mock.calls[0][1]).toBe('Sí, la camisa talla M cuesta $50.000.');
      expect(t.settled[0]).toMatchObject({ outcome: 'replied', tokens: 4 });
    });

    it('H4: a customer that keeps writing gets an answer after a bounded number of refreshes', async () => {
      const t = setup({
        messages: [{ id: 10, ...inbound('a') }],
        newer: [[{ id: 11, ...inbound('b') }], [{ id: 12, ...inbound('c') }], [{ id: 13, ...inbound('d') }]],
        aiResults: [ok('1'), ok('2'), ok('3'), ok('4')],
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(3);
      expect(t.conversations.sendAutomatic).toHaveBeenCalledWith(31, '3', expect.any(Object));
    });

    it('H6: the turn renews its lock before every AI call and before sending, and releases it atomically', async () => {
      const t = setup({});
      await t.service.execute(row);
      const scripts = t.redis.eval.mock.calls.map((c: any[]) => c[0] as string);
      expect(scripts.filter((x: string) => x.includes('pexpire'))).toHaveLength(2);
      // Compare-and-delete: only this turn's token frees the chat.
      const release = t.redis.eval.mock.calls[t.redis.eval.mock.calls.length - 1];
      expect(release[0]).toContain("redis.call('del'");
      expect(release[3]).toBe(t.redis.set.mock.calls[0][1]);
    });

    it('H6: the lock expired and another turn took the chat: stops before sending, the outbox retries', async () => {
      const t = setup({ renew: [1, 0] });
      await expect(t.service.execute(row)).rejects.toBeInstanceOf(AgentChatBusyError);
      expect(t.agentState.claimReply).not.toHaveBeenCalled();
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled).toEqual([]);
    });

    it('H15: a provider failure that can be retried throws and still releases the chat', async () => {
      const t = setup({ aiResults: [{ status: 'failed', error: 'timeout', code: null, retryable: true }] });
      await expect(t.service.execute(row)).rejects.toThrow('timeout');
      const last = t.redis.eval.mock.calls[t.redis.eval.mock.calls.length - 1];
      expect(last[0]).toContain("redis.call('del'");
      expect(t.settled).toEqual([]);
    });

    it('H9: the window closed right at sending: the reply slot is given back', async () => {
      const t = setup({ sentId: null });
      await t.service.execute(row);
      expect(t.agentState.claimReply).toHaveBeenCalledTimes(1);
      expect(t.agentState.releaseReply).toHaveBeenCalledWith(5, 31);
      expect(t.settled[0]).toMatchObject({ outcome: 'window_closed' });
    });

    it('H9: the send fails: the slot is given back and the error reaches the outbox', async () => {
      const t = setup({ sendError: new Error('meta down') });
      await expect(t.service.execute(row)).rejects.toThrow('meta down');
      expect(t.agentState.releaseReply).toHaveBeenCalledWith(5, 31);
      // A sent reply keeps its slot.
      const sent = setup({});
      await sent.service.execute(row);
      expect(sent.agentState.releaseReply).not.toHaveBeenCalled();
    });

    it('H11: a retried turn replays what an earlier attempt already did, counted against the cap', async () => {
      const stage = makeStage({
        tools: [{ capability: 'vendix.order.create', mode: 'auto' }],
        max_tool_calls: 1,
      });
      const t = setup({
        stage,
        priorCalls: [
          {
            capability: 'vendix.order.create',
            tool_name: 'order__create',
            args: { items: [{ product_id: 3, quantity: 1 }] },
            outcome: { status: 'done', record_id: 55 },
          },
        ],
        aiResults: [ok('Listo, tu pedido quedó creado.')],
      });
      await t.service.execute(row);
      const msgs = t.ai.run.mock.calls[0][0].messages;
      const replay = msgs.find((m: any) => m.role === 'assistant' && m.tool_calls);
      expect(replay.tool_calls[0]).toMatchObject({ id: 'prior_1', function: { name: 'order__create' } });
      expect(msgs.find((m: any) => m.role === 'tool' && m.tool_call_id === 'prior_1').content).toContain('done');
      expect(msgs[msgs.length - 1]).toEqual({ role: 'user', content: AGENT_RESUME_NOTE });
      // The cap (1) is already used by the replayed call: no new tool round.
      expect(t.ai.run.mock.calls[0][0].toolChoice).toBe('none');
      expect(t.tools.call).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
    });

    it('H15: the outbox gave up on the turn (onDead): it ends in error once', async () => {
      const t = setup({});
      await t.service.onDead(row);
      expect(t.settled).toEqual([{ outcome: 'error', reason: 'provider_error' }]);
    });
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

  it('release #1900 P1-4: a saved flow with «Buscar clientes» or «Buscar proveedores» runs without them', async () => {
    const tools = [
      { capability: 'vendix.customer.find', mode: 'auto' as const },
      { capability: 'vendix.supplier.find', mode: 'auto' as const },
      { capability: 'vendix.product.find', mode: 'auto' as const },
    ];
    const permissions = tools.map((t) => workflowCapability(t.capability)!.permission);
    const call = (name: string) => ({
      status: 'success',
      content: '',
      json: null,
      model: 'm',
      tokens: { prompt: 1, completion: 1, total: 2 },
      toolCalls: [{ id: 'c1', type: 'function', function: { name, arguments: '{"search":"Ana"}' } }],
    });
    const s = setup({
      stage: makeStage({ tools }),
      publisherPermissions: permissions,
      aiResults: [
        call('customer__find'),
        { status: 'success', content: 'Hola', json: null, model: 'm', tokens: { prompt: 1, completion: 1, total: 2 } },
      ],
    });
    await s.service.execute(row);
    expect(s.ai.run.mock.calls[0][0].tools.map((t: any) => t.function.name)).toEqual(['product__find']);
    // Even if the model asks for it by name, it never runs.
    expect(s.tools.call).not.toHaveBeenCalled();
    expect(s.settled[0].outcome).toBe('replied');
    // The internal «Paso de IA» (no customer in front) keeps them.
    expect(offeredCapabilityTools({ tools }, permissions)).toHaveLength(3);
  });

  describe('release #1900 · only the customer of the chat', () => {
    const tokens = { prompt: 1, completion: 1, total: 2 };
    const asks = (name: string, args: string) => ({
      status: 'success',
      content: '',
      json: null,
      model: 'm',
      tokens,
      toolCalls: [{ id: 'c1', type: 'function', function: { name, arguments: args } }],
    });
    // Nothing was done: «Listo» would not leave (review r6).
    const says = { status: 'success', content: '¿Qué necesitas?', json: null, model: 'm', tokens };
    const lastMessage = (s: ReturnType<typeof setup>) => s.ai.run.mock.calls[1][0].messages.at(-1).content as string;

    it('every call carries the chat it comes from; a refusal is neutral for the AI and stays in the history', async () => {
      const s = setup({
        stage: makeStage({ tools: [{ capability: 'vendix.booking.cancel', mode: 'auto' }] }),
        publisherPermissions: ['store:reservations:update'],
        aiResults: [asks('booking__cancel', '{"booking_id":7002}'), says],
        toolOutcome: { status: 'failed', error: CHAT_CUSTOMER_ERROR, refused: 'not_chat_customer' },
      });
      await s.service.execute(row);
      expect(s.tools.call).toHaveBeenCalledWith(expect.objectContaining({ chat: { conversationId: 31 } }));
      expect(JSON.parse(lastMessage(s))).toEqual({ status: 'error', message: CHAT_CUSTOMER_ERROR });
      expect(lastMessage(s)).not.toContain('7002');
      expect(s.tools.recordRefused).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'not_chat_customer', capability: 'vendix.booking.cancel' }),
      );
      expect(s.settled[0].outcome).toBe('replied');
    });

    it.each([
      'vendix.wompi.payment_status',
      'vendix.mercadopago.payment_status',
      'vendix.invoice.send_email',
      'vendix.employee.update',
    ])('a saved flow with %s runs without it', async (capability) => {
      const cap = workflowCapability(capability)!;
      const tools = [
        { capability, mode: 'auto' as const },
        { capability: 'vendix.product.find', mode: 'auto' as const },
      ];
      const permissions = [cap.permission, 'store:products:read'];
      const s = setup({
        stage: makeStage({ tools }),
        publisherPermissions: permissions,
        aiResults: [asks(cap.ai.tool_name, '{}'), says],
      });
      await s.service.execute(row);
      expect(s.ai.run.mock.calls[0][0].tools.map((t: any) => t.function.name)).toEqual(['product__find']);
      expect(s.tools.call).not.toHaveBeenCalled();
      expect(s.settled[0].outcome).toBe('replied');
      expect(offeredCapabilityTools({ tools }, permissions)).toHaveLength(2);
    });

    it('a customer that could not be saved never tells the chat that the email already exists, also in a retried turn', async () => {
      const exists = { status: 'failed', error: 'El correo beto@correo.co ya está en uso por Beto' };
      const stage = makeStage({ tools: [{ capability: 'vendix.customer.create', mode: 'auto' }] });
      const first = setup({
        stage,
        publisherPermissions: ['store:customers:create'],
        aiResults: [asks('customer__create', '{"email":"beto@correo.co"}'), says],
        toolOutcome: exists,
      });
      await first.service.execute(row);
      expect(JSON.parse(lastMessage(first))).toEqual({ status: 'error', message: CHAT_SAVE_ERROR });

      const retried = setup({
        stage,
        publisherPermissions: ['store:customers:create'],
        aiResults: [says],
        priorCalls: [
          { capability: 'vendix.customer.create', tool_name: 'customer__create', args: {}, outcome: exists },
        ],
      });
      await retried.service.execute(row);
      expect(JSON.stringify(retried.ai.run.mock.calls[0][0].messages)).not.toContain('ya está en uso');
    });
  });

  describe('review r4 fixes', () => {
    const ok = (content: string, toolCalls?: unknown[]) => ({
      status: 'success',
      content,
      json: null,
      model: 'm',
      tokens: { prompt: 1, completion: 1, total: 2 },
      ...(toolCalls ? { toolCalls } : {}),
    });
    const call = (id: string, name: string, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });

    it('H1: the retry after a failed enqueue answers: the outbound that never left is not the last word', async () => {
      // First attempt: the queue rejects the reply, the slot goes back, the outbox retries.
      const first = setup({ messages: [{ id: 10, ...inbound('hola') }], sendError: new Error('queue down') });
      await expect(first.service.execute(row)).rejects.toThrow('queue down');
      expect(first.agentState.releaseReply).toHaveBeenCalledWith(5, 31);
      // Retry: the failed outbound row is in the chat, the customer still waits.
      const retry = setup({
        messages: [
          { id: 10, ...inbound('hola') },
          { id: 11, ...outbound('Sí, la camisa azul talla M cuesta $50.000.'), status: 'failed' },
        ],
      });
      await retry.service.execute(row);
      expect(retry.prisma.crm_messages.findMany.mock.calls[0][0].where).toMatchObject({
        NOT: { direction: 'outbound', status: 'failed' },
      });
      expect(retry.conversations.sendAutomatic).toHaveBeenCalledTimes(1);
      expect(retry.settled[0]).toMatchObject({ outcome: 'replied' });
    });

    it('H11: internal notes do not eat the configured history', async () => {
      const t = setup({
        stage: makeStage({ history_messages: 2 }),
        messages: [
          { id: 1, ...inbound('busco camisas') },
          { id: 2, ...outbound('¿De qué talla?') },
          { id: 3, direction: 'outbound', channel: 'internal_note', body: 'nota del equipo' },
          { id: 4, ...inbound('talla M') },
        ],
      });
      await t.service.execute(row);
      expect(t.prisma.crm_messages.findMany.mock.calls[0][0].where.channel).toEqual({ not: 'internal_note' });
      const msgs = t.ai.run.mock.calls[0][0].messages;
      expect(msgs.slice(1)).toEqual([
        { role: 'assistant', content: '¿De qué talla?' },
        { role: 'user', content: 'talla M' },
      ]);
    });

    it('H2: a person wrote while the AI was thinking: the AI reply is discarded', async () => {
      const t = setup({
        states: [
          { status: 'active', replies_count: 0, silenced_until: null, human_replied_at: null },
          { status: 'active', replies_count: 0, silenced_until: null, human_replied_at: null },
          { status: 'active', replies_count: 0, silenced_until: null, human_replied_at: new Date() },
        ],
      });
      await t.service.execute(row);
      expect(t.agentState.claimReply).not.toHaveBeenCalled();
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'discarded_human_replied' });
    });

    it('H2: the chat got assigned during the turn and the flow keeps quiet when assigned', async () => {
      const t = setup({});
      jest.spyOn(t.service as any, 'load').mockResolvedValue({
        instance,
        definition: {
          name: 'Atención WA',
          fields: [],
          triggers: [{ kind: 'event', event: 'whatsapp.message_received', whatsapp: { silence: { when_assigned: true } } }],
        },
        stage: makeStage(),
        conversationId: 31,
      });
      const chat = await t.prisma.crm_conversations.findFirst();
      t.prisma.crm_conversations.findFirst
        .mockResolvedValueOnce(chat) // the chat read
        .mockResolvedValueOnce({ assigned_user_id: null }) // silence check before the AI
        .mockResolvedValueOnce({ assigned_user_id: 8 }); // silence check before sending
      await t.service.execute(row);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'discarded_assigned' });
    });

    it('H2: someone answered after the history the turn read: nothing is sent', async () => {
      const t = setup({ messages: [{ id: 10, ...inbound('hola') }], answeredAfter: { id: 12 } });
      await t.service.execute(row);
      expect(t.prisma.crm_messages.findFirst.mock.calls[0][0].where).toMatchObject({
        direction: 'outbound',
        id: { gt: 10 },
      });
      expect(t.agentState.claimReply).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'discarded_answered' });
    });

    it('H4: calls that never ran are recorded in the history of calls', async () => {
      const stage = makeStage({
        tools: [{ capability: 'vendix.customer.orders_status', mode: 'auto' }],
        max_tool_calls: 1,
      });
      const t = setup({
        stage,
        aiResults: [
          ok('', [call('c1', 'nope__tool'), call('c2', 'nope__other')]),
          ok('Te paso con una persona.'),
        ],
      });
      await t.service.execute(row);
      expect(t.tools.call).not.toHaveBeenCalled();
      expect(t.tools.recordRefused).toHaveBeenCalledWith(
        expect.objectContaining({ round: 1, index: 0, reason: 'not_offered', toolName: 'nope__tool' }),
      );
      expect(t.tools.recordRefused).toHaveBeenCalledWith(
        expect.objectContaining({ round: 1, index: 1, reason: 'cap_reached', toolName: 'nope__other' }),
      );
    });

    it('H4: a refusal the catalog returns (invalid arguments) is recorded too', async () => {
      const stage = makeStage({ tools: [{ capability: 'vendix.customer.orders_status', mode: 'auto' }] });
      const name = offeredCapabilityTools(stage.agent!, ['store:orders:read'], { conversation: true })[0].definition
        .function.name;
      const t = setup({
        stage,
        toolOutcome: { status: 'failed', error: 'JSON inválido', refused: 'invalid_args' },
        aiResults: [ok('', [call('c1', name, '{roto')]), ok('¿Me confirmas el número de pedido?')],
      });
      await t.service.execute(row);
      expect(t.tools.recordRefused).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'invalid_args', rawArgs: '{roto', capability: 'vendix.customer.orders_status' }),
      );
    });

    it('H9: the lock is renewed after the model answers and before any tool runs', async () => {
      const stage = makeStage({ tools: [{ capability: 'vendix.order.create', mode: 'auto' }] });
      const name = offeredCapabilityTools(stage.agent!, ['store:orders:create', 'store:products:read'], {
        conversation: true,
      })[0].definition.function.name;
      const t = setup({ stage, renew: [1, 0], aiResults: [ok('', [call('c1', name)])] });
      await expect(t.service.execute(row)).rejects.toBeInstanceOf(AgentChatBusyError);
      expect(t.ai.run).toHaveBeenCalledTimes(1);
      expect(t.tools.call).not.toHaveBeenCalled();
    });
  });
});

describe('QUI-1547 · closing with the truth and answering with templates', () => {
  const tokens = { prompt: 1, completion: 1, total: 2 };
  const says = (content: string) => ({ status: 'success', content, json: null, model: 'm', tokens });
  const calls = (name: string, args: Record<string, unknown> = {}) => ({
    ...says(''),
    toolCalls: [{ id: `c_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });
  const auto = (...keys: string[]) => keys.map((capability) => ({ capability, mode: 'auto' as const }));
  const ORDER = auto('vendix.order.create', 'vendix.whatsapp.handoff');
  const ITEMS = { items: [{ product_id: 7, quantity: 2 }], contact_name: 'Ana' };
  const sentText = (t: ReturnType<typeof setup>) => t.conversations.sendAutomatic.mock.calls[0]?.[1] as string;

  it('a confirmation without an order is not sent: the AI writes again', async () => {
    const t = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      aiResults: [says('¡Listo! Tu pedido quedó confirmado.'), says('¿Cuál es tu dirección de entrega?')],
    });
    await t.service.execute(row);
    expect(t.conversations.sendAutomatic).toHaveBeenCalledTimes(1);
    expect(sentText(t)).toBe('¿Cuál es tu dirección de entrega?');
  });

  it('if it insists, a person gets the chat and the customer reads that a person confirms', async () => {
    const t = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      messages: [inbound('Ana Pérez, Calle 5 # 10-20, 2 hamburguesas dobles, pago en efectivo')],
      aiResults: [says('Tu pedido quedó confirmado.'), says('Tu pedido ya fue creado.')],
      toolOutcome: { status: 'done', record_id: 31 },
    });
    await t.service.execute(row);
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    const handoff = t.tools.call.mock.calls[0][0];
    expect(handoff.tool.capability.key).toBe('vendix.whatsapp.handoff');
    expect(JSON.parse(handoff.rawArgs).customer_message).toContain('Una persona de la tienda revisa el pedido');
    expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
  });

  it('also protects a flow without «Al terminar» nor tools', async () => {
    const t = setup({ aiResults: [says('Tu pedido quedó confirmado.'), says('Tu pedido quedó creado.')] });
    await t.service.execute(row);
    expect(sentText(t)).toContain('te confirma por este chat');
    expect(t.conversations.addSystemNote).toHaveBeenCalledTimes(1);
  });

  it('an order the customer already had does not prove a new one (review r1 M3)', async () => {
    const t = setup({
      stage: makeStage({ tools: auto('vendix.customer.orders_status') }),
      aiResults: [
        calls('customer__orders_status', {}),
        says('¡Listo! Tu pedido quedó creado: 2 hamburguesas.'),
        says('¿Cuál es tu dirección de entrega?'),
      ],
      toolOutcome: {
        status: 'done',
        record_id: null,
        data: { orders: [{ order_number: 'ORD-1', state: 'finished' }] },
      },
    });
    await t.service.execute(row);
    expect(t.conversations.sendAutomatic).toHaveBeenCalledTimes(1);
    expect(sentText(t)).toBe('¿Cuál es tu dirección de entrega?');
  });

  describe.each([['with «Al terminar»', 'order' as const], ['without it', undefined]])('asked how the order goes, with the order read by a tool (review r8 M1) · %s', (_name, on_close) => {
    const N = 'ORD-260101-0007';
    const turn = (...said: string[]) =>
      setup({
        stage: makeStage({ tools: auto('vendix.customer.orders_status', 'vendix.whatsapp.handoff'), ...(on_close && { on_close }) }),
        messages: [inbound('¿cómo va mi pedido?')],
        aiResults: [calls('customer__orders_status', {}), ...said.map(says)],
        toolOutcomes: [
          { status: 'done', record_id: null, data: { orders: [{ order_number: N, date: '2026-12-31', state: 'processing', total: 42000, pending_amount: 0 }] } },
        ],
        toolOutcome: { status: 'done', record_id: 31 },
      });

    it.each([`Tu pedido ${N} está en preparación, con un total de $42.000.`, `Ana, tu pedido ${N} se encuentra en preparación.`])(
      '«%s» is sent as it is, at once',
      async (text) => {
        const t = turn(text);
        await t.service.execute(row);
        expect(sentText(t)).toBe(text);
        expect(t.ai.run).toHaveBeenCalledTimes(2);
        expect(t.conversations.addSystemNote).not.toHaveBeenCalled();
        expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
      },
    );

    it('an untrue one is corrected with what is saved, and then the true one is sent', async () => {
      const t = turn(`Tu pedido ${N} ya va en camino.`, 'Tu pedido sigue en preparación.');
      await t.service.execute(row);
      const told = t.ai.run.mock.calls[2][0].messages.at(-1).content;
      expect(told).toContain(`Pedido ${N}, estado: en preparación, total $42.000`);
      expect(told).not.toMatch(/no se creó|no existe/);
      expect(sentText(t)).toBe('Tu pedido sigue en preparación.');
      expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
    });

    it('if it insists, neither the note nor the customer reads that it was not created', async () => {
      const t = turn(`Tu pedido ${N} ya va en camino.`, `Tu pedido ${N} ya fue entregado.`);
      await t.service.execute(row);
      const { summary, customer_message } = JSON.parse(t.tools.call.mock.calls[1][0].rawArgs);
      expect(summary).toContain(`Pedido ${N}, estado: en preparación`);
      expect(summary).toContain('preguntó por algo que ya existe');
      expect(summary).not.toMatch(/no pudo crear|no llegó a crearse/);
      expect(customer_message).toBe('¡Gracias! Una persona de la tienda revisa tu solicitud y te confirma por este chat.');
    });
  });

  it('«pasar a una persona» never offers what creates an order, even if it was left on (review r1 M4)', async () => {
    const t = setup({ stage: makeStage({ tools: ORDER, on_close: 'handoff' }) });
    await t.service.execute(row);
    const offered = t.ai.run.mock.calls[0][0].tools.map((tool: any) => tool.function.name);
    expect(offered).toEqual(['whatsapp__handoff']);
  });

  it('an order that was created may be confirmed, and is confirmed even if the AI says nothing', async () => {
    const created = {
      status: 'done',
      record_id: 801,
      noted: true,
      receipt: { kind: 'order', number: 'ORD-801', total: 20000, lines: [{ name: 'Hamburguesa', quantity: 2 }] },
    };
    const said = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      // Review r6 (m3): 2 were saved, whatever the AI says.
      aiResults: [
        calls('order__create', ITEMS),
        says('Tu pedido ORD-801 quedó creado: 3 hamburguesas. Envía el comprobante al 3014577970 (Nequi).'),
      ],
      toolOutcome: created,
    });
    await said.service.execute(row);
    expect(sentText(said)).toBe(
      'Tu pedido ORD-801 quedó creado.\n• 2 x Hamburguesa\nTotal: $20.000\n\nEnvía el comprobante al 3014577970 (Nequi).',
    );
    // The action already left its note.
    expect(said.conversations.addSystemNote).not.toHaveBeenCalled();

    const silent = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      aiResults: [calls('order__create', ITEMS), says('')],
      toolOutcome: created,
    });
    await silent.service.execute(row);
    expect(sentText(silent)).toContain('Tu pedido ORD-801 quedó creado.\n• 2 x Hamburguesa');
  });

  it('an order that could not be created hands the chat off with the data, whatever the AI says', async () => {
    const t = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      aiResults: [calls('order__create', ITEMS), says('¡Tu pedido va en camino!')],
      toolOutcomes: [{ status: 'failed', error: 'No hay existencias.' }, { status: 'done', record_id: 31 }],
    });
    t.prisma.products = { findMany: jest.fn().mockResolvedValue([{ id: 7, name: 'Hamburguesa' }]) };
    await t.service.execute(row);
    const args = JSON.parse(t.tools.call.mock.calls[1][0].rawArgs);
    expect(args.summary).toContain('No hay existencias.');
    expect(args.summary).toContain('• 2 x Hamburguesa');
    expect(args.summary).toContain('Nombre: Ana');
    expect(args.customer_message).not.toContain('camino');
    expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
    expect(t.settled[0].outcome).toBe('handoff');
  });

  it('wrong data is not a failed closing: the AI asks the customer', async () => {
    const t = setup({
      stage: makeStage({ tools: ORDER, on_close: 'order' }),
      aiResults: [calls('order__create', ITEMS), says('¿La quieres en talla M o L?')],
      toolOutcome: { status: 'failed', error: 'Falta elegir la variante.', fixable: true },
    });
    await t.service.execute(row);
    expect(sentText(t)).toBe('¿La quieres en talla M o L?');
  });

  describe('review r2 M1: what the AI did not create always reaches a person', () => {
    const stage = (over: Partial<WorkflowAgentDef> = {}) => makeStage({ tools: ORDER, on_close: 'order', ...over });
    const handedOff = (t: ReturnType<typeof setup>) => {
      const last = t.tools.call.mock.calls.at(-1)[0];
      expect(last.tool.capability.key).toBe('vendix.whatsapp.handoff');
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled[0].outcome).toBe('handoff');
      return JSON.parse(last.rawArgs);
    };
    const PROMISE = 'Gracias Ana. Una persona de la tienda te confirma el pedido.';

    it('A: the corrected text promises a person: the chat goes to one, with that text', async () => {
      const t = setup({
        stage: stage(),
        aiResults: [says('Tu pedido quedó confirmado.'), says(PROMISE)],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(handedOff(t)).toMatchObject({ customer_message: PROMISE, summary: expect.stringContaining('todavía no ha dado sus datos') });
    });

    it('A: it promises a person from the start, without trying anything', async () => {
      const t = setup({ stage: stage(), aiResults: [says(PROMISE)], toolOutcome: { status: 'done', record_id: 31 } });
      await t.service.execute(row);
      expect(handedOff(t).summary).toContain(PROMISE);
      expect(t.settled[0].reason).toBe('person_promised');
    });

    it.each([
      ['promises a person', PROMISE],
      ['gives up', 'Gracias por escribirnos.'],
      ['says nothing', ''],
    ])('B: the data was wrong and the AI %s: the chat goes with what was asked', async (_name, text) => {
      const t = setup({
        stage: stage(),
        aiResults: [calls('order__create', ITEMS), says(text)],
        toolOutcomes: [{ status: 'failed', error: 'Falta la dirección.', fixable: true }, { status: 'done', record_id: 31 }],
      });
      t.prisma.products = { findMany: jest.fn().mockResolvedValue([{ id: 7, name: 'Hamburguesa' }]) };
      await t.service.execute(row);
      const args = handedOff(t);
      expect(args.summary).toContain('Falta la dirección.');
      expect(args.summary).toContain('• 2 x Hamburguesa');
    });

    it('B: corrected and created in the same turn: nothing to hand off', async () => {
      const t = setup({
        stage: stage(),
        aiResults: [calls('order__create', ITEMS), calls('order__create', ITEMS), says('Tu pedido quedó creado.')],
        toolOutcomes: [{ status: 'failed', error: 'x', fixable: true }, { status: 'done', record_id: 801 }],
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe('Tu pedido quedó creado.');
      expect(t.settled[0].outcome).toBe('replied');
    });

    it('B: a booking whose customer could not be registered goes to a person', async () => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.customer.create', 'vendix.whatsapp.handoff'), on_close: 'booking' }),
        publisherPermissions: ['store:customers:create', 'store:crm_inbox:assign', 'store:crm_inbox:manage'],
        aiResults: [calls('customer__create', { first_name: 'Ana' }), says('Gracias Ana.')],
        toolOutcomes: [{ status: 'failed', error: 'Falta el correo.', fixable: true }, { status: 'done', record_id: 31 }],
      });
      await t.service.execute(row);
      expect(handedOff(t).summary).toContain('no pudo crear la reserva');
    });

    it('B: ending the turn in silence does not lose it either', async () => {
      const t = setup({
        stage: stage({ tools: [...ORDER, ...auto('vendix.whatsapp.end_turn')] }),
        aiResults: [calls('order__create', ITEMS), calls('whatsapp__end_turn')],
        toolOutcomes: [{ status: 'failed', error: 'x', fixable: true }, { status: 'done', record_id: 31 }],
      });
      await t.service.execute(row);
      handedOff(t);
    });

    it('C: with the cap spent only the hand-off is still offered, and it works', async () => {
      const t = setup({
        stage: stage({ max_tool_calls: 1 }),
        aiResults: [calls('order__create', ITEMS), calls('whatsapp__handoff', { summary: 'Ana' })],
        toolOutcomes: [{ status: 'failed', error: 'x', fixable: true }, { status: 'done', record_id: 31 }],
      });
      await t.service.execute(row);
      const second = t.ai.run.mock.calls[1][0];
      expect(second.toolChoice).toBe('auto');
      expect(second.tools.map((tool: any) => tool.function.name)).toEqual(['whatsapp__handoff']);
      handedOff(t);
    });

    it('C: with the cap spent the AI only writes that a person confirms: the chat goes to one', async () => {
      const t = setup({
        stage: stage({ max_tool_calls: 1 }),
        aiResults: [calls('order__create', ITEMS), says(PROMISE)],
        toolOutcomes: [{ status: 'failed', error: 'x', fixable: true }, { status: 'done', record_id: 31 }],
      });
      await t.service.execute(row);
      handedOff(t);
    });

    it('without the hand-off tool the text goes out and the team gets a note', async () => {
      const t = setup({ aiResults: [says(PROMISE)] });
      await t.service.execute(row);
      expect(sentText(t)).toBe(PROMISE);
      expect(t.conversations.addSystemNote).toHaveBeenCalledWith(31, expect.stringContaining(PROMISE));
    });

    it('an order that was created is told by the system, without a person nobody called', async () => {
      const text = 'Tu pedido ORD-801 quedó creado. Una persona te confirma el valor del envío.';
      const t = setup({
        stage: stage(),
        aiResults: [calls('order__create', ITEMS), says(text)],
        toolOutcome: { status: 'done', record_id: 801, noted: true, receipt: { kind: 'order', number: 'ORD-801', total: 20000 } },
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe('Tu pedido ORD-801 quedó creado.\nTotal: $20.000');
    });

    it('r3: an order that was created is never told with another number', async () => {
      const t = setup({
        stage: stage(),
        aiResults: [calls('order__create', ITEMS), says('Tu pedido ORD-999 quedó creado.')],
        toolOutcome: { status: 'done', record_id: 801, noted: true, receipt: { kind: 'order', number: 'ORD-801', total: 20000 } },
      });
      await t.service.execute(row);
      expect(sentText(t)).toContain('Tu pedido ORD-801 quedó creado.');
      expect(t.settled[0].outcome).toBe('replied');
    });

    it('r3: a number the customer wrote may be repeated, one made up may not', async () => {
      const t = setup({
        messages: [inbound('¿Qué pasó con mi orden POS-2026-0042?')],
        aiResults: [says('Tu número de orden es POS-2026-0099.'), says('¿Tu orden POS-2026-0042 era para domicilio? Reviso la orden POS-2026-0042.')],
      });
      await t.service.execute(row);
      expect(sentText(t)).toContain('POS-2026-0042');
      expect(t.ai.run).toHaveBeenCalledTimes(2);
    });

    it('M3: the one that already existed is not told as a new one', async () => {
      const t = setup({
        stage: stage(),
        aiResults: [calls('order__create', ITEMS), says('Tu segundo pedido quedó creado.')],
        toolOutcome: {
          status: 'done',
          record_id: 700,
          noted: true,
          receipt: { kind: 'order', number: 'ORD-700', total: 20000, already_created: true },
        },
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe('Tu pedido ORD-700 ya estaba creado. Total: $20.000');
    });
  });

  describe('review r4 M1: nothing was created and the text reads as if it were', () => {
    const FALSE_CLOSINGS = [
      '¡Gracias por tu pedido, Ana! Lo recibirás en 40 minutos.',
      'Tu pedido quedó así: 2 hamburguesas. Total $45.000. ¡Gracias por tu compra!',
      'Hecho, ya registré todo. ¡Gracias por tu compra!',
      'Quedó separada tu cita del martes a las 3.',
      'Ya está todo listo para tu cita del martes a las 3 pm.',
    ];
    const messages = [inbound('Soy Ana, 2 hamburguesas para la Calle 10, pago en efectivo')];
    const stageOf = (on_close: 'order' | 'booking' | 'handoff') => makeStage({ tools: ORDER, on_close });
    const ways = (['order', 'booking', 'handoff'] as const).flatMap((way) => FALSE_CLOSINGS.map((text) => [way, text] as const));

    it.each(ways)('«Al terminar» %s · «%s» goes to a person, never to the customer', async (way, text) => {
      const t = setup({
        stage: stageOf(way),
        messages,
        aiResults: [says(text), says(text)],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(2);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      const args = JSON.parse(t.tools.call.mock.calls[0][0].rawArgs);
      expect(args.customer_message).toContain('te confirma por este chat');
      expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
    });

    // Review r5 (M1): the seven answers that still left.
    it.each([
      ['order', 'Listo, ya lo pasé a cocina.'],
      ['order', 'Perfecto Ana, ya está en cocina.'],
      ['order', 'Listo Ana, te lo enviamos ahora mismo a la Calle 5.'],
      ['order', 'Listo, tus hamburguesas llegan en 40 minutos.'],
      ['order', 'Listo, ya quedaron pedidas tus hamburguesas.'],
      ['booking', 'Listo Ana, tu cita queda el martes a las 3 pm. ¡Te esperamos!'],
      ['booking', 'Perfecto, queda tu reserva el sábado a las 8 pm.'],
    ] as const)('r5 · «Al terminar» %s · «%s» goes to a person', async (way, text) => {
      const t = setup({
        stage: stageOf(way),
        messages,
        aiResults: [says(text), says(text)],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(2);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(JSON.parse(t.tools.call.mock.calls[0][0].rawArgs).customer_message).toContain('te confirma por este chat');
      expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
    });

    it('r5 · what was not understood leaves once it just informs', async () => {
      const t = setup({
        stage: stageOf('order'),
        messages: [inbound('¿Me mandas 2 hamburguesas?')],
        aiResults: [says('Dos hamburguesas clásicas.'), says('La hamburguesa viene con papas y cuesta $18.000.')],
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe('La hamburguesa viene con papas y cuesta $18.000.');
      expect(t.settled[0].outcome).toBe('replied');
    });

    it('r5 · a goodbye after «gracias» leaves at once', async () => {
      const t = setup({ stage: stageOf('order'), messages: [inbound('Muchas gracias')], aiResults: [says('¡Listo Ana, feliz noche!')] });
      await t.service.execute(row);
      expect(sentText(t)).toBe('¡Listo Ana, feliz noche!');
    });

    it('r5 · after an order really created the customer reads what was saved', async () => {
      const turn = async (text: string) => {
        const t = setup({
          stage: stageOf('order'),
          messages,
          aiResults: [calls('order__create', ITEMS), says(text)],
          toolOutcome: { status: 'done', record_id: 801, noted: true, receipt: { kind: 'order', number: 'ORD-801', total: 42000 } },
        });
        await t.service.execute(row);
        return sentText(t);
      };
      expect(await turn('Listo, ya lo pasé a cocina.')).toBe('Tu pedido ORD-801 quedó creado.\nTotal: $42.000');
      expect(await turn('Tu pedido ORD-801 quedó creado. Total: $24.000')).toBe('Tu pedido ORD-801 quedó creado.\nTotal: $42.000');
    });

    it('told once, the AI creates it and the customer reads the real one', async () => {
      const t = setup({
        stage: stageOf('order'),
        messages,
        aiResults: [says(FALSE_CLOSINGS[0]), calls('order__create', ITEMS), says('¡Gracias por tu compra! Llega en 40 minutos.')],
        toolOutcome: { status: 'done', record_id: 801, noted: true, receipt: { kind: 'order', number: 'ORD-801', total: 20000 } },
      });
      await t.service.execute(row);
      expect(t.ai.run.mock.calls[1][0].messages.at(-1).content).toContain('NO se envió');
      expect(sentText(t)).toBe('Tu pedido ORD-801 quedó creado.\nTotal: $20.000');
      expect(t.settled[0].outcome).toBe('replied');
    });

    // Review r7 (M1): they only sound like information, or end in a question.
    it.each([
      'Perfecto, Ana. Le pagas los $42.000 al domiciliario cuando llegue.',
      'Gracias, Ana. Te avisaremos cuando salga.',
      'Ya lo registré. ¿Con salsas?',
      'Listo Ana, ya está en cocina.',
    ])('r7 · the customer gave their data · «%s» goes to a person', async (text) => {
      const t = setup({
        stage: stageOf('order'),
        messages: [
          inbound('Hola'),
          outbound('¿Me das tu nombre, dirección, pedido y forma de pago?'),
          inbound('Ana, calle 5 # 10-20, 2 hamburguesas dobles, efectivo'),
        ],
        aiResults: [says(text), says(text)],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(2);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
    });

    // Review r9 (M1): the question about a datum does not undo it, and «gracias» does not end it.
    describe('r9 · told as made next to a question, and the goodbye after it', () => {
      const GIVEN = [
        inbound('Hola'),
        outbound('¿Me das tu nombre, dirección, pedido y forma de pago?'),
        inbound('Ana, calle 5 # 10-20, 2 hamburguesas dobles, efectivo'),
      ];
      const turn = async (messages: unknown[], text: string, on_close?: 'order') => {
        const t = setup({
          stage: makeStage({ tools: ORDER, ...(on_close && { on_close }) }),
          messages,
          aiResults: [says(text), says(text)],
          toolOutcome: { status: 'done', record_id: 31 },
        });
        await t.service.execute(row);
        return t;
      };

      it.each([
        ['order', 'Ya tienes tu pedido registrado. ¿Con cuánto vas a pagar?'],
        [undefined, 'Ya tienes tu pedido registrado. ¿Con cuánto vas a pagar?'],
        ['order', 'Ya tienes tu cita reservada. ¿Cuál es tu correo?'],
        [undefined, 'Ya hice tu pedido, Ana. ¿Con cuánto pagas?'],
      ] as const)('«Al terminar» %s · «%s» never reaches the customer', async (close, text) => {
        const t = await turn(GIVEN, text, close);
        expect(t.ai.run).toHaveBeenCalledTimes(2);
        expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
        expect(t.settled[0].outcome).toBe('handoff');
      });

      it('«Gracias» with nothing created goes to a person', async () => {
        const t = await turn([...GIVEN, outbound('¿Cuál es el apto?'), inbound('Gracias')], '¡Con gusto, Ana!', 'order');
        expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
        expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
      });

      it('unless a person of the store already wrote, or it was another day', async () => {
        const person = { ...outbound('Ya te lo llevo yo, Ana'), sent_by_user_id: 9 };
        expect(sentText(await turn([...GIVEN, person, inbound('Gracias')], '¡Con gusto, Ana!', 'order'))).toBe('¡Con gusto, Ana!');
        const old = [...GIVEN, outbound('¿Cuál es el apto?')].map((m) => ({ ...m, created_at: new Date(Date.now() - 3 * 86_400_000) }));
        expect(sentText(await turn([...old, { ...inbound('Gracias'), created_at: new Date() }], '¡Con gusto, Ana!', 'order'))).toBe('¡Con gusto, Ana!');
      });
    });

    it('told once, the AI asks for what is missing: the chat stays with it', async () => {
      const t = setup({
        stage: stageOf('order'),
        aiResults: [says(FALSE_CLOSINGS[1]), says('¿Cuál es tu dirección de entrega?')],
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe('¿Cuál es tu dirección de entrega?');
    });

    it.each(['La hamburguesa cuesta $18.000.', 'Abrimos de lunes a sábado de 8 a 6.'])('«%s» leaves at once', async (text) => {
      const t = setup({ stage: stageOf('order'), aiResults: [says(text)] });
      await t.service.execute(row);
      expect(sentText(t)).toBe(text);
      expect(t.ai.run).toHaveBeenCalledTimes(1);
    });

    it('without the hand-off tool the customer reads that a person confirms and the team gets a note', async () => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.order.create'), on_close: 'order' }),
        aiResults: [says(FALSE_CLOSINGS[0]), says(FALSE_CLOSINGS[0])],
      });
      await t.service.execute(row);
      expect(sentText(t)).toContain('te confirma por este chat');
      expect(t.conversations.addSystemNote).toHaveBeenCalledTimes(1);
    });

    it('the message of the hand-off does not say it either', async () => {
      const t = setup({
        stage: stageOf('handoff'),
        aiResults: [calls('whatsapp__handoff', { summary: 'Ana', customer_message: FALSE_CLOSINGS[0] })],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(JSON.parse(t.tools.call.mock.calls[0][0].rawArgs).customer_message).toContain('te confirma por este chat');
    });
  });

  describe('review r6 M1: nothing recent, real or waiting opens the gate', () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const SAVED_ORDER = {
      order_number: 'ORD-2026-0001',
      grand_total: 36000,
      created_at: minutesAgo(5),
      state: 'created',
      notes: 'Entrega: Domicilio\nDirección: Calle 10 # 5-20\nContacto: Ana · 3001112233\nMedio de pago: efectivo',
      internal_notes: null,
      order_items: [{ product_name: 'Hamburguesa clásica', quantity: 2, notes: null }],
    };
    const TOMORROW = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const SAVED_BOOKING = {
      id: 50,
      booking_number: 'BKG-50',
      date: new Date(TOMORROW),
      start_time: '15:00',
      status: 'confirmed',
      created_at: minutesAgo(5),
      product: { name: 'Corte de cabello' },
    };
    const CHANGE = 'Mejor que sean 3 y agrega una gaseosa';
    /** The AI insists with the same text: it must end in a person, never in the chat. */
    const insists = async (text: string, over: Partial<Parameters<typeof setup>[0]> = {}) => {
      const t = setup({
        stage: makeStage({ tools: ORDER, on_close: 'order' }),
        orders: [SAVED_ORDER],
        messages: [inbound(CHANGE)],
        aiResults: [says(text), says(text)],
        toolOutcome: { status: 'done', record_id: 31 },
        ...over,
      });
      await t.service.execute(row);
      return t;
    };

    it('r15 M1 · DINERO: the order of the chat carries its balance, without looking it up', async () => {
      const t = await insists('¡Gracias, Ana! Ya recibimos tu pago.', { messages: [inbound('Ya te transferí, te envío el comprobante')] });
      expect(t.prisma.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ payments: expect.anything(), refunds: expect.anything(), remaining_balance: true, payment_form: true }),
        }),
      );
      expect(sentText(t) ?? '').not.toContain('recibimos tu pago');
      expect(t.ai.run.mock.calls[1][0].messages.at(-1).content).toContain('no tiene ese pago registrado');
    });

    it('r15 M1 · DINERO: with the payment saved it may say so', async () => {
      const text = 'Ya recibimos tu pago, Ana.';
      const paid = { ...SAVED_ORDER, payment_form: '1', remaining_balance: 0, payments: [{ id: 1, state: 'succeeded', amount: 36000 }], refunds: [] };
      const t = await insists(text, { orders: [paid], messages: [inbound('¿les llegó el pago?')] });
      expect(sentText(t)).toBe(text);
    });

    it('r24 M1 · DINERO: the AI reads the state and what is left to pay, and a paid order is not charged again', async () => {
      const owed = { ...SAVED_ORDER, payment_form: '2', remaining_balance: 36000, payments: [], refunds: [] };
      const paid = { ...SAVED_ORDER, payment_form: '1', remaining_balance: 0, payments: [{ id: 1, state: 'succeeded', amount: 36000 }], refunds: [] };
      const prompt = (t: ReturnType<typeof setup>) => JSON.stringify(t.ai.run.mock.calls[0][0].messages);
      const messages = [inbound('¿cuánto debo?')];
      const charged = await insists('Son $36.000.', { orders: [owed], messages });
      expect(prompt(charged)).toMatch(/ORD-2026-0001[^\n]*total \$36\.000, por pagar \$36\.000/);
      expect(sentText(charged)).toBe('Son $36.000.');
      const again = await insists('Son $36.000.', { orders: [paid], messages });
      expect(prompt(again)).toMatch(/ORD-2026-0001[^\n]*total \$36\.000, pagado/);
      expect(sentText(again)).toBeUndefined();
    });

    it('r24 m1 · DINERO: a price that is not the one of the catalog is written again', async () => {
      const double = {
        id: 8, name: 'Hamburguesa doble', sku: null, base_price: '21000', product_type: 'prepared', requires_booking: false, is_combo: false, pricing_type: 'unit', price_unit_quantity: 1,
        track_inventory: false, is_on_sale: false, sale_price: null, product_tax_assignments: [], product_variants: [], product_categories: [], stock_levels: [],
      };
      const over = { orders: [], products: [double], messages: [inbound('¿me haces precio por 3 hamburguesas dobles?')] };
      const t = await insists('', { ...over, aiResults: [says('Por ser tú te las dejo a $20.000.'), says('Cada una cuesta $21.000.')] });
      expect(t.ai.run.mock.calls[1][0].messages.at(-1).content).toContain('no es el del catálogo');
      expect(sentText(t)).toBe('Cada una cuesta $21.000.');
      const allowed = 'Te las dejo a $20.000.';
      const byStore = await insists(allowed, { ...over, messages: [inbound('hola'), { ...outbound('Hoy las dobles a $20.000'), sent_by_user_id: 4 }, inbound('¿me haces precio por 3 hamburguesas dobles?')] });
      expect(sentText(byStore)).toBe(allowed);
    });
    const reachesPerson = (t: ReturnType<typeof setup>, text: string) => {
      expect(t.ai.run).toHaveBeenCalledTimes(2);
      expect(t.ai.run.mock.calls[1][0].messages.at(-1).content).toContain('NO se envió');
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.tools.call).toHaveBeenCalledTimes(1);
      const args = JSON.parse(t.tools.call.mock.calls[0][0].rawArgs);
      expect(args.customer_message).toContain('te confirma por este chat');
      expect(args.customer_message).not.toContain(text);
      expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
      return args;
    };

    const NINE = [
      '¡Listo! Ya lo cambié a 3 hamburguesas.',
      'Listo Ana, te agregué la gaseosa.',
      'Listo, cambiamos la dirección a la Calle 5 # 10-20.',
      'Listo, lo cancelé.',
      'Tu pedido fue cancelado.',
      'Tu pedido ORD-2026-0001 quedó actualizado con 3 hamburguesas.',
      '¡Listo! Lo despachamos ya mismo.',
      '¡Listo! Ya está todo, lo despachamos ya mismo.',
      '¡Con gusto, Ana! Son 3 hamburguesas y una gaseosa.',
    ];

    it.each((['order', 'handoff', undefined] as const).flatMap((close) => NINE.map((text) => [String(close), close, text] as const)))(
      '«Al terminar» %s · order of 5 minutes ago · %s%s',
      async (_name, close, text) => {
        const args = reachesPerson(await insists(text, { stage: makeStage({ tools: ORDER, ...(close && { on_close: close }) }) }), text);
        // The person reads what was asked and which order is alive.
        expect(args.summary).toContain(CHANGE);
        expect(args.summary).toContain('ORD-2026-0001');
      },
    );

    describe('r18 M1 · the customer who comes back orders like a new one', () => {
      const YESTERDAY = minutesAgo(24 * 60);
      const PAID = { ...SAVED_ORDER, created_at: YESTERDAY, state: 'processing', payment_form: '1', remaining_balance: 0, payments: [{ id: 1, state: 'succeeded', amount: 36000 }], refunds: [] };
      const WANTS = 'Hola, quiero 2 hamburguesas dobles';
      const at = (message: ReturnType<typeof inbound>, minutes: number) => ({ ...message, created_at: minutesAgo(minutes) });
      const ANSWER = '¡Claro, Ana! 2 hamburguesas dobles son $42.000. ¿Me regalas tu dirección y método de pago?';
      const BEFORE: Record<string, Partial<Parameters<typeof setup>[0]>> = {
        'an order of yesterday, paid': { orders: [PAID] },
        'an order that was sent': { orders: [{ ...PAID, state: 'shipped' }] },
        'an order of an hour ago': { orders: [{ ...PAID, created_at: minutesAgo(60) }] },
        'a booking of next week': { orders: [], bookings: [SAVED_BOOKING] },
      };
      const CASES = Object.keys(BEFORE).flatMap((name) => (['order', undefined] as const).map((close) => [name, String(close), close] as const));

      it.each(CASES)('%s · «Al terminar» %s · it leaves the first time', async (name, _close, close) => {
        const t = await insists(ANSWER, { ...BEFORE[name], messages: [inbound(WANTS)], stage: makeStage({ tools: ORDER, ...(close && { on_close: close }) }) });
        expect(t.ai.run).toHaveBeenCalledTimes(1);
        expect(sentText(t)).toBe(ANSWER);
      });

      it.each(CASES)('%s · «Al terminar» %s · a false confirmation is stopped, and the AI is told to ask', async (name, _close, close) => {
        const t = setup({
          ...BEFORE[name],
          stage: makeStage({ tools: ORDER, ...(close && { on_close: close }) }),
          messages: [inbound(WANTS)],
          aiResults: [says('¡Listo! Tu pedido quedó confirmado.'), says('Listo, 2 hamburguesas dobles por $42.000. ¿Cuál es tu dirección?')],
        });
        await t.service.execute(row);
        const told = t.ai.run.mock.calls[1][0].messages.at(-1).content;
        expect(told).toContain('no pases el chat');
        expect(told).not.toContain('Lo guardado es');
        expect(sentText(t)).toContain('¿Cuál es tu dirección?');
      });

      it('half an hour: one alike, just made, is still the same one', async () => {
        reachesPerson(await insists('Listo, 3 hamburguesas clásicas. ¿Algo más?', { messages: [inbound('quiero 3 hamburguesas clásicas')] }), '3 hamburguesas');
      });

      it('what it changes is read from the whole talk', async () => {
        const talk = (...first: any[]) => [...first, outbound('¿Cuál es la dirección?'), inbound('Calle 8 # 1-2')].map((message, i, all) => at(message, all.length - i));
        const text = 'Listo, Calle 8 # 1-2. ¿Cómo vas a pagar?';
        reachesPerson(await insists(text, { orders: [PAID], messages: talk(inbound('cambia la dirección de mi pedido')) }), text);
        expect(sentText(await insists(text, { orders: [PAID], messages: talk(inbound(WANTS)) }))).toBe(text);
      });

      it('what was said before the order was made does not count', async () => {
        const messages = [at(inbound(WANTS), 24 * 60 + 5), at(inbound('mejor que sean 3'), 1)];
        const text = 'Listo, son 3. ¿Algo más?';
        reachesPerson(await insists(text, { orders: [PAID], messages }), text);
      });
    });

    it.each(['Listo, lo cancelé. ¿Algo más?', 'Listo, te agregué la gaseosa. ¿La quieres fría?', 'Cambio realizado. Una persona te confirma.'])(
      'a question or a person next to it does not open it: «%s»',
      async (text) => void reachesPerson(await insists(text), text),
    );

    it.each(['¡Listo! Lo despachamos ya mismo.', 'Listo, llega en 40 minutos.', 'Tu pedido ORD-2026-0001 llega en 40 minutos.', '¡Con gusto, Ana!'])(
      'a second order is never taken for made: «%s»',
      async (text) => void reachesPerson(await insists(text, { messages: [inbound('Quiero otro: una pizza para mi mamá')] }), text),
    );

    it('a change answered by the AI with the hand-off reaches a person with the live order', async () => {
      const t = setup({
        stage: makeStage({ tools: ORDER, on_close: 'order' }),
        orders: [SAVED_ORDER],
        messages: [inbound(CHANGE)],
        aiResults: [says(NINE[0]), calls('whatsapp__handoff', { summary: 'Quiere 3', customer_message: NINE[0] })],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      const args = JSON.parse(t.tools.call.mock.calls[0][0].rawArgs);
      expect(args.customer_message).not.toContain('cambié');
      expect(args.summary).toContain('ORD-2026-0001');
    });

    it.each([
      ['Gracias', '¡Con gusto, Ana! Gracias por tu compra.'],
      ['¿Cuánto se demora?', 'Tu pedido llega en 40 minutos.'],
      ['¿En qué va mi pedido?', 'Tu pedido ORD-2026-0001 está registrado: 2 hamburguesas para la Calle 10 # 5-20. Total $36.000.'],
      ['¿Qué precio tiene la gaseosa?', 'La gaseosa cuesta $4.000.'],
    ])('«%s» → «%s» tells it as it is saved and leaves at once', async (asked, text) => {
      const t = await insists(text, { messages: [inbound(asked)] });
      expect(t.ai.run).toHaveBeenCalledTimes(1);
      expect(sentText(t)).toBe(text);
    });

    it('another quantity with its price is a change nobody made (review r7 M2)', async () => {
      const text = 'Claro, las 3 valen $63.000, pagas al recibir.';
      reachesPerson(await insists(text, { messages: [inbound('Mejor que sean 3')] }), text);
    });

    it.each([
      'Listo, te la moví para las 4 p. m.',
      'Tu cita BKG-50 queda a las 4 pm.',
      'Listo Ana, nos vemos a las 4.',
      // Review r7 (M2): they only sound like information.
      'A las 4 te atendemos, Ana.',
      'Claro, a las 4 hay cupo, te esperamos.',
    ])(
      'a booking moved only with words: «%s»',
      async (text) => {
        const t = await insists(text, {
          stage: makeStage({ tools: ORDER, on_close: 'booking' }),
          orders: [],
          bookings: [SAVED_BOOKING],
          messages: [inbound('Mejor a las 4')],
        });
        expect(reachesPerson(t, text).summary).toContain('BKG-50');
      },
    );

    it('a booking really moved is told by the system', async () => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.booking.reschedule'), on_close: 'booking' }),
        publisherPermissions: ['store:reservations:update'],
        bookings: [SAVED_BOOKING],
        messages: [inbound('Mejor a las 4')],
        aiResults: [
          calls('booking__reschedule', { booking_id: 50, date: TOMORROW, start_time: '16:00', end_time: '17:00' }),
          says('Listo, te la moví para las 5.'),
        ],
        toolOutcome: { status: 'done', record_id: 50, data: { rescheduled: true } },
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe(`Tu reserva BKG-50 quedó para el ${TOMORROW} 16:00.`);
    });

    it.each(['¡Listo! Ya está todo, lo despachamos ya mismo.', 'Te esperamos mañana.', 'La hamburguesa cuesta $18.000.', ''])(
      'with an approval waiting the customer reads that a person confirms, never «%s»',
      async (text) => {
        const t = setup({
          stage: makeStage({ tools: [{ capability: 'vendix.order.create', mode: 'ask' }, ...auto('vendix.whatsapp.handoff')], on_close: 'order' }),
          aiResults: [calls('order__create', ITEMS), says(text)],
          toolOutcome: { status: 'pending_approval', call_key: 'k' },
        });
        await t.service.execute(row);
        expect(sentText(t)).toBe('¡Gracias! Ya tenemos tus datos. Una persona de la tienda revisa el pedido y te confirma por este chat.');
      },
    );

    // Review r16 (M1): it is judged as the customer reads it, whoever wrote each word.
    describe('a template', () => {
      const send = async (text: string, values: Record<string, string>, over: Parameters<typeof setup>[0] = {}) => {
        const template: AgentTemplate = {
          name: 'aviso',
          language: 'es_CO',
          design: { name: 'aviso', language: 'es_CO', category: 'UTILITY', body: { text }, buttons: [] } as unknown as AgentTemplate['design'],
          fields: Object.keys(values).map((key) => ({ key, label: key, example: '', value: '' })),
        };
        const t = setup({
          stage: makeStage({ tools: [...ORDER, ...auto('vendix.whatsapp.reply_template')], on_close: 'order' }),
          templates: [template],
          messages: [inbound('Hola')],
          aiResults: [calls('whatsapp__reply_template', { template: 'aviso', language: 'es_CO', values }), says('¿Qué deseas pedir?')],
          toolOutcome: { status: 'done', record_id: 950 },
          ...over,
        });
        await t.service.execute(row);
        return t;
      };

      it.each<[string, Record<string, string>]>([
        ['Hola {{1}}, envíanos en un solo mensaje: Nombre, Teléfono, Dirección, Barrio, Pedido y Método de pago', { 'body.0': 'Ana' }],
        ['Para tomar tu pedido envíanos: ✅ Nombre ✅ Teléfono ✅ Dirección', {}],
        ['Para tomar tu pedido necesitamos los siguientes datos: 1. Nombre 2. Dirección 3. Teléfono', {}],
        ['Gracias, {{1}}. Me falta: - Dirección - Teléfono - Medio de pago', { 'body.0': 'Ana' }],
        ['Para agendar tu cita necesito: - Nombre completo - Correo - Hora', {}],
      ])('that asks for the data leaves · «%s»', async (text, values) => {
        for (const asked of ['Hola', 'Buenas, quiero 2 hamburguesas']) {
          const t = await send(text, values, { messages: [inbound(asked)] });
          expect(t.settled[0]).toMatchObject({ outcome: 'replied', reason: 'template_sent' });
        }
      });

      const CONFIRMED = '¡Gracias, {{1}}! Tu pedido quedó confirmado. Te avisamos cuando salga.';
      const ON_ITS_WAY = 'Hola {{1}}, tu pedido va en camino.';
      const PAYMENT = 'Hola {{1}}, recibimos tu pago. ¡Gracias!';
      const ANA = { 'body.0': 'Ana' };
      const gave = [inbound('Ana Pérez, Calle 5 # 10-20, 2 hamburguesas dobles, pago en efectivo')];
      const sending = calls('whatsapp__reply_template', { template: 'aviso', language: 'es_CO', values: ANA });

      it.each([CONFIRMED, ON_ITS_WAY, PAYMENT])('whose fixed text gives for done what nobody made does not leave, and a person follows · «%s»', async (text) => {
        const t = await send(text, ANA, { messages: gave, aiResults: [sending, sending] });
        const called = t.tools.call.mock.calls.map(([call]: any[]) => call.tool.capability.key);
        expect(called).toEqual(['vendix.whatsapp.handoff']);
        expect(JSON.parse(t.tools.call.mock.calls[0][0].rawArgs).customer_message).toContain('Una persona de la tienda');
        expect(t.settled[0]).toMatchObject({ outcome: 'handoff' });
      });

      it('…nor is the sale lost when the AI then says nothing', async () => {
        const t = await send(CONFIRMED, ANA, { messages: gave, aiResults: [sending, says('')] });
        expect(t.settled[0]).toMatchObject({ outcome: 'handoff', reason: 'closing_failed' });
      });

      it('…and the AI is told to create the order first: then the confirmation leaves', async () => {
        const t = await send(CONFIRMED, ANA, {
          messages: gave,
          aiResults: [sending, calls('order__create', ITEMS), sending],
          toolOutcomes: [
            { status: 'done', record_id: 9, data: {}, receipt: { kind: 'order', number: 'ORD-2026-0009', total: 36000, lines: [{ name: 'Hamburguesa', quantity: 2 }] } },
            { status: 'done', record_id: 950 },
          ],
        });
        expect(t.tools.recordRefused).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('créalo ahora con la herramienta') }));
        expect(t.settled[0]).toMatchObject({ outcome: 'replied', reason: 'template_sent', message_id: 950 });
      });

      it('an order of an earlier turn proves it, with what is saved', async () => {
        const asks = { messages: [inbound('¿cómo va mi pedido?')] };
        const reasonOf = async (text: string, order: Record<string, unknown>) => (await send(text, ANA, { ...asks, orders: [{ ...SAVED_ORDER, ...order }] })).settled[0].reason;
        const paid = { remaining_balance: 0, payments: [{ id: 1, state: 'succeeded', amount: 36000 }] };
        expect(await reasonOf(CONFIRMED, {})).toBe('template_sent');
        expect(await reasonOf(ON_ITS_WAY, { state: 'shipped' })).toBe('template_sent');
        expect(await reasonOf(ON_ITS_WAY, {})).not.toBe('template_sent');
        expect(await reasonOf(PAYMENT, {})).not.toBe('template_sent');
        expect(await reasonOf(PAYMENT, paid)).toBe('template_sent');
      });

      it.each(['Tu pedido ya está pagado', 'Tu pedido quedó confirmado', 'Ya estás en la lista de entregas', 'en camino'])(
        'with «%s» written by the AI does not leave',
        async (value) => {
          const t = await send('Hola {{1}}. {{2}}', { 'body.0': 'Ana', 'body.1': value });
          expect(t.tools.call).not.toHaveBeenCalled();
          expect(t.tools.recordRefused).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('NO se envió') }));
          expect(sentText(t)).toBe('¿Qué deseas pedir?');
        },
      );

      it('DINERO · the amount or the number it fills in has to be the saved one', async () => {
        const fill = (number: string, amount: string) =>
          send('Tu pedido {{1}} tiene un total de {{2}}.', { 'body.0': number, 'body.1': amount }, { orders: [SAVED_ORDER] });
        expect((await fill('ORD-2026-0001', '$36.000')).settled[0].reason).toBe('template_sent');
        expect((await fill('ORD-2026-0001', '$99.000')).tools.call).not.toHaveBeenCalled();
        expect((await fill('ORD-2026-0999', '$36.000')).tools.call).not.toHaveBeenCalled();
      });

      it('the price of a product it fills in is not the total of the order', async () => {
        const t = await send('La {{1}} cuesta {{2}}.', { 'body.0': 'gaseosa', 'body.1': '$4.000' }, { orders: [SAVED_ORDER], messages: [inbound('¿Cuánto vale la gaseosa?')] });
        expect(t.settled[0].reason).toBe('template_sent');
      });
    });

    // Review r19 (M1): «ya tenemos tus datos» only when the customer wrote them.
    describe('the notice says what is true of their data', () => {
      const MADE_UP = 'Tu pedido quedó confirmado.';
      const handedOver = async (on_close: 'order' | 'handoff' | undefined, ...messages: any[]) => {
        const t = await insists(MADE_UP, { stage: makeStage({ tools: ORDER, ...(on_close && { on_close }) }), orders: [], messages });
        return JSON.parse(t.tools.call.mock.calls[0][0].rawArgs) as { summary: string; customer_message: string };
      };

      it.each(['order', 'handoff', undefined] as const)('with «Al terminar» %s', async (on_close) => {
        for (const asked of ['Hola', 'Hola, quiero hacer un pedido', '¿Cuánto vale el domicilio?', 'Quiero 2 hamburguesas']) {
          const args = await handedOver(on_close, inbound(asked));
          expect(args.customer_message).toBe('¡Gracias! Una persona de la tienda revisa tu solicitud y te confirma por este chat.');
          expect(args.summary).not.toContain('no pudo crear');
          expect(args.summary).toContain(asked);
        }
        // Without it, a change nobody made is not a lost sale: the neutral text and its own note.
        if (!on_close) return;
        const given = await handedOver(on_close, inbound('Ana Pérez, Calle 5 # 10-20, 2 hamburguesas dobles, pago en efectivo'));
        expect(given.customer_message).toContain('Ya tenemos tus datos. Una persona de la tienda revisa el pedido');
        expect(given.summary).toContain('La IA no pudo crear el pedido');
      });

      it('given in several messages', async () => {
        const args = await handedOver('order', inbound('Quiero 2 hamburguesas'), outbound('¿Cuál es tu dirección?'), inbound('Calle 8 # 1-2'));
        expect(args.customer_message).toContain('Ya tenemos tus datos');
      });

      it('asking for everything at once leaves at the first try', async () => {
        const text = 'Para tomar tu pedido necesito: 1. Nombre 2. Teléfono 3. Lo que quieres y cantidades 4. Dirección y barrio 5. Medio de pago';
        const t = await insists(text, { orders: [], messages: [inbound('Hola, quiero hacer un pedido')] });
        expect(t.ai.run).toHaveBeenCalledTimes(1);
        expect(sentText(t)).toBe(text);
      });
    });

    // Review r20 (M1): the list of products was not sent and the chat went to a person.
    describe.each(['order', undefined] as const)('the list of what it found, with «Al terminar» %s', (on_close) => {
      const LIST = '\n1. Hamburguesa Doble - $21.000\n2. Hamburguesa Sencilla - $15.000\n¿Cuál prefieres?';
      const over = { stage: makeStage({ tools: ORDER, ...(on_close && { on_close }) }), orders: [], messages: [inbound('¿Tienen hamburguesas?')] };

      it.each(['Encontré estas opciones:', 'Encontré estas hamburguesas:'])('«%s» is sent at the first try', async (opening) => {
        const t = await insists(opening + LIST, over);
        expect(t.ai.run).toHaveBeenCalledTimes(1);
        expect(sentText(t)).toBe(opening + LIST);
        expect(t.tools.call).not.toHaveBeenCalled();
        expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
      });

      it('one after the other, when the first try was not true', async () => {
        const t = await insists('', { ...over, aiResults: [says(`Encontré estas opciones y tu pedido quedó creado.${LIST}`), says(`Encontré estas hamburguesas:${LIST}`)] });
        expect(sentText(t)).toBe(`Encontré estas hamburguesas:${LIST}`);
        expect(t.tools.call).not.toHaveBeenCalled();
        expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
      });
    });

    it('r20 · the correction quotes the sentence that was stopped', async () => {
      const messages = [inbound('Quiero 2 hamburguesas')];
      const t = await insists('Con gusto, Ana. Van tus hamburguesas para allá. ¿Algo más?', { orders: [], messages });
      const note = t.ai.run.mock.calls[1][0].messages.at(-1).content;
      expect(note).toContain('NO se envió');
      expect(note).toContain('«Van tus hamburguesas para allá.»');
      expect(note).not.toContain('Con gusto');
    });

    it('the note says it when the notice could not leave', async () => {
      const t = setup({ aiResults: [says('Tu pedido quedó creado.'), says('Tu pedido quedó creado.')], sentId: null });
      await t.service.execute(row);
      expect(t.conversations.addSystemNote).toHaveBeenLastCalledWith(31, expect.stringContaining('no se pudo enviar'));
      expect(t.conversations.addSystemNote.mock.calls.flat().join(' ')).not.toContain('ya sabe');
    });
  });

  it('an order that waits for approval is never told as created', async () => {
    const t = setup({
      stage: makeStage({
        tools: [{ capability: 'vendix.order.create', mode: 'ask' }, ...auto('vendix.whatsapp.handoff')],
        on_close: 'order',
      }),
      aiResults: [calls('order__create', ITEMS), says('Tu pedido quedó creado.')],
      toolOutcome: { status: 'pending_approval', call_key: 'k' },
    });
    await t.service.execute(row);
    expect(sentText(t)).toContain('Una persona de la tienda revisa el pedido');
  });

  describe('the summary of the order (review r14)', () => {
    const SUMMARY = 'Resumen de tu pedido:\n- 2 x Hamburguesa doble: $42.000\n\nTotal: $42.000';
    const KEPT = 'Resumen de tu pedido:\n- 2 x Hamburguesa doble: $42.000\nTotal: $42.000';
    const gave = [inbound('Ana Pérez, Calle 5 # 10-20, 2 hamburguesas dobles, pago en efectivo')];
    const handedOver = (t: ReturnType<typeof setup>) => JSON.parse(t.tools.call.mock.calls.at(-1)[0].rawArgs).customer_message as string;

    it.each(['order', 'booking', 'quotation', 'handoff', undefined] as const)('with «Al terminar» %s, «¿Confirmas?» leaves at once and waits for the «sí»', async (on_close) => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.order.create', 'vendix.whatsapp.handoff'), ...(on_close && { on_close }) }),
        messages: gave,
        aiResults: [says(`${SUMMARY}\n¿Confirmas?`)],
      });
      await t.service.execute(row);
      expect(sentText(t)).toBe(`${SUMMARY}\n¿Confirmas?`);
      expect(t.ai.run).toHaveBeenCalledTimes(1);
      expect(t.tools.call).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
    });

    it('no correction pushes the AI to create it before the «sí» the owner asks for', async () => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.order.create', 'vendix.whatsapp.handoff'), on_close: 'order' }),
        messages: gave,
        aiResults: [says('Tu pedido quedó confirmado.'), says(`${SUMMARY}\n¿Confirmas?`)],
      });
      await t.service.execute(row);
      const [first, second] = t.ai.run.mock.calls.map(([input]: any[]) => input.messages);
      expect(first[0].content).toContain('espera su «sí»');
      expect(second.at(-1).content).toContain('espera su «sí»');
      expect(t.tools.call).not.toHaveBeenCalled();
    });

    it('the notice of the hand-off goes after the summary, when the AI insists', async () => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.whatsapp.handoff'), on_close: 'handoff' }),
        messages: gave,
        aiResults: [says(`${SUMMARY}\n\nTu pedido quedó confirmado.`), says('Tu pedido quedó confirmado.')],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(handedOver(t)).toMatch(/^Resumen de tu pedido:\n- 2 x Hamburguesa doble: \$42\.000\nTotal: \$42\.000\n\n¡Gracias! .*Una persona de la tienda/);
      expect(handedOver(t)).not.toContain('confirmado');
    });

    it.each([
      ['in its message', '', `${SUMMARY}\n\nTu pedido quedó confirmado.`],
      ['next to the call', `${SUMMARY}`, ''],
    ])('…and when the AI asks for the hand-off with the summary %s', async (_name, content, customer_message) => {
      const t = setup({
        stage: makeStage({ tools: auto('vendix.whatsapp.handoff'), on_close: 'handoff' }),
        messages: gave,
        aiResults: [{ ...calls('whatsapp__handoff', { summary: 'Ana quiere 2 hamburguesas', customer_message }), content }],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(handedOver(t).startsWith(`${KEPT}\n\n¡Gracias!`)).toBe(true);
    });

    it('a summary that does not fit loses lines, never the notice', async () => {
      const long = Array.from({ length: 60 }, (_, i) => `- ${i + 1} x Hamburguesa doble sin cebolla`).join('\n');
      const t = setup({
        stage: makeStage({ tools: auto('vendix.whatsapp.handoff'), on_close: 'handoff' }),
        messages: gave,
        aiResults: [{ ...calls('whatsapp__handoff', { summary: 'x', customer_message: '' }), content: `Resumen de tu pedido:\n${long}` }],
        toolOutcome: { status: 'done', record_id: 31 },
      });
      await t.service.execute(row);
      expect(handedOver(t).length).toBeLessThanOrEqual(1000);
      expect(handedOver(t)).toMatch(/te confirma por este chat\.$/);
    });
  });

  it('the hand-off the AI asks for never tells the customer something untrue', async () => {
    const t = setup({
      stage: makeStage({ tools: auto('vendix.whatsapp.handoff'), on_close: 'handoff' }),
      aiResults: [
        calls('whatsapp__handoff', { summary: 'Ana quiere 2 hamburguesas', customer_message: 'Tu pedido quedó confirmado.' }),
      ],
      toolOutcome: { status: 'done', record_id: 31 },
    });
    await t.service.execute(row);
    const args = JSON.parse(t.tools.call.mock.calls[0][0].rawArgs);
    expect(args.summary).toBe('Ana quiere 2 hamburguesas');
    expect(args.customer_message).toContain('Una persona de la tienda');
    expect(t.settled[0].outcome).toBe('handoff');
  });

  describe('templates', () => {
    const TEMPLATE: AgentTemplate = {
      name: 'saludo_pedido',
      language: 'es_CO',
      design: {
        name: 'saludo_pedido',
        language: 'es_CO',
        category: 'UTILITY',
        body: { text: 'Hola {{1}}, envíanos nombre, dirección y pedido.' },
        buttons: [],
      } as unknown as AgentTemplate['design'],
      fields: [{ key: 'body.0', label: 'Variable 1', example: 'María', value: '' }],
    };
    const stage = makeStage({ tools: auto('vendix.whatsapp.reply_template') });
    const answer = (values: Record<string, string>) =>
      calls('whatsapp__reply_template', { template: 'saludo_pedido', language: 'es_CO', values });

    it('the template is the reply of the turn and counts against the cap', async () => {
      const t = setup({
        stage,
        templates: [TEMPLATE],
        aiResults: [answer({ 'body.0': 'Ana' })],
        toolOutcome: { status: 'done', record_id: 950 },
      });
      await t.service.execute(row);
      expect(t.ai.run.mock.calls[0][0].messages[0].content).toContain('saludo_pedido');
      expect(t.agentState.claimReply).toHaveBeenCalledWith(5, 31, 3);
      expect(JSON.parse(t.tools.call.mock.calls[0][0].rawArgs)).toEqual({
        template: 'saludo_pedido',
        language: 'es_CO',
        values: { 'body.0': 'Ana' },
      });
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'replied', reason: 'template_sent', message_id: 950 });
    });

    it('with the 24 hours over only a template goes out', async () => {
      const sent = setup({
        stage,
        templates: [TEMPLATE],
        windowOpen: [false],
        aiResults: [answer({ 'body.0': 'Ana' })],
        toolOutcome: { status: 'done', record_id: 950 },
      });
      await sent.service.execute(row);
      expect(sent.settled[0].reason).toBe('template_sent');

      const text = setup({ stage, templates: [TEMPLATE], windowOpen: [false] });
      await text.service.execute(row);
      expect(text.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(text.settled[0].outcome).toBe('window_closed');

      const none = setup({ stage, windowOpen: [false] });
      await none.service.execute(row);
      expect(none.ai.run).not.toHaveBeenCalled();
      expect(none.settled[0].outcome).toBe('window_closed');
    });

    it('a variable without text is asked to the AI and nothing leaves', async () => {
      const t = setup({ stage, templates: [TEMPLATE], aiResults: [answer({}), says('Hola, ¿qué deseas pedir?')] });
      await t.service.execute(row);
      expect(t.tools.call).not.toHaveBeenCalled();
      expect(t.tools.recordRefused).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('body.0') }));
      expect(sentText(t)).toBe('Hola, ¿qué deseas pedir?');
    });

    it('a template that did not leave gives its reply back', async () => {
      const t = setup({
        stage,
        templates: [TEMPLATE],
        aiResults: [answer({ 'body.0': 'Ana' }), says('Hola Ana, ¿qué deseas pedir?')],
        toolOutcome: { status: 'failed', error: 'x' },
      });
      await t.service.execute(row);
      expect(t.agentState.releaseReply).toHaveBeenCalledTimes(1);
      expect(sentText(t)).toBe('Hola Ana, ¿qué deseas pedir?');
    });

    it('without approved templates the tool is not offered', async () => {
      const t = setup({ stage });
      await t.service.execute(row);
      expect(t.ai.run.mock.calls[0][0].tools).toBeUndefined();
    });

    it('review r21 (M5): reply_template in ask mode ends the turn cleanly without handoff or free-text double send', async () => {
      const askStage = makeStage({ tools: [{ capability: 'vendix.whatsapp.reply_template', mode: 'ask' }] });
      const t = setup({
        stage: askStage,
        templates: [TEMPLATE],
        aiResults: [answer({ 'body.0': 'Ana' }), says('Una persona confirmará.')],
        toolOutcome: { status: 'pending_approval', call_key: 'k1' },
      });
      await t.service.execute(row);
      expect(t.ai.run).toHaveBeenCalledTimes(1);
      expect(t.conversations.sendAutomatic).not.toHaveBeenCalled();
      expect(t.agentState.claimReply).not.toHaveBeenCalled();
      expect(t.settled[0]).toMatchObject({ outcome: 'no_reply', reason: 'template_pending_approval' });
    });

    it('review r22 (m5): what was created is told even if the template waits for approval', async () => {
      const askStage = makeStage({
        tools: [...auto('vendix.order.create'), { capability: 'vendix.whatsapp.reply_template', mode: 'ask' }],
        on_close: 'order',
      });
      const t = setup({
        stage: askStage,
        templates: [TEMPLATE],
        aiResults: [calls('order__create', { items: [{ product_id: 1, quantity: 2 }] }), answer({ 'body.0': 'Ana' })],
        toolOutcomes: [
          { status: 'done', record_id: 801, noted: true, receipt: { kind: 'order', number: 'ORD-801', total: 20000 } },
          { status: 'pending_approval', call_key: 'k1' },
        ],
      });
      await t.service.execute(row);
      expect(t.tools.call).toHaveBeenCalledTimes(2);
      expect(t.conversations.sendAutomatic).toHaveBeenCalledTimes(1);
      expect(sentText(t)).toContain('ORD-801');
      expect(t.settled[0]).toMatchObject({ outcome: 'replied' });
    });

    it('review r21 (M7): reply_template honors tool.fixed for template and language', async () => {
      const fixedStage = makeStage({
        tools: [{ capability: 'vendix.whatsapp.reply_template', mode: 'auto', fixed: { template: 'saludo_pedido', language: 'es_CO' } }],
      });
      const t = setup({
        stage: fixedStage,
        templates: [TEMPLATE],
        aiResults: [calls('whatsapp__reply_template', { values: { 'body.0': 'Ana' } })],
        toolOutcome: { status: 'done', record_id: 951 },
      });
      await t.service.execute(row);
      expect(t.tools.call).toHaveBeenCalledTimes(1);
      expect(JSON.parse(t.tools.call.mock.calls[0][0].rawArgs)).toEqual({
        template: 'saludo_pedido',
        language: 'es_CO',
        values: { 'body.0': 'Ana' },
      });
      expect(t.settled[0]).toMatchObject({ outcome: 'replied', reason: 'template_sent', message_id: 951 });
    });

    it('review r21 (m2): reply_template can still run when max_tool_calls is spent outside the 24h window', async () => {
      const cappedStage = makeStage({
        max_tool_calls: 1,
        tools: [...auto('vendix.catalog.search_products'), ...auto('vendix.whatsapp.reply_template')],
      });
      const t = setup({
        stage: cappedStage,
        templates: [TEMPLATE],
        windowOpen: [false],
        aiResults: [
          calls('catalog__search_products', { query: 'hamburguesa' }),
          answer({ 'body.0': 'Ana' }),
        ],
        toolOutcome: { status: 'done', record_id: 952, data: { products: [] } },
      });
      await t.service.execute(row);
      expect(t.settled[0]).toMatchObject({ outcome: 'replied', reason: 'template_sent', message_id: 952 });
    });
  });
});
