/* Postgres fixtures of the u2-07 specs (reconciler, controls, outcomes). The
 * `-spec.ts` suffix keeps this file out of the production build and out of
 * jest's test match (`.spec.ts`). Same doubles as the runner specs of u2-05:
 * SAVEPOINT transactions over the harness transaction, the REAL lock
 * services over an in-memory Redis, a fake clock. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { TwoStoreHarness, HarnessRun, HarnessStore } from '../../../../../test/imports/two-store.harness';
import { BulkUploadJobLockService } from '../../bulk-uploads/bulk-upload-job-lock.service';
import {
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  importSourceModule,
  type FieldSpec,
  type ImportStagingRow,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import { importCancelAsked } from '../common/import-cancel-signal';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { ImportApplySignals } from '../apply/import-apply.ports';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import { ImportApplyJobProbe, ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { FakeClock, FakeRedis, FixedPermissions, SavepointTransactions } from '../apply/import-apply.fakes-spec';
import type { ImportApplyHandler, ImportApplyJobData, ImportApplyPageCtx, ImportApplyRowResult } from '../apply/import-apply.types';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { IMPORT_RUN_FINISHED_EVENT, type ImportRunFinishedEvent } from './import-run-events';
import { ImportRunOutcomesService } from './import-run-outcomes.service';
import { ImportRunControlService } from './import-run-control.service';
import { ImportRunsService } from './import-runs.service';

export const JOB = 'import-apply-u207-l1';

/** Partial indexes of the import tables live only in the migration SQL (see the runner spec). */
const IMPORT_PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

/** SIGTERM by hand; «Descartar» through the REAL cancel key in Redis (§13.3). */
export class RedisSignals extends ImportApplySignals {
  shutdown = false;
  constructor(private readonly redis: FakeRedis) {
    super();
  }
  shutdownRequested(): boolean {
    return this.shutdown;
  }
  async cancelRequested(publicId: string, jobId: string): Promise<boolean> {
    return importCancelAsked(this.redis as any, publicId, jobId);
  }
}

/** BullMQ as seen by the reconciler: the state of each job id. */
export class FakeJobProbe extends ImportApplyJobProbe {
  readonly states = new Map<string, string>();
  readonly deadlines = new Map<string, number>();
  async state(jobId: string): Promise<string | null> {
    return this.states.get(jobId) ?? null;
  }
  override async deadlineAt(jobId: string): Promise<number | null> {
    return this.deadlines.get(jobId) ?? null;
  }
}

const FIELDS: FieldSpec[] = [
  { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku'] },
  { key: 'price', label: 'Precio', type: 'money', required: false, synonyms: ['precio'] },
];

export interface HandlerOptions {
  onPage?: (rows: ImportStagingRow[], ctx: ImportApplyPageCtx) => Promise<void> | void;
  failSku?: string;
}

/** A v2 handler over the TEMP table `spec_widgets`, always with the snapshot's store (C2). */
export function widgetHandler(key: ImportTargetKey, options: HandlerOptions = {}): ImportApplyHandler {
  const read = async (ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> => {
    const rows = await ctx.tx.$queryRawUnsafe<any[]>(
      `SELECT id, sku, price::text AS price FROM spec_widgets WHERE id = ANY($1::int[]) AND store_id = $2`,
      ids,
      ctx.snapshot.store_id,
    );
    return Object.fromEntries(rows.map((r) => [r.id, r]));
  };
  return {
    key,
    movements: IMPORT_TARGET_MOVEMENTS[key],
    fields: FIELDS,
    relations: [],
    dependsOn: [],
    matchKeys: [['sku']],
    requiredPermission: IMPORT_TARGET_PERMISSIONS[key].load,
    revertPermission: IMPORT_TARGET_PERMISSIONS[key].revert,
    atomicity: 'page',
    undo: 'exact',
    impact: () => 'low',
    validateRows: async () => [],
    snapshotBefore: (ids, _fields, ctx) => read(ids, ctx),
    captureAfter: (ids, _fields, ctx) => read(ids, ctx),
    laterActivity: async () => [],
    revert: async () => [],
    async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
      await options.onPage?.(rows, ctx as ImportApplyPageCtx);
      const out: ImportApplyRowResult[] = [];
      for (const row of rows) {
        const data = row.data as { sku: string; price?: string };
        if (data.sku === options.failSku) {
          out.push({ row_id: BigInt(row.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', message: 'Precio inválido' } });
          continue;
        }
        const [created] = await ctx.tx.$queryRawUnsafe<{ id: number }[]>(
          `INSERT INTO spec_widgets (store_id, sku, price, source_module) VALUES ($1, $2, $3::numeric, $4) RETURNING id`,
          ctx.snapshot.store_id,
          data.sku,
          data.price ?? '0',
          importSourceModule(ctx.run_public_id),
        );
        out.push({
          row_id: BigInt(row.id),
          status: 'created',
          entity_id: created.id,
          effects: [{ kind: 'relation_link', ref_table: 'spec_widgets', ref_id: created.id }],
        });
      }
      return out;
    },
  } as ImportApplyHandler;
}

export interface Env {
  h: TwoStoreHarness;
  redis: FakeRedis;
  clock: FakeClock;
  signals: RedisSignals;
  locks: ImportApplyLockService;
  legacy: BulkUploadJobLockService;
  repo: ImportApplyRepository;
  runner: ImportApplyRunner;
  probe: FakeJobProbe;
  reconciler: ImportApplyReconciler;
  runs: ImportRunsService;
  control: ImportRunControlService;
  /** Records of a page cut in the middle, recognised when a run closes (u6-32). */
  interrupted: PrismaImportRevertInterruptedPages;
  /** `NotificationDispatcher.notify` inputs, in order. */
  notified: any[];
  /** `import.run.finished` payloads, in order. */
  finished: ImportRunFinishedEvent[];
  applyQueue: { getJob: jest.Mock };
  /** `ImportApplyLauncher.launch` calls of the reconciler («Revisar aprobaciones»). */
  launcher: { launch: jest.Mock };
  registry: ImportTargetRegistry;
  analyzeQueue: { getJob: jest.Mock; add: jest.Mock };
  audit: { log: jest.Mock };
}

export async function makeEnv(h: TwoStoreHarness, handlers: ImportApplyHandler[]): Promise<Env> {
  for (const sql of IMPORT_PARTIAL_INDEXES) await h.tx.$executeRawUnsafe(sql);
  await h.tx.$executeRawUnsafe(`CREATE TEMP TABLE IF NOT EXISTS spec_widgets (
    id serial PRIMARY KEY, store_id int NOT NULL, sku text NOT NULL, price numeric, source_module text)`);
  const registry = new ImportTargetRegistry();
  for (const handler of handlers) registry.register(handler);
  const redis = new FakeRedis();
  const clock = new FakeClock();
  const signals = new RedisSignals(redis);
  const locks = new ImportApplyLockService(redis as any);
  const legacy = new BulkUploadJobLockService(redis as any);
  const tx = new SavepointTransactions(h.tx);
  const notified: any[] = [];
  const finished: ImportRunFinishedEvent[] = [];
  const events = new EventEmitter2();
  events.on(IMPORT_RUN_FINISHED_EVENT, (e: ImportRunFinishedEvent) => finished.push(e));
  // The scoped client is the harness transaction (every query pins its store).
  const prisma = {
    withoutScope: () => h.tx,
    import_runs: h.tx.import_runs,
    import_sources: h.tx.import_sources,
    import_staging_rows: h.tx.import_staging_rows,
  };
  const dispatcher = { notify: jest.fn(async (input: any) => (notified.push(input), [])) };
  const outcomes = new ImportRunOutcomesService(prisma as any, dispatcher as any, events, redis as any);
  const repo = new ImportApplyRepository(outcomes);
  const runner = new ImportApplyRunner(repo, locks, registry, tx, new FixedPermissions('all'), signals, clock);
  const probe = new FakeJobProbe();
  const launcher = { launch: jest.fn(async () => undefined) };
  const reconciler = new ImportApplyReconciler(tx, repo, locks, probe, redis as any, registry, launcher as any);
  const analyzeQueue = { getJob: jest.fn(async () => null), add: jest.fn() };
  const audit = { log: jest.fn(async () => undefined) };
  const runs = new ImportRunsService(prisma as any, analyzeQueue as any, {} as any, audit as any, redis as any, outcomes);
  const applyQueue = { getJob: jest.fn(async () => null) };
  const interrupted = new PrismaImportRevertInterruptedPages(repo, registry);
  const control = new ImportRunControlService(runs, tx, repo, locks, applyQueue as any, redis as any, audit as any, interrupted, launcher as any, reconciler, outcomes);
  return {
    h,
    redis,
    clock,
    signals,
    locks,
    legacy,
    repo,
    runner,
    probe,
    reconciler,
    runs,
    control,
    interrupted,
    notified,
    finished,
    applyQueue,
    analyzeQueue,
    audit,
    launcher,
    registry,
  };
}

export interface SpecRun {
  run: HarnessRun;
  table: number;
  source: number;
  job: ImportApplyJobData;
}

/** A run `queued` and owned by `jobId`, one products table with `n` rows. */
export async function setupRun(
  h: TwoStoreHarness,
  store: HarnessStore,
  rows: { sku: string; price?: string }[],
  values: Record<string, any> = {},
  jobId = JOB,
): Promise<SpecRun> {
  const run = await h.createRun(store, {
    status: 'queued',
    apply_job_id: jobId,
    applied_at: null,
    completed_at: null,
    undo_until: null,
    confirmed_revision: 0,
    ...values,
  });
  const [{ source_id }] = await h.tx.$queryRawUnsafe<{ source_id: number }[]>(
    'SELECT source_id FROM import_tables WHERE id = $1',
    run.table_id,
  );
  await h.tx.$executeRawUnsafe(
    `UPDATE import_tables SET target_key = 'products', status = 'ready' WHERE id = $1`,
    run.table_id,
  );
  await h.tx.$executeRawUnsafe(`UPDATE import_sources SET storage_status = 'stored' WHERE id = $1`, source_id);
  for (const [i, r] of rows.entries()) {
    await h.insert('import_staging_rows', {
      run_id: run.id,
      store_id: store.store_id,
      organization_id: store.organization_id,
      table_id: run.table_id,
      row_ref: `${source_id}:s1:${i + 1}`,
      row_number: i + 1,
      group_key: `${source_id}:s1:${i + 1}`,
      action: 'create',
      status: 'valid',
      data: { sku: r.sku, ...(r.price ? { price: r.price } : {}) },
    });
  }
  const job: ImportApplyJobData = {
    run_id: run.id,
    public_id: run.public_id,
    store_id: store.store_id,
    organization_id: store.organization_id,
    user_id: store.user_id,
    roles: [],
    permissions: [],
    request_id: `import-run-${run.public_id}`,
    kind: 'confirm',
    queued_attempts: 0,
    enqueued_at: new Date().toISOString(),
  };
  return { run, table: run.table_id, source: source_id, job };
}

export const skus = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ sku: `${prefix}-${i + 1}`, price: String(1000 + i) }));

export async function runRow(h: TwoStoreHarness, runId: number): Promise<any> {
  const [row] = await h.tx.$queryRawUnsafe<any[]>(
    `SELECT status, needs_input_reason, apply_job_id, completed_at, undo_until, applied_at, heartbeat_at,
            failure_code, close_reason, error_detail, counters, vex_row_reservation, cancel_requested_at, parent_run_id
     FROM import_runs WHERE id = $1`,
    runId,
  );
  return row;
}

export async function count(h: TwoStoreHarness, sql: string, ...params: unknown[]): Promise<number> {
  const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${sql}`, ...params);
  return n;
}

/** «Continuar» as `ImportRunLifecycleService.continuePartial` + the launcher do it. */
export async function continueRun(h: TwoStoreHarness, runId: number, jobId: string): Promise<void> {
  const moved = await h.tx.$executeRawUnsafe(
    `UPDATE import_runs SET status = 'queued', cancel_requested_at = NULL, apply_job_id = $2 WHERE id = $1 AND status = 'partial'`,
    runId,
    jobId,
  );
  expect(moved).toBe(1);
}

/** Runs `fn` with the tenant of `store` and the run's author (the HTTP request). */
export { RequestContextService } from '@common/context/request-context.service';
