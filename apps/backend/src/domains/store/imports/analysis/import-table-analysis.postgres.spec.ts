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
import { Global, Logger, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import { ClassifierClientService } from '../../../../ai-engine/classifier/classifier-client.service';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service } from '@common/services/s3.service';
import { localDateString } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CustomersBulkImportHandler } from '../../bulk-import/handlers/customers-bulk-import.handler';
import { MembershipsBulkImportHandler } from '../../bulk-import/handlers/memberships-bulk-import.handler';
import { ProductsBulkImportHandler } from '../../bulk-import/handlers/products-bulk-import.handler';
import { SuppliersBulkImportHandler } from '../../bulk-import/handlers/suppliers-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { PartyImportTargetsRegistrar } from '../adapters/party/party-import-targets.registrar';
import { ProductsImportTargetsRegistrar } from '../adapters/products-import-targets.registrar';
import { ImportCascadePersistenceService } from '../classify/cascade/cascade-persistence.service';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import { canonicalPartyDocument } from '../adapters/party/import-party-document';
import { SIIGO_NUBE_PRODUCTS, WORLD_OFFICE_THIRD_PARTIES } from '../classify/catalog/fixtures/source-exports.fixtures-spec';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  IMPORT_APPLY_QUEUE,
  IMPORT_RUN_ACTIVE_STATUSES,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportsController } from '../imports.controller';
import { ImportsModule } from '../imports.module';
import { ImportApplySignals } from '../apply/import-apply.ports';
import { ImportApplyProcessor } from '../apply/import-apply.processor';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import { ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { BullImportArchiveQueue, ImportArchiveQueue } from '../apply/import-archive-job';
import { IMPORT_ARCHIVE_EXPORT_QUEUE } from '../archive/import-archive-export.service';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { ImportRunOutcomesService } from '../runs/import-run-outcomes.service';
import { ImportSplitService } from '../split/import-split.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { ImportStagingService } from '../staging/import-staging.service';
import { XlsxWorkerExtractor } from '../extract/tabular/xlsx.extractor';
import { TableNormalizerSession } from '../normalize/table-normalizer';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS } from './ai-pause.service';
import { ImportAnalyzeProcessor } from './import-analyze.processor';
import { ImportTableAnalysisService } from './import-table-analysis.service';

/**
 * u6-24 · el análisis lee, clasifica y guarda las filas de Excel y CSV
 * (odd/tasks/importador-universal.md §3.1 etapas 2–7, §12.2, §13.4, §18.4).
 *
 * Como dueño que sube un Excel de Siigo con 412 productos y un CSV de
 * clientes, quiero ver en Revisar todas las filas con sus columnas ya
 * reconocidas y las preguntas pendientes, para cargar sin digitar.
 *
 * Pasos en pantalla: Importar → subir los archivos → Analizar → Revisar. Si
 * agrego otro archivo, solo se analiza ese; si subo una versión corregida,
 * conservo lo que edité en las filas iguales.
 *
 * The REAL `ImportsModule` with every importer provider, the real customers,
 * suppliers and products targets, real .xlsx / .csv bytes and a disposable
 * Postgres. Doubles, all outside the importer: S3 (memory), Redis, the queues
 * (the job is handed to the processor), notifications and the AI engine.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/analysis/import-table-analysis.postgres.spec.ts
 */

type Row = Record<string, any>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
interface SpecRun {
  id: number;
  public_id: string;
}

const PERMISSIONS = [
  'store:imports:use',
  'store:products:create',
  'store:products:update',
  'store:customers:create',
  'store:customers:update',
];
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Arbiters of the staging writes: they live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

const objects = new Map<string, Buffer>();
const downloads: string[] = [];
const s3 = {
  downloadFile: async (key: string) => {
    downloads.push(key);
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
  headObjectMeta: async (key: string) => {
    const found = objects.get(key);
    return found ? { contentLength: found.length, versionId: 'v1', serverSideEncryption: 'AES256' } : null;
  },
  hashObject: async (key: string) => {
    const found = objects.get(key) as Buffer;
    return { sha256: createHash('sha256').update(found).digest('hex'), size: found.length };
  },
};

/** Every call that could reach the AI or spend its quota, by any method. */
const aiCalls: string[] = [];
/** A service outside the importer: any method answers `null`, `spy` hears its name. */
const outside = (spy: (method: string) => void = () => undefined): object =>
  new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'symbol' || method === 'then' || method.startsWith('on')
          ? undefined
          : async () => {
              spy(method);
              return null;
            },
    },
  );
const aiEngine = outside((method) => aiCalls.push(method));
/** Reading the balance is free; only checks and charges count. */
const aiPool = outside((method) => method !== 'getStatus' && aiCalls.push(`pool.${method}`));

/** Names of what the mocker replaced: never a provider of the importer. */
const mocked: string[] = [];
function mockOutside(token: unknown): object | undefined {
  // Optional settings (`IMPORT_CASCADE_DEFERRED_KINDS`…) keep their default.
  if (typeof token !== 'function' || token === Object) return undefined;
  const { name } = token;
  mocked.push(name);
  if (name === 'ConfigService') return { get: () => undefined };
  if (name === 'AiPoolService') return aiPool;
  return /^AI|Classifier/.test(name) ? aiEngine : outside();
}

const jobs: Row[] = [];
const queue = {
  add: async (_name: string, data: Row) => {
    jobs.push(data);
    return { id: String(jobs.length) };
  },
  getJob: async () => null,
  getJobs: async () => [],
};
const redis = { eval: async () => 1, zrem: async () => 1, get: async () => null, set: async () => 'OK', del: async () => 1 };

@Global()
@Module({
  providers: [
    StorePrismaService,
    { provide: S3Service, useValue: s3 },
    { provide: REDIS_CLIENT, useValue: redis },
    { provide: ClassifierClientService, useValue: aiEngine },
    ...[IMPORT_ANALYZE_QUEUE, IMPORT_ANALYZE_AI_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_ARCHIVE_EXPORT_QUEUE].map((name) => ({
      provide: getQueueToken(name),
      useValue: queue,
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

const csv = (rows: unknown[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'), 'utf8');

function xlsx(sheets: Record<string, unknown[][]>, tune?: (sheet: XLSX.WorkSheet) => void): Buffer {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    tune?.(sheet);
    XLSX.utils.book_append_sheet(book, sheet, name);
  }
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/** The same book with some of its sheets hidden. */
function withHidden(sheets: Record<string, unknown[][]>, ...hidden: string[]): Buffer {
  const book = XLSX.read(xlsx(sheets), { type: 'buffer' });
  book.Workbook = { ...book.Workbook, Sheets: book.SheetNames.map((name) => ({ name, Hidden: hidden.includes(name) ? 1 : 0 })) } as any;
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const PRODUCT_HEADERS = ['Nombre', 'SKU', 'Precio'];
const products = (n: number, from = 1): unknown[][] =>
  Array.from({ length: n }, (_, i) => [`Producto ${from + i}`, `SKU-${from + i}`, 1000 + from + i]);
const customers = (n: number): unknown[][] => [
  ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo'],
  ...Array.from({ length: n }, (_, i) => ['Ana', `Pérez ${i}`, 'CC', `10203040${i}`, `ana${i}@correo.test`]),
];
/** The Siigo Nube export of the profile, with 412 products. */
const siigo = (): unknown[][] => {
  const [company, title, header, ...data] = SIIGO_NUBE_PRODUCTS.rows as unknown[][];
  const code = header.indexOf('Código del producto');
  const barcode = header.indexOf('Código de barras');
  return [
    company,
    title,
    header,
    ...Array.from({ length: 412 }, (_, i) => {
      const row = [...data[i % data.length]];
      row[code] = `SG-${String(i + 1).padStart(4, '0')}`;
      row[barcode] = String(7701234500000 + i);
      return row;
    }),
  ];
};

let sequence = 0;
const TAG = `${process.pid}${Date.now().toString(36)}`;

describeDestructiveE2E('u6-24 · análisis de Excel y CSV con el módulo real (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let processor: ImportAnalyzeProcessor;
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

  const jobOf = (store: SpecStore, run: SpecRun, revision: number): Row => ({
    run_id: run.id,
    public_id: run.public_id,
    ...store,
    roles: ['owner'],
    permissions: PERMISSIONS,
    request_id: `import-run-${run.public_id}`,
    revision,
    enqueued_at: new Date().toISOString(),
  });

  const work = (data: Row) =>
    processor.process({ data, moveToDelayed: async () => undefined } as any, 'token');

  /** «Importar → Analizar» with these files. */
  async function upload(store: SpecStore, files: Record<string, Buffer>): Promise<SpecRun> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'uploaded' },
    });
    for (const [file_name, body] of Object.entries(files)) {
      const sha256 = createHash('sha256').update(body).digest('hex');
      const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha256}`;
      objects.set(s3_key, body);
      await db().import_sources.create({
        data: {
          ...tenant,
          run_id: run.id,
          s3_key,
          sha256,
          file_name,
          mime: file_name.endsWith('.csv') ? 'text/csv' : file_name.endsWith('.zip') ? 'application/zip' : XLSX_MIME,
          size_bytes: body.length,
          storage_status: 'stored',
        },
      });
    }
    return { id: run.id, public_id: run.public_id };
  }

  async function analyzed(store: SpecStore, files: Record<string, Buffer>): Promise<SpecRun> {
    const run = await upload(store, files);
    expect(await work(jobOf(store, run, 0))).toEqual({ outcome: 'analyzed' });
    return run;
  }

  /** «Agregar archivo» / «Subir versión corregida» and «Analizar», through the real services. */
  async function addFile(store: SpecStore, run: SpecRun, name: string, body: Buffer, replaces_source_id?: number) {
    const lifecycle = app.get(ImportRunLifecycleService);
    const added = await inStore(store, () =>
      lifecycle.uploadSmall(
        run.public_id,
        { buffer: body, mimetype: name.endsWith('.csv') ? 'text/csv' : XLSX_MIME, originalname: name },
        { replaces_source_id },
      ),
    );
    await reanalyze(store, run);
    return added.source_id;
  }

  async function reanalyze(store: SpecStore, run: SpecRun) {
    const { revision } = await runOf(run);
    await inStore(store, () => app.get(ImportRunLifecycleService).analyze(run.public_id, { revision }));
    downloads.length = 0;
    expect(await work(jobs.at(-1)!)).toEqual({ outcome: 'analyzed' });
  }

  const runOf = (run: SpecRun): Promise<Row> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  const sourcesOf = (run: SpecRun): Promise<Row[]> =>
    db().import_sources.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const tablesOf = (run: SpecRun): Promise<Row[]> =>
    db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const rowsOf = (run: SpecRun, table?: Row): Promise<Row[]> =>
    db().import_staging_rows.findMany({
      where: { run_id: run.id, ...(table ? { table_id: table.id } : {}) },
      orderBy: [{ table_id: 'asc' }, { row_number: 'asc' }],
    });
  const openCards = (run: SpecRun): Promise<Row[]> =>
    db().import_decisions.findMany({ where: { run_id: run.id, status: 'open' }, orderBy: { id: 'asc' } });
  /** «Revisar» as the person sees it. */
  const review = (store: SpecStore, run: SpecRun): Promise<Row> =>
    inStore(store, async () => app.get(ImportRunViewService).view((await runOf(run)) as any));
  /** An edit of the person in Revisar, through the real service. */
  const edit = <T>(store: SpecStore, run: SpecRun, fn: (staging: ImportStagingService, revision: number) => Promise<T>) =>
    inStore(store, async () => fn(app.get(ImportStagingService), (await runOf(run)).revision));
  const columnAt = (table: Row, header: string): string =>
    String((table.column_map as Row[]).findIndex((c) => c.header === header));
  const setColumn = (store: SpecStore, run: SpecRun, table: Row, header: string, field: string | null) =>
    edit(store, run, (s, revision) => s.setColumn(run.public_id, table.id, columnAt(table, header), { revision, field }));
  const editCell = (store: SpecStore, run: SpecRun, table: Row, row: Row, header: string, value: string) =>
    edit(store, run, (s, revision) =>
      s.editRow(run.public_id, table.id, row.row_ref, { revision, cells: { [columnAt(table, header)]: value } }),
    );
  const liveTables = async (run: SpecRun): Promise<Row[]> =>
    (await tablesOf(run)).filter((t) => !t.decided_by?.replaced_by);
  const fieldsOf = (table: Row): Row =>
    Object.fromEntries((table.column_map as Row[]).map((c) => [c.header, c.field]));
  const noticesOf = (table: Row): string[] => (table.decided_by.notices as Row[]).map((n) => n.key);

  beforeAll(async () => {
    assertDisposableDatabase();
    const bull = (Reflect.getMetadata('imports', ImportsModule) as Row[]).find(
      (m) => m.module?.name === 'BullModule',
    )!;
    app = await Test.createTestingModule({
      imports: [OutsideModule, ImportsModule],
      // `BulkImportModule` registers these.
      providers: [
        PartyImportTargetsRegistrar,
        ProductsImportTargetsRegistrar,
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
      .useMocker(mockOutside)
      .compile();
    await app.init();
    expect(mocked.filter((name) => /^(Import|Cascade|Mapping)/.test(name))).toEqual([]);
    prisma = app.get(StorePrismaService);
    processor = app.get(ImportAnalyzeProcessor);
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    a = await createStore('A');
    b = await createStore('B');
  });

  beforeEach(() => {
    aiCalls.length = 0;
    downloads.length = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Same files in every case: an import still open refuses them in the next one (§11.6, u5-10).
    await db().import_runs.updateMany({
      where: { store_id: { in: [a.store_id, b.store_id] }, status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] } },
      data: { status: 'cancelled' },
    });
    // The cascade never asks the AI in this lane (`ai_disabled`).
    expect(aiCalls).toEqual([]);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('un .xlsx de Siigo con 412 productos y un .csv de clientes: todas las filas en Revisar, con sus columnas reconocidas', async () => {
    const run = await analyzed(a, {
      'productos.xlsx': xlsx({ Productos: siigo() }),
      'clientes.csv': csv(customers(30)),
    });
    const [siigoTable, customersTable] = await tablesOf(run);
    expect(siigoTable).toMatchObject({ target_key: 'products', source_system: 'siigo', row_count: 412, layout: 'grid' });
    expect(fieldsOf(siigoTable)).toMatchObject({
      'Código del producto': 'sku',
      'Nombre del producto o servicio': 'name',
      'Precio de venta 1': 'base_price',
    });
    expect(customersTable).toMatchObject({ target_key: 'customers', row_count: 30 });
    expect(fieldsOf(customersTable)).toMatchObject({ Nombres: 'first_name', Correo: 'email' });

    const rows = await rowsOf(run, siigoTable);
    expect(rows).toHaveLength(412);
    // «4.500,50» as Siigo writes it, read with the separator its profile declares.
    expect(rows[0].data).toMatchObject({ sku: 'SG-0001', base_price: '4500.5' });
    expect(await rowsOf(run, customersTable)).toHaveLength(30);

    const view = await review(a, run);
    expect(view.tables.map((t: Row) => t.target ?? t.target_key)).toHaveLength(2);
    expect(view.sources).toHaveLength(2);
    const blocking = (await openCards(run)).filter((c) => c.impact === 'high').length;
    expect(await runOf(run)).toMatchObject(
      blocking ? { status: 'needs_input', needs_input_reason: 'decisions' } : { status: 'ready', needs_input_reason: null },
    );
  });

  it('un .xlsx se lee sin copiarlo: el hilo recibe los mismos bytes que guarda el análisis (u5-18)', async () => {
    const extract = jest.spyOn(XlsxWorkerExtractor.prototype, 'extract');
    const file = xlsx({ Productos: [PRODUCT_HEADERS, ...products(3)] });
    const run = await analyzed(a, { 'productos.xlsx': file });
    expect(await rowsOf(run)).toHaveLength(3);
    // Once for the columns and once for the rows.
    const given = extract.mock.calls.map(([input]) => input.buffer!);
    extract.mockRestore();
    expect(given.length).toBeGreaterThanOrEqual(2);
    for (const bytes of given) {
      expect(bytes.buffer).toBeInstanceOf(SharedArrayBuffer);
      expect(bytes.equals(file)).toBe(true);
    }
  });

  it('un .xlsx con una hoja dañada dice cuál no se pudo leer, no que está vacía, y el aviso trae la importación (u5-52)', async () => {
    const zip = new AdmZip(xlsx({ Productos: [PRODUCT_HEADERS, ...products(20)], Notas: [['a'], ['b']] }));
    const part = 'xl/worksheets/sheet1.xml';
    // A shared string that does not exist.
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<c r="A6"[^>]*>.*?<\/c>/s, '<c r="A6" t="s"><v>999999</v></c>')));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const run = await analyzed(a, { 'productos.xlsx': zip.toBuffer(), 'clientes.csv': csv(customers(3)) });
    const message = 'No pudimos leer la hoja «Productos» porque está dañada. Abre el archivo en Excel, guárdalo de nuevo y vuelve a subirlo.';
    const damaged = (await sourcesOf(run)).find((s) => s.file_name === 'productos.xlsx')!;
    expect((await runOf(run)).error_detail.sources).toEqual([{ source_id: damaged.id, code: 'file_unreadable', message }]);
    const said = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('leído entero'));
    expect(said.length).toBeGreaterThan(0);
    for (const text of said) expect(text).toContain(`importación ${run.id})`);
    // The other file goes on.
    expect((await tablesOf(run)).map((t) => [t.target_key, t.row_count])).toEqual([['customers', 3]]);
  });

  it('un .xlsx poco usual que sí se lee: el aviso de las dos lecturas trae la importación (u5-52)', async () => {
    const zip = new AdmZip(xlsx({ Productos: [PRODUCT_HEADERS, ...products(3)] }));
    const part = 'xl/worksheets/sheet1.xml';
    // The last row without its end.
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<\/row>(?=<\/sheetData>)/, '')));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const run = await analyzed(a, { 'productos.xlsx': zip.toBuffer() });
    expect(await rowsOf(run)).toHaveLength(3);
    const said = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('leído entero'));
    expect(said.filter((text) => text.includes(`(xlsx_count, importación ${run.id})`))).toHaveLength(1);
    expect(said.filter((text) => text.includes(`(xlsx_extract, importación ${run.id})`)).length).toBeGreaterThanOrEqual(2);
  });

  it('una tabla que nadie reconoce se guarda para consulta; con «Cambiar destino» llega con todas sus filas y se mapea a mano (u6-03)', async () => {
    const run = await analyzed(a, {
      'raro.csv': csv([['Alfa', 'Beta', 'Gama'], ['x1', 'y1', 'z1'], ['x2', 'y2', 'z2']]),
    });
    expect(await openCards(run)).toEqual([]);
    const view = await review(a, run);
    expect(view).toMatchObject({ status: 'ready', confirm_mode: 'save_only', can_confirm: true });
    expect(view.tables[0]).toMatchObject({ unsupported_kind: 'other', destination: 'archive', received_rows: 2 });
    expect(view.tables[0].move_to).toEqual(expect.arrayContaining(['products', 'customers']));

    // «Cambiar destino» → Productos, «Analizar» and the columns by hand.
    const [aside] = await tablesOf(run);
    await edit(a, run, (s, revision) => s.moveTable(run.public_id, aside.id, { revision, target_key: 'products' }));
    expect((await review(a, run)).can_confirm).toBe(false);
    await reanalyze(a, run);
    const [table] = await tablesOf(run);
    expect(table.target_key).toBe('products');
    expect((await rowsOf(run, table)).map((r) => r.raw.cells)).toEqual([['x1', 'y1', 'z1'], ['x2', 'y2', 'z2']]);
    await setColumn(a, run, table, 'Alfa', 'name');
    await setColumn(a, run, table, 'Beta', 'sku');
    expect((await rowsOf(run)).map((r) => r.data)).toEqual([
      expect.objectContaining({ name: 'x1', sku: 'y1' }),
      expect.objectContaining({ name: 'x2', sku: 'y2' }),
    ]);
  });

  it('códigos escritos como número en Excel: llegan con todos sus dígitos, también en la exportación de Siigo', async () => {
    const [company, title, header, ...data] = siigo();
    const [code, barcode] = [header.indexOf('Código del producto'), header.indexOf('Código de barras')];
    const native = data.map((row, i) => row.map((v, c) => (c === barcode ? 7701234500000 + i : c === code ? 12345678901000 + i : v)));
    const run = await analyzed(a, {
      'siigo.xlsx': xlsx({ Productos: [company, title, header, ...native] }),
      'lista.xlsx': xlsx({
        Hoja1: [
          ['Nombre', 'SKU', 'Precio', 'Código de barras'],
          ['Arroz', 12345678901234, 123456789.12, 7701234567890],
          ['Frijol', 12345678901235, 4500, 7701234567891],
        ],
      }),
    });
    const [siigoTable, list] = await tablesOf(run);
    const rows = await rowsOf(run, siigoTable);
    expect(rows).toHaveLength(412);
    expect(rows.map((r) => [r.data.sku, r.data.barcode])).toEqual(native.map((r) => [String(r[code]), String(r[barcode])]));
    const listed = await rowsOf(run, list);
    expect(listed.map((r) => [r.data.sku, r.data.barcode, Number(r.data.base_price)])).toEqual([
      ['12345678901234', '7701234567890', 123456789.12],
      ['12345678901235', '7701234567891', 4500],
    ]);
    const issues = [...rows, ...listed].flatMap((r) => (r.errors as Row[]) ?? []);
    expect(issues.filter((i) => /repite/.test(i.message))).toEqual([]);
    expect((await openCards(run)).map((c) => c.kind)).not.toContain('duplicate');
  });

  const CUSTOMER_DOC = { type: 'document_type', number: 'document_number', dv: 'verification_digit', personType: 'person_type' };

  it('clientes con el dígito de verificación en su columna: la cédula y el NIT llegan sin él pegado', async () => {
    const [header, company, person] = WORLD_OFFICE_THIRD_PARTIES.rows as string[][];
    const run = await analyzed(a, {
      'clientes.csv': csv([
        ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'DV', 'Correo'],
        ['Ana', 'Pérez', 'CC', '1020304050', '8', 'ana@correo.test'],
        ['Luis', 'Gómez', 'CC', '79456123', '2', 'luis@correo.test'],
        ['Granos SAS', '', 'NIT', '900123456', '8', 'granos@correo.test'],
      ]),
      'world-office.xlsx': xlsx({ Terceros: [header, company, [person[0], '1020304050', '8', ...person.slice(3)]] }),
    });
    const [list, exported] = await tablesOf(run);
    expect(list.target_key).toBe('customers');
    const rows = await rowsOf(run, list);
    expect(rows.map((r) => r.data.document_number)).toEqual(['1020304050', '79456123', '900123456']);
    expect(rows.map((r) => canonicalPartyDocument(r.data, CUSTOMER_DOC, 'by_person_type').number)).toEqual(['1020304050', '79456123', '900123456']);
    const at = Number(columnAt(exported, 'Identificación'));
    expect((await rowsOf(run, exported)).map((r) => r.raw.cells[at])).toEqual(['900123456', '1020304050']);
  });

  it('códigos con forma de fecha, unidades y porcentajes: cada campo carga lo suyo, y Revisar muestra lo mismo', async () => {
    const run = await analyzed(a, {
      'lista.csv': csv([
        ['Nombre', 'Clave', 'Precio', 'Peso', 'Contenido', 'IVA'],
        ['Arroz', '10-02-01', 3000, '500 g', '500 ml', '19%'],
        ['Frijol', '11-02-01', 5000, '250 g', '750 ml', '5%'],
        ['Lenteja', '12-02-01', 4000, '1 kg', '1 l', '19%'],
      ]),
    });
    const [table] = await tablesOf(run);
    expect(fieldsOf(table)).toMatchObject({ Clave: 'sku', Peso: 'weight', IVA: 'tax_category_names' });
    await setColumn(a, run, table, 'Contenido', 'description');
    const rows = await rowsOf(run);
    expect(rows.map((r) => [r.data.sku, r.data.weight, r.data.description, r.data.tax_category_names])).toEqual([
      ['10-02-01', '500 g', '500 ml', '19%'],
      ['11-02-01', '250 g', '750 ml', '5%'],
      ['12-02-01', '1', '1 l', '19%'],
    ]);
    // Grams never enter as kilos: the row says so.
    const wrong = rows.map((r) => (r.errors as Row[]).some((e) => e.field === 'weight' && e.severity === 'error'));
    expect(wrong).toEqual([true, true, false]);
    const page = await inStore(a, async () => app.get(ImportRunViewService).rowsPage((await runOf(run)) as any, table.id, {} as any));
    const shown = (page.rows as Row[]).map((r) =>
      ['Clave', 'Peso', 'Contenido', 'IVA'].map((h) => (r.cells as Row[]).find((c) => c.column === columnAt(table, h))!.value),
    );
    expect(shown[0]).toEqual(['10-02-01', '500 g', '500 ml', '19%']);
  });

  it('Siigo con costos numéricos de 3 decimales, todos «d.ddd»: 1,25 no se lee como 1.250', async () => {
    const [company, title, header, ...data] = siigo();
    const cost = header.indexOf('Costo promedio');
    const native = data.slice(0, 2).map((row, i) => row.map((v, c) => (c === cost ? [1.25, 2.5][i] : v)));
    const letter = XLSX.utils.encode_col(cost);
    const run = await analyzed(a, {
      'siigo.xlsx': xlsx({ Productos: [company, title, header, ...native] }, (sheet) => {
        for (const row of [4, 5]) sheet[`${letter}${row}`].z = '0.000';
      }),
    });
    const [table] = await tablesOf(run);
    expect(table.source_system).toBe('siigo');
    expect((await rowsOf(run)).map((r) => Number(r.raw.cells[cost]))).toEqual([1.25, 2.5]);
  });

  it('tablas «más adelante» y no soportadas: quedan registradas y sin filas', async () => {
    const run = await analyzed(a, {
      'productos.csv': csv([PRODUCT_HEADERS, ...products(2)]),
      'activos.csv': csv([['Activo fijo', 'Valor', 'Vida útil'], ['Nevera', 2000000, 10], ['Horno', 3000000, 10]]),
      'habitaciones.csv': csv([['Habitación', 'Capacidad', 'Piso'], ['Suite 1', 2, 1], ['Suite 2', 4, 1]]),
    });
    const tables = await tablesOf(run);
    expect(tables.map((t) => [t.status, t.unsupported_kind ?? t.deferred_kind])).toEqual([
      [expect.any(String), null],
      ['unsupported', 'fixed_assets'],
      ['deferred', 'rooms'],
    ]);
    expect(await Promise.all(tables.map(async (t) => (await rowsOf(run, t)).length))).toEqual([2, 0, 0]);
  });

  it('matar el worker a mitad de la escritura y reintentar deja las mismas filas, sin duplicar', async () => {
    const run = await upload(a, { 'grande.csv': csv([PRODUCT_HEADERS, ...products(2_500)]) });
    const repo = app.get(ImportStagingRepository);
    const insert = repo.insertChunk.bind(repo);
    let chunks = 0;
    jest.spyOn(repo, 'insertChunk').mockImplementation(async (...args) => {
      if (++chunks === 2) throw new Error('SIGKILL');
      return insert(...args);
    });
    // A dead process writes nothing more: the run stays `analyzing`.
    jest.spyOn(app.get(ImportAnalysisRunWriter), 'fail').mockResolvedValue(false);
    await work(jobOf(a, run, 0));
    expect(await runOf(run)).toMatchObject({ status: 'analyzing' });
    expect(await rowsOf(run)).toHaveLength(IMPORT_LIMITS.stagingWriteChunkRows);

    const sizes: number[] = [];
    const advanced: number[] = [];
    const lane = ImportTableAnalysisService.prototype as any;
    const writeSource = lane.writeSource;
    jest.spyOn(lane, 'writeSource').mockImplementation(function (this: unknown, ...args: any[]) {
      const advance = args[3].advance.bind(args[3]);
      args[3].advance = async (by: number) => {
        advanced.push(by);
        await advance(by);
      };
      // Later stages count their own rows.
      return writeSource.apply(this, args).finally(() => (args[3].advance = advance));
    });
    jest.spyOn(repo, 'insertChunk').mockImplementation(async (...args) => {
      sizes.push(args[3].length);
      return insert(...args);
    });
    expect(await work(jobOf(a, run, 0))).toEqual({ outcome: 'analyzed' });
    expect(sizes).toEqual([1_000, 500]);
    // The bar counts the rows of the first attempt too.
    expect(advanced).toEqual([2_000, 500]);
    expect(await tablesOf(run)).toHaveLength(1);
    const rows = await rowsOf(run);
    expect(rows.map((r) => r.data.sku)).toEqual(products(2_500).map((p) => p[1]));
    expect(new Set(rows.map((r) => r.row_ref)).size).toBe(2_500);
  });

  it('u5-29: el análisis se quedó sin nadie a mitad de escribir: el barrido lo retoma, termina en Revisar y no hay filas dobles', async () => {
    const run = await upload(a, {
      'clientes.csv': csv(customers(3)),
      'grande.csv': csv([PRODUCT_HEADERS, ...products(1_500)]),
    });
    const repo = app.get(ImportStagingRepository);
    const insert = repo.insertChunk.bind(repo);
    let chunks = 0;
    const killed = jest.spyOn(repo, 'insertChunk').mockImplementation(async (...args) => {
      if (++chunks === 3) throw new Error('SIGKILL');
      return insert(...args);
    });
    const silent = jest.spyOn(app.get(ImportAnalysisRunWriter), 'fail').mockResolvedValue(false);
    await work(jobOf(a, run, 0));
    killed.mockRestore();
    silent.mockRestore();
    expect(await runOf(run)).toMatchObject({ status: 'analyzing' });
    expect(await rowsOf(run)).toHaveLength(3 + IMPORT_LIMITS.stagingWriteChunkRows);

    await db().import_runs.update({
      where: { id: run.id },
      data: { updated_at: new Date(Date.now() - IMPORT_AI_ORPHAN_SILENCE_MS - 60_000) },
    });
    const before = jobs.length;
    expect(await app.get(AiPauseService).sweepOrphans()).toMatchObject({ queued: 1, failed: 0 });
    const recovered = jobs.slice(before);
    expect(recovered).toEqual([expect.objectContaining({ run_id: run.id, store_id: a.store_id, recovered: true })]);
    expect(await work(recovered[0])).toEqual({ outcome: 'analyzed' });

    expect(['ready', 'needs_input']).toContain((await runOf(run)).status);
    expect((await runOf(run)).failure_code).toBeNull();
    const tables = await tablesOf(run);
    expect(await Promise.all(tables.map(async (t) => (await rowsOf(run, t)).length))).toEqual([3, 1_500]);
    const rows = await rowsOf(run);
    expect(new Set(rows.map((r) => r.row_ref)).size).toBe(1_503);
  });

  it('fechas cortas, pesos con 3 decimales y celdas combinadas de Excel se leen como se ven', async () => {
    const run = await analyzed(a, {
      'pesos.xlsx': xlsx(
        {
          Hoja1: [
            ['Nombre', 'SKU', 'Precio', 'Categoría', 'Peso (kg)', 'Fecha'],
            ['Azafrán', 'AZ-1', 1234.56, 'Especias', 0.125, 46085],
            ['Canela', 'CA-1', 3500, null, 1.25, 46360],
          ],
        },
        (sheet) => {
          sheet['!merges'] = [XLSX.utils.decode_range('D2:D3')];
          for (const cell of ['E2', 'E3']) sheet[cell].z = '0.000';
          for (const cell of ['F2', 'F3']) sheet[cell].z = 'm/d/yy';
        },
      ),
    });
    const [table] = await tablesOf(run);
    const rows = await rowsOf(run, table);
    const { columns, tableRows } = await inStore(a, async () => ({
      columns: table.column_map as Row[],
      tableRows: (await app.get(ImportRunViewService).rowsPage((await runOf(run)) as any, table.id, {} as any)) as Row,
    }));
    const at = (header: string) => columns.findIndex((c) => c.header === header);
    // Two merged rows, the same category in both.
    expect(rows.map((r) => r.raw.cells[at('Categoría')])).toEqual(['Especias', 'Especias']);
    // 0,125 kg and 1,25 kg, never 125 nor 1.250.
    expect(rows.map((r) => Number(r.raw.cells[at('Peso (kg)')]))).toEqual([0.125, 1.25]);
    expect(rows.map((r) => Number(r.raw.cells[at('Precio')]))).toEqual([1234.56, 3500]);
    // 46085 = 2026-03-04; Excel shows «3/4/26».
    const cells = (tableRows.rows as Row[]).map((r) => (r.cells as Row[]).find((c) => c.column === String(at('Fecha')))!.value);
    expect(cells).toEqual(['2026-03-04', '2026-12-04']);
  });

  it('archivo agregado: solo se analiza ese y lo editado en el primero sigue igual', async () => {
    const run = await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(3)]) });
    const [first] = await rowsOf(run);
    await db().import_staging_rows.update({
      where: { id: first.id },
      data: { edited: true, raw: { ...first.raw, edits: { '0': 'Nombre a mano' } } },
    });
    const added = await addFile(a, run, 'dos.csv', csv([PRODUCT_HEADERS, ...products(2, 10)]));
    const sources = await sourcesOf(run);
    expect(new Set(downloads)).toEqual(new Set([sources.find((s) => s.id === added)!.s3_key]));
    const tables = await tablesOf(run);
    expect(tables.map((t) => [t.source_id, t.row_count])).toEqual([[sources[0].id, 3], [added, 2]]);
    const kept = (await rowsOf(run, tables[0]))[0];
    expect(kept).toMatchObject({ id: first.id, edited: true, raw: { edits: { '0': 'Nombre a mano' } } });
  });

  it('versión corregida: las filas iguales conservan la edición y las del archivo viejo salen', async () => {
    const run = await analyzed(a, {
      'lista.xlsx': xlsx({ Productos: [PRODUCT_HEADERS, ...products(3)], Otros: [PRODUCT_HEADERS, ...products(2, 50)] }),
    });
    const [source] = await sourcesOf(run);
    const before = await rowsOf(run, (await tablesOf(run))[0]);
    for (const row of before.slice(0, 2)) {
      await db().import_staging_rows.update({
        where: { id: row.id },
        data: { edited: true, raw: { ...row.raw, edits: { '0': `A mano ${row.row_number}` } } },
      });
    }
    const fixed = products(4);
    fixed[1][2] = 99_000; // the second product changed in the corrected file
    const corrected = await addFile(a, run, 'lista v2.xlsx', xlsx({ Productos: [PRODUCT_HEADERS, ...fixed] }), source.id);

    const live = (await tablesOf(run)).filter((t) => t.status !== 'skipped');
    expect(live.map((t) => t.source_id)).toEqual([corrected]);
    const rows = await rowsOf(run);
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.raw.edits?.['0'] ?? null)).toEqual([`A mano ${before[0].row_number}`, null, null, null]);
    expect((await review(a, run)).tables).toHaveLength(1);

    // «Reintentar análisis» never brings the replaced file back.
    await reanalyze(a, run);
    expect(await rowsOf(run)).toHaveLength(4);
  });

  it('versión corregida de un archivo mapeado a mano: siguen el módulo, las columnas y la edición, sin volver a preguntar', async () => {
    const rare = [['Alfa', 'Beta', 'Gama'], ['x1', 'y1', 'z1'], ['x2', 'y2', 'z2']];
    const run = await analyzed(a, { 'raro.csv': csv(rare) });
    const [source] = await sourcesOf(run);
    const [aside] = await tablesOf(run);
    // Nobody knows it: it is only kept until the person says what it is (u6-03).
    await edit(a, run, (s, revision) => s.moveTable(run.public_id, aside.id, { revision, target_key: 'products' }));
    await reanalyze(a, run);
    const [table] = await tablesOf(run);
    await setColumn(a, run, table, 'Alfa', 'name');
    await setColumn(a, run, table, 'Beta', 'sku');
    await editCell(a, run, table, (await rowsOf(run))[0], 'Alfa', 'Nombre a mano');

    await addFile(a, run, 'raro v2.csv', csv([...rare, ['x3', 'y3', 'z3']]), source.id);
    const [fixed, ...others] = await liveTables(run);
    expect(others).toEqual([]);
    expect(fixed).toMatchObject({ target_key: 'products', row_count: 3 });
    expect(fieldsOf(fixed)).toEqual({ Alfa: 'name', Beta: 'sku', Gama: null });
    expect((await rowsOf(run)).map((r) => r.data)).toEqual([
      expect.objectContaining({ name: 'Nombre a mano', sku: 'y1' }),
      expect.objectContaining({ name: 'x2', sku: 'y2' }),
      expect.objectContaining({ name: 'x3', sku: 'y3' }),
    ]);
    expect((await openCards(run)).map((c) => c.kind)).not.toContain('target');
  });

  it('versión corregida: la columna puesta a mano la sigue aunque cambie de lugar, y la hoja «No importar» sigue fuera', async () => {
    const headers = [...PRODUCT_HEADERS, 'Zeta'];
    const list = products(3).map((p) => [...p, `nota ${p[1]}`]);
    const notes = [PRODUCT_HEADERS, ...products(2, 80)];
    const run = await analyzed(a, { 'lista.xlsx': xlsx({ Productos: [headers, ...list], Vieja: notes }) });
    const [source] = await sourcesOf(run);
    const [table, old] = await tablesOf(run);
    await setColumn(a, run, table, 'Zeta', 'description');
    await edit(a, run, (s, revision) => s.moveTable(run.public_id, old.id, { revision, target_key: null }));

    const moved = [['Zeta', ...PRODUCT_HEADERS], ...list.map((p) => [p[3], ...p.slice(0, 3)])];
    await addFile(a, run, 'lista v2.xlsx', xlsx({ Vieja: notes, Productos: moved }), source.id);
    const live = await liveTables(run);
    expect(live.map((t) => [t.locator, t.status === 'skipped'])).toEqual([['Vieja', true], ['Productos', false]]);
    expect(fieldsOf(live[1])).toMatchObject({ Zeta: 'description', SKU: 'sku' });
    expect(await rowsOf(run)).toHaveLength(3);
  });

  it('versión corregida: conserva la edición de una fila igual aunque sea del SKU, y aunque la hoja cambie de posición', async () => {
    const run = await analyzed(a, { 'lista.xlsx': xlsx({ Productos: [PRODUCT_HEADERS, ...products(3)] }) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    const [first, second] = await rowsOf(run);
    await editCell(a, run, table, first, 'SKU', 'SKU-NUEVO');
    await editCell(a, run, table, second, 'Nombre', 'A mano');

    const book = { Clientes: customers(2), Productos: [PRODUCT_HEADERS, ...products(4)] };
    await addFile(a, run, 'lista v2.xlsx', xlsx(book), source.id);
    const live: Record<string, Row> = Object.fromEntries((await liveTables(run)).map((t) => [t.locator, t]));
    expect(Object.values(live).map((t) => t.target_key).sort()).toEqual(['customers', 'products']);
    expect((await rowsOf(run, live.Productos)).map((r) => [r.data.sku, r.data.name])).toEqual([
      ['SKU-NUEVO', 'Producto 1'],
      ['SKU-2', 'A mano'],
      ['SKU-3', 'Producto 3'],
      ['SKU-4', 'Producto 4'],
    ]);
  });

  const BIRTHDAYS = ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Fecha de nacimiento'];
  const person = (i: number, birthday: string) => [`Ana ${i}`, 'Pérez', 'CC', `10203040${i}`, birthday];
  const exclude = (store: SpecStore, run: SpecRun, table: Row, row: Row) =>
    edit(store, run, (s, revision) => s.setRowExcluded(run.public_id, table.id, row.row_ref, revision, true));

  it('versión corregida: una fecha que deja de ser ambigua por una fila nueva no borra lo editado ni lo excluido', async () => {
    const list = [person(1, '03/04/1990'), person(2, '05/06/1991'), person(3, '07/08/1992')];
    const run = await analyzed(a, { 'clientes.csv': csv([BIRTHDAYS, ...list]) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    const [first, second] = await rowsOf(run);
    await editCell(a, run, table, first, 'Nombres', 'Ana Maria');
    await exclude(a, run, table, second);

    await addFile(a, run, 'clientes v2.csv', csv([BIRTHDAYS, ...list, person(4, '25/12/1992')]), source.id);
    const rows = await rowsOf(run);
    // The text the staging keeps did change: that is what used to lose them.
    expect([first.raw.cells[4], rows[0].raw.cells[4]]).toEqual(['03/04/1990', '1990-04-03']);
    expect(rows.map((r) => [r.data.first_name, r.edited, r.excluded])).toEqual([
      ['Ana Maria', true, false],
      ['Ana 2', false, true],
      ['Ana 3', false, false],
      ['Ana 4', false, false],
    ]);
  });

  it('versión corregida: un decimal que deja de ser ambiguo, una columna nueva delante y otra que ya no viene', async () => {
    const headers = ['Nombre', 'SKU', 'Precio', 'Peso (kg)', 'Nota'];
    const run = await analyzed(a, {
      'pesos.xlsx': xlsx({ Hoja1: [headers, ['Azafrán', 'AZ-1', 1000, '1.250', 'x'], ['Canela', 'CA-1', 2000, '2.500', 'y']] }),
    });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    const [first, second] = await rowsOf(run);
    await editCell(a, run, table, first, 'Nombre', 'A mano');
    await exclude(a, run, table, second);

    const v2 = [
      ['Zeta', ...headers.slice(0, 4)],
      ['z', 'Azafrán', 'AZ-1', 1000, '1.250'],
      ['z', 'Canela', 'CA-1', 2000, '2.500'],
      ['z', 'Clavos', 'CL-1', 3000, '1.5'],
    ];
    await addFile(a, run, 'pesos v2.xlsx', xlsx({ Hoja1: v2 }), source.id);
    expect((await rowsOf(run)).map((r) => [r.data.name, r.data.sku, r.excluded])).toEqual([
      ['A mano', 'AZ-1', false],
      ['Canela', 'CA-1', true],
      ['Clavos', 'CL-1', false],
    ]);
  });

  it('versión corregida: la fila agregada a mano pasa a la tabla nueva, una sola vez aunque el worker muera', async () => {
    const run = await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(2)]) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    const { row_refs } = await edit(a, run, (s, revision) => s.addRows(run.public_id, table.id, { revision }));
    await edit(a, run, (s, revision) =>
      s.editRow(run.public_id, table.id, row_refs[0], { revision, cells: { '0': 'Escrito a mano', '1': 'MANO-1' } }),
    );
    // Killed once the row is in the new table and before the old one leaves.
    const obsolete = jest.spyOn(app.get(ImportStagingDecisionsService), 'obsoleteTable');
    const validate = jest.spyOn(app.get(ImportStagingValidationService), 'revalidateTable').mockRejectedValueOnce(new Error('SIGKILL'));
    jest.spyOn(app.get(ImportAnalysisRunWriter), 'fail').mockResolvedValue(false);
    const lifecycle = app.get(ImportRunLifecycleService);
    await inStore(a, () =>
      lifecycle.uploadSmall(
        run.public_id,
        { buffer: csv([PRODUCT_HEADERS, ...products(3)]), mimetype: 'text/csv', originalname: 'v2.csv' },
        { replaces_source_id: source.id },
      ),
    );
    await inStore(a, async () => lifecycle.analyze(run.public_id, { revision: (await runOf(run)).revision }));
    await work(jobs.at(-1)!);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(obsolete).not.toHaveBeenCalled();
    expect(await work(jobs.at(-1)!)).toEqual({ outcome: 'analyzed' });
    const [fixed, ...others] = await liveTables(run);
    expect(others).toEqual([]);
    expect(fixed.row_count).toBe(4);
    expect((await rowsOf(run)).map((r) => [r.data.sku, r.data.name, r.edited])).toEqual([
      ['SKU-1', 'Producto 1', false],
      ['SKU-2', 'Producto 2', false],
      ['SKU-3', 'Producto 3', false],
      ['MANO-1', 'Escrito a mano', true],
    ]);
  });

  it('«Quedarme con la primera» sigue al volver a analizar y en la versión corregida', async () => {
    const repeated = [['Uno', 'SKU-1', 1000], ['Uno', 'SKU-1', 2000], ['Dos', 'SKU-2', 3000]];
    const run = await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...repeated]) });
    const [source] = await sourcesOf(run);
    const cards = async () =>
      (await db().import_decisions.findMany({ where: { run_id: run.id, kind: 'duplicate', status: { not: 'obsolete' } } })) as Row[];
    const [card] = await cards();
    await edit(a, run, (s, revision) => s.decide(run.public_id, card.id, { revision, value: 'keep_first' }));
    const check = async (rows: number) => {
      expect((await cards()).map((c) => [c.chosen.value, c.chosen_by])).toEqual([['keep_first', 'user']]);
      const actions = (await rowsOf(run)).map((r) => r.action);
      expect(actions).toHaveLength(rows);
      expect(actions.slice(0, 2)).toEqual(['create', 'skip']);
    };
    await check(3);
    await reanalyze(a, run);
    await check(3);
    await addFile(a, run, 'uno v2.csv', csv([PRODUCT_HEADERS, ...repeated, ['Tres', 'SKU-3', 4000]]), source.id);
    await check(4);
  });

  it('pesos de Excel todos «d.ddd»: responder la pregunta de formato cambia el dato, y sigue en la versión corregida', async () => {
    const headers = ['Nombre', 'SKU', 'Precio', 'Peso (kg)'];
    const list = [['Azafrán', 'AZ-1', 1000, 1.25], ['Canela', 'CA-1', 2000, 2.5]];
    const tune = (sheet: XLSX.WorkSheet) => {
      for (const cell of ['D2', 'D3', 'D4']) if (sheet[cell]) sheet[cell].z = '0.000';
    };
    const run = await analyzed(a, { 'pesos.xlsx': xlsx({ Hoja1: [headers, ...list] }, tune) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    await setColumn(a, run, table, 'Peso (kg)', 'weight');
    const card = (await openCards(run)).find((c) => c.kind === 'format')!;
    await edit(a, run, (s, revision) => s.decide(run.public_id, card.id, { revision, value: 'dot' }));
    expect((await rowsOf(run)).map((r) => Number(r.data.weight))).toEqual([1.25, 2.5]);

    // One more row settles the column by itself: the answer must not distort it.
    await addFile(a, run, 'pesos v2.xlsx', xlsx({ Hoja1: [headers, ...list, ['Clavos', 'CL-1', 3000, 0.125]] }, tune), source.id);
    expect((await rowsOf(run)).map((r) => Number(r.data.weight))).toEqual([1.25, 2.5, 0.125]);
  });

  it('precios escritos «$ 5.000»: la respuesta «coma» no daña la fila nueva de la versión corregida, y «punto» sí cambia el dato', async () => {
    const list = [['Arroz', 'A-1', '$ 5.000'], ['Café', 'C-1', '$ 45.900']];
    const book = (rows: unknown[][]) => xlsx({ Hoja1: [PRODUCT_HEADERS, ...rows] });
    const prices = async (run: SpecRun) => (await rowsOf(run)).map((r) => Number(r.data.base_price));
    const answer = async (run: SpecRun, value: string) => {
      const card = (await openCards(run)).find((c) => c.kind === 'format')!;
      await edit(a, run, (s, revision) => s.decide(run.public_id, card.id, { revision, value }));
    };
    const run = await analyzed(a, { 'precios.xlsx': book(list) });
    const [source] = await sourcesOf(run);
    await answer(run, 'comma');
    expect(await prices(run)).toEqual([5000, 45900]);
    await addFile(a, run, 'precios v2.xlsx', book([...list, ['Sal', 'S-1', '$ 1.234,50']]), source.id);
    expect(await prices(run)).toEqual([5000, 45900, 1234.5]);

    const other = await analyzed(a, { 'precios.xlsx': book(list) });
    await answer(other, 'dot');
    expect(await prices(other)).toEqual([5, 45.9]);
  });

  it.each([
    ['dañada', () => Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x00, 0x13])],
    ['solo con encabezados', () => xlsx({ Productos: [PRODUCT_HEADERS] })],
  ])('versión corregida %s: sigue el archivo anterior con sus ediciones, y la siguiente corrección buena sí entra', async (_name, broken) => {
    const run = await analyzed(a, { 'lista.xlsx': xlsx({ Productos: [PRODUCT_HEADERS, ...products(3)] }) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    await editCell(a, run, table, (await rowsOf(run))[0], 'Nombre', 'A mano');

    const bad = await addFile(a, run, 'lista v2.xlsx', broken(), source.id);
    const after = await runOf(run);
    expect(after.status).not.toBe('failed');
    expect(after.error_detail.sources).toEqual([expect.objectContaining({ source_id: bad })]);
    expect((await rowsOf(run, table)).map((r) => r.data.name)).toEqual(['A mano', 'Producto 2', 'Producto 3']);
    expect((await review(a, run)).tables).toHaveLength(1);

    // Another file added meanwhile does not lose sight of the good one.
    await addFile(a, run, 'otro.csv', csv([PRODUCT_HEADERS, ...products(2, 40)]));
    expect(await rowsOf(run)).toHaveLength(5);
    expect((await runOf(run)).error_detail.sources).toEqual([expect.objectContaining({ source_id: bad })]);

    await addFile(a, run, 'lista v3.xlsx', xlsx({ Productos: [PRODUCT_HEADERS, ...products(4)] }), bad);
    expect((await rowsOf(run)).map((r) => r.data.name).sort()).toEqual(
      ['A mano', 'Producto 2', 'Producto 3', 'Producto 4', 'Producto 40', 'Producto 41'].sort(),
    );
    expect((await runOf(run)).error_detail?.sources).toBeUndefined();
  });

  it.each([
    ['al guardar las columnas', () => jest.spyOn(ImportCascadePersistenceService.prototype as any, 'followPerson')],
    ['al escribir las filas', () => jest.spyOn(app.get(ImportStagingRepository), 'insertChunk')],
  ])('matar el worker %s de la versión corregida: el reintento conserva lo de la persona', async (_name, step) => {
    const run = await analyzed(a, { 'lista.xlsx': xlsx({ Productos: [[...PRODUCT_HEADERS, 'Zeta'], ...products(3).map((p) => [...p, 'n'])] }) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    await setColumn(a, run, table, 'Zeta', 'description');
    await editCell(a, run, table, (await rowsOf(run))[0], 'SKU', 'SKU-NUEVO');
    step().mockRejectedValueOnce(new Error('SIGKILL'));
    jest.spyOn(app.get(ImportAnalysisRunWriter), 'fail').mockResolvedValue(false);
    const lifecycle = app.get(ImportRunLifecycleService);
    const body = xlsx({ Productos: [[...PRODUCT_HEADERS, 'Zeta'], ...products(4).map((p) => [...p, 'n'])] });
    await inStore(a, () =>
      lifecycle.uploadSmall(run.public_id, { buffer: body, mimetype: XLSX_MIME, originalname: 'v2.xlsx' }, { replaces_source_id: source.id }),
    );
    await inStore(a, async () => lifecycle.analyze(run.public_id, { revision: (await runOf(run)).revision }));
    await work(jobs.at(-1)!);
    expect(await runOf(run)).toMatchObject({ status: 'analyzing' });
    expect(await work(jobs.at(-1)!)).toEqual({ outcome: 'analyzed' });
    const [fixed, ...others] = await liveTables(run);
    expect(others).toEqual([]);
    expect(fieldsOf(fixed)).toMatchObject({ Zeta: 'description' });
    expect((await rowsOf(run)).map((r) => r.data.sku)).toEqual(['SKU-NUEVO', 'SKU-2', 'SKU-3', 'SKU-4']);
  });

  it('un código con puntos se guarda como vino, y solo se vuelve número en un campo de cifras', async () => {
    const run = await analyzed(a, {
      'raro.csv': csv([['Nombre', 'Llave', 'Modelo'], ['Uno', '01.02.003', '10.500'], ['Dos', '01.02.004', '11.500']]),
    });
    const [table] = await tablesOf(run);
    expect((await rowsOf(run)).map((r) => r.raw.cells)).toEqual([['Uno', '01.02.003', '10.500'], ['Dos', '01.02.004', '11.500']]);
    if (table.target_key !== 'products') {
      await edit(a, run, (s, revision) => s.moveTable(run.public_id, table.id, { revision, target_key: 'products' }));
    }
    await setColumn(a, run, table, 'Llave', 'sku');
    await setColumn(a, run, table, 'Modelo', 'base_price');
    expect((await rowsOf(run)).map((r) => [r.data.sku, r.data.base_price])).toEqual([
      ['01.02.003', '10500'],
      ['01.02.004', '11500'],
    ]);
  });

  it('un archivo solo con encabezados no termina «Listo» y vacío', async () => {
    const run = await upload(a, { 'vacio.csv': csv([PRODUCT_HEADERS]) });
    await expect(work(jobOf(a, run, 0))).rejects.toThrow('IMPORT_ANALYSIS_FILE_UNREADABLE');
    expect(await runOf(run)).toMatchObject({ status: 'failed', failure_code: 'file_unreadable' });
  });

  it('versión corregida: la tabla que la persona escribió a mano no es del archivo y se queda', async () => {
    const run = await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(2)]) });
    const [source] = await sourcesOf(run);
    const manual = await edit(a, run, (s, revision) =>
      s.createManualTable(run.public_id, { revision, target_key: 'products', source_id: source.id }),
    );
    const table = (await tablesOf(run)).find((t) => String(t.id) === manual.table_id)!;
    await edit(a, run, (s, revision) => s.addRows(run.public_id, table.id, { revision }));
    await addFile(a, run, 'uno v2.csv', csv([PRODUCT_HEADERS, ...products(3)]), source.id);
    expect((await liveTables(run)).map((t) => [t.is_manual, t.row_count]).sort()).toEqual([[false, 3], [true, 1]]);
  });

  it('volver a analizar no crea tablas ni filas y conserva lo decidido', async () => {
    const run = await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(5)]) });
    const [table] = await tablesOf(run);
    await setColumn(a, run, table, 'Precio', null);
    await editCell(a, run, table, (await rowsOf(run))[0], 'Nombre', 'A mano');
    const before = (await rowsOf(run)).map((r) => r.id);
    await reanalyze(a, run);
    expect(await tablesOf(run)).toHaveLength(1);
    expect((await rowsOf(run)).map((r) => r.id)).toEqual(before);
    expect(fieldsOf((await tablesOf(run))[0])).toEqual({ Nombre: 'name', SKU: 'sku', Precio: null });
    expect((await rowsOf(run))[0].data).toEqual(expect.objectContaining({ name: 'A mano' }));
  });

  it('cupo de staging lleno: tarjeta staging_capacity, nunca failed; al liberarlo se reintenta', async () => {
    const run = await upload(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(3)]) });
    jest.spyOn(app.get(ImportStagingRepository), 'liveStagingRuns').mockResolvedValue([
      { public_id: 'otro', number: 1, created_at: new Date(), rows: IMPORT_LIMITS.maxLiveStagingRowsPerStore },
    ] as any);
    expect(await work(jobOf(a, run, 0))).toEqual({ outcome: 'analyzed' });
    expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect((await openCards(run)).map((c) => c.kind)).toContain('staging_capacity');
    expect(await rowsOf(run)).toHaveLength(0);

    // A row by hand would take the number of one of the file.
    const [table] = await tablesOf(run);
    await expect(edit(a, run, (s, revision) => s.addRows(run.public_id, table.id, { revision, count: 3 }))).rejects.toMatchObject({
      message: expect.stringContaining('vuelve a analizar'),
    });

    jest.restoreAllMocks();
    await reanalyze(a, run);
    expect((await openCards(run)).map((c) => c.kind)).not.toContain('staging_capacity');
    expect((await rowsOf(run)).map((r) => r.data.sku)).toEqual(['SKU-1', 'SKU-2', 'SKU-3']);
    await edit(a, run, (s, revision) => s.addRows(run.public_id, table.id, { revision }));
    expect(await rowsOf(run)).toHaveLength(4);
  });

  it('versión corregida sin cupo: lo que la persona mapea entretanto en la tabla viva sigue al reintentar', async () => {
    const file = (n: number) => csv([[...PRODUCT_HEADERS, 'Zeta'], ...products(n).map((p) => [...p, 'nota'])]);
    const run = await analyzed(a, { 'uno.csv': file(2) });
    const [source] = await sourcesOf(run);
    const [table] = await tablesOf(run);
    jest.spyOn(app.get(ImportStagingRepository), 'liveStagingRuns').mockResolvedValue([
      { public_id: 'otro', number: 1, created_at: new Date(), rows: IMPORT_LIMITS.maxLiveStagingRowsPerStore },
    ] as any);
    await addFile(a, run, 'uno v2.csv', file(3), source.id);
    expect((await openCards(run)).map((c) => c.kind)).toContain('staging_capacity');
    await setColumn(a, run, table, 'Zeta', 'description');

    jest.restoreAllMocks();
    await reanalyze(a, run);
    const [fixed, ...others] = await liveTables(run);
    expect(others).toEqual([]);
    expect(fieldsOf(fixed)).toMatchObject({ Zeta: 'description', SKU: 'sku' });
    expect((await rowsOf(run)).map((r) => r.data.description)).toEqual(['nota', 'nota', 'nota']);
    expect((await openCards(run)).filter((c) => c.kind === 'column')).toEqual([]);
  });

  it('avisos: el de proveedores se va si la persona usa la columna, el de formato al responder, y Revisar los entrega', async () => {
    const list = [['Arroz', 'A-1', '$ 5.000', 'P-1'], ['Café', 'C-1', '$ 45.900', 'P-2']];
    const run = await analyzed(a, { 'uno.xlsx': xlsx({ Hoja1: [[...PRODUCT_HEADERS, 'Código proveedor'], ...list] }) });
    const [table] = await tablesOf(run);
    const shown = async () => (((await review(a, run)).tables as Row[])[0].notices ?? []).map((n: Row) => n.key).sort();
    const [doubt, supplier] = ['imports.notice.doubtful_format', 'imports.notice.supplier_column_not_loaded'];
    expect(await shown()).toEqual([doubt, supplier]);
    const card = (await openCards(run)).find((c) => c.kind === 'format')!;
    await edit(a, run, (s, revision) => s.decide(run.public_id, card.id, { revision, value: 'comma' }));
    expect(await shown()).toEqual([supplier]);
    await setColumn(a, run, table, 'Código proveedor', 'sku');
    expect((await rowsOf(run)).map((r) => r.data.sku)).toEqual(['P-1', 'P-2']);
    expect(await shown()).toEqual([]);
    await reanalyze(a, run);
    expect(await shown()).toEqual([]);
    await setColumn(a, run, table, 'Código proveedor', null);
    expect(await shown()).toEqual([supplier]);
  });

  it.each([
    ['con NIT', ['Proveedor', 'NIT proveedor'], ['Granos SAS', '900.123.456-8']],
    ['sin NIT', ['Proveedor'], ['Granos SAS']],
    ['solo con el NIT', ['NIT proveedor'], ['900.123.456-8']],
    ...['Nombre del proveedor', 'Proveedores', 'Proveedor principal', 'Razón social proveedor', 'Código proveedor'].map(
      (header): [string, string[], string[]] => [`«${header}»`, [header], ['Granos SAS']],
    ),
  ])('productos con columna Proveedor %s: 0 tablas de proveedores y el aviso', async (_name, headers, cells) => {
    const run = await analyzed(a, {
      'productos.csv': csv([[...PRODUCT_HEADERS, ...headers], ...products(3).map((p) => [...p, ...cells])]),
    });
    const tables = await tablesOf(run);
    expect(tables.map((t) => t.target_key)).toEqual(['products']);
    expect(fieldsOf(tables[0])).toMatchObject(Object.fromEntries(headers.map((h) => [h, null])));
    expect(noticesOf(tables[0])).toEqual(['imports.notice.supplier_column_not_loaded']);
    expect((await openCards(run)).filter((c) => c.kind === 'column')).toEqual([]);
    expect((await rowsOf(run)).flatMap((r) => (r.errors as Row[]) ?? []).filter((e) => e.severity === 'error')).toEqual([]);
    expect(((await review(a, run)).relations as Row[]).filter((r) => r.to_target === 'suppliers')).toEqual([]);
  });

  it('una tabla que la persona dice que es de productos: «Proveedor» queda sin mapear y con el aviso; al cambiarla de módulo se va', async () => {
    const run = await analyzed(a, {
      'raro.csv': csv([['Alfa', 'Beta', 'Gama', 'Proveedor'], ['x1', 'y1', 'z1', 'Granos SAS'], ['x2', 'y2', 'z2', 'Café SA']]),
    });
    const [table] = await tablesOf(run);
    expect(table.target_key).toBeNull();
    const move = (target_key: string) =>
      edit(a, run, (s, revision) => s.moveTable(run.public_id, table.id, { revision, target_key }));
    await move('products');
    const [products] = await tablesOf(run);
    expect(fieldsOf(products).Proveedor).toBeNull();
    expect(noticesOf(products)).toEqual(['imports.notice.supplier_column_not_loaded']);
    expect(((await review(a, run)).relations as Row[]).filter((r) => r.to_target === 'suppliers')).toEqual([]);
    await reanalyze(a, run);
    expect(noticesOf((await tablesOf(run))[0])).toEqual(['imports.notice.supplier_column_not_loaded']);
    await move('customers');
    expect(noticesOf((await tablesOf(run))[0])).toEqual([]);
  });

  it('hoja o CSV con más de 200 columnas: la tabla avisa que se leyeron las primeras 200; las demás tablas no', async () => {
    const wide = (rows: unknown[][]) => rows.map((row, r) => [...row, ...Array.from({ length: 200 }, (_, c) => (r ? '' : `Extra ${c}`))]);
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({ Anchos: wide([PRODUCT_HEADERS, ...products(2)]), Normales: [PRODUCT_HEADERS, ...products(2, 50)] }),
      'ancho.csv': csv(wide([PRODUCT_HEADERS, ...products(2, 90)])),
    });
    const view = await review(a, run);
    const said = Object.fromEntries((view.tables as Row[]).map((t) => [t.locator, (t.notices ?? []).filter((n: Row) => n.key.endsWith('columns_truncated'))]));
    const notice = { key: 'imports.notice.columns_truncated', params: { max: '200' } };
    expect(said).toEqual({ Anchos: [notice], Normales: [], 'ancho.csv': [notice] });
  });

  it('dos tiendas: cada una ve solo lo suyo y el trabajo de una no toca la otra', async () => {
    const [mine, other] = [
      await analyzed(a, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(2)]) }),
      await analyzed(b, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(4)]) }),
    ];
    for (const [store, run, count] of [[a, mine, 2], [b, other, 4]] as const) {
      const rows = await rowsOf(run);
      expect(rows).toHaveLength(count);
      expect(new Set(rows.map((r) => `${r.store_id}/${r.organization_id}`))).toEqual(
        new Set([`${store.store_id}/${store.organization_id}`]),
      );
    }
    // A job of store B naming the run of store A does nothing.
    const crossed = { ...jobOf(b, mine, 0) };
    expect(await work(crossed)).toEqual({ outcome: 'skipped' });
    expect(await inStore(b, async () => await (prisma as any).import_staging_rows.count({ where: { run_id: mine.id } }))).toBe(0);
  });

  it('la cascada quedó montada: la carga recuerda el mapeo confirmado y el siguiente archivo igual lo trae resuelto', async () => {
    const headers = ['Nombre', 'SKU', 'Precio', 'Dato raro'];
    const file = (from: number) => csv([headers, ...products(3, from).map((p) => [...p, 'algo'])]);
    const run = await analyzed(a, { 'uno.csv': file(1) });
    const [table] = await tablesOf(run);
    const map = (table.column_map as Row[]).map((c) => (c.header === 'Dato raro' ? { ...c, field: 'description' } : c));
    await inStore(a, () =>
      app.get(ImportCascadeService).rememberConfirmed({
        store_id: a.store_id,
        organization_id: a.organization_id,
        tables: [{ headers, format: 'sheet', target_key: 'products', movement: table.movement, column_map: map }] as any,
      }),
    );
    const next = await analyzed(a, { 'dos.csv': file(20) });
    expect(fieldsOf((await tablesOf(next))[0])).toMatchObject({ 'Dato raro': 'description' });
  });

  // ─── u6-00 · alcance de B1 (§16.1, §18.2, §18.4) ────────────────────────

  const SALES_HEADERS = ['Fecha', 'Producto', 'Cantidad', 'Total'];
  const sales = (n: number): unknown[][] =>
    Array.from({ length: n }, (_, i) => ['2025-11-03', `Producto ${i}`, 2, 5000 + i]);
  const confirmRun = async (store: SpecStore, run: SpecRun) =>
    inStore(store, async () =>
      app.get(ImportRunLifecycleService).confirm(run.public_id, { revision: (await runOf(run)).revision }),
    );

  it('B1 · libro con Productos, Clientes y Ventas: cargan las dos primeras, Ventas sale con su aviso y se confirma', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        Productos: [PRODUCT_HEADERS, ...products(3, 700)],
        Clientes: customers(2),
        Ventas: [SALES_HEADERS, ...sales(4)],
      }),
    });
    const tables = await tablesOf(run);
    expect(tables.map((t) => [t.target_key, t.movement, t.unsupported_kind])).toEqual([
      ['products', 'create', null],
      ['customers', 'create', null],
      [null, null, 'historical_sales'],
    ]);
    expect(await rowsOf(run, tables[2])).toEqual([]);
    expect(await runOf(run)).toMatchObject({ status: 'ready' });
    expect(await review(a, run)).toMatchObject({ confirm_mode: 'load', can_confirm: true });
    await confirmRun(a, run);
    expect((await runOf(run)).status).toBe('queued');
  });

  it('u5-54 · el libro real de un negocio: 10 tablas reconocidas sin preguntar qué datos tienen, y el título de cada tabla cuenta', async () => {
    const run = await analyzed(a, { 'negocio-completo.xlsx': fs.readFileSync(path.resolve(__dirname, '../classify/cascade/testing/negocio-completo.xlsx')) });
    expect((await tablesOf(run)).map((t) => [t.locator, t.target_key ?? t.deferred_kind ?? t.unsupported_kind])).toEqual([
      ['Productos', 'products'],
      ['Hoja2', 'customers'],
      ['Proveedores', 'suppliers'],
      ['Ventas 2026', 'historical_sales'],
      ['Gastos', 'expenses'],
      ['Asientos', 'journal_entries'],
      ['PUC', 'chart_of_accounts'],
      ['Cartera', 'receivables_opening'],
      ['tabla 1 de Todo junto', 'products'],
      ['tabla 2 de Todo junto', 'customers'],
    ]);
    const asked = await db().import_decisions.findMany({ where: { run_id: run.id, status: 'open', kind: { in: ['target', 'format'] } } });
    expect(asked).toEqual([]);
  });

  describe('u5-54 · el nombre del archivo frena la regla de Clientes, no decide', () => {
    // ZIP opens in a later phase.
    useImportScope({ formats: ['csv', 'zip'] }, []);
    const people = csv([['Nombre', 'Cédula', 'Celular'], ['Ana Prueba', '1090000900', '3005550090'], ['Luis Prueba', '52123456', '3005550091']]);
    const zipOf = (name: string) => {
      const zip = new AdmZip();
      zip.addFile(name, people);
      return zip.toBuffer();
    };

    it.each<[string, string, Buffer, boolean]>([
      ['un CSV con el nombre del negocio', 'ferreteria-el-tornillo.csv', people, true],
      ['un CSV de empleados', 'empleados.csv', people, false],
      ['el mismo CSV del negocio dentro de un ZIP', 'datos.zip', zipOf('ferreteria-el-tornillo.csv'), true],
      ['un CSV de empleados dentro de un ZIP', 'datos.zip', zipOf('empleados.csv'), false],
    ])('%s', async (_what, name, body, customers) => {
      const run = await analyzed(a, { [name]: body });
      expect((await tablesOf(run)).map((t) => t.target_key)).toEqual([customers ? 'customers' : null]);
    });
  });

  /**
   * u6-03 · como dueño que sube el libro de su otro sistema, quiero que lo que
   * no tiene módulo se guarde para consulta, para confirmarlo sin responder
   * nada y sin que cree facturas, órdenes, abonos ni inventario.
   */
  it('u6-03 · Ventas, Cotizaciones, Kardex, Compras anteriores y una hoja desconocida: se confirma, las cinco quedan en el archivo y ningún módulo cambia', async () => {
    const MODULES = [
      ...['products', 'store_users', 'orders', 'sales_orders', 'invoices', 'quotations', 'payments', 'purchase_orders'],
      ...['inventory_movements', 'inventory_adjustments', 'stock_levels', 'accounting_entries'],
    ];
    const written = async () =>
      Promise.all(MODULES.map(async (name) => [name, (await db().$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${name}"`))[0].n]));
    const before = await written();
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        Ventas: [['CUFE', 'No. factura', 'Fecha', 'Cliente', 'Total'], ['abc', 'FV-1', '2025-11-01', 'Ana', 9000]],
        Cotizaciones: [['Número', 'Fecha', 'Cliente', 'Teléfono', 'Total'], [12, '2025-11-01', 'Ana', '3001112233', 9000]],
        Kardex: [['Fecha', 'SKU', 'Producto', 'Tipo', 'Cantidad'], ['2025-11-01', 'A1', 'Café', 'Entrada', 10], ['2025-11-02', 'A1', 'Café', 'Salida', 3]],
        'Compras anteriores': [['Fecha', 'Proveedor', 'Producto', 'Cantidad', 'Costo'], ['2025-11-01', 'Granos', 'Café', 10, 5000]],
        Encuesta: [['Pregunta', 'Respuesta', 'Puntaje'], ['¿Volverías?', 'Sí', 5]],
      }),
    });
    const KINDS = ['historical_sales', 'quotes', 'inventory_movements', 'purchases_history', 'other'];
    const view = await review(a, run);
    expect(view).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
    expect(view.tables.map((t: Row) => [t.destination, t.unsupported_kind])).toEqual(KINDS.map((kind) => ['archive', kind]));
    expect(await openCards(run)).toEqual([]);

    await confirmRun(a, run);
    const job = jobs.at(-1)!;
    const { apply_job_id } = await runOf(run);
    await app.get(ImportApplyRunner, { strict: false }).execute(job as any, apply_job_id ?? 'job');
    expect((await runOf(run)).archive_status).toBe('pending');
    await app.get(ImportArchiveWriterService, { strict: false }).execute({ id: run.id, store_id: a.store_id });
    const kept = await db().import_archives.findMany({ where: { run_id: run.id }, include: { entries: true }, orderBy: { id: 'asc' } });
    expect(kept.map((t: Row) => [t.kind, t.status, t.entries.length])).toEqual(KINDS.map((kind, i) => [kind, 'complete', i === 2 ? 2 : 1]));
    expect(await written()).toEqual(before);
  });

  it('u6-03 · facturas ya hechas que también hablan de una cotización, una placa o un empleado: nadie pregunta, ningún módulo las recibe y se confirman como archivo', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        Vehículos: [['Factura', 'Fecha', 'Placa', 'Marca', 'Total'], ['FV-1', '2025-11-01', 'ABC123', 'Mazda', 9000]],
        Cotizaciones: [['Factura', 'Fecha', 'Cliente', 'NIT', 'Subtotal', 'IVA', 'Total'], ['FV-2', '2025-11-01', 'Ana', '900123456', 9000, 1710, 10710]],
        Hoja1: [['Factura', 'Fecha', 'Cliente', 'NIT', 'Subtotal', 'IVA', 'Total', 'Cotización'], ['FV-3', '2025-11-01', 'Ana', '900123456', 9000, 1710, 10710, 'C-8']],
        Hoja2: [['No. factura', 'Fecha', 'Total', 'Empleado', 'Vale'], ['FV-4', '2025-11-01', 9000, 'Ana Ruiz', 2000]],
      }),
    });
    expect(await openCards(run)).toEqual([]);
    const view = await review(a, run);
    expect(view).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
    expect(view.tables.map((t: Row) => [t.destination, t.unsupported_kind, t.move_to])).toEqual(Array(4).fill(['archive', 'historical_sales', []]));
    const tables = await tablesOf(run);
    expect(tables.map((t) => t.is_payroll)).toEqual([false, false, false, true]);
    for (const table of tables) {
      for (const target_key of ['products', 'customers', 'inventory_adjustments']) {
        const error = await edit(a, run, (s, revision) => s.moveTable(run.public_id, table.id, { revision, target_key })).then(() => null, (e: any) => e);
        expect(error?.getStatus?.()).toBe(422);
      }
    }
    await confirmRun(a, run);
    expect((await runOf(run)).status).toBe('queued');
  });

  it('u6-03 · «Prenda, Talla, Color, Cantidad» sin módulo que la explique: se pregunta y no se confirma sola', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({ Inventario: [['Prenda', 'Talla', 'Color', 'Cantidad'], ['Camisa', 'M', 'Azul', 4], ['Falda', 'S', 'Negro', 2]] }),
    });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, unsupported_kind: null, deferred_kind: null });
    expect((await openCards(run)).map((c) => c.kind)).toContain('target');
    expect((await review(a, run)).can_confirm).toBe(false);
  });

  it('u6-03 · planes separe y citas de más de 200 filas: basta una vigente al final, o una para hoy, para que no sean historial', async () => {
    const today = localDateString(new Date(), 'America/Bogota');
    const PLAN = ['Cliente', 'Artículo', 'Plazo', 'Total', 'Estado'];
    const AGENDA = ['Fecha', 'Hora', 'Cliente', 'Servicio'];
    const plans = (last: string) => [PLAN, ...Array.from({ length: 200 }, (_, i) => [`Cliente ${i}`, 'Nevera', 30, 9000, 'Entregado']), ['Rosa Zea', 'Nevera', 30, 9000, last]];
    const agenda = (last: string) => [AGENDA, ...Array.from({ length: 200 }, (_, i) => ['2025-01-02', '10:00', `Cliente ${i}`, 'Corte']), [last, '10:00', 'Rosa Zea', 'Corte']];
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        'Planes separe': plans('Vigente'),
        'Separes viejos': plans('Entregado'),
        Citas: agenda('2099-01-02'),
        'Citas de hoy': agenda(today),
        'Citas viejas': agenda('2025-01-03'),
      }),
    });
    const KINDS = ['layaway_opening', 'layaway_history', 'bookings_opening', 'bookings_opening', 'bookings_history'];
    expect((await tablesOf(run)).map((t) => t.deferred_kind ?? t.unsupported_kind)).toEqual(KINDS);
    expect((await review(a, run)).tables.map((t: Row) => t.deferred_kind ?? t.unsupported_kind)).toEqual(KINDS);
  });

  it('u6-03 · una hoja sin encabezados no va sola al archivo: nadie sabe qué es y se pregunta', async () => {
    const run = await analyzed(a, { 'libro.xlsx': xlsx({ Datos: [[1, 2, 3], [4, 5, 6], [7, 8, 9]] }) });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, unsupported_kind: null, deferred_kind: null });
  });

  it('B1 · repetidos desde el archivo: el producto de la tienda sale «Ya existe» y la «María» de la segunda hoja, «Posible repetido»', async () => {
    await db().products.create({ data: { store_id: a.store_id, name: 'De antes', slug: 'de-antes-u620', sku: 'ANTES-1', base_price: 1 } });
    const headers = ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo', 'Teléfono'];
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        Productos: [PRODUCT_HEADERS, ['De antes', 'ANTES-1', 5000], ['Nuevo', 'NUEVO-U620', 5000]],
        'Clientes Norte': [headers, ['María', 'Zuluaga', '', '', '', '3001112233'], ['Luis', 'Zea', 'CC', '71000001', '', '']],
        'Clientes Sur': [headers, ['MARIA', 'zuluaga', '', '', '', '573001112233'], ['Rosa', 'Zea', 'CC', '71000002', '', '']],
      }),
    });
    const tables = await tablesOf(run);
    expect(tables.map((t) => [t.target_key, t.movement])).toEqual([['products', 'create'], ['customers', 'create'], ['customers', 'create']]);
    const decided = async (table: Row) => (await rowsOf(run, table)).map((r) => [r.action, r.matched_by]);
    expect(await decided(tables[0])).toEqual([['skip', 'sku'], ['create', null]]);
    const known = (await rowsOf(run, tables[0]))[0].row_ref as string;
    expect(await decided(tables[1])).toEqual([['create', null], ['create', null]]);
    expect(await decided(tables[2])).toEqual([['skip', 'name'], ['create', null]]);
    expect((await rowsOf(run, tables[2]))[0].errors[0].message).toContain('de «Clientes Norte»');

    // O2 · straight from the file, nobody changes the module or «Qué hacer»: the choice is there and «Dejar como está» until it is made.
    await edit(a, run, (staging, revision) => staging.setExistingChoice(run.public_id, tables[0].id, known, { revision, choice: 'update' }));
    expect(await decided(tables[0])).toEqual([['update', 'sku'], ['create', null]]);
  });

  it('B1 · 500 productos y 12.000 ventas pasan a Revisar: las ventas no cuentan ni ocupan el staging', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': xlsx({
        Productos: [PRODUCT_HEADERS, ...products(500, 2000)],
        Ventas: [SALES_HEADERS, ...sales(12_000)],
      }),
    });
    expect(await runOf(run)).toMatchObject({ status: 'ready' });
    expect(await rowsOf(run)).toHaveLength(500);
  });

  it('B1 · 10.001 y 23.000 productos: tarjeta row_limit con el total, el máximo y qué hacer, sin escribir ni una fila', async () => {
    for (const [n, shown] of [[10_001, '10.001'], [23_000, '23.000']] as const) {
      const run = await analyzed(a, { 'lista.csv': csv([PRODUCT_HEADERS, ...products(n)]) });
      expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      expect(await rowsOf(run)).toEqual([]);
      const [card] = (await openCards(run)).filter((c) => c.kind === 'row_limit');
      expect(card.options).toEqual([{ value: 'remove_file', label: 'Quitar archivo' }]);
      const view = await review(a, run);
      expect(view).toMatchObject({ can_confirm: false });
      expect(view.sources[0].row_limit).toMatchObject({
        rows: n,
        max: 10_000,
        can_split: false,
        reason: `Hay ${shown} filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes`,
      });
    }
  });

  it('B1 · 50.001 filas leídas: row_limit antes de clasificar, aunque sean ventas', async () => {
    const run = await analyzed(a, { 'ventas.csv': csv([SALES_HEADERS, ...sales(50_001)]) });
    expect(await runOf(run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(await tablesOf(run)).toEqual([]);
    expect((await review(a, run)).sources[0].row_limit).toMatchObject({ rows: 50_001, max: 50_000, can_split: false });
  });

  describe('O5 · «Dividir en 2 importaciones» (u2-10)', () => {
    useImportScope({ max_rows: 50_000 }, []);

    /** «Analizar» answers 409 and leaves the import and its file where they were. */
    const stopsAtTheLimit = async (store: SpecStore, run: SpecRun): Promise<Row> => {
      const before = jobs.length;
      const error = await inStore(store, () => app.get(ImportsController).analyze(run.public_id, { revision: 0 })).then(() => null, (e) => e);
      expect(error).toMatchObject({ errorCode: 'IMPORT_RUN_ROW_LIMIT' });
      expect(jobs).toHaveLength(before);
      expect(await runOf(run)).toMatchObject({ status: 'uploaded', revision: 0 });
      return error.getResponse().details.row_limit;
    };

    it('un archivo que subió directo a S3 se cuenta al analizar o dividir: 120.000 filas → 409 en los dos, sin tocar el original', async () => {
      const run = await upload(a, { 'grande.csv': csv([PRODUCT_HEADERS, ...products(120_000)]) });
      await db().import_sources.updateMany({ where: { run_id: run.id }, data: { storage_status: 'pending_upload' } });
      expect(await stopsAtTheLimit(a, run)).toMatchObject({ can_split: false });
      await expect(inStore(a, () => app.get(ImportSplitService).requestSplit(run.public_id))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_ROW_LIMIT' });
      const [source] = await sourcesOf(run);
      expect(source).toMatchObject({ storage_status: 'pending_upload', row_count_estimate: expect.any(Number) });
      expect(objects.has(source.s3_key)).toBe(true);
      expect(await runOf(run)).toMatchObject({ status: 'uploaded', split_group_id: null });
    });

    it('51.000 filas de productos con sus variantes al final del archivo: 2 partes con cada producto entero y todas las filas contadas', async () => {
      // Its own store: part 2 takes the next number of the store.
      const store = await createStore('Dividir');
      const N = 17_000;
      const headers = ['Nombre', 'SKU', 'Precio', 'SKU padre', 'Talla'];
      const run = await upload(store, {});
      const body = csv([
        headers,
        ...Array.from({ length: N }, (_, i) => [`Camisa ${i}`, `DIV-${i}`, 1000 + i, '', '']),
        ...['S', 'M'].flatMap((size) => Array.from({ length: N }, (_, i) => [`Camisa ${i}`, `DIV-${i}-${size}`, 1000 + i, `DIV-${i}`, size])),
      ]);
      await inStore(store, () =>
        app.get(ImportRunLifecycleService).uploadSmall(run.public_id, { buffer: body, mimetype: 'text/csv', originalname: 'tallas.csv' }, {}),
      );
      // «Subir» already says it, and «Analizar» does not start.
      expect((await review(store, await runOf(run) as SpecRun)).sources[0].row_limit).toEqual({ rows: 3 * N, max: 50_000, split_max: 100_000, can_split: null });
      await stopsAtTheLimit(store, run);
      const queued = jobs.length;
      const analysis = jest.spyOn(app.get(ImportTableAnalysisService), 'analyze');
      await expect(inStore(store, () => app.get(ImportSplitService).requestSplit(run.public_id))).resolves.toEqual({ public_id: run.public_id });
      expect(await work(jobs.at(-1)!)).toEqual({ outcome: 'analyzed' });
      // One analysis for the two parts: part 2 is born read, with no job of its own.
      expect(jobs).toHaveLength(queued + 1);
      expect(analysis).toHaveBeenCalledTimes(1);
      analysis.mockRestore();

      const part1 = await runOf(run);
      const [part2] = await db().import_runs.findMany({ where: { split_group_id: part1.split_group_id, split_part: 2 } });
      expect(part1).toMatchObject({ split_part: 1, error_detail: { row_limit: { rows: 3 * N, can_split: true } } });
      expect(part1.row_count + part2.row_count).toBe(3 * N);
      expect(Math.abs(part1.row_count - part2.row_count)).toBeLessThanOrEqual(3);
      const [{ separated }] = await db().$queryRaw`
        SELECT count(*)::int AS separated FROM (
          SELECT COALESCE(NULLIF(data ->> 'parent_sku', ''), data ->> 'sku') FROM import_staging_rows
          WHERE run_id IN (${part1.id}, ${part2.id}) GROUP BY 1 HAVING count(DISTINCT run_id) > 1) x`;
      expect(separated).toBe(0);
      const ledgers = [...(await tablesOf(part1 as SpecRun)), ...(await tablesOf(part2))].map((t) => t.row_ledger);
      expect(ledgers.reduce((sum, l) => sum + l.received, 0)).toBe(3 * N);

      const [first, second] = [await review(store, part1 as SpecRun), await review(store, part2)];
      expect(first.split.siblings).toEqual([expect.objectContaining({ public_id: part2.public_id, part: 2 })]);
      expect(first).toMatchObject({ status: 'ready', can_confirm: true });
      expect(second).toMatchObject({ status: 'ready', can_confirm: false, split: { part: 2, blocked_by_part: 1 } });
    }, 400_000);
  });

  it('B1 · un archivo solo con Ventas se confirma con «Guardar archivo»; la otra tienda no lo ve', async () => {
    const run = await analyzed(a, { 'ventas.csv': csv([SALES_HEADERS, ...sales(5)]) });
    expect(await review(a, run)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true, missing_permissions: [] });
    await expect(confirmRun(b, run)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    await confirmRun(a, run);
    expect(await runOf(run)).toMatchObject({ status: 'queued', context: { confirm: { mode: 'save_only' } } });
    const [source] = await sourcesOf(run);
    expect(source.archive_key).toBe(`imports-archive/${a.organization_id}/${a.store_id}/${run.public_id}/${source.id}`);
    expect(objects.get(source.archive_key)).toEqual(objects.get(source.s3_key));
  });

  /** Why the table does not go to Productos by hand (the one module of this app with a stock column). */
  const refusal = async (run: SpecRun, table: Row): Promise<string> => {
    const error = await edit(a, run, (s, revision) =>
      s.moveTable(run.public_id, table.id, { revision, target_key: 'products' }),
    ).then(() => null, (e) => e);
    expect(error).toMatchObject({ errorCode: 'IMPORT_ROW_INVALID' });
    return error.getResponse().message;
  };

  it('B1 · un kardex con «Cantidad» nunca llega a ajustes de inventario', async () => {
    const run = await analyzed(a, {
      'kardex.csv': csv([
        ['Fecha', 'SKU', 'Producto', 'Tipo de movimiento', 'Cantidad'],
        ['2025-11-01', 'A1', 'Café', 'Entrada', 10],
        ['2025-11-02', 'A1', 'Café', 'Salida', 3],
      ]),
    });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, status: 'unsupported', unsupported_kind: 'inventory_movements' });
    expect(await refusal(run, table)).toContain('El nombre «kardex»');
  });

  it('B1 · un kardex con «Tipo» no pasa a ningún módulo, y el mensaje dice por qué', async () => {
    const run = await analyzed(a, {
      'movimientos.csv': csv([
        ['Fecha', 'SKU', 'Nombre', 'Tipo', 'Cantidad', 'Bodega'],
        ['2025-11-01', 'A1', 'Café', 'Entrada', 10, 'Principal'],
        ['2025-11-02', 'B2', 'Té', 'Salida', 3, 'Principal'],
      ]),
    });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, status: 'unsupported', unsupported_kind: 'inventory_movements' });
    expect(await refusal(run, table)).toContain('La columna «Tipo»');
  });

  it('B1 · un archivo «salidas.csv» lo dice por su nombre', async () => {
    const run = await analyzed(a, { 'salidas.csv': csv([['SKU', 'Bodega', 'Cantidad'], ['A1', 'Principal', 10], ['B2', 'Principal', 3]]) });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, unsupported_kind: 'inventory_movements' });
    expect(await refusal(run, table)).toContain('El nombre «salidas»');
  });

  it('B1 · una lista dudosa pregunta el módulo y respeta lo que la persona elige, también al analizar otra vez', async () => {
    const run = await analyzed(a, {
      'conteo.csv': csv([
        ['SKU', 'Nombre', 'Precio', 'Cantidad', 'Factura'],
        ['A1', 'Café', 9000, 10, 'FC-1'],
        ['B2', 'Té', 7000, 3, 'FC-2'],
      ]),
    });
    const list = async () => (await tablesOf(run))[0];
    expect(await list()).toMatchObject({ target_key: null, unsupported_kind: null, decided_by: { stock_history: false } });
    expect(await review(a, run)).toMatchObject({ can_confirm: false });
    await edit(a, run, async (s, revision) => s.moveTable(run.public_id, (await list()).id, { revision, target_key: 'products' }));
    expect(JSON.stringify((await list()).column_map)).toContain('stock_quantity');
    await inStore(a, async () =>
      app.get(ImportRunLifecycleService).analyze(run.public_id, { revision: (await runOf(run)).revision }),
    );
    await work(jobOf(a, run, (await runOf(run)).revision));
    expect(await list()).toMatchObject({ target_key: 'products', decided_by: { stock_history: false } });
    expect(JSON.stringify((await list()).column_map)).toContain('stock_quantity');
  });

  it('B1 · un kardex sin fecha y abreviado («Tipo Mov» ENT / SAL) tampoco llega a ajustes', async () => {
    const run = await analyzed(a, {
      'existencias.csv': csv([
        ['Código', 'Producto', 'Tipo Mov', 'Cantidad', 'Bodega'],
        ['A1', 'Café', 'ENT', 10, 'Principal'],
        ['A1', 'Café', 'SAL', 3, 'Principal'],
      ]),
    });
    const [table] = await tablesOf(run);
    expect(table).toMatchObject({ target_key: null, status: 'unsupported', unsupported_kind: 'inventory_movements' });
    expect(await refusal(run, table)).toContain('La columna «Tipo Mov»');
  });

  it('B1 · una lista «Nombre, Descripción, Precio» carga en Productos, cada columna en su campo', async () => {
    const run = await analyzed(a, {
      'lista.csv': csv([
        ['Nombre', 'Descripción', 'Precio'],
        ['Café', 'Molido de origen', 9000],
        ['Té', 'Verde en hojas', 7000],
      ]),
    });
    expect((await tablesOf(run))[0]).toMatchObject({ target_key: 'products', deferred_kind: null });
    expect((await rowsOf(run)).map((r) => [r.data.name, r.data.description])).toEqual([
      ['Café', 'Molido de origen'],
      ['Té', 'Verde en hojas'],
    ]);
  });

  it('B1 · un libro de 21 hojas se rechaza con el mensaje nuevo', async () => {
    const sheets = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`H${i + 1}`, [PRODUCT_HEADERS, ...products(1, i)]]));
    const run = await upload(a, { 'libro.xlsx': xlsx(sheets) });
    await work(jobOf(a, run, 0)).catch(() => undefined);
    expect(JSON.stringify(await runOf(run), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toContain(
      'El libro tiene 21 hojas y el máximo son 20. Divide el libro en varios archivos',
    );
  });

  // ─── u6-21a · qué trajo el archivo y qué se descartó (§18.1, §18.2) ─────

  const COSTS = (n: number): unknown[][] => [['Código', 'Costo'], ...Array.from({ length: n }, (_, i) => [`OC-${i}`, 3_000 + i])];
  const ledgersOf = async (run: SpecRun) => (await tablesOf(run)).map((t) => t.row_ledger);

  it('u6-21a · 412 filas de productos (2 vacías), 100 ventas y 30 ocultas: 542 recibidas, 2 descartadas y «Hoja oculta»', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': withHidden(
        {
          Productos: [PRODUCT_HEADERS, ...products(200, 5_000), [], ...products(150, 5_200), [], ...products(60, 5_350)],
          Ventas: [SALES_HEADERS, ...sales(100)],
          Costos: COSTS(30),
        },
        'Costos',
      ),
    });
    const tables = await tablesOf(run);
    expect(tables.map((t) => [t.locator, t.status, t.unsupported_kind, t.is_payroll])).toEqual([
      ['Productos', expect.any(String), null, false],
      ['Ventas', 'unsupported', 'historical_sales', false],
      ['Costos', 'unsupported', 'hidden_sheet', false],
    ]);
    expect(tables.map((t) => t.row_ledger)).toEqual([
      {
        received: 412,
        first_row: 2,
        last_row: 413,
        discarded: [{ from: 202, to: 202, reason: 'blank' }, { from: 353, to: 353, reason: 'blank' }],
      },
      { received: 100, first_row: 2, last_row: 101, discarded: [] },
      { received: 30, first_row: 2, last_row: 31, discarded: [] },
    ]);
    expect(tables.reduce((sum, t) => sum + t.row_ledger.received, 0)).toBe(542);
    // It loads the 410 products and nothing else, and the hidden sheet blocks nothing.
    expect(await rowsOf(run)).toHaveLength(410);
    expect(tables[2].column_map).toEqual([]);
    expect(await runOf(run)).toMatchObject({ status: 'ready' });
    const view = await review(a, run);
    expect(view).toMatchObject({ can_confirm: true, confirm_mode: 'load' });
    // The screen writes the name of that kind.
    expect(view.tables[2]).toMatchObject({ unsupported_kind: 'hidden_sheet', target: null, received_rows: 30 });
    // Only of what is not loaded: the rest has its `counts` (u5-03a).
    expect((view.tables as Row[]).map((t) => t.received_rows)).toEqual([undefined, 100, 30]);
    expect(IMPORT_UNSUPPORTED_LABELS.hidden_sheet).toBe('Hoja oculta');
  });

  it('u6-21a · título, encabezado repetido, vacías, total y pie: cada fila con su motivo y ningún valor en la cuenta', async () => {
    const file = withHidden(
      {
        Productos: [
          ['Inventario de Zoraida'], // 1 · título
          PRODUCT_HEADERS, // 2
          ['Cafeína', 'ZK-901', 8_811], // 3
          [], // 4 · vacía
          ['Teína', 'ZK-902', 8_822], // 5
          PRODUCT_HEADERS, // 6 · encabezado repetido
          ['Mateína', 'ZK-903', 8_833], // 7
          [], // 8 · vacía
          ['Total', '', 26_466], // 9 · total
          ['Generado por Zoraida'], // 10 · pie
          ['', '', ''], // 11 · final
          ['', '', ''], // 12 · final
        ],
        Ventas: [SALES_HEADERS, ...sales(2)],
        Privada: COSTS(3),
      },
      'Privada',
    );
    const [run, other] = [await analyzed(a, { 'libro.xlsx': file }), await analyzed(b, { 'uno.csv': csv([PRODUCT_HEADERS, ...products(1)]) })];
    const ledgers = await ledgersOf(run);
    expect(ledgers).toEqual([
      {
        received: 8,
        first_row: 3,
        last_row: 10,
        discarded: [
          { from: 4, to: 4, reason: 'blank' },
          { from: 6, to: 6, reason: 'repeated_header' },
          { from: 8, to: 8, reason: 'blank' },
          { from: 9, to: 9, reason: 'total' },
          { from: 10, to: 10, reason: 'footer' },
        ],
      },
      { received: 2, first_row: 2, last_row: 3, discarded: [] },
      { received: 3, first_row: 2, last_row: 4, discarded: [] },
    ]);
    expect((await rowsOf(run)).map((r) => r.data.sku)).toEqual(['ZK-901', 'ZK-902', 'ZK-903']);
    expect(JSON.stringify(ledgers)).not.toMatch(/Zoraida|ZK-|ína|88\d\d|26466|Producto|OC-|300\d|500\d/);
    // The other store only has its own.
    expect(await ledgersOf(other)).toEqual([{ received: 1, first_row: 2, last_row: 2, discarded: [] }]);
    expect(new Set((await tablesOf(run)).map((t) => t.store_id))).toEqual(new Set([a.store_id]));
    expect(await inStore(b, async () => await (prisma as any).import_tables.count({ where: { run_id: run.id } }))).toBe(0);
  });

  it('u6-21a · dos tablas en una hoja, una «más adelante» y una no soportada: cada una con su cuenta', async () => {
    const run = await analyzed(a, {
      'dos.csv': csv([
        [...PRODUCT_HEADERS], // 1
        ...products(2, 7_000), // 2–3
        [], // 4
        [], // 5
        ['Nombres', 'Correo'], // 6
        ['Ana', 'ana.dos@correo.test'], // 7
        ['Luz', 'luz.dos@correo.test'], // 8
        ['Eva', 'eva.dos@correo.test'], // 9
      ]),
      'activos.csv': csv([['Activo fijo', 'Valor', 'Vida útil'], ['Nevera', 2000000, 10], ['Horno', 3000000, 10]]),
      'habitaciones.csv': csv([['Habitación', 'Capacidad', 'Piso'], ['Suite 1', 2, 1], ['Suite 2', 4, 1]]),
    });
    expect(await ledgersOf(run)).toEqual([
      { received: 2, first_row: 2, last_row: 3, discarded: [] },
      { received: 3, first_row: 7, last_row: 9, discarded: [] },
      { received: 2, first_row: 2, last_row: 3, discarded: [] },
      { received: 2, first_row: 2, last_row: 3, discarded: [] },
    ]);
  });

  it.each([
    ['pierde una fila', 4, () => undefined],
    // No gap in the numbers: only the count of the reader can tell.
    ['pierde la última fila', 7, () => undefined],
    ['repite una fila', 4, (emit: () => void) => (emit(), emit())],
  ])('u6-21a · si el normalizador %s, el análisis falla y se avisa a la plataforma, sin valores', async (_name, row, tamper) => {
    const session = TableNormalizerSession.prototype as any;
    const { emit } = session;
    jest.spyOn(session, 'emit').mockImplementation(function (this: unknown, ...args: any[]) {
      const real = () => emit.apply(this, args);
      return args[1].row_number === row ? tamper(real) : real();
    });
    const service = app.get(ImportTableAnalysisService) as any;
    const { alerts } = service;
    const capture = jest.fn();
    service.alerts = { capture };
    try {
      const run = await upload(a, { 'lista.csv': csv([PRODUCT_HEADERS, ...products(6, 8_000)]) });
      await expect(work(jobOf(a, run, 0))).rejects.toThrow();
      expect(await runOf(run)).toMatchObject({ status: 'failed' });
      expect(await rowsOf(run)).toEqual([]);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({ errorType: 'IMPORT_ANALYSIS_ROW_COUNT', severity: 'critical', storeId: a.store_id }),
      );
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/Producto|SKU-|lista/);
    } finally {
      service.alerts = alerts;
    }
  });

  it('u6-21a · las filas ocultas no cuentan para el tope, y un libro solo con hojas ocultas se guarda sin cargar nada', async () => {
    const big = await analyzed(a, {
      'libro.xlsx': withHidden({ Productos: [PRODUCT_HEADERS, ...products(3, 9_000)], Costos: COSTS(50_001) }, 'Costos'),
    });
    expect(await runOf(big)).toMatchObject({ status: 'ready' });
    expect((await ledgersOf(big)).map((l: Row) => l.received)).toEqual([3, 50_001]);
    expect(await rowsOf(big)).toHaveLength(3);

    const only = await analyzed(a, {
      'libro.xlsx': withHidden({ Portada: [], Nómina: [['Nombre', 'Cédula', 'Cargo', 'Salario'], ['Ana', '1020304050', 'Cajera', 1_800_000]] }, 'Nómina'),
    });
    expect(await tablesOf(only)).toEqual([
      expect.objectContaining({ status: 'unsupported', unsupported_kind: 'hidden_sheet', is_payroll: true, column_map: [] }),
    ]);
    expect(await rowsOf(only)).toEqual([]);
    expect(await review(a, only)).toMatchObject({ confirm_mode: 'save_only' });
  });

  it('u6-21 · una hoja oculta que puede ser de nómina queda marcada aunque no tenga encabezado, sin guardar ningún valor', async () => {
    const days = [['Empleado', 1, 2, 3, 4, 5, 'Salario'], ['Ana Ruiz', 1, 1, 1, 1, 1, 1_800_000], ['Luis Díaz', 1, 1, 0, 1, 1, 1_500_000]];
    const staff = [['Nombre', 'Cédula', 'Cargo'], ['Ana Ruiz', 1020304050, 'Cajera'], ['Luis Díaz', 1020304051, 'Bodega']];
    const old = [['Nombre', 'SKU', 'Precio'], ['Té viejo', 'V-1', 5000], ['Café viejo', 'V-2', 6000]];
    const run = await analyzed(a, {
      'libro.xlsx': withHidden({ Productos: [PRODUCT_HEADERS, ...products(3, 9_150)], Turnos: days, Lista: staff, Viejos: old }, 'Turnos', 'Lista', 'Viejos'),
    });
    const tables = await tablesOf(run);
    expect(tables.filter((t) => t.unsupported_kind === 'hidden_sheet').map((t) => [t.locator, t.is_payroll])).toEqual([
      ['Turnos', true],
      ['Lista', true],
      ['Viejos', false],
    ]);
    const hidden = tables.filter((t) => t.unsupported_kind === 'hidden_sheet');
    expect(JSON.stringify(hidden, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/Ana|Ruiz|1020304050|1800000/);
  });

  it('u6-21a · una hoja oculta de más de 100.000 filas se cuenta entera y no frena lo visible', async () => {
    const run = await analyzed(a, {
      'libro.xlsx': withHidden({ Costos: COSTS(120_000), Productos: [PRODUCT_HEADERS, ...products(3, 9_100)] }, 'Costos'),
    });
    expect(await runOf(run)).toMatchObject({ status: 'ready' });
    expect((await tablesOf(run)).map((t) => [t.locator, t.unsupported_kind, t.row_ledger])).toEqual([
      ['Productos', null, { received: 3, first_row: 2, last_row: 4, discarded: [] }],
      ['Costos', 'hidden_sheet', { received: 120_000, first_row: 2, last_row: 120_001, discarded: [] }],
    ]);
    expect(await rowsOf(run)).toHaveLength(3);
  });

  it('u6-21a · un archivo que queda con problema conserva su cuenta y su marca de nómina, y no reemplaza a nadie', async () => {
    const run = await analyzed(a, { 'lista.csv': csv([PRODUCT_HEADERS, ...products(3, 9_200)]) });
    const [original] = await sourcesOf(run);
    const nomina = withHidden({ Portada: [], Nómina: [['Nombre', 'Cédula', 'Cargo', 'Salario'], ['Ana', '1020304050', 'Cajera', 1_800_000]] }, 'Nómina');
    const corrected = await addFile(a, run, 'corregido.xlsx', nomina, original.id);
    const totals = await addFile(a, run, 'totales.csv', csv([PRODUCT_HEADERS, ['Total', '', 26_466]]));
    expect((await runOf(run)).error_detail.sources.map((p: Row) => [p.source_id, p.code])).toEqual([
      [Number(corrected), 'file_unreadable'],
      [Number(totals), 'file_unreadable'],
    ]);
    expect((await tablesOf(run)).map((t) => [t.source_id, t.status, t.is_payroll, t.row_ledger.received])).toEqual([
      [original.id, expect.stringMatching(/^(pending|ready|mapped)$/), false, 3],
      [Number(corrected), 'unsupported', true, 1],
      [Number(totals), 'skipped', false, 1],
    ]);
    expect(await liveTables(run)).toHaveLength(3);
    expect(await rowsOf(run)).toHaveLength(3);
    // A later correction that can be read takes the place of both.
    await addFile(a, run, 'bueno.csv', csv([PRODUCT_HEADERS, ...products(4, 9_200)]), Number(corrected));
    expect(await rowsOf(run)).toHaveLength(4);
  });

  it('u6-21a · si la segunda lectura no trae las filas contadas, el análisis falla y se avisa', async () => {
    const service = app.get(ImportTableAnalysisService) as any;
    const { alerts, writeSource } = service;
    const capture = jest.fn();
    service.alerts = { capture };
    const session = TableNormalizerSession.prototype as any;
    const { emit } = session;
    let spy: jest.SpyInstance | undefined;
    service.writeSource = function (...args: unknown[]) {
      spy = jest.spyOn(session, 'emit').mockImplementation(function (this: unknown, ...row: any[]) {
        return row[1].row_number === 7 ? undefined : emit.apply(this, row);
      });
      return writeSource.apply(this, args);
    };
    try {
      const run = await upload(a, { 'lista.csv': csv([PRODUCT_HEADERS, ...products(6, 9_300)]) });
      await expect(work(jobOf(a, run, 0))).rejects.toThrow();
      expect(await runOf(run)).toMatchObject({ status: 'failed' });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0][0].details).toMatchObject({ read: 6, accounted: 5 });
    } finally {
      spy?.mockRestore();
      service.alerts = alerts;
      delete service.writeSource;
    }
  });

  it('u6-21a · R6 · un Excel de 6 MB subido por enlace directo se verifica, queda guardado y se analiza; el que no llegó lo dice', async () => {
    const long = 'x'.repeat(1_100);
    const big = csv([[...PRODUCT_HEADERS, 'Descripción'], ...products(6_000, 20_000).map((p) => [...p, long])]);
    expect(big.length).toBeGreaterThan(6_000_000);
    const run = await upload(a, { 'grande.csv': big, 'perdido.csv': csv([PRODUCT_HEADERS, ...products(2, 30_000)]) });
    await db().import_sources.updateMany({ where: { run_id: run.id }, data: { storage_status: 'pending_upload' } });
    const [stored, lost] = await sourcesOf(run);
    objects.delete(lost.s3_key);
    expect(await work(jobOf(a, run, 0))).toEqual({ outcome: 'analyzed' });
    expect(await sourcesOf(run)).toEqual([
      expect.objectContaining({ id: stored.id, storage_status: 'stored', s3_version_id: 'v1' }),
      expect.objectContaining({ id: lost.id, storage_status: 'pending_upload' }),
    ]);
    expect(await rowsOf(run)).toHaveLength(6_000);
    expect((await runOf(run)).error_detail.sources).toEqual([
      { source_id: lost.id, code: 'file_unreadable', message: 'El archivo no terminó de subir. Intenta de nuevo.' },
    ]);
  });

  it('el módulo real entrega el archivo histórico a quien lo pide, lo escribe y lo reintenta (u6-02)', () => {
    const queue = app.get(ImportArchiveQueue, { strict: false });
    expect(queue).toBeInstanceOf(BullImportArchiveQueue);
    expect((app.get(ImportRunOutcomesService, { strict: false }) as any).archives).toBe(queue);
    expect((app.get(ImportApplyReconciler, { strict: false }) as any).archives).toBe(queue);
    const worker = app.get(ImportApplyProcessor, { strict: false }) as any;
    expect(worker.archives).toBeInstanceOf(ImportArchiveWriterService);
    expect(worker.signals).toBeInstanceOf(ImportApplySignals);
  });
});
