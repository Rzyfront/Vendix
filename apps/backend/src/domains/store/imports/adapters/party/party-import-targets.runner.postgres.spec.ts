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
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import {
  isApplyCapableHandler,
  type ImportApplyJobData,
} from '../../apply/import-apply.types';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import type {
  ImportRunEffect,
  ImportRunItem,
  ImportTargetKey,
} from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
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
const documentNumber = (): string =>
  `${Date.now() % 10_000_000}${String(++sequence).padStart(3, '0')}`;

describeDestructiveE2E('u3-04 · party targets through the real runner (Postgres)', () => {
  jest.setTimeout(180_000);

  let module: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let runner: ImportApplyRunner;
  let permissions: FixedPermissions;
  const signals = new ManualSignals();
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
});
