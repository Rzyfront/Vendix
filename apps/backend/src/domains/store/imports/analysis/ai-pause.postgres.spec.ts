/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; nothing here raises an alert.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));
// Only the class token: the balance is a fake below.
jest.mock('../../subscriptions/services/ai-topup.service', () => ({
  AiTopupService: class AiTopupService {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { importAiResumeJobId, importAiResumeNowJobId } from '../contracts/imports-contract';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS } from './ai-pause.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';
import { importAiAcceptedMark } from './import-analyze-ai.types';
import { importAnalyzeJobId } from './import-analyze.types';

/**
 * u4-08 · la barrera de reanudar y el barrido contra Postgres real
 * (odd/tasks/importador-universal.md §8.5.1, §13.2).
 *
 * Como dueño de una tienda con una lectura con IA en pausa, quiero que
 * «Reanudar ahora» y la reanudación programada nunca lean a la vez, y que si
 * el servidor se cae mi importación no quede en «Analizando» para siempre,
 * para no pagar dos veces la misma página ni perder lo leído.
 *
 * Pasos en pantalla: subir un PDF → se acaba el saldo → programar «Reanudar a
 * las <hora>» y, en ese mismo instante, pulsar «Reanudar ahora» → una sola
 * lectura de las páginas pendientes.
 *
 * Rows are committed and each call uses its own pooled connection: the two
 * barriers race in the database, as two processes do. Doubles, all outside
 * the barrier: S3, BullMQ, the balance and the subscription.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/analysis/ai-pause.postgres.spec.ts
 */

type Row = Record<string, any>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const TAG = `${process.pid}${Date.now().toString(36)}`;
const PAGE_TOKENS = 4_500;

describeDestructiveE2E('u4-08 · barrera y barrido de la lectura con IA (Postgres)', () => {
  jest.setTimeout(60_000);

  let prisma: StorePrismaService;
  let pauses: AiPauseService;
  let a: SpecStore;
  let b: SpecStore;
  let sequence = 0;
  const stores: SpecStore[] = [];
  const jobs = new Map<string, Row>();
  /** Calls that must be inside the barrier before any of them goes on. */
  let together = 0;
  let arrived: (() => void)[] = [];

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(s: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { ...s, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: ['store:imports:use'] },
      fn,
    );
  const runOf = (run: Row): Promise<Row> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `u408-${label}-${TAG}`;
    const org = await db().organizations.create({
      data: { name: tag, slug: `org-${tag}`, email: `org-${tag}@harness.test` },
    });
    const store = await db().stores.create({ data: { organization_id: org.id, name: tag, slug: `store-${tag}` } });
    const user = await db().users.create({
      data: {
        organization_id: org.id,
        username: tag,
        email: `${tag}@harness.test`,
        first_name: 'Dueño',
        last_name: label,
        password: 'not-a-real-hash',
      },
    });
    const created = { organization_id: org.id, store_id: store.id, user_id: user.id };
    stores.push(created);
    return created;
  }

  /** A run of 4 pages with 1–2 read and 3–4 pending, accepted. */
  async function seedRun(s: SpecStore, data: Row = {}): Promise<Row> {
    const tenant = { store_id: s.store_id, organization_id: s.organization_id };
    const run = await db().import_runs.create({
      data: {
        ...tenant,
        user_id: s.user_id,
        number: ++sequence,
        status: 'needs_input',
        needs_input_reason: 'ai_quota',
        revision: 2,
        ai_pause_seq: 1,
        ai_usage: { classifier_calls: 0, llm_tokens: 9_000, units_charged: 0, since_consent: 9_000 },
        expires_at: new Date(Date.now() + 12 * 3_600_000),
        ...data,
      },
    });
    const source = await db().import_sources.create({
      data: {
        ...tenant,
        run_id: run.id,
        s3_key: `imports/${run.public_id}`,
        sha256: 'a'.repeat(64),
        file_name: 'lista.pdf',
        size_bytes: 10,
        format_class: 'pdf',
        storage_status: 'stored',
        pages_total: 4,
        pages_done: 2,
        pages_pending: [3, 4],
      },
    });
    const pages = [1, 2, 3, 4].map((n) => ({ n, mode: 'image', tokens: PAGE_TOKENS }));
    return db().import_runs.update({
      where: { id: run.id },
      data: {
        ai_consent: {
          accepted_at: new Date(Date.now() - 3_600_000).toISOString(),
          accepted_by: s.user_id,
          accepted_estimate: { tokens_with_margin: 21_600 },
          estimate: {
            tokens: 18_000,
            tokens_with_margin: 21_600,
            plan_month_percent: 2,
            by_source: [{ source_id: source.id, pages }],
          },
        },
      },
    });
  }

  const begin = (s: SpecStore, run: Row, job_id: string, extra: Row = {}) =>
    inStore(s, () => pauses.beginResume({ run_id: run.id, pause_seq: run.ai_pause_seq, job_id, ...extra }));

  /** Both read the run as paused before either one writes. */
  function race<T>(first: () => Promise<T>, second: () => Promise<T>): Promise<T[]> {
    together = 2;
    arrived = [];
    return Promise.all([first(), second()]);
  }

  /** `updated_at` past the silence of the sweep. */
  const silence = (run: Row) =>
    db().import_runs.update({
      where: { id: run.id },
      data: { updated_at: new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 60_000) },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    prisma = new StorePrismaService();
    const s3 = {
      objectExistsStrict: async () => {
        if (together > 0) {
          together -= 1;
          await new Promise<void>((go) => {
            arrived.push(go);
            if (together === 0) arrived.forEach((release) => release());
          });
        }
        return true;
      },
    };
    const queue = {
      add: async (_name: string, data: Row, opts: { jobId: string }) => {
        const job = jobs.get(opts.jobId) ?? { id: opts.jobId, data, state: 'waiting' };
        jobs.set(opts.jobId, job);
        return job;
      },
      getJob: async (id: string) => {
        const job = jobs.get(id);
        return job && { ...job, getState: async () => job.state, remove: async () => void jobs.delete(id) };
      },
      getJobs: async (states: string[]) => [...jobs.values()].filter((job) => states.includes(job.state)),
    };
    pauses = new AiPauseService(
      prisma,
      new ImportAiLaneDispatcher(prisma, queue as any, queue as any),
      { check: async () => ({ allowed: true }), getStatus: async () => ({ windows: [] }) } as any,
      { forStore: async () => ({ ai_plan_enabled: true }) } as any,
      s3 as any,
      undefined,
      { canUseModule: async () => ({ mode: 'allow' }) } as any,
    );
    a = await createStore('a');
    b = await createStore('b');
  });

  beforeEach(async () => {
    jobs.clear();
    // Runs of earlier cases, now without their jobs, would be swept again.
    await db().import_runs.updateMany({
      where: { store_id: { in: stores.map((s) => s.store_id) }, status: 'analyzing' },
      data: { status: 'cancelled' },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    const store_id = { in: stores.map((s) => s.store_id) };
    const organization_id = { in: stores.map((s) => s.organization_id) };
    await db().import_decisions.deleteMany({ where: { store_id } });
    await db().import_staging_rows.deleteMany({ where: { store_id } });
    await db().import_tables.deleteMany({ where: { store_id } });
    await db().import_sources.deleteMany({ where: { store_id } });
    await db().import_runs.deleteMany({ where: { store_id } });
    await db().users.deleteMany({ where: { organization_id } });
    await db().stores.deleteMany({ where: { id: store_id } });
    await db().organizations.deleteMany({ where: { id: organization_id } });
    await db().$disconnect();
  });

  it('dos beginResume a la vez → uno solo gana, y el run queda con el job que ganó', async () => {
    for (let round = 0; round < 5; round++) {
      const run = await seedRun(a);
      const deferred = importAiResumeJobId(run.public_id, 1);
      const now = importAiResumeNowJobId(run.public_id, 1);

      const results = await race(
        () => begin(a, run, deferred),
        () => begin(a, run, now),
      );

      expect(results.map((r) => r.outcome).sort()).toEqual(['lost', 'resumed']);
      const winner = results[0].outcome === 'resumed' ? deferred : now;
      const row = await runOf(run);
      expect(row).toMatchObject({ status: 'analyzing', needs_input_reason: null, ai_pause_seq: 1, ai_resume_job_id: winner });
      expect(row.ai_usage).toMatchObject({
        llm_tokens: 9_000,
        since_consent: 0,
        resume: { job_id: winner, revision: 2, pause_seq: 1 },
      });
      // Only the two pending pages: ⌈2 × 4 500 × 1,2⌉.
      expect(row.ai_consent.accepted_estimate.tokens_with_margin).toBe(10_800);
    }
  });

  it('desde subscription_state también gana uno solo, y con el número siguiente', async () => {
    const run = await seedRun(a, { needs_input_reason: 'subscription_state' });
    const now = importAiResumeNowJobId(run.public_id, 2);
    const results = await race(
      () => begin(a, run, now, { reason: 'subscription_state' }),
      () => begin(a, run, now, { reason: 'subscription_state' }),
    );
    expect(results.map((r) => r.outcome).sort()).toEqual(['lost', 'resumed']);
    expect(await runOf(run)).toMatchObject({ status: 'analyzing', ai_pause_seq: 2 });
  });

  it('el reintento del job que ya ganó lo reconoce; otro job y otra tienda no', async () => {
    const run = await seedRun(a);
    const deferred = importAiResumeJobId(run.public_id, 1);
    expect(await begin(b, run, deferred)).toEqual({ outcome: 'lost' });
    expect((await begin(a, run, deferred)).outcome).toBe('resumed');

    expect((await begin(a, run, deferred, { retry: true })).outcome).toBe('resumed');
    expect(await begin(a, run, deferred)).toEqual({ outcome: 'lost' });
    expect(await begin(a, run, importAiResumeNowJobId(run.public_id, 1), { retry: true })).toEqual({ outcome: 'lost' });
    expect(await begin(b, run, deferred, { retry: true })).toEqual({ outcome: 'lost' });
  });

  it('el proceso muere entre la barrera y la cola: dos barridos a la vez encolan UN job, con la tienda de cada run', async () => {
    const mine = await seedRun(a);
    const other = await seedRun(b);
    for (const [s, run] of [[a, mine], [b, other]] as const) {
      await begin(s, run, importAiResumeNowJobId(run.public_id, 1));
    }
    // Recent: the request may still be queueing it.
    expect(await pauses.sweepOrphans()).toEqual({ queued: 0, asked: 0, failed: 0, flagged: 0 });

    await silence(mine);
    await silence(other);
    await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);

    const ids = [mine, other].map((r) => importAiResumeNowJobId(r.public_id, 1));
    expect([...jobs.keys()].sort()).toEqual([...ids].sort());
    expect(jobs.get(ids[0])!.data).toMatchObject({ store_id: a.store_id, organization_id: a.organization_id, revision: 2 });
    expect(jobs.get(ids[1])!.data).toMatchObject({ store_id: b.store_id, organization_id: b.organization_id, revision: 2 });
    // With the job alive the sweep has nothing to do.
    expect(await pauses.sweepOrphans()).toEqual({ queued: 0, asked: 0, failed: 0, flagged: 0 });
    for (const run of [mine, other]) expect((await runOf(run)).status).toBe('analyzing');
  });

  it('una lectura muerta vuelve UNA vez a pedir permiso por lo que falta, sin perder lo leído', async () => {
    const run = await seedRun(a);
    const now = importAiResumeNowJobId(run.public_id, 1);
    await begin(a, run, now);
    jobs.set(now, { id: now, data: { revision: 2 }, state: 'failed' });
    await silence(run);

    const sweeps = await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);

    expect(sweeps[0].asked + sweeps[1].asked).toBe(1);
    const row = await runOf(run);
    expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent', ai_resume_job_id: null });
    expect(row.ai_consent.accepted_at).toBeUndefined();
    expect(row.ai_consent.estimate).toMatchObject({ tokens: 9_000, tokens_with_margin: 10_800 });
    expect(row.ai_consent.estimate.by_source[0].pages.map((p: Row) => p.n)).toEqual([3, 4]);
    const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
    expect(source).toMatchObject({ pages_done: 2, pages_pending: [3, 4] });
  });

  it('una reanudación programada que desapareció queda dicha en la tarjeta; con su job vivo no se toca', async () => {
    const past = new Date(Date.now() - 2 * IMPORT_AI_ORPHAN_SILENCE_MS);
    const gone = await seedRun(a, { ai_resets_at: past });
    const alive = await seedRun(a, { ai_resets_at: past });
    for (const run of [gone, alive]) {
      const id = importAiResumeJobId(run.public_id, 1);
      await db().import_runs.update({ where: { id: run.id }, data: { ai_resume_job_id: id } });
      await silence(run);
    }
    const kept = importAiResumeJobId(alive.public_id, 1);
    jobs.set(kept, { id: kept, data: { revision: 2 }, state: 'delayed' });

    expect(await pauses.sweepOrphans()).toMatchObject({ flagged: 1 });

    expect(await runOf(gone)).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      ai_resume_job_id: null,
      ai_consent: { resume_error: 'resume_failed' },
    });
    expect((await runOf(alive)).ai_consent.resume_error).toBeUndefined();
  });

  it('u5-21: un análisis sin IA que perdió su job: dos barridos a la vez encolan UNO, con la tienda de cada run; el que vuelve a morir termina una vez', async () => {
    const mine = await seedRun(a, { status: 'analyzing', needs_input_reason: null, ai_pause_seq: 0 });
    const other = await seedRun(b, { status: 'analyzing', needs_input_reason: null, ai_pause_seq: 0 });
    await silence(mine);
    await silence(other);
    await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);

    const ids = [mine, other].map((r) => importAnalyzeJobId(r.public_id, 2));
    expect([...jobs.keys()].sort()).toEqual([...ids].sort());
    expect(jobs.get(ids[0])!.data).toMatchObject({ run_id: mine.id, store_id: a.store_id, revision: 2 });
    expect(jobs.get(ids[1])!.data).toMatchObject({ run_id: other.id, store_id: b.store_id, revision: 2 });

    jobs.get(ids[0])!.state = 'failed';
    const sweeps = await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);
    expect(sweeps[0].failed + sweeps[1].failed).toBe(1);
    expect(await runOf(mine)).toMatchObject({ status: 'failed', failure_code: 'analysis_infra' });
    expect((await runOf(other)).status).toBe('analyzing');
  });

  it('u5-21: la marca de una aceptación cabe en la columna y, sin job, vuelve a pedir permiso', async () => {
    const run = await seedRun(a, { status: 'analyzing', needs_input_reason: null });
    const mark = importAiAcceptedMark(2, 1, run.ai_consent.accepted_at);
    await db().import_runs.update({ where: { id: run.id }, data: { ai_resume_job_id: mark } });
    await silence(run);
    expect((await pauses.sweepOrphans()).asked).toBe(1);
    expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent', ai_resume_job_id: null });
    expect(jobs.size).toBe(0);
  });

  /** Staged tables of a run, `[table_key, rows]`; the first row of each was corrected by hand. */
  async function stage(s: SpecStore, run: Row, tables: [string, number][]): Promise<Row> {
    const tenant = { store_id: s.store_id, organization_id: s.organization_id, run_id: run.id };
    const source = await db().import_sources.findFirstOrThrow({ where: { run_id: run.id } });
    for (const [table_key, rows] of tables) {
      const table = await db().import_tables.create({ data: { ...tenant, source_id: source.id, table_key } });
      await db().import_decisions.create({ data: { ...tenant, table_id: table.id, kind: 'target', impact: 'high' } });
      await db().import_staging_rows.createMany({
        data: Array.from({ length: rows }, (_, i) => ({
          ...tenant,
          table_id: table.id,
          row_number: i + 1,
          row_ref: `${source.id}:${table_key}:f${i + 1}`,
          raw: { cells: [`${table_key} f${i + 1}`], ...(i === 0 ? { edits: { '0': 'corregido' } } : {}) },
          edited: i === 0,
          action: 'create',
          status: 'valid',
        })),
      });
    }
    return source;
  }
  const staged = async (run: Row): Promise<string[]> =>
    (
      await db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: [{ table_id: 'asc' }, { row_number: 'asc' }] })
    ).map((r: Row) => `${r.row_ref.split(':').slice(1).join(':')} ${r.raw.edits?.['0'] ?? r.raw.cells[0]}`);

  it('u5-29: el proceso muere con una página a medias: al pedir el permiso esa página ya no tiene filas; las demás y la otra tienda, intactas', async () => {
    const half = { pages: [3, 4], mode: 'image', estimate: 9_000, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: 'half', status: 'in_flight' };
    const staged_from = [{ table_key: 'ai-p2', after: 2 }, { table_key: 'ai-p3', after: 0 }, { table_key: 'ai-p4', after: 0 }];
    const seeded: Row[] = [];
    for (const s of [a, b]) {
      const run = await seedRun(s);
      const now = importAiResumeNowJobId(run.public_id, 1);
      await begin(s, run, now);
      // The other store's reading is alive.
      jobs.set(now, { id: now, data: { revision: 2 }, state: s === a ? 'failed' : 'active' });
      const source = await stage(s, run, [['ai-p1', 2], ['ai-p2', 4], ['ai-p3', 3]]);
      await db().import_sources.update({ where: { id: source.id }, data: { ai_batches: [{ ...half, staged_from }] } });
      await silence(run);
      seeded.push(run);
    }
    const [mine, other] = seeded;
    const theirs = await staged(other);

    // The database goes down half way: nothing changes.
    await db().$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION u529_down() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'db down'; END $$ LANGUAGE plpgsql`);
    await db().$executeRawUnsafe(
      'CREATE TRIGGER u529_down BEFORE UPDATE ON import_sources FOR EACH ROW EXECUTE FUNCTION u529_down()',
    );
    try {
      expect(await pauses.sweepOrphans()).toMatchObject({ asked: 0 });
    } finally {
      await db().$executeRawUnsafe('DROP TRIGGER u529_down ON import_sources');
      await db().$executeRawUnsafe('DROP FUNCTION u529_down()');
    }
    expect((await runOf(mine)).status).toBe('analyzing');
    expect(await staged(mine)).toHaveLength(9);

    const sweeps = await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);
    expect(sweeps[0].asked + sweeps[1].asked).toBe(1);
    expect(await runOf(mine)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
    expect((await runOf(mine)).ai_usage.entries).toHaveLength(1);
    expect(await staged(mine)).toEqual(['ai-p1:f1 corregido', 'ai-p1:f2 ai-p1 f2', 'ai-p2:f1 corregido', 'ai-p2:f2 ai-p2 f2']);
    const tables: Row[] = await db().import_tables.findMany({ where: { run_id: mine.id }, orderBy: { id: 'asc' } });
    expect(tables.map((t) => t.table_key)).toEqual(['ai-p1', 'ai-p2']);
    const [source] = await db().import_sources.findMany({ where: { run_id: mine.id } });
    expect(source.ai_batches).toEqual([half]);
    expect(source.pages_pending).toEqual([3, 4]);

    expect(await staged(other)).toEqual(theirs);
    expect((await runOf(other)).status).toBe('analyzing');
  });
});
