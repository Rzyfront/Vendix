import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type HarnessValue,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { ResponseService } from '@common/responses/response.service';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { OrgAdjustmentsController } from '../../../../organization/inventory/adjustments/org-adjustments.controller';
import { OrgAdjustmentsService } from '../../../../organization/inventory/adjustments/org-adjustments.service';
import { BulkUploadJobLockService } from '../../../bulk-uploads/bulk-upload-job-lock.service';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import {
  FakeClock,
  FakeRedis,
  FixedPermissions,
  ManualSignals,
  SavepointTransactions,
} from '../../apply/import-apply.fakes-spec';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS } from '../../contracts/import-decisions';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  importRevertSourceModule,
  importSourceModule,
  type ImportRunItem,
  type ImportStagingRow,
  type MovementKind,
} from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertService,
  PrismaImportRevertStore,
  type ImportRevertJobData,
  type ImportRevertRequest,
} from '../../revert/import-revert.service';
import { ENTRY_PENDING_GRACE_MS } from '../../revert/posterior-activity.probe';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { matchKeyOf } from '../../staging/staging-layout';
import { INVENTORY_SUBLEDGERS_KEY, ImportApprovalRequiredError } from '../inventory-adjustments.import-target';
import { importPendingAdjustments, importWaitingTable } from '../../apply/import-apply-approvals';
import { OrgAdjustmentsImportTargetsRegistrar } from './org-adjustments-import-targets.registrar';
import {
  CENTRAL_NOT_CHECKED_WARNING,
  CENTRAL_WITHOUT_ENTRY_WARNING,
  COUNT_WITHOUT_STOCK_WARNING,
  ORG_SCOPE_REQUIRED_MESSAGE,
  OrgInventoryAdjustmentsImportTarget,
} from './org-inventory-adjustments.import-target';

/**
 * u3-19 · ajustes de inventario de organización (odd/tasks/
 * importador-universal.md §5.3.2 «Ajustes de organización», §9.3, §9.4; R7,
 * D2, D10, D11).
 *
 * Como administrador de una organización con varias tiendas, quiero cargar en
 * un solo archivo los ajustes de las bodegas de todas mis tiendas y de la
 * bodega central para no repetir la carga tienda por tienda; y si me equivoco,
 * deshacerla dejando cada bodega como estaba.
 *
 * Pasos en pantalla (cuando exista el botón de u5-19): panel de la
 * organización → Inventario → Ajustes de Stock → «Importar» → elegir la tienda
 * → subir el Excel con Tienda, Bodega, SKU y Cantidad → Cargar → Historial →
 * «Deshacer». Lo que se ve: cambia la existencia de cada bodega; al deshacer,
 * cada una vuelve a la de antes con «Reversión de importación #N».
 *
 * Tiendas A y C son de la misma organización; B es de otra. Corre el runner,
 * el writer y la guarda de bodegas REALES sobre Postgres; solo se simulan
 * Redis, el método de costo y la reversión contable de u3-02.
 */

// ─── Contract (no database) ─────────────────────────────────────────────────

describe('OrgInventoryAdjustmentsImportTarget · contrato', () => {
  const registry = new ImportTargetRegistry();
  new OrgAdjustmentsImportTargetsRegistrar(registry, {} as never, {} as never, {} as never, {} as never, {} as never).onModuleInit();
  const target = registry.get('org_inventory_adjustments') as unknown as OrgInventoryAdjustmentsImportTarget;

  it('el registrar lo registra con los permisos de organización (§5.5)', () => {
    expect(target).toBeInstanceOf(OrgInventoryAdjustmentsImportTarget);
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toBe(IMPORT_TARGET_PERMISSIONS.org_inventory_adjustments.load);
    for (const movement of ['initial_stock', 'stock_count', 'stock_adjustment'] as const) {
      expect(target.requiredPermission[movement]).toEqual(['organization:inventory:adjustments:create']);
    }
    expect(target.revertPermission).toEqual(['organization:inventory:adjustments:create']);
  });

  it('mismo modo que el stock de tienda: exacto, por página, alto impacto; pide Tienda además de Bodega', () => {
    expect([target.undo, target.atomicity, target.impact()]).toEqual(['exact', 'page', 'high']);
    expect(target.fields.map((f) => f.key)).toEqual([
      'sku', 'store', 'location', 'quantity', 'unit_cost', 'adjustment_type', 'description', 'batch', 'expiration_date',
    ]);
    expect(target.fields.find((f) => f.key === 'location')?.synonyms).not.toEqual(expect.arrayContaining(['sucursal']));
  });
});

// ─── Postgres (stores A, B and C) ───────────────────────────────────────────

const JOB = 'import-apply-u319-l1';
const HOUR = 3_600_000;
/** No accounting engine runs here: past its grace, an adjustment without entry is a store without that flow. */
const AFTER_ENGINE = () => new Date(Date.now() + ENTRY_PENDING_GRACE_MS + 60_000);
let seq = 0;
const uid = () => `${process.pid}${Date.now().toString(36)}${++seq}`;

/** Prisma cannot express these partial indexes: read from the real migration, as the runner spec does. */
const PARTIAL_INDEXES =
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

interface World {
  h: TwoStoreHarness;
  central: number;
  target: OrgInventoryAdjustmentsImportTarget;
  adjustments: InventoryAdjustmentsService;
  legacy: OrgAdjustmentsService;
  redis: FakeRedis;
  legacyLocks: BulkUploadJobLockService;
  perms: FixedPermissions;
  runner: ImportApplyRunner;
  registry: ImportTargetRegistry;
  /** Store of the context of each write of the shared writer. */
  writes: { store_id: number | undefined; location_id: number; organization_id: number | undefined }[];
  /** `inventory.adjusted` events, with the store of the context that emitted them. */
  events: { store_id: number | null | undefined; context_store_id: number | undefined; adjustment_id: number }[];
  reversal: { check: jest.Mock; revert: jest.Mock };
  /** Accounts of the initial load of each store (its own spec: import-stock-entry.check.spec.ts). */
  accountsBlock: jest.Mock;
  /** Whether a store (`null`: the central warehouse) makes entries of its stock. */
  posts: jest.Mock;
  /** Stores whose balance D17 asks about, of the ones the file goes to (`null`: nothing to ask). */
  balances: { stores: { id: number | null; name: string }[] | null };
  /** Turns of the balances asked for, and how much was written by then. */
  turns: { stores: (number | null)[]; writes: number }[];
  /** The staging that decides the repeated rows of a file. */
  staging: ImportStagingValidationService;
  as<T>(store: HarnessStore, fn: () => Promise<T>): Promise<T>;
  product(store: HarnessStore, sku: string, values?: Record<string, HarnessValue>): Promise<number>;
  stock(productId: number, locationId: number, qty: number, cost?: number): Promise<void>;
  onHand(productId: number, locationId: number): Promise<number | null>;
  open(movement: MovementKind, rows: Record<string, unknown>[], context?: object | null): Promise<Load>;
  items(run: HarnessRun): Promise<ImportRunItem[]>;
  undo(run: HarnessRun, items?: ImportRunItem[]): Promise<{ outcomes: Awaited<ReturnType<OrgInventoryAdjustmentsImportTarget['revert']>>; mark: string }>;
  q<T>(sql: Prisma.Sql): Promise<T[]>;
}

interface Load {
  run: HarnessRun;
  rows: ImportStagingRow[];
  execute(attempt?: number): Promise<string>;
  errors(): Promise<(string | null)[]>;
  validate(): ReturnType<OrgInventoryAdjustmentsImportTarget['validateRows']>;
}

const ORG_CONTEXT = { module: 'org_inventory_adjustments', scope: 'organization' };

async function world(h: TwoStoreHarness, operating: 'ORGANIZATION' | 'STORE' = 'ORGANIZATION'): Promise<World> {
  const { tx } = h;
  for (const sql of PARTIAL_INDEXES) await tx.$executeRawUnsafe(sql);
  const organizationId = h.a.organization_id;
  await tx.organizations.update({ where: { id: organizationId }, data: { operating_scope: operating } });
  const rename = (store: HarnessStore, name: string, location: string) =>
    Promise.all([
      tx.stores.update({ where: { id: store.store_id }, data: { name } }),
      tx.inventory_locations.update({ where: { id: store.location_id }, data: { name: location } }),
    ]);
  await rename(h.a, 'Tienda Norte', 'Bodega Norte');
  await rename(h.c, 'Tienda Sur', 'Bodega Sur');
  await rename(h.b, 'Tienda Ajena', 'Bodega Ajena');
  const central = (await h.insert('inventory_locations', {
    organization_id: organizationId,
    name: 'Bodega Central',
    code: 'CENTRAL',
    is_central_warehouse: true,
  })) as number;

  const inline = (arg: unknown) =>
    typeof arg === 'function' ? (arg as (t: unknown) => unknown)(tx) : Promise.all(arg as unknown[]);
  const prisma: never = new Proxy(tx as object, {
    get: (target, key) => {
      if (key === '$transaction') return inline;
      if (key === 'withoutScope') return () => prisma;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as never;
  const operatingScope = new OperatingScopeService(prisma);
  const resolver = { resolveCostingMethod: jest.fn(async () => 'weighted_average') };
  const costing = new CostingService(prisma, prisma, operatingScope);
  const emitter = new EventEmitter2();
  const events: World['events'] = [];
  emitter.on('inventory.adjusted', (event) =>
    events.push({ store_id: event.store_id, context_store_id: RequestContextService.getStoreId(), adjustment_id: event.adjustment_id }),
  );
  const stockLevels = new StockLevelManager(
    prisma, new InventoryTransactionsService(prisma), emitter, operatingScope, costing, resolver as never,
  );
  const adjustments = new InventoryAdjustmentsService(prisma, stockLevels, emitter, {} as never, costing, resolver as never);
  const writes: World['writes'] = [];
  const write = adjustments.createAdjustmentInTransaction.bind(adjustments);
  jest.spyOn(adjustments, 'createAdjustmentInTransaction').mockImplementation((db, dto, options) => {
    writes.push({
      store_id: RequestContextService.getStoreId(),
      organization_id: RequestContextService.getOrganizationId(),
      location_id: dto.location_id,
    });
    return write(db, dto, options);
  });
  const reversal = {
    check: jest.fn(async () => ({ kind: 'revertible', placement: {} })),
    revert: jest.fn(async () => ({ status: 'reverted', compensation: { ref_table: 'accounting_entries', ref_id: 999 } })),
  };
  const accountsBlock = jest.fn(
    async (_place: { store_id: number | null }) => null as { message: string; mapping_keys: string[] } | null,
  );
  const posts = jest.fn(async (_place: { store_id: number | null }) => true);
  const balances: World['balances'] = { stores: null };
  const turns: World['turns'] = [];
  const balanceNow = async (_tx: unknown, _tenant: unknown, _run: number, _column: string, asked: readonly (number | null)[]) =>
    (balances.stores ?? []).some(({ id }) => asked.includes(id)) ? { subject: 'x', left: null } : null;
  const target = new OrgInventoryAdjustmentsImportTarget(
    prisma, adjustments, operatingScope, { accountsBlock, posts } as never, reversal as never, () => ({ balanceNow, loadedWithoutEntry: async () => false, readsBooks: async () => true, takeTurns: async (_tx: unknown, _tenant: unknown, stores: readonly (number | null)[]) => void turns.push({ stores: [...stores], writes: writes.length }) }) as never,
  );
  const registry = new ImportTargetRegistry();
  registry.register(target);
  const redis = new FakeRedis();
  const perms = new FixedPermissions('all');
  const runner = new ImportApplyRunner(
    new ImportApplyRepository(),
    new ImportApplyLockService(redis as never),
    registry,
    new SavepointTransactions(tx),
    perms,
    new ManualSignals(),
    new FakeClock(Date.now()),
  );
  const as = <T>(store: HarnessStore, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id,
        store_id: store.store_id,
        user_id: store.user_id,
        is_super_admin: false,
        is_owner: true,
      } as never,
      fn,
    );
  const q = <T>(sql: Prisma.Sql) => tx.$queryRaw<T[]>(sql);

  const w: World = {
    h, central, target, adjustments, redis, perms, runner, registry, writes, events, reversal, accountsBlock, posts, balances, turns, as, q,
    staging: new ImportStagingValidationService(
      prisma, new ImportStagingRepository(prisma), registry, new ImportStagingDecisionsService(prisma),
    ),
    legacy: new OrgAdjustmentsService(prisma, operatingScope, adjustments, { log: jest.fn() } as never),
    legacyLocks: new BulkUploadJobLockService(redis as never),
    product: async (store, sku, values = {}) =>
      (await h.insert('products', {
        store_id: store.store_id,
        name: `Café ${sku}`,
        slug: `cafe-${uid()}`,
        sku,
        base_price: 20,
        cost_price: 10,
        track_inventory: true,
        state: 'active',
        product_type: 'physical',
        ...values,
      })) as number,
    stock: async (productId, locationId, qty, cost = 10) => {
      await h.insert('stock_levels', {
        product_id: productId,
        location_id: locationId,
        quantity_on_hand: qty,
        quantity_reserved: 0,
        quantity_available: qty,
        cost_per_unit: cost,
      });
      await h.insert('inventory_cost_layers', {
        organization_id: organizationId,
        product_id: productId,
        location_id: locationId,
        quantity_remaining: qty,
        unit_cost: cost,
        received_at: new Date(Date.now() - 48 * HOUR),
      });
    },
    onHand: async (productId, locationId) => {
      const [row] = await q<{ quantity_on_hand: number }>(
        Prisma.sql`SELECT quantity_on_hand FROM stock_levels WHERE product_id = ${productId} AND location_id = ${locationId}`,
      );
      return row ? Number(row.quantity_on_hand) : null;
    },
    open: async (movement, data, context = ORG_CONTEXT) => {
      const run = await h.createRun(h.a, {
        status: 'queued', apply_job_id: JOB, applied_at: null, completed_at: null, undo_until: null,
        confirmed_revision: 0, number: ++seq, context: context as HarnessValue,
      });
      await tx.$executeRaw(
        Prisma.sql`UPDATE import_tables SET target_key = 'org_inventory_adjustments', movement = ${movement}, status = 'ready' WHERE id = ${run.table_id}`,
      );
      const rows: ImportStagingRow[] = [];
      for (const [i, values] of data.entries()) {
        const row = { table_id: run.table_id, row_ref: `1:s1:${i + 2}`, row_number: i + 2, action: 'create', status: 'valid' };
        const id = (await h.insert('import_staging_rows', {
          ...row, run_id: run.id, store_id: h.a.store_id, organization_id: organizationId,
          group_key: row.row_ref, data: values,
        })) as number;
        rows.push({ ...row, id, table_id: String(run.table_id), data: values, issues: [] } as ImportStagingRow);
      }
      const job = {
        run_id: run.id, public_id: run.public_id, store_id: h.a.store_id, organization_id: organizationId,
        user_id: h.a.user_id, roles: [], permissions: [], request_id: `import-run-${run.public_id}`,
        kind: 'confirm' as const, queued_attempts: 0, enqueued_at: new Date().toISOString(),
      };
      return {
        run,
        rows,
        execute: (attempt = 0) => as(h.a, () => runner.execute({ ...job, queued_attempts: attempt }, JOB)),
        errors: async () =>
          (await q<{ code: string | null }>(
            Prisma.sql`SELECT errors->0->>'code' AS code FROM import_staging_rows WHERE table_id = ${run.table_id} ORDER BY id`,
          )).map((r) => r.code),
        validate: () => as(h.a, () => target.validateRows(rows, { table_id: String(run.table_id), run_id: run.id, movement })),
      };
    },
    items: async (run) =>
      (await q<ImportRunItem & { applied_at: unknown }>(
        Prisma.sql`SELECT id::int AS id, run_id, store_id, table_id::text AS table_id, row_ref, entity, entity_id, action,
            movement, revert_status, applied_at FROM import_run_items WHERE run_id = ${run.id} ORDER BY id`,
      )).map((i) => ({ ...i, applied_at: new Date(i.applied_at as string).toISOString() })),
    undo: async (run, items) => {
      const revert = await h.createRevert(run, { status: 'running' });
      const list = items ?? (await w.items(run));
      const outcomes = await as(h.a, () => target.revert(list, [], { tx, revert_public_id: revert, now: AFTER_ENGINE() }));
      return { outcomes, mark: importRevertSourceModule(revert) };
    },
  };
  return w;
}

/** A product of A, one of C and one in the central warehouse, 10 units each. */
async function threePlaces(w: World) {
  const { a, c } = w.h;
  const skus = { norte: `NOR-${uid()}`, sur: `SUR-${uid()}`, central: `CEN-${uid()}` };
  const norte = await w.product(a, skus.norte);
  const sur = await w.product(c, skus.sur);
  const central = await w.product(a, skus.central);
  await w.stock(norte, a.location_id, 10);
  await w.stock(sur, c.location_id, 10);
  await w.stock(central, w.central, 10);
  const rows = [
    { sku: skus.norte, location: 'Bodega Norte', quantity: 7 },
    { sku: skus.sur, location: 'bodega sur', quantity: 15 },
    { sku: skus.central, location: 'Bodega Central', quantity: 4 },
  ];
  const stock = async () => [
    await w.onHand(norte, a.location_id),
    await w.onHand(sur, c.location_id),
    await w.onHand(central, w.central),
  ];
  return { skus, norte, sur, central, rows, stock };
}

/** A published flow of `store` that governs every inventory adjustment. */
async function govern(w: World, store: HarnessStore): Promise<void> {
  const { tx, insert } = w.h;
  await tx.stores.update({ where: { id: store.store_id }, data: { industries: ['administration'] } });
  const definition = (await insert('workflow_definitions', {
    organization_id: store.organization_id, store_id: store.store_id, key: `govern-${uid()}`,
    created_by_user_id: store.user_id, name: 'Aprobar ajustes', status: 'active',
  })) as number;
  const version = (await insert('workflow_versions', {
    store_id: store.store_id, definition_id: definition, version: 1, published_by_user_id: store.user_id,
    schema_version: 'vendix.workflow/v1', definition_hash: 'b'.repeat(64),
    definition: { governs: { operation: 'inventory_adjustment.create', min_amount: 0 } },
  })) as number;
  await tx.$executeRaw(Prisma.sql`UPDATE workflow_definitions SET published_version_id = ${version} WHERE id = ${definition}`);
}

/** «Deshacer» from the history, with the real engine: starts it and gives its job. */
function undoEngine(w: World) {
  const clock = new FakeClock(AFTER_ENGINE().getTime());
  const plain = new SavepointTransactions(w.h.tx);
  const tx = {
    base: () => plain.base(),
    run: plain.run.bind(plain),
    serializable: plain.run.bind(plain),
  } as never;
  const store = new PrismaImportRevertStore();
  const engine = new ImportRevertEngine(w.registry, store, tx, clock);
  const jobs: { data: ImportRevertJobData; id: string }[] = [];
  const queue = { enqueue: async (data: ImportRevertJobData, id: string) => void jobs.push({ data, id }) };
  const pages = new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), w.registry);
  const service = new ImportRevertService(engine, store, tx, queue as never, clock, { notify: async () => [] } as never, pages, undefined, undefined, w.perms);
  const runner = new ImportRevertRunner(
    engine, store, tx, new ImportApplyLockService(w.redis as never), w.perms, new ManualSignals(), clock,
  );
  const inA = <T>(fn: () => Promise<T>) => {
    const { organization_id, store_id, user_id } = w.h.a;
    return RequestContextService.runIsolated(
      { organization_id, store_id, user_id, is_super_admin: true, is_owner: true, roles: ['owner'], permissions: [] } as never,
      fn,
    );
  };
  const work = (attempt = 0) => {
    const { data, id } = jobs[jobs.length - 1];
    return inA(() => runner.execute({ ...data, queued_attempts: attempt }, id));
  };
  const all: ImportRevertRequest = { scope: 'all' };
  /** Somebody of store A who may undo there; what they may do in the others, `w.perms.byStore`. */
  const person = <T>(fn: () => Promise<T>) => {
    const { organization_id, store_id, user_id } = w.h.a;
    return RequestContextService.runIsolated(
      { organization_id, store_id, user_id, is_super_admin: false, is_owner: false, roles: ['manager'], permissions: MAY_UNDO } as never,
      fn,
    );
  };
  return {
    work,
    start: (run: HarnessRun, request = all) => inA(() => service.start(run.public_id, request)),
    startAsPerson: (run: HarnessRun, request = all) => person(() => service.start(run.public_id, request)),
    askAsPerson: (run: HarnessRun, request = all) => person(() => service.requestApproval(run.public_id, request)),
    previewAsPerson: (run: HarnessRun, request = all) => person(async () => (await service.preview(run.public_id, request)).preview),
  };
}

const MAY_UNDO = ['store:imports:read', 'store:imports:revert', 'organization:inventory:adjustments:create'];
/** Requests of the organization of the spec: others leave committed ones in the same database. */
const gatesOf = (w: World) =>
  w.q<{ id: number; store_id: number; status: string; request: unknown; context: unknown }>(
    Prisma.sql`SELECT id, store_id, status::text AS status, request, context FROM workflow_approval_gates
      WHERE organization_id = ${w.h.a.organization_id} ORDER BY id`,
  );
/** What each row says of its entry. */
const entryEffects = (w: World, run: HarnessRun) =>
  w.q<{ location_id: number; status: string; amount: number }>(
    Prisma.sql`SELECT location_id, ref_status AS status, amount::float AS amount FROM import_run_effects
      WHERE run_id = ${run.id} AND kind = 'accounting_entry' ORDER BY id`,
  );
const statusOfRun = async (w: World, run: HarnessRun) =>
  (await w.q<{ status: string }>(Prisma.sql`SELECT status::text AS status FROM import_runs WHERE id = ${run.id}`))[0].status;

const codes = (rows: Awaited<ReturnType<Load['validate']>>) => rows.map((r) => r.issues.find((i) => i.severity === 'error')?.code ?? null);

/** Answer of D17 to a card of stock; without `stores`, the card names none. */
const answerD17 = (w: World, run: HarnessRun, value: string, stores?: { id: number | null; name: string }[]) =>
  w.h.insert('import_decisions', {
    run_id: run.id, store_id: w.h.a.store_id, organization_id: w.h.a.organization_id, table_id: null,
    kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', chosen: { value },
    suggested: { value: null, column: 'stock', details: { message: 'x', ...(stores ? { stores } : {}) } },
  });
/** The run waits for an answer: what the person decided puts it in the queue again. */
const queueAgain = (w: World, run: HarnessRun) =>
  w.h.tx.$executeRaw(Prisma.sql`UPDATE import_runs SET status = 'queued', needs_input_reason = NULL, apply_job_id = ${JOB} WHERE id = ${run.id}`);
/** Leaves the verdict of «Revisar» in the staging, where the card of D17 reads it. */
async function review(w: World, load: Load) {
  const checked = await load.validate();
  for (const row of checked) {
    await w.h.tx.$executeRaw(
      Prisma.sql`UPDATE import_staging_rows SET status = ${row.status}, action = ${row.action}, errors = ${JSON.stringify(row.issues)}::jsonb WHERE id = ${row.row_id}`,
    );
  }
  return checked;
}
const placesAsked = (w: World, run: HarnessRun) =>
  w.as(w.h.a, () => w.target.initialStockStores({ id: run.id, store_id: w.h.a.store_id, organization_id: w.h.a.organization_id }));

describeTwoStores('Ajustes de organización · Postgres (tiendas A, B y C)', () => {
  jest.setTimeout(180_000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => closeTwoStoreHarness());

  it('aceptación: bodegas de A, de C y la central se cargan desde el run de A y se deshacen con un ajuste compensatorio en cada una', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { a, c } = h;
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows);
      expect(codes(await load.validate())).toEqual([null, null, null]);
      expect(await load.execute()).toBe('completed');
      expect(await p.stock()).toEqual([7, 15, 4]);

      // Each write with the tenant of the store of its location.
      const organization_id = a.organization_id;
      const places = [
        { store_id: a.store_id, organization_id, location_id: a.location_id },
        { store_id: c.store_id, organization_id, location_id: c.location_id },
        { store_id: undefined, organization_id, location_id: w.central },
      ];
      expect(w.writes).toEqual(places);
      const marks = await w.q<{ source_module: string }>(
        Prisma.sql`SELECT source_module FROM inventory_movements WHERE product_id IN (${p.norte}, ${p.sur}, ${p.central})`,
      );
      expect(marks.map((m) => m.source_module)).toEqual(Array(3).fill(importSourceModule(load.run.public_id)));

      // The run keeps its rows; its effects say the location (the undo needs it).
      const items = await w.items(load.run);
      expect(items.map((i) => [i.store_id, i.entity, i.action])).toEqual(
        Array(3).fill([a.store_id, 'org_inventory_adjustments', 'stock_set']),
      );
      const effects = await w.q<{ location_id: number }>(
        Prisma.sql`SELECT location_id FROM import_run_effects WHERE run_id = ${load.run.id} AND kind = 'inventory_adjustment' ORDER BY id`,
      );
      expect(effects.map((e) => e.location_id)).toEqual([a.location_id, c.location_id, w.central]);

      // The entry of each adjustment is announced in the store that holds it.
      expect(w.events.map((e) => [e.store_id, e.context_store_id])).toEqual([
        [a.store_id, a.store_id],
        [c.store_id, c.store_id],
        [null, undefined],
      ]);

      w.writes.length = 0;
      const { outcomes, mark } = await w.undo(load.run);
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted', 'reverted']);
      expect(w.writes).toEqual(places);
      expect(await p.stock()).toEqual([10, 10, 10]);
      const back = await w.q<{ location_id: number; quantity_change: number; reason_code: string }>(
        Prisma.sql`SELECT location_id, quantity_change, reason_code FROM inventory_adjustments
          WHERE id = ANY(${outcomes.map((o) => o.compensation?.ref_id as number)}::int[]) ORDER BY id`,
      );
      expect(back).toEqual([
        { location_id: a.location_id, quantity_change: 3, reason_code: 'import_revert' },
        { location_id: c.location_id, quantity_change: -5, reason_code: 'import_revert' },
        { location_id: w.central, quantity_change: 6, reason_code: 'import_revert' },
      ]);
      const [{ n }] = await w.q<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM inventory_movements WHERE source_module = ${mark}`);
      expect(n).toBe(3);
      // Undone again: nothing is written twice.
      const again = await w.undo(load.run, items);
      expect(again.outcomes.map((o) => o.reason)).toEqual(Array(3).fill('already_reverted'));
      expect(await p.stock()).toEqual([10, 10, 10]);
    });
  });

  describe('«Deshacer» con el motor real', () => {
    const scope = IMPORT_ENABLED_SCOPE as { undo: boolean };
    const before = scope.undo;
    beforeEach(() => { scope.undo = true; });
    afterEach(() => { scope.undo = before; });

    it('espera a un job viejo de C, no escribe sin el permiso en C, y compensa en cada tienda y en la central', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        w.writes.length = 0;
        const { start, work } = undoEngine(w);

        // Without the permission in C the undo ends as it started.
        w.perms.byStore.set(h.c.store_id, ['store:imports:revert', 'store:inventory:adjustments:create']);
        await start(load.run);
        expect(await work()).toBe('completed');
        expect(w.writes).toEqual([]);
        w.perms.byStore.delete(h.c.store_id);

        await w.legacyLocks.acquire(h.c.store_id, 'inventory_adjustments', 77);
        await start(load.run);
        expect(await work()).toBe('queued');
        expect(await p.stock()).toEqual([7, 15, 4]);
        await w.legacyLocks.release(h.c.store_id, 'inventory_adjustments', 77);
        expect(await work(1)).toBe('reverted');
        expect(await p.stock()).toEqual([10, 10, 10]);
        expect(w.writes.map((x) => [x.store_id, x.location_id]).sort((x, y) => x[1]! - y[1]!)).toEqual(
          [[h.a.store_id, h.a.location_id], [h.c.store_id, h.c.location_id], [undefined, w.central]].sort((x, y) => x[1]! - y[1]!),
        );
        // Every lock is free again.
        await w.legacyLocks.acquire(h.c.store_id, 'inventory_adjustments', 78);
      });
    });

    it('sin permiso en C, la vista previa ya la nombra; con él no dice nada (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        const { previewAsPerson, startAsPerson } = undoEngine(w);
        const missing = async () => (await previewAsPerson(load.run)).notices.filter((n) => /No tienes permiso/.test(n));
        w.perms.byStore.set(h.c.store_id, ['store:imports:revert', 'store:inventory:adjustments:create']);
        const [said, ...more] = await missing();
        expect(more).toEqual([]);
        expect(said).toContain('en la tienda Tienda Sur. Mientras no lo tengas');
        expect(said).not.toContain('Tienda Norte');
        // It only tells: starting is still refused.
        expect((await startAsPerson(load.run).catch((e) => e)).getStatus()).toBe(403);
        // Without what C has, it can go.
        const south = (await w.items(load.run))[1];
        const north = (await w.items(load.run))[0];
        expect((await previewAsPerson(load.run, { scope: 'items', item_ids: [north.id] })).notices.join()).not.toMatch(/No tienes permiso/);
        expect((await previewAsPerson(load.run, { scope: 'items', item_ids: [south.id] })).notices.join()).toMatch(/Tienda Sur/);
        w.perms.byStore.delete(h.c.store_id);
        expect(await missing()).toEqual([]);
      });
    });

    it('una bodega que pasa a ser central con los candados ya tomados no se deshace: lo dice, y al reintentar sí (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        w.writes.length = 0;
        const { start, work } = undoEngine(w);
        await start(load.run);
        // Between the locks and the write.
        const real = w.target.revert.bind(w.target);
        const undo = jest.spyOn(w.target, 'revert').mockImplementationOnce(async (...args) => {
          await h.tx.$executeRaw(Prisma.sql`UPDATE inventory_locations SET store_id = NULL WHERE id = ${h.c.location_id}`);
          return real(...args);
        });
        await work();
        expect(await p.stock()).toEqual([10, 15, 10]);
        expect(w.writes.map((x) => x.location_id)).not.toContain(h.c.location_id);
        expect(
          await w.q(Prisma.sql`SELECT row_ref, revert_reason AS reason FROM import_run_items WHERE run_id = ${load.run.id} AND revert_status::text <> 'reverted'`),
        ).toEqual([{ row_ref: load.rows[1].row_ref, reason: 'location_store_changed' }]);

        undo.mockRestore();
        await start(load.run);
        expect(await work()).toBe('reverted');
        expect(await p.stock()).toEqual([10, 10, 10]);
      });
    });

    it('sin permiso en C, iniciar y pedir aprobación dicen en qué tienda falta: 403, 0 solicitudes y nada cambia', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        await govern(w, h.a);
        await govern(w, h.c);
        w.perms.byStore.set(h.c.store_id, ['store:imports:revert', 'store:inventory:adjustments:create']);
        w.writes.length = 0;
        const before = await statusOfRun(w, load.run);
        const { startAsPerson, askAsPerson } = undoEngine(w);

        for (const attempt of [startAsPerson, askAsPerson]) {
          const refusal = await attempt(load.run).then(() => null, (e) => e);
          expect(refusal?.getStatus?.()).toBe(403);
          expect(refusal.message).toContain('en la tienda Tienda Sur');
          expect(refusal.message).not.toContain('Tienda Norte');
        }
        expect(await gatesOf(w)).toEqual([]);
        expect(await w.q(Prisma.sql`SELECT id FROM import_reverts WHERE run_id = ${load.run.id}`)).toEqual([]);
        expect(await statusOfRun(w, load.run)).toBe(before);
        expect(w.writes).toEqual([]);
        expect(await p.stock()).toEqual([7, 15, 4]);

        // With it, each store gets its own request.
        w.perms.byStore.delete(h.c.store_id);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'none' WHERE run_id = ${load.run.id} AND kind = 'accounting_entry'`);
        expect(await askAsPerson(load.run)).toMatchObject({ required: 2, pending: 2 });
        expect((await gatesOf(w)).map((g) => g.store_id).sort((x, y) => x - y)).toEqual([h.a.store_id, h.c.store_id].sort((x, y) => x - y));
      });
    });

    it('lo de C ya deshecho: el resto se deshace sin su permiso y sin esperar por un trabajo de C', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        const { start, startAsPerson, work } = undoEngine(w);
        const south = (await w.items(load.run))[1];
        await start(load.run, { scope: 'items', item_ids: [south.id] });
        await work();
        expect(await p.stock()).toEqual([7, 10, 4]);

        w.perms.byStore.set(h.c.store_id, []);
        await w.legacyLocks.acquire(h.c.store_id, 'inventory_adjustments', 77);
        await startAsPerson(load.run);
        expect(await work()).toBe('reverted');
        expect(await p.stock()).toEqual([10, 10, 10]);
      });
    });

    it('una bodega que cambia de tienda después de tomar los candados no se deshace: lo dice, y las demás sí', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('completed');
        w.writes.length = 0;
        const { start, work } = undoEngine(w);
        // The job only locked the store of the run: the warehouse of C was still of A.
        const locked = jest.spyOn(PrismaImportRevertStore.prototype, 'affectedStoreIds').mockResolvedValue([h.a.store_id]);
        await start(load.run);
        await work();
        expect(await p.stock()).toEqual([10, 15, 10]);
        expect(w.writes.map((x) => x.store_id)).not.toContain(h.c.store_id);
        const blocked = Prisma.sql`SELECT row_ref, revert_status::text AS status, revert_reason AS reason FROM import_run_items
          WHERE run_id = ${load.run.id} AND revert_status::text <> 'reverted'`;
        expect(await w.q(blocked)).toEqual([{ row_ref: load.rows[1].row_ref, status: 'blocked', reason: 'location_store_changed' }]);

        // Tried again with the locks of today, it goes.
        locked.mockRestore();
        await start(load.run);
        expect(await work()).toBe('reverted');
        expect(await p.stock()).toEqual([10, 10, 10]);
      });
    });
  });

  it('bodega de otra organización (por nombre, código o tienda) → not_found y cero escrituras', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `AJE-${uid()}`;
      const foreign = await w.product(h.b, sku);
      await w.stock(foreign, h.b.location_id, 10);
      const own = await w.product(h.a, sku);
      await w.stock(own, h.a.location_id, 10);
      const [{ code }] = await w.q<{ code: string }>(Prisma.sql`SELECT code FROM inventory_locations WHERE id = ${h.b.location_id}`);
      const load = await w.open('stock_count', [
        { sku, location: 'Bodega Ajena', quantity: 1 },
        { sku, location: code, quantity: 1 },
        { sku, store: 'Tienda Ajena', quantity: 1 },
      ]);
      expect(codes(await load.validate())).toEqual(Array(3).fill('not_found'));
      expect(await load.execute()).toBe('failed');
      expect(await load.errors()).toEqual(Array(3).fill('not_found'));
      expect(w.writes).toEqual([]);
      expect([await w.onHand(foreign, h.b.location_id), await w.onHand(own, h.a.location_id)]).toEqual([10, 10]);
    });
  });

  it('la guarda de bodegas de la organización manda: si la rechaza, la fila es not_found', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const guard = jest.spyOn(OperatingScopeService.prototype, 'enforceLocationAccess');
      const load = await w.open('stock_count', p.rows);
      await load.validate();
      expect(guard.mock.calls.map(([org, id, o]) => [org, id, o?.allowCentral])).toEqual(
        [h.a.location_id, h.c.location_id, w.central].map((id) => [h.a.organization_id, id, true]),
      );
      const { ForbiddenException } = jest.requireActual('@nestjs/common');
      guard.mockRejectedValue(new ForbiddenException('no pertenece a la organización'));
      expect(await load.execute()).toBe('failed');
      expect(await load.errors()).toEqual(Array(3).fill('not_found'));
      expect(w.writes).toEqual([]);
    });
  });

  it('job viejo de ajustes activo en C → el run queda en cola sin escribir; al liberarse, carga', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows);
      await w.legacyLocks.acquire(h.c.store_id, 'inventory_adjustments', 77);
      expect(await load.execute()).toBe('queued');
      expect(w.writes).toEqual([]);
      expect(await p.stock()).toEqual([10, 10, 10]);
      await w.legacyLocks.release(h.c.store_id, 'inventory_adjustments', 77);
      expect(await load.execute(1)).toBe('completed');
      expect(await p.stock()).toEqual([7, 15, 4]);
    });
  });

  it.each([
    ['en la tienda del run', 'a'],
    ['en otra tienda afectada', 'c'],
  ] as const)('sin organization:inventory:adjustments:create %s → 403 y cero escrituras', async (_name, where) => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows);
      // The permission of the store module does not open the one of the organization.
      w.perms.byStore.set(h[where].store_id, ['store:imports:use', 'store:inventory:adjustments:create']);
      expect(await load.execute()).toBe('failed');
      const rows = await w.q<{ http: number }>(
        Prisma.sql`SELECT (errors->0->>'http_status')::int AS http FROM import_staging_rows WHERE table_id = ${load.run.table_id}`,
      );
      expect(rows.map((r) => r.http)).toEqual([403, 403, 403]);
      expect(w.writes).toEqual([]);
      w.perms.byStore.set(h[where].store_id, ['store:imports:use', 'organization:inventory:adjustments:create']);
      const granted = await w.open('stock_count', p.rows);
      expect(await granted.execute()).toBe('completed');
    });
  });

  it('un run que no es de organización no escribe nada: la fila dice desde dónde importarlo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows, { module: 'inventory_adjustments' });
      const checked = await load.validate();
      expect(checked.map((r) => [r.status, r.issues[0].message])).toEqual(Array(3).fill(['error', ORG_SCOPE_REQUIRED_MESSAGE]));
      expect(await load.execute()).toBe('failed');
      expect(await load.errors()).toEqual(Array(3).fill('organization_scope_required'));
      expect(w.writes).toEqual([]);
    });
  });

  describe('tienda C exige aprobación', () => {
    it('la tarjeta y la solicitud cuentan solo sus filas; sin aprobar no carga; aprobada, carga; el deshacer pide la suya', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        await govern(w, h.c);
        const load = await w.open('stock_count', p.rows);
        const card = await w.as(h.a, () => w.target.approvalCard(load.rows, { movement: 'stock_count' }));
        expect(card).toMatchObject({ governed: 1, message: 'Una tienda exige aprobación para ajustes de inventario: 1 fila' });
        const gates = () =>
          w.q<{ id: number; store_id: number; entity_id: number; status: string }>(
            // Only this organization: other specs leave committed gates in the same database.
            Prisma.sql`SELECT id, store_id, entity_id, status::text AS status FROM workflow_approval_gates
              WHERE organization_id = ${h.a.organization_id} ORDER BY id`,
          );
        const approve = () => h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = 'approved' WHERE store_id = ${h.c.store_id}`);

        expect(await load.execute()).toBe('needs_input');
        expect(await gates()).toEqual([expect.objectContaining({ store_id: h.c.store_id, entity_id: p.sur, status: 'pending' })]);
        expect(await p.stock()).toEqual([10, 10, 10]);

        await approve();
        const second = await w.open('stock_count', p.rows);
        expect(await second.execute()).toBe('completed');
        expect(await p.stock()).toEqual([7, 15, 4]);

        // Undo: only the item of C waits for its approval.
        const { outcomes } = await w.undo(second.run);
        expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(['reverted', 'approval_required', 'reverted']);
        expect(await p.stock()).toEqual([10, 15, 10]);
        const items = await w.items(second.run);
        // No accounting engine runs here, and an entry still on its way would keep the item: none is expected.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_effects SET ref_status = 'none' WHERE run_id = ${second.run.id} AND kind = 'accounting_entry'`,
        );
        const state = await w.as(h.a, () => w.target.revertApprovalState(items, h.tx));
        expect(state).toEqual({ required: 1, approved: 0, rejected: 0, pending: 0 });
        const asked = await w.as(h.a, () => w.target.requestRevertApprovals(items)).catch((e) => e);
        expect(asked).toBeInstanceOf(ImportApprovalRequiredError);
        expect(asked).toMatchObject({ status: 'pending', required: 1, approved: 0 });
        expect((await gates()).map((g) => g.store_id)).toEqual([h.c.store_id, h.c.store_id]);

        // Rejected in C: read from A it is the item of C, and only that one, in time and out of time.
        const asking = (await gates())[1].id;
        const answer = (status: string) =>
          h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = ${status}::workflow_gate_status_enum WHERE id = ${asking}`);
        const rejections = (store: HarnessStore, closed: boolean) => w.as(store, () => w.target.revertRejections(items, h.tx, closed));
        expect(await rejections(h.a, false)).toEqual([]);
        await answer('rejected');
        for (const closed of [false, true]) {
          expect(await rejections(h.a, closed)).toEqual([{ item_id: items[1].id, gate_id: asking }]);
          // The import is of A: nobody reads it from another store.
          expect(await rejections(h.c, closed)).toEqual([]);
        }
        expect(await w.as(h.a, () => w.target.revertApprovalState(items, h.tx))).toMatchObject({
          required: 1, rejected: 1, rejections: [{ item_id: items[1].id, gate_id: asking }],
        });
        await approve();
        const last = await w.undo(second.run, [items[1]]);
        expect(last.outcomes[0].status).toBe('reverted');
        expect(await p.stock()).toEqual([10, 10, 10]);
      });
    });

    it('conteo de 1.000 de un producto que nunca tuvo existencias: cada tienda pide su aprobación y no entra hasta tenerla (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const skus = [`NUN-${uid()}`, `NUN-${uid()}`, `NUN-${uid()}`];
        const ids = [await w.product(h.a, skus[0]), await w.product(h.c, skus[1]), await w.product(h.a, skus[2])];
        const places = [h.a.location_id, h.c.location_id, w.central];
        const stock = async () => {
          const out: (number | null)[] = [];
          for (const [i, id] of ids.entries()) out.push(await w.onHand(id, places[i]));
          return out;
        };
        await govern(w, h.a);
        await govern(w, h.c);
        const load = await w.open('stock_count', [
          { sku: skus[0], location: 'Bodega Norte', quantity: 1_000 },
          { sku: skus[1], location: 'Bodega Sur', quantity: 1_000 },
          { sku: skus[2], location: 'Bodega Central', quantity: 1_000 },
        ]);
        expect(await w.as(h.a, () => w.target.approvalCard(load.rows, { movement: 'stock_count' }))).toMatchObject({ governed: 2 });
        expect(await load.execute()).toBe('needs_input');
        expect(await stock()).toEqual([null, null, null]);
        const asked = await gatesOf(w);
        // The central warehouse has no store, so no flow holds it, with or without stock.
        expect(asked.map((g) => [g.store_id, g.status, (g.context as any).quantity_change, (g.context as any).product_name])).toEqual([
          [h.a.store_id, 'pending', 1_000, `Café ${skus[0]}`],
          [h.c.store_id, 'pending', 1_000, `Café ${skus[1]}`],
        ]);
        // Tried again without an answer: the same requests, and nothing in.
        await queueAgain(w, load.run);
        expect(await load.execute()).toBe('needs_input');
        expect([(await gatesOf(w)).length, await stock()]).toEqual([2, [null, null, null]]);

        await h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = 'approved' WHERE organization_id = ${h.a.organization_id}`);
        await queueAgain(w, load.run);
        expect(await load.execute()).toBe('completed');
        expect(await stock()).toEqual([1_000, 1_000, 1_000]);
        expect(await gatesOf(w)).toHaveLength(2);
      });
    });

    it('rechazada en C y pendiente en A: una rechazada y una pendiente, no dos pendientes', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        await govern(w, h.a);
        await govern(w, h.c);
        const load = await w.open('stock_count', p.rows);
        expect(await load.execute()).toBe('needs_input');
        await h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = 'rejected' WHERE store_id = ${h.c.store_id}`);
        const asked = await w.as(h.a, () => w.target.requestApprovals(load.rows, { movement: 'stock_count' })).catch((e) => e);
        expect(asked).toBeInstanceOf(ImportApprovalRequiredError);
        expect(asked).toMatchObject({ status: 'pending', required: 2, approved: 0, rejected: 1 });

        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_runs SET status = 'queued', needs_input_reason = NULL, apply_job_id = ${JOB} WHERE id = ${load.run.id}`,
        );
        expect(await load.execute()).toBe('needs_input');
        const [{ detail }] = await w.q<{ detail: { approval: unknown } }>(
          Prisma.sql`SELECT error_detail AS detail FROM import_runs WHERE id = ${load.run.id}`,
        );
        expect(detail.approval).toMatchObject({ pending: 1 });
        expect(await p.stock()).toEqual([10, 10, 10]);
      });
    });

    it('la solicitud dice el nombre del producto aunque sea de otra tienda', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `NOM-${uid()}`;
        const product = await w.product(h.a, sku, { name: 'Café de la Norte' });
        await w.stock(product, h.c.location_id, 10);
        await govern(w, h.c);
        const load = await w.open('stock_count', [{ sku, location: 'Bodega Sur', quantity: 6 }]);
        expect(await load.execute()).toBe('needs_input');
        const [gate] = await gatesOf(w);
        expect(gate.store_id).toBe(h.c.store_id);
        expect(JSON.stringify(gate)).toContain('Café de la Norte');
      });
    });

    it('«Excluir ajustes y seguir»: ninguna bodega cambia, las filas quedan excluidas y la solicitud de C se cierra en C (u5-36)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        await govern(w, h.c);
        const load = await w.open('stock_count', p.rows);
        const { id } = load.run;
        // The analysis counts the rows of the file: without it the load keeps no result by row.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_tables SET row_ledger = '{"first_row":2,"last_row":4,"discarded":[]}'::jsonb WHERE run_id = ${id}`,
        );
        expect(await load.execute()).toBe('needs_input');
        const [{ detail }] = await w.q<{ detail: unknown }>(Prisma.sql`SELECT error_detail AS detail FROM import_runs WHERE id = ${id}`);
        const left = await importPendingAdjustments(h.tx, { id, store_id: h.a.store_id }, importWaitingTable(detail)!);
        expect(left).toEqual([{ table_id: BigInt(load.run.table_id), rows: 3 }]);
        await h.insert('import_decisions', {
          run_id: id, store_id: h.a.store_id, organization_id: h.a.organization_id, table_id: load.run.table_id,
          kind: 'approval', impact: 'high', status: 'resolved', chosen: { value: 'exclude' },
        });
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_runs SET status = 'queued', needs_input_reason = NULL, apply_job_id = ${JOB} WHERE id = ${id}`,
        );
        expect(await load.execute()).toBe('completed');
        expect(await p.stock()).toEqual([10, 10, 10]);
        expect(w.writes).toEqual([]);
        const gates = await w.q(
          Prisma.sql`SELECT store_id, status::text AS status FROM workflow_approval_gates WHERE organization_id = ${h.a.organization_id}`,
        );
        expect(gates).toEqual([{ store_id: h.c.store_id, status: 'cancelled' }]);
        const outcomes = await w.q(Prisma.sql`SELECT outcome, failure_code FROM import_row_outcomes WHERE run_id = ${id}`);
        expect(outcomes).toEqual(Array(3).fill({ outcome: 'excluded', failure_code: 'excluded_by_decision' }));
      });
    });
  });

  it('sonda con la bodega: un movimiento posterior en C bloquea solo ese ítem; el mismo producto en otra bodega no', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows);
      expect(await load.execute()).toBe('completed');
      const move = (product: number, location: number) =>
        h.insert('inventory_movements', {
          organization_id: h.a.organization_id, product_id: product, from_location_id: location, quantity: 1,
          movement_type: 'sale', created_at: new Date(Date.now() + HOUR),
        });
      await move(p.sur, h.c.location_id);
      await move(p.norte, w.central); // another location: not a later movement of this item
      const items = await w.items(load.run);
      const signals = await w.as(h.a, () =>
        w.target.laterActivity(items, { tx: h.tx, revert_public_id: 'x', now: AFTER_ENGINE() }),
      );
      expect(signals).toEqual([expect.objectContaining({ item_id: items[1].id, reason: 'stock_moved_after' })]);
      const { outcomes } = await w.undo(load.run);
      expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(['reverted', 'stock_moved_after', 'reverted']);
      expect(await p.stock()).toEqual([10, 15, 10]);
    });
  });

  it('el costo de un producto de C vuelve al de antes; si alguien lo cambió después, su ítem queda bloqueado', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const skus = [`COS-${uid()}`, `COS-${uid()}`];
      const ids = [await w.product(h.c, skus[0]), await w.product(h.c, skus[1])];
      const load = await w.open('initial_stock', skus.map((sku) => ({ sku, store: 'Tienda Sur', quantity: 5, unit_cost: 30 })));
      expect(await load.execute()).toBe('completed');
      const costs = async () =>
        (await w.q<{ cost: string }>(Prisma.sql`SELECT cost_price::float::text AS cost FROM products WHERE id = ANY(${ids}::int[]) ORDER BY id`)).map((r) => r.cost);
      expect(await costs()).toEqual(['30', '30']);
      await h.tx.products.update({ where: { id: ids[1] }, data: { cost_price: 44 } });
      const { outcomes } = await w.undo(load.run);
      expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(['reverted', 'changed_after_import']);
      expect(await costs()).toEqual(['10', '44']);
      expect([await w.onHand(ids[0], h.c.location_id), await w.onHand(ids[1], h.c.location_id)]).toEqual([0, 5]);
    });
  });

  it('producto de A que un traslado dejó en la bodega de C: se ajusta allí y se deshace, con su costo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `TRA-${uid()}`;
      const product = await w.product(h.a, sku);
      await w.stock(product, h.c.location_id, 10);
      const load = await w.open('stock_adjustment', [{ sku, location: 'Bodega Sur', quantity: -4, adjustment_type: 'Daño' }]);
      expect(await load.execute()).toBe('completed');
      expect(await w.onHand(product, h.c.location_id)).toBe(6);
      expect(w.writes[0].store_id).toBe(h.c.store_id);
      const { outcomes } = await w.undo(load.run);
      expect(outcomes[0].status).toBe('reverted');
      expect(await w.onHand(product, h.c.location_id)).toBe(10);
    });
  });

  it('conteo de un producto sin existencias en esa bodega: Revisar lo avisa, carga y se deshace', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const skus = [`CER-${uid()}`, `CER-${uid()}`];
      const [north, south] = [await w.product(h.a, skus[0]), await w.product(h.c, skus[1])];
      const load = await w.open('stock_count', [
        { sku: skus[0], location: 'Bodega Norte', quantity: 5 },
        { sku: skus[1], location: 'Bodega Central', quantity: 8 },
      ]);
      const checked = await load.validate();
      expect(checked.map((r) => [r.status, r.action])).toEqual([['warning', 'create'], ['warning', 'create']]);
      expect(checked.map((r) => r.issues.map((i) => [i.code, i.message]))).toEqual(
        Array(2).fill([['count_without_stock', COUNT_WITHOUT_STOCK_WARNING]]),
      );
      expect(await load.execute()).toBe('completed');
      expect(await load.errors()).toEqual(expect.not.arrayContaining(['INV_STOCK_001']));
      expect([await w.onHand(north, h.a.location_id), await w.onHand(south, w.central)]).toEqual([5, 8]);
      const { outcomes } = await w.undo(load.run);
      expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(['reverted', 'reverted']);
      expect([await w.onHand(north, h.a.location_id), await w.onHand(south, w.central)]).toEqual([0, 0]);
    });
  });

  describe('stock inicial de productos que ya están en las tiendas', () => {
    it('sin contabilidad en C ni en la central: solo A anuncia su asiento, y las otras no quedan esperando ninguno', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const skus = [`NOR-${uid()}`, `SUR-${uid()}`, `CEN-${uid()}`];
        await w.product(h.a, skus[0]);
        await w.product(h.c, skus[1]);
        await w.product(h.a, skus[2]);
        w.posts.mockImplementation(async ({ store_id }) => store_id === h.a.store_id);
        const load = await w.open('initial_stock', [
          { sku: skus[0], location: 'Bodega Norte', quantity: 3 },
          { sku: skus[1], location: 'Bodega Sur', quantity: 4 },
          { sku: skus[2], location: 'Bodega Central', quantity: 5 },
        ]);
        expect(await load.execute()).toBe('completed');
        expect(w.events.map((e) => e.store_id)).toEqual([h.a.store_id]);
        const [north, south, central] = await entryEffects(w, load.run);
        expect(['emit_pending', 'pending']).toContain(north.status);
        // `none` with its amount: loaded without books, which is not «sin costo».
        expect([south, central]).toEqual([
          { location_id: h.c.location_id, status: 'none', amount: 40 },
          { location_id: w.central, status: 'none', amount: 50 },
        ]);
        const { outcomes } = await w.undo(load.run);
        expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(Array(3).fill('reverted'));
      });
    });

    it('las cuentas leídas valen 30 segundos: antes no se releen; después sí, y si ya no sirven la fila no carga', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const skus = [`PLA-${uid()}`, `PLA-${uid()}`, `PLA-${uid()}`];
        const ids: number[] = [];
        for (const sku of skus) ids.push(await w.product(h.c, sku));
        const loadOf = (sku: string) => w.open('initial_stock', [{ sku, location: 'Bodega Sur', quantity: 4 }]);
        const start = Date.now();
        const now = jest.spyOn(Date, 'now').mockReturnValue(start);
        expect(await (await loadOf(skus[0])).execute()).toBe('completed');
        expect(w.accountsBlock).toHaveBeenCalledTimes(1);

        w.accountsBlock.mockResolvedValue({ message: 'la cuenta no sirve.', mapping_keys: ['inventory.initial_load.equity'] });
        now.mockReturnValue(start + 29_000);
        expect(await (await loadOf(skus[1])).execute()).toBe('completed');
        expect(w.accountsBlock).toHaveBeenCalledTimes(1);

        now.mockReturnValue(start + 31_000);
        const late = await loadOf(skus[2]);
        await late.execute();
        expect(w.accountsBlock.mock.calls.length).toBeGreaterThan(1);
        expect(await late.errors()).toEqual(['accounts_not_ready']);
        const stock: (number | null)[] = [];
        for (const id of ids) stock.push(await w.onHand(id, h.c.location_id));
        expect(stock).toEqual([4, 4, null]);
      });
    });

    it('«Mis saldos ya lo incluyen» vale solo para la tienda que tiene balance; las demás hacen su asiento', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [north, south] = [`SAL-${uid()}`, `SAL-${uid()}`];
        await w.product(h.a, north);
        const inC = await w.product(h.c, south);
        const rows = [{ sku: north, location: 'Bodega Norte', quantity: 3 }, { sku: south, location: 'Bodega Sur', quantity: 4 }];
        const stores = [{ id: h.c.store_id, name: 'Tienda Sur' }];
        w.balances.stores = stores;
        // Nobody answered about C: its stock waits for the answer, the one of A does not.
        const asked = await w.open('initial_stock', rows);
        await asked.execute();
        expect(await asked.errors()).toEqual([null, 'opening_unanswered']);
        expect(await w.onHand(inC, h.c.location_id)).toBeNull();

        const third = `SAL-${uid()}`;
        await w.product(h.a, third);
        const answered = await w.open('initial_stock', [{ ...rows[0], sku: third }, rows[1]]);
        await h.insert('import_decisions', {
          run_id: answered.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id, table_id: null,
          kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', chosen: { value: 'yes:40.00:40.00' },
          suggested: { value: null, column: 'stock', details: { message: 'x', stores } },
        });
        w.events.length = 0;
        expect(await answered.execute()).toBe('completed');
        expect(w.events.map((e) => e.store_id)).toEqual([h.a.store_id]);
        const [ofA, ofC] = await entryEffects(w, answered.run);
        expect(['emit_pending', 'pending']).toContain(ofA.status);
        expect(ofC).toMatchObject({ location_id: h.c.location_id, status: 'skipped_by_decision' });
      });
    });

    it('un «Sí» de una tarjeta que no nombra tiendas vale solo para la de la importación: C hace su asiento (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [north, south] = [`UNA-${uid()}`, `UNA-${uid()}`];
        await w.product(h.a, north);
        await w.product(h.c, south);
        // Without a balance of A, its stock would not load (u5-61).
        w.balances.stores = [{ id: h.a.store_id, name: 'Tienda Norte' }];
        const load = await w.open('initial_stock', [
          { sku: north, location: 'Bodega Norte', quantity: 3 },
          { sku: south, location: 'Bodega Sur', quantity: 4 },
        ]);
        await answerD17(w, load.run, 'yes:30.00:30.00');
        // «Revisar» looks at the accounts of C, which will need them, and not at the ones of A.
        await w.as(h.a, () =>
          w.target.validateRows(load.rows, {
            table_id: String(load.run.table_id), run_id: load.run.id, movement: 'initial_stock', decisions: { [INVENTORY_SUBLEDGERS_KEY]: 'yes:30.00:30.00' },
          } as never),
        );
        expect(w.accountsBlock.mock.calls.map(([place]) => place.store_id)).toEqual([h.c.store_id]);
        const plan = await w.as(h.a, () => w.target.orgStockPlan({ id: load.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id }));
        expect(plan.initial.map((l) => [l.store_id, l.emits])).toEqual([[h.a.store_id, false], [h.c.store_id, true]]);
        expect(await load.execute()).toBe('completed');
        expect(w.events.map((e) => e.store_id)).toEqual([h.c.store_id]);
        const [ofA, ofC] = await entryEffects(w, load.run);
        expect(ofA.status).toBe('skipped_by_decision');
        expect(['emit_pending', 'pending']).toContain(ofC.status);
      });
    });

    it('stock inicial que entra como conteo en la central: el aviso de que no habrá asiento sale también con «Sí» (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const fresh = `CEN-${uid()}`;
        await w.product(h.a, fresh);
        w.posts.mockImplementation(async ({ store_id }) => store_id !== null);
        const load = await w.open('initial_stock', [p.rows[2], { sku: fresh, location: 'Bodega Central', quantity: 2 }]);
        await answerD17(w, load.run, 'yes:30.00:30.00', [{ id: null, name: 'Bodega central' }]);
        const checked = await w.as(h.a, () =>
          w.target.validateRows(load.rows, {
            table_id: String(load.run.table_id), run_id: load.run.id, movement: 'initial_stock', decisions: { [INVENTORY_SUBLEDGERS_KEY]: 'yes:30.00:30.00' },
          } as never),
        );
        const said = checked.map((r) => r.issues.map((i) => i.message).join(' '));
        expect(said[0]).toContain(CENTRAL_WITHOUT_ENTRY_WARNING);
        // This one does load as an initial stock, which the balance already has.
        expect(said[1]).not.toContain(CENTRAL_WITHOUT_ENTRY_WARNING);
      });
    });

    it('D17 no se pregunta por una hoja cuyos ajustes se excluyeron (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `EXC-${uid()}`;
        await w.product(h.c, sku);
        const load = await w.open('initial_stock', [{ sku, location: 'Bodega Sur', quantity: 4 }]);
        expect(await placesAsked(w, load.run)).toEqual([h.c.store_id]);
        await h.insert('import_decisions', {
          run_id: load.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id, table_id: load.run.table_id,
          kind: 'approval', impact: 'high', status: 'resolved', chosen: { value: 'exclude' },
        });
        expect(await placesAsked(w, load.run)).toEqual([]);
      });
    });

    it('C con balance y cuentas rotas: D17 se pregunta igual; «Sí» carga sin asiento y «No» sigue en error (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [good, bad] = [`ROT-${uid()}`, `ROT-${uid()}`];
        const product = await w.product(h.c, good);
        await w.product(h.c, bad);
        w.accountsBlock.mockImplementation(async ({ store_id }) =>
          store_id === h.c.store_id ? { message: 'la cuenta no sirve.', mapping_keys: ['inventory.initial_load.equity'] } : null,
        );
        const stores = [{ id: h.c.store_id, name: 'Tienda Sur' }];
        const load = await w.open('initial_stock', [{ sku: good, location: 'Bodega Sur', quantity: 4 }]);
        expect(codes(await review(w, load))).toEqual(['accounts_not_ready']);
        expect(await placesAsked(w, load.run)).toEqual([h.c.store_id]);
        const run = { id: load.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
        // What the card compares with the balance brings it; what will post does not, until it loads.
        expect((await w.as(h.a, () => w.target.orgStockPlan(run, { waiting: true } as never))).initial).toHaveLength(1);
        expect((await w.as(h.a, () => w.target.orgStockPlan(run))).initial).toEqual([]);

        const answered = async (value: string) => {
          const scope = { table_id: String(load.run.table_id), run_id: load.run.id, movement: 'initial_stock', decisions: { [INVENTORY_SUBLEDGERS_KEY]: value } };
          return codes(await w.as(h.a, () => w.target.validateRows(load.rows, scope as never)));
        };
        const card = await answerD17(w, load.run, 'no', stores);
        expect(await answered('no')).toEqual(['accounts_not_ready']);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_decisions SET chosen = '{"value":"yes:40.00:40.00"}'::jsonb WHERE id = ${card as number}`);
        expect(await answered('yes:40.00:40.00')).toEqual([null]);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_staging_rows SET status = 'valid', action = 'create', errors = '[]'::jsonb WHERE table_id = ${load.run.table_id}`);
        w.balances.stores = stores;
        expect(await load.execute()).toBe('completed');
        expect(await w.onHand(product, h.c.location_id)).toBe(4);
        expect(w.events).toEqual([]);

        // With another error besides, it would not load whatever is answered.
        const other = await w.open('initial_stock', [{ sku: bad, location: 'Bodega Sur', quantity: 4 }]);
        await review(w, other);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_staging_rows SET errors = errors || '[{"code":"required","message":"x","severity":"error"}]'::jsonb WHERE table_id = ${other.run.table_id}`,
        );
        expect(await placesAsked(w, other.run)).toEqual([]);
      });
    });

    it('u5-57 · con varias tiendas en la página pide todos los turnos de una vez, antes de escribir la primera fila', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [north, south] = [`TUR-${uid()}`, `TUR-${uid()}`];
        await w.product(h.a, north);
        await w.product(h.c, south);
        const load = await w.open('initial_stock', [{ sku: south, location: 'Bodega Sur', quantity: 4 }, { sku: north, location: 'Bodega Norte', quantity: 3 }]);
        await load.execute();
        expect(await load.errors()).toEqual([null, null]);
        expect(w.writes).toHaveLength(2);
        expect(w.turns).toEqual([{ stores: expect.arrayContaining([h.a.store_id, h.c.store_id]), writes: 0 }]);
      });
    });

    it.each<['yes' | 'no' | null]>([[null], ['yes'], ['no']])(
      'con existencias en una tienda con balance, la fila es un conteo y carga sin preguntar (tarjeta de la otra tienda: %s)',
      async (chosen) => {
        await withTwoStores(async (h) => {
          const w = await world(h);
          const [north, south] = [`CON-${uid()}`, `CON-${uid()}`];
          await w.product(h.a, north);
          const inC = await w.product(h.c, south);
          await w.stock(inC, h.c.location_id, 10);
          const [ofA, ofC] = [{ id: h.a.store_id, name: 'Tienda Norte' }, { id: h.c.store_id, name: 'Tienda Sur' }];
          w.balances.stores = chosen ? [ofA, ofC] : [ofC];
          const load = await w.open('initial_stock', [
            { sku: north, location: 'Bodega Norte', quantity: 3 },
            { sku: south, location: 'Bodega Sur', quantity: 15 },
          ]);
          expect((await load.validate()).map((r) => r.issues.map((i) => i.code))).toEqual([[], ['count_fallback']]);
          if (chosen) {
            await h.insert('import_decisions', {
              run_id: load.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id, table_id: null,
              kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', chosen: { value: chosen === 'yes' ? 'yes:30.00:30.00' : chosen },
              suggested: { value: null, column: 'stock', details: { message: 'x', stores: [ofA] } },
            });
          }
          expect(await load.execute()).toBe('completed');
          expect(await load.errors()).toEqual([null, null]);
          expect(await w.onHand(inC, h.c.location_id)).toBe(15);
          // The count keeps its entry whatever was said of the balances.
          expect(w.events.map((e) => e.store_id)).toEqual(chosen === 'yes' ? [h.c.store_id] : [h.a.store_id, h.c.store_id]);
        });
      },
    );

    it('si no se pudo leer si la tienda contabiliza, se pregunta una vez por página y no por cada fila', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        w.posts.mockResolvedValue(null as never);
        const reads = async (rows: number) => {
          const skus = Array.from({ length: rows }, () => `LEE-${uid()}`);
          for (const sku of skus) await w.product(h.c, sku);
          const load = await w.open('initial_stock', skus.map((sku) => ({ sku, location: 'Bodega Sur', quantity: 4 })));
          w.posts.mockClear();
          expect(await load.execute()).toBe('completed');
          return w.posts.mock.calls.length;
        };
        expect(await reads(4)).toBe(await reads(1));
      });
    });

    it('el aviso de la central mira todas las tiendas, y si no se pudo comprobar lo dice', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const said = async () => {
          const [row] = await (await w.open('stock_count', [p.rows[2]])).validate();
          return row.issues.map((i) => i.message);
        };
        // The store of the run keeps no accounting, but C does.
        w.posts.mockImplementation(async ({ store_id }) => store_id === h.c.store_id);
        expect(await said()).toEqual([CENTRAL_WITHOUT_ENTRY_WARNING]);
        expect(CENTRAL_WITHOUT_ENTRY_WARNING).toMatch(/tampoco entrará a los libros de una tienda cuando lo traslades/);
        expect(CENTRAL_WITHOUT_ENTRY_WARNING).toMatch(/cárgalo en la bodega de esa tienda/);
      });
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        w.posts.mockResolvedValue(null);
        const [row] = await (await w.open('stock_count', [p.rows[2]])).validate();
        expect(row.issues.map((i) => i.message)).toEqual([CENTRAL_NOT_CHECKED_WARNING]);
      });
    });

    it('las cuentas de C no sirven → solo sus filas con costo se rechazan, en Revisar y al cargar; A carga', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [north, south, free] = [`NOR-${uid()}`, `SUR-${uid()}`, `SIN-${uid()}`];
        const ids = [await w.product(h.a, north), await w.product(h.c, south), await w.product(h.c, free, { cost_price: 0 })];
        w.accountsBlock.mockImplementation(async ({ store_id }) =>
          store_id === h.c.store_id ? { message: 'No podemos cargar el inventario: la cuenta no sirve.', mapping_keys: ['inventory.initial_load.equity'] } : null,
        );
        const load = await w.open('initial_stock', [
          { sku: north, location: 'Bodega Norte', quantity: 3 },
          { sku: south, location: 'Bodega Sur', quantity: 4 },
          { sku: free, location: 'Bodega Sur', quantity: 5 },
        ]);
        const checked = await load.validate();
        expect(codes(checked)).toEqual([null, 'accounts_not_ready', null]);
        expect(checked[1].issues[0].message).toBe('Tienda Sur: No podemos cargar el inventario: la cuenta no sirve.');
        // Once per store and page, each with its own accounting.
        expect(w.accountsBlock.mock.calls.map(([place]) => place)).toEqual([
          { organization_id: h.a.organization_id, store_id: h.a.store_id },
          { organization_id: h.a.organization_id, store_id: h.c.store_id },
        ]);
        await load.execute();
        expect(await load.errors()).toEqual([null, 'accounts_not_ready', null]);
        expect([
          await w.onHand(ids[0], h.a.location_id), await w.onHand(ids[1], h.c.location_id), await w.onHand(ids[2], h.c.location_id),
        ]).toEqual([3, null, 5]);
      });
    });

    it('las cuentas se leen antes de abrir la página; si no se pueden leer, la carga lo reintenta y ninguna fila queda con error', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `LEE-${uid()}`;
        const product = await w.product(h.c, sku);
        const rows = [{ sku, location: 'Bodega Sur', quantity: 4 }];
        const unread = { message: 'No pudimos comprobar las cuentas del inventario.', mapping_keys: [] };
        w.accountsBlock.mockResolvedValue(unread);
        const cut = await w.open('initial_stock', rows);
        expect(await cut.execute()).toBe('ready');
        expect(await cut.errors()).toEqual([null]);
        expect(await w.onHand(product, h.c.location_id)).toBeNull();

        // Before the page and in its first try; the second try reads them.
        w.accountsBlock.mockReset();
        w.accountsBlock.mockResolvedValueOnce(unread).mockResolvedValueOnce(unread).mockResolvedValue(null);
        const retried = await w.open('initial_stock', rows);
        expect(await retried.execute()).toBe('completed');
        expect(w.accountsBlock).toHaveBeenCalledTimes(3);
        expect(await w.onHand(product, h.c.location_id)).toBe(4);

        w.accountsBlock.mockClear();
        const second = `LEE-${uid()}`;
        await w.product(h.a, second);
        const page = jest.spyOn(w.target, 'applyPage');
        const load = await w.open('initial_stock', [{ sku: second, location: 'Bodega Norte', quantity: 1 }]);
        expect(await load.execute()).toBe('completed');
        expect(w.accountsBlock).toHaveBeenCalledTimes(1);
        expect(w.accountsBlock.mock.invocationCallOrder[0]).toBeLessThan(page.mock.invocationCallOrder[0]);
      });
    });

    it('la central sin contabilidad propia avisa en Revisar que no habrá asiento, y carga', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        w.posts.mockImplementation(async ({ store_id }) => store_id !== null);
        const load = await w.open('stock_count', p.rows);
        const warned = (await load.validate()).map((r) => r.issues.map((i) => [i.code, i.severity]));
        expect(warned).toEqual([[], [], [['central_without_entry', 'warning']]]);
        expect(await load.execute()).toBe('completed');
      });
      // No store keeps accounting: there is nothing to say of the central one.
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        w.posts.mockResolvedValue(false);
        const quiet = await w.open('stock_count', [{ ...p.rows[2], quantity: 5 }]);
        expect((await quiet.validate())[0].issues).toEqual([]);
      });
    });

    it('en la central y de una variante: carga con su costo y el deshacer devuelve existencias y costos', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const parent = await w.product(h.c, `PAD-${uid()}`);
        const sku = `VAR-${uid()}`;
        const variant = (await h.insert('product_variants', { product_id: parent, sku, name: 'Grande', cost_price: 12 })) as number;
        const simple = `CEN-${uid()}`;
        const product = await w.product(h.a, simple);
        const load = await w.open('initial_stock', [
          { sku, location: 'CENTRAL', quantity: 6, unit_cost: 30 },
          { sku: simple, location: 'CENTRAL', quantity: 3, unit_cost: 25 },
        ]);
        const state = async () => {
          const [stock] = await w.q<{ v: number; s: number }>(Prisma.sql`SELECT
            (SELECT quantity_on_hand FROM stock_levels WHERE product_variant_id = ${variant} AND location_id = ${w.central})::int AS v,
            (SELECT quantity_on_hand FROM stock_levels WHERE product_id = ${product} AND location_id = ${w.central})::int AS s`);
          const [cost] = await w.q<{ v: number; s: number }>(Prisma.sql`SELECT
            (SELECT cost_price::float FROM product_variants WHERE id = ${variant}) AS v,
            (SELECT cost_price::float FROM products WHERE id = ${product}) AS s`);
          return { stock: [stock.v, stock.s], cost: [cost.v, cost.s] };
        };
        const before = await state();
        expect(await load.execute()).toBe('completed');
        expect(await state()).toEqual({ stock: [6, 3], cost: [30, 25] });
        const { outcomes } = await w.undo(load.run);
        expect(outcomes.map((o) => o.reason ?? o.status)).toEqual(['reverted', 'reverted']);
        expect(await state()).toEqual({ stock: [0, 0], cost: before.cost });
      });
    });

    it('donde ya hay existencias entra como conteo, con aviso y con la aprobación de su tienda', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        await govern(w, h.c);
        const load = await w.open('initial_stock', p.rows.map((row, i) => (i === 0 ? { ...row, unit_cost: 30 } : row)));
        const checked = await load.validate();
        expect(checked.map((r) => r.issues[0].message.endsWith('sin usar el costo del archivo'))).toEqual([true, false, false]);
        expect(checked.map((r) => [r.status, r.action, r.issues[0]?.code])).toEqual(Array(3).fill(['warning', 'create', 'count_fallback']));
        // It is a count: it does not touch the opening balance.
        expect(w.accountsBlock).not.toHaveBeenCalled();
        expect(await load.execute()).toBe('needs_input');
        await h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = 'approved' WHERE store_id = ${h.c.store_id}`);
        const second = await w.open('initial_stock', p.rows);
        expect(await second.execute()).toBe('completed');
        expect(await p.stock()).toEqual([7, 15, 4]);
        const types = await w.q<{ type: string }>(
          Prisma.sql`SELECT adjustment_type::text AS type FROM inventory_adjustments WHERE product_id IN (${p.norte}, ${p.sur}, ${p.central})`,
        );
        expect(types.map((t) => t.type)).toEqual(Array(3).fill('count_variance'));
      });
    });

    it('una fila «sin cambios» que la persona corrige se carga; la que dejó fuera «Quedarme con la última» no', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_staging_rows SET action = 'skip' WHERE id IN (${load.rows[0].id}, ${load.rows[1].id})`);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_staging_rows SET errors = '[{"code":"duplicate_in_file","message":"x","severity":"warning"}]' WHERE id = ${load.rows[1].id}`,
        );
        load.rows[0].action = 'skip';
        load.rows[1].action = 'skip';
        expect((await load.validate()).map((r) => r.action)).toEqual(['create', 'skip', 'create']);
        await load.execute();
        expect(await p.stock()).toEqual([7, 10, 4]);
      });
    });
  });

  describe('la misma bodega y el mismo SKU, dos veces', () => {
    const COLUMNS = ['store', 'location', 'sku', 'quantity'];

    it('Revisar deja una sola fila de cada repetida, escrita igual o con la Tienda, y es la que se carga', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [same, other] = [`IGU-${uid()}`, `OTR-${uid()}`];
        const ids = [await w.product(h.a, same), await w.product(h.a, other)];
        for (const id of ids) await w.stock(id, h.a.location_id, 10);
        const cells = [
          ['', 'Bodega Norte', same, '7'],
          ['', 'Bodega Norte', same, '8'],
          ['Tienda Norte', 'Bodega Norte', other, '5'],
          ['', 'Bodega Norte', other, '6'],
        ];
        const load = await w.open('stock_count', cells.map((c) => Object.fromEntries(COLUMNS.map((key, i) => [key, c[i]]))));
        const map = COLUMNS.map((field, col) => ({ column_index: col, field }));
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_tables SET column_map = ${JSON.stringify(map)}::jsonb WHERE id = ${load.run.table_id}`,
        );
        for (const [i, row] of load.rows.entries()) {
          await h.tx.$executeRaw(
            Prisma.sql`UPDATE import_staging_rows SET raw = ${JSON.stringify({ cells: cells[i] })}::jsonb WHERE id = ${row.id}`,
          );
        }
        const run = await h.tx.import_runs.findFirstOrThrow({ where: { id: load.run.id } });
        await w.as(h.a, () => w.staging.revalidateTable(run as never, BigInt(load.run.table_id)));
        const staged = () =>
          w.q<{ action: string; code: string | null }>(
            Prisma.sql`SELECT action, errors->0->>'code' AS code FROM import_staging_rows WHERE table_id = ${load.run.table_id} ORDER BY id`,
          );
        const reviewed = [
          { action: 'skip', code: 'duplicate_in_file' },
          { action: 'create', code: null },
          { action: 'create', code: null },
          { action: 'error', code: 'duplicate' },
        ];
        expect(await staged()).toEqual(reviewed);
        // Editing one of them compares the whole table again, not only the rows with its key.
        await w.as(h.a, () => w.staging.revalidateRows(run as never, BigInt(load.run.table_id), [BigInt(load.rows[3].id)]));
        expect(await staged()).toEqual(reviewed);
        await load.execute();
        expect([await w.onHand(ids[0], h.a.location_id), await w.onHand(ids[1], h.a.location_id)]).toEqual([8, 5]);
      });
    });

    it('en otra página también: en Revisar y al cargar, la segunda no reemplaza a la primera', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `PAG-${uid()}`;
        const product = await w.product(h.a, sku);
        await w.stock(product, h.a.location_id, 10);
        const load = await w.open('stock_count', [
          { sku, location: 'Bodega Norte', quantity: 7 },
          ...Array.from({ length: IMPORT_LIMITS.applyPageSize - 1 }, (_, i) => ({ sku: `NO-${i}`, location: 'Bodega Norte', quantity: 1 })),
          { sku, store: 'Tienda Norte', quantity: 9 },
        ]);
        const pass = new Map<string, unknown>();
        const scope = { table_id: String(load.run.table_id), run_id: load.run.id, movement: 'stock_count' as const, pass };
        const page = (row: ImportStagingRow) => w.as(h.a, () => w.target.validateRows([row], scope));
        const last = load.rows.length - 1;
        expect([...codes(await page(load.rows[0])), ...codes(await page(load.rows[last]))]).toEqual([null, 'duplicate']);
        await load.execute();
        const errors = await load.errors();
        expect([errors[0], errors[last]]).toEqual([null, 'duplicate']);
        expect(await w.onHand(product, h.a.location_id)).toBe(7);
      });
    });

    it('una tienda y una bodega que se llaman igual no son la misma fila repetida', () => {
      const { matchKeys } = new OrgInventoryAdjustmentsImportTarget({} as never, {} as never, {} as never, {} as never);
      const sku = 'CAF-1';
      expect(matchKeyOf({ store: 'Norte', sku }, matchKeys)).not.toBe(matchKeyOf({ location: 'Norte', sku }, matchKeys));
      expect(matchKeyOf({ store: 'Norte', sku }, matchKeys)).toBe(matchKeyOf({ store: 'norte ', sku }, matchKeys));
    });
  });

  it('una bodega que cambia de tienda después de tomar los locks no se escribe: su fila lo dice y las demás cargan', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      const load = await w.open('stock_count', p.rows);
      // The run only locked its own store when the location of C was still of A.
      jest.spyOn(w.target, 'affectedStoreIds').mockResolvedValue([h.a.store_id]);
      await load.execute();
      expect(await load.errors()).toEqual([null, 'location_store_changed', null]);
      expect(await p.stock()).toEqual([7, 10, 4]);
      expect(w.writes.map((x) => x.store_id)).toEqual([h.a.store_id, undefined]);
    });
  });

  it.each<[MovementKind]>([['stock_count'], ['initial_stock']])('Revisar 200 filas de la misma bodega (%s) hace las mismas consultas que revisar 20 (u5-51)', async (movement) => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const queries = async (rows: number): Promise<number> => {
        const skus = Array.from({ length: rows }, (_, i) => `MIL-${uid()}-${i}`);
        // One of each two has stock there.
        for (const [i, sku] of skus.entries()) {
          const id = await w.product(h.c, sku);
          if (i % 2 === 0) await w.stock(id, h.c.location_id, 5);
        }
        const load = await w.open(movement, skus.map((sku) => ({ sku, location: 'Bodega Sur', quantity: 4 })));
        const raw = jest.spyOn(h.tx as any, '$queryRaw');
        const models = ['stock_levels', 'products', 'product_variants', 'inventory_locations', 'stores'].flatMap((model) =>
          (['findFirst', 'findMany', 'findUnique'] as const).map((method) => jest.spyOn((h.tx as any)[model], method)),
        );
        expect(codes(await load.validate())).toEqual(Array(rows).fill(null));
        const total = [raw, ...models].reduce((n, spy) => n + spy.mock.calls.length, 0);
        for (const spy of [raw, ...models]) spy.mockRestore();
        return total;
      };
      const few = await queries(20);
      expect(few).toBeGreaterThan(0);
      expect(await queries(200)).toBe(few);
    });
  });

  describe('de qué bodega y de qué producto habla cada fila', () => {
    it('una bodega con el mismo nombre en dos tiendas no se adivina: la dice la Tienda o el código', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [a2, c2] = [
          await h.insert('inventory_locations', { organization_id: h.a.organization_id, store_id: h.a.store_id, name: 'Principal', code: 'PRI-N' }),
          await h.insert('inventory_locations', { organization_id: h.a.organization_id, store_id: h.c.store_id, name: 'Principal', code: 'PRI-S' }),
        ] as number[];
        const sku = `HOM-${uid()}`;
        const [pa, pc] = [await w.product(h.a, sku), await w.product(h.c, sku)];
        await w.stock(pa, a2, 1);
        await w.stock(pc, c2, 1);
        const load = await w.open('stock_count', [
          { sku, location: 'Principal', quantity: 5 },
          { sku, store: 'tienda sur', location: 'Principal', quantity: 6 },
          { sku, location: 'pri-n', quantity: 7 },
          { sku, store: 'Tienda Sur', quantity: 8 },
          { sku, quantity: 9 },
          { sku, store: 'Tienda Oeste', location: 'Principal', quantity: 9 },
        ]);
        expect(codes(await load.validate())).toEqual(['ambiguous', null, null, 'required', 'required', 'not_found']);
        const affected = await w.as(h.a, () => w.target.affectedStoreIds(load.rows));
        expect(affected).toEqual([h.a.store_id, h.c.store_id].sort((x, y) => x - y));
        await load.execute();
        // Same SKU in two stores: each one its own product.
        expect([await w.onHand(pa, a2), await w.onHand(pc, c2)]).toEqual([7, 6]);
        expect(await load.errors()).toEqual(['ambiguous', null, null, 'required', 'required', 'not_found']);
      });
    });

    it('en la central, un SKU de dos tiendas pide la Tienda del producto; con ella (o con stock allí) se resuelve', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `DOS-${uid()}`;
        const [pa, pc] = [await w.product(h.a, sku), await w.product(h.c, sku)];
        const alone = `UNO-${uid()}`;
        const single = await w.product(h.c, alone);
        const load = await w.open('initial_stock', [
          { sku, location: 'CENTRAL', quantity: 3 },
          { sku, store: 'Tienda Sur', location: 'CENTRAL', quantity: 4 },
          { sku: alone, location: 'CENTRAL', quantity: 5 },
        ]);
        expect(codes(await load.validate())).toEqual(['ambiguous', null, null]);
        // Only the central warehouse: no other store to lock.
        expect(await w.as(h.a, () => w.target.affectedStoreIds(load.rows))).toEqual([]);
        await load.execute();
        expect([await w.onHand(pa, w.central), await w.onHand(pc, w.central), await w.onHand(single, w.central)]).toEqual([null, 4, 5]);
      });
    });

    it('bodega central con Tienda: nunca ajusta en silencio el producto de otra tienda', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const [stocked, empty] = [`AJE-${uid()}`, `AJE-${uid()}`];
        const inCentral = await w.product(h.c, stocked);
        await w.product(h.c, empty);
        await w.stock(inCentral, w.central, 10);
        const load = await w.open('stock_count', [stocked, empty].map((sku) => ({ sku, store: 'Tienda Norte', location: 'CENTRAL', quantity: 3 })));
        const checked = await load.validate();
        expect(codes(checked)).toEqual(['not_found', 'not_found']);
        expect(checked[0].issues[0].message).toContain('«Tienda Norte»');
        await load.execute();
        expect(w.writes).toEqual([]);
        expect(await w.onHand(inCentral, w.central)).toBe(10);
      });
    });

    it('SKU de otra tienda sin existencias en la bodega → not_found, no se crea stock cruzado', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `NOX-${uid()}`;
        const product = await w.product(h.a, sku);
        const load = await w.open('initial_stock', [{ sku, location: 'Bodega Sur', quantity: 3 }]);
        const [row] = await load.validate();
        expect(row.issues[0]).toMatchObject({ field: 'sku', code: 'not_found', message: expect.stringContaining('Tienda Sur') });
        expect(await load.execute()).toBe('failed');
        expect(await w.onHand(product, h.c.location_id)).toBeNull();
      });
    });

    it('con inventario por tienda, la central se rechaza en la vista previa con su motivo; las tiendas cargan', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h, 'STORE');
        const p = await threePlaces(w);
        const load = await w.open('stock_count', p.rows);
        const checked = await load.validate();
        expect(codes(checked)).toEqual([null, null, 'invalid']);
        expect(checked[2].issues[0].message).toContain('bodega central');
        await load.execute();
        expect(await p.stock()).toEqual([7, 15, 10]);
      });
    });
  });

  it('D4: la vía de hoy (POST organization/inventory/adjustments/bulk) responde y escribe igual, sin marca de importación', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const p = await threePlaces(w);
      // Through its controller: the permission of the route and the shape of its answer.
      const controller = new OrgAdjustmentsController(w.legacy, new ResponseService());
      expect(Reflect.getMetadata(PERMISSIONS_KEY, controller.createBulk)).toEqual(['organization:inventory:adjustments:create']);
      const bulk = (location_id: number, product_id: number) =>
        w.as(h.a, () =>
          controller.createBulk({ location_id, items: [{ product_id, type: 'count_variance', quantity_after: 2 }] } as never),
        );
      const south = await bulk(h.c.location_id, p.sur);
      expect(south).toMatchObject({
        success: true,
        message: '1 ajustes de inventario creados exitosamente',
        data: [{ quantity_before: 10, quantity_after: 2, quantity_change: -8 }],
      });
      expect((await bulk(w.central, p.central)).data).toHaveLength(1);
      expect(w.writes.map((x) => x.store_id)).toEqual([h.c.store_id, undefined]);
      expect(await p.stock()).toEqual([10, 2, 2]);
      await expect(bulk(h.b.location_id, p.sur)).rejects.toThrow('no pertenece a la organización');
      const marks = await w.q<{ source_module: string | null }>(
        Prisma.sql`SELECT source_module FROM inventory_movements WHERE product_id IN (${p.sur}, ${p.central})`,
      );
      expect(marks.every((m) => !m.source_module?.startsWith('import'))).toBe(true);
    });
  });
});
