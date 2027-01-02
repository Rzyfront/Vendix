/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the reader only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));
// Only the class token: the top-up balance is a fake below.
jest.mock('../../subscriptions/services/ai-topup.service', () => ({
  AiTopupService: class AiTopupService {},
}));

import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DelayedError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { AiExtractionError } from '@common/ai-ingest/extraction/ai-extraction.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { AiConsentService } from '../ai/ai-consent.service';
import { ImportAiController } from '../ai/import-ai.controller';
import { ImportAiCostEstimator } from '../ai/import-ai-cost-estimator';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { FakeRedis } from '../apply/import-apply.fakes-spec';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import {
  importAiResumeJobId,
  importAiResumeNowJobId,
  importRunRequestId,
  type ImportAiConsent,
  type StageProgress,
} from '../contracts/imports-contract';
import {
  GenericDocumentExtractor,
  type GenericExtractResult,
} from '../extract/document/generic-document.extractor';
import type { PageRereadService } from '../extract/document/page-reread.service';
import { buildImportProgressEvent } from '../progress/import-progress.event';
import { ImportRunOutcomesService } from '../runs/import-run-outcomes.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunAccessService, stagingEditLease } from '../staging/import-run-access.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeRegistry,
  memoryPrisma,
} from '../staging/testing/staging-memory.double';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS, resumeAcceptedEstimate } from './ai-pause.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';
import { ImportAiLaneSlotsService } from './import-ai-lane-slots.service';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { IMPORT_ANALYZE_AI_INFRA_RETRIES, ImportAnalyzeAiProcessor } from './import-analyze-ai.processor';
import { importAiAcceptedMark } from './import-analyze-ai.types';

/**
 * u4-05 · pausa y reanudación por agotamiento de la cuota de IA (§8.5, §8.5.1).
 *
 * Como dueño de una tienda en el importador universal, quiero que cuando se
 * acaba mi saldo de IA a mitad de un PDF la lectura se pause sin perder lo
 * leído y pueda reanudarla (ahora tras una recarga, o a la hora en que vuelve
 * el saldo si cabe en la vida del borrador), para no pagar dos veces ni
 * empezar de cero.
 *
 * Pasos: subir un PDF escaneado de 40 páginas → aceptar «Leer todo» → el
 * saldo se acaba en el lote 10 → la tarjeta dice «Leímos 18 de 40 páginas» y
 * ofrece «Comprar recarga», «Reanudar a las <hora>» (si cabe), «Continuar con
 * lo leído» y «Escribir a mano» → comprar una recarga → «Reanudar ahora» lee
 * solo las páginas 19–40.
 *
 * Criterios observables: las páginas 1–18 quedan en staging y 19–40
 * pendientes; con la ventana semanal agotada no aparece «Reanudar a las
 * <hora>»; con un plan de tope 0 solo «Seguir sin IA» y «Escribir a mano»;
 * ningún lote guardado se vuelve a pedir ni se cobra a otra tienda.
 *
 * Harness: the real reader (u4-02), the real AI-lane worker, dispatcher,
 * consent service, run view and controller over the in-memory staging; a
 * store-scoped Prisma double, a BullMQ queue double (ids, delays, retained
 * jobs, `moveToDelayed`) and a per-store AI pool double that charges the
 * store of the async context (as the AI engine does).
 */

const ORG = 10;
const STORE_A = 1;
const STORE_B = 2;
const AUTHOR_A = { store_id: STORE_A, organization_id: ORG, user_id: 100, permissions: ['store:imports:use'] };
const AUTHOR_B = { store_id: STORE_B, organization_id: ORG, user_id: 200, permissions: ['store:imports:use'] };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Tokens the fake model spends per batch of 2 pages (75 per page). */
const BATCH = 150;
const PAGE_ESTIMATE = 4_500;

type Author = typeof AUTHOR_A;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// ─── Model answer (one row per page) ────────────────────────────────────────

function pagesOf(opts: { messages: { content: unknown }[] }): number[] {
  const parts = (opts.messages[0].content as { type: string; text?: string }[]) ?? [];
  const text = parts.find((p) => p.type === 'text')?.text ?? '';
  const m = /Páginas de este lote: ([\d, ]+)/.exec(text);
  return m ? m[1].split(',').map((x) => Number(x.trim())) : [1];
}

function priceListAnswer(opts: { messages: { content: unknown }[] }): GenericExtractResult {
  return {
    document_kind: 'list',
    document_header: [],
    tables: pagesOf(opts).map((page) => ({ page, headers: ['Producto', 'Precio'], rows: [[`Producto pág ${page}`, '12.500']] })),
    warnings: [],
  };
}

// ─── Doubles ────────────────────────────────────────────────────────────────

/** Store scope of `StorePrismaService` (store of the async context) over the memory rows. */
function storeScoped(base: any): any {
  const scope = (delegate: any) => {
    const withStore = (args: any = {}) => {
      const store = RequestContextService.getContext()?.store_id;
      return store == null ? args : { ...args, where: { AND: [args.where ?? {}, { store_id: store }] } };
    };
    return {
      ...delegate,
      findFirst: (a?: any) => delegate.findFirst(withStore(a)),
      findMany: (a?: any) => delegate.findMany(withStore(a)),
      count: (a?: any) => delegate.count(withStore(a)),
      updateMany: (a: any) => delegate.updateMany(withStore(a)),
      deleteMany: (a?: any) => delegate.deleteMany(withStore(a)),
    };
  };
  return { ...base, import_runs: scope(base.import_runs), import_sources: scope(base.import_sources), withoutScope: () => base };
}

/** BullMQ 5 job double: state, delay, `moveToDelayed`, `updateData`, `remove`. */
class FakeJob {
  state: 'waiting' | 'delayed' | 'active' | 'completed' | 'failed' = 'waiting';
  runAt = 0;
  moves = 0;
  returnvalue: any = undefined;
  failedReason: string | null = null;
  constructor(
    private readonly queue: FakeQueue,
    readonly id: string,
    readonly name: string,
    public data: any,
  ) {}
  async getState() {
    return this.state;
  }
  async remove() {
    if (this.state === 'active') throw new Error(`Job ${this.id} is locked`);
    this.queue.jobs.delete(this.id);
    this.queue.removed.push(this.id);
  }
  async updateData(data: any) {
    this.data = data;
  }
  async moveToDelayed(timestamp: number) {
    this.state = 'delayed';
    this.runAt = timestamp;
    this.moves += 1;
  }
}

/** BullMQ 5 queue double: custom ids without «:», retained jobs swallow a same-id `add`. */
class FakeQueue {
  readonly jobs = new Map<string, FakeJob>();
  readonly added: FakeJob[] = [];
  readonly removed: string[] = [];
  async add(name: string, data: any, opts: { jobId: string; delay?: number }) {
    if (opts.jobId.includes(':')) throw new Error('Custom Id cannot contain :');
    const existing = this.jobs.get(opts.jobId);
    if (existing) return existing;
    const job = new FakeJob(this, opts.jobId, name, data);
    job.state = opts.delay ? 'delayed' : 'waiting';
    job.runAt = Date.now() + (opts.delay ?? 0);
    this.jobs.set(job.id, job);
    this.added.push(job);
    return job;
  }
  async getJob(id: string) {
    return this.jobs.get(id);
  }
  async getJobs(states: string[]) {
    return [...this.jobs.values()].filter((j) => states.includes(j.state));
  }
  due(now = Date.now()): FakeJob[] {
    return [...this.jobs.values()].filter((j) => (j.state === 'waiting' || j.state === 'delayed') && j.runAt <= now);
  }
}

/** Redis double for the per-store AI readers (`ACQUIRE_SLOT` semantics). */
function slotRedis() {
  const sets = new Map<string, Map<string, number>>();
  return {
    sets,
    eval: jest.fn(async (_script: string, _n: number, key: string, member: string, max: string, now: string, ttl: string) => {
      const set = sets.get(key) ?? new Map<string, number>();
      sets.set(key, set);
      for (const [m, until] of set) if (until <= Number(now)) set.delete(m);
      if (!set.has(member) && set.size >= Number(max)) return 0;
      set.set(member, Number(now) + Number(ttl) * 1000);
      return 1;
    }),
    zrem: jest.fn(async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0)),
  };
}

interface StorePool {
  /** Monthly cap: 0 = a plan without AI. */
  planCap: number;
  /** Tokens left in the window that runs out. */
  free: number;
  window: 'window' | 'week';
  resetsAt: Date;
  topup: number;
  suspended: boolean;
}

function build() {
  const db = new MemoryDb();
  const base = memoryPrisma(db);
  const prisma = storeScoped(base);
  const repo = new MemoryStagingRepository(db);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);

  // Per-store AI pool: `check` / `getStatus` as AiPoolService, charging the
  // store of the async context (the AI engine charges `getStoreId()`).
  const pools = new Map<number, StorePool>();
  const poolOf = (storeId: number): StorePool => {
    let p = pools.get(storeId);
    if (!p) {
      p = { planCap: 5_000_000, free: 1_000_000, window: 'window', resetsAt: new Date(Date.now() + 3 * HOUR), topup: 0, suspended: false };
      pools.set(storeId, p);
    }
    return p;
  };
  const charges: { store_id: number; tokens: number; from: 'plan' | 'topup' }[] = [];
  const charge = (storeId: number, tokens: number) => {
    const p = poolOf(storeId);
    const fromPlan = Math.min(Math.max(0, p.free), tokens);
    p.free -= fromPlan;
    if (fromPlan) charges.push({ store_id: storeId, tokens: fromPlan, from: 'plan' });
    const rest = tokens - fromPlan;
    // A plan without AI never spends a top-up (ai-pool.service.ts).
    if (rest > 0 && p.planCap > 0) {
      p.topup -= rest;
      charges.push({ store_id: storeId, tokens: rest, from: 'topup' });
    }
  };
  const windowCap = 1_000_000;
  const poolFake = {
    check: jest.fn(async (storeId: number) => {
      const p = poolOf(storeId);
      const blocked = { key: p.window, resets_at: p.resetsAt.toISOString(), tokens_cap: windowCap, tokens_used: windowCap };
      if (p.planCap <= 0) {
        return { allowed: false, source: 'plan', status: 'blocked', blockedBy: { key: 'month', resets_at: null, tokens_cap: 0, tokens_used: 0 } };
      }
      if (p.free > 0) return { allowed: true, source: 'plan', status: 'ok', blockedBy: null };
      if (p.topup > 0) return { allowed: true, source: 'topup', status: 'topup', blockedBy: blocked, topupTokens: p.topup };
      return { allowed: false, source: 'plan', status: 'blocked', blockedBy: blocked };
    }),
    getStatus: jest.fn(async (storeId: number) => {
      const p = poolOf(storeId);
      if (p.planCap <= 0) {
        return {
          windows: [
            { key: 'window', tokens_cap: 0, tokens_used: 0, resets_at: null },
            { key: 'week', tokens_cap: 0, tokens_used: 0, resets_at: null },
            { key: 'month', tokens_cap: 0, tokens_used: 0, resets_at: null },
          ],
        };
      }
      const left = Math.max(0, p.free);
      return {
        windows: [
          {
            key: 'window',
            tokens_cap: windowCap,
            tokens_used: p.window === 'window' ? windowCap - left : 0,
            resets_at: (p.window === 'window' ? p.resetsAt : new Date(Date.now() + 5 * HOUR)).toISOString(),
          },
          {
            key: 'week',
            tokens_cap: windowCap,
            tokens_used: p.window === 'week' ? windowCap - left : 0,
            resets_at: (p.window === 'week' ? p.resetsAt : new Date(Date.now() + 7 * DAY)).toISOString(),
          },
          { key: 'month', tokens_cap: p.planCap, tokens_used: 0, resets_at: new Date(Date.now() + 30 * DAY).toISOString() },
        ],
      };
    }),
  };
  const topups = { getActiveBalance: jest.fn(async (storeId: number) => ({ tokens: Math.max(0, poolOf(storeId).topup), next_expires_at: null })) };

  // S3: the stored originals (a deleted original is `objectExistsStrict` false).
  const objects = new Map<string, Buffer>();
  const s3 = {
    downloadFile: jest.fn(async (key: string) => objects.get(key) as Buffer),
    putObjectEncrypted: jest.fn(async (key: string, body: Buffer) => {
      objects.set(key, body);
      return { versionId: null };
    }),
    objectExistsStrict: jest.fn(async (key: string) => objects.has(key)),
  };
  const documents = {
    openPdf: jest.fn(async () => ({ close: jest.fn(async () => undefined), page_count: 500 })),
    prepareForAi: jest.fn(async (_file: unknown, o: { pageRange: { from: number; to: number } }) => {
      const pages: { page_number: number; mode: string; text: string; image: string }[] = [];
      for (let n = o.pageRange.from; n <= o.pageRange.to; n++) {
        pages.push({ page_number: n, mode: 'image', text: '', image: `data:image/jpeg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}` });
      }
      return { source: 'pdf', pages, page_count: 500, unreadable_pages: [], page_range: o.pageRange };
    }),
  };

  // The model: one row per page; charges the context's store per batch.
  const calls: { store_id: number; request_id: string | undefined; range: string | undefined }[] = [];
  const hooksOfCall: { before?: (n: number) => Promise<void> | void } = {};
  let inFlight = 0;
  let maxInFlight = 0;
  const extraction = {
    extractWithUsage: jest.fn(async (o: any) => {
      const ctx = RequestContextService.getContext();
      const storeId = Number(ctx?.store_id);
      if (poolOf(storeId).suspended) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_004, undefined, { gate: 'state', subscription_state: 'suspended' });
      }
      calls.push({ store_id: storeId, request_id: ctx?.request_id, range: o.variables?.page_range });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await hooksOfCall.before?.(calls.length);
        await new Promise((r) => setImmediate(r));
        charge(storeId, BATCH);
        return {
          data: priceListAnswer(o),
          usage: { promptTokens: 90, completionTokens: 60, totalTokens: BATCH, calls: 1 },
        };
      } finally {
        inFlight -= 1;
      }
    }),
  };
  const aiEngine = { assertVisionModelLinked: jest.fn(async () => undefined) };

  const queue = new FakeQueue();
  // The fast lane: `add` keeps the job so that its state can be asked.
  const fastJobs = new Map<string, { state: string; data: any }>();
  const fastQueue = () => ({
    add: jest.fn(async (_name: string, data: any, opts: { jobId: string }) => {
      if (!fastJobs.has(opts.jobId)) fastJobs.set(opts.jobId, { state: 'waiting', data });
    }),
  });
  const fastLane = fastQueue();
  const fastProbe = {
    ...fastQueue(),
    getJob: async (id: string) => {
      const job = fastJobs.get(id);
      return job && { data: job.data, getState: async () => job.state, remove: async () => void fastJobs.delete(id) };
    },
    getJobs: async (states: string[]) => [...fastJobs.values()].filter((j) => states.includes(j.state)),
  };
  const dispatcher = new ImportAiLaneDispatcher(prisma, queue as any, fastProbe as any);
  const subscription = {
    canUseModule: jest.fn(async (storeId: number, _module: string) =>
      poolOf(storeId).suspended ? { allowed: false, mode: 'block', reason: 'SUBSCRIPTION_004' } : { allowed: true, mode: 'allow' },
    ),
  };
  const capabilities = new ImportPlanCapabilitiesService(poolFake as any);
  const hooks = { afterMove: jest.fn(async () => undefined) };
  const progress = { publish: jest.fn(async () => true), publishPersisted: jest.fn(async () => true) };
  /** u4-06: the reread rescue has its own spec; here, who the sweep hands the run to. */
  const rereads = {
    acceptanceOf: jest.fn(async (): Promise<string | null> => null),
    rescue: jest.fn(async () => true),
  };
  const pause = new AiPauseService(
    prisma,
    dispatcher,
    poolFake as any,
    capabilities,
    s3 as any,
    hooks as any,
    subscription as any,
    progress as any,
    rereads as any,
  );
  const runWriter = new ImportAnalysisRunWriter(prisma);
  const staging = new ImportStagingWriterService(
    prisma,
    repo as never,
    { tenantOf: (r: { store_id: number; organization_id: number }) => ({ store_id: r.store_id, organization_id: r.organization_id }) } as never,
    { validateDocuments: jest.fn(async () => undefined), revalidateTables: jest.fn(async () => undefined) } as never,
    { obsolete: jest.fn(async () => undefined), ensure: jest.fn(async () => undefined), find: jest.fn(async () => null), asked: jest.fn(async () => new Set()) } as never,
  );
  const reader = new GenericDocumentExtractor(
    prisma,
    s3 as never,
    documents as never,
    extraction as never,
    aiEngine as never,
    poolFake as never,
    staging,
    runWriter,
    pause,
    { capture: jest.fn() } as never,
    undefined,
    { sleep: async () => undefined },
  );
  const redis = slotRedis();
  const slots = new ImportAiLaneSlotsService(redis as any);
  const runs = {
    findForWorker: (id: number) => prisma.import_runs.findFirst({ where: { id } }),
    confirmAnalysisStopped: jest.fn(async () => false),
  };
  const processor = new ImportAnalyzeAiProcessor(
    runs as any,
    slots,
    reader,
    runWriter,
    progress as any,
    fastLane as any,
    pause,
  );
  const globalPrisma = {
    ai_engine_applications: { findFirst: jest.fn(async () => ({ config: { provider: 'openai', base_url: null } })) },
  };
  const estimator = new ImportAiCostEstimator(prisma, s3 as any, poolFake as any);
  const consent = new AiConsentService(
    prisma,
    globalPrisma as any,
    access,
    decisions,
    dispatcher,
    estimator,
    poolFake as any,
    staging,
    topups as any,
    pause,
  );
  const view = new ImportRunViewService(prisma, repo as any, fakeRegistry([]), decisions, access, capabilities, consent, undefined, undefined, undefined, pause);
  const analyzeQueue = fastQueue();
  const lifecycle = new ImportRunLifecycleService(prisma, analyzeQueue as any, access, view, decisions, {} as any, {} as any, {} as any);
  const response = { success: (data: unknown, message: string) => ({ success: true, data, message }) };
  const controller = new ImportAiController(consent, response as any, access, pause, {} as PageRereadService);

  return {
    db,
    prisma,
    poolOf,
    charges,
    charge,
    calls,
    hooksOfCall,
    inFlight: () => inFlight,
    maxInFlight: () => maxInFlight,
    objects,
    s3,
    queue,
    dispatcher,
    pause,
    hooks,
    reader,
    staging,
    processor,
    progress,
    rereads,
    fastLane,
    fastJobs,
    fastProbe,
    subscription,
    runs,
    redis,
    consent,
    view,
    access,
    controller,
    lifecycle,
  };
}

type World = ReturnType<typeof build>;

/** An analysis run with one scanned PDF of `pages` pages and «Leer todo» accepted. */
function seedReading(w: World, author: Author, pages: number, over: Record<string, unknown> = {}) {
  const created = new Date();
  const run = w.db.insert('import_runs', {
    public_id: randomUUID(),
    store_id: author.store_id,
    organization_id: ORG,
    user_id: author.user_id,
    number: 7,
    origin: 'importer',
    context: null,
    status: 'analyzing',
    needs_input_reason: null,
    revision: 3,
    ai_pause_seq: 0,
    ai_resets_at: null,
    ai_resume_job_id: null,
    ai_usage: { classifier_calls: 0 },
    error_detail: null,
    stage_progress: [],
    counters: {},
    created_at: created,
    expires_at: new Date(created.getTime() + 24 * HOUR),
    confirmed_revision: null,
    completed_at: null,
    undo_until: null,
    close_reason: null,
    failure_code: null,
    split_group_id: null,
    split_part: null,
    row_count: null,
  });
  const key = `imports/${ORG}/${author.store_id}/${run.public_id}/sha`;
  w.objects.set(key, Buffer.from('%PDF-1.7'));
  const source = w.db.insert('import_sources', {
    run_id: run.id,
    store_id: author.store_id,
    organization_id: ORG,
    sha256: 'a'.repeat(64),
    file_name: 'lista.pdf',
    size_bytes: BigInt(1000),
    format_class: 'pdf',
    mime: 'application/pdf',
    storage_status: 'stored',
    s3_key: key,
    lane: 'ai',
    pages_total: pages,
    page_count: pages,
    page_modes: range(1, pages).map((n) => ({ n, mode: 'image' })),
    pages_done: 0,
    pages_pending: range(1, pages),
    pages_failed_ai: null,
    ai_batches: null,
    row_count_estimate: null,
    origin_ref: null,
  });
  const tokens = pages * PAGE_ESTIMATE;
  const consent: ImportAiConsent = {
    mode: 'all',
    accepted_by: author.user_id,
    accepted_at: new Date(created.getTime() - 60_000).toISOString(),
    estimate: {
      tokens,
      tokens_with_margin: Math.ceil(tokens * 1.2),
      plan_month_percent: 1,
      by_source: [{ source_id: source.id, pages: range(1, pages).map((n) => ({ n, mode: 'image', tokens: PAGE_ESTIMATE })) }],
    },
    accepted_estimate: { tokens_with_margin: Math.ceil(tokens * 1.2) },
    provider_note: null,
  };
  const row = w.db.rows('import_runs', { id: run.id })[0];
  row.ai_consent = consent;
  Object.assign(row, over);
  return { run: row, source };
}

const runRow = (w: World, run: { id: number }) => w.db.rows('import_runs', { id: run.id })[0];
const sourceRow = (w: World, source: { id: number }) => w.db.rows('import_sources', { id: source.id })[0];
const stagedRows = (w: World, run: { id: number }) => w.db.rows('import_staging_rows', { run_id: run.id });

/** Runs one job as the BullMQ worker would (DelayedError keeps it delayed). */
async function runJob(w: World, job: FakeJob): Promise<FakeJob> {
  job.state = 'active';
  try {
    job.returnvalue = await w.processor.process(job as any, 'token');
    job.state = 'completed';
  } catch (error) {
    if (error instanceof DelayedError) {
      if (job.state === 'active') job.state = 'delayed';
    } else {
      job.state = 'failed';
      job.failedReason = (error as Error).message;
    }
  }
  return job;
}

/** Processes every due job until the queue is quiet. */
async function drain(w: World, max = 60): Promise<void> {
  for (let i = 0; i < max; i++) {
    const due = w.queue.due();
    if (!due.length) return;
    await runJob(w, due[0]);
  }
  throw new Error('the queue did not settle');
}

/** «Leer todo» was accepted: the AI lane is queued (the only door). */
async function startReading(w: World, author: Author, run: { id: number }) {
  const queued = await asUser(author, () => w.dispatcher.enqueue(run.id));
  expect(queued).toMatchObject({ enqueued: true });
  return w.queue.jobs.get((queued as { job_id: string }).job_id) as FakeJob;
}

async function viewOf(w: World, author: Author, run: { id: number }) {
  return asUser(author, async () => w.view.view(await w.access.reload(run as any)));
}

async function resume(w: World, author: Author, run: { public_id: string }, body: { revision: number; at_reset?: boolean }) {
  return asUser(author, () => w.controller.aiResume(run.public_id, body as any));
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<any> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(VendixHttpException);
  const response = (caught as VendixHttpException).getResponse() as any;
  expect(response.error_code ?? (caught as any).errorCode).toBe(code);
  return response;
}

const rangesRead = (w: World, run: { public_id: string }) =>
  w.calls.filter((c) => c.request_id === importRunRequestId(run.public_id)).map((c) => c.range);

/** Batches of 2 pages: '1-2', '3-4', … */
const batchesOf = (from: number, to: number) => range(0, (to - from + 1) / 2 - 1).map((i) => `${from + 2 * i}-${from + 2 * i + 1}`);

// ─── Specs ──────────────────────────────────────────────────────────────────

describe('alcance por fase (u6-00): con la lectura con IA apagada', () => {
  it('«ai-resume» (ahora y a la hora) responde 409 ai_off: la pausa no cambia, sin job ni llamadas a la IA', async () => {
    const w = build();
    const { run } = seedReading(w, AUTHOR_A, 8, { status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
    for (const at_reset of [false, true]) {
      const response = await expectCode(resume(w, AUTHOR_A, run, { revision: 3, at_reset }), 'IMPORT_RUN_STATE_CONFLICT');
      expect(JSON.stringify(response)).toContain('ai_off');
    }
    expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
    expect(w.queue.added).toHaveLength(0);
    expect(w.calls).toHaveLength(0);
  });
});

describe('AiPauseService · pausa y reanudación por cuota de IA (u4-05)', () => {
  // The AI reading is off until its phase (u6-00); these cases run as O5 leaves it.
  useImportScope();

  afterEach(() => jest.useRealTimers());

  describe('procesador con pool simulado: el saldo se acaba en el lote 10 de 40 páginas', () => {
    it('ventana diaria: «Leímos 18 de 40 páginas», 1–18 en staging, 19–40 pendientes, ai_quota con resets_at y «Reanudar a las <hora>»', async () => {
      const w = build();
      const resetsAt = new Date(Date.now() + 3 * HOUR);
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, window: 'window', resetsAt });
      const { run, source } = seedReading(w, AUTHOR_A, 40);
      const job = await startReading(w, AUTHOR_A, run);
      await drain(w);

      expect(job.state).toBe('completed');
      expect(job.returnvalue).toEqual({ outcome: 'paused' });
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 18));
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      expect(runRow(w, run).ai_resets_at).toEqual(resetsAt);
      expect(sourceRow(w, source).pages_pending).toEqual(range(19, 40));
      expect(stagedRows(w, run)).toHaveLength(18);

      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.sources[0]).toMatchObject({ pages_done: 18, pages_total: 40 });
      expect(view.needs_input_reason).toBe('ai_quota');
      expect(view.available_actions).toEqual(['buy_topup', 'resume_at_reset', 'continue_partial', 'manual_entry']);
      // §13.1: the author's bell on entering ai_quota (the hook of u2-07).
      expect(w.hooks.afterMove).toHaveBeenCalledWith(
        expect.objectContaining({
          run_id: run.id,
          store_id: STORE_A,
          from: { status: 'analyzing' },
          to: { status: 'needs_input', needs_input_reason: 'ai_quota' },
        }),
      );
    });

    it('ventana semanal agotada (vuelve después del vencimiento): sin «Reanudar a las <hora>», con las otras tres acciones; el borrador se extiende hasta 72 h', async () => {
      const w = build();
      const resetsAt = new Date(Date.now() + 5 * DAY);
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, window: 'week', resetsAt });
      const { run } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);

      const row = runRow(w, run);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      expect(row.ai_resets_at).toEqual(resetsAt);
      expect(row.expires_at).toEqual(new Date(row.created_at.getTime() + 72 * HOUR));
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toEqual(['buy_topup', 'continue_partial', 'manual_entry']);
      expect(view.available_actions).not.toContain('resume_at_reset');
      // «Reanudar a las <hora>» by API is refused too: the renewal does not fit.
      await expectCode(resume(w, AUTHOR_A, run, { revision: row.revision, at_reset: true }), 'IMPORT_RUN_STATE_CONFLICT');
    });

    it('plan con tope 0: ai_unavailable sin resets_at ni porcentaje, solo «Seguir sin IA» y «Escribir a mano»; nunca gasta recarga', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { planCap: 0, topup: 900_000 });
      const { run } = seedReading(w, AUTHOR_A, 4);
      await startReading(w, AUTHOR_A, run);
      await drain(w);

      expect(w.calls).toHaveLength(0);
      expect(w.charges).toHaveLength(0);
      const row = runRow(w, run);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_unavailable', ai_pause_seq: 0, ai_resets_at: null });
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toEqual(['skip_ai', 'manual_entry']);
      expect(view.ai_consent?.percent_of_available ?? null).toBeNull();
      expect(view.ai_consent).not.toHaveProperty('resets_at');
      // Without AI there is nothing to resume (D20: no plan-change CTA either).
      await expectCode(resume(w, AUTHOR_A, run, { revision: row.revision }), 'IMPORT_RUN_STATE_CONFLICT');
    });
  });

  describe('POST …/ai-resume', () => {
    it('ventana semanal agotada → recarga → «Reanudar ahora» pasa a analyzing y lee solo las páginas 19–40; ningún lote guardado se vuelve a pedir', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, window: 'week', resetsAt: new Date(Date.now() + 5 * DAY) });
      const { run, source } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      const revision = runRow(w, run).revision;

      // check.allowed = false → 409 with the renewal; nothing moves.
      const still = await expectCode(resume(w, AUTHOR_A, run, { revision }), 'IMPORT_AI_QUOTA_STILL_PAUSED');
      expect(still.details).toMatchObject({ resets_at: w.poolOf(STORE_A).resetsAt.toISOString() });
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });

      // A top-up: «Reanudar ahora» is offered and nothing resumes by itself.
      w.poolOf(STORE_A).topup = 100_000;
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toEqual(['resume_now', 'continue_partial', 'manual_entry']);
      expect(w.queue.due()).toHaveLength(0);

      const answer = await resume(w, AUTHOR_A, run, { revision });
      expect(answer.data).toEqual({ revision, status: 'analyzing', needs_input_reason: null });
      expect(runRow(w, run)).toMatchObject({ status: 'analyzing', ai_resume_job_id: importAiResumeNowJobId(run.public_id, 1) });
      await drain(w);

      expect(rangesRead(w, run)).toEqual([...batchesOf(1, 18), ...batchesOf(19, 40)]);
      expect(new Set(rangesRead(w, run)).size).toBe(20);
      expect(sourceRow(w, source).pages_pending).toEqual([]);
      expect(stagedRows(w, run)).toHaveLength(40);
      expect(w.charges.filter((c) => c.from === 'topup').reduce((s, c) => s + c.tokens, 0)).toBe(11 * BATCH);
      // Back to the fast lane (stages 4–7) with the same tenant.
      expect(w.fastLane.add).toHaveBeenCalledTimes(1);
    });

    it('otra persona de la tienda recibe 403 y otra tienda 404: solo quien inició el run reanuda', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const { run } = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      w.poolOf(STORE_A).topup = 10_000;
      const revision = runRow(w, run).revision;
      const colleague = { ...AUTHOR_A, user_id: 101, permissions: ['store:imports:use', 'store:imports:read'] };
      await expectCode(resume(w, colleague, run, { revision }), 'IMPORT_RUN_AUTHOR_ONLY');
      await expectCode(resume(w, AUTHOR_B, run, { revision }), 'IMPORT_RUN_NOT_FOUND');
      await expectCode(resume(w, AUTHOR_A, run, { revision: revision - 1 }), 'IMPORT_RUN_REVISION_CONFLICT');
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
    });
  });

  describe('dos tiendas', () => {
    it('una recarga de la tienda A tras un ai-scan de B reanuda solo runs de A, el cobro va solo a la tienda del run y la reanudación de A no lee páginas de B', async () => {
      const w = build();
      for (const store of [STORE_A, STORE_B]) {
        Object.assign(w.poolOf(store), { free: 2 * BATCH, window: 'week', resetsAt: new Date(Date.now() + 5 * DAY) });
      }
      const a = seedReading(w, AUTHOR_A, 10);
      const b = seedReading(w, AUTHOR_B, 10);
      await startReading(w, AUTHOR_A, a.run);
      await startReading(w, AUTHOR_B, b.run);
      await drain(w);
      expect(runRow(w, a.run).needs_input_reason).toBe('ai_quota');
      expect(runRow(w, b.run).needs_input_reason).toBe('ai_quota');
      const callsBefore = w.calls.length;

      // B spends with an ai-scan; A buys a top-up. Nothing resumes by itself.
      w.charge(STORE_B, 500);
      w.poolOf(STORE_A).topup = 10_000;
      const chargesBefore = w.charges.length;
      expect(w.queue.due()).toHaveLength(0);
      expect(runRow(w, a.run).status).toBe('needs_input');
      expect(runRow(w, b.run).status).toBe('needs_input');

      // B is still exhausted (A's top-up is A's): 409.
      await expectCode(resume(w, AUTHOR_B, b.run, { revision: runRow(w, b.run).revision }), 'IMPORT_AI_QUOTA_STILL_PAUSED');
      // A cannot touch B's run (another store → 404).
      await expectCode(resume(w, AUTHOR_A, b.run, { revision: runRow(w, b.run).revision }), 'IMPORT_RUN_NOT_FOUND');

      await resume(w, AUTHOR_A, a.run, { revision: runRow(w, a.run).revision });
      await drain(w);

      const resumed = w.calls.slice(callsBefore);
      expect(resumed.map((c) => c.range)).toEqual(batchesOf(5, 10));
      expect(resumed.every((c) => c.store_id === STORE_A && c.request_id === importRunRequestId(a.run.public_id))).toBe(true);
      expect(w.charges.slice(chargesBefore).every((c) => c.store_id === STORE_A)).toBe(true);
      expect(sourceRow(w, a.source).pages_pending).toEqual([]);
      expect(sourceRow(w, b.source).pages_pending).toEqual(range(5, 10));
      expect(runRow(w, b.run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect(stagedRows(w, b.run)).toHaveLength(4);
    });
  });

  describe('plazo del carril IA con reloj simulado', () => {
    it('una lectura de 50 páginas que pasa los 15 min se encadena (moveToDelayed) y termina sin failed ni doble cobro', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      const w = build();
      // Each batch takes 70 s: the deadline (15 min) arrives during batch 13.
      w.hooksOfCall.before = () => {
        jest.advanceTimersByTime(70_000);
      };
      const { run, source } = seedReading(w, AUTHOR_A, 50);
      const job = await startReading(w, AUTHOR_A, run);

      await runJob(w, job);
      expect(job.state).toBe('delayed');
      expect(job.moves).toBe(1);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 26));
      expect(sourceRow(w, source).pages_pending).toEqual(range(27, 50));
      expect(runRow(w, run).status).toBe('analyzing');
      // The slot is given back while the job waits.
      expect(w.redis.zrem).toHaveBeenCalled();

      await drain(w);
      expect(job.state).toBe('completed');
      expect(job.returnvalue).toEqual({ outcome: 'read' });
      expect(job.moves).toBe(1);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 50));
      expect(w.charges.reduce((s, c) => s + c.tokens, 0)).toBe(25 * BATCH);
      expect(sourceRow(w, source).pages_pending).toEqual([]);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(runRow(w, run).failure_code).toBeNull();
      expect(w.fastLane.add).toHaveBeenCalledTimes(1);
    });
  });

  describe('plazo del carril IA: el corte cae entre lotes', () => {
    it('pasados los 15 min la señal sigue viva hasta el siguiente reporte (un Word a medio leer no falla); tras el reporte corta y el job se encadena', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 4);
      const aborted: boolean[] = [];
      jest.spyOn(w.reader, 'read').mockImplementationOnce(async (ctx) => {
        // One long read (a Word file being parsed) crosses the 15 minutes.
        jest.advanceTimersByTime(IMPORT_LIMITS.aiJobChainAfterMs + 1_000);
        aborted.push(ctx.signal.aborted);
        // Its batch is saved and reported: the reading may stop here.
        await ctx.report([]);
        aborted.push(ctx.signal.aborted);
        return { outcome: 'paused' };
      });
      const job = await startReading(w, AUTHOR_A, run);

      await runJob(w, job);
      expect(aborted).toEqual([false, true]);
      expect(job.state).toBe('delayed');
      expect(job.moves).toBe(1);
      expect(runRow(w, run)).toMatchObject({ status: 'analyzing', failure_code: null });
    });
  });

  describe('bloqueo por estado de la suscripción', () => {
    it('tienda suspended → needs_input(subscription_state) con «Ir a mi suscripción», sin «Comprar recarga» ni ai_quota; «Seguir sin IA» sale a revisión', async () => {
      const w = build();
      w.hooksOfCall.before = (n) => {
        if (n === 2) w.poolOf(STORE_A).suspended = true;
      };
      const { run, source } = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, run);
      await drain(w);

      const row = runRow(w, run);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'subscription_state', ai_pause_seq: 0, ai_resets_at: null });
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toEqual(['go_to_subscription', 'skip_ai']);
      expect(view.available_actions).not.toContain('buy_topup');
      await expectCode(resume(w, AUTHOR_A, run, { revision: row.revision }), 'IMPORT_RUN_STATE_CONFLICT');

      const skipped = await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'skip', revision: row.revision } as any));
      expect(skipped.data).toMatchObject({ status: 'ready', needs_input_reason: null });
      expect(sourceRow(w, source).pages_pending).toEqual([]);
    });
  });

  describe('(l) semáforo por tienda: como máximo 2 runs leen con IA a la vez', () => {
    it('tres runs de la misma tienda en E3: el tercero espera «En cola» (30 s) hasta que uno libera el semáforo', async () => {
      const w = build();
      const runs = [seedReading(w, AUTHOR_A, 4), seedReading(w, AUTHOR_A, 4), seedReading(w, AUTHOR_A, 4)];
      const jobs: FakeJob[] = [];
      for (const r of runs) jobs.push(await startReading(w, AUTHOR_A, r.run));

      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      w.hooksOfCall.before = () => gate;
      const first = runJob(w, jobs[0]);
      const second = runJob(w, jobs[1]);
      for (let i = 0; i < 50 && w.inFlight() < 2; i++) await new Promise((r) => setImmediate(r));
      expect(w.inFlight()).toBe(2);

      const before = Date.now();
      await runJob(w, jobs[2]);
      expect(jobs[2].state).toBe('delayed');
      expect(jobs[2].runAt).toBeGreaterThanOrEqual(before + 30_000);
      expect(rangesRead(w, runs[2].run)).toEqual([]);
      const waiting = runRow(w, runs[2].run);
      const event = buildImportProgressEvent({ public_id: waiting.public_id, status: 'analyzing', stage_progress: waiting.stage_progress });
      expect(event.message_key).toBe('imports.progress.queued');
      expect((waiting.stage_progress as StageProgress[])[0]).toMatchObject({ stage: 'reading', unit: 'pages', status: 'pending', message: 'En cola' });
      expect(w.progress.publish).toHaveBeenCalledWith(expect.objectContaining({ public_id: waiting.public_id }), 'analyzing', expect.any(Array));

      w.hooksOfCall.before = undefined;
      release();
      await Promise.all([first, second]);
      expect(w.maxInFlight()).toBe(2);

      jobs[2].runAt = Date.now();
      await drain(w);
      expect(jobs[2].state).toBe('completed');
      expect(jobs[2].moves).toBe(1);
      expect(rangesRead(w, runs[2].run)).toEqual(['1-2', '3-4']);
      expect(w.maxInFlight()).toBe(2);
    });
  });

  describe('regla única de la reanudación (§8.5.1)', () => {
    it('reanudar tras leer 18 de 40: accepted_estimate = estimado de las 22 pendientes y since_consent = 0; accepted_by/accepted_at no cambian', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH });
      const { run } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      const before = runRow(w, run).ai_consent as ImportAiConsent;
      expect(runRow(w, run).ai_usage.since_consent).toBe(9 * BATCH);

      w.poolOf(STORE_A).topup = 100_000;
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      const after = runRow(w, run);
      // Observed 75 tokens per page in the 9 saved batches: ⌈22 × 75 × 1,2⌉.
      expect(after.ai_consent.accepted_estimate).toEqual({ tokens_with_margin: Math.ceil(22 * 75 * 1.2) });
      expect(after.ai_usage.since_consent).toBe(0);
      expect(after.ai_consent.accepted_by).toBe(before.accepted_by);
      expect(after.ai_consent.accepted_at).toBe(before.accepted_at);
      // The reader prices each pending batch on the same base as the new cap.
      const pending = after.ai_consent.estimate.by_source[0].pages.filter((p: { n: number }) => p.n >= 19);
      expect(pending.every((p: { tokens: number }) => p.tokens === 75)).toBe(true);

      await drain(w);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(rangesRead(w, run)).toHaveLength(20);
    });

    it('sin lotes guardados toma el desglose guardado de ai_consent.estimate', () => {
      const consent = {
        estimate: {
          tokens: 0,
          tokens_with_margin: 0,
          plan_month_percent: null,
          by_source: [{ source_id: 5, pages: [{ n: 1, mode: 'image' as const, tokens: 4_000 }, { n: 2, mode: 'image' as const, tokens: 5_000 }] }],
        },
      };
      expect(resumeAcceptedEstimate(consent, [{ id: 5, format_class: 'pdf', pages_pending: [2], ai_batches: null }]).tokens_with_margin).toBe(6_000);
    });

    it('el promedio observado sale solo de los lotes de PDF: un lote de foto (mode image, una página) no lo mueve', () => {
      const consent = {
        estimate: {
          tokens: 0,
          tokens_with_margin: 0,
          plan_month_percent: null,
          by_source: [
            { source_id: 5, pages: [1, 2, 3].map((n) => ({ n, mode: 'image', tokens: 4_500 })) },
            { source_id: 6, pages: [{ n: 1, mode: 'strip', tokens: 9_000, strips: 4 }] },
          ],
        },
      };
      const pdfBatch = { pages: [1, 2], mode: 'image', status: 'saved', tokens_in: 150, tokens_out: 50 };
      const photoBatch = { pages: [1], mode: 'image', status: 'saved', tokens_in: 9_000, tokens_out: 1_000 };
      const resumed = resumeAcceptedEstimate(consent, [
        { id: 5, format_class: 'pdf', pages_pending: [3], ai_batches: [pdfBatch] },
        { id: 6, format_class: 'image', pages_pending: [], ai_batches: [photoBatch] },
      ]);
      // ⌈200 tokens / 2 pages⌉ = 100 per pending PDF page; the photo stays out.
      expect(resumed.tokens_with_margin).toBe(Math.ceil(100 * 1.2));
      expect(resumed.by_source.find((s) => s.source_id === 5)?.pages.find((p) => p.n === 3)?.tokens).toBe(100);
      expect(resumed.by_source.find((s) => s.source_id === 6)?.pages).toEqual([{ n: 1, mode: 'strip', tokens: 9_000, strips: 4 }]);
    });

    it('«Reanudar a las <hora>»: un job diferido al resets_at; al llegar la renovación pasa la barrera, recalcula sobre lo pendiente y lee 19–40', async () => {
      const w = build();
      const resetsAt = new Date(Date.now() + 3 * HOUR);
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, resetsAt });
      const { run } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);

      const answer = await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      expect(answer.data).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', resume_at: resetsAt.toISOString() });
      const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;
      expect(deferred.state).toBe('delayed');
      expect(deferred.runAt).toBeGreaterThanOrEqual(resetsAt.getTime() - 1_000);
      expect(runRow(w, run).ai_resume_job_id).toBe(deferred.id);
      expect(w.queue.due()).toHaveLength(0);

      // The renewal arrives.
      w.poolOf(STORE_A).free = 1_000_000;
      deferred.runAt = Date.now();
      await drain(w);
      expect(deferred.state).toBe('completed');
      expect(deferred.returnvalue).toEqual({ outcome: 'read' });
      expect(rangesRead(w, run)).toEqual([...batchesOf(1, 18), ...batchesOf(19, 40)]);
      expect(runRow(w, run).ai_consent.accepted_estimate).toEqual({ tokens_with_margin: Math.ceil(22 * 75 * 1.2) });
    });
  });

  describe('ids de job y barrera por ai_pause_seq', () => {
    it('el jobId cumple ^[^:]+$; dos pausas en un mismo run se reanudan las dos; «Reanudar ahora» borra el job diferido', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const { run, source } = seedReading(w, AUTHOR_A, 20);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      expect(runRow(w, run).ai_pause_seq).toBe(1);

      // Pause 1: «Reanudar a las <hora>», then a top-up and «Reanudar ahora».
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      const p1 = importAiResumeJobId(run.public_id, 1);
      expect(w.queue.jobs.get(p1)?.state).toBe('delayed');
      w.poolOf(STORE_A).topup = 3 * BATCH;
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      expect(w.queue.jobs.has(p1)).toBe(false);
      expect(w.queue.removed).toContain(p1);
      await drain(w);

      // The top-up runs out: pause 2 of the same run (same revision).
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 2 });
      expect(sourceRow(w, source).pages_pending).toEqual(range(11, 20));
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      const p2 = w.queue.jobs.get(importAiResumeJobId(run.public_id, 2)) as FakeJob;
      w.poolOf(STORE_A).free = 1_000_000;
      p2.runAt = Date.now();
      await drain(w);

      expect(p2.returnvalue).toEqual({ outcome: 'read' });
      expect(sourceRow(w, source).pages_pending).toEqual([]);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 20));
      const ids = w.queue.added.map((j) => j.id);
      expect(ids).toEqual(
        expect.arrayContaining([p1, importAiResumeNowJobId(run.public_id, 1), importAiResumeJobId(run.public_id, 2)]),
      );
      for (const id of ids) expect(id).toMatch(/^[^:]+$/);
    });

    it('un job diferido de una pausa ya reanudada no lee (barrera): otro actor ganó', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const { run } = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;
      w.poolOf(STORE_A).topup = 10_000;
      // The deferred job is already active: «Reanudar ahora» cannot remove it.
      deferred.state = 'active';
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      expect(w.queue.jobs.has(deferred.id)).toBe(true);
      const callsBefore = w.calls.length;
      deferred.state = 'waiting';
      deferred.runAt = Date.now();
      await runJob(w, deferred);
      expect(deferred.returnvalue).toEqual({ outcome: 'skipped' });
      expect(w.calls.length).toBe(callsBefore);
    });
  });

  describe('barrera frente a una edición en curso (§7.6)', () => {
    it('«Continuar con lo leído» mientras vence el job diferido de la pausa: la barrera espera la edición, la IA no se llama y la respuesta dice la verdad', async () => {
      const w = build();
      const resetsAt = new Date(Date.now() + 3 * HOUR);
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, resetsAt });
      const { run } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;
      w.poolOf(STORE_A).free = 1_000_000;
      deferred.runAt = Date.now();
      const callsBefore = w.calls.length;
      const chargesBefore = w.charges.length;

      // The deferred job fires right after «Continuar con lo leído» took its
      // edit (revision + lease) and before it settles.
      const access = w.access as any;
      const bump = access.bump.bind(access);
      let fired = false;
      access.bump = async (r: unknown, rev: unknown) => {
        const bumped = await bump(r, rev);
        if (!fired) {
          fired = true;
          await runJob(w, deferred);
        }
        return bumped;
      };
      const answer = await asUser(AUTHOR_A, () =>
        w.controller.aiRead(run.public_id, { mode: 'skip', revision: runRow(w, run).revision } as any),
      );

      expect(fired).toBe(true);
      // The barrier waited for the edit: nothing was read nor charged.
      expect(deferred.state).toBe('delayed');
      expect(w.calls.length).toBe(callsBefore);
      expect(w.charges.length).toBe(chargesBefore);
      const after = runRow(w, run);
      expect(after.status).not.toBe('analyzing');
      expect(after.needs_input_reason).not.toBe('ai_quota');
      expect(answer.data).toMatchObject({ revision: after.revision, status: after.status, needs_input_reason: after.needs_input_reason });
      expect(stagedRows(w, run)).toHaveLength(18);

      // «Continuar con lo leído» removed the waiting job; if its retry ran
      // anyway, it finds the pause gone, loses the barrier and reads nothing.
      expect(w.queue.jobs.has(deferred.id)).toBe(false);
      await runJob(w, deferred);
      expect(deferred.returnvalue).toEqual({ outcome: 'skipped' });
      expect(w.calls.length).toBe(callsBefore);
      expect(w.charges.length).toBe(chargesBefore);
    });

    it('«Reanudar ahora» con otro cambio del run guardándose → 409 y el run sigue en la pausa, sin job de lectura', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 9 * BATCH, window: 'week', resetsAt: new Date(Date.now() + 5 * DAY) });
      const { run } = seedReading(w, AUTHOR_A, 40);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      w.poolOf(STORE_A).topup = 1_000_000;
      const row = runRow(w, run);
      row.context = { edit_lease: { token: randomUUID(), revision: row.revision, until: new Date(Date.now() + 60_000).toISOString() } };

      await expectCode(asUser(AUTHOR_A, () => w.pause.resumeNow(row as Parameters<AiPauseService['resumeNow']>[0], row.revision)), 'IMPORT_RUN_STATE_CONFLICT');
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      expect(w.queue.jobs.get(importAiResumeNowJobId(run.public_id, 1))).toBeUndefined();
    });
  });

  describe('§8.5 d: un job de reanudación que no puede leer no llama a la IA y deja resume_error', () => {
    it('original borrado → resume_error source_deleted, sin llamada; solo «Continuar con lo leído» y «Escribir a mano»', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const { run, source } = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;

      w.objects.delete(sourceRow(w, source).s3_key);
      w.poolOf(STORE_A).free = 1_000_000;
      deferred.runAt = Date.now();
      const callsBefore = w.calls.length;
      await drain(w);

      expect(deferred.returnvalue).toEqual({ outcome: 'resume_refused' });
      expect(w.calls.length).toBe(callsBefore);
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect(runRow(w, run).ai_consent.resume_error).toBe('source_deleted');
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.ai_consent?.resume_error).toBe('source_deleted');
      expect(view.available_actions).toEqual(['continue_partial', 'manual_entry']);

      // «Continuar con lo leído»: the pages read stay, the rest is excluded.
      const done = await asUser(AUTHOR_A, () =>
        w.controller.aiRead(run.public_id, { mode: 'skip', revision: runRow(w, run).revision } as any),
      );
      expect(done.data).toMatchObject({ status: 'ready' });
      expect(stagedRows(w, run)).toHaveLength(4);
    });

    it('borrador vencido → resume_error draft_expired; run fuera de ai_quota → el job no lee', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const expired = seedReading(w, AUTHOR_A, 8);
      const cancelled = seedReading(w, AUTHOR_A, 8);
      for (const r of [expired, cancelled]) await startReading(w, AUTHOR_A, r.run);
      await drain(w);
      for (const r of [expired, cancelled]) {
        await resume(w, AUTHOR_A, r.run, { revision: runRow(w, r.run).revision, at_reset: true });
      }
      runRow(w, expired.run).expires_at = new Date(Date.now() - 1_000);
      Object.assign(runRow(w, cancelled.run), { status: 'cancelled', needs_input_reason: null });
      w.poolOf(STORE_A).free = 1_000_000;
      const callsBefore = w.calls.length;
      for (const r of [expired, cancelled]) {
        (w.queue.jobs.get(importAiResumeJobId(r.run.public_id, 1)) as FakeJob).runAt = Date.now();
      }
      await drain(w);

      expect(w.calls.length).toBe(callsBefore);
      expect(w.queue.jobs.get(importAiResumeJobId(expired.run.public_id, 1))?.returnvalue).toEqual({ outcome: 'resume_refused' });
      expect(runRow(w, expired.run).ai_consent.resume_error).toBe('draft_expired');
      expect(w.queue.jobs.get(importAiResumeJobId(cancelled.run.public_id, 1))?.returnvalue).toEqual({ outcome: 'skipped' });
      expect(runRow(w, cancelled.run).status).toBe('cancelled');
    });
  });

  describe('ai_consent con saldo 0 (§8.4 punto 2)', () => {
    function seedConsentCard(w: World, created = new Date()) {
      const { run, source } = seedReading(w, AUTHOR_A, 6, { status: 'needs_input', needs_input_reason: 'ai_consent', created_at: created });
      const row = runRow(w, run);
      // A pending estimate only: no acceptance yet.
      const pending = { ...row.ai_consent };
      delete pending.accepted_by;
      delete pending.accepted_at;
      delete pending.accepted_estimate;
      row.ai_consent = pending;
      return { run: row, source };
    }

    it('available_actions incluye read_at_reset y no read_range (N = 0); «Leer cuando vuelva tu saldo» registra la aceptación y espera en ai_quota con su job diferido', async () => {
      const w = build();
      const resetsAt = new Date(Date.now() + 3 * HOUR);
      Object.assign(w.poolOf(STORE_A), { free: 0, resetsAt });
      const { run } = seedConsentCard(w);
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toContain('read_at_reset');
      expect(view.available_actions).not.toContain('read_range');
      expect(view.available_actions).not.toContain('read_all');
      expect(view.available_actions).toEqual(['read_at_reset', 'buy_topup', 'skip_ai', 'manual_entry']);

      const revision = run.revision;
      // Without the flag the balance at 0 still answers 409 (u4-04).
      await expectCode(
        asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision } as any)),
        'IMPORT_AI_QUOTA_STILL_PAUSED',
      );
      const answer = await asUser(AUTHOR_A, () =>
        w.controller.aiRead(run.public_id, { mode: 'all', revision, at_reset: true } as any),
      );
      expect(answer.data).toEqual({ revision: revision + 1, status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect(answer.message).toBe('Leeremos cuando vuelva tu saldo de IA');
      const row = runRow(w, run);
      expect(row).toMatchObject({ needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      expect(row.ai_consent).toMatchObject({ mode: 'all', accepted_by: AUTHOR_A.user_id });
      expect(row.ai_resets_at).toEqual(resetsAt);
      const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;
      expect(deferred.state).toBe('delayed');
      expect(row.ai_resume_job_id).toBe(deferred.id);
      expect(w.calls).toHaveLength(0);

      w.poolOf(STORE_A).free = 1_000_000;
      deferred.runAt = Date.now();
      await drain(w);
      expect(deferred.returnvalue).toEqual({ outcome: 'read' });
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 6));
    });

    it('si el saldo vuelve después del vencimiento: sin read_at_reset y ai-read at_reset → 409', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 0, window: 'week', resetsAt: new Date(Date.now() + 5 * DAY) });
      const { run } = seedConsentCard(w);
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).not.toContain('read_at_reset');
      expect(view.available_actions).toEqual(['buy_topup', 'skip_ai', 'manual_entry']);
      await expectCode(
        asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: run.revision, at_reset: true } as any)),
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(runRow(w, run).needs_input_reason).toBe('ai_consent');
    });
  });

  describe('campana import_needs_review por pausa (u2-07)', () => {
    it('cada entrada a ai_quota avisa a quien inició el run, también dos pausas en la misma revisión', async () => {
      const w = build();
      const outcomeDb = { import_runs: { findFirst: (args: any) => w.db.rows('import_runs', args.where)[0] ?? null } };
      const dispatcher = { notify: jest.fn(async () => []) };
      const outcomes = new ImportRunOutcomesService({ withoutScope: () => outcomeDb } as any, dispatcher as any, new EventEmitter2(), new FakeRedis() as any);
      const pause = new AiPauseService(w.prisma, w.dispatcher, { getStatus: async () => null } as any, { forStore: async () => ({ ai_plan_enabled: true }) } as any, undefined, outcomes);
      const { run } = seedReading(w, AUTHOR_A, 4);
      const target = { id: run.id, revision: run.revision };
      const info = { resets_at: new Date(Date.now() + HOUR).toISOString(), stage_progress: [] };

      expect(await asUser(AUTHOR_A, () => pause.pause(target, 'ai_quota', info))).toBe(true);
      Object.assign(runRow(w, run), { status: 'analyzing', needs_input_reason: null });
      expect(await asUser(AUTHOR_A, () => pause.pause(target, 'ai_quota', info))).toBe(true);

      expect(dispatcher.notify).toHaveBeenCalledTimes(2);
      const keys = (dispatcher.notify.mock.calls as any[]).map((c) => c[0].dedupe_key);
      expect(keys).toEqual([
        `import_needs_review:${run.public_id}:${run.revision}:ai_quota:p1`,
        `import_needs_review:${run.public_id}:${run.revision}:ai_quota:p2`,
      ]);
      expect((dispatcher.notify.mock.calls as any[])[0][0]).toMatchObject({ store_id: STORE_A, user_ids: [AUTHOR_A.user_id], type: 'import_needs_review' });
    });

    it('«Leer cuando vuelva tu saldo» (ai_consent → ai_quota) también avisa a quien inició el run', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 0, resetsAt: new Date(Date.now() + 3 * HOUR) });
      const { run } = seedReading(w, AUTHOR_A, 6, { status: 'needs_input', needs_input_reason: 'ai_consent' });
      const row = runRow(w, run);
      const pending = { ...row.ai_consent };
      delete pending.accepted_by;
      delete pending.accepted_at;
      delete pending.accepted_estimate;
      row.ai_consent = pending;

      await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: row.revision, at_reset: true } as any));
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_pause_seq: 1 });
      const move = (w.hooks.afterMove.mock.calls as any[]).map((c) => c[0]).find((m) => m?.to?.needs_input_reason === 'ai_quota');
      expect(move?.from).toEqual({ status: 'needs_input', needs_input_reason: 'ai_consent' });

      const outcomeDb = { import_runs: { findFirst: (args: any) => w.db.rows('import_runs', args.where)[0] ?? null } };
      const notifier = { notify: jest.fn(async () => []) };
      const outcomes = new ImportRunOutcomesService({ withoutScope: () => outcomeDb } as any, notifier as any, new EventEmitter2(), new FakeRedis() as any);
      await outcomes.afterMove(move);

      expect(notifier.notify).toHaveBeenCalledTimes(1);
      expect((notifier.notify.mock.calls as any[])[0][0]).toMatchObject({
        store_id: STORE_A,
        user_ids: [AUTHOR_A.user_id],
        type: 'import_needs_review',
        dedupe_key: `import_needs_review:${run.public_id}:${runRow(w, run).revision}:ai_quota:p1`,
      });
    });
  });

  // ─── Revisión 1 (1a, 1b, 1c) ──────────────────────────────────────────────

  /** 8 pages, paused after 1–4, with «Reanudar a las <hora>» scheduled (p1). */
  async function scheduledPause(w: World) {
    Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH, resetsAt: new Date(Date.now() + 3 * HOUR) });
    const { run, source } = seedReading(w, AUTHOR_A, 8);
    await startReading(w, AUTHOR_A, run);
    await drain(w);
    await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
    const deferred = w.queue.jobs.get(importAiResumeJobId(run.public_id, 1)) as FakeJob;
    expect(deferred.state).toBe('delayed');
    return { run, source, deferred };
  }

  describe('un job programado no hereda la lectura de otro camino (1b M1)', () => {
    it('«Reanudar a las <hora>» → «Analizar» → recarga y «Leer todo»: si el diferido dispara a mitad de esa lectura no lee ni cobra', async () => {
      const w = build();
      const { run, source, deferred } = await scheduledPause(w);

      // «Analizar» in the pause, then the fast lane asks for permission again.
      await asUser(AUTHOR_A, () => w.lifecycle.analyze(run.public_id, { revision: runRow(w, run).revision }));
      expect(runRow(w, run).status).toBe('analyzing');
      Object.assign(runRow(w, run), { status: 'needs_input', needs_input_reason: 'ai_consent' });
      w.poolOf(STORE_A).topup = 100_000;
      // The job is already active, so nobody can take it off the queue.
      deferred.state = 'active';
      await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: runRow(w, run).revision } as any));
      expect(runRow(w, run)).toMatchObject({ status: 'analyzing', ai_pause_seq: 1 });

      const chargesBefore = w.charges.length;
      let fired = false;
      w.hooksOfCall.before = async () => {
        if (fired) return;
        fired = true;
        await runJob(w, deferred);
      };
      await drain(w);

      expect(fired).toBe(true);
      expect(deferred.returnvalue).toEqual({ outcome: 'skipped' });
      expect(w.maxInFlight()).toBe(1);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
      expect(w.charges.slice(chargesBefore).reduce((s, c) => s + c.tokens, 0)).toBe(2 * BATCH);
      expect(stagedRows(w, run)).toHaveLength(8);
      expect(sourceRow(w, source).pages_pending).toEqual([]);
    });

    it('si dispara mientras corre el análisis rápido, no lee con la aceptación anterior', async () => {
      const w = build();
      const { run, source, deferred } = await scheduledPause(w);
      await asUser(AUTHOR_A, () => w.lifecycle.analyze(run.public_id, { revision: runRow(w, run).revision }));
      w.poolOf(STORE_A).free = 1_000_000;
      const callsBefore = w.calls.length;
      await runJob(w, deferred);
      expect(deferred.returnvalue).toEqual({ outcome: 'skipped' });
      expect(w.calls.length).toBe(callsBefore);
      expect(sourceRow(w, source).pages_pending).toEqual(range(5, 8));
    });

    it('la nueva aceptación quita de la cola la reanudación programada de la pausa anterior', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      await asUser(AUTHOR_A, () => w.lifecycle.analyze(run.public_id, { revision: runRow(w, run).revision }));
      Object.assign(runRow(w, run), { status: 'needs_input', needs_input_reason: 'ai_consent' });
      w.poolOf(STORE_A).topup = 100_000;
      await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: runRow(w, run).revision } as any));
      expect(w.queue.jobs.has(deferred.id)).toBe(false);
      // u5-21: the mark of this acceptance, no longer the scheduled resume.
      const { revision, ai_consent, ai_resume_job_id } = runRow(w, run);
      expect(ai_resume_job_id).toBe(importAiAcceptedMark(revision, 1, ai_consent.accepted_at));
    });

    it('la reanudación programada que ganó sigue leyendo tras esperar turno, aunque Redis fallara al guardar sus datos la primera vez', async () => {
      const w = build();
      const { run, source, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      // BullMQ keeps what Redis has: a failed write leaves the old data.
      const save = deferred.updateData.bind(deferred);
      let writes = 0;
      deferred.updateData = async (data: any) => {
        writes += 1;
        if (writes === 1) throw new Error('redis down');
        return save(data);
      };
      w.redis.eval.mockResolvedValueOnce(0);
      await runJob(w, deferred);
      expect(deferred.state).toBe('delayed');
      expect(deferred.data.resume).toBeUndefined();
      deferred.runAt = Date.now();
      await drain(w);
      expect(deferred.returnvalue).toEqual({ outcome: 'read' });
      expect(sourceRow(w, source).pages_pending).toEqual([]);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });

    it('si la continuación no se puede guardar, el run termina failed (se puede reintentar), nunca colgado en analyzing', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      deferred.updateData = async () => {
        throw new Error('redis down');
      };
      w.redis.eval.mockResolvedValueOnce(0);
      await runJob(w, deferred);
      expect(deferred.state).toBe('failed');
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });
  });

  describe('(p) «Reanudar ahora» y el job diferido a la vez', () => {
    it('el diferido pasa la barrera mientras «Reanudar ahora» consulta el saldo: una sola transición, un solo lector', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      const beginResume = jest.spyOn(w.pause, 'beginResume');
      let reading: Promise<unknown> | undefined;
      const begin = w.pause.beginResume.bind(w.pause);
      beginResume.mockImplementationOnce(async (target, now) => {
        // The request is at the barrier; the deferred job crosses it first.
        const won = new Promise<void>((resolve) => {
          beginResume.mockImplementationOnce(async (t, n) => {
            const result = await begin(t, n);
            expect(result.outcome).toBe('resumed');
            resolve();
            return result;
          });
        });
        reading = runJob(w, deferred);
        await won;
        const mine = await begin(target, now);
        expect(mine).toEqual({ outcome: 'lost' });
        return mine;
      });
      const answer = await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      expect(answer.data).toMatchObject({ status: 'analyzing' });
      await reading;
      await drain(w);
      expect(w.queue.jobs.has(importAiResumeNowJobId(run.public_id, 1))).toBe(false);
      expect(w.maxInFlight()).toBe(1);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });
  });

  describe('vida del borrador', () => {
    it('(k) extensión manual ya usada y saldo que vuelve después del vencimiento → resets_at + 2 h, sin gastar otra extensión', async () => {
      const w = build();
      const created = Date.now();
      const resetsAt = new Date(created + 60 * HOUR);
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH, window: 'week', resetsAt });
      const { run } = seedReading(w, AUTHOR_A, 8, {
        created_at: new Date(created),
        expires_at: new Date(created + 48 * HOUR),
        context: { draft: { manual_extension_used: true } },
      });
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      expect(runRow(w, run)).toMatchObject({
        needs_input_reason: 'ai_quota',
        expires_at: new Date(created + 62 * HOUR),
        context: { draft: { manual_extension_used: true } },
      });
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toContain('resume_at_reset');
    });

    it('reanudar a minutos del vencimiento renueva el borrador (24 h, tope 72 h): la lectura pagada no vence a la mitad', async () => {
      for (const [age, life] of [[23, 24], [60, 12]] as const) {
        const w = build();
        const { run } = await scheduledPause(w);
        const now = Date.now();
        Object.assign(runRow(w, run), { created_at: new Date(now - age * HOUR), expires_at: new Date(now + 10 * 60_000) });
        w.poolOf(STORE_A).topup = 100_000;
        await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
        const left = runRow(w, run).expires_at.getTime() - now;
        expect(left).toBeGreaterThanOrEqual(life * HOUR);
        expect(left).toBeLessThan(life * HOUR + 60_000);
      }
    });
  });

  describe('la cola falla al reanudar', () => {
    it('«Reanudar ahora» → 503, el run vuelve a la misma pausa y se puede reintentar', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).topup = 100_000;
      const revision = runRow(w, run).revision;
      const add = jest.spyOn(w.queue, 'add').mockRejectedValueOnce(new Error('redis down'));
      await expectCode(resume(w, AUTHOR_A, run, { revision }), 'IMPORT_RUN_ENQUEUE_FAILED');
      expect(runRow(w, run)).toMatchObject({
        status: 'needs_input',
        needs_input_reason: 'ai_quota',
        ai_pause_seq: 1,
        ai_resume_job_id: deferred.id,
      });
      expect(w.queue.jobs.has(deferred.id)).toBe(true);
      add.mockRestore();
      await resume(w, AUTHOR_A, run, { revision });
      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });

    it('«Reanudar a las <hora>» → 503 y la pausa no cambia', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const { run } = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      jest.spyOn(w.queue, 'add').mockRejectedValueOnce(new Error('redis down'));
      await expectCode(resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true }), 'IMPORT_RUN_ENQUEUE_FAILED');
      expect(runRow(w, run)).toMatchObject({ needs_input_reason: 'ai_quota', ai_resume_job_id: null });
    });

    it('«Leer cuando vuelva tu saldo» → 503 y vuelve la tarjeta de permiso, con sus páginas pendientes', async () => {
      const w = build();
      Object.assign(w.poolOf(STORE_A), { free: 0, resetsAt: new Date(Date.now() + 3 * HOUR) });
      const { run, source } = seedReading(w, AUTHOR_A, 6, { status: 'needs_input', needs_input_reason: 'ai_consent' });
      const before = runRow(w, run).ai_consent;
      jest.spyOn(w.queue, 'add').mockRejectedValueOnce(new Error('redis down'));
      await expectCode(
        asUser(AUTHOR_A, () =>
          w.controller.aiRead(run.public_id, {
            mode: 'range',
            ranges: [{ source_id: source.id, from: 1, to: 2 }],
            revision: run.revision,
            at_reset: true,
          } as any),
        ),
        'IMPORT_RUN_ENQUEUE_FAILED',
      );
      expect(runRow(w, run)).toMatchObject({ needs_input_reason: 'ai_consent', ai_resets_at: null, ai_resume_job_id: null });
      expect(runRow(w, run).ai_consent).toEqual(before);
      expect(sourceRow(w, source).pages_pending).toEqual(range(1, 6));
    });
  });

  describe('el saldo o el plan cambian durante la pausa', () => {
    it('la ventana se renovó y volvió a agotarse: ofrece y programa la nueva hora, no la que ya pasó', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.queue.jobs.delete(deferred.id);
      Object.assign(runRow(w, run), { ai_resets_at: new Date(Date.now() - HOUR) });
      const next = new Date(Date.now() + 4 * HOUR);
      w.poolOf(STORE_A).resetsAt = next;
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toContain('resume_at_reset');
      expect(view.ai_consent?.resets_at).toBe(next.toISOString());
      const answer = await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true });
      expect(answer.data).toMatchObject({ resume_at: next.toISOString() });
      expect(runRow(w, run).ai_resets_at).toEqual(next);
      expect(w.queue.jobs.get(importAiResumeJobId(run.public_id, 1))?.runAt).toBeGreaterThanOrEqual(next.getTime() - 1_000);
    });

    it('la vista dice la hora guardada, con la que quedó programado el job', async () => {
      const w = build();
      const { run } = await scheduledPause(w);
      const saved = runRow(w, run).ai_resets_at;
      w.poolOf(STORE_A).resetsAt = new Date(saved.getTime() + HOUR);
      expect((await viewOf(w, AUTHOR_A, run)).ai_consent?.resets_at).toBe(saved.toISOString());
    });

    it('el plan pasó a tope 0: solo «Continuar con lo leído» y «Escribir a mano»; «Reanudar a las <hora>» → 409', async () => {
      const w = build();
      const { run } = await scheduledPause(w);
      Object.assign(w.poolOf(STORE_A), { planCap: 0, topup: 50_000 });
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.available_actions).toEqual(['continue_partial', 'manual_entry']);
      expect(view.ai_consent).not.toHaveProperty('resets_at');
      await expectCode(resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision, at_reset: true }), 'IMPORT_RUN_STATE_CONFLICT');
    });
  });

  it('una foto HEIC que ya no se leerá no suma al tope de gasto de la reanudación ni la frena', async () => {
    const w = build();
    const { run, source } = await scheduledPause(w);
    const heic = w.db.insert('import_sources', {
      ...sourceRow(w, source),
      id: undefined,
      format_class: 'image',
      s3_key: 'imports/borrada',
      pages_total: 1,
      pages_pending: [1],
      ai_batches: null,
    });
    runRow(w, run).error_detail = { sources: [{ source_id: heic.id, code: 'heic_unsupported', message: 'x' }] };
    w.poolOf(STORE_A).topup = 100_000;
    expect((await viewOf(w, AUTHOR_A, run)).available_actions).toContain('resume_now');
    await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
    // Only pages 5–8 of the PDF, at the 75 tokens observed.
    expect(runRow(w, run).ai_consent.accepted_estimate).toEqual({ tokens_with_margin: Math.ceil(4 * 75 * 1.2) });
  });

  it('el plazo de 15 min también corta cuando los lotes fallan (no guardan ni reportan): se encadena', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const w = build();
    const { run, source } = seedReading(w, AUTHOR_A, 40);
    // Batches 1–20 all answer something unusable, 100 s each.
    w.hooksOfCall.before = () => {
      jest.advanceTimersByTime(100_000);
      throw new AiExtractionError('invalid', 'not usable');
    };
    const job = await startReading(w, AUTHOR_A, run);
    await runJob(w, job);
    expect(job.state).toBe('delayed');
    // 15 min = during batch 9: nothing else is asked in this job.
    expect(w.calls).toHaveLength(9);
    expect(sourceRow(w, source).pages_pending).toEqual(range(19, 40));
    expect(runRow(w, run)).toMatchObject({ status: 'analyzing', failure_code: null });
  });

  // ─── u4-08 ────────────────────────────────────────────────────────────────

  const sweep = (w: World) => w.pause.sweepOrphans();
  /** Nobody has written the run for longer than a live reader would. */
  const silence = (w: World, run: { id: number }) => {
    runRow(w, run).updated_at = new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 1_000);
  };
  const NOTHING = { queued: 0, asked: 0, failed: 0, flagged: 0 };
  const paid = (w: World) => w.charges.reduce((sum, c) => sum + c.tokens, 0);

  describe('u4-08 · Redis o la base fallan alrededor de la reanudación', () => {
    it('moveToDelayed falla al aplazar la lectura (15 min o turno) → failed/analysis_infra, no analyzing', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 8);
      const job = await startReading(w, AUTHOR_A, run);
      w.redis.eval.mockResolvedValueOnce(0);
      job.moveToDelayed = async () => {
        throw new Error('redis down');
      };
      await runJob(w, job);
      expect(job.state).toBe('failed');
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(w.calls).toHaveLength(0);
    });

    it('la reanudación programada pasó la barrera y moveToDelayed falla → failed/analysis_infra', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      w.redis.eval.mockResolvedValueOnce(0);
      deferred.moveToDelayed = async () => {
        throw new Error('redis down');
      };
      await runJob(w, deferred);
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });

    it('moveToDelayed falla mientras otro cambio se guarda: la pausa sigue y lo dice (resume_error), sin perderse en silencio', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      const row = runRow(w, run);
      row.context = { edit_lease: { token: randomUUID(), revision: row.revision, until: new Date(Date.now() + 60_000).toISOString() } };
      deferred.moveToDelayed = async () => {
        throw new Error('redis down');
      };
      await runJob(w, deferred);
      expect(deferred.returnvalue).toEqual({ outcome: 'resume_refused' });
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', ai_resume_job_id: null });
      expect(runRow(w, run).ai_consent.resume_error).toBe('resume_failed');
    });

    it('la base falla una vez en la barrera → espera 30 s y al siguiente intento lee solo lo pendiente', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      jest.spyOn(w.prisma.import_runs, 'findFirst').mockRejectedValueOnce(new Error('db down'));
      const before = Date.now();
      await runJob(w, deferred);
      expect(deferred.state).toBe('delayed');
      expect(deferred.runAt).toBeGreaterThanOrEqual(before + 30_000);
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });

      deferred.runAt = Date.now();
      await drain(w);
      expect(deferred.returnvalue).toEqual({ outcome: 'read' });
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });

    it('la barrera sí se guardó pero la respuesta se perdió → el siguiente intento lee, una sola vez', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      const update = w.prisma.import_runs.updateMany;
      jest.spyOn(w.prisma.import_runs, 'updateMany').mockImplementationOnce(async (args: any) => {
        await update(args);
        throw new Error('connection reset');
      });
      await runJob(w, deferred);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(deferred.state).toBe('delayed');
      deferred.runAt = Date.now();
      await drain(w);
      expect(deferred.returnvalue).toEqual({ outcome: 'read' });
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });

    it('la barrera falla siempre → agota los intentos, no lee y deja resume_error; se puede reanudar a mano', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).free = 1_000_000;
      const begin = jest.spyOn(w.pause, 'beginResume').mockRejectedValue(new Error('db down'));
      const callsBefore = w.calls.length;
      for (let i = 0; i <= IMPORT_ANALYZE_AI_INFRA_RETRIES; i++) {
        expect(deferred.state).toBe('delayed');
        deferred.runAt = Date.now();
        await runJob(w, deferred);
      }
      expect(begin).toHaveBeenCalledTimes(IMPORT_ANALYZE_AI_INFRA_RETRIES + 1);
      expect(deferred.returnvalue).toEqual({ outcome: 'resume_refused' });
      expect(w.calls.length).toBe(callsBefore);
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      const view = await viewOf(w, AUTHOR_A, run);
      expect(view.ai_consent?.resume_error).toBe('resume_failed');
      expect(view.available_actions).toContain('resume_now');

      begin.mockRestore();
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
      expect(runRow(w, run).ai_consent).not.toHaveProperty('resume_error');
    });

    it('Redis falla al pedir turno → el mismo job lo intenta de nuevo; si falla siempre, failed/analysis_infra', async () => {
      const w = build();
      const once = seedReading(w, AUTHOR_A, 4);
      const job = await startReading(w, AUTHOR_A, once.run);
      w.redis.eval.mockRejectedValueOnce(new Error('redis down'));
      await runJob(w, job);
      expect(job.state).toBe('delayed');
      expect(runRow(w, once.run).status).toBe('analyzing');
      job.runAt = Date.now();
      await drain(w);
      expect(job.returnvalue).toEqual({ outcome: 'read' });
      expect(rangesRead(w, once.run)).toEqual(batchesOf(1, 4));

      const always = seedReading(w, AUTHOR_A, 4);
      const stuck = await startReading(w, AUTHOR_A, always.run);
      w.redis.eval.mockRejectedValue(new Error('redis down'));
      for (let i = 0; i <= IMPORT_ANALYZE_AI_INFRA_RETRIES; i++) await runJob(w, stuck);
      expect(stuck.state).toBe('failed');
      expect(runRow(w, always.run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });

    it('la base falla al terminar de leer → el siguiente intento solo entrega lo leído, sin pagar otra vez', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 4);
      const job = await startReading(w, AUTHOR_A, run);
      const read = w.reader.read.bind(w.reader);
      jest.spyOn(w.reader, 'read').mockImplementationOnce(async (ctx) => {
        const result = await read(ctx);
        jest.spyOn(w.runs, 'findForWorker').mockRejectedValueOnce(new Error('db down'));
        return result;
      });
      await runJob(w, job);
      expect(job.state).toBe('delayed');
      expect(paid(w)).toBe(2 * BATCH);
      job.runAt = Date.now();
      await drain(w);
      expect(job.returnvalue).toEqual({ outcome: 'read' });
      expect(paid(w)).toBe(2 * BATCH);
      expect(w.fastLane.add).toHaveBeenCalledTimes(1);
    });
  });

  describe('u4-08 · el proceso muere: barrido de lecturas sin lector', () => {
    /** «Reanudar ahora» passed its barrier and the process died before queueing. */
    async function diedAfterBarrier(w: World) {
      Object.assign(w.poolOf(STORE_A), { free: 2 * BATCH });
      const seeded = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, seeded.run);
      await drain(w);
      w.poolOf(STORE_A).topup = 100_000;
      const { id, public_id } = seeded.run;
      await asUser(AUTHOR_A, () =>
        w.pause.beginResume({ run_id: id, pause_seq: 1, job_id: importAiResumeNowJobId(public_id, 1) }),
      );
      expect(runRow(w, seeded.run).status).toBe('analyzing');
      expect(w.queue.due()).toHaveLength(0);
      return seeded;
    }

    it('entre la barrera y el encolado de «Reanudar ahora»: se encola una sola vez y lee solo lo pendiente', async () => {
      const w = build();
      const { run } = await diedAfterBarrier(w);
      // Still within the silence of a live request: nothing is done.
      expect(await sweep(w)).toEqual({ queued: 0, asked: 0, failed: 0, flagged: 0 });
      silence(w, run);
      expect((await Promise.all([sweep(w), sweep(w)])).every((r) => r.queued === 1)).toBe(true);
      expect(w.queue.due().map((j) => j.id)).toEqual([importAiResumeNowJobId(run.public_id, 1)]);
      // With its job waiting the reading has an owner.
      expect(await sweep(w)).toMatchObject({ queued: 0, asked: 0 });

      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
      expect(paid(w)).toBe(4 * BATCH);
      expect(w.queue.jobs.get(importAiResumeNowJobId(run.public_id, 1))?.data).toMatchObject({ store_id: STORE_A, user_id: AUTHOR_A.user_id });
      // Handed back: the fast lane owns the run now.
      silence(w, run);
      expect(await sweep(w)).toMatchObject({ queued: 0, asked: 0, failed: 0 });
    });

    it('a mitad de una lectura: no se relee sola; vuelve a pedir permiso solo por lo que falta y conserva lo leído', async () => {
      const w = build();
      const { run, source } = seedReading(w, AUTHOR_A, 8);
      const job = await startReading(w, AUTHOR_A, run);
      // The worker is killed in batch 3: the job never answers.
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      w.hooksOfCall.before = (n) => {
        if (n !== 3) return;
        dead();
        return new Promise<void>(() => undefined);
      };
      void runJob(w, job);
      await died;
      silence(w, run);
      expect(await sweep(w)).toMatchObject({ asked: 0 }); // BullMQ still has it active.
      job.state = 'failed'; // «job stalled more than allowable limit»
      const callsBefore = w.calls.length;
      expect(await sweep(w)).toMatchObject({ queued: 0, asked: 1 });

      const row = runRow(w, run);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(row.ai_consent).not.toHaveProperty('accepted_at');
      expect(row.ai_consent.estimate.by_source).toEqual([
        { source_id: source.id, pages: range(5, 8).map((n) => ({ n, mode: 'image', tokens: 75 })) },
      ]);
      expect(row.ai_consent.estimate).toMatchObject({ tokens: 300, tokens_with_margin: 360 });
      expect(w.calls.length).toBe(callsBefore);
      // The batch in flight may have been charged: accounted by its estimate.
      expect(row.ai_usage).toMatchObject({ has_estimates: true, estimated_tokens: 2 * PAGE_ESTIMATE });
      expect(w.hooks.afterMove).toHaveBeenCalledWith(
        expect.objectContaining({ to: { status: 'needs_input', needs_input_reason: 'ai_consent' } }),
      );

      w.hooksOfCall.before = undefined;
      await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: row.revision } as any));
      await drain(w);
      expect(rangesRead(w, run)).toEqual([...batchesOf(1, 6), ...batchesOf(5, 8)]);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(w.fastLane.add).toHaveBeenCalledTimes(1);
      expect(stagedRows(w, run)).toHaveLength(8);
      expect(paid(w)).toBe(4 * BATCH);
      expect(runRow(w, run).ai_usage.estimated_tokens).toBe(2 * PAGE_ESTIMATE);
    });

    it('con todo leído y sin entregar: el job solo entrega, sin llamar a la IA', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 4);
      const job = await startReading(w, AUTHOR_A, run);
      await drain(w);
      w.fastJobs.clear();
      job.state = 'failed';
      silence(w, run);
      expect(await sweep(w)).toMatchObject({ queued: 1, asked: 0 });
      await drain(w);
      expect(w.calls).toHaveLength(2);
      expect(w.fastLane.add).toHaveBeenCalledTimes(2);
    });

    it('un análisis rápido con una aceptación vieja: con su job vivo no se toca; si lo perdió se retoma el análisis, no la lectura', async () => {
      const w = build();
      const { run } = await diedAfterBarrier(w);
      Object.assign(runRow(w, run), { status: 'needs_input', needs_input_reason: 'ai_quota' });
      await asUser(AUTHOR_A, () => w.lifecycle.analyze(run.public_id, { revision: runRow(w, run).revision }));
      silence(w, run);
      expect(await sweep(w)).toEqual(NOTHING);
      w.fastJobs.clear();
      expect(await sweep(w)).toEqual({ ...NOTHING, queued: 1 });
      expect([...w.fastJobs.keys()]).toEqual([`analyze-${run.public_id}-r${runRow(w, run).revision}`]);
      expect(w.queue.due()).toHaveLength(0);
      expect(runRow(w, run).status).toBe('analyzing');
    });

    it('con la cola sin responder no decide nada; un borrador vencido termina failed', async () => {
      const w = build();
      const { run } = await diedAfterBarrier(w);
      silence(w, run);
      const getJob = jest.spyOn(w.queue, 'getJob').mockRejectedValue(new Error('redis down'));
      expect(await sweep(w)).toEqual({ queued: 0, asked: 0, failed: 0, flagged: 0 });
      expect(runRow(w, run).status).toBe('analyzing');
      getJob.mockRestore();
      runRow(w, run).expires_at = new Date(Date.now() - 1_000);
      expect(await sweep(w)).toMatchObject({ queued: 0, failed: 1 });
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });

    it('cada lectura se recupera con la tienda de su run, nunca con otra', async () => {
      const w = build();
      const b = seedReading(w, AUTHOR_B, 4);
      const job = await startReading(w, AUTHOR_B, b.run);
      job.state = 'failed';
      silence(w, b.run);
      const seen: unknown[] = [];
      w.hooks.afterMove.mockImplementation(async () => {
        seen.push(RequestContextService.getContext()?.store_id);
        return undefined;
      });
      expect(await sweep(w)).toMatchObject({ asked: 1 });
      expect(seen).toEqual([STORE_B]);
    });

    it('u5-21: la reanudación perdió su job con un lote en vuelo: pide permiso, no lo vuelve a pedir sola', async () => {
      const w = build();
      const { run, source } = await diedAfterBarrier(w);
      const pages = [5, 6];
      const row = sourceRow(w, source);
      expect(row.pages_pending).toEqual(expect.arrayContaining(pages));
      row.ai_batches = [
        ...row.ai_batches,
        { pages, mode: 'image', estimate: 9_000, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: 'lost', status: 'in_flight' },
      ];
      silence(w, run);
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(w.queue.due()).toHaveLength(0);
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent', ai_usage: { estimated_tokens: 9_000 } });
    });

    it('la reanudación programada desapareció de la cola: pasada su hora la pausa lo dice, una sola vez', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      silence(w, run);
      expect(await sweep(w)).toMatchObject({ flagged: 0 });
      runRow(w, run).ai_resets_at = new Date(Date.now() - 2 * IMPORT_AI_ORPHAN_SILENCE_MS);
      expect(await sweep(w)).toMatchObject({ flagged: 0 }); // The job is still there.
      w.queue.jobs.delete(deferred.id);
      expect(await sweep(w)).toMatchObject({ flagged: 1 });
      expect(runRow(w, run).ai_consent.resume_error).toBe('resume_failed');
      silence(w, run);
      expect(await sweep(w)).toMatchObject({ flagged: 0 });
    });
  });

  // ─── u5-21 ────────────────────────────────────────────────────────────────

  /**
   * Como dueño de una tienda que importa un archivo, con IA o sin ella, quiero
   * que ningún tropiezo del servidor deje mi importación en «Analizando» ni
   * vuelva a pedir solo una página que quizá ya pagué, para saber siempre qué
   * sigue sin recargar la pantalla.
   */
  describe('u5-21 · la base cae mientras el lector guarda un lote', () => {
    /** The database stops answering while the model reads batch `at`. */
    function dbDownAt(w: World, at: number): () => void {
      let down = false;
      for (const model of [w.prisma.import_runs, w.prisma.import_sources]) {
        for (const op of ['findFirst', 'findMany', 'updateMany']) {
          const real = model[op];
          model[op] = async (args: any) => {
            if (down) throw new Error('db down');
            return real(args);
          };
        }
      }
      w.hooksOfCall.before = (n) => {
        if (n === at) down = true;
      };
      return () => {
        down = false;
        w.hooksOfCall.before = undefined;
      };
    }

    it('un lote respondido sin guardar no se vuelve a pedir: el job solo cierra, y vuelve la tarjeta de permiso', async () => {
      const w = build();
      const { run, source } = seedReading(w, AUTHOR_A, 8);
      const job = await startReading(w, AUTHOR_A, run);
      const dbBack = dbDownAt(w, 2);
      await runJob(w, job);
      expect(job.state).toBe('delayed');
      await runJob(w, job); // Still down: only the close is tried again.
      expect(job.state).toBe('delayed');
      expect(w.calls).toHaveLength(2);

      dbBack();
      w.progress.publishPersisted.mockClear();
      await runJob(w, job);
      expect(job.state).toBe('completed');
      expect(w.calls).toHaveLength(2);
      const row = runRow(w, run);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(row.ai_consent).not.toHaveProperty('accepted_at');
      expect(row.ai_consent.estimate.by_source).toEqual([
        { source_id: source.id, pages: range(3, 8).map((n) => ({ n, mode: 'image', tokens: 75 })) },
      ]);
      expect(row.stage_progress.some((s: StageProgress) => s.status === 'running')).toBe(false);
      expect(w.progress.publishPersisted).toHaveBeenCalledWith(expect.objectContaining({ public_id: run.public_id, store_id: STORE_A }));

      await asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: row.revision } as any));
      await drain(w);
      expect(rangesRead(w, run)).toEqual([...batchesOf(1, 4), ...batchesOf(3, 8)]);
      expect(stagedRows(w, run)).toHaveLength(8);
    });

    it('si la base no vuelve en todos los intentos, el barrido pide el permiso; nunca se relee sola', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 8);
      const job = await startReading(w, AUTHOR_A, run);
      const dbBack = dbDownAt(w, 2);
      for (let i = 0; i < IMPORT_ANALYZE_AI_INFRA_RETRIES + 5 && job.state !== 'failed'; i++) await runJob(w, job);
      expect(job.state).toBe('failed');
      dbBack();
      silence(w, run);
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(w.calls).toHaveLength(2);
    });

    it('sin lote en vuelo, el cierre que faltaba termina en failed/analysis_infra', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 4);
      const job = await startReading(w, AUTHOR_A, run);
      const read = jest.spyOn(w.reader, 'read').mockRejectedValue(new Error('db down'));
      const real = w.prisma.import_runs.updateMany;
      w.prisma.import_runs.updateMany = async () => {
        w.prisma.import_runs.updateMany = real;
        throw new Error('db down');
      };
      await runJob(w, job);
      expect(job.state).toBe('delayed');
      await runJob(w, job);
      expect(job.state).toBe('failed');
      expect(read).toHaveBeenCalledTimes(1);
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    });

    it('once tropiezos separados por avances no terminan en failed', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 40);
      const job = await startReading(w, AUTHOR_A, run);
      const stage = (done: number): StageProgress[] => [
        { stage: 'reading', phase: 'analysis', status: 'running', unit: 'pages', done, total: 40 },
      ];
      let hiccups = 0;
      const read = jest.spyOn(w.reader, 'read').mockImplementation(async (ctx) => {
        await ctx.report(stage(0));
        await ctx.report(stage(2)); // One batch saved.
        if (hiccups < IMPORT_ANALYZE_AI_INFRA_RETRIES + 1) {
          hiccups += 1;
          jest.spyOn(w.runs, 'findForWorker').mockRejectedValueOnce(new Error('db down'));
        }
        return { outcome: 'read' };
      });
      for (let i = 0; i <= IMPORT_ANALYZE_AI_INFRA_RETRIES; i++) {
        await runJob(w, job);
        expect(job.state).toBe('delayed');
      }
      await runJob(w, job);
      expect(job.returnvalue).toEqual({ outcome: 'read' });
      expect(read).toHaveBeenCalledTimes(IMPORT_ANALYZE_AI_INFRA_RETRIES + 2);
      expect(runRow(w, run).status).toBe('analyzing');
    });

    it('el tramo de 15 minutos que avanzó también reinicia la cuenta de tropiezos', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const w = build();
        const { run } = seedReading(w, AUTHOR_A, 8);
        const job = await startReading(w, AUTHOR_A, run);
        job.data = { ...job.data, infra_retries: IMPORT_ANALYZE_AI_INFRA_RETRIES };
        w.hooksOfCall.before = (n) => {
          if (n === 2) jest.advanceTimersByTime(IMPORT_LIMITS.aiJobChainAfterMs + 1_000);
        };
        await runJob(w, job);
        expect(job.state).toBe('delayed');
        expect(w.calls).toHaveLength(2);
        w.redis.eval.mockRejectedValueOnce(new Error('redis down'));
        await runJob(w, job);
        expect(job.state).toBe('delayed');
        expect(runRow(w, run).status).toBe('analyzing');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('u5-21 · barrido: aceptaciones sin job, pantalla abierta y análisis rápido', () => {
    /** The permission card of a scanned PDF. */
    function seedCard(w: World, pages = 4) {
      const seeded = seedReading(w, AUTHOR_A, pages, { status: 'needs_input', needs_input_reason: 'ai_consent' });
      seeded.run.ai_consent = { estimate: seeded.run.ai_consent.estimate };
      return seeded;
    }
    const accept = (w: World, run: any, over: Record<string, unknown> = {}) =>
      asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { mode: 'all', revision: runRow(w, run).revision, ...over } as any));

    it('«Leer todo» aceptado y Redis reinicia vacío: vuelve la tarjeta de permiso y se puede leer', async () => {
      const w = build();
      const { run } = seedCard(w);
      await accept(w, run);
      expect(runRow(w, run).ai_resume_job_id.length).toBeLessThanOrEqual(64);
      silence(w, run);
      expect(await sweep(w)).toEqual(NOTHING); // Its job waits its turn.
      w.queue.jobs.clear();
      w.progress.publishPersisted.mockClear();
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(w.progress.publishPersisted).toHaveBeenCalledTimes(1);
      expect(w.calls).toHaveLength(0);

      await accept(w, run);
      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 4));
    });

    it('«Leer cuando vuelva tu saldo» y el proceso muere antes de encolar: pasada la hora la tarjeta lo dice y la pantalla abierta se entera', async () => {
      const w = build();
      w.poolOf(STORE_A).free = 0;
      const { run } = seedCard(w);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      jest.spyOn(w.dispatcher, 'scheduleResume').mockImplementation(() => {
        dead();
        return new Promise(() => undefined);
      });
      void accept(w, run, { at_reset: true });
      await died;
      expect(runRow(w, run)).toMatchObject({ needs_input_reason: 'ai_quota', ai_resume_job_id: importAiResumeJobId(run.public_id, 1) });
      silence(w, run);
      expect(await sweep(w)).toEqual(NOTHING); // Not its hour yet.
      runRow(w, run).ai_resets_at = new Date(Date.now() - 2 * IMPORT_AI_ORPHAN_SILENCE_MS);
      w.progress.publishPersisted.mockClear();
      expect(await sweep(w)).toEqual({ ...NOTHING, flagged: 1 });
      expect(runRow(w, run).ai_consent.resume_error).toBe('resume_failed');
      expect(w.progress.publishPersisted).toHaveBeenCalledTimes(1);
    });

    it('la etapa «Leyendo» queda cerrada al volver a pedir permiso y al terminar en failed', async () => {
      const w = build();
      const running = { stage_progress: [{ stage: 'reading', phase: 'analysis', status: 'running', unit: 'pages', done: 2, total: 4 }] };
      const asked = seedReading(w, AUTHOR_A, 4, running);
      const failed = seedReading(w, AUTHOR_A, 4, running);
      for (const { run } of [asked, failed]) {
        (await startReading(w, AUTHOR_A, run)).state = 'failed';
        silence(w, run);
      }
      runRow(w, failed.run).expires_at = new Date(Date.now() - 1_000);
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1, failed: 1 });
      expect(runRow(w, asked.run).stage_progress[0]).toMatchObject({ status: 'pending', done: 2, total: 4 });
      expect(runRow(w, failed.run).stage_progress[0]).toMatchObject({ status: 'failed', message: expect.any(String) });
      const told = (w.progress.publishPersisted.mock.calls as any[]).map(([ref]) => ref.public_id);
      expect(told.sort()).toEqual([asked.run.public_id, failed.run.public_id].sort());
    });

    /** «Analizar» on a run without AI. */
    async function analysing(w: World) {
      const { run } = seedReading(w, AUTHOR_A, 4, { status: 'ready', ai_consent: null });
      await asUser(AUTHOR_A, () => w.lifecycle.analyze(run.public_id, { revision: run.revision }));
      silence(w, run);
      return { run, id: `analyze-${run.public_id}-r${runRow(w, run).revision}` };
    }

    it('un análisis sin IA que perdió su job se retoma una sola vez, aunque dos barridos coincidan', async () => {
      const w = build();
      const { run, id } = await analysing(w);
      expect(await sweep(w)).toEqual(NOTHING);
      w.fastJobs.clear();
      await Promise.all([sweep(w), sweep(w)]);
      expect([...w.fastJobs.keys()]).toEqual([id]);
      expect(w.fastJobs.get(id)?.data).toMatchObject({
        run_id: run.id,
        store_id: STORE_A,
        organization_id: ORG,
        user_id: AUTHOR_A.user_id,
        revision: runRow(w, run).revision,
      });
      expect(w.fastJobs.get(id)?.data.phase).toBeUndefined();
      expect(await sweep(w)).toEqual(NOTHING); // It has a job again.

      // The recovered one also died: not a third time.
      w.fastJobs.get(id)!.state = 'failed';
      w.progress.publishPersisted.mockClear();
      expect(await sweep(w)).toEqual({ ...NOTHING, failed: 1 });
      expect(runRow(w, run)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
      expect(w.progress.publishPersisted).toHaveBeenCalledTimes(1);
    });

    it('la entrega de lo leído con IA que se estancó se repite sin volver a leer ni a cobrar', async () => {
      const w = build();
      const { run } = seedReading(w, AUTHOR_A, 4);
      await startReading(w, AUTHOR_A, run);
      await drain(w);
      const [id, stalled] = [...w.fastJobs][0];
      stalled.state = 'failed';
      silence(w, run);
      expect(await sweep(w)).toEqual({ ...NOTHING, queued: 1 });
      expect([...w.fastJobs.keys()]).toEqual([id]);
      expect(w.fastJobs.get(id)).toMatchObject({ state: 'waiting', data: { phase: 'after_ai', run_id: run.id } });
      expect(w.queue.due()).toHaveLength(0);
      expect(w.calls).toHaveLength(2);
      w.fastJobs.get(id)!.state = 'failed';
      expect(await sweep(w)).toEqual({ ...NOTHING, failed: 1 });
    });

    it('si BullMQ no responde, o hay un job vivo de esa importación, no cambia nada', async () => {
      const w = build();
      const { run } = await analysing(w);
      w.fastJobs.clear();
      const getJobs = jest.spyOn(w.queue, 'getJobs').mockRejectedValue(new Error('redis down'));
      expect(await sweep(w)).toEqual(NOTHING);
      getJobs.mockRestore();
      w.fastJobs.set('otro-id', { state: 'delayed', data: { run_id: run.id, revision: runRow(w, run).revision } });
      expect(await sweep(w)).toEqual(NOTHING);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(w.fastJobs.size).toBe(1);
    });

    it('una relectura de páginas sin job va a su rescate, nunca a la tarjeta de permiso ni a un análisis nuevo; con su job vivo no se toca', async () => {
      const w = build();
      const { run } = await analysing(w);
      w.fastJobs.clear();
      const [source] = w.db.rows('import_sources', { run_id: run.id });
      const at = '2026-12-20T09:00:00.000Z';
      source.ai_batches = [{ pages: [1], mode: 'reread', status: 'in_flight', dedup_id: 'x', estimate: 1, accepted_at: at }];
      w.rereads.acceptanceOf.mockResolvedValue(at);

      const alive = jest.spyOn(w.dispatcher, 'hasLiveReread').mockResolvedValue(true);
      expect(await sweep(w)).toEqual(NOTHING);
      expect(w.rereads.rescue).not.toHaveBeenCalled();

      alive.mockResolvedValue(false);
      w.progress.publishPersisted.mockClear();
      expect(await sweep(w)).toEqual(NOTHING);
      expect(w.rereads.rescue).toHaveBeenCalledTimes(1);
      expect(w.rereads.rescue).toHaveBeenCalledWith(expect.objectContaining({ id: run.id }), { accepted_at: at, cutoff: expect.any(Date) });
      // The author's open screen leaves «Leyendo».
      expect(w.progress.publishPersisted).toHaveBeenCalledTimes(1);
      expect(w.fastJobs.size).toBe(0);
      expect(runRow(w, run).status).toBe('analyzing');
    });
  });

  // ─── u5-29 ────────────────────────────────────────────────────────────────

  /**
   * Como dueño de una tienda que lee un PDF con IA, quiero que si el servidor
   * se cae a mitad de una página, «Seguir sin IA» no me cargue media página, y
   * que ninguna importación quede en «Analizando» sin que nadie la lea.
   *
   * Pasos: «Leer todo» → el servidor se cae guardando la página 3 → vuelve la
   * tarjeta de permiso → «Seguir sin IA» → Revisar muestra solo las páginas 1 y 2.
   */
  describe('u5-29 · una página quedó escrita a medias', () => {
    const table = (w: World, run: { id: number }, key: string) => w.db.rows('import_tables', { run_id: run.id, table_key: key })[0];
    const cellsOf = (w: World, run: { id: number }) => stagedRows(w, run).map((r) => r.raw.edits?.['0'] ?? r.raw.cells[0]);
    const read = (w: World, run: { public_id: string; id: number }, body: Record<string, unknown>) =>
      asUser(AUTHOR_A, () => w.controller.aiRead(run.public_id, { revision: runRow(w, run).revision, ...body } as any));

    /** 8 pages: 1–2 saved; the process dies with page 3 written and page 4 not. */
    async function halfWritten(w: World) {
      const seeded = seedReading(w, AUTHOR_A, 8);
      const job = await startReading(w, AUTHOR_A, seeded.run);
      const real = w.staging.writeRows.bind(w.staging);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      const write = jest.spyOn(w.staging, 'writeRows').mockImplementation(async (...args) => {
        if (args[1].table_key !== 'ai-p4') return real(...args);
        dead();
        return new Promise(() => undefined);
      });
      void runJob(w, job);
      await died;
      write.mockRestore();
      job.state = 'failed';
      expect(cellsOf(w, seeded.run)).toEqual(['Producto pág 1', 'Producto pág 2', 'Producto pág 3']);
      silence(w, seeded.run);
      return { ...seeded, job };
    }

    it('«Seguir sin IA»: cero filas de esa página; las otras y lo que la persona corrigió, intactos', async () => {
      const w = build();
      const { run, source } = await halfWritten(w);
      stagedRows(w, run)[0].raw.edits = { '0': 'Corregido' };
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(cellsOf(w, run)).toEqual(['Corregido', 'Producto pág 2']);
      // Its spend stays counted, once.
      expect(runRow(w, run).ai_usage.entries).toHaveLength(2);

      await read(w, run, { mode: 'skip' });
      expect(cellsOf(w, run)).toEqual(['Corregido', 'Producto pág 2']);
      // No empty table asks to which module it goes.
      expect(w.db.rows('import_tables', { run_id: run.id }).map((t) => t.table_key)).toEqual(['ai-p1', 'ai-p2']);
      expect(sourceRow(w, source).pages_pending).toEqual([]);
      expect(w.calls).toHaveLength(2);
    });

    it('un rango que deja fuera esa página tampoco la carga; lo que la persona agregó mientras tanto se conserva', async () => {
      const w = build();
      const { run, source } = await halfWritten(w);
      await sweep(w);
      // Written by hand while the card waits: nothing of a batch.
      const own = table(w, run, 'ai-p1');
      w.db.insert('import_staging_rows', {
        run_id: run.id, store_id: STORE_A, organization_id: ORG, table_id: own.id, row_number: 2, row_ref: 'mano', raw: { cells: ['A mano', '1'] },
      });
      await read(w, run, { mode: 'range', ranges: [{ source_id: source.id, from: 5, to: 6 }] });
      await drain(w);
      expect(cellsOf(w, run).sort()).toEqual(['A mano', 'Producto pág 1', 'Producto pág 2', 'Producto pág 5', 'Producto pág 6']);
    });

    it('al devolverla revisa otra vez sin esa página: nadie edita mientras tanto, y si la revisión falla vuelve igual (u5-46)', async () => {
      for (const fails of [false, true]) {
        const w = build();
        const { run } = await halfWritten(w);
        const seen: unknown[] = [];
        const pause = w.pause as any;
        pause.aiTables = {
          settleRead: async () => void seen.push(['antes', cellsOf(w, run).length, runRow(w, run).status]),
          recheckStopped: async () => {
            seen.push(['después', cellsOf(w, run).length, runRow(w, run).status, stagingEditLease(runRow(w, run) as never) !== null]);
            if (fails) throw new Error('db down');
          },
        };
        pause.access = new ImportRunAccessService(w.prisma);
        expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
        expect(seen).toEqual([['antes', 3, 'analyzing'], ['después', 2, 'needs_input', true]]);
        expect(stagingEditLease(runRow(w, run) as never)).toBeNull();
        expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      }
    });

    it('«Leer todo» otra vez: cada página queda una sola vez', async () => {
      const w = build();
      const { run } = await halfWritten(w);
      await sweep(w);
      await read(w, run, { mode: 'all' });
      await drain(w);
      expect(cellsOf(w, run)).toEqual(range(1, 8).map((n) => `Producto pág ${n}`));
    });

    it('una foto con varias partes: solo salen las filas de la parte a medias, y las tablas de otra tienda no se tocan', async () => {
      const w = build();
      const { run, source } = seedReading(w, AUTHOR_A, 4);
      const job = await startReading(w, AUTHOR_A, run);
      job.state = 'failed';
      const staged = (store: number, runId: number, rows: number) => {
        const t = w.db.insert('import_tables', {
          run_id: runId, store_id: store, organization_id: ORG, source_id: source.id, table_key: 'ai-p1', status: 'pending', column_map: [{ header: 'Producto' }],
        });
        for (let n = 1; n <= rows; n++) {
          w.db.insert('import_staging_rows', {
            run_id: runId, store_id: store, organization_id: ORG, table_id: t.id, row_number: n, row_ref: `${store}:${n}`, raw: { cells: [`${store}-${n}`] },
          });
        }
        return t;
      };
      const mine = staged(STORE_A, run.id, 5);
      const other = seedReading(w, AUTHOR_B, 4, { status: 'ready' });
      staged(STORE_B, other.run.id, 5);
      sourceRow(w, source).ai_batches = [
        { pages: [1], mode: 'strip', estimate: 10, tokens_in: 5, tokens_out: 5, calls: 1, dedup_id: 's1', status: 'saved' },
        { pages: [1], mode: 'strip', estimate: 10, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: 's2', status: 'in_flight', staged_from: [{ table_key: 'ai-p1', after: 3 }] },
      ];
      silence(w, run);
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(cellsOf(w, run)).toEqual(['1-1', '1-2', '1-3']);
      expect(mine.column_map).toEqual([{ header: 'Producto' }]);
      expect(cellsOf(w, other.run)).toHaveLength(5);
    });

    it('si la base cae al descartarla no se pide el permiso con media página: el siguiente barrido lo hace entero', async () => {
      const w = build();
      const { run } = await halfWritten(w);
      const real = w.prisma.import_staging_rows.deleteMany;
      w.prisma.withoutScope().import_staging_rows.deleteMany = async () => Promise.reject(new Error('db down'));
      expect(await sweep(w)).toEqual(NOTHING);
      expect(runRow(w, run).status).toBe('analyzing');
      expect(cellsOf(w, run)).toHaveLength(3);
      w.prisma.withoutScope().import_staging_rows.deleteMany = real;
      silence(w, run);
      expect(await sweep(w)).toEqual({ ...NOTHING, asked: 1 });
      expect(cellsOf(w, run)).toHaveLength(2);
    });
  });

  describe('u5-29 · barrido: a quién espera y qué entrega', () => {
    it('«Reanudar ahora» perdió su job y la programada sigue en la cola: se recupera una sola vez', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).topup = 100_000;
      const now = importAiResumeNowJobId(run.public_id, 1);
      await asUser(AUTHOR_A, () => w.pause.beginResume({ run_id: run.id, pause_seq: 1, job_id: now }));
      silence(w, run);
      expect(deferred.state).toBe('delayed');

      const sweeps = await Promise.all([sweep(w), sweep(w)]);
      expect(sweeps.every((r) => r.queued === 1)).toBe(true);
      expect(w.queue.due().map((j) => j.id)).toEqual([now]);
      expect(await sweep(w)).toEqual(NOTHING);
      await drain(w);
      // The scheduled one arrives late: its barrier reads nothing.
      await runJob(w, deferred);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
      expect(paid(w)).toBe(4 * BATCH);
    });

    it('la reanudación que ganó fue la programada: mientras viva es de ella, y la que encola el barrido también cuenta', async () => {
      const w = build();
      const { run, deferred } = await scheduledPause(w);
      w.poolOf(STORE_A).topup = 100_000;
      await asUser(AUTHOR_A, () => w.pause.beginResume({ run_id: run.id, pause_seq: 1, job_id: deferred.id }));
      silence(w, run);
      expect(await sweep(w)).toEqual(NOTHING);
      w.queue.jobs.delete(deferred.id);
      expect(await sweep(w)).toEqual({ ...NOTHING, queued: 1 });
      silence(w, run);
      expect(await sweep(w)).toEqual(NOTHING);
    });

    it('la entrega a Revisar desapareció de Redis y un archivo no se pudo leer: se entrega lo leído, sin pedir permiso ni llamar a la IA', async () => {
      const w = build();
      const { run, source } = seedReading(w, AUTHOR_A, 4);
      await startReading(w, AUTHOR_A, run);
      // The app is misconfigured at the second batch: pages 3 and 4 stay pending.
      w.hooksOfCall.before = (n) => {
        if (n === 2) throw new VendixHttpException(ErrorCodes.AI_APP_001);
      };
      await drain(w);
      expect(sourceRow(w, source).pages_pending).toEqual([3, 4]);
      const [id] = [...w.fastJobs.keys()];
      w.fastJobs.clear();
      silence(w, run);
      const [first, second] = await Promise.all([sweep(w), sweep(w)]);
      expect([first, second].some((r) => r.queued === 1)).toBe(true);
      expect(runRow(w, run).status).toBe('analyzing');
      expect([...w.fastJobs.keys()]).toEqual([id]);
      expect(w.fastJobs.get(id)?.data).toMatchObject({ phase: 'after_ai', run_id: run.id, store_id: STORE_A });
      expect(w.calls).toHaveLength(2);
      expect(w.queue.due()).toHaveLength(0);
    });

    it('dos importaciones sin quien las lea: las colas se leen una sola vez por barrido', async () => {
      const w = build();
      const runs = [AUTHOR_A, AUTHOR_B].map((who) => seedReading(w, who, 4, { ai_consent: null }).run);
      runs.forEach((run) => silence(w, run));
      const ai = jest.spyOn(w.queue, 'getJobs');
      const fast = jest.spyOn(w.fastProbe, 'getJobs');
      expect(await sweep(w)).toEqual({ ...NOTHING, queued: 2 });
      expect([ai.mock.calls.length, fast.mock.calls.length]).toEqual([1, 1]);
      // With nothing to ask, they are not read at all.
      runs.forEach((run) => silence(w, run));
      expect(await sweep(w)).toEqual(NOTHING);
      expect(ai).toHaveBeenCalledTimes(1);
    });
  });

  describe('u4-08 · la suscripción se reactiva (§13.2)', () => {
    async function suspendedPause(w: World) {
      w.hooksOfCall.before = (n) => {
        if (n === 2) w.poolOf(STORE_A).suspended = true;
      };
      const seeded = seedReading(w, AUTHOR_A, 8);
      await startReading(w, AUTHOR_A, seeded.run);
      await drain(w);
      w.hooksOfCall.before = undefined;
      expect(runRow(w, seeded.run).needs_input_reason).toBe('subscription_state');
      return seeded;
    }

    it('aún bloqueada → 409 sin gastar; reactivada → «Reanudar ahora» lee solo las páginas pendientes', async () => {
      const w = build();
      const { run, source } = await suspendedPause(w);
      const pending = [...sourceRow(w, source).pages_pending];
      const revision = runRow(w, run).revision;
      const callsBefore = w.calls.length;
      await expectCode(resume(w, AUTHOR_A, run, { revision }), 'IMPORT_RUN_STATE_CONFLICT');
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'subscription_state' });
      expect(w.queue.due()).toHaveLength(0);

      w.poolOf(STORE_A).suspended = false;
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toEqual(['resume_now', 'go_to_subscription', 'skip_ai']);
      expect(w.queue.due()).toHaveLength(0); // Nothing resumes by itself.
      const colleague = { ...AUTHOR_A, user_id: 101, permissions: ['store:imports:use', 'store:imports:read'] };
      await expectCode(resume(w, colleague, run, { revision }), 'IMPORT_RUN_AUTHOR_ONLY');
      await expectCode(resume(w, AUTHOR_A, run, { revision, at_reset: true }), 'IMPORT_RUN_STATE_CONFLICT');

      const answer = await resume(w, AUTHOR_A, run, { revision });
      expect(answer.data).toEqual({ revision, status: 'analyzing', needs_input_reason: null });
      await drain(w);
      expect(rangesRead(w, run).slice(callsBefore)).toEqual(batchesOf(pending[0], 8));
      expect(new Set(rangesRead(w, run)).size).toBe(4);
      expect(paid(w)).toBe(4 * BATCH);
      expect(w.fastLane.add).toHaveBeenCalledTimes(1);
    });

    it('dos bloqueos en la misma revisión se reanudan los dos, cada uno con su job', async () => {
      const w = build();
      const { run } = await suspendedPause(w);
      const revision = runRow(w, run).revision;
      w.poolOf(STORE_A).suspended = false;
      const before = w.calls.length;
      w.hooksOfCall.before = () => {
        if (w.calls.length === before + 1) w.poolOf(STORE_A).suspended = true;
      };
      await resume(w, AUTHOR_A, run, { revision });
      await drain(w);
      expect(runRow(w, run)).toMatchObject({ needs_input_reason: 'subscription_state', ai_pause_seq: 1 });
      w.hooksOfCall.before = undefined;
      w.poolOf(STORE_A).suspended = false;
      await resume(w, AUTHOR_A, run, { revision });
      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
      expect(paid(w)).toBe(4 * BATCH);
    });

    it('reactivada con el saldo en 0: nunca ofrece recarga ahí; al reanudar pasa a la pausa por saldo sin gastar', async () => {
      const w = build();
      const { run } = await suspendedPause(w);
      Object.assign(w.poolOf(STORE_A), { suspended: false, free: 0 });
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).not.toContain('buy_topup');
      const spent = paid(w);
      await resume(w, AUTHOR_A, run, { revision: runRow(w, run).revision });
      await drain(w);
      expect(paid(w)).toBe(spent);
      expect(runRow(w, run).needs_input_reason).toBe('ai_quota');
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toContain('buy_topup');
    });

    it('sin páginas legibles o sin poder consultar la suscripción no ofrece «Reanudar ahora»; la cola caída devuelve la misma pausa', async () => {
      const w = build();
      const { run, source } = await suspendedPause(w);
      w.poolOf(STORE_A).suspended = false;
      w.subscription.canUseModule.mockRejectedValueOnce(new Error('db down'));
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toEqual(['go_to_subscription', 'skip_ai']);
      sourceRow(w, source).storage_status = 'deleted';
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toEqual(['go_to_subscription', 'skip_ai']);
      sourceRow(w, source).storage_status = 'stored';

      jest.spyOn(w.queue, 'add').mockRejectedValueOnce(new Error('redis down'));
      const revision = runRow(w, run).revision;
      await expectCode(resume(w, AUTHOR_A, run, { revision }), 'IMPORT_RUN_ENQUEUE_FAILED');
      expect(runRow(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'subscription_state' });
      await resume(w, AUTHOR_A, run, { revision });
      await drain(w);
      expect(rangesRead(w, run)).toEqual(batchesOf(1, 8));
    });
  });

  describe('u4-08 · estimado al reanudar', () => {
    it('un PDF terminado y otro sin lotes: el tope usa el promedio observado, y los totales del estimado suman su desglose', async () => {
      const w = build();
      const { run, source } = await scheduledPause(w);
      Object.assign(sourceRow(w, source), { pages_pending: [] });
      const second = w.db.insert('import_sources', { ...sourceRow(w, source), id: undefined, pages_pending: [1, 2], pages_done: 0, ai_batches: null });
      const row = runRow(w, run);
      row.ai_consent.estimate.by_source.push({ source_id: second.id, pages: [1, 2].map((n) => ({ n, mode: 'image', tokens: PAGE_ESTIMATE })) });
      w.poolOf(STORE_A).topup = 100_000;
      await resume(w, AUTHOR_A, run, { revision: row.revision });

      const { accepted_estimate, estimate } = runRow(w, run).ai_consent as ImportAiConsent;
      expect(accepted_estimate).toEqual({ tokens_with_margin: 2 * 75 * 1.2 });
      const sum = estimate.by_source.flatMap((s) => s.pages).reduce((t, p) => t + p.tokens, 0);
      expect(estimate.tokens).toBe(sum);
      expect(estimate.tokens).toBe(8 * PAGE_ESTIMATE + 2 * 75);
      expect(estimate.tokens_with_margin).toBe(Math.ceil(sum * 1.2));
    });

    it('con resume_error = no_consent no se ofrece «Reanudar ahora»', async () => {
      const w = build();
      const { run } = await scheduledPause(w);
      w.poolOf(STORE_A).topup = 100_000;
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toContain('resume_now');
      runRow(w, run).ai_consent.resume_error = 'no_consent';
      expect((await viewOf(w, AUTHOR_A, run)).available_actions).toEqual(['continue_partial', 'manual_entry']);
    });
  });
});
