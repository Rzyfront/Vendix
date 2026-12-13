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
import {
  GATE_RETRY_BY_REQUESTER,
  gateRequestHash,
} from '../../workflows/gates/approval-gate';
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
import {
  INVENTORY_REVERT_MESSAGE_KEYS,
  ImportApprovalRequiredError,
  InventoryAdjustmentsImportTarget,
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
 * the accounting reversal of u3-02 (its own spec covers it) and, for the
 * governed store, the gate input (no flow definitions in the scratch DB).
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

  it('stock is high impact (D13), exact undo, page atomicity, after products', () => {
    for (const movement of target.movements) {
      expect(target.impact(movement)).toBe('high');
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
    options?: { appliedAt?: Date },
  ): Promise<{ results: InventoryApplyRowResult[]; items: ImportRunItem[] }>;
  revert(items: ImportRunItem[], revertPublicId?: string): ReturnType<InventoryAdjustmentsImportTarget['revert']>;
  newRevert(): Promise<string>;
  one<T>(sql: Prisma.Sql): Promise<T>;
  all<T>(sql: Prisma.Sql): Promise<T[]>;
}

let seq = 0;
const uid = () => `${process.pid}-${Date.now().toString(36)}-${++seq}`;

async function world(
  h: TwoStoreHarness,
  options: { method?: Method; store?: HarnessStore } = {},
): Promise<World> {
  const store = options.store ?? h.a;
  const tx = h.tx;
  // The services' own client: every read goes to the harness transaction,
  // the only connection that sees its rows.
  const prisma = new Proxy(tx as object, {
    get: (target, key) =>
      key === 'withoutScope' ? () => tx : Reflect.get(target, key),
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
        Prisma.sql`UPDATE import_tables SET movement = ${movement}, target_key = 'inventory_adjustments'
          WHERE id = ${run.table_id} AND store_id = ${store.store_id}`,
      );
      const staging: ImportStagingRow[] = rows.map((data, i) => ({
        id: 1000 + seq * 10 + i,
        table_id: String(run.table_id),
        row_ref: `1:s1:${i + 2}`,
        row_number: i + 2,
        data,
        action: 'create',
        status: 'valid',
        issues: [],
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
      expect(w.emitter.emit).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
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
      const adjusted = (w.emitter.emit as jest.Mock).mock.calls.filter((c) => c[0] === 'inventory.adjusted');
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

  it('D17 «sin asiento»: the effect is skipped_by_decision and nothing is emitted', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await h.insert('import_decisions', {
        run_id: w.run.id,
        store_id: w.store.store_id,
        organization_id: w.store.organization_id,
        kind: 'opening_includes_subledgers',
        impact: 'high',
        status: 'resolved',
        chosen: { value: 'yes' },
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
      expect(w.emitter.emit).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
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
      (w.emitter.emit as jest.Mock).mockClear();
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
      const kardex = await w.one<{ unit_cost: string; total_cost: string }>(
        Prisma.sql`SELECT unit_cost::text, total_cost::text FROM inventory_transactions
          WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(kardex.unit_cost)).toBe(15);
      expect(num(kardex.total_cost)).toBe(180);
      const valuation = await w.one<{ unit_cost: string }>(
        Prisma.sql`SELECT unit_cost::text FROM inventory_valuation_snapshots WHERE product_id = ${productId} ORDER BY id DESC LIMIT 1`,
      );
      expect(num(valuation.unit_cost)).toBe(15);
      // The run's layer went down by the loaded quantity.
      expect((await layersOf(w, productId)).map((l) => num(l.quantity_remaining))).toEqual([0]);
      // No accounting event for the compensation (no 5295 line).
      expect(w.emitter.emit).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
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
      // `entry-failures.controller.ts` refuses to retry a resolved row.
      expect(row.resolved_at).not.toBeNull();
      expect(row.resolved_by).toEqual({ kind: 'import_revert', revert_public_id: revertId });
      expect(w.reversal.revert).not.toHaveBeenCalled();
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

  // ── Approval gate (SP21) ───────────────────────────────────────────────────

  describe('store that governs inventory adjustments', () => {
    const governed = (w: World) =>
      jest.spyOn(w.adjustments, 'adjustmentGateInput').mockImplementation(async (dto: any) =>
        dto.type === 'initial_load'
          ? null
          : {
              operation: 'inventory_adjustment.create',
              entity_type: 'product',
              entity_id: dto.product_id,
              amount: 1,
              context: {},
              request: { method: 'createAdjustment', args: [dto] },
            },
      );
    const approve = async (w: World, dto: Record<string, unknown>) => {
      const definition = (await w.h.insert('workflow_definitions', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        key: `gate-${uid()}`.slice(0, 80),
        created_by_user_id: w.store.user_id,
        name: 'Aprobación de ajustes',
      })) as number;
      const request = { method: GATE_RETRY_BY_REQUESTER, args: [dto] };
      const hash = gateRequestHash('inventory_adjustment.create', 'product', dto.product_id as number, w.store.user_id, request);
      return (await w.h.insert('workflow_approval_gates', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        definition_id: definition,
        operation: 'inventory_adjustment.create',
        entity_type: 'product',
        entity_id: dto.product_id as number,
        revision: 1,
        amount: 1000,
        status: 'approved',
        request: { ...request, hash },
        requested_by_user_id: w.store.user_id,
      })) as number;
    };

    it('load: without approval the row is not written; «Solicitar» opens retry requests and stays waiting; once approved it applies once with the run mark', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 4, 10);
        const first = await w.load('stock_count', [{ sku, quantity: 9 }]);
        expect(first.results).toEqual([
          expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'IMPORT_APPROVAL_REQUIRED' }) }),
        ]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(4);

        const request = jest
          .spyOn(w.adjustments, 'requestAdjustmentApprovals')
          .mockRejectedValue(new VendixHttpException(ErrorCodes.WORKFLOW_APPROVAL_PENDING, 'Pendiente'));
        const row: ImportStagingRow = {
          id: 1, table_id: String(w.run.table_id), row_ref: '1:s1:2', row_number: 2,
          data: { sku, quantity: 9 }, action: 'create', status: 'valid', issues: [],
        };
        const error = await w.as(() => w.target.requestApprovals([row], { movement: 'stock_count' })).catch((e) => e);
        expect(error).toBeInstanceOf(ImportApprovalRequiredError);
        expect(error).toEqual(expect.objectContaining({ status: 'pending', required: 1, approved: 0 }));
        expect(request).toHaveBeenCalledWith(
          [expect.objectContaining({ product_id: productId, type: 'count_variance', quantity_after: 9 })],
          { retry_by_requester: true },
        );

        const dto = request.mock.calls[0][0][0] as unknown as Record<string, unknown>;
        const gate = await approve(w, dto);
        const second = await w.load('stock_count', [{ sku, quantity: 9 }]);
        expect(second.results).toEqual([expect.objectContaining({ status: 'created', movement: 'stock_count' })]);
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(9);
        const used = await w.one<{ consumed_at: Date | null }>(Prisma.sql`SELECT consumed_at FROM workflow_approval_gates WHERE id = ${gate}`);
        expect(used.consumed_at).not.toBeNull();
        // The approval is used once: the same row again finds no free approval.
        const third = await w.load('stock_count', [{ sku, quantity: 11 }]);
        expect(third.results[0].status).toBe('error');
      });
    });

    it('initial_stock over existing stock 12 is written as count_variance without fallback and passes the gate', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const gateInput = governed(w);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        await w.stock(productId, 12, 10);
        const description = 'Conteo (importación)';
        await approve(w, { product_id: productId, location_id: w.store.location_id, type: 'count_variance', quantity_after: 20, description });
        const { results } = await w.load('initial_stock', [{ sku, quantity: 20 }]);
        expect(results).toEqual([
          expect.objectContaining({ status: 'created', movement: 'stock_count', adjustment_type: 'count_variance' }),
        ]);
        expect(results[0].warnings?.[0]).toMatch(/diferencia de conteo/);
        expect(gateInput.mock.calls[0][0]).toEqual(expect.objectContaining({ type: 'count_variance' }));
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(20);
      });
    });

    it('undo: the item is «Requiere aprobación»; «Solicitar aprobación de la reversión» asks with retry; once approved it compensates once and books no 5295', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const sku = `SKU-${uid()}`;
        const productId = await w.product({ sku });
        const { items } = await w.load('initial_stock', [{ sku, quantity: 12, unit_cost: 15 }]);
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE item_id = ${items[0].id} AND kind = 'accounting_entry'`);
        governed(w);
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

        const request = jest
          .spyOn(w.adjustments, 'requestAdjustmentApprovals')
          .mockResolvedValue([{ status: 'free' }]);
        await w.as(() => w.target.requestRevertApprovals(items, revertId));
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

        await approve(w, compensation);
        (w.emitter.emit as jest.Mock).mockClear();
        const [outcome] = await w.revert(items, revertId);
        expect(outcome.status).toBe('reverted');
        expect(num((await stockOf(w, productId)).quantity_on_hand)).toBe(0);
        expect(w.emitter.emit).not.toHaveBeenCalledWith('inventory.adjusted', expect.anything());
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
        const later = await w.as(() => w.target.laterActivity([stock], { tx: h.tx, revert_public_id: 'x', now: new Date() }));
        expect(later).toEqual([]);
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
