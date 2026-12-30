/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('./import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import { ModuleRef } from '@nestjs/core';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { WorkflowEngineService } from '../../workflows/engine/workflow-engine.service';
import { ApprovalGateProcessor } from '../../workflows/gates/approval-gate.processor';
import { withdrawGate } from '../../workflows/gates/gate-resolution';
import { WorkflowsModule } from '../../workflows/workflows.module';
import { ImportStockEntryCheck } from '../accounting/import-stock-entry.check';
import { IMPORT_WITHDRAW_RETRIES, takeRequestToWithdraw } from '../adapters/import-approval-marks';
import { OrgAdjustmentsImportTargetsRegistrar } from '../adapters/org-adjustments/org-adjustments-import-targets.registrar';
import type { ImportTargetKey } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportsController } from '../imports.controller';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportApplyLauncher } from '../staging/import-apply-launcher';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { FakeRedis, FixedPermissions, ManualSignals } from './import-apply.fakes-spec';
import { ImportApplyLockService } from './import-apply-lock.service';
import { bulkImportApp } from './import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from './import-apply.providers';
import { IMPORT_APPROVAL_IDLE_MS, ImportApplyJobProbe, ImportApplyReconciler } from './import-apply.reconciler';
import { ImportApplyRepository } from './import-apply.repository';
import { ImportApplyRunner } from './import-apply.runner';

/**
 * u5-36 · «Excluir ajustes y seguir» y «Revisar aprobaciones» (§14.4, D21).
 *
 * Como dueño de una tienda que exige aprobar los ajustes, cuando el jefe no
 * está quiero seguir la carga sin ellos, para que mis productos nuevos queden
 * cargados hoy; y cuando ya los aprobó, quiero que siga en cuanto pregunto.
 *
 * Pasos en pantalla: Importar una lista con productos nuevos y cantidades de
 * otros que ya existen → «Esperando aprobación» → «Excluir ajustes y seguir» →
 * confirmar → los productos terminan de cargar, los ajustes salen como
 * excluidos y el inventario no cambia.
 *
 * The REAL graph of the importer and of the approvals engine over a disposable
 * Postgres; doubles only for Redis, queues and permissions.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/apply/import-apply.exclude-adjustments.postgres.spec.ts
 */

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}
interface Sheet {
  target: ImportTargetKey;
  movement: string;
  fields: string[];
  rows: (string | number)[][];
}

const JOB = 'import-apply-u536';
const PERMISSIONS = [
  'store:imports:use',
  ...['products', 'inventory:adjustments'].flatMap((m) => [`store:${m}:create`, `store:${m}:update`]),
];
const INDEXES = (
  fs
    .readFileSync(path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []
) as string[];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;

describeDestructiveE2E('u5-36 · la carga espera aprobación: excluir los ajustes o volver a preguntar (Postgres)', () => {
  jest.setTimeout(120_000);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let engine: WorkflowEngineService;
  let controller: ImportsController;
  let reconciler: ImportApplyReconciler;
  let runner: ImportApplyRunner;
  let staging: ImportStagingService;
  let validation: ImportStagingValidationService;
  let registry: ImportTargetRegistry;
  let launched: jest.SpyInstance;
  const signals = new ManualSignals();

  const db = () => prisma.withoutScope() as any;
  const as = <T>(who: SpecStore, fn: () => Promise<T>, permissions = PERMISSIONS): Promise<T> =>
    RequestContextService.runIsolated({ ...who, is_super_admin: false, is_owner: true, roles: ['owner'], permissions } as any, fn);
  const failure = (promise: Promise<unknown>): Promise<any> =>
    promise.then(
      () => {
        throw new Error('expected a failure');
      },
      (error) => error,
    );

  /** A store whose flow asks its boss to approve every adjustment. */
  async function createStore(): Promise<{ owner: SpecStore; boss: SpecStore }> {
    const tag = `s-${uid()}`;
    const org = await db().organizations.create({ data: { name: tag, slug: tag, email: `${tag}@harness.test` } });
    const store = await db().stores.create({
      data: { organization_id: org.id, name: tag, slug: tag, tax_id: String(900_000_000 + sequence), industries: ['administration'] },
    });
    const person = async (name: string) => {
      const user = await db().users.create({
        data: { organization_id: org.id, username: `${name}-${tag}`, email: `${name}-${tag}@harness.test`, first_name: name, last_name: tag, password: 'not-a-real-hash' },
      });
      await db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
      return { organization_id: org.id, store_id: store.id, user_id: user.id } as SpecStore;
    };
    const [owner, boss] = [await person('owner'), await person('boss')];
    await db().inventory_locations.create({
      data: { organization_id: org.id, store_id: store.id, name: `Bodega ${tag}`, code: `B-${tag}`, type: 'store', is_active: true, is_default: true },
    });
    await as(owner, () =>
      new DefaultChartOfAccountsSeederService(app.get(GlobalPrismaService, { strict: false }), app.get(FiscalScopeService, { strict: false })).seed({
        organization_id: org.id,
        store_id: store.id,
      }),
    );
    const definition = await db().workflow_definitions.create({
      data: { organization_id: org.id, store_id: store.id, key: `ajustes-${tag}`, created_by_user_id: owner.user_id, name: 'Aprobar ajustes', status: 'active' },
    });
    const version = await db().workflow_versions.create({
      data: {
        store_id: store.id,
        definition_id: definition.id,
        version: 1,
        published_by_user_id: owner.user_id,
        schema_version: 'vendix.workflow/v1',
        definition_hash: 'b'.repeat(64),
        definition: {
          schema: 'vendix.workflow/v1',
          key: `ajustes-${tag}`,
          name: 'Aprobar ajustes',
          governs: { operation: 'inventory_adjustment.create', min_amount: 0 },
          fields: [],
          stages: [
            {
              key: 'jefe',
              name: 'Jefe',
              type: 'approval',
              start: true,
              assignee: { kind: 'user', user_id: boss.user_id },
              transitions: [
                { on: 'approve', to: 'ok' },
                { on: 'reject', to: 'no' },
              ],
            },
            { key: 'ok', name: 'Aprobada', type: 'end', outcome: 'completed' },
            { key: 'no', name: 'Rechazada', type: 'end', outcome: 'rejected' },
          ],
        },
      },
    });
    await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
    return { owner, boss };
  }

  async function product(store: SpecStore, stock = 7): Promise<any> {
    const tag = uid();
    const found = await db().products.create({
      data: { store_id: store.store_id, name: `Existente ${tag}`, slug: `p-${tag}`, sku: `OLD-${tag}`, base_price: 1_000, cost_price: 400, stock_quantity: stock, state: 'active' },
    });
    const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await db().stock_levels.create({
      data: { product_id: found.id, location_id: location.id, quantity_on_hand: stock, quantity_available: stock, quantity_reserved: 0 },
    });
    return found;
  }
  const stockOf = async (product_id: number): Promise<number> =>
    (await db().stock_levels.findMany({ where: { product_id } })).reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);
  const written = (store: SpecStore, types = ['count_variance', 'manual_correction']) =>
    db().inventory_adjustments.count({ where: { products: { store_id: store.store_id }, adjustment_type: { in: types } } });

  /** One file read and validated, with «Actualizar» for what exists and «Solicitar aprobación». */
  async function preview(store: SpecStore, sheets: Sheet[], context?: object): Promise<any> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready', ...(context ? { context } : {}) },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [index, { target, movement, fields, rows }] of sheets.entries()) {
      const key = `s${index + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, locator: `Hoja ${index + 1}`, target_key: target, movement, status: 'ready', layout: 'grid',
          apply_order: index + 1,
          row_ledger: { first_row: 2, last_row: rows.length + 1, discarded: [] },
          column_map: fields.map((field, column_index) => ({ column_index, header: field, field, ...(field === 'stock_quantity' ? { movement: 'initial_stock' } : {}) })),
        },
      });
      await db().import_staging_rows.createMany({
        data: rows.map((cells, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${i + 2}`, row_number: i + 2, group_key: `${source.id}:${key}:${i + 2}`,
          action: 'create', status: 'valid', data: {}, raw: { cells: cells.map(String) },
        })),
      });
      await as(store, () => validation.revalidateTable(run, table.id));
      if (target === 'products' && (await db().import_staging_rows.count({ where: { table_id: table.id, action: 'skip' } })) > 0) {
        const { revision } = await reload(run);
        await as(store, () => staging.setExistingChoices(run.public_id, table.id, { revision, choice: 'update' }));
      }
    }
    await db().import_decisions.updateMany({ where: { run_id: run.id, kind: 'approval' }, data: { status: 'resolved', chosen: { value: 'request' } } });
    return run;
  }
  const reload = (run: { id: number }): Promise<any> => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });

  /** The load job, as the queue delivers it. */
  async function work(store: SpecStore, run: any, kind: 'confirm' | 'continue' = 'continue'): Promise<any> {
    const { revision, status } = await reload(run);
    if (kind === 'continue') expect(status).toBe('queued');
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: revision } });
    const job: any = {
      run_id: run.id, public_id: run.public_id, ...store, roles: ['owner'], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind, queued_attempts: 0, enqueued_at: new Date().toISOString(),
    };
    await as(store, () => runner.execute(job, JOB));
    return reload(run);
  }
  const outcomesOf = async (run: any): Promise<[string, number, string, string | null][]> =>
    (await db().import_row_outcomes.findMany({ where: { run_id: run.id }, orderBy: [{ table_key: 'asc' }, { row_number: 'asc' }] })).map((r: any) => [
      r.table_key, r.row_number, r.outcome, r.failure_code,
    ]);
  /** Entries of the inventory of a store, once the listeners of its events are done; one beat more shows a repeated one. */
  async function stockEntriesOf(store: SpecStore, expected: number): Promise<any[]> {
    const read = () => db().accounting_entries.findMany({ where: { organization_id: store.organization_id, source_type: 'inventory.adjusted' }, orderBy: { id: 'asc' } });
    for (let i = 0; i < 100 && (await read()).length < expected; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => setTimeout(resolve, 300));
    return read();
  }
  const gatesOf = (store: SpecStore): Promise<any[]> => db().workflow_approval_gates.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } });
  /** The worker opens the request of every gate. */
  const start = async (store: SpecStore, gates: any[]) => {
    for (const gate of gates) expect(await as(store, () => engine.startGate(gate.id))).toBeTruthy();
  };
  const taskOf = async (gate: any) => {
    const { instance_id } = await db().workflow_approval_gates.findUniqueOrThrow({ where: { id: gate.id } });
    const task = await db().workflow_tasks.findFirstOrThrow({ where: { instance_id } });
    const { row_version } = await db().workflow_instances.findUniqueOrThrow({ where: { id: instance_id } });
    return { taskId: task.id, expectedRowVersion: row_version };
  };
  const answer = async (boss: SpecStore, gate: any, outcome: 'approve' | 'reject' = 'approve') => {
    const task = await taskOf(gate);
    return as(boss, () => engine.completeTask({ ...task, outcome, comment: 'Revisado' }));
  };
  const exclude = async (store: SpecStore, run: any, permissions = PERMISSIONS, revision?: number) => {
    const current = revision ?? (await reload(run)).revision;
    return as(store, () => controller.excludeAdjustments(run.public_id, { revision: current } as any), permissions);
  };
  const check = async (store: SpecStore, run: any): Promise<string> =>
    ((await as(store, () => controller.checkApprovals(run.public_id))) as any).data.outcome;
  const viewOf = async (store: SpecStore, run: any): Promise<any> => ((await as(store, () => controller.get(run.public_id))) as any).data;
  const pass = () => reconciler.reconcile(new Date(Date.now() + IMPORT_APPROVAL_IDLE_MS));
  const launchesOf = (run: any): number => launched.mock.calls.filter(([r]) => r.id === run.id).length;
  const newRow = () => [`NEW-${uid()}`, `Nuevo ${uid()}`, 2_000, 5];

  const PRODUCTS: Omit<Sheet, 'rows'> = { target: 'products', movement: 'create', fields: ['sku', 'name', 'base_price', 'stock_quantity'] };
  const ADJUSTMENTS: Omit<Sheet, 'rows'> = { target: 'inventory_adjustments', movement: 'stock_adjustment', fields: ['sku', 'quantity'] };
  const COUNTS: Omit<Sheet, 'rows'> = { target: 'inventory_adjustments', movement: 'stock_count', fields: ['sku', 'quantity'] };

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp([WorkflowsModule]));
    const get = <T>(token: any): T => app.get(token, { strict: false });
    prisma = get(StorePrismaService);
    engine = get(WorkflowEngineService);
    controller = get(ImportsController);
    reconciler = get(ImportApplyReconciler);
    staging = get(ImportStagingService);
    validation = get(ImportStagingValidationService);
    registry = get(ImportTargetRegistry);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      registry,
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      signals,
      new SystemImportApplyClock(),
    );
  });
  beforeEach(() => {
    launched = jest.spyOn(app.get(ImportApplyLauncher, { strict: false }), 'launch').mockResolvedValue(undefined);
    // A launched job is in the queue: the pass must not take it for lost.
    jest.spyOn(app.get(ImportApplyJobProbe, { strict: false }), 'state').mockResolvedValue('waiting');
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
  });

  // ─── Aceptación ─────────────────────────────────────────────────────────

  it('los productos nuevos terminan de cargar con su stock; los conteos salen excluidos, el inventario no cambia y la solicitud queda cancelada', async () => {
    const { owner } = await createStore();
    const [priced, counted] = [await product(owner), await product(owner)];
    const fresh = [newRow(), newRow()];
    const run = await preview(owner, [
      {
        ...PRODUCTS, fields: [...PRODUCTS.fields, 'cost_price'],
        rows: [...fresh.map((row) => [...row, 400]), [priced.sku, priced.name, 1_500, 12, 400], [counted.sku, counted.name, 1_000, 3, 400]],
      },
    ]);
    expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
    expect(await db().products.count({ where: { store_id: owner.store_id } })).toBe(2);
    const gates = await gatesOf(owner);
    expect(gates).toHaveLength(2);
    // One already with the boss, one not even opened: both are closed.
    await start(owner, gates.slice(0, 1));
    expect((await viewOf(owner, run)).approval).toEqual({ required: 2, approved: 0, adjustments: 2 });

    expect(await exclude(owner, run)).toMatchObject({ data: { excluded: 2 } });
    expect(await db().import_decisions.findFirst({ where: { run_id: run.id, kind: 'approval' } })).toMatchObject({
      status: 'resolved', chosen: { value: 'exclude' }, chosen_by: 'user', chosen_at: expect.any(Date),
    });
    expect(launchesOf(run)).toBe(1);

    expect((await work(owner, run)).status).toBe('completed');
    expect(await outcomesOf(run)).toEqual([
      ['s1', 2, 'created', null],
      ['s1', 3, 'created', null],
      ['s1', 4, 'updated', 'stock_not_loaded'],
      ['s1', 5, 'excluded', 'excluded_by_decision'],
    ]);
    for (const [sku] of fresh) {
      const created = await db().products.findFirstOrThrow({ where: { store_id: owner.store_id, sku } });
      expect(await stockOf(created.id)).toBe(5);
    }
    // PERLA-U540: the books have one initial load per new product with stock, and nothing for the counts left out.
    const booked = await stockEntriesOf(owner, 2);
    expect(booked.map((e) => [e.status, Number(e.total_debit)])).toEqual([['posted', 2_000], ['posted', 2_000]]);
    const sources = await db().inventory_adjustments.findMany({ where: { id: { in: booked.map((e) => e.source_id) } }, include: { products: true } });
    expect(sources.map((a: any) => [a.adjustment_type, a.products.sku]).sort()).toEqual(fresh.map(([sku]) => ['initial_load', sku]).sort());
    expect(Number((await db().products.findUnique({ where: { id: priced.id } })).base_price)).toBe(1_500);
    expect([await stockOf(priced.id), await stockOf(counted.id), await written(owner)]).toEqual([7, 7, 0]);
    expect((await gatesOf(owner)).map((g) => [g.status, g.consumed_at])).toEqual([['cancelled', null], ['cancelled', null]]);
    // Closed as «Cancelar solicitud» does: the request and its history stay.
    const [instance] = await db().workflow_instances.findMany({ where: { store_id: owner.store_id } });
    expect(instance).toMatchObject({ status: 'cancelled', cancel_reason: expect.stringContaining('siguió sin estos ajustes') });
    expect(await db().workflow_instance_events.count({ where: { instance_id: instance.id, type: 'cancelled' } })).toBe(1);
  });

  it('aprobadas en parte y con una hoja ya cargada: no se escribe ningún ajuste, lo ya cargado sigue igual y no se repite', async () => {
    const { owner, boss } = await createStore();
    const old = [await product(owner), await product(owner), await product(owner)];
    const fresh = [newRow(), newRow()];
    const run = await preview(owner, [
      { ...PRODUCTS, rows: fresh },
      { ...COUNTS, rows: old.map((p, i) => [p.sku, 20 + i]) },
    ]);
    expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
    const items = () => db().import_run_items.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    const before = await items();
    expect(before.filter((i: any) => i.entity === 'products')).toHaveLength(2);
    const loaded = await db().products.findMany({ where: { sku: { in: fresh.map(([sku]) => sku) } }, orderBy: { id: 'asc' } });
    const gates = await gatesOf(owner);
    expect(gates).toHaveLength(3);
    await start(owner, gates);
    await answer(boss, gates[0]);
    expect(await check(owner, run)).toBe('waiting');
    expect((await viewOf(owner, run)).approval).toEqual({ required: 3, approved: 1, applied: true, adjustments: 3 });

    expect(await exclude(owner, run)).toMatchObject({ data: { excluded: 3 } });
    expect((await work(owner, run)).status).toBe('completed');
    expect((await outcomesOf(run)).filter(([table]) => table === 's2')).toEqual([2, 3, 4].map((row) => ['s2', row, 'excluded', 'excluded_by_decision']));
    expect([await written(owner), ...(await Promise.all(old.map((p) => stockOf(p.id))))]).toEqual([0, 7, 7, 7]);
    expect(await items()).toEqual(before);
    expect(await db().products.findMany({ where: { sku: { in: fresh.map(([sku]) => sku) } }, orderBy: { id: 'asc' } })).toEqual(loaded);
    // The answer the boss gave stays; nobody used it.
    expect((await gatesOf(owner)).map((g) => [g.status, g.consumed_at])).toEqual([['approved', null], ['cancelled', null], ['cancelled', null]]);
  });

  it('aprobar después una solicitud cerrada no escribe inventario', async () => {
    const { owner, boss } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const [gate] = await gatesOf(owner);
    await start(owner, [gate]);
    const task = await taskOf(gate);
    await exclude(owner, run);
    // The job has not run yet: the boss still can answer, and it writes nothing.
    await work(owner, run);
    expect(await failure(as(boss, () => engine.completeTask({ ...task, outcome: 'approve' })))).toMatchObject({ errorCode: expect.stringMatching(/^WORKFLOW_/) });
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['cancelled']);
    expect([await stockOf(old.id), await written(owner)]).toEqual([7, 0]);
  });

  it('la aprobación llega entre excluir y cargar: la exclusión manda y no queda ajuste a medias', async () => {
    const { owner, boss } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const [gate] = await gatesOf(owner);
    await start(owner, [gate]);
    await exclude(owner, run);
    await answer(boss, gate);
    await pass();
    expect((await work(owner, run)).status).toBe('completed');
    expect(launchesOf(run)).toBe(1);
    expect([await stockOf(old.id), await written(owner), (await outcomesOf(run))[0][2]]).toEqual([7, 0, 'excluded']);
  });

  it('páginas ya aplicadas de la misma hoja: siguen iguales, no se repiten y no entran en el número', async () => {
    const { owner, boss } = await createStore();
    const old = [await product(owner), await product(owner)];
    const run = await preview(owner, [{ ...COUNTS, rows: old.map((p, i) => [p.sku, 20 + i]) }]);
    const target = registry.get('inventory_adjustments') as any;
    target.maxRowsPerPage = 1;
    try {
      await work(owner, run, 'confirm');
      const gates = await gatesOf(owner);
      await start(owner, gates);
      for (const gate of gates) await answer(boss, gate);
      expect(await check(owner, run)).toBe('resumed');
      // Stopped after its first page, and the other request was taken back meanwhile.
      const real = target.applyPage.bind(target);
      const page = jest.spyOn(target, 'applyPage').mockImplementation(async (...args: unknown[]) => {
        signals.cancelled.add(run.public_id);
        return real(...args);
      });
      expect((await work(owner, run)).status).toBe('partial');
      page.mockRestore();
      signals.cancelled.clear();
      await db().workflow_approval_gates.update({ where: { id: gates[1].id }, data: { status: 'cancelled' } });
      await db().import_runs.update({ where: { id: run.id }, data: { status: 'queued' } });
      expect((await work(owner, run)).status).toBe('needs_input');
      const items = () => db().import_run_items.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
      const before = await items();
      expect(before).toHaveLength(1);
      expect((await viewOf(owner, run)).approval).toMatchObject({ adjustments: 1 });

      expect(await exclude(owner, run)).toMatchObject({ data: { excluded: 1 } });
      expect((await work(owner, run)).status).toBe('completed');
      expect(await items()).toEqual(before);
      expect([await stockOf(old[0].id), await stockOf(old[1].id), await written(owner)]).toEqual([20, 7, 1]);
      expect((await outcomesOf(run)).map((o) => o[2])).toEqual([expect.not.stringMatching('excluded'), 'excluded']);
      expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['approved', 'cancelled', 'cancelled']);
    } finally {
      delete target.maxRowsPerPage;
      signals.cancelled.clear();
    }
  });

  // ─── Solo las solicitudes de esta importación ───────────────────────────

  it('«Ajuste» con el stock movido durante la espera: se cierran la solicitud vigente y la que quedó vieja', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 5]] }]);
    expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
    await db().stock_levels.updateMany({ where: { product_id: old.id }, data: { quantity_on_hand: 6, quantity_available: 6 } });
    expect(await check(owner, run)).toBe('waiting');
    const gates = await gatesOf(owner);
    expect(gates.map((g) => [g.status, g.context.quantity_after])).toEqual([['pending', 12], ['pending', 11]]);
    await start(owner, gates);
    await exclude(owner, run);
    expect((await work(owner, run)).status).toBe('completed');
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['cancelled', 'cancelled']);
    expect(await db().workflow_tasks.count({ where: { store_id: owner.store_id, status: 'open' } })).toBe(0);
    expect([await stockOf(old.id), await written(owner)]).toEqual([6, 0]);
  });

  it('dos importaciones de la misma persona con ajustes del mismo producto: excluir en una no toca la solicitud de la otra', async () => {
    const { owner, boss } = await createStore();
    const old = await product(owner);
    const [a, b] = [
      await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 5]] }]),
      await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 10]] }]),
    ];
    for (const run of [a, b]) expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
    await start(owner, await gatesOf(owner));
    await exclude(owner, b);
    expect((await work(owner, b)).status).toBe('completed');
    const gates = await gatesOf(owner);
    expect(gates.map((g) => [g.status, g.context.quantity_after])).toEqual([['pending', 12], ['cancelled', 17]]);
    // The other one goes on with the answer to its own request.
    await answer(boss, gates[0]);
    expect(await check(owner, a)).toBe('resumed');
    expect((await work(owner, a)).status).toBe('completed');
    expect(await stockOf(old.id)).toBe(12);
    expect(await gatesOf(owner)).toHaveLength(2);
  });

  it('dos importaciones que comparten la misma solicitud: se cierra cuando ya ninguna la espera', async () => {
    const { owner } = await createStore();
    for (const leave of ['exclude', 'cancel'] as const) {
      const old = await product(owner);
      const [a, b] = [
        await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 5]] }]),
        await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 5]] }]),
      ];
      for (const run of [a, b]) expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
      const shared = async () => (await gatesOf(owner)).filter((g) => g.entity_id === old.id).map((g) => g.status);
      expect(await shared()).toEqual(['pending']);
      if (leave === 'exclude') {
        await exclude(owner, a);
        expect((await work(owner, a)).status).toBe('completed');
        expect(await shared()).toEqual(['pending']);
      } else await db().import_runs.update({ where: { id: a.id }, data: { status: 'cancelled', needs_input_reason: null } });
      await exclude(owner, b);
      expect((await work(owner, b)).status).toBe('completed');
      expect(await shared()).toEqual(['cancelled']);
      expect(await stockOf(old.id)).toBe(7);
    }
  });

  it('quien excluye no recibe un aviso por cada solicitud que él mismo retiró; si la cancelan por otra vía, sí', async () => {
    const { owner } = await createStore();
    const old = [await product(owner), await product(owner), await product(owner)];
    const run = await preview(owner, [{ ...COUNTS, rows: old.slice(0, 2).map((p) => [p.sku, 30]) }]);
    const other = await preview(owner, [{ ...COUNTS, rows: [[old[2].sku, 30]] }]);
    for (const each of [run, other]) await work(owner, each, 'confirm');
    const gates = await gatesOf(owner);
    await start(owner, [gates[0], gates[2]]);
    await exclude(owner, run);
    await work(owner, run);
    const { instance_id } = await db().workflow_approval_gates.findUniqueOrThrow({ where: { id: gates[2].id } });
    await as(owner, () => engine.cancel({ instanceId: instance_id, reason: 'Ya no hace falta' }));
    const processor = app.get(ApprovalGateProcessor, { strict: false }) as any;
    const sent = jest.spyOn(processor.notifications, 'sendToUser').mockResolvedValue(undefined);
    const resolved = await db().workflow_outbox.findMany({ where: { store_id: owner.store_id, kind: 'gate_resolved' }, orderBy: { id: 'asc' } });
    expect(resolved).toHaveLength(3);
    for (const row of resolved) await as(owner, () => processor.resolved(row));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][4]).toContain('Ya no hace falta');
  });

  // ─── Una sola vez ───────────────────────────────────────────────────────

  it('doble clic, «Revisar aprobaciones» y el reconciliador a la vez con todo aprobado: un solo lanzamiento, y gana una sola respuesta', async () => {
    const { owner, boss } = await createStore();
    const won = new Set<string>();
    for (let round = 0; round < 4; round += 1) {
      const old = await product(owner);
      const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
      await work(owner, run, 'confirm');
      const gate = (await gatesOf(owner)).at(-1);
      await start(owner, [gate]);
      await answer(boss, gate);
      // The first rounds give the reconciler a head start, the others the click.
      const clicks = async () => Promise.allSettled([exclude(owner, run), exclude(owner, run)]);
      const asks = [pass(), check(owner, run)];
      const settled = round < 2 ? (await Promise.all([clicks(), ...asks]))[0] : (await Promise.all(asks), await clicks());
      const excluded = settled.filter((r) => r.status === 'fulfilled').length;
      expect(excluded).toBeLessThanOrEqual(1);
      for (const r of settled) if (r.status === 'rejected') expect(r.reason).toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
      expect(launchesOf(run)).toBe(1);
      expect((await work(owner, run)).status).toBe('completed');
      expect([await stockOf(old.id), (await outcomesOf(run))[0][2] === 'excluded']).toEqual(excluded ? [7, true] : [30, false]);
      won.add(excluded ? 'exclude' : 'load');
    }
    expect(won).toContain('load');
  });

  it('«Revisar aprobaciones» con todo aprobado: la carga sigue sin esperar al reconciliador y se lanza una sola vez', async () => {
    const { owner, boss } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const gates = await gatesOf(owner);
    await start(owner, gates);
    expect(await check(owner, run)).toBe('waiting');
    expect(launchesOf(run)).toBe(0);
    await answer(boss, gates[0]);
    const answers = await Promise.all([check(owner, run), check(owner, run)]);
    expect(answers).toContain('resumed');
    await pass();
    expect(launchesOf(run)).toBe(1);
    expect((await work(owner, run)).status).toBe('completed');
    expect(await stockOf(old.id)).toBe(30);
    // The same requests, never new ones.
    expect(await gatesOf(owner)).toHaveLength(1);
  });

  it('lo que otro escribe en error_detail mientras se consulta no se pierde', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const target = registry.get('inventory_adjustments') as any;
    const real = target.requestApprovals.bind(target);
    jest.spyOn(target, 'requestApprovals').mockImplementation(async (...args: unknown[]) => {
      await db().$executeRawUnsafe(`UPDATE "import_runs" SET "error_detail" = "error_detail" || '{"note":"otra escritura"}'::jsonb WHERE "id" = ${run.id}`);
      return real(...args);
    });
    expect(await check(owner, run)).toBe('waiting');
    expect((await reload(run)).error_detail).toMatchObject({ note: 'otra escritura', approval: { required: 1, approved: 0, pending: 1 } });
  });

  it('se excluye mientras se está consultando: la solicitud que la consulta alcanza a reabrir también se cierra', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const target = registry.get('inventory_adjustments') as any;
    const real = target.requestApprovals.bind(target);
    jest.spyOn(target, 'requestApprovals').mockImplementationOnce(async (...args: unknown[]) => {
      await exclude(owner, run);
      await work(owner, run);
      return real(...args);
    });
    expect(await check(owner, run)).toBe('resumed');
    expect((await gatesOf(owner)).every((g) => g.status === 'cancelled')).toBe(true);
    expect([(await reload(run)).status, await stockOf(old.id), launchesOf(run)]).toEqual(['completed', 7, 1]);
  });

  it('dos filas del mismo producto y bodega (+5 y +3): dos solicitudes, y al excluir se cierran las dos, también si el stock se movió', async () => {
    const { owner } = await createStore();
    for (const moved of [false, true]) {
      const old = await product(owner);
      const run = await preview(owner, [{ ...ADJUSTMENTS, rows: [[old.sku, 5], [old.sku, 3]] }]);
      expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
      const own = async () => (await gatesOf(owner)).filter((g) => g.entity_id === old.id);
      expect((await own()).map((g) => g.status)).toEqual(['pending', 'pending']);
      if (moved) {
        await db().stock_levels.updateMany({ where: { product_id: old.id }, data: { quantity_on_hand: 6, quantity_available: 6 } });
        expect(await check(owner, run)).toBe('waiting');
      }
      expect(await exclude(owner, run)).toMatchObject({ data: { excluded: 2 } });
      expect((await work(owner, run)).status).toBe('completed');
      expect(new Set((await own()).map((g) => g.status))).toEqual(new Set(['cancelled']));
      expect([await stockOf(old.id), await written(owner)]).toEqual([moved ? 6 : 7, 0]);
    }
  });

  it('dos clics a la vez en «Excluir ajustes y seguir»: uno gana, el otro recibe 409 y la carga se lanza una sola vez', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const { revision } = await reload(run);
    const clicks = await Promise.allSettled([1, 2].map(() => exclude(owner, run, PERMISSIONS, revision)));
    expect(clicks.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = clicks.find((c): c is PromiseRejectedResult => c.status === 'rejected');
    expect(lost?.reason.getStatus()).toBe(409);
    expect(launchesOf(run)).toBe(1);
    expect(await db().import_decisions.count({ where: { run_id: run.id, kind: 'approval' } })).toBe(1);
  });

  describe('ajustes de organización, con su destino encendido', () => {
    useImportScope({}, ['org_inventory_adjustments']);

    const ORG_COUNTS: Omit<Sheet, 'rows'> = { target: 'org_inventory_adjustments', movement: 'stock_count', fields: ['sku', 'location', 'quantity'] };
    beforeEach(() => {
      if (!registry.get('org_inventory_adjustments')) {
        const get = <T>(token: any): T => app.get(token, { strict: false });
        new OrgAdjustmentsImportTargetsRegistrar(
          registry, prisma, get(InventoryAdjustmentsService), get(OperatingScopeService), get(ImportStockEntryCheck), app.get(ModuleRef),
        ).onModuleInit();
      }
    });

    it('la solicitud dice el nombre del producto aunque sea de otra tienda (u5-25)', async () => {
      const { owner } = await createStore();
      const tag = uid();
      const other = await db().stores.create({ data: { organization_id: owner.organization_id, name: `Otra ${tag}`, slug: `o-${tag}`, tax_id: `8${tag}`.slice(0, 15) } });
      // A transfer left it in the warehouse of this store.
      const foreign = await product(owner);
      await db().products.update({ where: { id: foreign.id }, data: { store_id: other.id, name: 'Café de la otra tienda' } });
      const { code } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: owner.store_id } });
      const run = await preview(owner, [{ ...ORG_COUNTS, rows: [[foreign.sku, code, 30]] }], { module: 'org_inventory_adjustments', scope: 'organization' });
      expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
      const gates = await gatesOf(owner);
      expect(gates.map((g) => [g.entity_id, g.context.product_name])).toEqual([[foreign.id, 'Café de la otra tienda']]);
    });

    it('organización: «Excluir» pide el permiso de la organización; con él, la solicitud se cierra y ninguna bodega cambia', async () => {
      const { owner } = await createStore();
      const old = await product(owner);
      const { code } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: owner.store_id } });
      const run = await preview(owner, [{ ...ORG_COUNTS, rows: [[old.sku, code, 30]] }], { module: 'org_inventory_adjustments', scope: 'organization' });
      expect((await work(owner, run, 'confirm')).status).toBe('needs_input');
      // The permission of the store is not the one of the organization.
      const refused = await failure(exclude(owner, run));
      expect(refused.getStatus()).toBe(403);
      expect((await reload(run)).status).toBe('needs_input');
      expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['pending']);

      expect(await exclude(owner, run, [...PERMISSIONS, 'organization:inventory:adjustments:create'])).toMatchObject({ data: { excluded: 1 } });
      expect((await work(owner, run)).status).toBe('completed');
      expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['cancelled']);
      expect([await stockOf(old.id), await written(owner)]).toEqual([7, 0]);
    });
  });

  // ─── Solicitudes que no se pudieron cerrar ──────────────────────────────

  it('si cerrar lo que se reabrió falla, «Revisar aprobaciones» responde lo que pasó y la carga ya siguió (u5-25)', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const target = registry.get('inventory_adjustments') as any;
    const real = target.requestApprovals.bind(target);
    const withdraw = jest.spyOn(target, 'withdrawApprovals');
    jest.spyOn(target, 'requestApprovals').mockImplementationOnce(async (...args: unknown[]) => {
      await exclude(owner, run);
      await work(owner, run);
      withdraw.mockRejectedValueOnce(new Error('a propósito'));
      return real(...args);
    });
    expect(await check(owner, run)).toBe('resumed');
    expect(withdraw).toHaveBeenCalled();
    expect([(await reload(run)).status, await stockOf(old.id), launchesOf(run)]).toEqual(['completed', 7, 1]);
  });

  it('una solicitud sin empezar que no se pudo cerrar no queda como retirada por quien la pidió (u5-25)', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const [gate] = await gatesOf(owner);
    expect(gate.instance_id).toBeNull();
    const client = db();
    const failing = new Proxy(client, {
      get: (of, key) => {
        if (key === '$transaction') return async () => { throw new Error('a propósito'); };
        const value = Reflect.get(of, key);
        return typeof value === 'function' ? value.bind(of) : value;
      },
    });
    await expect(as(owner, () => withdrawGate(failing, engine, gate, 'x'))).rejects.toThrow('a propósito');
    const [left] = await gatesOf(owner);
    expect(left.status).toBe('pending');
    expect(left.request).not.toHaveProperty('withdrawn');
  });

  it('si tampoco se puede quitar la marca, quien llama recibe el error que impidió cerrarla (u5-25)', async () => {
    const { owner } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const [gate] = await gatesOf(owner);
    const client = db();
    let writes = 0;
    const failing = new Proxy(client, {
      get: (of, key) => {
        if (key === '$transaction') return async () => { throw new Error('la causa'); };
        // The first one leaves the mark, the second one takes it away.
        if (key === '$executeRaw') return async (...args: unknown[]) => { if (++writes > 1) throw new Error('la marca'); return of.$executeRaw(...args); };
        const value = Reflect.get(of, key);
        return typeof value === 'function' ? value.bind(of) : value;
      },
    });
    await expect(as(owner, () => withdrawGate(failing, engine, gate, 'x'))).rejects.toThrow('la causa');
    expect(writes).toBe(2);
  });

  /** One started request of a count that the person leaves out while closing it fails. */
  async function leftOpen() {
    const { owner, boss } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    await work(owner, run, 'confirm');
    const [gate] = await gatesOf(owner);
    await start(owner, [gate]);
    await exclude(owner, run);
    const cancel = jest.spyOn(engine, 'cancel').mockRejectedValue(new Error('a propósito'));
    expect((await work(owner, run)).status).toBe('completed');
    expect(cancel).toHaveBeenCalled();
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['pending']);
    return { owner, boss, run, gate, old, cancel };
  }
  /** One pass of the reconciler as if the pause between tries had ended. */
  const nextPass = async (run: any) => {
    await app.get(REDIS_CLIENT, { strict: false }).del(`import:withdraw:${run.public_id}`);
    await pass();
  };

  it('si no se pudo cerrar y después la cancela otra persona, quien la pidió sí recibe el aviso', async () => {
    const { owner, boss, gate, cancel } = await leftOpen();
    cancel.mockRestore();
    const { instance_id } = await db().workflow_approval_gates.findUniqueOrThrow({ where: { id: gate.id } });
    await as(boss, () => engine.cancel({ instanceId: instance_id, reason: 'La cancela el jefe' }));
    const processor = app.get(ApprovalGateProcessor, { strict: false }) as any;
    const sent = jest.spyOn(processor.notifications, 'sendToUser').mockResolvedValue(undefined);
    const [row] = await db().workflow_outbox.findMany({ where: { store_id: owner.store_id, kind: 'gate_resolved' } });
    await as(owner, () => processor.resolved(row));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][4]).toContain('La cancela el jefe');
  });

  it('el reconciliador la cierra después, sin tocar el inventario', async () => {
    const { owner, run, old, cancel } = await leftOpen();
    cancel.mockRestore();
    await nextPass(run);
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['cancelled']);
    expect([await stockOf(old.id), await written(owner)]).toEqual([7, 0]);
  });

  it('una que nunca se deja cerrar se intenta un número limitado de veces', async () => {
    const { owner, run, cancel } = await leftOpen();
    cancel.mockClear();
    for (let i = 0; i < IMPORT_WITHDRAW_RETRIES + 2; i += 1) await nextPass(run);
    expect(cancel).toHaveBeenCalledTimes(IMPORT_WITHDRAW_RETRIES);
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['pending']);
  });

  const requestOf = async (gate: any): Promise<any> => (await db().workflow_approval_gates.findUniqueOrThrow({ where: { id: gate.id } })).request;

  it('un reinicio antes de intentar cerrarla no gasta un intento: aún le quedan los cinco (u5-51)', async () => {
    const { run, gate, cancel } = await leftOpen();
    cancel.mockClear();
    const target = registry.get('inventory_adjustments') as any;
    // The process dies once it knows what is left, before trying.
    const dead = jest.spyOn(target, 'withdrawApprovals').mockRejectedValue(new Error('se reinició'));
    for (let i = 0; i < IMPORT_WITHDRAW_RETRIES + 1; i += 1) await nextPass(run).catch(() => undefined);
    expect(dead).toHaveBeenCalled();
    expect((await requestOf(gate)).withdraw_tries ?? 0).toBe(0);
    dead.mockRestore();
    for (let i = 0; i < IMPORT_WITHDRAW_RETRIES + 2; i += 1) await nextPass(run);
    expect(cancel).toHaveBeenCalledTimes(IMPORT_WITHDRAW_RETRIES);
    expect((await requestOf(gate)).withdraw_tries).toBe(IMPORT_WITHDRAW_RETRIES);
  });

  it('dos procesos a la vez: solo uno intenta cerrarla; la que tomó uno que murió vuelve a estar libre (u5-51)', async () => {
    const { owner, run, gate, cancel } = await leftOpen();
    cancel.mockClear();
    let free: () => void = () => undefined;
    const freed = new Promise<void>((resolve) => (free = resolve));
    cancel.mockImplementationOnce(async () => {
      await freed;
      throw new Error('a propósito');
    });
    const first = nextPass(run);
    for (let i = 0; i < 200 && cancel.mock.calls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(cancel).toHaveBeenCalledTimes(1);
    await nextPass(run);
    expect(cancel).toHaveBeenCalledTimes(1);
    free();
    await first;
    expect((await requestOf(gate)).withdraw_tries).toBe(1);

    // One that took it and died: after a while it is of nobody.
    const { withdraw_taken_at: _none, ...request } = await requestOf(gate);
    const taken = (minutes: number) => ({ ...request, withdraw_taken_at: new Date(Date.now() - minutes * 60_000).toISOString() });
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { request: taken(1) } });
    await nextPass(run);
    expect(cancel).toHaveBeenCalledTimes(1);
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { request: taken(30) } });
    cancel.mockRestore();
    await nextPass(run);
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['cancelled']);
  });

  it('un proceso que muere siempre mientras la cierra: cada toma vencida cuenta, y a la quinta no hay otra (u5-57)', async () => {
    const { owner, run, gate, cancel } = await leftOpen();
    cancel.mockClear();
    const scope = { organization_id: owner.organization_id };
    for (let i = 0; i < IMPORT_WITHDRAW_RETRIES; i += 1) {
      expect(await takeRequestToWithdraw(db(), scope, gate.id)).toBe(true);
      // While it is taken nobody else gets it, and asking does not spend a try.
      expect(await takeRequestToWithdraw(db(), scope, gate.id)).toBe(false);
      const request = await requestOf(gate);
      expect(request.withdraw_tries ?? 0).toBe(i);
      await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { request: { ...request, withdraw_taken_at: new Date(Date.now() - 30 * 60_000).toISOString() } } });
    }
    expect(await takeRequestToWithdraw(db(), scope, gate.id)).toBe(false);
    await nextPass(run);
    expect(cancel).not.toHaveBeenCalled();
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['pending']);
  });

  it('excluye y cancela la importación antes del trabajo: su solicitud se cierra; la que otra importación espera, no', async () => {
    const { owner } = await createStore();
    const [alone, shared] = [await product(owner), await product(owner)];
    const run = await preview(owner, [{ ...COUNTS, rows: [[alone.sku, 30], [shared.sku, 40]] }]);
    const other = await preview(owner, [{ ...COUNTS, rows: [[shared.sku, 40]] }]);
    for (const each of [run, other]) await work(owner, each, 'confirm');
    await exclude(owner, run);
    await db().import_runs.update({ where: { id: run.id }, data: { status: 'cancelled', needs_input_reason: null } });
    await nextPass(run);
    const states = new Map((await gatesOf(owner)).map((g) => [g.entity_id, g.status]));
    expect([states.get(alone.id), states.get(shared.id)]).toEqual(['cancelled', 'pending']);
  });

  // ─── Quién y cuándo ─────────────────────────────────────────────────────

  it('en otro estado, con otra revisión, desde otra tienda o sin permiso no hace nada y lo dice', async () => {
    const { owner } = await createStore();
    const { owner: other } = await createStore();
    const old = await product(owner);
    const run = await preview(owner, [{ ...COUNTS, rows: [[old.sku, 30]] }]);
    const untouched = async () => {
      expect(await db().import_decisions.count({ where: { run_id: run.id, kind: 'approval' } })).toBe(0);
      expect(launchesOf(run)).toBe(0);
    };
    const refusal = async (promise: Promise<unknown>) => {
      const error = await failure(promise);
      return [error.getStatus?.(), error.errorCode];
    };
    expect(await refusal(exclude(owner, run))).toEqual([409, 'IMPORT_RUN_STATE_CONFLICT']);
    await untouched();
    await work(owner, run, 'confirm');
    const { revision } = await reload(run);
    expect(await refusal(exclude(owner, run, PERMISSIONS, revision + 1))).toEqual([409, 'IMPORT_RUN_REVISION_CONFLICT']);
    for (const act of [
      (who: SpecStore, permissions: string[]) => exclude(who, run, permissions),
      (who: SpecStore, permissions: string[]) => as(who, () => controller.checkApprovals(run.public_id), permissions),
    ]) {
      expect((await refusal(act(other, PERMISSIONS)))[0]).toBe(404);
      expect((await refusal(act(owner, ['store:imports:use'])))[0]).toBe(403);
    }
    await untouched();
    expect((await reload(run)).status).toBe('needs_input');
    expect((await gatesOf(owner)).map((g) => g.status)).toEqual(['pending']);
  });
});
