import { BadRequestException, ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type HarnessValue,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { GATE_RETRY_BY_REQUESTER } from '../../workflows/gates/approval-gate';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  importRevertSourceModule,
  importSourceModule,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type MovementKind,
} from '../contracts/imports-contract';
import {
  PosteriorActivityProbe,
  loadPosteriorProbeRun,
  propagateRevertBlocks,
} from '../revert/posterior-activity.probe';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { EntryFailuresController } from '../../accounting/auto-entries/entry-failures.controller';
import {
  INVENTORY_APPROVAL_DECISION,
  INVENTORY_REVERT_MESSAGE_KEYS,
  ImportApprovalRequiredError,
  InventoryAdjustmentsImportTarget,
  InventoryRevertRollbackError,
  STOCK_OF_EXISTING_MESSAGE,
  type InventoryApplyRowResult,
} from './inventory-adjustments.import-target';

/**
 * u3-05 · stock inicial, conteo y ajustes con reversión compensatoria
 * (odd/tasks/importador-universal.md §5.3.2, §9.2-§9.4; R8, D2, D7, D17).
 *
 * Como dueño de una tienda en Vendix, quiero cargar mi stock inicial, un
 * conteo o ajustes desde un archivo en el Importador para no digitarlos, y si
 * me equivoco, deshacer la carga con una «Reversión de importación #N» que deje
 * existencias, capas de costo, costo del producto, kardex y asiento como antes.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → subir el Excel de
 * stock → elegir «Stock inicial», «Conteo» o «Ajuste» → Cargar → Historial →
 * «Deshacer». Lo que se ve: la existencia vuelve a la de antes y en el kardex
 * aparece «Reversión de importación #N»; si hubo ventas después, ese producto
 * queda bloqueado con el motivo; si el asiento sigue en reintento, «El asiento
 * de este ajuste está pendiente en Contabilidad»; en una tienda que exige
 * aprobación de ajustes, la carga pide aprobación y el deshacer queda
 * «Requiere aprobación» con «Solicitar aprobación de la reversión».
 *
 * The Postgres block runs the REAL writer (`InventoryAdjustmentsService`,
 * `StockLevelManager`, `CostingService`) inside the two-store harness
 * transaction (always rolled back); it only stubs the costing-method resolver
 * (FIFO / CPP per test), the operating scope (no accounting entity needed),
 * and the accounting reversal of u3-02 (its own spec covers it). The
 * governed store uses a REAL published flow with `governs` (and `min_amount`
 * when the case needs it), the real `adjustmentGateInput` and the real
 * `requestAdjustmentApprovals` (nested `$transaction` runs inline in the
 * harness transaction).
 */

const HOUR = 3600 * 1000;

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('InventoryAdjustmentsImportTarget · contract', () => {
  const target = new InventoryAdjustmentsImportTarget(
    {} as never,
    {} as never,
    {} as never,
  );

  it('declares the §5.5 permissions and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toBe(
      IMPORT_TARGET_PERMISSIONS.inventory_adjustments.load,
    );
    expect(target.revertPermission).toEqual(
      IMPORT_TARGET_PERMISSIONS.inventory_adjustments.revert,
    );
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.get('inventory_adjustments')).toBe(target);
  });

  it('the «Motivo» column accepts the Spanish words, case- and accent-insensitive', () => {
    const parse = (value: string) =>
      (target as any).parse({ sku: 'A', quantity: -1, adjustment_type: value }, 'stock_adjustment');
    expect(parse('Daño').parsed?.adjustment_type).toBe('damage');
    expect(parse('dano').parsed?.adjustment_type).toBe('damage');
    expect(parse('Pérdida').parsed?.adjustment_type).toBe('loss');
    expect(parse('ROBO').parsed?.adjustment_type).toBe('theft');
    expect(parse('Vencimiento').parsed?.adjustment_type).toBe('expiration');
    expect(parse('Corrección manual').parsed?.adjustment_type).toBe('manual_correction');
    expect(parse('manual_correction').parsed?.adjustment_type).toBe('manual_correction');
    const bad = parse('Regalo');
    expect(bad.parsed).toBeUndefined();
    expect(bad.issues[0]).toEqual(expect.objectContaining({ field: 'adjustment_type', code: 'invalid' }));
    // A damage still only takes stock out.
    const positive = (target as any).parse({ sku: 'A', quantity: 2, adjustment_type: 'Daño' }, 'stock_adjustment');
    expect(positive.parsed).toBeUndefined();
  });

  it('QUI-1471 · sin bodega, el SKU solo es lo que se repite en un conteo; dos ajustes del mismo producto son dos', () => {
    const key = (data: Record<string, unknown>, movement: 'stock_count' | 'stock_adjustment' | null) => target.matchKeyOf(data, movement);
    expect(key({ sku: 'A1 ', quantity: '5' }, 'stock_count')).toBe(key({ sku: 'A1', quantity: '8', location: '' }, 'stock_count'));
    // A store may have both as two products.
    expect(key({ sku: 'A1' }, 'stock_count')).not.toBe(key({ sku: 'a1' }, 'stock_count'));
    expect(key({ sku: 'A1' }, 'stock_count')).not.toBeNull();
    // With its warehouse, the two of them: another warehouse is another count.
    expect(key({ sku: 'A1', location: 'Norte' }, 'stock_count')).toBe(key({ sku: 'A1', location: 'NORTE ' }, 'stock_count'));
    expect(key({ sku: 'A1', location: 'Norte' }, 'stock_count')).not.toBe(key({ sku: 'A1', location: 'Sur' }, 'stock_count'));
    // No key, and not the one of `matchKeys` either: the card said one row stayed and both loaded.
    expect(key({ sku: 'A1' }, 'stock_adjustment')).toBe('');
    expect(key({ sku: 'A1', location: 'Norte' }, 'stock_adjustment')).toBe('');
  });

  it('validateRows never guesses the movement: missing → waits for the card; foreign → error', async () => {
    const row = {
      id: 7, table_id: 't1', row_ref: '1:s1:2', row_number: 2,
      data: { sku: 'A', quantity: 5 }, action: 'create', status: 'valid', issues: [],
    } as unknown as ImportStagingRow;
    const missing = await target.validateRows([row], { table_id: 't1' });
    expect(missing).toEqual([
      expect.objectContaining({
        row_id: 7,
        status: 'warning',
        issues: [expect.objectContaining({ code: 'decision_required', severity: 'warning' })],
      }),
    ]);
    const foreign = await target.validateRows([row], { table_id: 't1', movement: 'opening_balance' as MovementKind });
    expect(foreign).toEqual([
      expect.objectContaining({
        row_id: 7,
        status: 'error',
        action: 'error',
        issues: [expect.objectContaining({ code: 'invalid_movement' })],
      }),
    ]);
  });

  it('stock is high impact (D13), exact undo, page atomicity, after products', () => {
    for (const movement of target.movements) {
      expect((target as { impact(m: string): string }).impact(movement)).toBe('high');
    }
    expect(target.movements).toEqual(['initial_stock', 'stock_count', 'stock_adjustment']);
    expect(target.undo).toBe('exact');
    expect(target.atomicity).toBe('page');
    expect(target.dependsOn).toEqual(['products']);
  });

  it('rebuilds the emit_pending event with the same cost, quantity, type and store as the load', () => {
    const event = target.rebuildAdjustedEvent({
      ref_id: 70,
      qty: '12',
      amount: '180',
      adjustment_type: 'initial_load',
      quantity_change: 12,
      location_store_id: 3,
    });
    expect(event).toEqual({
      adjustment: { id: 70, inventory_locations: { store_id: 3 } },
      adjustment_type: 'initial_load',
      quantity_change: 12,
      cost_amount: 180,
    });
  });
});

describe('InventoryAdjustmentsImportTarget · un producto que se lleva en gramos (u5-60)', () => {
  const target = new InventoryAdjustmentsImportTarget({} as never, {} as never, {} as never);
  const g = { code: 'g', dimension: 'mass', factor_to_base: 1 };
  const units = new Map([g, { code: 'kg', dimension: 'mass', factor_to_base: 1000 }].map((unit) => [unit.code, unit]));
  const read = (quantity: string, movement: MovementKind, data: Record<string, unknown> = {}) => {
    const row = { id: 1, data: { sku: 'QUESO', quantity, ...data } };
    const columns = new Map([[1, [{ field: 'stock_quantity', header: 'Cantidad', text: quantity }]]]);
    return (target as any).inStockUnit(row, movement, g, { columns, decimal: null, units });
  };

  it.each([
    ['stock_count', '10', 10, 'Este producto lleva su inventario en g: la cantidad se lee como 10 g.'],
    ['stock_count', '10 kg', 10_000, '10 kg entran como 10.000 g.'],
    ['stock_adjustment', '-7,5 kg', -7_500, '-7,5 kg entran como -7.500 g.'],
  ] as const)('%s con «%s» se lee como %s g y se dice', (movement, quantity, loaded, message) => {
    const { parsed, issues, data } = read(quantity, movement);
    expect(parsed.quantity).toBe(loaded);
    expect(issues).toEqual([expect.objectContaining({ field: 'quantity', severity: 'warning', message })]);
    // As the file says it too: what the report that compares with the previous system adds up (u6-13).
    const said = Number(quantity.replace(' kg', '').replace(',', '.'));
    expect(data.__stocked).toEqual({ unit: 'g', from: { quantity, unit_cost: undefined }, file: { quantity: said, value: null } });
  });

  it.each([['7,5', 'stock_unit_required'], ['10 caja', 'stock_unit_not_converted'], ['0,0005 kg', 'measure_not_exact']])('«%s» queda en error con su motivo', (quantity, code) => {
    const { parsed, issues, data } = read(quantity, 'stock_count');
    expect([parsed, data]).toEqual([undefined, undefined]);
    expect(issues).toEqual([expect.objectContaining({ field: 'quantity', code, severity: 'error' })]);
  });

  it('el costo de un inventario inicial en kilos entra por gramo', () => {
    const { parsed, data } = read('10 kg', 'initial_stock', { unit_cost: 21_000 });
    expect(parsed).toMatchObject({ quantity: 10_000, unit_cost: 21 });
    expect(data.__stocked.from).toEqual({ quantity: '10 kg', unit_cost: 21_000 });
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

type Method = 'weighted_average' | 'fifo';

interface World {
  h: TwoStoreHarness;
  store: HarnessStore;
  run: HarnessRun;
  target: InventoryAdjustmentsImportTarget;
  adjustments: InventoryAdjustmentsService;
  emitter: EventEmitter2;
  reversal: { check: jest.Mock; revert: jest.Mock };
  as<T>(fn: () => Promise<T>): Promise<T>;
  product(values?: Record<string, HarnessValue>): Promise<number>;
  stock(productId: number, qty: number, cost: number | null, locationId?: number): Promise<number>;
  layer(productId: number, qty: number, unitCost: number, ageHours?: number, locationId?: number): Promise<number>;
  load(
    movement: MovementKind,
    rows: Record<string, unknown>[],
    options?: {
      appliedAt?: Date;
      statuses?: ImportStagingRow['status'][];
      /** Action the preview left on the rows (default: `create`). */
      action?: ImportStagingRow['action'];
      /** Target of the table the rows come from (default: stock). */
      target?: string;
      /** `ctx.options.movement`, as the runner hands it over. */
      handed?: MovementKind | null;
      /** The products were in the store before the run (default: it created them). */
      existing?: boolean;
    },
  ): Promise<{ results: InventoryApplyRowResult[]; items: ImportRunItem[] }>;
  revert(items: ImportRunItem[], revertPublicId?: string): ReturnType<InventoryAdjustmentsImportTarget['revert']>;
  newRevert(): Promise<string>;
  one<T>(sql: Prisma.Sql): Promise<T>;
  all<T>(sql: Prisma.Sql): Promise<T[]>;
}

interface PlanNode {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: PlanNode[];
}

/** Rows every node of a measured plan went through. */
const rowsRead = (node: PlanNode): number =>
  (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * node['Actual Loops'] +
  (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);

let seq = 0;
const uid = () => `${process.pid}-${Date.now().toString(36)}-${++seq}`;

async function world(
  h: TwoStoreHarness,
  options: { method?: Method; store?: HarnessStore; opening?: () => { balanceNow: jest.Mock; loadedWithoutEntry?: jest.Mock; readsBooks?: jest.Mock } } = {},
): Promise<World> {
  const store = options.store ?? h.a;
  const tx = h.tx;
  // The services' own client: every read goes to the harness transaction,
  // the only connection that sees its rows.
  // The approval gate opens its request in a nested `$transaction`
  // (`approval-gate.ts`): here it runs inline in the harness transaction.
  const unscoped = new Proxy(tx as object, {
    get: (target, key) => {
      if (key === '$transaction') {
        return (arg: unknown) =>
          typeof arg === 'function' ? (arg as (t: unknown) => unknown)(tx) : Promise.all(arg as unknown[]);
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const prisma = new Proxy(tx as object, {
    get: (target, key) =>
      key === 'withoutScope' ? () => unscoped : Reflect.get(target, key),
  }) as never;
  const method = options.method ?? 'weighted_average';
  const resolver = { resolveCostingMethod: jest.fn(async () => method) };
  const operatingScope = {
    resolveAccountingEntity: jest.fn(async () => ({ id: null })),
    getOperatingScope: jest.fn(async () => 'STORE'),
  };
  const costing = new CostingService(prisma, prisma, operatingScope as never);
  const emitter = new EventEmitter2();
  jest.spyOn(emitter, 'emit');
  jest.spyOn(emitter, 'emitAsync');
  const stockLevels = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    emitter,
    operatingScope as never,
    costing,
    resolver as never,
  );
  const adjustments = new InventoryAdjustmentsService(
    prisma,
    stockLevels,
    emitter,
    {} as never,
    costing,
    resolver as never,
  );
  const reversal = {
    check: jest.fn(async () => ({ kind: 'revertible', placement: {} })),
    revert: jest.fn(async () => ({
      status: 'reverted',
      compensation: { ref_table: 'accounting_entries', ref_id: 999 },
    })),
  };
  const target = new InventoryAdjustmentsImportTarget(
    prisma,
    adjustments,
    reversal as never,
    undefined,
    options.opening as never,
  );
  const run = await h.createRun(store);
  const context = {
    organization_id: store.organization_id,
    store_id: store.store_id,
    user_id: store.user_id,
    is_super_admin: false,
    is_owner: true,
  };
  const as = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(context as never, fn);
  const all = <T>(sql: Prisma.Sql) => tx.$queryRaw<T[]>(sql);
  const one = async <T>(sql: Prisma.Sql) => (await all<T>(sql))[0];
  let revertPublicId: string | null = null;
  /** The Products table of the run created them: their items, as the runner leaves them. */
  const createdByRun = async (skus: string[]): Promise<void> => {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
      SELECT ${run.id}, ${store.store_id}, ${store.organization_id}, ${run.table_id}, 'products', p.id, 'created'
      FROM products p WHERE p.store_id = ${store.store_id} AND p.sku = ANY(${skus}::text[])
        AND NOT EXISTS (SELECT 1 FROM import_run_items i WHERE i.run_id = ${run.id} AND i.entity = 'products' AND i.entity_id = p.id)`);
  };

  const w: World = {
    h,
    store,
    run,
    target,
    adjustments,
    emitter,
    reversal,
    as,
    all,
    one,
    product: async (values = {}) =>
      (await h.insert('products', {
        store_id: store.store_id,
        name: `Café ${uid()}`,
        slug: `cafe-${uid()}`,
        sku: `CAFE-${uid()}`,
        base_price: 20,
        cost_price: 10,
        track_inventory: true,
        state: 'active',
        product_type: 'physical',
        ...values,
      })) as number,
    stock: async (productId, qty, cost, locationId = store.location_id) =>
      (await h.insert('stock_levels', {
        product_id: productId,
        location_id: locationId,
        quantity_on_hand: qty,
        quantity_reserved: 0,
        quantity_available: qty,
        cost_per_unit: cost,
      })) as number,
    layer: async (productId, qty, unitCost, ageHours = 48, locationId = store.location_id) =>
      (await h.insert('inventory_cost_layers', {
        organization_id: store.organization_id,
        product_id: productId,
        location_id: locationId,
        quantity_remaining: qty,
        unit_cost: unitCost,
        received_at: new Date(Date.now() - ageHours * HOUR),
      })) as number,
    load: async (movement, rows, opts = {}) => {
      await tx.$executeRaw(
        Prisma.sql`UPDATE import_tables SET movement = ${movement}, target_key = ${opts.target ?? 'inventory_adjustments'}
          WHERE id = ${run.table_id} AND store_id = ${store.store_id}`,
      );
      if (!opts.existing) await createdByRun(rows.map((data) => String(data.sku ?? '')));
      const staging: ImportStagingRow[] = rows.map((data, i) => ({
        id: 1000 + seq * 10 + i,
        table_id: String(run.table_id),
        row_ref: `1:s1:${i + 2}`,
        row_number: i + 2,
        data,
        action: opts.action ?? 'create',
        status: opts.statuses?.[i] ?? 'valid',
        issues:
          opts.statuses?.[i] === 'error'
            ? [{ code: 'duplicate', message: 'SKU repetido en el archivo', severity: 'error' as const }]
            : [],
      }));
      const results = await as(() =>
        target.applyPage(staging, {
          tx,
          run_public_id: run.public_id,
          snapshot: {
            run_id: run.id,
            public_id: run.public_id,
            store_id: store.store_id,
            organization_id: store.organization_id,
            user_id: store.user_id,
            roles: [],
            permissions: [],
            request_id: `import-${run.public_id}`,
          },
          ...('handed' in opts ? { options: { movement: opts.handed } } : {}),
        }),
      );
      // Persist items and effects as the runner (u2-05) does.
      const appliedAt = opts.appliedAt ?? new Date(Date.now() - HOUR);
      const items: ImportRunItem[] = [];
      for (const [i, result] of results.entries()) {
        if (result.status !== 'created') continue;
        const id = (await h.insert('import_run_items', {
          run_id: run.id,
          store_id: store.store_id,
          organization_id: store.organization_id,
          table_id: run.table_id,
          row_ref: staging[i].row_ref,
          entity: 'inventory_adjustments',
          entity_id: result.entity_id as number,
          action: 'stock_set',
          movement: result.movement as string,
          applied_at: appliedAt,
        })) as number;
        for (const e of result.effects ?? []) {
          await h.insert('import_run_effects', {
            run_id: run.id,
            store_id: store.store_id,
            organization_id: store.organization_id,
            item_id: id,
            kind: e.kind,
            ref_table: e.ref_table,
            ref_id: e.ref_id,
            product_id: e.product_id,
            variant_id: e.variant_id,
            location_id: e.location_id,
            qty: e.qty ?? null,
            amount: e.amount ?? null,
            value_before: e.value_before ?? null,
            value_after: e.value_after ?? null,
            ref_status: e.ref_status ?? null,
          });
        }
        items.push({
          id,
          run_id: run.id,
          store_id: store.store_id,
          table_id: String(run.table_id),
          row_ref: staging[i].row_ref,
          entity: 'inventory_adjustments',
          entity_id: result.entity_id as number,
          action: 'stock_set',
          movement: result.movement as MovementKind,
          group_key: null,
          undo_mode: 'exact',
          normalized_row: null,
          before: null,
          after: null,
          after_hash: null,
          receipt: null,
          applied_at: appliedAt.toISOString(),
          revert_status: 'pending',
          revert_reason: null,
          revert_message: null,
          revert_ref: null,
          revert_id: null,
          reverted_at: null,
        });
      }
      return { results, items };
    },
    newRevert: async () => (revertPublicId = await h.createRevert(run, { status: 'running' })),
    revert: async (items, publicId) => {
      const id = publicId ?? revertPublicId ?? (await w.newRevert());
      return as(() =>
        target.revert(items, [], { tx, revert_public_id: id, now: new Date() }),
      );
    },
  };
  return w;
}

const num = (v: unknown) => Number(v);

describeTwoStores('InventoryAdjustmentsImportTarget · Postgres (two stores)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  const stockOf = (w: World, productId: number, locationId = w.store.location_id) =>
    w.one<{ quantity_on_hand: number; cost_per_unit: string | null }>(
      Prisma.sql`SELECT quantity_on_hand, cost_per_unit::text AS cost_per_unit FROM stock_levels
        WHERE product_id = ${productId} AND location_id = ${locationId} AND product_variant_id IS NULL`,
    );
  const layersOf = (w: World, productId: number) =>
    w.all<{ id: number; quantity_remaining: number; unit_cost: string }>(
      Prisma.sql`SELECT id, quantity_remaining, unit_cost::text AS unit_cost FROM inventory_cost_layers
        WHERE product_id = ${productId} AND organization_id = ${w.store.organization_id} ORDER BY id`,
    );
  const productCost = async (w: World, productId: number) =>
    (await w.one<{ cost_price: string | null }>(
      Prisma.sql`SELECT cost_price::text AS cost_price FROM products WHERE id = ${productId}`,
    )).cost_price;
  const effectsOf = (w: World, itemId: number) =>
    w.all<ImportRunEffect & { qty: string; amount: string }>(
      Prisma.sql`SELECT id::int, kind, ref_table, ref_id, qty::text AS qty, amount::text AS amount,
          value_before::text AS value_before, value_after::text AS value_after, ref_status, compensated_by_ref_id
        FROM import_run_effects WHERE item_id = ${itemId} ORDER BY id`,
    );

  // ── Load ───────────────────────────────────────────────────────────────────

  it('un producto en gramos cuya fila no se leyó en gramos no se carga: su existencia queda igual (u5-60)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const [gram] = await w.all<{ id: number }>(Prisma.sql`SELECT id FROM units_of_measure WHERE code = 'g' LIMIT 1`);
      const uom = gram?.id ?? ((await h.insert('units_of_measure', { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: 1, is_base: true, updated_at: new Date() })) as number);
      const id = await w.product({ sku: 'QUESO-G', stock_uom_id: uom });
      await w.stock(id, 12_375, 21);
      const unread = await w.load('stock_count', [{ sku: 'QUESO-G', quantity: 10 }], { existing: true });
      expect(unread.results[0]).toMatchObject({ status: 'error' });
      expect((await stockOf(w, id)).quantity_on_hand).toBe(12_375);
      const read = await w.load('stock_count', [{ sku: 'QUESO-G', quantity: 10_000, __stocked: { unit: 'g', from: { quantity: '10 kg' } } }], { existing: true });
      expect(read.results[0]).toMatchObject({ status: 'created' });
      expect((await stockOf(w, id)).quantity_on_hand).toBe(10_000);
    });
  });

  it('initial_stock: writes with the run mark and records adjustment, movement, layer, cost and emit_pending effects', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      const { results, items } = await w.load('initial_stock', [
        { sku, quantity: 12, unit_cost: 15 },
      ]);
      expect(results).toEqual([
        expect.objectContaining({ status: 'created', movement: 'initial_stock', adjustment_type: 'initial_load' }),
      ]);
      const kinds = (results[0].effects ?? []).map((e) => e.kind).sort();
      expect(kinds).toEqual(
        ['accounting_entry', 'cost_layer', 'cost_price_change', 'cost_price_change', 'inventory_adjustment', 'inventory_movement'].sort(),
      );
      const movement = await w.one<{ source_module: string }>(
        Prisma.sql`SELECT source_module FROM inventory_movements WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(movement.source_module).toBe(importSourceModule(w.run.public_id));
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
      const entry = (results[0].effects ?? []).find((e) => e.kind === 'accounting_entry');
      expect(entry).toEqual(
        expect.objectContaining({ ref_status: 'emit_pending', qty: '12', amount: '180', ref_id: items[0].entity_id }),
      );
      const cost = (results[0].effects ?? []).filter((e) => e.kind === 'cost_price_change');
      expect(cost).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ref_table: 'products', ref_id: productId }),
          expect.objectContaining({ ref_table: 'stock_levels' }),
        ]),
      );
      // Nothing announced before the commit.
      expect(w.emitter.emitAsync).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
    });
  });

  it('QUI-1471 · un producto sin existencias no es un error: no carga nada y dice qué pasa con su costo', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      await w.product({ sku });
      const { results, items } = await w.load('initial_stock', [{ sku, quantity: 0, unit_cost: 900 }]);
      expect(results).toEqual([expect.objectContaining({ status: 'skipped' })]);
      expect(items).toEqual([]);
    });
  });

  it('initial_stock of a product that already existed, at zero or with stock: 0 adjustments, preview and load say stock_of_existing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const [zero, full, untracked] = [`Z-${uid()}`, `F-${uid()}`, `U-${uid()}`];
      const ids = [await w.product({ sku: zero }), await w.product({ sku: full }), await w.product({ sku: untracked, track_inventory: false })];
      await w.stock(ids[1], 7, 10);
      const data = [
        { sku: zero, quantity: 5, unit_cost: 9 },
        { sku: ` ${full.toLowerCase()} `, quantity: 7 },
        { sku: untracked, quantity: 'no es un número' },
      ];
      const staging = data.map((values, i) => ({
        id: i + 1, table_id: String(w.run.table_id), row_ref: `1:s1:${i + 2}`, row_number: i + 2,
        data: values, action: 'create', status: 'valid', issues: [],
      })) as unknown as ImportStagingRow[];
      const preview = await w.as(() =>
        w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'initial_stock' }),
      );
      expect(preview.map((v) => [v.action, v.status, v.existing_id, v.issues.map((x) => x.code)])).toEqual(
        ids.map((id) => ['skip', 'warning', id, ['stock_of_existing']]),
      );
      expect(preview[0].issues[0].message).toBe(STOCK_OF_EXISTING_MESSAGE);

      const { results } = await w.load('initial_stock', data, { existing: true });
      expect(results.map((r) => [r.status, r.existing?.existing_id])).toEqual(ids.map((id) => ['skipped', id]));
      const written = await w.one<{ n: number }>(
        Prisma.sql`SELECT count(*)::int AS n FROM inventory_adjustments WHERE product_id = ANY(${ids}::int[])`,
      );
      expect(written.n).toBe(0);
      expect(num((await stockOf(w, ids[1])).quantity_on_hand)).toBe(7);
    });
  });

  it('initial_stock of a product another run created is not of this one: nothing is written', async () => {
    await withTwoStores(async (h) => {
      const before = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await before.product({ sku });
      await before.load('initial_stock', [{ sku, quantity: 4 }]);
      const w = await world(h);
      const { results } = await w.load('initial_stock', [{ sku, quantity: 9 }], { existing: true });
      expect(results).toEqual([expect.objectContaining({ status: 'skipped', existing: expect.objectContaining({ existing_id: productId }) })]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);
    });
  });

  it('a row the preview left out: a count is compared again with the stock of now, an initial stock stays out', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const [counted, initial] = [`SKU-${uid()}`, `SKU-${uid()}`];
      const productId = await w.product({ sku: counted });
      const other = await w.product({ sku: initial });
      await w.stock(productId, 4, 10);
      // It was 6 in the preview, equal to the count, and two were sold since.
      expect((await w.load('stock_count', [{ sku: counted, quantity: 6 }], { action: 'skip' })).results).toEqual([
        expect.objectContaining({ status: 'created', movement: 'stock_count' }),
      ]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(6);
      expect((await w.load('initial_stock', [{ sku: initial, quantity: 6 }], { action: 'skip' })).results).toEqual([{ row_id: expect.anything(), status: 'skipped' }]);
      expect(num((await w.one<{ n: number }>(Prisma.sql`SELECT COUNT(*)::int AS n FROM inventory_adjustments WHERE product_id = ${other}`)).n)).toBe(0);
    });
  });

  it('stock the run already gave to its product: the same quantity adds nothing, another one is an error and never a count', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.load('initial_stock', [{ sku, quantity: 4 }]);
      expect((await w.load('initial_stock', [{ sku, quantity: 4 }])).results).toEqual([{ row_id: expect.anything(), status: 'skipped' }]);
      expect((await w.load('initial_stock', [{ sku, quantity: 9 }])).results).toEqual([
        expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'stock_already_loaded' }) }),
      ]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);
    });
  });

  it('a SKU of another store is not found and nothing is written (two stores)', async () => {
    await withTwoStores(async (h) => {
      const other = await world(h, { store: h.b });
      const sku = `SKU-${uid()}`;
      await other.product({ sku });
      const w = await world(h);
      const { results } = await w.load('stock_count', [{ sku, quantity: 5 }]);
      expect(results).toEqual([
        expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'not_found' }) }),
      ]);
    });
  });

  it('emit_pending is emitted once after the commit; a resumed run emits nothing twice (one entry)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      // Worker killed after the commit: nothing emitted yet. On resume:
      const snapshot = {
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        user_id: w.store.user_id,
      };
      await expect(w.as(() => w.target.afterCommit(w.run.public_id, snapshot))).resolves.toEqual({ emitted: 1 });
      await expect(w.as(() => w.target.afterCommit(w.run.public_id, snapshot))).resolves.toEqual({ emitted: 0 });
      const adjusted = (w.emitter.emitAsync as jest.Mock).mock.calls.filter((c) => c[0] === 'inventory.adjusted');
      expect(adjusted).toHaveLength(1);
      // Same cost_amount, quantity_change, type and store as the original emission.
      expect(adjusted[0][1]).toEqual({
        adjustment_id: items[0].entity_id,
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        adjustment_type: 'initial_load',
        quantity_change: 12,
        cost_amount: 180,
        user_id: w.store.user_id,
      });
      const entry = (await effectsOf(w, items[0].id)).find((e) => e.kind === 'accounting_entry');
      expect(entry?.ref_status).toBe('pending');
      expect(productId).toBeGreaterThan(0);
    });
  });

  it('en una tienda que las estadísticas no conocen, buscar los asientos por emitir no recorre todos los ajustes por cada uno', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      await w.product({ sku, cost_price: 10 });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      // Las estadísticas son de antes de la carga, que ya va por 2.000 ajustes emitidos.
      await h.tx.$executeRaw(Prisma.sql`ANALYZE import_run_effects, inventory_adjustments`);
      await h.tx.$executeRaw(Prisma.sql`
        WITH made AS (
          INSERT INTO inventory_adjustments (organization_id, product_id, location_id, adjustment_type, quantity_before, quantity_after, quantity_change)
          SELECT a.organization_id, a.product_id, a.location_id, a.adjustment_type, 0, 1, 1
          FROM inventory_adjustments a, generate_series(1, 2000) WHERE a.id = ${items[0].entity_id} RETURNING id)
        INSERT INTO import_run_effects (run_id, store_id, organization_id, item_id, kind, ref_table, ref_id, ref_status)
        SELECT ${w.run.id}, ${w.store.store_id}, ${w.store.organization_id}, ${items[0].id}, 'accounting_entry', 'inventory_adjustments', made.id, 'pending' FROM made`);
      const asked: Prisma.Sql[] = [];
      (w.target as unknown as { prisma: unknown }).prisma = {
        withoutScope: () => ({
          $queryRaw: (sql: Prisma.Sql) => (asked.push(sql), h.tx.$queryRaw(sql)),
          $executeRaw: (sql: Prisma.Sql) => h.tx.$executeRaw(sql),
        }),
      };
      const plan = async () => {
        const [row] = await w.all<Record<string, [{ Plan: PlanNode }]>>(
          Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${asked[0]}`,
        );
        return rowsRead(row['QUERY PLAN'][0].Plan);
      };
      const snapshot = { store_id: w.store.store_id, organization_id: w.store.organization_id, user_id: w.store.user_id };
      await expect(w.as(() => w.target.afterCommit(w.run.public_id, snapshot))).resolves.toEqual({ emitted: 1 });
      expect(await plan()).toBeLessThan(20_000);
    });
  });

  it('worker killed between emit and mark: the resumed run re-emits the IDENTICAL event (same source_type + source_id, one entry)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      await w.product({ sku, cost_price: 10 });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      const snapshot = {
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        user_id: w.store.user_id,
      };
      await w.as(() => w.target.afterCommit(w.run.public_id, snapshot));
      // The process died after `emit` and before the `pending` mark committed.
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_run_effects SET ref_status = 'emit_pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`,
      );
      await expect(w.as(() => w.target.afterCommit(w.run.public_id, snapshot))).resolves.toEqual({ emitted: 1 });
      const adjusted = (w.emitter.emitAsync as jest.Mock).mock.calls.filter((c) => c[0] === 'inventory.adjusted');
      expect(adjusted).toHaveLength(2);
      // Byte-identical payload: the listener books `source_type = inventory.adjusted`
      // with `source_id = adjustment_id`, and auto-entry dedups on that pair.
      expect(adjusted[1][1]).toEqual(adjusted[0][1]);
      expect(adjusted[1][1]).toEqual(expect.objectContaining({ adjustment_id: items[0].entity_id, cost_amount: 180 }));
      // A third resume emits nothing more.
      await expect(w.as(() => w.target.afterCommit(w.run.public_id, snapshot))).resolves.toEqual({ emitted: 0 });
    });
  });

  it('D17 «sin asiento»: the effect is skipped_by_decision and nothing is emitted', async () => {
    await withTwoStores(async (h) => {
      // The balance of this import, about to be loaded.
      const w = await world(h, { opening: () => ({ balanceNow: jest.fn(async () => ({ subject: 'run', left: null })) }) });
      await h.insert('import_decisions', {
        run_id: w.run.id,
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        kind: 'opening_includes_subledgers',
        impact: 'high',
        status: 'resolved',
        chosen: { value: 'yes:15.00:15.00' },
        suggested: { value: null, column: 'stock' },
      });
      const sku = `SKU-${uid()}`;
      await w.product({ sku });
      const { results } = await w.load('initial_stock', [{ sku, quantity: 3, unit_cost: 5 }]);
      const entry = (results[0].effects ?? []).find((e) => e.kind === 'accounting_entry');
      expect(entry?.ref_status).toBe('skipped_by_decision');
      await w.as(() =>
        w.target.afterCommit(w.run.public_id, {
          store_id: w.store.store_id,
          organization_id: w.store.organization_id,
          user_id: w.store.user_id,
        }),
      );
      expect(w.emitter.emitAsync).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
    });
  });

  it('un balance publicado después de revisar, sin respuesta de D17: la fila falla con la pregunta y no escribe; respondida, carga', async () => {
    await withTwoStores(async (h) => {
      const balanceNow = jest.fn(async () => ({ subject: 'live:1', left: new Prisma.Decimal(15) }));
      const w = await world(h, { opening: () => ({ balanceNow, readsBooks: jest.fn(async () => true) }) });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const other = `SKU-${uid()}`;
      await w.product({ sku: other });
      const rows = [{ sku, quantity: 3, unit_cost: 5 }, { sku: other, quantity: 1, unit_cost: 5 }];
      const { results } = await w.load('initial_stock', rows);
      expect(results.map((r) => r.status)).toEqual(['error', 'error']);
      expect(JSON.stringify(results, (_key, value) => (typeof value === 'bigint' ? String(value) : value))).toContain('opening_unanswered');
      expect(balanceNow).toHaveBeenCalledTimes(1);
      expect(await w.all(Prisma.sql`SELECT id FROM inventory_adjustments WHERE product_id = ${productId}`)).toEqual([]);

      await h.insert('import_decisions', {
        run_id: w.run.id, store_id: w.store.store_id, organization_id: w.store.organization_id,
        kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', chosen: { value: 'no' }, suggested: { value: null, column: 'stock' },
      });
      const answered = await w.load('initial_stock', rows);
      expect(answered.results.map((r) => r.status)).toEqual(['created', 'created']);
      expect(balanceNow).toHaveBeenCalledTimes(1);
    });
  });

  /** What the card had in sight, the answer, the balance at the load, and why the row does not load. */
  it.each<[string, { subject: string; left: number }, 'yes' | 'no', { subject: string; left: number | null } | null, string | null, boolean?]>([
    ['«Sí» y el balance es otro', { subject: 'live:1', left: 15 }, 'yes', { subject: 'live:2', left: 15 }, 'ya no son los que revisaste'],
    ['«Sí» y el balance ya no está', { subject: 'live:1', left: 15 }, 'yes', null, 'ya no están en tu contabilidad'],
    ['«Sí» y otra importación usó una parte', { subject: 'live:1', left: 15 }, 'yes', { subject: 'live:1', left: 5 }, 'ahora traen $5 para él y no los $15'],
    ['«Sí» y otra importación lo usó todo', { subject: 'live:1', left: 15 }, 'yes', { subject: 'live:1', left: 0 }, 'ya no les queda saldo de inventario'],
    ['«Sí» y todo sigue igual', { subject: 'live:1', left: 15 }, 'yes', { subject: 'live:1', left: 15 }, null],
    ['«Sí» al balance de esta importación, que todavía no carga', { subject: 'run', left: 15 }, 'yes', { subject: 'run', left: null }, null],
    ['«Sí» al balance de esta importación, que falló', { subject: 'run', left: 15 }, 'yes', null, 'no hay ningún balance publicado'],
    ['«Sí» al balance de esta importación, que cargó sin asiento', { subject: 'run', left: 15 }, 'yes', null, 'no publicó ningún asiento: lo que traía ya estaba registrado o quedó por fuera de la carga', true],
    ['«No» porque no traía inventario, y ahora sí', { subject: 'live:1', left: 0 }, 'no', { subject: 'live:2', left: 15 }, 'ahora sí lo traen'],
    ['«No» porque no traía inventario, y sigue sin traerlo', { subject: 'live:1', left: 0 }, 'no', { subject: 'live:1', left: 0 }, null],
    ['«No» viendo que lo traía', { subject: 'live:1', left: 15 }, 'no', { subject: 'live:1', left: 15 }, null],
  ])('D17 al cargar: %s (u5-39)', async (_name, seen, said, now, why, recorded = false) => {
    await withTwoStores(async (h) => {
      const w = await world(h, { opening: () => ({ balanceNow: jest.fn(async () => now && { ...now, left: now.left === null ? null : new Prisma.Decimal(now.left) }), loadedWithoutEntry: jest.fn(async () => recorded), readsBooks: jest.fn(async () => true) }) });
      await h.insert('import_decisions', {
        run_id: w.run.id, store_id: w.store.store_id, organization_id: w.store.organization_id,
        kind: 'opening_includes_subledgers', impact: 'high', status: 'resolved', chosen: { value: said === 'yes' ? 'yes:15.00:15.00' : 'no' },
        suggested: { value: null, column: 'stock', details: { books: [{ stores: [w.store.store_id], subject: seen.subject, balance: `${seen.left}.00`, used: '0.00' }] } },
      });
      const sku = `SKU-${uid()}`;
      await w.product({ sku });
      const { results } = await w.load('initial_stock', [{ sku, quantity: 3, unit_cost: 5 }]);
      expect(results[0]).toMatchObject(why === null ? { status: 'created' } : { status: 'error', error: { code: seen.subject === 'run' && !recorded ? 'IMPORT_ROW_INVALID' : 'opening_unanswered', message: expect.stringContaining(why) } });
      // A row without a value changes no books: it loads whatever the balance is (u5-61).
      const free = `SKU-${uid()}`;
      await w.product({ sku: free, cost_price: 0 });
      expect((await w.load('initial_stock', [{ sku: free, quantity: 3 }])).results[0]).toMatchObject({ status: 'created' });
      // Trying the balance again would bring nothing else.
      if (recorded) return expect(results[0].error?.message).toContain('Si es inventario nuevo, usa «Corregir ahora» y responde «No»');
      // Like the portfolio: it is loaded again with its balance, not by hand (u5-61).
      if (seen.subject === 'run' && why !== null) return expect(results[0].error?.message).toContain('Corrige el balance y usa «Corregir ahora» para cargar las dos hojas, o responde «No» para cargarlo con su asiento');
      if (why === null) return;
      // Without a balance there is nothing to answer again: the next try loads it with its entry (u5-61).
      expect(results[0].error?.message).toMatch(now === null ? /\. Vuelve a cargar tu balance y usa «Corregir ahora» para responder otra vez; sin balance, «Corregir ahora» lo carga con su asiento$/ : /\. Usa «Corregir ahora» y responde otra vez$/);
      expect(results[0].error?.message).not.toContain('Carga con plantilla');
    });
  });

  it('D17 only silences the initial stock: a count of the same run keeps its entry (emit_pending)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await h.insert('import_decisions', {
        run_id: w.run.id,
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        kind: 'opening_includes_subledgers',
        impact: 'high',
        status: 'resolved',
        chosen: { value: 'yes:15.00:15.00' },
        suggested: { value: null, column: 'stock' },
      });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.stock(productId, 10, 5);
      const { results } = await w.load('stock_count', [{ sku, quantity: 4 }]);
      const entry = (results[0].effects ?? []).find((e) => e.kind === 'accounting_entry');
      expect(entry?.ref_status).toBe('emit_pending');
    });
  });

  it('preview of two adjustments of the same SKU: the second sees the stock the first leaves (5, -3, -3 → the second is rejected)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.stock(productId, 5, 10);
      const staging = [2, 3].map((n): ImportStagingRow => ({
        id: n, table_id: String(w.run.table_id), row_ref: `1:s1:${n}`, row_number: n,
        data: { sku, quantity: -3 }, action: 'create', status: 'valid', issues: [],
      }));
      const validation = await w.as(() => w.target.validateRows(staging, { movement: 'stock_adjustment' } as never));
      expect(validation.map((v) => v.status)).toEqual(['valid', 'error']);
      expect(validation[1].issues).toEqual([expect.objectContaining({ code: 'negative_stock' })]);
      // The load agrees with the preview.
      const { results } = await w.load('stock_adjustment', [{ sku, quantity: -3 }, { sku, quantity: -3 }]);
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([
        ['created', undefined],
        ['error', 'negative_stock'],
      ]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(2);
    });
  });

  it('stock_count of a product that never had stock at the warehouse goes in from 0', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { results } = await w.load('stock_count', [{ sku, quantity: 6 }]);
      expect(results).toEqual([expect.objectContaining({ status: 'created', movement: 'stock_count' })]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(6);
    });
  });

  it('rows a Products table derives use the movement the runner hands over, never the one of that table', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const [derivedSku, ownSku] = [`SKU-${uid()}`, `SKU-${uid()}`];
      const derivedId = await w.product({ sku: derivedSku });
      const ownId = await w.product({ sku: ownSku });
      await w.stock(ownId, 5, 10);
      const initial = await w.load('create' as MovementKind, [{ sku: derivedSku, quantity: 7 }], {
        target: 'products',
        handed: 'initial_stock',
      });
      expect(initial.results).toEqual([expect.objectContaining({ status: 'created', movement: 'initial_stock' })]);
      expect(num((await stockOf(w, derivedId)).quantity_on_hand)).toBe(7);

      // Fail closed without it, even when the products table carries one of stock.
      for (const handed of [undefined, null, 'create' as MovementKind]) {
        const closed = await w.load('stock_count', [{ sku: ownSku, quantity: 9 }], { target: 'products', handed });
        expect(closed.results[0].error?.code).toBe('invalid_movement');
      }
      expect(num((await stockOf(w, ownId)).quantity_on_hand)).toBe(5);

      // A stock table keeps reading its own, whatever the context says.
      const own = await w.load('stock_count', [{ sku: ownSku, quantity: 3 }], { handed: 'stock_adjustment' });
      expect(own.results).toEqual([expect.objectContaining({ status: 'created', movement: 'stock_count' })]);
      expect(num((await stockOf(w, ownId)).quantity_on_hand)).toBe(3);
    });
  });

  it('fails closed on the movement: a table without a stock movement writes nothing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.stock(productId, 5, 10);
      const { results } = await w.load(null as unknown as MovementKind, [{ sku, quantity: 10 }]);
      expect(results).toEqual([
        expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'invalid_movement' }) }),
      ]);
      const foreign = await w.load('create' as MovementKind, [{ sku, quantity: 10 }]);
      expect(foreign.results[0].error?.code).toBe('invalid_movement');
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(5);
    });
  });

  it('a refusal of the writer is write_failed with a text for the person, never the internal one (u5-56)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REF-${uid()}`;
      await w.product({ sku });
      const initial = 'Carga inicial solo permitida con cantidad actual 0 y una entrada positiva; usa diferencia de conteo para modificar existencias.';
      const needsApproval = 'El stock cambió mientras se aplicaba la carga inicial: necesita aprobación.';
      const internal = 'No se pudo registrar la existencia';
      const cases: [Error, string][] = [
        [new BadRequestException('Failed to create inventory transaction: Unique constraint failed'), internal],
        [new ConflictException('Insufficient stock available'), internal],
        [new VendixHttpException(ErrorCodes.INV_FIND_001), internal],
        [new BadRequestException(initial), initial],
        [new VendixHttpException(ErrorCodes.WORKFLOW_APPROVAL_REQUIRED, needsApproval), needsApproval],
      ];
      for (const [refusal, message] of cases) {
        const writer = jest.spyOn(w.adjustments, 'createAdjustmentInTransaction').mockRejectedValue(refusal);
        const { results } = await w.load('initial_stock', [{ sku, quantity: 5 }]);
        expect(results.map((r) => [r.status, r.error])).toEqual([['error', { code: 'write_failed', message }]]);
        writer.mockRestore();
      }
    });
  });

  it('stock the product got after the row was compared: the row shows the reason of the real service, in Spanish (u5-51)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REAL-${uid()}`;
      const productId = await w.product({ sku });
      // Somebody receives goods between the plan of the row and its write; the service answers by itself.
      const real = w.adjustments.createAdjustmentInTransaction.bind(w.adjustments);
      jest.spyOn(w.adjustments, 'createAdjustmentInTransaction').mockImplementationOnce(async (...args) => {
        await w.stock(productId, 4, 10);
        return real(...args);
      });
      const { results } = await w.load('initial_stock', [{ sku, quantity: 5 }]);
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([['error', 'write_failed']]);
      expect(results[0].error?.message).toMatch(/^Carga inicial solo permitida .*diferencia de conteo/);
      expect(await w.one<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM inventory_adjustments WHERE product_id = ${productId}`)).toEqual({ n: 0 });
    });
  });

  it('a write that came back without its row (SYS_BUSY_001) is of the moment: the page gets it, never write_failed (u5-51)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `BUSY-${uid()}`;
      const productId = await w.product({ sku });
      const survived = jest.spyOn(StockLevelManager.prototype as any, 'assertWriteSurvived').mockImplementationOnce(() => {
        throw new VendixHttpException(ErrorCodes.SYS_BUSY_001);
      });
      await expect(w.load('initial_stock', [{ sku, quantity: 5 }])).rejects.toMatchObject({ code: 'P2028' });
      survived.mockRestore();
      // Nothing of it stayed, and tried again it goes in once.
      const { results } = await w.load('initial_stock', [{ sku, quantity: 5 }]);
      expect(results.map((r) => r.status)).toEqual(['created']);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(5);
    });
  });

  it('a deadlock the writer wraps in a 400 is not a refusal of the row: the page gets it as it was (u5-56)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `DL-${uid()}`;
      await w.product({ sku });
      jest.spyOn(w.adjustments, 'createAdjustmentInTransaction').mockImplementation(async (tx) => {
        await tx.$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`).catch((error: Error) => {
          throw new BadRequestException(`Failed to create inventory transaction: ${error.message}`);
        });
        throw new Error('unreachable');
      });
      await expect(w.load('initial_stock', [{ sku, quantity: 5 }])).rejects.toMatchObject({ code: 'P2010' });
    });
  });

  it('never writes a row the preview rejected nor a repeated SKU of a count in the same page', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.stock(productId, 5, 10);
      const { results } = await w.load(
        'stock_count',
        [{ sku, quantity: 8 }, { sku, quantity: 3 }, { sku, quantity: 1 }],
        { statuses: ['valid', 'valid', 'error'] },
      );
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([
        ['created', undefined],
        ['error', 'duplicate'],
        ['error', 'duplicate'],
      ]);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(8);
    });
  });

  // ── Undo: stock, kardex, cost ──────────────────────────────────────────────

  it('undoing an initial stock returns the stock, restores cost 10 and writes «Reversión de importación #N» with the load cost in kardex and valuation', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      expect(await productCost(w, productId)).toBe('15.00');
      await w.as(() =>
        w.target.afterCommit(w.run.public_id, {
          store_id: w.store.store_id,
          organization_id: w.store.organization_id,
          user_id: w.store.user_id,
        }),
      );
      (w.emitter.emitAsync as jest.Mock).mockClear();
      const revertId = await w.newRevert();
      const [outcome] = await w.revert(items, revertId);

      expect(outcome).toEqual(
        expect.objectContaining({ status: 'reverted', message_key: INVENTORY_REVERT_MESSAGE_KEYS.no_entry }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(0);
      expect((await stockOf(w, productId)).cost_per_unit).toBeNull();
      expect(await productCost(w, productId)).toBe('10.00');
      const comp = await w.one<{ id: number; adjustment_type: string; reason_code: string; description: string; quantity_change: number }>(
        Prisma.sql`SELECT id, adjustment_type::text, reason_code, description, quantity_change FROM inventory_adjustments
          WHERE id = ${outcome.compensation?.ref_id}`,
      );
      expect(comp).toEqual(
        expect.objectContaining({
          adjustment_type: 'manual_correction',
          reason_code: 'import_revert',
          description: `Reversión de importación #1`,
          quantity_change: -12,
        }),
      );
      const movement = await w.one<{ source_module: string }>(
        Prisma.sql`SELECT source_module FROM inventory_movements WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(movement.source_module).toBe(importRevertSourceModule(revertId));
      const kardex = await w.one<{ unit_cost: string; total_cost: string; notes: string | null }>(
        Prisma.sql`SELECT unit_cost::text, total_cost::text, notes FROM inventory_transactions
          WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      // What the person sees in the kardex row of the compensation.
      expect(kardex.notes).toContain('Reversión de importación #1');
      expect(num(kardex.unit_cost)).toBe(15);
      expect(num(kardex.total_cost)).toBe(180);
      const valuation = await w.one<{ unit_cost: string; total_value: string; quantity_on_hand: string }>(
        Prisma.sql`SELECT unit_cost::text, total_value::text, quantity_on_hand::text FROM inventory_valuation_snapshots WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(valuation.unit_cost)).toBe(15);
      // Stock 0 after the undo: the snapshot is worth 0 (rewritten in the same tx).
      expect(num(valuation.quantity_on_hand)).toBe(0);
      expect(num(valuation.total_value)).toBe(0);
      // The run's layer went down by the loaded quantity.
      expect((await layersOf(w, productId)).map((l) => num(l.quantity_remaining))).toEqual([0]);
      // No accounting event for the compensation (no 5295 line).
      expect(w.emitter.emitAsync).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
      // Effects compensated; a second undo is already_reverted.
      const effects = await effectsOf(w, items[0].id);
      expect(effects.filter((e) => e.kind !== 'accounting_entry').every((e) => e.compensated_by_ref_id === outcome.compensation?.ref_id)).toBe(true);
      const [again] = await w.revert(items, revertId);
      expect(again).toEqual(expect.objectContaining({ status: 'reverted', reason: 'already_reverted' }));
    });
  });

  it('a sale after the load blocks the product (stock_moved_after) and writes nothing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }], {
        appliedAt: new Date(Date.now() - 2 * HOUR),
      });
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const sale = await h.insert('inventory_movements', {
        organization_id: w.store.organization_id,
        product_id: productId,
        from_location_id: w.store.location_id,
        quantity: 2,
        movement_type: 'sale',
      });
      const [outcome] = await w.revert(items);
      expect(outcome).toEqual(
        expect.objectContaining({
          status: 'blocked',
          reason: 'stock_moved_after',
          ref: { ref_table: 'inventory_movements', ref_id: sale },
        }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
    });
  });

  it('a later cost change (purchase in another location) blocks with changed_after_import «El costo cambió después de la carga»', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      await h.tx.$executeRaw(Prisma.sql`UPDATE products SET cost_price = 18 WHERE id = ${productId}`);
      const [outcome] = await w.revert(items);
      expect(outcome).toEqual(
        expect.objectContaining({
          status: 'blocked',
          reason: 'changed_after_import',
          message_key: INVENTORY_REVERT_MESSAGE_KEYS.cost_changed,
        }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
      expect(await productCost(w, productId)).toBe('18.00');
    });
  });

  it('CPP with stock in another location: the product average goes back to the exact one before', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      const otherLocation = (await h.insert('inventory_locations', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        name: `Bodega 2 ${uid()}`,
        code: `B2-${uid()}`.slice(0, 40),
      })) as number;
      await w.stock(productId, 10, 10, otherLocation);
      const { items } = await w.load('initial_stock', [
        { sku, quantity: 10, unit_cost: 20, location: (await w.one<{ code: string }>(Prisma.sql`SELECT code FROM inventory_locations WHERE id = ${w.store.location_id}`)).code },
      ]);
      expect(num(await productCost(w, productId))).toBe(15);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      expect(await productCost(w, productId)).toBe('10.00');
      expect(num((await stockOf(w, productId, otherLocation)).quantity_on_hand)).toBe(10);
    });
  });

  // ── Undo: cost layers (FIFO) ───────────────────────────────────────────────

  it('FIFO: a previous layer + an imported positive count + undo leaves the layers identical', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { method: 'fifo' });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 8 });
      await w.stock(productId, 5, 8);
      await w.layer(productId, 5, 8);
      const before = await layersOf(w, productId);
      const { items } = await w.load('stock_count', [{ sku, quantity: 8 }]);
      expect((await effectsOf(w, items[0].id)).some((e) => e.kind === 'cost_layer')).toBe(false);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      expect(await layersOf(w, productId)).toEqual(before);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(5);
    });
  });

  it('FIFO: initial load with an old residual layer → undo lowers only the run layer, kardex at the load cost', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { method: 'fifo' });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 8 });
      const old = await w.layer(productId, 4, 8);
      const { items } = await w.load('initial_stock', [{ sku, quantity: 10, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      const layers = await layersOf(w, productId);
      expect(layers.find((l) => l.id === old)?.quantity_remaining).toBe(4);
      expect(layers.filter((l) => l.id !== old).map((l) => num(l.quantity_remaining))).toEqual([0]);
      const kardex = await w.one<{ unit_cost: string; total_cost: string }>(
        Prisma.sql`SELECT unit_cost::text, total_cost::text FROM inventory_transactions
          WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(kardex.unit_cost)).toBe(15);
      expect(num(kardex.total_cost)).toBe(150);
      // FIFO would value the compensation with the old layer first (4×8 + 6×15
      // = 12.2): the snapshot carries the cost of the load instead.
      const valuation = await w.one<{ unit_cost: string; total_value: string; quantity_on_hand: string }>(
        Prisma.sql`SELECT unit_cost::text, total_value::text, quantity_on_hand::text FROM inventory_valuation_snapshots
          WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(valuation.unit_cost)).toBe(15);
      expect(num(valuation.quantity_on_hand)).toBe(0);
      expect(num(valuation.total_value)).toBe(0);
    });
  });

  it('FIFO with stock left after the undo: the compensation snapshot = load unit cost and total_value = on hand × restored cost_per_unit', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { method: 'fifo' });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 10 });
      await w.stock(productId, 10, 10);
      const cheap = await w.layer(productId, 5, 8, 72);
      const dear = await w.layer(productId, 5, 12, 24);
      const { items } = await w.load('stock_adjustment', [{ sku, quantity: -4, adjustment_type: 'damage' }]);
      const entry = (await effectsOf(w, items[0].id)).find((e) => e.kind === 'accounting_entry');
      // FIFO consumed 4 of the cheap layer: the load cost is 4×8 = 32.
      expect(Math.abs(num(entry?.amount))).toBe(32);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      const layers = await layersOf(w, productId);
      expect(layers.find((l) => l.id === cheap)?.quantity_remaining).toBe(5);
      expect(layers.find((l) => l.id === dear)?.quantity_remaining).toBe(5);
      const level = await stockOf(w, productId);
      expect(num(level.quantity_on_hand)).toBe(10);
      const valuation = await w.one<{ unit_cost: string; total_value: string; quantity_on_hand: string }>(
        Prisma.sql`SELECT unit_cost::text, total_value::text, quantity_on_hand::text FROM inventory_valuation_snapshots
          WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(valuation.quantity_on_hand)).toBe(10);
      expect(num(valuation.unit_cost)).toBe(8);
      expect(num(valuation.total_value)).toBe(10 * num(level.cost_per_unit));
      expect(num(valuation.total_value)).toBeGreaterThan(0);
    });
  });

  it('FIFO: undoing a negative adjustment gives the consumed layer back', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { method: 'fifo' });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 8 });
      await w.stock(productId, 10, 8);
      const layer = await w.layer(productId, 10, 8);
      const { items } = await w.load('stock_adjustment', [{ sku, quantity: -4, adjustment_type: 'damage' }]);
      const consumed = (await effectsOf(w, items[0].id)).find((e) => e.kind === 'cost_layer_consumed');
      expect(consumed).toEqual(expect.objectContaining({ ref_id: layer, qty: '4' }));
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      expect((await layersOf(w, productId)).find((l) => l.id === layer)?.quantity_remaining).toBe(10);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(10);
    });
  });

  it('a consumed layer that no longer exists blocks with cost_layer_consumed', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h, { method: 'fifo' });
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      await w.stock(productId, 10, 8);
      const layer = await w.layer(productId, 10, 8);
      const { items } = await w.load('stock_adjustment', [{ sku, quantity: -4, adjustment_type: 'loss' }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      await h.tx.$executeRaw(Prisma.sql`DELETE FROM inventory_cost_layers WHERE id = ${layer} AND organization_id = ${w.store.organization_id}`);
      const [outcome] = await w.revert(items);
      expect(outcome).toEqual(expect.objectContaining({ status: 'blocked', reason: 'cost_layer_consumed' }));
    });
  });

  // ── Undo: the entry of the adjustment (§9.4 step 2) ────────────────────────

  it('entry still in retry (real failure) → entry_pending, nothing compensated', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const failure = await h.insert('accounting_entry_failures', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        handler_key: 'inventory.adjusted',
        source_type: 'inventory.adjusted',
        source_id: items[0].entity_id as number,
        event_payload: {},
        error_message: 'connection reset',
      });
      const [outcome] = await w.revert(items);
      expect(outcome).toEqual(
        expect.objectContaining({
          status: 'blocked',
          reason: 'entry_pending',
          message_key: INVENTORY_REVERT_MESSAGE_KEYS.entry_pending,
          ref: { ref_table: 'accounting_entry_failures', ref_id: failure },
        }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
    });
  });

  it('inventory accounting flow off (SKIPPED_FLOW_DISABLED) → undo completes and resolves the row so a later retry books nothing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const failure = (await h.insert('accounting_entry_failures', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        handler_key: 'inventory.adjusted',
        source_type: 'inventory.adjusted',
        source_id: items[0].entity_id as number,
        event_payload: { skip_cause: 'SKIPPED_FLOW_DISABLED' },
        error_message: 'SKIPPED_FLOW_DISABLED: inventory flow is off',
      })) as number;
      const revertId = await w.newRevert();
      const [outcome] = await w.revert(items, revertId);
      expect(outcome).toEqual(
        expect.objectContaining({ status: 'reverted', message_key: INVENTORY_REVERT_MESSAGE_KEYS.skipped_entry_resolved }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(0);
      const row = await w.one<{ resolved_at: Date | null; resolved_by: unknown }>(
        Prisma.sql`SELECT resolved_at, event_payload->'resolved_by' AS resolved_by FROM accounting_entry_failures WHERE id = ${failure}`,
      );
      expect(row.resolved_at).not.toBeNull();
      expect(row.resolved_by).toEqual({ kind: 'import_revert', revert_public_id: revertId });
      expect(w.reversal.revert).not.toHaveBeenCalled();
      // «Reintentar» on that row (the real controller over the stored row):
      // nothing is enqueued, so no 1435/3105 entry over compensated stock.
      const failureService = {
        findOneForCurrentTenant: jest.fn(async (id: number) =>
          w.one(Prisma.sql`SELECT id, resolved_at FROM accounting_entry_failures WHERE id = ${id}`),
        ),
        enqueueRetry: jest.fn(),
      };
      const responses = { success: jest.fn((data: unknown, message: string) => ({ data, message })) };
      const controller = new EntryFailuresController(failureService as never, responses as never);
      await expect(controller.retry(failure)).resolves.toEqual(
        expect.objectContaining({ message: 'Auto-entry failure already resolved' }),
      );
      expect(failureService.enqueueRetry).not.toHaveBeenCalled();
    });
  });

  it('posted entry → reverted with u3-02 in the same transaction; a blocked entry writes nothing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const entity = (await h.insert('accounting_entities', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        name: `Entidad ${uid()}`,
        scope: 'STORE',
      })) as number;
      const period = (await h.insert('fiscal_periods', {
        organization_id: w.store.organization_id,
        accounting_entity_id: entity,
        name: `P ${uid()}`.slice(0, 50),
        start_date: new Date(Date.now() - 30 * 24 * HOUR),
        end_date: new Date(Date.now() + 30 * 24 * HOUR),
      })) as number;
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [
        { sku, quantity: 12, unit_cost: 15 },
      ]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const entry = (await h.insert('accounting_entries', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        accounting_entity_id: entity,
        fiscal_period_id: period,
        entry_number: `AE-${uid()}`.slice(0, 50),
        status: 'posted',
        entry_date: new Date(),
        source_type: 'inventory.adjusted',
        source_id: items[0].entity_id as number,
      })) as number;

      w.reversal.check.mockResolvedValueOnce({ kind: 'blocked', reason: 'period_closed' });
      const [blocked] = await w.revert(items);
      expect(blocked).toEqual(expect.objectContaining({ status: 'blocked', reason: 'period_closed' }));
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
      expect(w.reversal.revert).not.toHaveBeenCalled();

      const [outcome] = await w.revert(items);
      expect(outcome.status).toBe('reverted');
      expect(w.reversal.revert).toHaveBeenCalledTimes(1);
      expect(w.reversal.revert.mock.calls[0][0]).toEqual(
        expect.objectContaining({ entry_id: entry, accounting_entity_id: entity, run_number: 1, organization_id: w.store.organization_id }),
      );
      const effect = (await effectsOf(w, items[0].id)).find((e) => e.kind === 'accounting_entry');
      expect(effect?.compensated_by_ref_id).toBe(999);
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(0);
    });
  });

  it('an entry u3-02 cannot revert holds the item: no accounting entity → blocked; a revert that does not revert rolls back', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      const entity = (await h.insert('accounting_entities', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        name: `Entidad ${uid()}`,
        scope: 'STORE',
      })) as number;
      const period = (await h.insert('fiscal_periods', {
        organization_id: w.store.organization_id,
        accounting_entity_id: entity,
        name: `P ${uid()}`.slice(0, 50),
        start_date: new Date(Date.now() - 30 * 24 * HOUR),
        end_date: new Date(Date.now() + 30 * 24 * HOUR),
      })) as number;
      const entry = (await h.insert('accounting_entries', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        accounting_entity_id: entity,
        fiscal_period_id: period,
        entry_number: `AE-${uid()}`.slice(0, 50),
        status: 'posted',
        entry_date: new Date(),
        source_type: 'inventory.adjusted',
        source_id: items[0].entity_id as number,
      })) as number;

      // The entity was removed (onDelete: SetNull): never compensate with a live entry.
      await h.tx.$executeRaw(Prisma.sql`UPDATE accounting_entries SET accounting_entity_id = NULL WHERE id = ${entry}`);
      const [blocked] = await w.revert(items);
      expect(blocked).toEqual(
        expect.objectContaining({
          status: 'blocked',
          message_key: INVENTORY_REVERT_MESSAGE_KEYS.entry_without_entity,
          ref: { ref_table: 'accounting_entries', ref_id: entry },
        }),
      );
      expect(w.reversal.check).not.toHaveBeenCalled();
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);

      await h.tx.$executeRaw(Prisma.sql`UPDATE accounting_entries SET accounting_entity_id = ${entity} WHERE id = ${entry}`);
      w.reversal.check.mockResolvedValueOnce({ kind: 'not_found' });
      const [notFound] = await w.revert(items);
      expect(notFound).toEqual(expect.objectContaining({ status: 'blocked', message_key: INVENTORY_REVERT_MESSAGE_KEYS.entry_without_entity }));
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);

      // The check passed but the revert came back not_applicable: the item throws (the engine rolls it back).
      w.reversal.revert.mockResolvedValueOnce({ status: 'not_applicable', reason: 'not_found' });
      await h.tx.$executeRawUnsafe('SAVEPOINT undo_item');
      await expect(w.revert(items)).rejects.toBeInstanceOf(InventoryRevertRollbackError);
      await h.tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT undo_item');
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
    });
  });

  it('an adjustment effect without its product or location is held (never closed as not found)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku });
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET product_id = NULL WHERE item_id = ${items[0].id} AND kind = 'inventory_adjustment'`);
      const [outcome] = await w.revert(items);
      expect(outcome).toEqual(
        expect.objectContaining({
          status: 'blocked',
          reason: 'not_found',
          message_key: INVENTORY_REVERT_MESSAGE_KEYS.effect_incomplete,
        }),
      );
      expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
    });
  });

  // ── Approval gate (SP21) ───────────────────────────────────────────────────

  describe('store that governs inventory adjustments', () => {
    /** A real published flow that governs adjustments from `min_amount` units. */
    const governed = async (w: World, minAmount = 0) => {
      // Flows are an «administration» module (module-industries.ts).
      await w.h.tx.stores.update({ where: { id: w.store.store_id }, data: { industries: ['administration'] } });
      const definition = (await w.h.insert('workflow_definitions', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        key: `govern-${uid()}`.slice(0, 80),
        created_by_user_id: w.store.user_id,
        name: 'Aprobar ajustes de inventario',
        status: 'active',
      })) as number;
      const version = (await w.h.insert('workflow_versions', {
        store_id: w.store.store_id,
        definition_id: definition,
        version: 1,
        published_by_user_id: w.store.user_id,
        schema_version: 'vendix.workflow/v1',
        definition: { governs: { operation: 'inventory_adjustment.create', min_amount: minAmount } },
        definition_hash: 'b'.repeat(64),
      })) as number;
      await w.h.tx.$executeRaw(Prisma.sql`UPDATE workflow_definitions SET published_version_id = ${version} WHERE id = ${definition}`);
      return jest.spyOn(w.adjustments, 'adjustmentGateInput');
    };
    const gatesOf = (w: World, productId: number) =>
      w.all<{ id: number; status: string; revision: number; request: { method: string } }>(
        Prisma.sql`SELECT id, status::text AS status, revision, request FROM workflow_approval_gates
          WHERE store_id = ${w.store.store_id} AND entity_id = ${productId} ORDER BY revision`,
      );
    const decide = (w: World, gateId: number, status: 'approved' | 'rejected') =>
      w.h.tx.$executeRaw(Prisma.sql`UPDATE workflow_approval_gates SET status = ${status}::workflow_gate_status_enum WHERE id = ${gateId}`);
    const stagingRow = (w: World, data: Record<string, unknown>, n = 2): ImportStagingRow => ({
      id: n, table_id: String(w.run.table_id), row_ref: `1:s1:${n}`, row_number: n,
      data, action: 'create', status: 'valid', issues: [],
    });
    const ask = (w: World, rows: ImportStagingRow[], movement: MovementKind = 'stock_count') =>
      w.as(() => w.target.requestApprovals(rows, { movement })).catch((e) => e);

    it('governed store: a count of a product with no stock record asks for its approval; the manual adjustment answers as today (u5-51)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `NUNCA-${uid()}`;
        const productId = await w.product({ sku });
        const rows = [{ id: 1, table_id: String(w.run.table_id), row_ref: '1:s1:2', row_number: 2, data: { sku, quantity: 1_000 }, action: 'create', status: 'valid', issues: [] }] as unknown as ImportStagingRow[];
        const ask = () => w.as(() => w.target.requestApprovals(rows, { movement: 'stock_count' })).then((counts) => counts, (error) => error);
        expect(await ask()).toMatchObject({ required: 0 });
        await governed(w);
        expect(await ask()).toMatchObject({ status: 'pending', required: 1 });
        const { results } = await w.load('stock_count', [{ sku, quantity: 1_000 }], { existing: true });
        expect(results.map((r) => r.error?.code)).toEqual(['IMPORT_APPROVAL_REQUIRED']);
        expect(await w.one<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM stock_levels WHERE product_id = ${productId}`)).toEqual({ n: 0 });
        // The service itself still takes it as nothing to hold.
        const dto = { product_id: productId, location_id: w.store.location_id, type: 'count_variance', quantity_after: 1_000 } as never;
        expect(await w.as(() => w.adjustments.adjustmentGateInput(dto))).toBeNull();
      });
    });

    it('load: without approval the row is not written; «Solicitar» opens retry requests and stays waiting; once approved it applies once with the run mark', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 4, 10);
        const first = await w.load('stock_count', [{ sku, quantity: 9 }]);
        expect(first.results).toEqual([
          expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'IMPORT_APPROVAL_REQUIRED' }) }),
        ]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);

        const request = jest.spyOn(w.adjustments, 'requestAdjustmentApprovals');
        const error = await ask(w, [stagingRow(w, { sku, quantity: 9 })]);
        expect(error).toBeInstanceOf(ImportApprovalRequiredError);
        expect(error).toEqual(expect.objectContaining({ status: 'pending', required: 1, approved: 0 }));
        expect(request).toHaveBeenCalledWith(
          [expect.objectContaining({ product_id: productId, type: 'count_variance', quantity_after: 9 })],
          { retry_by_requester: true },
        );
        const [gate] = await gatesOf(w, productId);
        expect(gate).toEqual(expect.objectContaining({ status: 'pending', revision: 1 }));
        expect(gate.request.method).toBe(GATE_RETRY_BY_REQUESTER);
        // «Revisar aprobaciones» asks again with the same rows: no duplicate request.
        await ask(w, [stagingRow(w, { sku, quantity: 9 })]);
        expect(await gatesOf(w, productId)).toHaveLength(1);

        await decide(w, gate.id, 'approved');
        await expect(w.as(() => w.target.requestApprovals([stagingRow(w, { sku, quantity: 9 })], { movement: 'stock_count' })))
          .resolves.toEqual({ required: 1, approved: 1, rejected: 0, pending: 0 });
        const second = await w.load('stock_count', [{ sku, quantity: 9 }]);
        expect(second.results).toEqual([expect.objectContaining({ status: 'created', movement: 'stock_count' })]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(9);
        const movement = await w.one<{ source_module: string }>(
          Prisma.sql`SELECT source_module FROM inventory_movements WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
        );
        expect(movement.source_module).toBe(importSourceModule(w.run.public_id));
        const used = await w.one<{ consumed_at: Date | null }>(Prisma.sql`SELECT consumed_at FROM workflow_approval_gates WHERE id = ${gate.id}`);
        expect(used.consumed_at).not.toBeNull();
        // The approval is used once: the same row again finds no free approval.
        const third = await w.load('stock_count', [{ sku, quantity: 11 }]);
        expect(third.results[0].status).toBe('error');
      });
    });

    it('two adjustments of the same SKU and location: each request is built over the stock the previous row leaves, and both apply once approved', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 10, 10);
        const rows = [stagingRow(w, { sku, quantity: -3 }, 2), stagingRow(w, { sku, quantity: -3 }, 3)];
        const request = jest.spyOn(w.adjustments, 'requestAdjustmentApprovals');
        await ask(w, rows, 'stock_adjustment');
        expect(request).toHaveBeenCalledWith(
          [
            expect.objectContaining({ product_id: productId, quantity_after: 7 }),
            expect.objectContaining({ product_id: productId, quantity_after: 4 }),
          ],
          { retry_by_requester: true },
        );
        const gates = await gatesOf(w, productId);
        expect(gates).toHaveLength(2);
        for (const gate of gates) await decide(w, gate.id, 'approved');
        const { results } = await w.load('stock_adjustment', [{ sku, quantity: -3 }, { sku, quantity: -3 }]);
        expect(results.map((r) => r.status)).toEqual(['created', 'created']);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);
      });
    });

    it('a store without flows reads the governance once per page and no per-row gate', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const gateInput = jest.spyOn(w.adjustments, 'adjustmentGateInput');
        const skus = [`SKU-${uid()}`, `SKU-${uid()}`];
        for (const sku of skus) {
          const id = await w.product({ sku });
          await w.stock(id, 5, 10);
        }
        const { results } = await w.load('stock_count', skus.map((sku) => ({ sku, quantity: 8 })));
        expect(results.map((r) => r.status)).toEqual(['created', 'created']);
        // The writer receives `approval: free` and never asks; the adapter
        // asked `operationIsGoverned` once for the page and no row gate.
        expect(gateInput).not.toHaveBeenCalled();
      });
    });

    it('a rejected request is never reopened: «Revisar aprobaciones» returns it as rejected and the row fails with «Aprobación rechazada»', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 4, 10);
        await ask(w, [stagingRow(w, { sku, quantity: 9 })]);
        const [gate] = await gatesOf(w, productId);
        await decide(w, gate.id, 'rejected');

        const again = await ask(w, [stagingRow(w, { sku, quantity: 9 })]);
        expect(again).toEqual({ required: 1, approved: 0, rejected: 1, pending: 0 });
        expect(await gatesOf(w, productId)).toEqual([expect.objectContaining({ id: gate.id, status: 'rejected' })]);
        const { results } = await w.load('stock_count', [{ sku, quantity: 9 }]);
        expect(results).toEqual([
          expect.objectContaining({
            status: 'error',
            error: expect.objectContaining({ code: 'IMPORT_APPROVAL_REJECTED', message: 'Aprobación rechazada' }),
          }),
        ]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);
      });
    });

    it('pending wins over rejected: with one rejected and one pending row the run keeps waiting', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w);
        const skuA = `SKU-${uid()}`;
        const skuB = `SKU-${uid()}`;
        const a = await w.product({ sku: skuA });
        const b = await w.product({ sku: skuB });
        await w.stock(a, 4, 10);
        await w.stock(b, 4, 10);
        const rows = [stagingRow(w, { sku: skuA, quantity: 9 }, 2), stagingRow(w, { sku: skuB, quantity: 8 }, 3)];
        await ask(w, rows);
        await decide(w, (await gatesOf(w, a))[0].id, 'rejected');
        const error = await ask(w, rows);
        expect(error).toBeInstanceOf(ImportApprovalRequiredError);
        expect(error).toEqual(expect.objectContaining({ status: 'pending', required: 2, approved: 0 }));
      });
    });

    it('min_amount: a row below the threshold is free (written, no request, undo not held); the one above waits', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w, 10);
        const skuBig = `SKU-${uid()}`;
        const skuSmall = `SKU-${uid()}`;
        const big = await w.product({ sku: skuBig });
        const small = await w.product({ sku: skuSmall });
        await w.stock(big, 4, 10);
        await w.stock(small, 4, 10);
        const rows = [stagingRow(w, { sku: skuBig, quantity: 54 }, 2), stagingRow(w, { sku: skuSmall, quantity: 7 }, 3)];
        const card = await w.as(() => w.target.approvalCard(rows, { movement: 'stock_count' }));
        expect(card?.governed).toBe(1);
        const error = await ask(w, rows);
        expect(error).toEqual(expect.objectContaining({ status: 'pending', required: 1 }));
        expect(await gatesOf(w, small)).toHaveLength(0);

        const { results, items } = await w.load('stock_count', [
          { sku: skuBig, quantity: 54 },
          { sku: skuSmall, quantity: 7 },
        ]);
        expect(results.map((r) => r.status)).toEqual(['error', 'created']);
        expect(num((await stockOf(w, small)).quantity_on_hand)).toBe(7);
        expect(num((await stockOf(w, big)).quantity_on_hand)).toBe(4);

        // Undo of the small one: compensation of 3 units, under the threshold.
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE run_id = ${w.run.id} AND kind = 'accounting_entry'`);
        const [outcome] = await w.revert(items);
        expect(outcome.status).toBe('reverted');
        expect(num((await stockOf(w, small)).quantity_on_hand)).toBe(4);
      });
    });

    it('preview card: a governed store gets «Solicitar aprobación para las N filas» / «Excluir conteos y ajustes»; «Excluir» → 0 adjustments', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const skuA = `SKU-${uid()}`;
        const skuB = `SKU-${uid()}`;
        const a = await w.product({ sku: skuA });
        const b = await w.product({ sku: skuB });
        await w.stock(a, 4, 10);
        await w.stock(b, 4, 10);
        const rows = [stagingRow(w, { sku: skuA, quantity: 9 }, 2), stagingRow(w, { sku: skuB, quantity: 1 }, 3)];
        // Not governed: no card.
        expect(await w.as(() => w.target.approvalCard(rows, { movement: 'stock_count' }))).toBeNull();

        await governed(w);
        const request = jest.spyOn(w.adjustments, 'requestAdjustmentApprovals');
        const card = await w.as(() => w.target.approvalCard(rows, { movement: 'stock_count' }));
        expect(card).toEqual({
          kind: 'approval',
          impact: 'high',
          governed: 2,
          message: 'Esta tienda exige aprobación para ajustes de inventario: 2 filas',
          options: [
            { value: INVENTORY_APPROVAL_DECISION.request, label: 'Solicitar aprobación para las 2 filas' },
            { value: INVENTORY_APPROVAL_DECISION.exclude, label: 'Excluir conteos y ajustes' },
          ],
        });
        // Read-only: the card opens no request.
        expect(request).not.toHaveBeenCalled();
        expect(await gatesOf(w, a)).toHaveLength(0);
        // An initial load over empty stock is never governed.
        const fresh = `SKU-${uid()}`;
        await w.product({ sku: fresh });
        expect(
          await w.as(() => w.target.approvalCard([stagingRow(w, { sku: fresh, quantity: 5 })], { movement: 'initial_stock' })),
        ).toBeNull();

        await h.insert('import_decisions', {
          run_id: w.run.id,
          store_id: w.store.store_id,
          organization_id: w.store.organization_id,
          table_id: w.run.table_id,
          kind: 'approval',
          impact: 'high',
          status: 'resolved',
          chosen: { value: INVENTORY_APPROVAL_DECISION.exclude },
        });
        const { results } = await w.load('stock_count', [
          { sku: skuA, quantity: 9 },
          { sku: skuB, quantity: 1 },
        ]);
        expect(results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
        const written = await w.one<{ n: number }>(
          Prisma.sql`SELECT count(*)::int AS n FROM inventory_adjustments WHERE product_id IN (${a}, ${b})`,
        );
        expect(written.n).toBe(0);
      });
    });

    it('initial_stock over a product of the store asks for no approval and writes nothing (§18.4.2)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        await governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 12, 10);
        expect(await ask(w, [stagingRow(w, { sku, quantity: 20 })], 'initial_stock')).toEqual(expect.objectContaining({ required: 0 }));
        expect(await gatesOf(w, productId)).toHaveLength(0);
        const { results } = await w.load('initial_stock', [{ sku, quantity: 20 }], { existing: true });
        expect(results).toEqual([
          expect.objectContaining({
            status: 'skipped',
            existing: { matched_by: 'sku', existing_id: productId, issue: expect.objectContaining({ code: 'stock_of_existing' }) },
          }),
        ]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);
      });
    });

    it('undo: the item is «Requiere aprobación»; «Solicitar aprobación de la reversión» asks with retry; once approved it compensates once and books no 5295', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
        await governed(w);
        const revertId = await w.newRevert();
        const [blocked] = await w.revert(items, revertId);
        expect(blocked).toEqual(
          expect.objectContaining({
            status: 'blocked',
            reason: 'approval_required',
            message_key: INVENTORY_REVERT_MESSAGE_KEYS.request_approval,
          }),
        );
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(12);

        const request = jest.spyOn(w.adjustments, 'requestAdjustmentApprovals');
        const waiting = await w.as(() => w.target.requestRevertApprovals(items)).catch((e) => e);
        expect(waiting).toEqual(expect.objectContaining({ status: 'pending', required: 1 }));
        const compensation = request.mock.calls[0][0][0] as unknown as Record<string, unknown>;
        expect(compensation).toEqual({
          product_id: productId,
          location_id: w.store.location_id,
          type: 'manual_correction',
          quantity_after: 0,
          reason_code: 'import_revert',
          description: 'Reversión de importación #1',
        });
        expect(request.mock.calls[0][1]).toEqual({ retry_by_requester: true });

        await decide(w, (await gatesOf(w, productId))[0].id, 'approved');
        (w.emitter.emitAsync as jest.Mock).mockClear();
        const [outcome] = await w.revert(items, revertId);
        expect(outcome.status).toBe('reverted');
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(0);
        expect(w.emitter.emitAsync).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
      });
    });
  });

  // ── Flujos (D4) ────────────────────────────────────────────────────────────

  it('with an active flow: a load of 2 adjustments = 2 outbox rows; the undo = 2 more with reason_code import_revert', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const definition = (await h.insert('workflow_definitions', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        key: `flow-${uid()}`.slice(0, 80),
        created_by_user_id: w.store.user_id,
        name: 'Flujo de inventario',
        status: 'active',
      })) as number;
      const version = (await h.insert('workflow_versions', {
        store_id: w.store.store_id,
        definition_id: definition,
        version: 1,
        published_by_user_id: w.store.user_id,
        schema_version: 'vendix.workflow/v1',
        definition: {},
        definition_hash: 'a'.repeat(64),
      })) as number;
      await h.tx.$executeRaw(Prisma.sql`UPDATE workflow_definitions SET published_version_id = ${version} WHERE id = ${definition}`);
      const skuA = `SKU-${uid()}`;
      const skuB = `SKU-${uid()}`;
      await w.product({ sku: skuA });
      await w.product({ sku: skuB });
      const outbox = () =>
        w.all<{ payload: { event: string; context: Record<string, unknown> } }>(
          Prisma.sql`SELECT payload FROM workflow_outbox WHERE store_id = ${w.store.store_id} AND kind = 'business_event' ORDER BY id`,
        );
      const { items } = await w.load('initial_stock', [
        { sku: skuA, quantity: 3, unit_cost: 2 },
        { sku: skuB, quantity: 4, unit_cost: 2 },
      ]);
      expect((await outbox()).filter((r) => r.payload.event === 'inventory.adjusted')).toHaveLength(2);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE run_id = ${w.run.id} AND kind = 'accounting_entry'`);
      const outcomes = await w.revert(items);
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);
      const rows = (await outbox()).filter((r) => r.payload.event === 'inventory.adjusted');
      expect(rows).toHaveLength(4);
      expect(rows.slice(2).map((r) => r.payload.context)).toEqual([
        expect.objectContaining({ adjustment_type: 'manual_correction', reason_code: 'import_revert' }),
        expect.objectContaining({ adjustment_type: 'manual_correction', reason_code: 'import_revert' }),
      ]);
    });
  });

  // ── Cost rule in both orders (§9.3, §9.4) ──────────────────────────────────

  describe('cost rule: product created with cost 12, initial_load leaves it at 15', () => {
    const setup = async (h: TwoStoreHarness) => {
      const w = await world(h);
      const sku = `SKU-${uid()}`;
      const productId = await w.product({ sku, cost_price: 12 });
      const productItem = (await h.insert('import_run_items', {
        run_id: w.run.id,
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        table_id: w.run.table_id,
        row_ref: '1:s1:2',
        entity: 'products',
        entity_id: productId,
        action: 'created',
        applied_at: new Date(Date.now() - 2 * HOUR),
      })) as number;
      const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE run_id = ${w.run.id} AND kind = 'accounting_entry'`);
      const product: ImportRunItem = {
        ...items[0],
        id: productItem,
        entity: 'products',
        entity_id: productId,
        action: 'created',
        movement: 'create',
        applied_at: new Date(Date.now() - 2 * HOUR).toISOString(),
      };
      const probe = async () => {
        const run = await loadPosteriorProbeRun(h.tx, { run_id: w.run.id, store_id: w.store.store_id });
        return new PosteriorActivityProbe(h.tx, run!, new Date());
      };
      return { w, productId, stock: items[0], product, probe };
    };

    it('(1) pre-pass of «Deshacer todo» → 0 blocked', async () => {
      await withTwoStores(async (h) => {
        const { w, stock, product, probe } = await setup(h);
        const p = await probe();
        const found = await p.costRule([product, stock], await p.loadCostEffects());
        expect(found).toEqual([]);
        const gateInput = jest.spyOn(w.adjustments, 'adjustmentGateInput');
        const later = await w.as(() => w.target.laterActivity([stock], { tx: h.tx, revert_public_id: 'x', now: new Date() }));
        expect(later).toEqual([]);
        // No flow governs the store: nothing asked item by item.
        expect(gateInput).not.toHaveBeenCalled();
      });
    });

    it('(2) inside the product transaction, after reverting its stock → archived without changed_after_import', async () => {
      await withTwoStores(async (h) => {
        const { w, productId, stock, product, probe } = await setup(h);
        const [outcome] = await w.revert([stock]);
        expect(outcome.status).toBe('reverted');
        expect(await productCost(w, productId)).toBe('12.00');
        const p = await probe();
        expect(await p.costRule([product], await p.loadCostEffects())).toEqual([]);
      });
    });

    it('(3) undo only Stock, and days later Products → both pass', async () => {
      await withTwoStores(async (h) => {
        const { w, stock, product, probe } = await setup(h);
        expect((await w.revert([stock]))[0].status).toBe('reverted');
        const p = new PosteriorActivityProbe(h.tx, (await probe()).run, new Date(Date.now() + 3 * 24 * HOUR));
        expect(await p.costRule([product], await p.loadCostEffects())).toEqual([]);
      });
    });

    it('(4) a purchase changes the cost to 18 → the adjustment is changed_after_import and the product used_downstream by propagation', async () => {
      await withTwoStores(async (h) => {
        const { w, productId, stock, product, probe } = await setup(h);
        await h.tx.$executeRaw(Prisma.sql`UPDATE products SET cost_price = 18 WHERE id = ${productId}`);
        const later = await w.as(() => w.target.laterActivity([stock], { tx: h.tx, revert_public_id: 'x', now: new Date() }));
        expect(later).toEqual([
          expect.objectContaining({ item_id: stock.id, reason: 'changed_after_import', effect_kind: 'cost_price_change' }),
        ]);
        const p = await probe();
        const effects = await p.loadEffects([product, stock]);
        const propagated = propagateRevertBlocks(
          [{ ...product, group_key: product.row_ref }, { ...stock, group_key: product.row_ref }],
          later,
          effects,
        );
        expect(propagated).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ item_id: product.id, reason: 'used_downstream' }),
          ]),
        );
      });
    });
  });

  it('the items of one undo ask once who governs the store, and which import they are of (u6-12)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const skus = [`UNO-${uid()}`, `DOS-${uid()}`];
      const products = [await w.product({ sku: skus[0] }), await w.product({ sku: skus[1] })];
      const { items } = await w.load('initial_stock', skus.map((sku) => ({ sku, quantity: 4, unit_cost: 10 })));
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE run_id = ${w.run.id} AND kind = 'accounting_entry'`);
      const governs = jest.spyOn(w.target as any, 'storeIsGoverned');
      const heads = jest.spyOn(h.tx, '$queryRaw');
      expect((await w.revert(items)).map((outcome) => outcome.status)).toEqual(['reverted', 'reverted']);
      expect(governs).toHaveBeenCalledTimes(1);
      const asked = heads.mock.calls.filter(([sql]) => (sql as unknown as Prisma.Sql).strings?.join('?').includes('SELECT r."number", r."organization_id"'));
      expect(asked).toHaveLength(1);
      heads.mockRestore();
      expect(await Promise.all(products.map(async (id) => num((await stockOf(w, id)).quantity_on_hand)))).toEqual([0, 0]);
    });
  });

  it('an item whose store does not own its run is not found (fails closed)', async () => {
    await withTwoStores(async (h) => {
      const b = await world(h, { store: h.b });
      const sku = `SKU-${uid()}`;
      await b.product({ sku });
      const loaded = await b.load('initial_stock', [{ sku, quantity: 2, unit_cost: 1 }]);
      const a = await world(h);
      // A run of store B presented as an item of store A.
      const forged = loaded.items.map((item) => ({ ...item, store_id: a.store.store_id }));
      const later = await a.as(() =>
        a.target.laterActivity(forged, { tx: h.tx, revert_public_id: 'x', now: new Date() }),
      );
      expect(later).toEqual([expect.objectContaining({ reason: 'not_found' })]);
    });
  });
});
