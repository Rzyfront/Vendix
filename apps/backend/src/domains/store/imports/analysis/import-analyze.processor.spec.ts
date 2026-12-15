import { DelayedError, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportRunsService } from '../runs/import-runs.service';
import {
  ImportAnalysisPipeline,
  ImportAnalysisStubPipeline,
  type ImportAnalysisContext,
  type ImportAnalysisResult,
} from './import-analysis-pipeline';
import { ImportAnalyzeProcessor } from './import-analyze.processor';
import type { ImportAnalyzeJobData } from './import-analyze.types';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { IMPORT_PROGRESS_TUNING } from '../progress/import-progress.constants';
import { roundImportEtaSeconds } from '../progress/import-eta-estimator';

/**
 * T0.5 (odd/tasks/importador-universal.md §2.1 ejecutores, §5, §7 Aislamiento).
 *
 * Como dueño de una tienda, quiero que el análisis de mis archivos corra en
 * segundo plano SIEMPRE con el contexto de mi tienda y mis permisos (nunca con
 * el de otra tienda que se haya analizado antes), sin pasar de 2 análisis a la
 * vez en mi tienda ni de 10 minutos por análisis, y que se detenga si cancelo.
 */

type Row = Record<string, any>;

const PUBLIC_A = '11111111-1111-4111-8111-111111111111';
const PUBLIC_B = '22222222-2222-4222-8222-222222222222';

const snapshot = (over: Partial<ImportAnalyzeJobData> = {}): ImportAnalyzeJobData => ({
  run_id: 1,
  public_id: PUBLIC_A,
  store_id: 7,
  organization_id: 3,
  user_id: 42,
  roles: ['owner'],
  permissions: ['store:imports:use', 'store:products:create'],
  request_id: `import-run-${PUBLIC_A}`,
  revision: 0,
  enqueued_at: new Date().toISOString(),
  ...over,
});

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

const runRow = (over: Row = {}): Row => ({
  id: 1,
  public_id: PUBLIC_A,
  store_id: 7,
  organization_id: 3,
  user_id: 42,
  origin: 'ui',
  context: null,
  status: 'uploaded',
  revision: 0,
  stage_progress: [],
  ai_usage: {},
  expires_at: null,
  created_at: new Date(),
  updated_at: new Date(),
  ...over,
});

const fakeJob = (data: ImportAnalyzeJobData) => ({
  data,
  moveToDelayed: jest.fn(async () => undefined),
});

class ScriptedPipeline extends ImportAnalysisPipeline {
  constructor(
    private readonly impl: (ctx: ImportAnalysisContext) => Promise<ImportAnalysisResult>,
  ) {
    super();
  }
  analyze(ctx: ImportAnalysisContext) {
    return this.impl(ctx);
  }
}

describe('ImportAnalyzeProcessor', () => {
  let runs: Row[];
  let limits: { acquireAnalysisSlot: jest.Mock; releaseAnalysisSlot: jest.Mock };
  let service: ImportRunsService;
  let sse: { push: jest.Mock; pushToUser: jest.Mock };

  const processorWith = (pipeline: ImportAnalysisPipeline) =>
    new ImportAnalyzeProcessor(
      service,
      limits as any,
      pipeline,
      new ImportProgressPublisher(sse as any),
    );
  const progressEvents = () => sse.pushToUser.mock.calls.map((call) => call[2]);

  beforeEach(() => {
    runs = [runRow()];
    limits = {
      acquireAnalysisSlot: jest.fn(async () => true),
      releaseAnalysisSlot: jest.fn(async () => undefined),
    };
    sse = { push: jest.fn(), pushToUser: jest.fn() };
    service = new ImportRunsService(
      fakePrisma(runs) as any,
      { add: jest.fn(), getJob: jest.fn() } as any,
      {} as any,
      { log: jest.fn() } as any,
    );
    // Clean static fallback, as on a freshly started worker.
    (RequestContextService as any).currentContext = undefined;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('aislamiento del tenant', () => {
    it('restaura el contexto del snapshot con runIsolated (roles y permisos incluidos) y nunca con run', async () => {
      const runSpy = jest.spyOn(RequestContextService, 'run');
      const isolatedSpy = jest.spyOn(RequestContextService, 'runIsolated');
      let seen: Row | undefined;
      const processor = processorWith(
        new ScriptedPipeline(async () => {
          seen = { ...RequestContextService.getContext() };
          return { status: 'ready', stage_progress: [] };
        }),
      );

      await processor.process(fakeJob(snapshot()) as any, 'token');

      expect(isolatedSpy).toHaveBeenCalledTimes(1);
      expect(runSpy).not.toHaveBeenCalled();
      expect(seen).toEqual({
        is_super_admin: false,
        is_owner: true,
        store_id: 7,
        organization_id: 3,
        user_id: 42,
        roles: ['owner'],
        permissions: ['store:imports:use', 'store:products:create'],
        request_id: `import-run-${PUBLIC_A}`,
      });
    });

    it('no deja el tenant en el estático: fuera del job getContext() sigue vacío', async () => {
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await processor.process(fakeJob(snapshot()) as any, 'token');

      expect(RequestContextService.getContext()).toBeUndefined();
    });

    it('dos jobs de tiendas distintas intercalados ven cada uno su tienda, y uno no ve el run del otro', async () => {
      runs.push(runRow({ id: 2, public_id: PUBLIC_B, store_id: 8, organization_id: 4, user_id: 50 }));
      const seen: Record<string, number | undefined> = {};
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => (releaseA = resolve));
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          if (ctx.run.public_id === PUBLIC_A) await gateA;
          seen[ctx.run.public_id] = RequestContextService.getContext()?.store_id;
          return { status: 'ready', stage_progress: [] };
        }),
      );

      const jobA = processor.process(fakeJob(snapshot()) as any, 't');
      const jobB = processor.process(
        fakeJob(
          snapshot({
            run_id: 2,
            public_id: PUBLIC_B,
            store_id: 8,
            organization_id: 4,
            user_id: 50,
            request_id: `import-run-${PUBLIC_B}`,
          }),
        ) as any,
        't',
      );
      await jobB;
      releaseA();
      await jobA;

      expect(seen).toEqual({ [PUBLIC_A]: 7, [PUBLIC_B]: 8 });
      expect(runs.map((r) => r.status)).toEqual(['ready', 'ready']);

      // A job whose snapshot points at another store's run finds nothing.
      runs[1].status = 'uploaded';
      const forged = await processor.process(
        fakeJob(snapshot({ run_id: 2, public_id: PUBLIC_B })) as any,
        't',
      );
      expect(forged).toEqual({ outcome: 'skipped' });
      expect(runs[1].status).toBe('uploaded');
    });
  });

  describe('estados y límites', () => {
    it('camino feliz: uploaded → analyzing → ready con las 5 etapas hechas, y libera su cupo', async () => {
      const processor = processorWith(new ImportAnalysisStubPipeline());

      const result = await processor.process(fakeJob(snapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(runs[0].status).toBe('ready');
      expect(runs[0].stage_progress.map((s: Row) => [s.stage, s.status])).toEqual([
        ['reading', 'done'],
        ['detecting', 'done'],
        ['classifying', 'done'],
        ['relating', 'done'],
        ['validating', 'done'],
      ]);
      expect(limits.acquireAnalysisSlot).toHaveBeenCalledWith(7, PUBLIC_A);
      expect(limits.releaseAnalysisSlot).toHaveBeenCalledWith(7, PUBLIC_A);
    });

    it('sin cupo en la tienda (ya hay 2 análisis) el job se pospone, no falla, y el run sigue en «uploaded»', async () => {
      limits.acquireAnalysisSlot.mockResolvedValueOnce(false);
      const job = fakeJob(snapshot());
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await expect(processor.process(job as any, 'tok')).rejects.toBeInstanceOf(DelayedError);

      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(runs[0].status).toBe('uploaded');
      expect(limits.releaseAnalysisSlot).not.toHaveBeenCalled();
    });

    it('si espera cupo más del máximo, el run falla con un mensaje en español', async () => {
      limits.acquireAnalysisSlot.mockResolvedValueOnce(false);
      const job = fakeJob(snapshot({ enqueued_at: new Date(Date.now() - 31 * 60_000).toISOString() }));
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await expect(processor.process(job as any, 'tok')).rejects.toBeInstanceOf(UnrecoverableError);
      expect(runs[0].status).toBe('failed');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('un run ya cancelado se omite sin pedir cupo', async () => {
      runs[0].status = 'cancelled';
      const processor = processorWith(new ImportAnalysisStubPipeline());

      expect(await processor.process(fakeJob(snapshot()) as any, 't')).toEqual({ outcome: 'skipped' });
      expect(limits.acquireAnalysisSlot).not.toHaveBeenCalled();
      expect(runs[0].status).toBe('cancelled');
    });

    it('si el usuario cancela durante el análisis, el worker se detiene, el run queda «cancelled» y libera el cupo', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          runs[0].status = 'cancelled'; // POST :public_id/cancel meanwhile
          if (await ctx.isCancelled()) {
            return new ImportAnalysisStubPipeline().analyze(ctx);
          }
          return { status: 'ready', stage_progress: [] };
        }),
      );

      expect(await processor.process(fakeJob(snapshot()) as any, 't')).toEqual({ outcome: 'cancelled' });
      expect(runs[0].status).toBe('cancelled');
      expect(limits.releaseAnalysisSlot).toHaveBeenCalledWith(7, PUBLIC_A);
    });

    it('a los 10 minutos corta el análisis: run «failed» con la etapa en curso marcada y su mensaje', async () => {
      jest.useFakeTimers();
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          const progress = (await new ImportAnalysisStubPipeline().analyze({
            ...ctx,
            report: async () => true,
          })).stage_progress;
          progress[1] = { ...progress[1], status: 'running' };
          await ctx.report(progress);
          return new Promise<never>(() => undefined); // hangs
        }),
      );

      const pending = processor.process(fakeJob(snapshot()) as any, 't');
      const assertion = expect(pending).rejects.toBeInstanceOf(UnrecoverableError);
      await jest.advanceTimersByTimeAsync(IMPORT_LIMITS.analysisTimeoutMs);
      await assertion;

      expect(runs[0].status).toBe('failed');
      expect(runs[0].stage_progress[1]).toMatchObject({
        stage: 'detecting',
        status: 'failed',
        message: expect.stringContaining('10 minutos'),
      });
      expect(limits.releaseAnalysisSlot).toHaveBeenCalledWith(7, PUBLIC_A);
    });

    it('un error del pipeline deja el run «failed» y termina el job como fallido para el monitor', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async () => {
          throw new Error('boom');
        }),
      );

      await expect(processor.process(fakeJob(snapshot()) as any, 't')).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(runs[0].status).toBe('failed');
      expect(limits.releaseAnalysisSlot).toHaveBeenCalled();
    });
  });
  /**
   * S6 · §5 Transporte. Como dueño que inició el análisis, quiero ver su avance
   * en vivo con un tiempo estimado, y que el resto del personal no lo reciba.
   */
  describe('progreso por SSE (S6)', () => {
    it('publica import.progress solo al usuario que inició el run, nunca al subject de tienda', async () => {
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await processor.process(fakeJob(snapshot()) as any, 't');

      expect(sse.push).not.toHaveBeenCalled();
      expect(sse.pushToUser).toHaveBeenCalled();
      for (const [storeId, userId] of sse.pushToUser.mock.calls) {
        expect([storeId, userId]).toEqual([7, 42]);
      }
      const events = progressEvents();
      expect(events[0]).toMatchObject({
        type: 'import.progress',
        public_id: PUBLIC_A,
        status: 'analyzing',
        stage: 'reading',
      });
      expect(events.at(-1)).toMatchObject({ status: 'ready', stage: 'validating', percent: 100 });
      // payload mínimo: sin mensajes, fechas ni ids numéricos
      for (const event of events) {
        expect(Object.keys(event).sort()).toEqual(
          expect.arrayContaining(['type', 'public_id', 'status', 'stage', 'percent', 'counts']),
        );
        expect(event).not.toHaveProperty('message');
        expect(event).not.toHaveProperty('run_id');
        expect(event).not.toHaveProperty('id');
      }
    });

    it('el avance va al usuario que inició el run aunque el job lo procese otro contexto', async () => {
      runs[0].user_id = 55; // el run es de otro usuario de la misma tienda
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await processor.process(fakeJob(snapshot()) as any, 't');

      expect(new Set(sse.pushToUser.mock.calls.map((call) => call[1]))).toEqual(new Set([55]));
    });

    it('guarda y publica la estimación del análisis desde el costo base de la etapa', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          const progress = (await new ImportAnalysisStubPipeline().analyze({
            ...ctx,
            report: async () => true,
          })).stage_progress;
          progress[4] = { ...progress[4], status: 'running', done: 0, total: 1000, finished_at: null };
          await ctx.report(progress);
          expect(runs[0].stage_progress[4].eta_seconds).toBe(
            roundImportEtaSeconds(1000 * IMPORT_PROGRESS_TUNING.baseSecondsPerUnit.row),
          );
          progress[4] = { ...progress[4], status: 'done', done: 1000 };
          return { status: 'needs_input', stage_progress: progress };
        }),
      );

      await processor.process(fakeJob(snapshot()) as any, 't');

      const running = progressEvents().find((e) => e.status === 'analyzing' && e.stage === 'validating');
      expect(running).toMatchObject({ eta_seconds: expect.any(Number), slow: false });
      expect(progressEvents().at(-1)).toMatchObject({ status: 'needs_input', percent: 100 });
      expect(runs[0].stage_progress[4]).toMatchObject({ status: 'done', eta_seconds: 0 });
    });

    it('si el análisis falla, el usuario recibe el estado «failed» con la etapa alcanzada', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async () => {
          throw new Error('boom');
        }),
      );

      await expect(processor.process(fakeJob(snapshot()) as any, 't')).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(progressEvents().at(-1)).toMatchObject({ status: 'failed', public_id: PUBLIC_A });
    });

    it('si el usuario cancela, recibe «cancelled» y no se publica nada después', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          runs[0].status = 'cancelled';
          return new ImportAnalysisStubPipeline().analyze(ctx);
        }),
      );

      expect(await processor.process(fakeJob(snapshot()) as any, 't')).toEqual({ outcome: 'cancelled' });
      expect(progressEvents().at(-1)).toMatchObject({ status: 'cancelled' });
    });

    it('un fallo del hub SSE no rompe el análisis', async () => {
      sse.pushToUser.mockImplementation(() => {
        throw new Error('hub down');
      });
      const processor = processorWith(new ImportAnalysisStubPipeline());

      expect(await processor.process(fakeJob(snapshot()) as any, 't')).toEqual({ outcome: 'analyzed' });
      expect(runs[0].status).toBe('ready');
    });

    it('un job omitido (run ya cancelado) no publica nada', async () => {
      runs[0].status = 'cancelled';
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await processor.process(fakeJob(snapshot()) as any, 't');
      expect(sse.pushToUser).not.toHaveBeenCalled();
    });
  });
});
