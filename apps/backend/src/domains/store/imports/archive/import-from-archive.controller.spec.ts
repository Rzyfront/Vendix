/* eslint-disable @typescript-eslint/no-explicit-any */
// Outside the importer, and heavy to load: the bell and its e-mail, the stock writer and the ledger.
jest.mock('../../notifications/notifications.module', () => ({
  NotificationsModule: class NotificationsModule {},
}));
jest.mock('../../inventory/adjustments/inventory-adjustments.module', () => ({
  InventoryAdjustmentsModule: class InventoryAdjustmentsModule {},
}));
jest.mock('../../accounting/accounting.module', () => ({
  AccountingModule: class AccountingModule {},
}));

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test, type TestingModule } from '@nestjs/testing';
import * as XLSX from 'xlsx';
import { ClassifierClientService } from '../../../../ai-engine/classifier/classifier-client.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PayrollRulesService } from '../../payroll/calculation/payroll-rules.service';
import { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import { EmployeesImportTargetsRegistrar } from '../adapters/employees-import-targets.registrar';
import { ImportAnalyzeProcessor } from '../analysis/import-analyze.processor';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  IMPORT_APPLY_QUEUE,
  IMPORT_DEFERRED_KINDS,
  IMPORT_RUN_ACTIVE_STATUSES,
} from '../contracts/imports-contract';
import { ImportsModule } from '../imports.module';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { AGENT_IMPORT_GUARD_KEY } from '../vex/agent-import.guard';
import { ImportArchiveBackfillService } from './backfill/import-archive-backfill.service';
import { IMPORT_ARCHIVE_EXPORT_QUEUE } from './import-archive-export.service';
import { ImportArchiveQueryService } from './import-archive-query.service';
import { ImportArchiveWriterService } from './import-archive-writer.service';
import { ImportFromArchiveController } from './import-from-archive.controller';

/**
 * u6-16 · «Importar ahora» (odd/tasks/importador-universal.md §18.2; D21, S25).
 *
 * Como dueño que en enero importó un libro con Ventas y Empleados cuando
 * Vendix aún no cargaba ninguno de los dos, quiero encontrar sus ventas en
 * «Datos del sistema anterior» e importar sus empleados desde ahí, sin volver a
 * buscar el archivo.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → «Datos del
 * sistema anterior» → Empleados → «Importar ahora» → Revisar.
 *
 * The REAL `ImportsModule` and the real employees target over a disposable
 * Postgres. Doubles, all outside the importer: S3 (memory), Redis, the queues
 * (their jobs are handed to the processors), payroll writer, notifications, AI.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type Row = Record<string, any>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const ARCHIVE = 'store:imports:archive:read';
const PAYROLL = ['store:payroll:employees:read', 'store:payroll:runs:read'];
const OWNER = ['store:imports:use', 'store:imports:read', ARCHIVE, ...PAYROLL, 'store:payroll:employees:create', 'store:payroll:employees:update', 'store:products:create', 'store:customers:create'];
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const objects = new Map<string, Buffer>();
const found = (key: string): Buffer => {
  const body = objects.get(key);
  if (!body) throw Object.assign(new Error(`NoSuchKey ${key}`), { name: 'NoSuchKey' });
  return body;
};
const s3 = {
  downloadFile: async (key: string) => found(key),
  putObjectEncrypted: async (key: string, body: Buffer) => {
    objects.set(key, body);
    return { versionId: 'v1' };
  },
  copyObjectEncrypted: async (from: string, to: string) => {
    objects.set(to, found(from));
    return { versionId: 'v1' };
  },
  headObjectMeta: async (key: string) => {
    const body = objects.get(key);
    return body ? { contentLength: body.length, versionId: 'v1', serverSideEncryption: 'AES256' } : null;
  },
  hashObject: async (key: string) => ({ sha256: sha(found(key)), size: found(key).length }),
};

const aiCalls: string[] = [];
/** A service outside the importer: any method answers `null`, `spy` hears its name. */
const outside = (spy: (method: string) => void = () => undefined): object =>
  new Proxy({}, {
    get: (_target, method) =>
      typeof method === 'symbol' || method === 'then' || method.startsWith('on')
        ? undefined
        : async () => {
            spy(method);
            return null;
          },
  });
const aiEngine = outside((method) => aiCalls.push(method));
const aiPool = outside((method) => method !== 'getStatus' && aiCalls.push(`pool.${method}`));
function mockOutside(token: unknown): object | undefined {
  if (typeof token !== 'function' || token === Object) return undefined;
  const { name } = token;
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
const QUEUES = [IMPORT_ANALYZE_QUEUE, IMPORT_ANALYZE_AI_QUEUE, IMPORT_APPLY_QUEUE, IMPORT_ARCHIVE_EXPORT_QUEUE].map((name) => getQueueToken(name));

@Global()
@Module({
  providers: [
    StorePrismaService,
    { provide: S3Service, useValue: s3 },
    { provide: REDIS_CLIENT, useValue: redis },
    { provide: ClassifierClientService, useValue: aiEngine },
    ...QUEUES.map((provide) => ({ provide, useValue: queue })),
  ],
  exports: [StorePrismaService, S3Service, REDIS_CLIENT, ClassifierClientService, ...QUEUES],
})
class OutsideModule {}

@Module({})
class NoQueuesModule {}

const SALES = 'historical_sales';
const EMPLOYEES = [
  ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Cargo', 'Salario', 'Fecha de ingreso'],
  ['Ana', 'Ruiz', 'CC', '52000001', 'Cajera', 1_800_000, '2025-01-10'],
  ['Luis', 'Díaz', 'CC', '52000002', 'Vendedor', 1_900_000, '2025-02-10'],
];
const books = new Map<string, Buffer>();
/** The same book has the same bytes: a workbook carries the time it was written. */
const bookOf = (tag: string): Buffer => {
  const made = books.get(tag);
  if (made) return made;
  const book = XLSX.utils.book_new();
  const sales = [['Factura', 'Fecha', 'Cliente', 'NIT', 'Total'], ...Array.from({ length: 6 }, (_, i) => [`${tag}-${i + 1}`, '2025-11-03', 'Laura Gómez', '900123456', 5_000 + i])];
  for (const [name, rows] of Object.entries({ Ventas: sales, Empleados: EMPLOYEES })) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  }
  const body = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  books.set(tag, body);
  return body;
};

async function refusal(call: Promise<unknown>): Promise<{ status: number; message: string; details: any }> {
  const error: any = await call.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(VendixHttpException);
  return { status: error.getStatus(), message: JSON.stringify(error.getResponse()) + error.message, details: error.getResponse().details };
}

it('la ruta va antes de las de una importación, solo se usa desde la pantalla y pide permiso para importar', () => {
  const names = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportsModule).map((c: { name: string }) => c.name);
  expect(names.indexOf('ImportFromArchiveController')).toBeGreaterThanOrEqual(0);
  expect(names.indexOf('ImportFromArchiveController')).toBeLessThan(names.indexOf('ImportsController'));
  const handler = ImportFromArchiveController.prototype.import;
  expect(Reflect.getMetadata(AGENT_IMPORT_GUARD_KEY, handler)).toMatchObject({ mark: 'importer_only' });
  expect(JSON.stringify(Reflect.getMetadata(PERMISSIONS_KEY, handler))).toContain('store:imports:use');
});

describeDestructiveE2E('u6-16 · «Importar ahora» con el módulo real (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let a: SpecStore;
  let b: SpecStore;
  let sequence = 0;
  const TAG = `${process.pid}${Date.now().toString(36)}`;
  const deferred = IMPORT_DEFERRED_KINDS as Record<string, unknown>;
  /** January was loaded by a Vendix that did not load employees yet. */
  const PHASE = { ...deferred, employees: { label_key: 'imports.deferred.employees', phase: 'O5' } };

  const db = () => prisma.withoutScope() as any;
  const get = <T>(token: any): T => app.get(token, { strict: false });
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, permissions = OWNER, user_id = store.user_id): Promise<T> =>
    RequestContextService.runIsolated({ ...store, user_id, is_super_admin: false, is_owner: false, roles: [], permissions } as any, fn);
  /** The phase that loads employees arrives. */
  const employeesArrive = () => void delete deferred.employees;

  async function createStore(label: string): Promise<SpecStore> {
    const tag = `${label}-${TAG}-${++sequence}`.toLowerCase();
    const org = await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}` } });
    const user = await db().users.create({
      data: { organization_id: org.id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    return { organization_id: org.id, store_id: store.id, user_id: user.id };
  }

  const runOf = (public_id: string): Promise<Row> => db().import_runs.findFirstOrThrow({ where: { public_id } });
  const analyze = (data: Row) => get<ImportAnalyzeProcessor>(ImportAnalyzeProcessor).process({ data, moveToDelayed: async () => undefined } as any, 'token');
  const importNow = (store: SpecStore, id: number, body: { again?: boolean } = {}, permissions = OWNER): Promise<Row> =>
    inStore(store, async () => ((await get<ImportFromArchiveController>(ImportFromArchiveController).import(String(id), body)) as any).data, permissions);
  const sets = (store: SpecStore, permissions = OWNER): Promise<Row[]> =>
    inStore(store, async () => (await get<ImportArchiveQueryService>(ImportArchiveQueryService).sets({ page: 1, limit: 100 } as any)).data as any, permissions);
  const review = (store: SpecStore, public_id: string): Promise<Row> =>
    inStore(store, async () => get<ImportRunViewService>(ImportRunViewService).view((await runOf(public_id)) as any));

  /** An import of January, as that Vendix left it: analyzed, confirmed and loaded, with its original kept and no archive. */
  async function january(store: SpecStore, body: Buffer): Promise<Row> {
    const own = { store_id: store.store_id, organization_id: store.organization_id };
    const { _max } = await db().import_runs.aggregate({ where: { store_id: store.store_id }, _max: { number: true } });
    const run = await db().import_runs.create({ data: { ...own, user_id: store.user_id, number: (_max.number ?? 0) + 1, status: 'uploaded' } });
    const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha(body)}`;
    objects.set(s3_key, body);
    await db().import_sources.create({
      data: { ...own, run_id: run.id, s3_key, sha256: sha(body), file_name: 'libro-enero.xlsx', mime: XLSX_MIME, size_bytes: body.length, storage_status: 'stored' },
    });
    const job = { run_id: run.id, public_id: run.public_id, ...store, roles: ['owner'], permissions: OWNER, request_id: 'enero', revision: 0, enqueued_at: new Date().toISOString() };
    expect(await analyze(job)).toEqual({ outcome: 'analyzed' });
    await inStore(store, async () => get<ImportRunLifecycleService>(ImportRunLifecycleService).confirm(run.public_id, { revision: (await runOf(run.public_id)).revision }));
    await get<ImportApplyRunner>(ImportApplyRunner).execute(jobs.at(-1) as any, (await runOf(run.public_id)).apply_job_id ?? 'job');
    // u6-02 did not exist, and the working copy was purged long ago.
    objects.delete(s3_key);
    await db().import_runs.update({ where: { id: run.id }, data: { archive_status: null, completed_at: new Date('2026-01-15T15:00:00Z') } });
    return runOf(run.public_id);
  }

  /** The job of u6-16 and the worker that writes what it asked for. */
  async function backfill(): Promise<void> {
    jobs.length = 0;
    await get<ImportArchiveBackfillService>(ImportArchiveBackfillService).pass();
    for (const job of jobs.splice(0)) {
      expect(await get<ImportArchiveWriterService>(ImportArchiveWriterService).execute({ id: job.run_id, store_id: job.store_id })).toBe('complete');
    }
  }

  async function kept(store: SpecStore, tag: string) {
    const run = await january(store, bookOf(`${tag}-${TAG}`));
    await backfill();
    const mine = (await sets(store)).filter((s) => s.import.public_id === run.public_id);
    return { run, employees: mine.find((s) => s.kind === 'employees')!, sales: mine.find((s) => s.kind === SALES)! };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const bull = (Reflect.getMetadata('imports', ImportsModule) as Row[]).find((m) => m.module?.name === 'BullModule')!;
    app = await Test.createTestingModule({
      imports: [OutsideModule, ImportsModule],
      providers: [
        EmployeesImportTargetsRegistrar,
        { provide: EmployeesBulkService, useValue: outside() },
        { provide: PayrollRulesService, useValue: { getRulesForYear: async () => ({ minimum_wage: 1_423_500 }) } },
      ],
    })
      .overrideModule(bull as any)
      .useModule(NoQueuesModule)
      .overrideProvider(S3Service)
      .useValue(s3)
      .useMocker(mockOutside)
      .compile();
    await app.init();
    prisma = app.get(StorePrismaService);
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    a = await createStore('A');
    b = await createStore('B');
  });

  beforeEach(() => {
    Object.assign(deferred, PHASE);
    aiCalls.length = 0;
  });

  afterEach(async () => {
    await db().import_runs.updateMany({
      where: { store_id: { in: [a.store_id, b.store_id] }, status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] } },
      data: { status: 'cancelled' },
    });
    expect(aiCalls).toEqual([]);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  it('el libro de enero: Ventas sale con todas sus filas y su motivo, y «Importar ahora» en Empleados llega a Revisar sin subir nada', async () => {
    const january = await kept(a, 'ACEPTA');
    expect(january.sales).toMatchObject({ label: 'Ventas históricas', row_count: 6, status: 'complete', can_import: false });
    const rows = await inStore(a, () => get<ImportArchiveQueryService>(ImportArchiveQueryService).entries(String(january.sales.id), {} as any));
    expect(rows.data.map((r: any) => r.state)).toEqual(Array(6).fill('archive_only'));
    expect(rows.data.every((r: any) => typeof r.detail === 'string' && r.detail.length > 0)).toBe(true);
    // Until its phase arrives it is only to consult.
    expect(january.employees).toMatchObject({ row_count: 2, can_import: false });
    expect(await refusal(importNow(a, january.employees.id))).toMatchObject({ status: 422 });

    employeesArrive();
    expect((await sets(a)).filter((s) => s.import.public_id === january.run.public_id).map((s) => [s.kind, s.can_import])).toEqual(
      expect.arrayContaining([['employees', true], [SALES, false]]),
    );
    const before = JSON.stringify(await runOf(january.run.public_id), (_k, v) => (typeof v === 'bigint' ? String(v) : v));
    const uploads = [...objects.keys()].filter((key) => key.startsWith('imports-archive/'));
    const started = await importNow(a, january.employees.id);
    expect(started).toEqual({ public_id: expect.any(String), status: 'analyzing' });
    expect(started.public_id).not.toBe(january.run.public_id);
    expect(await analyze(jobs.at(-1)!)).toEqual({ outcome: 'analyzed' });

    const view = await review(a, started.public_id);
    expect(view.tables.find((t: Row) => t.target === 'employees')).toMatchObject({ counts: { total: 2, create: 2, error: 0 } });
    const run = await runOf(started.public_id);
    expect(run).toMatchObject({ user_id: a.user_id, store_id: a.store_id, confirmed_at: null });
    const staged = await db().import_staging_rows.findMany({ where: { run_id: run.id, table: { target_key: 'employees' } }, orderBy: { row_number: 'asc' } });
    expect(staged.map((r: Row) => [r.data.document_number, r.action])).toEqual([['52000001', 'create'], ['52000002', 'create']]);
    // Nothing is loaded without «Importar», and January is as it was.
    expect(await db().employees.count({ where: { organization_id: a.organization_id } })).toBe(0);
    expect(JSON.stringify(await runOf(january.run.public_id), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(before);
    expect([...objects.keys()].filter((key) => key.startsWith('imports-archive/'))).toEqual(uploads);
  });

  it('dos veces: abierta, lleva a la que ya está; ya importada, avisa; y se puede repetir a propósito', async () => {
    const { employees } = await kept(a, 'DOS');
    employeesArrive();
    const first = await importNow(a, employees.id);
    expect(await refusal(importNow(a, employees.id))).toMatchObject({ status: 409, details: { reason: 'duplicate_active', run_public_id: first.public_id } });
    await analyze(jobs.at(-1)!);
    await db().import_runs.updateMany({ where: { public_id: first.public_id }, data: { status: 'completed', completed_at: new Date() } });

    const open = await db().import_runs.count({ where: { store_id: a.store_id } });
    const warned = await refusal(importNow(a, employees.id));
    expect(warned).toMatchObject({ status: 409, details: { reason: 'already_imported', run_public_id: first.public_id } });
    expect(warned.message).toContain('ya se importó');
    expect(await db().import_runs.count({ where: { store_id: a.store_id } })).toBe(open);
    expect((await importNow(a, employees.id, { again: true })).status).toBe('analyzing');

    // Undone, there is nothing to warn about.
    await db().import_runs.updateMany({ where: { store_id: a.store_id, status: 'analyzing' }, data: { status: 'cancelled' } });
    await db().import_runs.updateMany({ where: { public_id: first.public_id }, data: { status: 'reverted' } });
    expect((await importNow(a, employees.id)).status).toBe('analyzing');
  });

  it('un empleado que la tienda ya tiene sale como «Ya existe» en Revisar', async () => {
    const { employees } = await kept(a, 'EXISTE');
    employeesArrive();
    const ana = await db().employees.create({
      data: {
        organization_id: a.organization_id, employee_code: `E-${TAG}`, first_name: 'Ana', last_name: 'Ruiz', document_type: 'CC', document_number: '52000001',
        hire_date: new Date('2025-01-10'), contract_type: 'indefinite', base_salary: 1_800_000, employee_stores: { create: { store_id: a.store_id } },
      },
    });
    const { public_id } = await importNow(a, employees.id);
    await analyze(jobs.at(-1)!);
    const run = await runOf(public_id);
    const [known, fresh] = await db().import_staging_rows.findMany({ where: { run_id: run.id, table: { target_key: 'employees' } }, orderBy: { row_number: 'asc' } });
    // The employees target leaves it out with its reason: it is not created twice nor changed.
    expect(known).toMatchObject({ action: 'error', existing_id: ana.id });
    expect(JSON.stringify(known.errors)).toContain('Ya existe');
    expect(fresh).toMatchObject({ action: 'create', existing_id: null });
  });

  it('lo que solo es para consultar no se importa, ni lo que esa importación sí cargó', async () => {
    const { run, employees, sales } = await kept(a, 'CONSULTA');
    employeesArrive();
    expect(await refusal(importNow(a, sales.id))).toMatchObject({ status: 409, details: { reason: 'not_importable' } });
    await db().import_tables.updateMany({ where: { run_id: run.id, deferred_kind: 'employees' }, data: { target_key: 'employees', deferred_kind: null } });
    expect(await refusal(importNow(a, employees.id))).toMatchObject({ status: 409, details: { reason: 'not_importable' } });
  });

  it('original eliminado o perdido: lo dice y no deja una importación abierta', async () => {
    const { run, employees } = await kept(a, 'ELIMINADO');
    employeesArrive();
    const [source] = await db().import_sources.findMany({ where: { run_id: run.id } });
    const body = objects.get(source.archive_key)!;
    const live = () => db().import_runs.count({ where: { store_id: a.store_id, status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] } } });

    objects.delete(source.archive_key);
    const lost = await refusal(importNow(a, employees.id));
    expect(lost).toMatchObject({ status: 404 });
    expect(lost.message).toContain('Súbelo de nuevo');
    expect(await live()).toBe(0);

    // Its bytes are not the ones that were kept.
    objects.set(source.archive_key, Buffer.from('otra cosa'));
    expect((await refusal(importNow(a, employees.id))).status).toBe(503);
    expect(await live()).toBe(0);

    objects.set(source.archive_key, body);
    await db().import_sources.update({ where: { id: source.id }, data: { archive_deleted_at: new Date() } });
    const deleted = await refusal(importNow(a, employees.id));
    expect(deleted.status).toBe(404);
    expect(deleted.message).toContain('ya se eliminó');
    expect(await live()).toBe(0);
  });

  it('permisos: sin importar, sin el archivo histórico o sin Nómina, no; otra tienda no la encuentra', async () => {
    const { employees } = await kept(a, 'PERMISOS');
    employeesArrive();
    const without = (...names: string[]) => OWNER.filter((p) => !names.includes(p));
    const count = await db().import_runs.count();
    expect((await refusal(importNow(a, employees.id, {}, without('store:imports:use')))).details.missing_permissions).toEqual([{ permission: 'store:imports:use' }]);
    expect((await refusal(importNow(a, employees.id, {}, without(ARCHIVE)))).details.missing_permissions).toEqual([{ permission: ARCHIVE }]);
    expect((await refusal(importNow(a, employees.id, {}, without(...PAYROLL)))).status).toBe(403);
    expect((await refusal(importNow(b, employees.id))).status).toBe(404);
    expect(await db().import_runs.count()).toBe(count);
  });

  it('dos tiendas con el mismo libro: lo que importó una no avisa ni frena a la otra', async () => {
    const mine = await kept(a, 'MISMO');
    const theirs = await kept(b, 'MISMO');
    employeesArrive();
    const { public_id } = await importNow(a, mine.employees.id);
    expect((await importNow(b, theirs.employees.id)).status).toBe('analyzing');
    const copied = await db().import_sources.findMany({ where: { run: { public_id } } });
    expect(copied.map((s: Row) => [s.store_id, s.sha256])).toEqual([[a.store_id, sha(bookOf(`MISMO-${TAG}`))]]);
    expect(copied[0].s3_key).toContain(`imports/${a.organization_id}/${a.store_id}/`);
  });
});
