/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { BulkUploadJobLockService } from '../../bulk-uploads/bulk-upload-job-lock.service';
import { bulkJobLockKey } from '../../bulk-uploads/bulk-upload-job.types';
import {
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  importApplyLockKey,
  importLockValue,
  importSourceModule,
  type FieldSpec,
  type ImportStagingRow,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS, importUndoUntil } from '../contracts/import-decisions';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import { ImportApprovalRequiredError } from '../adapters/inventory-adjustments.import-target';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { ImportApplyLockService, importApplyOrgLockKey } from './import-apply-lock.service';
import { ImportApplyRepository } from './import-apply.repository';
import { ImportApplyRunner } from './import-apply.runner';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import {
  FakeClock,
  FakeRedis,
  FixedPermissions,
  ManualSignals,
  SavepointTransactions,
} from './import-apply.fakes-spec';
import { ImportTableError } from './import-apply.types';
import type {
  ImportApplyHandler,
  ImportApplyJobData,
  ImportApplyPageCtx,
  ImportApplyRowResult,
} from './import-apply.types';

/**
 * u2-05 · the load runner on real Postgres (odd/tasks/importador-universal.md
 * §3.1 etapa 9, §3.2, §4.2 rule 4, §5.4, C5, §13.2–§13.4).
 *
 * Como dueño de una tienda que confirmó una importación, quiero que la carga
 * escriba cada tabla en orden, sin mezclarse con las cargas con plantilla ni
 * dejar una tabla contable a medias, para poder confiar en lo cargado y
 * deshacerlo.
 *
 * Test handlers (no real targets): they write `spec_widgets`, a TEMP table of
 * the harness transaction, ALWAYS with the snapshot's `store_id` (rule C2).
 * Transactions are SAVEPOINTs of the harness transaction (a failing page
 * rolls back exactly what it wrote); locks use the REAL lock services over an
 * in-memory Redis. Everything rolls back.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const JOB = 'import-apply-spec-l1';

/**
 * The partial indexes of the import tables live only in the migration SQL
 * (Prisma cannot express them), so a schema built with `prisma migrate diff`
 * (as the CI Postgres lane does) lacks the arbiter of the items merge
 * (`ON CONFLICT … WHERE action IN (…)`). Each test creates them from the REAL
 * migration inside its harness transaction (rolled back with it).
 */
const IMPORT_PARTIAL_INDEXES: string[] = (
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'),
      'utf8',
    )
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []
);

interface Env {
  h: TwoStoreHarness;
  registry: ImportTargetRegistry;
  redis: FakeRedis;
  locks: ImportApplyLockService;
  legacy: BulkUploadJobLockService;
  perms: FixedPermissions;
  signals: ManualSignals;
  clock: FakeClock;
  runner: ImportApplyRunner;
  order: string[];
}

interface HandlerOptions {
  atomicity?: 'page' | 'table';
  /** Fails this row (by row_number) with a row error. */
  failRow?: number;
  /** Called once per `applyPage` with the page and its context. */
  onPage?: (rows: ImportStagingRow[], ctx: ImportApplyPageCtx) => Promise<void> | void;
  requestApprovals?: ImportApplyHandler['requestApprovals'];
  prepareTable?: ImportApplyHandler['prepareTable'];
  finishTable?: ImportApplyHandler['finishTable'];
  affectedStoreIds?: (rows: ImportStagingRow[]) => Promise<number[]>;
  loadPermissions?: ImportApplyHandler['loadPermissions'];
  undo?: 'exact' | 'best_effort';
  maxRowsPerPage?: number;
}

const FIELDS: FieldSpec[] = [
  { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku'] },
  { key: 'name', label: 'Nombre', type: 'string', required: false, synonyms: ['nombre'] },
  { key: 'price', label: 'Precio', type: 'money', required: false, synonyms: ['precio'] },
  // Not a business column of the import: must never enter `after`.
  { key: 'stock_quantity', label: 'Stock', type: 'integer', required: false, synonyms: ['stock'] },
];

/** A handler of the v2 contract over `spec_widgets` (no real destination). */
function widgetHandler(env: Pick<Env, 'order'>, key: ImportTargetKey, options: HandlerOptions = {}): ImportApplyHandler {
  const read = async (ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> => {
    const rows = await ctx.tx.$queryRawUnsafe<any[]>(
      `SELECT id, sku, name, price::text AS price, stock_quantity, updated_at FROM spec_widgets
       WHERE id = ANY($1::int[]) AND store_id = $2`,
      ids,
      ctx.snapshot.store_id,
    );
    return Object.fromEntries(rows.map((r) => [r.id, r]));
  };
  return {
    key,
    movements: IMPORT_TARGET_MOVEMENTS[key],
    fields: FIELDS,
    relations: [],
    dependsOn: [],
    matchKeys: [['sku']],
    requiredPermission: IMPORT_TARGET_PERMISSIONS[key].load,
    revertPermission: IMPORT_TARGET_PERMISSIONS[key].revert,
    atomicity: options.atomicity ?? 'page',
    undo: options.undo ?? 'exact',
    maxRowsPerPage: options.maxRowsPerPage,
    impact: () => 'low',
    validateRows: async () => [],
    snapshotBefore: (ids, _fields, ctx) => read(ids, ctx),
    captureAfter: (ids, _fields, ctx) => read(ids, ctx),
    laterActivity: async () => [],
    revert: async () => [],
    ...(options.requestApprovals ? { requestApprovals: options.requestApprovals } : {}),
    ...(options.prepareTable ? { prepareTable: options.prepareTable } : {}),
    ...(options.finishTable ? { finishTable: options.finishTable } : {}),
    ...(options.affectedStoreIds ? { affectedStoreIds: options.affectedStoreIds } : {}),
    ...(options.loadPermissions ? { loadPermissions: options.loadPermissions } : {}),
    async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
      env.order.push(key);
      await options.onPage?.(rows, ctx as ImportApplyPageCtx);
      const out: ImportApplyRowResult[] = [];
      for (const row of rows) {
        const data = row.data as { sku: string; name?: string; price?: string };
        if (row.row_number === options.failRow) {
          out.push({ row_id: BigInt(row.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', message: 'Cuenta inválida' } });
          continue;
        }
        if (row.action === 'update') {
          // Tenant explicit (C2): the existing record is looked up in THIS store only.
          const found = await ctx.tx.$queryRawUnsafe<{ id: number }[]>(
            row.existing_id
              ? `SELECT id FROM spec_widgets WHERE id = $1 AND store_id = $2`
              : `SELECT id FROM spec_widgets WHERE sku = $1 AND store_id = $2`,
            row.existing_id ?? data.sku,
            ctx.snapshot.store_id,
          );
          if (!found[0]) {
            out.push({ row_id: BigInt(row.id), status: 'error', error: { code: 'not_found', message: 'No existe' } });
            continue;
          }
          await ctx.tx.$executeRawUnsafe(
            `UPDATE spec_widgets SET price = $1::numeric, updated_at = now() WHERE id = $2 AND store_id = $3`,
            data.price ?? '0',
            found[0].id,
            ctx.snapshot.store_id,
          );
          out.push({ row_id: BigInt(row.id), status: 'updated', entity_id: found[0].id, effects: [{ kind: 'price_change', ref_table: 'spec_widgets', ref_id: found[0].id }] });
          continue;
        }
        const [created] = await ctx.tx.$queryRawUnsafe<{ id: number }[]>(
          `INSERT INTO spec_widgets (store_id, sku, name, price, source_module) VALUES ($1, $2, $3, $4::numeric, $5) RETURNING id`,
          ctx.snapshot.store_id,
          data.sku,
          data.name ?? data.sku,
          data.price ?? '0',
          importSourceModule(ctx.run_public_id),
        );
        out.push({ row_id: BigInt(row.id), status: 'created', entity_id: created.id, effects: [{ kind: 'relation_link', ref_table: 'spec_widgets', ref_id: created.id }] });
      }
      return out;
    },
  } as ImportApplyHandler;
}

async function makeEnv(
  h: TwoStoreHarness,
  handlers: (env: Pick<Env, 'order'>) => ImportApplyHandler[],
  extra: { repo?: ImportApplyRepository; cascade?: Pick<ImportCascadeService, 'rememberConfirmed'> } = {},
): Promise<Env> {
  expect(IMPORT_PARTIAL_INDEXES.some((sql) => sql.includes('import_run_items_run_entity_created_updated_key'))).toBe(true);
  for (const sql of IMPORT_PARTIAL_INDEXES) await h.tx.$executeRawUnsafe(sql);
  await h.tx.$executeRawUnsafe(`CREATE TEMP TABLE IF NOT EXISTS spec_widgets (
    id serial PRIMARY KEY, store_id int NOT NULL, sku text NOT NULL, name text, price numeric,
    stock_quantity int NOT NULL DEFAULT 0, source_module text, updated_at timestamptz NOT NULL DEFAULT now())`);
  const order: string[] = [];
  const registry = new ImportTargetRegistry();
  for (const handler of handlers({ order })) registry.register(handler);
  const redis = new FakeRedis();
  const locks = new ImportApplyLockService(redis as any);
  const legacy = new BulkUploadJobLockService(redis as any);
  const perms = new FixedPermissions('all');
  const signals = new ManualSignals();
  const clock = new FakeClock();
  const runner = new ImportApplyRunner(
    extra.repo ?? new ImportApplyRepository(),
    locks,
    registry,
    new SavepointTransactions(h.tx),
    perms,
    signals,
    clock,
    extra.cascade as ImportCascadeService | undefined,
  );
  return { h, registry, redis, locks, legacy, perms, signals, clock, runner, order };
}

interface TableSpec {
  target: ImportTargetKey;
  movement?: string;
  rows: { sku: string; price?: string; action?: 'create' | 'update'; existing_id?: number }[];
}

interface SpecRun {
  run: HarnessRun;
  tables: number[];
  job: ImportApplyJobData;
}

async function setupRun(
  h: TwoStoreHarness,
  store: HarnessStore,
  tables: TableSpec[],
  values: Record<string, any> = {},
): Promise<SpecRun> {
  const run = await h.createRun(store, {
    status: 'queued',
    apply_job_id: JOB,
    applied_at: null,
    completed_at: null,
    undo_until: null,
    confirmed_revision: 0,
    ...values,
  });
  const [{ source_id }] = await h.tx.$queryRawUnsafe<{ source_id: number }[]>(
    'SELECT source_id FROM import_tables WHERE id = $1',
    run.table_id,
  );
  const ids: number[] = [];
  let rowNumber = 0;
  for (const [i, t] of tables.entries()) {
    let tableId: number;
    if (i === 0) {
      tableId = run.table_id;
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET target_key = $1, movement = $2, status = 'ready' WHERE id = $3`,
        t.target,
        t.movement ?? null,
        tableId,
      );
    } else {
      tableId = (await h.insert('import_tables', {
        run_id: run.id,
        store_id: store.store_id,
        organization_id: store.organization_id,
        source_id,
        table_key: `s${i + 1}`,
        target_key: t.target,
        movement: t.movement ?? null,
        status: 'ready',
      })) as number;
    }
    ids.push(tableId);
    for (const r of t.rows) {
      rowNumber += 1;
      await h.insert('import_staging_rows', {
        run_id: run.id,
        store_id: store.store_id,
        organization_id: store.organization_id,
        table_id: tableId,
        row_ref: `${source_id}:s${i + 1}:${rowNumber}`,
        row_number: rowNumber,
        group_key: `${source_id}:s${i + 1}:${rowNumber}`,
        action: r.action ?? 'create',
        status: 'valid',
        existing_id: r.existing_id ?? null,
        data: { sku: r.sku, ...(r.price ? { price: r.price } : {}) },
      });
    }
  }
  const job: ImportApplyJobData = {
    run_id: run.id,
    public_id: run.public_id,
    store_id: store.store_id,
    organization_id: store.organization_id,
    user_id: store.user_id,
    roles: [],
    permissions: [],
    request_id: `import-run-${run.public_id}`,
    kind: 'confirm',
    queued_attempts: 0,
    enqueued_at: new Date().toISOString(),
  };
  return { run, tables: ids, job };
}

const skus = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ sku: `${prefix}-${i + 1}`, price: String(1000 + i) }));

async function runRow(h: TwoStoreHarness, runId: number): Promise<any> {
  const [row] = await h.tx.$queryRawUnsafe<any[]>(
    `SELECT status, needs_input_reason, apply_job_id, completed_at, undo_until, applied_at,
            failure_code, error_detail, counters, stage_progress
     FROM import_runs WHERE id = $1`,
    runId,
  );
  return row;
}

async function items(h: TwoStoreHarness, runId: number): Promise<any[]> {
  return h.tx.$queryRawUnsafe<any[]>(
    `SELECT id::text AS id, table_id::text AS table_id, entity, entity_id, action, movement, row_ref,
            normalized_row, before, after, after_hash, undo_mode, group_key
     FROM import_run_items WHERE run_id = $1 ORDER BY id`,
    runId,
  );
}

async function count(h: TwoStoreHarness, sql: string, ...params: unknown[]): Promise<number> {
  const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${sql}`, ...params);
  return n;
}

const allLocksFree = async (env: Env, keys: string[]) => {
  for (const key of keys) expect(await env.redis.get(key)).toBeNull();
};

describeTwoStores('ImportApplyRunner · Postgres', () => {
  afterAll(() => closeTwoStoreHarness());

  it('dos tablas: orden topológico, un ítem por registro, un efecto por movimiento, completed con undo_until y locks liberados', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products'), widgetHandler(e, 'customers')]);
      // products is inserted FIRST: the order must come from §5.4, not the ids.
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 3) },
        { target: 'customers', rows: skus('C', 2) },
      ]);
      const outcome = await env.runner.execute(job, JOB);
      expect(outcome).toBe('completed');
      expect(env.order).toEqual(['customers', 'products']);

      const all = await items(h, run.id);
      expect(all).toHaveLength(5);
      expect(all.every((i) => i.action === 'created' && i.undo_mode === 'exact')).toBe(true);
      expect(await count(h, 'import_run_effects WHERE run_id = $1', run.id)).toBe(5);
      expect(await count(h, `import_run_effects f JOIN import_run_items i ON i.id = f.item_id
        WHERE f.run_id = $1 AND f.ref_id = i.entity_id AND f.store_id = $2`, run.id, h.a.store_id)).toBe(5);
      // source_module of the run (importSourceModule, u0-03).
      expect(await count(h, `spec_widgets WHERE source_module = $1`, `imports:${run.public_id}`)).toBe(5);

      const row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      expect(row.completed_at).not.toBeNull();
      expect(new Date(row.undo_until).getTime()).toBe(importUndoUntil(row.completed_at).getTime());
      expect(row.counters).toMatchObject({ created: 5, updated: 0, errors: 0 });
      const plan = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT id, apply_order, atomicity, status, apply_cursor FROM import_tables WHERE run_id = $1 ORDER BY apply_order`,
        run.id,
      );
      expect(plan.map((t) => Number(t.id))).toEqual([tables[1], tables[0]]);
      expect(plan.every((t) => t.status === 'applied' && t.atomicity === 'page')).toBe(true);
      expect(plan[0].apply_cursor).toMatchObject({ pages_done: 1, written: 2, errors: 0 });
      expect(plan[1].apply_cursor).toMatchObject({ pages_done: 1, written: 3, errors: 0 });
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products', 'customers'] }]));
    });
  });

  it("atomicity 'table' (tabla contable) que falla en la fila 3 no deja ninguna escritura; el resto del run sigue", async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'chart_of_accounts', { atomicity: 'table', failRow: 3 }),
        widgetHandler(e, 'products'),
      ]);
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'chart_of_accounts', movement: 'chart_upsert', rows: skus('PUC', 5) },
        { target: 'products', rows: skus('P', 2) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'PUC-%'`)).toBe(0);
      expect(await count(h, 'import_run_items WHERE run_id = $1 AND table_id = $2', run.id, tables[0])).toBe(0);
      expect(await count(h, 'import_run_effects f JOIN import_run_items i ON i.id = f.item_id WHERE i.table_id = $1', tables[0])).toBe(0);
      const [table] = await h.tx.$queryRawUnsafe<any[]>(`SELECT status, apply_cursor FROM import_tables WHERE id = $1`, tables[0]);
      expect(table.status).toBe('failed');
      expect(table.apply_cursor?.pages_done ?? 0).toBe(0);
      // Nothing of it was written, and its rows are errors in «Cargando» too.
      expect(table.apply_cursor).toMatchObject({ written: 0, errors: 5, last_row_id: null });
      const [failed] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT status, errors FROM import_staging_rows WHERE table_id = $1 AND row_number = 3`,
        tables[0],
      );
      expect(failed.status).toBe('error');
      expect(failed.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'IMPORT_ROW_INVALID', stage: 'apply' })]));
      // The other 4 rows were not loaded either: each says why (all or nothing).
      const others = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT status, errors FROM import_staging_rows WHERE table_id = $1 AND row_number <> 3`,
        tables[0],
      );
      expect(others).toHaveLength(4);
      for (const r of others) {
        expect(r.status).toBe('error');
        expect(r.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'IMPORT_TABLE_ROLLED_BACK' })]));
      }
      expect(await count(h, `spec_widgets WHERE sku LIKE 'P-%' AND store_id = $1`, h.a.store_id)).toBe(2);
      expect((await runRow(h, run.id)).counters).toMatchObject({ created: 2, errors: 5 });
    });
  });

  it('prepareTable corre una vez antes de la primera página; si falla, la tabla queda como estaba para reintentar', async () => {
    await withTwoStores(async (h) => {
      const calls: string[] = [];
      let down = false;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'chart_of_accounts', {
          atomicity: 'table',
          prepareTable: async (snapshot, _decisions, granted) => {
            // The permissions read when the job starts, never the ones it was queued with.
            expect(granted).toBe('all');
            calls.push(`prepare:${snapshot.store_id}`);
            if (down) throw new Error('siembra caída');
          },
          onPage: () => void calls.push('page'),
        }),
      ]);
      const table = { target: 'chart_of_accounts' as const, movement: 'chart_upsert', rows: skus('PREP', 2) };
      const ok = await setupRun(h, h.a, [table]);
      expect(await env.runner.execute(ok.job, JOB)).toBe('completed');
      expect(calls).toEqual([`prepare:${h.a.store_id}`, 'page']);

      calls.length = 0;
      down = true;
      const ko = await setupRun(h, h.a, [{ ...table, rows: skus('KO', 2) }]);
      await env.runner.execute(ko.job, JOB).catch(() => undefined);
      expect(calls).toEqual([`prepare:${h.a.store_id}`]);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'KO-%'`)).toBe(0);
      expect(await count(h, `import_staging_rows WHERE table_id = $1 AND status = 'error'`, ko.tables[0])).toBe(0);
      expect((await runRow(h, ko.run.id)).error_detail).toMatchObject({ code: 'apply_infra' });
    });
  });

  it('IMPORT_TABLE_CODE_CONFLICT: la tabla se reintenta una vez en otra transacción; a la segunda, sus filas dicen por qué', async () => {
    await withTwoStores(async (h) => {
      let left = 1;
      let pages = 0;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'chart_of_accounts', {
          atomicity: 'table',
          onPage: () => {
            pages += 1;
            if (left-- > 0) throw Object.assign(new Error('Otra operación creó la cuenta 1105 a la vez'), { code: 'IMPORT_TABLE_CODE_CONFLICT' });
          },
        }),
      ]);
      const table = { target: 'chart_of_accounts' as const, movement: 'chart_upsert' };
      const once = await setupRun(h, h.a, [{ ...table, rows: skus('ONCE', 2) }]);
      expect(await env.runner.execute(once.job, JOB)).toBe('completed');
      expect(pages).toBe(2);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'ONCE-%'`)).toBe(2);

      left = 9;
      pages = 0;
      const twice = await setupRun(h, h.a, [{ ...table, rows: skus('TWICE', 2) }]);
      await env.runner.execute(twice.job, JOB);
      expect(pages).toBe(2);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'TWICE-%'`)).toBe(0);
      const rows = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE table_id = $1`, twice.tables[0]);
      for (const row of rows) {
        expect(row.errors).toEqual([expect.objectContaining({ code: 'IMPORT_TABLE_CODE_CONFLICT', message: 'Otra operación creó la cuenta 1105 a la vez' })]);
      }
    });
  });

  it('u3-10: finishTable es el último paso de la tabla; si pierde el número, la tabla se repite hasta 3 veces y luego dice por qué', async () => {
    await withTwoStores(async (h) => {
      let left = 2;
      const calls: string[] = [];
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'opening_balances', {
          atomicity: 'table',
          onPage: () => void calls.push('page'),
          finishTable: async (ctx) => {
            // Its writes are already there, in the same transaction.
            const [{ n }] = await ctx.tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM spec_widgets WHERE sku LIKE 'FIN-%'`);
            calls.push(`finish:${n}`);
            if (left-- > 0) {
              throw new ImportTableError('IMPORT_TABLE_NUMBER_CONFLICT', 'Otra operación numeró asientos a la vez; vuelve a intentar', { retries: 3 });
            }
          },
        }),
      ]);
      const table = { target: 'opening_balances' as const, movement: 'opening_balance' };
      const ok = await setupRun(h, h.a, [{ ...table, rows: skus('FIN', 2) }]);
      expect(await env.runner.execute(ok.job, JOB)).toBe('completed');
      expect(calls).toEqual(['page', 'finish:2', 'page', 'finish:2', 'page', 'finish:2']);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'FIN-%'`)).toBe(2);

      left = 99;
      calls.length = 0;
      const ko = await setupRun(h, h.a, [{ ...table, rows: skus('LOST', 2) }]);
      await env.runner.execute(ko.job, JOB);
      expect(calls.filter((c) => c === 'page')).toHaveLength(4);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'LOST-%'`)).toBe(0);
      const rows = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE table_id = $1`, ko.tables[0]);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.errors).toEqual([expect.objectContaining({ code: 'IMPORT_TABLE_NUMBER_CONFLICT', message: 'Otra operación numeró asientos a la vez; vuelve a intentar' })]);
      }
    });
  });

  it('sin :post de asientos la tabla contable recibe 403 en el worker y el resto del run sigue', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'journal_entries'), widgetHandler(e, 'products')]);
      env.perms.granted = [
        'store:products:create',
        'store:products:update',
        'store:accounting:journal_entries:create',
      ];
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'journal_entries', movement: 'journal_entry', rows: skus('JE', 2) },
        { target: 'products', rows: skus('P', 2) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(env.order).toEqual(['products']);
      const rows = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT status, errors FROM import_staging_rows WHERE table_id = $1`,
        tables[0],
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.status).toBe('error');
        expect(r.errors).toEqual(expect.arrayContaining([expect.objectContaining({ http_status: 403, code: 'SYS_FORBIDDEN_001' })]));
      }
      expect(await count(h, `spec_widgets WHERE sku LIKE 'JE-%'`)).toBe(0);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(2);
    });
  });

  it('what the target asks for besides «Cargar» (`loadPermissions`) is read again: 403 without it', async () => {
    await withTwoStores(async (h) => {
      const pair = 'organization:accounting:journal_entries:create';
      const loadPermissions = jest.fn(async () => [pair]);
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'journal_entries', { loadPermissions })]);
      const own = ['store:accounting:journal_entries:create', 'store:accounting:journal_entries:post'];
      const load = async (granted: string[], prefix: string) => {
        env.perms.granted = granted;
        const { tables, job } = await setupRun(h, h.a, [{ target: 'journal_entries', movement: 'journal_entry', rows: skus(prefix, 1) }]);
        await env.runner.execute(job, JOB);
        const [row] = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE table_id = $1`, tables[0]);
        return row.errors ?? [];
      };
      expect(await load(own, 'SH')).toEqual([expect.objectContaining({ http_status: 403 })]);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'SH-%'`)).toBe(0);
      expect(loadPermissions).toHaveBeenCalledWith({ organization_id: h.a.organization_id, store_id: h.a.store_id });
      expect(await load([...own, pair], 'OK')).toEqual([]);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'OK-%'`)).toBe(1);
    });
  });

  it('sin permiso para ninguna tabla nada se aplica: failed (apply_nothing_applied), sin completed_at', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      env.perms.granted = ['store:customers:create'];
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 2) }]);
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'failed', failure_code: 'apply_nothing_applied', completed_at: null, undo_until: null });
    });
  });

  it('dos tiendas: creada en una tabla y re-preciada en otra del mismo run → un solo ítem created con el after del último estado', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      // Store B has the same SKU: it must stay untouched.
      await h.tx.$executeRawUnsafe(`INSERT INTO spec_widgets (store_id, sku, price) VALUES ($1, 'SKU-1', 5)`, h.b.store_id);
      const { run, job } = await setupRun(h, h.a, [
        { target: 'products', movement: 'create', rows: [{ sku: 'SKU-1', price: '100' }] },
        { target: 'products', movement: 'price_update', rows: [{ sku: 'SKU-1', price: '99', action: 'update' }] },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const all = await items(h, run.id);
      expect(all).toHaveLength(1);
      const [item] = all;
      expect(item.action).toBe('created');
      expect(item.before).toBeNull();
      expect(item.normalized_row.map((r: any) => r.row_ref)).toHaveLength(2);
      expect(item.after.price).toBe('99');
      expect(item.after_hash).toBe(computeImportAfterHash(item.after, Object.keys(item.after)));
      // Both effects hang from the merged item.
      expect(await count(h, 'import_run_effects WHERE item_id = $1::bigint', item.id)).toBe(2);
      const [b] = await h.tx.$queryRawUnsafe<any[]>(`SELECT price::text AS price FROM spec_widgets WHERE store_id = $1`, h.b.store_id);
      expect(b.price).toBe('5');
    });
  });

  it('dos tiendas: un existing_id de la tienda B aplicado desde la tienda A → not_found y 0 escrituras en B', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      const [foreign] = await h.tx.$queryRawUnsafe<{ id: number }[]>(
        `INSERT INTO spec_widgets (store_id, sku, price) VALUES ($1, 'B-1', 5) RETURNING id`,
        h.b.store_id,
      );
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'products', movement: 'update', rows: [{ sku: 'B-1', price: '1', action: 'update', existing_id: foreign.id }] },
      ]);
      await env.runner.execute(job, JOB);
      const [b] = await h.tx.$queryRawUnsafe<any[]>(`SELECT price::text AS price, updated_at FROM spec_widgets WHERE id = $1`, foreign.id);
      expect(b.price).toBe('5');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(0);
      const [row] = await h.tx.$queryRawUnsafe<any[]>(`SELECT status, errors FROM import_staging_rows WHERE table_id = $1`, tables[0]);
      expect(row.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'not_found' })]));
      expect(await count(h, 'import_run_items WHERE store_id = $1', h.b.store_id)).toBe(0);
    });
  });

  it('after_hash solo con las columnas importadas: un cambio de stock posterior no lo altera', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: [{ sku: 'S-1', price: '10' }] }]);
      await env.runner.execute(job, JOB);
      const [item] = await items(h, run.id);
      expect(Object.keys(item.after).sort()).toEqual(['name', 'price', 'sku']);
      // A later sale moves stock and updated_at only.
      await h.tx.$executeRawUnsafe(
        `UPDATE spec_widgets SET stock_quantity = stock_quantity - 3, updated_at = now() + interval '1 hour' WHERE id = $1`,
        item.entity_id,
      );
      const [current] = await h.tx.$queryRawUnsafe<any[]>(
        `SELECT sku, name, price::text AS price, stock_quantity FROM spec_widgets WHERE id = $1`,
        item.entity_id,
      );
      expect(computeImportAfterHash(current, Object.keys(item.after))).toBe(item.after_hash);
    });
  });

  it('ítem único bajo reintento: una página con error transitorio se reintenta y no duplica ítems ni escrituras', async () => {
    await withTwoStores(async (h) => {
      let failures = 0;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          onPage: async (_rows, ctx) => {
            // Write something, THEN fail like a serialization conflict.
            if (failures < 2) {
              failures += 1;
              await ctx.tx.$executeRawUnsafe(`INSERT INTO spec_widgets (store_id, sku) VALUES ($1, 'GHOST')`, ctx.snapshot.store_id);
              throw Object.assign(new Error('could not serialize access'), { code: 'P2034' });
            }
          },
        }),
      ]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('R', 3) }]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(failures).toBe(2);
      expect(await count(h, `spec_widgets WHERE sku = 'GHOST'`)).toBe(0);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'R-%'`)).toBe(3);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(3);
      // Backoff of §13.4 on the fake clock (no real wait).
      expect(env.clock.now()).toBeGreaterThanOrEqual(new FakeClock().now() + 2000 + 4000);
    });
  });

  it('un handler que lanza ImportApprovalRequiredError deja el run en needs_input/approval, conserva el cursor y suelta los locks; al aprobarse termina', async () => {
    await withTwoStores(async (h) => {
      let pending = true;
      const seen: boolean[] = [];
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products'),
        widgetHandler(e, 'inventory_adjustments', {
          onPage: (_rows, ctx) => {
            seen.push(ctx.options.approval);
            if (pending) throw new ImportApprovalRequiredError('pending', 3, 1, 9);
          },
        }),
      ]);
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 2) },
        { target: 'inventory_adjustments', movement: 'stock_count', rows: skus('A', 3) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('needs_input');
      let row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'needs_input', needs_input_reason: 'approval' });
      expect(row.error_detail.approval).toMatchObject({ table_id: String(tables[1]), required: 3, approved: 1, pending: 2 });
      // The rows held back by the approval (the page that threw).
      const held = await h.tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id::text AS id FROM import_staging_rows WHERE table_id = $1 ORDER BY id`,
        tables[1],
      );
      expect(row.error_detail.approval.row_ids).toEqual(held.map((r) => r.id));
      expect(await count(h, `spec_widgets WHERE sku LIKE 'A-%'`)).toBe(0);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'P-%'`)).toBe(2);
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products', 'inventory_adjustments'] }]));
      const [productsTable] = await h.tx.$queryRawUnsafe<any[]>(`SELECT apply_cursor FROM import_tables WHERE id = $1`, tables[0]);
      expect(productsTable.apply_cursor).toMatchObject({ pages_done: 1 });

      // Approved («Revisar aprobaciones» / reconciler): needs_input → queued + new job.
      pending = false;
      await h.tx.$executeRawUnsafe(
        `UPDATE import_runs SET status = 'queued', needs_input_reason = NULL, apply_job_id = 'import-apply-spec-r2' WHERE id = $1`,
        run.id,
      );
      expect(await env.runner.execute({ ...job, kind: 'continue' }, 'import-apply-spec-r2')).toBe('completed');
      // Only the table that waited retries with options.approval.
      expect(seen).toEqual([false, true]);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'P-%'`)).toBe(2);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'A-%'`)).toBe(3);
      row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      expect(row.error_detail?.approval).toBeUndefined();
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(5);
    });
  });

  it('una rechazada, una pendiente y una aprobada en la misma página: queda 1 pendiente, no 2 (u5-51)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'inventory_adjustments', {
          onPage: () => {
            // A target that says how many it asked for and not how many wait.
            throw Object.assign(new ImportApprovalRequiredError('pending', 3, 1, 9), { rejected: 1, pending: undefined });
          },
        }),
      ]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'inventory_adjustments', movement: 'stock_count', rows: skus('A', 3) }]);
      expect(await env.runner.execute(job, JOB)).toBe('needs_input');
      expect((await runRow(h, run.id)).error_detail.approval).toMatchObject({ required: 3, approved: 1, pending: 1 });
    });
  });

  it('requestApprovals con solicitudes pendientes (SP21) → needs_input/approval antes de escribir la tabla', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'inventory_adjustments', {
          requestApprovals: async (rows) => {
            throw new ImportApprovalRequiredError('pending', rows.length, 0, 4);
          },
        }),
      ]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'inventory_adjustments', movement: 'stock_count', rows: skus('A', 2) }]);
      expect(await env.runner.execute(job, JOB)).toBe('needs_input');
      expect(env.order).toEqual([]);
      const row = await runRow(h, run.id);
      expect(row.error_detail.approval).toMatchObject({ required: 2, pending: 2 });
      // Nothing applied yet: no completed_at, no undo window.
      expect(row.completed_at).toBeNull();
    });
  });

  it('reloj simulado: a los 55 min el job se encadena sin pasar por queued ni soltar los locks, y termina completed', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', { onPage: () => envRef?.clock.advance(30 * 60_000) }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('L', 250) }]);
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);

      expect(await env.runner.execute(job, JOB)).toBe('chained');
      let row = await runRow(h, run.id);
      // Same job, same owner: the processor moves it back to the queue.
      expect(row.status).toBe('applying');
      expect(row.apply_job_id).toBe(JOB);
      for (const key of keys) expect(await env.redis.get(key)).toBe(importLockValue(run.public_id));
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(200);
      // A stale job of the run never writes (entrance barrier).
      expect(await env.runner.execute(job, 'import-apply-otro')).toBe('skipped');

      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('completed');
      row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(250);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'L-%'`)).toBe(250);
      await allLocksFree(env, keys);
    });
  });

  it('tope por destino: páginas de grupos completos, sin partir uno ni saltarse filas al cortar entre páginas', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const pages: string[][] = [];
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          maxRowsPerPage: 3,
          onPage: (page) => {
            pages.push(page.map((r) => String(r.data.sku).replace('G-', '')));
            if (envRef) envRef.signals.shutdown = pages.length === 2;
          },
        }),
      ]);
      envRef = env;
      const { run, tables, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('G', 10) }]);
      // Groups: {1,4} (apart), {2}, {3}, {5,6,7,8} (bigger than the page), {9}, {10}; row 1 already failed.
      const group = (key: string, ...numbers: number[]) =>
        h.tx.$executeRawUnsafe(
          `UPDATE import_staging_rows SET group_key = $1 WHERE table_id = $2 AND row_number = ANY($3::int[])`,
          key,
          tables[0],
          numbers,
        );
      await group('head-1', 1, 4);
      await group('head-5', 5, 6, 7, 8);
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET status = 'error' WHERE table_id = $1 AND row_number = 1`, tables[0]);

      expect(await env.runner.execute(job, JOB)).toBe('chained');
      expect(pages).toEqual([['2', '3', '4'], ['5', '6', '7', '8']]);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(7);

      env.signals.shutdown = false;
      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('completed');
      expect(pages.slice(2)).toEqual([['9', '10']]);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(9);
      // The bar of the resumed load counts the rows of the groups already applied.
      const apply = (await runRow(h, run.id)).stage_progress.find((s: any) => s.stage === 'apply');
      expect(apply).toMatchObject({ done: 9, total: 9 });
      // And so do the figures of its module.
      expect(apply.modules).toEqual([{ target: 'products', state: 'loading', written: 9, errors: 0 }]);
    });
  });

  it('SIGTERM a mitad de la carga: termina la página, se encadena y el run termina completed con un ítem por registro', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      let pages = 0;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          onPage: () => {
            pages += 1;
            if (pages === 1 && envRef) envRef.signals.shutdown = true;
          },
        }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('T', 230) }]);
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      expect((await runRow(h, run.id)).status).toBe('applying');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(100);

      // The new worker (no SIGTERM) takes the same job again.
      env.signals.shutdown = false;
      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('completed');
      const row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(230);
      expect(await count(h, `(SELECT entity_id FROM import_run_items WHERE run_id = $1 GROUP BY entity_id HAVING count(*) > 1) d`, run.id)).toBe(0);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'T-%'`)).toBe(230);
    });
  });

  it('con una carga vieja de productos activa el run queda «En cola»; con el run cargando, la carga vieja no obtiene el lock', async () => {
    await withTwoStores(async (h) => {
      const legacyDuringLoad: unknown[] = [];
      let envRef: Env | null = null;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          onPage: async () => {
            legacyDuringLoad.push(await envRef?.legacy.acquire(h.a.store_id, 'products', 4242));
          },
        }),
        widgetHandler(e, 'inventory_adjustments'),
      ]);
      envRef = env;
      await env.legacy.acquire(h.a.store_id, 'products', 42);
      const products = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 2) }]);
      expect(await env.runner.execute(products.job, JOB)).toBe('queued');
      const row = await runRow(h, products.run.id);
      expect(row.status).toBe('queued');
      expect(row.stage_progress.find((s: any) => s.stage === 'apply')?.message).toBe(
        `En cola · intento 1 de ${IMPORT_LIMITS.queuedMaxAttempts}`,
      );
      expect(await env.redis.get(importApplyLockKey(h.a.store_id))).toBeNull();

      // A count run (inventory adjustments) also waits for the products job.
      const count2 = await setupRun(h, h.a, [{ target: 'inventory_adjustments', movement: 'stock_count', rows: skus('A', 1) }], { apply_job_id: 'import-apply-spec-l2' });
      expect(await env.runner.execute(count2.job, 'import-apply-spec-l2')).toBe('queued');
      expect((await runRow(h, count2.run.id)).status).toBe('queued');

      // The legacy job ends; the products run loads and blocks the legacy path.
      await env.legacy.release(h.a.store_id, 'products', 42);
      expect(await env.runner.execute({ ...products.job, queued_attempts: 1 }, JOB)).toBe('completed');
      expect(legacyDuringLoad).toEqual([{ acquired: false, holder: null }]);
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'products'))).toBeNull();
    });
  });

  it('agotados los intentos en cola el run vuelve a ready con «Otra carga sigue activa»', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      await env.legacy.acquire(h.a.store_id, 'products', 42);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      expect(await env.runner.execute({ ...job, queued_attempts: IMPORT_LIMITS.queuedMaxAttempts - 1 }, JOB)).toBe('ready');
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'ready', completed_at: null });
      expect(row.error_detail).toMatchObject({ code: 'lock_wait_exhausted', message: 'Otra carga sigue activa' });
    });
  });

  it('«Continuar» retoma su propio lock y sigue desde apply_cursor (continuación: completed_at no cambia)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      const firstDone = new Date(Date.UTC(2026, 11, 13, 10, 0, 0));
      const { run, tables, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('K', 3) }], {
        completed_at: firstDone,
        undo_until: importUndoUntil(firstDone),
        apply_job_id: 'import-apply-spec-r1',
      });
      // Row 1 was applied by the first load (cursor after it).
      const [first] = await h.tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id::text AS id FROM import_staging_rows WHERE table_id = $1 ORDER BY id LIMIT 1`,
        tables[0],
      );
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET status = 'applying', apply_cursor = $1::jsonb WHERE id = $2`,
        JSON.stringify({ last_row_id: first.id, pages_done: 1, pages_seen: 1 }),
        tables[0],
      );
      // Its own lock is still there (value import:<public_id>).
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);
      await env.locks.acquireAll(run.public_id, keys);
      expect(await env.runner.execute({ ...job, kind: 'continue' }, 'import-apply-spec-r1')).toBe('completed');
      expect(await count(h, `spec_widgets WHERE sku LIKE 'K-%'`)).toBe(2);
      const row = await runRow(h, run.id);
      expect(row.status).toBe('completed');
      expect(new Date(row.completed_at).getTime()).toBe(firstDone.getTime());
      // Progress over the whole run: the row of the first load counts as processed.
      const apply = (row.stage_progress as any[]).find((p) => p.stage === 'apply');
      expect(apply).toMatchObject({ done: 3, total: 3 });
      await allLocksFree(env, keys);
    });
  });

  it('run de organización: tiendas A y C, job viejo de ajustes en C → queued sin ninguna llave de A; sin locks ajenos toma A y C', async () => {
    await withTwoStores(async (h) => {
      const held: (string | null)[][] = [];
      let envRef: Env | null = null;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'org_inventory_adjustments', {
          affectedStoreIds: async () => [h.c.store_id, h.a.store_id],
          onPage: async () => {
            const keys = envRef!.locks.keysFor(
              [
                { store_id: h.a.store_id, targets: ['org_inventory_adjustments'] },
                { store_id: h.c.store_id, targets: ['org_inventory_adjustments'] },
              ],
              h.a.organization_id,
            );
            held.push(await Promise.all(keys.map((k) => envRef!.redis.get(k))));
          },
        }),
      ]);
      envRef = env;
      await env.legacy.acquire(h.c.store_id, 'inventory_adjustments', 77);
      const { run, job } = await setupRun(
        h,
        h.a,
        [{ target: 'org_inventory_adjustments', movement: 'stock_adjustment', rows: skus('O', 2) }],
        { context: { module: 'org_inventory_adjustments', scope: 'organization' } },
      );
      expect(await env.runner.execute(job, JOB)).toBe('queued');
      for (const key of env.locks.keysFor([{ store_id: h.a.store_id, targets: ['org_inventory_adjustments'] }])) {
        expect(await env.redis.get(key)).toBeNull();
      }
      await env.legacy.release(h.c.store_id, 'inventory_adjustments', 77);
      expect(await env.runner.execute({ ...job, queued_attempts: 1 }, JOB)).toBe('completed');
      expect(held).toHaveLength(1);
      // 3 keys per store + the organization key of the central warehouse.
      expect(held[0]).toHaveLength(7);
      expect(held[0].every((v) => v === importLockValue(run.public_id))).toBe(true);
      expect(await env.redis.get(bulkJobLockKey(h.c.store_id, 'inventory_adjustments'))).toBeNull();
      expect(await env.redis.get(importApplyOrgLockKey(h.a.organization_id))).toBeNull();
    });
  });

  it('encadenado con dos tablas: conserva la llave de la tabla ya aplicada y al terminar no queda ninguna llave del run', async () => {
    await withTwoStores(async (h) => {
      let envRef: Env | null = null;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products'),
        widgetHandler(e, 'customers', { onPage: () => envRef?.clock.advance(60 * 60_000) }),
      ]);
      envRef = env;
      const { run, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 2) },
        { target: 'customers', rows: skus('C', 2) },
      ]);
      const customersKey = bulkJobLockKey(h.a.store_id, 'customers');
      // customers loads first (§5.4); the chain happens before products.
      expect(await env.runner.execute(job, JOB)).toBe('chained');
      expect(await env.redis.get(customersKey)).toBe(importLockValue(run.public_id));

      expect(await env.runner.execute({ ...job, kind: 'chain' }, JOB)).toBe('completed');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(4);
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products', 'customers'] }]));
      expect(await env.locks.heldKeys(run.public_id)).toEqual([]);
    });
  });

  it('un job que pierde el run a mitad de la carga deshace su página, no escribe más y no suelta los locks del nuevo dueño', async () => {
    await withTwoStores(async (h) => {
      let pages = 0;
      let runId = 0;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          onPage: async () => {
            pages += 1;
            // The reconciler left it partial and «Continuar» gave it to another job.
            if (pages === 1) {
              await h.tx.$executeRawUnsafe(`UPDATE import_runs SET apply_job_id = 'import-apply-spec-r9' WHERE id = $1`, runId);
            }
          },
        }),
      ]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('W', 250) }]);
      runId = run.id;
      const keys = env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]);
      expect(await env.runner.execute(job, JOB)).toBe('skipped');
      expect(pages).toBe(1);
      // The first page committed before the owner changed; the second never wrote.
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(100);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'W-%'`)).toBe(100);
      const row = await runRow(h, run.id);
      expect(row).toMatchObject({ status: 'applying', apply_job_id: 'import-apply-spec-r9' });
      for (const key of keys) expect(await env.redis.get(key)).toBe(importLockValue(run.public_id));
    });
  });

  it('price_set desde una tabla de otro destino se fusiona en el ítem created del producto con su after', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => {
        const prices = widgetHandler(e, 'price_tier_overrides');
        prices.applyPage = async (rows: ImportStagingRow[], ctx: ApplyCtx) => {
          const out: ImportApplyRowResult[] = [];
          for (const row of rows) {
            const data = row.data as { sku: string; price?: string };
            const [found] = await ctx.tx.$queryRawUnsafe<{ id: number }[]>(
              `UPDATE spec_widgets SET price = $1::numeric WHERE sku = $2 AND store_id = $3 RETURNING id`,
              data.price ?? '0',
              data.sku,
              ctx.snapshot.store_id,
            );
            out.push({ row_id: BigInt(row.id), status: 'updated', entity: 'products', entity_id: found.id, item_action: 'price_set' });
          }
          return out;
        };
        // Its own reader must not be used for a product's after.
        prices.captureAfter = async () => {
          throw new Error('captureAfter of the wrong target');
        };
        return [widgetHandler(e, 'products'), prices];
      });
      const { run, job } = await setupRun(h, h.a, [
        { target: 'products', rows: [{ sku: 'X-1', price: '100' }] },
        { target: 'price_tier_overrides', rows: [{ sku: 'X-1', price: '77', action: 'update' }] },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const all = await items(h, run.id);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ action: 'created', entity: 'products' });
      expect(all[0].after.price).toBe('77');
      expect(all[0].after_hash).toBe(computeImportAfterHash(all[0].after, Object.keys(all[0].after)));
      expect(all[0].normalized_row).toHaveLength(2);
    });
  });

  it('«Continuar»: el registro que creó la página cortada queda «created» aunque otra fila de la página lo cambie; el que ya existía, «updated» (u5-32)', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => {
        const widgets: any = widgetHandler(e, 'products', { undo: 'best_effort' });
        // What a target answers for the record its cut page had already saved.
        widgets.adoptCreated = async ({ unmatched }: any, ctx: ApplyCtx) => {
          const out = new Map();
          for (const row of unmatched) {
            const [found] = await ctx.tx.$queryRawUnsafe<{ id: number }[]>('SELECT id FROM spec_widgets WHERE sku = $1 AND store_id = $2', row.data.sku, ctx.snapshot.store_id);
            if (found) out.set(row.id, { row_id: BigInt(row.id), status: 'created', entity_id: found.id });
          }
          return out;
        };
        return [widgets];
      });
      const saved = await h.tx.$queryRawUnsafe<{ id: number }[]>(
        `INSERT INTO spec_widgets (store_id, sku, name, price) VALUES ($1, 'CUT-1', 'CUT-1', 100), ($1, 'OLD-1', 'OLD-1', 50) RETURNING id`, h.a.store_id,
      );
      const [cut, old] = saved.map((w) => w.id);
      const { run, tables, job } = await setupRun(h, h.a, [
        {
          target: 'products',
          rows: [
            { sku: 'CUT-1', price: '100' },
            { sku: 'CUT-1', price: '77', action: 'update', existing_id: cut },
            { sku: 'OLD-1', price: '60', action: 'update', existing_id: old },
          ],
        },
      ]);
      const [first] = await h.tx.import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
      await h.tx.import_tables.update({
        where: { id: BigInt(tables[0]) },
        data: { page_mark: { last_row_id: null, at: [new Date().toISOString()], missing: [Number(first.id)], keyless: [] } },
      });
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      const all = await items(h, run.id);
      expect(all.map((i) => [i.entity_id, i.action, i.normalized_row.length]).sort()).toEqual([[cut, 'created', 2], [old, 'updated', 1]].sort());
      const created = all.find((i) => i.entity_id === cut);
      expect([created.before, created.after.price]).toEqual([null, '77']);
      expect(all.find((i) => i.entity_id === old).before.price).toBe('50');
      expect((await runRow(h, run.id)).counters).toMatchObject({ created: 1, updated: 2, errors: 0 });
    });
  });

  it('run de organización: sin «Cargar» en la tienda C afectada → 403 para la tabla y nada escrito', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'org_inventory_adjustments', { affectedStoreIds: async () => [h.c.store_id] }),
      ]);
      // Full permissions where the run was opened (A), none in C.
      env.perms.byStore.set(h.c.store_id, ['store:customers:create']);
      const { run, tables, job } = await setupRun(
        h,
        h.a,
        [{ target: 'org_inventory_adjustments', movement: 'stock_adjustment', rows: skus('O', 2) }],
        { context: { module: 'org_inventory_adjustments', scope: 'organization' } },
      );
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      expect(env.order).toEqual([]);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'O-%'`)).toBe(0);
      const rows = await h.tx.$queryRawUnsafe<any[]>(`SELECT status, errors FROM import_staging_rows WHERE table_id = $1`, tables[0]);
      for (const r of rows) {
        expect(r.errors).toEqual(expect.arrayContaining([expect.objectContaining({ http_status: 403 })]));
      }
      expect((await runRow(h, run.id)).status).toBe('failed');
    });
  });

  it('run de organización: un handler que declara una tienda de otra organización → 403, sin tomar sus llaves', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'org_inventory_adjustments', { affectedStoreIds: async () => [h.b.store_id] }),
      ]);
      // A legacy job in B: if the runner tried to lock B it would stay queued.
      await env.legacy.acquire(h.b.store_id, 'inventory_adjustments', 77);
      const { tables, job } = await setupRun(
        h,
        h.a,
        [{ target: 'org_inventory_adjustments', movement: 'stock_adjustment', rows: skus('O', 2) }],
        { context: { module: 'org_inventory_adjustments', scope: 'organization' } },
      );
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      expect(env.order).toEqual([]);
      expect(await env.redis.get(bulkJobLockKey(h.b.store_id, 'inventory_adjustments'))).toBe('77');
      const rows = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE table_id = $1`, tables[0]);
      for (const r of rows) {
        expect(r.errors).toEqual(expect.arrayContaining([expect.objectContaining({ http_status: 403 })]));
      }
    });
  });

  it('un error del propio runner (SQL de ítems/efectos) es infraestructura: apply_infra, sin marcar filas ni escribir', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => {
        const handler = widgetHandler(e, 'products');
        const apply = handler.applyPage.bind(handler);
        // ref_table is VARCHAR(40): the runner's INSERT of effects fails in the database.
        handler.applyPage = async (rows, ctx) =>
          ((await apply(rows, ctx)) as ImportApplyRowResult[]).map((r) => ({
            ...r,
            effects: [{ kind: 'relation_link', ref_table: 'x'.repeat(60), ref_id: r.entity_id ?? null }],
          })) as any;
        return [handler];
      });
      const { run, tables, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 2) }]);
      expect(await env.runner.execute(job, JOB)).toBe('ready');
      const row = await runRow(h, run.id);
      expect(row.error_detail).toMatchObject({ code: 'apply_infra' });
      expect(await count(h, `spec_widgets WHERE sku LIKE 'P-%'`)).toBe(0);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(0);
      expect(await count(h, `import_staging_rows WHERE table_id = $1 AND status = 'error'`, tables[0])).toBe(0);
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]));
    });
  });

  it('una página que el writer rechaza entera sí es dato: sus filas reciben el error y la carga sigue', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'customers', {
          onPage: () => {
            throw new Error('writer rejected the page');
          },
        }),
        widgetHandler(e, 'products'),
      ]);
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'customers', rows: skus('C', 2) },
        { target: 'products', rows: skus('P', 2) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await count(h, `import_staging_rows WHERE table_id = $1 AND status = 'error'`, tables[0])).toBe(2);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(2);
    });
  });

  it('aprobación rechazada: las filas muestran «La aprobación de estas filas fue rechazada.» (409), no un error genérico', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'inventory_adjustments', {
          onPage: () => {
            throw new ImportApprovalRequiredError('rejected', 2, 0, 9);
          },
        }),
      ]);
      const { tables, job } = await setupRun(h, h.a, [{ target: 'inventory_adjustments', movement: 'stock_count', rows: skus('A', 2) }]);
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      const rows = await h.tx.$queryRawUnsafe<any[]>(`SELECT errors FROM import_staging_rows WHERE table_id = $1`, tables[0]);
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.errors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'WORKFLOW_APPROVAL_REJECTED', http_status: 409, message: 'La aprobación de estas filas fue rechazada.' }),
          ]),
        );
      }
      expect(await count(h, `spec_widgets WHERE sku LIKE 'A-%'`)).toBe(0);
    });
  });

  it('si la base falla entre tomar los locks y reclamar el run, suelta las llaves y el run sigue en cola', async () => {
    await withTwoStores(async (h) => {
      class FailingClaim extends ImportApplyRepository {
        override async claimApplying(): Promise<boolean> {
          throw new Error('Connection terminated unexpectedly');
        }
      }
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')], { repo: new FailingClaim() });
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      await expect(env.runner.execute(job, JOB)).rejects.toThrow('Connection terminated');
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]));
      expect(await env.locks.heldKeys(run.public_id)).toEqual([]);
      expect((await runRow(h, run.id)).status).toBe('queued');
      // The legacy upload of products is not blocked.
      expect((await env.legacy.acquire(h.a.store_id, 'products', 5)).acquired).toBe(true);
    });
  });

  it('etapa 10: al completar, la caché de mapeos aprende las tablas aplicadas (rememberConfirmed)', async () => {
    await withTwoStores(async (h) => {
      const cascade = { rememberConfirmed: jest.fn(async () => undefined) };
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')], { cascade });
      const { run, tables, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      await h.tx.$executeRawUnsafe(`UPDATE import_sources SET format_class = 'sheet' WHERE run_id = $1`, run.id);
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET column_map = $1::jsonb WHERE id = $2`,
        JSON.stringify([
          { column_index: 0, header: 'Código', field: 'sku' },
          { column_index: 1, header: 'Precio', field: 'price' },
        ]),
        tables[0],
      );
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(cascade.rememberConfirmed).toHaveBeenCalledTimes(1);
      expect(cascade.rememberConfirmed).toHaveBeenCalledWith({
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        tables: [
          {
            headers: ['Código', 'Precio'],
            format: 'sheet',
            target_key: 'products',
            movement: null,
            column_map: [
              { column_index: 0, field: 'sku' },
              { column_index: 1, field: 'price' },
            ],
          },
        ],
      });
    });
  });

  it('etapa 10: una tabla a la que la retención ya quitó los encabezados (u2-11) no enseña nada a la caché', async () => {
    await withTwoStores(async (h) => {
      const cascade = { rememberConfirmed: jest.fn(async () => undefined) };
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')], { cascade });
      const { run, tables, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      await h.tx.$executeRawUnsafe(`UPDATE import_sources SET format_class = 'sheet' WHERE run_id = $1`, run.id);
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET column_map = '[{"column_index": 0, "field": "sku"}]'::jsonb WHERE id = $1`,
        tables[0],
      );
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(cascade.rememberConfirmed).not.toHaveBeenCalled();
    });
  });

  it('barrera de entrada: un job que no es dueño del run no escribe', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      expect(await env.runner.execute(job, 'import-apply-otro')).toBe('skipped');
      expect((await runRow(h, run.id)).status).toBe('queued');
      expect(env.order).toEqual([]);
    });
  });
  it('tabla contable de varias páginas: la barrera de dueño dentro de la transacción solo lee; el latido se escribe fuera (§13.4)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportApplyRepository();
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'chart_of_accounts', { atomicity: 'table' })], { repo });
      // Depth of the business transactions the runner opens.
      const txs = (env.runner as any).tx as SavepointTransactions;
      let depth = 0;
      const run0 = txs.run.bind(txs);
      jest.spyOn(txs, 'run').mockImplementation(async (fn: any, options: any) => {
        depth += 1;
        try {
          return await run0(fn, options);
        } finally {
          depth -= 1;
        }
      });
      const touchesInTx: number[] = [];
      const ownerReadsInTx: number[] = [];
      const touch0 = repo.touch.bind(repo);
      jest.spyOn(repo, 'touch').mockImplementation(async (...args: Parameters<ImportApplyRepository['touch']>) => {
        if (depth > 0) touchesInTx.push(depth);
        return touch0(...args);
      });
      const isOwner0 = repo.isOwner.bind(repo);
      jest.spyOn(repo, 'isOwner').mockImplementation(async (...args: Parameters<ImportApplyRepository['isOwner']>) => {
        if (depth > 0) ownerReadsInTx.push(depth);
        return isOwner0(...args);
      });
      const { run, job } = await setupRun(h, h.a, [{ target: 'chart_of_accounts', movement: 'chart_upsert', rows: skus('PUC', 230) }]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      // No write on import_runs inside the long transaction: the row is never
      // locked, so the heartbeat timer (own connection) is never blocked.
      expect(touchesInTx).toEqual([]);
      // 3 pages + the last barrier right before the commit of the table.
      expect(ownerReadsInTx.length).toBeGreaterThanOrEqual(4);
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(230);
    });
  });

  it('un job que perdió el run (reconciliador) no vuelve a tomar las llaves que se soltaron', async () => {
    await withTwoStores(async (h) => {
      let pages = 0;
      let publicId = '';
      let runId = 0;
      const env0: { locks?: ImportApplyLockService } = {};
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'products', {
          onPage: async () => {
            pages += 1;
            if (pages === 1) {
              // u2-07 in the same pass: partial (interrupted) + releaseAllForRun.
              await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'partial', apply_job_id = NULL WHERE id = $1`, runId);
              await env0.locks!.releaseAllForRun(publicId, { store_ids: [h.a.store_id] });
            }
          },
        }),
      ]);
      env0.locks = env.locks;
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('W', 150) }]);
      runId = run.id;
      publicId = run.public_id;
      expect(await env.runner.execute(job, JOB)).toBe('skipped');
      expect(pages).toBe(1);
      await allLocksFree(env, env.locks.keysFor([{ store_id: h.a.store_id, targets: ['products'] }]));
      expect(await env.locks.heldKeys(run.public_id)).toEqual([]);
    });
  });

  it("un writer exacto de una tabla contable que lanza es dato: la tabla queda failed con todas sus filas marcadas y el run sigue", async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'chart_of_accounts', {
          atomicity: 'table',
          onPage: () => {
            throw new Error('El balance supera el máximo de un asiento');
          },
        }),
        widgetHandler(e, 'products'),
      ]);
      const { run, tables, job } = await setupRun(h, h.a, [
        { target: 'chart_of_accounts', movement: 'chart_upsert', rows: skus('PUC', 3) },
        { target: 'products', rows: skus('P', 2) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await count(h, `import_staging_rows WHERE table_id = $1 AND status = 'error'`, tables[0])).toBe(3);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'PUC-%'`)).toBe(0);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'P-%'`)).toBe(2);
      expect((await runRow(h, run.id)).counters).toMatchObject({ created: 2, errors: 3 });
    });
  });

  it('aprobación rechazada en una tabla contable de varias páginas: todas sus filas quedan con el 409, no solo la última página', async () => {
    await withTwoStores(async (h) => {
      let pages = 0;
      const env = await makeEnv(h, (e) => [
        widgetHandler(e, 'chart_of_accounts', {
          atomicity: 'table',
          onPage: () => {
            pages += 1;
            if (pages === 2) throw new ImportApprovalRequiredError('rejected', 150, 0, 9);
          },
        }),
      ]);
      const { tables, job } = await setupRun(h, h.a, [{ target: 'chart_of_accounts', movement: 'chart_upsert', rows: skus('PUC', 150) }]);
      expect(await env.runner.execute(job, JOB)).toBe('failed');
      expect(await count(h, `import_staging_rows WHERE table_id = $1 AND errors @> '[{"code":"WORKFLOW_APPROVAL_REJECTED"}]'`, tables[0])).toBe(150);
      expect(await count(h, `spec_widgets WHERE sku LIKE 'PUC-%'`)).toBe(0);
    });
  });

  it('las llaves solo cubren tablas que se van a escribir: una tabla sin handler no deja el run en cola por su carga vieja', async () => {
    await withTwoStores(async (h) => {
      // `customers` has no handler: it ends «todavía no se puede cargar».
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products')]);
      await env.legacy.acquire(h.a.store_id, 'customers', 55);
      const { run, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 2) },
        { target: 'customers', rows: skus('C', 2) },
      ]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(await count(h, 'import_run_items WHERE run_id = $1', run.id)).toBe(2);
      expect(await env.redis.get(bulkJobLockKey(h.a.store_id, 'customers'))).toBe('55');
    });
  });

  it('orden total: una tabla sin apply_order (agregada después) va detrás de las ya ordenadas, sin importar su destino', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products'), widgetHandler(e, 'customers')]);
      const { tables, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 1) },
        { target: 'customers', rows: skus('C', 1) },
      ]);
      // products was already planned (order 1); customers came later.
      await h.tx.$executeRawUnsafe(`UPDATE import_tables SET apply_order = 1 WHERE id = $1`, tables[0]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(env.order).toEqual(['products', 'customers']);
      const plan = await h.tx.$queryRawUnsafe<any[]>(`SELECT id, apply_order FROM import_tables WHERE id = ANY($1::bigint[]) ORDER BY apply_order`, tables);
      expect(plan.map((t) => [Number(t.id), t.apply_order])).toEqual([
        [tables[0], 1],
        [tables[1], 2],
      ]);
    });
  });

  it('el contexto de la página trae source_module = importSourceModule(run.public_id)', async () => {
    await withTwoStores(async (h) => {
      const seen: string[] = [];
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products', { onPage: (_rows, ctx) => void seen.push(ctx.source_module) })]);
      const { run, job } = await setupRun(h, h.a, [{ target: 'products', rows: skus('P', 1) }]);
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      expect(seen).toEqual([importSourceModule(run.public_id)]);
    });
  });

  /**
   * u2-09 · S6 · R6 (§13.1). Como dueño que confirmó una importación, quiero
   * ver la carga avanzar tabla por tabla hasta «completada» sin recargar la
   * pantalla, y que otro usuario de mi tienda u otra tienda no reciban nada.
   */
  it('u2-09: el autor ve la carga avanzar por tabla y su final; otro usuario de la tienda y la otra tienda no reciben eventos', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, (e) => [widgetHandler(e, 'products'), widgetHandler(e, 'customers')]);
      const hub = new NotificationsSseService();
      const received: Record<string, any[]> = {};
      const listen = (key: string, subject: { subscribe: (fn: (e: any) => void) => unknown }) => {
        received[key] = [];
        subject.subscribe((event) => received[key].push(event));
      };
      listen('A:author', hub.getOrCreateForUser(h.a.store_id, h.a.user_id));
      listen('A:other', hub.getOrCreateForUser(h.a.store_id, h.a.user_id + 100_000));
      listen('A:store', hub.getOrCreate(h.a.store_id));
      listen('B:user', hub.getOrCreateForUser(h.b.store_id, h.b.user_id));
      listen('B:same-id', hub.getOrCreateForUser(h.b.store_id, h.a.user_id));
      listen('B:store', hub.getOrCreate(h.b.store_id));
      const runner = new ImportApplyRunner(
        new ImportApplyRepository(),
        env.locks,
        env.registry,
        new SavepointTransactions(h.tx),
        env.perms,
        env.signals,
        env.clock,
        undefined,
        new ImportProgressPublisher(hub, h.tx as any),
      );
      const { run, job } = await setupRun(h, h.a, [
        { target: 'products', rows: skus('P', 3) },
        { target: 'customers', rows: skus('C', 2) },
      ]);

      expect(await runner.execute(job, JOB)).toBe('completed');

      const author = received['A:author'].filter((e) => e.type === 'import.progress');
      expect(author.length).toBeGreaterThanOrEqual(3);
      expect(author.every((e) => e.public_id === run.public_id)).toBe(true);
      // the bar moves table by table in dependency order, with its target
      const loading = author.filter((e) => e.status === 'applying');
      expect(loading.map((e) => e.target)).toEqual(env.order);
      expect(env.order).toEqual(['customers', 'products']);
      expect(loading.every((e) => e.stage === 'apply' && e.message_key === 'imports.progress.apply')).toBe(true);
      expect(loading.at(-1).percent).toBe(100);
      // the end of the job reaches the author with the run's counters
      expect(author.at(-1)).toMatchObject({
        status: 'completed',
        percent: 100,
        eta_range: null,
        message_key: 'imports.status.completed',
        counters: { created: 5, errors: 0 },
      });
      for (const event of author) {
        expect(event).not.toHaveProperty('message');
        expect(event).not.toHaveProperty('id');
      }
      for (const key of ['A:other', 'A:store', 'B:user', 'B:same-id', 'B:store']) {
        expect(received[key]).toEqual([]);
      }
      // the last report the 5-second cadence held back is persisted (polling)
      const row = await runRow(h, run.id);
      expect(row.stage_progress.find((s: any) => s.stage === 'apply')).toMatchObject({ done: 5, total: 5, target: 'products' });
    });
  });
});
