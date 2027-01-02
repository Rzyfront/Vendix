/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the reader only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { gunzipSync } from 'node:zlib';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, the CJS runtime exports the function
import { AiExtractionError } from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { AiConsentService } from '../ai/ai-consent.service';
import { ImportAnalysisRunWriter } from '../analysis/import-analysis-run.writer';
import { ImportRetentionService } from '../cleanup/import-retention.service';
import { ImportSourceArchiveReleaseService } from '../cleanup/import-source-archive-release.service';
import { ImportSourceDisposalService } from '../cleanup/import-source-disposal.service';
import { GenericDocumentExtractor, StateImportAiReadPause } from '../extract/document/generic-document.extractor';
import { failedAiPages, handwrittenPages } from '../extract/document/reread-pages';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { JOB, RequestContextService, makeEnv, widgetHandler, type HandlerOptions } from '../runs/import-run.pg-fixtures-spec';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { UNSOLVED_PAGES_DETAIL, UNSOLVED_PAGES_MESSAGE } from '../split/import-split-notice';
import { ImportSplitService } from '../split/import-split.service';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { confirmService, ownTransaction, sha, versionedS3 } from './import-archive.world-spec';
import { ImportArchiveWriterService } from './import-archive-writer.service';
import { ImportArchiveRepository } from './import-archive.repository';
import { ImportSourceArchiveService } from './import-source-archive.service';

/**
 * u6-23 · aceptación, de la foto a los 8 días (D21, D10; §18.1, §18.2; S14,
 * S19, S25).
 *
 * Como dueño de una tienda que cargó la foto de una factura de 40 líneas,
 * quiero que 8 días después sus 40 filas sigan guardadas como se leyeron, con
 * el mismo número de fila que su resultado, para revisar qué decía la factura
 * sin pagar otra lectura.
 *
 * Pasos en pantalla: subir la foto → «Leer con IA» → corregir la fila 7 en
 * Revisar → «Importar» → 8 días después, Importaciones → #N.
 *
 * Real: the reader, its staging, «Importar», the runner, the results, the
 * deletion of the working copy and the purge. Doubles: the bucket, the AI and
 * the validation of the values (the SKU of each row is the one it was read with).
 *
 * u5-34 · lo que se lee de un documento y lo que la persona escribe no se
 * pierde al dividir, releer, reintentar u omitir una página.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

// «Dividir» opens with O5.
useImportScope();

const DAY = 24 * 3_600_000;
const LINES = 40;
const AT = '2026-12-20T09:00:00.000Z';
const PERMISSIONS = ['store:imports:use', 'store:imports:read'];

const linesOf = (prefix: string, n: number): string[][] => Array.from({ length: n }, (_, i) => [`${prefix}-${i + 1}`, String(1000 + i)]);
const listOf = (rows: string[][]) => ({ document_kind: 'list', document_header: [], tables: [{ page: 1, headers: ['Código', 'Precio'], rows }], warnings: [] });
/** What the AI answers: rows, a cut answer (the photo is asked in two halves) or a failure. */
type Answer = string[][] | 'cut' | 'fails';
const HALF_READ: Answer[] = ['cut', linesOf('FAC', 3), 'fails'];

const photoOf = (height: number): Promise<Buffer> =>
  sharp({ create: { width: 100, height, channels: 3, background: '#fff' } }).jpeg().toBuffer();

/** The import from the photo to the purge, over the transaction of the harness. */
async function world(h: TwoStoreHarness, options: HandlerOptions = {}) {
  const env = await makeEnv(h, [widgetHandler('products', options)]);
  const client: any = new Proxy(h.tx as any, {
    get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => Promise<unknown>) => ownTransaction(h.tx, fn) : target[prop]),
  });
  const prisma: any = new Proxy(client, { get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]) });
  const { s3, bucket } = versionedS3();
  const quiet = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const access = new ImportRunAccessService(prisma);
  const release = new ImportSourceArchiveReleaseService(prisma, s3, undefined);
  const archive = new ImportSourceArchiveService(prisma, s3, env.redis as any, release, access, env.audit as any);
  (archive as any).logger = quiet;
  const as = <T>(store: HarnessStore, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        roles: [],
        store_id: store.store_id,
        organization_id: store.organization_id,
        user_id: store.user_id,
        permissions: PERMISSIONS,
        request_id: 'req-u623',
      },
      fn,
    );

  const extract = jest.fn();
  const repo = new ImportStagingRepository(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  // The values are not checked here: every step of the validation does nothing.
  const validation = new Proxy({ documentTables: async () => [] } as any, {
    get: (target, prop) => target[prop] ?? (prop === 'then' ? undefined : async () => undefined),
  }) as never;
  const writer = new ImportStagingWriterService(prisma, repo, access, validation, decisions);
  const reader = new GenericDocumentExtractor(
    prisma,
    s3,
    {} as never,
    { extractWithUsage: extract } as never,
    { assertVisionModelLinked: async () => undefined } as never,
    { check: async () => ({ allowed: true }) } as never,
    writer,
    new ImportAnalysisRunWriter(prisma),
    new StateImportAiReadPause(prisma),
    { capture: jest.fn() } as never,
    undefined,
    { sleep: async () => undefined } as never,
  );
  const view = new ImportRunViewService(prisma, repo, env.registry, decisions, access, {} as never);
  const staging = new ImportStagingService(prisma, repo, env.registry, access, view, validation, decisions);
  const consent = new AiConsentService(prisma, {} as never, access, decisions, { removeResume: async () => true } as never, {} as never, {} as never, writer);
  const split = new ImportSplitService(prisma, access, { analyze: jest.fn() } as never, decisions, validation, env.registry, new ImportApplyRepository());
  (split as any).logger = quiet;
  const lifecycle = confirmService(prisma, archive, { launch: jest.fn(async () => undefined) });

  const runOf = (run: Pick<HarnessRun, 'id' | 'store_id'>): Promise<any> =>
    h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } });
  const sourceOf = (run: Pick<HarnessRun, 'id' | 'store_id'>): Promise<any> =>
    h.tx.import_sources.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id }, orderBy: { id: 'asc' } });
  const tableOf = (run: Pick<HarnessRun, 'id' | 'store_id'>, table_key: string): Promise<any> =>
    h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id, table_key } });
  const setRun = (run: Pick<HarnessRun, 'id' | 'store_id'>, data: Record<string, unknown>) =>
    h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data });

  /** The photo, uploaded and accepted for the AI. */
  async function upload(store: HarnessStore, photo: Buffer, values: Record<string, any> = {}): Promise<HarnessRun> {
    const run = await h.createRun(store, { status: 'analyzing', revision: 0, completed_at: null, applied_at: null, undo_until: null, ...values });
    const mine = { run_id: run.id, store_id: store.store_id };
    await h.tx.import_tables.deleteMany({ where: mine });
    const key = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/${sha(photo)}`;
    bucket.seed(key, photo, 'image/jpeg');
    await h.tx.import_sources.updateMany({
      where: mine,
      data: {
        s3_key: key, sha256: sha(photo), size_bytes: BigInt(photo.length), mime: 'image/jpeg', file_name: 'factura.jpg',
        format_class: 'image', storage_status: 'stored', pages_total: 1, pages_pending: [1], ai_batches: [],
      },
    });
    return run;
  }

  /** «Leer con IA», or «Volver a leer» with `reread`. */
  async function read(store: HarnessStore, run: HarnessRun, answers: Answer[], reread?: { accepted_at: string }, outcome: 'read' | 'paused' = 'read'): Promise<void> {
    for (const answer of answers) {
      extract.mockImplementationOnce(async () => {
        if (answer === 'cut') throw new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' } as never);
        if (answer === 'fails') throw new TypeError('fetch failed');
        return { data: listOf(answer), usage: { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 } };
      });
    }
    const calls = extract.mock.calls.length;
    const analyzing = await runOf(run);
    const source = await sourceOf(run);
    const done = await as(store, () =>
      reader.read({
        run: analyzing as never,
        consent: reread
          ? null
          : ({
              mode: 'all', accepted_by: store.user_id, accepted_at: new Date().toISOString(), provider_note: null,
              estimate: { tokens: 4500, tokens_with_margin: 5400, plan_month_percent: 1, by_source: [{ source_id: source.id, pages: [{ n: 1, mode: 'image', tokens: 4500 }] }] },
              accepted_estimate: { tokens_with_margin: 500_000 },
            } as never),
        ...(reread ? { reread } : {}),
        signal: new AbortController().signal,
        isCancelled: async () => false,
        report: async () => true,
      }),
    );
    expect(done).toEqual({ outcome });
    expect(extract).toHaveBeenCalledTimes(calls + answers.length);
  }

  /** The same import also has a sheet over the cap of one import. */
  async function addSheet(store: HarnessStore, run: HarnessRun) {
    const mine = { run_id: run.id, store_id: store.store_id, organization_id: store.organization_id };
    const book = Buffer.from('libro');
    const s3_key = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/${sha(book)}`;
    bucket.seed(s3_key, book, 'text/csv');
    const sheet = await h.tx.import_sources.create({
      data: {
        ...mine, s3_key, sha256: sha(book), size_bytes: BigInt(book.length), mime: 'text/csv', file_name: 'productos.csv',
        format_class: 'sheet', storage_status: 'stored', row_count_estimate: 51_000,
      },
    });
    const list = await h.tx.import_tables.create({
      data: { ...mine, source_id: sheet.id, table_key: 's1', layout: 'grid', status: 'ready', target_key: 'products', movement: 'create', column_map: [], row_count: 51_000 },
    });
    await h.tx.$executeRawUnsafe(
      `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, group_key, raw, data, action, status, created_at, updated_at)
       SELECT $1::int, $2::int, $3::int, $4::bigint, 's1:' || n, n, 's1:' || n, '{"cells":[]}'::jsonb, '{}'::jsonb, 'create', 'valid', now(), now() FROM generate_series(1, 51000) AS n`,
      run.id, store.store_id, store.organization_id, list.id,
    );
    return { list, book };
  }

  /** The page that was left half read, as Revisar has it before the person answers. */
  async function halfRead(store: HarnessStore, photo: Buffer): Promise<HarnessRun> {
    const run = await upload(store, photo);
    await read(store, run, HALF_READ);
    await setRun(run, { status: 'ready' });
    expect(await unsolved(run)).toEqual([1]);
    return run;
  }

  /** Pages that keep the import from loading. */
  async function unsolved(run: HarnessRun): Promise<number[]> {
    const source = await sourceOf(run);
    return failedAiPages({ ...source, handwritten: handwrittenPages(source.id, (await view.tables(run.id)) as never) });
  }

  const revisionOf = async (run: HarnessRun): Promise<number> => (await runOf(run)).revision;

  /** «Agregar fila» in a table, and what the person writes in it. */
  async function writeRow(store: HarnessStore, run: HarnessRun, table_key: string, sku: string): Promise<void> {
    const table = await tableOf(run, table_key);
    const revision = await revisionOf(run);
    const { row_refs } = await as(store, () => staging.addRows(run.public_id, table.id, { revision, count: 1 }));
    await h.tx.import_staging_rows.updateMany({
      where: { run_id: run.id, store_id: run.store_id, table_id: table.id, row_ref: row_refs[0] },
      data: { edited: true, raw: { cells: ['', ''], edits: { '0': sku } } },
    });
  }

  /** «Escribir a mano» the page. */
  const writePage = async (store: HarnessStore, run: HarnessRun): Promise<void> => {
    const revision = await revisionOf(run);
    await as(store, async () => staging.createManualTable(run.public_id, { revision, target_key: 'products', source_id: (await sourceOf(run)).id, page: 1 }));
  };

  /** Revisar done: every table that loads goes to products with the SKU of its rows (the validation is not of this spec). */
  async function review(run: Pick<HarnessRun, 'id' | 'store_id'>): Promise<void> {
    const mine = { run_id: run.id, store_id: run.store_id };
    await h.tx.import_tables.updateMany({
      where: { ...mine, status: { notIn: ['skipped', 'unsupported', 'deferred'] } },
      data: { target_key: 'products', movement: 'create', status: 'ready' },
    });
    await h.tx.$executeRawUnsafe(
      `UPDATE import_staging_rows SET action = 'create', status = 'valid', errors = '[]'::jsonb,
         data = jsonb_build_object('sku', COALESCE(raw -> 'edits' ->> '0', raw -> 'cells' ->> 0), 'price', COALESCE(NULLIF(raw -> 'cells' ->> 1, ''), '0'))
       WHERE run_id = $1 AND excluded = false`,
      run.id,
    );
    await setRun(run, { status: 'ready', needs_input_reason: null });
  }

  /** «Importar», and the load to its end. */
  async function load(store: HarnessStore, run: Pick<HarnessRun, 'id' | 'store_id' | 'public_id'>): Promise<string> {
    const { revision } = await runOf(run);
    await as(store, () => lifecycle.confirm(run.public_id, { revision }));
    await setRun(run, { apply_job_id: JOB });
    return env.runner.execute(
      {
        run_id: run.id, public_id: run.public_id, store_id: store.store_id, organization_id: store.organization_id, user_id: store.user_id,
        roles: [], permissions: [], request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
      } as never,
      JOB,
    );
  }

  /** 8 days later: neither the working copy nor the preview are left. */
  async function eightDaysLater(...runs: Pick<HarnessRun, 'id' | 'store_id'>[]): Promise<void> {
    const now = new Date();
    const past = new Date(now.getTime() - 8 * DAY);
    const disposal = new ImportSourceDisposalService(prisma, s3, undefined, env.audit as never);
    (disposal as any).logger = quiet;
    for (const run of runs) {
      await setRun(run, { created_at: past, confirmed_at: past, completed_at: past, undo_until: new Date(now.getTime() - DAY) });
    }
    for (const run of runs) await disposal.disposeRun(run.id, run.store_id);
    const retention = new ImportRetentionService(prisma, { get: (token: unknown) => (token === ImportRunControlService ? env.control : { purgeUnused: async () => 0 }) } as never);
    (retention as any).logger = quiet;
    await retention.sweep(now);
    for (const run of runs) expect(await h.tx.import_staging_rows.count({ where: { run_id: run.id, store_id: run.store_id } })).toBe(0);
  }

  /** The kept copy as Importaciones → #N shows it. */
  const kept = async (store: HarnessStore, run: Pick<HarnessRun, 'id' | 'store_id' | 'public_id'>) => {
    const source = await sourceOf(run);
    return as(store, () => archive.rows(run.public_id, String(source.id)));
  };
  /** The historical archive of a run (u6-02), by table: row, state and reason of each one. */
  const history = async (run: Pick<HarnessRun, 'id' | 'store_id'>) => {
    const writer = new ImportArchiveWriterService(new ImportArchiveRepository(prisma), s3);
    (writer as any).logger = quiet;
    const ended = await writer.execute({ id: run.id, store_id: run.store_id });
    const archives = await h.tx.import_archives.findMany({ where: { run_id: run.id, store_id: run.store_id }, include: { entries: { orderBy: { row_number: 'asc' } } }, orderBy: { id: 'asc' } });
    const rows = async (source_id: number, table_key: string) => {
      const prefix = `/tables/${source_id}/${table_key}/`;
      const keys = bucket.liveKeys().filter((k) => k.includes(prefix)).sort();
      return keys.flatMap((k) => gunzipSync(bucket.versionsOf(k).at(-1)!.body!).toString('utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l) as { n: number; c: string[]; p?: number }));
    };
    return {
      ended,
      tables: await Promise.all(archives.map(async (a) => ({
        key: a.table_key, kind: a.kind, status: a.status, row_count: a.row_count, columns: (a.columns as any[]).map((c) => c.name),
        entries: a.entries.map((e) => [e.row_number, e.state, e.reason]), chunks: a.entries.map((e) => e.chunk), rows: await rows(a.source_id, a.table_key),
      }))),
    };
  };
  const outcomesOf = (run: Pick<HarnessRun, 'id' | 'store_id'>) =>
    h.tx.import_row_outcomes.findMany({ where: { run_id: run.id, store_id: run.store_id }, orderBy: [{ table_key: 'asc' }, { row_number: 'asc' }] });
  const count = async (run: Pick<HarnessRun, 'id' | 'store_id'>) => {
    const { received, outcomes } = (await runOf(run)).tally.total;
    return { received, ...Object.fromEntries(Object.entries(outcomes as Record<string, number>).filter(([, n]) => n > 0)) };
  };
  const loaded = async (run: Pick<HarnessRun, 'id' | 'store_id' | 'public_id'>): Promise<string[]> =>
    (await h.tx.$queryRawUnsafe<{ sku: string }[]>(`SELECT sku FROM spec_widgets WHERE store_id = $1 AND source_module LIKE '%' || $2 || '%' ORDER BY id`, run.store_id, run.public_id)).map((r) => r.sku);

  return {
    env, prisma, bucket, archive, staging, split, consent, extract, as, upload, read, addSheet, halfRead, unsolved, revisionOf, writeRow, writePage, review,
    load, eightDaysLater, kept, history, outcomesOf, count, loaded, runOf, sourceOf, tableOf, setRun,
  };
}

/** Every row the import has of a store, whatever it says. */
const everything = async (h: TwoStoreHarness, store: HarnessStore): Promise<string> => {
  const of = { where: { store_id: store.store_id }, orderBy: { id: 'asc' as const } };
  return JSON.stringify(
    [await h.tx.import_runs.findMany(of), await h.tx.import_sources.findMany(of), await h.tx.import_tables.findMany(of), await h.tx.import_staging_rows.findMany(of)],
    (_key, value) => (typeof value === 'bigint' ? String(value) : value),
  );
};

describeTwoStores('Filas leídas de una foto · Postgres (u6-23)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  it('una factura en foto de 40 líneas: 8 días después, sin staging, sus 40 filas siguen como se leyeron y consultarlas no gasta IA', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const lines = linesOf('FAC', LINES);
      const run = await w.upload(h.a, await photoOf(400));
      const mine = { run_id: run.id, store_id: h.a.store_id };
      await w.read(h.a, run, [lines]);
      const table = await h.tx.import_tables.findFirstOrThrow({ where: mine });
      expect(table.row_ledger).toEqual({ received: LINES, first_row: 1, last_row: LINES, discarded: [] });

      // Revisar: products, and the person corrects row 7 and leaves row 9 out.
      await w.review(run);
      await h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET edited = true, raw = raw || '{"edits":{"0":"CORREGIDO"}}'::jsonb, data = data || '{"sku":"CORREGIDO"}'::jsonb WHERE run_id = $1 AND row_number = 7`,
        run.id,
      );
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET excluded = true, status = 'excluded' WHERE run_id = $1 AND row_number = 9`, run.id);
      expect(await w.load(h.a, run)).toBe('completed');

      await w.eightDaysLater(run);
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      expect(JSON.stringify(await h.tx.import_tables.findFirstOrThrow({ where: mine }), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('Código');

      const calls = w.extract.mock.calls.length;
      const rows = await w.kept(h.a, run);
      expect(rows.map((r) => r.cells)).toEqual(lines);
      expect(rows.every((r) => r.page === 1 && r.headers.join() === 'Código,Precio')).toBe(true);
      const outcomes = await w.outcomesOf(run);
      expect(outcomes).toHaveLength(LINES);
      expect(rows.map((r) => [r.table_key, r.row_number])).toEqual(outcomes.map((o) => [o.table_key, o.row_number]));
      expect(outcomes.filter((o) => o.outcome !== 'created').map((o) => [o.row_number, o.outcome])).toEqual([[9, 'excluded']]);
      expect(calls).toBe(1);

      // u6-02: with the staging gone, its historical archive has the same rows and asks nothing to the AI.
      const { ended, tables } = await w.history(run);
      expect(ended).toBe('complete');
      expect(tables).toHaveLength(1);
      expect(tables[0]).toMatchObject({ key: 'ai-p1', kind: 'products', status: 'complete', row_count: LINES, columns: ['Código', 'Precio'] });
      expect(tables[0].rows).toEqual(lines.map((c, i) => ({ n: i + 1, c, p: 1 })));
      expect(tables[0].entries).toEqual(lines.map((_l, i) => (i === 8 ? [9, 'archive_only', 'excluded'] : [i + 1, 'loaded', null])));
      expect(w.extract).toHaveBeenCalledTimes(calls);

      const source = await w.sourceOf(run);
      await expect(w.as(h.b, () => w.archive.rows(run.public_id, String(source.id)))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    });
  });

  /**
   * Como dueño de una tienda, cargo la foto de una factura, una página queda a
   * medias y la escribo a mano: quiero que nada de lo que escribí se pierda y
   * que lo que la IA leyó, y pagué, quede guardado con mi archivo.
   */
  describe('una página a medias (u5-34)', () => {
    it('escrita a mano: se carga lo escrito, y lo que la IA leyó queda en la copia como dejado por fuera; otra tienda con la misma foto no cambia', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const photo = await photoOf(1600);
        const run = await w.halfRead(h.a, photo);
        const theirs = await w.halfRead(h.b, photo);
        const before = await everything(h, h.b);

        await w.writePage(h.a, run);
        expect(await w.unsolved(run)).toEqual([]);
        await w.writeRow(h.a, run, 'm1', 'MANO-1');
        await w.writeRow(h.a, run, 'm1', 'MANO-2');
        await w.review(run);
        expect(await w.load(h.a, run)).toBe('completed');
        expect(await w.loaded(run)).toEqual(['MANO-1', 'MANO-2']);
        expect(await w.count(run)).toEqual({ received: 5, created: 2, excluded: 3 });
        await w.eightDaysLater(run);

        const rows = await w.kept(h.a, run);
        expect(rows.filter((r) => r.table_key === 'ai-p1').map((r) => r.cells)).toEqual(linesOf('FAC', 3));
        expect(rows.filter((r) => r.table_key === 'm1').map((r) => r.cells[0])).toEqual(['MANO-1', 'MANO-2']);
        expect((await w.outcomesOf(run)).map((o) => [o.table_key, o.row_number, o.outcome, o.failure_code])).toEqual([
          ['ai-p1', 1, 'excluded', 'page_excluded'],
          ['ai-p1', 2, 'excluded', 'page_excluded'],
          ['ai-p1', 3, 'excluded', 'page_excluded'],
          ['m1', 1, 'created', null],
          ['m1', 2, 'created', null],
        ]);
        expect(await everything(h, h.b)).toBe(before);

        // u6-02: a page was not read whole, so the archive also leads to the original.
        const calls = w.extract.mock.calls.length;
        const { ended, tables } = await w.history(run);
        expect(ended).toBe('complete');
        expect(tables.map((t) => [t.key, t.row_count, t.entries])).toEqual([
          ['ai-p1', 3, [1, 2, 3].map((n) => [n, 'archive_only', 'page_excluded'])],
          ['m1', 2, [1, 2].map((n) => [n, 'loaded', null])],
          ['original', 1, [[1, 'archive_only', 'not_fully_read']]],
        ]);
        expect(tables[2]).toMatchObject({ kind: 'document', chunks: [null] });
        expect(tables[1].rows.map((r) => r.c[0])).toEqual(['MANO-1', 'MANO-2']);
        expect(w.extract).toHaveBeenCalledTimes(calls);

        const source = await w.sourceOf(theirs);
        await expect(w.as(h.a, () => w.archive.rows(theirs.public_id, String(source.id)))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
      });
    });

    it('escrita a mano y dividida con «Dividir»: la parte 1 no la vuelve a pedir y carga lo escrito una sola vez; la copia trae lo leído', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const photo = await photoOf(1600);
        const run = await w.halfRead(h.a, photo);
        await w.halfRead(h.b, photo);
        const before = await everything(h, h.b);

        const { list, book } = await w.addSheet(h.a, run);
        const asks = { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null };
        await w.setRun(run, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: asks } });
        const divide = () => w.as(h.a, () => w.split.requestSplit(run.public_id));
        await expect(divide()).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });

        await w.writePage(h.a, run);
        await w.writeRow(h.a, run, 'm1', 'MANO-1');
        await w.writeRow(h.a, run, 'm1', 'MANO-2');
        await w.review(run);
        await w.setRun(run, { status: 'needs_input', needs_input_reason: 'decisions' });
        await divide();

        const { id } = await h.tx.import_runs.findFirstOrThrow({ where: { store_id: h.a.store_id, split_part: 2 } });
        expect(await w.unsolved(run)).toEqual([]);
        expect((await h.tx.import_tables.findMany({ where: { run_id: id, store_id: h.a.store_id } })).map((t) => t.table_key)).toEqual(['s1']);
        expect((await h.tx.import_sources.findMany({ where: { run_id: id, store_id: h.a.store_id } })).map((s) => s.sha256)).toEqual([sha(book)]);

        // Only the page matters here: the rest of the sheet is left out.
        await h.tx.import_tables.updateMany({ where: { id: list.id, store_id: h.a.store_id }, data: { status: 'skipped' } });
        await w.review(run);
        expect(await w.load(h.a, run)).toBe('completed');
        expect(await w.loaded(run)).toEqual(['MANO-1', 'MANO-2']);
        const rows = await w.kept(h.a, run);
        expect(rows.filter((r) => r.table_key === 'ai-p1').map((r) => r.cells)).toEqual(linesOf('FAC', 3));
        expect(rows.filter((r) => r.table_key === 'm1').map((r) => r.cells[0])).toEqual(['MANO-1', 'MANO-2']);
        expect(await everything(h, h.b)).toBe(before);
      });
    });

    it('escrita a mano y omitida después: la página vuelve a salir por resolver y lo escrito sigue ahí', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const run = await w.halfRead(h.a, await photoOf(1600));
        await w.writePage(h.a, run);
        await w.writeRow(h.a, run, 'm1', 'MANO-1');
        expect(await w.unsolved(run)).toEqual([]);

        const manual = await w.tableOf(run, 'm1');
        const revision = await w.revisionOf(run);
        await w.as(h.a, () => w.staging.moveTable(run.public_id, manual.id, { revision, target_key: null }));

        expect(await w.unsolved(run)).toEqual([1]);
        expect(await h.tx.import_staging_rows.count({ where: { run_id: run.id, store_id: run.store_id, table_id: manual.id } })).toBe(1);
      });
    });

    it('«Excluir página» y «Seguir sin IA» sobre la misma foto: la misma copia, el mismo recuento, y lo escrito a mano se carga con las dos', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const photo = await photoOf(1600);
        const ends: unknown[] = [];
        for (const how of ['exclude', 'skip'] as const) {
          const run = await w.halfRead(h.a, photo);
          await w.writeRow(h.a, run, 'ai-p1', 'AGREGADA');
          const source = await w.sourceOf(run);
          if (how === 'exclude') {
            const revision = await w.revisionOf(run);
            await w.as(h.a, () => w.staging.excludePages(run.public_id, source.id, { revision, pages: [1] }));
          } else {
            // The AI ran out half way: the card offers to go on without it.
            await w.setRun(run, { status: 'needs_input', needs_input_reason: 'ai_quota' });
            await h.tx.import_sources.updateMany({ where: { id: source.id, store_id: run.store_id }, data: { pages_failed_ai: [], pages_pending: [1] } });
            const revision = await w.revisionOf(run);
            await w.as(h.a, () => w.consent.read(run.public_id, { mode: 'skip', revision } as never));
          }
          expect(await w.unsolved(run)).toEqual([]);
          await w.review(run);
          expect(await w.load(h.a, run)).toBe('completed');
          const rows = await w.kept(h.a, run);
          ends.push({
            loaded: await w.loaded(run),
            count: await w.count(run),
            copy: rows.map((r) => [r.table_key, r.row_number, r.cells]),
            outcomes: (await w.outcomesOf(run)).map((o) => [o.table_key, o.row_number, o.outcome, o.failure_code]),
          });
        }
        expect(ends[0]).toEqual({
          loaded: ['AGREGADA'],
          count: { received: 4, created: 1, excluded: 3 },
          copy: [...linesOf('FAC', 3).map((cells, i) => ['ai-p1', i + 1, cells]), ['ai-p1', 4, ['AGREGADA', '']]],
          outcomes: [...[1, 2, 3].map((n) => ['ai-p1', n, 'excluded', 'page_excluded']), ['ai-p1', 4, 'created', null]],
        });
        expect(ends[1]).toEqual(ends[0]);
      });
    });
  });

  /**
   * u5-43 · Como dueño que revisa una factura leída con IA y agrega la línea
   * que faltaba, quiero que esa línea se cargue, quede guardada con las leídas
   * y salga en el recuento una sola vez, pase lo que pase con su página.
   */
  describe('una fila agregada a una tabla leída con IA (u5-43)', () => {
    const FACTS = (w: Awaited<ReturnType<typeof world>>, store: HarnessStore, run: Pick<HarnessRun, 'id' | 'store_id' | 'public_id'>) => async () => ({
      loaded: await w.loaded(run),
      count: await w.count(run),
      copy: (await w.kept(store, run)).map((r) => [r.table_key, r.row_number, r.page, r.cells[0]]),
      outcomes: (await w.outcomesOf(run)).map((o) => [o.table_key, o.row_number, o.outcome]),
    });
    const READ = [1, 2, 3].map((n) => ['ai-p1', n, 1, `FAC-${n}`]);

    it('sin excluir nada, confirmando dos veces: 4 filas, una sola vez cada una; 8 días después siguen ahí y otra tienda no cambia', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const photo = await photoOf(400);
        const run = await w.upload(h.a, photo);
        await w.read(h.a, run, [linesOf('FAC', 3)]);
        const theirs = await w.upload(h.b, photo);
        await w.read(h.b, theirs, [linesOf('FAC', 3)]);
        const before = await everything(h, h.b);
        await w.setRun(run, { status: 'ready' });
        await w.writeRow(h.a, run, 'ai-p1', 'AGREGADA');
        await w.review(run);
        // A first «Importar» that did not go on, and one more row before the second.
        const from = await w.runOf(run);
        await w.as(h.a, () => (w.archive as any).rowsArchive.handWritten(from));
        await w.writeRow(h.a, run, 'ai-p1', 'OTRA');
        await w.review(run);
        expect(await w.load(h.a, run)).toBe('completed');
        const facts = FACTS(w, h.a, run);
        const expected = {
          loaded: ['FAC-1', 'FAC-2', 'FAC-3', 'AGREGADA', 'OTRA'],
          count: { received: 5, created: 5 },
          copy: [...READ, ['ai-p1', 4, 1, 'AGREGADA'], ['ai-p1', 5, 1, 'OTRA']],
          outcomes: [1, 2, 3, 4, 5].map((n) => ['ai-p1', n, 'created']),
        };
        expect(await facts()).toEqual(expected);
        await w.eightDaysLater(run);
        expect(await facts()).toEqual(expected);
        // Where a row comes from is not part of what the screen receives.
        expect(Object.keys((await w.kept(h.a, run))[3]).sort()).toEqual(['cells', 'headers', 'page', 'row_number', 'table_key']);
        // Its historical archive has them too, with the same count.
        const { ended, tables } = await w.history(run);
        expect(ended).toBe('complete');
        expect(tables.map((t) => [t.key, t.row_count, t.rows.map((r) => r.c[0])])).toEqual([['ai-p1', 5, ['FAC-1', 'FAC-2', 'FAC-3', 'AGREGADA', 'OTRA']]]);
        expect(await everything(h, h.b)).toBe(before);
      });
    });

    it('al dividir con «Dividir»: la tabla leída con IA queda entera en la parte 1, con su fila una sola vez; la otra tienda no cambia', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const photo = await photoOf(400);
        const run = await w.upload(h.a, photo);
        await w.read(h.a, run, [linesOf('FAC', 3)]);
        const theirs = await w.upload(h.b, photo);
        await w.read(h.b, theirs, [linesOf('FAC', 3)]);
        const before = await everything(h, h.b);
        await w.setRun(run, { status: 'ready' });
        await w.writeRow(h.a, run, 'ai-p1', 'AGREGADA');
        const { list } = await w.addSheet(h.a, run);
        await w.review(run);
        // A first «Importar» that did not go on had already counted the added row.
        const from = await w.runOf(run);
        await w.as(h.a, () => (w.archive as any).rowsArchive.handWritten(from));
        expect((await w.tableOf(run, 'ai-p1')).row_ledger).toMatchObject({ received: 4, read: { received: 3 } });

        const row_limit = { rows: 51_004, max: 50_000, split_max: 100_000, can_split: null };
        await w.setRun(run, { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit } });
        await w.as(h.a, () => w.split.requestSplit(run.public_id));
        const two = await h.tx.import_runs.findFirstOrThrow({ where: { store_id: h.a.store_id, split_part: 2 } });
        expect((await h.tx.import_tables.findMany({ where: { run_id: two.id, store_id: h.a.store_id } })).map((t) => t.table_key)).toEqual(['s1']);

        // Only the photo matters here: the rest of the sheet is left out.
        await h.tx.import_tables.updateMany({ where: { id: list.id, store_id: h.a.store_id }, data: { status: 'skipped' } });
        await w.review(run);
        expect(await w.load(h.a, run)).toBe('completed');
        await w.eightDaysLater(run);
        const facts = await FACTS(w, h.a, run)();
        expect(facts.loaded).toEqual(['FAC-1', 'FAC-2', 'FAC-3', 'AGREGADA']);
        expect(facts.copy).toEqual([...READ, ['ai-p1', 4, 1, 'AGREGADA']]);
        expect(facts.outcomes.filter(([key]) => key === 'ai-p1')).toEqual([1, 2, 3, 4].map((n) => ['ai-p1', n, 'created']));
        expect(facts.count).toMatchObject({ created: 4 });
        expect(await everything(h, h.b)).toBe(before);
      });
    });

    it('al reintentar: la que falló se reintenta con su número, la nueva toma el siguiente de la de origen y la copia trae las dos', async () => {
      await withTwoStores(async (h) => {
        const options: HandlerOptions = { failSku: 'FAC-2' };
        const w = await world(h, options);
        const photo = await photoOf(400);
        const parent = await w.upload(h.a, photo);
        await w.read(h.a, parent, [linesOf('FAC', 3)]);
        const theirs = await w.upload(h.b, photo);
        await w.read(h.b, theirs, [linesOf('FAC', 3)]);
        const before = await everything(h, h.b);
        await w.setRun(parent, { status: 'ready' });
        await w.writeRow(h.a, parent, 'ai-p1', 'AGREGADA');
        await w.review(parent);
        await w.load(h.a, parent);
        expect(await w.count(parent)).toEqual({ received: 4, created: 3, error: 1 });

        const { public_id } = await w.as(h.a, () => w.env.control.retryErrors(parent.public_id));
        const { id } = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
        const child = { ...parent, id, public_id };
        await w.writeRow(h.a, child, 'ai-p1', 'NUEVA');
        options.failSku = undefined;
        await w.review(child);
        expect(await w.load(h.a, child)).toBe('completed');
        await w.eightDaysLater(parent, child);
        const inherited = [...READ, ['ai-p1', 4, 1, 'AGREGADA']];
        expect(await FACTS(w, h.a, parent)()).toMatchObject({ copy: inherited });
        expect(await FACTS(w, h.a, child)()).toEqual({
          loaded: ['FAC-2', 'NUEVA'],
          count: { received: 2, created: 2 },
          copy: [...inherited, ['ai-p1', 5, 1, 'NUEVA']],
          outcomes: [['ai-p1', 2, 'created'], ['ai-p1', 5, 'created']],
        });
        expect(await everything(h, h.b)).toBe(before);
      });
    });

    it('agregada en un reintento cuya página además se vuelve a leer: se carga, queda en la copia y se cuenta una sola vez; otra tienda no cambia (u5-59)', async () => {
      await withTwoStores(async (h) => {
        const options: HandlerOptions = { failSku: 'FAC-2' };
        const w = await world(h, options);
        const photo = await photoOf(400);
        const parent = await w.upload(h.a, photo);
        await w.read(h.a, parent, [linesOf('FAC', 3)]);
        const theirs = await w.upload(h.b, photo);
        await w.read(h.b, theirs, [linesOf('FAC', 3)]);
        const before = await everything(h, h.b);
        await w.setRun(parent, { status: 'ready' });
        await w.writeRow(h.a, parent, 'ai-p1', 'AGREGADA');
        await w.review(parent);
        await w.load(h.a, parent);
        const { public_id } = await w.as(h.a, () => w.env.control.retryErrors(parent.public_id));
        const { id } = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
        const child = { ...parent, id, public_id };
        // Today a retry has no working file and «Volver a leer» refuses it: here it has one.
        const source = await w.sourceOf(child);
        const s3_key = `imports/${child.organization_id}/${child.store_id}/${public_id}/${source.sha256}`;
        w.bucket.seed(s3_key, photo, 'image/jpeg');
        const batch = {
          pages: [1], mode: 'reread', estimate: 4_500, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: `import:${public_id}:s${source.id}:1:1`,
          status: 'in_flight', accepted_by: h.a.user_id, accepted_at: AT,
        };
        await h.tx.import_sources.updateMany({
          where: { id: source.id, store_id: h.a.store_id },
          data: { s3_key, storage_status: 'stored', deleted_at: null, pages_total: 1, pages_pending: [], ai_batches: [batch] },
        });
        await w.setRun(child, { status: 'analyzing' });
        await w.read(h.a, child, [linesOf('LEIDA', 4)], { accepted_at: AT });

        await w.setRun(child, { status: 'ready' });
        const live = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: child.id, store_id: child.store_id, status: { not: 'skipped' } } });
        await w.writeRow(h.a, child, live.table_key, 'NUEVA');
        // A first «Importar» that did not go on had already counted the added row.
        await w.as(h.a, async () => (w.archive as any).rowsArchive.handWritten(await w.runOf(child)));
        options.failSku = undefined;
        await w.review(child);
        expect(await w.load(h.a, child)).toBe('completed');
        await w.eightDaysLater(parent, child);
        const facts = await FACTS(w, h.a, child)();
        expect([...facts.loaded].sort()).toEqual(['LEIDA-1', 'LEIDA-2', 'LEIDA-3', 'LEIDA-4', 'NUEVA']);
        expect(facts.count).toEqual({ received: 5, created: 5 });
        expect(facts.outcomes.filter(([key, n]) => key === live.table_key && n === 5)).toEqual([[live.table_key, 5, 'created']]);
        expect(facts.copy.filter(([, , , sku]) => sku === 'NUEVA')).toEqual([[live.table_key, 5, 1, 'NUEVA']]);
        expect(facts.copy.filter(([, , , sku]) => String(sku).startsWith('LEIDA'))).toHaveLength(4);
        expect(facts.copy.filter(([, , , sku]) => sku === 'AGREGADA')).toHaveLength(1);
        expect(await everything(h, h.b)).toBe(before);
      });
    });
  });

  /**
   * u5-43 · Como dueño que pidió «Dividir» y le quedó una página sin leer,
   * quiero que el aviso se quite solo cuando la resuelvo y todo cabe, y que si
   * no cabe nada se corte hasta que yo lo pida.
   */
  describe('«Quedaron páginas sin leer» (u5-43)', () => {
    const row_limit = { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null, reason: UNSOLVED_PAGES_MESSAGE };

    /** «Dividir» asked with a page half read: the analysis ended without cutting. */
    const noticed = async (h: TwoStoreHarness, w: Awaited<ReturnType<typeof world>>, store: HarnessStore, n: number) => {
      const run = await w.halfRead(store, await photoOf(1600));
      const split_group_id = `00000000-0000-4000-8000-00000000054${n}`;
      const mine = { run_id: run.id, store_id: store.store_id };
      await h.tx.import_sources.updateMany({ where: mine, data: { split_group_id } });
      await h.tx.import_decisions.create({
        data: { ...mine, organization_id: store.organization_id, kind: 'row_limit', impact: 'high', status: 'open', options: [{ value: 'split', label: 'Dividir en 2 importaciones' }] },
      });
      await w.setRun(run, { status: 'needs_input', needs_input_reason: 'decisions', split_group_id, split_part: 1, error_detail: { row_limit, ...UNSOLVED_PAGES_DETAIL } });
      return run;
    };
    const noticeOf = async (h: TwoStoreHarness, w: Awaited<ReturnType<typeof world>>, run: HarnessRun) => {
      const { error_detail, split_group_id, split_part } = await w.runOf(run);
      const cards = await h.tx.import_decisions.findMany({ where: { run_id: run.id, store_id: run.store_id, kind: 'row_limit' } });
      const marked = await h.tx.import_sources.count({ where: { run_id: run.id, store_id: run.store_id, split_group_id: { not: null } } });
      return { error_detail, split_group_id, split_part, cards: cards.map((c) => c.status), marked };
    };
    /** «Volver a leer» the page, as `PageRereadService` leaves it. */
    const reread = async (h: TwoStoreHarness, w: Awaited<ReturnType<typeof world>>, store: HarnessStore, run: HarnessRun, outcome: 'read' | 'paused') => {
      const source = await w.sourceOf(run);
      const batch = {
        pages: [1], mode: 'reread', estimate: 4_500, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: `import:${run.public_id}:s${source.id}:1:1`,
        status: 'in_flight', accepted_by: store.user_id, accepted_at: AT,
      };
      await h.tx.import_sources.updateMany({ where: { id: source.id, store_id: store.store_id }, data: { ai_batches: [...source.ai_batches, batch] } });
      await w.setRun(run, { status: 'analyzing', needs_input_reason: null });
      await w.read(store, run, [linesOf('LEIDA', 4)], { accepted_at: AT }, outcome);
      expect(await w.unsolved(run)).toEqual([]);
    };

    it.each(['excluirla', 'escribirla a mano', 'seguir sin IA', 'volver a leerla'])('al %s y caber, se cierra solo y suelta la marca de «parte 1»; la otra tienda sigue con el suyo', async (how) => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const run = await noticed(h, w, h.a, 1);
        const theirs = await noticed(h, w, h.b, 2);
        const [before, notice] = [await everything(h, h.b), await noticeOf(h, w, theirs)];
        expect(notice).toMatchObject({ cards: ['open'], split_part: 1, marked: 1 });

        const source = await w.sourceOf(run);
        const revision = await w.revisionOf(run);
        if (how === 'excluirla') await w.as(h.a, () => w.staging.excludePages(run.public_id, source.id, { revision, pages: [1] }));
        if (how === 'escribirla a mano') await w.writePage(h.a, run);
        if (how === 'seguir sin IA') {
          await w.setRun(run, { needs_input_reason: 'ai_quota' });
          await h.tx.import_sources.updateMany({ where: { id: source.id, store_id: run.store_id }, data: { pages_failed_ai: [], pages_pending: [1] } });
          await w.as(h.a, () => w.consent.read(run.public_id, { mode: 'skip', revision } as never));
        }
        if (how === 'volver a leerla') await reread(h, w, h.a, run, 'read');

        expect(await noticeOf(h, w, run)).toEqual({ error_detail: {}, split_group_id: null, split_part: null, cards: ['obsolete'], marked: 0 });
        expect(await everything(h, h.b)).toBe(before);
        expect(await noticeOf(h, w, theirs)).toEqual(notice);
      });
    });

    it('volver a leerla y seguir por encima del máximo no corta nada: «Dividir» sigue ahí, ya no dice que faltan páginas, y solo corta al oprimirlo', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const run = await noticed(h, w, h.a, 1);
        await noticed(h, w, h.b, 2);
        const before = await everything(h, h.b);
        await w.addSheet(h.a, run);
        const parts = () => h.tx.import_runs.count({ where: { store_id: h.a.store_id, split_part: 2 } });

        await reread(h, w, h.a, run, 'paused');
        expect(await parts()).toBe(0);
        const { reason: _reason, ...limit } = row_limit;
        expect(await w.runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', split_part: 1 });
        const now = await noticeOf(h, w, run);
        expect(now).toMatchObject({ cards: ['open'], error_detail: { row_limit: { ...limit, rows: 51_004 } } });
        expect(JSON.stringify(now)).not.toContain('sin leer');

        await w.as(h.a, () => w.split.requestSplit(run.public_id));
        expect(await parts()).toBe(1);
        expect(await everything(h, h.b)).toBe(before);
      });
    });
  });

  /** u5-43 · punto 2: una tabla a mano nueva y vacía no tapa las filas de la importación de origen. */
  it('reintento con una tabla a mano nueva y vacía que comparte llave con una del origen: las filas del origen siguen en la copia (u5-43)', async () => {
    await withTwoStores(async (h) => {
      const options: HandlerOptions = { failSku: 'M1-1' };
      const w = await world(h, options);
      const parent = await w.halfRead(h.a, await photoOf(1600));
      await w.writePage(h.a, parent);
      await w.writePage(h.a, parent);
      await w.writeRow(h.a, parent, 'm1', 'M1-1');
      await w.writeRow(h.a, parent, 'm2', 'M2-1');
      await w.review(parent);
      await w.load(h.a, parent);
      const before = (await w.kept(h.a, parent)).map((r) => [r.table_key, r.cells[0]]);
      expect(before).toContainEqual(['m2', 'M2-1']);

      const { public_id } = await w.as(h.a, () => w.env.control.retryErrors(parent.public_id));
      const { id } = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
      const child = { ...parent, id, public_id };
      await w.writePage(h.a, child);
      expect((await h.tx.import_tables.findMany({ where: { run_id: id, store_id: h.a.store_id }, orderBy: { id: 'asc' } })).map((t) => t.table_key)).toEqual(['m1', 'm2']);
      await w.writeRow(h.a, child, 'm1', 'M1-2');
      options.failSku = undefined;
      await w.review(child);
      expect(await w.load(h.a, child)).toBe('completed');
      expect((await w.kept(h.a, child)).map((r) => [r.table_key, r.cells[0]])).toEqual([...before, ['m1', 'M1-2']]);
    });
  });

  /**
   * Como dueño que dividió una importación y volvió a leer una página en la
   * parte 2, quiero que si esa lectura falla mi copia siga con las filas que
   * ya se habían leído, para no pagar otra vez por saber qué decía.
   */
  it('dividir, volver a leer en la parte 2 y que falle: la copia de la parte 2 trae las filas leídas (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const split_group_id = '00000000-0000-4000-8000-000000000534';
      const lines = linesOf('FAC', 6);
      const one = await w.upload(h.a, await photoOf(400), { split_group_id, split_part: 1 });
      await w.read(h.a, one, [lines]);
      const from = await w.sourceOf(one);
      const cut = await w.tableOf(one, 'ai-p1');

      // The cut as «Dividir» leaves it: the same file, without its batches, and half of the rows.
      const { id: two_id, public_id } = await h.tx.import_runs.create({
        data: {
          store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id, number: 9_534, status: 'analyzing',
          revision: 0, split_group_id, split_part: 2,
        },
      });
      const two = { ...one, id: two_id, public_id };
      const tenant = { run_id: two_id, store_id: h.a.store_id, organization_id: h.a.organization_id };
      const source = await h.tx.import_sources.create({
        data: {
          ...tenant, s3_key: from.s3_key, sha256: from.sha256, file_name: from.file_name, size_bytes: from.size_bytes, mime: from.mime,
          format_class: from.format_class, storage_status: 'stored', split_group_id, pages_total: 1,
        },
      });
      const table = await h.tx.import_tables.create({
        data: {
          ...tenant, source_id: source.id, table_key: 'ai-p1', layout: cut.layout, status: 'ready', target_key: 'products', movement: 'create',
          column_map: cut.column_map, row_count: 3,
          row_ledger: { received: 3, first_row: 1, last_row: 6, discarded: [], other_part: [{ from: 1, to: 3 }] },
        },
      });
      await h.tx.import_staging_rows.updateMany({
        where: { run_id: one.id, store_id: h.a.store_id, row_number: { gt: 3 } },
        data: { run_id: two_id, table_id: table.id },
      });
      await h.tx.import_tables.updateMany({
        where: { id: cut.id, store_id: h.a.store_id },
        data: { row_count: 3, row_ledger: { received: 3, first_row: 1, last_row: 6, discarded: [], other_part: [{ from: 4, to: 6 }] } },
      });

      // «Volver a leer» the photo in part 2, and the AI fails.
      await h.tx.import_sources.updateMany({
        where: { id: source.id, store_id: h.a.store_id },
        data: {
          ai_batches: [
            {
              pages: [1], mode: 'reread', estimate: 4_500, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: `import:${public_id}:s${source.id}:1:1`,
              status: 'in_flight', accepted_by: h.a.user_id, accepted_at: AT,
            },
          ],
        },
      });
      await w.read(h.a, two, ['fails'], { accepted_at: AT });
      expect((await w.sourceOf(two)).ai_batches).toEqual([expect.objectContaining({ status: 'failed', pages: [1] })]);

      for (const part of [one, two]) {
        await w.review(part);
        expect(await w.load(h.a, part)).toBe('completed');
        expect(await w.count(part)).toEqual({ received: 3, created: 3 });
      }
      await w.eightDaysLater(one, two);
      for (const part of [one, two]) expect((await w.kept(h.a, part)).map((r) => r.cells)).toEqual(lines);

      // u6-02: each part archives its own half, and between both every row once.
      const halves = [(await w.history(one)).tables, (await w.history(two)).tables];
      expect(halves.map((tables) => tables.find((t) => t.key === 'ai-p1')!.rows.map((r) => r.n))).toEqual([[1, 2, 3], [4, 5, 6]]);
    });
  });

  /**
   * Como dueño que reintenta la fila que falló y agrega otra que le faltaba,
   * quiero que la agregada también quede guardada y contada.
   */
  it('reintentar una tabla escrita a mano y agregarle una fila: está en la copia y en el recuento; la importación de origen no cambia (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const options: HandlerOptions = { failSku: 'MANO-2' };
      const w = await world(h, options);
      const parent = await w.halfRead(h.a, await photoOf(1600));
      await w.writePage(h.a, parent);
      for (const sku of ['MANO-1', 'MANO-2', 'MANO-3']) await w.writeRow(h.a, parent, 'm1', sku);
      await w.review(parent);
      await w.load(h.a, parent);
      expect(await w.count(parent)).toEqual({ received: 6, created: 2, error: 1, excluded: 3 });
      const before = (await w.kept(h.a, parent)).map((r) => [r.table_key, r.row_number, r.cells[0]]);

      const { public_id } = await w.as(h.a, () => w.env.control.retryErrors(parent.public_id));
      const { id } = await h.tx.import_runs.findFirstOrThrow({ where: { public_id, store_id: h.a.store_id } });
      const child = { ...parent, id, public_id };
      await w.writeRow(h.a, child, 'm1', 'MANO-4');
      options.failSku = undefined;
      await w.review(child);
      expect(await w.load(h.a, child)).toBe('completed');
      expect(await w.loaded(child)).toEqual(['MANO-2', 'MANO-4']);
      expect(await w.count(child)).toEqual({ received: 2, created: 2 });
      expect((await w.outcomesOf(child)).map((o) => [o.table_key, o.row_number, o.outcome])).toEqual([['m1', 2, 'created'], ['m1', 4, 'created']]);

      await w.eightDaysLater(parent, child);
      expect((await w.kept(h.a, parent)).map((r) => [r.table_key, r.row_number, r.cells[0]])).toEqual(before);
      expect((await w.kept(h.a, child)).map((r) => [r.table_key, r.row_number, r.cells[0]])).toEqual([...before, ['m1', 4, 'MANO-4']]);

      // u6-02: the retry only archives the row somebody wrote in it; the other one changes its state in the archive of its import.
      expect((await w.history(parent)).ended).toBe('complete');
      const own = await w.history(child);
      expect(own.tables.map((t) => [t.key, t.rows.map((r) => r.c[0]), t.entries])).toEqual([['m1', ['MANO-4'], [[4, 'loaded', null]]]]);
      await w.setRun(parent, { archive_status: 'pending' });
      const above = (await w.history(parent)).tables.find((t) => t.key === 'm1')!;
      expect(above.entries).toEqual([1, 2, 3].map((n) => [n, 'loaded', null]));
    });
  });
});
