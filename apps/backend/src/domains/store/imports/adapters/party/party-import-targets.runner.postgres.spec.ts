/* eslint-disable @typescript-eslint/no-explicit-any */
// Only constructor tokens of the members writer here: the load never sells.
jest.mock('../../../payments/payments.service', () => ({
  PaymentsService: class PaymentsService {},
}));
jest.mock('../../../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { AiScanHandlerRegistry } from '@common/ai-scan-jobs/ai-scan-handler.registry';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { AddressesService } from '../../../addresses/addresses.service';
import { CustomersBulkImportHandler } from '../../../bulk-import/handlers/customers-bulk-import.handler';
import { MembershipsBulkImportHandler } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import { SuppliersBulkImportHandler } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { CustomersBulkService } from '../../../customers/customers-bulk.service';
import { CustomersService } from '../../../customers/customers.service';
import { SuppliersService } from '../../../inventory/suppliers/suppliers.service';
import { MembershipPlansService } from '../../../membership-plans/membership-plans.service';
import { MemberBulkScannerService } from '../../../memberships/member-bulk-scanner.service';
import { MemberProfilesService } from '../../../memberships/member-profiles.service';
import { MembershipsService } from '../../../memberships/memberships.service';
import {
  FakeRedis,
  FixedPermissions,
  ManualSignals,
} from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import {
  PrismaImportApplyTransactions,
  SystemImportApplyClock,
} from '../../apply/import-apply.providers';
import { ImportApplyRepository, type ImportApplyDb } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import {
  isApplyCapableHandler,
  type ImportApplyJobData,
} from '../../apply/import-apply.types';
import type { ImportTransactionOptions } from '../../contracts/import-decisions';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import type {
  ImportRunEffect,
  ImportRunItem,
  ImportTargetKey,
} from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
} from '../../revert/import-revert.service';
import { PARTY_PAGE_TIME_CODE } from './party-import-target.handler';
import { PartyImportTargetsRegistrar } from './party-import-targets.registrar';

/**
 * u3-04 · terceros por el runner real (odd/tasks/importador-universal.md
 * §3.5, §5.3.1, §5.5, §18.4).
 *
 * Como dueño de una tienda que confirma en el Importador su lista de
 * clientes, proveedores y socios, quiero que cada fila correcta quede creada
 * aunque otra se rechace, que mi personal sin permiso no pueda cargar esa
 * tabla y que nada toque otra tienda, para confiar en el resultado y poder
 * deshacerlo.
 *
 * Pasos en pantalla: Importador → subir 20 clientes y 20 proveedores →
 * Cargar: el resumen dice «40 creados». Con una fila repetida: 19 creados y
 * una fila con su motivo. Socios de otra sede: el deshacer retira la
 * membresía, el plan nuevo y el vínculo con la tienda.
 *
 * The REAL Nest graph of the three writers, the registrar and the runner over
 * a disposable Postgres. The writers commit on their own connections (that is
 * the contract of these targets), so rows are committed, with unique tags,
 * and stay in the disposable database. Doubles: Redis, permissions, and what
 * the load never calls (payments, order flow, AI, S3).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/party/party-import-targets.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u304-l1';
const ALL = [
  'store:imports:revert',
  'store:customers:create',
  'store:customers:update',
  'store:inventory:suppliers:create',
  'store:inventory:suppliers:update',
  'store:memberships:create',
  'store:memberships:update',
];

/** Partial indexes (arbiters of the items merge) live only in the migration SQL. */
const IMPORT_PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(
      path.resolve(
        __dirname,
        '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql',
      ),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

interface SpecTable {
  target: ImportTargetKey;
  rows: Record<string, unknown>[];
}

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;
/** Ten digits however many records the spec makes: the writer rejects a longer CC. */
let documents = 1_000_000_000 + (Date.now() % 1_000_000_000);
const documentNumber = (): string => String(++documents);

/** The connection of a worker that dies when the writer of its page ends: nothing of the page is kept. */
class DyingTransactions extends PrismaImportApplyTransactions {
  private dead = false;
  written = false;

  override base(): ImportApplyDb {
    if (this.dead) throw new Error('worker killed');
    return super.base();
  }

  override run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) return Promise.reject(new Error('worker killed'));
    return super.run(async (tx) => {
      const out = await fn(tx);
      if (!this.written) return out;
      this.dead = true;
      throw new Error('worker killed');
    }, options);
  }
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

describeDestructiveE2E('u3-04 · party targets through the real runner (Postgres)', () => {
  jest.setTimeout(180_000);

  let module: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let runner: ImportApplyRunner;
  let permissions: FixedPermissions;
  const signals = new ManualSignals();
  let undoService: ImportRevertService;
  let undoRunner: ImportRevertRunner;
  const undoQueue = new MemoryQueue();
  let a: SpecStore;
  let b: SpecStore;
  let c: SpecStore;

  const db = () => prisma.withoutScope();

  async function createStore(label: string, organizationId?: number): Promise<SpecStore> {
    const tag = `${label}-${uid()}`.toLowerCase();
    const organization_id =
      organizationId ??
      (
        await db().organizations.create({
          data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` },
        })
      ).id;
    const store = await db().stores.create({
      data: { organization_id, name: `Store ${tag}`, slug: `store-${tag}` },
    });
    const user = await db().users.create({
      data: {
        organization_id,
        username: `owner-${tag}`,
        email: `owner-${tag}@harness.test`,
        first_name: 'Dueño',
        last_name: label,
        password: 'not-a-real-hash',
      },
    });
    return { organization_id, store_id: store.id, user_id: user.id };
  }

  /** A confirmed run with one table per target, as «Cargar» leaves it. */
  async function createRun(store: SpecStore, tables: SpecTable[], movement = 'create'): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: {
        ...tenant,
        user_id: store.user_id,
        number: ++sequence,
        status: 'queued',
        apply_job_id: JOB,
        confirmed_revision: 0,
      },
    });
    const source = await db().import_sources.create({
      data: {
        ...tenant,
        run_id: run.id,
        file_name: 'terceros.xlsx',
        sha256: 'a'.repeat(64),
        size_bytes: 1,
        storage_status: 'stored',
      },
    });
    for (const [t, spec] of tables.entries()) {
      const table = await db().import_tables.create({
        data: {
          ...tenant,
          run_id: run.id,
          source_id: source.id,
          table_key: `s${t + 1}`,
          target_key: spec.target,
          movement,
          status: 'ready',
        },
      });
      await db().import_staging_rows.createMany({
        data: spec.rows.map((data, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: table.id,
          row_ref: `${source.id}:s${t + 1}:${i + 1}`,
          row_number: i + 1,
          group_key: `${source.id}:s${t + 1}:${i + 1}`,
          action: 'create',
          status: 'valid',
          data: data as Prisma.InputJsonValue,
        })),
      });
    }
    return {
      run_id: run.id,
      public_id: run.public_id,
      ...tenant,
      user_id: store.user_id,
      roles: [],
      permissions: ALL,
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    };
  }

  /** The worker: the job runs inside the tenant of its snapshot. */
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> => {
    const context: RequestContext = {
      ...store,
      is_super_admin: false,
      is_owner: false,
      permissions: ALL,
    };
    return RequestContextService.runIsolated(context, fn);
  };

  const load = async (store: SpecStore, tables: SpecTable[]): Promise<ImportApplyJobData> => {
    const job = await createRun(store, tables);
    await inStore(store, () => runner.execute(job, JOB));
    return job;
  };

  const itemsOf = (job: ImportApplyJobData) =>
    db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });

  const rowsOf = (job: ImportApplyJobData) =>
    db().import_staging_rows.findMany({
      where: { run_id: job.run_id },
      orderBy: { id: 'asc' },
      select: { row_number: true, status: true, errors: true },
    });

  /** «Deshacer» of the whole run, reverse order, one transaction per item. */
  async function undo(store: SpecStore, job: ImportApplyJobData): Promise<Record<string, string>> {
    const effects = (await db().import_run_effects.findMany({
      where: { run_id: job.run_id },
    })) as any[];
    const result: Record<string, string> = {};
    for (const row of (await itemsOf(job)).reverse() as any[]) {
      const target = (row.entity === 'membership_plans' ? 'memberships' : row.entity) as ImportTargetKey;
      const item = {
        ...row,
        id: Number(row.id),
        table_id: String(row.table_id),
        applied_at: row.applied_at.toISOString(),
      } as ImportRunItem;
      const [outcome] = await inStore(store, () =>
        db().$transaction((tx) =>
          (registry.require(target) as unknown as ImportTargetHandler).revert(
            [item],
            effects
              .filter((e) => e.item_id === row.id)
              .map((e) => ({ ...e, id: Number(e.id), item_id: Number(e.item_id) })) as ImportRunEffect[],
            { tx, revert_public_id: job.public_id, now: new Date() },
          ),
        ),
      );
      if (outcome.status === 'reverted') {
        await db().import_run_items.update({
          where: { id: row.id },
          data: { revert_status: 'reverted', reverted_at: new Date() },
        });
      }
      result[`${row.entity}:${row.action}`] = outcome.reason ?? outcome.status;
    }
    return result;
  }

  const customers = (n: number): Record<string, unknown>[] =>
    Array.from({ length: n }, (_, i) => ({
      first_name: 'Cliente',
      last_name: `Número ${i + 1}`,
      document_type: 'CC',
      document_number: documentNumber(),
      email: `c-${uid()}@harness.test`,
    }));
  const suppliers = (n: number): Record<string, unknown>[] =>
    Array.from({ length: n }, (_, i) => ({ name: `Proveedor ${i + 1}`, code: `P-${uid()}` }));

  beforeAll(async () => {
    assertDisposableDatabase();
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService,
        ImportTargetRegistry,
        PartyImportTargetsRegistrar,
        BulkColumnMapperService,
        CustomersBulkImportHandler,
        SuppliersBulkImportHandler,
        MembershipsBulkImportHandler,
        CustomersBulkService,
        CustomersService,
        AddressesService,
        SuppliersService,
        OperatingScopeService,
        MemberBulkScannerService,
        MembershipPlansService,
        MembershipsService,
        MemberProfilesService,
        { provide: EventEmitter2, useValue: new EventEmitter2() },
        { provide: AiScanHandlerRegistry, useValue: { register: jest.fn() } },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    for (const sql of IMPORT_PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    if (!(await db().roles.findFirst({ where: role }))) {
      await db().roles.create({ data: role });
    }
    a = await createStore('A');
    b = await createStore('B');
    c = await createStore('C', a.organization_id);
    const redis = new FakeRedis();
    permissions = new FixedPermissions('all');
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(redis as any),
      registry,
      new PrismaImportApplyTransactions(prisma),
      permissions,
      signals,
      new SystemImportApplyClock(),
    );
    const clock = new SystemImportApplyClock();
    const store = new PrismaImportRevertStore();
    const tx = new PrismaImportRevertTransactions(prisma);
    const engine = new ImportRevertEngine(registry, store, tx, clock);
    const interrupted = new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry);
    undoService = new ImportRevertService(engine, store, tx, undoQueue, clock, { notify: async () => [] } as any, interrupted);
    undoRunner = new ImportRevertRunner(engine, store, tx, new ImportApplyLockService(new FakeRedis() as any), permissions, signals, clock);
  });

  beforeEach(() => {
    permissions.granted = 'all';
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  it('the three registered targets are apply capable', () => {
    for (const key of ['customers', 'suppliers', 'memberships'] as const) {
      expect(isApplyCapableHandler(registry.require(key))).toBe(true);
    }
  });

  it('20 customers and 20 suppliers leave 40 records and 40 created items, only in this store', async () => {
    const [customersB, suppliersB] = await Promise.all([
      db().store_users.count({ where: { store_id: b.store_id } }),
      db().suppliers.count({ where: { organization_id: b.organization_id } }),
    ]);
    const job = await load(a, [
      { target: 'customers', rows: customers(20) },
      { target: 'suppliers', rows: suppliers(20) },
    ]);

    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run.status).toBe('completed');
    const items = await itemsOf(job);
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.action === 'created' && i.store_id === a.store_id)).toBe(true);
    const ids = (entity: string) =>
      items.filter((i) => i.entity === entity).map((i) => i.entity_id as number);
    expect(ids('customers')).toHaveLength(20);
    expect(ids('suppliers')).toHaveLength(20);
    expect(
      await db().store_users.count({
        where: {
          store_id: a.store_id,
          user_id: { in: ids('customers') },
          user: { organization_id: a.organization_id },
        },
      }),
    ).toBe(20);
    expect(
      await db().suppliers.count({
        where: { id: { in: ids('suppliers') }, organization_id: a.organization_id },
      }),
    ).toBe(20);
    expect(await db().store_users.count({ where: { store_id: b.store_id } })).toBe(customersB);
    expect(await db().suppliers.count({ where: { organization_id: b.organization_id } })).toBe(
      suppliersB,
    );
  });

  it('a NIT with a single name column loads: the company with its legal name, the natural person with their names', async () => {
    const job = await load(a, [
      {
        target: 'customers',
        rows: [
          { document_type: 'NIT', document_number: documentNumber(), person_type: 'Persona jurídica', full_name: 'Comercial Alegra SAS' },
          { document_type: 'NIT', document_number: documentNumber(), person_type: 'Persona natural', full_name: 'Ana Torres' },
        ],
      },
    ]);

    const items = await itemsOf(job);
    expect(items.map((i) => i.action)).toEqual(['created', 'created']);
    const saved = await db().users.findMany({
      where: { id: { in: items.map((i) => i.entity_id as number) } },
      select: { person_type: true, legal_name: true, first_name: true, document_type: true },
      orderBy: { id: 'asc' },
    });
    expect(saved[0]).toMatchObject({ person_type: 'JURIDICA', legal_name: 'Comercial Alegra SAS', document_type: 'NIT' });
    expect(saved[1]).toMatchObject({ person_type: 'NATURAL', legal_name: null, first_name: 'Ana', document_type: 'NIT' });
  });

  it('a rejected row does not stop the others, and the undo archives what was created', async () => {
    const rows = customers(4);
    // Someone took this email after the preview: the writer rejects the row.
    await db().users.create({
      data: {
        organization_id: a.organization_id,
        username: `staff-${uid()}`,
        email: String(rows[1].email),
        first_name: 'Personal',
        last_name: 'Tienda',
        password: 'not-a-real-hash',
      },
    });
    const job = await load(a, [{ target: 'customers', rows }]);

    const items = await itemsOf(job);
    expect(items.map((i) => i.action)).toEqual(['created', 'created', 'created']);
    const staged = await rowsOf(job);
    expect(staged.filter((r) => r.status === 'error').map((r) => r.row_number)).toEqual([2]);
    expect(JSON.stringify(staged[1].errors)).toContain('correo');

    expect(await undo(a, job)).toEqual({ 'customers:created': 'reverted' });
    expect(
      await db().users.count({
        where: { id: { in: items.map((i) => i.entity_id as number) }, state: 'archived' },
      }),
    ).toBe(3);
  });

  it('without the permission of a target its table is denied (403) with 0 writes; the other one loads', async () => {
    permissions.granted = ['store:customers:create'];
    const supplierRows = suppliers(3);
    const job = await load(a, [
      { target: 'customers', rows: customers(2) },
      { target: 'suppliers', rows: supplierRows },
    ]);

    const items = await itemsOf(job);
    expect(items.map((i) => i.entity)).toEqual(['customers', 'customers']);
    expect(
      await db().suppliers.count({
        where: { code: { in: supplierRows.map((r) => String(r.code)) } },
      }),
    ).toBe(0);
    const tables = await db().import_tables.findMany({
      where: { run_id: job.run_id },
      select: { target_key: true, status: true },
      orderBy: { id: 'asc' },
    });
    expect(tables).toEqual([
      { target_key: 'customers', status: 'applied' },
      { target_key: 'suppliers', status: 'failed' },
    ]);
  });

  it('members: membership, plan, new customer and the link of a sister store customer are items, and the undo withdraws the four', async () => {
    // A customer of the sister store C, never linked to A.
    const [sister] = customers(1);
    const jobC = await load(c, [{ target: 'customers', rows: [sister] }]);
    const sisterId = (await itemsOf(jobC))[0].entity_id as number;
    const { state: sisterState } = await db().users.findUniqueOrThrow({
      where: { id: sisterId },
    });
    const [fresh] = customers(1);
    const plan = `Mensual ${uid()}`;
    const member = (row: Record<string, unknown>, notes?: string) => ({
      full_name: `${row.first_name} ${row.last_name}`,
      document_type: row.document_type,
      document_number: row.document_number,
      email: row.email,
      plan_name: plan,
      price: '80000',
      ...(notes ? { notes } : {}),
    });

    const job = await load(a, [
      { target: 'memberships', rows: [member(fresh, 'Asma'), member(sister)] },
    ]);

    const items = await itemsOf(job);
    expect(items.map((i) => `${i.entity}:${i.action}`).sort()).toEqual([
      'customers:created',
      'customers:linked',
      'membership_plans:created',
      'memberships:created',
      'memberships:created',
    ]);
    const linked = items.find((i) => i.action === 'linked');
    expect(linked?.entity_id).toBe(sisterId);
    const planId = items.find((i) => i.entity === 'membership_plans')?.entity_id as number;
    // The plan is of both members: undoing the row of one does not take it (§9.5).
    const shared = items.filter((i) => i.group_key === `ref:membership_plans:${planId}`);
    expect(shared.map((i) => i.entity)).toEqual(['membership_plans']);
    const createdId = items.find((i) => i.entity === 'customers' && i.action === 'created')
      ?.entity_id as number;
    expect(
      await db().membership_profiles.count({
        where: { store_id: a.store_id, customer_id: createdId },
      }),
    ).toBe(1);

    expect(await undo(a, job)).toEqual({
      'memberships:created': 'reverted',
      'membership_plans:created': 'reverted',
      'customers:created': 'reverted',
      'customers:linked': 'reverted',
    });
    expect(
      await db().memberships.count({ where: { plan_id: planId, status: { not: 'cancelled' } } }),
    ).toBe(0);
    expect(
      (await db().membership_plans.findUniqueOrThrow({ where: { id: planId } })).is_active,
    ).toBe(false);
    expect(
      await db().membership_profiles.count({
        where: { store_id: a.store_id, customer_id: createdId },
      }),
    ).toBe(0);
    expect(
      (await db().users.findUniqueOrThrow({ where: { id: createdId } })).state,
    ).toBe('archived');
    // The sister store keeps its customer; only the link with A is gone.
    expect(
      await db().store_users.findMany({
        where: { user_id: sisterId },
        select: { store_id: true },
      }),
    ).toEqual([{ store_id: c.store_id }]);
    expect(
      (await db().users.findUniqueOrThrow({ where: { id: sisterId } })).state,
    ).toBe(sisterState);
  });

  /** Rows of each page the writer received, in order. */
  const spyPages = (target: ImportTargetKey, onPage?: (n: number) => void) => {
    const handler = registry.require(target) as unknown as ImportTargetHandler;
    const apply = handler.applyPage.bind(handler);
    const pages: number[][] = [];
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation((rows, ctx) => {
      pages.push(rows.map((r) => r.row_number));
      onPage?.(pages.length);
      return apply(rows, ctx);
    });
    return { pages, spy };
  };
  const consecutive = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('100 new customers in one load: 100 created with their 100 items, in pages of 10, none out of time', async () => {
    const rows = customers(100);
    const { pages, spy } = spyPages('customers');
    const job = await load(a, [{ target: 'customers', rows }]);
    spy.mockRestore();

    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run.status).toBe('completed');
    expect(pages.map((page) => page.length)).toEqual(Array(10).fill(10));
    expect(pages.flat()).toEqual(consecutive(100));
    const staged = await rowsOf(job);
    expect(JSON.stringify(staged)).not.toContain(PARTY_PAGE_TIME_CODE);
    expect(staged.every((r) => r.status === 'valid')).toBe(true);
    const items = await itemsOf(job);
    expect(items).toHaveLength(100);
    expect(new Set(items.map((i) => i.entity_id)).size).toBe(100);
    expect(
      await db().users.count({
        where: {
          organization_id: a.organization_id,
          document_number: { in: rows.map((r) => String(r.document_number)) },
        },
      }),
    ).toBe(100);
  });

  it('60 new customers on a server that takes 0.7 s for each one all go in, none out of time (u5-23)', async () => {
    const slow = 700;
    const real = CustomersService.prototype.create;
    const spy = jest.spyOn(CustomersService.prototype, 'create').mockImplementation(async function (this: CustomersService, ...args) {
      const from = Date.now();
      const saved = await real.apply(this, args);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, slow - (Date.now() - from))));
      return saved;
    });
    const job = await load(a, [{ target: 'customers', rows: customers(60) }]);
    const calls = spy.mock.calls.length;
    spy.mockRestore();

    expect(calls).toBe(60);
    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run).toMatchObject({ status: 'completed', counters: { created: 60, errors: 0 } });
    expect(JSON.stringify(await rowsOf(job))).not.toContain(PARTY_PAGE_TIME_CODE);
    expect(await itemsOf(job)).toHaveLength(60);
  });

  it('a cut between two pages of 10: the load resumes without skipping nor repeating a customer', async () => {
    const rows = customers(60);
    const job = await createRun(a, [{ target: 'customers', rows }]);
    const { pages, spy } = spyPages('customers', () => (signals.shutdown = true));
    expect(await inStore(a, () => runner.execute(job, JOB))).toBe('chained');
    expect(await itemsOf(job)).toHaveLength(10);

    spy.mockRestore();
    signals.shutdown = false;
    const resumed = spyPages('customers');
    expect(await inStore(a, () => runner.execute(job, JOB))).toBe('completed');
    resumed.spy.mockRestore();
    expect([...pages, ...resumed.pages].map((page) => page.length)).toEqual(Array(6).fill(10));
    expect([...pages, ...resumed.pages].flat()).toEqual(consecutive(60));
    const items = await itemsOf(job);
    expect(new Set(items.map((i) => i.entity_id)).size).toBe(60);
    expect(items).toHaveLength(60);
  });

  it('12 members of one new plan (two pages) share a single plan', async () => {
    const plan = `Trimestral ${uid()}`;
    const job = await load(a, [
      {
        target: 'memberships',
        rows: customers(12).map((row) => ({
          full_name: `${row.first_name} ${row.last_name}`,
          document_type: row.document_type,
          document_number: row.document_number,
          email: row.email,
          plan_name: plan,
        })),
      },
    ]);
    const items = await itemsOf(job);
    const n = (entity: string) => items.filter((i) => i.entity === entity).length;
    expect([n('membership_plans'), n('customers'), n('memberships')]).toEqual([1, 12, 12]);
    expect(
      await db().membership_plans.count({ where: { store_id: a.store_id, name: plan } }),
    ).toBe(1);
  });

  it('a customer archived by the undo already exists for a table that only creates: it stays archived (u6-20)', async () => {
    const [row] = customers(1);
    const first = await load(a, [{ target: 'customers', rows: [row] }]);
    const customerId = (await itemsOf(first))[0].entity_id as number;
    await undo(a, first);

    const job = await load(a, [{ target: 'customers', rows: [row] }]);
    expect(await itemsOf(job)).toEqual([]);
    expect((await db().users.findUniqueOrThrow({ where: { id: customerId } })).state).toBe('archived');
    const staged = await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id } });
    expect(staged).toMatchObject({ action: 'skip', matched_by: 'document', existing_id: customerId });
  });

  it('with «Crear o actualizar» a customer archived by the undo comes back «Se reactivará», as an updated item', async () => {
    const [row] = customers(1);
    const first = await load(a, [{ target: 'customers', rows: [row] }]);
    const customerId = (await itemsOf(first))[0].entity_id as number;
    await undo(a, first);

    const job = await createRun(a, [{ target: 'customers', rows: [row] }], 'upsert');
    const staged = await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id } });
    const [preview] = await inStore(a, () =>
      (registry.require('customers') as unknown as ImportTargetHandler).validateRows(
        [
          {
            id: Number(staged.id),
            table_id: String(staged.table_id),
            row_ref: staged.row_ref,
            row_number: 1,
            data: row,
            action: 'create',
            status: 'valid',
            existing_id: null,
            issues: [],
          },
        ],
        { table_id: String(staged.table_id), movement: 'upsert' },
      ),
    );
    expect(preview).toMatchObject({ action: 'update', existing_id: customerId });
    expect(preview.issues.map((i) => i.message)).toContain('Se reactivará');
    await db().import_staging_rows.update({
      where: { id: staged.id },
      data: { action: 'update', existing_id: customerId },
    });
    await inStore(a, () => runner.execute(job, JOB));

    expect(await itemsOf(job)).toEqual([
      expect.objectContaining({
        entity: 'customers',
        entity_id: customerId,
        action: 'updated',
        before: { state: 'archived' },
        after: { state: 'active' },
      }),
    ]);
    expect(await undo(a, job)).toEqual({ 'customers:updated': 'reverted' });
  });

  it('QUI-1471 · cargados en la tienda equivocada y deshechos: en la otra se reactivan, quedan en ella y lo avisa; deshacer los archiva otra vez', async () => {
    const [row] = customers(1);
    const wrong = await load(c, [{ target: 'customers', rows: [row] }]);
    const customerId = (await itemsOf(wrong))[0].entity_id as number;
    await undo(c, wrong);

    const job = await createRun(a, [{ target: 'customers', rows: [row] }], 'upsert');
    const staged = await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id } });
    const [preview] = await inStore(a, () =>
      (registry.require('customers') as unknown as ImportTargetHandler).validateRows(
        [{ id: Number(staged.id), table_id: String(staged.table_id), row_ref: staged.row_ref, row_number: 1, data: row, action: 'create', status: 'valid', existing_id: null, issues: [] }],
        { table_id: String(staged.table_id), movement: 'upsert' },
      ),
    );
    expect(preview).toMatchObject({ action: 'update', existing_id: customerId });
    expect(preview.issues.map((i) => i.code)).toContain('reactivates_from_other_store');
    await db().import_staging_rows.update({ where: { id: staged.id }, data: { action: 'update', existing_id: customerId } });
    await inStore(a, () => runner.execute(job, JOB));

    const state = async () => {
      const user = await db().users.findUniqueOrThrow({ where: { id: customerId }, include: { store_users: true } });
      return [user.state, user.store_users.map((link: { store_id: number }) => link.store_id).includes(a.store_id)];
    };
    expect(await state()).toEqual(['active', true]);
    expect(await undo(a, job)).toEqual({ 'customers:linked': 'reverted' });
    expect(await state()).toEqual(['archived', false]);
  });

  /**
   * u6-35 · Como dueño de una tienda que subió su lista con «Crear y
   * actualizar», quiero que al pulsar «Deshacer» mis proveedores y clientes
   * vuelvan a tener sus direcciones de antes, para no quedarme con las del
   * archivo mientras la importación dice «Deshecha».
   *
   * Pasos en pantalla: Importador → subir proveedores que ya existen con otra
   * ciudad → «Qué hacer»: «Crear y actualizar» → Cargar → Deshacer → la ficha
   * del proveedor muestra su dirección de siempre.
   */
  describe('undoing a table that updates gives the addresses back (u6-35)', () => {
    type Movement = 'upsert' | 'update';
    interface Target {
      /** `null`: a record the store does not have yet. */
      id: number | null;
      row: Record<string, unknown>;
    }

    let s: SpecStore;
    let sister: SpecStore;

    beforeEach(async () => {
      s = await createStore('D');
      sister = await createStore('E', s.organization_id);
    });

    const OLD_ADDRESS = {
      address_line1: 'Calle 10 # 20-30',
      address_line2: 'Bodega 4',
      city: 'Medellín',
      state_province: 'Antioquia',
      country_code: 'CO',
      postal_code: '050001',
      municipality_code: '05001',
      phone_number: '6041234567',
    };
    /** What a file of suppliers calls the same address. */
    const sameSupplierCells = {
      address_line1: OLD_ADDRESS.address_line1,
      address_line2: OLD_ADDRESS.address_line2,
      city: OLD_ADDRESS.city,
      state_province: OLD_ADDRESS.state_province,
      postal_code: OLD_ADDRESS.postal_code,
    };
    const newSupplierCells = { address_line1: 'Carrera 7 # 1-2', city: 'Bogotá', state_province: 'Cundinamarca', postal_code: '110111' };
    const newCustomerCells = { address_line_1: 'Avenida 3 # 4-5', address_line_2: 'Local 2', city: 'Cali', state: 'Valle del Cauca', location_name: 'Sede Sur' };

    async function supplier({ address = null, shared = false }: { address?: Record<string, unknown> | null; shared?: boolean } = {}) {
      const stored = address
        ? await db().addresses.create({ data: { ...OLD_ADDRESS, ...address, organization_id: s.organization_id, store_id: s.store_id } })
        : null;
      return db().suppliers.create({
        data: {
          organization_id: s.organization_id,
          store_id: shared ? null : s.store_id,
          name: 'Proveedor de siempre',
          code: `S-${uid()}`,
          phone: '6010000001',
          address_id: stored?.id ?? null,
        },
      });
    }
    const supplierRow = (record: { id: number; code: string }, cells: Record<string, unknown> = {}): Target => ({
      id: record.id,
      row: { name: 'Proveedor de siempre', code: record.code, phone: '3001112233', ...cells },
    });

    async function customer(stores: SpecStore[], address: Record<string, unknown> | null = {}) {
      const role = await db().roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
      const tag = uid();
      const user = await db().users.create({
        data: {
          organization_id: s.organization_id,
          username: `cliente-${tag}`,
          email: `cliente-${tag}@harness.test`,
          first_name: 'Ana',
          last_name: 'Ruiz',
          document_type: 'CC',
          document_number: documentNumber(),
          password: 'not-a-real-hash',
          state: 'active',
        },
      });
      await db().user_roles.create({ data: { user_id: user.id, role_id: role.id } });
      for (const store of stores) {
        await db().store_users.create({ data: { store_id: store.store_id, user_id: user.id } });
        if (address) {
          await db().addresses.create({
            data: { ...OLD_ADDRESS, ...address, store_id: store.store_id, user_id: user.id, type: 'shipping', is_primary: true },
          });
        }
      }
      return user;
    }
    const customerRow = (
      record: { id: number; email: string | null; document_number: string | null },
      cells: Record<string, unknown> = newCustomerCells,
    ): Target => ({
      id: record.id,
      row: { first_name: 'Ana', last_name: 'Ruiz', document_type: 'CC', document_number: record.document_number, email: record.email, ...cells },
    });

    /** Suppliers, customers, their links and every address of the organization, as they are now. */
    async function photo() {
      const { organization_id } = s;
      const without = <T extends { updated_at?: unknown }>({ updated_at: _at, ...rest }: T) => rest;
      const stores = { in: [s.store_id, sister.store_id] };
      return {
        suppliers: (await db().suppliers.findMany({ where: { organization_id }, orderBy: { id: 'asc' } })).map(without),
        users: (await db().users.findMany({ where: { organization_id }, orderBy: { id: 'asc' } })).map(without),
        addresses: await db().addresses.findMany({ where: { OR: [{ organization_id }, { store_id: stores }] }, orderBy: { id: 'asc' } }),
        links: await db().store_users.findMany({
          where: { store_id: stores },
          select: { store_id: true, user_id: true, whatsapp_consent: true, sms_consent: true, email_consent: true, ai_ads_consent: true },
          orderBy: { id: 'asc' },
        }),
      };
    }
    type Photo = Awaited<ReturnType<typeof photo>>;
    const added = (before: Photo, now: Photo) => {
      const known = new Set(before.addresses.map((address) => address.id));
      return now.addresses.filter((address) => !known.has(address.id));
    };

    /** A confirmed table over records of the store, as «Revisar» leaves it. */
    async function updateRun(target: 'suppliers' | 'customers', movement: Movement | 'create', targets: Target[]) {
      const job = await createRun(s, [{ target, rows: targets.map(({ row }) => row) }], movement);
      const staged = await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
      for (const [i, { id }] of staged.entries()) {
        if (targets[i].id === null) continue;
        await db().import_staging_rows.update({ where: { id }, data: { action: 'update', existing_id: targets[i].id } });
      }
      return job;
    }
    const countersOf = async (job: ImportApplyJobData) => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).counters;

    async function update(target: 'suppliers' | 'customers', movement: Movement, targets: Target[]) {
      const job = await updateRun(target, movement, targets);
      expect(await inStore(s, () => runner.execute(job, JOB))).toBe('completed');
      return job;
    }

    /** The worker dies once the writer saved page `page`, before its items; `saved`: items of the pages before. */
    async function cut(target: 'suppliers' | 'customers', movement: Movement | 'create', targets: Target[], { page = 1, saved = 0 } = {}) {
      let pages = 0;
      const job = await updateRun(target, movement, targets);
      const tx = new DyingTransactions(prisma);
      const handler = registry.require(target) as unknown as ImportTargetHandler;
      const apply = handler.applyPage.bind(handler);
      const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (rows, ctx) => {
        const out = await apply(rows, ctx);
        tx.written = ++pages === page;
        return out;
      });
      const dying = new ImportApplyRunner(
        new ImportApplyRepository(),
        new ImportApplyLockService(new FakeRedis() as any),
        registry,
        tx,
        permissions,
        signals,
        new SystemImportApplyClock(),
      );
      await expect(inStore(s, () => dying.execute(job, JOB))).rejects.toThrow('worker killed');
      spy.mockRestore();
      expect(await itemsOf(job)).toHaveLength(saved);
      return job;
    }

    /** «Deshacer todo» as the screen does it: preview, start and the worker, with the whole engine. */
    async function undoAll(job: ImportApplyJobData) {
      const run = { id: job.run_id };
      const { status } = await db().import_runs.findUniqueOrThrow({ where: run });
      if (status !== 'completed') {
        // Closed by the reconciler: nobody pulsed «Continuar».
        const now = Date.now();
        await db().import_runs.update({
          where: run,
          data: { status: 'partial', apply_job_id: null, completed_at: new Date(now), undo_until: new Date(now + 7 * 24 * 3_600_000) },
        });
      }
      const shown = await inStore(s, () => undoService.preview(job.public_id, { scope: 'all' }));
      await inStore(s, () => undoService.start(job.public_id, { scope: 'all' }));
      const { data, id } = undoQueue.jobs[undoQueue.jobs.length - 1];
      return { shown, outcome: await inStore(s, () => undoRunner.execute(data, id)) };
    }
    /** How many items ended in each state. */
    async function endsOf(job: ImportApplyJobData) {
      const out: Record<string, number> = {};
      for (const { action, revert_status, revert_reason } of await itemsOf(job)) {
        const key = [action, revert_status, revert_reason].filter(Boolean).join(':');
        out[key] = (out[key] ?? 0) + 1;
      }
      return out;
    }

    /** «Continuar». */
    async function goOn(job: ImportApplyJobData) {
      await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
      expect(await inStore(s, () => runner.execute(job, JOB))).toBe('completed');
    }

    /** «Deshacer» of a cut load nobody continued: first it recognises what the page left. */
    const adopt = (job: ImportApplyJobData) =>
      inStore(s, () =>
        db().$transaction((tx) =>
          new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), registry).adopt(tx as unknown as ImportApplyDb, job as any, { settle: true, now: new Date() }),
        ),
      );

    /** Block the preview of the undo shows for the items of `entityId`. */
    async function previewOf(target: 'suppliers' | 'customers', job: ImportApplyJobData, entityId: number) {
      const items = ((await itemsOf(job)) as any[])
        .filter((item) => item.entity_id === entityId)
        .map((item) => ({ ...item, id: Number(item.id), table_id: String(item.table_id), applied_at: item.applied_at.toISOString() })) as ImportRunItem[];
      const handler = registry.require(target) as unknown as ImportTargetHandler;
      return inStore(s, () => db().$transaction((tx) => handler.laterActivity(items, { tx, revert_public_id: job.public_id, now: new Date() })));
    }

    describe('suppliers', () => {
      it.each(['upsert', 'update'] as const)('%s: another city comes back with the whole previous address', async (movement) => {
        const record = await supplier({ address: {} });
        const before = await photo();
        const job = await update('suppliers', movement, [supplierRow(record, newSupplierCells)]);

        const loaded = await photo();
        const current = loaded.suppliers.find(({ id }) => id === record.id);
        expect(loaded.addresses.find(({ id }) => id === current?.address_id)).toMatchObject({
          ...newSupplierCells, address_line2: null, country_code: 'CO', municipality_code: null, organization_id: s.organization_id, store_id: s.store_id,
        });
        // The previous one is not touched while the import stands.
        expect(loaded.addresses.find(({ id }) => id === record.address_id)).toEqual(before.addresses[0]);
        expect(current?.phone).toBe('3001112233');

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('one without an address that gets one ends without it again', async () => {
        const record = await supplier();
        const before = await photo();
        const job = await update('suppliers', 'upsert', [supplierRow(record, newSupplierCells)]);
        expect(added(before, await photo())).toHaveLength(1);

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('a row without an address, or with the one it has, adds nothing and leaves it as it is', async () => {
        const [silent, same] = [await supplier({ address: {} }), await supplier({ address: {} })];
        const before = await photo();
        const job = await update('suppliers', 'upsert', [supplierRow(silent), supplierRow(same, sameSupplierCells)]);
        const loaded = await photo();
        expect(loaded.addresses).toEqual(before.addresses);
        expect(loaded.suppliers.map(({ phone }) => phone)).toEqual(['3001112233', '3001112233']);
        expect(await db().import_run_effects.count({ where: { run_id: job.run_id } })).toBe(0);

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('the added address another record already uses stays, and the supplier gets its own back', async () => {
        const record = await supplier({ address: {} });
        const before = await photo();
        const job = await update('suppliers', 'upsert', [supplierRow(record, newSupplierCells)]);
        const [mine] = added(before, await photo());
        await db().inventory_locations.create({
          data: { organization_id: s.organization_id, store_id: s.store_id, name: 'Bodega nueva', code: `B-${uid()}`, address_id: mine.id },
        });

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual({ ...before, addresses: [...before.addresses, mine] });
      });

      it('an address changed by hand afterwards is not lost: the supplier is blocked with its reason', async () => {
        const record = await supplier({ address: {} });
        const job = await update('suppliers', 'upsert', [supplierRow(record, newSupplierCells)]);
        await inStore(s, () =>
          module.get(SuppliersService).update(record.id, { address: { address_line1: 'Carrera 7 # 1-2', city: 'Tunja' } } as any),
        );
        const edited = await photo();
        const { address_id } = await db().suppliers.findUniqueOrThrow({ where: { id: record.id } });

        expect(await previewOf('suppliers', job, record.id)).toEqual([
          expect.objectContaining({ reason: 'changed_after_import', ref: { ref_table: 'addresses', ref_id: address_id } }),
        ]);
        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'changed_after_import' });
        expect(await photo()).toEqual(edited);
      });

      it('a value that does not fit leaves its row as an error and the supplier as it was; the others go in', async () => {
        const [long, good] = [await supplier({ address: {} }), await supplier()];
        const before = await photo();
        const job = await update('suppliers', 'upsert', [
          supplierRow(long, { ...newSupplierCells, city: 'x'.repeat(101) }),
          supplierRow(good, newSupplierCells),
        ]);
        expect(await countersOf(job)).toMatchObject({ updated: 1, errors: 1 });
        expect(JSON.stringify((await rowsOf(job))[0].errors)).toContain('la ciudad admite máximo 100 caracteres');
        const loaded = await photo();
        expect(loaded.suppliers[0]).toEqual(before.suppliers[0]);

        await undo(s, job);
        expect(await photo()).toEqual(before);
      });

      it('cut before its items and continued: the previous address comes back', async () => {
        const [moved, bare] = [await supplier({ address: {} }), await supplier()];
        const before = await photo();
        const job = await cut('suppliers', 'upsert', [supplierRow(moved, newSupplierCells), supplierRow(bare, newSupplierCells)]);
        await goOn(job);
        expect(await countersOf(job)).toMatchObject({ updated: 2, errors: 0 });
        expect(added(before, await photo())).toHaveLength(2);

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('cut and undone without «Continuar»: everything is as before, and the row says its address was not saved', async () => {
        const [moved, bare] = [await supplier({ address: {} }), await supplier()];
        const before = await photo();
        const job = await cut('suppliers', 'upsert', [supplierRow(moved, newSupplierCells), supplierRow(bare, newSupplierCells)]);
        // The page never got to the addresses, and nobody's was changed.
        expect((await photo()).addresses).toEqual(before.addresses);

        expect(await adopt(job)).toEqual({ adopted: 2, unrecognised: 0, gone: 0, notices: [] });
        expect(JSON.stringify((await rowsOf(job))[0].errors)).toContain('interrumpió antes de guardar la dirección');
        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('one shared by the organization: the address of the store that loads goes away, the one of its sister stays', async () => {
        await db().organizations.update({ where: { id: s.organization_id }, data: { operating_scope: 'ORGANIZATION' } });
        const record = await supplier({ address: {}, shared: true });
        await db().addresses.update({ where: { id: record.address_id as number }, data: { store_id: sister.store_id } });
        const before = await photo();
        const job = await update('suppliers', 'upsert', [supplierRow(record, newSupplierCells)]);
        expect(added(before, await photo()).map(({ store_id }) => store_id)).toEqual([s.store_id]);

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it.each([
        ['with «Continuar»', true],
        ['without «Continuar»', false],
      ])('105 suppliers cut in the second page, %s: the whole engine gives every address back', async (_how, continued) => {
        const targets: Target[] = [];
        for (let i = 0; i < 105; i += 1) targets.push(supplierRow(await supplier({ address: {} }), newSupplierCells));
        const before = await photo();
        const job = await cut('suppliers', 'upsert', targets, { page: 2, saved: 100 });
        // The first page is saved whole; of the second, the writer never gets the address.
        expect(added(before, await photo())).toHaveLength(100);
        if (continued) {
          await goOn(job);
          expect(added(before, await photo())).toHaveLength(105);
          expect(await itemsOf(job)).toHaveLength(105);
        }

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await endsOf(job)).toEqual({ 'updated:reverted': 105 });
        expect(await photo()).toEqual(before);
      });

      it.each([
        ['in one go', false],
        ['cut before its items and continued', true],
      ])('another city keeps the phone and the label of the previous address, not its place on the map (%s), and goes back (u5-30)', async (_how, continued) => {
        const record = await supplier({ address: { label: 'Bodega norte', latitude: 6.25, longitude: -75.56 } });
        const before = await photo();
        const targets = [supplierRow(record, newSupplierCells)];
        const job = continued ? await cut('suppliers', 'upsert', targets) : await update('suppliers', 'upsert', targets);
        if (continued) await goOn(job);
        const loaded = added(before, await photo());
        expect(loaded).toHaveLength(1);
        expect(loaded[0]).toMatchObject({ ...newSupplierCells, phone_number: OLD_ADDRESS.phone_number, label: 'Bodega norte', latitude: null, longitude: null });

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it.each([
        ['its phone', { phone_number: '3009998877' }],
        ['its label', { label: 'Oficina' }],
        ['its phone, emptied,', { phone_number: null }],
        ['its label, emptied,', { label: null }],
      ])('%s changed by hand in the new address keeps the supplier blocked (u5-30)', async (_what, data) => {
        const record = await supplier({ address: { label: 'Bodega norte' } });
        const before = await photo();
        const job = await update('suppliers', 'upsert', [supplierRow(record, newSupplierCells)]);
        const [mine] = added(before, await photo());
        await db().addresses.update({ where: { id: mine.id }, data });
        const edited = await photo();

        expect(await undo(s, job)).toEqual({ 'suppliers:updated': 'changed_after_import' });
        expect(await photo()).toEqual(edited);
      });

      it('one supplier in two pages leaves one item, and the undo gives everything back (u5-30)', async () => {
        const twice = await supplier({ address: { label: 'Bodega norte' } });
        const targets = [supplierRow(twice, newSupplierCells)];
        for (let i = 0; i < 99; i += 1) targets.push(supplierRow(await supplier()));
        targets.push(supplierRow(twice, { address_line1: 'Calle 99', city: 'Neiva' }));
        const before = await photo();
        const job = await update('suppliers', 'upsert', targets);
        expect((await itemsOf(job)).filter(({ entity_id }) => entity_id === twice.id)).toHaveLength(1);

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await photo()).toEqual(before);
      });
    });

    describe('customers', () => {
      it('the map puts the coordinates of the added address by itself: the undo goes on; with the street changed too, it stays (u5-30)', async () => {
        const [routed, edited] = [await customer([s]), await customer([s])];
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(routed), customerRow(edited)]);
        const mine = added(before, await photo());
        await db().addresses.updateMany({ where: { id: { in: mine.map(({ id }) => id) } }, data: { latitude: 3.45, longitude: -76.53 } });
        await db().addresses.update({ where: { id: mine[1].id }, data: { address_line1: 'Avenida 30 # 4-5' } });

        await undoAll(job);
        expect(await endsOf(job)).toEqual({ 'updated:reverted': 1, 'updated:blocked:changed_after_import': 1 });
        expect(added(before, await photo()).map(({ user_id }) => user_id)).toEqual([edited.id]);
      });

      it('one of a sister store «Revisar» did not recognise, whose permissions fail: no address is left behind (u5-30)', async () => {
        const away = await customer([sister]);
        const before = await photo();
        const spy = jest.spyOn(CustomersService.prototype, 'recordCustomerConsent').mockRejectedValueOnce(new Error('sin conexión'));
        const { row } = customerRow(away, { ...newCustomerCells, contact_consent: 'No' });
        const job = await update('customers', 'upsert', [{ id: null, row }]);
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
        expect(added(before, await photo())).toHaveLength(1);
        expect(JSON.stringify((await rowsOf(job))[0].errors)).toContain('permisos de contacto de la fila no se pudieron guardar');

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await photo()).toEqual(before);
      });

      it('one of a sister store with two addresses that buys here: the link and both addresses stay (u5-30)', async () => {
        const away = await customer([sister]);
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(away), customerRow(away, { address_line_1: 'Calle 99', city: 'Neiva' })]);
        await db().orders.create({
          data: { store_id: s.store_id, customer_id: away.id, order_number: `O-${uid()}`, subtotal_amount: 0, grand_total: 0, currency: 'COP' } as any,
        });
        const bought = await photo();
        expect(added(before, bought)).toHaveLength(2);

        const { shown } = await undoAll(job);
        expect(await photo()).toEqual(bought);
        const ends = Object.keys(await endsOf(job));
        expect(ends.every((end) => end.includes(':blocked:'))).toBe(true);
        expect(JSON.stringify(shown)).not.toContain('"revertible":2');
      });

      it('the main address was of the import and a person added others: the newest is the main one, as when it is deleted by hand (u5-30)', async () => {
        const record = await customer([s], null);
        const job = await update('customers', 'upsert', [customerRow(record)]);
        const byHand: { id: number }[] = [];
        for (const address_line1 of ['Calle 1', 'Calle 2']) {
          byHand.push(await db().addresses.create({
            data: { ...OLD_ADDRESS, address_line1, store_id: s.store_id, user_id: record.id, type: 'shipping', is_primary: false },
          }));
        }

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        const left = await db().addresses.findMany({ where: { user_id: record.id }, orderBy: { id: 'asc' } });
        expect(left.map(({ id, is_primary }) => [id, is_primary])).toEqual([[byHand[0].id, false], [byHand[1].id, true]]);
      });

      it('an address added by hand between the cut and «Continuar» blocks the customer, and none is lost (u5-30)', async () => {
        const record = await customer([s]);
        const before = await photo();
        const job = await cut('customers', 'upsert', [customerRow(record)]);
        await db().addresses.create({
          data: { ...OLD_ADDRESS, address_line1: 'Calle 1', store_id: s.store_id, user_id: record.id, type: 'shipping', is_primary: false },
        });
        await goOn(job);
        const now = await photo();
        expect(added(before, now)).toHaveLength(2);

        await undoAll(job);
        expect(await endsOf(job)).toEqual({ 'updated:blocked:changed_after_import': 1 });
        expect(await photo()).toEqual(now);
      });

      it('one customer in two pages leaves one item, and the undo gives everything back (u5-30)', async () => {
        const twice = await customer([s]);
        const targets = [customerRow(twice)];
        for (let i = 0; i < 10; i += 1) targets.push(customerRow(await customer([s])));
        targets.push(customerRow(twice, { address_line_1: 'Calle 99', city: 'Neiva' }));
        const before = await photo();
        const job = await update('customers', 'upsert', targets);
        expect((await itemsOf(job)).filter(({ entity_id }) => entity_id === twice.id)).toHaveLength(1);

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await photo()).toEqual(before);
      });

      it('another address and other permissions of an existing customer go back; the ones the customer had stay', async () => {
        const [withOne, withNone] = [await customer([s]), await customer([s], null)];
        const before = await photo();
        const job = await update('customers', 'upsert', [
          customerRow(withOne, { ...newCustomerCells, contact_consent: 'No' }),
          customerRow(withNone),
        ]);
        const loaded = await photo();
        expect(added(before, loaded).map(({ user_id, city, label, is_primary }) => ({ user_id, city, label, is_primary }))).toEqual([
          { user_id: withOne.id, city: 'Cali', label: 'Sede Sur', is_primary: false },
          { user_id: withNone.id, city: 'Cali', label: 'Sede Sur', is_primary: true },
        ]);
        expect(loaded.links).not.toEqual(before.links);

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('two addresses of one customer in one file are both withdrawn', async () => {
        const record = await customer([s]);
        const before = await photo();
        const job = await update('customers', 'upsert', [
          customerRow(record),
          customerRow(record, { address_line_1: 'Calle 99', city: 'Neiva' }),
        ]);
        expect(added(before, await photo()).map(({ city }) => city)).toEqual(['Cali', 'Neiva']);

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('the address the customer already had adds nothing to withdraw', async () => {
        const [same, asked] = [await customer([s]), await customer([s])];
        const before = await photo();
        const cells = { address_line_1: 'calle 10 # 20-30', city: 'medellín' };
        const job = await update('customers', 'upsert', [customerRow(same, cells), customerRow(asked, { ...cells, contact_consent: 'No' })]);
        const loaded = await photo();
        expect(loaded.addresses).toEqual(before.addresses);
        // Only the one whose permissions changed has something to undo.
        expect((await itemsOf(job)).map(({ entity_id }) => entity_id)).toEqual([asked.id]);
        expect(await db().import_run_effects.count({ where: { run_id: job.run_id, ref_table: 'addresses' } })).toBe(0);

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('the added address another record already uses stays', async () => {
        const record = await customer([s]);
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(record)]);
        const [mine] = added(before, await photo());
        await db().orders.create({
          data: {
            store_id: s.store_id, customer_id: record.id, order_number: `O-${uid()}`, shipping_address_id: mine.id,
            subtotal_amount: 0, grand_total: 0, currency: 'COP',
          } as any,
        });

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual({ ...before, addresses: [...before.addresses, mine] });
      });

      it.each([
        ['its city', { city: 'Palmira' }],
        ['only a capital letter', { address_line1: 'AVENIDA 3 # 4-5' }],
        ['which one is the main one', { is_primary: true }],
      ])('an address somebody changed afterwards (%s) stays, and the customer is blocked with its reason', async (_what, data) => {
        const record = await customer([s]);
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(record)]);
        const [mine] = added(before, await photo());
        await db().addresses.update({ where: { id: mine.id }, data });
        const edited = await photo();

        expect(await previewOf('customers', job, record.id)).toEqual([
          expect.objectContaining({ reason: 'changed_after_import', ref: { ref_table: 'addresses', ref_id: mine.id } }),
        ]);
        expect(await undo(s, job)).toEqual({ 'customers:updated': 'changed_after_import' });
        expect(await photo()).toEqual(edited);
      });

      it.each([
        ['with «Continuar»', true],
        ['without «Continuar»', false],
      ])('cut before its items, %s: the address and the permissions are withdrawn, the ones the customer had stay', async (_how, continued) => {
        const [moved, same] = [await customer([s]), await customer([s])];
        const before = await photo();
        const job = await cut('customers', 'upsert', [
          customerRow(moved, { ...newCustomerCells, contact_consent: 'No' }),
          customerRow(same, { address_line_1: OLD_ADDRESS.address_line1, city: OLD_ADDRESS.city }),
        ]);
        expect(added(before, await photo())).toHaveLength(1);
        if (continued) await goOn(job);
        else expect(await adopt(job)).toEqual({ adopted: 1, unrecognised: 0, gone: 0, notices: [] });
        expect(added(before, await photo())).toHaveLength(1);
        expect((await itemsOf(job)).map(({ entity_id, action }) => [entity_id, action])).toEqual([[moved.id, 'updated']]);

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      it('cut, and somebody changed the address before the undo: it is not adopted nor touched', async () => {
        const [touched, other] = [await customer([s]), await customer([s])];
        const before = await photo();
        const job = await cut('customers', 'upsert', [customerRow(touched), customerRow(other)]);
        const [mine] = added(before, await photo());
        await db().addresses.update({ where: { id: mine.id }, data: { address_line2: 'Piso 9' } });
        const edited = await photo();

        // The other customer of the page is undone as always.
        expect(await adopt(job)).toEqual({ adopted: 1, unrecognised: 1, gone: 0, notices: [] });
        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual({ ...edited, addresses: edited.addresses.filter(({ user_id, id }) => user_id !== other.id || before.addresses.some((a) => a.id === id)) });
      });

      it.each([
        ['in one go', null],
        ['cut, with «Continuar»', true],
        ['cut, without «Continuar»', false],
      ])('one of a sister store (%s): its link and its address go, and what the sister store has stays', async (_how, continued) => {
        const away = await customer([sister]);
        // In both stores: only the addresses of this one are of the import.
        const both = await customer([s, sister]);
        const before = await photo();
        const targets = [customerRow(away), customerRow(both)];
        const job = continued === null ? await update('customers', 'upsert', targets) : await cut('customers', 'upsert', targets);
        if (continued) await goOn(job);
        if (continued === false) expect(await adopt(job)).toEqual({ adopted: 2, unrecognised: 0, gone: 0, notices: [] });
        const loaded = await photo();
        expect(added(before, loaded).map(({ user_id, store_id }) => [user_id, store_id])).toEqual([
          [away.id, s.store_id],
          [both.id, s.store_id],
        ]);
        expect(loaded.links).toHaveLength(before.links.length + 1);

        expect(await undo(s, job)).toMatchObject({ 'customers:linked': 'reverted', 'customers:updated': expect.any(String) });
        expect(await photo()).toEqual(before);
      });

      it('the address of a customer added from a sister store changed by hand: neither the link nor the address go', async () => {
        const away = await customer([sister]);
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(away)]);
        const [mine] = added(before, await photo());
        await db().addresses.update({ where: { id: mine.id }, data: { city: 'Palmira' } });
        const edited = await photo();

        expect(await undo(s, job)).toMatchObject({ 'customers:linked': 'changed_after_import' });
        expect(await photo()).toEqual(edited);
      });

      it('somebody already took a sister store customer out of this one: its address goes too', async () => {
        const away = await customer([sister]);
        const before = await photo();
        const job = await update('customers', 'upsert', [customerRow(away)]);
        await db().store_users.deleteMany({ where: { store_id: s.store_id, user_id: away.id } });

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await photo()).toEqual(before);
      });

      it('the permissions fail after the address: the row says so, and the address is withdrawn', async () => {
        const record = await customer([s]);
        const before = await photo();
        const spy = jest.spyOn(CustomersService.prototype, 'recordCustomerConsent').mockRejectedValueOnce(new Error('sin conexión'));
        const job = await update('customers', 'upsert', [customerRow(record, { ...newCustomerCells, contact_consent: 'No' })]);
        spy.mockRestore();
        expect(added(before, await photo())).toHaveLength(1);
        expect(await countersOf(job)).toMatchObject({ updated: 1, errors: 0 });
        expect(JSON.stringify((await rowsOf(job))[0].errors)).toContain('permisos de contacto de la fila no se pudieron guardar');

        expect(await undo(s, job)).toEqual({ 'customers:updated': 'reverted' });
        expect(await photo()).toEqual(before);
      });

      describe.each([
        ['its detail', { address_line2: 'Piso 9' }, 1],
        ['its city, so «Continuar» adds the one of the file again', { city: 'Palmira' }, 2],
      ])('cut, somebody changes %s and pulses «Continuar»', (_what, data, addresses) => {
        it.each([
          ['of the store', () => [s, sister], 'updated'],
          ['of a sister store', () => [sister], 'linked'],
        ] as const)('a customer %s is blocked with its reason, and nothing is lost', async (_whose, stores, action) => {
          const [touched, other] = [await customer([...stores()]), await customer([s])];
          const before = await photo();
          const job = await cut('customers', 'upsert', [customerRow(touched), customerRow(other)]);
          const mine = added(before, await photo()).find(({ user_id }) => user_id === touched.id);
          await db().addresses.update({ where: { id: mine?.id }, data });
          await goOn(job);
          const edited = await photo();
          expect(added(before, edited).filter(({ user_id }) => user_id === touched.id)).toHaveLength(addresses);

          const { shown, outcome } = await undoAll(job);
          expect(JSON.stringify(shown)).toContain('changed_after_import');
          expect(outcome).toBe('partially_reverted');
          // The address added again is one more item of the customer that joined the store: both stay.
          expect(await endsOf(job)).toEqual({
            ...(action === 'linked' ? { 'linked:blocked:changed_after_import': 1 } : {}),
            ...(action === 'updated' || addresses === 2 ? { 'updated:blocked:changed_after_import': 1 } : {}),
            'updated:reverted': 1,
          });
          // Only the address of the other customer goes.
          expect(await photo()).toEqual({ ...edited, addresses: edited.addresses.filter(({ user_id, id }) => user_id !== other.id || before.addresses.some((a) => a.id === id)) });
        });
      });

      it('cut, and somebody moved the address to another city: without «Continuar» the undo asks for it first', async () => {
        const record = await customer([s]);
        const before = await photo();
        const job = await cut('customers', 'upsert', [customerRow(record)]);
        const [mine] = added(before, await photo());
        await db().addresses.update({ where: { id: mine.id }, data: { city: 'Palmira' } });

        expect(await adopt(job)).toEqual({ adopted: 0, unrecognised: 1, gone: 0, notices: [] });
      });

      it.each(['create', 'upsert'] as const)('%s: a new customer in two rows, cut after the first one and continued, is archived by the undo', async (movement) => {
        const [fresh] = customers(1);
        const target = (cells: Record<string, unknown>): Target => ({ id: null, row: { ...fresh, ...cells } });
        const before = await photo();
        // The worker is gone when the writer gets the second address.
        const real = CustomersBulkService.prototype.uploadCustomers;
        let calls = 0;
        const spy = jest.spyOn(CustomersBulkService.prototype, 'uploadCustomers').mockImplementation(async function (this: CustomersBulkService, dto) {
          if (++calls > 1) throw new Error('worker killed');
          return real.call(this, dto);
        });
        const job = await cut('customers', movement, [target(newCustomerCells), target({ address_line_1: 'Calle 99', city: 'Neiva' })]);
        spy.mockRestore();
        expect(calls).toBe(2);
        expect(added(before, await photo())).toHaveLength(1);
        await goOn(job);
        expect(await countersOf(job)).toMatchObject({ created: 1, updated: 1, errors: 0 });
        expect(added(before, await photo())).toHaveLength(2);
        const [item, ...more] = await itemsOf(job);
        expect(more).toEqual([]);
        expect(item).toMatchObject({ action: 'created', before: null });

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await endsOf(job)).toEqual({ 'created:reverted': 1 });
        expect((await db().users.findUniqueOrThrow({ where: { id: item.entity_id as number } })).state).toBe('archived');
      });

      it.each([
        ['with «Continuar»', true],
        ['without «Continuar»', false],
      ])('30 customers cut in the second page of 10, %s: the whole engine leaves all as before', async (_how, continued) => {
        const targets: Target[] = [];
        for (let i = 0; i < 30; i += 1) targets.push(customerRow(await customer([s])));
        const before = await photo();
        const job = await cut('customers', 'upsert', targets, { page: 2, saved: 10 });
        // The ten of the cut page have their address and no item.
        expect(added(before, await photo())).toHaveLength(20);
        if (continued) {
          await goOn(job);
          expect(await countersOf(job)).toMatchObject({ updated: 30, errors: 0 });
          expect(added(before, await photo())).toHaveLength(30);
          expect(await endsOf(job)).toEqual({ 'updated:pending': 30 });
        }

        expect((await undoAll(job)).outcome).toBe('reverted');
        expect(await endsOf(job)).toEqual({ 'updated:reverted': continued ? 30 : 20 });
        expect(await photo()).toEqual(before);
      });
    });
  });
});
