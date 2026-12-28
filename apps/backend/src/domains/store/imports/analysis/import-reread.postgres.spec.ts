/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the alerts here go to a double.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { GenericDocumentExtractor } from '../extract/document/generic-document.extractor';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS } from './ai-pause.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { ImportRereadRescueService } from './import-reread-rescue.service';

/**
 * u5-29 · el cambio de filas de «Volver a leer páginas» contra Postgres real
 * (odd/tasks/importador-universal.md §7.6, §8.5.2).
 *
 * Como dueño de una tienda que vuelve a leer una página de su importación,
 * quiero que solo cambien las filas de esa página, y que si el servidor se
 * cae a mitad del cambio queden las que había, para no perder ni duplicar
 * nada de lo que ya revisé.
 *
 * Pasos en pantalla: Revisar → «Volver a leer» la página 2 → Revisar muestra
 * las filas nuevas de la página 2 y las mismas de las páginas 1 y 3.
 *
 * Real: the reader, the staging (its SQL), the rescue and the sweep, with the
 * transaction of the change. Doubles, all outside it: S3, the PDF engine, the
 * AI, BullMQ and the validation of the values.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/analysis/import-reread.postgres.spec.ts
 */

type Row = Record<string, any>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const TAG = `${process.pid}${Date.now().toString(36)}`;
const AT = '2026-12-20T09:00:00.000Z';
const HEADERS = ['Producto', 'Precio'];

describeDestructiveE2E('u5-29 · volver a leer una página cambia solo sus filas (Postgres)', () => {
  jest.setTimeout(90_000);

  let prisma: StorePrismaService;
  let reader: GenericDocumentExtractor;
  let pauses: AiPauseService;
  let a: SpecStore;
  let b: SpecStore;
  let sequence = 0;
  const stores: SpecStore[] = [];
  const extract = jest.fn();
  const enqueue = jest.fn();
  /** The alerts of a rescue that cannot finish. */
  const alerted = jest.fn();
  /** What happens when the rescue puts a table back, instead of doing it. */
  let restoreFault: (() => Promise<never>) | null = null;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(s: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { ...s, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: ['store:imports:use'] },
      fn,
    );
  const runOf = (run: Row): Promise<Row> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  const batchesOf = async (run: Row): Promise<Row[]> =>
    (await db().import_sources.findFirstOrThrow({ where: { run_id: run.id } })).ai_batches;

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `u529-${label}-${TAG}`;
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

  /**
   * A reviewed import of 3 pages: one table with pages 1 and 2 (a row of page
   * 1 corrected by hand) and another with page 3. «Volver a leer» `pages`.
   */
  async function seedReread(s: SpecStore, pages: number[]): Promise<Row> {
    const tenant = { store_id: s.store_id, organization_id: s.organization_id };
    const run = await db().import_runs.create({
      data: {
        ...tenant,
        user_id: s.user_id,
        number: ++sequence,
        status: 'analyzing',
        revision: 4,
        ai_usage: { total: 300, llm_tokens: 300, since_consent: 300 },
        expires_at: new Date(Date.now() + 12 * 3_600_000),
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
        pages_total: 3,
        pages_done: 3,
        pages_pending: [],
        ai_batches: [
          {
            pages,
            mode: 'reread',
            estimate: 4_500 * pages.length,
            tokens_in: 0,
            tokens_out: 0,
            calls: 0,
            dedup_id: `import:${run.public_id}:s${run.id}:${pages[0]}:2`,
            status: 'in_flight',
            accepted_by: s.user_id,
            accepted_at: AT,
          },
        ],
      },
    });
    const marked: Record<string, string> = {};
    for (const [table_key, of] of [['p1', [1, 2]], ['p3', [3]]] as [string, number[]][]) {
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key,
          layout: 'raw',
          status: of.some((n) => pages.includes(n)) ? 'rereading' : 'pending',
          target_key: 'products',
          movement: 'create',
          row_count: of.length * 2,
          column_map: [
            { column_index: 0, header: 'Producto', field: 'name', decided_by: 'user' },
            { column_index: 1, header: 'Precio', field: 'base_price', decided_by: 'rules' },
          ],
        },
      });
      if (table.status === 'rereading') marked[String(table.id)] = 'pending';
      const rows = of.flatMap((page) => [1, 2].map((n) => ({ page, n })));
      await db().import_staging_rows.createMany({
        data: rows.map(({ page, n }, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: table.id,
          row_number: i + 1,
          row_ref: `${source.id}:p${page}:f${n}`,
          raw: { cells: [`antes p${page} f${n}`, '1000'], ...(page === 1 && n === 1 ? { edits: { '0': 'corregido' } } : {}) },
          edited: page === 1 && n === 1,
          action: 'create',
          status: 'valid',
        })),
      });
    }
    return db().import_runs.update({
      where: { id: run.id },
      data: {
        ai_usage: {
          ...run.ai_usage,
          reread: { accepted_at: AT, revision: 4, pause_seq: 0, tables: marked },
        },
      },
    });
  }

  /** What Revisar shows: the rows of the tables still in the import. */
  async function shown(run: Row): Promise<string[]> {
    const rows = await db().import_staging_rows.findMany({
      where: { run_id: run.id, table: { is: { status: { not: 'skipped' } } } },
      orderBy: { row_ref: 'asc' },
    });
    return rows.map((r: Row) => r.raw.edits?.['0'] ?? r.raw.cells[0]).sort();
  }
  /** Every row and table of a store, byte by byte. */
  const everything = async (s: SpecStore) =>
    JSON.stringify(
      [
        await db().import_staging_rows.findMany({ where: { store_id: s.store_id }, orderBy: { id: 'asc' } }),
        await db().import_tables.findMany({ where: { store_id: s.store_id }, orderBy: { id: 'asc' } }),
        await db().import_sources.findMany({ where: { store_id: s.store_id }, orderBy: { id: 'asc' } }),
      ],
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    );

  const read = async (s: SpecStore, run: Row) => {
    const row = await runOf(run);
    return inStore(s, () =>
      reader.read({
        run: row as never,
        consent: null,
        reread: { accepted_at: AT },
        signal: new AbortController().signal,
        isCancelled: async () => false,
        report: async () => true,
      }),
    );
  };

  /**
   * The server drops the connection of the change right after the old rows of
   * a page were deleted, as when the process or the machine goes down.
   */
  function cutTheChange(after: () => Promise<never>): jest.SpyInstance {
    const real = (prisma as any).$transaction.bind(prisma);
    return jest.spyOn(prisma as any, '$transaction').mockImplementation((...args: unknown[]) => {
      const [fn, options] = args as [(tx: any) => Promise<unknown>, unknown];
      return real(async (tx: any) => {
        const cut = new Proxy(tx, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (key !== 'import_staging_rows') return typeof value === 'function' ? value.bind(target) : value;
            return new Proxy(value, {
              get(rows, op) {
                const call = Reflect.get(rows, op, rows);
                if (op !== 'deleteMany') return typeof call === 'function' ? call.bind(rows) : call;
                return async (query: unknown) => {
                  expect((await call.call(rows, query)).count).toBeGreaterThan(0);
                  await target.$executeRawUnsafe('SELECT pg_terminate_backend(pg_backend_pid())').catch(() => undefined);
                  return after();
                };
              },
            });
          },
        });
        return fn(cut);
      }, options);
    });
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    prisma = new StorePrismaService();
    const access = new ImportRunAccessService(prisma);
    const decisions = new ImportStagingDecisionsService(prisma);
    const staging = new ImportStagingWriterService(
      prisma,
      new ImportStagingRepository(prisma),
      access,
      {
        revalidateTable: async () => undefined,
        documentTables: async () => [],
        validateDocuments: async () => undefined,
      } as never,
      decisions,
    );
    const rescuePrisma = new Proxy(prisma, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as any;
        if (key !== 'import_tables' || !restoreFault) return typeof value === 'function' ? value.bind(target) : value;
        return { findMany: (query: unknown) => value.findMany(query), deleteMany: (query: unknown) => value.deleteMany(query), updateMany: restoreFault };
      },
    });
    const queue = { add: enqueue, getJob: async () => undefined, getJobs: async () => [] };
    pauses = new AiPauseService(
      prisma,
      new ImportAiLaneDispatcher(prisma, queue as any, queue as any),
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      new ImportRereadRescueService(rescuePrisma, staging, decisions, undefined, { capture: alerted } as never),
    );
    reader = new GenericDocumentExtractor(
      prisma,
      { downloadFile: async () => Buffer.from('%PDF'), putObjectEncrypted: async () => ({ versionId: null }) } as never,
      {
        openPdf: async () => ({ close: async () => undefined, page_count: 3 }),
        prepareForAi: async (_file: unknown, o: { pageRange: { from: number; to: number } }) => ({
          source: 'pdf',
          page_count: 3,
          unreadable_pages: [],
          page_range: o.pageRange,
          pages: [1, 2, 3]
            .filter((n) => n >= o.pageRange.from && n <= o.pageRange.to)
            .map((n) => ({ page_number: n, mode: 'image', text: '', image: 'data:image/jpeg;base64,anBn' })),
        }),
      } as never,
      { extractWithUsage: extract } as never,
      { assertVisionModelLinked: async () => undefined } as never,
      { check: async () => ({ allowed: true }) } as never,
      staging,
      new ImportAnalysisRunWriter(prisma),
      pauses as never,
      { capture: jest.fn() } as never,
      undefined,
      { sleep: async () => undefined } as never,
    );
    a = await createStore('a');
    b = await createStore('b');
  });

  beforeEach(() => {
    extract.mockReset();
    enqueue.mockReset();
    alerted.mockReset();
    restoreFault = null;
    extract.mockImplementation(async (o: Row) => {
      const text = (o.messages[0].content as Row[]).find((p) => p.type === 'text')?.text ?? '';
      const pages = /Páginas de este lote: ([\d, ]+)/.exec(text)![1].split(',').map(Number);
      return {
        data: {
          document_kind: 'list',
          document_header: [],
          tables: pages.map((page) => ({
            page,
            headers: HEADERS,
            rows: [1, 2, 3].map((n) => [`nuevo p${page} f${n}`, '2000']),
          })),
          warnings: [],
        },
        usage: { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 },
      };
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Runs of earlier cases would be swept again.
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

  it('solo cambian las filas de esa página y de esa tienda; lo corregido en las otras sigue', async () => {
    const mine = await seedReread(a, [2]);
    const theirs = await seedReread(b, [2]);
    const before = await everything(b);

    expect(await read(a, mine)).toEqual({ outcome: 'read' });

    expect(await shown(mine)).toEqual(
      ['antes p1 f2', 'antes p3 f1', 'antes p3 f2', 'corregido', 'nuevo p2 f1', 'nuevo p2 f2', 'nuevo p2 f3'].sort(),
    );
    const tables: Row[] = await db().import_tables.findMany({ where: { run_id: mine.id }, orderBy: { id: 'asc' } });
    expect(tables.map((t) => [t.table_key, t.status, t.target_key])).toEqual([
      ['p1', 'pending', 'products'],
      ['p3', 'pending', 'products'],
      ['ai-p2', 'pending', 'products'],
    ]);
    expect(await batchesOf(mine)).toEqual([expect.objectContaining({ pages: [2], status: 'saved', calls: 1 })]);
    expect((await runOf(mine)).ai_usage).toMatchObject({ total: 450, since_consent: 300 });
    expect(await everything(b)).toBe(before);

    // Read with the context of another store: it finds nothing to change.
    const calls = extract.mock.calls.length;
    await read(a, theirs).catch(() => undefined);
    expect(extract.mock.calls.length).toBe(calls);
    expect(await everything(b)).toBe(before);
  });

  it('la conexión cae a mitad del cambio de dos páginas: quedan las filas de antes en las dos, y se dice que no se releyeron', async () => {
    const run = await seedReread(a, [2, 3]);
    const before = await shown(run);
    const cut = cutTheChange(async () => {
      throw new Error('connection lost');
    });

    expect(await read(a, run)).toEqual({ outcome: 'read' });

    expect(cut).toHaveBeenCalledTimes(2);
    expect(await shown(run)).toEqual(before);
    expect((await db().import_tables.findMany({ where: { run_id: run.id } })).map((t: Row) => t.status)).toEqual(['pending', 'pending']);
    expect(await batchesOf(run)).toEqual([expect.objectContaining({ pages: [2, 3], status: 'failed', calls: 1 })]);
    expect((await runOf(run)).ai_usage.total).toBe(450);
  });

  it('el proceso muere a mitad del cambio: el barrido devuelve la importación a Revisar con las filas de antes, sin volver a pagar', async () => {
    const run = await seedReread(a, [2, 3]);
    const before = await shown(run);
    let dead!: () => void;
    const died = new Promise<void>((resolve) => (dead = resolve));
    cutTheChange(() => {
      dead();
      return new Promise<never>(() => undefined);
    });
    void read(a, run).catch(() => undefined);
    await died;
    jest.restoreAllMocks();
    // Half written: the new tables are there, next to the old ones.
    expect(await db().import_tables.count({ where: { run_id: run.id } })).toBe(4);

    await db().import_runs.update({
      where: { id: run.id },
      data: { updated_at: new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 60_000) },
    });
    await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);

    expect(await runOf(run)).toMatchObject({ status: 'ready', needs_input_reason: null, failure_code: null });
    expect(await shown(run)).toEqual(before);
    expect(await db().import_tables.count({ where: { run_id: run.id } })).toBe(2);
    expect(await batchesOf(run)).toEqual([expect.objectContaining({ pages: [2, 3], status: 'failed', calls: 1 })]);
    expect((await runOf(run)).ai_usage.total).toBe(450);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  /** u4-06 × u5-21: the sweep that queues lost analyses again meets a reread without its job. */
  it.each([
    ['antes de leer', 'queued', 0, 'failed', 300],
    ['con un lote en vuelo', 'asking', 1, 'failed', 300 + 9_000],
    ['en la entrega final', 'after_ai', 0, 'saved', 300],
  ] as const)(
    'u6-23: la relectura pierde su trabajo %s → vuelve a Revisar con sus filas y sus cambios, sin leer nada otra vez',
    async (_when, moment, asked, batch, total) => {
      const run = await seedReread(a, [2, 3]);
      const other = await seedReread(b, [2, 3]);
      const before = await shown(run);
      const theirs = await everything(b);
      if (moment === 'asking') {
        let dead!: () => void;
        const died = new Promise<void>((resolve) => (dead = resolve));
        extract.mockImplementation(() => {
          dead();
          return new Promise<never>(() => undefined);
        });
        void read(a, run).catch(() => undefined);
        await died;
      }
      if (moment === 'after_ai') {
        const [saved] = await batchesOf(run);
        await db().import_sources.updateMany({ where: { run_id: run.id }, data: { ai_batches: [{ ...saved, status: 'saved' }] } });
      }
      const silent = new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 60_000);
      await db().import_runs.update({ where: { id: run.id }, data: { updated_at: silent } });
      await Promise.all([pauses.sweepOrphans(), pauses.sweepOrphans()]);
      await pauses.sweepOrphans();

      expect(await runOf(run)).toMatchObject({ status: 'ready', needs_input_reason: null, failure_code: null, ai_usage: expect.objectContaining({ total }) });
      expect(await shown(run)).toEqual(before);
      expect(before).toContain('corregido');
      expect((await db().import_tables.findMany({ where: { run_id: run.id } })).map((t: Row) => t.status)).toEqual(['pending', 'pending']);
      expect((await batchesOf(run)).map((x) => x.status)).toEqual([batch]);
      expect(extract).toHaveBeenCalledTimes(asked);
      expect(enqueue).not.toHaveBeenCalled();
      // The other store's reading is not silent: nobody touches it.
      expect(await everything(b)).toBe(theirs);
      expect((await runOf(other)).status).toBe('analyzing');
    },
  );

  it('u5-34: no se puede devolver a Revisar y el proceso muere en el tercer intento → una sola alerta, y al arreglarse vuelve con sus filas', async () => {
    const run = await seedReread(a, [2, 3]);
    const other = await seedReread(b, [2, 3]);
    const before = await shown(run);
    const theirs = await everything(b);
    const down = () => Promise.reject(new Error('db down'));
    let dead!: () => void;
    const died = new Promise<void>((resolve) => (dead = resolve));
    const sweep = async (): Promise<void> => {
      const silent = new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 60_000);
      await db().import_runs.update({ where: { id: run.id }, data: { updated_at: silent } });
      await pauses.sweepOrphans();
    };

    // Twice the tables cannot be put back.
    restoreFault = down;
    await sweep();
    await sweep();
    expect(alerted).not.toHaveBeenCalled();

    // The third time the process dies there, before telling anybody.
    restoreFault = () => {
      dead();
      return new Promise<never>(() => undefined);
    };
    void sweep().catch(() => undefined);
    await died;
    expect(alerted).not.toHaveBeenCalled();

    // The next one tells it, and the ones after it do not repeat it.
    restoreFault = down;
    await sweep();
    expect(alerted).toHaveBeenCalledTimes(1);
    expect(alerted.mock.calls[0][0]).toMatchObject({ errorType: 'IMPORT_REREAD_NOT_CLOSED', storeId: a.store_id });
    expect(JSON.stringify(alerted.mock.calls)).not.toContain('antes p');
    await sweep();
    expect(alerted).toHaveBeenCalledTimes(1);
    expect((await runOf(run)).status).toBe('analyzing');

    restoreFault = null;
    await sweep();
    expect(await runOf(run)).toMatchObject({ status: 'ready', failure_code: null });
    expect(await shown(run)).toEqual(before);
    expect(alerted).toHaveBeenCalledTimes(1);
    expect(extract).not.toHaveBeenCalled();
    expect(await everything(b)).toBe(theirs);
    expect((await runOf(other)).status).toBe('analyzing');
  });
});
