/**
 * E6: one task of the person over several turns, with the real loop, registry,
 * plan hook, objectives and sessions. Only the provider, the business tools and
 * the SQL transport are synthetic. No database, no AI spend.
 */
import { RequestContextService } from '../common/context/request-context.service';
import { VexiPlanStateService } from '../domains/store/vexi/vexi-plan-state.service';
import { AIAgentService, ONE_QUESTION_ROUND_RULE } from './ai-agent.service';
import type {
  AIMessage,
  AIResponse,
  AIStreamChunk,
  AIToolCall,
} from './interfaces/ai-provider.interface';
import { AgentDurableSessionService } from './tasks/agent-durable-session.service';
import { AgentObjectiveRepository } from './tasks/agent-objective.repository';
import { AgentTaskContextService } from './tasks/agent-task-context.service';
import { TASK_MEMORY_SCOPE } from './tasks/agent-task-memory';
import { ObjectiveMemoryDatabase } from './tasks/testing/objective-memory-db';
import { AIToolRegistry } from './tools/ai-tool-registry';
import { createPlanningTools } from './tools/domains/planning.tools';
import type { RegisteredTool } from './tools/interfaces/tool.interface';

const owner = (store_id: number) => ({
  store_id,
  organization_id: store_id * 10,
  user_id: store_id + 1,
  permissions: ['read', 'costs'],
  roles: ['owner'],
  is_super_admin: false,
  is_owner: true,
});
const STORE = owner(11);
let sequence = 0;
const call = (
  name: string,
  args: Record<string, unknown> = {},
): AIToolCall => ({
  id: `c${++sequence}`,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});
const READ = 'list_receivables';
const COSTS = 'list_payables';
const DOUBTS = [
  {
    question: '¿Queso es el rallado o el bloque?',
    options: ['Rallado', 'Bloque'],
  },
  { question: '¿La harina es de trigo o de maíz?' },
];

function setup() {
  const db = new ObjectiveMemoryDatabase();
  const repo = new AgentObjectiveRepository(db.prisma);
  const sessions = new AgentDurableSessionService(
    repo,
    new AgentTaskContextService(repo),
  );
  const plans = new VexiPlanStateService(db.prisma as never, repo);
  const registry = new AIToolRegistry({} as never);
  const state = { cheese: 100 };
  const read = jest.fn(async () => JSON.stringify({ cheese: state.cheese }));
  const costs = jest.fn(async () => JSON.stringify({ cost: 7 }));
  const propose = jest.fn(async () => JSON.stringify({ proposed: true }));
  const tool = (
    name: string,
    handler: RegisteredTool['handler'],
    permission = 'read',
  ): RegisteredTool => ({
    name,
    domain: 'records',
    description: 'Consulta sintética',
    readOnly: true,
    requiredPermissions: [permission],
    parameters: { type: 'object', properties: { id: { type: 'number' } } },
    handler,
  });
  registry.registerMany([
    ...createPlanningTools(),
    tool(READ, read),
    tool(COSTS, costs, 'costs'),
    tool('propose_write_batch', propose),
  ]);
  type Step = AIToolCall[] | string;
  let steps: Array<Step | (() => Promise<Step>)> = [];
  let sent: AIMessage[][] = [];
  const answer = async (messages: AIMessage[]): Promise<AIResponse> => {
    sent.push(structuredClone(messages));
    const next = steps.shift() ?? 'Listo.';
    const step = typeof next === 'function' ? await next() : next;
    return {
      success: true,
      content: typeof step === 'string' ? step : '',
      tool_calls: typeof step === 'string' ? undefined : step,
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    };
  };
  const agent = new AIAgentService(
    {
      chat: answer,
      // The chat always sends an `app_key`: same loop, stricter clock.
      run: (_key: string, _variables: unknown, messages: AIMessage[]) =>
        answer(messages),
      supportsAgentStreaming: async () => false,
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
  const seeded = new Set<number>();
  /** One message of the person and everything the model does with it. */
  const turn = (
    message: string,
    model: typeof steps,
    options: {
      context?: typeof STORE;
      continuation?: boolean;
      app_key?: string;
      stop?: () => boolean;
    } = {},
  ) => {
    const context = options.context ?? STORE;
    return RequestContextService.runIsolated(context, async () => {
      const conversation = context.store_id;
      if (!seeded.has(conversation)) db.seedConversation(conversation, context);
      seeded.add(conversation);
      steps = [...model];
      sent = [];
      const session = (await sessions.open(conversation, 'vex', message, {
        humanMessage: options.continuation ? undefined : message,
        continuation: options.continuation,
      }))!;
      const chunks: AIStreamChunk[] = [];
      const stream = agent.runAgentStream({
        goal: message,
        agent_key: 'vex',
        conversation_id: conversation,
        max_iterations: 12,
        timeout_ms: 10000,
        ...(options.app_key ? { app_key: options.app_key } : {}),
        ...(options.stop ? { shouldAbort: async () => options.stop!() } : {}),
        durable: session,
        plan: plans.createHook(conversation, session),
      });
      let n = await stream.next();
      for (; !n.done; n = await stream.next()) chunks.push(n.value);
      return {
        frames: chunks.map((c) => c.type),
        objective: session.objective_id,
        text: chunks
          .filter((c) => c.type === 'text')
          .map((c) => c.content)
          .join(''),
        result: n.value,
        sent,
        first: JSON.stringify(sent[0]),
        tools: (sent.at(-1) ?? [])
          .filter((m) => m.role === 'tool')
          .map((m) => String(m.content)),
      };
    });
  };
  /** The person answered and the turn ended before it could save anything. */
  const stopped = (message: string) =>
    RequestContextService.runIsolated(STORE, async () => {
      const session = (await sessions.open(STORE.store_id, 'vex', message, {
        humanMessage: message,
      }))!;
      await session.close();
      return session.objective_id;
    });
  return { db, repo, state, read, costs, propose, turn, stopped };
}

afterEach(() => jest.restoreAllMocks());

describe('E6: a long task with one round of questions', () => {
  it('asks everything at once without a plan, and the answer keeps what was read', async () => {
    const f = setup();
    const first = await f.turn('Crea estas 5 recetas', [
      [call(READ, { id: 1 }), call(COSTS)],
      [call('ask_user', { questions: DOUBTS })],
    ]);
    expect(first.text).toBe(
      'Para seguir necesito que me aclares esto:\n\n1. ¿Queso es el rallado o el bloque? (Rallado / Bloque)\n2. ¿La harina es de trigo o de maíz?',
    );
    expect(first.result.awaiting_input).toBe(true);
    expect(first.first).toContain(
      JSON.stringify(ONE_QUESTION_ROUND_RULE).slice(1, -1),
    );

    const second = await f.turn('1 el rallado, 2 de trigo', [
      [call('propose_write_batch', { id: 1 })],
      'Revisa la tarjeta.',
    ]);
    // A message of the person still opens its own objective and budget.
    expect(second.objective).not.toBe(first.objective);
    expect(second.first).toContain('LO QUE YA CONSULTASTE EN ESTA TAREA');
    expect(second.first).toContain('cheese');
    expect(second.first).toContain('¿La harina es de trigo o de maíz?');
    // Read again exactly once, right before the card; unchanged, so it goes out.
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.costs).toHaveBeenCalledTimes(2);
    expect(f.propose).toHaveBeenCalledTimes(1);
  });

  it('if something changed meanwhile, the card waits for the new numbers', async () => {
    const f = setup();
    await f.turn('Sube el queso 8 %', [
      [call(READ)],
      [call('ask_user', { question: '¿Redondeo a 100?' })],
    ]);
    f.state.cheese = 250;
    const second = await f.turn('sí', [
      [call('propose_write_batch', { id: 108 })],
      [call('propose_write_batch', { id: 270 })],
      'Revisa la tarjeta.',
    ]);
    expect(second.tools[0]).toContain('TASK_DATA_CHANGED');
    expect(second.tools[0]).toContain('250');
    expect(f.propose).toHaveBeenCalledTimes(1);
    expect(f.propose.mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 270 })]),
    );
  });

  it('does not ask again what it already asked', async () => {
    const f = setup();
    await f.turn('Crea la receta', [[call('ask_user', { questions: DOUBTS })]]);
    const second = await f.turn('rallado y trigo', [
      [call('ask_user', { questions: [DOUBTS[0]] })],
      'Listo, uso el rallado.',
    ]);
    expect(second.text).toBe('Listo, uso el rallado.');
    expect(second.tools[0]).toContain('Eso ya lo preguntaste');
  });

  it('a different request starts clean', async () => {
    const f = setup();
    await f.turn('¿Quién me debe?', [[call(READ)], 'Te debe Juan.']);
    const second = await f.turn('¿Y cuánto vendí ayer?', ['Vendiste 3.']);
    expect(second.first).not.toContain('LO QUE YA CONSULTASTE');
    const third = await f.turn('sigue', ['Sigo.']);
    expect(third.first).not.toContain('LO QUE YA CONSULTASTE');
  });

  it('«sigue» and an automatic continuation keep what was read', async () => {
    for (const next of ['sigue', '']) {
      const f = setup();
      const first = await f.turn('Revisa la cartera', [
        [call(READ)],
        'Voy por la mitad.',
      ]);
      const second = await f.turn(next, ['Terminé.'], {
        continuation: !next,
      });
      expect(second.first).toContain('LO QUE YA CONSULTASTE');
      expect(second.objective === first.objective).toBe(!next);
    }
  });

  it('«Detener» right after answering and then «sigue» keeps it all', async () => {
    const f = setup();
    await f.turn('Crea estas 5 recetas', [
      [call(READ, { id: 1 })],
      [call('ask_user', { questions: DOUBTS })],
    ]);
    const stopped = await f.stopped('1 el rallado, 2 de trigo');
    const third = await f.turn('sigue', ['Sigo.']);
    expect(third.objective).not.toBe(stopped);
    expect(third.first).toContain('cheese');
    expect(third.first).toContain('¿La harina es de trigo o de maíz?');
  });

  it('«Detener» in the middle of a turn keeps what that turn had read', async () => {
    const f = setup();
    let stop = false;
    const first = await f.turn(
      'Revisa la cartera',
      [
        [call(READ, { id: 1 })],
        async () => {
          stop = true;
          return [call(COSTS)];
        },
      ],
      { stop: () => stop },
    );
    expect(first.result.aborted).toBe(true);
    const second = await f.turn('sigue', ['Sigo.']);
    expect(second.first).toContain('LO QUE YA CONSULTASTE');
    expect(second.first).toContain('cheese');
  });

  it('after a round of questions, says to ignore the memory if the person asks for something else', async () => {
    const f = setup();
    await f.turn('Crea la receta', [
      [call(READ)],
      [call('ask_user', { questions: DOUBTS })],
    ]);
    const second = await f.turn('mejor dime cuánto vendí ayer', [
      'Vendiste 3.',
    ]);
    const memory = second.sent[0].find((m) =>
      String(m.content).includes('LO QUE YA CONSULTASTE'),
    );
    expect(String(memory?.content).startsWith(TASK_MEMORY_SCOPE)).toBe(true);
    // Nor does it come back later as if it were the same task.
    const third = await f.turn('¿y la semana pasada?', ['Vendiste 20.']);
    expect(third.first).not.toContain('LO QUE YA CONSULTASTE');
  });

  it('a repeated read in the same turn does not reach the database again', async () => {
    const f = setup();
    const { tools } = await f.turn('Revisa', [
      [call(READ, { id: 1 })],
      [call(READ, { id: 1 }), call(READ, { id: 2 })],
      [call(READ, { id: 1 }), call(READ, { id: 2 })],
      'Listo.',
    ]);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(tools).toHaveLength(5);
    expect(tools.every((t) => t.includes('cheese'))).toBe(true);
  });

  it('never crosses stores nor shows what the person can no longer see', async () => {
    const f = setup();
    const questions = { questions: DOUBTS };
    await f.turn('Revisa', [
      [call(READ), call(COSTS)],
      [call('ask_user', questions)],
    ]);
    const other = await f.turn('rallado', ['Hola.'], { context: owner(22) });
    expect(other.first).not.toContain('cheese');
    const narrowed = await f.turn('rallado', ['Sigo.'], {
      context: { ...STORE, permissions: ['read'] },
    });
    expect(narrowed.first).toContain('cheese');
    expect(narrowed.first).not.toContain('\\"cost\\"');
  });

  it('a write after the reading voids it, but not the questions', async () => {
    const f = setup();
    const first = await f.turn('Revisa', [
      [call(READ)],
      [call('ask_user', { questions: DOUBTS })],
    ]);
    jest
      .spyOn(f.repo, 'listEffects')
      .mockResolvedValue([
        { status: 'applied', updated_at: new Date(Date.now() + 1000) },
      ] as never);
    const second = await f.turn('rallado', ['Sigo.']);
    expect(first.objective).toBeTruthy();
    expect(second.first).not.toContain('LO QUE YA CONSULTASTE');
    expect(second.first).toContain('LO QUE YA PREGUNTASTE');
  });

  it('without its memory the turn still answers', async () => {
    const f = setup();
    await f.turn('Revisa', [
      [call(READ)],
      [call('ask_user', { questions: DOUBTS })],
    ]);
    const stored = f.repo.latestInternalResult.bind(f.repo);
    jest
      .spyOn(f.repo, 'latestInternalResult')
      .mockImplementation(async (id, tool) => {
        if (tool === 'agent_task_memory') throw new Error('db');
        return stored(id, tool);
      });
    expect((await f.turn('rallado', ['Sigo.'])).text).toBe('Sigo.');
  });
});

describe('E6: the clock runs out with the plan open', () => {
  const PLAN = {
    goal: 'Revisar la cartera',
    deliverables: [
      {
        description: 'Cartera revisada',
        verification: { workflow_key: 'fixture', step_id: '1', inputs: {} },
      },
    ],
    steps: ['Leer cartera', 'Leer costos', 'Comparar'].map((title, i) => ({
      title,
      kind: 'verificacion',
      done_when: 'dato leído',
      expected_input: 'dato',
      expected_output: 'observación',
      candidate_tools: [READ],
      approval: 'none',
      verifier: 'fixture',
      depends_on: i ? [i] : [],
    })),
  };
  const CHAT = { app_key: 'vex_agent' };
  /** Never answers: only the turn's clock can end this call. */
  const hang = <T>(): Promise<T> => {
    jest.advanceTimersByTime(600_000);
    return new Promise<T>(() => undefined);
  };

  beforeEach(() =>
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    }),
  );
  afterEach(() => jest.useRealTimers());

  const resumes = async (
    f: ReturnType<typeof setup>,
    cut: Awaited<ReturnType<ReturnType<typeof setup>['turn']>>,
  ) => {
    expect(cut.result).toMatchObject({ success: true, plan_continue: true });
    expect(cut.frames.slice(-2)).toEqual(['plan_continue', 'done']);
    expect(cut.text).toBe('');
    expect(cut.result.objective?.semantic_status).toBe('partial');
    const next = await f.turn('', [[call(READ, { id: 2 })], 'Terminé.'], {
      ...CHAT,
      continuation: true,
    });
    expect(next.objective).toBe(cut.objective);
    // The chat renders it from here: same plan, still open.
    expect(f.db.objectives.get(next.objective)?.plan).toMatchObject({
      status: 'active',
      steps: expect.arrayContaining([
        expect.objectContaining({ title: 'Leer costos' }),
      ]),
    });
    expect(next.first).toContain('LO QUE YA CONSULTASTE');
    return next;
  };

  it('during a call to the model: goes on by itself with its plan and readings', async () => {
    const f = setup();
    const cut = await f.turn(
      'Revisa la cartera',
      [[call('propose_plan', PLAN)], [call(READ, { id: 1 })], () => hang()],
      CHAT,
    );
    await resumes(f, cut);
  });

  it('during a tool: the next turn may make that same read again', async () => {
    const f = setup();
    f.read
      .mockImplementationOnce(async () => JSON.stringify({ cheese: 1 }))
      .mockImplementationOnce(() => hang<string>());
    const cut = await f.turn(
      'Revisa la cartera',
      [
        [call('propose_plan', PLAN)],
        [call(READ, { id: 1 })],
        [call(READ, { id: 2 }), call(COSTS)],
      ],
      CHAT,
    );
    expect(f.costs).not.toHaveBeenCalled();
    expect(cut.frames).toContain('tool_result');
    const next = await resumes(f, cut);
    expect(f.read).toHaveBeenCalledTimes(3);
    expect(next.tools.at(-1)).toContain('cheese');
  });

  it('during a proposal: does not go on, the card may already exist', async () => {
    const f = setup();
    f.propose.mockImplementationOnce(() => hang<string>());
    const cut = await f.turn(
      'Revisa la cartera',
      [[call('propose_plan', PLAN)], [call('propose_write_batch', { id: 1 })]],
      CHAT,
    );
    expect(cut.result.plan_continue).toBeUndefined();
    expect(cut.text).not.toBe('');
  });

  it('without a plan it still tells the person, as before', async () => {
    const f = setup();
    const cut = await f.turn('Revisa', [[call(READ)], () => hang()], CHAT);
    expect(cut.result.plan_continue).toBeUndefined();
    expect(cut.text).toContain('Se me acabó el tiempo');
  });

  it('stops chaining when the task used all its time, and «sigue» still works', async () => {
    const f = setup();
    let turn = await f.turn(
      'Revisa la cartera',
      [[call('propose_plan', PLAN)], [call(READ, { id: 1 })], () => hang()],
      CHAT,
    );
    let chained = 0;
    while (turn.result.plan_continue && chained < 5) {
      chained++;
      turn = await f.turn('', [() => hang()], { ...CHAT, continuation: true });
    }
    expect(chained).toBe(2);
    expect(turn.text).toContain('Se me acabó el tiempo');
    const again = await f.turn('sigue', ['Sigo.'], CHAT);
    expect(again.text).toBe('Sigo.');
    expect(again.objective).not.toBe(turn.objective);
    expect(again.first).toContain('LO QUE YA CONSULTASTE');
  });
});
