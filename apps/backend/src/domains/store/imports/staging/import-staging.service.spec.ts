/* eslint-disable @typescript-eslint/no-explicit-any */
import { importArchivePayrollPermissions } from '../archive/import-archive-payroll';
// It reads the whole column with SQL, which the memory double does not speak: `products-measure.postgres.spec.ts` covers it.
jest.mock('./quantity-decimals', () => ({ ...jest.requireActual('./quantity-decimals'), quantityDecimals: async () => null }));

import { randomUUID } from 'crypto';
import { VendixHttpException } from '@common/errors';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { IMPORT_DEFERRED_KINDS, IMPORT_TARGET_PERMISSIONS, type FieldSpec } from '../contracts/imports-contract';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { isRereadablePage } from '../extract/document/reread-pages';
import { EXPENSE_DOCUMENT_ERASED_MESSAGE, ExpensesImportTarget } from '../adapters/expenses/expenses.import-target';
import { anonymousImportColumnMap } from '../cleanup/import-retention.service';
import { formatOptionLabels } from '../classify/cascade/format-ops';
import { IMPORT_CASCADE_NOTICES } from '../classify/cascade/target-labels';
import { rowsToLoad } from '../split/import-split-notice';
import { ImportSplitService } from '../split/import-split.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { ImportRunAccessService, STAGING_EDIT_LEASE_KEY, stagingEditLease } from './import-run-access.service';
import { ImportRunLifecycleService } from './import-run-lifecycle.service';
import { ImportRunViewService } from './import-run-view.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { ImportStagingWriterService } from './import-staging-writer.service';
import { ImportStagingService } from './import-staging.service';
import { ChartOfAccountsImportTarget } from '../adapters/accounting/chart-of-accounts.import-target';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeHandler,
  fakeRegistry,
  memoryPrisma,
} from './testing/staging-memory.double';

/**
 * u2-04 · staging and editable preview (§3.1 etapas 5–8, §4, §7.6, §11.1)
 * over in-memory doubles of Prisma and the raw-SQL repository. D20: no AI is
 * wired into any of these services — proven by the structural spec «ningún
 * servicio del staging ni el controlador dependen del motor de IA» (an AI
 * double that nothing injects would prove nothing).
 */

const ORG = 10;
const STORE_A = { store_id: 1, organization_id: ORG };
const STORE_B = { store_id: 2, organization_id: ORG };
/** «Cargar» (§5.5) of every target the fixtures load. */
const LOAD_PERMISSIONS = [
  ...new Set(
    (['products', 'chart_of_accounts', 'customers', 'suppliers', 'inventory_adjustments'] as const).flatMap((t) =>
      Object.values(IMPORT_TARGET_PERMISSIONS[t].load).flatMap((list) => [...(list ?? [])]),
    ),
  ),
];
const AUTHOR = { ...STORE_A, user_id: 100, permissions: ['store:imports:use', ...LOAD_PERMISSIONS] };
/** «Sí» to a question about the balances takes seeing the entries (u5-61). */
const BOOKS_READER = { ...AUTHOR, permissions: [...AUTHOR.permissions, 'store:accounting:journal_entries:read', 'organization:accounting:journal_entries:read'] };
const COLLEAGUE = { ...STORE_A, user_id: 200, permissions: ['store:imports:use', 'store:imports:read'] };
const AUTHOR_B = { ...STORE_B, user_id: 300 };

const field = (key: string, label: string, required = false, synonyms: string[] = []): FieldSpec => ({
  key,
  label,
  type: 'string',
  required,
  synonyms,
});

const products = fakeHandler({
  key: 'products',
  fields: [
    field('sku', 'SKU', true, ['sku', 'codigo', 'referencia']),
    field('name', 'Nombre', true, ['nombre', 'producto', 'nombre del producto']),
    { ...field('price', 'Precio', false, ['precio']), type: 'money' },
    field('category', 'Categoría', false, ['categoria']),
    field('quantity', 'Cantidad', false, ['cantidad', 'stock']),
    field('supplier', 'Proveedor', false, ['proveedor']),
  ],
  matchKeys: [['sku']],
  movements: ['create', 'update', 'upsert', 'price_update', 'initial_stock'],
  relations: [
    { field: 'category', target: 'categories', target_field: 'name', cardinality: 'many_to_one', on_missing: 'ask_create' },
    { field: 'supplier', target: 'suppliers', target_field: 'name', cardinality: 'many_to_one', on_missing: 'ask_create' },
  ],
  // Fixture rule: the full product sheets (they carry a price) need a category.
  rule: (row) =>
    row.data.price !== undefined && !String(row.data.category ?? '').trim()
      ? [{ code: 'category_empty', field: 'category', message: 'Categoría vacía', severity: 'error' }]
      : [],
});

const accounts = fakeHandler({
  key: 'chart_of_accounts',
  fields: [field('code', 'Código', true, ['codigo', 'cuenta']), field('name', 'Nombre', true, ['nombre'])],
  matchKeys: [['code']],
  movements: ['chart_upsert'],
});

// Customers: composite match key; `state` is the address «Departamento» (FieldSpec of the real adapter).
const customers = fakeHandler({
  key: 'customers',
  fields: [
    field('document_type', 'Tipo de documento', true, ['tipo de documento']),
    field('document_number', 'Número de documento', true, ['numero de documento']),
    field('first_name', 'Nombre', false, ['nombre']),
    field('state', 'Departamento', false, ['departamento']),
  ],
  matchKeys: [['document_type', 'document_number'], ['email']],
});

const suppliers = fakeHandler({
  key: 'suppliers',
  fields: [field('code', 'Código', true, ['codigo']), field('name', 'Nombre', true, ['nombre']), field('state', 'Estado', false, ['estado'])],
  matchKeys: [['code']],
});

const CUSTOMER_MAP = [
  { column_index: 0, header: 'Tipo de documento', field: 'document_type', decided_by: 'rule' },
  { column_index: 1, header: 'Número de documento', field: 'document_number', decided_by: 'rule' },
  { column_index: 2, header: 'Nombre', field: 'first_name', decided_by: 'rule' },
  { column_index: 3, header: 'Departamento', field: 'state', decided_by: 'rule' },
];

const SUPPLIER_MAP = [
  { column_index: 0, header: 'Código', field: 'code', decided_by: 'rule' },
  { column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' },
  { column_index: 2, header: 'Estado', field: 'state', decided_by: 'rule' },
];

/** Rows «Aplicar a todas» edits at a time. */
const BULK_PAGE = IMPORT_LIMITS.validatePageSize;

const PRODUCT_MAP = [
  { column_index: 0, header: 'SKU', field: 'sku', decided_by: 'rule' },
  { column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' },
  { column_index: 2, header: 'Precio', field: 'price', decided_by: 'rule' },
  { column_index: 3, header: 'Categoría', field: 'category', decided_by: 'rule' },
  { column_index: 4, header: 'Cantidad', field: 'quantity', decided_by: 'rule' },
];

function build(opts: { tokensCap?: number; handlers?: ReturnType<typeof fakeHandler>[] } = {}) {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  const repo = new MemoryStagingRepository(db);
  const registry = fakeRegistry(opts.handlers ?? [products, accounts, customers, suppliers]);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  const validation = new ImportStagingValidationService(prisma, repo as any, registry, decisions);
  // The real capabilities service over a pool double: the monthly window's cap decides `ai_plan_enabled`.
  const pool = {
    getStatus: jest.fn(async () => ({ windows: [{ key: 'month', tokens_cap: opts.tokensCap ?? 1000 }] })),
  };
  const capabilities = new ImportPlanCapabilitiesService(pool as any);
  const view = new ImportRunViewService(prisma, repo as any, registry, decisions, access, capabilities as any, undefined, undefined, undefined, undefined, undefined, validation);
  const staging = new ImportStagingService(prisma, repo as any, registry, access, view, validation, decisions);
  const writer = new ImportStagingWriterService(prisma, repo as any, access, validation, decisions);
  const queue = { add: jest.fn(async () => undefined) };
  const ingest = { presignUpload: jest.fn(), storeSmallSource: jest.fn(), copyVexAttachment: jest.fn() };
  const launcher = { launch: jest.fn(async () => undefined) };
  // The copy of the original (D21) has its own spec (`archive/`); here it always succeeds.
  const archive = { secure: jest.fn(async () => []), discardIfEnded: jest.fn(async () => undefined) };
  const lifecycle = new ImportRunLifecycleService(prisma, queue as any, access, view, decisions, ingest as any, launcher as any, archive as any);
  for (const h of [products, accounts, customers, suppliers]) h.validateRows.mockClear();
  return { db, prisma, repo, registry, access, decisions, validation, view, staging, writer, lifecycle, queue, launcher, capabilities, ingest };
}

type World = ReturnType<typeof build>;

let runNumber = 0;
function seedRun(w: World, owner: { store_id: number; organization_id: number; user_id: number }, data: Record<string, unknown> = {}) {
  const created = new Date();
  return w.db.insert('import_runs', {
    public_id: randomUUID(),
    store_id: owner.store_id,
    organization_id: owner.organization_id,
    user_id: owner.user_id,
    number: ++runNumber,
    origin: 'importer',
    status: 'analyzing',
    revision: 0,
    created_at: created,
    expires_at: new Date(created.getTime() + 24 * 3_600_000),
    confirmed_revision: null,
    completed_at: null,
    undo_until: null,
    close_reason: null,
    failure_code: null,
    split_group_id: null,
    split_part: null,
    stage_progress: [],
    row_count: null,
    ...data,
  });
}

function seedSource(w: World, run: any, data: Record<string, unknown> = {}) {
  return w.db.insert('import_sources', {
    run_id: run.id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    sha256: 'a'.repeat(64),
    file_name: 'productos.xlsx',
    size_bytes: BigInt(1000),
    format_class: 'sheet',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    storage_status: 'stored',
    ...data,
  });
}

const productRow = (i: number, over: Partial<Record<'sku' | 'name' | 'price' | 'category' | 'qty', string>> = {}) => [
  over.sku ?? `SKU-${i}`,
  over.name ?? `Producto ${i}`,
  over.price ?? '1000',
  over.category ?? 'Bebidas',
  over.qty ?? '5',
];

/** Analysis of one table (stages 5–6) and the run left in review, like the worker does. */
async function analyzed(
  w: World,
  owner: typeof AUTHOR,
  rows: string[][],
  table: Record<string, unknown> = {},
  runData: Record<string, unknown> = {},
) {
  const run = seedRun(w, owner, runData);
  const source = seedSource(w, run, (table.source as Record<string, unknown>) ?? {});
  return asUser(owner, async () => {
    const record = await w.access.reload(run);
    const tableId = (await w.writer.ensureTable(record, {
      source_id: source.id,
      table_key: (table.table_key as string) ?? 's1',
      locator: 'Hoja 1',
      layout: (table.layout as 'grid' | 'raw') ?? 'grid',
    }))!;
    w.db.rows('import_tables', { id: tableId })[0].target_key = table.target_key === undefined ? 'products' : table.target_key;
    w.db.rows('import_tables', { id: tableId })[0].movement = table.movement === undefined ? 'upsert' : table.movement;
    w.db.rows('import_tables', { id: tableId })[0].column_map = table.column_map ?? PRODUCT_MAP;
    w.db.rows('import_tables', { id: tableId })[0].status = (table.status as string) ?? 'pending';
    if (table.layout_ops !== undefined) w.db.rows('import_tables', { id: tableId })[0].layout_ops = table.layout_ops;
    await w.writer.writeRows(
      record,
      { id: tableId, source_id: source.id, table_key: (table.table_key as string) ?? 's1' },
      rows.map((cells, i) => ({ row_number: i + 1, cells })),
    );
    await w.writer.prepareTable(record, tableId);
    // The worker ends the analysis in review (`ready`, or what the cards say).
    w.db.rows('import_runs', { id: run.id })[0].status = (runData.final_status as string) ?? 'ready';
    w.db.rows('import_runs', { id: run.id })[0].needs_input_reason = (runData.final_reason as string) ?? null;
    await w.decisions.settle(await w.access.reload(run));
    return { run: await w.access.reload(run), source, tableId };
  });
}

const fresh = (w: World, run: { id: number }) => w.db.rows('import_runs', { id: run.id })[0];
const rowsOf = (w: World, tableId: bigint) =>
  w.db.rows('import_staging_rows', { table_id: tableId }).sort((a, b) => a.row_number - b.row_number);

async function expectHttp(promise: Promise<unknown>, status: number, code?: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VendixHttpException);
    const e = error as VendixHttpException;
    expect(e.getStatus()).toBe(status);
    if (code) expect((e.getResponse() as { error_code: string }).error_code).toBe(code);
    return e;
  }
  throw new Error(`expected HTTP ${status}`);
}

describe('ImportStagingService · vista previa editable (u2-04)', () => {
  // The preview edits every module and movement (O5); B1 is pinned at the end.
  useImportScope();

  // ─── Acceptance ─────────────────────────────────────────────────────────

  it('la página 3 de una tabla devuelve 200 filas', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, Array.from({ length: 650 }, (_, i) => productRow(i + 1)));
    const page = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { page: 3 }));
    expect(page.rows).toHaveLength(200);
    expect(page.total).toBe(650);
    expect(page.rows[0].row_number).toBe(401);
    // page_size never above 200
    const big = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { page: 1, page_size: 1000 }));
    expect(big.rows).toHaveLength(200);
  });

  it('editar una celda revalida la fila y sus hermanas (duplicados por match_key)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2, { sku: 'SKU-1' }), productRow(3)]);
    let rows = rowsOf(w, tableId);
    // keep_last by default: row 1 is left out
    expect(rows[0].action).toBe('skip');
    expect(rows[0].status).toBe('warning');
    expect(rows[0].errors.map((e: any) => e.code)).toContain('duplicate_in_file');
    expect(rows[1].action).toBe('create');

    const result = await asUser(AUTHOR, () =>
      w.staging.editRow(run.public_id, tableId, rows[1].row_ref, { revision: run.revision, cells: { '0': 'SKU-NEW' } }),
    );
    expect(result.revision).toBe(run.revision + 1);
    rows = rowsOf(w, tableId);
    expect(rows[1].data.sku).toBe('SKU-NEW');
    expect(rows[1].edited).toBe(true);
    // the sibling that lost the duplicate is back
    expect(rows[0].action).toBe('create');
    expect(rows[0].errors).toEqual([]);
    expect(result.row?.cells.find((c) => c.column === '0')?.value).toBe('SKU-NEW');
  });

  it('QUI-1471 · «#N/A» en una celda deja la fila con error y su motivo; vacía o corregida, se carga', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { qty: '#DIV/0!' }), productRow(2, { sku: '#N/A', name: '#N/A' }), productRow(3, { sku: '#N/A' }), productRow(4)]);
    const said = () => rowsOf(w, tableId).map((r) => [r.action, r.status, r.errors.filter((e: any) => e.severity === 'error').map((e: any) => `${e.field}:${e.code}`)]);
    const failed = said();
    expect(failed[0].slice(0, 2)).toEqual(['error', 'error']);
    expect(failed[0][2]).toEqual([expect.stringMatching(/:sheet_error$/)]);
    expect(failed[1][2]).toEqual(['sku:sheet_error', 'name:sheet_error']);
    // Two broken codes are not the same product twice.
    expect(failed[2].slice(0, 2)).toEqual(['error', 'error']);
    expect(failed[3]).toEqual(['create', 'valid', []]);
    const [row] = rowsOf(w, tableId);
    expect(row.errors[0].message).toMatch(/trae un error de la hoja de cálculo \(«#DIV\/0!»\)/);
    expect(Object.values(row.data)).not.toContain('#DIV/0!');

    await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision, cells: { '4': '' } }));
    expect(said()[0]).toEqual(['create', 'valid', []]);
  });

  it('un conflicto de versión responde 409 sin escribir', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const row = rowsOf(w, tableId)[0];
    await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision, cells: { '1': 'A' } }));
    await expectHttp(
      asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision, cells: { '1': 'B' } })),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
    expect(rowsOf(w, tableId)[0].data.name).toBe('A');
    // the row lock too
    await expectHttp(
      asUser(AUTHOR, () =>
        w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision + 1, row_version: 0, cells: { '1': 'C' } }),
      ),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
  });

  it('una decisión de stock abierta deja el run fuera de «Listo»; column_movement guarda columns[].movement', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    expect(fresh(w, run).status).toBe('ready');
    const card = await asUser(AUTHOR, async () => {
      const c = await w.decisions.ensure(await w.access.reload(run), {
        kind: 'column_movement',
        table_id: tableId,
        impact: 'high',
        column: '4',
        options: [
          { value: 'initial_stock', label: 'Stock inicial' },
          { value: 'not_stock', label: 'No es stock' },
        ],
      });
      await w.decisions.settle(await w.access.reload(run));
      return c;
    });
    expect(fresh(w, run).status).toBe('needs_input');
    expect(fresh(w, run).needs_input_reason).toBe('decisions');
    let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.status).not.toBe('ready');
    expect(view.can_confirm).toBe(false);

    await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'initial_stock' }));
    view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.status).toBe('ready');
    const table = view.tables.find((t) => t.table_id === tableId.toString())!;
    expect((table as any).columns.find((c: any) => c.column === '4')?.movement).toBe('initial_stock');
    expect(table.movement).toBe('upsert');
    expect(view.can_confirm).toBe(true);
  });

  it('§5.5 · sin el permiso «Cargar» del movimiento, confirmar responde 403 y el run sigue «Listo»', async () => {
    const w = build();
    // Products create only: an `upsert` table also needs `store:products:update`.
    const LIMITED = { ...AUTHOR, permissions: ['store:imports:use', ...IMPORT_TARGET_PERMISSIONS.products.load.create!] };
    const { run, tableId } = await analyzed(w, LIMITED, [productRow(1), productRow(2)]);
    const view = await asUser(LIMITED, async () => w.view.view(await w.access.reload(run)));
    expect(view.can_confirm).toBe(false);
    expect(view.missing_permissions).toEqual([
      expect.objectContaining({ table_id: tableId.toString(), target: 'products', movement: 'upsert', message: 'No tienes permiso para cargar Productos.' }),
    ]);
    const error = await expectHttp(asUser(LIMITED, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 403, 'SYS_FORBIDDEN_001');
    expect((error.getResponse() as any).details.missing_permissions).toHaveLength(1);
    expect(fresh(w, run).status).toBe('ready');
    expect(fresh(w, run).confirmed_revision).toBeNull();
    expect(w.launcher.launch).not.toHaveBeenCalled();
  });

  it('§5.5 · contabilidad de la organización: lo que el destino pide aparte bloquea la vista previa y confirmar', async () => {
    const pair = 'organization:accounting:journal_entries:create';
    const w = build({ handlers: [Object.assign(fakeHandler({ ...products }), { loadPermissions: async () => [pair] }) as any] });
    const OWN = { ...AUTHOR, permissions: ['store:imports:use', ...IMPORT_TARGET_PERMISSIONS.products.load.upsert!] };
    const { run, tableId } = await analyzed(w, OWN, [productRow(1)]);
    const view = await asUser(OWN, async () => w.view.view(await w.access.reload(run)));
    expect(view).toMatchObject({
      can_confirm: false,
      missing_permissions: [{ table_id: tableId.toString(), target: 'products', message: 'No tienes permiso para cargar Productos en la contabilidad de la organización.' }],
    });
    await expectHttp(asUser(OWN, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 403, 'SYS_FORBIDDEN_001');
    expect(w.launcher.launch).not.toHaveBeenCalled();
    const BOTH = { ...OWN, permissions: [...OWN.permissions, pair] };
    expect((await asUser(BOTH, async () => w.view.view(await w.access.reload(run)))).missing_permissions).toEqual([]);
  });

  it('§5.5 · una columna de stock (column_movement) exige el permiso de ajustes de inventario', async () => {
    const w = build();
    const NO_STOCK = { ...AUTHOR, permissions: ['store:imports:use', ...IMPORT_TARGET_PERMISSIONS.products.load.upsert!] };
    const map = PRODUCT_MAP.map((c) => (c.field === 'quantity' ? { ...c, movement: 'initial_stock' } : c));
    const { run, tableId } = await analyzed(w, NO_STOCK, [productRow(1)], { column_map: map });
    const view = await asUser(NO_STOCK, async () => w.view.view(await w.access.reload(run)));
    expect(view.missing_permissions).toEqual([
      expect.objectContaining({ table_id: tableId.toString(), target: 'inventory_adjustments', movement: 'initial_stock', column: '4' }),
    ]);
    await expectHttp(asUser(NO_STOCK, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 403);
    expect(fresh(w, run).status).toBe('ready');
    // With the permission, the same run confirms.
    const res = await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision }));
    expect(res.status).toBe('queued');
  });

  it('D20 · sin IA: módulo, columnas, relación y movimiento por API dejan el run «Listo»', async () => {
    const w = build({ tokensCap: 0 });
    const { run, tableId } = await analyzed(
      w,
      AUTHOR,
      [
        ['A-1', 'Café', 'Andina', '3'],
        ['A-2', 'Té', 'Andina', '4'],
      ],
      { target_key: null, movement: null, column_map: [] },
    );
    let r = fresh(w, run).revision;
    await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: r, target_key: 'products' }));
    r = fresh(w, run).revision;
    await asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '0', { revision: r++, field: 'sku' }));
    await asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '1', { revision: r++, field: 'name' }));
    await asUser(AUTHOR, () =>
      w.staging.setRelation(run.public_id, tableId, { revision: r++, column: '2', to_target: 'suppliers', to_field: 'name' }),
    );
    await asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision: r++, movement: 'create' }));

    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.status).toBe('ready');
    expect(view.can_confirm).toBe(true);
    expect(view.ai_plan_enabled).toBe(false);
    const table = view.tables[0];
    expect(table.target).toBe('products');
    expect(table.movement).toBe('create');
    expect(table.columns.map((c) => [c.column, c.field])).toEqual([
      ['0', 'sku'],
      ['1', 'name'],
      ['2', 'supplier'],
    ]);
    const relation = view.relations.find((rel) => rel.to_target === 'suppliers');
    expect(relation).toMatchObject({ from_table_id: tableId.toString(), from_column: '2', to_field: 'name', new_count: 1, matched_count: 0 });
  });

  it('tope 0 + foto → tabla manual de Productos + 2 filas → «Listo», 0 llamadas de IA y sin ai_review_ack', async () => {
    const w = build({ tokensCap: 0 });
    const run = seedRun(w, AUTHOR, { status: 'needs_input', needs_input_reason: 'ai_consent' });
    const photo = seedSource(w, run, { file_name: 'foto.jpg', format_class: 'image', mime: 'image/jpeg', pages_total: 1, pages_pending: [1] });

    const created = await asUser(AUTHOR, () =>
      w.staging.createManualTable(run.public_id, { revision: 0, target_key: 'products', source_id: photo.id, page: 1 }),
    );
    const tableId = BigInt(created.table_id);
    const table = w.db.rows('import_tables', { id: tableId })[0];
    expect(table.is_manual).toBe(true);
    expect(table.locator).toBe('pág. 1 · a mano');
    expect(table.column_map.map((c: any) => c.field)).toEqual(['sku', 'name']);
    expect(fresh(w, run).status).toBe('ready');

    const added = await asUser(AUTHOR, () => w.staging.addRows(run.public_id, tableId, { revision: created.revision, count: 2 }));
    let r = added.revision;
    for (const [i, ref] of added.row_refs.entries()) {
      await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, ref, { revision: r++, cells: { '0': `M-${i}`, '1': `Manual ${i}` } }));
    }
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.status).toBe('ready');
    expect(view.can_confirm).toBe(true);
    expect(view.tables[0].extracted_by).toBe('manual');
    const confirmed = await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: r }));
    expect(confirmed.status).toBe('queued');
  });

  it('al cambiar la fila de encabezados, una lista de productos con proveedor lleva el aviso (§18.4.1)', async () => {
    const w = build({ tokensCap: 0 });
    const { run, tableId } = await analyzed(
      w,
      AUTHOR,
      [['Código', 'Nombre', 'Nombre del proveedor'], ['P-1', 'Arroz', 'Granos SAS']],
      { layout: 'raw', table_key: 'p1', column_map: [], source: { format_class: 'pdf_text', file_name: 'lista.pdf' } },
    );
    const setLayout = async (ops: unknown[]) =>
      asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: fresh(w, run).revision, ops }));
    const table = () => w.db.rows('import_tables', { id: tableId })[0];
    await setLayout([{ op: 'header_row', row_ref: rowsOf(w, tableId)[0].row_ref }]);
    expect((table().column_map as any[]).map((c) => c.field)).toEqual(['sku', 'name', null]);
    expect((table().decided_by as any).notices).toEqual([{ key: 'imports.notice.supplier_column_not_loaded' }]);
    await setLayout([]);
    expect((table().decided_by as any).notices).toEqual([]);
  });

  it('cancelar durante la validación la detiene entre páginas, y al repetirla queda completa', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, Array.from({ length: 1_200 }, (_, i) => productRow(i + 1)));
    let pages = 0;
    const cancelled = async () => {
      if (++pages === 2) throw new Error('cancelled');
    };
    await asUser(AUTHOR, async () => {
      const record = await w.access.reload(run);
      await expect(w.writer.prepareTable(record, tableId, cancelled)).rejects.toThrow('cancelled');
      expect(pages).toBe(2);
      await w.writer.prepareTable(record, tableId, async () => undefined);
    });
    expect(rowsOf(w, tableId).filter((r) => (r.data as any)?.sku)).toHaveLength(1_200);
  });

  it('sin IA, una tabla cruda de PDF se arregla con layout y se asignan los datos del documento', async () => {
    const w = build({ tokensCap: 0 });
    const { run, tableId } = await analyzed(
      w,
      AUTHOR,
      [
        ['Código', 'Nombre', 'del producto', 'Precio', 'Cant'],
        ['P-1', 'Arroz', 'Diana', '3.000', '2'],
        ['P-2', 'Frijol', 'Rojo', '5.000', '1'],
      ],
      { layout: 'raw', table_key: 'p1', column_map: [], source: { format_class: 'pdf_text', file_name: 'factura.pdf' } },
    );
    w.db.rows('import_tables', { id: tableId })[0].document_header = [
      { key: 'nit', label: 'NIT', value: '900123456', row_ref: '1:p1:1', page: 1, extracted_by: 'pdf_text' },
    ];
    const header = rowsOf(w, tableId)[0];
    const r = fresh(w, run).revision;
    await asUser(AUTHOR, () =>
      w.staging.setLayout(run.public_id, tableId, {
        revision: r,
        ops: [
          { op: 'header_row', row_ref: header.row_ref },
          { op: 'merge', cols: [1, 2] },
        ],
      }),
    );
    const columns = await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId));
    expect(columns.columns.map((c) => c.header)).toEqual(['Código', 'Nombre del producto', 'Precio', 'Cant']);
    expect(columns.columns.find((c) => c.header === 'Nombre del producto')?.field).toBe('name');
    expect(columns.columns.find((c) => c.header === 'Código')?.field).toBe('sku');
    const rows = rowsOf(w, tableId);
    expect(rows[0].excluded).toBe(true); // the header row leaves the data
    expect(rows[1].data).toMatchObject({ sku: 'P-1', name: 'Arroz Diana' });

    await asUser(AUTHOR, () =>
      w.staging.setHeader(run.public_id, tableId, {
        revision: r + 1,
        fields: { nit: { header_key: 'nit' }, date: { value: '05/03/2026' } },
      }),
    );
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    const doc = view.tables[0].document_header as any;
    const flat = JSON.stringify(doc);
    expect(flat).toContain('900123456');
    expect(flat).toContain('2026-03-05');
    await expectHttp(
      asUser(AUTHOR, () => w.staging.setHeader(run.public_id, tableId, { revision: r + 2, fields: { date: { value: 'ayer' } } })),
      422,
      'IMPORT_ROW_INVALID',
    );
  });

  it('asignar «Datos del documento» revalida la tabla: un handler que lee el encabezado ve la fecha nueva (u3-15)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    w.db.rows('import_tables', { id: tableId })[0].document_header = [
      { key: 'total', label: 'Total', value: '12000', row_ref: '1:p1:1', page: 1, extracted_by: 'ai' },
    ];
    // Fixture of a document handler: its rows are in error until the header has a date.
    const headerDate = () => {
      const stored = w.db.rows('import_tables', { id: tableId })[0].document_header as any;
      return stored?.assigned?.date?.value ?? null;
    };
    const original = products.validateRows.getMockImplementation()!;
    // Only a handler that reads the header (`headerCoveredFields`) revalidates.
    (products as any).headerCoveredFields = () => ['expense_date'];
    products.validateRows.mockClear();
    products.validateRows.mockImplementation(async (rows: any[]) =>
      rows.map((row) => {
        const ok = headerDate() !== null;
        return {
          row_id: row.id,
          status: ok ? 'valid' : 'error',
          action: ok ? 'create' : 'error',
          existing_id: null,
          issues: ok ? [] : [{ code: 'document_date_required', field: 'expense_date', message: 'Falta la fecha del documento', severity: 'error' as const }],
        };
      }),
    );
    try {
      const r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.setHeader(run.public_id, tableId, { revision: r, fields: { date: { value: '07/12/2026' } } }));
      expect(products.validateRows).toHaveBeenCalled();
      const loadable = rowsOf(w, tableId).filter((row: any) => !row.excluded);
      expect(loadable.map((row: any) => [row.status, row.action])).toEqual([
        ['valid', 'create'],
        ['valid', 'create'],
      ]);
    } finally {
      delete (products as any).headerCoveredFields;
      products.validateRows.mockImplementation(original);
    }
  });

  it('asignar «Datos del documento» a una tabla de un destino que no lee el encabezado NO revalida la tabla (u3-15)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    w.db.rows('import_tables', { id: tableId })[0].document_header = [
      { key: 'total', label: 'Total', value: '12000', row_ref: '1:p1:1', page: 1, extracted_by: 'ai' },
    ];
    const before = rowsOf(w, tableId).map((row: any) => [row.status, row.action]);
    products.validateRows.mockClear();
    const r = fresh(w, run).revision;
    await asUser(AUTHOR, () => w.staging.setHeader(run.public_id, tableId, { revision: r, fields: { date: { value: '07/12/2026' } } }));
    expect(products.validateRows).not.toHaveBeenCalled();
    expect(rowsOf(w, tableId).map((row: any) => [row.status, row.action])).toEqual(before);
  });

  it('asignar «Datos del documento» a una tabla que no es documento (el hook no cubre nada, antes ni después) NO la revalida (u3-15)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    w.db.rows('import_tables', { id: tableId })[0].document_header = [
      { key: 'total', label: 'Total', value: '12000', row_ref: '1:p1:1', page: 1, extracted_by: 'ai' },
    ];
    const before = rowsOf(w, tableId).map((row: any) => [row.status, row.action]);
    // A list with its own date column: the handler reads headers, but this table is not a document.
    (products as any).headerCoveredFields = () => [];
    products.validateRows.mockClear();
    try {
      const r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.setHeader(run.public_id, tableId, { revision: r, fields: { date: { value: '07/12/2026' } } }));
      expect(products.validateRows).not.toHaveBeenCalled();
      expect(rowsOf(w, tableId).map((row: any) => [row.status, row.action])).toEqual(before);
    } finally {
      delete (products as any).headerCoveredFields;
    }
  });

  it('matar el worker a mitad de 10.000 filas y reintentar → 10.000 filas, una tabla por table_key, sin «SKU repetidos»', async () => {
    const w = build();
    const run = seedRun(w, AUTHOR);
    const source = seedSource(w, run);
    const all = Array.from({ length: 10_000 }, (_, i) => ({ row_number: i + 1, cells: productRow(i + 1) }));
    await asUser(AUTHOR, async () => {
      const record = await w.access.reload(run);
      const t1 = (await w.writer.ensureTable(record, { source_id: source.id, table_key: 's1', locator: 'Hoja 1', layout: 'grid' }))!;
      w.repo.failAfterRows = 4_000;
      await expect(w.writer.writeRows(record, { id: t1, source_id: source.id, table_key: 's1' }, all)).rejects.toThrow('worker killed');
      expect(rowsOf(w, t1)).toHaveLength(4_000);

      // retry: same table, resumes from max(row_number); re-sent rows are ignored
      const t2 = (await w.writer.ensureTable(record, { source_id: source.id, table_key: 's1', locator: 'Hoja 1', layout: 'grid' }))!;
      expect(t2).toBe(t1);
      const from = await w.writer.resumeFrom(record, t2);
      expect(from).toBe(4_000);
      const inserted = await w.writer.writeRows(record, { id: t2, source_id: source.id, table_key: 's1' }, all.slice(from - 500));
      expect(inserted).toBe(6_000);
      const table = w.db.rows('import_tables', { id: t2 })[0];
      Object.assign(table, { target_key: 'products', movement: 'upsert', column_map: PRODUCT_MAP });
      await w.writer.prepareTable(record, t2);
    });
    expect(w.db.rows('import_staging_rows', { run_id: run.id })).toHaveLength(10_000);
    expect(w.db.rows('import_tables', { run_id: run.id, table_key: 's1' })).toHaveLength(1);
    expect(w.db.rows('import_decisions', { run_id: run.id, kind: 'duplicate' })).toHaveLength(0);
    expect(w.db.rows('import_staging_rows', { run_id: run.id, action: 'skip' })).toHaveLength(0);
    // validateRows in pages of ≤ 500
    for (const call of products.validateRows.mock.calls) expect(call[0].length).toBeLessThanOrEqual(500);
  });

  // ─── Tenancy and author rule ────────────────────────────────────────────

  it('un SKU que solo existe en la tienda B no resuelve existing_id para un run de la tienda A', async () => {
    const w = build();
    w.db.lookups.push({
      entity: 'products',
      store_id: STORE_B.store_id,
      organization_id: ORG,
      key: 'sku-1',
      hit: { id: 77, label: 'De B', inactive: false, before: { state: 'active' } },
    });
    const { tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    expect(rowsOf(w, tableId)[0].existing_id).toBeNull();
    expect(rowsOf(w, tableId)[0].action).toBe('create');

    w.db.lookups.push({
      entity: 'products',
      store_id: STORE_A.store_id,
      organization_id: ORG,
      key: 'sku-1',
      hit: { id: 55, label: 'De A', inactive: false, before: { state: 'active' } },
    });
    const second = await analyzed(w, AUTHOR, [productRow(1)]);
    // Resolver before validateRows: the first analysis already says «update».
    expect(rowsOf(w, second.tableId)[0]).toMatchObject({ existing_id: 55, action: 'update' });
    const page = await asUser(AUTHOR, () => w.view.rowsPage(second.run as any, second.tableId, {}));
    expect(page.rows[0].action).toBe('update');

    // Moving the table to another module drops the match of the old one.
    await asUser(AUTHOR, () =>
      w.staging.moveTable(second.run.public_id, second.tableId, { revision: second.run.revision, target_key: 'chart_of_accounts' }),
    );
    expect(rowsOf(w, second.tableId)[0].existing_id).toBeNull();
  });

  it('GET de un run de otra tienda responde 404; un lector con :read lo ve (200) pero no actúa (403)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    await expectHttp(asUser(AUTHOR_B, () => w.access.visible(run.public_id)), 404, 'IMPORT_RUN_NOT_FOUND');
    await expectHttp(
      asUser({ ...STORE_A, user_id: 999, permissions: ['store:imports:use'] }, () => w.access.visible(run.public_id)),
      404,
      'IMPORT_RUN_NOT_FOUND',
    );
    const view = await asUser(COLLEAGUE, async () => w.view.view(await w.access.visible(run.public_id)));
    expect(view.public_id).toBe(run.public_id);
    expect(view.can_confirm).toBe(false);
    expect(view.available_actions).toEqual([]);

    const row = rowsOf(w, tableId)[0];
    await expectHttp(
      asUser(COLLEAGUE, () => w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision, cells: { '1': 'x' } })),
      403,
      'IMPORT_RUN_AUTHOR_ONLY',
    );
  });

  it('otra persona sin permiso de Nómina no ve filas, columnas ni tarjetas de Empleados; el autor y quien lo tiene, sí (QUI-1471)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const table = w.db.rows('import_tables', { id: tableId })[0] as any;
    w.db.insert('import_decisions', { id: 9001n, run_id: run.id, table_id: tableId, kind: 'column', impact: 'low', options: [], suggested: { column: '1' }, chosen: null, status: 'open' } as any);
    const reads: (() => Promise<unknown>)[] = [
      () => w.view.rowsPage(run as any, tableId, {}),
      () => w.view.columns(run as any, tableId),
      () => w.view.relationPreview(run as any, tableId, { column: '1', to_target: 'products', to_field: 'sku' }),
    ];
    const cards = (who: typeof COLLEAGUE) => asUser(who, async () => (await w.view.decisionsOf(run as any)).decisions.map((d) => d.id));
    await asUser(COLLEAGUE, reads[0]);
    expect(await cards(COLLEAGUE)).toContain('9001');

    table.target_key = 'employees';
    for (const read of reads) await expectHttp(asUser(COLLEAGUE, read), 403, 'SYS_FORBIDDEN_001');
    expect(await cards(COLLEAGUE)).not.toContain('9001');
    expect((await asUser(COLLEAGUE, () => w.view.view(run as any))).decisions.map((d) => d.id)).not.toContain('9001');
    const PAYROLL = { ...COLLEAGUE, permissions: [...COLLEAGUE.permissions, 'store:payroll:employees:read'] };
    for (const who of [AUTHOR, PAYROLL]) {
      expect((await asUser(who as typeof COLLEAGUE, reads[0])) as any).toMatchObject({ total: 1 });
      expect(await cards(who as typeof COLLEAGUE)).toContain('9001');
    }
  });

  it('una tabla de líneas de documento sale con delivery = assistant y el enlace que arma el servidor (u3-16)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'document_lines', movement: 'document_lines' });
    const author = { ...AUTHOR, permissions: [...AUTHOR.permissions, 'store:orders:purchase_orders:create'] };
    const mine = await asUser(author, async () => w.view.view(await w.access.reload(run)));
    expect(mine.tables[0]).toMatchObject({
      delivery: 'assistant',
      handoff_url: `/admin/inventory/pop?import_run=${run.public_id}&table=${tableId.toString()}`,
    });
    // Someone else of the store sees the delivery, not the link (the hand-off is author-only).
    const other = await asUser(COLLEAGUE, async () => w.view.view(await w.access.visible(run.public_id)));
    expect(other.tables[0].delivery).toBe('assistant');
    expect(other.tables[0].handoff_url).toBeUndefined();
    // Any other target has neither.
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'products', movement: 'upsert' });
    const products = await asUser(author, async () => w.view.view(await w.access.reload(run)));
    expect(products.tables[0].delivery).toBeUndefined();
    expect(products.tables[0].handoff_url).toBeUndefined();
  });

  it('un XML recibido no se carga con «Cargar»: sale con «Registrar en Documentos recibidos» solo para quien puede (u3-18)', async () => {
    // As the real handler: no required field and no match key.
    const receivedXml = fakeHandler({ key: 'received_documents_xml', fields: [field('cufe', 'CUFE', false, ['cufe'])], matchKeys: [], movements: ['create'] });
    const w = build({ handlers: [products, accounts, customers, suppliers, receivedXml] });
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'received_documents_xml', movement: 'create' });
    rowsOf(w, tableId).forEach((row) => (row.action = 'skip'));
    const author = { ...AUTHOR, permissions: [...AUTHOR.permissions, 'invoicing:received:import'] };
    const mine = await asUser(author, async () => w.view.view(await w.access.reload(run)));
    expect(mine.tables[0].received_document).toEqual({ status: 'pending', action: 'register' });
    expect(mine.confirm_mode).toBe('save_only');
    // «Cargar» never writes it: who cannot register it still loads the rest (u6-23).
    const without = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(without.missing_permissions).toEqual([]);
    expect(without.tables[0].received_document).toEqual({ status: 'pending', action: null });
    const other = await asUser(COLLEAGUE, async () => w.view.view(await w.access.visible(run.public_id)));
    expect(other.tables[0].received_document).toEqual({ status: 'pending', action: null });
    // Products and the XML in one import: the products load, without the permission of the XML.
    const tenant = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
    const xml = w.db.insert('import_tables', { ...tenant, source_id: w.db.rows('import_tables', { id: tableId })[0].source_id, table_key: 'ubl1', target_key: 'received_documents_xml', movement: 'create', status: 'ready', row_count: 1 });
    w.db.insert('import_staging_rows', { ...tenant, table_id: xml.id, row_number: 1, row_ref: 'ubl1:1', action: 'skip' });
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'products', movement: 'create' });
    rowsOf(w, tableId).forEach((row) => (row.action = 'create'));
    const mixed = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(mixed).toMatchObject({ confirm_mode: 'load', can_confirm: true, missing_permissions: [] });
    await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: fresh(w, run).revision }));
    expect(fresh(w, run).status).toBe('queued');
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'products', movement: 'upsert' });
    const back = await asUser(author, async () => w.view.view(await w.access.reload(run)));
    expect(back.tables[0].received_document).toBeUndefined();
  });

  it('confirmar, extender y continuar por otro usuario responden 403 IMPORT_RUN_AUTHOR_ONLY', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    await expectHttp(asUser(COLLEAGUE, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 403, 'IMPORT_RUN_AUTHOR_ONLY');
    await expectHttp(asUser(COLLEAGUE, () => w.lifecycle.extend(run.public_id)), 403, 'IMPORT_RUN_AUTHOR_ONLY');
    const partial = seedRun(w, AUTHOR, { status: 'partial', undo_until: new Date(Date.now() + 48 * 3_600_000) });
    await expectHttp(asUser(COLLEAGUE, () => w.lifecycle.continuePartial(partial.public_id)), 403, 'IMPORT_RUN_AUTHOR_ONLY');
    await expectHttp(asUser(COLLEAGUE, () => w.access.authored(run.public_id)), 403, 'IMPORT_RUN_AUTHOR_ONLY');
    // the author can
    const done = await asUser(AUTHOR, () => w.lifecycle.continuePartial(partial.public_id));
    expect(done.status).toBe('queued');
    expect(w.launcher.launch).toHaveBeenCalledWith(expect.objectContaining({ public_id: partial.public_id }), 'continue');
  });

  it('continuar sin el permiso de cargar responde 403 al pulsar y no cambia nada; lo ya cargado no lo pide', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], { movement: 'create' });
    Object.assign(fresh(w, run), { status: 'partial', undo_until: new Date(Date.now() + 48 * 3_600_000) });
    const before = JSON.stringify([fresh(w, run), w.db.rows('import_tables', { id: tableId }), rowsOf(w, tableId)], (_, v) =>
      typeof v === 'bigint' ? String(v) : v,
    );
    const without = { ...AUTHOR, permissions: ['store:imports:use'] };
    const error: any = await expectHttp(asUser(without, () => w.lifecycle.continuePartial(run.public_id)), 403, 'SYS_FORBIDDEN_001');
    expect(error.details ?? error.getResponse().details).toMatchObject({ missing_permissions: [{ target: 'products', movement: 'create' }] });
    expect(
      JSON.stringify([fresh(w, run), w.db.rows('import_tables', { id: tableId }), rowsOf(w, tableId)], (_, v) =>
        typeof v === 'bigint' ? String(v) : v,
      ),
    ).toBe(before);
    expect(w.launcher.launch).not.toHaveBeenCalled();

    w.db.rows('import_tables', { id: tableId })[0].status = 'applied';
    await asUser(without, () => w.lifecycle.continuePartial(run.public_id));
    expect(fresh(w, run).status).toBe('queued');
  });

  // ─── Reactivation (§9.4) ────────────────────────────────────────────────

  describe('reactivación de registros inactivos', () => {
    const ACCOUNT_MAP = [
      { column_index: 0, header: 'Código', field: 'code', decided_by: 'rule' },
      { column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' },
    ];
    const inactive = (w: World) => {
      w.db.accountingEntities.set(STORE_A.store_id, 501);
      w.db.lookups.push({
        entity: 'chart_of_accounts',
        store_id: null,
        organization_id: ORG,
        accounting_entity_id: 501,
        key: '110505',
        hit: { id: 9, label: 'Caja general', inactive: true, before: { is_active: false } },
      });
    };

    it('desactivado por el deshacer del importador → update con is_active=true, «Se reactivará» y before.is_active=false', async () => {
      const w = build();
      inactive(w);
      // Undone from another store of the organization: accounts are shared, the item still counts.
      w.db.insert('import_run_items', { store_id: STORE_B.store_id, organization_id: ORG, entity: 'chart_of_accounts', entity_id: 9, action: 'created', revert_status: 'reverted' });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505', 'Caja general']], {
        target_key: 'chart_of_accounts',
        movement: 'chart_upsert',
        column_map: ACCOUNT_MAP,
      });
      const row = rowsOf(w, tableId)[0];
      expect(row.action).toBe('update');
      expect(row.existing_id).toBe(9);
      expect(row.data.__reactivate).toEqual({ is_active: true });
      expect(row.raw.before).toEqual({ is_active: false });
      expect(row.errors.map((e: any) => e.message)).toContain('Se reactivará');
      expect(w.db.rows('import_decisions', { run_id: run.id, kind: 'reactivate_inactive' })).toHaveLength(0);
      const page = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, {}));
      expect(page.rows[0].before).toEqual({ is_active: false });
    });

    it('desactivado por una persona → decisión «Reactivar / omitir» de alto impacto (cuentas)', async () => {
      const w = build();
      inactive(w);
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505', 'Caja general']], {
        target_key: 'chart_of_accounts',
        movement: 'chart_upsert',
        column_map: ACCOUNT_MAP,
      });
      const card = w.db.rows('import_decisions', { run_id: run.id, kind: 'reactivate_inactive' })[0];
      expect(card).toMatchObject({ impact: 'high', status: 'open' });
      expect(card.options.map((o: any) => o.value)).toEqual(['reactivate', 'skip']);
      expect(fresh(w, run).status).toBe('needs_input');

      await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'reactivate' }));
      const row = rowsOf(w, tableId)[0];
      expect(row.action).toBe('update');
      expect(row.data.__reactivate).toEqual({ is_active: true });
      expect(fresh(w, run).status).toBe('ready');
    });

    it('tarjetas propias del módulo: se abren al validar, responder revalida y la que ya no aplica se retira', async () => {
      const options = [{ value: 'create', label: 'Crear' }, { value: 'omit', label: 'Omitir' }];
      const decisionCards = jest.fn(async (scope: any) =>
        scope.decisions?.puc_existing_conflict
          ? [{ kind: 'puc_existing_conflict', impact: 'high', message: 'Ya existe', options, details: {} }]
          : [
              { kind: 'puc_existing_conflict', impact: 'high', message: 'Ya existe', options, details: {} },
              { kind: 'puc_intermediate', impact: 'high', message: 'Se crearán 3 cuentas intermedias', options, details: { count: 3 } },
            ],
      );
      const puc = { ...accounts, decisionKinds: ['puc_existing_conflict', 'puc_intermediate', 'reactivate_inactive'], decisionCards };
      const w = build({ handlers: [products, puc as any] });
      inactive(w);
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505', 'Caja general']], {
        target_key: 'chart_of_accounts',
        movement: 'chart_upsert',
        column_map: ACCOUNT_MAP,
      });
      const cards = () => w.db.rows('import_decisions', { run_id: run.id });
      expect(cards().map((c: any) => [c.kind, c.status, c.table_id])).toEqual([
        ['puc_existing_conflict', 'open', tableId],
        ['puc_intermediate', 'open', tableId],
      ]);
      expect(cards()[1].suggested.details).toMatchObject({ count: 3, message: 'Se crearán 3 cuentas intermedias' });
      expect(fresh(w, run).status).toBe('needs_input');

      const asked = decisionCards.mock.calls.length;
      await asUser(AUTHOR, () => w.staging.decide(run.public_id, cards()[0].id, { revision: fresh(w, run).revision, value: 'create' }));
      expect(decisionCards.mock.calls.length).toBeGreaterThan(asked);
      expect(decisionCards.mock.calls.at(-1)![0].decisions).toMatchObject({ puc_existing_conflict: 'create' });
      expect(cards().find((c: any) => c.kind === 'puc_existing_conflict')).toMatchObject({ status: 'resolved' });
      expect(cards().find((c: any) => c.kind === 'puc_intermediate')?.status ?? 'obsolete').toBe('obsolete');
      expect(fresh(w, run).status).toBe('ready');
    });

    it('tarjeta con otro asunto: la respuesta anterior deja de valer (u4-07)', async () => {
      let subject = '900123456';
      const decisionCards = jest.fn(async () => [
        { kind: 'supplier', impact: 'low', message: '¿Quién es el proveedor?', options: [{ value: '7', label: 'ABC' }], details: {}, subject },
      ]);
      const w = build({ handlers: [products, { ...accounts, decisionKinds: ['supplier'], decisionCards } as any] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505', 'Caja general']], {
        target_key: 'chart_of_accounts',
        movement: 'chart_upsert',
        column_map: ACCOUNT_MAP,
      });
      const card = () => w.db.rows('import_decisions', { run_id: run.id })[0];
      await asUser(AUTHOR, () => w.staging.decide(run.public_id, card().id, { revision: fresh(w, run).revision, value: '7' }));
      expect(card()).toMatchObject({ status: 'resolved', chosen: { value: '7' } });
      const again = () => asUser(AUTHOR, async () => w.validation.revalidateTable(await w.access.reload(run), tableId));
      await again();
      expect(card().status).toBe('resolved');
      subject = '800999888';
      await again();
      expect(card()).toMatchObject({ status: 'open', suggested: { subject: '800999888' } });
    });

    describe('tablas que forman un solo documento (u4-07)', () => {
      /** Two pages of one file; the module says which tables go together. */
      async function pages() {
        const documentTables = jest.fn(async (_scope: { table_id: string; regroup?: boolean }): Promise<string[]> => []);
        const invoice = { ...fakeHandler({ key: 'suppliers', fields: suppliers.fields, matchKeys: [] }), documentTables };
        const w = build({ handlers: [products, invoice as any] });
        const first = await analyzed(w, AUTHOR, [['1', 'Uno']], { target_key: 'suppliers', column_map: SUPPLIER_MAP });
        // The analysis writes both pages; the run is in review once it ends.
        w.db.rows('import_runs', { id: first.run.id })[0].status = 'analyzing';
        const second = await asUser(AUTHOR, async () => {
          const id = (await w.writer.ensureTable(first.run, { source_id: first.source.id, table_key: 's2', locator: 'Hoja 2', layout: 'grid' }))!;
          Object.assign(w.db.rows('import_tables', { id })[0], { target_key: 'suppliers', movement: 'upsert', column_map: SUPPLIER_MAP, status: 'ready' });
          await w.writer.writeRows(first.run, { id, source_id: first.source.id, table_key: 's2' }, [{ row_number: 1, cells: ['2', 'Dos'] }]);
          await w.writer.prepareTable(first.run, id);
          return id;
        });
        w.db.rows('import_runs', { id: first.run.id })[0].status = 'ready';
        documentTables.mockImplementation(async ({ table_id }) => [first.tableId, second].map(String).filter((id) => id !== table_id));
        invoice.validateRows.mockClear();
        const validated = () => (invoice.validateRows.mock.calls as any[]).map(([, scope]) => scope.table_id);
        return { w, run: first.run, first: first.tableId, second, documentTables, validated };
      }

      it('validar una página valida las otras, una vez cada una', async () => {
        const { w, run, first, second, validated } = await pages();
        await asUser(AUTHOR, async () => w.validation.revalidateTable(await w.access.reload(run), first));
        expect(validated()).toEqual([String(first), String(second)]);
      });

      it.each([null, 'products'])('sacar una página (a «%s») valida las que quedan, leídas antes de moverla', async (target_key) => {
        const { w, run, first, second, documentTables, validated } = await pages();
        await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, second, { revision: fresh(w, run).revision, target_key }));
        expect(documentTables).toHaveBeenCalledWith(expect.objectContaining({ table_id: String(second), regroup: true }));
        expect(validated()).toEqual([String(first)]);
      });

      it('un módulo sin documentos no valida ninguna otra tabla', async () => {
        const w = build();
        const { run, tableId } = await analyzed(w, AUTHOR, [['A', 'Uno', '1', 'X']]);
        products.validateRows.mockClear();
        await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: fresh(w, run).revision, target_key: null }));
        expect(products.validateRows).not.toHaveBeenCalled();
      });
    });

    describe('saldos iniciales: una pregunta para toda la importación y una por cuenta (u3-12)', () => {
      const BALANCE_MAP = [{ column_index: 0, header: 'Cuenta', field: 'account_code', decided_by: 'rule' }];
      const PORTFOLIO_MAP = [{ column_index: 0, header: 'Saldo', field: 'balance', decided_by: 'rule' }];
      const D17 = 'opening_includes_subledgers';
      const YES = 'yes:100.00:100.00';
      const ANSWER = `${D17}:receivables`;
      const DOUBLE = 'opening_double_count';
      const option = (value: string) => ({ value, label: value });

      /** Balance and receivables of one run; the cards and D17 are what each test says. */
      async function opening() {
        const question = { options: [option(YES), option('no')], suggested: YES, column: 'receivables', subject: 'run', details: { message: '¿Ya incluyen…?' } };
        const subledgersCards = jest.fn(async (): Promise<(typeof question)[]> => [question]);
        const decisionCards = jest.fn(async (_scope: { decisions: Record<string, string> }): Promise<unknown[]> => []);
        const balance = {
          ...fakeHandler({ key: 'opening_balances', fields: [field('account_code', 'Cuenta', true, ['cuenta'])], matchKeys: [], movements: ['opening_balance'] }),
          decisionCards, decisionKinds: [DOUBLE], subledgersCards,
        };
        const portfolio = fakeHandler({ key: 'receivables_opening', fields: [field('balance', 'Saldo', true, ['saldo'])], matchKeys: [], movements: ['opening_balance'] });
        const w = build({ handlers: [balance as any, portfolio] });
        const { run, source, tableId } = await analyzed(w, AUTHOR, [['130505']], { target_key: 'opening_balances', movement: 'opening_balance', column_map: BALANCE_MAP });
        // The analysis writes both tables; the run is in review once it ends.
        w.db.rows('import_runs', { id: run.id })[0].status = 'analyzing';
        const portfolioId = await asUser(AUTHOR, async () => {
          const id = (await w.writer.ensureTable(run, { source_id: source.id, table_key: 's2', locator: 'Hoja 2', layout: 'grid' }))!;
          Object.assign(w.db.rows('import_tables', { id })[0], { target_key: 'receivables_opening', movement: 'opening_balance', column_map: PORTFOLIO_MAP, status: 'ready' });
          await w.writer.writeRows(run, { id, source_id: source.id, table_key: 's2' }, [{ row_number: 1, cells: ['100'] }]);
          return id;
        });
        w.db.rows('import_runs', { id: run.id })[0].status = 'ready';
        // As every caller does: validates, and settles the run by its cards.
        const again = () => asUser(AUTHOR, async () => {
          await w.validation.revalidateTable(await w.access.reload(run), tableId);
          await w.decisions.settle(await w.access.reload(run));
        });
        const cards = (kind: string) => w.db.rows('import_decisions', { run_id: run.id }).filter((c: any) => c.kind === kind && c.status !== 'obsolete');
        const decide = (card: any, value: string, typed_confirmation?: string) => asUser(BOOKS_READER, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value, typed_confirmation } as any));
        const seen = () => (portfolio.validateRows.mock.calls as any[]).at(-1)?.[1].decisions;
        await again();
        return { w, run, tableId, portfolioId, question, subledgersCards, decisionCards, again, cards, decide, seen };
      }

      it('D17 se pregunta una vez, sin tabla; al responderla la leen las demás tablas', async () => {
        const t = await opening();
        await t.again();
        expect(t.cards(D17)).toEqual([expect.objectContaining({ table_id: null, status: 'open', impact: 'high', chosen: null })]);
        expect(fresh(t.w, t.run).status).not.toBe('ready');
        await t.decide(t.cards(D17)[0], YES);
        expect(t.seen()).toMatchObject({ [ANSWER]: YES });
        // The same question keeps the answer.
        await t.again();
        expect(t.cards(D17)).toEqual([expect.objectContaining({ status: 'resolved', chosen: { value: YES } })]);
      });

      it('D17: si el balance ya es otro se pregunta otra vez; si ya no hay qué preguntar, la tarjeta y su respuesta se van', async () => {
        const t = await opening();
        await t.decide(t.cards(D17)[0], YES);
        t.subledgersCards.mockResolvedValue([{ ...t.question, subject: 'live:7' }]);
        await t.again();
        expect(t.cards(D17)[0]).toMatchObject({ status: 'open', chosen: null });
        expect(t.seen()).not.toHaveProperty(ANSWER);
        await t.decide(t.cards(D17)[0], 'no');
        t.subledgersCards.mockResolvedValue([]);
        await t.again();
        expect(t.cards(D17)).toEqual([]);
        expect(t.seen()).not.toHaveProperty(ANSWER);
      });

      it('D17: una tarjeta por inventario, clientes y proveedores; cada respuesta va por su lado y con diferencia pide CARGAR (u5-39)', async () => {
        const t = await opening();
        const short = { ...t.question, column: 'payables', options: [option('yes:80.00:100.00'), option('no')], suggested: null as unknown as string };
        t.subledgersCards.mockResolvedValue([t.question, short]);
        await t.again();
        const of = (column: string) => t.cards(D17).find((c: any) => c.suggested.column === column);
        expect(t.cards(D17)).toHaveLength(2);
        await t.decide(of('receivables'), 'no');
        expect(of('payables')).toMatchObject({ status: 'open' });
        await expect(t.decide(of('payables'), 'yes:80.00:100.00')).rejects.toThrow();
        await t.decide(of('payables'), 'yes:80.00:100.00', 'CARGAR');
        expect(t.seen()).toMatchObject({ [ANSWER]: 'no', [`${D17}:payables`]: 'yes:80.00:100.00' });
        // Other figures: only that one asks again.
        t.subledgersCards.mockResolvedValue([t.question, { ...short, options: [option('yes:80.00:90.00'), option('no')] }]);
        await t.again();
        expect([of('receivables')?.status, of('payables')?.status]).toEqual(['resolved', 'open']);
      });

      it('anticipos (u6-09): una tarjeta por cuenta para toda la importación; la que declara de más pide CARGAR, y si el balance cambia se pregunta otra vez', async () => {
        const ADVANCES = 'opening_includes_advances';
        const card = (code: string, balance: number, missing: Record<string, number> = {}) => ({
          column: `account:${code}`, options: ['wallets', 'none'].map(option), suggested: null, subject: `${code}|${balance}`,
          details: { message: `¿${code}?`, account_code: code, balance, missing },
        });
        const advancesCards = jest.fn(async (_tenant: unknown, _run: number) => [card('A', 50), card('B', 10, { wallets: 40 })]);
        const wallets = {
          ...fakeHandler({ key: 'wallets_opening', fields: [field('balance', 'Saldo a favor', true, ['saldo'])], matchKeys: [], movements: ['opening_balance'] }),
          advancesCards, atomicity: 'table',
        };
        const w = build({ handlers: [wallets as any] });
        const { run, tableId } = await analyzed(w, AUTHOR, [['50']], {
          target_key: 'wallets_opening', movement: 'opening_balance', column_map: [{ column_index: 0, header: 'Saldo', field: 'balance', decided_by: 'rule' }],
        });
        const again = () => asUser(AUTHOR, async () => {
          await w.validation.revalidateTable(await w.access.reload(run), tableId);
          await w.decisions.settle(await w.access.reload(run));
        });
        const at = (code: string) => w.db.rows('import_decisions', { run_id: run.id }).find((c: any) => c.kind === ADVANCES && c.status !== 'obsolete' && c.suggested.column === `account:${code}`);
        const decide = (code: string, value: string, typed_confirmation?: string) =>
          asUser(AUTHOR, () => w.staging.decide(run.public_id, at(code)!.id, { revision: fresh(w, run).revision, value, typed_confirmation } as any));
        const seen = () => (wallets.validateRows.mock.calls as any[]).at(-1)?.[1].decisions;
        await again();
        expect([at('A'), at('B')]).toEqual([expect.objectContaining({ table_id: null, status: 'open', impact: 'high' }), expect.objectContaining({ table_id: null, status: 'open' })]);
        expect(advancesCards.mock.calls[0][0]).toMatchObject({ store_id: run.store_id, organization_id: run.organization_id });
        expect(fresh(w, run).status).not.toBe('ready');

        await decide('A', 'wallets');
        await expect(decide('B', 'wallets')).rejects.toBeDefined();
        expect(at('B')!.status).toBe('open');
        await decide('B', 'wallets', 'CARGAR');
        expect(seen()).toMatchObject({ [`${ADVANCES}:account:A`]: 'wallets', [`${ADVANCES}:account:B`]: 'wallets' });

        advancesCards.mockResolvedValue([card('A', 60)]);
        await again();
        expect([at('A')!.status, at('B')]).toEqual(['open', undefined]);
        expect(Object.keys(seen()).filter((k) => k.startsWith(ADVANCES))).toEqual([]);
      });

      it('gastos anteriores al corte (u5-41): una tarjeta para toda la importación, sin sugerida; se vuelve a preguntar con otro corte o con más gastos, y se retira si ya no aplica', async () => {
        const KIND = 'opening_includes_expenses';
        const card = (cutoff: string, count: number) => ({
          subject: cutoff,
          options: [option(`included:${cutoff}`), option(`not_included:${cutoff}`)],
          details: { message: `¿${count}?`, count, amount: count * 10, cutoff_date: cutoff },
        });
        const openingCard = jest.fn(async (_tenant: unknown, _run: number): Promise<any> => card('2026-12-31', 2));
        const expenses = {
          ...fakeHandler({ key: 'expenses', fields: [field('amount', 'Total', true, ['total'])], matchKeys: [], movements: ['create'] }),
          openingCard,
        };
        const w = build({ handlers: [expenses as any] });
        const { run, tableId } = await analyzed(w, AUTHOR, [['50'], ['60']], {
          target_key: 'expenses', movement: 'create', column_map: [{ column_index: 0, header: 'Total', field: 'amount', decided_by: 'rule' }],
        });
        const again = () => asUser(AUTHOR, async () => {
          await w.validation.revalidateTable(await w.access.reload(run), tableId);
          await w.decisions.settle(await w.access.reload(run));
        });
        const live = () => w.db.rows('import_decisions', { run_id: run.id }).filter((c: any) => c.kind === KIND && c.status !== 'obsolete');
        const decide = (value: string) =>
          asUser(AUTHOR, () => w.staging.decide(run.public_id, live()[0].id, { revision: fresh(w, run).revision, value } as any));
        const seen = () => (expenses.validateRows.mock.calls as any[]).at(-1)?.[1].decisions[KIND];
        await again();
        expect(live()).toEqual([expect.objectContaining({ table_id: null, status: 'open', impact: 'high', chosen: null })]);
        expect((live()[0].suggested as any).value).toBeNull();
        expect(openingCard.mock.calls[0]).toEqual([{ store_id: run.store_id, organization_id: run.organization_id }, run.id]);
        expect(fresh(w, run).status).toBe('needs_input');

        await decide('included:2026-12-31');
        expect([seen(), fresh(w, run).status]).toEqual(['included:2026-12-31', 'ready']);
        // Fewer expenses: the answer holds and the sheet is not validated twice.
        openingCard.mockResolvedValue(card('2026-12-31', 1));
        expenses.validateRows.mockClear();
        await again();
        expect([live()[0].status, expenses.validateRows.mock.calls.length]).toEqual(['resolved', 1]);
        // More than the ones it listed.
        openingCard.mockResolvedValue(card('2026-12-31', 3));
        await again();
        expect([live()[0].status, seen(), fresh(w, run).status]).toEqual(['open', undefined, 'needs_input']);
        await decide('not_included:2026-12-31');
        // As many as before, but they add up to more: they are other ones.
        openingCard.mockResolvedValue({ ...card('2026-12-31', 3), details: { ...card('2026-12-31', 3).details, amount: 31 } });
        await again();
        expect([live()[0].status, seen()]).toEqual(['open', undefined]);
        await decide('not_included:2026-12-31');
        // Another cut-off.
        openingCard.mockResolvedValue(card('2026-11-30', 3));
        await again();
        expect([live()[0].status, seen()]).toEqual(['open', undefined]);
        await decide('included:2026-11-30');
        openingCard.mockResolvedValue(null);
        await again();
        expect([live(), seen(), fresh(w, run).status]).toEqual([[], undefined, 'ready']);
      });

      describe('gastos anteriores al corte (u5-41): cuándo se vuelve a mirar la pregunta', () => {
        const KIND = 'opening_includes_expenses';
        const CARD = { subject: '2026-12-31', options: [option('included:2026-12-31'), option('not_included:2026-12-31')], details: { message: '¿?', count: 1, amount: 10, cutoff_date: '2026-12-31' } };
        async function asking(rows: string[][]) {
          const openingCard = jest.fn(async (_tenant: unknown, _run: number): Promise<any> => CARD);
          const expenses = {
            ...fakeHandler({ key: 'expenses', fields: [field('amount', 'Total', true, ['total'])], matchKeys: [], movements: ['create'] }),
            openingCard,
          };
          const w = build({ handlers: [expenses as any] });
          const { run, tableId } = await analyzed(w, AUTHOR, rows, {
            target_key: 'expenses', movement: 'create', column_map: [{ column_index: 0, header: 'Total', field: 'amount', decided_by: 'rule' }],
          });
          await asUser(AUTHOR, async () => {
            await w.validation.revalidateTable(await w.access.reload(run), tableId);
            await w.decisions.settle(await w.access.reload(run));
          });
          const status = () => w.db.rows('import_decisions', { run_id: run.id }).filter((c: any) => c.kind === KIND).map((c: any) => c.status);
          return { w, run, tableId, openingCard, status };
        }

        it('quitar el único archivo de gastos retira la pregunta, y la importación deja de esperarla', async () => {
          const t = await asking([['50']]);
          expect([t.status(), fresh(t.w, t.run).status]).toEqual([['open'], 'needs_input']);
          for (const name of ['import_staging_rows', 'import_tables'] as const) {
            const rows = (t.w.db as any).rows(name);
            for (const row of rows) row.run_id = -1;
          }
          t.openingCard.mockResolvedValue(null);
          await asUser(AUTHOR, () => t.w.staging.refreshStockSheets(t.run.public_id, fresh(t.w, t.run).revision));
          expect(t.status()).toEqual(['obsolete']);
          expect(fresh(t.w, t.run).status).toBe('ready');
        });

        it('corregir muchas filas a la vez suma los gastos una sola vez, al final', async () => {
          const t = await asking(Array.from({ length: 1_001 }, () => ['50']));
          for (const row of rowsOf(t.w, t.tableId)) Object.assign(row, { status: 'error', errors: [{ code: 'mal', message: 'mal', severity: 'error' }] });
          t.openingCard.mockClear();
          t.openingCard.mockResolvedValue({ ...CARD, details: { ...CARD.details, count: 1_001 } });
          const { updated } = (await asUser(AUTHOR, () =>
            t.w.staging.bulk(t.run.public_id, t.tableId, { revision: fresh(t.w, t.run).revision, filter: { error_code: 'mal' }, set: { column: '0', value: '70' } } as any),
          )) as any;
          expect([updated, t.openingCard.mock.calls.length]).toEqual([1_001, 1]);
        });
      });

      it('dos hojas de saldos a favor (u6-09): validar una vuelve a leer las que siguen, que muestran el «antes», y no las anteriores', async () => {
        const map = [{ column_index: 0, header: 'Saldo', field: 'balance', decided_by: 'rule' }];
        const wallets = fakeHandler({ key: 'wallets_opening', fields: [field('balance', 'Saldo a favor', true, ['saldo'])], matchKeys: [], movements: ['opening_balance'] });
        const w = build({ handlers: [wallets] });
        const { run, source, tableId: first } = await analyzed(w, AUTHOR, [['50']], { target_key: 'wallets_opening', movement: 'opening_balance', column_map: map });
        w.db.rows('import_runs', { id: run.id })[0].status = 'analyzing';
        const second = await asUser(AUTHOR, async () => {
          const id = (await w.writer.ensureTable(run, { source_id: source.id, table_key: 's2', locator: 'Hoja 2', layout: 'grid' }))!;
          Object.assign(w.db.rows('import_tables', { id })[0], { target_key: 'wallets_opening', movement: 'opening_balance', column_map: map, status: 'ready' });
          await w.writer.writeRows(run, { id, source_id: source.id, table_key: 's2' }, [{ row_number: 1, cells: ['30'] }]);
          return id;
        });
        w.db.rows('import_runs', { id: run.id })[0].status = 'ready';
        const validated = async (id: bigint) => {
          wallets.validateRows.mockClear();
          await asUser(AUTHOR, async () => w.validation.revalidateTable(await w.access.reload(run), id));
          return (wallets.validateRows.mock.calls as any[]).map(([, scope]) => scope.table_id);
        };
        expect([await validated(first), await validated(second)]).toEqual([[String(first), String(second)], [String(second)]]);
      });

      it('responder D17 valida una sola vez la hoja de existencias de la organización (u5-25)', async () => {
        const question = { options: [option(YES), option('no')], suggested: YES, column: 'receivables', subject: 'run', details: { message: '¿Ya incluyen…?' } };
        const subledgersCards = jest.fn(async (..._args: unknown[]) => [{ ...question, column: 'stock' }]);
        const balance = {
          ...fakeHandler({ key: 'opening_balances', fields: [field('account_code', 'Cuenta', true, ['cuenta'])], matchKeys: [], movements: ['opening_balance'] }),
          subledgersCards,
        };
        const stock = {
          ...fakeHandler({ key: 'org_inventory_adjustments', fields: [field('sku', 'SKU', true, ['sku'])], matchKeys: [], movements: ['initial_stock'] }),
          initialStockStores: jest.fn(async () => [7]),
        };
        const w = build({ handlers: [balance as any, stock as any] });
        const { run, tableId } = await analyzed(w, AUTHOR, [['A']], {
          target_key: 'org_inventory_adjustments', movement: 'initial_stock',
          column_map: [{ column_index: 0, header: 'SKU', field: 'sku', decided_by: 'rule' }],
        });
        await asUser(AUTHOR, async () => {
          await w.validation.revalidateTable(await w.access.reload(run), tableId);
          await w.decisions.settle(await w.access.reload(run));
        });
        expect(subledgersCards).toHaveBeenLastCalledWith(expect.anything(), run.id, [7], expect.any(Function));
        const card = w.db.rows('import_decisions', { run_id: run.id }).find((c: any) => c.kind === D17 && c.status === 'open')!;
        stock.validateRows.mockClear();
        await asUser(BOOKS_READER, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: YES } as any));
        expect(stock.validateRows).toHaveBeenCalledTimes(1);
        expect((stock.validateRows.mock.calls as any[])[0][1].decisions).toMatchObject({ [`${D17}:stock`]: YES });
      });

      it('doble conteo: cada cuenta tiene su tarjeta y su respuesta, y se van por separado', async () => {
        const t = await opening();
        const card = (column: string | undefined, ...values: string[]) => ({ kind: DOUBLE, impact: 'high', message: column ?? 'general', options: values.map(option), details: {}, ...(column ? { column } : {}) });
        const all = [card(undefined, 'discount', 'load_anyway'), card('account:1435', '143505', '143510'), card('account:3105', '310505', 'not_in_file')];
        t.decisionCards.mockResolvedValue(all);
        await t.again();
        expect(t.cards(DOUBLE)).toHaveLength(3);
        const at = (message: string) => t.cards(DOUBLE).find((c: any) => c.suggested.details.message === message);
        await t.decide(at('general'), 'discount');
        await t.decide(at('account:1435'), '143510');
        expect(t.decisionCards.mock.calls.at(-1)![0].decisions).toEqual(expect.objectContaining({ [DOUBLE]: 'discount', [`${DOUBLE}:account:1435`]: '143510' }));
        expect(at('account:3105')).toMatchObject({ status: 'open' });
        t.decisionCards.mockResolvedValue(all.slice(0, 2));
        await t.again();
        expect(t.cards(DOUBLE).map((c: any) => [c.suggested.details.message, c.status])).toEqual([['general', 'resolved'], ['account:1435', 'resolved']]);
      });

      it.each([
        ['portfolio_overlap', 'load:1305=70.00/100.00', (...a: string[]) => a.map((account) => ({ account, entries: '70.00' }))],
        ['journal_repeated', 'load_anyway:0123456789ab', (...a: string[]) => a],
      ])('%s: lo respondido se conserva mientras la tarjeta diga lo mismo; con otra cuenta u otro asiento vuelve a preguntar', async (kind, load, accounts) => {
        const t = await opening();
        const card = (listed: string[], value = load) => t.decisionCards.mockResolvedValue([{ kind, impact: 'high', message: 'x', options: [option('exclude'), option(value)], details: { count: listed.length, accounts: accounts(...listed) } }]);
        const status = () => t.cards(kind).map((c: any) => c.status);
        for (const answer of ['exclude', load]) {
          card(['1305', '2205']);
          await t.again();
          const [open] = t.cards(kind);
          if (answer === load) await expect(t.decide(open, load)).rejects.toBeInstanceOf(VendixHttpException);
          await t.decide(open, answer, answer === load ? 'CARGAR' : undefined);
          await t.again();
          expect(status()).toEqual(['resolved']);
          // Fewer of the ones it named: «No cargarlos» still covers them.
          card(['1305']);
          await t.again();
          expect(status()).toEqual(['resolved']);
          card(['1305', '1330']);
          await t.again();
          expect(status()).toEqual(['open']);
        }
        // Another figure is another answer.
        card(['1305', '1330']);
        await t.decide(t.cards(kind)[0], load, 'CARGAR');
        card(['1305', '1330'], `${load}9`);
        await t.again();
        expect(status()).toEqual(['open']);
      });

      it('«Cargar igual» en el doble conteo pide escribir CARGAR', async () => {
        const t = await opening();
        t.decisionCards.mockResolvedValue([{ kind: DOUBLE, impact: 'high', message: 'general', options: [option('discount'), option('load_anyway')], details: {} }]);
        await t.again();
        await expect(t.decide(t.cards(DOUBLE)[0], 'load_anyway')).rejects.toBeInstanceOf(VendixHttpException);
        expect(t.cards(DOUBLE)[0].status).toBe('open');
      });
    });

    describe('plan de cuentas: cada fila depende de las demás (planificador real)', () => {
      const COLUMNS = [...ACCOUNT_MAP, { column_index: 2, header: 'Activa', field: 'is_active', decided_by: 'rule' }];
      const NATURE_COLUMNS = [...ACCOUNT_MAP, { column_index: 2, header: 'Naturaleza', field: 'nature', decided_by: 'rule' }];
      const planned = (code: string, extra: Record<string, unknown> = {}) => ({
        id: Number(code), code, name: `Cuenta ${code}`, parent_code: code.length === 1 ? null : code.slice(0, code.length === 2 ? 1 : -2),
        account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: code.length >= 6, has_lines: false, mapped: [], undone_by_import: false,
        ...extra,
      });
      /** The real target; only what it reads from Postgres is a double. */
      async function puc(rows: string[][], plan = [planned('1'), planned('11'), planned('1105')], column_map: unknown[] = COLUMNS) {
        const prisma = { withoutScope: () => ({ chart_of_accounts: { findMany: async () => [] } }) };
        const fiscal = { findFiscalAccountingEntityId: async () => 25, getFiscalScope: async () => 'STORE' };
        const target = new ChartOfAccountsImportTarget(prisma as any, {} as any, fiscal as any, {} as any, {} as any) as any;
        const w = build({ handlers: [products, target] });
        target.loadPlan = jest.fn(async () => ({
          plan: new Map(plan.map((a) => [a.code, a])),
          mapped: new Map(plan.filter((a) => a.mapped.length > 0).map((a) => [a.code, a.mapped])),
        }));
        target.tableRows = async (_db: unknown, _store: number, table_id: string) =>
          w.db
            .rows('import_staging_rows')
            .filter((r: any) => String(r.table_id) === table_id && !r.excluded)
            .map((r: any) => ({ ...r, id: Number(r.id), table_id, issues: r.errors ?? [] }));
        // The run has no other PUC sheet.
        target.otherSheetCodes = async () => new Set<string>();
        const { run, tableId } = await analyzed(w, AUTHOR, rows, {
          target_key: 'chart_of_accounts', movement: 'chart_upsert', column_map,
        });
        const states = () => rowsOf(w, tableId).map((r: any) => [r.data.code, r.excluded ? 'excluded' : r.status]);
        const edit = (at: number, cells: Record<string, string>) =>
          asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, rowsOf(w, tableId)[at].row_ref, { revision: fresh(w, run).revision, cells }));
        const exclude = (at: number, excluded: boolean) =>
          asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, rowsOf(w, tableId)[at].row_ref, fresh(w, run).revision, excluded));
        const cards = () => w.db.rows('import_decisions', { run_id: run.id }).filter((c: any) => c.status !== 'obsolete');
        return { w, run, tableId, target, states, edit, exclude, cards };
      }
      const issuesAt = (t: { w: World; tableId: bigint }, at: number) => (rowsOf(t.w, t.tableId)[at].errors ?? []).map((i: any) => i.code);

      it('corregir la cuenta padre libera a sus subcuentas; dañarla las vuelve a marcar', async () => {
        const t = await puc([['1110', ''], ['111005', 'Bancos nacionales'], ['111010', 'Bancos del exterior']]);
        expect(t.states()).toEqual([['1110', 'error'], ['111005', 'error'], ['111010', 'error']]);
        expect(issuesAt(t, 1)).toEqual(['parent_error']);

        await t.edit(0, { '1': 'Bancos' });
        expect(t.states()).toEqual([['1110', 'valid'], ['111005', 'valid'], ['111010', 'valid']]);

        await t.edit(0, { '1': '' });
        expect(t.states()).toEqual([['1110', 'error'], ['111005', 'error'], ['111010', 'error']]);
      });

      it('cambiar la naturaleza de una cuenta con movimientos → can_confirm=false hasta excluir la fila, sola o con otras', async () => {
        const plan = [planned('1'), planned('11'), planned('1105'), planned('110505', { has_lines: true })];
        for (const others of [[], [['110510', 'Caja menor', '']]]) {
          const t = await puc([['110505', 'Cuenta 110505', 'Crédito'], ...others], plan, NATURE_COLUMNS);
          const view = () => asUser(AUTHOR, async () => t.w.view.view(await t.w.access.reload(t.run)));
          expect(t.states()[0]).toEqual(['110505', 'error']);
          expect(issuesAt(t, 0)).toEqual(['account_has_entries']);
          expect((await view()).can_confirm).toBe(false);
          await expectHttp(
            asUser(AUTHOR, () => t.w.lifecycle.confirm(t.run.public_id, { revision: fresh(t.w, t.run).revision })),
            409,
            'IMPORT_RUN_STATE_CONFLICT',
          );
          await t.exclude(0, true);
          expect(await view()).toMatchObject({ can_confirm: true, confirm_mode: others.length > 0 ? 'load' : 'save_only' });
        }
      });

      it('excluir o incluir la cuenta padre también cambia a sus subcuentas', async () => {
        const t = await puc([['1110', ''], ['111005', 'Bancos nacionales']]);
        await t.exclude(0, true);
        expect(t.states()).toEqual([['1110', 'excluded'], ['111005', 'warning']]);
        expect(t.cards().map((c: any) => c.kind)).toEqual(['puc_intermediate']);
        await t.exclude(0, false);
        expect(t.states()).toEqual([['1110', 'error'], ['111005', 'error']]);
        expect(t.cards()).toEqual([]);
      });

      it('poner el mismo valor a varias filas llega a todas y valida la tabla una vez', async () => {
        const t = await puc([['1110', 'Bancos', 'quizás'], ['111005', 'Nacionales', 'quizás'], ['111010', 'Exterior']]);
        expect(t.states().map(([, s]) => s)).toEqual(['error', 'error', 'error']);
        t.target.loadPlan.mockClear();
        const res = await asUser(AUTHOR, () =>
          t.w.staging.bulk(t.run.public_id, t.tableId, {
            revision: fresh(t.w, t.run).revision, filter: { error_code: 'invalid_boolean' }, set: { column: '2', value: 'Sí' },
          }),
        );
        expect(res.updated).toBe(2);
        expect(t.states().map(([, s]) => s)).toEqual(['valid', 'valid', 'valid']);
        expect(t.target.loadPlan).toHaveBeenCalledTimes(1);
      });

      it('el mismo código con otro formato abre la tarjeta de repetidas; al excluir uno, el otro queda', async () => {
        const t = await puc([['1105.10', 'Caja A'], ['110510', 'Caja B']]);
        expect(t.cards().map((c: any) => c.kind)).toEqual(['duplicate']);
        expect(rowsOf(t.w, t.tableId).map((r: any) => r.action)).toEqual(['skip', 'create']);
        await t.exclude(1, true);
        expect(rowsOf(t.w, t.tableId)[0]).toMatchObject({ action: 'create', status: 'valid' });
      });

      it('la confirmación escrita vuelve a pedirse si aparece otra cuenta, no por más auxiliares de la misma', async () => {
        const leaf = { mapped: ['Caja general'] };
        const t = await puc(
          [['11050501', 'Caja menor'], ['110599', 'Otra'], ['110598', 'Más']],
          [planned('1'), planned('11'), planned('1105'), planned('110505', leaf), planned('110510', leaf)],
        );
        const card = () => t.cards().find((c: any) => c.kind === 'puc_leaf_mapped')!;
        await asUser(AUTHOR, () =>
          t.w.staging.decide(t.run.public_id, card().id, { revision: fresh(t.w, t.run).revision, value: 'create', typed_confirmation: 'CARGAR' }),
        );
        expect(card()).toMatchObject({ status: 'resolved' });

        await t.edit(1, { '0': '11050502' });
        expect(card()).toMatchObject({ status: 'resolved' });

        await t.edit(2, { '0': '11051001' });
        expect(card()).toMatchObject({ status: 'open' });
        expect(card().suggested.details.accounts).toEqual(['110505', '110510']);
        expect(issuesAt(t, 0)).toContain('decision_required');
        expect(fresh(t.w, t.run).status).toBe('needs_input');
      });
    });
  });

  describe('saldos iniciales (u3-10)', () => {
    const balances = fakeHandler({
      key: 'opening_balances',
      fields: [field('account_code', 'Cuenta', true, ['cuenta'])],
      matchKeys: [],
      movements: ['opening_balance'],
    });
    const OPENING = {
      target_key: 'opening_balances',
      movement: 'opening_balance',
      column_map: [{ column_index: 0, header: 'Cuenta', field: 'account_code', decided_by: 'rule' }],
    };

    it('`result_accounts` pide escribir CARGAR solo cuando la opción es la del corte al 31 de diciembre', async () => {
      const w = build({ handlers: [products, balances] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      for (const [value, typed] of [['load', false], ['load_december', true]] as const) {
        w.db.rows('import_decisions', { run_id: run.id }).forEach((c: any) => Object.assign(c, { status: 'obsolete' }));
        const card = await asUser(AUTHOR, async () =>
          w.decisions.ensure(await w.access.reload(run), { kind: 'result_accounts', table_id: tableId, impact: 'high', options: [{ value, label: 'Cargarlas tal cual' }] }),
        );
        expect(w.decisions.toView(card as any).requires_typed_confirmation).toBe(typed);
        expect(w.decisions.requiresTypedConfirmation('result_accounts', value)).toBe(typed);
      }
    });

    it('«Reemplazar» pide escribir CARGAR solo si quedan saldos viejos al lado, y uno nuevo vuelve a preguntar', async () => {
      const w = build({ handlers: [products, balances] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      const ask = (value: string) =>
        asUser(AUTHOR, async () =>
          w.decisions.ensure(await w.access.reload(run), {
            kind: 'opening_exists', table_id: tableId, impact: 'high', options: [{ value, label: 'Reemplazar' }, { value: 'skip', label: 'Cancelar' }],
          }),
        );
      const card = await ask('replace:41');
      expect(w.decisions.toView(card as any).requires_typed_confirmation).toBe(false);
      expect(w.decisions.requiresTypedConfirmation('opening_exists', 'replace:41')).toBe(false);
      await asUser(AUTHOR, () => w.decisions.choose(run.id, card.id, 'replace:41'));
      expect(await ask('replace:41')).toMatchObject({ status: 'resolved' });

      const beside = await ask('replace:41+0a1b2c3d');
      expect(beside).toMatchObject({ status: 'open', chosen: null });
      expect(w.decisions.toView(beside as any).requires_typed_confirmation).toBe(true);
      expect(w.decisions.requiresTypedConfirmation('opening_exists', 'replace:41+0a1b2c3d')).toBe(true);
      expect(w.decisions.requiresTypedConfirmation('opening_exists', 'skip')).toBe(false);
    });

    it('«No está en el archivo» con saldo en su grupo (§6.4): cargar así pide CARGAR; los lados de las cuentas, no', async () => {
      const w = build({ handlers: [products, balances] });
      expect(['absent_ok:0a1b2c3d', 'load_anyway', 'sides_ok:0a1b2c3d', 'discount', 'not_in_file'].map((v) => w.decisions.requiresTypedConfirmation('opening_double_count', v)))
        .toEqual([true, true, false, false, false]);
    });

    it('inventario inicial (§6.5.1): elegir otras cargas de la tarjeta no pide CARGAR, pero vuelve a preguntar con sus cifras; una que no muestra, no', async () => {
      const w = build({ handlers: [products, balances] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      const both = 'revert=r1s1+r2s1~0123456789ab';
      const one = 'revert=r2s1!~ba9876543210';
      const ask = (values: string[]) =>
        asUser(AUTHOR, async () =>
          w.decisions.ensure(await w.access.reload(run), {
            kind: 'auto_entries_overlap', table_id: tableId, impact: 'high',
            options: values.map((value) => ({ value, label: value })),
            details: { groups: [{ key: 'r1s1' }, { key: 'r2s1' }] },
          }),
        );
      const card = await ask([both, 'keep']);
      expect(w.decisions.toView(card as any).requires_typed_confirmation).toBe(true);
      const decide = (value: string, typed_confirmation?: string) =>
        asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value, typed_confirmation }));
      const stored = () => w.db.rows('import_decisions', { id: card.id })[0];
      await expect(decide('revert=r9s1')).rejects.toThrow('Esa opción no está en la tarjeta.');
      await expect(decide(one, 'CARGAR')).rejects.toThrow('Esa opción no está en la tarjeta.');
      await decide('revert=r2s1');
      expect(stored().chosen).toMatchObject({ value: 'revert=r2s1' });
      // The target lists the pick with its figures: it is not an answer until they are accepted.
      expect(await ask([both, one, 'keep'])).toMatchObject({ status: 'open', chosen: null });
      await expect(decide(one)).rejects.toThrow('Escribe CARGAR para confirmar.');
      await decide(one, 'CARGAR');
      expect(await ask([both, one, 'keep'])).toMatchObject({ status: 'resolved' });
      expect([both, 'keep', 'import_anyway'].map((v) => w.decisions.requiresTypedConfirmation('auto_entries_overlap', v))).toEqual([false, true, true]);
    });

    it('al cambiar una hoja de asientos, las otras que comparan el inventario se validan otra vez; las demás no', async () => {
      const validateRows = jest.fn(async () => []);
      const journal = Object.assign(
        fakeHandler({ key: 'journal_entries', fields: [field('account_code', 'Cuenta', true, ['cuenta'])], matchKeys: [], movements: ['journal_entry'] }),
        { validateRows },
      );
      const w = build({ handlers: [products, journal] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'journal_entries', movement: 'journal_entry' });
      const record = await asUser(AUTHOR, () => w.access.reload(run));
      const after = async (id: bigint) => {
        validateRows.mockClear();
        await asUser(AUTHOR, () => w.validation.revalidateStockSheets(record as any, { id, target_key: 'journal_entries', movement: 'journal_entry' } as any));
        return validateRows.mock.calls.length > 0;
      };
      expect(await after(BigInt(9_999))).toBe(false);
      await asUser(AUTHOR, () =>
        w.decisions.ensure(record as any, { kind: 'auto_entries_overlap', table_id: tableId, impact: 'high', options: [{ value: 'keep', label: 'Cargar todo' }] }),
      );
      expect(await after(BigInt(9_999))).toBe(true);
      expect(await after(tableId)).toBe(false);
      // The one that asks about the inventory the entries do not bring also depends on the other sheets.
      const [card] = w.db.rows('import_decisions', { kind: 'auto_entries_overlap' });
      card.status = 'obsolete';
      expect(await after(BigInt(9_999))).toBe(false);
      card.kind = 'stock_difference';
      card.status = 'open';
      expect(await after(BigInt(9_999))).toBe(true);
    });

    it('los totales del balance salen en la tabla, se reemplazan al validar otra vez y respetan los demás avisos', async () => {
      let difference = '1.000';
      const told = Object.assign(
        fakeHandler({ key: 'opening_balances', fields: [field('account_code', 'Cuenta', true, ['cuenta'])], matchKeys: [], movements: ['opening_balance'] }),
        { tableNotices: jest.fn(async () => [{ key: 'imports.notice.opening_totals', params: { debits: '5.000', credits: '4.000', difference } }]) },
      );
      const w = build({ handlers: [products, told] });
      const other = { key: 'imports.notice.remembered', params: { date: '2026-12-04' } };
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      w.db.rows('import_tables', { id: tableId })[0].decided_by = { notices: [other] };
      const notices = async () => {
        await asUser(AUTHOR, async () => w.validation.revalidateTable((await w.access.reload(run)) as any, tableId));
        return (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).tables[0].notices;
      };
      expect(await notices()).toEqual([other, { key: 'imports.notice.opening_totals', params: { debits: '5.000', credits: '4.000', difference: '1.000' } }]);
      difference = '0';
      expect(await notices()).toEqual([other, { key: 'imports.notice.opening_totals', params: { debits: '5.000', credits: '4.000', difference: '0' } }]);
    });

    it('el inventario que falta o que espera: las cifras y el asiento, solo a quien puede leer asientos (u5-33)', async () => {
      const w = build({ handlers: [products, balances] });
      const { run, tableId } = await analyzed(w, AUTHOR, [['110505']], OPENING);
      const other = { key: 'imports.notice.remembered', params: { date: '2026-12-04' } };
      w.db.rows('import_tables', { id: tableId })[0].decided_by = {
        notices: [
          other,
          { key: 'imports.notice.initial_stock_missing', params: { amount: '300.00', message: 'Faltan $300 de inventario', general: 'Falta inventario en tu contabilidad' } },
          { key: 'imports.notice.initial_stock_waiting', params: { loads: '1', message: 'el asiento AE-2026-000007, de Octubre 2026', general: 'Falta 1 carga' } },
          { key: 'imports.notice.initial_stock_elsewhere', params: { loads: '1', message: '1 carga inicial, por $400: está en 199505', general: '1 carga inicial no está en tu cuenta de inventario' } },
          // Saved before it had a text without figures.
          { key: 'imports.notice.initial_stock_elsewhere', params: { loads: '1', message: 'por $500: está en 199505' } },
        ],
      };
      const seen = async (extra: string[]) =>
        (await asUser({ ...AUTHOR, permissions: [...AUTHOR.permissions, ...extra] }, async () => w.view.view(await w.access.reload(run)))).tables[0].notices;
      expect(AUTHOR.permissions).not.toContain('store:accounting:journal_entries:read');
      expect(await seen([])).toEqual([
        other,
        { key: 'imports.notice.initial_stock_missing', params: { message: 'Falta inventario en tu contabilidad' } },
        { key: 'imports.notice.initial_stock_waiting', params: { message: 'Falta 1 carga' } },
        { key: 'imports.notice.initial_stock_elsewhere', params: { message: '1 carga inicial no está en tu cuenta de inventario' } },
        { key: 'imports.notice.initial_stock_elsewhere', params: { message: expect.stringMatching(/^[^$\d]*Pide el detalle[^$\d]*$/) } },
      ]);
      expect(await seen(['store:accounting:journal_entries:read'])).toEqual([
        other,
        { key: 'imports.notice.initial_stock_missing', params: { amount: '300.00', message: 'Faltan $300 de inventario' } },
        { key: 'imports.notice.initial_stock_waiting', params: { loads: '1', message: 'el asiento AE-2026-000007, de Octubre 2026' } },
        { key: 'imports.notice.initial_stock_elsewhere', params: { loads: '1', message: '1 carga inicial, por $400: está en 199505' } },
        { key: 'imports.notice.initial_stock_elsewhere', params: { loads: '1', message: 'por $500: está en 199505' } },
      ]);
    });

    it('cuando cambia el PUC de la importación, el balance se valida otra vez; con productos no', async () => {
      const w = build({ handlers: [products, accounts, balances] });
      const { run } = await analyzed(w, AUTHOR, [['110505'], ['310505']], OPENING);
      const record = await asUser(AUTHOR, () => w.access.reload(run));
      const after = async (target_key: string, movement: string) => {
        balances.validateRows.mockClear();
        await asUser(AUTHOR, () => w.validation.revalidateStockSheets(record as any, { id: BigInt(9_999), target_key, movement } as any));
        return balances.validateRows.mock.calls.length > 0;
      };
      expect(await after('chart_of_accounts', 'chart_upsert')).toBe(true);
      expect(await after('products', 'create')).toBe(false);
    });
  });

  // ─── Edit API ───────────────────────────────────────────────────────────

  it('cambiar el mapeo de una columna revalida la tabla y sube la revisión; revisión vieja → 409', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    const res = await asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '1', { revision: run.revision, field: null }));
    expect(res.revision).toBe(run.revision + 1);
    expect(rowsOf(w, tableId)[0].status).toBe('error'); // name is required
    const cols = await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId));
    expect(cols.required_missing).toEqual(['name']);
    // D20: the fields to map by hand, with the name the person reads (u5-03a).
    expect(cols.fields).toContainEqual({ key: 'name', label: 'Nombre', required: true, type: 'string' });
    expect(cols.fields).toContainEqual({ key: 'price', label: 'Precio', required: false, type: 'money' });
    expect(cols.columns[0].samples).toEqual(['SKU-1', 'SKU-2']);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '1', { revision: run.revision, field: 'name' })),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
  });

  it('excluir e incluir una fila (con revisión y 409)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
    const row = rowsOf(w, tableId)[0];
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, row.row_ref, run.revision, true));
    expect(rowsOf(w, tableId)[0]).toMatchObject({ excluded: true, status: 'excluded' });
    let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.tables[0].counts.excluded).toBe(1);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, row.row_ref, run.revision, false)),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, row.row_ref, run.revision + 1, false));
    expect(rowsOf(w, tableId)[0]).toMatchObject({ excluded: false, status: 'valid' });
    view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.tables[0].counts.excluded).toBe(0);
  });

  it('mover la tabla a otro módulo (con revisión y 409) y «No importar esta hoja»', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [['110505', 'Caja', 'x', 'y', 'z']]);
    await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision, target_key: 'chart_of_accounts' }));
    const table = w.db.rows('import_tables', { id: tableId })[0];
    expect(table.target_key).toBe('chart_of_accounts');
    expect(table.movement).toBe('chart_upsert');
    await expectHttp(
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision, target_key: 'products' })),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
    await expectHttp(
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision + 1, target_key: 'products', movement: 'chart_upsert' })),
      422,
      'IMPORT_ROW_INVALID',
    );
    await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision + 1, target_key: null }));
    expect(w.db.rows('import_tables', { id: tableId })[0].status).toBe('skipped');
    // Revisar has to tell it from a table that loads: its rows and its module stay (u5-03a).
    w.db.rows('import_tables', { id: tableId })[0].row_ledger = { received: 8 };
    const left = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(left.tables[0]).toMatchObject({ left_out: true, received_rows: 8 });
  });

  it('«Con dudas» sin los repetidos: match=none deja solo las filas que no repiten nada (u5-03a)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
    const rows = rowsOf(w, tableId);
    for (const row of rows) row.status = 'warning';
    rows[0].matched_by = 'sku';
    rows[1].matched_by = 'name';
    const page = (query: Record<string, unknown>) => asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, query));
    expect((await page({ status: 'warning' })).total).toBe(3);
    const doubts = await page({ status: 'warning', match: 'none' });
    expect(doubts.rows.map((r) => r.row_number)).toEqual([rows[2].row_number]);
  });

  it('un borrador revisado antes trae la categoría y la marca que se crean, sin revisarlo otra vez (u5-55)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const stored = (field: string, message: string) => ({ code: 'will_create_reference', field, message, severity: 'warning' });
    rowsOf(w, tableId)[0].errors = [stored('category_names', 'Se creará la categoría «Lácteos».'), stored('brand_name', 'Se creará la marca «La «Fina»».'), { ...stored('brand_name', 'Otra'), reference: 'Prueba' }] as any;
    const { rows } = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, {}));
    expect(rows[0].issues.map((i) => (i as { reference?: string }).reference)).toEqual(['Lácteos', 'La «Fina»', 'Prueba']);
  });

  it('un motivo se cuenta por su dato en toda la tabla: «212 filas: precio vacío» (u5-03)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
    const issue = (field: string) => ({ code: 'required', field, message: 'Falta', severity: 'error' });
    const reasons = [[issue('base_price')], [issue('base_price'), issue('sku')], [issue('sku')]];
    rowsOf(w, tableId).forEach((row, i) => Object.assign(row, { action: 'error', status: 'error', errors: reasons[i] }));
    const total = async (query: Record<string, unknown>) =>
      (await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { page_size: 1, error_code: 'required', ...query }))).total;
    expect(await total({})).toBe(3);
    expect(await total({ error_field: 'base_price' })).toBe(2);
    expect(await total({ error_field: 'name' })).toBe(0);
  });

  it('cada cuenta que falta se cuenta y se corrige sola, en toda la tabla: las demás no se tocan (u5-03)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
    const missing = (code: string) => ({ code: 'account_missing', field: 'category', message: `${code} no está en tu plan de cuentas.`, severity: 'error' });
    rowsOf(w, tableId).forEach((row, i) => Object.assign(row, { action: 'error', status: 'error', errors: [missing(i === 1 ? 'X-2' : 'X-1')] }));
    const message = missing('X-1').message;
    const page = await asUser(AUTHOR, () =>
      w.view.rowsPage(run as any, tableId, { page_size: 1, error_code: 'account_missing', error_field: 'category', error_message: message }),
    );
    expect(page.total).toBe(2);
    const res = await asUser(AUTHOR, () =>
      w.staging.bulk(run.public_id, tableId, {
        revision: run.revision,
        filter: { error_code: 'account_missing', column: '3', message },
        set: { column: '3', value: 'Otra' },
      }),
    );
    expect(res.updated).toBe(2);
    expect(rowsOf(w, tableId).map((r) => r.raw.edits?.['3'])).toEqual(['Otra', undefined, 'Otra']);
  });

  it('los repetidos se cuentan por grupo y por lo que se eligió para cada uno, sin las excluidas (u6-18)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [1, 2, 3, 4, 5, 6, 7, 8].map((i) => productRow(i)));
    const chosen: [string | null, string, string | null, boolean?][] = [
      ['sku', 'update', 'update'],
      ['barcode', 'update', 'replace'],
      ['sku', 'error', 'create_separate'],
      // Something else to correct: repeated, but nothing happens to it yet.
      ['sku', 'error', 'update'],
      ['name', 'skip', null],
      ['other_store', 'update', 'update'],
      ['sku', 'update', 'replace', true],
      [null, 'create', null],
    ];
    rowsOf(w, tableId).forEach((row, i) => {
      const [matched_by, action, existing_choice, excluded = false] = chosen[i];
      Object.assign(row, { matched_by, action, existing_choice, excluded });
    });
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.tables[0].existing).toEqual({
      existing: 4,
      possible: 1,
      other_store: 1,
      choices: {
        existing: { update: 1, replace: 1, create_separate: 1, keep: 0 },
        possible: { update: 0, replace: 0, create_separate: 0, keep: 1 },
        other_store: { update: 1, replace: 0, create_separate: 0, keep: 0 },
      },
    });
  });

  it('«Importar esta hoja»: una tabla ignorada recibe destino y vuelve al análisis', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], { target_key: null, movement: null, status: 'skipped' });
    w.db.rows('import_tables', { id: tableId })[0].decided_by = { ignored_reason: 'duplicate' };
    let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.tables[0].ignored_reason).toBe('duplicate');
    await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision, target_key: 'products' }));
    const table = w.db.rows('import_tables', { id: tableId })[0];
    expect(table.status).toBe('pending');
    expect(table.target_key).toBe('products');
    expect(table.decided_by.ignored_reason).toBeUndefined();
    expect(rowsOf(w, tableId)[0].data.sku).toBe('SKU-1');
    view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.tables[0].ignored_reason).toBeUndefined();
  });

  it.each([
    ['una hoja oculta', { status: 'unsupported', unsupported_kind: 'hidden_sheet', decided_by: {} }, 'está oculta'],
    ['una tabla de solo totales', { status: 'skipped', decided_by: { ignored_reason: 'totals' } }, 'solo trae filas de totales'],
  ])('mover %s se rechaza y dice por qué', async (_what, set, text) => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [], { target_key: null, movement: null });
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], set);
    const error: any = await asUser(AUTHOR, () =>
      w.staging.moveTable(run.public_id, tableId, { revision: run.revision, target_key: 'products' }),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getResponse().message).toContain(text);
    expect(w.db.rows('import_tables', { id: tableId })[0]).toMatchObject({ target_key: null, status: set.status });
  });

  it('excluir por código de error solo excluye esas filas y sube la revisión', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { category: '' }), productRow(2), productRow(3, { category: '' })]);
    const res = await asUser(AUTHOR, () =>
      w.staging.excludeByError(run.public_id, tableId, { revision: run.revision, error_code: 'category_empty' }),
    );
    expect(res).toEqual({ updated: 2, revision: run.revision + 1 });
    expect(rowsOf(w, tableId).map((r) => r.excluded)).toEqual([true, false, true]);
  });

  it('PATCH bulk: 212 filas «Categoría vacía» → «General» deja 0 errores de ese código', async () => {
    const w = build();
    const rows = Array.from({ length: 600 }, (_, i) => productRow(i + 1, i < 212 ? { category: '' } : {}));
    const { run, tableId } = await analyzed(w, AUTHOR, rows);
    expect(w.db.rows('import_staging_rows', { table_id: tableId }).filter((r) => r.errors.some((e: any) => e.code === 'category_empty'))).toHaveLength(212);
    const res = await asUser(AUTHOR, () =>
      w.staging.bulk(run.public_id, tableId, {
        revision: run.revision,
        filter: { error_code: 'category_empty', column: '3' },
        set: { column: '3', value: 'General' },
      }),
    );
    expect(res).toEqual({ updated: 212, revision: run.revision + 1 });
    const after = w.db.rows('import_staging_rows', { table_id: tableId });
    expect(after.filter((r) => r.errors.some((e: any) => e.code === 'category_empty'))).toHaveLength(0);
    expect(after.filter((r) => r.data.category === 'General')).toHaveLength(212);
  });

  it('DELETE de una fila que no es manual → 409', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.deleteRow(run.public_id, tableId, rowsOf(w, tableId)[0].row_ref, run.revision)),
      409,
      'IMPORT_RUN_STATE_CONFLICT',
    );
    expect(rowsOf(w, tableId)).toHaveLength(1);
  });

  // ─── Layout (§7.6) ──────────────────────────────────────────────────────

  describe('layout', () => {
    it('separar por «;» crea N columnas', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [['P-1;Arroz;3000'], ['P-2;Frijol;5000']], {
        layout: 'raw',
        column_map: [],
        source: { format_class: 'text' },
      });
      await asUser(AUTHOR, () =>
        w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops: [{ op: 'split', col: 0, separator: ';' }] }),
      );
      const cols = await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId));
      expect(cols.columns).toHaveLength(3);
      expect(cols.columns.map((c) => c.samples[0])).toEqual(['P-1', 'Arroz', '3000']);
    });

    it('las columnas traen los ajustes vigentes, si la tabla se puede reacomodar y el tipo de cada campo (u5-03)', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [['P-1;Arroz;3000']], {
        layout: 'raw',
        column_map: [],
        source: { format_class: 'text' },
      });
      const ops = [{ op: 'split', col: 0, separator: ';' }];
      await asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops }));
      const cols = await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId));
      expect(cols.layout_ops).toEqual([{ ...ops[0], parts: 3 }]);
      // «Revisar» sends them back as they came, with the next adjustment.
      const current = await w.access.reload(run);
      await asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: current.revision, ops: cols.layout_ops }));
      const again = await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId));
      expect(again.layout_ops).toEqual(cols.layout_ops);
      expect(cols.structural).toBe(true);
      expect(cols.fields.find((f) => f.key === 'price')).toMatchObject({ type: 'money' });

      const grid = build();
      const other = await analyzed(grid, AUTHOR, [productRow(1)]);
      const plain = await asUser(AUTHOR, async () => grid.view.columns(await grid.access.reload(other.run), other.tableId));
      expect(plain).toMatchObject({ layout_ops: [], structural: false });
    });

    it('una operación estructural sobre una tabla leída con IA (L) → 422 con details', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], { table_key: 'ai-p1' });
      const e = await expectHttp(
        asUser(AUTHOR, () =>
          w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops: [{ op: 'merge', cols: [1, 2] }] }),
        ),
        422,
        'IMPORT_TABLE_LAYOUT_INVALID',
      );
      expect(JSON.stringify((e.getResponse() as any).details)).toContain('"index":0');
      expect(fresh(w, run).revision).toBe(run.revision);
    });

    it('merge sobre una hoja (grid) → 422 grid_table; drop_rows con más de 2.000 filas → 422', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
      const e = await expectHttp(
        asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops: [{ op: 'merge', cols: [1, 2] }] })),
        422,
        'IMPORT_TABLE_LAYOUT_INVALID',
      );
      expect(JSON.stringify((e.getResponse() as any).details)).toContain('grid_table');
      const refs = Array.from({ length: 2_001 }, (_, i) => `r${i}`);
      await expectHttp(
        asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops: [{ op: 'drop_rows', row_refs: refs }] })),
        422,
        'IMPORT_TABLE_LAYOUT_INVALID',
      );
      expect(fresh(w, run).revision).toBe(run.revision);
    });
  });

  // ─── Pages, extension, budget, row limit ────────────────────────────────

  it('páginas 3–4 con failed_ai → excluirlas: can_confirm=true y sus filas se van', async () => {
    const w = build();
    const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
      source: { format_class: 'pdf_scan', pages_total: 4, pages_failed_ai: [{ page: 3, code: 'timeout' }, { page: 4, code: 'timeout' }], ai_batches: [{ pages: [3, 4], status: 'failed' }] },
    });
    // two rows came from pages 3-4 of the document
    const pageRows = await asUser(AUTHOR, async () => {
      const t = w.db.rows('import_tables', { id: tableId })[0];
      const record = await w.access.reload(run);
      w.db.rows('import_runs', { id: run.id })[0].status = 'analyzing';
      await w.writer.writeRows(await w.access.reload(run), t as any, [
        { row_number: 3, cells: productRow(3), page: 3, row_in_page: 1 },
        { row_number: 4, cells: productRow(4), page: 4, row_in_page: 1 },
      ]);
      w.db.rows('import_runs', { id: run.id })[0].status = record.status;
      await w.writer.prepareTable(await w.access.reload(run), tableId);
      return rowsOf(w, tableId).filter((r) => /:p[34]:/.test(r.row_ref));
    });
    expect(pageRows).toHaveLength(2);
    let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.can_confirm).toBe(false);

    const res = await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [3, 4] }));
    expect(res.rows_removed).toBe(2);
    expect(rowsOf(w, tableId)).toHaveLength(2);
    const s = w.db.rows('import_sources', { id: source.id })[0];
    expect(s.pages_failed_ai).toEqual([]);
    expect(s.ai_batches[0].status).toBe('excluded');
    view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.can_confirm).toBe(true);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [9] })),
      422,
      'IMPORT_AI_RANGE_INVALID',
    );
  });

  it('u4-06: una página excluida queda marcada como excluida aunque se hubiera leído, y su compañera de lote sigue fallida', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
      source: {
        format_class: 'pdf',
        pages_total: 4,
        pages_failed_ai: [{ page: 4, code: 'timeout' }],
        ai_batches: [
          { pages: [3, 4], status: 'failed' },
          { pages: [3], mode: 'reread', status: 'saved' },
        ],
      },
    });
    await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [1, 3] }));
    const s = w.db.rows('import_sources', { id: source.id })[0];
    expect(s.ai_batches.map((b: any) => [b.pages, b.status])).toEqual([
      [[3], 'excluded'],
      [[4], 'failed'],
      [[3], 'saved'],
      [[1, 3], 'excluded'],
    ]);
    expect(s.pages_failed_ai).toEqual([{ page: 4, code: 'timeout' }]);
  });

  it('u4-06: páginas 3–4 failed_ai escritas a mano → se puede cargar; si una tabla queda fuera, la página vuelve a frenar', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
      source: { format_class: 'pdf', pages_total: 4, pages_failed_ai: [{ page: 3, code: 'timeout' }, { page: 4, code: 'timeout' }], ai_batches: [{ pages: [3, 4], status: 'failed' }] },
    });
    const canConfirm = async () => (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).can_confirm;
    const write = async (page: number) => {
      const { table_id } = await asUser(AUTHOR, () =>
        w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id, page }),
      );
      return w.db.rows('import_tables', { id: BigInt(table_id) })[0];
    };
    expect(await canConfirm()).toBe(false);
    await write(3);
    expect(await canConfirm()).toBe(false);
    const manual = await write(4);
    expect(await canConfirm()).toBe(true);
    manual.status = 'skipped';
    expect(await canConfirm()).toBe(false);
  });

  describe('u6-23: una foto a medio leer no se carga', () => {
    /** Its first part was read; the second one failed for the configuration of the AI. */
    const half = async (w: World) => {
      const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
        table_key: 'ai-p1',
        source: { format_class: 'image', pages_total: 1, pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }, { pages: [1], mode: 'strip', status: 'failed' }] },
      });
      for (const row of rowsOf(w, tableId)) row.row_ref = `${source.id}:p1:f${row.row_number}`;
      const view = () => asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      const confirm = () => asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: fresh(w, run).revision }));
      return { run, source, tableId, view, confirm };
    };

    it('la vista la muestra por resolver, «Importar» se rechaza y no se encola nada', async () => {
      const w = build();
      const { view, confirm } = await half(w);
      const seen = await view();
      expect(seen.can_confirm).toBe(false);
      expect(seen.sources[0]).toMatchObject({ pages_unread: [], pages_failed_ai: [{ page: 1, code: 'skipped' }] });
      expect(seen.available_actions).toEqual(expect.arrayContaining(['exclude_pages', 'manual_entry']));
      await expectHttp(confirm(), 409);
      expect(w.launcher.launch).not.toHaveBeenCalled();
    });

    it('excluida o escrita a mano, se puede importar sin ninguna fila de la mitad leída', async () => {
      for (const solve of ['exclude', 'write']) {
        const w = build();
        const { run, source, tableId, view } = await half(w);
        // Another file of the same import, complete.
        const list = seedSource(w, run, {});
        fresh(w, run).status = 'analyzing';
        const complete = await asUser(AUTHOR, async () => {
          const record = await w.access.reload(run);
          const id = (await w.writer.ensureTable(record, { source_id: list.id, table_key: 's1', locator: 'Hoja 1', layout: 'grid' }))!;
          Object.assign(w.db.rows('import_tables', { id })[0], { target_key: 'products', movement: 'upsert', column_map: PRODUCT_MAP, status: 'pending' });
          await w.writer.writeRows(record, { id, source_id: list.id, table_key: 's1' }, [{ row_number: 1, cells: productRow(3) }] as never);
          await w.writer.prepareTable(record, id);
          return id;
        });
        fresh(w, run).status = 'ready';
        expect((await view()).can_confirm).toBe(false);
        const revision = fresh(w, run).revision;
        await asUser<unknown>(AUTHOR, () =>
          solve === 'exclude'
            ? w.staging.excludePages(run.public_id, source.id, { revision, pages: [1] })
            : w.staging.createManualTable(run.public_id, { revision, target_key: 'products', source_id: source.id, page: 1 }),
        );
        expect(rowsOf(w, tableId)).toEqual([]);
        expect(rowsOf(w, complete)).toHaveLength(1);
        const seen = await view();
        expect(seen.sources[0]).toMatchObject({ pages_unread: [], pages_failed_ai: [] });
        expect([solve, seen.can_confirm]).toEqual([solve, true]);
      }
    });

    it('en una pausa de la IA sigue esperando; las páginas completas de un PDF no frenan', async () => {
      const w = build();
      const { run, view } = await half(w);
      Object.assign(fresh(w, run), { status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect((await view()).sources[0]).toMatchObject({ pages_unread: [1], pages_failed_ai: [] });

      const { run: pdf } = await analyzed(w, AUTHOR, [productRow(1)], {
        table_key: 'ai-p1',
        source: { format_class: 'pdf', pages_total: 2, pages_pending: [], ai_batches: [{ pages: [1, 2], mode: 'image', status: 'saved' }] },
      });
      const seen = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(pdf)));
      expect(seen.sources[0].pages_failed_ai).toEqual([]);
      expect(seen.can_confirm).toBe(true);
    });
  });

  it('u5-34: una página que la IA nunca empezó, escrita a mano y omitida después, vuelve a salir por resolver', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], { source: { format_class: 'pdf', pages_total: 2, pages_pending: [2], ai_batches: [] } });
    const pages = async () => (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).sources.find((s) => s.source_id === source.id)!.pages_failed_ai.map((p) => p.page);
    const { table_id } = await asUser(AUTHOR, () =>
      w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id, page: 2 }),
    );
    expect(await pages()).toEqual([]);
    await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, BigInt(table_id), { revision: fresh(w, run).revision, target_key: null }));
    expect(await pages()).toEqual([2]);
    await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [2] }));
    expect(await pages()).toEqual([]);
  });

  it.each([['sin terminar', { pages_pending: [1] }], ['que falló en su segunda parte', { pages_failed_ai: [{ page: 1, code: 'timeout' }] }]])(
    'u6-23: escribir a mano una foto %s quita las filas que la IA alcanzó a leer de ella, y deja las de la persona',
    async (_what, pages) => {
      const w = build();
      const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
        source: { format_class: 'image', pages_total: 1, ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }], ...pages },
      });
      const half = w.db.insert('import_tables', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, source_id: source.id, table_key: 'ai-p1' });
      w.db.insert('import_staging_rows', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id: half.id, row_number: 1, row_ref: `${source.id}:p1:f1` });
      const others = w.db.rows('import_tables').filter((t) => t.id !== half.id).map((t) => t.id);
      const { table_id } = await asUser(AUTHOR, () =>
        w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id, page: 1 }),
      );
      expect(w.db.rows('import_tables').filter((t) => t.status !== 'skipped').map((t) => t.id)).toEqual([...others, BigInt(table_id)]);
      expect(w.db.rows('import_staging_rows', { table_id: half.id })).toEqual([]);
      const s = w.db.rows('import_sources', { id: source.id })[0];
      expect(s.pages_pending).toEqual([]);
      expect(s.ai_batches).toEqual([expect.objectContaining({ status: 'saved' })]);

      // u5-34: leaving that table out brings the page back to solve, and it can be read again.
      const screen = async () => (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).sources[0].pages_failed_ai.map((p) => p.page);
      expect(await screen()).toEqual([]);
      await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, BigInt(table_id), { revision: fresh(w, run).revision, target_key: null }));
      expect(w.db.rows('import_tables', { id: BigInt(table_id) })[0].status).toBe('skipped');
      expect(await screen()).toEqual([1]);
      expect(isRereadablePage(w.db.rows('import_sources', { id: source.id })[0] as any, 1)).toBe(true);
    },
  );

  it('u5-34: excluir una foto a medias deja lo que la persona agregó, y lo que se leyó queda contado como dejado por fuera', async () => {
    const w = build();
    const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
      table_key: 'ai-p1',
      source: { format_class: 'image', pages_total: 1, pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }] },
    });
    for (const row of rowsOf(w, tableId)) row.row_ref = `${source.id}:p1:f${row.row_number}`;
    const ledger = { received: 2, first_row: 1, last_row: 2, discarded: [] };
    const table = w.db.rows('import_tables', { id: tableId })[0];
    table.row_ledger = ledger;
    await asUser(AUTHOR, () => w.staging.addRows(run.public_id, tableId, { revision: fresh(w, run).revision, count: 1 }));
    await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [1] }));
    expect(rowsOf(w, tableId).map((r) => r.row_number)).toEqual([3]);
    expect(table).toMatchObject({ row_ledger: ledger, row_count: 1 });
    expect(table.status).not.toBe('skipped');
    expect(w.db.rows('import_sources', { id: source.id })[0]).toMatchObject({ pages_pending: [], pages_failed_ai: [] });
    expect(w.db.rows('import_sources', { id: source.id })[0].ai_batches.map((b: any) => b.status)).toEqual(['saved', 'excluded']);
  });

  it('u5-34: una tabla vaciada con su página no recibe filas ni se vuelve a importar: ahí se perderían', async () => {
    const w = build();
    const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
      table_key: 'ai-p1',
      source: { format_class: 'image', pages_total: 1, pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }] },
    });
    for (const row of rowsOf(w, tableId)) row.row_ref = `${source.id}:p1:f${row.row_number}`;
    w.db.rows('import_tables', { id: tableId })[0].row_ledger = { received: 2, first_row: 1, last_row: 2, discarded: [] };
    await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [1] }));
    await expectHttp(asUser(AUTHOR, () => w.staging.addRows(run.public_id, tableId, { revision: fresh(w, run).revision, count: 1 })), 422);
    expect(rowsOf(w, tableId)).toEqual([]);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: fresh(w, run).revision, target_key: 'products' })),
      422,
    );
  });

  it('u5-34: en un reintento, la fila agregada a una tabla a mano sigue después de la última de la importación de origen', async () => {
    const w = build();
    const { run: parent, source: first } = await analyzed(w, AUTHOR, [productRow(1)]);
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    fresh(w, run).parent_run_id = parent.id;
    const manual = (r: any, s: any, row_ledger: unknown) =>
      w.db.insert('import_tables', { run_id: r.id, store_id: r.store_id, organization_id: r.organization_id, source_id: s.id, table_key: 'm1', is_manual: true, target_key: 'products', movement: 'upsert', column_map: PRODUCT_MAP, status: 'ready', row_ledger });
    manual(parent, first, { received: 5, first_row: 1, last_row: 5, discarded: [] });
    // Only the row 2 failed: it is the one the retry brings.
    const table = manual(run, source, { received: 1, first_row: 2, last_row: 2, discarded: [], retry: true });
    w.db.insert('import_staging_rows', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id: table.id, row_number: 2, row_ref: `${source.id}:m1:2`, raw: { cells: productRow(2) } });
    await asUser(AUTHOR, () => w.staging.addRows(run.public_id, table.id, { revision: fresh(w, run).revision, count: 1 }));
    expect(rowsOf(w, table.id).map((r) => r.row_number)).toEqual([2, 6]);
  });

  it('u6-23: en un reintento que solo trae la segunda tabla a mano, una nueva no escribe sobre ella', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    const brought = w.db.insert('import_tables', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, source_id: source.id, table_key: 'm2', is_manual: true });
    const { table_id } = await asUser(AUTHOR, () =>
      w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id }),
    );
    expect(BigInt(table_id)).not.toBe(brought.id);
    expect(w.db.rows('import_tables', { id: BigInt(table_id) })[0].table_key).toBe('m3');
  });

  it('u6-23: escribir a mano una página que la IA sí terminó de leer no toca sus filas', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
      source: { format_class: 'image', pages_total: 1, ai_batches: [{ pages: [1], mode: 'image', status: 'saved' }] },
    });
    const before = w.db.rows('import_staging_rows').length;
    await asUser(AUTHOR, () => w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id, page: 1 }));
    expect(w.db.rows('import_staging_rows')).toHaveLength(before);
    expect(w.db.rows('import_sources', { id: source.id })[0].ai_batches).toEqual([expect.objectContaining({ status: 'saved' })]);
  });

  it('u5-03: excluir una página escrita a mano la deja por fuera entera; la de otra página sigue y se puede recuperar', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], { source: { format_class: 'pdf', pages_total: 4 } });
    const write = async (page: number) => {
      const { table_id } = await asUser(AUTHOR, () =>
        w.staging.createManualTable(run.public_id, { revision: fresh(w, run).revision, target_key: 'products', source_id: source.id, page }),
      );
      const id = BigInt(table_id);
      await asUser(AUTHOR, () => w.staging.addRows(run.public_id, id, { revision: fresh(w, run).revision, count: 2 }));
      return id;
    };
    const third = await write(3);
    const fourth = await write(4);
    const table = async (id: bigint) => (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).tables.find((t) => t.table_id === id.toString())!;
    // Blank rows are not something written.
    expect(await table(third)).toMatchObject({ unwritten: true, counts: { total: 2 } });
    const [first] = w.db.rows('import_staging_rows', { table_id: third });
    await asUser(AUTHOR, () =>
      w.staging.editRow(run.public_id, third, first.row_ref, { revision: fresh(w, run).revision, row_version: first.row_version, cells: { '0': 'Camisa' } }),
    );
    expect((await table(third)).unwritten).toBeUndefined();

    const res = await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [3] }));
    expect(res.rows_removed).toBe(1);
    expect((await table(third)).left_out).toBe(true);
    expect((await table(fourth)).left_out).toBeUndefined();
    expect(w.db.rows('import_staging_rows', { table_id: third })).toHaveLength(2);
  });

  it('u4-06: excluir un texto que la IA ya leyó deja la marca; uno que nunca leyó no la necesita', async () => {
    for (const [batches, expected] of [
      [[{ pages: [1], mode: 'free_text', status: 'saved' }], ['saved', 'excluded']],
      [[], []],
    ] as [unknown[], string[]][]) {
      const w = build();
      const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
        source: { format_class: 'text', pages_total: 1, ai_batches: batches },
      });
      await asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [1] }));
      const s = w.db.rows('import_sources', { id: source.id })[0];
      expect(s.ai_batches.map((b: any) => b.status)).toEqual(expected);
      expect(isRereadablePage(s as any, 1)).toBe(false);
    }
  });

  it('extender dos veces → la segunda responde 409', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    const first = await asUser(AUTHOR, () => w.lifecycle.extend(run.public_id));
    expect(new Date(first.expires_at).getTime()).toBeGreaterThan(run.expires_at!.getTime());
    expect(fresh(w, run).context.draft.manual_extension_used).toBe(true);
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.extend(run.public_id)), 409, 'IMPORT_RUN_STATE_CONFLICT');
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.can_extend).toBe(false);
  });

  it('confirmar con filas leídas por IA exige ai_review_ack (422) y congela la revisión', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)], { table_key: 'ai-p1' });
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 422, 'IMPORT_RUN_AI_REVIEW_REQUIRED');
    const res = await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision, ai_review_ack: true }));
    expect(res).toMatchObject({ status: 'queued', confirmed_revision: run.revision });
    expect(fresh(w, run)).toMatchObject({ status: 'queued', confirmed_revision: run.revision, confirmed_by: AUTHOR.user_id });
    expect(w.launcher.launch).toHaveBeenCalledWith(expect.objectContaining({ confirmed_revision: run.revision }), 'confirm');
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision, ai_review_ack: true })), 409);
  });

  /**
   * Como dueño de una tienda, quiero que la pantalla de la carga me diga
   * cuántas aprobaciones faltan, si se interrumpió y cuántos accesos crea.
   */
  describe('lo que lee la pantalla de la carga (u5-04, §14.4)', () => {
    const viewOf = async (w: World, run: any) => asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));

    it('approval dice cuántas van aprobadas; en otro estado, o sin el dato, no viene', async () => {
      const w = build();
      const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
      const row = w.db.rows('import_runs', { id: run.id })[0];
      const approval = { table_id: '1', required: 412, approved: 3, pending: 409, row_ids: ['1'] };
      Object.assign(row, { status: 'needs_input', needs_input_reason: 'approval', error_detail: { approval } });
      expect((await viewOf(w, run)).approval).toEqual({ required: 412, approved: 3 });
      // u5-36: what «Excluir ajustes y seguir» would leave out, also the ones already approved.
      w.repo.adjustments = 415;
      expect((await viewOf(w, run)).approval).toEqual({ required: 412, approved: 3, adjustments: 415 });
      w.repo.adjustments = 0;
      // Applied is what the reconciler counts: a page whose rows only had errors, or a category.
      const table = w.db.rows('import_tables', { run_id: run.id })[0];
      table.apply_cursor = { last_row_id: '1', pages_done: 1 };
      expect((await viewOf(w, run)).approval).toEqual({ required: 412, approved: 3, applied: true });
      table.apply_cursor = {};
      w.db.insert('import_run_items', { store_id: STORE_A.store_id, organization_id: ORG, run_id: run.id, table_id: table.id, entity: 'categories', entity_id: 5, action: 'created' });
      expect((await viewOf(w, run)).approval).toMatchObject({ applied: true });
      row.error_detail = null;
      expect((await viewOf(w, run)).approval).toBeUndefined();
      Object.assign(row, { status: 'ready', needs_input_reason: null, error_detail: { approval } });
      expect((await viewOf(w, run)).approval).toBeUndefined();
    });

    it('load_interrupted solo cuando una carga volvió a «Listo» sin escribir nada', async () => {
      const w = build();
      const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
      const row = w.db.rows('import_runs', { id: run.id })[0];
      expect((await viewOf(w, run)).load_interrupted).toBeUndefined();
      row.error_detail = { sources: [{ source_id: 9, code: 'file_unreadable' }] };
      expect((await viewOf(w, run)).load_interrupted).toBeUndefined();
      row.error_detail = { code: 'interrupted' };
      expect((await viewOf(w, run)).load_interrupted).toBe(true);
      // The person confirmed this revision and has changed nothing since; after an edit, the notice is old.
      Object.assign(row, { confirmed_revision: row.revision });
      expect((await viewOf(w, run)).load_interrupted).toBe(true);
      row.revision += 1;
      expect((await viewOf(w, run)).load_interrupted).toBeUndefined();
      Object.assign(row, { status: 'partial', confirmed_revision: row.revision });
      expect((await viewOf(w, run)).load_interrupted).toBeUndefined();
    });

    it('load_modules: en orden de carga; mientras carga, lo que lleva cada módulo según sus páginas guardadas', async () => {
      const w = build();
      const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
      const row = w.db.rows('import_runs', { id: run.id })[0];
      const table = w.db.rows('import_tables', { run_id: run.id })[0];
      // El archivo trae Clientes después, y su hoja no dice nada del orden de carga.
      const other = { ...table, id: table.id + 1000n, table_key: 'customers', target_key: 'customers' };
      w.db.insert('import_tables', other);
      const modules = async () => (await viewOf(w, run)).load_modules;
      expect(await modules()).toEqual([
        { target: 'products', state: 'waiting', written: 0, errors: 0 },
        { target: 'customers', state: 'waiting', written: 0, errors: 0 },
      ]);
      const customers = w.db.rows('import_tables', { run_id: run.id }).find((t) => t.target_key === 'customers')!;
      Object.assign(customers, { apply_order: 1, status: 'applied', apply_cursor: { last_row_id: '9', pages_done: 5, pages_seen: 5, written: 409, errors: 2 } });
      Object.assign(table, { apply_order: 2, status: 'applying', apply_cursor: { last_row_id: '1', pages_done: 1, pages_seen: 1, written: 50, errors: 0 } });
      Object.assign(row, { status: 'applying', stage_progress: [{ stage: 'apply', phase: 'apply', status: 'running', unit: 'rows', done: 1, total: 2, target: 'products' }] });
      expect(await modules()).toEqual([
        { target: 'customers', state: 'done', written: 409, errors: 2 },
        { target: 'products', state: 'loading', written: 50, errors: 0 },
      ]);
      // A table an earlier version started: its figures are not known, and are not made up.
      table.apply_cursor = { last_row_id: '1', pages_done: 1, pages_seen: 1 };
      expect((await modules())![1]).toEqual({ target: 'products', state: 'loading' });
      row.status = 'completed';
      expect(await modules()).toBeUndefined();
    });

    it('new_references: antes de cargar, las categorías y marcas que se crearán una sola vez; después, las que se crearon', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [1, 2, 3, 4, 5, 6].map((n) => productRow(n)));
      expect(await viewOf(w, run)).not.toHaveProperty('new_references');
      w.db.insert('categories', { store_id: STORE_A.store_id, slug: 'aseo' });
      w.db.insert('categories', { store_id: STORE_B.store_id, slug: 'bebidas' });
      w.db.insert('brands', { store_id: STORE_A.store_id, name: 'Postobón' });
      const says = (...fields: string[]) => fields.map((field) => ({ field, code: 'will_create_reference', message: 'x', severity: 'warning' }));
      const rows: Record<string, unknown>[] = [
        // «Aseo» is already in the store; «Bebidas», only in another one.
        { action: 'create', status: 'warning', data: { category_names: 'Aseo, Bebidas', brand_name: 'Andina' }, errors: says('category_names', 'brand_name') },
        { action: 'create', status: 'warning', data: { category_names: 'BEBIDAS', brand_name: 'andina' }, errors: says('category_names', 'brand_name') },
        { action: 'create', status: 'error', data: { category_names: 'Con error' }, errors: says('category_names') },
        { action: 'create', status: 'warning', excluded: true, data: { category_names: 'Excluida' }, errors: says('category_names') },
        // Repeated ones: only the field the person changes.
        { action: 'update', status: 'valid', matched_by: 'sku', data: { category_names: 'Licores', brand_name: 'Otra' }, errors: [], raw: { shown: { changes: [{ field: 'category_names' }] } } },
        // Without the notice nothing is created: a variant, or one that is already there.
        { action: 'create', status: 'valid', data: { category_names: 'De una variante' }, errors: [] },
      ];
      w.db.rows('import_staging_rows', { table_id: tableId }).forEach((r: any, i: number) => Object.assign(r, { excluded: false }, rows[i]));
      expect((await viewOf(w, run)).new_references).toEqual({ categories: 2, brands: 1 });
      const table = w.db.rows('import_tables', { id: tableId })[0];
      table.movement = 'price_update';
      expect(await viewOf(w, run)).not.toHaveProperty('new_references');
      table.movement = 'upsert';

      const item = (entity: string, action: string, run_id = run.id) =>
        w.db.insert('import_run_items', { store_id: STORE_A.store_id, organization_id: ORG, run_id, table_id: tableId, entity, entity_id: 1, action });
      item('categories', 'created');
      item('categories', 'updated');
      item('categories', 'created', run.id + 999);
      item('products', 'created');
      Object.assign(w.db.rows('import_runs', { id: run.id })[0], { status: 'completed', confirmed_revision: 1 });
      expect((await viewOf(w, run)).new_references).toEqual({ categories: 1, brands: 0 });
    });

    it('la otra parte de una división dice si ya se está cargando y espera aprobaciones', async () => {
      const w = build();
      const { run } = await analyzed(w, AUTHOR, [productRow(1)], {}, { split_group_id: 'g', split_part: 1 });
      const other = seedRun(w, AUTHOR, { split_group_id: 'g', split_part: 2, status: 'needs_input', needs_input_reason: 'approval' });
      expect((await viewOf(w, run)).split!.siblings).toEqual([expect.objectContaining({ public_id: other.public_id, waits_approval: true })]);
      w.db.rows('import_runs', { id: other.id })[0].needs_input_reason = 'decisions';
      expect((await viewOf(w, run)).split!.siblings[0]).not.toHaveProperty('waits_approval');
    });

    it('la columna que lleva el inventario dice cómo se llama en el archivo; las demás, no', async () => {
      const w = build();
      const column_map = PRODUCT_MAP.map((entry) => (entry.field === 'quantity' ? { ...entry, movement: 'initial_stock' } : entry));
      const { run } = await analyzed(w, AUTHOR, [productRow(1)], { column_map });
      const { columns } = (await viewOf(w, run)).tables[0];
      expect(columns!.filter((column) => 'header' in column)).toEqual([
        { column: '4', field: 'quantity', movement: 'initial_stock', header: 'Cantidad' },
      ]);
    });

    it('una lista de empleados que se pasa a otro módulo sigue pidiendo el permiso de Nómina para su archivo (QUI-1471)', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
      const table = () => w.db.rows('import_tables', { id: tableId })[0] as any;
      const move = (target_key: string) => asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: fresh(w, run).revision, target_key }));
      await move('customers');
      expect(importArchivePayrollPermissions([table()])).toEqual([]);
      table().target_key = 'employees';
      await move('customers');
      expect(importArchivePayrollPermissions([table()])).toEqual(['store:payroll:employees:read']);
      await move('suppliers');
      expect(importArchivePayrollPermissions([table()])).toEqual(['store:payroll:employees:read']);
    });

    it('new_accesses cuenta los empleados nuevos que piden acceso, no los excluidos ni los que dicen que no', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3), productRow(4)]);
      const answers: [unknown, Record<string, unknown>][] = [['Sí', {}], ['x', { excluded: true }], ['no', {}], ['si', { action: 'update' }]];
      w.db.rows('import_staging_rows', { table_id: tableId }).forEach((r: any, i: number) => {
        Object.assign(r, { action: 'create', excluded: false, data: { is_user: answers[i][0] } }, answers[i][1]);
      });
      expect((await viewOf(w, run)).tables[0]).not.toHaveProperty('new_accesses');
      w.db.rows('import_tables', { id: tableId })[0].target_key = 'employees';
      expect((await viewOf(w, run)).tables[0].new_accesses).toBe(1);
    });
  });

  describe('presupuesto de staging (§4.3)', () => {
    const seedLive = (w: World, status: string, rows: number, extra: Record<string, unknown> = {}) => {
      const other = seedRun(w, AUTHOR, { status, ...extra });
      const src = seedSource(w, other);
      const t = w.db.insert('import_tables', { run_id: other.id, store_id: other.store_id, organization_id: ORG, source_id: src.id, table_key: 's1' });
      for (let i = 1; i <= rows; i++) {
        w.db.insert('import_staging_rows', { run_id: other.id, store_id: other.store_id, organization_id: ORG, table_id: t.id, row_ref: `${src.id}:s1:${i}`, row_number: i });
      }
      return other;
    };

    it('un borrador «Listo» de 60.000 filas deja la nueva sin cupo → needs_input(decisions) + staging_capacity, nunca failed', async () => {
      const w = build();
      seedLive(w, 'ready', 60_000);
      const run = seedRun(w, AUTHOR);
      seedSource(w, run);
      const out = await asUser(AUTHOR, async () => w.writer.reserveCapacity(await w.access.reload(run), 95_000));
      expect(out).toEqual({ fits: false, live_rows: 60_000 });
      expect(fresh(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      const card = w.db.rows('import_decisions', { run_id: run.id, kind: 'staging_capacity' })[0];
      expect(card).toMatchObject({ impact: 'high', status: 'open' });
      expect(card.options).toEqual([{ value: 'retry', label: 'Reintentar análisis' }]);

      // «Reintentar análisis» → analyzing with a new job
      const retried = await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: fresh(w, run).revision }));
      expect(retried.status).toBe('analyzing');
      expect(w.queue.add).toHaveBeenCalledWith('analyze', expect.objectContaining({ revision: retried.revision }), expect.objectContaining({ jobId: expect.stringContaining(run.public_id) }));
    });

    it.each(['partial', 'failed', 'completed'])('un run en %s no cuenta para el cupo', async (status) => {
      const w = build();
      seedLive(w, status, 60_000);
      const run = seedRun(w, AUTHOR);
      const out = await asUser(AUTHOR, async () => w.writer.reserveCapacity(await w.access.reload(run), 95_000));
      expect(out).toEqual({ fits: true });
      expect(w.db.rows('import_decisions', { run_id: run.id, kind: 'staging_capacity' })).toHaveLength(0);
    });

    it('dos hermanas de una división en partial no generan tarjeta (§4.3)', async () => {
      const w = build();
      const group = randomUUID();
      seedLive(w, 'partial', 50_000, { split_group_id: group, split_part: 1 });
      seedLive(w, 'partial', 50_000, { split_group_id: group, split_part: 2 });
      const run = seedRun(w, AUTHOR);
      const out = await asUser(AUTHOR, async () => w.writer.reserveCapacity(await w.access.reload(run), 95_000));
      expect(out).toEqual({ fits: true });
    });
  });

  it('al cerrar la lectura con IA se recuenta: 48.000 + 4.000 → row_limit reabre el run', async () => {
    const w = build();
    const run = seedRun(w, AUTHOR, { status: 'needs_input', needs_input_reason: 'decisions' });
    const src = seedSource(w, run);
    const t = w.db.insert('import_tables', { run_id: run.id, store_id: run.store_id, organization_id: ORG, source_id: src.id, table_key: 's1' });
    for (let i = 1; i <= 52_000; i++) {
      w.db.insert('import_staging_rows', { run_id: run.id, store_id: run.store_id, organization_id: ORG, table_id: t.id, row_ref: `${src.id}:s1:${i}`, row_number: i });
    }
    w.db.rows('import_runs', { id: run.id })[0].status = 'ready';
    const over = await asUser(AUTHOR, async () => w.writer.closeAiRead(await w.access.reload(run)));
    expect(over).toBe(true);
    const card = w.db.rows('import_decisions', { run_id: run.id, kind: 'row_limit' })[0];
    expect(card.suggested.details).toMatchObject({ rows: 52_000, max: 50_000 });
    expect(fresh(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
  });

  it('ai_plan_enabled es false con tope 0 y true con tope > 0', async () => {
    for (const [cap, expected] of [
      [0, false],
      [5000, true],
    ] as const) {
      const w = build({ tokensCap: cap });
      const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.ai_plan_enabled).toBe(expected);
    }
  });

  it('GET sirve fuentes, tablas con counts.excluded y relaciones con new_count / matched_count', async () => {
    const w = build();
    const { run, tableId } = await analyzed(
      w,
      AUTHOR,
      [
        [...productRow(1), 'Andina'],
        [...productRow(2), 'Postobón'],
        [...productRow(3), 'Andina'],
      ],
      { column_map: [...PRODUCT_MAP, { column_index: 5, header: 'Proveedor', field: 'supplier', decided_by: 'rule' }] },
    );
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, rowsOf(w, tableId)[1].row_ref, run.revision, true));
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.sources).toHaveLength(1);
    expect(view.tables[0].counts).toMatchObject({ total: 3, excluded: 1 });
    expect(view.sources[0]).toMatchObject({ file_name: 'productos.xlsx', original: 'none' });
    // «Postobón» was only in the excluded row: one new supplier
    expect(view.relations).toEqual([
      expect.objectContaining({ from_table_id: tableId.toString(), to_target: 'suppliers', new_count: 1, matched_count: 0, derived_preview: expect.any(Array) }),
    ]);
  });

  it('la bodega de una fila no se muestra como módulo relacionado mientras Bodegas esté apagado (u6-01b)', async () => {
    // This file runs with every target on (`useImportScope`): warehouses go back off, and its afterEach restores the list.
    Object.assign(IMPORT_DEFERRED_KINDS, { locations: { label_key: 'imports.deferred.locations', phase: 'O6' } });
    const adjustments = fakeHandler({
      key: 'inventory_adjustments',
      fields: [field('sku', 'SKU', true, ['sku']), field('location', 'Bodega', false, ['bodega'])],
      matchKeys: [['sku']],
      movements: ['initial_stock'],
      relations: [
        { field: 'sku', target: 'products', target_field: 'sku', cardinality: 'many_to_one', on_missing: 'error' },
        { field: 'location', target: 'locations', target_field: 'name', cardinality: 'many_to_one', on_missing: 'error' },
      ],
    });
    const w = build({ handlers: [products, adjustments] });
    const { run } = await analyzed(w, AUTHOR, [['A1', 'Principal']], {
      target_key: 'inventory_adjustments',
      movement: 'initial_stock',
      column_map: [
        { column_index: 0, header: 'SKU', field: 'sku', decided_by: 'rule' },
        { column_index: 1, header: 'Bodega', field: 'location', decided_by: 'rule' },
      ],
    });
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.relations.map((r) => r.to_target)).toEqual(['products']);
  });

  it('cada archivo dice si su original está guardado, se eliminó o no tiene copia (u5-04a)', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    const [source] = w.db.rows('import_sources', { run_id: run.id });
    const original = async () => (await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).sources[0].original;
    // Named before it is copied: not kept until the copy is verified.
    source.archive_key = 'imports-archive/1/2/x/1';
    expect(await original()).toBe('none');
    source.archived_at = new Date();
    expect(await original()).toBe('kept');
    source.archive_deleted_at = new Date();
    expect(await original()).toBe('deleted');
  });
  // ─── Review 1 (fixes) ───────────────────────────────────────────────────

  it('relación y tipo de movimiento manuales con revisión vieja → 409, sin IA', async () => {
    const w = build({ tokensCap: 0 });
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    await asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision: run.revision, movement: 'create' }));
    await expectHttp(
      asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision: run.revision, movement: 'update' })),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
    await expectHttp(
      asUser(AUTHOR, () =>
        w.staging.setRelation(run.public_id, tableId, { revision: run.revision, column: '3', to_target: 'categories', to_field: 'name' }),
      ),
      409,
      'IMPORT_RUN_REVISION_CONFLICT',
    );
    expect(w.db.rows('import_tables', { id: tableId })[0].movement).toBe('create');
    expect(fresh(w, run).revision).toBe(run.revision + 1);
  });

  it('un archivo agregado a un run «Listo» sube la revisión y bloquea confirmar hasta «Analizar»', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    expect((await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)))).can_confirm).toBe(true);
    (w.ingest.storeSmallSource as jest.Mock).mockResolvedValue({ s3_key: 'k/corregido.csv', s3_version_id: null, sha256: 'b'.repeat(64), size_bytes: 10 });

    const added = await asUser(AUTHOR, () =>
      w.lifecycle.uploadSmall(
        run.public_id,
        { buffer: Buffer.from('x'), mimetype: 'text/csv', originalname: 'corregido.csv' },
        { replaces_source_id: source.id },
      ),
    );
    expect(fresh(w, run).revision).toBe(run.revision + 1);
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.can_confirm).toBe(false);
    // The old revision no longer confirms; the current one is refused until analyzed.
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision })), 409, 'IMPORT_RUN_REVISION_CONFLICT');
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision + 1 })), 409, 'IMPORT_RUN_STATE_CONFLICT');

    const analysis = await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: run.revision + 1 }));
    expect(analysis.status).toBe('analyzing');
    expect(fresh(w, run).context.pending_analysis_sources).toEqual([]);
    expect(w.queue.add).toHaveBeenCalledTimes(1);
    expect(added.source_id).toBeGreaterThan(0);
  });

  describe('archivo corregido (§3.1 etapa 0, reconcileCorrectedTable)', () => {
    /** The run back in analysis with the corrected file's table written, like the pipeline does. */
    async function corrected(w: World, run: any, rows: string[][], columnMap: unknown[] = []) {
      const fixed = seedSource(w, run, { file_name: 'corregido.xlsx', origin_ref: 'replaces_source:1' });
      fresh(w, run).status = 'analyzing';
      return asUser(AUTHOR, async () => {
        const record = await w.access.reload(run);
        const newId = (await w.writer.ensureTable(record, { source_id: fixed.id, table_key: 's1', locator: 'Hoja 1', layout: 'grid' }))!;
        w.db.rows('import_tables', { id: newId })[0].column_map = columnMap;
        await w.writer.writeRows(record, { id: newId, source_id: fixed.id, table_key: 's1' }, rows.map((cells, i) => ({ row_number: i + 1, cells })));
        return { record, newId };
      });
    }

    it('solo cambian las filas distintas: las iguales conservan su edición y su exclusión; la tabla vieja sale con sus filas', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
      const [r1, r2, r3] = rowsOf(w, tableId);
      let r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, r1.row_ref, { revision: r++, cells: { '1': 'Editado 1' } }));
      await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, r2.row_ref, r++, true));
      await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, r3.row_ref, { revision: r++, cells: { '1': 'Editado 3' } }));

      // Corrected file: rows 1 and 2 unchanged, row 3 with a new price, a new row 4.
      const { record, newId } = await corrected(w, run, [productRow(1), productRow(2), productRow(3, { price: '2500' }), productRow(4)]);
      const kept = await asUser(AUTHOR, () => w.writer.reconcileCorrectedTable(record, tableId, newId));
      expect(kept).toBe(2);

      const rows = rowsOf(w, newId);
      expect(rows).toHaveLength(4);
      // The mapping of the replaced table comes along.
      expect(w.db.rows('import_tables', { id: newId })[0].column_map).toEqual(PRODUCT_MAP);
      expect(rows[0]).toMatchObject({ edited: true, excluded: false });
      expect(rows[0].data.name).toBe('Editado 1');
      expect(rows[1]).toMatchObject({ excluded: true, status: 'excluded' });
      expect(rows[2]).toMatchObject({ edited: false, excluded: false });
      expect(rows[2].data.name).toBe('Producto 3');
      expect(rows[2].data.price).toBe('2500');
      expect(rows[3]).toMatchObject({ edited: false, excluded: false });

      // The old table leaves the run: skipped, no rows, not served.
      expect(w.db.rows('import_tables', { id: tableId })[0].status).toBe('skipped');
      expect(rowsOf(w, tableId)).toHaveLength(0);
      const tables = await asUser(AUTHOR, () => w.view.tables(run.id));
      expect(tables.map((t) => t.id)).toEqual([newId]);
      await expectHttp(asUser(AUTHOR, async () => w.view.table(run.id, tableId)), 404);
      // It weighs once: the row cap counts the 3 rows that would load, the store budget the 4 staged.
      expect(await rowsToLoad(w.prisma as never, run.id)).toBe(3);
      const other = seedRun(w, AUTHOR);
      const live = await w.repo.liveStagingRuns(STORE_A, other.id);
      expect(live.find((l) => l.public_id === run.public_id)?.rows).toBe(4);
    });

    it('una fila igual conserva la edición de su SKU, y entre filas repetidas la conserva la misma', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(2)]);
      const [r1, , r3] = rowsOf(w, tableId);
      let r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, r1.row_ref, { revision: r++, cells: { '0': 'SKU-NUEVO' } }));
      await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, r3.row_ref, r++, true));

      // A new row in front moves every number.
      const { record, newId } = await corrected(w, run, [productRow(9), productRow(1), productRow(2), productRow(2)]);
      expect(await asUser(AUTHOR, () => w.writer.reconcileCorrectedTable(record, tableId, newId))).toBe(2);
      const rows = rowsOf(w, newId);
      expect(rows[1]).toMatchObject({ edited: true, data: { sku: 'SKU-NUEVO' } });
      expect(rows.map((x) => x.excluded)).toEqual([false, false, false, true]);
    });

    it('la interpretación de la columna, una columna nueva o una movida no pierden la edición', async () => {
      const w = build();
      const map = ['SKU', 'Nombre', 'Precio'].map((header, i) => ({ ...PRODUCT_MAP[i], header }));
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Uno', '1.500'], ['A2', 'Dos', '2.500']], { column_map: map });
      const [r1, r2] = rowsOf(w, tableId);
      await asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, r1.row_ref, { revision: fresh(w, run).revision, cells: { '1': 'A mano' } }));
      await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, r2.row_ref, fresh(w, run).revision, true));

      const moved = [{ column_index: 0, header: 'Bodega', field: null, decided_by: 'rule' }, ...map.map((c, i) => ({ ...c, column_index: i + 1 }))];
      const { record, newId } = await corrected(w, run, [], moved);
      await asUser(AUTHOR, () =>
        w.writer.writeRows(record, { id: newId, source_id: w.db.rows('import_tables', { id: newId })[0].source_id, table_key: 's1' }, [
          { row_number: 1, cells: ['B1', 'A1', 'Uno', '1500'], file: { '3': '1.500' } },
          { row_number: 2, cells: ['B1', 'A2', 'Dos', '2500'], file: { '3': '2.500' } },
        ]),
      );
      expect(await asUser(AUTHOR, () => w.writer.reconcileCorrectedTable(record, tableId, newId))).toBe(2);
      const rows = rowsOf(w, newId);
      expect(rows[0]).toMatchObject({ edited: true, excluded: false, raw: { edits: { '2': 'A mano' } }, data: { sku: 'A1', name: 'A mano' } });
      expect(rows[1]).toMatchObject({ edited: false, excluded: true, status: 'excluded' });
    });

    it('otra lista en la misma posición no recibe las ediciones ni las exclusiones de la vieja', async () => {
      const w = build();
      const map = ['SKU', 'Nombre', 'Precio'].map((header, i) => ({ ...PRODUCT_MAP[i], header }));
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Uno', '1']], { column_map: map });
      await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, rowsOf(w, tableId)[0].row_ref, fresh(w, run).revision, true));
      const other = ['SKU', 'Ciudad', 'Zona'].map((header, i) => ({ column_index: i, header, field: null, decided_by: 'rule' }));
      const { record, newId } = await corrected(w, run, [['A1', 'Cali', 'Sur']], other);
      expect(await asUser(AUTHOR, () => w.writer.reconcileCorrectedTable(record, tableId, newId))).toBe(0);
      expect(rowsOf(w, newId)[0].excluded).toBe(false);
    });

    it('una tabla sin clave de coincidencia cruza por el contenido de la fila', async () => {
      const w = build();
      // No SKU column: rows have no match_key.
      const NAME_ONLY = [{ column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' }];
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], { column_map: NAME_ONLY });
      expect(rowsOf(w, tableId)[0].match_key).toBeNull();
      const r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, rowsOf(w, tableId)[1].row_ref, r, true));

      const { record, newId } = await corrected(w, run, [productRow(1), productRow(2)]);
      const kept = await asUser(AUTHOR, () => w.writer.reconcileCorrectedTable(record, tableId, newId));
      expect(kept).toBe(1);
      expect(rowsOf(w, newId).map((x) => x.excluded)).toEqual([false, true]);
    });
  });

  it('el recuento de row_limit no cuenta filas excluidas ni de tablas ignoradas', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, rowsOf(w, tableId)[0].row_ref, fresh(w, run).revision, true));
    expect(await rowsToLoad(w.prisma as never, run.id)).toBe(2);
    w.db.rows('import_tables', { id: tableId })[0].status = 'skipped';
    expect(await rowsToLoad(w.prisma as never, run.id)).toBe(0);
  });

  it('los archivos de una importación no pasan juntos de 150 MB; el que se corrige no cuenta', async () => {
    const w = build();
    const MB = 1024 * 1024;
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    w.db.rows('import_sources', { id: source.id })[0].size_bytes = BigInt(100 * MB);
    const upload = (megabytes: number, replaces_source_id?: number) => {
      (w.ingest.storeSmallSource as jest.Mock).mockResolvedValue({ s3_key: 'k/c.csv', s3_version_id: null, sha256: 'b'.repeat(64), size_bytes: megabytes * MB });
      return asUser(AUTHOR, () => w.lifecycle.uploadSmall(run.public_id, { buffer: Buffer.from('x'), mimetype: 'text/csv', originalname: 'c.csv' }, { replaces_source_id }));
    };
    await expect(upload(51)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT', message: expect.stringContaining('150 MB') });
    const corrected = await upload(120, source.id);
    await expect(upload(31)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
    expect((await upload(30)).source_id).toBeGreaterThan(corrected.source_id);
  });

  it('lo elegido para un archivo grande se olvida solo cuando ese archivo ya no está (u6-12)', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    const row = w.db.rows('import_runs', { id: run.id })[0];
    row.context = { ...row.context, large_mode: 'archive' };
    const add = async (replaces_source_id?: number) => {
      (w.ingest.storeSmallSource as jest.Mock).mockResolvedValue({ s3_key: 'k/c.csv', s3_version_id: null, sha256: 'b'.repeat(64), size_bytes: 10 });
      await asUser(AUTHOR, () => w.lifecycle.uploadSmall(run.public_id, { buffer: Buffer.from('x'), mimetype: 'text/csv', originalname: 'c.csv' }, { replaces_source_id }));
      await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: fresh(w, run).revision }));
      const mode = fresh(w, run).context.large_mode;
      w.db.rows('import_runs', { id: run.id })[0].status = 'ready';
      return mode;
    };
    expect(await add()).toBe('archive');
    // The other one is still there, and it was not said of it.
    w.db.rows('import_sources', { run_id: run.id }).filter((s: any) => s.id !== source.id).forEach((s: any) => (s.storage_status = 'deleted'));
    expect(await add(source.id)).toBeUndefined();
  });

  it('si Redis falla al encolar «Analizar», el run vuelve a «Listo» con su archivo pendiente (nunca failed)', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)]);
    (w.ingest.storeSmallSource as jest.Mock).mockResolvedValue({ s3_key: 'k/c.csv', s3_version_id: null, sha256: 'b'.repeat(64), size_bytes: 10 });
    const added = await asUser(AUTHOR, () =>
      w.lifecycle.uploadSmall(run.public_id, { buffer: Buffer.from('x'), mimetype: 'text/csv', originalname: 'c.csv' }, { replaces_source_id: source.id }),
    );
    const r = fresh(w, run).revision;
    w.queue.add.mockRejectedValueOnce(new Error('redis down'));
    await expectHttp(asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: r })), 503, 'IMPORT_RUN_ENQUEUE_FAILED');
    expect(fresh(w, run).status).toBe('ready');
    expect(fresh(w, run).revision).toBe(r + 2);
    expect(fresh(w, run).context.pending_analysis_sources).toEqual([added.source_id]);
    // Retried: the job knows which file to read.
    await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: r + 2 }));
    expect(fresh(w, run).status).toBe('analyzing');
    expect(fresh(w, run).context.analysis_sources).toEqual([added.source_id]);
    expect(fresh(w, run).context.pending_analysis_sources).toEqual([]);
  });

  it.each([
    ['dot', 1.25],
    ['comma', 1250],
  ])('responder «%s» a la pregunta de formato cambia el dato, no solo cierra la tarjeta', async (value, price) => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { price: '1.250' })]);
    const priceCol = PRODUCT_MAP.find((c) => c.field === 'price')!.column_index;
    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'format',
        table_id: tableId,
        impact: 'low',
        column: String(priceCol),
        options: [{ value: 'comma', label: 'Coma decimal' }, { value: 'dot', label: 'Punto decimal' }],
        details: { format_kind: 'decimal_separator' },
      }),
    );
    const answer = (v: string) =>
      asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: v }));
    await answer(value === 'dot' ? 'comma' : 'dot');
    await answer(value);
    expect(Number(rowsOf(w, tableId)[0].data.price)).toBe(price);
    // One op for the column, made by hand: a new analysis keeps it.
    expect(w.db.rows('import_tables', { id: tableId })[0].layout_ops).toEqual([{ op: 'parse', col: priceCol, decimal: value === 'dot' ? '.' : ',' }]);
  });

  describe('decimales de una columna de cifras', () => {
    const PRICE = '2';
    const target = fakeHandler({
      key: 'products',
      fields: products.fields.map((f) => (f.key === 'quantity' ? { ...f, type: 'integer' as const } : f)),
      matchKeys: [['sku']],
      movements: ['create', 'upsert'],
    });
    const world = () => build({ handlers: [target, accounts, customers, suppliers] });
    const revision = (w: World, run: any) => fresh(w, run).revision;
    const cardOf = async (w: World, run: any, tableId: bigint, column: string) =>
      (await asUser(AUTHOR, () => w.decisions.list(run.id, tableId))).find((d) => d.kind === 'format' && (d.suggested as any).column === column);
    const answer = async (w: World, run: any, tableId: bigint, column: string, value: string) => {
      const card = (await cardOf(w, run, tableId, column))!;
      await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: revision(w, run), value }));
    };
    const edit = (w: World, run: any, tableId: bigint, column: string, value: string) =>
      asUser(AUTHOR, () =>
        w.staging.editRow(run.public_id, tableId, rowsOf(w, tableId)[1].row_ref, { revision: revision(w, run), cells: { [column]: value } }),
      );
    /** Lo que la persona ve y lo que se carga de la segunda fila. */
    const second = async (w: World, run: any, tableId: bigint, column = PRICE, key = 'price') => {
      const page = await asUser(AUTHOR, async () => w.view.rowsPage(await w.access.reload(run), tableId, { page: 1 }));
      return [Number(page.rows[1].cells.find((c) => c.column === column)!.value), Number(rowsOf(w, tableId)[1].data[key])];
    };

    it.each([
      ['dot', '12.000', 12, 12_000],
      ['comma', '12.000', 12_000, 12],
      ['dot', '12,000', 12_000, 12],
      ['comma', '12,000', 12, 12_000],
    ])('con «%s» respondido, escribir «%s» es %d; si cambia la respuesta, se ve y se carga %d', async (value, typed, now, later) => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { price: '5.000' }), productRow(2, { price: '8.000' })]);
      await answer(w, run, tableId, PRICE, value);
      await edit(w, run, tableId, PRICE, typed);
      expect(await second(w, run, tableId)).toEqual([now, now]);
      await answer(w, run, tableId, PRICE, value === 'dot' ? 'comma' : 'dot');
      expect(await second(w, run, tableId)).toEqual([later, later]);
    });

    it('corregir antes de responder también sigue la respuesta', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { price: '5.000' }), productRow(2, { price: '8.000' })]);
      await edit(w, run, tableId, PRICE, '12.000');
      expect((await second(w, run, tableId))[1]).toBe(12_000);
      await answer(w, run, tableId, PRICE, 'dot');
      expect(await second(w, run, tableId)).toEqual([12, 12]);
    });

    it('una cifra con dos lecturas no se convierte con el separador del archivo: no se guarda y dice cómo escribirla', async () => {
      const w = world();
      const known = await analyzed(w, AUTHOR, [productRow(1, { price: '1,5' }), productRow(2, { price: '7,25' })]);
      expect(await cardOf(w, known.run, known.tableId, PRICE)).toBeUndefined();
      const error = await expectHttp(edit(w, known.run, known.tableId, PRICE, '12,900'), 422, 'IMPORT_ROW_INVALID');
      expect(error.message).toContain('Escríbelo sin punto de miles: «12900», o «12,9» si es con decimales.');
      expect((await second(w, known.run, known.tableId))[1]).toBe(7.25);
      // The other separator can only be thousands here.
      await edit(w, known.run, known.tableId, PRICE, '12.900');
      expect(await second(w, known.run, known.tableId)).toEqual([12_900, 12_900]);
      const plain = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
      await edit(w, plain.run, plain.tableId, PRICE, '12.000');
      expect((await second(w, plain.run, plain.tableId))[1]).toBe(12_000);
    });

    describe('archivo con punto decimal («25000.00»)', () => {
      const COST = '3';
      const priced = fakeHandler({
        key: 'products',
        fields: target.fields.map((f) => (f.key === 'category' ? { ...f, key: 'cost', label: 'Costo', type: 'money' as const } : f)),
        matchKeys: [['sku']],
        movements: ['create', 'upsert'],
        rule: (row) => (row.data.sku === 'SKU-3' ? [] : [{ code: 'to_review', field: 'name', message: 'Por revisar', severity: 'error' }]),
      });
      const map = PRODUCT_MAP.map((c) => (c.field === 'category' ? { ...c, header: 'Costo', field: 'cost' } : c));
      const dotFile = async () => {
        const w = build({ handlers: [priced, accounts, customers, suppliers] });
        const rows = [1, 2, 3].map((i) => productRow(i, { price: '25000.00', category: '18000.50' }));
        return { w, ...(await analyzed(w, AUTHOR, rows, { column_map: map })) };
      };

      it.each([
        ['precio', PRICE, 'price', 25_000],
        ['costo', COST, 'cost', 18_000.5],
      ])('«12.900» en %s no queda en 12,9', async (_name, column, key, before) => {
        const { w, run, tableId } = await dotFile();
        // La coma puede ser la decimal de quien escribe: también se pregunta cómo escribirla.
        for (const typed of ['12.900', '12,900', '2,500']) await expectHttp(edit(w, run, tableId, column, typed), 422, 'IMPORT_ROW_INVALID');
        expect(await second(w, run, tableId, column, key)).toEqual([before, before]);
        for (const [typed, value] of [['12900', 12_900], ['12,9', 12.9], ['1.200.000', 1_200_000]] as const) {
          await edit(w, run, tableId, column, typed);
          expect((await second(w, run, tableId, column, key))[1]).toBe(value);
        }
      });

      it('en varias filas a la vez tampoco: ninguna cambia', async () => {
        const { w, run, tableId } = await dotFile();
        const bulk = (value: string) =>
          asUser(AUTHOR, () =>
            w.staging.bulk(run.public_id, tableId, {
              revision: revision(w, run),
              filter: { error_code: 'to_review' },
              set: { column: PRICE, value },
            }),
          );
        await expectHttp(bulk('12.900'), 422, 'IMPORT_ROW_INVALID');
        expect(rowsOf(w, tableId).map((r) => Number(r.data.price))).toEqual([25_000, 25_000, 25_000]);
        await bulk('12900');
        expect(rowsOf(w, tableId).map((r) => Number(r.data.price))).toEqual([12_900, 12_900, 25_000]);
      });
    });

    it('un texto escrito a mano queda tal cual, aunque su columna tenga respuesta', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
        layout_ops: [{ op: 'parse', col: 1, decimal: '.' }],
      });
      await edit(w, run, tableId, '1', '12.000');
      expect(rowsOf(w, tableId)[1].data.name).toBe('12.000');
    });

    it('poner el mismo valor a varias filas sigue la misma respuesta', async () => {
      const strict = fakeHandler({
        key: 'products',
        fields: target.fields,
        matchKeys: [['sku']],
        movements: ['create', 'upsert'],
        rule: (row) => (row.data.price === undefined ? [{ code: 'no_price', field: 'price', message: 'Sin precio', severity: 'error' }] : []),
      });
      const v = build({ handlers: [strict, accounts, customers, suppliers] });
      const { run, tableId } = await analyzed(v, AUTHOR, [
        productRow(1, { price: '5.000' }),
        productRow(2, { price: '' }),
        productRow(3, { price: '' }),
      ]);
      await answer(v, run, tableId, PRICE, 'dot');
      const { updated } = await asUser(AUTHOR, () =>
        v.staging.bulk(run.public_id, tableId, { revision: revision(v, run), filter: { error_code: 'no_price' }, set: { column: PRICE, value: '12.000' } }),
      );
      expect(updated).toBe(2);
      expect(rowsOf(v, tableId).map((r) => Number(r.data.price))).toEqual([5, 12, 12]);
    });

    it('con muchas palabras en la columna también pregunta, según el campo al que va', async () => {
      const w = world();
      const rows = ['12,000', '8,000', 'Agotado'].map((qty, i) => productRow(i + 1, { qty }));
      const { run, tableId } = await analyzed(w, AUTHOR, rows);
      expect(await cardOf(w, run, tableId, '4')).toMatchObject({ status: 'open' });
      await answer(w, run, tableId, '4', 'comma');
      expect(rowsOf(w, tableId).map((r) => Number(r.data.quantity))).toEqual([12, 8, NaN]);
    });

    it('la pregunta sale al asignar el campo a mano y se retira si la columna pasa a un texto', async () => {
      const w = world();
      const map = PRODUCT_MAP.map((c) => (c.column_index === 4 ? { ...c, field: null } : c));
      const rows = ['12,000', '8,000', 'N/A'].map((qty, i) => productRow(i + 1, { qty }));
      const { run, tableId } = await analyzed(w, AUTHOR, rows, { column_map: map });
      const assign = (field: string) => asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '4', { revision: revision(w, run), field }));
      expect(await cardOf(w, run, tableId, '4')).toBeUndefined();
      await assign('quantity');
      expect(await cardOf(w, run, tableId, '4')).toMatchObject({ status: 'open' });
      await assign('supplier');
      expect(await cardOf(w, run, tableId, '4')).toBeUndefined();
    });

    describe('la pregunta que ya existe sigue al campo de su columna', () => {
      /** La columna 4 sin campo, con la pregunta que dejó el análisis. */
      const stocked = fakeHandler({
        key: 'products',
        fields: [...target.fields, { ...field('stock_quantity', 'Existencias'), type: 'integer' }],
        matchKeys: [['sku']],
        movements: ['create', 'upsert'],
      });
      const asked = async () => {
        const w = build({ handlers: [stocked, accounts, customers, suppliers] });
        const map = PRODUCT_MAP.map((c) => (c.column_index === 4 ? { ...c, field: null } : c));
        const { run, tableId } = await analyzed(w, AUTHOR, ['12,000', '8,000'].map((qty, i) => productRow(i + 1, { qty })), { column_map: map });
        const ensure = async (column: string, options: any, details: any) =>
          asUser(AUTHOR, async () => w.decisions.ensure(await w.access.reload(run), { kind: 'format', table_id: tableId, impact: 'low', column, options, details }));
        await ensure('4', formatOptionLabels({ index: 4, header: 'Cantidad', kind: 'decimal_separator' }), { format_kind: 'decimal_separator' });
        const table = () => w.db.rows('import_tables', { id: tableId })[0];
        table().decided_by = { ...table().decided_by, notices: [{ key: IMPORT_CASCADE_NOTICES.doubtfulFormat }, { key: 'otro' }] };
        const assign = (field: string) => asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '4', { revision: revision(w, run), field }));
        return { w, run, tableId, ensure, assign, notices: () => table().decided_by.notices.map((n: any) => n.key) };
      };

      it('al llevarla a existencias pasa a frenar la carga', async () => {
        const { w, run, tableId, assign, notices } = await asked();
        expect(await cardOf(w, run, tableId, '4')).toMatchObject({ status: 'open', impact: 'low' });
        await assign('stock_quantity');
        expect(await cardOf(w, run, tableId, '4')).toMatchObject({ status: 'open', impact: 'high' });
        expect(notices()).toContain(IMPORT_CASCADE_NOTICES.doubtfulFormat);
      });

      it('la que se cerró sola, sin respuesta de nadie, se vuelve a preguntar al llevarla a existencias', async () => {
        const close = async (chosen_by: string) => {
          const { w, run, tableId, assign } = await asked();
          const card = (await cardOf(w, run, tableId, '4'))!;
          Object.assign(w.db.rows('import_decisions', { id: card.id })[0], { status: 'resolved', chosen_by, chosen: { value: 'comma' } });
          await assign('stock_quantity');
          return w.db.rows('import_decisions', { id: card.id })[0];
        };
        expect(await close('suggested')).toMatchObject({ status: 'open', impact: 'high', chosen_by: null });
        expect(await close('user')).toMatchObject({ status: 'resolved', chosen_by: 'user' });
      });

      it('si ya no es una cifra se retira con su aviso; la de otro tipo se queda', async () => {
        const { w, run, tableId, assign, notices } = await asked();
        await assign('supplier');
        expect(await cardOf(w, run, tableId, '4')).toBeUndefined();
        expect(notices()).toEqual(['otro']);

        const other = await asked();
        await other.ensure('1', [{ value: 'split', label: 'Partir' }, { value: 'keep', label: 'Dejar como está' }], { format_kind: 'split', separator: ' ' });
        await other.assign('supplier');
        expect(await cardOf(other.w, other.run, other.tableId, '4')).toBeUndefined();
        expect(await cardOf(other.w, other.run, other.tableId, '1')).toMatchObject({ status: 'open' });
        expect(other.notices()).toContain(IMPORT_CASCADE_NOTICES.doubtfulFormat);
      });

      it('una respondida no se vuelve a preguntar', async () => {
        const { w, run, tableId, assign } = await asked();
        await assign('quantity');
        await answer(w, run, tableId, '4', 'comma');
        const { status } = (await cardOf(w, run, tableId, '4'))!;
        expect(status).not.toBe('open');
        await assign('supplier');
        await assign('quantity');
        expect(await cardOf(w, run, tableId, '4')).toMatchObject({ status });
        expect(rowsOf(w, tableId).map((r) => Number(r.data.quantity))).toEqual([12, 8]);
      });
    });
  });

  it('responder «partir en dos» crea la columna nueva y «dejar como está» la quita', async () => {
    const w = build();
    const nameCol = PRODUCT_MAP.find((c) => c.field === 'name')!.column_index;
    const row = productRow(1);
    row[nameCol] = 'Camisa talla M';
    const { run, tableId } = await analyzed(w, AUTHOR, [row]);
    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'format',
        table_id: tableId,
        impact: 'low',
        column: String(nameCol),
        options: [{ value: 'split', label: 'Partir' }, { value: 'keep', label: 'Dejar como está' }],
        details: { format_kind: 'split', separator: ' talla ' },
      }),
    );
    const answer = (v: string) =>
      asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: v }));
    const parts = () => w.db.rows('import_tables', { id: tableId })[0].column_map.filter((c: any) => c.split_of === nameCol);
    await answer('split');
    expect(rowsOf(w, tableId)[0].data.name).toBe('Camisa');
    expect(parts()).toHaveLength(1);
    await answer('keep');
    expect(rowsOf(w, tableId)[0].data.name).toBe('Camisa talla M');
    expect(parts()).toEqual([]);
  });

  it('responder «none» a una tarjeta relation quita la relación de la columna (igual que PATCH …/relation)', async () => {
    const w = build();
    const map = [...PRODUCT_MAP, { column_index: 5, header: 'Proveedor', field: 'supplier', decided_by: 'rule', relation: { to_target: 'suppliers', to_field: 'name' } }];
    const { run, tableId } = await analyzed(w, AUTHOR, [[...productRow(1), 'Proveedor A']], { column_map: map });
    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'relation',
        table_id: tableId,
        impact: 'low',
        column: '5',
        options: [
          { value: 'link', label: 'Relacionar' },
          { value: 'none', label: 'Sin relación' },
        ],
      }),
    );
    await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'none' }));
    const entry = w.db.rows('import_tables', { id: tableId })[0].column_map.find((c: any) => c.column_index === 5);
    expect(entry.relation).toBeUndefined();
    expect(entry.field).toBe('supplier');
  });

  it('editar una celda con un valor que no es texto → 422 sin mover la revisión', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const row = rowsOf(w, tableId)[0];
    await expectHttp(
      asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: run.revision, cells: { '1': { x: 1 } as any } })),
      422,
      'IMPORT_ROW_INVALID',
    );
    expect(fresh(w, run).revision).toBe(run.revision);
  });

  it('«Incluir» una fila que quitó un ajuste de la tabla responde 409 sin mover la revisión', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [['P-1;Arroz'], ['P-2;Frijol']], {
      layout: 'raw',
      column_map: [],
      source: { format_class: 'text' },
    });
    const dropped = rowsOf(w, tableId)[1];
    await asUser(AUTHOR, () =>
      w.staging.setLayout(run.public_id, tableId, { revision: run.revision, ops: [{ op: 'drop_rows', row_refs: [dropped.row_ref] }] }),
    );
    expect(rowsOf(w, tableId)[1]).toMatchObject({ excluded: true, status: 'excluded' });
    const revision = fresh(w, run).revision;
    await expectHttp(
      asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, dropped.row_ref, revision, false)),
      409,
      'IMPORT_RUN_STATE_CONFLICT',
    );
    expect(fresh(w, run).revision).toBe(revision);
    expect(rowsOf(w, tableId)[1].excluded).toBe(true);
  });

  it('la tarjeta de columna valida el campo del módulo y desmapea la otra columna que lo tenía', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'column',
        table_id: tableId,
        impact: 'low',
        column: '2',
        options: [
          { value: 'name', label: 'Nombre' },
          { value: 'code', label: 'Código' },
        ],
      }),
    );
    const revision = fresh(w, run).revision;
    await expectHttp(
      asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision, value: 'code' })),
      422,
      'IMPORT_ROW_INVALID',
    );
    expect(fresh(w, run).revision).toBe(revision);
    await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision, value: 'name' }));
    const map = w.db.rows('import_tables', { id: tableId })[0].column_map as { column_index: number; field: string | null }[];
    expect(map.find((c) => c.column_index === 2)?.field).toBe('name');
    expect(map.find((c) => c.column_index === 1)?.field ?? null).toBeNull();
  });

  it('excluir en bloque sube row_version de las filas excluidas', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { category: '' }), productRow(2)]);
    await asUser(AUTHOR, () => w.staging.excludeByError(run.public_id, tableId, { revision: run.revision, error_code: 'category_empty' }));
    const rows = rowsOf(w, tableId);
    expect(rows[0]).toMatchObject({ excluded: true, row_version: 1 });
    expect(rows[1]).toMatchObject({ excluded: false, row_version: 0 });
  });

  it('crear una tabla manual sin módulo responde 422', async () => {
    const w = build({ tokensCap: 0 });
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.createManualTable(run.public_id, { revision: run.revision })),
      422,
      'IMPORT_ROW_INVALID',
    );
  });
  // ─── Review 2 (u2-04) ───────────────────────────────────────────────────

  it('clave compuesta (Clientes: tipo + número): match_key sin U+0000 y los duplicados se detectan', async () => {
    const w = build();
    const { tableId } = await analyzed(
      w,
      AUTHOR,
      [
        ['CC', '123', 'Ana', 'Antioquia'],
        ['CC', '123', 'Ana B', 'Antioquia'],
        ['NIT', '123', 'Ana SAS', 'Antioquia'],
      ],
      { target_key: 'customers', movement: 'upsert', column_map: CUSTOMER_MAP },
    );
    const rows = rowsOf(w, tableId);
    expect(rows[0].match_key).toBe('cc\u001f123');
    for (const r of rows) {
      expect(r.match_key).not.toContain('\u0000');
      // What travels to Postgres in `jsonb_to_recordset(${payload}::jsonb)`.
      expect(JSON.stringify({ k: r.match_key })).not.toContain('\\u0000');
    }
    expect(rows.map((r) => r.action)).toEqual(['skip', 'create', 'create']);
  });

  it('las tarjetas que se cierran con su acción (row_limit, staging_capacity, fiscal_not_ready) no se resuelven con PATCH decisions → 409', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    for (const [kind, value] of [['row_limit', 'split'], ['staging_capacity', 'retry'], ['fiscal_not_ready', 'ok']] as const) {
      const card = await asUser(AUTHOR, async () => {
        const c = await w.decisions.ensure(await w.access.reload(run), {
          kind,
          table_id: null,
          impact: 'high',
          options: [{ value, label: value }],
        });
        await w.decisions.settle(await w.access.reload(run));
        return c;
      });
      expect(fresh(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
      const revision = fresh(w, run).revision;
      await expectHttp(
        asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision, value })),
        409,
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(fresh(w, run).revision).toBe(revision);
      expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('open');
      w.db.rows('import_decisions', { id: card.id })[0].status = 'obsolete';
      await asUser(AUTHOR, async () => w.decisions.settle(await w.access.reload(run)));
    }
  });

  it('can_confirm vuelve a contar filas: por encima de IMPORT_MAX_ROWS es false aunque no queden tarjetas (D6)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const record = await asUser(AUTHOR, () => w.access.reload(run));
    const tables = await w.view.tables(run.id);
    const sources = await w.view.sources(run.id);
    const counts = (n: number, excluded = 0) =>
      new Map([[tableId.toString(), { total: n, create: n - excluded, update: 0, skip: 0, error: 0, warning: 0, excluded }]]);
    expect(w.view.canConfirm(record, tables, sources, [], counts(50_000))).toBe(true);
    expect(w.view.canConfirm(record, tables, sources, [], counts(52_000))).toBe(false);
    // Excluding rows to get under the cap is a way out.
    expect(w.view.canConfirm(record, tables, sources, [], counts(52_000, 2_000))).toBe(true);
  });

  it('una hoja con todo por fuera que solo acepta la diferencia de inventario se carga, no se guarda (PERLA-U311 Q2)', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)]);
    const record = await asUser(AUTHOR, () => w.access.reload(run));
    const [tables, sources] = [await w.view.tables(run.id), await w.view.sources(run.id)];
    const out = new Map([[tableId.toString(), { total: 1, create: 0, update: 0, skip: 0, error: 0, warning: 0, excluded: 1 }]]);
    const accepting = new Set([tableId.toString()]);
    const mode = (ids?: Set<string>) => w.view.confirmMode(record, tables, [], out, ids);
    expect([mode(), mode(accepting)]).toEqual(['save_only', 'load']);
    expect(w.view.canConfirm(record, tables, sources, [], out, accepting)).toBe(true);
  });

  it('GET …/decisions y la vista sirven las tarjetas con id y opciones; relations[] lleva decision_id', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [[...productRow(1), 'Proveedor A']], {
      column_map: [...PRODUCT_MAP, { column_index: 5, header: 'Proveedor', field: 'supplier', decided_by: 'rule' }],
    });
    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'column_movement',
        table_id: tableId,
        impact: 'high',
        column: '4',
        options: [
          { value: 'initial_stock', label: 'Stock inicial' },
          { value: 'not_stock', label: 'No es stock' },
        ],
      }),
    );
    const relation = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'relation',
        table_id: tableId,
        impact: 'low',
        options: [{ value: 'create', label: 'Crear las nuevas' }],
      }),
    );
    const list = await asUser(AUTHOR, async () => w.view.decisionsOf(await w.access.reload(run)));
    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    for (const decisions of [list.decisions, view.decisions]) {
      expect(decisions.find((d) => d.id === card.id.toString())).toMatchObject({
        kind: 'column_movement',
        table_id: tableId.toString(),
        column: '4',
        impact: 'high',
        status: 'open',
        options: [
          { value: 'initial_stock', label: 'Stock inicial' },
          { value: 'not_stock', label: 'No es stock' },
        ],
        requires_typed_confirmation: false,
      });
    }
    expect(list.revision).toBe(fresh(w, run).revision);
    const supplierRelation = view.relations.find((r) => r.to_target === 'suppliers');
    expect(supplierRelation).toMatchObject({ from_table_id: tableId.toString(), decision_id: relation.id.toString(), new_count: 1 });
  });

  it('cuentas: un código de la entidad contable de la tienda B (misma organización) no resuelve existing_id para la tienda A', async () => {
    const w = build();
    w.db.accountingEntities.set(STORE_A.store_id, 501);
    w.db.accountingEntities.set(STORE_B.store_id, 502);
    w.db.lookups.push({
      entity: 'chart_of_accounts',
      store_id: null,
      organization_id: ORG,
      accounting_entity_id: 502,
      key: '110505',
      hit: { id: 88, label: 'Caja de B', inactive: false, before: { is_active: true } },
    });
    const accountTable = {
      target_key: 'chart_of_accounts',
      movement: 'chart_upsert',
      column_map: [
        { column_index: 0, header: 'Código', field: 'code', decided_by: 'rule' },
        { column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' },
      ],
    };
    const a = await analyzed(w, AUTHOR, [['110505', 'Caja']], accountTable);
    expect(rowsOf(w, a.tableId)[0]).toMatchObject({ existing_id: null, action: 'create' });
    const b = await analyzed(w, AUTHOR_B as typeof AUTHOR, [['110505', 'Caja']], accountTable);
    expect(rowsOf(w, b.tableId)[0]).toMatchObject({ existing_id: 88, action: 'update' });
  });

  it('reactivación de clientes: no pisa «Departamento»; deshacer del importador → update con __reactivate', async () => {
    const w = build();
    w.db.lookups.push({
      entity: 'customers',
      store_id: null,
      organization_id: ORG,
      key: '123',
      hit: { id: 41, label: 'Ana', inactive: true, before: { state: 'inactive' } },
    });
    w.db.insert('import_run_items', { store_id: STORE_A.store_id, organization_id: ORG, entity: 'customers', entity_id: 41, action: 'created', revert_status: 'reverted' });
    const { tableId } = await analyzed(w, AUTHOR, [['CC', '123', 'Ana', 'Antioquia']], {
      target_key: 'customers',
      movement: 'upsert',
      column_map: CUSTOMER_MAP,
    });
    const row = rowsOf(w, tableId)[0];
    expect(row).toMatchObject({ action: 'update', existing_id: 41 });
    expect(row.data.state).toBe('Antioquia');
    expect(row.data.__reactivate).toEqual({ state: 'active' });
    expect(row.raw.before).toEqual({ state: 'inactive' });
    expect(row.errors.map((e: any) => e.message)).toContain('Se reactivará');
  });

  it('reactivación de proveedores: desactivado por una persona → tarjeta; «Reactivar» → update con __reactivate sin pisar «Estado»', async () => {
    const w = build();
    w.db.lookups.push({
      entity: 'suppliers',
      store_id: null,
      organization_id: ORG,
      key: 'p-1',
      hit: { id: 61, label: 'Proveedor 1', inactive: true, before: { state: 'inactive' } },
    });
    const { run, tableId } = await analyzed(w, AUTHOR, [['P-1', 'Proveedor 1', 'activo']], {
      target_key: 'suppliers',
      movement: 'upsert',
      column_map: SUPPLIER_MAP,
    });
    const card = w.db.rows('import_decisions', { run_id: run.id, kind: 'reactivate_inactive' })[0];
    expect(card).toMatchObject({ status: 'open', impact: 'low' });
    expect(rowsOf(w, tableId)[0].errors.map((e: any) => e.code)).toContain('inactive_record');
    await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'reactivate' }));
    const row = rowsOf(w, tableId)[0];
    expect(row).toMatchObject({ action: 'update', existing_id: 61 });
    expect(row.data.state).toBe('activo');
    expect(row.data.__reactivate).toEqual({ state: 'active' });
  });

  it('salir de needs_input(ai_quota) sin tarjetas llega a «Listo» (paso legal por decisions)', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
    w.db.rows('import_runs', { id: run.id })[0].status = 'needs_input';
    w.db.rows('import_runs', { id: run.id })[0].needs_input_reason = 'ai_quota';
    const settled = await asUser(AUTHOR, async () => w.decisions.settle(await w.access.reload(run), { leaveAiWait: true }));
    expect(settled.status).toBe('ready');
    expect(fresh(w, run)).toMatchObject({ status: 'ready', needs_input_reason: null });
  });
  it('D20 · ningún servicio del staging ni el controlador dependen del motor de IA', () => {
    const files = [
      ...readdirSync(__dirname)
        .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
        .map((f) => join(__dirname, f)),
      join(__dirname, '..', 'imports.controller.ts'),
    ];
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect({ file, ai: /AIEngineService|ai-engine|AiQuotaService|runStream\(/.test(source) }).toEqual({ file, ai: false });
    }
  });

  // ─── Lista cerrada · revisión 4 (4a / 4b) ───────────────────────────────

  describe('revisión 4 · lista cerrada', () => {
    it('M1 · las format_ops de u2-02 guardadas en layout_ops (split y parse con suggested_by) se aplican en data', async () => {
      const w = build();
      const { tableId } = await analyzed(w, AUTHOR, [['P-1', 'Arroz; Diana', '3.500,50', 'Granos', '2']], {
        // Exactly what CascadePersistenceService writes for `format_ops` (u2-02): by column index, never by header.
        layout_ops: [
          { op: 'split', col: 1, separator: ';', suggested_by: 'rule' },
          { op: 'parse', col: 2, decimal: ',', suggested_by: 'classifier' },
        ],
      });
      const [row] = rowsOf(w, tableId);
      expect(row.data).toMatchObject({ sku: 'P-1', name: 'Arroz', price: '3500.50', category: 'Granos' });
    });

    it('MINOR-1 · con una edición en curso no se confirma, no se analiza y no entra otra edición; al liberar, sí', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
      // The edit took the revision and is still writing its staging.
      const bumped = await asUser(AUTHOR, async () => w.access.bump(await w.access.reload(run), run.revision));
      expect(stagingEditLease(fresh(w, run))).not.toBeNull();
      let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.revision).toBe(run.revision + 1);
      expect(view.can_confirm).toBe(false);
      await expectHttp(asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision + 1 })), 409, 'IMPORT_RUN_STATE_CONFLICT');
      await expectHttp(asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: run.revision + 1 })), 409, 'IMPORT_RUN_STATE_CONFLICT');
      const row = rowsOf(w, tableId)[0];
      await expectHttp(
        asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, row.row_ref, run.revision + 1, true)),
        409,
        'IMPORT_RUN_STATE_CONFLICT',
      );
      expect(fresh(w, run).revision).toBe(run.revision + 1);
      expect(w.launcher.launch).not.toHaveBeenCalled();

      await asUser(AUTHOR, () => w.access.release(bumped));
      expect(fresh(w, run).context?.[STAGING_EDIT_LEASE_KEY]).toBeUndefined();
      view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.can_confirm).toBe(true);
      const confirmed = await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision + 1 }));
      expect(confirmed).toMatchObject({ status: 'queued', confirmed_revision: run.revision + 1 });
    });

    it('MINOR-1 / m3 · una edición que falla libera el candado; uno vencido (proceso caído) no bloquea', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)]);
      const spy = jest.spyOn(w.validation, 'revalidateTable').mockRejectedValueOnce(new Error('db down'));
      await expect(
        asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '2', { revision: run.revision, field: null })),
      ).rejects.toThrow('db down');
      spy.mockRestore();
      expect(stagingEditLease(fresh(w, run))).toBeNull();
      // The next edit goes through (the revision already moved: the client reloads it).
      await asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '2', { revision: run.revision + 1, field: 'price' }));
      expect(fresh(w, run).revision).toBe(run.revision + 2);

      // A request that died with the lease taken: after STAGING_EDIT_LEASE_MS it no longer blocks.
      fresh(w, run).context = {
        ...fresh(w, run).context,
        [STAGING_EDIT_LEASE_KEY]: { token: 't', revision: run.revision + 2, until: new Date(Date.now() - 1).toISOString() },
      };
      const confirmed = await asUser(AUTHOR, () => w.lifecycle.confirm(run.public_id, { revision: run.revision + 2 }));
      expect(confirmed.status).toBe('queued');
    });

    it('MINOR-2 · una relación manual por nombre (Proveedor → suppliers.name) cuenta el proveedor que ya existe', async () => {
      const w = build();
      w.db.lookups.push({
        entity: 'suppliers',
        store_id: null,
        organization_id: ORG,
        key: 'andina',
        column: 'name',
        hit: { id: 7, label: 'Andina', inactive: false, before: { state: 'active' } },
      });
      // Same name in another organization: never counted.
      w.db.lookups.push({
        entity: 'suppliers',
        store_id: null,
        organization_id: ORG + 1,
        key: 'nativa',
        column: 'name',
        hit: { id: 8, label: 'Nativa', inactive: false, before: { state: 'active' } },
      });
      const { run, tableId } = await analyzed(
        w,
        AUTHOR,
        [
          ['A-1', 'Café', 'Andina'],
          ['A-2', 'Té', 'Nativa'],
        ],
        {
          column_map: [
            { column_index: 0, header: 'SKU', field: 'sku', decided_by: 'rule' },
            { column_index: 1, header: 'Nombre', field: 'name', decided_by: 'rule' },
            { column_index: 2, header: 'Proveedor', field: 'supplier', decided_by: 'rule' },
          ],
        },
      );
      await asUser(AUTHOR, () =>
        w.staging.setRelation(run.public_id, tableId, { revision: run.revision, column: '2', to_target: 'suppliers', to_field: 'name' }),
      );
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      const relation = view.relations.find((rel) => rel.to_target === 'suppliers');
      expect(relation).toMatchObject({ to_field: 'name', matched_count: 1, new_count: 1 });
    });

    it('MINOR-4 · un ajuste de estructura reabre la tarjeta de stock en la columna nueva y la relación sigue a su campo', async () => {
      const w = build();
      const { run, tableId } = await analyzed(
        w,
        AUTHOR,
        [
          ['Código', 'Nombre', 'del producto', 'Categoría', 'Cantidad', 'Proveedor'],
          ['P-1', 'Arroz', 'Diana', 'Granos', '2', 'Andina'],
        ],
        { layout: 'raw', table_key: 'p1', column_map: [], source: { format_class: 'pdf_text', file_name: 'inventario.pdf' } },
      );
      const header = rowsOf(w, tableId)[0];
      let r = fresh(w, run).revision;
      await asUser(AUTHOR, () => w.staging.setLayout(run.public_id, tableId, { revision: r, ops: [{ op: 'header_row', row_ref: header.row_ref }] }));
      r = fresh(w, run).revision;
      // Cantidad (ref 4) = «Stock inicial»; Proveedor (ref 5) → suppliers.name.
      const card = await asUser(AUTHOR, async () =>
        w.decisions.ensure(await w.access.reload(run), {
          kind: 'column_movement',
          table_id: tableId,
          impact: 'high',
          column: '4',
          options: [
            { value: 'initial_stock', label: 'Stock inicial' },
            { value: 'ignore', label: 'No importar esta columna' },
          ],
        }),
      );
      await asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: r, value: 'initial_stock' }));
      r = fresh(w, run).revision;
      await asUser(AUTHOR, () =>
        w.staging.setRelation(run.public_id, tableId, { revision: r, column: '5', to_target: 'suppliers', to_field: 'name' }),
      );
      r = fresh(w, run).revision;
      let view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.tables[0].columns.find((c) => c.column === '4')).toMatchObject({ field: 'quantity', movement: 'initial_stock' });
      expect(view.status).toBe('ready');

      // «Unir» Nombre + «del producto»: every column from 2 on shifts one to the left.
      await asUser(AUTHOR, () =>
        w.staging.setLayout(run.public_id, tableId, {
          revision: r,
          ops: [
            { op: 'header_row', row_ref: header.row_ref },
            { op: 'merge', cols: [1, 2] },
          ],
        }),
      );
      view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      const columns = view.tables[0].columns;
      expect(columns.find((c) => c.column === '3')).toMatchObject({ field: 'quantity' });
      expect(columns.find((c) => c.column === '3')?.movement).toBeUndefined();
      expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('obsolete');
      const reopened = w.db.rows('import_decisions', { table_id: tableId, kind: 'column_movement', status: 'open' });
      expect(reopened).toHaveLength(1);
      expect(reopened[0].suggested.column).toBe('3');
      expect(view.status).toBe('needs_input');
      expect(view.needs_input_reason).toBe('decisions');
      const map = w.db.rows('import_tables', { id: tableId })[0].column_map as any[];
      expect(map.find((c) => c.field === 'supplier')?.relation).toEqual({ to_target: 'suppliers', to_field: 'name' });
    });

    it('m2 · «Importar esta hoja» sobre una hoja sin filas leídas deja su archivo pendiente de «Analizar» y can_confirm=false', async () => {
      const w = build();
      const { run, source, tableId } = await analyzed(w, AUTHOR, [], { target_key: null, movement: null, status: 'skipped' });
      await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision: run.revision, target_key: 'products' }));
      expect(fresh(w, run).context.pending_analysis_sources).toEqual([source.id]);
      expect(stagingEditLease(fresh(w, run))).toBeNull();
      const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
      expect(view.can_confirm).toBe(false);
    });

    it('m5 · «Analizar» deja obsoletas staging_capacity y row_limit antes de encolar; si encolar falla, vuelven', async () => {
      const w = build();
      const { run } = await analyzed(w, AUTHOR, [productRow(1)]);
      const card = await asUser(AUTHOR, async () => {
        const c = await w.decisions.ensure(await w.access.reload(run), {
          kind: 'staging_capacity',
          table_id: null,
          impact: 'high',
          options: [{ value: 'retry', label: 'Reintentar análisis' }],
        });
        await w.decisions.settle(await w.access.reload(run));
        return c;
      });
      expect(fresh(w, run).needs_input_reason).toBe('decisions');
      const statusAtEnqueue: string[] = [];
      w.queue.add.mockImplementationOnce(async () => {
        statusAtEnqueue.push(w.db.rows('import_decisions', { id: card.id })[0].status);
        throw new Error('redis down');
      });
      await expectHttp(asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: fresh(w, run).revision })), 503);
      expect(statusAtEnqueue).toEqual(['obsolete']);
      expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('open');

      await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: fresh(w, run).revision }));
      expect(w.db.rows('import_decisions', { id: card.id })[0].status).toBe('obsolete');
      expect(fresh(w, run).status).toBe('analyzing');
    });

    it('m6 · excluir páginas: si un borrado falla a mitad, row_count sigue a las filas y el candado se libera', async () => {
      const w = build();
      const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], {
        source: { format_class: 'pdf_scan', pages_total: 4 },
      });
      await asUser(AUTHOR, async () => {
        const t = w.db.rows('import_tables', { id: tableId })[0];
        const status = fresh(w, run).status;
        fresh(w, run).status = 'analyzing';
        await w.writer.writeRows(
          await w.access.reload(run),
          t as any,
          Array.from({ length: 600 }, (_, i) => ({ row_number: i + 3, cells: productRow(i + 3), page: 3, row_in_page: i + 1 })),
        );
        fresh(w, run).status = status;
      });
      const original = w.prisma.import_staging_rows.deleteMany;
      let calls = 0;
      w.prisma.import_staging_rows.deleteMany = async (args: any) => {
        calls++;
        if (calls === 2) throw new Error('db down');
        return original(args);
      };
      await expect(
        asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [3] })),
      ).rejects.toThrow('db down');
      w.prisma.import_staging_rows.deleteMany = original;
      const left = rowsOf(w, tableId).length;
      expect(left).toBe(602 - 500);
      expect(w.db.rows('import_tables', { id: tableId })[0].row_count).toBe(left);
      expect(stagingEditLease(fresh(w, run))).toBeNull();
    });
  });
});

/**
 * Como persona de la tienda, en Revisar, quiero ver los motivos de toda la
 * tabla, los repetidos juntos y cuánto coincide una relación antes de
 * guardarla, sin que un botón toque más filas de las que dice.
 */
describe('Pendientes de Revisar (u5-31)', () => {
  useImportScope();
  const error = (code: string, message: string, on?: string) => ({ code, message, severity: 'error', ...(on ? { field: on } : {}) });
  const mark = (w: World, tableId: bigint, at: Record<number, ReturnType<typeof error>[]>) =>
    rowsOf(w, tableId).forEach((row) => at[row.row_number] && Object.assign(row, { action: 'error', status: 'error', errors: at[row.row_number] }));

  it('los motivos son los de toda la tabla: el que solo está en la fila 60 también sale, con su número', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, Array.from({ length: 60 }, (_, i) => productRow(i + 1)));
    const at = Object.fromEntries(Array.from({ length: 59 }, (_, i) => [i + 1, [error('required', 'Falta Precio', 'price')]]));
    mark(w, tableId, { ...at, 60: [error('bad_date', 'Fecha inválida')] });
    const page = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { action: 'error', page_size: 50 }));
    expect(page.rows).toHaveLength(50);
    expect(page.error_groups).toEqual([
      { code: 'required', field: 'price', message: 'Falta Precio', count: 59 },
      { code: 'bad_date', field: null, message: 'Fecha inválida', count: 1 },
    ]);
    // Only with the rows with an error: nothing else needs them.
    expect((await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, {}))).error_groups).toBeUndefined();
  });

  it('cada cuenta que falta es un motivo, con las celdas de su primera fila', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3)]);
    const missing = (code: string) => [error('account_missing', `${code} no está en tu plan de cuentas.`, 'sku')];
    mark(w, tableId, { 1: missing('X-1'), 2: missing('X-2'), 3: missing('X-1') });
    const { error_groups } = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { action: 'error', page_size: 1 }));
    expect(error_groups?.map((g) => [g.message, g.count, g.cells?.find((c) => c.column === '0')?.value])).toEqual([
      ['X-1 no está en tu plan de cuentas.', 2, 'SKU-1'],
      ['X-2 no está en tu plan de cuentas.', 1, 'SKU-2'],
    ]);
  });

  it.each([
    ['de toda la fila', null, [1, 2]],
    ['de un dato sin columna', 'barcode', [3]],
  ])('excluir un motivo sin columna (%s) toca solo sus filas, no las del mismo código en otro dato', async (_what, on, gone) => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [1, 2, 3, 4].map((i) => productRow(i)));
    mark(w, tableId, {
      1: [error('invalid', 'Fila incompleta')],
      2: [error('invalid', 'Fila incompleta')],
      3: [error('invalid', 'Código inválido', 'barcode')],
      4: [error('invalid', 'Precio inválido', 'price')],
    });
    const res = await asUser(AUTHOR, () =>
      w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter: { error_code: 'invalid', field: on }, exclude: true }),
    );
    expect(res.updated).toBe(gone.length);
    expect(rowsOf(w, tableId).filter((r) => r.excluded).map((r) => r.row_number)).toEqual(gone);
  });

  it('los repetidos del archivo se ven solos y juntos', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3), productRow(4, { sku: 'SKU-1' }), productRow(5, { sku: 'SKU-2' })]);
    const page = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { repeated: true }));
    expect([page.total, page.rows.map((r) => r.row_number)]).toEqual([4, [1, 4, 2, 5]]);
  });

  it('poner un valor en varias páginas cuenta los repetidos de la tabla una vez, y la tarjeta queda como al corregir fila por fila (u5-38)', async () => {
    const rows = Array.from({ length: 1_700 }, (_, i) => productRow(i + 1, { category: '', ...(i % 3 === 2 ? { sku: `SKU-${i}` } : {}) }));
    const count = (w: World) => jest.spyOn(w.validation as any, 'countRepeats');
    const cardOf = (w: World, run: any) => w.db.rows('import_decisions', { run_id: run.id, kind: 'duplicate' }).filter((d: any) => d.status !== 'obsolete');
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, rows);
    const counted = count(w);
    const whole = jest.spyOn(w.repo, 'duplicateGroups');
    const res = await asUser(AUTHOR, () =>
      w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter: { error_code: 'category_empty' }, set: { column: '3', value: 'Aseo' } }),
    );
    expect(res.updated).toBeGreaterThan(1_000);
    expect(counted).toHaveBeenCalledTimes(1);
    expect(whole.mock.calls.filter(([, , , keys]) => keys === undefined)).toHaveLength(1);

    // The same file, with the good value from the start.
    const other = build();
    const good = await analyzed(other, AUTHOR, rows.map((row) => row.map((cell, i) => (i === 3 ? 'Aseo' : cell))));
    const seen = (world: World, id: bigint) => rowsOf(world, id).map((r: any) => [r.row_number, r.match_key, r.action, r.status, r.errors]);
    expect(seen(w, tableId)).toEqual(seen(other, good.tableId));
    expect(cardOf(w, run)).toHaveLength(1);
    const { details } = cardOf(w, run)[0].suggested;
    expect(details).toEqual(cardOf(other, good.run)[0].suggested.details);
    expect(details.keys).toBeGreaterThan(300);
    const view = (world: World, r: any) => asUser(AUTHOR, async () => (await world.view.view(await world.access.reload(r))).tables[0].counts);
    expect(await view(w, run)).toEqual(await view(other, good.run));
  });

  it('al corregir los repetidos uno por uno, la tarjeta sigue contando los de toda la tabla y conserva «Revisar»', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2), productRow(3), productRow(4, { sku: 'SKU-1' }), productRow(5, { sku: 'SKU-2' })]);
    const card = () => w.db.rows('import_decisions', { run_id: run.id, kind: 'duplicate' }).find((d: any) => d.status !== 'obsolete')!;
    const revision = () => fresh(w, run).revision;
    const edit = (n: number, cells: Record<string, string>) =>
      asUser(AUTHOR, () => w.staging.editRow(run.public_id, tableId, rowsOf(w, tableId)[n - 1].row_ref, { revision: revision(), cells }));
    const seen = async () => (await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { repeated: true }))).total;
    await asUser(AUTHOR, () => w.staging.decide(run.public_id, card().id, { revision: revision(), value: 'review' }));

    // The price of a row that still repeats its SKU: the others are not lost.
    await edit(1, { '2': '99' });
    expect(card()).toMatchObject({ status: 'resolved', chosen: { value: 'review' }, suggested: { details: { keys: 2, rows: 4 } } });
    expect(await seen()).toBe(4);
    // A group is solved: the number goes down with the rows.
    await edit(4, { '0': 'SKU-4' });
    expect(card().suggested.details).toEqual({ keys: 1, rows: 2 });
    expect(await seen()).toBe(2);
    await edit(5, { '0': 'SKU-5' });
    expect(card().suggested.details).toEqual({ keys: 0, rows: 0 });
    expect(await seen()).toBe(0);
    // One that repeats again keeps the answer of the person: nothing is left out behind their back.
    await edit(5, { '0': 'SKU-3' });
    expect(card()).toMatchObject({ chosen: { value: 'review' }, suggested: { details: { keys: 1, rows: 2 } } });
    expect(rowsOf(w, tableId).filter((r) => r.action === 'skip')).toHaveLength(0);
  });

  it('con más de 50 motivos dice cuántos faltan por mostrar', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, Array.from({ length: 53 }, (_, i) => productRow(i + 1)));
    mark(w, tableId, Object.fromEntries(Array.from({ length: 53 }, (_, i) => [i + 1, [error('account_missing', `X-${i} no está en tu plan de cuentas.`, 'sku')]])));
    const page = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { action: 'error', page_size: 1 }));
    expect([page.error_groups?.length, page.error_groups_left]).toEqual([50, 3]);
  });

  it('poner un valor por un motivo sin columna llega a todas sus filas, también pasando de una página', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, Array.from({ length: 1_050 }, (_, i) => productRow(i + 1)));
    mark(w, tableId, Object.fromEntries(Array.from({ length: 1_020 }, (_, i) => [i + 1, [error('invalid', 'Fila incompleta')]])));
    const res = await asUser(AUTHOR, () =>
      w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter: { error_code: 'invalid', field: null }, set: { column: '3', value: 'Otra' } }),
    );
    expect(res.updated).toBe(1_020);
    expect(rowsOf(w, tableId).filter((r) => r.edited)).toHaveLength(1_020);
  });

  describe('la acción masiva de un motivo con columna (u5-43)', () => {
    /** Rows 1 and 3 do not load for the category; the 2 says the same as a notice, and the 4 as another one's detail. */
    const noticed = async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [1, 2, 3, 4].map((i) => productRow(i)));
      const bad = error('category_new', 'La categoría no existe', 'category');
      mark(w, tableId, { 1: [bad], 3: [bad], 4: [{ ...bad, severity: 'warning' }, error('invalid', 'Precio inválido', 'price')] });
      Object.assign(rowsOf(w, tableId)[1], { status: 'warning', errors: [{ ...bad, severity: 'warning' }] });
      const { error_groups } = await asUser(AUTHOR, () => w.view.rowsPage(run as any, tableId, { action: 'error', page_size: 50 }));
      const announced = error_groups?.find((g) => g.code === 'category_new')?.count;
      return { w, run, tableId, announced, filter: { error_code: 'category_new', column: '3' } };
    };

    it('poner un valor cambia exactamente las filas anunciadas; la que solo lo trae como aviso queda igual', async () => {
      const { w, run, tableId, announced, filter } = await noticed();
      const res = await asUser(AUTHOR, () =>
        w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter, set: { column: '3', value: 'Aseo' } }),
      );
      expect([announced, res.updated]).toEqual([2, 2]);
      expect(rowsOf(w, tableId).map((r) => r.raw.edits?.['3'])).toEqual(['Aseo', undefined, 'Aseo', undefined]);
    });

    it('dejarlas por fuera, igual', async () => {
      const { w, run, tableId, announced, filter } = await noticed();
      const res = await asUser(AUTHOR, () => w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter, exclude: true }));
      expect([announced, res.updated]).toEqual([2, 2]);
      expect(rowsOf(w, tableId).map((r) => r.excluded)).toEqual([true, false, true, false]);
    });

    it.each([['poner un valor', { set: { column: '3', value: 'Aseo' } }], ['dejarlas por fuera', { exclude: true }]])(
      'una columna que no tiene un dato asignado se rechaza sin tocar ninguna fila (%s)',
      async (_what, action) => {
        const { w, run, tableId } = await noticed();
        const table = w.db.rows('import_tables', { id: tableId })[0];
        table.column_map = PRODUCT_MAP.map((c) => (c.field === 'category' ? { ...c, field: null } : c));
        const before = JSON.stringify(rowsOf(w, tableId).map((r) => [r.raw, r.excluded, r.errors]));
        const bulk = asUser(AUTHOR, () =>
          w.staging.bulk(run.public_id, tableId, { revision: run.revision, filter: { error_code: 'category_new', column: '3' }, ...action }),
        );
        await expect(bulk).rejects.toMatchObject({ errorCode: 'IMPORT_ROW_INVALID' });
        expect(JSON.stringify(rowsOf(w, tableId).map((r) => [r.raw, r.excluded, r.errors]))).toBe(before);
        expect(fresh(w, run).revision).toBe(run.revision);
      },
    );
  });

  describe('una página de la acción masiva falla (u5-43)', () => {
    /** Three pages of rows without a category and no SKU repeated; the action gives them all the same one. */
    const threePages = async () => {
      const w = build();
      const rows = Array.from({ length: BULK_PAGE * 2 + 20 }, (_, i) => productRow(i + 1, { category: '' }));
      const { run, tableId } = await analyzed(w, AUTHOR, rows);
      const counted = jest.spyOn(w.validation as any, 'countRepeats');
      const closed = jest.spyOn(w.validation, 'closeBatch');
      const card = () => w.db.rows('import_decisions', { run_id: run.id, kind: 'duplicate' }).find((d: any) => d.status !== 'obsolete');
      const act = () =>
        asUser(AUTHOR, () =>
          w.staging.bulk(run.public_id, tableId, { revision: fresh(w, run).revision, filter: { error_code: 'category_empty' }, set: { column: '0', value: 'SKU-X' } }),
        );
      /** The page `n` does not get to be validated. */
      const failAt = (n: number) => {
        const validate = w.validation.revalidateRows.bind(w.validation);
        let page = 0;
        jest.spyOn(w.validation, 'revalidateRows').mockImplementation(async (...args) => {
          if (++page === n) throw new Error(`se cayó la página ${n}`);
          return validate(...args);
        });
      };
      return { w, run, tableId, counted, closed, card, act, failAt };
    };

    it('la segunda de tres: la persona ve ese error y la tarjeta de repetidas cuenta lo que quedó guardado', async () => {
      const t = await threePages();
      expect(t.card()).toBeUndefined();
      t.failAt(2);
      await expect(t.act()).rejects.toThrow('se cayó la página 2');
      expect(t.closed).toHaveBeenCalledTimes(1);
      expect(t.counted).toHaveBeenCalledTimes(1);
      // The rows left out for being repeated are the ones of the first page: the card says so.
      expect(rowsOf(t.w, t.tableId).filter((r) => r.match_key && r.match_key === rowsOf(t.w, t.tableId)[0].match_key)).toHaveLength(BULK_PAGE);
      expect(t.card()?.suggested.details).toEqual({ keys: 1, rows: BULK_PAGE });
    });

    it('si cerrar el lote también falla, el error que ve sigue siendo el de la página', async () => {
      const t = await threePages();
      t.failAt(2);
      t.closed.mockRejectedValue(new Error('tampoco se pudo contar'));
      await expect(t.act()).rejects.toThrow('se cayó la página 2');
      expect(t.closed).toHaveBeenCalledTimes(1);
    });

    it('si no se validó ninguna, no se cierra el lote', async () => {
      const t = await threePages();
      t.failAt(1);
      await expect(t.act()).rejects.toThrow('se cayó la página 1');
      expect(t.closed).not.toHaveBeenCalled();
    });

    it('sin fallas, las repetidas se cuentan una sola vez', async () => {
      const t = await threePages();
      await expect(t.act()).resolves.toMatchObject({ updated: BULK_PAGE * 2 + 20 });
      expect(t.closed).toHaveBeenCalledTimes(1);
      expect(t.counted).toHaveBeenCalledTimes(1);
      expect(t.card()?.suggested.details).toEqual({ keys: 1, rows: BULK_PAGE * 2 + 20 });
    });
  });

  describe('«Quedaron páginas sin leer» se cierra solo (u5-43)', () => {
    const reason = 'Quedaron páginas sin leer. Antes de dividir, vuelve a leerlas, escríbelas a mano o exclúyelas.';
    /** The import waits for the page 2; `staged` rows count for the cap, and `left_out` more are excluded. */
    const waiting = async (staged: number, error_detail: Record<string, unknown>, left_out = 0) => {
      const w = build();
      const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], {
        table_key: 'ai-p1',
        source: { format_class: 'pdf', lane: 'ai', pages_total: 2, pages_failed_ai: [{ page: 2, code: 'timeout' }], ai_batches: [{ pages: [1], status: 'saved' }, { pages: [2], status: 'failed' }] },
      });
      Object.assign(fresh(w, run), { status: 'needs_input', needs_input_reason: 'decisions', error_detail });
      w.db.insert('import_decisions', { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id: null, kind: 'row_limit', impact: 'high', status: 'open', options: [{ value: 'split', label: 'Dividir en 2 importaciones' }] });
      const count = w.prisma.import_staging_rows.count;
      (w.prisma.import_staging_rows as any).count = jest.fn(async (args: any) => (args?.where?.table ? staged + (args.where.excluded === false ? 0 : left_out) : count(args)));
      const cardOf = () => w.db.rows('import_decisions', { run_id: run.id, kind: 'row_limit' })[0];
      const card = () => cardOf().status;
      const exclude = () => asUser(AUTHOR, () => w.staging.excludePages(run.public_id, source.id, { revision: fresh(w, run).revision, pages: [2] }));
      /** What the card and the import say now. */
      const says = () => [cardOf().suggested?.details, fresh(w, run).error_detail.row_limit];
      const offers = () => cardOf().options.map((o: { value: string }) => o.value);
      return { w, run, card, exclude, says, offers };
    };
    const row_limit = { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null, reason };

    it.each([
      ['con su código', { row_limit: { ...row_limit, reason: 'Otro texto' }, split_waits: 'unsolved_pages' }],
      ['marcada antes, solo con el texto', { row_limit }],
    ])('excluida la página y dentro del máximo (%s): sin tarjeta, sin motivo y sin pulsar «Dividir»', async (_what, detail) => {
      const t = await waiting(49_000, { ...detail, sources: [] });
      await t.exclude();
      expect(t.card()).toBe('obsolete');
      expect(fresh(t.w, t.run)).toMatchObject({ status: 'ready', needs_input_reason: null, error_detail: { sources: [] } });
      expect(Object.keys(fresh(t.w, t.run).error_detail)).toEqual(['sources']);
    });

    it('por encima del máximo: «Dividir» sigue ahí, no se corta nada y ya no dice que faltan páginas', async () => {
      const t = await waiting(50_900, { row_limit, split_waits: 'unsolved_pages', sources: [] });
      await t.exclude();
      expect(t.card()).toBe('open');
      expect(t.offers()).toContain('split');
      expect(fresh(t.w, t.run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', error_detail: { split_waits: 'unsolved_pages', sources: [] } });
      const now = { rows: 50_900, max: 50_000, split_max: 100_000, can_split: null };
      expect(t.says()).toEqual([now, now]);
      expect(t.w.db.rows('import_runs')).toHaveLength(1);
    });

    it('por encima de lo que cabe en dos partes: lo dice, sin «Dividir»; y si después cabe en dos, vuelve a ofrecerlo', async () => {
      const t = await waiting(100_500, { row_limit, split_waits: 'unsolved_pages' });
      await t.exclude();
      expect(t.offers()).not.toContain('split');
      for (const said of t.says()) expect(said).toMatchObject({ rows: 100_500, can_split: false, reason: expect.stringMatching(/^Hay 100\.500 filas por cargar/) });
      const table = t.w.db.rows('import_tables', { run_id: t.run.id })[0];
      (t.w.prisma.import_staging_rows as any).count = jest.fn(async () => 99_000);
      await asUser(AUTHOR, () => t.w.staging.setRowExcluded(t.run.public_id, table.id, rowsOf(t.w, table.id)[0].row_ref, fresh(t.w, t.run).revision, true));
      expect(t.offers()).toContain('split');
      for (const said of t.says()) expect(said).toEqual({ rows: 99_000, max: 50_000, split_max: 100_000, can_split: null });
    });

    it('50.100 filas con 200 excluidas: por cargar ya caben, y el aviso se cierra', async () => {
      const t = await waiting(49_900, { row_limit, split_waits: 'unsolved_pages' }, 200);
      await t.exclude();
      expect(t.card()).toBe('obsolete');
      expect(fresh(t.w, t.run).error_detail).toEqual({});
    });

    it.each(['una fila', 'varias por su motivo'])('resueltas las páginas, dejar por fuera %s también lo cierra cuando ya cabe', async (what) => {
      const t = await waiting(50_000, { row_limit, split_waits: 'unsolved_pages' });
      Object.assign(t.w.db.rows('import_sources', { run_id: t.run.id })[0], { pages_failed_ai: [], ai_batches: [{ pages: [1, 2], status: 'saved' }] });
      const table = t.w.db.rows('import_tables', { run_id: t.run.id })[0];
      const [row] = rowsOf(t.w, table.id);
      const { revision } = fresh(t.w, t.run);
      if (what === 'una fila') await asUser(AUTHOR, () => t.w.staging.setRowExcluded(t.run.public_id, table.id, row.row_ref, revision, true));
      else {
        mark(t.w, table.id, { 1: [error('bad_date', 'Fecha inválida')] });
        await asUser(AUTHOR, () => t.w.staging.bulk(t.run.public_id, table.id, { revision, filter: { error_code: 'bad_date' }, exclude: true }));
      }
      expect(t.card()).toBe('obsolete');
      expect(fresh(t.w, t.run).error_detail).toEqual({});
    });

    it('otro motivo del máximo de filas no se toca', async () => {
      const t = await waiting(49_000, { row_limit: { ...row_limit, reason: 'Las hojas se necesitan entre sí' } });
      await t.exclude();
      expect(t.card()).toBe('open');
    });

    /** «Volver a leer» the page 2 ended, with «Dividir» asked before; `rows` is what the import has now. */
    const reread = async (rows: number, pages_failed_ai: unknown[], error_detail: unknown = { row_limit, split_waits: 'unsolved_pages', sources: [] }) => {
      const t = await waiting(rows, error_detail as Record<string, unknown>);
      Object.assign(fresh(t.w, t.run), { status: 'analyzing', needs_input_reason: null, split_group_id: randomUUID(), split_part: 1 });
      Object.assign(t.w.db.rows('import_sources', { run_id: t.run.id })[0], { pages_failed_ai, ai_batches: [{ pages: [1], status: 'saved' }, { pages: [2], status: pages_failed_ai.length ? 'failed' : 'saved' }] });
      const over = await asUser(AUTHOR, async () => t.w.writer.closeAiRead(await t.w.access.reload(t.run)));
      return { ...t, over, details: () => t.w.db.rows('import_decisions', { run_id: t.run.id, kind: 'row_limit' })[0].suggested?.details };
    };

    it('releída y dentro del máximo: se cierra, sin motivo ni marca de «parte 1»', async () => {
      const t = await reread(49_000, []);
      expect(t.over).toBe(false);
      expect(t.card()).toBe('obsolete');
      expect(fresh(t.w, t.run)).toMatchObject({ split_group_id: null, split_part: null });
      expect(fresh(t.w, t.run).error_detail).toEqual({ sources: [] });
    });

    it.each([
      ['resueltas: ya no dice que faltan', [], undefined],
      ['otra página sigue sin leer: lo sigue diciendo', [{ page: 2, code: 'timeout' }], reason],
    ])('releída y por encima del máximo, %s; «Dividir» queda esperando a la persona', async (_what, failed, says) => {
      const t = await reread(51_010, failed);
      expect(t.over).toBe(true);
      expect(t.card()).toBe('open');
      const { error_detail, ...run } = fresh(t.w, t.run);
      expect(run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', split_part: 1 });
      expect(error_detail).toMatchObject({ row_limit: { rows: 51_010, can_split: null }, split_waits: 'unsolved_pages', sources: [] });
      expect([error_detail.row_limit.reason, t.details().reason]).toEqual([says, says]);
    });

    it('releída y por encima de lo que cabe en dos partes: la tarjeta y la importación dicen lo mismo, sin el motivo de antes', async () => {
      const t = await reread(100_500, []);
      expect(t.over).toBe(true);
      expect(t.offers()).not.toContain('split');
      for (const said of t.says()) expect(said).toMatchObject({ rows: 100_500, can_split: false, reason: expect.stringMatching(/^Hay 100\.500 filas por cargar/) });
      expect(fresh(t.w, t.run).error_detail).toMatchObject({ split_waits: 'unsolved_pages', sources: [] });
    });

    it.each([
      ['la página que falló otra vez sigue sin leer', [{ page: 2, code: 'timeout' }], {}, {}],
      ['quedan páginas esperando a la IA', [], { pages_pending: [2] }, {}],
      ['hay un archivo sin analizar', [], {}, { pending: true }],
    ])('releída y dentro del máximo, pero %s: el aviso, su motivo y «parte 1» siguen (u5-59)', async (_what, failed, source, { pending }: { pending?: boolean }) => {
      const t = await waiting(49_000, { row_limit, split_waits: 'unsolved_pages', sources: [] });
      const split_group_id = randomUUID();
      const file = t.w.db.rows('import_sources', { run_id: t.run.id })[0];
      Object.assign(fresh(t.w, t.run), { status: 'analyzing', needs_input_reason: null, split_group_id, split_part: 1, ...(pending ? { context: { pending_analysis_sources: [file.id] } } : {}) });
      Object.assign(file, { pages_failed_ai: failed, split_group_id, ai_batches: [{ pages: [1], status: 'saved' }, { pages: [2], status: failed.length ? 'failed' : 'saved' }], ...source });
      const detail = structuredClone(fresh(t.w, t.run).error_detail);
      expect(await asUser(AUTHOR, async () => t.w.writer.closeAiRead(await t.w.access.reload(t.run)))).toBe(true);
      expect(t.card()).toBe('open');
      expect(fresh(t.w, t.run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', split_group_id, split_part: 1 });
      expect(fresh(t.w, t.run).error_detail).toEqual(detail);
      expect(file.split_group_id).toBe(split_group_id);
    });

    it('por encima del máximo y con las páginas resueltas, pero con un archivo sin analizar: el aviso lo dice; analizado, deja de decirlo (u5-59)', async () => {
      const t = await waiting(50_900, { row_limit, split_waits: 'unsolved_pages' });
      const [file] = t.w.db.rows('import_sources', { run_id: t.run.id });
      const other = t.w.db.insert('import_sources', { ...file, id: undefined, format_class: 'sheet', lane: 'fast', pages_total: null, pages_failed_ai: [], ai_batches: [] });
      await t.exclude();
      for (const said of t.says()) expect(said).toMatchObject({ rows: 50_900, can_split: null, reason: expect.stringMatching(/sin analizar/) });
      expect(t.offers()).toContain('split');
      t.w.db.remove('import_sources', { id: other.id });
      const table = t.w.db.rows('import_tables', { run_id: t.run.id })[0];
      await asUser(AUTHOR, () => t.w.staging.setRowExcluded(t.run.public_id, table.id, rowsOf(t.w, table.id)[0].row_ref, fresh(t.w, t.run).revision, true));
      for (const said of t.says()) expect(said).toEqual({ rows: 50_900, max: 50_000, split_max: 100_000, can_split: null });
    });

    it('la primera lectura con «Dividir» pedido, sin aviso, se corta al terminar como antes', async () => {
      const t = await reread(51_010, [], null);
      expect(t.over).toBe(false);
      expect(fresh(t.w, t.run)).toMatchObject({ status: 'analyzing', split_part: 1 });
    });

    it('quitar la fila que sobraba de lo escrito a mano también lo cierra', async () => {
      const t = await waiting(50_000, { row_limit, split_waits: 'unsolved_pages' });
      const source = t.w.db.rows('import_sources', { run_id: t.run.id })[0];
      source.pages_failed_ai = [];
      source.ai_batches = [{ pages: [1, 2], status: 'saved' }];
      const table = t.w.db.rows('import_tables', { run_id: t.run.id })[0];
      table.is_manual = true;
      const [row] = rowsOf(t.w, table.id);
      await asUser(AUTHOR, () => t.w.staging.deleteRow(t.run.public_id, table.id, row.row_ref, fresh(t.w, t.run).revision));
      expect(t.card()).toBe('obsolete');
      expect(fresh(t.w, t.run).error_detail).toEqual({});
    });

    it('la pantalla no recibe el código', async () => {
      const t = await waiting(51_000, { row_limit, split_waits: 'unsolved_pages' });
      const view = await asUser(AUTHOR, async () => t.w.view.view(await t.w.access.reload(t.run)));
      expect(JSON.stringify(view, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/unsolved_pages|split_waits/);
    });
  });

  it('una columna vacía en todas las filas dice qué dato es; con un valor o con su campo asignado, no', async () => {
    const w = build();
    const map = PRODUCT_MAP.map((c) => (c.field === 'category' ? { ...c, field: null } : c));
    const blank = Array.from({ length: 3 }, (_, i) => productRow(i + 1, { category: '', price: '' }));
    const { run, tableId } = await analyzed(w, AUTHOR, blank, { column_map: map });
    const emptyOf = async () =>
      (await asUser(AUTHOR, async () => w.view.columns(await w.access.reload(run), tableId))).columns.filter((c) => c.empty_of).map((c) => [c.header, c.empty_of]);
    // Without a row that replaces its record nothing is cleared: there is nothing to say.
    expect(await emptyOf()).toEqual([]);
    const replace = (world: World, id: bigint) => Object.assign(rowsOf(world, id)[0], { action: 'update', existing_choice: 'replace' });
    replace(w, tableId);
    // «Precio» is empty too, but it has its field: «Reemplazar» clears it.
    expect(await emptyOf()).toEqual([['Categoría', { field: 'category', label: 'Categoría' }]]);
    await asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, '3', { revision: run.revision, field: 'category' }));
    expect(await emptyOf()).toEqual([]);

    const other = build();
    const far = await analyzed(other, AUTHOR, Array.from({ length: 80 }, (_, i) => productRow(i + 1, i === 79 ? {} : { category: '' })), { column_map: map });
    replace(other, far.tableId);
    const columns = await asUser(AUTHOR, () => other.view.columns(far.run as any, far.tableId));
    expect(columns.columns.some((c) => c.empty_of)).toBe(false);

    // Only in the last row, and it is what the person wrote; and one the layout leaves without a value.
    const edited = build();
    const late = await analyzed(edited, AUTHOR, Array.from({ length: 1_200 }, (_, i) => productRow(i + 1, { category: '' })), { column_map: map });
    replace(edited, late.tableId);
    const said = async () =>
      (await asUser(AUTHOR, async () => edited.view.columns(await edited.access.reload(late.run), late.tableId))).columns.filter((c) => c.empty_of).map((c) => c.header);
    const read = jest.spyOn(edited.repo, 'rowsWithCells');
    expect(await said()).toEqual(['Categoría']);
    expect((await read.mock.results[0].value) as unknown[]).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    const last = rowsOf(edited, late.tableId)[1_199];
    last.raw = { ...last.raw, edits: { '3': 'Lácteos' } };
    expect(await said()).toEqual([]);
    last.raw = { ...last.raw, cells: last.raw.cells.map((c: string, i: number) => (i === 3 ? 'Lácteos' : c)), edits: { '3': '' } };
    expect(await said()).toEqual(['Categoría']);
  });

  it('la relación declarada por el módulo dice su columna, y el conteo de otra se ve sin guardar nada', async () => {
    const w = build();
    const map = [...PRODUCT_MAP.slice(0, 2), { column_index: 2, header: 'Proveedor', field: 'supplier', decided_by: 'rule' }, { column_index: 3, header: 'Marca', field: null, decided_by: 'ai' }];
    const { run, tableId } = await analyzed(w, AUTHOR, [['A', 'Uno', 'ABC', 'Norte'], ['B', 'Dos', 'XYZ', 'abc '], ['C', 'Tres', 'abc', '']], { column_map: map });
    const s = w.db.insert('import_tables', { run_id: run.id, store_id: 1, organization_id: ORG, source_id: 1, table_key: 's2', target_key: 'suppliers', movement: 'create', status: 'ready', column_map: SUPPLIER_MAP });
    w.db.insert('import_staging_rows', { run_id: run.id, store_id: 1, organization_id: ORG, table_id: s.id, row_ref: 'x', row_number: 1, data: { name: 'ABC' } });

    const view = await asUser(AUTHOR, async () => w.view.view(await w.access.reload(run)));
    expect(view.relations.find((r) => r.to_target === 'suppliers')).toMatchObject({ from_column: '2', matched_count: 1, new_count: 1 });

    const before = structuredClone(w.db.rows('import_tables', { id: tableId })[0]);
    const count = (column: string, to_field = 'name') =>
      asUser(AUTHOR, () => w.view.relationPreview(run as any, tableId, { column, to_target: 'suppliers', to_field }));
    expect(await count('2')).toEqual({ matched_count: 1, new_count: 1 });
    // A column without a field is counted by what the file says.
    expect(await count('3')).toEqual({ matched_count: 1, new_count: 1 });
    expect(w.db.rows('import_tables', { id: tableId })[0]).toEqual(before);
    expect(fresh(w, run).revision).toBe(run.revision);
    await expectHttp(count('9'), 422, 'IMPORT_ROW_INVALID');
    await expectHttp(count('2', 'no_existe'), 422, 'IMPORT_ROW_INVALID');
  });

  it('el conteo de una relación hacia categorías o marcas dice cuáles ya están en la tienda, sin contar las de otra (u5-38)', async () => {
    const w = build();
    const map = [...PRODUCT_MAP.slice(0, 2), { column_index: 2, header: 'Rubro', field: null, decided_by: 'ai' }, { column_index: 3, header: 'Marca', field: null, decided_by: 'ai' }];
    const { run, tableId } = await analyzed(
      w,
      AUTHOR,
      [['A', 'Uno', 'Bebidas, Café', 'Norte'], ['B', 'Dos', 'bebidas', 'NORTE '], ['C', 'Tres', 'Aseo', 'Sur'], ['D', 'Cuatro', '', '']],
      { column_map: map },
    );
    w.db.insert('categories', { store_id: 1, organization_id: ORG, name: 'Bebidas', slug: 'bebidas' });
    w.db.insert('categories', { store_id: 2, organization_id: ORG, name: 'Aseo', slug: 'aseo' });
    w.db.insert('brands', { store_id: 1, organization_id: ORG, name: 'Norte' });
    w.db.insert('brands', { store_id: 2, organization_id: ORG, name: 'Sur' });
    const before = structuredClone(w.db.rows('import_tables', { id: tableId })[0]);
    const count = (column: string, to_target: string, to_field = 'name') =>
      asUser(AUTHOR, () => w.view.relationPreview(run as any, tableId, { column, to_target, to_field }));
    // «Bebidas, Café» names two; the ones of another store are new here.
    expect(await count('2', 'categories')).toEqual({ matched_count: 1, new_count: 2 });
    expect(await count('3', 'brands')).toEqual({ matched_count: 1, new_count: 1 });
    expect(w.db.rows('import_tables', { id: tableId })[0]).toEqual(before);
    await expectHttp(count('2', 'categories', 'no_existe'), 422, 'IMPORT_ROW_INVALID');
    await expectHttp(count('9', 'brands'), 422, 'IMPORT_ROW_INVALID');
  });

  it('al volver de Contabilidad, guardar el mismo «Qué hacer» valida otra vez y cierra la tarjeta sin leer ninguna página', async () => {
    const cards = jest.fn(async (): Promise<unknown[]> => [
      { kind: 'fiscal_not_ready', impact: 'high', message: 'Antes de cargar contabilidad: Carga el plan de cuentas.', options: [], details: { missing: ['Carga el plan de cuentas.'] } },
    ]);
    const entries = {
      ...fakeHandler({ key: 'journal_entries', fields: [field('account_code', 'Cuenta', true, ['cuenta'])], matchKeys: [], movements: ['journal_entry'] }),
      decisionCards: cards,
      decisionKinds: ['fiscal_not_ready'],
    };
    const w = build({ handlers: [entries as any] });
    const read = { format_class: 'image', pages_total: 1, pages_done: 1, pages_pending: [], ai_batches: [{ pages: [1], mode: 'image', status: 'saved' }] };
    const { run, source, tableId } = await analyzed(w, AUTHOR, [['110505']], {
      target_key: 'journal_entries',
      movement: 'journal_entry',
      column_map: [{ column_index: 0, header: 'Cuenta', field: 'account_code', decided_by: 'rule' }],
      source: read,
    });
    expect(fresh(w, run)).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    const again = () => asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision: fresh(w, run).revision, movement: 'journal_entry' }));
    await again();
    expect(fresh(w, run).status).toBe('needs_input');
    cards.mockResolvedValue([]);
    await again();
    expect(fresh(w, run).status).toBe('ready');
    expect(w.db.rows('import_sources', { id: source.id })[0]).toMatchObject(read);
    expect(w.queue.add).not.toHaveBeenCalled();
  });
});

/**
 * u6-00 · alcance de B1 (§16.1, §18.2, §18.4). Como dueño que sube su libro,
 * quiero que cargue lo que ya se puede y que el resto quede guardado con su
 * aviso, sin que me pida permisos ni decisiones por lo que no va a cargar.
 */
describe('Alcance de B1 en la vista previa y al confirmar (u6-00)', () => {
  const CREATE = { movement: 'create' };
  const at = async (w: World, run: any, owner: { store_id: number; organization_id: number; user_id: number; permissions?: string[] } = AUTHOR) =>
    asUser(owner, async () => w.view.view(await w.access.reload(run)));
  const confirm = (w: World, run: any, owner: { store_id: number; organization_id: number; user_id: number; permissions?: string[] } = AUTHOR) =>
    asUser(owner, () => w.lifecycle.confirm(run.public_id, { revision: fresh(w, run).revision }));
  const reasonOf = (error: VendixHttpException) => (error.getResponse() as any).details.reason;
  /** Another table of the file that does not load. */
  const aside = (w: World, run: any, source: any, data: Record<string, unknown>) =>
    w.db.insert('import_tables', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: ORG,
      source_id: source.id,
      table_key: `x${w.db.rows('import_tables', {}).length}`,
      locator: 'Ventas',
      target_key: null,
      movement: null,
      row_count: 0,
      ...data,
    });
  const SALES = { status: 'unsupported', unsupported_kind: 'historical_sales' };
  /** Leaves the run with only tables that do not load. */
  const onlyAside = async (w: World, owner: typeof AUTHOR) => {
    const { run, source, tableId } = await analyzed(w, owner, [productRow(1)], CREATE);
    w.db.rows('import_tables', { id: tableId })[0].status = 'skipped';
    aside(w, run, source, SALES);
    aside(w, run, source, { status: 'deferred', deferred_kind: 'employees' });
    return run;
  };

  it('productos que cargan junto a una hoja de ventas: modo load y se confirma', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], CREATE);
    aside(w, run, source, SALES);
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: true });
    await confirm(w, run);
    expect(fresh(w, run)).toMatchObject({ status: 'queued', context: { confirm: { mode: 'load' } } });
  });

  it('solo tablas fuera de alcance: «Guardar archivo» (save_only), sin permisos de ningún módulo', async () => {
    const w = build();
    const NO_LOAD = { ...AUTHOR, permissions: ['store:imports:use'] };
    const run = await onlyAside(w, NO_LOAD);
    expect(await at(w, run, NO_LOAD)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true, missing_permissions: [] });
    await confirm(w, run, NO_LOAD);
    expect(fresh(w, run)).toMatchObject({ status: 'queued', context: { confirm: { mode: 'save_only' } } });
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    // The mode it was confirmed with does not change with the status.
    expect((await at(w, run, NO_LOAD)).confirm_mode).toBe('save_only');
  });

  it('todas las filas excluidas o con error también se guardan sin cargar', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { name: ' ' }), productRow(2)], CREATE);
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'load' });
    const good = rowsOf(w, tableId)[1];
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, good.row_ref, run.revision, true));
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
  });

  it('con una decisión que bloquea no hay «Guardar archivo» ni se confirma', async () => {
    const w = build();
    const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    w.db.rows('import_tables', { id: tableId })[0].status = 'skipped';
    const unknown = aside(w, run, source, { status: 'pending' });
    await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), { kind: 'target', table_id: unknown.id, impact: 'low', options: [] }),
    );
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: false });
    await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT');
    expect(w.launcher.launch).not.toHaveBeenCalled();
  });

  it('dos tiendas: la otra no ve el run ni lo guarda, aunque sea el mismo usuario', async () => {
    const w = build();
    const run = await onlyAside(w, AUTHOR);
    const SAME_PERSON_B = { ...STORE_B, user_id: AUTHOR.user_id, permissions: AUTHOR.permissions };
    await expectHttp(confirm(w, run, SAME_PERSON_B), 404, 'IMPORT_RUN_NOT_FOUND');
    await expectHttp(
      asUser(SAME_PERSON_B, () => w.lifecycle.assertRetryInScope(run.public_id)),
      404,
    );
    expect(fresh(w, run).status).toBe('ready');
    await confirm(w, run);
    expect(fresh(w, run).status).toBe('queued');
  });

  it('10.000 filas por cargar se confirman; 10.001, no: 409 con cuántas y qué hacer', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    const real = w.repo.tableCounts.bind(w.repo);
    const withRows = (n: number) => {
      (w.repo as any).tableCounts = async (...args: Parameters<typeof real>) =>
        (await real(...args)).map((c: any) => (c.table_id === tableId ? { ...c, n } : c));
    };
    withRows(10_001);
    const view = await at(w, run);
    expect(view.can_confirm).toBe(false);
    expect(view.sources[0].row_limit).toMatchObject({ rows: 10_001, max: 10_000, can_split: false });
    const error = await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_ROW_LIMIT');
    expect((error.getResponse() as any).message).toBe(
      'Hay 10.001 filas por cargar y el máximo por importación es 10.000. Divide el archivo y súbelo por partes',
    );
    withRows(10_000);
    await confirm(w, run);
    expect(fresh(w, run).status).toBe('queued');
  });

  describe('varios archivos que juntos pasan de 50.000 filas (u2-10)', () => {
    /** What «Analizar» answers, and the files the screen shows with a notice. */
    const both = async (files: Record<string, unknown>[]) => {
      const w = build();
      const run = seedRun(w, AUTHOR, { status: 'uploaded' });
      const ids: number[] = [];
      for (const file of files) {
        const { replaces, ...data } = file;
        ids.push(seedSource(w, run, { ...data, ...(replaces !== undefined ? { origin_ref: `replaces_source:${ids[replaces as number]}` } : {}) }).id);
      }
      const split = new ImportSplitService(w.prisma, w.access, w.lifecycle, w.decisions, w.validation, w.registry, {} as any);
      const refused = await asUser(AUTHOR, () => split.assertAnalyzeRowLimit(run.public_id)).then(() => null, (e) => e);
      const shown = (await at(w, run)).sources.flatMap((s) => (s.row_limit ? [[ids.indexOf(s.source_id), s.row_limit]] : []));
      return { refused: refused && [refused.errorCode, refused.getResponse().details.row_limit], message: refused?.getResponse().message, shown };
    };
    const rows = (n: number, extra: Record<string, unknown> = {}) => ({ row_count_estimate: n, ...extra });

    for (const [when, scope, can_split] of [['hoy', {}, false], ['en O5', { max_rows: 50_000 }, null]] as const) {
      describe(when, () => {
        useImportScope(scope, []);

        it('dos CSV de 30.000: «Analizar» responde 409 y el aviso, con la suma, está en un archivo', async () => {
          const { refused, message, shown } = await both([rows(30_000), rows(30_001)]);
          expect(refused).toEqual(['IMPORT_RUN_ROW_LIMIT', expect.objectContaining({ rows: 60_001, max: 50_000, can_split })]);
          expect(message).toContain('Tus 2 archivos suman 60.001 filas');
          expect(shown).toEqual([[1, refused?.[1]]]);
        });

        it('uno que ya pasa solo más otro: el aviso cuenta los dos, como el servidor', async () => {
          const { refused, shown } = await both([rows(45_000), rows(60_000)]);
          expect(refused?.[1]).toMatchObject({ rows: 105_000, can_split: false });
          expect(shown).toEqual([[1, refused?.[1]]]);
        });

        it('si caben, o el grande ya se reemplazó por uno corregido, ni 409 ni aviso', async () => {
          expect(await both([rows(20_000), rows(30_000)])).toMatchObject({ refused: null, shown: [] });
          expect(await both([rows(60_000), rows(100, { replaces: 0 })])).toMatchObject({ refused: null, shown: [] });
        });
      });
    }
  });

  it('tables y target: un módulo apagado se rechaza; un kardex no pasa a ajustes', async () => {
    const w = build();
    const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    const revision = run.revision;
    for (const attempt of [
      () => w.staging.createManualTable(run.public_id, { revision, target_key: 'chart_of_accounts' }),
      () => w.staging.moveTable(run.public_id, tableId, { revision, target_key: 'chart_of_accounts' }),
    ]) {
      expect(reasonOf(await expectHttp(asUser(AUTHOR, attempt), 422, 'IMPORT_ROW_INVALID'))).toBe('target_off');
    }
    const kardex = aside(w, run, source, { status: 'unsupported', unsupported_kind: 'inventory_movements' });
    jest.spyOn(w.registry, 'has').mockReturnValue(true);
    await expectHttp(
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, kardex.id, { revision, target_key: 'inventory_adjustments' })),
      422,
      'IMPORT_ROW_INVALID',
    );
    expect(fresh(w, run).revision).toBe(revision);
    expect(w.db.rows('import_tables', { id: tableId })[0].target_key).toBe('products');
  });

  it('una tabla que no es de ningún módulo no pasa a uno pidiéndolo directo a la API (u6-20)', async () => {
    const w = build();
    const { run, source } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    const other = aside(w, run, source, { status: 'unsupported', unsupported_kind: 'other' });
    const revision = fresh(w, run).revision;
    const error: any = await expectHttp(
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, other.id, { revision, target_key: 'products' })),
      422,
      'IMPORT_ROW_INVALID',
    );
    expect(error.getResponse().message).toContain('no es de ningún módulo que se pueda importar');
    expect(w.db.rows('import_tables', { id: other.id })[0]).toMatchObject({ target_key: null, status: 'unsupported' });
    expect(fresh(w, run).revision).toBe(revision);
  });

  describe('hojas que solo se guardan para consulta (u6-03, §18.3)', () => {
    const KNOWN = { status: 'unsupported', decided_by: { target: { key: null, decided_by: 'rule' } } };
    const modules = () =>
      build({
        handlers: [
          fakeHandler({ key: 'products', fields: [field('sku', 'SKU', true, ['sku'])], matchKeys: [['sku']], movements: ['create'] }),
          fakeHandler({ key: 'inventory_adjustments', fields: [field('sku', 'SKU', true, ['sku'])], matchKeys: [['sku']], movements: ['initial_stock'] }),
          fakeHandler({ key: 'purchase_orders', fields: [field('sku', 'SKU', true, ['sku'])], matchKeys: [['sku']], movements: ['purchase'] }),
        ],
      });
    const move = (w: World, run: any, id: bigint, target_key: string) =>
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, id, { revision: fresh(w, run).revision, target_key }));
    const shown = async (w: World, run: any, id: bigint): Promise<any> =>
      (await at(w, run)).tables.find((t: any) => t.table_id === id.toString());
    const book = async (w: World, tables: Record<string, unknown>[]) => {
      const { run, source, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
      w.db.rows('import_tables', { id: tableId })[0].status = 'skipped';
      return { run, source, rows: tables.map((data) => aside(w, run, source, data)) };
    };

    it('un run viejo «unsupported» se ve como archivo, sin modificar ninguna fila', async () => {
      const w = modules();
      // As older versions left them: without a kind, with one nobody knows, or without the mark.
      const { run, rows } = await book(w, [
        { status: 'unsupported', unsupported_kind: null },
        { status: 'unsupported', unsupported_kind: 'algo_viejo' },
        { status: 'unsupported', unsupported_kind: 'other' },
        { status: 'unsupported', unsupported_kind: 'historical_sales' },
        { status: 'unsupported', unsupported_kind: 'fixed_assets' },
      ]);
      const before = JSON.stringify(w.db.rows('import_tables', { run_id: run.id }), (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      const view = await at(w, run);
      expect(view).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
      const seen = rows.map((r) => (view.tables as any[]).find((t) => t.table_id === r.id.toString()));
      expect(seen.map((t) => [t.destination, t.unsupported_kind])).toEqual([
        ['archive', 'other'],
        ['archive', 'other'],
        ['archive', 'other'],
        ['archive', 'historical_sales'],
        ['archive', 'fixed_assets'],
      ]);
      expect(seen.slice(0, 4).map((t) => t.move_to)).toEqual([[], [], [], []]);
      expect(JSON.stringify(w.db.rows('import_tables', { run_id: run.id }), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(before);
      for (const row of rows.slice(0, 4)) await expectHttp(move(w, run, row.id, 'products'), 422, 'IMPORT_ROW_INVALID');
      // Closed, it is only read.
      w.db.rows('import_runs', { id: run.id })[0].status = 'completed';
      expect((await shown(w, run, rows[4].id)).move_to).toEqual([]);
    });

    it('con «Compras» apagado, unas compras anteriores no ofrecen ningún módulo', async () => {
      const w = modules();
      const { run, rows } = await book(w, [{ ...KNOWN, unsupported_kind: 'purchases_history' }]);
      expect(await shown(w, run, rows[0].id)).toMatchObject({ destination: 'archive', move_to: [] });
      await expectHttp(move(w, run, rows[0].id, 'purchase_orders'), 422, 'IMPORT_ROW_INVALID');
    });

    describe('con todos los módulos encendidos', () => {
      useImportScope();

      it('lo que ofrece «Cambiar destino» es lo que el servidor acepta', async () => {
        const w = modules();
        const { run, rows } = await book(w, [
          { ...KNOWN, unsupported_kind: 'quotes' },
          { ...KNOWN, unsupported_kind: 'other', decided_by: { ...KNOWN.decided_by, stock_history: false } },
          { ...KNOWN, unsupported_kind: 'inventory_movements' },
          { ...KNOWN, unsupported_kind: 'payments_history', decided_by: { stock_history: false } },
          { ...KNOWN, unsupported_kind: 'purchases_history' },
          { ...KNOWN, unsupported_kind: 'hidden_sheet' },
        ]);
        const all = ['inventory_adjustments', 'products', 'purchase_orders'];
        const offers = await Promise.all(rows.map(async (r) => [...(await shown(w, run, r.id)).move_to].sort()));
        expect(offers).toEqual([all, all, [], [], ['purchase_orders'], []]);
        for (const [i, table] of rows.entries()) {
          for (const target of all.filter((key) => !offers[i].includes(key))) {
            await expectHttp(move(w, run, table.id, target), 422, 'IMPORT_ROW_INVALID');
          }
        }
        // A sheet nobody knew goes where the person says, and its file waits for «Analizar».
        await move(w, run, rows[1].id, 'products');
        expect(w.db.rows('import_tables', { id: rows[1].id })[0]).toMatchObject({ target_key: 'products', unsupported_kind: null, status: 'pending' });
        expect((await at(w, run)).can_confirm).toBe(false);
      });

      it('compras anteriores que la persona manda a «Compras» no siguen después a ajustes', async () => {
        const w = modules();
        const { run, rows } = await book(w, [{ ...KNOWN, unsupported_kind: 'purchases_history', locator: 'Compras' }]);
        await move(w, run, rows[0].id, 'purchase_orders');
        expect(w.db.rows('import_tables', { id: rows[0].id })[0]).toMatchObject({ target_key: 'purchase_orders', decided_by: { stock_history: true } });
        await expectHttp(move(w, run, rows[0].id, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
      });

      it.each([
        ['de otro sistema, que solo su perfil reconoce', 'siigo', []],
        // Weak evidence does not contradict what the person said.
        ['con columnas que lo dejan en duda', null, ['Fecha', 'Proveedor', 'Producto', 'Cantidad']],
      ])('compras %s: en «Compras» se aceptan y de ahí no salen', async (_what, source_system, headers) => {
        const w = modules();
        const column_map = headers.map((header, i) => ({ column_index: i, header, field: null, decided_by: 'rule' }));
        const { run, rows } = await book(w, [{ ...KNOWN, unsupported_kind: 'purchases_history', source_system, locator: 'Reporte', column_map }]);
        await move(w, run, rows[0].id, 'purchase_orders');
        const table = w.db.rows('import_tables', { id: rows[0].id })[0] as any;
        expect(await asUser(AUTHOR, () => w.view.historyMayGoTo(run, table, 'purchase_orders'))).toBe(true);
        expect(await asUser(AUTHOR, () => w.view.historyToLoad(run, [table]))).toBeNull();
        await expectHttp(move(w, run, rows[0].id, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
      });

      it('unas ventas que solo dicen sus encabezados, en «Cotizaciones» o «Vehículos», no ofrecen ni aceptan ningún módulo y el archivo se guarda', async () => {
        const w = modules();
        const { run, rows } = await book(
          w,
          ['Cotizaciones', 'Vehículos'].map((locator) => ({ ...KNOWN, unsupported_kind: 'historical_sales', locator, decided_by: { ...KNOWN.decided_by, stock_history: true } })),
        );
        for (const row of rows) {
          expect(await shown(w, run, row.id)).toMatchObject({ destination: 'archive', move_to: [] });
          for (const target of ['products', 'inventory_adjustments', 'purchase_orders']) {
            await expectHttp(move(w, run, row.id, target), 422, 'IMPORT_ROW_INVALID');
          }
        }
        expect(await at(w, run)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
      });

      it('una nómina ya pagada, marcada como historial, no ofrece ni acepta ningún módulo', async () => {
        const w = modules();
        const { run, rows } = await book(w, [{ ...KNOWN, unsupported_kind: 'payroll_history', decided_by: { ...KNOWN.decided_by, stock_history: true } }]);
        expect((await shown(w, run, rows[0].id)).move_to).toEqual([]);
        await expectHttp(move(w, run, rows[0].id, 'products'), 422, 'IMPORT_ROW_INVALID');
      });
    });
  });

  describe('un kardex no carga sus cantidades, por el camino que sea (§18.3)', () => {
    const stockProducts = fakeHandler({
      key: 'products',
      fields: [
        field('sku', 'SKU', true, ['sku', 'codigo']),
        field('name', 'Nombre', true, ['nombre', 'producto']),
        field('stock_quantity', 'Cantidad', false, ['cantidad']),
      ],
      matchKeys: [['sku']],
      movements: ['create'],
    });
    const adjustments = fakeHandler({
      key: 'inventory_adjustments',
      fields: [field('sku', 'SKU', true, ['sku', 'codigo']), field('quantity', 'Cantidad', true, ['cantidad'])],
      matchKeys: [['sku']],
      movements: ['initial_stock'],
    });
    const world = () => build({ handlers: [stockProducts, adjustments] });
    const map = (headers: string[], fields: (string | null)[] = []) =>
      headers.map((header, i) => ({ column_index: i, header, field: fields[i] ?? null, decided_by: 'rule' }));
    const KARDEX = ['Fecha', 'SKU', 'Producto', 'Tipo', 'Cantidad'];
    const KARDEX_ROWS = [['2025-11-01', 'A1', 'Café', 'Entrada', '10'], ['2025-11-02', 'B2', 'Té', 'Salida', '3']];
    const tableOf = (w: World, id: bigint) => w.db.rows('import_tables', { id })[0];
    const move = (w: World, run: any, id: bigint, target_key: string) =>
      asUser(AUTHOR, () => w.staging.moveTable(run.public_id, id, { revision: fresh(w, run).revision, target_key }));

    it('unas ventas ya hechas tampoco pasan a Ajustes a mano, con su tipo o sin él', async () => {
      const w = world();
      const headers = ['Fecha', 'SKU', 'Producto', 'Cliente', 'Cantidad vendida'];
      const rows = [['2025-11-01', 'A1', 'Café', 'Ana', '10'], ['2025-11-02', 'B2', 'Té', 'Luis', '3']];
      const { run, tableId } = await analyzed(w, AUTHOR, rows, { target_key: null, movement: null, column_map: map(headers) });
      await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
      Object.assign(tableOf(w, tableId), { status: 'unsupported', unsupported_kind: 'historical_sales' });
      await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
    });

    const messageOf = (error: any): string => error.getResponse().message;

    it('no pasa a ningún módulo a mano, y el mensaje dice qué columna lo hizo ver así', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, KARDEX_ROWS, { target_key: null, movement: null, column_map: map(KARDEX) });
      for (const marked of [false, true]) {
        if (marked) Object.assign(tableOf(w, tableId), { status: 'unsupported', unsupported_kind: 'inventory_movements' });
        for (const target of ['inventory_adjustments', 'products']) {
          const error = await expectHttp(move(w, run, tableId, target), 422, 'IMPORT_ROW_INVALID');
          expect(messageOf(error)).toContain('La columna «Tipo» muestra que esta tabla es un historial');
        }
      }
      expect(tableOf(w, tableId)).toMatchObject({ target_key: null });
    });

    it.each([
      ['Movimientos activos fijos', ['Fecha', 'Código', 'Nombre', 'Entradas', 'Salidas', 'Saldo'], 5],
      ['Vehículos', ['Fecha', 'SKU', 'Producto', 'Marca', 'Tipo', 'Cantidad'], 5],
      ['Ventas promociones', ['Fecha', 'Código', 'Producto', 'Cantidad', 'Descuento'], 3],
      ['Repuestos vehículos', ['Código', 'Producto', 'Marca', 'Entradas', 'Salidas', 'Saldo'], 5],
    ])('u6-03 · «%s» se parece a un tipo del archivo y sigue siendo historial: ni módulo, ni existencias, ni confirmar', async (locator, headers, stock) => {
      const w = world();
      const rows = [0, 1].map((i) => headers.map((h) => (h === 'Tipo' ? ['Entrada', 'Salida'][i] : h === 'Fecha' ? `2025-11-0${i + 1}` : /Entradas|Salidas|Saldo|Cantidad/.test(h) ? '3' : `${h} ${i}`)));
      const fields = headers.map((h) => (h === 'SKU' || h === 'Código' ? 'sku' : h === 'Nombre' || h === 'Producto' ? 'name' : null));
      const { run, tableId } = await analyzed(w, AUTHOR, rows, { ...CREATE, column_map: map(headers, fields) });
      tableOf(w, tableId).locator = locator;
      await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
      await expectHttp(
        asUser(AUTHOR, () => w.staging.setColumn(run.public_id, tableId, String(stock), { revision: fresh(w, run).revision, field: 'stock_quantity' })),
        422,
        'IMPORT_ROW_INVALID',
      );
      expect(reasonOf(await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('stock_history');
    });

    it('unas compras ya hechas tampoco (4b-M1)', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Café', '10'], ['B2', 'Té', '3']], {
        target_key: null,
        movement: null,
        column_map: map(['SKU', 'Producto', 'Cantidad comprada']),
      });
      const error = await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
      expect(messageOf(error)).toContain('«Cantidad comprada»');
    });

    it('un borrador que ya estaba en Productos no trae su Cantidad ni se confirma', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, KARDEX_ROWS, { ...CREATE, column_map: map(KARDEX, [null, 'sku', 'name']) });
      await expectHttp(
        asUser(AUTHOR, () =>
          w.staging.setColumn(run.public_id, tableId, '4', { revision: fresh(w, run).revision, field: 'stock_quantity' }),
        ),
        422,
        'IMPORT_ROW_INVALID',
      );
      const card = await asUser(AUTHOR, async () =>
        w.decisions.ensure(await w.access.reload(run), {
          kind: 'column_movement',
          table_id: tableId,
          impact: 'high',
          column: '4',
          options: [{ value: 'initial_stock', label: 'Stock inicial' }],
        }),
      );
      await expectHttp(
        asUser(AUTHOR, () => w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'initial_stock' })),
        422,
        'IMPORT_ROW_INVALID',
      );
      w.db.rows('import_decisions', { id: card.id })[0].status = 'obsolete';
      expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: false });
      const error = await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT');
      expect(reasonOf(error)).toBe('stock_history');
      expect(messageOf(error)).toContain('«Tipo»');
    });

    it('con evidencia débil manda la persona: elige Productos y carga su Cantidad', async () => {
      const w = world();
      const headers = ['Fecha', 'SKU', 'Producto', 'Cantidad'];
      const rows = [['2025-11-01', 'A1', 'Café', '10'], ['2025-11-02', 'B2', 'Té', '3']];
      const { run, tableId } = await analyzed(w, AUTHOR, rows, { target_key: null, movement: null, column_map: map(headers) });
      await move(w, run, tableId, 'products');
      expect(tableOf(w, tableId)).toMatchObject({ target_key: 'products', decided_by: { stock_history: false } });
      expect(tableOf(w, tableId).column_map.map((c: any) => c.field)).toEqual([null, 'sku', 'name', 'stock_quantity']);
      expect(await at(w, run)).toMatchObject({ confirm_mode: 'load' });
    });

    it('un encabezado puesto a mano se vuelve a mirar: si es un historial, sale sin Cantidad y no se confirma', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [['SKU', 'Nombre', 'Tipo', 'Cantidad'], ['A1', 'Café', 'Entrada', '10'], ['B2', 'Té', 'Salida', '3']], {
        ...CREATE,
        layout: 'raw',
        column_map: map(['a', 'b', 'c', 'd'], ['sku', 'name', null, 'stock_quantity']),
        decided_by: { stock_history: false },
      });
      await asUser(AUTHOR, () =>
        w.staging.setLayout(run.public_id, tableId, {
          revision: fresh(w, run).revision,
          ops: [{ op: 'header_row', row_ref: rowsOf(w, tableId)[0].row_ref }],
        }),
      );
      expect(tableOf(w, tableId).decided_by).toMatchObject({ stock_history: true });
      expect(tableOf(w, tableId).column_map.map((c: any) => c.field)).not.toContain('stock_quantity');
      expect((await at(w, run)).can_confirm).toBe(false);
    });

    it('la vista no vuelve a leer las filas de una tabla que el análisis ya miró (4b-m4)', async () => {
      const w = world();
      const headers = ['SKU', 'Producto', 'Cantidad'];
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Café', '10'], ['B2', 'Té', '3']], {
        ...CREATE,
        column_map: map(headers, ['sku', 'name', 'stock_quantity']),
      });
      const read = jest.spyOn(w.view, 'readsAsHistory');
      await at(w, run);
      expect(read).toHaveBeenCalled();
      read.mockClear();
      tableOf(w, tableId).decided_by = { stock_history: false };
      await at(w, run);
      expect(read).not.toHaveBeenCalled();
    });

    it('sin marca del análisis, lo dicen sus columnas y sus filas', async () => {
      const w = world();
      const headers = ['Fecha', 'SKU', 'Producto', 'Detalle', 'Cantidad'];
      const rows = [['2025-11-01', 'A1', 'Café', 'Compra', '10'], ['2025-11-02', 'A1', 'Café', 'Venta', '3']];
      const { run, tableId } = await analyzed(w, AUTHOR, rows, { ...CREATE, column_map: map(headers, [null, 'sku', 'name']) });
      await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
    });

    it.each([
      ['Tipo Mov', 'ENT', 'SAL'],
      ['Clase', 'Positivo', 'Negativo'],
      ['Signo', '+', '-'],
    ])('sin fecha, «%s» con %s y %s también lo dice', async (header, entry, exit) => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Café', entry, '10'], ['A1', 'Café', exit, '3']], {
        ...CREATE,
        column_map: map(['SKU', 'Producto', header, 'Cantidad'], ['sku', 'name']),
      });
      await expectHttp(move(w, run, tableId, 'inventory_adjustments'), 422, 'IMPORT_ROW_INVALID');
    });

    it('un borrador que ya estaba en Ajustes no se confirma', async () => {
      const w = world();
      const { run } = await analyzed(w, AUTHOR, KARDEX_ROWS, {
        target_key: 'inventory_adjustments',
        movement: 'initial_stock',
        column_map: map(KARDEX, [null, 'sku', null, null, 'quantity']),
      });
      // The button is off before trying, not only refused afterwards.
      expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: false });
      expect(reasonOf(await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('stock_history');
      expect(fresh(w, run).status).toBe('ready');
    });

    it('una lista de existencias sí pasa a Ajustes y se confirma', async () => {
      const w = world();
      const { run, tableId } = await analyzed(w, AUTHOR, [['A1', 'Café', '10'], ['B2', 'Té', '3']], {
        ...CREATE,
        column_map: map(['SKU', 'Producto', 'Cantidad'], ['sku', 'name']),
      });
      await move(w, run, tableId, 'inventory_adjustments');
      expect(tableOf(w, tableId)).toMatchObject({ target_key: 'inventory_adjustments', movement: 'initial_stock' });
      const card = (await asUser(AUTHOR, () => w.decisions.list(run.id))).find((d) => d.kind === 'movement' && d.status === 'open')!;
      await asUser(AUTHOR, () =>
        w.staging.decide(run.public_id, card.id, { revision: fresh(w, run).revision, value: 'initial_stock' }),
      );
      await confirm(w, run);
      expect(fresh(w, run).status).toBe('queued');
    });
  });

  it('un run que vuelve a Revisar no conserva el modo con el que se confirmó', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1, { name: ' ' })], CREATE);
    await confirm(w, run);
    expect(fresh(w, run)).toMatchObject({ status: 'queued', context: { confirm: { mode: 'save_only' } } });
    // The queue failed or another load kept the locks: back to review.
    fresh(w, run).status = 'ready';
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
    const [row] = rowsOf(w, tableId);
    await asUser(AUTHOR, () =>
      w.staging.editRow(run.public_id, tableId, row.row_ref, { revision: fresh(w, run).revision, cells: { '1': 'Café' } }),
    );
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: true });
    // The controls of a load are back: permissions, cards…
    const NO_LOAD = { ...AUTHOR, permissions: ['store:imports:use'] };
    expect(await at(w, run, NO_LOAD)).toMatchObject({ can_confirm: false, missing_permissions: [expect.anything()] });
    const open = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), { kind: 'column', table_id: tableId, column: '2', impact: 'low', options: [] }),
    );
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: false });
    w.db.rows('import_decisions', { id: open.id })[0].status = 'obsolete';
    // …and the other way round: confirmed to load, nothing left to load.
    await confirm(w, run);
    fresh(w, run).status = 'ready';
    await asUser(AUTHOR, () => w.staging.setRowExcluded(run.public_id, tableId, row.row_ref, fresh(w, run).revision, true));
    expect(await at(w, run)).toMatchObject({ confirm_mode: 'save_only', can_confirm: true });
  });

  describe('si la entrega solo crea', () => {
    useImportScope({ existing_choices: ['keep'] }, []);

    it('una tabla sin movimiento cuenta el que dicen sus filas: actualizar no pasa', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
      w.db.rows('import_tables', { id: tableId })[0].movement = null;
      rowsOf(w, tableId)[0].action = 'update';
      expect((await at(w, run)).can_confirm).toBe(false);
      expect(reasonOf(await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('movement_off');
    });

    it('quien no tiene permisos también ve primero que el archivo no se puede cargar', async () => {
      const w = build();
      const NO_LOAD = { ...AUTHOR, permissions: ['store:imports:use'] };
      const { run } = await analyzed(w, NO_LOAD, [productRow(1)], { movement: 'upsert' });
      expect(reasonOf(await expectHttp(confirm(w, run, NO_LOAD), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('movement_off');
    });

    it('movement y decisions: actualizar, contar o ajustar se rechazan; mover una tabla la deja en «crear»', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
      const revision = run.revision;
      for (const movement of ['update', 'upsert', 'price_update']) {
        const error = await expectHttp(
          asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision, movement })),
          422,
          'IMPORT_ROW_INVALID',
        );
        expect(reasonOf(error)).toBe('movement_off');
      }
      // Cards of a draft from before the scope: their old options no longer apply.
      const card = (kind: 'movement' | 'column_movement' | 'target', value: string, column?: string) =>
        asUser(AUTHOR, async () =>
          w.decisions.ensure(await w.access.reload(run), {
            kind,
            table_id: tableId,
            impact: 'low',
            options: [{ value, label: value }],
            ...(column ? { column } : {}),
          }),
        );
      for (const [c, value, reason] of [
        [await card('movement', 'upsert'), 'upsert', 'movement_off'],
        [await card('column_movement', 'stock_count', '4'), 'stock_count', 'movement_off'],
        [await card('target', 'chart_of_accounts'), 'chart_of_accounts', 'target_off'],
      ] as const) {
        const error = await expectHttp(asUser(AUTHOR, () => w.staging.decide(run.public_id, c.id, { revision, value })), 422);
        expect(reasonOf(error)).toBe(reason);
      }
      expect(fresh(w, run).revision).toBe(revision);
      await asUser(AUTHOR, () => w.staging.moveTable(run.public_id, tableId, { revision, target_key: 'suppliers' }));
      expect(w.db.rows('import_tables', { id: tableId })[0]).toMatchObject({ target_key: 'suppliers', movement: 'create' });
    });

    it('confirm, continue y retry-errors: una tabla con destino o movimiento apagado no entra a la carga', async () => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], { movement: 'upsert' });
      expect(await at(w, run)).toMatchObject({ confirm_mode: 'load', can_confirm: false });
      expect(reasonOf(await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('movement_off');

      Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'chart_of_accounts', movement: 'chart_upsert' });
      Object.assign(fresh(w, run), { status: 'partial', undo_until: new Date(Date.now() + 86_400_000) });
      const attempts: (() => Promise<unknown>)[] = [
        () => w.lifecycle.continuePartial(run.public_id),
        () => w.lifecycle.assertRetryInScope(run.public_id),
      ];
      for (const attempt of attempts) {
        expect(reasonOf(await expectHttp(asUser(AUTHOR, attempt), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('target_off');
      }
      expect(fresh(w, run).status).toBe('partial');

      Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'products', movement: 'create' });
      await asUser(AUTHOR, () => w.lifecycle.assertRetryInScope(run.public_id));
      await asUser(AUTHOR, () => w.lifecycle.continuePartial(run.public_id));
      expect(fresh(w, run).status).toBe('queued');
    });
  });

  it('O2 · actualizar y contar se aceptan; un módulo de O3 en adelante se rechaza al mover, al elegirlo en su tarjeta y al cargar', async () => {
    const w = build();
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    const table = () => w.db.rows('import_tables', { id: tableId })[0];
    await asUser(AUTHOR, () => w.staging.setMovement(run.public_id, tableId, { revision: fresh(w, run).revision, movement: 'upsert' }));
    expect(table().movement).toBe('upsert');
    expect(await at(w, run)).toMatchObject({ can_confirm: true });

    const card = await asUser(AUTHOR, async () =>
      w.decisions.ensure(await w.access.reload(run), {
        kind: 'target',
        table_id: tableId,
        impact: 'low',
        options: [{ value: 'chart_of_accounts', label: 'Plan de cuentas' }],
      }),
    );
    const { revision } = fresh(w, run);
    for (const attempt of [
      () => w.staging.decide(run.public_id, card.id, { revision, value: 'chart_of_accounts' }),
      () => w.staging.moveTable(run.public_id, tableId, { revision, target_key: 'chart_of_accounts' }),
    ]) {
      expect(reasonOf(await expectHttp(asUser(AUTHOR, attempt), 422))).toBe('target_off');
    }
    w.db.rows('import_decisions', { id: card.id })[0].status = 'obsolete';
    Object.assign(table(), { target_key: 'chart_of_accounts', movement: 'chart_upsert' });
    expect(reasonOf(await expectHttp(confirm(w, run), 409, 'IMPORT_RUN_STATE_CONFLICT'))).toBe('target_off');
    expect(fresh(w, run).status).toBe('ready');
  });

  it('analyze: solo con archivos apagados se rechaza; con uno encendido sigue', async () => {
    const w = build();
    const run = seedRun(w, AUTHOR, { status: 'uploaded' });
    seedSource(w, run, { file_name: 'compras.pdf', mime: 'application/pdf' });
    const error = await expectHttp(
      asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: 0 })),
      415,
      'DOCUMENT_TYPE_NOT_ALLOWED',
    );
    expect(reasonOf(error)).toBe('format_off');
    expect(fresh(w, run).status).toBe('uploaded');
    expect(w.queue.add).not.toHaveBeenCalled();
    seedSource(w, run);
    await asUser(AUTHOR, () => w.lifecycle.analyze(run.public_id, { revision: 0 }));
    expect(fresh(w, run).status).toBe('analyzing');
  });

  it('available_actions no ofrece deshacer: lo decide la pantalla con la entrega y los permisos', async () => {
    const w = build();
    const { run } = await analyzed(w, AUTHOR, [productRow(1)], CREATE);
    Object.assign(fresh(w, run), { status: 'completed', completed_at: new Date(), undo_until: new Date(Date.now() + 86_400_000) });
    expect((await at(w, run)).available_actions.filter((a) => /revert|undo/.test(a))).toEqual([]);
  });
});

/**
 * Como dueño de una tienda, al tocar «Continuar» en una factura de gastos a
 * medio cargar cuya fecha y total ya se borraron, quiero que me digan por qué
 * no se puede, para no terminar con gastos incompletos (u5-19, §4.4).
 */
describe('«Continuar» una factura sin su encabezado (u5-19)', () => {
  useImportScope();
  const HEADER = [
    { key: 'Establecimiento', value: 'Papelería El Cid' },
    { key: 'Fecha', value: '05/12/2026' },
    { key: 'Total', value: '$ 45.000' },
  ];
  const LINES = [
    { column_index: 0, header: 'Descripción', field: 'description', decided_by: 'rule' },
    { column_index: 1, header: 'Valor', field: 'amount', decided_by: 'rule' },
  ];
  /** Whoever continues may still load Gastos: here only the erased header is on trial. */
  const SPENDER = { ...AUTHOR, permissions: [...AUTHOR.permissions, ...IMPORT_TARGET_PERMISSIONS.expenses.load.create!] };
  /** The real adapter of Gastos: it is the one that says when a receipt lost its header. */
  const expenses = new ExpensesImportTarget({} as never, {} as never, {} as never, {} as never);
  /** No opening balances here: nothing to ask about them (u5-41). */
  expenses.openingCard = async () => null;

  async function partial(table: { document_header: unknown; column_map: unknown }, data: Record<string, unknown> = {}) {
    const w = build({ handlers: [products, expenses as any] });
    const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1), productRow(2)], { movement: 'create' });
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { target_key: 'expenses', movement: 'create', status: 'ready', ...table, ...data });
    Object.assign(fresh(w, run), {
      status: 'partial',
      created_at: new Date(Date.now() - 8 * 86_400_000),
      undo_until: new Date(Date.now() + 2 * 86_400_000),
    });
    return { w, run, go: () => asUser(SPENDER, () => w.lifecycle.continuePartial(run.public_id)) };
  }
  /** What retention leaves at `min(undo_until, created_at + 7 d)`. */
  const erased = { document_header: null, column_map: anonymousImportColumnMap(LINES, 'headers') };

  it('responde 409 con su texto, no manda nada a cargar y la importación sigue como estaba', async () => {
    const { w, run, go } = await partial(erased);
    const error = await expectHttp(go(), 409, 'IMPORT_RUN_STATE_CONFLICT');
    expect(JSON.stringify(error.getResponse())).toContain(EXPENSE_DOCUMENT_ERASED_MESSAGE);
    expect((error.getResponse() as any).details.reason).toBe('document_header_erased');
    expect(w.launcher.launch).not.toHaveBeenCalled();
    expect(fresh(w, run).status).toBe('partial');
  });

  it('con su encabezado todavía guardado, continúa', async () => {
    const { w, run, go } = await partial({ document_header: HEADER, column_map: LINES });
    await go();
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    expect(fresh(w, run).status).toBe('queued');
  });

  it('una lista de gastos con su columna de fecha continúa aunque se borren los encabezados', async () => {
    const { run, w, go } = await partial({
      document_header: null,
      column_map: anonymousImportColumnMap([...LINES, { column_index: 2, header: 'Fecha', field: 'expense_date' }], 'headers'),
    });
    await go();
    expect(fresh(w, run).status).toBe('queued');
  });

  it('una factura ya cargada, o que nadie va a cargar, no frena el resto', async () => {
    for (const status of ['applied', 'failed', 'skipped']) {
      const { run, w, go } = await partial(erased, { status });
      await go();
      expect([status, fresh(w, run).status]).toEqual([status, 'queued']);
    }
    const { run, w, go } = await partial(erased);
    w.db.rows('import_staging_rows', { run_id: run.id }).forEach((row) => (row.action = 'error'));
    await go();
    expect(fresh(w, run).status).toBe('queued');
  });

  it.each(['payroll_history', 'employee_advances'] as const)(
    'bloquea mover %s a otro módulo en Revisar (M1 seguridad)',
    async (kind) => {
      const w = build();
      const { run, tableId } = await analyzed(w, AUTHOR, [productRow(1)], {
        target_key: null,
        movement: null,
      });
      const t = w.db.rows('import_tables', { id: tableId })[0];
      t.status = 'unsupported';
      t.unsupported_kind = kind;
      await asUser(AUTHOR, async () => {
        await expectHttp(
          w.staging.moveTable(run.public_id, tableId, {
            revision: fresh(w, run).revision,
            target_key: 'customers',
          }),
          422,
        );
      });
    },
  );
});
