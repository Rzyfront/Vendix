import { AIChatService } from './ai-chat.service';
import {
  ChatTurnJournalService,
  TURN_BUSY_CODE,
  TURN_INTERRUPTED_CODE,
} from './chat-turn-journal.service';
import { RequestContextService } from '../../../common/context/request-context.service';

/** Shared store of both API processes, with the few commands the turn uses. */
class FakeRedis {
  readonly values = new Map<string, string>();
  readonly lists = new Map<string, string[]>();
  readonly sorted = new Map<string, Map<string, number>>();
  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async getdel(key: string) {
    const value = this.values.get(key) ?? null;
    this.values.delete(key);
    return value;
  }
  async set(key: string, value: string, ...options: Array<string | number>) {
    if (options.includes('NX') && this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }
  async exists(key: string) {
    return this.values.has(key) ? 1 : 0;
  }
  async del(...keys: string[]) {
    for (const key of keys) {
      this.values.delete(key);
      this.lists.delete(key);
      this.sorted.delete(key);
    }
    return keys.length;
  }
  async expire() {
    return 1;
  }
  async rpush(key: string, ...items: string[]) {
    const list = this.lists.get(key) ?? [];
    list.push(...items);
    this.lists.set(key, list);
    return list.length;
  }
  async lrange(key: string, start: number) {
    return (this.lists.get(key) ?? []).slice(start);
  }
  async zscore(key: string, member: string) {
    const score = this.sorted.get(key)?.get(member);
    return score === undefined ? null : String(score);
  }
  async zcount(key: string, min: number) {
    return [...(this.sorted.get(key)?.values() ?? [])].filter((s) => s >= min)
      .length;
  }
  async zadd(key: string, ...args: Array<string | number>) {
    const [score, member] = args.slice(-2) as [number, string];
    const set = this.sorted.get(key) ?? new Map<string, number>();
    set.set(member, score);
    this.sorted.set(key, set);
    return 1;
  }
  async zremrangebyscore() {
    return 0;
  }
  async zrevrange(key: string) {
    return [...(this.sorted.get(key) ?? [])]
      .sort((a, b) => b[1] - a[1])
      .map(([member]) => member);
  }
  async zrem(key: string, member: string) {
    this.sorted.get(key)?.delete(member);
    return 1;
  }
  /** Same decisions as the Lua scripts, told apart by their distinctive call. */
  async eval(script: string, _keys: number, key: string, ...args: string[]) {
    const owner = this.values.get(key);
    if (script.includes('cjson')) {
      if (!owner || JSON.parse(owner).stream_id !== args[0]) return 0;
      this.values.set(key, args[1]);
      return 1;
    }
    if (script.includes('"del"')) {
      if (owner === args[0]) this.values.delete(key);
      return 1;
    }
    if (owner && owner !== args[0]) {
      const stopped =
        script.includes('"exists"') && this.values.has(`${args[2]}${owner}`);
      if (!stopped) return 0;
      if (args[3] !== '1') return 2;
    }
    this.values.set(key, args[0]);
    return 1;
  }
}

const context = {
  store_id: 1,
  organization_id: 2,
  user_id: 3,
  is_super_admin: false,
  is_owner: false,
};
const scope = {
  store_id: 1,
  organization_id: 2,
  user_id: 3,
  conversation_id: 7,
};
type AnyFrame = {
  type: string;
  content?: string;
  error_code?: string;
  replay?: { sequence: number; from?: number };
};
const collect = async (stream: AsyncGenerator<unknown>) => {
  const frames: AnyFrame[] = [];
  for await (const frame of stream) frames.push(frame as AnyFrame);
  return frames;
};
const text = (frames: AnyFrame[]) =>
  frames.map((frame) => (frame.type === 'text' ? frame.content : '')).join('');
const redisOf = (redis: FakeRedis) => new ChatTurnJournalService(redis as never);

describe('ChatTurnJournalService', () => {
  const frame = (sequence: number, type: string, extra: object = {}) => ({
    type,
    ...extra,
    replay: { stream_id: 's', sequence },
  });

  it('resumes in the middle of merged text without repeating or losing a letter', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const turn = journal.open(scope, 's');
    expect(await turn.begin()).toBe(true);
    turn.append(frame(1, 'progress'));
    turn.append(frame(2, 'text', { content: 'uno ' }));
    turn.append(frame(3, 'text', { content: 'dos ' }));
    turn.append(frame(4, 'audio', { audio_base64: 'x' }));
    turn.append(frame(5, 'text', { content: 'tres' }));
    turn.append(frame(6, 'done'));
    await turn.finish();
    const frames = await collect(journal.follow('s', scope, 2));
    expect(text(frames)).toBe('dos tres');
    expect(frames[0].replay).toMatchObject({ from: 3 });
    expect(frames.at(-1)?.type).toBe('done');
    // Contiguous for the browser even with the audio left out.
    let cursor = 2;
    for (const item of frames) {
      expect(item.replay?.from).toBe(cursor + 1);
      cursor = item.replay!.sequence;
    }
  });

  it('never stores a confirmation token and marks the turn as waiting for approval', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const turn = journal.open(scope, 's');
    await turn.begin();
    turn.append(
      frame(1, 'tool_result', {
        tool: { id: 'x', summary: '{"confirmation_token":"secreto"}' },
      }),
    );
    turn.append(frame(2, 'done'));
    await turn.finish();
    expect(JSON.stringify([...redis.lists.values()])).not.toContain('secreto');
    expect(await journal.read(7, scope)).toMatchObject({
      status: 'needs_approval',
    });
  });

  it('allows one turn per conversation, and reads a dead process as interrupted', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const first = journal.open(scope, 'a');
    await first.begin();
    first.trackExecutor(() => ({ objective_id: 'o', lease_generation: 4 }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await journal.open(scope, 'b').begin()).toBe(false);
    // Its process died: the heartbeat lapses.
    redis.values.delete('vex:turn:alive:7');
    expect(await journal.read(7, scope)).toMatchObject({
      status: 'interrupted',
      error_code: TURN_INTERRUPTED_CODE,
    });
    expect((await collect(journal.follow('a', scope, 0))).at(-1)).toMatchObject(
      { type: 'error', error_code: TURN_INTERRUPTED_CODE },
    );
    const next = journal.open(scope, 'c');
    expect(await next.begin()).toBe(true);
    expect(next.orphan).toEqual({ objective_id: 'o', lease_generation: 4 });
    // The zombie can neither overwrite the new turn nor free its lock.
    await first.finish();
    expect(await journal.read(7, scope)).toMatchObject({
      stream_id: 'c',
      status: 'running',
    });
    await next.finish();
  });

  it('a stopped turn that is still closing is not taken for dead', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const first = journal.open(scope, 'a');
    await first.begin();
    first.trackExecutor(() => ({ objective_id: 'o', lease_generation: 4 }));
    await new Promise((resolve) => setImmediate(resolve));
    await journal.markStop(7, 'a');
    const next = journal.open(scope, 'b');
    let began = false;
    const beginning = next.begin().then((value) => (began = value));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(began).toBe(false);
    // It saves what it had and frees the conversation: nobody is fenced.
    await first.finish();
    await beginning;
    expect(began).toBe(true);
    expect(next.orphan).toBeUndefined();
    await next.finish();
  });

  it('a stopped turn that never closes is fenced, so the next message works', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const first = journal.open(scope, 'a');
    await first.begin();
    first.trackExecutor(() => ({ objective_id: 'o', lease_generation: 4 }));
    await new Promise((resolve) => setImmediate(resolve));
    await journal.markStop(7, 'a');
    jest.useFakeTimers();
    try {
      const next = journal.open(scope, 'b');
      const beginning = next.begin();
      await jest.advanceTimersByTimeAsync(9_000);
      expect(await beginning).toBe(true);
      expect(next.orphan).toEqual({ objective_id: 'o', lease_generation: 4 });
      await next.finish();
      await first.finish();
    } finally {
      jest.useRealTimers();
    }
  });

  it('hides the turn from any other person or store and forgets a deleted thread', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const turn = journal.open(scope, 's');
    await turn.begin();
    expect(await journal.read(7, { store_id: 1, user_id: 99 })).toBeNull();
    expect(await journal.read(7, { store_id: 9, user_id: 3 })).toBeNull();
    await journal.forget(7);
    expect(await journal.stopRequested(7, 's')).toBe(true);
    expect(await journal.listForUser(scope)).toEqual([]);
    await turn.finish();
  });

  it('stops announcing a turn once seen', async () => {
    const journal = redisOf(new FakeRedis());
    const turn = journal.open(scope, 's');
    await turn.begin();
    turn.append(frame(1, 'done'));
    await turn.finish();
    const [ended] = await journal.listForUser(scope);
    expect(ended.status).toBe('done');
    await journal.markSeen(ended);
    expect(await journal.listForUser(scope)).toEqual([]);
  });

  it('lets only one tab or device say the outcome aloud, and never once seen', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    const turn = journal.open(scope, 's');
    await turn.begin();
    expect(await journal.claimVoice((await journal.read(7, scope))!)).toBe(false);
    turn.append(frame(1, 'done'));
    await turn.finish();
    const ended = (await journal.read(7, scope))!;
    expect(await journal.claimVoice({ ...ended, seen: true })).toBe(false);
    expect(await journal.claimVoice(ended)).toBe(true);
    expect(await redisOf(redis).claimVoice(ended)).toBe(false);
  });

  it('without Redis the turn still runs', async () => {
    const broken = new Proxy(
      {},
      { get: () => () => Promise.reject(new Error('redis down')) },
    );
    const journal = new ChatTurnJournalService(broken as never);
    const turn = journal.open(scope, 's');
    expect(await turn.begin()).toBe(true);
    turn.append(frame(1, 'done'));
    await turn.finish();
    expect(await journal.isBusy(7)).toBe(false);
    expect(await journal.read(7, scope)).toBeNull();
  });
});

describe('Vex keeps working when the person leaves (two API processes)', () => {
  /** One API process; every process shares Redis and the database rows. */
  function processes() {
    const redis = new FakeRedis();
    const messages: Array<Record<string, any>> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const agent = jest.fn(async function* (params: {
      signal?: AbortSignal;
    }): AsyncGenerator<unknown, unknown> {
      yield { type: 'text', content: 'Revisé las ventas. ' };
      const cut = await Promise.race([
        gate.then(() => false),
        new Promise<boolean>((resolve) =>
          params.signal?.addEventListener('abort', () => resolve(true)),
        ),
      ]);
      if (cut)
        return { content: '', tools_used: [], total_tokens: 0, aborted: true };
      yield { type: 'text', content: 'Vendiste 3.' };
      yield { type: 'done' };
      return { content: 'x', tools_used: [], total_tokens: 1 };
    });
    const user = { state: 'active', locked_until: null as Date | null };
    const batches: Array<Record<string, any>> = [];
    const thread = { metadata: null as Record<string, unknown> | null };
    const releaseDeadExecutor = jest.fn().mockResolvedValue(true);
    const start = () => {
      const intents = {
        create: async (intent: object) => {
          const id = `stream-${Math.random()}`;
          await redis.set(`intent:${id}`, JSON.stringify(intent));
          return id;
        },
        consume: async (id: string) =>
          JSON.parse((await redis.getdel(`intent:${id}`)) ?? 'null'),
        isPending: async (id: string) =>
          (await redis.exists(`intent:${id}`)) === 1,
        claimBatchContinuation: async (_: number, id: string, by: string) => {
          if (await redis.exists(`claim:${id}`)) return false;
          await redis.set(`claim:${id}`, by);
          return true;
        },
        isBatchContinuationClaimed: async (_: number, id: string) =>
          (await redis.exists(`claim:${id}`)) === 1,
        releaseBatchContinuation: async (_: number, id: string) => {
          await redis.del(`claim:${id}`);
        },
        claimTurn: jest.fn(),
        isCurrentTurn: jest.fn().mockResolvedValue(true),
      };
      const prisma = {
        ai_conversations: {
          findFirst: jest.fn(async () => ({
            id: 7,
            store_id: 1,
            organization_id: 2,
            user_id: 3,
            title: 'Ventas',
            status: 'active',
            app_key: null,
            metadata: thread.metadata,
            messages: [...messages],
          })),
          findMany: jest.fn(async () => [{ id: 7, title: 'Ventas' }]),
          update: jest.fn().mockResolvedValue({}),
        },
        ai_agent_write_batches: {
          findFirst: jest.fn(
            async ({ where }: { where: { id: string } }) =>
              batches.find((batch) => batch.id === where.id) ?? null,
          ),
          findMany: jest.fn(async () => [...batches]),
        },
        ai_agent_objectives: {
          findMany: jest.fn(async () => [
            {
              conversation_id: 7,
              plan: {
                status: 'active',
                steps: ['done', 'in_progress', 'pending'].map((status) => ({
                  status,
                })),
              },
            },
          ]),
        },
        ai_messages: {
          findFirst: jest.fn(async () => messages.at(-1) ?? null),
          create: jest.fn(async ({ data }: { data: object }) => {
            const row = {
              id: messages.length + 1,
              created_at: new Date(),
              ...data,
            };
            messages.push(row);
            return row;
          }),
        },
      };
      const deps: unknown[] = [
        prisma,
        {
          ai_agents: { findUnique: jest.fn().mockResolvedValue(null) },
          users: { findUnique: jest.fn(async () => ({ ...user })) },
          user_roles: { findMany: jest.fn().mockResolvedValue([]) },
        },
        {
          getApplication: jest
            .fn()
            .mockResolvedValue({ metadata: { agent_enabled: true } }),
        },
        {},
        { runAgentStream: agent },
        {},
        { emit: jest.fn() },
        { buildSnapshot: jest.fn().mockResolvedValue({}) },
        intents,
        { registerTurn: jest.fn(), releaseTurn: jest.fn() },
        {},
        {
          getActive: jest.fn().mockResolvedValue(null),
          get: jest.fn().mockResolvedValue(null),
          createHook: jest.fn(),
          markCurrentChangeStep: jest.fn().mockResolvedValue(undefined),
        },
      ];
      const service = new (AIChatService as unknown as new (
        ...args: unknown[]
      ) => AIChatService)(...deps);
      Object.assign(service, {
        turnJournal: redisOf(redis),
        durableSessions: { releaseDeadExecutor, canContinue: jest.fn() },
      });
      jest
        .spyOn(service as never, 'durableTurnArgs')
        .mockResolvedValue({ messages: [], plan: {} } as never);
      jest
        .spyOn(service as never, 'assertVexTurnAccess')
        .mockResolvedValue(undefined as never);
      jest
        .spyOn(service as never, 'buildVexVariables')
        .mockResolvedValue({} as never);
      return service;
    };
    /** A Vex thread whose card was just approved and is being applied. */
    const approveCard = (id = 'b1') => {
      thread.metadata = { agent_key: 'vex' };
      const batch: Record<string, any> = {
        id,
        goal: 'Subir precios',
        status: 'executing',
        steps: [],
        summary: null,
        finished_at: null,
      };
      batches.push(batch);
      return batch;
    };
    return {
      redis,
      messages,
      release,
      agent,
      user,
      start,
      thread,
      releaseDeadExecutor,
      approveCard,
    };
  }
  /** The store's AI pool runs out: no new turn can be created. */
  const exhaustPool = (service: AIChatService) =>
    jest
      .spyOn(service as never, 'assertTurnAiPool')
      .mockRejectedValue(new Error('AI_POOL_001') as never);
  const STOPPED_NOTICE =
    'Avancé una parte y me detuve. Escribe «sigue» para continuar.';
  const inContext = <T>(run: () => Promise<T>) =>
    RequestContextService.run({ ...context }, run);
  const ask = (service: AIChatService) =>
    service.createStreamIntent(7, { content: '¿Cuánto vendí?' } as never);
  const until = async (ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 400; i++) {
      if (await ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timeout');
  };
  /** Opens the stream, reads the first text and leaves. */
  const openAndLeave = async (service: AIChatService, id: string) => {
    const client = new AbortController();
    const seen: AnyFrame[] = [];
    for await (const frame of service.sendMessageStream(7, id, client.signal)) {
      seen.push(frame as AnyFrame);
      if (frame.type === 'text') client.abort();
    }
    return seen;
  };

  it('leaves, comes back through the OTHER process and gets the rest live, once', async () => {
    const world = processes();
    const blue = world.start();
    const green = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      const seen = await openAndLeave(blue, id);
      expect(text(seen)).toBe('Revisé las ventas. ');
      expect(await green.getConversationWithTurn(7)).toMatchObject({
        turn: { stream_id: id, status: 'running' },
      });
      const cursor = seen.at(-1)!.replay!.sequence;
      const back = collect(
        green.sendMessageStream(7, id, undefined, { after_sequence: cursor }),
      );
      world.release();
      const rest = await back;
      expect(text(rest)).toBe('Vendiste 3.');
      expect(rest.at(-1)?.type).toBe('done');
      // Another tab, from the start: the whole answer, no repeated text.
      const whole = await collect(
        green.sendMessageStream(7, id, undefined, { after_sequence: 0 }),
      );
      expect(text(whole)).toBe('Revisé las ventas. Vendiste 3.');
      expect(world.agent).toHaveBeenCalledTimes(1);
      expect(world.messages.map((row) => row.role)).toEqual([
        'user',
        'assistant',
      ]);
      expect(world.messages[1].content).toBe('Revisé las ventas. Vendiste 3.');
      await until(
        async () =>
          (await green.getConversationWithTurn(7)).turn?.status === 'done',
      );
      expect(await green.listTurns()).toMatchObject([
        { conversation_id: 7, title: 'Ventas', status: 'done' },
      ]);
      await green.markTurnSeen(7, id);
      expect(await blue.listTurns()).toEqual([]);
    });
  });

  it('says the steps it knows while it works and one short summary when it ends', async () => {
    const world = processes();
    const blue = world.start();
    const green = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      await openAndLeave(blue, id);
      expect(await green.listTurns()).toMatchObject([
        { status: 'running', progress: { step: 2, total: 3 } },
      ]);
      expect(await green.claimTurnVoice(7, id, false)).toEqual({ text: null });
      world.release();
      await until(async () => (await green.listTurns())[0]?.status === 'done');
      expect((await green.listTurns())[0].progress).toBeUndefined();
      expect(await green.claimTurnVoice(7, 'otro', false)).toEqual({
        text: null,
      });
      expect(await green.claimTurnVoice(7, id, false)).toEqual({
        text: 'Listo. Revisé las ventas. Vendiste 3.',
      });
      expect(await blue.claimTurnVoice(7, id, false)).toEqual({ text: null });
    });
  });

  it('«Detener» from the other process stops it and keeps what it had', async () => {
    const world = processes();
    const blue = world.start();
    const green = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      await openAndLeave(blue, id);
      expect(await green.stopTurn(7, 'otro')).toMatchObject({ stopped: false });
      expect(await green.stopTurn(7, id)).toEqual({
        stopped: true,
        finished: true,
      });
      expect((await green.getConversationWithTurn(7)).turn?.status).toBe(
        'stopped',
      );
      expect(world.messages[1].content).toBe('Revisé las ventas. ');
      expect(await green.listTurns()).toEqual([]);
    });
  });

  it.each(['the same process', 'the other process'])(
    '«Detener» from %s while the turn is starting leaves no trace and spends nothing',
    async (from) => {
      const world = processes();
      const blue = world.start();
      const stopper = from === 'the same process' ? blue : world.start();
      await inContext(async () => {
        const id = await ask(blue);
        // The intent is consumed; the conversation is still being read.
        const read = blue.getConversation.bind(blue);
        let resume!: () => void;
        const held = new Promise<void>((resolve) => (resume = resolve));
        let reads = 0;
        jest
          .spyOn(blue, 'getConversation')
          .mockImplementation(async (conversationId) => {
            if (++reads === 2) await held;
            return read(conversationId);
          });
        const frames = collect(blue.sendMessageStream(7, id));
        await until(() => reads === 2);
        await stopper.stopTurn(7, id);
        resume();
        expect(text(await frames)).toBe('');
        expect(world.agent).not.toHaveBeenCalled();
        expect(world.messages).toEqual([]);
        expect(await blue.listTurns()).toEqual([]);
        // The conversation is free for the next message.
        await openAndLeave(blue, await ask(blue));
        expect(world.agent).toHaveBeenCalledTimes(1);
        world.release();
        await until(() => world.messages.length === 2);
      });
    },
  );

  it('a stream id never stops a turn of another conversation', async () => {
    const redis = new FakeRedis();
    const journal = redisOf(redis);
    await journal.markStop(8, 's');
    expect(await journal.stopRequested(7, 's')).toBe(false);
    expect(await journal.stopRequested(8, 's')).toBe(true);
  });

  it('refuses a second turn while the first works and leaves no trace of it', async () => {
    const world = processes();
    const blue = world.start();
    const green = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      const late = await ask(green);
      await openAndLeave(blue, id);
      await expect(ask(green)).rejects.toMatchObject({
        errorCode: TURN_BUSY_CODE,
      });
      // Both intents were created before either started.
      const frames = await collect(green.sendMessageStream(7, late));
      expect(frames.at(-1)).toMatchObject({
        type: 'error',
        error_code: TURN_BUSY_CODE,
      });
      expect(world.messages).toHaveLength(1);
      world.release();
      await until(() => world.messages.length === 2);
      expect(world.agent).toHaveBeenCalledTimes(1);
    });
  });

  it('a restart mid-turn reads as interrupted, is not re-run, and the retry frees the dead executor', async () => {
    const world = processes();
    const blue = world.start();
    const green = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      await openAndLeave(blue, id);
      const record = JSON.parse(world.redis.values.get('vex:turn:conv:7')!);
      record.executor = { objective_id: 'o', lease_generation: 2 };
      world.redis.values.set('vex:turn:conv:7', JSON.stringify(record));
      world.redis.values.delete('vex:turn:alive:7');
      expect(await green.getConversationWithTurn(7)).toMatchObject({
        turn: { status: 'interrupted', error_code: TURN_INTERRUPTED_CODE },
      });
      expect(world.agent).toHaveBeenCalledTimes(1);
      const retry = await ask(green);
      await openAndLeave(green, retry);
      expect(world.releaseDeadExecutor).toHaveBeenCalledWith({
        objective_id: 'o',
        lease_generation: 2,
      });
      world.release();
      await until(() => world.messages.some((row) => row.role === 'assistant'));
    });
  });

  it('stops with a clear text when the person loses access while it works', async () => {
    const world = processes();
    const blue = world.start();
    await inContext(async () => {
      const id = await ask(blue);
      await openAndLeave(blue, id);
      world.user.state = 'suspended';
      await until(() => world.messages.length === 2);
      expect(world.messages[1].content).toContain('tu acceso cambió');
      // Never announced as «Vex terminó».
      await until(
        async () => (await blue.listTurns())[0]?.status === 'failed',
      );
    });
  });

  it('starts on its own when the browser never opened the stream', async () => {
    const world = processes();
    const blue = world.start();
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      await inContext(async () => {
        const id = await ask(blue);
        await jest.advanceTimersByTimeAsync(4_100);
        expect(world.agent).toHaveBeenCalledTimes(1);
        world.release();
        await jest.advanceTimersByTimeAsync(1_000);
        expect(world.messages[1].content).toContain('Vendiste 3.');
        const late = await collect(blue.sendMessageStream(7, id));
        expect(text(late)).toBe('Revisé las ventas. Vendiste 3.');
        expect(world.agent).toHaveBeenCalledTimes(1);
      });
    } finally {
      jest.useRealTimers();
    }
  });

  describe('approving a card and leaving', () => {
    const decided = { batch_id: 'b1', conversation_id: 7 };
    const finish = (batch: Record<string, any>, status = 'applied') =>
      Object.assign(batch, { status, finished_at: new Date() });
    beforeEach(() =>
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }),
    );
    afterEach(() => jest.useRealTimers());

    it.each(['applied', 'rejected'])(
      'Vex goes on alone once the card is %s, once, and it is announced',
      async (status) => {
        const world = processes();
        const blue = world.start();
        const green = world.start();
        await inContext(async () => {
          const batch = world.approveCard();
          await blue.onVexBatchDecided(decided);
          // Still applying: the panel already shows Vex at work, everywhere.
          await jest.advanceTimersByTimeAsync(40_000);
          expect(world.agent).not.toHaveBeenCalled();
          expect(await green.listTurns()).toMatchObject([
            { conversation_id: 7, status: 'running' },
          ]);
          finish(batch, status);
          await jest.advanceTimersByTimeAsync(9_000);
          expect(world.agent).toHaveBeenCalledTimes(1);
          expect(await green.listTurns()).toMatchObject([
            { status: 'running' },
          ]);
          world.release();
          await jest.advanceTimersByTimeAsync(20_000);
          expect(world.agent).toHaveBeenCalledTimes(1);
          expect(world.messages).toHaveLength(1);
          expect(world.messages[0].metadata.continuation_batch_id).toBe('b1');
          expect(await green.listTurns()).toMatchObject([{ status: 'done' }]);
        });
      },
    );

    it('says so in the thread when the turn after the card cannot start', async () => {
      const world = processes();
      const blue = world.start();
      await inContext(async () => {
        const batch = world.approveCard();
        exhaustPool(blue);
        await blue.onVexBatchDecided(decided);
        finish(batch);
        await jest.advanceTimersByTimeAsync(40_000);
        expect(world.agent).not.toHaveBeenCalled();
        expect(world.messages.map((row) => row.content)).toEqual([
          STOPPED_NOTICE,
        ]);
        // It narrates nothing: the outcome of the card is still to be told.
        expect(
          world.messages[0].metadata?.continuation_batch_id,
        ).toBeUndefined();
      });
    });

    it('waits for the turn that was already running', async () => {
      const world = processes();
      const blue = world.start();
      await inContext(async () => {
        const batch = world.approveCard();
        await openAndLeave(blue, await ask(blue));
        await blue.onVexBatchDecided(decided);
        finish(batch);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(world.agent).toHaveBeenCalledTimes(1);
        world.release();
        await jest.advanceTimersByTimeAsync(10_000);
        expect(world.agent).toHaveBeenCalledTimes(2);
        expect(await blue.listTurns()).toMatchObject([{ status: 'done' }]);
      });
    });

    it('steps back when the browser is there and starts it, from any process', async () => {
      const world = processes();
      const blue = world.start();
      const green = world.start();
      await inContext(async () => {
        const batch = world.approveCard();
        await blue.onVexBatchDecided(decided);
        finish(batch);
        const id = await green.createStreamIntent(7, {
          continuation: 'approved',
          batch_id: 'b1',
        } as never);
        await openAndLeave(green, id);
        world.release();
        await jest.advanceTimersByTimeAsync(20_000);
        expect(world.agent).toHaveBeenCalledTimes(1);
        expect(world.messages).toHaveLength(1);
      });
    });

    it('two cards decided together get their turns one after the other', async () => {
      const world = processes();
      const blue = world.start();
      world.release();
      await inContext(async () => {
        finish(world.approveCard('b1'));
        finish(world.approveCard('b2'));
        await blue.onVexBatchDecided(decided);
        await blue.onVexBatchDecided({ ...decided, batch_id: 'b2' });
        await jest.advanceTimersByTimeAsync(30_000);
        expect(
          world.messages.map((row) => row.metadata.continuation_batch_id).sort(),
        ).toEqual(['b1', 'b2']);
      });
    });

    it('«Detener» while it applies calls the continuation off', async () => {
      const world = processes();
      const blue = world.start();
      const green = world.start();
      await inContext(async () => {
        const batch = world.approveCard();
        await blue.onVexBatchDecided(decided);
        await green.stopTurn(7);
        finish(batch);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(world.agent).not.toHaveBeenCalled();
        expect(await blue.listTurns()).toEqual([]);
      });
    });

    it('does not go on for someone who lost access meanwhile', async () => {
      const world = processes();
      const blue = world.start();
      await inContext(async () => {
        const batch = world.approveCard();
        await blue.onVexBatchDecided(decided);
        world.user.state = 'suspended';
        finish(batch);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(world.agent).not.toHaveBeenCalled();
        expect(await blue.listTurns()).toEqual([]);
      });
    });
  });

  describe('a task that did not fit in one turn', () => {
    beforeEach(() =>
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }),
    );
    afterEach(() => jest.useRealTimers());

    /** The first `unfinished` turns run out of time with the task open. */
    const longTask = (unfinished: number) => {
      const world = processes();
      world.approveCard();
      let turns = 0;
      world.agent.mockImplementation(async function* () {
        turns++;
        if (turns <= unfinished) {
          yield { type: 'plan_continue' };
          yield { type: 'done' };
          return {
            content: '',
            tools_used: [{ name: 'list_orders', args: {}, result: '{}' }],
            total_tokens: 1,
            plan_continue: true,
          };
        }
        yield { type: 'text', content: 'Terminé las recetas.' };
        yield { type: 'done' };
        return { content: 'x', tools_used: [], total_tokens: 1 };
      });
      const start = () => {
        const service = world.start();
        const sessions = (
          service as unknown as { durableSessions: { canContinue: jest.Mock } }
        ).durableSessions;
        sessions.canContinue.mockResolvedValue(true);
        return { service, canContinue: sessions.canContinue };
      };
      return { world, start };
    };
    const answers = (rows: Array<Record<string, any>>) =>
      rows.filter((row) => row.role === 'assistant').map((row) => row.content);

    it('goes on alone when the person left, and shows it as working', async () => {
      const { world, start } = longTask(2);
      const blue = start().service;
      const green = start().service;
      await inContext(async () => {
        const id = await ask(blue);
        await collect(blue.sendMessageStream(7, id));
        expect(await green.listTurns()).toMatchObject([{ status: 'running' }]);
        // Whoever opens it now is told that it goes on, not that it is over.
        expect((await green.getConversationWithTurn(7)).turn).toMatchObject({
          status: 'done',
          resuming: true,
        });
        await jest.advanceTimersByTimeAsync(40_000);
        expect(
          (await green.getConversationWithTurn(7)).turn?.resuming,
        ).toBeUndefined();
        expect(world.agent).toHaveBeenCalledTimes(3);
        // The first turn greets; the ones that follow never do.
        expect(answers(world.messages)).toEqual([
          expect.stringContaining('¡Hola!'),
          '',
          'Terminé las recetas.',
        ]);
        expect(await green.listTurns()).toMatchObject([{ status: 'done' }]);
      });
    });

    it('steps back when the browser goes first', async () => {
      const { world, start } = longTask(1);
      const blue = start().service;
      const green = start().service;
      await inContext(async () => {
        await collect(blue.sendMessageStream(7, await ask(blue)));
        const id = await green.createStreamIntent(7, {
          continuation: 'resume',
        } as never);
        await collect(green.sendMessageStream(7, id));
        await jest.advanceTimersByTimeAsync(40_000);
        expect(world.agent).toHaveBeenCalledTimes(2);
      });
    });

    it('stops after three turns in a row and says how to go on', async () => {
      const { world, start } = longTask(99);
      const blue = start().service;
      await inContext(async () => {
        await collect(blue.sendMessageStream(7, await ask(blue)));
        await jest.advanceTimersByTimeAsync(120_000);
        expect(world.agent).toHaveBeenCalledTimes(4);
        expect(answers(world.messages).at(-1)).toContain('Escribe «sigue»');
        // QUI-1446: the task is still open, so the panel never says «¡Listo!».
        expect(await blue.listTurns()).toMatchObject([{ status: 'failed' }]);
      });
    });

    it('says so in the thread when the next turn cannot start and nobody looks', async () => {
      const { world, start } = longTask(1);
      const blue = start().service;
      await inContext(async () => {
        await collect(blue.sendMessageStream(7, await ask(blue)));
        exhaustPool(blue);
        await jest.advanceTimersByTimeAsync(40_000);
        expect(world.agent).toHaveBeenCalledTimes(1);
        expect(
          answers(world.messages).filter((text) => text === STOPPED_NOTICE),
        ).toHaveLength(1);
        expect(answers(world.messages).at(-1)).toBe(STOPPED_NOTICE);
        const opened = await blue.getConversationWithTurn(7);
        expect(opened.turn?.status).toBe('done');
        expect(opened.turn?.resuming).toBeUndefined();
      });
    });

    it('adds no notice when the browser already took the next turn', async () => {
      const { world, start } = longTask(1);
      const blue = start().service;
      const green = start().service;
      await inContext(async () => {
        await collect(blue.sendMessageStream(7, await ask(blue)));
        exhaustPool(blue);
        const id = await green.createStreamIntent(7, {
          continuation: 'resume',
        } as never);
        await collect(green.sendMessageStream(7, id));
        await jest.advanceTimersByTimeAsync(40_000);
        expect(answers(world.messages)).not.toContain(STOPPED_NOTICE);
      });
    });

    it.each(['before', 'after'])(
      '«Detener» while the turn is closing, %s the wait is created, calls it off',
      async (moment) => {
        const { world, start } = longTask(1);
        const { service } = start();
        const journal = (
          service as unknown as { turnJournal: ChatTurnJournalService }
        ).turnJournal;
        const expectNext = journal.expectNext.bind(journal);
        const flush = async () => {
          for (let i = 0; i < 20; i++) await new Promise(setImmediate);
        };
        await inContext(async () => {
          const id = await ask(service);
          let stopping: Promise<{ stopped: boolean }> | undefined;
          const stop = async () => {
            stopping = service.stopTurn(7, id);
            await flush();
          };
          const resume = service['expectPlanResume'].bind(service);
          jest
            .spyOn(service as never, 'expectPlanResume')
            .mockImplementation((async (...args: [number, string]) => {
              if (moment === 'before') await stop();
              await resume(...args);
            }) as never);
          jest
            .spyOn(journal, 'expectNext')
            .mockImplementation(async (...args) => {
              await expectNext(...args);
              if (moment === 'after') await stop();
            });
          await collect(service.sendMessageStream(7, id));
          await jest.advanceTimersByTimeAsync(40_000);
          expect((await stopping)?.stopped).toBe(true);
          expect(world.agent).toHaveBeenCalledTimes(1);
          expect(answers(world.messages)).not.toContain(STOPPED_NOTICE);
        });
      },
    );

    it('Vexi keeps leaving the next turn to its own browser', async () => {
      const { world, start } = longTask(99);
      world.thread.metadata = { agent_key: 'vexi' };
      const service = start().service;
      await inContext(async () => {
        const frames = await collect(
          service.sendMessageStream(7, await ask(service)),
        );
        expect(frames.map((frame) => frame.type)).toContain('plan_continue');
        await jest.advanceTimersByTimeAsync(40_000);
        expect(world.agent).toHaveBeenCalledTimes(1);
      });
    });

    it('«Detener», a lost access or a task that cannot go on call it off', async () => {
      for (const reason of ['stop', 'access', 'closed']) {
        const { world, start } = longTask(1);
        const { service, canContinue } = start();
        await inContext(async () => {
          await collect(service.sendMessageStream(7, await ask(service)));
          if (reason === 'stop') await service.stopTurn(7);
          if (reason === 'access') world.user.state = 'suspended';
          if (reason === 'closed') canContinue.mockResolvedValue(false);
          await jest.advanceTimersByTimeAsync(40_000);
          expect(world.agent).toHaveBeenCalledTimes(1);
        });
      }
    });
  });
});
