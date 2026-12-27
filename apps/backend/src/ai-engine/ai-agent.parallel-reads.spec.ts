/**
 * E3: real loop, registry, scheduler and durable session; the provider and the
 * business tools are synthetic. No database, no AI spend.
 */
import { RequestContextService } from '../common/context/request-context.service';
import { AIAgentService } from './ai-agent.service';
import type {
  AIMessage,
  AIResponse,
  AIStreamChunk,
  AIToolCall,
} from './interfaces/ai-provider.interface';
import { AgentDurableSessionService } from './tasks/agent-durable-session.service';
import { AgentObjectiveRepository } from './tasks/agent-objective.repository';
import { AgentTaskContextService } from './tasks/agent-task-context.service';
import { ObjectiveMemoryDatabase } from './tasks/testing/objective-memory-db';
import { AIToolRegistry } from './tools/ai-tool-registry';
import type { RegisteredTool } from './tools/interfaces/tool.interface';
import { withReadMany } from './tools/read-many';
import {
  ToolSchedulerError,
  ToolSchedulerService,
} from './tools/tool-scheduler.service';

const owner = (store_id: number) => ({
  store_id,
  organization_id: store_id * 10,
  user_id: store_id + 1,
  permissions: ['read'],
  roles: ['owner'],
  is_super_admin: false,
  is_owner: true,
});
const STORE = owner(11);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
let sequence = 0;
const call = (
  name: string,
  args: Record<string, unknown> = {},
  id = `c${++sequence}`,
): AIToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});
const answer = (tool_calls?: AIToolCall[]): AIResponse => ({
  success: true,
  content: tool_calls ? '' : 'Consulté los registros.',
  tool_calls,
  usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
});

function setup(names: Record<string, Partial<RegisteredTool>>) {
  const db = new ObjectiveMemoryDatabase();
  const repo = new AgentObjectiveRepository(db.prisma);
  const sessions = new AgentDurableSessionService(
    repo,
    new AgentTaskContextService(repo),
  );
  const registry = new AIToolRegistry({} as never);
  registry.registerMany(
    withReadMany(
      Object.entries(names).map(([name, patch]) => ({
        name,
        domain: 'records',
        description: 'Consulta sintética',
        readOnly: true,
        requiredPermissions: ['read'],
        parameters: {
          type: 'object',
          properties: { order_id: { type: 'number' } },
        },
        ...patch,
      })),
    ),
  );
  const scheduler = new ToolSchedulerService();
  const queues = new Map<number, AIResponse[]>();
  const sent = new Map<number, AIMessage[][]>();
  const store = () =>
    RequestContextService.asyncLocalStorage.getStore()!.store_id!;
  const agent = new AIAgentService(
    {
      chat: async (messages: AIMessage[]) => {
        const id = store();
        sent.set(id, [...(sent.get(id) ?? []), structuredClone(messages)]);
        return queues.get(id)?.shift() ?? answer();
      },
    } as never,
    {} as never,
    registry,
    { emit: jest.fn() } as never,
    {} as never,
    {
      canUseAIFeature: async () => ({ allowed: true }),
      getAIFeatureConfig: async () => ({ tools_allowed: ['*'] }),
      consumeAIQuota: jest.fn().mockResolvedValue(undefined),
      checkExtraQuota: async () => ({ exceeded: false }),
      consumeExtraQuota: jest.fn(),
    } as never,
  );
  Object.assign(agent, { scheduler });
  const turn = (
    context: ReturnType<typeof owner>,
    calls: AIToolCall[],
    ...nextSteps: AIToolCall[][]
  ) =>
    RequestContextService.runIsolated(context, async () => {
      const conversation = context.store_id;
      db.seedConversation(conversation, context);
      queues.set(context.store_id, [
        answer(calls),
        ...nextSteps.map((step) => answer(step)),
        answer(),
      ]);
      const session = (await sessions.open(
        conversation,
        'vex',
        'Consulta registros existentes',
      ))!;
      const chunks: AIStreamChunk[] = [];
      const stream = agent.runAgentStream({
        goal: 'Consulta registros existentes, no crees nuevos.',
        agent_key: 'vex',
        conversation_id: conversation,
        max_iterations: 3 + nextSteps.length,
        timeout_ms: 10000,
        durable: session,
      });
      for (let n = await stream.next(); !n.done; n = await stream.next())
        chunks.push(n.value);
      const toolMessages = (sent.get(context.store_id)![1] ?? []).filter(
        (message) => message.role === 'tool',
      );
      return { chunks, toolMessages };
    });
  return { scheduler, turn };
}
const ids = (chunks: AIStreamChunk[], type: 'tool_call' | 'tool_result') =>
  chunks.filter((c) => c.type === type).map((c) => c.tool?.id);

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.AI_PARALLEL_READS_OBJECTIVE_CAP;
});

describe('mixed groups of calls in one step of the agent', () => {
  it('different audited reads run together; what follows keeps its turn', async () => {
    const log: string[] = [];
    let version = 1;
    const read = (name: string): Partial<RegisteredTool> => ({
      handler: async () => {
        log.push(`${name}>`);
        const seen = version;
        await tick();
        log.push(`<${name}`);
        return JSON.stringify({ seen });
      },
    });
    const { turn } = setup({
      list_orders: read('orders'),
      list_receivables: read('receivables'),
      list_payables: read('payables'),
      // Not in the audited list: it goes alone, and what it leaves is seen.
      get_store_settings: {
        handler: async () => {
          log.push('serial');
          version = 2;
          return '{}';
        },
      },
    });
    const calls = [
      call('list_orders'),
      call('list_receivables'),
      call('get_store_settings'),
      call('list_payables'),
      call('list_orders', { order_id: 2 }),
    ];
    const { chunks, toolMessages } = await turn(STORE, calls);
    expect(log).toEqual([
      'orders>',
      'receivables>',
      '<orders',
      '<receivables',
      'serial',
      'payables>',
      'orders>',
      '<payables',
      '<orders',
    ]);
    const order = calls.map((c) => c.id);
    // One frame per call, none repeated, answers in the order asked.
    expect(ids(chunks, 'tool_call')).toEqual(order);
    expect(ids(chunks, 'tool_result')).toEqual(order);
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(order);
    expect(toolMessages[0].content).toContain('"seen":1');
    expect(toolMessages[4].content).toContain('"seen":2');
  });

  it('the person sees both queries start before the first one answers', async () => {
    const { turn } = setup({
      list_orders: { handler: async () => '{}' },
      list_payables: { handler: async () => '{}' },
    });
    const { chunks } = await turn(STORE, [
      call('list_orders'),
      call('list_payables'),
    ]);
    const types = chunks
      .map((c) => c.type)
      .filter((t) => t === 'tool_call' || t === 'tool_result');
    expect(types).toEqual([
      'tool_call',
      'tool_call',
      'tool_result',
      'tool_result',
    ]);
  });

  it('a call with its own list goes alone: never more than three at once', async () => {
    let active = 0;
    let peak = 0;
    const handler = async () => {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return '{}';
    };
    const { turn } = setup({
      get_order: { handler },
      list_orders: { handler },
      list_payables: { handler },
    });
    await turn(STORE, [
      call('get_order', { order_ids: [1, 2, 3, 4, 5, 6] }),
      call('list_orders'),
      call('list_payables'),
    ]);
    expect(peak).toBe(3);
  });

  it('one failure does not take its siblings down', async () => {
    const { turn } = setup({
      list_orders: { handler: async () => '{"ok_orders":1}' },
      list_payables: {
        handler: async () => {
          throw new Error('boom');
        },
      },
      list_receivables: { handler: async () => '{"ok_receivables":1}' },
    });
    const { toolMessages } = await turn(STORE, [
      call('list_orders'),
      call('list_payables'),
      call('list_receivables'),
    ]);
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[0].content).toContain('ok_orders');
    expect(toolMessages[1].content).toContain('error');
    expect(toolMessages[2].content).toContain('ok_receivables');
  });

  it('if the scheduler refuses the group, the same calls run one by one', async () => {
    const handler = jest.fn(async () => '{"read":1}');
    const { turn, scheduler } = setup({
      list_orders: { handler },
      list_payables: { handler },
    });
    jest
      .spyOn(scheduler, 'executeBatch')
      .mockRejectedValue(new ToolSchedulerError('SCHEDULER_CONTEXT', 'x'));
    const calls = [call('list_orders'), call('list_payables')];
    const { chunks, toolMessages } = await turn(STORE, calls);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(ids(chunks, 'tool_call')).toEqual(calls.map((c) => c.id));
    expect(toolMessages.every((m) => String(m.content).includes('read'))).toBe(
      true,
    );
  });
});

describe('what is left open by an earlier step', () => {
  const steps = (first: AIToolCall): [AIToolCall[], AIToolCall[]] => [
    [first],
    [call('list_orders'), call('list_payables')],
  ];
  const probe = () => {
    let active = 0;
    let peak = 0;
    const handler = async () => {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return '{}';
    };
    return { handler, peak: () => peak };
  };

  it('a list with more rows does not turn the parallel reads off', async () => {
    const { handler, peak } = probe();
    const { turn } = setup({
      list_products: {
        handler: async () => '{"rows":[1],"truncated":true}',
      },
      list_orders: { handler },
      list_payables: { handler },
    });
    await turn(STORE, ...steps(call('list_products')));
    expect(peak()).toBe(2);
  });

  it('a real failure still does', async () => {
    const { handler, peak } = probe();
    const { turn } = setup({
      get_order: { handler: async () => '{"error":"No existe."}' },
      list_orders: { handler },
      list_payables: { handler },
    });
    await turn(STORE, ...steps(call('get_order', { order_id: 1 })));
    expect(peak()).toBe(1);
  });

  it('an announced step is always closed, even if the turn stops first', async () => {
    const { turn, scheduler } = setup({
      list_orders: {
        handler: async () =>
          '{"error":"Sin acceso.","status":"blocked","statusCode":403}',
      },
      list_payables: { handler: async () => '{}' },
    });
    jest
      .spyOn(scheduler, 'executeBatch')
      .mockRejectedValue(new ToolSchedulerError('SCHEDULER_CONTEXT', 'x'));
    const calls = [call('list_orders'), call('list_payables')];
    const { chunks } = await turn(STORE, calls);
    expect(ids(chunks, 'tool_call')).toEqual(calls.map((c) => c.id));
    expect(ids(chunks, 'tool_result')).toEqual(calls.map((c) => c.id));
  });
});

describe('two stores at the same time', () => {
  /** Connections asked for at the same time, as if the pool had no end. */
  function pool() {
    let used = 0;
    let peak = 0;
    return {
      query: async () => {
        peak = Math.max(peak, ++used);
        await tick();
        used--;
      },
      peak: () => peak,
    };
  }

  it('zero crossings, and the caps bound the connections', async () => {
    const db = pool();
    const perStore = new Map<number, number>();
    let active = 0;
    let peakAll = 0;
    let peakStore = 0;
    const crossings: unknown[] = [];
    const handler: NonNullable<RegisteredTool['handler']> = async (
      args,
      context,
    ) => {
      const id = context.store_id!;
      const live = () =>
        RequestContextService.asyncLocalStorage.getStore()?.store_id;
      if (live() !== id) crossings.push([id, live()]);
      perStore.set(id, (perStore.get(id) ?? 0) + 1);
      peakStore = Math.max(peakStore, perStore.get(id)!);
      peakAll = Math.max(peakAll, ++active);
      // A typical list: rows and count at once.
      await Promise.all([db.query(), db.query()]);
      if (live() !== id) crossings.push([id, live()]);
      active--;
      perStore.set(id, perStore.get(id)! - 1);
      return JSON.stringify({ owner_store: live(), order_id: args.order_id });
    };
    const { turn } = setup({
      list_orders: { handler },
      list_payables: { handler },
      list_receivables: { handler },
      get_order: { handler },
    });
    const calls = (store: number) => [
      ...Array.from({ length: 8 }, (_, i) =>
        call(
          ['list_orders', 'list_payables', 'list_receivables'][i % 3],
          { order_id: i },
          `s${store}_${i}`,
        ),
      ),
      call('get_order', { order_ids: [1, 2, 3, 4, 5] }, `s${store}_many`),
    ];
    const stores = [owner(11), owner(22)];
    const turns = await Promise.all(
      stores.map((context) => turn(context, calls(context.store_id))),
    );
    turns.forEach(({ toolMessages, chunks }, index) => {
      const mine = stores[index].store_id;
      const other = stores[1 - index].store_id;
      expect(toolMessages).toHaveLength(9);
      for (const message of toolMessages) {
        expect(message.tool_call_id).toMatch(new RegExp(`^s${mine}_`));
        expect(message.content).toContain(`"owner_store":${mine}`);
        expect(message.content).not.toContain(`"owner_store":${other}`);
      }
      expect(JSON.stringify(chunks)).not.toContain(`s${other}_`);
    });
    expect(crossings).toEqual([]);
    expect(peakStore).toBe(3);
    expect(peakAll).toBeLessThanOrEqual(6);
    // Six reads at most, whatever the 26 that were asked: 2 queries each here.
    expect(db.peak()).toBeLessThanOrEqual(12);
  });
});
