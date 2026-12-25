import { DelayedError, UnrecoverableError } from 'bullmq';
import { PROCESSOR_METADATA, WORKER_METADATA } from '@nestjs/bullmq/dist/bull.constants';
import { RequestContextService } from '@common/context/request-context.service';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
} from '../contracts/imports-contract';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { NoImportAiEstimate } from './ai-estimate.port';
import {
  ImportAiLaneReader,
  PendingImportAiLaneReader,
  type ImportAiLaneReadContext,
  type ImportAiLaneReadResult,
} from './import-ai-lane-reader';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { ImportAnalysisStubPipeline } from './import-analysis-pipeline';
import { IMPORT_ANALYZE_AI_INFRA_RETRIES, ImportAnalyzeAiProcessor } from './import-analyze-ai.processor';
import {
  IMPORT_ANALYZE_AI_CONCURRENCY,
  IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS,
  IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS,
  IMPORT_ANALYZE_AI_SLOT_RETRY_MS,
  type ImportAnalyzeAiJobData,
} from './import-analyze-ai.types';
import { ImportAnalyzeProcessor } from './import-analyze.processor';
import type { ImportAnalyzeJobData } from './import-analyze.types';

/**
 * u2-03 · §3.2 «Ejecutores», §4.5 aislamiento, §7.2 regla de consentimiento.
 *
 * Como dueño de una tienda que sube un CSV, quiero que mi análisis termine
 * aunque otras tiendas tengan PDF largos leyéndose con IA, y como dueño que
 * aceptó leer un escaneado, quiero que la lectura corra con el contexto de MI
 * tienda (nunca con el de otra) y que la IA no se llame sin mi aceptación.
 */

type Row = Record<string, any>;

const PUBLIC_A = '11111111-1111-4111-8111-111111111111';
const PUBLIC_B = '22222222-2222-4222-8222-222222222222';

const consent = {
  mode: 'all',
  accepted_by: 42,
  accepted_at: '2026-12-13T10:00:00.000Z',
  estimate: { tokens: 10, tokens_with_margin: 12, plan_month_percent: 1, by_source: [] },
  accepted_estimate: { tokens_with_margin: 12 },
  provider_note: null,
};

const aiSnapshot = (over: Partial<ImportAnalyzeAiJobData> = {}): ImportAnalyzeAiJobData => ({
  run_id: 1,
  public_id: PUBLIC_A,
  store_id: 7,
  organization_id: 3,
  user_id: 42,
  roles: ['owner'],
  permissions: ['store:imports:use'],
  request_id: `import-run-${PUBLIC_A}`,
  revision: 0,
  pause_seq: 0,
  accepted_at: consent.accepted_at,
  enqueued_at: new Date().toISOString(),
  ...over,
});

const runRow = (over: Row = {}): Row => ({
  id: 1,
  public_id: PUBLIC_A,
  store_id: 7,
  organization_id: 3,
  user_id: 42,
  origin: 'importer',
  context: null,
  status: 'analyzing',
  revision: 0,
  stage_progress: [],
  ai_usage: {},
  ai_consent: consent,
  ai_pause_seq: 0,
  expires_at: null,
  created_at: new Date(),
  updated_at: new Date(),
  ...over,
});

/** Scoped like `StorePrismaService`: every query sees only the context's store. */
function fakePrisma(runs: Row[]) {
  const store = () => RequestContextService.getContext()?.store_id;
  const matches = (row: Row, where: Row) =>
    row.store_id === store() &&
    Object.entries(where).every(([k, v]) =>
      v && typeof v === 'object' && 'in' in v ? v.in.includes(row[k]) : row[k] === v,
    );
  return {
    import_runs: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const row = runs.find((r) => matches(r, where));
        return row ? { ...row } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const hit = runs.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
    },
  };
}

class ScriptedReader extends ImportAiLaneReader {
  constructor(
    private readonly impl: (ctx: ImportAiLaneReadContext) => Promise<ImportAiLaneReadResult>,
  ) {
    super();
  }
  read(ctx: ImportAiLaneReadContext) {
    return this.impl(ctx);
  }
}

const fakeJob = <T>(data: T) => ({ data, moveToDelayed: jest.fn(async () => undefined) });

/**
 * The store pool as the real reader (u4-02) will see it: reading a batch
 * charges it. A reader that runs charges this pool, so «consume no se llama»
 * is proven by execution, not by a spy on a class nobody instantiated.
 */
const fakePool = () => ({
  consume: jest.fn(async (_storeId: number) => ({ ok: true })),
  check: jest.fn(async () => ({ ok: true })),
  getStatus: jest.fn(async () => null),
});
const chargingReader = (pool: ReturnType<typeof fakePool>) =>
  new ScriptedReader(async (ctx) => {
    await pool.consume(ctx.run.store_id);
    return { outcome: 'read' };
  });

describe('ImportAnalyzeAiProcessor (carril IA, u2-03)', () => {
  let runs: Row[];
  let prisma: ReturnType<typeof fakePrisma>;
  let service: ImportRunsService;
  let slots: { acquire: jest.Mock; release: jest.Mock };
  let fastQueue: { add: jest.Mock };
  let sse: { push: jest.Mock; pushToUser: jest.Mock };

  const aiProcessorWith = (reader: ImportAiLaneReader, rereads?: { rescue: jest.Mock }) =>
    new ImportAnalyzeAiProcessor(
      service,
      slots as any,
      reader,
      new ImportAnalysisRunWriter(prisma as any),
      new ImportProgressPublisher(sse as any, prisma as any),
      fastQueue as any,
      undefined,
      rereads as any,
    );

  beforeEach(() => {
    runs = [runRow()];
    prisma = fakePrisma(runs);
    service = new ImportRunsService(
      prisma as any,
      { add: jest.fn(), getJob: jest.fn() } as any,
      {} as any,
      { log: jest.fn() } as any,
      undefined as any,
    );
    slots = {
      acquire: jest.fn(async () => true),
      release: jest.fn(async () => undefined),
    };
    fastQueue = { add: jest.fn(async () => undefined) };
    sse = { push: jest.fn(), pushToUser: jest.fn() };
    (RequestContextService as any).currentContext = undefined;
  });

  afterEach(() => {
    (RequestContextService as any).currentContext = undefined;
    jest.restoreAllMocks();
  });

  it('u4-06: una relectura lee con la aceptación de sus lotes aunque el run no tenga ai_consent, y vuelve a revisión', async () => {
    runs[0].ai_consent = null;
    const at = '2026-12-20T09:00:00.000Z';
    let seen: Partial<ImportAiLaneReadContext> = {};
    const processor = aiProcessorWith(
      new ScriptedReader(async (ctx) => {
        seen = { consent: ctx.consent, reread: ctx.reread };
        return { outcome: 'read' };
      }),
    );
    const data = aiSnapshot({ reread: true, accepted_at: at });
    expect(await processor.process(fakeJob(data) as any, 't')).toEqual({ outcome: 'read' });
    expect(seen).toEqual({ consent: null, reread: { accepted_at: at } });
    expect(fastQueue.add.mock.calls[0][1]).toMatchObject({ phase: 'after_ai' });
    expect(runs[0].ai_consent).toBeNull();
  });

  describe('u4-06: una relectura que no puede seguir vuelve a la revisión, nunca a failed', () => {
    const at = '2026-12-20T09:00:00.000Z';
    const data = aiSnapshot({ reread: true, accepted_at: at });
    const reads = () => new ScriptedReader(async () => ({ outcome: 'read' }));
    const rescuer = () => ({
      rescue: jest.fn(async () => {
        runs[0].status = 'ready';
        return true;
      }),
    });
    const run = async (reader: ImportAiLaneReader, rereads: { rescue: jest.Mock }, job: Row = fakeJob(data)) =>
      aiProcessorWith(reader, rereads)
        .process(job as any, 't')
        .then((r) => r.outcome, (e: Error) => e.message);
    const rescued = (rereads: { rescue: jest.Mock }) => {
      expect(rereads.rescue).toHaveBeenCalledTimes(1);
      expect(rereads.rescue).toHaveBeenCalledWith({ id: 1, store_id: 7, revision: 0, ai_pause_seq: 0 }, { accepted_at: at });
      expect(runs[0]).toMatchObject({ status: 'ready' });
      expect(runs[0].failure_code).toBeUndefined();
      expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'ready' });
    };

    it.each([['sin ai_consent', null], ['con ai_consent', consent]])('la lectura lanza, %s', async (_name, value) => {
      runs[0].ai_consent = value;
      const rereads = rescuer();
      expect(await run(new ScriptedReader(async () => Promise.reject(new Error('boom'))), rereads)).toBe('IMPORT_AI_LANE_FAILED');
      rescued(rereads);
    });

    it('los reintentos por fallas alrededor de la lectura se agotan', async () => {
      const rereads = rescuer();
      slots.acquire.mockRejectedValue(new Error('redis down'));
      const job = fakeJob({ ...data, infra_retries: IMPORT_ANALYZE_AI_INFRA_RETRIES });
      expect(await run(reads(), rereads, job)).toBe('IMPORT_AI_LANE_FAILED');
      rescued(rereads);
    });

    it('esperando turno, moveToDelayed falla', async () => {
      const rereads = rescuer();
      slots.acquire.mockResolvedValue(false);
      const job = { ...fakeJob(data), moveToDelayed: jest.fn(async () => Promise.reject(new Error('redis down'))) };
      expect(await run(reads(), rereads, job)).toBe('IMPORT_AI_LANE_NOT_CHAINED');
      rescued(rereads);
    });

    it('no se puede entregar al carril rápido', async () => {
      jest.useFakeTimers();
      try {
        const rereads = rescuer();
        fastQueue.add.mockRejectedValue(new Error('redis down'));
        const done = run(reads(), rereads);
        await jest.advanceTimersByTimeAsync(IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS * IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS * 2);
        expect(await done).toBe('IMPORT_AI_LANE_HANDBACK_FAILED');
        rescued(rereads);
      } finally {
        jest.useRealTimers();
      }
    });

    it('si el rescate tampoco puede, queda analyzing para el barrido; si la importación ya no es suya, no la toca', async () => {
      const boom = () => new ScriptedReader(async () => Promise.reject(new Error('boom')));
      expect(await run(boom(), { rescue: jest.fn(async () => Promise.reject(new Error('db down'))) })).toBe('IMPORT_AI_LANE_FAILED');
      expect(runs[0].status).toBe('analyzing');
      expect(await run(boom(), { rescue: jest.fn(async () => false) })).toBe('cancelled');
      expect(runs[0].status).toBe('analyzing');
    });
  });

  describe('aislamiento del tenant', () => {
    it('restaura el contexto con runIsolated (nunca run) y un contexto estático previo de otra tienda no se filtra al job', async () => {
      // A previous `run` elsewhere left store 99 in the static fallback.
      const foreign = { store_id: 99, organization_id: 98, user_id: 97, roles: ['owner'] };
      (RequestContextService as any).currentContext = foreign;
      const runSpy = jest.spyOn(RequestContextService, 'run');
      const isolatedSpy = jest.spyOn(RequestContextService, 'runIsolated');
      let seen: Row | undefined;
      const processor = aiProcessorWith(
        new ScriptedReader(async () => {
          seen = { ...RequestContextService.getContext() };
          return { outcome: 'read' };
        }),
      );

      const result = await processor.process(fakeJob(aiSnapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'read' });
      expect(isolatedSpy).toHaveBeenCalledTimes(1);
      expect(runSpy).not.toHaveBeenCalled();
      expect(seen).toEqual({
        is_super_admin: false,
        is_owner: true,
        store_id: 7,
        organization_id: 3,
        user_id: 42,
        roles: ['owner'],
        permissions: ['store:imports:use'],
        request_id: `import-run-${PUBLIC_A}`,
      });
      // The job did not overwrite the static fallback either.
      expect((RequestContextService as any).currentContext).toBe(foreign);
    });

    it('un job cuyo snapshot apunta al run de otra tienda no lo encuentra y no lee', async () => {
      runs.push(runRow({ id: 2, public_id: PUBLIC_B, store_id: 8, organization_id: 4 }));
      const reader = jest.fn(async () => ({ outcome: 'read' }) as const);

      const result = await aiProcessorWith(new ScriptedReader(reader)).process(
        fakeJob(aiSnapshot({ run_id: 2, public_id: PUBLIC_B })) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'skipped' });
      expect(reader).not.toHaveBeenCalled();
      expect(slots.acquire).not.toHaveBeenCalled();
    });
  });

  describe('aceptación registrada (§7.2)', () => {
    it('sin ai_consent no llama a la IA, no consume el pool, no devuelve nada al carril rápido y el run no queda colgado en analyzing', async () => {
      runs[0].ai_consent = null;
      const pool = fakePool();

      const result = await aiProcessorWith(chargingReader(pool)).process(
        fakeJob(aiSnapshot()) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'no_consent' });
      expect(pool.consume).not.toHaveBeenCalled();
      expect(slots.acquire).not.toHaveBeenCalled();
      expect(fastQueue.add).not.toHaveBeenCalled();
      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'failed' });
    });

    it('un job sin aceptación de una pausa ya superada (ai_pause_seq movido) se omite sin tocar el run', async () => {
      runs[0].ai_consent = null;
      runs[0].ai_pause_seq = 3;

      const result = await aiProcessorWith(chargingReader(fakePool())).process(
        fakeJob(aiSnapshot({ pause_seq: 2 })) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'skipped' });
      expect(runs[0].status).toBe('analyzing');
      expect(sse.pushToUser).not.toHaveBeenCalled();
    });

    it('un ai_consent con solo el estimado (sin accepted_by/accepted_at) no es aceptación: no lee ni consume', async () => {
      runs[0].ai_consent = { estimate: consent.estimate };
      const pool = fakePool();

      const result = await aiProcessorWith(chargingReader(pool)).process(
        fakeJob(aiSnapshot()) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'no_consent' });
      expect(pool.consume).not.toHaveBeenCalled();
      expect(slots.acquire).not.toHaveBeenCalled();
      expect(fastQueue.add).not.toHaveBeenCalled();
    });

    it('con aceptación registrada el lector sí corre y cobra el pool (el doble de los casos sin aceptación está conectado)', async () => {
      const pool = fakePool();

      const result = await aiProcessorWith(chargingReader(pool)).process(
        fakeJob(aiSnapshot()) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'read' });
      expect(pool.consume).toHaveBeenCalledTimes(1);
      expect(pool.consume).toHaveBeenCalledWith(7);
    });

    it('con aceptación lee con ella y devuelve el run al carril rápido (phase after_ai) con el mismo snapshot', async () => {
      const reader = jest.fn(async (_ctx: ImportAiLaneReadContext) => ({ outcome: 'read' }) as const);

      await aiProcessorWith(new ScriptedReader(reader)).process(fakeJob(aiSnapshot()) as any, 't');

      expect(reader.mock.calls[0][0].consent).toEqual(consent);
      expect(fastQueue.add).toHaveBeenCalledTimes(1);
      const [name, data, opts] = fastQueue.add.mock.calls[0];
      expect(name).toBe('analyze');
      expect(data).toMatchObject({
        run_id: 1,
        public_id: PUBLIC_A,
        store_id: 7,
        organization_id: 3,
        user_id: 42,
        roles: ['owner'],
        permissions: ['store:imports:use'],
        revision: 0,
        phase: 'after_ai',
      });
      expect(opts).toMatchObject({
        jobId: `analyze-${PUBLIC_A}-r0-ai0-a${Date.parse(consent.accepted_at)}`,
        attempts: 1,
      });
      expect(slots.release).toHaveBeenCalledWith(7, PUBLIC_A);
    });

    it('si el lector pausó el run (cuota, nuevo estimado) no lo devuelve al carril rápido', async () => {
      const result = await aiProcessorWith(
        new ScriptedReader(async () => ({ outcome: 'paused' })),
      ).process(fakeJob(aiSnapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'paused' });
      expect(fastQueue.add).not.toHaveBeenCalled();
    });

    it('u2-09: al pausar, el autor recibe el run pausado sin esperar al polling', async () => {
      const result = await aiProcessorWith(
        new ScriptedReader(async () => {
          Object.assign(runs[0], { status: 'needs_input', needs_input_reason: 'ai_quota' });
          return { outcome: 'paused' };
        }),
      ).process(fakeJob(aiSnapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'paused' });
      expect(sse.push).not.toHaveBeenCalled();
      expect(sse.pushToUser.mock.calls.map((c) => [c[0], c[1], c[2].status, c[2].needs_input_reason])).toEqual([
        [7, 42, 'needs_input', 'ai_quota'],
      ]);
    });

    it('u2-09: las últimas páginas retenidas por la cadencia de 5 s se guardan antes de devolver al carril rápido', async () => {
      const reading = (done: number) => ({
        stage: 'reading' as const,
        phase: 'analysis' as const,
        status: 'running' as const,
        unit: 'pages' as const,
        done,
        total: 4,
        source_id: 11,
      });
      await aiProcessorWith(
        new ScriptedReader(async (ctx) => {
          await ctx.report([reading(1)]);
          await ctx.report([reading(3)]);
          return { outcome: 'read' };
        }),
      ).process(fakeJob(aiSnapshot()) as any, 't');

      expect(runs[0].stage_progress.map((s: Row) => [s.stage, s.done, s.source_id])).toEqual([['reading', 3, 11]]);
      expect(fastQueue.add).toHaveBeenCalledTimes(1);
    });

    it('un job de una aceptación anterior (ai_pause_seq cambió) o de otra revisión se omite', async () => {
      runs[0].ai_pause_seq = 1;
      const reader = jest.fn(async () => ({ outcome: 'read' }) as const);
      const processor = aiProcessorWith(new ScriptedReader(reader));

      expect(await processor.process(fakeJob(aiSnapshot()) as any, 't')).toEqual({ outcome: 'skipped' });
      expect(
        await processor.process(fakeJob(aiSnapshot({ pause_seq: 1, revision: 3 })) as any, 't'),
      ).toEqual({ outcome: 'skipped' });
      expect(reader).not.toHaveBeenCalled();
    });

    it('un job de una aceptación reemplazada (re-aceptación en la misma pausa: otro accepted_at) se omite sin leer ni tocar el run', async () => {
      runs[0].ai_consent = { ...consent, accepted_at: '2026-12-13T12:30:00.000Z' };
      const reader = jest.fn(async () => ({ outcome: 'read' }) as const);

      expect(
        await aiProcessorWith(new ScriptedReader(reader)).process(fakeJob(aiSnapshot()) as any, 't'),
      ).toEqual({ outcome: 'skipped' });
      expect(reader).not.toHaveBeenCalled();
      expect(slots.acquire).not.toHaveBeenCalled();
      expect(runs[0].status).toBe('analyzing');
    });

    it('un run que ya no está en analyzing (cancelado) se omite', async () => {
      runs[0].status = 'cancelled';
      const reader = jest.fn(async () => ({ outcome: 'read' }) as const);

      expect(
        await aiProcessorWith(new ScriptedReader(reader)).process(fakeJob(aiSnapshot()) as any, 't'),
      ).toEqual({ outcome: 'skipped' });
      expect(reader).not.toHaveBeenCalled();
    });
  });

  describe('límites y fallos', () => {
    it('si la persona cancela mientras la IA lee, no se devuelve nada al carril rápido', async () => {
      const reader = jest.fn(async () => {
        runs[0].status = 'cancelled';
        return { outcome: 'read' } as const;
      });

      const result = await aiProcessorWith(new ScriptedReader(reader)).process(
        fakeJob(aiSnapshot()) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'cancelled' });
      expect(fastQueue.add).not.toHaveBeenCalled();
      expect(runs[0].status).toBe('cancelled');
      expect(slots.release).toHaveBeenCalledWith(7, aiSnapshot().public_id);
    });

    it('una revisión nueva durante la lectura (re-análisis) la detiene: no escribe progreso sobre la revisión nueva ni devuelve nada', async () => {
      const seen: { cancelled?: boolean; saved?: boolean } = {};
      const reader = jest.fn(async (ctx: ImportAiLaneReadContext) => {
        runs[0].revision = 1;
        runs[0].stage_progress = [{ key: 'reading', status: 'running' }];
        seen.cancelled = await ctx.isCancelled();
        seen.saved = await ctx.report([{ key: 'reading', status: 'done' } as any]);
        return { outcome: 'read' } as const;
      });

      const result = await aiProcessorWith(new ScriptedReader(reader)).process(
        fakeJob(aiSnapshot()) as any,
        't',
      );

      expect(seen).toEqual({ cancelled: true, saved: false });
      expect(runs[0].stage_progress).toEqual([{ key: 'reading', status: 'running' }]);
      expect(result).toEqual({ outcome: 'skipped' });
      expect(fastQueue.add).not.toHaveBeenCalled();
    });

    it('el lector provisional (hasta u4-02) no da el run por leído: queda failed/analysis_infra sin volver al carril rápido', async () => {
      await expect(
        aiProcessorWith(new PendingImportAiLaneReader()).process(fakeJob(aiSnapshot()) as any, 't'),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(fastQueue.add).not.toHaveBeenCalled();
      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });

    it('sin lector libre en la tienda el job se pospone 30 s con moveToDelayed, sin fallar ni leer', async () => {
      slots.acquire.mockResolvedValueOnce(false);
      const reader = jest.fn(async () => ({ outcome: 'read' }) as const);
      const job = fakeJob(aiSnapshot());
      const before = Date.now();

      await expect(
        aiProcessorWith(new ScriptedReader(reader)).process(job as any, 'tok'),
      ).rejects.toBeInstanceOf(DelayedError);

      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      const [at] = job.moveToDelayed.mock.calls[0] as unknown as [number];
      expect(at).toBeGreaterThanOrEqual(before + IMPORT_ANALYZE_AI_SLOT_RETRY_MS);
      expect(reader).not.toHaveBeenCalled();
      expect(slots.release).not.toHaveBeenCalled();
      expect(runs[0].status).toBe('analyzing');
    });

    it('u4-08: sin turno y con Redis sin poder posponer el job, el run queda failed/analysis_infra y se avisa; nunca colgado en analyzing', async () => {
      slots.acquire.mockResolvedValue(false);
      const job = { ...fakeJob(aiSnapshot()), moveToDelayed: jest.fn(async () => Promise.reject(new Error('redis down'))) };

      await expect(aiProcessorWith(chargingReader(fakePool())).process(job as any, 't')).rejects.toBeInstanceOf(UnrecoverableError);

      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'failed' });
    });

    it('un error técnico del lector deja el run failed/analysis_infra, avisa al usuario y libera el lector', async () => {
      await expect(
        aiProcessorWith(
          new ScriptedReader(async () => {
            throw new Error('boom');
          }),
        ).process(fakeJob(aiSnapshot()) as any, 't'),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'failed' });
      expect(slots.release).toHaveBeenCalledWith(7, PUBLIC_A);
      expect(fastQueue.add).not.toHaveBeenCalled();
    });

    describe('devolución al carril rápido', () => {
      beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }));
      afterEach(() => jest.useRealTimers());

      it('un fallo pasajero de Redis al devolver las tablas se reintenta y la lectura no se pierde', async () => {
        fastQueue.add.mockRejectedValueOnce(new Error('ECONNRESET'));

        const pending = aiProcessorWith(
          new ScriptedReader(async () => ({ outcome: 'read' })),
        ).process(fakeJob(aiSnapshot()) as any, 't');
        await jest.advanceTimersByTimeAsync(IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS);

        expect(await pending).toEqual({ outcome: 'read' });
        expect(fastQueue.add).toHaveBeenCalledTimes(2);
        expect(runs[0].status).toBe('analyzing');
      });

      it('si no se puede devolver tras los reintentos, el run queda failed/analysis_infra', async () => {
        fastQueue.add.mockRejectedValue(new Error('redis caído'));

        const pending = aiProcessorWith(
          new ScriptedReader(async () => ({ outcome: 'read' })),
        ).process(fakeJob(aiSnapshot()) as any, 't');
        const settled = pending.then(
          () => undefined,
          (error: unknown) => error,
        );
        await jest.advanceTimersByTimeAsync(
          IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS * IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS * 2,
        );

        expect(await settled).toBeInstanceOf(UnrecoverableError);
        expect(fastQueue.add).toHaveBeenCalledTimes(IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS);
        expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
        expect(slots.release).toHaveBeenCalledWith(7, PUBLIC_A);
      });
    });
  });

  describe('dos carriles separados (§3.2)', () => {
    it('son colas y workers distintos: import-analyze-ai con concurrencia 3, import-analyze con la suya', () => {
      expect(Reflect.getMetadata(PROCESSOR_METADATA, ImportAnalyzeAiProcessor)).toMatchObject({
        name: IMPORT_ANALYZE_AI_QUEUE,
      });
      expect(Reflect.getMetadata(PROCESSOR_METADATA, ImportAnalyzeProcessor)).toMatchObject({
        name: IMPORT_ANALYZE_QUEUE,
      });
      expect(Reflect.getMetadata(WORKER_METADATA, ImportAnalyzeAiProcessor)).toMatchObject({
        concurrency: IMPORT_ANALYZE_AI_CONCURRENCY,
        // A stalled AI job is never redelivered while the original may read.
        maxStalledCount: 0,
      });
      expect(IMPORT_ANALYZE_AI_CONCURRENCY).toBe(3);
    });

    it('con 3 PDF largos de otras tiendas (7, 9 y 10) leyéndose en el carril IA, un CSV de la tienda 8 termina su análisis sin esperar', async () => {
      const PUBLICS = [
        '33333333-3333-4333-8333-333333333331',
        '33333333-3333-4333-8333-333333333332',
        '33333333-3333-4333-8333-333333333333',
      ];
      // One reader per store: each scan is within its store's AI slot limit.
      const SCAN_STORES = [
        { store_id: 7, organization_id: 3 },
        { store_id: 9, organization_id: 5 },
        { store_id: 10, organization_id: 6 },
      ];
      PUBLICS.forEach((public_id, i) => {
        runs.push(runRow({ id: 10 + i, public_id, ...SCAN_STORES[i] }));
      });
      const PUBLIC_CSV = '44444444-4444-4444-8444-444444444444';
      runs.push(
        runRow({
          id: 20,
          public_id: PUBLIC_CSV,
          store_id: 8,
          organization_id: 4,
          user_id: 50,
          status: 'uploaded',
          ai_consent: null,
        }),
      );

      // The three long scans hold the AI lane until released.
      let releaseScans!: () => void;
      const scansHeld = new Promise<void>((resolve) => (releaseScans = resolve));
      let reading = 0;
      const aiProcessor = aiProcessorWith(
        new ScriptedReader(async () => {
          reading += 1;
          await scansHeld;
          return { outcome: 'read' };
        }),
      );
      const scans = PUBLICS.map((public_id, i) =>
        aiProcessor.process(
          fakeJob(
            aiSnapshot({
              run_id: 10 + i,
              public_id,
              request_id: `import-run-${public_id}`,
              ...SCAN_STORES[i],
            }),
          ) as any,
          `t${i}`,
        ),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(reading).toBe(3);
      expect(slots.acquire.mock.calls.map(([storeId]) => storeId)).toEqual([7, 9, 10]);

      const fastProcessor = new ImportAnalyzeProcessor(
        service,
        {
          acquireAnalysisSlot: jest.fn(async () => true),
          releaseAnalysisSlot: jest.fn(async () => undefined),
        } as any,
        new ImportAnalysisStubPipeline(),
        new ImportProgressPublisher(sse as any, prisma as any),
        new ImportAnalysisRunWriter(prisma as any),
        new NoImportAiEstimate(),
      );
      const csvJob: ImportAnalyzeJobData = {
        run_id: 20,
        public_id: PUBLIC_CSV,
        store_id: 8,
        organization_id: 4,
        user_id: 50,
        roles: ['owner'],
        permissions: ['store:imports:use'],
        request_id: `import-run-${PUBLIC_CSV}`,
        revision: 0,
        enqueued_at: new Date().toISOString(),
      };

      // The CSV finishes while the three scans are still being read.
      const csv = await fastProcessor.process(fakeJob(csvJob) as any, 'csv');
      expect(csv).toEqual({ outcome: 'analyzed' });
      expect(runs.find((r) => r.id === 20)).toMatchObject({ status: 'ready', lane: 'fast' });
      expect(runs.filter((r) => r.id >= 10 && r.id < 20).map((r) => r.status)).toEqual([
        'analyzing',
        'analyzing',
        'analyzing',
      ]);

      releaseScans();
      expect(await Promise.all(scans)).toEqual([
        { outcome: 'read' },
        { outcome: 'read' },
        { outcome: 'read' },
      ]);
    });
  });
});
