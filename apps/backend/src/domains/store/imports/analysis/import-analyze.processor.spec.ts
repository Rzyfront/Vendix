import { DelayedError, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportRunsService } from '../runs/import-runs.service';
import {
  ImportAnalysisPipeline,
  ImportAnalysisStubPipeline,
  type ImportAnalysisContext,
  type ImportAnalysisResult,
} from './import-analysis-pipeline';
import { ImportAnalyzeProcessor } from './import-analyze.processor';
import {
  IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS,
  type ImportAnalyzeJobData,
} from './import-analyze.types';
import { hasRegisteredAiConsent } from './ai-consent';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { IMPORT_PROGRESS_TUNING } from '../progress/import-progress.constants';
import { roundImportEtaSeconds } from '../progress/import-eta-estimator';
import { Prisma } from '@prisma/client';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { AiEstimatePort, NoImportAiEstimate } from './ai-estimate.port';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { ImportAnalysisStorageError, ImportAnalysisUnreadableError } from './import-analysis-pipeline';
import { ImportFastLanePipeline } from './import-fast-lane.pipeline';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';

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
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
      if (v && typeof v === 'object' && 'equals' in v) {
        return v.equals === Prisma.DbNull
          ? row[k] == null
          : JSON.stringify(row[k]) === JSON.stringify(v.equals);
      }
      return row[k] === v;
    });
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

const fakeJob = (data: ImportAnalyzeJobData) => {
  const job = {
    data,
    moveToDelayed: jest.fn(async () => undefined),
    updateData: jest.fn(async (next: ImportAnalyzeJobData) => {
      job.data = next;
    }),
  };
  return job;
};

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
  let prisma: ReturnType<typeof fakePrisma>;

  const processorWith = (
    pipeline: ImportAnalysisPipeline,
    estimates: AiEstimatePort = new NoImportAiEstimate(),
    rereads?: { rescue: jest.Mock },
  ) =>
    new ImportAnalyzeProcessor(
      service,
      limits as any,
      pipeline,
      new ImportProgressPublisher(sse as any, prisma as any),
      new ImportAnalysisRunWriter(prisma as any),
      estimates,
      rereads as any,
    );
  const progressEvents = () => sse.pushToUser.mock.calls.map((call) => call[2]);

  beforeEach(() => {
    runs = [runRow()];
    limits = {
      acquireAnalysisSlot: jest.fn(async () => true),
      releaseAnalysisSlot: jest.fn(async () => undefined),
    };
    sse = { push: jest.fn(), pushToUser: jest.fn() };
    prisma = fakePrisma(runs);
    service = new ImportRunsService(
      prisma as any,
      { add: jest.fn(), getJob: jest.fn() } as any,
      {} as any,
      { log: jest.fn() } as any,
      undefined as any,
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
      expect(runs[0].failure_code).toBe('analysis_infra');
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('el regreso tras una lectura IA pagada (phase after_ai) nunca falla por esperar cupo: se sigue posponiendo', async () => {
      runs[0].status = 'analyzing';
      limits.acquireAnalysisSlot.mockResolvedValueOnce(false);
      const job = fakeJob(
        snapshot({
          phase: 'after_ai',
          enqueued_at: new Date(Date.now() - 31 * 60_000).toISOString(),
        }),
      );
      const processor = processorWith(new ImportAnalysisStubPipeline());

      await expect(processor.process(job as any, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      expect(runs[0].status).toBe('analyzing');
      expect(runs[0].failure_code).toBeUndefined();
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

    it('entre escrituras (cada 5 s) una cancelación se nota en ~1 s, sin escribir la fila', async () => {
      jest.useFakeTimers({ now: Date.parse('2026-12-14T10:00:00.000Z') });
      try {
        const reported: boolean[] = [];
        const reading = (done: number) => [
          { stage: 'reading', phase: 'analysis', status: 'running', unit: 'files', done, total: 10 },
        ] as any;
        const processor = processorWith(
          new ScriptedPipeline(async (ctx) => {
            reported.push(await ctx.report(reading(1))); // first report: written
            runs[0].status = 'cancelled'; // POST :public_id/cancel meanwhile
            reported.push(await ctx.report(reading(2))); // same second: no read
            jest.setSystemTime(Date.now() + IMPORT_PROGRESS_TUNING.cancelCheckMinIntervalMs);
            reported.push(await ctx.report(reading(3))); // 1 s later: noticed
            return { status: 'ready', stage_progress: reading(3) };
          }),
        );

        await processor.process(fakeJob(snapshot()) as any, 't');

        expect(reported).toEqual([true, true, false]);
        expect(runs[0].status).toBe('cancelled');
        expect(runs[0].stage_progress).toEqual([
          expect.objectContaining({ stage: 'reading', done: 1 }),
        ]);
      } finally {
        jest.useRealTimers();
      }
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
      expect(runs[0].failure_code).toBe('analysis_infra');
      expect(limits.releaseAnalysisSlot).toHaveBeenCalled();
    });
  });

  /** u6-21a · R6: a passing failure of S3 is not the fault of the file. */
  describe('S3 no responde', () => {
    const down = () =>
      new ScriptedPipeline(async () => {
        throw new ImportAnalysisStorageError(new Error('ECONNRESET'));
      });

    it('el job se repite más tarde, el run sigue en análisis y su cupo queda libre; al volver S3 termina', async () => {
      const job = fakeJob(snapshot());
      const before = Date.now();
      await expect(processorWith(down()).process(job as any, 'tok')).rejects.toBeInstanceOf(DelayedError);
      expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
      const [[at]] = job.moveToDelayed.mock.calls as unknown as [[number]];
      expect(at).toBeGreaterThanOrEqual(before + 20_000);
      expect(job.data.storage_retries).toBe(1);
      expect(runs[0].status).toBe('analyzing');
      expect(runs[0].failure_code ?? null).toBeNull();
      expect(limits.releaseAnalysisSlot).toHaveBeenCalledTimes(1);

      expect(await processorWith(new ImportAnalysisStubPipeline()).process(job as any, 'tok')).toEqual({ outcome: 'analyzed' });
      expect(runs[0].status).toBe('ready');
    });

    it('si tras 3 reintentos sigue caído, el run falla y lo ve el monitor', async () => {
      const job = fakeJob(snapshot());
      const processor = processorWith(down());
      for (let i = 0; i < 3; i++) await expect(processor.process(job as any, 't')).rejects.toBeInstanceOf(DelayedError);
      await expect(processor.process(job as any, 't')).rejects.toBeInstanceOf(UnrecoverableError);
      expect(job.moveToDelayed).toHaveBeenCalledTimes(3);
      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });
  });

  /**
   * u2-03 · §3.2, §7.2 «Regla de consentimiento» (S19, S20).
   * Como dueño que sube un PDF escaneado, quiero que el análisis se detenga a
   * pedirme permiso antes de leerlo con IA, con el estimado si existe, sin
   * gastar nada de la cuota de IA de mi tienda hasta que yo acepte.
   */
  describe('carril rápido: consentimiento de IA (u2-03)', () => {
    // PDF opens with O3.
    useImportScope();

    const scannedPdf = () =>
      new ScriptedPipeline(async (ctx) => {
        const { stage_progress } = await new ImportAnalysisStubPipeline().analyze(ctx);
        return {
          status: 'needs_input',
          needs_input_reason: 'ai_consent',
          ai_work: [{ source_id: 31, kind: 'pdf_image_pages', pages: [1, 2, 3] }],
          stage_progress,
        };
      });

    /**
     * The real fast-lane pipeline (E0–E2) over a scanned PDF of store 7, with
     * the real `ImportPlanCapabilitiesService` on a fake store pool: whatever
     * the analysis does with the plan reaches `pool`.
     */
    const realScannedPdf = () => {
      const pool = {
        getStatus: jest.fn(async () => ({ windows: [{ key: 'month', tokens_cap: 100_000 }] })),
        check: jest.fn(),
        consume: jest.fn(),
      };
      const pdf = Buffer.from(
        '%PDF-1.4\n1 0 obj << /Type /XObject /Subtype /Image >> endobj\n%%EOF',
        'latin1',
      );
      const sourceRow = {
        id: 31,
        run_id: 1,
        store_id: 7,
        s3_key: 'imports/3/7/run/31',
        file_name: 'escaneo.pdf',
        mime: 'application/pdf',
        size_bytes: pdf.length,
        storage_status: 'stored',
      };
      const sourcesPrisma = {
        import_runs: prisma.import_runs,
        import_sources: {
          findMany: jest.fn(async ({ where }: Row) =>
            RequestContextService.getContext()?.store_id === sourceRow.store_id &&
            where.run_id === sourceRow.run_id
              ? [sourceRow]
              : [],
          ),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
      };
      const pages = {
        classifyPdfPages: jest.fn(async () => ({
          page_count: 3,
          page_range: { from: 1, to: 3 },
          pages: [1, 2, 3].map((page_number) => ({
            page_number,
            mode: 'image',
            text: '',
            text_chars: 0,
            width_pt: 612,
            height_pt: 792,
          })),
        })),
      };
      const pipeline = new ImportFastLanePipeline(
        sourcesPrisma as any,
        { downloadFile: jest.fn(async () => pdf) } as any,
        pages as any,
        new ImportPlanCapabilitiesService(pool as unknown as AiPoolService),
        { analyze: jest.fn(async () => ({ problems: [], fits: true })) } as any,
        { blockingOpen: jest.fn(async () => 0) } as any,
        { verifyStoredSource: jest.fn() } as any,
      );
      return { pipeline, pool };
    };

    it('un PDF escaneado deja el run en needs_input/ai_consent «sin estimado», sin encolar el carril IA ni tocar el pool', async () => {
      const { pipeline, pool } = realScannedPdf();
      const estimate = jest.spyOn(NoImportAiEstimate.prototype, 'estimate');

      const result = await processorWith(pipeline).process(fakeJob(snapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(runs[0]).toMatchObject({
        status: 'needs_input',
        needs_input_reason: 'ai_consent',
        lane: 'ai',
      });
      // «sin estimado» hasta u4-04: ni la columna K (`ai_estimate`) ni `ai_consent` cambian.
      expect(runs[0].ai_estimate).toBeUndefined();
      expect(runs[0].ai_consent).toBeUndefined();
      expect(estimate).toHaveBeenCalledTimes(1);
      expect(estimate).toHaveBeenCalledWith({
        run_id: 1,
        public_id: PUBLIC_A,
        store_id: 7,
        work: [{ source_id: 31, kind: 'pdf_image_pages', pages: [1, 2, 3] }],
      });
      // The pool WAS reached (plan read with `getStatus`), and nothing was
      // checked or charged. The fast lane cannot enqueue the AI lane at all:
      // it holds no AI-lane queue nor dispatcher (architecture.spec.ts).
      expect(pool.getStatus).toHaveBeenCalledWith(7);
      expect(pool.check).not.toHaveBeenCalled();
      expect(pool.consume).not.toHaveBeenCalled();
      expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'needs_input' });
    });

    const estimateValue = {
      tokens: 1000,
      tokens_with_margin: 1200,
      plan_month_percent: 3,
      by_source: [{ source_id: 31, pages: [{ n: 1, mode: 'image', tokens: 1000 }] }],
    };

    it('con estimador (u4-04) guarda su estimado una vez en ai_consent.estimate, sin aceptación y sin tocar ai_estimate (K)', async () => {
      const estimator = {
        estimate: jest.fn(async () => estimateValue),
      } as unknown as AiEstimatePort;

      await processorWith(scannedPdf(), estimator).process(fakeJob(snapshot()) as any, 't');

      expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(runs[0].ai_consent).toEqual({ estimate: estimateValue });
      expect(hasRegisteredAiConsent(runs[0].ai_consent)).toBe(false);
      expect(runs[0].ai_estimate).toBeUndefined();
      expect(estimator.estimate).toHaveBeenCalledTimes(1);
    });

    it('el estimado de la cascada K en ai_estimate sobrevive a la pausa por consentimiento', async () => {
      const classifierEstimate = { calls_max: 4, tokens_max: 8000 };
      runs[0].ai_estimate = classifierEstimate;
      const estimator = {
        estimate: jest.fn(async () => estimateValue),
      } as unknown as AiEstimatePort;

      await processorWith(scannedPdf(), estimator).process(fakeJob(snapshot()) as any, 't');

      expect(runs[0].ai_estimate).toEqual(classifierEstimate);
    });

    it('un estimado pendiente viejo (sin aceptar) se reemplaza por el estimado nuevo', async () => {
      runs[0].ai_consent = { estimate: { ...estimateValue, tokens: 1 } };
      const estimator = {
        estimate: jest.fn(async () => estimateValue),
      } as unknown as AiEstimatePort;

      const result = await processorWith(scannedPdf(), estimator).process(
        fakeJob(snapshot()) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(runs[0].ai_consent).toEqual({ estimate: estimateValue });
    });

    it('una aceptación que llega mientras el pase analiza se conserva: el run avanza sin pisarla', async () => {
      const accepted = {
        mode: 'all',
        accepted_by: 42,
        accepted_at: new Date(Date.now() + 60_000).toISOString(),
        estimate: estimateValue,
        accepted_estimate: { tokens_with_margin: 1200 },
        provider_note: null,
      };
      const estimator = {
        estimate: jest.fn(async () => ({ ...estimateValue, tokens: 5 })),
      } as unknown as AiEstimatePort;

      const result = await processorWith(
        new ScriptedPipeline(async (ctx) => {
          const out = await scannedPdf().analyze(ctx);
          runs[0].ai_consent = accepted;
          return out;
        }),
        estimator,
      ).process(fakeJob(snapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(runs[0].ai_consent).toBe(accepted);
    });

    it('re-análisis de un run que ya leyó con IA (aceptación anterior al pase): corre, pide permiso de nuevo con el estimado nuevo y la aceptación vieja ya no cubre las páginas nuevas', async () => {
      // «Agregar archivo» (u2-04): `ready → analyzing`, revision + 1, nuevo
      // pase `initial` encolado DESPUÉS de la aceptación de la lectura anterior.
      runs[0].status = 'analyzing';
      runs[0].revision = 1;
      runs[0].ai_consent = {
        mode: 'all',
        accepted_by: 42,
        accepted_at: '2026-12-13T10:00:00.000Z',
        estimate: { ...estimateValue, tokens: 1 },
        accepted_estimate: { tokens_with_margin: 2 },
        provider_note: null,
      };
      const estimator = {
        estimate: jest.fn(async () => estimateValue),
      } as unknown as AiEstimatePort;

      const result = await processorWith(scannedPdf(), estimator).process(
        fakeJob(snapshot({ revision: 1, enqueued_at: '2026-12-13T11:00:00.000Z' })) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(limits.acquireAnalysisSlot).toHaveBeenCalled();
      expect(runs[0]).toMatchObject({
        status: 'needs_input',
        needs_input_reason: 'ai_consent',
        revision: 1,
      });
      expect(runs[0].ai_consent).toEqual({ estimate: estimateValue });
      expect(hasRegisteredAiConsent(runs[0].ai_consent)).toBe(false);
    });

    it('re-análisis «sin estimado» con una aceptación anterior: ai_consent queda NULL (sin aceptación)', async () => {
      runs[0].status = 'analyzing';
      runs[0].revision = 1;
      runs[0].ai_consent = {
        mode: 'all',
        accepted_by: 42,
        accepted_at: '2026-12-13T10:00:00.000Z',
        estimate: estimateValue,
        accepted_estimate: { tokens_with_margin: 1200 },
        provider_note: null,
      };

      const result = await processorWith(scannedPdf()).process(
        fakeJob(snapshot({ revision: 1, enqueued_at: '2026-12-13T11:00:00.000Z' })) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'analyzed' });
      expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(runs[0].ai_consent).toBe(Prisma.DbNull);
    });

    it('un job de una revisión superada no cierra el run de la revisión nueva ni avisa nada', async () => {
      const result = await processorWith(
        new ScriptedPipeline(async (ctx) => {
          const { stage_progress } = await new ImportAnalysisStubPipeline().analyze(ctx);
          // «Agregar archivo» (u2-04) moved the run to revision 1 meanwhile.
          runs[0].revision = 1;
          return { status: 'ready', stage_progress };
        }),
      ).process(fakeJob(snapshot()) as any, 't');

      expect(result).toEqual({ outcome: 'skipped' });
      expect(runs[0]).toMatchObject({ status: 'analyzing', revision: 1 });
      expect(progressEvents().map((e: Row) => e.status)).not.toContain('ready');
      expect(progressEvents().map((e: Row) => e.status)).not.toContain('cancelled');
    });

    it('un estimador colgado retiene el slot como máximo 30 s: entonces el run pide permiso «sin estimado» y el slot se libera', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const estimator = {
          estimate: jest.fn(() => new Promise<never>(() => undefined)),
        } as unknown as AiEstimatePort;

        const pending = processorWith(scannedPdf(), estimator).process(
          fakeJob(snapshot()) as any,
          't',
        );
        await jest.advanceTimersByTimeAsync(IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS - 1);
        expect(limits.releaseAnalysisSlot).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        const result = await pending;

        expect(result).toEqual({ outcome: 'analyzed' });
        expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
        expect(runs[0].ai_consent).toBeUndefined();
        expect(limits.releaseAnalysisSlot).toHaveBeenCalledWith(7, PUBLIC_A);
      } finally {
        jest.useRealTimers();
      }
    });

    it('un primer pase reentregado mientras el carril IA lee (aceptación posterior a su encolado) se omite sin tocar el run', async () => {
      runs[0].status = 'analyzing';
      runs[0].ai_consent = {
        mode: 'all',
        accepted_by: 42,
        accepted_at: '2026-12-13T10:00:00.000Z',
        estimate: estimateValue,
        accepted_estimate: { tokens_with_margin: 1200 },
        provider_note: null,
      };

      const result = await processorWith(scannedPdf()).process(
        fakeJob(snapshot({ enqueued_at: '2026-12-13T09:59:00.000Z' })) as any,
        't',
      );

      expect(result).toEqual({ outcome: 'skipped' });
      expect(runs[0].status).toBe('analyzing');
      expect(limits.acquireAnalysisSlot).not.toHaveBeenCalled();
    });

    it('si el estimador falla, el run igual pide permiso «sin estimado»', async () => {
      const estimator = {
        estimate: jest.fn(async () => {
          throw new Error('pool ilegible');
        }),
      } as unknown as AiEstimatePort;

      await processorWith(scannedPdf(), estimator).process(fakeJob(snapshot()) as any, 't');

      expect(runs[0]).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(runs[0].ai_consent).toBeUndefined();
      expect(runs[0].ai_estimate).toBeUndefined();
    });

    it('con tope de IA 0 queda en ai_unavailable y no pide estimado', async () => {
      const estimate = jest.spyOn(NoImportAiEstimate.prototype, 'estimate');
      const processor = processorWith(
        new ScriptedPipeline(async () => ({
          status: 'needs_input',
          needs_input_reason: 'ai_unavailable',
          ai_work: [{ source_id: 31, kind: 'photo', pages: [1] }],
          stage_progress: [],
        })),
      );

      await processor.process(fakeJob(snapshot()) as any, 't');

      // Sin cupo de IA nunca se lee con IA: el run sigue en el carril rápido.
      expect(runs[0]).toMatchObject({
        status: 'needs_input',
        needs_input_reason: 'ai_unavailable',
        lane: 'fast',
      });
      expect(runs[0].ai_estimate).toBeUndefined();
      expect(runs[0].ai_consent).toBeUndefined();
      expect(estimate).not.toHaveBeenCalled();
    });

    it('un CSV termina en ready por el carril rápido, sin motivo y sin estimado', async () => {
      await processorWith(new ImportAnalysisStubPipeline()).process(fakeJob(snapshot()) as any, 't');

      expect(runs[0]).toMatchObject({ status: 'ready', needs_input_reason: null, lane: 'fast' });
      expect(runs[0].ai_estimate).toBeUndefined();
    });

    it('si ningún archivo se puede leer, el run queda failed/file_unreadable con el mensaje en español', async () => {
      const processor = processorWith(
        new ScriptedPipeline(async () => {
          throw new ImportAnalysisUnreadableError('No pudimos leer ninguno de los archivos.');
        }),
      );

      await expect(processor.process(fakeJob(snapshot()) as any, 't')).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'file_unreadable' });
      expect(runs[0].stage_progress[0]).toMatchObject({
        status: 'failed',
        message: 'No pudimos leer ninguno de los archivos.',
      });
    });

    it('el regreso del carril IA (phase after_ai) corre solo sobre un run en analyzing', async () => {
      const phases: string[] = [];
      const processor = processorWith(
        new ScriptedPipeline(async (ctx) => {
          phases.push(ctx.phase);
          return { status: 'ready', stage_progress: [] };
        }),
      );

      // En «uploaded» un regreso del carril IA no tiene sentido: se omite.
      expect(
        await processor.process(fakeJob(snapshot({ phase: 'after_ai' })) as any, 't'),
      ).toEqual({ outcome: 'skipped' });

      runs[0].status = 'analyzing';
      expect(
        await processor.process(fakeJob(snapshot({ phase: 'after_ai' })) as any, 't'),
      ).toEqual({ outcome: 'analyzed' });
      expect(phases).toEqual(['after_ai']);
      expect(runs[0]).toMatchObject({ status: 'ready', lane: 'ai' });
    });

    it('u4-06: si falla la pasada que cierra una relectura, vuelve a la revisión; sin relectura termina failed', async () => {
      const accepted_at = '2026-12-20T09:00:00.000Z';
      const rescue = jest.fn(async () => {
        runs[0].status = 'ready';
        return true;
      });
      const processor = processorWith(
        new ScriptedPipeline(async () => Promise.reject(new Error('boom'))),
        undefined,
        { rescue },
      );
      const last = () => processor.process(fakeJob(snapshot({ phase: 'after_ai' })) as any, 't');
      Object.assign(runs[0], {
        status: 'analyzing',
        ai_usage: { reread: { accepted_at, revision: 0, pause_seq: 0, tables: {} } },
      });
      await expect(last()).rejects.toThrow('IMPORT_ANALYSIS_FAILED');
      expect(rescue).toHaveBeenCalledWith({ id: 1, store_id: 7, revision: 0, ai_pause_seq: 0 }, { accepted_at });
      expect(runs[0].status).toBe('ready');

      // The mark of an earlier revision says nothing about this analysis.
      runs[0].status = 'analyzing';
      runs[0].ai_usage.reread.revision = -1;
      await expect(last()).rejects.toThrow('IMPORT_ANALYSIS_FAILED');
      expect(rescue).toHaveBeenCalledTimes(1);
      expect(runs[0]).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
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
          expect.arrayContaining([
            'type',
            'public_id',
            'status',
            'needs_input_reason',
            'stage',
            'percent',
            'counters',
            'eta_range',
            'message_key',
          ]),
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
          return { status: 'needs_input', needs_input_reason: 'decisions', stage_progress: progress };
        }),
      );

      await processor.process(fakeJob(snapshot()) as any, 't');

      const running = progressEvents().find((e) => e.status === 'analyzing' && e.stage === 'validating');
      expect(running).toMatchObject({
        eta_range: [expect.any(Number), expect.any(Number)],
        message_key: 'imports.progress.validating',
      });
      expect(progressEvents().at(-1)).toMatchObject({
        status: 'needs_input',
        needs_input_reason: 'decisions',
        percent: 100,
        eta_range: null,
        message_key: 'imports.status.needs_input.decisions',
      });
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
