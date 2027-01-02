/* eslint-disable @typescript-eslint/no-explicit-any */
/* Review, load, cut, go on and undo of an import over a disposable Postgres
 * (u3-22). `-spec.ts`: out of the production build and out of jest's test
 * match, like `import-apply.fakes-spec.ts`. The spec mocks `bullmq`. */
import * as fs from 'fs';
import * as path from 'path';
import type { Type } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { ImportTransactionOptions } from '../contracts/import-decisions';
import { IMPORT_TARGET_PERMISSIONS, type ImportTargetKey, type MovementKind } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
  type ImportRevertRequest,
} from '../revert/import-revert.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { FakeRedis, FixedPermissions, ManualSignals } from './import-apply.fakes-spec';
import { ImportApplyLockService } from './import-apply-lock.service';
import { bulkImportApp } from './import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from './import-apply.providers';
import { registerEveryTarget } from './import-apply.registrars.fakes-spec';
import { ImportApplyRepository, type ImportApplyDb } from './import-apply.repository';
import { ImportApplyRunner } from './import-apply.runner';
import type { ImportApplyHandler } from './import-apply.types';

export interface WorldStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

export interface WorldSheet {
  target: ImportTargetKey;
  /** Rows by field; the columns of the sheet are the fields of all of them. */
  rows: Record<string, string | number>[];
  /** `create` when it says nothing. */
  movement?: MovementKind;
  /** Date of the document: the cut-off of an opening. */
  date?: string;
}

/** Where the worker dies in a page: with its mark saved and nothing written, or with everything written and no item. */
export type WorldCut = 'before' | 'after';

const JOB = 'import-apply-u322';

/** Everything the importer asks for, as an owner has it. */
const PERMISSIONS = [
  ...new Set([
    'store:imports:use',
    'store:imports:revert',
    'store:menus:create',
    'store:products:create',
    ...Object.values(IMPORT_TARGET_PERMISSIONS).flatMap(({ load, revert }) => [...Object.values(load).flat(), ...(revert ?? [])]),
  ]),
];

class WorkerKilled extends Error {
  constructor() {
    super('worker killed');
  }
}

/** The connection of the worker: once it is dead it writes nothing more, not even the state of the run. */
class MortalTransactions extends PrismaImportApplyTransactions {
  dead = false;

  override base(): ImportApplyDb {
    if (this.dead) throw new WorkerKilled();
    return super.base();
  }

  override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new WorkerKilled();
    return super.run(fn, options);
  }
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

export class ImportWorld {
  readonly tag = `${process.pid}${Date.now().toString(36)}`;
  readonly granted = new FixedPermissions('all');
  app!: TestingModule;
  prisma!: StorePrismaService;
  registry!: ImportTargetRegistry;
  private validation!: ImportStagingValidationService;
  private undoService!: ImportRevertService;
  private undoRunner!: ImportRevertRunner;
  private readonly queue = new MemoryQueue();
  private sequence = 0;
  private numbers = 100_000_000 + (Date.now() % 800_000_000);

  /** Never repeated, also between runs over the same database. */
  uid = (): string => `${this.tag}${++this.sequence}`;
  digits = (): string => String(++this.numbers);
  db = (): any => this.prisma.withoutScope();

  inStore = <T>(store: WorldStore, fn: () => Promise<T>, reads: readonly string[] = []): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: [...PERMISSIONS, ...reads] } as any, fn);

  /** `outer`: global modules of the application the spec needs for real. `every: false`: only the targets the application mounts today. */
  async start(outer: Type<unknown>[] = [], { every = true }: { every?: boolean } = {}): Promise<void> {
    ({ app: this.app } = await bulkImportApp(outer));
    this.prisma = this.app.get(StorePrismaService, { strict: false });
    // Also the targets a later delivery mounts.
    const mounted = this.app.get(ImportTargetRegistry, { strict: false });
    this.registry = every ? registerEveryTarget(this.app, mounted) : mounted;
    this.validation = this.app.get(ImportStagingValidationService, { strict: false });
    const migration = fs.readFileSync(path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8');
    for (const sql of migration.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []) await this.db().$executeRawUnsafe(sql);
    for (const name of ['customer', 'employee']) {
      const role = { name, organization_id: null, is_system_role: true };
      if (!(await this.db().roles.findFirst({ where: role }))) await this.db().roles.create({ data: role });
    }
    const clock = new SystemImportApplyClock();
    const store = new PrismaImportRevertStore();
    const tx = new PrismaImportRevertTransactions(this.prisma);
    const engine = new ImportRevertEngine(this.registry, store, tx, clock);
    const interrupted = new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), this.registry);
    this.undoService = new ImportRevertService(engine, store, tx, this.queue, clock, { notify: async () => [] } as any, interrupted);
    this.undoRunner = new ImportRevertRunner(engine, store, tx, new ImportApplyLockService(new FakeRedis() as any), new FixedPermissions('all'), new ManualSignals(), clock);
  }

  async stop(): Promise<void> {
    await this.prisma?.$disconnect();
    await this.app?.close();
  }

  async createStore(label: string, industries: string[] = ['restaurant']): Promise<WorldStore> {
    const tag = `${label}-${this.uid()}`.toLowerCase();
    const org = await this.db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await this.db().stores.create({ data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}`, tax_id: this.digits(), industries } });
    const user = await this.db().users.create({
      data: { organization_id: org.id, username: `owner-${tag}`, email: `owner-${tag}@harness.test`, first_name: 'Dueño', last_name: label, password: 'not-a-real-hash' },
    });
    await this.db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
    await this.db().inventory_locations.create({
      data: { organization_id: org.id, store_id: store.id, name: `Bodega ${tag}`, code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    // A station needs the reception template of the store.
    await this.db().data_collection_templates.create({ data: { store_id: store.id, name: `Recepción ${tag}` } });
    return { organization_id: org.id, store_id: store.id, user_id: user.id };
  }

  async product(store: WorldStore, data: Record<string, unknown> = {}): Promise<any> {
    const tag = this.uid();
    return this.db().products.create({
      data: { store_id: store.store_id, name: `Producto ${tag}`, slug: `p-${tag}`.toLowerCase(), sku: `SKU-${tag}`, base_price: 1_000, cost_price: 400, state: 'active', ...data },
    });
  }

  async customer(store: WorldStore, data: Record<string, unknown> = {}): Promise<any> {
    const tag = this.uid();
    const role = await this.db().roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
    const user = await this.db().users.create({
      data: {
        organization_id: store.organization_id, username: `c-${tag}`, email: `c-${tag}@harness.test`, first_name: 'Cliente', last_name: tag,
        password: 'not-a-real-hash', state: 'active', document_type: 'CC', document_number: this.digits(), ...data,
      },
    });
    await this.db().user_roles.create({ data: { user_id: user.id, role_id: role.id } });
    await this.db().store_users.create({ data: { store_id: store.store_id, user_id: user.id } });
    return user;
  }

  /** Answers a card of the review, and the sheets are validated again like the screen does. */
  async answer(store: WorldStore, run: any, kind: string, value: string): Promise<void> {
    const open = await this.db().import_decisions.findMany({ where: { run_id: run.id, kind, status: 'open' } });
    for (const { id } of open) {
      await this.db().import_decisions.update({ where: { id }, data: { chosen: { value }, chosen_by: 'user', status: 'resolved' } });
    }
    for (const { id } of await this.db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } })) {
      await this.inStore(store, () => this.validation.revalidateTable(run, id));
    }
  }

  /** One file with its sheets, read and validated as «Revisar» shows it. */
  async preview(store: WorldStore, sheets: WorldSheet[]): Promise<any> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await this.db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++this.sequence, status: 'ready' } });
    const source = await this.db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'carga.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const tables: bigint[] = [];
    for (const [index, { target, rows, movement, date }] of sheets.entries()) {
      const key = `s${index + 1}`;
      const fields = [...new Set(rows.flatMap((row) => Object.keys(row)))];
      const table = await this.db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, locator: `Hoja ${index + 1}`, target_key: target, movement: movement ?? 'create',
          status: 'ready', layout: 'grid', row_ledger: { first_row: 2, last_row: rows.length + 1, discarded: [] },
          ...(date ? { document_header: [{ key: 'date', value: date }] } : {}),
          column_map: fields.map((field, column_index) => ({ column_index, header: field, field })),
        },
      });
      const refs = rows.map((_, i) => `${source.id}:${key}:${i + 2}`);
      await this.db().import_staging_rows.createMany({
        data: rows.map((row, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: refs[i], row_number: i + 2, group_key: refs[i],
          action: 'create', status: 'valid', data: {}, raw: { cells: fields.map((field) => String(row[field] ?? '')) },
        })),
      });
      tables.push(table.id);
    }
    for (const id of tables) await this.inStore(store, () => this.validation.revalidateTable(run, id));
    return run;
  }

  private execute(store: WorldStore, run: any, tx: MortalTransactions): Promise<unknown> {
    const runner = new ImportApplyRunner(
      new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as any), this.registry, tx, this.granted, new ManualSignals(), new SystemImportApplyClock(),
    );
    const job: any = {
      run_id: run.id, public_id: run.public_id, ...store, roles: ['owner'], permissions: PERMISSIONS, request_id: `import-run-${run.public_id}`,
      kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    };
    return this.inStore(store, () => runner.execute(job, JOB));
  }

  /** «Cargar», or «Continuar» one that was cut. */
  async load(store: WorldStore, run: any): Promise<any> {
    await this.db().import_runs.update({ where: { id: run.id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: 0 } });
    await this.execute(store, run, new MortalTransactions(this.prisma));
    return this.db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  }

  /** The worker dies in the first page of `target`; the run stays `applying`. */
  async cut(store: WorldStore, run: any, target: ImportTargetKey, cut: WorldCut): Promise<void> {
    await this.db().import_runs.update({ where: { id: run.id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: 0 } });
    const tx = new MortalTransactions(this.prisma);
    const handler = this.registry.require(target) as unknown as ImportApplyHandler;
    const real = handler.applyPage.bind(handler);
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (rows, ctx) => {
      if (cut === 'after') await real(rows, ctx);
      tx.dead = true;
      throw new WorkerKilled();
    });
    try {
      await expect(this.execute(store, run, tx)).rejects.toThrow('worker killed');
    } finally {
      spy.mockRestore();
    }
    expect(await this.db().import_runs.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: 'applying' });
  }

  /** «Deshacer todo», unless `request` picks modules. `reads`: read permissions, which the world does not give by default. */
  undoPreview = (store: WorldStore, run: any, request: ImportRevertRequest = { scope: 'all' }, reads: readonly string[] = []): Promise<any> =>
    this.inStore(store, () => this.undoService.preview(run.public_id, request), reads);

  async undo(store: WorldStore, run: any, request: ImportRevertRequest = { scope: 'all' }): Promise<unknown> {
    await this.inStore(store, () => this.undoService.start(run.public_id, request));
    const { data, id } = this.queue.jobs[this.queue.jobs.length - 1];
    return this.inStore(store, () => this.undoRunner.execute(data, id));
  }

  items = (run: any, entity?: string): Promise<any[]> =>
    this.db().import_run_items.findMany({ where: { run_id: run.id, ...(entity ? { entity } : {}) }, orderBy: { id: 'asc' } });
  effects = (run: any): Promise<any[]> => this.db().import_run_effects.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  rows = (run: any): Promise<any[]> => this.db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  /** Codes of the notices and errors of each row, in order. */
  codes = async (run: any): Promise<string[][]> => (await this.rows(run)).map((row) => (row.errors ?? []).map((issue: any) => issue.code));
}
