/* eslint-disable @typescript-eslint/no-explicit-any */
// Outside the importer, and heavy to load: the bell and its e-mail.
jest.mock('../../notifications/notifications.module', () => ({
  NotificationsModule: class NotificationsModule {},
}));
// The stock writer and its queues: the analysis never writes stock (u6-25).
jest.mock('../../inventory/adjustments/inventory-adjustments.module', () => ({
  InventoryAdjustmentsModule: class InventoryAdjustmentsModule {},
}));

// The ledger and its queues: the accounts of the stock are asserted in u6-22.
jest.mock('../../accounting/accounting.module', () => ({
  AccountingModule: class AccountingModule {},
}));

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { ClassifierClientService } from '../../../../ai-engine/classifier/classifier-client.service';
import { AiExtractionService } from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import { DocumentPagesService } from '../../../../common/ai-ingest/documents/document-pages.service';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CustomersBulkImportHandler } from '../../bulk-import/handlers/customers-bulk-import.handler';
import { MembershipsBulkImportHandler } from '../../bulk-import/handlers/memberships-bulk-import.handler';
import { ProductsBulkImportHandler } from '../../bulk-import/handlers/products-bulk-import.handler';
import { SuppliersBulkImportHandler } from '../../bulk-import/handlers/suppliers-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { PartyImportTargetsRegistrar } from '../adapters/party/party-import-targets.registrar';
import { ProductsImportTargetsRegistrar } from '../adapters/products-import-targets.registrar';
import { PurchasesImportTargetsRegistrar } from '../adapters/purchases/purchases-import-targets.registrar';
import { AiConsentService } from '../ai/ai-consent.service';
import { ImportCascadePersistenceService } from '../classify/cascade/cascade-persistence.service';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { IMPORT_ANALYZE_AI_QUEUE, IMPORT_ANALYZE_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_RUN_ACTIVE_STATUSES } from '../contracts/imports-contract';
import { FULL_IMPORT_SCOPE, useImportScope } from '../contracts/testing/import-scope.testing';
import { PageRereadService } from '../extract/document/page-reread.service';
import { IMPORT_ARCHIVE_EXPORT_QUEUE } from '../archive/import-archive-export.service';
import { ImportsModule } from '../imports.module';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { stagingEditLease } from '../staging/import-run-access.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportAiTablesService } from './import-ai-tables.service';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS } from './ai-pause.service';
import { ImportAnalyzeAiProcessor } from './import-analyze-ai.processor';
import { ImportAnalyzeProcessor } from './import-analyze.processor';

/**
 * u4-09 · las tablas leídas con IA se clasifican o preguntan su módulo, como
 * una hoja de Excel (odd/tasks/importador-universal.md §3.3, §7.2, §7.6; R12).
 *
 * Como dueño que sube la factura de su proveedor en un PDF escaneado de 10
 * páginas, quiero que Revisar ya la muestre como compra o me pregunte una sola
 * vez a qué módulo va, para no elegirlo página por página.
 *
 * Pasos en pantalla: Compras → Importar → subir el PDF → aceptar la lectura
 * con IA → Revisar.
 *
 * The REAL `ImportsModule` and Postgres, by the real path: upload, fast lane,
 * `ai-read`, AI lane and hand back. Doubles, all outside the importer: S3
 * (memory), Redis, the queues, the PDF engine, the AI model and the external
 * classifier.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/analysis/import-ai-tables.postgres.spec.ts
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

type Row = Record<string, any>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const PERMISSIONS = [
  'store:imports:use',
  'store:products:create',
  'store:products:update',
  'store:customers:create',
  'store:customers:update',
  'store:purchase_orders:create',
];

/** Arbiters of the staging writes: they live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

const objects = new Map<string, Buffer>();
const s3 = {
  downloadFile: async (key: string) => {
    const found = objects.get(key);
    if (!found) throw new Error(`NoSuchKey ${key}`);
    return found;
  },
  putObjectEncrypted: async (key: string, body: Buffer) => {
    objects.set(key, body);
    return { versionId: 'v1' };
  },
  // «Importar» keeps the original first (D21, u6-01).
  copyObjectEncrypted: async (from: string, to: string) => {
    objects.set(to, objects.get(from) as Buffer);
    return { versionId: 'v1' };
  },
  downloadHead: async (key: string, length: number) => {
    const body = objects.get(key) as Buffer;
    return { body: body.subarray(0, length), size: body.length };
  },
  headObjectMeta: async (key: string) => {
    const found = objects.get(key);
    return found ? { contentLength: found.length, versionId: 'v1', serverSideEncryption: 'AES256' } : null;
  },
  hashObject: async (key: string) => {
    const found = objects.get(key) as Buffer;
    return { sha256: createHash('sha256').update(found).digest('hex'), size: found.length };
  },
};

/** A service outside the importer: any method answers `null`. */
const outside = (own: Row = {}): object =>
  new Proxy(own, {
    get: (target, method) =>
      method in target
        ? target[method as string]
        : typeof method === 'symbol' || method === 'then' || method.startsWith('on')
          ? undefined
          : async () => null,
  });

/** What the store pool was asked to charge, by dedup id. */
const charges: string[] = [];
/** Batches the pool lets through before it closes. */
let poolBatches = Infinity;
const aiPool = outside({
  getStatus: async () => ({ windows: [{ key: 'month', tokens_cap: 100_000_000, tokens_used: 0, resets_at: '2099-01-01T05:00:00.000Z' }] }),
  check: async () => (poolBatches-- > 0 ? { allowed: true } : { allowed: false, blockedBy: { key: 'month', resets_at: '2099-01-01T05:00:00.000Z' } }),
  consume: async (_store: number, _tokens: number, dedup: string) => void charges.push(dedup),
});

/** The external classifier: it answers nothing useful, and is charged. */
const askPayload = jest.fn();
const classifier = outside({ openBudget: async () => ({}), askPayload });

function mockOutside(token: unknown): object | undefined {
  if (typeof token !== 'function' || token === Object) return undefined;
  const { name } = token;
  if (name === 'ConfigService') return { get: () => undefined };
  if (name === 'AiPoolService') return aiPool;
  return outside();
}

const jobs: Record<string, Row[]> = {};
const queueOf = (name: string) => ({
  add: async (_name: string, data: Row) => {
    (jobs[name] ??= []).push(data);
    return { id: `${name}-${jobs[name].length}` };
  },
  getJob: async () => undefined,
  getJobs: async () => [],
});
const redis = { eval: async () => 1, zrem: async () => 1, get: async () => null, set: async () => 'OK', del: async () => 1 };

// ─── The PDF engine and the model ───────────────────────────────────────────

/** A scanned PDF: only its page count matters, the pages have no text. */
const scanned = (pages: number, tag = ''): Buffer => Buffer.from(`%PDF-1.4\n%pages=${pages}\n%${tag}\n%%EOF`);
const pagesOf = (file: Buffer): number => Number(/%pages=(\d+)/.exec(file.toString('latin1'))![1]);
const documents = {
  classifyPdfPages: async (file: Buffer) => ({
    page_count: pagesOf(file),
    pages: Array.from({ length: pagesOf(file) }, (_, i) => ({ page_number: i + 1, mode: 'image', text: '' })),
  }),
  openPdf: async (file: Buffer) => ({ close: async () => undefined, page_count: pagesOf(file) }),
  prepareForAi: async (_file: unknown, o: { pageRange: { from: number; to: number } }) => ({
    source: 'pdf',
    page_count: o.pageRange.to,
    unreadable_pages: [],
    page_range: o.pageRange,
    pages: Array.from({ length: o.pageRange.to - o.pageRange.from + 1 }, (_, i) => ({
      page_number: o.pageRange.from + i,
      mode: 'image',
      text: '',
      image: 'data:image/jpeg;base64,anBn',
    })),
  }),
};

interface Printed {
  headers: string[];
  rows?: (page: number) => (string | number)[][];
  /** Data printed on top of the page. */
  header?: [string, string][];
  kind?: string;
  /** The model finds nothing to copy in it. */
  no_table?: boolean;
}
const LINES = ['Código', 'Descripción', 'Cantidad', 'Valor unitario'];
const linesOf = (page: number) => [1, 2].map((n) => [`P${page}-${n}`, `Artículo ${page}.${n}`, 2, 1000]);
const invoice = (number: string): [string, string][] => [
  ['Factura No.', number],
  ['NIT', '900123456'],
  ['Proveedor', 'Distribuidora Andina'],
  ['Fecha', '2026-12-01'],
];
/** Columns the rules cannot place without knowing where the import came from. */
const UNCLEAR = ['Ref int', 'Desc art', 'Cant', 'Vlr pub'];
const unclear = (): Printed => ({ headers: UNCLEAR, header: invoice('FE-100') });
/** What the model reads on each page. */
let printed: (page: number) => Printed;
/** Pages of every call, in order. */
const asked: number[][] = [];
const extract = async (o: Row) => {
  const text = (o.messages.at(-1).content as Row[]).flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
  const pages = (/Páginas de este lote: ([\d, ]+)/.exec(text)?.[1] ?? '1').split(',').map(Number);
  asked.push(pages);
  return {
    data: {
      document_kind: printed(pages[0]).kind ?? 'invoice',
      document_header: pages.flatMap((page) => (printed(page).header ?? []).map(([key, value]) => ({ key, value, page }))),
      tables: pages
        .filter((page) => !printed(page).no_table)
        .map((page) => ({ page, headers: printed(page).headers, rows: (printed(page).rows ?? linesOf)(page) })),
      warnings: [],
    },
    usage: { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 },
  };
};

@Global()
@Module({
  providers: [
    StorePrismaService,
    { provide: S3Service, useValue: s3 },
    { provide: REDIS_CLIENT, useValue: redis },
    { provide: ClassifierClientService, useValue: classifier },
    ...[IMPORT_ANALYZE_QUEUE, IMPORT_ANALYZE_AI_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_ARCHIVE_EXPORT_QUEUE].map((name) => ({
      provide: getQueueToken(name),
      useValue: queueOf(name),
    })),
  ],
  exports: [
    StorePrismaService,
    S3Service,
    REDIS_CLIENT,
    ClassifierClientService,
    ...[IMPORT_ANALYZE_QUEUE, IMPORT_ANALYZE_AI_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_ARCHIVE_EXPORT_QUEUE].map((name) => getQueueToken(name)),
  ],
})
class OutsideModule {}

@Module({})
class NoQueuesModule {}

let sequence = 0;
const TAG = `${process.pid}${Date.now().toString(36)}`;

describeDestructiveE2E('u4-09 · las tablas leídas con IA tienen módulo o una tarjeta (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let a: SpecStore;
  let b: SpecStore;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      { ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: PERMISSIONS },
      fn,
    );

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `${label}-${TAG}-${++sequence}`.toLowerCase();
    const org = await db().organizations.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` },
    });
    const store = await db().stores.create({
      data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}` },
    });
    const user = await db().users.create({
      data: {
        organization_id: org.id,
        username: `owner-${tag}`,
        email: `owner-${tag}@harness.test`,
        first_name: 'Dueño',
        last_name: label,
        password: 'not-a-real-hash',
      },
    });
    return { organization_id: org.id, store_id: store.id, user_id: user.id };
  }


  // ─── The path of the person ───────────────────────────────────────────────

  const fast = (data: Row) =>
    app.get(ImportAnalyzeProcessor).process({ data, moveToDelayed: async () => undefined } as any, 'token');
  const slow = (data: Row) =>
    app
      .get(ImportAnalyzeAiProcessor)
      .process({ data, id: 'job', updateData: async () => undefined, moveToDelayed: async () => undefined } as any, 'token');
  const lastJob = (queue: string): Row => jobs[queue].at(-1)!;

  /** «Importar» one or more files from a module, and «Analizar». */
  async function upload(store: SpecStore, files: Record<string, Buffer>, module?: string): Promise<Row> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'uploaded', context: module ? { module } : {} },
    });
    for (const [file_name, body] of Object.entries(files)) {
      const sha256 = createHash('sha256').update(body).digest('hex');
      const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha256}`;
      objects.set(s3_key, body);
      const mime = file_name.endsWith('.pdf') ? 'application/pdf' : file_name.endsWith('.jpg') ? 'image/jpeg' : 'text/plain';
      await db().import_sources.create({
        data: { ...tenant, run_id: run.id, s3_key, sha256, file_name, mime, size_bytes: body.length, storage_status: 'stored' },
      });
    }
    await fast({
      run_id: run.id,
      public_id: run.public_id,
      ...store,
      roles: ['owner'],
      permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`,
      revision: 0,
      enqueued_at: new Date().toISOString(),
    });
    expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
    return run;
  }
  /** «Leer con IA»: the job is queued, nobody has read yet. */
  async function accept(store: SpecStore, run: Row): Promise<Row> {
    const { revision } = await runOf(run);
    await inStore(store, () => app.get(AiConsentService).read(run.public_id, { mode: 'all', revision }));
    return lastJob(IMPORT_ANALYZE_AI_QUEUE);
  }
  /** The AI lane and what it hands back. */
  async function finish(job: Row): Promise<void> {
    expect(await slow(job)).toEqual({ outcome: 'read' });
    await fast(lastJob(IMPORT_ANALYZE_QUEUE));
  }
  async function imported(store: SpecStore, files: Record<string, Buffer>, module?: string): Promise<Row> {
    const run = await upload(store, files, module);
    await finish(await accept(store, run));
    return run;
  }

  const runOf = (run: Row): Promise<Row> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  /** Tables read by the AI that are still in the import. */
  const tablesOf = async (run: Row): Promise<Row[]> =>
    ((await db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } })) as Row[]).filter(
      (t) => t.table_key.startsWith('ai-') && !t.decided_by?.replaced_by,
    );
  const table = async (run: Row, key: string): Promise<Row> => (await tablesOf(run)).find((t) => t.table_key === key)!;
  const cards = (run: Row, kind = 'target', status = 'open'): Promise<Row[]> =>
    db().import_decisions.findMany({ where: { run_id: run.id, kind, status }, orderBy: { id: 'asc' } });
  const rowsOf = (run: Row, tableId?: bigint): Promise<Row[]> =>
    db().import_staging_rows.findMany({ where: { run_id: run.id, ...(tableId ? { table_id: tableId } : {}) }, orderBy: { id: 'asc' } });
  const targetsOf = async (run: Row): Promise<(string | null)[]> => (await tablesOf(run)).map((t) => t.target_key);
  const fieldsOf = (t: Row): Row => Object.fromEntries((t.column_map as Row[]).map((c) => [c.header, c.field]));
  const review = (store: SpecStore, run: Row): Promise<Row> =>
    inStore(store, async () => app.get(ImportRunViewService).view((await runOf(run)) as any));
  const edit = <T>(store: SpecStore, run: Row, fn: (staging: ImportStagingService, revision: number) => Promise<T>) =>
    inStore(store, async () => fn(app.get(ImportStagingService), (await runOf(run)).revision));
  const answer = (store: SpecStore, run: Row, card: Row, value: string) =>
    edit(store, run, (s, revision) => s.decide(run.public_id, card.id, { revision, value }));
  /** Every row and table of a store, byte by byte. */
  const everything = async (store: SpecStore) =>
    JSON.stringify(
      [
        await db().import_staging_rows.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } }),
        await db().import_tables.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } }),
        await db().import_decisions.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } }),
      ],
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    );
  /** Every row was projected and validated with the columns of its table. */
  const expectValidated = async (run: Row) => {
    const counted = await tablesOf(run);
    for (const t of counted) {
      const rows = await rowsOf(run, t.id);
      expect(t.row_count).toBe(rows.length);
      if (t.target_key) expect(rows.filter((r) => r.status === 'pending')).toEqual([]);
    }
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const bull = (Reflect.getMetadata('imports', ImportsModule) as Row[]).find((m) => m.module?.name === 'BullModule')!;
    app = await Test.createTestingModule({
      imports: [OutsideModule, ImportsModule],
      // `BulkImportModule` registers these; the purchases one comes on with its phase.
      providers: [
        PartyImportTargetsRegistrar,
        ProductsImportTargetsRegistrar,
        PurchasesImportTargetsRegistrar,
        BulkColumnMapperService,
        CustomersBulkImportHandler,
        SuppliersBulkImportHandler,
        MembershipsBulkImportHandler,
        ProductsBulkImportHandler,
      ],
    })
      .overrideModule(bull as any)
      .useModule(NoQueuesModule)
      .overrideProvider(S3Service)
      .useValue(s3)
      .overrideProvider(DocumentPagesService)
      .useValue(documents)
      .overrideProvider(AiExtractionService)
      .useValue({ extractWithUsage: extract })
      .useMocker(mockOutside)
      .compile();
    await app.init();
    prisma = app.get(StorePrismaService);
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    a = await createStore('A');
    b = await createStore('B');
  });

  beforeEach(() => {
    poolBatches = Infinity;
    charges.length = 0;
    asked.length = 0;
    printed = () => ({ headers: LINES, header: invoice('FE-100') });
    askPayload.mockReset();
    askPayload.mockResolvedValue({
      answers: {},
      reason: 'invalid_response',
      usage: { requests: 1, prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      latency_ms: 1,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db().import_runs.updateMany({
      where: { store_id: { in: [a.store_id, b.store_id] }, status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] } },
      data: { status: 'cancelled' },
    });
  });

  afterAll(async () => {
    if (!app) return;
    const store_id = { in: [a, b].filter(Boolean).map((s) => s.store_id) };
    for (const model of ['import_decisions', 'import_staging_rows', 'import_tables', 'import_sources', 'import_runs']) {
      await db()[model].deleteMany({ where: { store_id } });
    }
    await app.close();
  });

  describe('sin clasificador externo', () => {
    // As it is today: the external classifier stays off.
    useImportScope({ ...FULL_IMPORT_SCOPE, classifier: false }, 'all');

    it.each([1, 5, 10])('una factura escaneada de %i páginas desde Compras: todas quedan como compra, sin preguntar', async (pages) => {
      const run = await imported(a, { 'factura.pdf': scanned(pages) }, 'purchase_orders');

      const tables = await tablesOf(run);
      expect(tables.map((t) => t.table_key)).toEqual(Array.from({ length: pages }, (_, i) => `ai-p${i + 1}`));
      expect(new Set(tables.map((t) => t.target_key))).toEqual(new Set(['purchase_orders']));
      for (const t of tables) expect(fieldsOf(t)).toEqual({ Código: 'sku', Descripción: 'name', Cantidad: 'quantity', 'Valor unitario': 'unit_cost' });
      expect((await cards(run)).length).toBe(0);
      expect((await rowsOf(run)).length).toBe(pages * 2);
      await expectValidated(run);
      const view = await review(a, run);
      expect(view.tables.every((t: Row) => t.target === 'purchase_orders')).toBe(true);
      expect(askPayload).not.toHaveBeenCalled();
    });

    it('sin contexto y con columnas ambiguas: una sola tarjeta, y responderla resuelve todas las páginas', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(5) });

      expect(await targetsOf(run)).toEqual([null, null, null, null, null]);
      const [card, ...more] = await cards(run);
      expect(more.length).toBe(0);
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });

      await answer(a, run, card, 'purchase_orders');

      expect(await targetsOf(run)).toEqual(Array(5).fill('purchase_orders'));
      expect((await cards(run)).length).toBe(0);
      for (const t of await tablesOf(run)) {
        expect(fieldsOf(t)).toMatchObject({ Cant: 'quantity' });
        expect(t.decided_by.target).toMatchObject({ key: 'purchase_orders', decided_by: 'user' });
      }
      await expectValidated(run);
      expect((await rowsOf(run)).every((r) => Number(r.data?.quantity) === 2)).toBe(true);
    });

    it('responder desde otra página (Cambiar) vale igual para todas', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      const third = await table(run, 'ai-p3');

      await edit(a, run, (s, revision) => s.moveTable(run.public_id, third.id, { revision, target_key: 'products' }));

      expect(await targetsOf(run)).toEqual(Array(4).fill('products'));
      expect((await cards(run)).length).toBe(0);
    });

    it('la respuesta no toca la página que la persona dejó por fuera ni la que corrigió: esa pregunta aparte', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      const [second, third] = [await table(run, 'ai-p2'), await table(run, 'ai-p3')];
      await edit(a, run, (s, revision) => s.moveTable(run.public_id, second.id, { revision, target_key: null }));
      const [row] = await rowsOf(run, third.id);
      await edit(a, run, (s, revision) => s.editRow(run.public_id, third.id, row.row_ref, { revision, cells: { '1': 'Corregido' } }));
      const [card, ...more] = await cards(run);
      expect(more.length).toBe(0);

      await answer(a, run, card, 'purchase_orders');

      expect(await targetsOf(run)).toEqual(['purchase_orders', null, null, 'purchase_orders']);
      expect((await table(run, 'ai-p2')).status).toBe('skipped');
      expect((await rowsOf(run, third.id))[0].raw.edits).toEqual({ '1': 'Corregido' });
      const left = await cards(run);
      expect(left.map((c) => String(c.table_id))).toEqual([String(third.id)]);

      await answer(a, run, left[0], 'products');
      expect(await targetsOf(run)).toEqual(['purchase_orders', null, 'products', 'purchase_orders']);
      expect((await cards(run)).length).toBe(0);
    });

    it('páginas ya leídas que no coinciden y otras que se leen después: la pregunta que queda abierta vale para ellas', async () => {
      printed = unclear;
      poolBatches = 2;
      const run = await upload(a, { 'factura.pdf': scanned(6) });
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });
      const [second, fourth] = [await table(run, 'ai-p2'), await table(run, 'ai-p4')];
      const [row] = await rowsOf(run, second.id);
      await edit(a, run, (s, revision) => s.editRow(run.public_id, second.id, row.row_ref, { revision, cells: { '1': 'Corregido' } }));
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', null, 'purchase_orders', 'purchase_orders']);
      await edit(a, run, (s, revision) => s.moveTable(run.public_id, fourth.id, { revision, target_key: 'products' }));

      poolBatches = Infinity;
      const paused = await runOf(run);
      await inStore(a, () => app.get(AiPauseService).resumeNow(paused as never, paused.revision));
      await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));

      expect((await targetsOf(run)).slice(4)).toEqual([null, null]);
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      const [card, ...more] = await cards(run);
      expect(more.length).toBe(0);
      await answer(a, run, card, 'purchase_orders');

      const all = await targetsOf(run);
      expect(all).toEqual(['purchase_orders', 'purchase_orders', 'purchase_orders', 'products', 'purchase_orders', 'purchase_orders']);
      expect((await cards(run)).length).toBe(0);
      await expectValidated(run);
    });

    it('cambiar el número de factura de una página: lo que pasa a otra factura vuelve a preguntar, nada queda callado', async () => {
      printed = (page) => ({ headers: UNCLEAR, header: page === 1 ? invoice('FE-100') : [] });
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      expect((await cards(run)).length).toBe(1);
      const third = await table(run, 'ai-p3');

      await edit(a, run, (s, revision) => s.setHeader(run.public_id, third.id, { revision, fields: { invoice_number: { value: 'FE-200' } } }));

      const open = await cards(run);
      expect(open.map((c) => String(c.table_id))).toEqual([String((await table(run, 'ai-p1')).id), String(third.id)]);
      await answer(a, run, open[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders', null, null]);
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      await answer(a, run, open[1], 'products');
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders', 'products', 'products']);
    });

    it('«No importar» en la tarjeta deja por fuera todo el documento con una sola respuesta', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      const [card] = await cards(run);
      expect(card.options.map((o: Row) => o.value)).toContain('skip');

      await answer(a, run, card, 'skip');

      expect((await tablesOf(run)).map((t) => t.status)).toEqual(Array(4).fill('skipped'));
      expect((await cards(run)).length).toBe(0);
    });

    it('la tarjeta de una columna también vale para todas las páginas', async () => {
      printed = () => ({ headers: ['Código', 'Descripción', 'Cantidad', 'Zeta equis'], header: invoice('FE-100') });
      const run = await imported(a, { 'factura.pdf': scanned(3) }, 'purchase_orders');
      const [card, ...more] = await cards(run, 'column');
      expect(card).toBeDefined();
      expect(more.length).toBe(0);

      await answer(a, run, card, 'unit_cost');

      for (const t of await tablesOf(run)) expect(fieldsOf(t)).toMatchObject({ Cantidad: 'quantity', 'Zeta equis': 'unit_cost' });
      expect((await cards(run, 'column')).length).toBe(0);
      await expectValidated(run);
    });

    it('«Escribir a mano» la página que tenía la tarjeta: otra página hace la pregunta', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(3) });
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      const first = await table(run, 'ai-p1');
      await edit(a, run, (s, revision) => s.createManualTable(run.public_id, { revision, target_key: 'purchase_orders', source_id: source.id, page: 1 }));
      const open = await cards(run);
      expect(open.length).toBe(1);
      const left = (await rowsOf(run, first.id)).length ? ['ai-p1', 'ai-p2', 'ai-p3'] : ['ai-p2', 'ai-p3'];
      await answer(a, run, open[0], 'purchase_orders');
      for (const key of left) expect((await table(run, key)).target_key).toBe('purchase_orders');
      expect((await cards(run)).length).toBe(0);
    });

    it('páginas que no repiten los títulos preguntan aparte: por su posición nadie sabe que son las mismas columnas', async () => {
      printed = (page) => ({ headers: page === 1 ? UNCLEAR : ['', '', '', ''], header: page === 1 ? invoice('FE-100') : [] });
      const run = await imported(a, { 'factura.pdf': scanned(3) });
      const open = await cards(run);
      expect(open.length).toBe(2);
      await answer(a, run, open[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', null, null]);
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      await answer(a, run, open[1], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(Array(3).fill('purchase_orders'));
    });

    it.each([
      ['títulos vacíos', (n: number) => Array(n).fill('') as string[]],
      ['sin lista de títulos', () => [] as string[]],
    ])('páginas sin títulos (%s): con 3 y 5 columnas son dos preguntas; con 3 y 3, una (u5-46)', async (_name, titles) => {
      const items = (page: number) => [1, 2].map((n) => [`P${page}-${n}`, `Artículo ${page}.${n}`, 'Bodega']);
      const people = () => [['Ana', 'Pérez', 'Calle', 'Norte', 'Sí'], ['Luis', 'Rojas', 'Carrera', 'Sur', 'No']];
      printed = (page) => (page === 1 ? { headers: titles(3), rows: items, kind: 'list' } : { headers: titles(5), rows: people, kind: 'list' });
      const run = await imported(a, { 'mixto.pdf': scanned(2) });
      const open = await cards(run);
      expect(open.map((c) => String(c.table_id))).toEqual((await tablesOf(run)).map((t) => String(t.id)));
      expect(open).toHaveLength(2);
      const theirs = await everything(b);

      await answer(a, run, open[0], 'products');

      expect(await targetsOf(run)).toEqual(['products', null]);
      expect((await cards(run)).map((c) => String(c.id))).toEqual([String(open[1].id)]);
      expect((await tablesOf(run)).map((t) => t.column_map.length)).toEqual([3, 5]);
      expect(await everything(b)).toBe(theirs);

      printed = () => ({ headers: titles(3), rows: items, kind: 'list' });
      const same = await imported(a, { 'lista.pdf': scanned(2, 'same') });
      const [card, ...more] = await cards(same);
      expect(more).toHaveLength(0);
      await answer(a, same, card, 'products');
      expect(await targetsOf(same)).toEqual(['products', 'products']);
    });

    it('títulos solo en la página 1 y la IA inventa otros en cada una de las demás: una pregunta por página (lo que pasa hoy)', async () => {
      const invented: Record<number, string[]> = { 1: UNCLEAR, 2: ['Ítem', 'Detalle', 'Unds', 'Importe x'], 3: ['Clave', 'Glosa', 'Nro', 'Monto y'] };
      printed = (page) => ({ headers: invented[page], header: page === 1 ? invoice('FE-100') : [] });
      const run = await imported(a, { 'factura.pdf': scanned(3) });

      expect((await cards(run)).map((c) => String(c.table_id))).toEqual((await tablesOf(run)).map((t) => String(t.id)));
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', null, null]);
      expect(await cards(run)).toHaveLength(2);
    });

    it('una página con su propia tarjeta no cambia de módulo al reanudar: la responde la persona (u5-46)', async () => {
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      printed = unclear;
      poolBatches = 2;
      const run = await upload(a, { 'factura.pdf': scanned(6) });
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });
      const second = await table(run, 'ai-p2');
      const [row] = await rowsOf(run, second.id);
      await edit(a, run, (s, revision) => s.editRow(run.public_id, second.id, row.row_ref, { revision, cells: { '1': 'Corregido' } }));
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', null, 'purchase_orders', 'purchase_orders']);
      const [own, ...more] = await cards(run);
      expect([String(own.table_id), more.length]).toEqual([String(second.id), 0]);

      cascade.mockRestore();
      poolBatches = Infinity;
      const paused = await runOf(run);
      await inStore(a, () => app.get(AiPauseService).resumeNow(paused as never, paused.revision));
      await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));

      expect(await targetsOf(run)).toEqual(['purchase_orders', null, 'purchase_orders', 'purchase_orders', 'purchase_orders', 'purchase_orders']);
      expect((await cards(run)).map((c) => String(c.id))).toEqual([String(own.id)]);
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      await answer(a, run, own, 'products');
      expect((await targetsOf(run))[1]).toBe('products');
      expect(await cards(run)).toHaveLength(0);
    });

    it('dos proveedores en un PDF, sin número ni total: dos preguntas; una factura con el NIT solo en la primera página, una (u5-46)', async () => {
      const nits: Record<number, string> = { 1: '900123456', 2: '900123456', 3: '901999888', 4: '901999888' };
      printed = (page) => ({ headers: UNCLEAR, header: [['NIT', nits[page]]] });
      const run = await imported(a, { 'facturas.pdf': scanned(4) });
      const open = await cards(run);
      expect(open).toHaveLength(2);
      await answer(a, run, open[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders', null, null]);

      printed = (page) => ({ headers: UNCLEAR, header: page === 1 ? [['NIT', nits[1]]] : [] });
      const one = await imported(b, { 'factura.pdf': scanned(4) });
      const [card, ...more] = await cards(one);
      expect(more).toHaveLength(0);
      await answer(b, one, card, 'purchase_orders');
      expect(await targetsOf(one)).toEqual(Array(4).fill('purchase_orders'));
    });

    it('el lector muere escribiendo un lote: el total no cuenta las filas que se borran, tampoco con «Seguir sin IA» (u5-46)', async () => {
      // Each page adds up to 4.000: the first two are the whole invoice.
      printed = (page) => ({ headers: LINES, header: page === 1 ? [...invoice('FE-100'), ['Total', '8.000']] : [] });
      const theirs = await imported(b, { 'factura.pdf': scanned(2) }, 'purchase_orders');
      const before = await everything(b);
      const run = await upload(a, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      const job = await accept(a, run);
      const writer = app.get(ImportStagingWriterService);
      const write = writer.writeRows.bind(writer);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      const spy = jest.spyOn(writer, 'writeRows').mockImplementation(((...args: Parameters<ImportStagingWriterService['writeRows']>) => {
        if (args[1].table_key !== 'ai-p4') return write(...args);
        dead();
        return new Promise(() => undefined);
      }) as never);
      void slow(job).catch(() => undefined);
      await died;
      spy.mockRestore();
      expect(await rowsOf(run)).toHaveLength(6);

      await app.get(AiPauseService).sweepOrphans(new Date(Date.now() + IMPORT_AI_ORPHAN_SILENCE_MS + 60_000));

      const expectWhole = async () => {
        expect(await rowsOf(run)).toHaveLength(4);
        for (const t of await tablesOf(run)) expect(t.document_header.check.total).toMatchObject({ balanced: true, printed: 8000, lines: 8000, line_count: 4 });
        expect(await cards(run, 'document_total')).toHaveLength(0);
        await expectValidated(run);
      };
      const back = await runOf(run);
      expect(back).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(back.context.edit_lease).toBeUndefined();
      expect(stagingEditLease(back as never)).toBeNull();
      await expectWhole();
      await inStore(a, () => app.get(AiConsentService).read(run.public_id, { mode: 'skip', revision: back.revision }));
      await expectWhole();
      expect((await runOf(run)).status).toBe('ready');
      expect(await everything(b)).toBe(before);
      expect((await runOf(theirs)).status).toBe('ready');
    });

    it('la lectura para por el tope de gasto aceptado: lo leído ya tiene módulo', async () => {
      const run = await upload(a, { 'factura.pdf': scanned(6) }, 'purchase_orders');
      const job = await accept(a, run);
      const { ai_consent } = await runOf(run);
      const pages: Row[] = ai_consent.estimate.by_source[0].pages;
      const two = pages.slice(0, 2).reduce((sum, p) => sum + p.tokens, 0);
      await db().import_runs.update({
        where: { id: run.id },
        data: { ai_consent: { ...ai_consent, accepted_estimate: { ...ai_consent.accepted_estimate, tokens_with_margin: two } } },
      });

      expect(await slow(job)).toEqual({ outcome: 'paused' });

      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders']);
      await expectValidated(run);
    });

    it('si clasificar falla, la pausa queda registrada y lo leído pregunta; al terminar, igual', async () => {
      jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      poolBatches = 1;
      const run = await upload(a, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect((await cards(run)).length).toBe(1);

      poolBatches = Infinity;
      const whole = await imported(b, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      expect(await runOf(whole)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      const [card, ...more] = await cards(whole);
      expect(more.length).toBe(0);
      await answer(b, whole, card, 'purchase_orders');
      expect(await targetsOf(whole)).toEqual(Array(4).fill('purchase_orders'));
      await expectValidated(whole);
    });

    it('dejar por fuera la página que tenía la tarjeta: la pregunta pasa a otra, no se pierde', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(3) });
      const [card] = await cards(run);

      await edit(a, run, (s, revision) => s.moveTable(run.public_id, card.table_id, { revision, target_key: null }));

      const [next, ...more] = await cards(run);
      expect(more.length).toBe(0);
      expect(String(next.table_id)).not.toBe(String(card.table_id));
      expect((await runOf(run)).status).toBe('needs_input');
      await answer(a, run, next, 'purchase_orders');
      expect((await targetsOf(run)).filter(Boolean)).toHaveLength(2);
    });

    it('excluir las páginas que tenían la tarjeta: la pregunta pasa a una de las que quedan', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });

      await edit(a, run, (s, revision) => s.excludePages(run.public_id, source.id, { revision, pages: [1, 2] }));

      const [card, ...more] = await cards(run);
      expect(more.length).toBe(0);
      expect(String(card.table_id)).toBe(String((await table(run, 'ai-p3')).id));
      await answer(a, run, card, 'purchase_orders');
      expect((await targetsOf(run)).slice(2)).toEqual(['purchase_orders', 'purchase_orders']);
      expect((await cards(run)).length).toBe(0);
    });

    it('dos facturas distintas en un PDF: cada una pregunta lo suyo y la respuesta de una no llega a la otra', async () => {
      printed = (page) => ({ headers: UNCLEAR, header: invoice(page <= 2 ? 'FE-100' : 'FE-200') });
      const run = await imported(a, { 'facturas.pdf': scanned(4) });

      const open = await cards(run);
      expect(open.length).toBe(2);
      const keys = new Map((await tablesOf(run)).map((t) => [t.id, t.table_key]));
      expect(open.map((c) => keys.get(c.table_id))).toEqual(['ai-p1', 'ai-p3']);

      await answer(a, run, open[0], 'purchase_orders');

      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders', null, null]);
      expect((await cards(run)).length).toBe(1);
      await answer(a, run, (await cards(run))[0], 'products');
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders', 'products', 'products']);
    });

    it('tablas con otras columnas en el mismo PDF se deciden aparte', async () => {
      printed = (page) => (page < 3 ? { headers: UNCLEAR, kind: 'list' } : { headers: ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo'], rows: () => [['Ana', 'Pérez', 'CC', '1020304050', 'ana@correo.test']], kind: 'list' });
      const run = await imported(a, { 'mixto.pdf': scanned(4) });

      expect((await targetsOf(run)).slice(2)).toEqual(['customers', 'customers']);
      expect((await cards(run)).length).toBe(1);
    });

    it('una lista de personas con cédula y celular pregunta: nadie leyó si la página decía «EMPLEADOS» (u5-54)', async () => {
      printed = () => ({ headers: ['Nombre', 'Cédula', 'Celular'], rows: () => [['Ana Prueba', '1090000900', '3005550090'], ['Luis Prueba', '52123456', '3005550091']], kind: 'list' });
      const run = await imported(a, { 'documento.pdf': scanned(1) });

      expect(await targetsOf(run)).toEqual([null]);
      expect((await cards(run)).length).toBe(1);
    });

    it('una foto y un texto libre: igual, con módulo o con su tarjeta', async () => {
      const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
      const text = Buffer.from('Pedido de la semana al proveedor: dos cajas del articulo uno a mil pesos cada una y otras dos del articulo dos.');
      const known = await imported(a, { 'factura.jpg': photo, 'pedido.txt': text }, 'purchase_orders');
      expect(await targetsOf(known)).toEqual(['purchase_orders', 'purchase_orders']);
      await expectValidated(known);

      printed = unclear;
      const unknown = await imported(b, { 'factura.jpg': photo, 'pedido.txt': text });
      expect(await targetsOf(unknown)).toEqual([null, null]);
      // One per file: the answer of a photo says nothing of a text.
      expect((await cards(unknown)).map((c) => String(c.table_id))).toEqual((await tablesOf(unknown)).map((t) => String(t.id)));
    });

    it('la lectura se corta a mitad por el saldo: lo leído ya tiene módulo, y «Continuar con lo leído» no deja nada callado', async () => {
      poolBatches = 1;
      const run = await upload(a, { 'factura.pdf': scanned(6) }, 'purchase_orders');
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });

      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders']);
      await expectValidated(run);

      const { revision } = await runOf(run);
      await inStore(a, () => app.get(AiConsentService).read(run.public_id, { mode: 'skip', revision }));
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders']);
    });

    it('cortada a mitad sin saber el módulo: una tarjeta, y las páginas que se leen después siguen la misma pregunta', async () => {
      printed = unclear;
      poolBatches = 1;
      const run = await upload(a, { 'factura.pdf': scanned(6) });
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });
      const [card, ...more] = await cards(run);
      expect(card).toBeDefined();
      expect(more.length).toBe(0);

      poolBatches = Infinity;
      const row = await runOf(run);
      await inStore(a, () => app.get(AiPauseService).resumeNow(row as never, row.revision));
      await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));

      expect((await tablesOf(run)).length).toBe(6);
      expect((await cards(run)).map((c) => String(c.id))).toEqual([String(card.id)]);
      await answer(a, run, card, 'purchase_orders');
      expect(await targetsOf(run)).toEqual(Array(6).fill('purchase_orders'));
    });

    it('el proceso muere con un lote en vuelo: lo que ya estaba leído queda clasificado al volver a la tarjeta de la IA', async () => {
      const run = await upload(a, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      const job = await accept(a, run);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      const model = app.get(AiExtractionService) as any;
      let calls = 0;
      jest.spyOn(model, 'extractWithUsage').mockImplementation(((o: Row) => {
        if (++calls === 1) return extract(o);
        dead();
        return new Promise(() => undefined);
      }) as never);
      void slow(job).catch(() => undefined);
      await died;

      await app.get(AiPauseService).sweepOrphans(new Date(Date.now() + IMPORT_AI_ORPHAN_SILENCE_MS + 60_000));

      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(await targetsOf(run)).toEqual(['purchase_orders', 'purchase_orders']);
      const { revision } = await runOf(run);
      await inStore(a, () => app.get(AiConsentService).read(run.public_id, { mode: 'skip', revision }));
      await expectValidated(run);
    });

    it('volver a leer una página ya respondida conserva la respuesta y no la clasifica otra vez', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run');
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      const { revision } = await runOf(run);

      await inStore(a, () =>
        app.get(PageRereadService).reread(run.public_id, { revision, confirm_replace: true, pages: [{ source_id: source.id, n: 3 }] } as never),
      );
      await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));

      expect(cascade).not.toHaveBeenCalled();
      const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
      expect(live.length).toBe(4);
      expect(live.map((t) => t.target_key)).toEqual(Array(4).fill('purchase_orders'));
      expect((await cards(run)).length).toBe(0);
    });

    it('volver a leer una página mientras el grupo espera respuesta: sigue siendo una sola tarjeta', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(4) });
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      expect((await cards(run)).length).toBe(1);
      for (const n of [1, 3]) {
        const { revision } = await runOf(run);
        await inStore(a, () =>
          app.get(PageRereadService).reread(run.public_id, { revision, confirm_replace: true, pages: [{ source_id: source.id, n }] } as never),
        );
        await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));
        expect((await cards(run)).length).toBe(1);
      }
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect((await tablesOf(run)).filter((t) => t.status !== 'skipped').map((t) => t.target_key)).toEqual(Array(4).fill('purchase_orders'));
    });

    /** «Volver a leer» those pages: the job is queued, nobody has read yet. */
    const askAgain = async (store: SpecStore, run: Row, ...pages: number[]): Promise<Row> => {
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      const { revision } = await runOf(run);
      await inStore(store, () =>
        app.get(PageRereadService).reread(run.public_id, { revision, confirm_replace: true, pages: pages.map((n) => ({ source_id: source.id, n })) } as never),
      );
      return lastJob(IMPORT_ANALYZE_AI_QUEUE);
    };
    /** «Volver a leer» one page, until the import is back. */
    const reread = async (store: SpecStore, run: Row, n: number) => finish(await askAgain(store, run, n));

    it('dejar por fuera TODA una factura sin módulo retira su pregunta: la otra se responde y se puede cargar; si vuelve a tener filas, pregunta una vez; dos tiendas (u5-43)', async () => {
      printed = (page) => ({ headers: UNCLEAR, header: invoice(page <= 2 ? 'FE-100' : 'FE-200') });
      const theirs = await imported(b, { 'facturas.pdf': scanned(4) });
      const before = await everything(b);
      const run = await imported(a, { 'facturas.pdf': scanned(4) });
      expect(await cards(run)).toHaveLength(2);
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });

      await edit(a, run, (s, revision) => s.excludePages(run.public_id, source.id, { revision, pages: [3, 4] }));

      const [card, ...more] = await cards(run);
      expect(more).toHaveLength(0);
      expect(String(card.table_id)).toBe(String((await table(run, 'ai-p1')).id));
      await answer(a, run, card, 'products');
      expect(await cards(run)).toHaveLength(0);
      expect(await cards(run, 'target', 'obsolete')).toHaveLength(1);
      for (const key of ['ai-p1', 'ai-p2']) {
        const { id } = await table(run, key);
        for (const [column, field] of [['0', 'sku'], ['1', 'name'], ['3', 'base_price']]) {
          await edit(a, run, (s, revision) => s.setColumn(run.public_id, id, column, { revision, field }));
        }
      }
      const seen = await review(a, run);
      expect({ status: seen.status, can_confirm: seen.can_confirm, asks: seen.decisions.filter((d: Row) => d.status === 'open').map((d: Row) => d.kind) }).toEqual({ status: 'ready', can_confirm: true, asks: [] });

      // The person writes in the pages that were left out: they load again, and ask once.
      for (const key of ['ai-p3', 'ai-p4']) {
        const { id } = await table(run, key);
        await edit(a, run, (s, revision) => s.addRows(run.public_id, id, { revision, count: 1 }));
        expect(await cards(run)).toHaveLength(1);
      }
      expect((await runOf(run)).status).toBe('needs_input');
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect(await targetsOf(run)).toEqual(['products', 'products', 'purchase_orders', 'purchase_orders']);
      expect(await cards(run)).toHaveLength(0);
      expect(await everything(b)).toBe(before);
      expect(await cards(theirs)).toHaveLength(2);
    });

    it('una página que no dejó tabla y ahora sí la trae, desde Compras: queda como compra, sin preguntar y clasificada una sola vez; dos tiendas (u5-43)', async () => {
      const people: Printed = { headers: ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo'], rows: () => [['Ana', 'Pérez', 'CC', '1020304050', 'ana@correo.test']], kind: 'list' };
      const invoiced: Printed = { headers: LINES, header: invoice('FE-100') };
      printed = (page) => (page === 1 ? people : { headers: [], no_table: true });
      const theirs = await imported(b, { 'mixto.pdf': scanned(2) }, 'purchase_orders');
      const before = await everything(b);
      const run = await imported(a, { 'mixto.pdf': scanned(2) }, 'purchase_orders');
      expect((await tablesOf(run)).map((t) => t.table_key)).toEqual(['ai-p1']);
      const first = await table(run, 'ai-p1');
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run');

      printed = (page) => (page === 1 ? people : invoiced);
      await reread(a, run, 2);

      expect(cascade).toHaveBeenCalledTimes(1);
      expect(await table(run, 'ai-p2')).toMatchObject({ target_key: 'purchase_orders', row_count: 2 });
      expect(await cards(run)).toHaveLength((await targetsOf(run)).includes(null) ? 1 : 0);
      expect((await cards(run)).map((c) => String(c.table_id))).not.toContain(String((await table(run, 'ai-p2')).id));
      expect(await table(run, 'ai-p1')).toMatchObject({ id: first.id, target_key: first.target_key });
      await expectValidated(run);

      // Read once more, with its module: neither the cascade nor its charge again.
      await reread(a, run, 2);
      expect(cascade).toHaveBeenCalledTimes(1);
      const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
      expect(live.map((t) => t.target_key)).toEqual([first.target_key, 'purchase_orders']);
      expect(await everything(b)).toBe(before);
      expect(await targetsOf(theirs)).toHaveLength(1);
    });

    it('volver a leer las páginas de una pregunta que sigue abierta no las clasifica otra vez (u5-43)', async () => {
      printed = unclear;
      const run = await imported(a, { 'factura.pdf': scanned(2) });
      expect(await cards(run)).toHaveLength(1);
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run');
      for (const n of [1, 2]) await reread(a, run, n);
      expect(cascade).not.toHaveBeenCalled();
      expect(await cards(run)).toHaveLength(1);
    });

    it('excluir las páginas retira su pregunta; al volver a leerlas preguntan una sola vez y no se clasifican otra vez; dos tiendas (u5-43)', async () => {
      printed = unclear;
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      const theirs = await imported(b, { 'factura.pdf': scanned(2) });
      const before = await everything(b);
      const run = await imported(a, { 'factura.pdf': scanned(2) });
      expect(await cards(run)).toHaveLength(1);
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      await edit(a, run, (s, revision) => s.excludePages(run.public_id, source.id, { revision, pages: [1, 2] }));
      expect(await cards(run)).toHaveLength(0);
      expect(await cards(run, 'target', 'obsolete')).toHaveLength(1);

      // Today nobody can ask for a page that was left out; its mark goes, so the reader does get it.
      await expect(reread(a, run, 2)).rejects.toMatchObject({ errorCode: 'IMPORT_AI_RANGE_INVALID' });
      const { ai_batches } = await db().import_sources.findUniqueOrThrow({ where: { id: source.id } });
      await db().import_sources.update({ where: { id: source.id }, data: { ai_batches: ai_batches.filter((b: Row) => b.status !== 'excluded') } });
      cascade.mockClear();
      // The question was over the page 1: the 2 never had one of its own.
      for (const n of [2, 1]) {
        await reread(a, run, n);
        expect(await cards(run)).toHaveLength(1);
      }

      expect(cascade).not.toHaveBeenCalled();
      expect((await rowsOf(run)).length).toBe(4);
      await answer(a, run, (await cards(run))[0], 'purchase_orders');
      expect((await tablesOf(run)).filter((t) => t.status !== 'skipped').map((t) => t.target_key)).toEqual(['purchase_orders', 'purchase_orders']);
      expect(await everything(b)).toBe(before);
      expect(await cards(theirs)).toHaveLength(1);
    });

    it('al leer una página nueva, la factura que se dejó por fuera, ya sin filas, no se manda a clasificar (u5-43)', async () => {
      printed = (page) => (page === 3 ? { headers: [], no_table: true } : { headers: UNCLEAR, header: invoice('FE-100') });
      const failing = jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      const run = await imported(a, { 'facturas.pdf': scanned(3) });
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      await edit(a, run, (s, revision) => s.excludePages(run.public_id, source.id, { revision, pages: [1, 2] }));
      failing.mockRestore();
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run');

      printed = () => ({ headers: UNCLEAR, header: invoice('FE-200') });
      await reread(a, run, 3);

      expect(cascade.mock.calls.map(([input]) => input.tables.map((t) => t.table_key))).toEqual([['ai-p3']]);
    });

    it('«Seguir sin IA» quita la página a medias que tenía la única pregunta: las que quedan preguntan; dos tiendas (u5-43)', async () => {
      jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      const theirs = await imported(b, { 'factura.pdf': scanned(2) }, 'purchase_orders');
      const before = await everything(b);
      poolBatches = 1;
      const run = await upload(a, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      expect(await slow(await accept(a, run))).toEqual({ outcome: 'paused' });
      const [card] = await cards(run);
      expect(String(card.table_id)).toBe(String((await table(run, 'ai-p1')).id));
      // Its page still had a part to be read.
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      await db().import_sources.update({ where: { id: source.id }, data: { pages_pending: [1, ...source.pages_pending] } });

      const { revision } = await runOf(run);
      await inStore(a, () => app.get(AiConsentService).read(run.public_id, { mode: 'skip', revision }));

      const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
      expect(live.map((t) => t.table_key)).toEqual(['ai-p2']);
      const [next, ...more] = await cards(run);
      expect(more).toHaveLength(0);
      expect(String(next.table_id)).toBe(String(live[0].id));
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      await answer(a, run, next, 'purchase_orders');
      expect((await table(run, 'ai-p2')).target_key).toBe('purchase_orders');
      expect(await everything(b)).toBe(before);
      expect(await cards(theirs)).toHaveLength(1);
    });

    it.each(['el proceso muere', 'la base falla'])('%s entre quitar la página a medias y volver a comprobar: «Seguir sin IA» compara el total solo con lo que quedó; dos tiendas (u5-43)', async (what) => {
      printed = (page) => ({ headers: LINES, header: page === 1 ? [...invoice('FE-100'), ['Total', '8.000']] : [] });
      await imported(b, { 'factura.pdf': scanned(2) }, 'purchase_orders');
      const before = await everything(b);
      const run = await upload(a, { 'factura.pdf': scanned(4) }, 'purchase_orders');
      const job = await accept(a, run);
      const writer = app.get(ImportStagingWriterService);
      const write = writer.writeRows.bind(writer);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      const writing = jest.spyOn(writer, 'writeRows').mockImplementation(((...args: Parameters<ImportStagingWriterService['writeRows']>) => {
        if (args[1].table_key !== 'ai-p4') return write(...args);
        dead();
        return new Promise(() => undefined);
      }) as never);
      void slow(job).catch(() => undefined);
      await died;
      writing.mockRestore();

      let gone!: () => void;
      const stopped = new Promise<void>((resolve) => (gone = resolve));
      const checking = jest.spyOn(app.get(ImportAiTablesService), 'recheckStopped').mockImplementation(() => {
        gone();
        return what === 'la base falla' ? Promise.reject(new Error('db down')) : new Promise(() => undefined);
      });
      const swept = app.get(AiPauseService).sweepOrphans(new Date(Date.now() + IMPORT_AI_ORPHAN_SILENCE_MS + 60_000));
      await stopped;
      if (what === 'la base falla') await swept;
      checking.mockRestore();

      // The half page is gone, and the total is still the one of before.
      expect(await rowsOf(run)).toHaveLength(4);
      expect((await tablesOf(run)).some((t) => t.document_header?.check?.total && t.document_header.check.total.line_count !== 4)).toBe(true);
      // Nobody holds the import once the dead process stops renewing it.
      const { context, revision } = await runOf(run);
      const { edit_lease: _gone, ...rest } = context;
      await db().import_runs.update({ where: { id: run.id }, data: { context: rest } });

      await inStore(a, () => app.get(AiConsentService).read(run.public_id, { mode: 'skip', revision }));

      for (const t of (await tablesOf(run)).filter((x) => x.status !== 'skipped')) {
        expect(t.document_header.check.total).toMatchObject({ balanced: true, printed: 8000, lines: 8000, line_count: 4 });
      }
      expect(await cards(run, 'document_total')).toHaveLength(0);
      expect((await runOf(run)).status).toBe('ready');
      expect(await everything(b)).toBe(before);
    });

    /**
     * u5-59 · Como dueño que deja por fuera una página de la factura de su
     * proveedor, quiero que el total que trae otra página quede en una que sí
     * se carga, para que Revisar lo compare y no se pierda.
     *
     * Pasos: Compras → Importar → la factura de 3 páginas → «Leer con IA» →
     * Revisar → «Excluir página» 2 → «Volver a leer» la 3.
     */
    describe('el total de una factura con una página por fuera (u5-59)', () => {
      const TOTAL: [string, string] = ['Total', '4.000'];
      const totalOnly: Printed = { headers: [], no_table: true, header: [TOTAL] };
      const pages = (third: Printed) => (page: number): Printed => (page === 3 ? third : { headers: LINES, header: invoice('FE-100') });
      /** Tables with the printed total, by key. */
      const totalsIn = async (run: Row): Promise<string[]> =>
        (await tablesOf(run)).flatMap((t) => {
          const pairs = Array.isArray(t.document_header) ? t.document_header : (t.document_header?.detected ?? t.document_header?.fields ?? []);
          return (pairs as Row[]).filter((p) => p.key === 'Total').map(() => t.table_key);
        });
      const leaveOut = async (run: Row, page: number) => {
        const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
        await edit(a, run, (s, revision) => s.excludePages(run.public_id, source.id, { revision, pages: [page] }));
        return source.id as number;
      };
      const TWO_LINES = { balanced: true, printed: 4000, lines: 4000, line_count: 2 };

      it.each([
        ['no traía nada', { headers: [], no_table: true } as Printed],
        ['ya había traído el total', totalOnly],
      ])('la página 3 %s: vuelta a leer con solo el total, queda en la 1, que sí carga; al incluir otra vez la 2 sigue en una sola; dos tiendas', async (_what, third) => {
        printed = pages(third);
        await imported(b, { 'factura.pdf': scanned(3) }, 'purchase_orders');
        const before = await everything(b);
        const run = await imported(a, { 'factura.pdf': scanned(3) }, 'purchase_orders');
        const sourceId = await leaveOut(run, 2);

        printed = pages(totalOnly);
        await reread(a, run, 3);

        expect(await totalsIn(run)).toEqual(['ai-p1']);
        expect((await table(run, 'ai-p1')).document_header.check.total).toMatchObject(TWO_LINES);
        expect(await cards(run, 'document_total')).toHaveLength(0);
        // Read once more: the same total, once.
        await reread(a, run, 3);
        expect(await totalsIn(run)).toEqual(['ai-p1']);

        // The page 2 is in again: its mark goes, so the reader does get it.
        const { ai_batches } = await db().import_sources.findUniqueOrThrow({ where: { id: sourceId } });
        await db().import_sources.update({ where: { id: sourceId }, data: { ai_batches: ai_batches.filter((x: Row) => x.status !== 'excluded') } });
        await reread(a, run, 2);
        const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
        expect(live.map((t) => t.row_count)).toEqual([2, 2]);
        expect(await totalsIn(run)).toEqual(['ai-p1']);
        for (const t of live) expect(t.document_header.check.total).toMatchObject({ printed: 4000, lines: 8000, line_count: 4 });
        expect(await everything(b)).toBe(before);
      });
    });

    /**
     * u5-59 · Como dueño que vuelve a leer varias páginas y el servidor se
     * reinicia a mitad, quiero que las que ya se leyeron queden en su módulo
     * sin que me lo pregunten, y sin pagar dos veces por clasificarlas.
     */
    describe('una relectura cortada (u5-59)', () => {
      const people: Printed = { headers: ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo'], rows: () => [['Ana', 'Pérez', 'CC', '1020304050', 'ana@correo.test']], kind: 'list' };
      const invoiced = (page: number): Printed => ({ headers: LINES, header: invoice(`FE-${page}00`) });
      /** Pages 1 and 2 left no table in the first reading; 3 has its module. */
      const start = async (): Promise<{ run: Row; before: string; job: Row; cascade: jest.SpyInstance }> => {
        printed = (page) => (page === 3 ? people : { headers: [], no_table: true });
        await imported(b, { 'mixto.pdf': scanned(3) }, 'purchase_orders');
        const before = await everything(b);
        const run = await imported(a, { 'mixto.pdf': scanned(3) }, 'purchase_orders');
        expect((await tablesOf(run)).map((t) => t.table_key)).toEqual(['ai-p3']);
        for (const card of await cards(run)) await answer(a, run, card, 'customers');
        const cascade = jest.spyOn(app.get(ImportCascadeService), 'run');
        printed = (page) => (page === 3 ? people : invoiced(page));
        return { run, before, job: await askAgain(a, run, 1, 2, 3), cascade };
      };
      const expectDone = async (run: Row, before: string, cascade: jest.SpyInstance) => {
        expect(cascade.mock.calls.map(([input]) => input.tables.map((t: Row) => t.table_key))).toEqual([['ai-p1'], ['ai-p2']]);
        for (const key of ['ai-p1', 'ai-p2']) expect(await table(run, key)).toMatchObject({ target_key: 'purchase_orders', row_count: 2 });
        const mine = new Set(await Promise.all(['ai-p1', 'ai-p2'].map(async (key) => String((await table(run, key)).id))));
        expect((await cards(run)).filter((c) => mine.has(String(c.table_id)))).toEqual([]);
        await expectValidated(run);
        const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
        // Nothing of the reread is left in its batches.
        expect(source.ai_batches.flatMap((x: Row) => Object.keys(x)).filter((k: string) => ['to_classify', 'staged_from', 'asked'].includes(k))).toEqual([]);
        expect(await everything(b)).toBe(before);
      };

      it('después de guardar un lote: al seguir, sus páginas se clasifican una sola vez y no preguntan; dos tiendas', async () => {
        const { run, before, job, cascade } = await start();
        let dead!: () => void;
        const died = new Promise<void>((resolve) => (dead = resolve));
        let calls = 0;
        const reading = jest.spyOn(app.get(AiExtractionService) as any, 'extractWithUsage').mockImplementation(((o: Row) => {
          if (++calls === 1) return extract(o);
          dead();
          return new Promise(() => undefined);
        }) as never);
        void slow(job).catch(() => undefined);
        await died;
        reading.mockRestore();
        expect(cascade).not.toHaveBeenCalled();
        expect((await tablesOf(run)).map((t) => t.table_key)).toEqual(expect.arrayContaining(['ai-p1', 'ai-p2']));

        await finish(job);
        await expectDone(run, before, cascade);
      });

      it('después de clasificar: al seguir no se clasifican otra vez; dos tiendas', async () => {
        const { run, before, job, cascade } = await start();
        const tables = app.get(ImportAiTablesService);
        const classify = tables.classify.bind(tables);
        let dead!: () => void;
        const died = new Promise<void>((resolve) => (dead = resolve));
        const classifying = jest.spyOn(tables, 'classify').mockImplementation(async (...args) => {
          await classify(...args);
          dead();
          return new Promise(() => undefined);
        });
        void slow(job).catch(() => undefined);
        await died;
        classifying.mockRestore();
        expect(cascade).toHaveBeenCalledTimes(2);

        await finish(job);
        await expectDone(run, before, cascade);
      });
    });

    it('una página a medias que ya había pasado por la clasificación, escrita a mano, dejada por fuera y vuelta a leer: pregunta, sin clasificarla otra vez; dos tiendas (u5-59)', async () => {
      printed = (page) => ({ headers: UNCLEAR, header: invoice(`FE-${page}00`) });
      const cascade = jest.spyOn(app.get(ImportCascadeService), 'run').mockRejectedValue(new Error('sin clasificar'));
      await imported(b, { 'facturas.pdf': scanned(2) });
      const before = await everything(b);
      const run = await imported(a, { 'facturas.pdf': scanned(2) });
      expect(await cards(run)).toHaveLength(2);
      // The page 1 still had a part to be read.
      const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
      await db().import_sources.update({ where: { id: source.id }, data: { pages_pending: [1] } });
      // «Escribir a mano» takes its rows and its card; leaving that table out brings the page back.
      const { table_id } = await edit(a, run, (s, revision) => s.createManualTable(run.public_id, { revision, target_key: 'purchase_orders', source_id: source.id, page: 1 } as never));
      expect(await cards(run)).toHaveLength(1);
      await edit(a, run, (s, revision) => s.moveTable(run.public_id, BigInt(table_id), { revision, target_key: null }));

      cascade.mockClear();
      await reread(a, run, 1);

      expect(cascade).not.toHaveBeenCalled();
      const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
      expect(live.map((t) => t.row_count)).toEqual([2, 2]);
      expect((await cards(run)).map((c) => String(c.table_id)).sort()).toEqual(live.map((t) => String(t.id)).sort());
      expect(await everything(b)).toBe(before);
    });

    it('dos tiendas con el mismo archivo: la respuesta de una no toca nada de la otra', async () => {
      printed = unclear;
      const theirs = await imported(b, { 'factura.pdf': scanned(3) });
      const before = await everything(b);
      const mine = await imported(a, { 'factura.pdf': scanned(3) });
      expect((await cards(mine)).length).toBe(1);
      await answer(a, mine, (await cards(mine))[0], 'purchase_orders');

      expect(await targetsOf(mine)).toEqual(Array(3).fill('purchase_orders'));
      expect(await everything(b)).toBe(before);
      expect((await cards(theirs)).length).toBe(1);
    });
  });

  describe('con el clasificador externo', () => {
    useImportScope(FULL_IMPORT_SCOPE, 'all');

    it('un grupo de 5 páginas se pregunta una sola vez y sale enmascarado', async () => {
      printed = () => ({
        headers: ['Desc art', 'Ref int', 'Vlr pub'],
        rows: () => [
          ['Llamar a ana@correo.test', 'CAM-1', '25000'],
          ['Cel 3001234567', 'PAN-2', '60000'],
          ['CC 1020304050', 'PAN-3', '60000'],
        ],
        kind: 'list',
      });
      const run = await imported(a, { 'lista.pdf': scanned(5) });

      expect(askPayload).toHaveBeenCalledTimes(1);
      const sent = JSON.stringify(askPayload.mock.calls[0]);
      for (const personal of ['ana@correo.test', '3001234567', '1020304050']) expect(sent).not.toContain(personal);
      expect(charges.filter((id) => id.includes(':k:'))).toHaveLength(1);
      expect((await cards(run)).length).toBe(1);
    });

    it('dos respuestas inservibles seguidas y no se le pregunta más, aunque cada factura se clasifique aparte', async () => {
      printed = (page) => ({ headers: ['Desc art', 'Ref int', 'Vlr pub'], rows: () => [['Camiseta', 'CAM-1', '25000']], header: invoice(`FE-${100 + page}`) });
      const run = await imported(a, { 'facturas.pdf': scanned(6) });

      expect(askPayload).toHaveBeenCalledTimes(2);
      expect(charges.filter((id) => id.includes(':k:'))).toHaveLength(2);
      expect((await cards(run)).length).toBe(6);
    });

    it('el proceso muere leyendo y el barrido clasifica: la importación vuelve a la persona en esa misma pasada', async () => {
      printed = () => ({ headers: ['Desc art', 'Ref int', 'Vlr pub'], rows: () => [['Camiseta', 'CAM-1', '25000']], kind: 'list' });
      const run = await upload(a, { 'lista.pdf': scanned(4) });
      const job = await accept(a, run);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      let calls = 0;
      jest.spyOn(app.get(AiExtractionService) as any, 'extractWithUsage').mockImplementation(((o: Row) => {
        if (++calls === 1) return extract(o);
        dead();
        return new Promise(() => undefined);
      }) as never);
      void slow(job).catch(() => undefined);
      await died;
      // With the clock of the sweep, not one moved ahead: classifying writes in the run.
      const silent = new Date(Date.now() - 3 * 3_600_000);
      await db().$executeRaw`UPDATE import_runs SET updated_at = ${silent} WHERE id = ${run.id}`;

      const swept = await app.get(AiPauseService).sweepOrphans();

      expect(swept.asked).toBe(1);
      expect(askPayload).toHaveBeenCalledTimes(1);
      const back = await runOf(run);
      expect(back).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(back.ai_usage.classifier_calls).toBe(1);
      expect((await cards(run)).length).toBe(1);
    });

    it('cae entre leer y clasificar: al reanudar no hay tarjetas repetidas ni se cobra dos veces', async () => {
      printed = () => ({ headers: ['Desc art', 'Ref int', 'Vlr pub'], rows: () => [['Camiseta', 'CAM-1', '25000'], ['Pantalón', 'PAN-2', '60000']], kind: 'list' });
      const run = await upload(a, { 'lista.pdf': scanned(4) });
      const job = await accept(a, run);
      let dead!: () => void;
      const died = new Promise<void>((resolve) => (dead = resolve));
      jest.spyOn(app.get(ImportCascadePersistenceService), 'persist').mockImplementationOnce(() => {
        dead();
        return new Promise<never>(() => undefined);
      });
      const crashed = slow(job).then(() => 'terminó sin clasificar');
      expect(await Promise.race([died.then(() => 'cayó clasificando'), crashed])).toBe('cayó clasificando');
      const reads = asked.length;

      await app.get(AiPauseService).sweepOrphans(new Date(Date.now() + IMPORT_AI_ORPHAN_SILENCE_MS + 60_000));
      await finish(lastJob(IMPORT_ANALYZE_AI_QUEUE));

      expect(asked).toHaveLength(reads);
      // Vendix pays the one whose answer was lost; the store, one (same charge id).
      expect(askPayload).toHaveBeenCalledTimes(2);
      expect(new Set(charges.filter((id) => id.includes(':k:'))).size).toBe(1);
      expect((await tablesOf(run)).length).toBe(4);
      expect((await cards(run)).length).toBe(1);
      await expectValidated(run);
    });
  });

  describe('con los extractos todavía aplazados', () => {
    useImportScope({ ...FULL_IMPORT_SCOPE, classifier: false }, ['purchase_orders']);

    it('un extracto bancario sigue como hoy: aplazado, sin filas ni tarjeta, y no arrastra a la factura', async () => {
      const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#eeeeee' } }).jpeg().toBuffer();
      let calls = 0;
      jest.spyOn(app.get(AiExtractionService) as any, 'extractWithUsage').mockImplementation((async (o: Row) => {
        const read = await extract(o);
        return ++calls === 1 ? { ...read, data: { ...read.data, document_kind: 'bank_statement' } } : read;
      }) as never);
      const run = await imported(a, { 'extracto.jpg': photo, 'factura.pdf': scanned(2) }, 'purchase_orders');

      const [statement, ...pages] = await tablesOf(run);
      expect(statement).toMatchObject({ status: 'deferred', deferred_kind: 'bank_statement', target_key: null });
      expect((await rowsOf(run, statement.id)).length).toBe(0);
      expect((await cards(run)).length).toBe(0);
      expect(pages.map((t) => t.target_key)).toEqual(['purchase_orders', 'purchase_orders']);
    });
  });
});
