/* eslint-disable @typescript-eslint/no-explicit-any */
// Outside the importer, and heavy to load: the bell and its e-mail.
jest.mock('../../../notifications/notifications.module', () => ({
  NotificationsModule: class NotificationsModule {},
}));
jest.mock('../../../inventory/adjustments/inventory-adjustments.module', () => ({
  InventoryAdjustmentsModule: class InventoryAdjustmentsModule {},
}));
// The ledger and its queues: neither target writes stock nor entries.
jest.mock('../../../accounting/accounting.module', () => ({
  AccountingModule: class AccountingModule {},
}));

import * as fs from 'fs';
import * as path from 'path';
import { getQueueToken } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import * as XLSX from 'xlsx';
import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import { RequestContextService } from '@common/context/request-context.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { ProductsBulkImageService } from '../../../products/products-bulk-image.service';
import { ImportAnalysisRunWriter } from '../../analysis/import-analysis-run.writer';
import { ImportAnalyzeProcessor } from '../../analysis/import-analyze.processor';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository, type ImportApplyDb } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import type { ImportTransactionOptions } from '../../contracts/import-decisions';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import { IMPORT_ANALYZE_AI_QUEUE, IMPORT_ANALYZE_QUEUE, IMPORT_APPLY_QUEUE, type ImportRunItem, type ImportTargetKey, type RevertOutcome } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { GenericDocumentExtractor, StateImportAiReadPause } from '../../extract/document/generic-document.extractor';
import { IMPORT_ARCHIVE_EXPORT_QUEUE } from '../../archive/import-archive-export.service';
import { ImportsModule } from '../../imports.module';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRunLifecycleService } from '../../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingWriterService } from '../../staging/import-staging-writer.service';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ProductImagesZipImportTarget } from './product-images-zip.import-target';
import { MemoryS3, photo, sha256, zipOf } from './serials-images.fakes-spec';
import { SerialsImagesImportTargetsRegistrar } from './serials-images-import-targets.registrar';

/**
 * u3-17 · seriales e imágenes por el Importador completo (odd/tasks/
 * importador-universal.md §5.3.1, §13.4; R7, D2, D10, D11; S7, S12, S2, S19).
 *
 * Como encargado de bodega subo mi Excel (o la foto) de IMEI, y como dueño el
 * ZIP de fotos por SKU: reviso, cargo y, si me equivoqué, deshago.
 *
 * The REAL `ImportsModule` (analysis, staging, «Cargar»), the real runner,
 * both real writers and a disposable Postgres. Doubles: the bucket (memory),
 * Redis, queues (the job is handed over), notifications and the AI answer.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/serials-images/serials-images.postgres.spec.ts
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
  'store:inventory:serial_numbers:create',
  'store:inventory:serial_numbers:delete',
];
const MIMES: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  zip: 'application/zip',
  png: 'image/png',
};

/** Arbiters of the staging writes: they live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

class Bucket extends MemoryS3 {
  async putObjectEncrypted(key: string, body: Buffer) {
    this.objects.set(key, body);
    return { versionId: 'v1' };
  }
  async copyObjectEncrypted(from: string, to: string) {
    this.objects.set(to, this.objects.get(from) as Buffer);
    return { versionId: 'v1' };
  }
  async headObjectMeta(key: string) {
    const found = this.objects.get(key);
    return found ? { contentLength: found.length, versionId: 'v1', serverSideEncryption: 'AES256' } : null;
  }
  async hashObject(key: string) {
    const found = this.objects.get(key) as Buffer;
    return { sha256: sha256(found), size: found.length };
  }
}
const s3 = new Bucket();

/** A service outside the importer: any method answers `null`. */
const outside = (): object =>
  new Proxy(
    {},
    { get: (_t, method) => (typeof method === 'symbol' || method === 'then' || method.startsWith('on') ? undefined : async () => null) },
  );
function mockOutside(token: unknown): object | undefined {
  if (typeof token !== 'function' || token === Object) return undefined;
  return token.name === 'ConfigService' ? { get: () => undefined } : outside();
}

const jobs: Row[] = [];
const queue = {
  add: async (_name: string, data: Row, options?: { jobId?: string }) => {
    jobs.push({ data, jobId: options?.jobId });
    return { id: String(jobs.length) };
  },
  getJob: async () => null,
};
const redis = { eval: async () => 1, zrem: async () => 1, get: async () => null, set: async () => 'OK', del: async () => 1 };
const QUEUES = [IMPORT_ANALYZE_QUEUE, IMPORT_ANALYZE_AI_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_ARCHIVE_EXPORT_QUEUE];

@Global()
@Module({
  providers: [
    StorePrismaService,
    S3PathHelper,
    { provide: S3Service, useValue: s3 },
    { provide: REDIS_CLIENT, useValue: redis },
    { provide: ClassifierClientService, useValue: outside() },
    ...QUEUES.map((name) => ({ provide: getQueueToken(name), useValue: queue })),
  ],
  exports: [StorePrismaService, S3PathHelper, S3Service, REDIS_CLIENT, ClassifierClientService, ...QUEUES.map((name) => getQueueToken(name))],
})
class OutsideModule {}

@Module({})
class NoQueuesModule {}

const csv = (rows: unknown[][]) => Buffer.from(rows.map((r) => r.join(',')).join('\n'), 'utf8');
function xlsx(rows: unknown[][]): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Hoja1');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

class WorkerKilled extends Error {
  constructor() {
    super('worker killed');
  }
}

/** The connection of a worker that dies when the writer has committed and the page has not. */
class DyingTransactions extends PrismaImportApplyTransactions {
  written = false;
  private dead = false;

  override base(): ImportApplyDb {
    if (this.dead) throw new WorkerKilled();
    return super.base();
  }

  override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new WorkerKilled();
    return super.run(async (tx) => {
      const out = await fn(tx);
      if (this.written) {
        this.dead = true;
        throw new WorkerKilled();
      }
      return out;
    }, options);
  }
}

const TAG = `${process.pid}${Date.now().toString(36)}`.toUpperCase();
let sequence = 0;
const uid = (prefix: string) => `${prefix}-${TAG}-${++sequence}`;
/** 15 digits, as an IMEI; never the same twice in the database. */
const imei = () => Number(`35${String(Date.now()).slice(-9)}${String(++sequence).padStart(4, '0')}`);

describeDestructiveE2E('u3-17 · seriales e imágenes por el Importador completo (Postgres)', () => {
  jest.setTimeout(180_000);
  // As the parent and O5 leave it: both kinds and their formats on.
  useImportScope();

  let app: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let a: SpecStore;
  let b: SpecStore;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: PERMISSIONS }, fn);

  async function createStore(label: string): Promise<SpecStore> {
    const tag = uid(label).toLowerCase();
    const org = await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}` } });
    const user = await db().users.create({
      data: { organization_id: org.id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    await db().inventory_locations.create({
      data: { organization_id: org.id, store_id: store.id, name: 'Bodega Principal', code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    return { organization_id: org.id, store_id: store.id, user_id: user.id };
  }

  async function createProduct(store: SpecStore, units?: number): Promise<{ id: number; sku: string }> {
    const sku = uid('CEL');
    const product = await db().products.create({
      data: { store_id: store.store_id, name: `Producto ${sku}`, slug: sku.toLowerCase(), sku, base_price: 1000, state: 'active', requires_serial_numbers: units !== undefined },
    });
    if (units !== undefined) {
      const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
      await db().stock_levels.create({ data: { product_id: product.id, location_id: location.id, quantity_on_hand: units, quantity_available: units } });
    }
    return { id: product.id, sku };
  }

  const serialsOf = (product: { id: number }): Promise<Row[]> =>
    db().inventory_serial_numbers.findMany({ where: { product_id: product.id }, orderBy: { id: 'asc' } });
  const imagesOf = (product: { id: number }): Promise<Row[]> =>
    db().product_images.findMany({ where: { product_id: product.id }, orderBy: { sort_order: 'asc' } });
  const runOf = (run: SpecRun): Promise<Row> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  const tablesOf = (run: SpecRun): Promise<Row[]> => db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const rowsOf = (run: SpecRun): Promise<Row[]> => db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const itemsOf = (run: SpecRun): Promise<Row[]> => db().import_run_items.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const codesOf = async (run: SpecRun): Promise<string[]> => (await rowsOf(run)).map((r) => (r.errors ?? [])[0]?.code ?? r.status);

  const work = (store: SpecStore, run: SpecRun, phase?: string) =>
    app.get(ImportAnalyzeProcessor).process(
      {
        data: {
          run_id: run.id,
          public_id: run.public_id,
          ...store,
          roles: ['owner'],
          permissions: PERMISSIONS,
          request_id: `import-run-${run.public_id}`,
          revision: 0,
          enqueued_at: new Date().toISOString(),
          ...(phase ? { phase } : {}),
        },
        moveToDelayed: async () => undefined,
      } as any,
      'token',
    );

  /** «Importar → Analizar» with one file. */
  async function analyze(store: SpecStore, file_name: string, body: Buffer): Promise<SpecRun> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'uploaded' } });
    const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha256(body)}`;
    s3.objects.set(s3_key, body);
    await db().import_sources.create({
      data: { ...tenant, run_id: run.id, s3_key, sha256: sha256(body), file_name, mime: MIMES[file_name.split('.').pop() as string], size_bytes: body.length, storage_status: 'stored' },
    });
    await work(store, { id: run.id, public_id: run.public_id });
    return { id: run.id, public_id: run.public_id };
  }

  const review = (store: SpecStore, run: SpecRun): Promise<Row> => inStore(store, async () => app.get(ImportRunViewService).view((await runOf(run)) as any));

  /** «Cargar», through the real service; returns the job it queued. */
  async function confirm(store: SpecStore, run: SpecRun, extra: Row = {}): Promise<{ data: ImportApplyJobData; jobId: string }> {
    const { revision } = await runOf(run);
    await inStore(store, () => app.get(ImportRunLifecycleService).confirm(run.public_id, { revision, ...extra }));
    const job = jobs.at(-1) as { data: ImportApplyJobData; jobId: string };
    return { data: job.data, jobId: (await runOf(run)).apply_job_id as string };
  }

  const execute = (store: SpecStore, job: { data: ImportApplyJobData; jobId: string }, tx = new PrismaImportApplyTransactions(prisma)) =>
    inStore(store, () =>
      new ImportApplyRunner(
        new ImportApplyRepository(),
        new ImportApplyLockService(new FakeRedis() as any),
        registry,
        tx,
        new FixedPermissions('all'),
        new ManualSignals(),
        new SystemImportApplyClock(),
      ).execute(job.data, job.jobId),
    );

  const load = async (store: SpecStore, run: SpecRun, extra: Row = {}) => execute(store, await confirm(store, run, extra));

  /** The server dies with the records of the page created and the page not saved. */
  async function interrupt(store: SpecStore, run: SpecRun, target: ImportTargetKey) {
    const job = await confirm(store, run);
    const tx = new DyingTransactions(prisma);
    const handler = registry.require(target) as ImportTargetHandler;
    const real = handler.applyPage.bind(handler);
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (...args) => {
      const out = await real(...args);
      tx.written = true;
      return out;
    });
    await expect(execute(store, job, tx)).rejects.toThrow('worker killed');
    spy.mockRestore();
    expect(await itemsOf(run)).toEqual([]);
    // «Continuar».
    return async () => {
      await db().import_runs.update({ where: { id: run.id }, data: { status: 'queued', apply_job_id: job.jobId } });
      await execute(store, job);
    };
  }

  /** «Deshacer» of the whole run, one transaction per item, in reverse. */
  async function undo(store: SpecStore, run: SpecRun): Promise<string[]> {
    const out: string[] = [];
    for (const row of (await itemsOf(run)).reverse()) {
      const handler = registry.require(row.entity as ImportTargetKey) as ImportTargetHandler;
      const item = { ...row, id: Number(row.id), table_id: String(row.table_id), applied_at: row.applied_at.toISOString() } as unknown as ImportRunItem;
      const [outcome] = await inStore<RevertOutcome[]>(store, () =>
        db().$transaction((tx: any) => handler.revert([item], [], { tx, revert_public_id: run.public_id, now: new Date() })),
      );
      out.push(outcome.reason ?? outcome.status);
    }
    await (registry.require('product_images_zip') as unknown as ProductImagesZipImportTarget).cleanupsSettled();
    return out;
  }

  const count = (list: string[]) => list.reduce<Record<string, number>>((sum, key) => ({ ...sum, [key]: (sum[key] ?? 0) + 1 }), {});

  beforeAll(async () => {
    assertDisposableDatabase();
    const bull = (Reflect.getMetadata('imports', ImportsModule) as Row[]).find((m) => m.module?.name === 'BullModule')!;
    app = await Test.createTestingModule({
      imports: [OutsideModule, ImportsModule],
      // What the parent adds to `ImportsModule` when it integrates the unit.
      providers: [InventorySerialNumbersService, ProductsBulkImageService, SerialsImagesImportTargetsRegistrar],
    })
      .overrideModule(bull as any)
      .useModule(NoQueuesModule)
      .overrideProvider(S3Service)
      .useValue(s3)
      .useMocker(mockOutside)
      .compile();
    await app.init();
    prisma = app.get(StorePrismaService);
    registry = app.get(ImportTargetRegistry);
    Object.assign(registry.require('product_images_zip'), { cleanupDelaysMs: [10, 50, 200] });
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    a = await createStore('A');
    b = await createStore('B');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  const list = (sku: string, serials: unknown[]) => [['SKU', 'Bodega', 'Serial', 'Garantía hasta'], ...serials.map((s) => [sku, 'Bodega Principal', s, '2028-01-31'])];

  it('Excel de 50 IMEI escritos como número: 50 en stock; uno se vende y al deshacer solo ese queda', async () => {
    const product = await createProduct(a, 50);
    const imeis = Array.from({ length: 50 }, imei);
    const run = await analyze(a, 'imei.xlsx', xlsx(list(product.sku, imeis)));
    expect(await tablesOf(run)).toEqual([expect.objectContaining({ target_key: 'serial_numbers', movement: 'create', row_count: 50 })]);
    expect(await review(a, run)).toMatchObject({ confirm_mode: 'load', can_confirm: true });

    await load(a, run);
    expect(await runOf(run)).toMatchObject({ status: 'completed' });
    const stored = await serialsOf(product);
    expect(stored.map((s) => s.serial_number).sort()).toEqual(imeis.map(String).sort());
    expect(count(stored.map((s) => s.status))).toEqual({ in_stock: 50 });
    expect(count((await itemsOf(run)).map((i) => `${i.entity}:${i.action}:${i.undo_mode}`))).toEqual({ 'serial_numbers:created:best_effort': 50 });

    await db().inventory_serial_numbers.update({ where: { id: stored[7].id }, data: { status: 'sold', sold_date: new Date() } });
    expect(count(await undo(a, run))).toEqual({ reverted: 49, used_downstream: 1 });
    expect((await serialsOf(product)).map((s) => s.id)).toEqual([stored[7].id]);
  });

  it('CSV de 20 seriales con 19 unidades: la revisión lo dice en las 20 filas y no hay nada que cargar', async () => {
    const product = await createProduct(a, 19);
    const run = await analyze(a, 'seriales.csv', csv(list(product.sku, Array.from({ length: 20 }, () => uid('S')))));
    expect(count(await codesOf(run))).toEqual({ SERIAL_PARITY_001: 20 });
    expect(await serialsOf(product)).toEqual([]);
  });

  it('más de una página: 250 con 250 unidades entran todos; si alcanzan solo 240, no entra ninguno', async () => {
    const product = await createProduct(a, 250);
    const run = await analyze(a, 'lista.csv', csv(list(product.sku, Array.from({ length: 250 }, () => uid('S')))));
    await load(a, run);
    expect(await serialsOf(product)).toHaveLength(250);
    expect(await itemsOf(run)).toHaveLength(250);

    const short = await createProduct(a, 250);
    const second = await analyze(a, 'lista-2.csv', csv(list(short.sku, Array.from({ length: 250 }, () => uid('S')))));
    const job = await confirm(a, second);
    // Ten units go out between «Revisar» and the load.
    await db().stock_levels.updateMany({ where: { product_id: short.id }, data: { quantity_on_hand: 240 } });
    await execute(a, job);
    expect(await serialsOf(short)).toEqual([]);
    const errors = (await rowsOf(second)).map((r) => (r.errors ?? []).at(-1)?.code);
    expect(count(errors)).toEqual({ SERIAL_PARITY_001: 250 });
  });

  it('un serial que alguien registra durante la carga: su fila dice por qué y los demás quedan guardados de verdad', async () => {
    const product = await createProduct(a, 10);
    const foreign = await createProduct(b, 10);
    const serials = Array.from({ length: 5 }, () => uid('S'));
    const run = await analyze(a, 'carrera.csv', csv(list(product.sku, serials)));
    const writer = app.get(InventorySerialNumbersService);
    const real = writer.bulkBackfill.bind(writer);
    let calls = 0;
    const spy = jest.spyOn(writer, 'bulkBackfill').mockImplementation(async (dto) => {
      if (++calls === 1) await db().inventory_serial_numbers.create({ data: { product_id: foreign.id, serial_number: serials[2], status: 'in_stock' } });
      return real(dto);
    });
    await load(a, run);
    spy.mockRestore();
    expect((await serialsOf(product)).map((s) => s.serial_number)).toEqual([serials[0], serials[1], serials[3], serials[4]]);
    expect((await itemsOf(run)).map((i) => i.entity_id)).toEqual((await serialsOf(product)).map((s) => s.id));
    expect((await rowsOf(run)).map((r) => (r.errors ?? []).at(-1)?.code ?? 'ok')).toEqual(['ok', 'ok', 'serial_exists', 'ok', 'ok']);
  });

  it('el servidor se cae con los seriales ya creados: «Continuar» los reconoce, sin repetir ni perder ninguno', async () => {
    const product = await createProduct(a, 20);
    const run = await analyze(a, 'corte.csv', csv(list(product.sku, Array.from({ length: 20 }, () => uid('S')))));
    const goOn = await interrupt(a, run, 'serial_numbers');
    expect(await serialsOf(product)).toHaveLength(20);
    await goOn();
    expect(await runOf(run)).toMatchObject({ status: 'completed' });
    expect(await serialsOf(product)).toHaveLength(20);
    expect((await itemsOf(run)).map((i) => i.entity_id)).toEqual((await serialsOf(product)).map((s) => s.id));
    expect(count(await undo(a, run))).toEqual({ reverted: 20 });
    expect(await serialsOf(product)).toEqual([]);
  });

  it('el servidor se cae y un cajero vende uno antes de «Continuar»: la carga reconoce los tres y deshacer solo deja el vendido', async () => {
    const product = await createProduct(a, 3);
    const run = await analyze(a, 'corte-venta.csv', csv(list(product.sku, Array.from({ length: 3 }, () => uid('S')))));
    const goOn = await interrupt(a, run, 'serial_numbers');
    const [sold, ...free] = (await serialsOf(product)).map((s) => s.id);
    await db().inventory_serial_numbers.update({ where: { id: sold }, data: { status: 'sold', sold_date: new Date() } });
    await db().stock_levels.updateMany({ where: { product_id: product.id }, data: { quantity_on_hand: 2, quantity_available: 2 } });
    await goOn();
    expect(await runOf(run)).toMatchObject({ status: 'completed' });
    expect((await rowsOf(run)).flatMap((r) => r.errors ?? [])).toEqual([]);
    expect((await itemsOf(run)).map((i) => i.entity_id)).toEqual([sold, ...free]);
    expect(count(await undo(a, run))).toEqual({ reverted: 2, used_downstream: 1 });
    expect((await serialsOf(product)).map((s) => s.id)).toEqual([sold]);
  });

  it('foto de una lista de IMEI: tras «Leer con IA» se carga y se deshace igual', async () => {
    const product = await createProduct(a, 3);
    const imeis = [imei(), imei(), imei()].map(String);
    const run = await analyze(a, 'lista.png', await photo(4, 'png', 600));
    const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
    expect(source).toMatchObject({ format_class: 'image' });
    expect(await serialsOf(product)).toEqual([]);

    // «Leer con IA»: the person accepts and the real reader stages what the model answers.
    const consent = {
      mode: 'all',
      accepted_by: a.user_id,
      accepted_at: new Date().toISOString(),
      estimate: { tokens: 4500, tokens_with_margin: 5400, plan_month_percent: 1, by_source: [{ source_id: source.id, pages: [{ n: 1, mode: 'image', tokens: 4500 }] }] },
      accepted_estimate: { tokens_with_margin: 5400 },
      provider_note: null,
    };
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'analyzing', needs_input_reason: null, ai_consent: consent } });
    const answer = {
      data: { document_kind: 'list', document_header: [], tables: [{ page: 1, headers: ['SKU', 'IMEI'], rows: imeis.map((n) => [product.sku, n]) }], warnings: [] },
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, calls: 1 },
    };
    const reader = new GenericDocumentExtractor(
      prisma,
      s3 as any,
      {} as any,
      { extractWithUsage: async () => answer } as any,
      { assertVisionModelLinked: async () => undefined } as any,
      { check: async () => ({ allowed: true }) } as any,
      app.get(ImportStagingWriterService),
      app.get(ImportAnalysisRunWriter),
      new StateImportAiReadPause(prisma),
      undefined,
      undefined,
      { sleep: async () => undefined },
    );
    await inStore(a, async () =>
      reader.read({ run: (await runOf(run)) as any, consent: consent as any, signal: new AbortController().signal, isCancelled: async () => false, report: async () => true }),
    );
    await work(a, run, 'after_ai');

    const [table] = await tablesOf(run);
    expect(await rowsOf(run)).toHaveLength(3);
    // In this branch nothing classifies what the AI read (u4): the person picks «Seriales».
    if (table.target_key !== 'serial_numbers') {
      const { revision } = await runOf(run);
      await inStore(a, () => app.get(ImportStagingService).moveTable(run.public_id, table.id, { revision, target_key: 'serial_numbers' }));
    }
    expect((await rowsOf(run)).map((r) => [r.data.sku, r.data.serial_number])).toEqual(imeis.map((n) => [product.sku, n]));

    await load(a, run, { ai_review_ack: true });
    expect((await serialsOf(product)).map((s) => s.serial_number)).toEqual(imeis);
    expect(count(await undo(a, run))).toEqual({ reverted: 3 });
    expect(await serialsOf(product)).toEqual([]);
  });

  it('ZIP con 3 carpetas de SKU y una de la tienda B: 3 productos con sus fotos y esa fila con error; deshacer las quita, también de S3', async () => {
    const products = [await createProduct(a), await createProduct(a), await createProduct(a)];
    const foreign = await createProduct(b);
    const files: Record<string, Buffer> = { 'README.txt': Buffer.from('Instrucciones') };
    for (const [i, product] of products.entries()) {
      files[`${product.sku}/02.jpg`] = await photo(i * 2 + 1, 'jpeg');
      files[`${product.sku}/01.png`] = await photo(i * 2 + 2);
    }
    files[`${foreign.sku}/01.png`] = await photo(9);
    const run = await analyze(a, 'fotos.zip', zipOf(files));
    expect(await tablesOf(run)).toEqual([expect.objectContaining({ target_key: 'product_images_zip', movement: 'create', row_count: 7 })]);
    expect(count(await codesOf(run))).toEqual({ valid: 6, not_found: 1 });

    const before = new Set(s3.objects.keys());
    await load(a, run, { skip_invalid: true });
    for (const [i, product] of products.entries()) {
      const images = await imagesOf(product);
      expect(images.map((x) => [x.is_main, x.sort_order])).toEqual([[true, 0], [false, 1]]);
      expect(s3.objects.get(images[0].image_url)?.equals(await photo(i * 2 + 2))).toBe(true);
    }
    expect(await imagesOf(foreign)).toEqual([]);
    const items = await itemsOf(run);
    expect(count(items.map((i) => `${i.entity}:${i.action}`))).toEqual({ 'product_images_zip:created': 6 });

    expect(count(await undo(a, run))).toEqual({ reverted: 6 });
    for (const product of products) expect(await imagesOf(product)).toEqual([]);
    expect([...s3.objects.keys()].filter((key) => key.includes('-bulk-') && !before.has(key))).toEqual([]);
  });

  it('el servidor se cae con las fotos ya subidas: «Continuar» las reconoce sin repetirlas', async () => {
    const product = await createProduct(a);
    const run = await analyze(a, 'fotos.zip', zipOf({ [`${product.sku}/1.png`]: await photo(1), [`${product.sku}/2.png`]: await photo(2) }));
    const goOn = await interrupt(a, run, 'product_images_zip');
    const created = (await imagesOf(product)).map((i) => i.id);
    expect(created).toHaveLength(2);
    await goOn();
    expect((await imagesOf(product)).map((i) => i.id)).toEqual(created);
    expect((await itemsOf(run)).map((i) => i.entity_id)).toEqual(created);
    expect(count(await undo(a, run))).toEqual({ reverted: 2 });
  });
});
