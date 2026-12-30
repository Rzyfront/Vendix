/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import type { ConfigService } from '@nestjs/config';
import { VendixHttpException } from '@common/errors';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { SavepointTransactions } from '../apply/import-apply.fakes-spec';
import { importRowsArchiveKey } from '../archive/import-rows-archive';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { importLoadRowLimit, importRowLimit, IMPORT_ROW_LIMIT_OPTIONS } from '../extract/tabular/tabular-limits';
import { UNSOLVED_PAGES_MESSAGE } from '../split/import-split-notice';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportRunAccessService, STAGING_EDIT_LEASE_KEY } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { MemoryDb, MemoryStagingRepository, asUser, fakeHandler, fakeRegistry, memoryPrisma } from '../staging/testing/staging-memory.double';
import { ImportSourceRemoveService } from './import-source-remove.service';
import { InMemoryS3Double } from './testing/in-memory-s3.double';

/**
 * u6-27 · «Quitar archivo» (odd/tasks/importador-universal.md §14.4, §14.9, §18.4).
 *
 * Como dueño que subió dos archivos y uno pasa el máximo de filas, quiero
 * tocar «Quitar archivo» en el aviso para que desaparezca solo ese y pueda
 * analizar el otro, sin empezar de nuevo.
 *
 * Pasos en pantalla: Importar → subir dos archivos → aviso «Tu archivo tiene
 * 60.000 filas…» → «Quitar archivo» → el aviso se va y queda el otro →
 * Analizar.
 *
 * Memory doubles of Prisma (transactions roll back, foreign keys are
 * `Restrict`) and of a versioned bucket; the last block runs the same service
 * on a disposable Postgres (`VENDIX_DESTRUCTIVE_E2E=1`).
 */

const STORE_A = { store_id: 1, organization_id: 10 };
const STORE_B = { store_id: 2, organization_id: 10 };
const AUTHOR = { ...STORE_A, user_id: 100 };

const SHA = { big: 'a'.repeat(64), small: 'b'.repeat(64), third: 'c'.repeat(64) };
const BIG_LIMIT = importRowLimit(60_000)!;

/** `$transaction` over `MemoryDb`: a failure leaves everything as it was. */
function transactionalPrisma(db: MemoryDb) {
  const prisma = memoryPrisma(db);
  const restrict = (model: string, children: [string, string][]) => {
    const { deleteMany } = prisma[model];
    prisma[model].deleteMany = async (args: any) => {
      const ids = db.rows(model, args.where).map((r) => String(r.id));
      for (const [child, column] of children) {
        if (db.tables[child].some((r) => ids.includes(String(r[column])))) throw new Error(`FK ${child}.${column} → ${model}`);
      }
      return deleteMany(args);
    };
  };
  restrict('import_sources', [['import_tables', 'source_id']]);
  restrict('import_tables', [['import_staging_rows', 'table_id'], ['import_decisions', 'table_id']]);
  const statements: string[] = [];
  prisma.$queryRaw = async (query: { strings?: string[]; sql: string }) => {
    statements.push(query.sql ?? query.strings?.join('?') ?? '');
    return [];
  };
  prisma.$transaction = async (fn: (tx: any) => Promise<unknown>) => {
    const before = structuredClone(db.tables);
    try {
      return await fn(prisma);
    } catch (error) {
      for (const [model, rows] of Object.entries(before)) {
        db.remove(model, {});
        for (const row of rows) db.insert(model, row);
      }
      throw error;
    }
  };
  return { prisma, statements };
}

function bucketOf() {
  const env: Record<string, string> = {
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIATESTKEY',
    AWS_SECRET_ACCESS_KEY: 'test-secret',
    AWS_S3_BUCKET: 'test-bucket',
  };
  const s3 = new S3Service({ get: (k: string) => env[k] } as unknown as ConfigService, new S3PathHelper());
  const bucket = new InMemoryS3Double({ versioned: true });
  bucket.installOn(s3);
  return { s3, bucket };
}

function build() {
  const db = new MemoryDb();
  const { prisma, statements } = transactionalPrisma(db);
  const { s3, bucket } = bucketOf();
  const audit = { log: jest.fn(async () => undefined) };
  const alerts = { capture: jest.fn() };
  const access = new ImportRunAccessService(prisma);
  const staged = { recheckRead: jest.fn(async (_run: any) => undefined), askUndecided: jest.fn(async (_run: any) => undefined) };
  const cards = new ImportStagingDecisionsService(prisma);
  const others = new Map<unknown, unknown>([[ImportRunAccessService, access], [ImportStagingWriterService, staged], [ImportStagingDecisionsService, cards]]);
  const service = new ImportSourceRemoveService(prisma, s3, audit as any, alerts as any, { get: (token: unknown) => others.get(token) } as any);

  // The screen: the real view and the real «Analizar».
  const repo = new MemoryStagingRepository(db);
  const registry = fakeRegistry([
    fakeHandler({ key: 'products', fields: [{ key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku'] }] }),
  ]);
  const decisions = new ImportStagingDecisionsService(prisma);
  const pool = { getStatus: async () => ({ windows: [{ key: 'month', tokens_cap: 1000 }] }) };
  const view = new ImportRunViewService(prisma, repo as any, registry, decisions, access, new ImportPlanCapabilitiesService(pool as any) as any);
  const queue = { add: jest.fn(async () => undefined) };
  const lifecycle = new ImportRunLifecycleService(prisma, queue as any, access, view, decisions, {} as any, {} as any, {} as any);
  return { db, prisma, statements, s3, bucket, audit, alerts, service, access, staged, view, lifecycle, queue };
}
type World = ReturnType<typeof build>;

let runNumber = 0;
function seedRun(w: World, data: Record<string, unknown> = {}) {
  const now = new Date();
  return w.db.insert('import_runs', {
    public_id: randomUUID(),
    ...AUTHOR,
    number: ++runNumber,
    origin: 'importer',
    status: 'uploaded',
    revision: 3,
    created_at: now,
    expires_at: new Date(now.getTime() + 24 * 3_600_000),
    completed_at: null,
    error_detail: null,
    stage_progress: [],
    split_group_id: null,
    ...data,
  });
}

function seedSource(w: World, run: any, sha256: string, data: Record<string, unknown> = {}) {
  const s3_key = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/${sha256}`;
  w.bucket.seed(s3_key, Buffer.from(sha256));
  return w.db.insert('import_sources', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    s3_key,
    sha256,
    file_name: `${sha256[0]}.xlsx`,
    size_bytes: BigInt(1000),
    format_class: 'sheet',
    lane: 'fast',
    mime: 'text/csv',
    storage_status: 'stored',
    row_count_estimate: null,
    archive_key: null,
    ...data,
  });
}

/** A table of `source` with its rows in the preview and one card. */
function seedTable(w: World, source: any, rows: number, data: Record<string, unknown> = {}) {
  const tenant = { run_id: source.run_id, store_id: source.store_id, organization_id: source.organization_id };
  const table = w.db.insert('import_tables', {
    ...tenant,
    source_id: source.id,
    table_key: 's1',
    target_key: 'products',
    movement: 'create',
    status: 'ready',
    row_count: rows,
    ...data,
  });
  for (let n = 1; n <= rows; n++) {
    w.db.insert('import_staging_rows', { ...tenant, table_id: table.id, row_ref: `${source.id}:s1:${n}`, row_number: n, data: { sku: `S${n}` } });
  }
  w.db.insert('import_decisions', { ...tenant, table_id: table.id, kind: 'column', impact: 'low', status: 'resolved' });
  return table;
}

const seedLimitCard = (w: World, run: any) =>
  w.db.insert('import_decisions', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    table_id: null,
    kind: 'row_limit',
    impact: 'high',
    options: [...IMPORT_ROW_LIMIT_OPTIONS],
    suggested: { value: null, column: null, details: { ...BIG_LIMIT } },
  });

/** `DELETE …/sources/:source_id`, as the controller calls it. */
const remove = (w: World, run: any, sourceId: number, revision?: number, user: any = AUTHOR) =>
  asUser(user, async () => w.service.remove(await w.access.authored(run.public_id), sourceId, revision));
const runOf = (w: World, run: any) => w.db.rows('import_runs', { id: run.id })[0];
const sourceIds = (w: World, run: any) => w.db.rows('import_sources', { run_id: run.id }).map((s) => s.id);
const screen = (w: World, run: any) => asUser(AUTHOR, async () => w.view.view(await w.access.visible(run.public_id)));

async function refused(promise: Promise<unknown>, status: number, code: string): Promise<VendixHttpException> {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  expect(error).toBeInstanceOf(VendixHttpException);
  expect([error.getStatus(), error.getResponse().error_code]).toEqual([status, code]);
  return error;
}

describe('u6-27 · quitar un archivo de una importación sin cargar', () => {
  it('aceptación: uno de dos pasa el máximo de filas; lo quito, el aviso se va y analizo el otro', async () => {
    const w = build();
    // As the analysis leaves it: no table written, the notice in `error_detail`.
    const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: BIG_LIMIT } });
    const big = seedSource(w, run, SHA.big, { row_count_estimate: 60_000 });
    const small = seedSource(w, run, SHA.small, { row_count_estimate: 30 });
    expect((await screen(w, run)).sources.map((s) => !!s.row_limit)).toEqual([true, false]);

    expect(await remove(w, run, big.id, 3)).toEqual({ revision: 4 });

    const view = await screen(w, run);
    expect(view.sources.map((s) => s.source_id)).toEqual([small.id]);
    expect(view.sources[0].row_limit).toBeUndefined();
    // Its rows were never read: it cannot be confirmed until it is analyzed.
    expect(view).toMatchObject({ status: 'ready', needs_input_reason: null, revision: 4, can_confirm: false });
    expect(w.bucket.versionsOf(big.s3_key)).toEqual([]);
    expect(w.bucket.liveKeys()).toEqual([small.s3_key]);

    await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: view.revision }));
    expect(runOf(w, run)).toMatchObject({ status: 'analyzing', revision: 5, context: { analysis_sources: [small.id] } });
    expect(w.queue.add).toHaveBeenCalledTimes(1);
  });

  it('sin análisis previo (Subir): se va solo ese archivo y el run sigue en «uploaded»', async () => {
    const w = build();
    const run = seedRun(w);
    const one = seedSource(w, run, SHA.big);
    const two = seedSource(w, run, SHA.small);
    expect(await remove(w, run, one.id)).toEqual({ revision: 4 });
    expect(sourceIds(w, run)).toEqual([two.id]);
    expect(runOf(w, run)).toMatchObject({ status: 'uploaded', revision: 4, context: null });
    expect(w.statements.some((sql) => /import_runs.*store_id.*FOR UPDATE/s.test(sql))).toBe(true);
    expect(w.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'import.source_deleted', storeId: 1, resourceId: run.id }),
    );
  });

  it('con el análisis hecho: se van sus filas, tablas y tarjetas; las del otro quedan y se puede seguir', async () => {
    const w = build();
    const run = seedRun(w, { status: 'ready' });
    const gone = seedSource(w, run, SHA.big, { row_count_estimate: 3 });
    const stays = seedSource(w, run, SHA.small, { row_count_estimate: 2 });
    seedTable(w, gone, 3);
    const table = seedTable(w, stays, 2);
    await remove(w, run, gone.id, 3);
    expect(w.db.tables.import_tables.map((t) => t.id)).toEqual([table.id]);
    expect(w.db.tables.import_staging_rows.map((r) => r.table_id)).toEqual([table.id, table.id]);
    expect(w.db.tables.import_decisions.map((d) => d.table_id)).toEqual([table.id]);
    expect(runOf(w, run)).toMatchObject({ status: 'ready', revision: 4, context: { pending_analysis_sources: [] } });
  });

  it('la pregunta que bloqueaba era del archivo quitado: queda listo; si es del otro, sigue preguntando', async () => {
    for (const [asked, status] of [['gone', 'ready'], ['stays', 'needs_input']] as const) {
      const w = build();
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions' });
      const gone = seedSource(w, run, SHA.big);
      const stays = seedSource(w, run, SHA.small);
      const tables = { gone: seedTable(w, gone, 1), stays: seedTable(w, stays, 1) };
      w.db.insert('import_decisions', { run_id: run.id, ...STORE_A, table_id: tables[asked].id, kind: 'target', impact: 'high' });
      await remove(w, run, gone.id);
      expect(runOf(w, run)).toMatchObject({ status, needs_input_reason: status === 'ready' ? null : 'decisions' });
    }
  });

  it('row_limit con tarjeta: se cierra y lo ya leído del otro sigue; el que nunca se leyó espera «Analizar»', async () => {
    const w = build();
    const run = seedRun(w, {
      status: 'needs_input',
      needs_input_reason: 'decisions',
      error_detail: { row_limit: BIG_LIMIT, sources: [{ source_id: 999, code: 'file_unreadable', message: 'x' }] },
    });
    const read = seedSource(w, run, SHA.small, { row_count_estimate: 2 });
    const big = seedSource(w, run, SHA.big, { row_count_estimate: 60_000 });
    const unread = seedSource(w, run, SHA.third, { row_count_estimate: 5 });
    seedTable(w, read, 2);
    // Classified before the cap to load: columns without their rows.
    seedTable(w, unread, 0, { status: 'pending' });
    const card = seedLimitCard(w, run);
    await remove(w, run, big.id);
    expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('obsolete');
    expect(runOf(w, run)).toMatchObject({ status: 'ready', needs_input_reason: null });
    expect(runOf(w, run).error_detail).toEqual({ sources: [{ source_id: 999, code: 'file_unreadable', message: 'x' }] });
    expect(runOf(w, run).context.pending_analysis_sources).toEqual([unread.id]);
  });

  it('si los que quedan siguen pasando el máximo, el aviso sigue con las filas que quedan', async () => {
    const w = build();
    const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: importRowLimit(90_000) } });
    const one = seedSource(w, run, SHA.big, { row_count_estimate: 30_000 });
    const two = seedSource(w, run, SHA.small, { row_count_estimate: 31_000 });
    const three = seedSource(w, run, SHA.third, { row_count_estimate: 29_000 });
    const card = seedLimitCard(w, run);
    await remove(w, run, one.id);
    expect(runOf(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(w.db.rows('import_decisions', { id: card.id })[0]).toMatchObject({ status: 'open', suggested: { details: { rows: 60_000 } } });
    const view = await screen(w, run);
    expect(view.sources.find((s) => s.source_id === two.id)?.row_limit?.rows).toBe(60_000);
    expect(view.sources.find((s) => s.source_id === three.id)?.row_limit).toBeUndefined();
  });

  describe('el máximo de filas por cargar (10.000)', () => {
    /** The analysis stopped at the loading cap: classified, no rows written. */
    const overLoad = (estimates: (number | null)[], loadable: number) => {
      const w = build();
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: importLoadRowLimit(loadable) } });
      const sources = estimates.map((row_count_estimate, i) => {
        const source = seedSource(w, run, Object.values(SHA)[i], { row_count_estimate });
        seedTable(w, source, 0, { status: 'pending' });
        return source;
      });
      return { w, run, sources, card: seedLimitCard(w, run) };
    };

    it('sigue pasándolo sin ese archivo: el aviso queda, con las filas que quedan', async () => {
      const { w, run, sources, card } = overLoad([5_000, 15_000], 20_000);
      await remove(w, run, sources[0].id);
      expect(runOf(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: { rows: 15_000, max: 10_000 } } });
      expect(w.db.rows('import_decisions', { id: card.id })[0]).toMatchObject({ status: 'open', suggested: { details: { rows: 15_000 } } });
      expect((await screen(w, run)).sources.map((s) => s.row_limit?.rows)).toEqual([15_000]);
      expect(runOf(w, run).context.pending_analysis_sources).toEqual([sources[1].id]);
    });

    it.each([
      ['lo que queda cabe', [15_000, 5_000], 20_000],
      ['no todo lo del otro se cargaba: puede caber', [12_000, 15_000], 20_000],
      ['no se sabe cuántas filas tenía', [null, 15_000], 20_000],
    ])('%s: el aviso se va y «Analizar» vuelve a contar', async (_case, estimates, loadable) => {
      const { w, run, sources, card } = overLoad(estimates, loadable);
      await remove(w, run, sources[0].id);
      expect(runOf(w, run)).toMatchObject({ status: 'ready', needs_input_reason: null, error_detail: {} });
      expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('obsolete');
      const view = await screen(w, run);
      expect(view.sources[0].row_limit).toBeUndefined();
      expect(view.can_confirm).toBe(false);
    });

    it('quitar una versión ya reemplazada no resta filas: no estaba en la cuenta', async () => {
      const { w, run, sources } = overLoad([12_000, 12_000], 12_000);
      w.db.rows('import_sources', { id: sources[1].id })[0].origin_ref = `replaces_source:${sources[0].id}`;
      await remove(w, run, sources[0].id);
      expect(runOf(w, run).error_detail).toMatchObject({ row_limit: { rows: 12_000 } });
    });

    it('del aviso de lectura no se deduce el de carga: se va, y sin analizar no se puede confirmar', async () => {
      const w = build();
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: importRowLimit(75_000) } });
      const big = seedSource(w, run, SHA.big, { row_count_estimate: 60_000 });
      const stays = seedSource(w, run, SHA.small, { row_count_estimate: 15_000 });
      await remove(w, run, big.id);
      expect(runOf(w, run)).toMatchObject({ status: 'ready', error_detail: {}, context: { pending_analysis_sources: [stays.id] } });
      expect((await screen(w, run)).can_confirm).toBe(false);
    });
  });

  it('las filas de un archivo que no se pudo leer no cuentan para el máximo', async () => {
    const w = build();
    const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions' });
    const big = seedSource(w, run, SHA.big, { row_count_estimate: 60_000 });
    const good = seedSource(w, run, SHA.small, { row_count_estimate: 10_000 });
    const bad = seedSource(w, run, SHA.third, { row_count_estimate: 45_000 });
    const failure = { source_id: bad.id, code: 'format_unsupported', message: 'x' };
    runOf(w, run).error_detail = { row_limit: importRowLimit(70_000), sources: [failure] };
    await remove(w, run, big.id);
    expect(runOf(w, run)).toMatchObject({ status: 'ready', needs_input_reason: null });
    expect(runOf(w, run).error_detail).toEqual({ sources: [failure] });
    expect(runOf(w, run).context.pending_analysis_sources).toEqual([good.id]);
  });

  it('el archivo que no se pudo leer se lleva su error', async () => {
    const w = build();
    const run = seedRun(w, { status: 'ready', error_detail: null });
    const bad = seedSource(w, run, SHA.big);
    const good = seedSource(w, run, SHA.small);
    seedTable(w, good, 1);
    runOf(w, run).error_detail = { sources: [{ source_id: bad.id, code: 'file_unreadable', message: 'x' }] };
    await remove(w, run, bad.id);
    expect(runOf(w, run).error_detail).toEqual({});
    expect(runOf(w, run).context.pending_analysis_sources).toEqual([]);
  });

  it('quitar la versión corregida: vuelve a contar la original, que espera «Analizar»', async () => {
    const w = build();
    const run = seedRun(w, { status: 'ready', context: { module: 'products' } });
    const original = seedSource(w, run, SHA.big);
    const corrected = seedSource(w, run, SHA.small, { origin_ref: `replaces_source:${original.id}` });
    const fresh = seedTable(w, corrected, 2);
    seedTable(w, original, 0, { status: 'skipped', decided_by: { replaced_by: String(fresh.id) } });
    await remove(w, run, corrected.id);
    expect(w.db.tables.import_tables).toEqual([]);
    expect(runOf(w, run).context).toEqual({ module: 'products', pending_analysis_sources: [original.id] });
  });

  it('quitar una versión intermedia no revive la original: la última corrige a la primera', async () => {
    const w = build();
    const run = seedRun(w, { status: 'ready' });
    const first = seedSource(w, run, SHA.big);
    const second = seedSource(w, run, SHA.small, { origin_ref: `replaces_source:${first.id}` });
    const third = seedSource(w, run, SHA.third, { origin_ref: `replaces_source:${second.id}` });
    const live = seedTable(w, third, 1);
    seedTable(w, second, 0, { status: 'skipped', decided_by: { replaced_by: String(live.id) } });
    seedTable(w, first, 0, { status: 'skipped', decided_by: { replaced_by: String(live.id) } });
    await remove(w, run, second.id);
    expect(w.db.rows('import_sources', { id: third.id })[0].origin_ref).toBe(`replaces_source:${first.id}`);
    expect(runOf(w, run).context.pending_analysis_sources).toEqual([]);
    await remove(w, run, first.id);
    expect(w.db.rows('import_sources', { id: third.id })[0].origin_ref).toBeNull();
    expect(w.db.tables.import_staging_rows).toHaveLength(1);
  });

  it('esperando a la IA: sale de la espera solo si ya nadie tiene páginas pendientes', async () => {
    for (const [others, reason] of [[[], null], [[2], 'ai_consent']] as const) {
      const w = build();
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'ai_consent' });
      const scan = seedSource(w, run, SHA.big, { lane: 'ai', format_class: 'pdf', pages_pending: [1] });
      const stays = seedSource(w, run, SHA.small, others.length ? { lane: 'ai', format_class: 'pdf', pages_pending: [...others] } : {});
      seedTable(w, stays, 1);
      await remove(w, run, scan.id);
      expect(runOf(w, run)).toMatchObject({ status: reason ? 'needs_input' : 'ready', needs_input_reason: reason });
    }
  });

  /**
   * u5-59 · Como dueño que siguió sin la IA y después quita un archivo, quiero
   * que lo leído se compruebe con lo que quedó antes de poder cargarlo, para no
   * importar una factura con el total de una página que ya no está.
   */
  describe('«Seguir sin IA» quedó a medias: sus páginas ya no esperan, pero nadie comprobó lo leído (u5-59)', () => {
    const halfWay = (reason = 'ai_quota') => {
      const w = build();
      const run = seedRun(w, { status: 'needs_input', needs_input_reason: reason });
      const other = seedSource(w, run, SHA.big);
      seedTable(w, other, 1);
      const scan = seedSource(w, run, SHA.small, { lane: 'ai', format_class: 'pdf', pages_pending: [] });
      seedTable(w, scan, 2, { table_key: 'ai-p1' });
      return { w, run, other, scan };
    };

    it.each(['ai_quota', 'ai_consent', 'ai_unavailable'])('esperando por %s: quitar otro archivo la saca de la espera solo después de comprobar', async (reason) => {
      const { w, run, other, scan } = halfWay(reason);
      const during: unknown[] = [];
      w.staged.recheckRead.mockImplementation(async () => void during.push([runOf(w, run).needs_input_reason, sourceIds(w, run)]));
      const { revision } = await remove(w, run, other.id);
      expect(during).toEqual([[reason, [scan.id]]]);
      expect(w.staged.askUndecided).toHaveBeenCalledTimes(1);
      expect(runOf(w, run)).toMatchObject({ status: 'ready', needs_input_reason: null, revision });
      expect(runOf(w, run).context[STAGING_EDIT_LEASE_KEY]).toBeUndefined();
    });

    it('si la comprobación falla, el archivo sigue quitado y la importación sigue esperando; no se puede cargar', async () => {
      const { w, run, other, scan } = halfWay();
      w.staged.recheckRead.mockRejectedValue(new Error('db down'));
      const { revision } = await remove(w, run, other.id);
      expect(sourceIds(w, run)).toEqual([scan.id]);
      expect(runOf(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota', revision });
      expect(runOf(w, run).context[STAGING_EDIT_LEASE_KEY]).toBeUndefined();
      expect((await screen(w, run)).can_confirm).toBe(false);
    });

    it('lo que la comprobación deja por responder la lleva a «decisiones»', async () => {
      const { w, run, other } = halfWay();
      w.staged.askUndecided.mockImplementation(async () => {
        w.db.insert('import_decisions', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id: null, kind: 'target', impact: 'high', status: 'open' });
      });
      await remove(w, run, other.id);
      expect(runOf(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    });

    it('en revisión no se vuelve a comprobar nada', async () => {
      const { w, run, other } = halfWay('decisions');
      const { revision } = await remove(w, run, other.id);
      expect(w.staged.recheckRead).not.toHaveBeenCalled();
      expect(runOf(w, run)).toMatchObject({ status: 'ready', revision: 4 });
      expect(revision).toBe(4);
    });
  });

  describe('lo que se rechaza no cambia nada', () => {
    const untouched = (w: World, run: any, sources: number) => {
      expect(sourceIds(w, run)).toHaveLength(sources);
      expect(runOf(w, run).revision).toBe(3);
      expect(w.bucket.liveKeys()).toHaveLength(sources);
      expect(w.audit.log).not.toHaveBeenCalled();
    };

    it('el único archivo → 409 y dice qué hacer', async () => {
      const w = build();
      const run = seedRun(w);
      const only = seedSource(w, run, SHA.big);
      const error = await refused(remove(w, run, only.id), 409, 'IMPORT_RUN_STATE_CONFLICT');
      expect(JSON.stringify(error.getResponse())).toContain('descarta la importación');
      untouched(w, run, 1);
    });

    it('el único que se pudo leer → 409 y dice qué hacer; con una tabla escrita a mano en el otro, sí se quita', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const good = seedSource(w, run, SHA.big);
      const bad = seedSource(w, run, SHA.small);
      seedTable(w, good, 2);
      runOf(w, run).error_detail = { sources: [{ source_id: bad.id, code: 'file_unreadable', message: 'x' }] };
      const error = await refused(remove(w, run, good.id), 409, 'IMPORT_RUN_STATE_CONFLICT');
      expect(JSON.stringify(error.getResponse())).toContain('único archivo que pudimos leer');
      expect(w.db.tables.import_staging_rows).toHaveLength(2);
      untouched(w, run, 2);

      const manual = seedTable(w, bad, 1, { is_manual: true, table_key: 'm1' });
      await remove(w, run, good.id);
      expect(sourceIds(w, run)).toEqual([bad.id]);
      expect(w.db.tables.import_tables.map((t) => t.id)).toEqual([manual.id]);
    });

    it.each([
      ['analyzing', null],
      ['queued', null],
      ['applying', null],
      ['needs_input', 'approval'],
      ['needs_input', 'subscription_state'],
      ['completed', null],
      ['partial', null],
      ['partially_reverted', null],
      ['reverting', null],
      ['reverted', null],
      ['failed', null],
      ['cancelled', null],
      ['expired', null],
    ])('%s (%s) → 409', async (status, needs_input_reason) => {
      const w = build();
      const run = seedRun(w, { status, needs_input_reason });
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      await refused(remove(w, run, one.id), 409, 'IMPORT_RUN_STATE_CONFLICT');
      untouched(w, run, 2);
    });

    it('revisión vieja → 409 con la actual', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      const error = await refused(remove(w, run, one.id, 2), 409, 'IMPORT_RUN_REVISION_CONFLICT');
      expect((error.getResponse() as any).details).toMatchObject({ revision: 3 });
      untouched(w, run, 2);
    });

    it('cambió de estado entre la lectura y el bloqueo → 409: manda lo que dice la fila bloqueada', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      const loaded = await asUser(AUTHOR, () => w.access.authored(run.public_id));
      runOf(w, run).status = 'queued';
      await refused(asUser(AUTHOR, () => w.service.remove(loaded, one.id)), 409, 'IMPORT_RUN_STATE_CONFLICT');
      untouched(w, run, 2);
    });

    it('mientras otra edición se está guardando → 409', async () => {
      const w = build();
      const lease = { token: 't', revision: 3, until: new Date(Date.now() + 60_000).toISOString() };
      const run = seedRun(w, { status: 'ready', context: { [STAGING_EDIT_LEASE_KEY]: lease } });
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      await refused(remove(w, run, one.id), 409, 'IMPORT_RUN_STATE_CONFLICT');
      untouched(w, run, 2);
    });

    it('un archivo de otra importación o de otra tienda → 404; la importación de otra tienda → 404; de otra persona → 403', async () => {
      const w = build();
      const run = seedRun(w);
      const mine = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      const other = seedRun(w);
      const ofOther = seedSource(w, other, SHA.third);
      const foreign = seedRun(w, { ...STORE_B, user_id: 300 });
      const ofForeign = seedSource(w, foreign, SHA.third);
      seedSource(w, foreign, SHA.small);
      await refused(remove(w, run, ofOther.id), 404, 'IMPORT_SOURCE_NOT_FOUND');
      await refused(remove(w, run, ofForeign.id), 404, 'IMPORT_SOURCE_NOT_FOUND');
      await refused(remove(w, foreign, ofForeign.id), 404, 'IMPORT_RUN_NOT_FOUND');
      const colleague = { ...STORE_A, user_id: 200, permissions: ['store:imports:use', 'store:imports:read'] };
      await refused(remove(w, run, mine.id, undefined, colleague), 403, 'IMPORT_RUN_AUTHOR_ONLY');
      expect(w.db.tables.import_sources).toHaveLength(5);
      expect(w.bucket.liveKeys()).toHaveLength(5);
    });

    it('si algo falla a mitad, la transacción deja todo como estaba y S3 no se toca', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      seedTable(w, one, 3);
      w.prisma.import_runs.updateMany = async () => {
        throw new Error('connection lost');
      };
      await expect(remove(w, run, one.id)).rejects.toThrow('connection lost');
      expect(w.db.tables.import_staging_rows).toHaveLength(3);
      expect(w.db.tables.import_tables).toHaveLength(1);
      untouched(w, run, 2);
    });
  });

  describe('la copia de trabajo en S3', () => {
    it('no se borra mientras otro archivo use la misma clave; con el último sí', async () => {
      const w = build();
      const run = seedRun(w);
      const one = seedSource(w, run, SHA.big);
      const same = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      await remove(w, run, one.id);
      expect(w.bucket.liveKeys()).toContain(same.s3_key);
      expect(w.audit.log).not.toHaveBeenCalled();
      await remove(w, run, same.id);
      expect(w.bucket.versionsOf(same.s3_key)).toEqual([]);
    });

    it('se van las páginas y las filas leídas de ese archivo, con todas sus versiones; las de los demás quedan (u5-34)', async () => {
      const w = build();
      const run = seedRun(w);
      const other = seedRun(w, STORE_B);
      const one = seedSource(w, run, SHA.big);
      // The same file uploaded twice shares the working copy, never the pages.
      const same = seedSource(w, run, SHA.big);
      const pages = (r: any, id: number | string) => `imports/${r.organization_id}/${r.store_id}/${r.public_id}/pages/${id}-`;
      const own = ['1.jpg', '1.txt', '2.not-drawn', 'b1-a1.rows.ndjson'].map((name) => `${pages(run, one.id)}${name}`);
      const others = [`${pages(run, same.id)}1.jpg`, `${pages(run, `${one.id}3`)}b1-a1.rows.ndjson`, `${pages(other, one.id)}1.jpg`];
      for (const key of [...own, ...own, ...others]) w.bucket.seed(key, Buffer.from('x'));
      await remove(w, run, one.id);
      expect(own.flatMap((key) => w.bucket.versionsOf(key))).toEqual([]);
      expect(w.bucket.liveKeys()).toEqual(expect.arrayContaining([...others, same.s3_key]));
    });

    it('si S3 falla, el archivo sigue quitado y se responde bien', async () => {
      const w = build();
      const run = seedRun(w);
      const one = seedSource(w, run, SHA.big);
      const two = seedSource(w, run, SHA.small);
      jest.spyOn(w.s3, 'deleteFile').mockRejectedValue(new Error('S3 down'));
      expect(await remove(w, run, one.id)).toEqual({ revision: 4 });
      expect(sourceIds(w, run)).toEqual([two.id]);
      expect(w.audit.log).not.toHaveBeenCalled();
    });

    it('subir otra vez el mismo contenido mientras se quita: se van las versiones que había, no la nueva', async () => {
      const w = build();
      const run = seedRun(w);
      const one = seedSource(w, run, SHA.big);
      seedSource(w, run, SHA.small);
      w.bucket.seed(one.s3_key, Buffer.from('versión vieja'));
      const old = w.bucket.versionsOf(one.s3_key).map((v) => v.versionId);
      const { count } = w.prisma.import_sources;
      w.prisma.import_sources.count = async (args: any) => {
        // The browser sends the same bytes again; its row does not exist yet.
        w.bucket.seed(one.s3_key, Buffer.from('subida nueva'));
        return count(args);
      };
      await remove(w, run, one.id);
      const left = w.bucket.versionsOf(one.s3_key);
      expect(old).toHaveLength(2);
      expect(left.map((v) => String(v.body))).toEqual(['subida nueva']);
      expect(w.bucket.liveKeys()).toContain(one.s3_key);
    });

    it('nunca toca la copia heredada de imports-archive/ ni una clave fuera de la tienda', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const archive_key = `imports-archive/10/1/${randomUUID()}/7`;
      const outside = `imports/10/2/${run.public_id}/${SHA.third}`;
      w.bucket.seed(archive_key, Buffer.from('kept'));
      const kept = seedSource(w, run, SHA.big, { archive_key });
      const odd = seedSource(w, run, SHA.third, { s3_key: outside });
      seedSource(w, run, SHA.small);
      w.bucket.seed(outside, Buffer.from('of store 2'));
      await remove(w, run, kept.id);
      await remove(w, run, odd.id);
      expect(w.bucket.liveKeys()).toEqual(expect.arrayContaining([archive_key, outside]));
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });
  });

  describe('la copia de una confirmación que no prosperó (imports-archive/)', () => {
    const withCopy = () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const stays = seedSource(w, run, SHA.small);
      const gone = seedSource(w, run, SHA.big);
      const archive_key = importSourceArchiveKey(run as any, gone.id);
      gone.archive_key = archive_key;
      w.db.rows('import_sources', { id: gone.id })[0].archive_key = archive_key;
      w.bucket.seed(archive_key, Buffer.from('primer intento'));
      w.bucket.seed(archive_key, Buffer.from('segundo intento'));
      // S3 lists by prefix: the copy of another file whose id starts the same.
      w.bucket.seed(`${archive_key}9`, Buffer.from('de otro archivo'));
      return { w, run, stays, gone, archive_key };
    };

    it('se borra con todas sus versiones, y solo esa', async () => {
      const { w, run, gone, archive_key } = withCopy();
      await remove(w, run, gone.id);
      expect(w.bucket.versionsOf(archive_key)).toEqual([]);
      expect(w.bucket.liveKeys()).toContain(`${archive_key}9`);
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });

    it('la que usa otra parte de «Dividir» se queda', async () => {
      const { w, run, gone, archive_key } = withCopy();
      seedSource(w, seedRun(w), SHA.big, { archive_key });
      await remove(w, run, gone.id);
      expect(w.bucket.versionsOf(archive_key)).toHaveLength(2);
    });

    it('S3 caído: el archivo sigue quitado y sale una alerta con la clave', async () => {
      const { w, run, stays, gone, archive_key } = withCopy();
      jest.spyOn(w.s3, 'listObjectVersions').mockRejectedValue(new Error('S3 down'));
      expect(await remove(w, run, gone.id)).toEqual({ revision: 4 });
      expect(sourceIds(w, run)).toEqual([stays.id]);
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);
      expect(w.alerts.capture).toHaveBeenCalledWith(
        expect.objectContaining({
          errorType: 'IMPORT_SOURCE_ARCHIVE_ORPHAN',
          storeId: 1,
          details: { run_id: run.id, source_id: gone.id, archive_key },
        }),
      );
    });
  });

  describe('las filas leídas que guardó una confirmación que no prosperó (u6-23)', () => {
    /** A photo whose original and rows were kept before the copy of the other file failed. */
    const withRows = () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const stays = seedSource(w, run, SHA.small);
      const gone = seedSource(w, run, SHA.big, { format_class: 'image' });
      const keys = { archive_key: importSourceArchiveKey(run as any, gone.id), archive_rows_key: importRowsArchiveKey(run as any, gone.id) };
      Object.assign(w.db.rows('import_sources', { id: gone.id })[0], keys);
      for (const key of Object.values(keys)) {
        w.bucket.seed(key, Buffer.from('primer intento'));
        w.bucket.seed(key, Buffer.from('segundo intento'));
      }
      return { w, run, stays, gone, ...keys };
    };

    it('se van con el original, con todas sus versiones; las de otro archivo quedan', async () => {
      const { w, run, stays, gone, archive_key, archive_rows_key } = withRows();
      const other = importRowsArchiveKey(run as any, stays.id);
      w.bucket.seed(other, Buffer.from('las del otro archivo'));
      await remove(w, run, gone.id);
      expect([w.bucket.versionsOf(archive_key), w.bucket.versionsOf(archive_rows_key)]).toEqual([[], []]);
      expect(w.bucket.versionsOf(other)).toHaveLength(1);
      expect(w.alerts.capture).not.toHaveBeenCalled();
    });

    it('otra parte de «Dividir» comparte el original, no estas filas: se van igual', async () => {
      const { w, run, gone, archive_key, archive_rows_key } = withRows();
      seedSource(w, seedRun(w), SHA.big, { archive_key });
      await remove(w, run, gone.id);
      expect(w.bucket.versionsOf(archive_key)).toHaveLength(2);
      expect(w.bucket.versionsOf(archive_rows_key)).toEqual([]);
    });

    it('las que un reintento tiene de su importación de origen no se tocan', async () => {
      const w = build();
      const parent = seedRun(w);
      const run = seedRun(w, { status: 'ready', parent_run_id: parent.id });
      seedSource(w, run, SHA.small);
      const archive_rows_key = importRowsArchiveKey(parent as any, 77);
      w.bucket.seed(archive_rows_key, Buffer.from('las de la importación de origen'));
      const gone = seedSource(w, run, SHA.big, { archive_rows_key });
      await remove(w, run, gone.id);
      expect(w.bucket.versionsOf(archive_rows_key)).toHaveLength(1);
    });

    it('S3 caído: el archivo sigue quitado y hay una alerta con cada clave que quedó', async () => {
      const { w, run, stays, gone, archive_key, archive_rows_key } = withRows();
      jest.spyOn(w.s3, 'listObjectVersions').mockRejectedValue(new Error('S3 down'));
      await remove(w, run, gone.id);
      expect(sourceIds(w, run)).toEqual([stays.id]);
      expect(w.alerts.capture.mock.calls.map(([alert]: any[]) => alert.details.archive_key)).toEqual([archive_rows_key, archive_key]);
    });
  });

  describe('una subida que no terminó (pending_upload)', () => {
    it('no es un archivo legible: quitar el único guardado → 409; quitar la incompleta sí se puede', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const good = seedSource(w, run, SHA.big);
      const half = seedSource(w, run, SHA.small, { storage_status: 'pending_upload' });
      seedTable(w, good, 2);
      const error = await refused(remove(w, run, good.id), 409, 'IMPORT_RUN_STATE_CONFLICT');
      expect(JSON.stringify(error.getResponse())).toContain('único archivo que pudimos leer');
      await remove(w, run, half.id);
      expect(sourceIds(w, run)).toEqual([good.id]);
    });

    it('no obliga a otro análisis: lo que queda se puede seguir', async () => {
      const w = build();
      const run = seedRun(w, { status: 'ready' });
      const gone = seedSource(w, run, SHA.big);
      const stays = seedSource(w, run, SHA.small);
      seedSource(w, run, SHA.third, { storage_status: 'pending_upload' });
      seedTable(w, gone, 1);
      seedTable(w, stays, 1);
      await remove(w, run, gone.id);
      expect(runOf(w, run).context.pending_analysis_sources).toEqual([]);
    });
  });

  it('quitar el original después de subir su corrección se lleva sus filas del aviso del máximo', async () => {
    const w = build();
    const run = seedRun(w, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: importLoadRowLimit(12_000) } });
    const original = seedSource(w, run, SHA.big, { row_count_estimate: 12_000 });
    seedTable(w, original, 0, { status: 'pending' });
    const card = seedLimitCard(w, run);
    // Uploaded after the notice: nobody counted it.
    const corrected = seedSource(w, run, SHA.small, { origin_ref: `replaces_source:${original.id}` });
    runOf(w, run).context = { pending_analysis_sources: [corrected.id] };
    await remove(w, run, original.id);
    expect(runOf(w, run)).toMatchObject({ status: 'ready', error_detail: {}, context: { pending_analysis_sources: [corrected.id] } });
    expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('obsolete');
  });

  it('la pantalla marca «falta analizar» solo en el archivo guardado que espera', async () => {
    const w = build();
    const run = seedRun(w, { status: 'ready' });
    const read = seedSource(w, run, SHA.big);
    const waits = seedSource(w, run, SHA.small);
    const half = seedSource(w, run, SHA.third, { storage_status: 'pending_upload' });
    seedTable(w, read, 1);
    runOf(w, run).context = { pending_analysis_sources: [waits.id, half.id] };
    const status = Object.fromEntries((await screen(w, run)).sources.map((s) => [s.source_id, s.status]));
    expect(status).toEqual({ [read.id]: 'stored', [waits.id]: 'pending_analysis', [half.id]: 'pending_upload' });
  });
});

describe('u5-27 · quitar un archivo después de un corte imposible', () => {
  // «Dividir» opens with O5 (50.000 rows per import).
  useImportScope();

  const GROUP = randomUUID();
  const IMPOSSIBLE = { rows: 90_000, max: 50_000, split_max: 100_000, can_split: false, reason: 'La tabla Proveedores sola tiene 60.000 filas y no se puede partir' };
  /** «Dividir» was asked, everything was read and the cut could not be made. */
  const notCut = (rows: number[], data: Record<string, unknown> = {}) => {
    const w = build();
    const run = seedRun(w, {
      status: 'needs_input', needs_input_reason: 'decisions', split_group_id: GROUP, split_part: 1, error_detail: { row_limit: IMPOSSIBLE }, ...data,
    });
    const sources = rows.map((row_count_estimate, i) => {
      const source = seedSource(w, run, Object.values(SHA)[i], { row_count_estimate, split_group_id: GROUP });
      if (run.status !== 'uploaded') seedTable(w, source, 2);
      return source;
    });
    return { w, run, sources, card: seedLimitCard(w, run) };
  };
  const cardOf = (w: World, card: any) => w.db.rows('import_decisions', { id: card.id })[0];
  /** Rows that load once the file is gone: too many to write them one by one. */
  const loading = (w: World, rows: number) => jest.spyOn(w.service as any, 'stagedLeft').mockResolvedValue(rows);

  it('se leyeron 60.000 filas y solo 40.000 se cargan: caben, así que ya no es «parte 1 de 2» (u5-35)', async () => {
    const { w, run, sources, card } = notCut([30_000, 60_000]);
    loading(w, 40_000);
    await remove(w, run, sources[0].id);
    expect(runOf(w, run)).toMatchObject({ status: 'ready', split_group_id: null, split_part: null, error_detail: {} });
    expect(cardOf(w, card).status).toBe('obsolete');
    expect(await screen(w, run)).toMatchObject({ status: 'ready' });
  });

  it('con un archivo o unas páginas de la IA por leer no se sabe si cabe: sigue el aviso y la marca (u5-35)', async () => {
    for (const left of [{ context: { pending_analysis_sources: [0] } }, { pages: [3] }] as { context?: any; pages?: number[] }[]) {
      const { w, run, sources } = notCut([30_000, 60_000]);
      if (left.context) w.db.rows('import_runs', { id: run.id })[0].context = { pending_analysis_sources: [sources[1].id] };
      if (left.pages) Object.assign(w.db.rows('import_sources', { id: sources[1].id })[0], { lane: 'ai', pages_pending: left.pages });
      loading(w, 40_000);
      await remove(w, run, sources[0].id);
      expect(runOf(w, run)).toMatchObject({ split_group_id: GROUP, error_detail: { row_limit: { rows: 60_000, can_split: null } } });
    }
  });

  it('lo que queda cabe: ya no es «parte 1 de 2», ni la importación ni sus archivos', async () => {
    const { w, run, sources, card } = notCut([60_000, 30_000]);
    await remove(w, run, sources[0].id);
    expect(runOf(w, run)).toMatchObject({ status: 'ready', split_group_id: null, split_part: null, error_detail: {} });
    expect(w.db.rows('import_sources', { run_id: run.id }).map((s) => s.split_group_id)).toEqual([null]);
    expect(cardOf(w, card).status).toBe('obsolete');
    expect((await screen(w, run)).split).toBeUndefined();
  });

  it('todavía no cabe pero ya se puede dividir: la tarjeta ofrece «Dividir»', async () => {
    const { w, run, sources, card } = notCut([60_000, 30_000, 5_000], { error_detail: { row_limit: IMPOSSIBLE } });
    loading(w, 65_000);
    await remove(w, run, sources[1].id);
    expect(cardOf(w, card)).toMatchObject({ status: 'open', suggested: { details: { rows: 65_000, can_split: null } } });
    expect(cardOf(w, card).options.map((o: any) => o.value)).toEqual(['split', 'remove_file']);
    expect(runOf(w, run)).toMatchObject({ status: 'needs_input', split_group_id: GROUP, split_part: 1, error_detail: { row_limit: { can_split: null } } });
  });

  it('sigue sin poder dividirse: la tarjeta solo ofrece quitar', async () => {
    const { w, run, sources, card } = notCut([110_000, 30_000]);
    loading(w, 110_000);
    await remove(w, run, sources[1].id);
    expect(cardOf(w, card).options.map((o: any) => o.value)).toEqual(['remove_file']);
  });

  it('quitar una versión ya reemplazada no cambia nada del corte: sigue el mismo motivo', async () => {
    const { w, run, sources, card } = notCut([60_000, 60_000]);
    w.db.rows('import_sources', { id: sources[1].id })[0].origin_ref = `replaces_source:${sources[0].id}`;
    loading(w, 60_000);
    await remove(w, run, sources[0].id);
    expect(cardOf(w, card)).toMatchObject({ suggested: { details: { can_split: false, reason: IMPOSSIBLE.reason } } });
    expect(runOf(w, run)).toMatchObject({ split_part: 1, error_detail: { row_limit: IMPOSSIBLE } });
  });

  /**
   * u5-59 · Como dueño con el aviso «Quedaron páginas sin leer», quiero que al
   * quitar un archivo el aviso se vaya del todo si lo que queda cabe, y siga
   * igual si todavía hay páginas por leer.
   */
  describe('con el aviso «Quedaron páginas sin leer» (u5-59)', () => {
    const NOTICE = { rows: 60_000, max: 50_000, split_max: 100_000, can_split: null, reason: UNSOLVED_PAGES_MESSAGE };
    const noticed = (rows: number, scan: Record<string, unknown>) => {
      const t = notCut([30_000, 0], { error_detail: { row_limit: NOTICE, split_waits: 'unsolved_pages' } });
      Object.assign(t.w.db.rows('import_sources', { id: t.sources[1].id })[0], { lane: 'ai', format_class: 'pdf', row_count_estimate: null, pages_pending: [], ...scan });
      loading(t.w, rows);
      return t;
    };
    const FAILED = { pages_failed_ai: [{ page: 2, code: 'timeout' }] };

    it('sin páginas por leer y cabe: se va todo, también por qué esperaba', async () => {
      const { w, run, sources, card } = noticed(40_000, {});
      await remove(w, run, sources[0].id);
      expect(runOf(w, run)).toMatchObject({ status: 'ready', split_group_id: null, split_part: null });
      expect(runOf(w, run).error_detail).toEqual({});
      expect(cardOf(w, card).status).toBe('obsolete');
    });

    it.each([
      ['una página que la IA no pudo leer', FAILED],
      ['una página que espera a la IA', { pages_pending: [2] }],
    ])('cabe pero queda %s: el aviso, por qué espera y «parte 1» siguen, con las filas de ahora', async (_what, scan) => {
      const { w, run, sources, card } = noticed(40_000, scan);
      await remove(w, run, sources[0].id);
      const row_limit = { ...NOTICE, rows: 40_000 };
      expect(runOf(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', split_group_id: GROUP, split_part: 1 });
      expect(runOf(w, run).error_detail).toEqual({ row_limit, split_waits: 'unsolved_pages' });
      expect(cardOf(w, card)).toMatchObject({ status: 'open', suggested: { details: row_limit } });
    });

    it('no cabe y queda una página por leer: siguen los dos', async () => {
      const { w, run, sources } = noticed(55_000, FAILED);
      await remove(w, run, sources[0].id);
      expect(runOf(w, run).error_detail).toEqual({ row_limit: { ...NOTICE, rows: 55_000 }, split_waits: 'unsolved_pages' });
    });

    it('sigue solo por el máximo: ya no dice que faltan páginas ni guarda por qué esperaba', async () => {
      const { w, run, sources, card } = noticed(55_000, {});
      await remove(w, run, sources[0].id);
      const { reason: _reason, ...limit } = NOTICE;
      expect(runOf(w, run).error_detail).toEqual({ row_limit: { ...limit, rows: 55_000 } });
      expect(cardOf(w, card).status).toBe('open');
      expect(JSON.stringify([cardOf(w, card).options, cardOf(w, card).details, runOf(w, run).error_detail])).not.toMatch(/sin leer|unsolved_pages/);
    });
  });

  it('sin analizar («Dividir» pedido y la cola no respondió): también se quita la marca si cabe, y si no, sigue', async () => {
    for (const [rows, group] of [[30_000, null], [70_000, GROUP]] as const) {
      const { w, run, sources } = notCut([60_000, rows], { status: 'uploaded', needs_input_reason: null, error_detail: null });
      await remove(w, run, sources[0].id);
      expect(runOf(w, run)).toMatchObject({ status: 'uploaded', split_group_id: group });
    }
  });

  it('la otra parte se creó mientras se pedía: 409, y el archivo, sus filas y lo leído de sus páginas siguen (u5-34)', async () => {
    const { w, run, sources } = notCut([60_000, 30_000]);
    seedRun(w, { split_group_id: GROUP, split_part: 2, status: 'ready' });
    const read = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/pages/${sources[0].id}-b1-a1.rows.ndjson`;
    w.bucket.seed(read, Buffer.from('leído'));
    await refused(remove(w, run, sources[0].id), 409, 'IMPORT_RUN_STATE_CONFLICT');
    expect(sourceIds(w, run)).toEqual(sources.map((s) => s.id));
    expect(runOf(w, run)).toMatchObject({ split_group_id: GROUP, split_part: 1 });
    expect(w.bucket.liveKeys()).toContain(read);
  });
});

describeTwoStores('u6-27 · quitar un archivo contra Postgres (llaves reales, dos tiendas)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  /** A run of two analyzed files, with rows and cards. */
  async function analyzedRun(h: TwoStoreHarness, store: HarnessStore) {
    const run = await h.createRun(store, { status: 'needs_input', needs_input_reason: 'decisions', completed_at: null, applied_at: null, undo_until: null, error_detail: { row_limit: { ...BIG_LIMIT } } });
    const tenant = { run_id: run.id, store_id: store.store_id, organization_id: store.organization_id };
    const [{ source_id: first }] = await h.tx.$queryRawUnsafe<{ source_id: number }[]>('SELECT source_id FROM import_tables WHERE id = $1', run.table_id);
    const second = (await h.insert('import_sources', { ...tenant, file_name: 'b.xlsx', sha256: SHA.small, size_bytes: 1 })) as number;
    const other = (await h.insert('import_tables', { ...tenant, source_id: second, table_key: 's1', status: 'ready', row_count: 2 })) as number;
    for (const table_id of [run.table_id, other]) {
      for (const n of [1, 2]) {
        await h.insert('import_staging_rows', { ...tenant, table_id, row_ref: `${table_id}:${n}`, row_number: n, action: 'create', status: 'valid' });
      }
      await h.insert('import_decisions', { ...tenant, table_id, kind: 'column', impact: 'low', status: 'resolved' });
    }
    await h.insert('import_decisions', { ...tenant, kind: 'row_limit', impact: 'high' });
    return { run, first, second, other };
  }

  const serviceOf = (h: TwoStoreHarness) => {
    const savepoints = new SavepointTransactions(h.tx);
    const prisma = { import_sources: h.tx.import_sources, $transaction: (fn: any, options: any) => savepoints.run(fn, options) };
    return new ImportSourceRemoveService(prisma as any, bucketOf().s3, { log: async () => undefined } as any);
  };
  const counts = async (h: TwoStoreHarness, runId: number) => {
    const [row] = await h.tx.$queryRawUnsafe<Record<string, number>[]>(
      `SELECT (SELECT count(*)::int FROM import_sources WHERE run_id = $1) AS sources,
              (SELECT count(*)::int FROM import_tables WHERE run_id = $1) AS tables,
              (SELECT count(*)::int FROM import_staging_rows WHERE run_id = $1) AS rows,
              (SELECT count(*)::int FROM import_decisions WHERE run_id = $1 AND status <> 'obsolete') AS cards`,
      runId,
    );
    return row;
  };

  it('borra en orden filas, tarjetas, tablas y fuente; la otra tienda queda igual', async () => {
    await withTwoStores(async (h) => {
      const a = await analyzedRun(h, h.a);
      const b = await analyzedRun(h, h.b);
      const loaded = (await h.tx.import_runs.findFirstOrThrow({ where: { id: a.run.id } })) as any;
      expect(await serviceOf(h).remove(loaded, a.first)).toEqual({ revision: loaded.revision + 1 });
      expect(await counts(h, a.run.id)).toEqual({ sources: 1, tables: 1, rows: 2, cards: 1 });
      expect(await counts(h, b.run.id)).toEqual({ sources: 2, tables: 2, rows: 4, cards: 3 });
      expect(await h.tx.import_runs.findFirstOrThrow({ where: { id: a.run.id } })).toMatchObject({
        status: 'ready',
        needs_input_reason: null,
        error_detail: {},
        context: { pending_analysis_sources: [] },
      });
      await refused(serviceOf(h).remove(loaded, b.first), 404, 'IMPORT_SOURCE_NOT_FOUND');
      // The run of B asked with the store of A: the lock and every read carry the store.
      await refused(serviceOf(h).remove({ ...loaded, id: b.run.id }, b.first), 404, 'IMPORT_RUN_NOT_FOUND');
      expect(await counts(h, b.run.id)).toEqual({ sources: 2, tables: 2, rows: 4, cards: 3 });
    });
  });

  it('u5-27 · tras un corte imposible, si cabe se borra la marca de la importación y de sus archivos; la otra tienda queda igual', async () => {
    await withTwoStores(async (h) => {
      const [a, b] = [await analyzedRun(h, h.a), await analyzedRun(h, h.b)];
      const group = randomUUID();
      for (const { run } of [a, b]) {
        await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { split_group_id: group, split_part: 1 } });
        await h.tx.import_sources.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { split_group_id: group } });
      }
      const loaded = (await h.tx.import_runs.findFirstOrThrow({ where: { id: a.run.id } })) as any;
      await serviceOf(h).remove(loaded, a.first);
      const marks = async (id: number) => {
        const run = await h.tx.import_runs.findFirstOrThrow({ where: { id } });
        const sources = await h.tx.import_sources.findMany({ where: { run_id: id } });
        return [run.split_group_id, run.split_part, ...sources.map((s) => s.split_group_id)];
      };
      expect(await marks(a.run.id)).toEqual([null, null, null]);
      expect(await marks(b.run.id)).toEqual([group, 1, group, group]);
    });
  });

  describe('con 50.000 filas por importación (O5)', () => {
    useImportScope();

    it('u5-59 · quedan 50.100 filas y 200 excluidas: por cargar caben, y el aviso se va del todo; con una página sin leer sigue; la otra tienda queda igual', async () => {
      await withTwoStores(async (h) => {
        const theirs = await analyzedRun(h, h.b);
        const snapshot = async () => JSON.stringify([
          await h.tx.import_runs.findFirstOrThrow({ where: { id: theirs.run.id } }),
          await h.tx.import_sources.findMany({ where: { run_id: theirs.run.id }, orderBy: { id: 'asc' } }),
          await counts(h, theirs.run.id),
        ], (_k, v) => (typeof v === 'bigint' ? String(v) : v));
        const before = await snapshot();
        for (const unread of [false, true]) {
          const { run, first, second, other } = await analyzedRun(h, h.a);
          const group = randomUUID();
          const mine = { store_id: h.a.store_id };
          await h.tx.import_runs.updateMany({
            where: { id: run.id, ...mine },
            data: { split_group_id: group, split_part: 1, error_detail: { row_limit: { rows: 50_102, max: 50_000, split_max: 100_000, can_split: null, reason: UNSOLVED_PAGES_MESSAGE }, split_waits: 'unsolved_pages' } },
          });
          await h.tx.import_sources.updateMany({
            where: { id: second, ...mine },
            data: { split_group_id: group, storage_status: 'stored', lane: 'ai', format_class: 'pdf', ...(unread ? { pages_failed_ai: [{ page: 2, code: 'timeout' }] } : {}) },
          });
          await h.tx.$executeRawUnsafe(
            `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, data, action, status, excluded, created_at, updated_at)
             SELECT $1, $2, $3, $4, 'x:' || n, n, '{}'::jsonb, 'create', 'valid', n > 49900, now(), now() FROM generate_series(3, 50100) AS n`,
            run.id, h.a.store_id, h.a.organization_id, other,
          );
          await serviceOf(h).remove((await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id } })) as any, first);
          const left = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id } });
          const cards = await h.tx.import_decisions.findMany({ where: { run_id: run.id, kind: 'row_limit' } });
          if (unread) {
            expect(left).toMatchObject({ status: 'needs_input', split_group_id: group, split_part: 1 });
            expect(left.error_detail).toEqual({ row_limit: { rows: 49_900, max: 50_000, split_max: 100_000, can_split: null, reason: UNSOLVED_PAGES_MESSAGE }, split_waits: 'unsolved_pages' });
            expect(cards.map((c) => c.status)).toEqual(['open']);
          } else {
            expect(left).toMatchObject({ status: 'ready', split_group_id: null, split_part: null });
            expect(left.error_detail).toEqual({});
            expect(cards.map((c) => c.status)).toEqual(['obsolete']);
          }
        }
        expect(await snapshot()).toBe(before);
      });
    });

    it('u5-35 · tras un corte imposible quedan 60.000 filas leídas y 40.000 por cargar: sin «parte 1 de 2»; con 50.001 por cargar sigue', async () => {
      await withTwoStores(async (h) => {
        for (const [store, rows, marked] of [[h.a, 40_000, false], [h.b, 50_001, true]] as const) {
          const { run, first, second, other } = await analyzedRun(h, store);
          const group = randomUUID();
          const mine = { store_id: store.store_id };
          await h.tx.import_runs.updateMany({ where: { id: run.id, ...mine }, data: { split_group_id: group, split_part: 1 } });
          await h.tx.import_sources.updateMany({ where: { id: second, ...mine }, data: { split_group_id: group, lane: 'fast', format_class: 'sheet', row_count_estimate: 60_000 } });
          // The sheet left out has no rows here.
          await h.insert('import_tables', { run_id: run.id, ...mine, organization_id: store.organization_id, source_id: second, table_key: 's2', status: 'skipped', row_count: 0 });
          await h.tx.$executeRawUnsafe(
            `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, data, action, status, created_at, updated_at)
             SELECT $1, $2, $3, $4, 'x:' || n, n, '{}'::jsonb, 'create', 'valid', now(), now() FROM generate_series(3, $5::int) AS n`,
            run.id, store.store_id, store.organization_id, other, rows,
          );
          await serviceOf(h).remove((await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id } })) as any, first);
          const left = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id } });
          expect([left.split_group_id, left.split_part, left.status]).toEqual(marked ? [group, 1, 'needs_input'] : [null, null, 'ready']);
        }
      });
    });
  });
});
