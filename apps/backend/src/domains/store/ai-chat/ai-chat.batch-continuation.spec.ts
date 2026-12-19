import { AIChatService } from './ai-chat.service';
import { VexiStreamIntentService } from '../vexi/vexi-stream-intent.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  buildBatchContextNote,
  buildBatchContinuationGoal,
  findUnnarratedDecidedBatch,
  PENDING_BATCH_CONTINUATION_WINDOW_MS,
  type DecidedBatchRecord,
} from './batch-continuation.util';

const BATCH_UUID = '11111111-1111-4111-8111-111111111111';

function makeBatch(overrides: Partial<DecidedBatchRecord> = {}): DecidedBatchRecord {
  return {
    id: BATCH_UUID,
    goal: 'Crear 7 insumos de la hamburguesa',
    status: 'applied',
    steps: [
      {
        step_id: 's1',
        order: 1,
        tool: 'create_product',
        label: 'Pan brioche',
        status: 'applied',
        result_summary: 'Producto Pan brioche creado (#101).',
      },
      {
        step_id: 's2',
        order: 2,
        tool: 'create_product',
        label: 'Carne 150g',
        status: 'applied',
        result_summary: 'Producto Carne 150g creado (#102).',
      },
    ],
    summary: {
      applied: 2,
      failed: 0,
      unknown: 0,
      skipped: 0,
      unselected: 0,
      compensable: 0,
      applied_through_order: 2,
      message: 'Se aplicaron los 2 cambios.',
    },
    finished_at: new Date(),
    ...overrides,
  };
}

function makeFakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: jest.fn(async (key: string, value: string, ...args: any[]) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    getdel: jest.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
    del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    eval: jest.fn(async (_script: string, _numKeys: number, key: string, expected: string) => {
      if (store.get(key) === expected) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
  };
}

function buildHarness(opts: {
  batch?: DecidedBatchRecord | null;
  batchesList?: DecidedBatchRecord[];
  messages?: any[];
  agentText?: string;
  agentThrows?: boolean;
} = {}) {
  const redis = makeFakeRedis();
  const streamIntents = new VexiStreamIntentService(redis as any);

  const messages = opts.messages ?? [
    {
      id: 10,
      role: 'user',
      content: 'Crea los insumos y luego la receta de la hamburguesa',
      created_at: new Date(Date.now() - 60_000),
      metadata: null,
    },
    {
      id: 11,
      role: 'assistant',
      content: 'Preparé los insumos. Aprueba esta tarjeta y sigo con la receta.',
      created_at: new Date(Date.now() - 30_000),
      metadata: {
        blocks: [{ block_id: 'blk-1', kind: 'write_batch', version: 1 }],
      },
    },
  ];

  const createdMessages: any[] = [];
  const prisma: any = {
    ai_conversations: {
      findFirst: jest.fn(async () => ({
        id: 445,
        store_id: 1,
        organization_id: 1,
        user_id: 9,
        title: 'Receta hamburguesa',
        app_key: null,
        status: 'active',
        metadata: { agent_key: 'vex' },
        created_at: new Date(Date.now() - 120_000),
        updated_at: new Date(Date.now() - 30_000),
        messages: [...messages, ...createdMessages],
      })),
      update: jest.fn().mockResolvedValue({}),
    },
    ai_messages: {
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: 100 + createdMessages.length,
          created_at: new Date(),
          ...data,
        };
        createdMessages.push(row);
        return row;
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    ai_agent_write_batches: {
      findFirst: jest.fn(async () => (opts.batch === undefined ? makeBatch() : opts.batch)),
      findMany: jest.fn(async () =>
        opts.batchesList !== undefined
          ? opts.batchesList
          : opts.batch === null
            ? []
            : [opts.batch ?? makeBatch()],
      ),
    },
  };

  const globalPrisma: any = {
    ai_agents: {
      findUnique: jest.fn().mockResolvedValue({
        key: 'vex',
        app_key: 'vex_assistant',
        is_active: true,
        system_prompt: null,
        allowed_tools: [],
        denied_tools: [],
        max_iterations: 40,
      }),
    },
    store_settings: {
      findUnique: jest.fn().mockResolvedValue({
        settings: { vex: { enabled: true } },
      }),
    },
  };

  const runAgentStream = jest.fn(async function* (_params?: any) {
    if (opts.agentThrows) throw new Error('provider down');
    const text =
      opts.agentText ??
      'Listo, los insumos quedaron creados. Ahora te propongo la receta de la hamburguesa.';
    yield { type: 'text', content: text };
    yield { type: 'done', usage: { totalTokens: 42 } };
    return { tools_used: [], content: text };
  });

  const durableSessions: any = {
    canContinue: jest.fn().mockResolvedValue(false),
    keepsLiveCard: jest.fn().mockResolvedValue(false),
    open: jest.fn().mockResolvedValue({
      objective_id: 'obj-1',
      turn_id: 'turn-1',
      lease: { version: 1 },
      objective: { plan: null },
      context: null,
    }),
  };

  const service = new AIChatService(
    prisma,
    globalPrisma,
    { getApplication: jest.fn().mockResolvedValue({ metadata: { agent_enabled: true } }) } as any,
    {} as any,
    { runAgentStream, runAgent: jest.fn() } as any,
    {} as any,
    { emit: jest.fn() } as any,
    { buildVexSnapshot: jest.fn().mockResolvedValue({}) } as any,
    streamIntents,
    { registerTurn: jest.fn(), releaseTurn: jest.fn() } as any,
    { openTurn: jest.fn(), lastFiller: jest.fn(), rememberFiller: jest.fn() } as any,
    {
      getActive: jest.fn().mockResolvedValue(null),
      get: jest.fn().mockResolvedValue(null),
      rejectPendingObjective: jest.fn(),
      markCurrentChangeStep: jest.fn(),
      createHook: jest.fn().mockReturnValue({ snapshot: jest.fn().mockResolvedValue(null) }),
      setStepHashes: jest.fn(),
    } as any,
    { canUseAIFeature: jest.fn().mockResolvedValue({ allowed: true, mode: 'allow' }) } as any,
    { isEnforce: () => false } as any,
    { listByConversation: jest.fn().mockResolvedValue([]), attachToMessage: jest.fn() } as any,
    { classifySteps: jest.fn().mockReturnValue({ reconfirm: [] }) } as any,
    { issue: jest.fn() } as any,
    durableSessions,
  );

  const runInCtx = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        store_id: 1,
        organization_id: 1,
        user_id: 9,
        roles: ['owner'],
        permissions: ['*'],
      } as any,
      fn,
    );

  return {
    service,
    prisma,
    redis,
    streamIntents,
    runAgentStream,
    createdMessages,
    runInCtx,
  };
}

async function drain(gen: AsyncGenerator<any>): Promise<any[]> {
  const frames: any[] = [];
  for await (const frame of gen) frames.push(frame);
  return frames;
}

describe('QUI-1295 · Write-batch continuation (pure helpers + AIChatService)', () => {
  describe('buildBatchContinuationGoal', () => {
    it('approved batch includes real applied step results and forbids auto-approving next writes', () => {
      const goal = buildBatchContinuationGoal(makeBatch());
      expect(goal).toContain('Pan brioche');
      expect(goal).toContain('Carne 150g');
      expect(goal).toContain('Producto Pan brioche creado (#101)');
      expect(goal).toContain('esta aprobación nunca aprueba escrituras siguientes');
      expect(goal).toContain('NO inventes tareas nuevas');
    });

    it('partial failure includes applied, failed with reason, and skipped steps without continuing dependents', () => {
      const goal = buildBatchContinuationGoal(
        makeBatch({
          status: 'partially_applied',
          steps: [
            {
              step_id: 's1',
              order: 1,
              tool: 'create_product',
              label: 'Pan brioche',
              status: 'applied',
              result_summary: 'Creado (#101)',
            },
            {
              step_id: 's2',
              order: 2,
              tool: 'create_product',
              label: 'Queso cheddar',
              status: 'failed',
              error: 'El SKU ya existe en la tienda.',
            },
            {
              step_id: 's3',
              order: 3,
              tool: 'create_product',
              label: 'Tocineta',
              status: 'skipped',
            },
          ],
          summary: {
            applied: 1,
            failed: 1,
            unknown: 0,
            skipped: 1,
            unselected: 0,
            compensable: 0,
            applied_through_order: 1,
            message: 'Se aplicó hasta el paso 1, el resto se omitió.',
          },
        }),
      );
      expect(goal).toContain('Pan brioche): aplicado');
      expect(goal).toContain('Queso cheddar): falló — El SKU ya existe en la tienda.');
      expect(goal).toContain('Tocineta): omitido');
      expect(goal).toContain('NO continúes con pasos posteriores que dependan de lo que falló');
    });

    it('rejected batch confirms nothing applied and forbids re-showing the same card', () => {
      const goal = buildBatchContinuationGoal(
        makeBatch({ status: 'rejected', summary: null }),
      );
      expect(goal).toContain('canceló la tarjeta de cambios; NO se aplicó ningún cambio');
      expect(goal).toContain('NO vuelvas a mostrar la misma tarjeta');
    });

    it('unknown_effect asks for review and forbids retrying', () => {
      const goal = buildBatchContinuationGoal(
        makeBatch({
          status: 'unknown_effect',
          steps: [
            {
              step_id: 's1',
              order: 1,
              tool: 'create_product',
              label: 'Insumo 1',
              status: 'unknown',
              error: 'No se pudo confirmar si se aplicó.',
            },
          ],
        }),
      );
      expect(goal).toContain('sin verificar');
      expect(goal).toContain('NO reintentes');
    });
  });

  describe('findUnnarratedDecidedBatch', () => {
    it('returns a recent decided batch with no subsequent conversational message', () => {
      const finishedAt = new Date(Date.now() - 5_000);
      const batch = makeBatch({ finished_at: finishedAt });
      const msgs = [
        { role: 'assistant', created_at: new Date(Date.now() - 20_000), metadata: {} },
      ];
      expect(findUnnarratedDecidedBatch([batch], msgs)?.id).toBe(BATCH_UUID);
    });

    it('returns null once an assistant message carries continuation_batch_id', () => {
      const batch = makeBatch({ finished_at: new Date(Date.now() - 5_000) });
      const msgs = [
        {
          role: 'assistant',
          created_at: new Date(Date.now() - 2_000),
          metadata: { continuation_batch_id: BATCH_UUID },
        },
      ];
      expect(findUnnarratedDecidedBatch([batch], msgs)).toBeNull();
    });

    it('returns null when batch finished outside the reload window (does not revive old threads)', () => {
      const old = makeBatch({
        finished_at: new Date(Date.now() - PENDING_BATCH_CONTINUATION_WINDOW_MS - 60_000),
      });
      expect(findUnnarratedDecidedBatch([old], [])).toBeNull();
    });
  });

  describe('AIChatService stream continuation + idempotency + reload', () => {
    it('case 445: approved batch runs Vex with server-composed outcome, ignores client text, persists no user row, stamps continuation_batch_id', async () => {
      const h = buildHarness();
      await h.runInCtx(async () => {
        const streamId = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          content: 'INTENTO DEL CLIENTE QUE NO DEBE PASAR',
          skip_user_message: true,
        });
        const frames = await drain(h.service.sendMessageStream(445, streamId));
        expect(frames.some((f) => f.type === 'text' && f.content.includes('receta'))).toBe(true);
        expect(h.runAgentStream).toHaveBeenCalledTimes(1);
        const callArg = h.runAgentStream.mock.calls[0][0];
        expect(callArg.goal).toContain('Pan brioche');
        expect(callArg.goal).not.toContain('INTENTO DEL CLIENTE');
        // No user message created; only the assistant continuation row.
        expect(h.createdMessages).toHaveLength(1);
        expect(h.createdMessages[0].role).toBe('assistant');
        expect(h.createdMessages[0].metadata).toEqual(
          expect.objectContaining({
            continuation: 'approved',
            continuation_of: 11,
            continuation_batch_id: BATCH_UUID,
          }),
        );
      });
    });

    it('double trigger / second tab is a silent no-op and never invokes the model twice', async () => {
      const h = buildHarness();
      await h.runInCtx(async () => {
        const s1 = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          skip_user_message: true,
        });
        await drain(h.service.sendMessageStream(445, s1));
        expect(h.runAgentStream).toHaveBeenCalledTimes(1);

        // Second attempt (e.g. second tab or duplicate call): blocked by persisted marker + lock.
        const s2 = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          skip_user_message: true,
        });
        const frames2 = await drain(h.service.sendMessageStream(445, s2));
        expect(frames2.some((f) => f.type === 'text')).toBe(false);
        expect(frames2[frames2.length - 1].type).toBe('done');
        expect(h.runAgentStream).toHaveBeenCalledTimes(1);
        expect(h.createdMessages).toHaveLength(1);
      });
    });

    it('expired or proposed batch never triggers Vex continuation', async () => {
      const h = buildHarness({ batch: makeBatch({ status: 'expired' }) });
      await h.runInCtx(async () => {
        const streamId = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          skip_user_message: true,
        });
        const frames = await drain(h.service.sendMessageStream(445, streamId));
        expect(frames.some((f) => f.type === 'text')).toBe(false);
        expect(frames[frames.length - 1].type).toBe('done');
        expect(h.runAgentStream).not.toHaveBeenCalled();
        expect(h.createdMessages).toHaveLength(0);
      });
    });

    it('releases the Redis claim if the model fails before persistence so reload/retry can still resume', async () => {
      const h = buildHarness({ agentThrows: true });
      await h.runInCtx(async () => {
        const streamId = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          skip_user_message: true,
        });
        const frames = await drain(h.service.sendMessageStream(445, streamId));
        expect(frames.some((f) => f.type === 'error')).toBe(true);
        expect(
          await h.streamIntents.isBatchContinuationClaimed(445, BATCH_UUID),
        ).toBe(false);
      });
    });

    it('getConversation exposes pending_batch_continuation on reload right after approve, and clears once continued or locked', async () => {
      const h = buildHarness();
      await h.runInCtx(async () => {
        const convBefore = await h.service.getConversation(445);
        expect(convBefore.pending_batch_continuation).toEqual({
          batch_id: BATCH_UUID,
          continuation: 'approved',
        });

        // While another tab holds the Redis claim, reload does not offer a duplicate continuation.
        await h.streamIntents.claimBatchContinuation(445, BATCH_UUID, 'tab-1');
        const convWhileLocked = await h.service.getConversation(445);
        expect(convWhileLocked.pending_batch_continuation).toBeUndefined();

        await h.streamIntents.releaseBatchContinuation(445, BATCH_UUID, 'tab-1');
        const s1 = await h.service.createStreamIntent(445, {
          continuation: 'approved',
          batch_id: BATCH_UUID,
          skip_user_message: true,
        });
        await drain(h.service.sendMessageStream(445, s1));

        const convAfter = await h.service.getConversation(445);
        expect(convAfter.pending_batch_continuation).toBeUndefined();
      });
    });

    it('when the user sends a message while a decided batch has not been narrated yet, Vex receives its outcome and stamps continuation_batch_id', async () => {
      const h = buildHarness({ agentText: 'Perfecto, le agrego doble queso a la receta.' });
      await h.runInCtx(async () => {
        const streamId = await h.service.createStreamIntent(445, {
          content: 'Agrega doble queso a la receta',
        });
        await drain(h.service.sendMessageStream(445, streamId));
        const callArg = h.runAgentStream.mock.calls[0][0];
        const systemContents = (callArg.messages as Array<{ role: string; content: string }>)
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n');
        expect(systemContents).toContain('Pan brioche');
        expect(systemContents).toContain('Aprobar la tarjeta anterior nunca aprueba cambios nuevos');
        const assistantRow = h.createdMessages.find((m) => m.role === 'assistant');
        expect(assistantRow.metadata.continuation_batch_id).toBe(BATCH_UUID);
      });
    });
  });
});
