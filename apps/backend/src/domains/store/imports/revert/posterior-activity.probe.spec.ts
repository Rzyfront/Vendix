import { Prisma } from '@prisma/client';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import {
  importRevertSourceModule,
  importSourceModule,
  type ImportRunEffect,
  type ImportRunItem,
  type LaterActivity,
} from '../contracts/imports-contract';
import {
  ENTRY_PENDING_GRACE_MS,
  PosteriorActivityProbe,
  PosteriorProbeShared,
  PROBE_VARIANT_ENTITY,
  checkRevertWindow,
  costRuleVerdict,
  importOwnSourceModules,
  loadPosteriorProbeRun,
  mergeLaterActivity,
  propagateRevertBlocks,
  sameDecimal,
  type CreatedDependentsSpec,
  type ProbeEntityTable,
} from './posterior-activity.probe';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type HarnessValue,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';

/**
 * §9.3 probe (u3-01). Pure rules always run; the SQL probes run against a
 * real, disposable Postgres with the two-store harness (rolled back):
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/revert/posterior-activity.probe.spec.ts
 */

/** Short unique suffix (codes are often varchar(20)). */
const uid = (): string => Math.random().toString(36).slice(2, 10);

const NOW = new Date('2026-12-13T15:00:00.000Z');

const baseItem = (over: Partial<ImportRunItem>): ImportRunItem =>
  ({
    id: 1,
    run_id: 1,
    store_id: 1,
    table_id: '1',
    row_ref: 's1:r1',
    entity: 'products',
    entity_id: 1,
    action: 'created',
    movement: 'catalog_create',
    group_key: null,
    undo_mode: 'exact',
    normalized_row: null,
    before: null,
    after: null,
    after_hash: null,
    receipt: null,
    applied_at: NOW.toISOString(),
    revert_status: 'pending',
    revert_reason: null,
    revert_message: null,
    revert_ref: null,
    revert_id: null,
    reverted_at: null,
    ...over,
  }) as ImportRunItem;

const effect = (over: Partial<ImportRunEffect>): ImportRunEffect => ({
  id: 1,
  run_id: 1,
  item_id: 1,
  kind: 'cost_price_change',
  ref_table: 'products',
  ref_id: 1,
  product_id: null,
  variant_id: null,
  location_id: null,
  qty: null,
  amount: null,
  value_before: null,
  value_after: null,
  ref_status: null,
  compensated_by_ref_id: null,
  ...over,
});

const reasons = (found: readonly LaterActivity[]): Record<number, string> =>
  Object.fromEntries(found.map((f) => [f.item_id, f.reason]));

// ─── Pure rules ──────────────────────────────────────────────────────────────

describe('posterior-activity probe · pure rules', () => {
  it('builds the own marks with the u0-03 builders (public_id, never the run id)', () => {
    expect(importOwnSourceModules('run-uuid', ['rev-1', 'rev-2'])).toEqual([
      importSourceModule('run-uuid'),
      importRevertSourceModule('rev-1'),
      importRevertSourceModule('rev-2'),
    ]);
  });

  it('validates the window when an undo is enqueued: open before undo_until, closed at it or without it', () => {
    const until = new Date(NOW.getTime() + 1000);
    expect(checkRevertWindow(until, NOW)).toEqual({ open: true });
    expect(checkRevertWindow(until, until)).toMatchObject({
      open: false,
      reason: 'window_expired',
    });
    expect(
      checkRevertWindow(until.toISOString(), new Date(until.getTime() + 1)),
    ).toMatchObject({ open: false });
    expect(checkRevertWindow(null, NOW)).toMatchObject({
      open: false,
      reason: 'window_expired',
    });
  });

  describe('cost rule (§9.3)', () => {
    const first = effect({
      id: 10,
      item_id: 7,
      value_before: '12',
      value_after: '15',
    });
    const second = effect({
      id: 11,
      item_id: 8,
      value_before: '15',
      value_after: '20',
    });

    it('expects value_after of the last live effect and hashes with value_before of the first', () => {
      expect(costRuleVerdict([second, first])).toEqual({
        expected: '20',
        hash_value: '12',
        live_owner_item_id: 8,
      });
    });

    it('expects value_before of the first effect when every effect was restored', () => {
      expect(
        costRuleVerdict([
          { ...first, compensated_by_ref_id: 90 },
          { ...second, compensated_by_ref_id: 91 },
        ]),
      ).toEqual({ expected: '12', hash_value: '12', live_owner_item_id: null });
    });

    it('ignores other effect kinds and compares decimals numerically', () => {
      expect(
        costRuleVerdict([effect({ kind: 'inventory_movement' })]),
      ).toBeNull();
      expect(sameDecimal('15.00', new Prisma.Decimal(15))).toBe(true);
      expect(sameDecimal('15.01', '15')).toBe(false);
      expect(sameDecimal(null, null)).toBe(true);
      expect(sameDecimal(null, '0')).toBe(false);
    });
  });

  describe('group rule (§9.3 «Propagación de bloqueos»)', () => {
    const product = baseItem({
      id: 1,
      entity: 'products',
      entity_id: 100,
      group_key: 'g1',
    });
    const sizeS = baseItem({
      id: 2,
      entity: PROBE_VARIANT_ENTITY as never,
      entity_id: 201,
      group_key: 'g1',
    });
    const sizeM = baseItem({
      id: 3,
      entity: PROBE_VARIANT_ENTITY as never,
      entity_id: 202,
      group_key: 'g1',
    });
    const blockS: LaterActivity = {
      item_id: 2,
      reason: 'used_downstream',
      ref: { ref_table: 'order_items', ref_id: 9 },
    };

    it('variants added to a foreign product are independent: S blocked, M free, in both orders', () => {
      const foreign = [sizeS, sizeM].map((i) => ({
        ...i,
        group_key: 'foreign',
      }));
      const forward = propagateRevertBlocks(foreign, [blockS]);
      const backward = propagateRevertBlocks([...foreign].reverse(), [blockS]);
      expect(reasons(forward)).toEqual({ 2: 'used_downstream' });
      expect(backward).toEqual(forward);
    });

    it('a variant added to a product that was already there does not hold it: its data goes back, by group or by reference, in both orders', () => {
      const state = (before: string | null, after: string | null) => ({
        ...product,
        action: 'updated' as const,
        before: before === null ? null : { state: before, base_price: '30000' },
        after: after === null ? null : { state: after, base_price: '33000' },
      });
      const link = [{ item_id: 2, entity: 'products', entity_id: 100 }] as never;
      const held = (parent: ImportRunItem, size: ImportRunItem = sizeS) => {
        const forward = propagateRevertBlocks([parent, size, sizeM], [blockS], [], link);
        expect(propagateRevertBlocks([sizeM, size, parent], [blockS], [], link)).toEqual(forward);
        return forward.map((f) => f.item_id);
      };
      expect(held(state('active', 'active'))).toEqual([2]);
      expect(held(state('active', 'active'), { ...sizeS, group_key: 'other-sheet' })).toEqual([2]);
      // The file did not touch its state: the item only keeps the columns it wrote.
      const untouched = { ...product, action: 'updated' as const, before: { base_price: '30000' }, after: { base_price: '33000' } };
      expect(held(untouched)).toEqual([2]);
      // Only one side says it: not known to stay.
      expect(held({ ...untouched, after: { state: 'active', base_price: '33000' } })).toEqual([1, 2]);
      // The plan reads it without its data: what the store says is what counts.
      const light = { ...product, action: 'updated' as const, before: null, after: null };
      expect(held({ ...light, state_kept: true } as ImportRunItem)).toEqual([2]);
      expect(held({ ...light, state_kept: false } as ImportRunItem)).toEqual([1, 2]);
      // Its undo archives the product again, or nothing says it will not.
      expect(held(state('archived', 'active'))).toEqual([1, 2]);
      expect(held(state(null, null))).toEqual([1, 2]);
      // One that was already there and changed later keeps the rule of the group.
      expect(held(state('active', 'active'), { ...sizeS, action: 'updated' })).toEqual([1, 2]);
    });

    it('a product created by the run falls with its whole tree: S blocked → product, S and M blocked, in both orders', () => {
      const forward = propagateRevertBlocks([product, sizeS, sizeM], [blockS]);
      const backward = propagateRevertBlocks([sizeM, sizeS, product], [blockS]);
      expect(reasons(forward)).toEqual({
        1: 'used_downstream',
        2: 'used_downstream',
        3: 'used_downstream',
      });
      expect(forward.find((f) => f.item_id === 1)?.ref).toEqual({
        ref_table: 'import_run_items',
        ref_id: 2,
      });
      expect(forward.find((f) => f.item_id === 2)).toEqual(blockS);
      expect(backward).toEqual(forward);
    });

    it('a blocked stock item blocks the product it points to (effect product_id), never its siblings', () => {
      const stock = baseItem({
        id: 4,
        entity: 'inventory_adjustments',
        entity_id: 300,
        action: 'stock_set',
      });
      const otherStock = baseItem({
        id: 5,
        entity: 'inventory_adjustments',
        entity_id: 301,
        action: 'stock_set',
      });
      const found = propagateRevertBlocks(
        [product, stock, otherStock],
        [{ item_id: 4, reason: 'stock_moved_after' }],
        [
          effect({ item_id: 4, kind: 'inventory_adjustment', product_id: 100 }),
          effect({
            id: 2,
            item_id: 5,
            kind: 'inventory_adjustment',
            product_id: 100,
          }),
        ],
      );
      expect(reasons(found)).toEqual({
        1: 'used_downstream',
        4: 'stock_moved_after',
      });
    });

    it('same group_key: a blocked opening balance blocks its group parent account', () => {
      const account = baseItem({
        id: 6,
        entity: 'chart_of_accounts',
        entity_id: 50,
        group_key: 'puc',
      });
      const opening = baseItem({
        id: 7,
        entity: 'opening_balances',
        entity_id: 60,
        action: 'posted',
        group_key: 'puc',
      });
      const found = propagateRevertBlocks(
        [account, opening],
        [{ item_id: 7, reason: 'declaration_presented' }],
      );
      expect(reasons(found)).toEqual({
        6: 'used_downstream',
        7: 'declaration_presented',
      });
    });

    it('across sheets (no shared group_key): a blocked opening balance blocks every account the run CREATED, never an updated one', () => {
      const created = baseItem({
        id: 6,
        entity: 'chart_of_accounts',
        entity_id: 50,
        group_key: 's1:r1',
      });
      const updated = baseItem({
        id: 8,
        entity: 'chart_of_accounts',
        entity_id: 51,
        action: 'updated',
        group_key: 's1:r2',
      });
      const opening = baseItem({
        id: 7,
        entity: 'opening_balances',
        entity_id: 60,
        action: 'posted',
        group_key: 's2:r1',
      });
      for (const order of [
        [created, updated, opening],
        [opening, updated, created],
      ]) {
        expect(
          reasons(
            propagateRevertBlocks(order, [
              { item_id: 7, reason: 'declaration_presented' },
            ]),
          ),
        ).toEqual({ 6: 'used_downstream', 7: 'declaration_presented' });
      }
    });

    it('declared references are exact: a receivable with payments blocks only its customer, and the chain continues (product → category)', () => {
      const customerA = baseItem({
        id: 10,
        entity: 'customers',
        entity_id: 70,
        group_key: 's1:r1',
      });
      const customerB = baseItem({
        id: 11,
        entity: 'customers',
        entity_id: 71,
        group_key: 's1:r2',
      });
      const receivable = baseItem({
        id: 12,
        entity: 'receivables_opening',
        entity_id: 80,
        action: 'posted',
        group_key: 's2:r1',
      });
      expect(
        reasons(
          propagateRevertBlocks(
            [customerA, customerB, receivable],
            [{ item_id: 12, reason: 'payment_registered' }],
            [],
            [{ item_id: 12, entity: 'customers', entity_id: 70 }],
          ),
        ),
      ).toEqual({ 10: 'used_downstream', 12: 'payment_registered' });

      const category = baseItem({
        id: 20,
        entity: 'categories' as ImportRunItem['entity'],
        entity_id: 90,
        group_key: 'c1',
      });
      const otherCategory = baseItem({
        id: 21,
        entity: 'categories' as ImportRunItem['entity'],
        entity_id: 91,
        group_key: 'c2',
      });
      const productItem = baseItem({
        id: 22,
        entity: 'products',
        entity_id: 100,
        group_key: 'p1',
      });
      const recipe = baseItem({
        id: 23,
        entity: 'recipes',
        entity_id: 110,
        group_key: 'r1',
      });
      const found = propagateRevertBlocks(
        [category, otherCategory, productItem, recipe],
        [{ item_id: 23, reason: 'used_downstream' }],
        [],
        [
          { item_id: 23, entity: 'products', entity_id: 100 },
          { item_id: 22, entity: 'categories', entity_id: 90 },
        ],
      );
      expect(reasons(found)).toEqual({
        20: 'used_downstream',
        22: 'used_downstream',
        23: 'used_downstream',
      });
      expect(found.find((f) => f.item_id === 20)?.ref).toEqual({
        ref_table: 'import_run_items',
        ref_id: 22,
      });
    });

    it('a variant on a foreign product never blocks the products the run created (product → variant links only exactly)', () => {
      const createdProduct = baseItem({
        id: 30,
        entity_id: 300,
        group_key: 'p1',
      });
      const foreignVariant = baseItem({
        id: 31,
        entity: PROBE_VARIANT_ENTITY as ImportRunItem['entity'],
        entity_id: 310,
        group_key: 'p2',
      });
      expect(
        reasons(
          propagateRevertBlocks(
            [createdProduct, foreignVariant],
            [{ item_id: 31, reason: 'used_downstream' }],
          ),
        ),
      ).toEqual({ 31: 'used_downstream' });
    });

    it('already_reverted and not_found are reported but never propagate: a segment member or ZIP image gone outside does not block the customers or products the run created', () => {
      const customers = [50, 51, 52].map((id) =>
        baseItem({ id, entity: 'customers', entity_id: id * 10 }),
      );
      const member = baseItem({
        id: 53,
        entity: 'crm_segment_members',
        entity_id: 530,
      });
      const createdProduct = baseItem({ id: 54, entity_id: 540 });
      const image = baseItem({
        id: 55,
        entity: 'product_images_zip',
        entity_id: 550,
      });
      const found = propagateRevertBlocks(
        [...customers, member, createdProduct, image],
        [
          { item_id: 53, reason: 'already_reverted' },
          { item_id: 55, reason: 'not_found' },
        ],
      );
      expect(reasons(found)).toEqual({
        53: 'already_reverted',
        55: 'not_found',
      });
    });

    it('a blocked item of the run keeps alive the variant it points to: an approved own PO with a line of a variant added to a foreign product → variant used_downstream, in both orders', () => {
      const variantM = baseItem({
        id: 60,
        entity: PROBE_VARIANT_ENTITY as never,
        entity_id: 600,
        group_key: 'v',
      });
      const order = baseItem({
        id: 61,
        entity: 'purchase_orders',
        entity_id: 610,
        group_key: 'oc',
      });
      const otherVariant = baseItem({
        id: 62,
        entity: PROBE_VARIANT_ENTITY as never,
        entity_id: 620,
        group_key: 'v2',
      });
      const blockOrder: LaterActivity = {
        item_id: 61,
        reason: 'used_downstream',
        ref: { ref_table: 'purchase_orders', ref_id: 610 },
      };
      const references = [
        { item_id: 61, entity: PROBE_VARIANT_ENTITY, entity_id: 600 },
      ];
      const forward = propagateRevertBlocks(
        [variantM, order, otherVariant],
        [blockOrder],
        [],
        references,
      );
      const backward = propagateRevertBlocks(
        [otherVariant, order, variantM],
        [blockOrder],
        [],
        references,
      );
      expect(reasons(forward)).toEqual({
        60: 'used_downstream',
        61: 'used_downstream',
      });
      expect(forward.find((f) => f.item_id === 60)?.ref).toEqual({
        ref_table: 'import_run_items',
        ref_id: 61,
      });
      expect(backward).toEqual(forward);
      // Same link through an effect variant_id.
      expect(
        reasons(
          propagateRevertBlocks(
            [variantM, order],
            [blockOrder],
            [effect({ item_id: 61, kind: 'inventory_movement', variant_id: 600 })],
          ),
        ),
      ).toEqual({ 60: 'used_downstream', 61: 'used_downstream' });
    });

    it('a product created by the run falls with the variants of another sheet that point to it', () => {
      const createdProduct = baseItem({
        id: 70,
        entity_id: 700,
        group_key: 'productos:1',
      });
      const linked = baseItem({
        id: 71,
        entity: PROBE_VARIANT_ENTITY as never,
        entity_id: 710,
        group_key: 'variantes:1',
      });
      const unrelated = baseItem({
        id: 72,
        entity: PROBE_VARIANT_ENTITY as never,
        entity_id: 720,
        group_key: 'variantes:2',
      });
      expect(
        reasons(
          propagateRevertBlocks(
            [createdProduct, linked, unrelated],
            [{ item_id: 70, reason: 'changed_after_import' }],
            [],
            [{ item_id: 71, entity: 'products', entity_id: 700 }],
          ),
        ),
      ).toEqual({ 70: 'changed_after_import', 71: 'used_downstream' });
    });

    it('never blocks reverted items and keeps the first signal per item', () => {
      const reverted = { ...product, revert_status: 'reverted' as const };
      expect(
        reasons(propagateRevertBlocks([reverted, sizeS, sizeM], [blockS])),
      ).toEqual({ 2: 'used_downstream' });
      expect(
        mergeLaterActivity(
          [{ item_id: 1, reason: 'window_expired' }],
          [{ item_id: 1, reason: 'used_downstream' }],
        ),
      ).toEqual([{ item_id: 1, reason: 'window_expired' }]);
    });
  });
});

// ─── Real Postgres with the two-store harness ───────────────────────────────

const PRODUCTS: ProbeEntityTable = { table: 'products', tenant: 'store_id' };

/** Dependents of a created product used by these specs (u3-03 owns the real list). */
const PRODUCT_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: PRODUCTS,
  dependents: [
    {
      table: 'product_variants',
      column: 'product_id',
      tenant: 'none',
      own_items: { entity: PROBE_VARIANT_ENTITY, column: 'id' },
    },
    {
      table: 'inventory_movements',
      column: 'product_id',
      tenant: 'organization_id',
      source_module_column: 'source_module',
    },
  ],
};

interface Ctx {
  h: TwoStoreHarness;
  run: HarnessRun;
  store: HarnessStore;
  item(values: Record<string, HarnessValue>): Promise<ImportRunItem>;
  effect(
    item: ImportRunItem,
    values: Record<string, HarnessValue>,
  ): Promise<ImportRunEffect>;
  probe(now?: Date): Promise<PosteriorActivityProbe>;
  product(values?: Record<string, HarnessValue>): Promise<number>;
}

async function context(
  h: TwoStoreHarness,
  store: HarnessStore = h.a,
  runValues: Record<string, HarnessValue> = {},
): Promise<Ctx> {
  const run = await h.createRun(store, runValues);
  return contextFor(h, run, store);
}

function contextFor(
  h: TwoStoreHarness,
  run: HarnessRun,
  store: HarnessStore,
): Ctx {
  let seq = 0;
  const ctx: Ctx = {
    h,
    run,
    store,
    item: async (values) => {
      seq += 1;
      const row: Record<string, HarnessValue> = {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        row_ref: `s1:r${seq}`,
        entity: 'products',
        action: 'created',
        applied_at: NOW,
        ...values,
      };
      const id = (await h.insert('import_run_items', row)) as number;
      return baseItem({
        id,
        run_id: run.id,
        store_id: run.store_id,
        table_id: String(run.table_id),
        entity: row.entity as ImportRunItem['entity'],
        entity_id: (row.entity_id as number | undefined) ?? null,
        action: row.action as ImportRunItem['action'],
        group_key: (row.group_key as string | undefined) ?? null,
        before: (row.before as Record<string, unknown> | undefined) ?? null,
        after: (row.after as Record<string, unknown> | undefined) ?? null,
        after_hash: (row.after_hash as string | undefined) ?? null,
        receipt: (row.receipt as ImportRunItem['receipt'] | undefined) ?? null,
        applied_at: (row.applied_at as Date).toISOString(),
        revert_status:
          (row.revert_status as ImportRunItem['revert_status'] | undefined) ??
          'pending',
      });
    },
    effect: async (item, values) => {
      const row: Record<string, HarnessValue> = {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        item_id: item.id,
        ref_table: 'inventory_movements',
        ...values,
      };
      const id = (await h.insert('import_run_effects', row)) as number;
      const str = (v: HarnessValue | undefined): string | null =>
        v === undefined || v === null ? null : String(v);
      const num = (v: HarnessValue | undefined): number | null =>
        v === undefined || v === null ? null : Number(v);
      return effectFrom(id, run.id, item.id, row, str, num);
    },
    probe: async (now = NOW) => {
      const loaded = await loadPosteriorProbeRun(h.tx, {
        run_id: run.id,
        store_id: run.store_id,
      });
      if (!loaded) throw new Error('run not loaded');
      return new PosteriorActivityProbe(h.tx, loaded, now);
    },
    product: async (values = {}) =>
      (await h.insert('products', {
        store_id: store.store_id,
        name: 'Camiseta',
        slug: `camiseta-${uid()}`,
        base_price: 10,
        cost_price: 12,
        ...values,
      })) as number,
  };
  return ctx;
}

function effectFrom(
  id: number,
  runId: number,
  itemId: number,
  row: Record<string, HarnessValue>,
  str: (v: HarnessValue | undefined) => string | null,
  num: (v: HarnessValue | undefined) => number | null,
): ImportRunEffect {
  return {
    id,
    run_id: runId,
    item_id: itemId,
    kind: row.kind as ImportRunEffect['kind'],
    ref_table: String(row.ref_table),
    ref_id: num(row.ref_id),
    product_id: num(row.product_id),
    variant_id: num(row.variant_id),
    location_id: num(row.location_id),
    qty: str(row.qty),
    amount: str(row.amount),
    value_before: str(row.value_before),
    value_after: str(row.value_after),
    ref_status: str(row.ref_status) as ImportRunEffect['ref_status'],
    compensated_by_ref_id: num(row.compensated_by_ref_id),
  };
}

/** Naive UTC timestamp, as `inventory_movements.created_at` stores it. */
const naiveUtc = (date: Date): string => date.toISOString().replace('Z', '');
const HOUR = 3600 * 1000;

describeTwoStores('posterior-activity probe · Postgres (two stores)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  it('harness: what A writes with the unscoped ctx.tx is not read from B', async () => {
    await withTwoStores(async (h) => {
      const productA = (await h.insert('products', {
        store_id: h.a.store_id,
        name: 'A',
        slug: `a-${Date.now()}`,
        base_price: 1,
      })) as number;
      const listOf = async (storeId: number): Promise<number[]> =>
        (
          await h.tx.$queryRaw<{ id: number }[]>(
            Prisma.sql`SELECT id FROM products WHERE store_id = ${storeId}`,
          )
        ).map((r) => Number(r.id));
      // Store B's whole catalogue (no id predicate) does not contain it; A's does.
      expect(await listOf(h.b.store_id)).not.toContain(productA);
      expect(await listOf(h.a.store_id)).toContain(productA);
      expect(h.a.organization_id).not.toBe(h.b.organization_id);
      expect(h.c.organization_id).toBe(h.a.organization_id);
      // A probe bound to a run of B never sees A's record.
      const ctxB = await context(h, h.b);
      const item = await ctxB.item({ entity: 'products', entity_id: productA });
      expect(
        reasons(await (await ctxB.probe()).notFound([item], PRODUCTS)),
      ).toEqual({ [item.id]: 'not_found' });
    });
  });

  it('window_expired: every item when now ≥ undo_until', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h, h.a, {
        undo_until: new Date(NOW.getTime() - 1),
      });
      const item = await ctx.item({
        entity: 'products',
        entity_id: await ctx.product(),
      });
      const probe = await ctx.probe();
      expect(probe.windowExpired([item])).toEqual([
        { item_id: item.id, reason: 'window_expired' },
      ]);
      // §9.5 «Ventana»: an undo that started before undo_until finishes.
      expect(
        probe.windowExpired([item], new Date(NOW.getTime() - 60_000)),
      ).toEqual([]);
      expect(probe.windowExpired([item], NOW)).toEqual([
        { item_id: item.id, reason: 'window_expired' },
      ]);
    });
  });

  it('ZIP image / segment member already deleted outside → already_reverted', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const productId = await ctx.product();
      const present = await ctx.item({
        entity: 'product_images_zip',
        entity_id: productId,
      });
      const gone = await ctx.item({
        entity: 'product_images_zip',
        entity_id: 2_000_000_000,
      });
      expect(
        await (await ctx.probe()).alreadyGone([present, gone], PRODUCTS),
      ).toEqual([{ item_id: gone.id, reason: 'already_reverted' }]);
    });
  });

  describe('how many times a page asks the database (u5-22)', () => {
    /** `h.tx` that counts its raw reads. */
    const counting = (h: TwoStoreHarness) => {
      const seen = { reads: 0 };
      const tx = new Proxy(h.tx, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== 'function') return value;
          return (...args: unknown[]): unknown => {
            if (key === '$queryRaw') seen.reads += 1;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      return { tx, seen };
    };

    it('the import is read once for the pages of a preview, and again for each transaction of an undo', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const item = await ctx.item({ entity: 'products', entity_id: await ctx.product() });
        const { tx, seen } = counting(h);
        const shared = new PosteriorProbeShared();
        const first = await PosteriorActivityProbe.open([item], { tx, now: NOW, shared });
        const once = seen.reads;
        const second = await PosteriorActivityProbe.open([item], { tx, now: NOW, shared });
        expect(once).toBeGreaterThan(0);
        expect(seen.reads).toBe(once);
        expect(second?.run).toEqual(first?.run);
        await PosteriorActivityProbe.open([item], { tx, now: NOW });
        await PosteriorActivityProbe.open([item], { tx, now: NOW });
        expect(seen.reads).toBe(once * 3);
        // Another import is never answered with this one.
        const other = await context(h);
        const otherItem = await other.item({ entity: 'products', entity_id: await other.product() });
        const third = await PosteriorActivityProbe.open([otherItem], { tx, now: NOW, shared });
        expect(third?.run.run_id).toBe(other.run.id);
      });
    });

    it('every dependent table goes in one query, and the first of the list still names the use', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product();
        const free = await ctx.product();
        const item = await ctx.item({ entity: 'products', entity_id: productId });
        const unused = await ctx.item({ entity: 'products', entity_id: free });
        await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          from_location_id: h.a.location_id,
          quantity: 1,
          movement_type: 'sale',
        });
        const variant = (await h.insert('product_variants', { product_id: productId, sku: `V-${uid()}` })) as number;
        const { tx, seen } = counting(h);
        const probe = new PosteriorActivityProbe(tx, (await ctx.probe()).run, NOW);
        expect(await probe.createdDependents([item, unused], PRODUCT_DEPENDENTS)).toEqual([
          { item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'product_variants', ref_id: variant } },
        ]);
        expect(seen.reads).toBe(1);
      });
    });

    it('en una tienda de 3.000 productos sin estadísticas, mirar dos no recorre los demás (u6-12)', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const items = [
          await ctx.item({ entity: 'products', entity_id: await ctx.product(), after_hash: 'x' }),
          await ctx.item({ entity: 'products', entity_id: await ctx.product(), after_hash: 'x' }),
        ];
        const ids = items.map((item) => item.entity_id as number);
        await h.tx.$executeRaw(Prisma.sql`
          INSERT INTO products (store_id, name, slug, base_price, updated_at)
          SELECT ${h.a.store_id}, 'P' || n, ${uid()} || n, 10, now() FROM generate_series(1, 3000) n`);
        // As in production: autoanalyze never ends with this table, and autovacuum does. It all goes back with the transaction.
        await h.tx.$executeRaw(Prisma.sql`DELETE FROM pg_statistic WHERE starelid = 'products'::regclass`);
        await h.tx.$executeRaw(Prisma.sql`
          UPDATE pg_class SET reltuples = 3000, relpages = pg_relation_size(oid) / 8192, relallvisible = pg_relation_size(oid) / 8192
          WHERE oid = 'products'::regclass`);
        const asked: Prisma.Sql[] = [];
        const tx = new Proxy(h.tx, {
          get: (target, key) => {
            const value = Reflect.get(target, key) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]): unknown => {
              if (key === '$queryRaw') asked.push(args[0] as Prisma.Sql);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
        const probe = new PosteriorActivityProbe(tx, (await ctx.probe()).run, NOW);
        expect([...(await probe.ownedIds(PRODUCTS, ids))].sort((a, b) => a - b)).toEqual(ids);
        await probe.createdDependents(items, PRODUCT_DEPENDENTS);
        expect(asked).toHaveLength(2);
        const rowsRead = (node: any): number =>
          (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * node['Actual Loops'] +
          (node.Plans ?? []).reduce((sum: number, child: any) => sum + rowsRead(child), 0);
        for (const sql of asked) {
          const [row] = await h.tx.$queryRaw<any[]>(Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
          expect(rowsRead(row['QUERY PLAN'][0].Plan)).toBeLessThan(50);
        }
      });
    });
  });

  describe('created (catalog) — dependents', () => {
    it('a foreign dependent row blocks (used_downstream); rows of the run, of its reverts and of another organization do not', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const revertPublicId = await h.createRevert(ctx.run);
        const productId = await ctx.product();
        const item = await ctx.item({
          entity: 'products',
          entity_id: productId,
        });
        // Own: a variant that is an item of the same run, its stock and a previous compensation.
        const ownVariant = (await h.insert('product_variants', {
          product_id: productId,
          sku: 'S',
        })) as number;
        await ctx.item({
          entity: PROBE_VARIANT_ENTITY,
          entity_id: ownVariant,
          row_ref: 's1:rv',
        });
        await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          to_location_id: h.a.location_id,
          quantity: 5,
          movement_type: 'adjustment',
          source_module: importSourceModule(ctx.run.public_id),
        });
        await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          from_location_id: h.a.location_id,
          quantity: 5,
          movement_type: 'adjustment',
          source_module: importRevertSourceModule(revertPublicId),
        });
        // Another tenant using the same product id does not count.
        await h.insert('inventory_movements', {
          organization_id: h.b.organization_id,
          product_id: productId,
          to_location_id: h.b.location_id,
          quantity: 1,
          movement_type: 'adjustment',
        });
        let probe = await ctx.probe();
        expect(
          await probe.createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([]);

        // A sale in store C (same organization) written by a synchronous path blocks.
        const sale = (await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          from_location_id: h.c.location_id,
          quantity: 1,
          movement_type: 'sale',
          source_module: 'order_item_cancellation',
        })) as number;
        probe = await ctx.probe();
        expect(
          await probe.createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'used_downstream',
            ref: { ref_table: 'inventory_movements', ref_id: sale },
          },
        ]);
      });
    });

    it('«Dividir»: the part 2 run uses the product of part 1 → part 1 blocked; free once part 2 is undone (compensation kept, variant kept at 0)', async () => {
      await withTwoStores(async (h) => {
        const split = '6f1e2d3c-1111-4222-8333-944455556666';
        const part1 = await context(h, h.a, {
          split_group_id: split,
          split_part: 1,
        });
        const part2 = contextFor(
          h,
          await h.createRun(h.a, { split_group_id: split, split_part: 2 }),
          h.a,
        );
        const productId = await part1.product();
        const item = await part1.item({
          entity: 'products',
          entity_id: productId,
        });
        const variant = (await h.insert('product_variants', {
          product_id: productId,
          sku: 'XL',
        })) as number;
        const variantItem = await part2.item({
          entity: PROBE_VARIANT_ENTITY,
          entity_id: variant,
        });
        const load = (await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          product_variant_id: variant,
          to_location_id: h.a.location_id,
          quantity: 3,
          movement_type: 'adjustment',
          source_module: importSourceModule(part2.run.public_id),
        })) as number;
        await part2.effect(variantItem, {
          kind: 'inventory_adjustment',
          ref_table: 'inventory_movements',
          ref_id: load,
          product_id: productId,
          variant_id: variant,
          location_id: h.a.location_id,
          qty: '3',
        });

        expect(
          await (
            await part1.probe()
          ).createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'used_downstream',
            ref: { ref_table: 'product_variants', ref_id: variant },
          },
        ]);

        // Real undo of part 2 (§9.4, §5.3.1): nothing is deleted. Its stock
        // is compensated with a new movement marked by its revert, the
        // variant stays at 0 and its item stays blocked; the run ends
        // partially_reverted.
        const revert2 = await h.createRevert(part2.run, {
          status: 'completed',
        });
        const compensation = (await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          product_variant_id: variant,
          from_location_id: h.a.location_id,
          quantity: 3,
          movement_type: 'adjustment',
          source_module: importRevertSourceModule(revert2),
        })) as number;
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_effects SET compensated_by_ref_id = ${compensation} WHERE item_id = ${variantItem.id} AND store_id = ${h.a.store_id}`,
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_items SET revert_status = 'blocked', revert_reason = 'used_downstream' WHERE id = ${variantItem.id} AND store_id = ${h.a.store_id}`,
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_runs SET status = 'partially_reverted' WHERE id = ${part2.run.id} AND store_id = ${h.a.store_id}`,
        );

        const probe = await part1.probe();
        expect(probe.run.settled_sibling_run_ids).toEqual([part2.run.id]);
        expect(
          await probe.createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([]);

        // A third party that used the kept variant still blocks part 1.
        const sale = (await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          product_variant_id: variant,
          from_location_id: h.a.location_id,
          quantity: 1,
          movement_type: 'sale',
        })) as number;
        expect(
          await (
            await part1.probe()
          ).createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'used_downstream',
            ref: { ref_table: 'inventory_movements', ref_id: sale },
          },
        ]);
      });
    });

    it('«Dividir»: a sibling item kept for another reason (no compensated stock) and a sibling of another group still block', async () => {
      await withTwoStores(async (h) => {
        const split = '6f1e2d3c-2222-4222-8333-944455556666';
        const part1 = await context(h, h.a, {
          split_group_id: split,
          split_part: 1,
        });
        const part2 = contextFor(
          h,
          await h.createRun(h.a, {
            split_group_id: split,
            split_part: 2,
            status: 'partially_reverted',
          }),
          h.a,
        );
        const other = contextFor(
          h,
          await h.createRun(h.a, {
            split_group_id: '6f1e2d3c-3333-4222-8333-944455556666',
            split_part: 2,
            status: 'reverted',
          }),
          h.a,
        );
        const productId = await part1.product();
        const item = await part1.item({
          entity: 'products',
          entity_id: productId,
        });
        const edited = (await h.insert('product_variants', {
          product_id: productId,
          sku: 'L',
        })) as number;
        await part2.item({
          entity: PROBE_VARIANT_ENTITY,
          entity_id: edited,
          revert_status: 'blocked',
          revert_reason: 'changed_after_import',
        });
        expect(
          reasons(
            await (
              await part1.probe()
            ).createdDependents([item], PRODUCT_DEPENDENTS),
          ),
        ).toEqual({ [item.id]: 'used_downstream' });

        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted', revert_reason = NULL WHERE run_id = ${part2.run.id} AND store_id = ${h.a.store_id}`,
        );
        expect(
          await (
            await part1.probe()
          ).createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([]);

        const stranger = (await h.insert('product_variants', {
          product_id: productId,
          sku: 'S',
        })) as number;
        await other.item({
          entity: PROBE_VARIANT_ENTITY,
          entity_id: stranger,
          revert_status: 'reverted',
        });
        expect(
          await (
            await part1.probe()
          ).createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'used_downstream',
            ref: { ref_table: 'product_variants', ref_id: stranger },
          },
        ]);
      });
    });
  });

  describe('created / updated — after_hash (C9) and the cost rule', () => {
    it('a created record edited afterwards (legacy path) → changed_after_import; unchanged → free', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product({
          name: 'Camiseta',
          base_price: 10,
        });
        const after = { name: 'Camiseta', base_price: '10' };
        const item = await ctx.item({
          entity: 'products',
          entity_id: productId,
          after,
          after_hash: computeImportAfterHash(
            { name: 'Camiseta', base_price: new Prisma.Decimal(10) },
            Object.keys(after),
          ),
        });
        expect(
          await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
        ).toEqual([]);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE products SET name = 'Camiseta editada' WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
        );
        expect(
          await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
        ).toEqual([{ item_id: item.id, reason: 'changed_after_import' }]);
      });
    });

    it('updated: current hash ≠ after_hash → changed_after_import', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product({ base_price: 25 });
        const item = await ctx.item({
          entity: 'products',
          entity_id: productId,
          action: 'updated',
          movement: 'price_update',
          before: { base_price: '20' },
          after: { base_price: '25' },
          after_hash: computeImportAfterHash(
            { base_price: new Prisma.Decimal(25) },
            ['base_price'],
          ),
        });
        expect(
          await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
        ).toEqual([]);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE products SET base_price = 30 WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
        );
        expect(
          await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
        ).toEqual([{ item_id: item.id, reason: 'changed_after_import' }]);
      });
    });

    it('legacy synchronous paths (customers bulk/upload, employees upload) editing a created record → changed_after_import', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const USERS: ProbeEntityTable = {
          table: 'users',
          tenant: 'organization_id',
        };
        const EMPLOYEES: ProbeEntityTable = {
          table: 'employees',
          tenant: 'organization_id',
        };
        const customer = (await h.insert('users', {
          organization_id: h.a.organization_id,
          username: `c-${uid()}`,
          first_name: 'Ana',
          last_name: 'Ruiz',
          password: 'x',
          phone: '300',
        })) as number;
        const employee = (await h.insert('employees', {
          organization_id: h.a.organization_id,
          employee_code: `E-${uid()}`,
          first_name: 'Luis',
          last_name: 'Gil',
          document_type: 'CC',
          document_number: `${uid()}`,
          hire_date: NOW,
          base_salary: 1,
          position: 'Cajero',
        })) as number;
        const customerItem = await ctx.item({
          entity: 'customers',
          entity_id: customer,
          after: { first_name: 'Ana', phone: '300' },
          after_hash: computeImportAfterHash(
            { first_name: 'Ana', phone: '300' },
            ['first_name', 'phone'],
          ),
        });
        const employeeItem = await ctx.item({
          entity: 'employees',
          entity_id: employee,
          after: { position: 'Cajero' },
          after_hash: computeImportAfterHash({ position: 'Cajero' }, [
            'position',
          ]),
        });
        let probe = await ctx.probe();
        expect(await probe.changedAfterImport([customerItem], USERS)).toEqual(
          [],
        );
        expect(
          await probe.changedAfterImport([employeeItem], EMPLOYEES),
        ).toEqual([]);
        // The legacy upload re-writes both records after the load.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE users SET phone = '311' WHERE id = ${customer} AND organization_id = ${h.a.organization_id}`,
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE employees SET position = 'Supervisor' WHERE id = ${employee} AND organization_id = ${h.a.organization_id}`,
        );
        probe = await ctx.probe();
        expect(await probe.changedAfterImport([customerItem], USERS)).toEqual([
          { item_id: customerItem.id, reason: 'changed_after_import' },
        ]);
        expect(
          await probe.changedAfterImport([employeeItem], EMPLOYEES),
        ).toEqual([
          { item_id: employeeItem.id, reason: 'changed_after_import' },
        ]);
      });
    });

    it('created in one sheet and re-priced in another of the same run (merged item) → no changed_after_import', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product({ base_price: 10 });
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE products SET base_price = 14 WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
        );
        // u2-05 merges the update into the created item: after/after_hash = last state.
        const item = await ctx.item({
          entity: 'products',
          entity_id: productId,
          normalized_row: [
            { row_ref: 'productos:r2' },
            { row_ref: 'lista-precios:r7' },
          ],
          after: { name: 'Camiseta', base_price: '14' },
          after_hash: computeImportAfterHash(
            { name: 'Camiseta', base_price: new Prisma.Decimal(14) },
            ['name', 'base_price'],
          ),
        });
        const probe = await ctx.probe();
        expect(await probe.changedAfterImport([item], PRODUCTS)).toEqual([]);
        expect(
          await probe.createdDependents([item], PRODUCT_DEPENDENTS),
        ).toEqual([]);
      });
    });

    it('cost rule: live effect (actual = value_after) and all restored (actual = value_before) → free; another value → changed_after_import', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product({ cost_price: 15 });
        const after = { name: 'Camiseta', cost_price: '12' };
        const productItem = await ctx.item({
          entity: 'products',
          entity_id: productId,
          group_key: 'p1',
          after,
          after_hash: computeImportAfterHash(
            { name: 'Camiseta', cost_price: new Prisma.Decimal(12) },
            Object.keys(after),
          ),
        });
        const stockItem = await ctx.item({
          entity: 'inventory_adjustments',
          entity_id: 1,
          action: 'stock_set',
          movement: 'initial_stock',
        });
        await ctx.effect(stockItem, {
          kind: 'inventory_adjustment',
          ref_table: 'inventory_adjustments',
          ref_id: 1,
          product_id: productId,
          location_id: h.a.location_id,
          qty: '5',
        });
        const cost = await ctx.effect(stockItem, {
          kind: 'cost_price_change',
          ref_table: 'products',
          ref_id: productId,
          product_id: productId,
          value_before: '12',
          value_after: '15',
        });
        const items = [productItem, stockItem];

        // (1) pre-pass of «Deshacer todo»: actual 15 = value_after.
        let probe = await ctx.probe();
        let costEffects = await probe.loadCostEffects();
        expect(costEffects.map((e) => e.id)).toEqual([cost.id]);
        expect(
          await probe.changedAfterImport(items, PRODUCTS, costEffects),
        ).toEqual([]);
        expect(await probe.costRule(items, costEffects)).toEqual([]);

        // (2) after reverting the adjustment: restored, actual 12 = value_before.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_effects SET compensated_by_ref_id = 999 WHERE id = ${cost.id} AND store_id = ${h.a.store_id}`,
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE products SET cost_price = 12 WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
        );
        probe = await ctx.probe();
        costEffects = await probe.loadCostEffects();
        expect(
          await probe.changedAfterImport([productItem], PRODUCTS, costEffects),
        ).toEqual([]);

        // (3) a purchase moves the cost to 18 while the effect is live → the stock item answers, the product follows.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_effects SET compensated_by_ref_id = NULL WHERE id = ${cost.id} AND store_id = ${h.a.store_id}`,
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE products SET cost_price = 18 WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
        );
        probe = await ctx.probe();
        costEffects = await probe.loadCostEffects();
        const direct = mergeLaterActivity(
          await probe.changedAfterImport(items, PRODUCTS, costEffects),
          await probe.costRule(items, costEffects),
        );
        expect(direct).toEqual([
          {
            item_id: stockItem.id,
            reason: 'changed_after_import',
            effect_kind: 'cost_price_change',
          },
        ]);
        const effects = await probe.loadEffects(items);
        expect(reasons(propagateRevertBlocks(items, direct, effects))).toEqual({
          [productItem.id]: 'used_downstream',
          [stockItem.id]: 'changed_after_import',
        });

        // (4) restored but someone changed it → the product item itself.
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE import_run_effects SET compensated_by_ref_id = 999 WHERE id = ${cost.id} AND store_id = ${h.a.store_id}`,
        );
        probe = await ctx.probe();
        costEffects = await probe.loadCostEffects();
        expect(
          await probe.changedAfterImport([productItem], PRODUCTS, costEffects),
        ).toEqual([
          {
            item_id: productItem.id,
            reason: 'changed_after_import',
            effect_kind: 'cost_price_change',
          },
        ]);
      });
    });
  });

  describe('stock adjustment', () => {
    async function stockFixture(h: TwoStoreHarness) {
      const ctx = await context(h);
      const productId = await ctx.product();
      const item = await ctx.item({
        entity: 'inventory_adjustments',
        entity_id: 1,
        action: 'stock_set',
        movement: 'initial_stock',
        applied_at: NOW,
      });
      const effects = [
        await ctx.effect(item, {
          kind: 'inventory_adjustment',
          ref_table: 'inventory_adjustments',
          ref_id: 1,
          product_id: productId,
          location_id: h.a.location_id,
          qty: '5',
        }),
      ];
      const movement = (values: Record<string, HarnessValue>) =>
        h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          quantity: 1,
          movement_type: 'adjustment',
          ...values,
        });
      return { ctx, productId, item, effects, movement };
    }

    it('session in America/Bogota: a movement 1 h after applied_at blocks, one 1 h before does not', async () => {
      await withTwoStores(async (h) => {
        await h.setTimeZone('America/Bogota');
        const { ctx, item, effects, movement } = await stockFixture(h);
        await movement({
          to_location_id: h.a.location_id,
          created_at: naiveUtc(new Date(NOW.getTime() - HOUR)),
          source_module: 'products',
        });
        const probe = await ctx.probe();
        expect(await probe.stockMovedAfter([item], effects)).toEqual([]);
        const later = await movement({
          to_location_id: h.a.location_id,
          created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
          source_module: 'products',
        });
        expect(await probe.stockMovedAfter([item], effects)).toEqual([
          {
            item_id: item.id,
            reason: 'stock_moved_after',
            ref: { ref_table: 'inventory_movements', ref_id: later },
            effect_kind: 'inventory_movement',
          },
        ]);
      });
    });

    it('a later transfer that LEAVES the location blocks; movements of the run, of its reverts and of store B do not', async () => {
      await withTwoStores(async (h) => {
        const { ctx, productId, item, effects, movement } =
          await stockFixture(h);
        const revert = await h.createRevert(ctx.run);
        const after = naiveUtc(new Date(NOW.getTime() + HOUR));
        await movement({
          to_location_id: h.a.location_id,
          created_at: after,
          source_module: importSourceModule(ctx.run.public_id),
        });
        await movement({
          from_location_id: h.a.location_id,
          created_at: after,
          source_module: importRevertSourceModule(revert),
        });
        await h.insert('inventory_movements', {
          organization_id: h.b.organization_id,
          product_id: productId,
          from_location_id: h.b.location_id,
          to_location_id: h.b.location_id,
          quantity: 1,
          movement_type: 'transfer',
          created_at: after,
        });
        let probe = await ctx.probe();
        expect(await probe.stockMovedAfter([item], effects)).toEqual([]);
        const transfer = await movement({
          from_location_id: h.a.location_id,
          to_location_id: h.c.location_id,
          movement_type: 'transfer',
          created_at: after,
          source_module: 'inventory_movements',
        });
        probe = await ctx.probe();
        expect(reasons(await probe.stockMovedAfter([item], effects))).toEqual({
          [item.id]: 'stock_moved_after',
        });
        expect(
          (await probe.stockMovedAfter([item], effects))[0].ref?.ref_id,
        ).toBe(transfer);
      });
    });

    it('two stores: a movement of store B on the SAME product id and the SAME location of A does not block A (only the organization predicate excludes it)', async () => {
      await withTwoStores(async (h) => {
        const { ctx, productId, item, effects, movement } =
          await stockFixture(h);
        const after = naiveUtc(new Date(NOW.getTime() + HOUR));
        // Product and location of A, organization of B: the location
        // predicate matches, so only `tenantSql(orgScope)` can exclude it.
        await h.insert('inventory_movements', {
          organization_id: h.b.organization_id,
          product_id: productId,
          from_location_id: h.a.location_id,
          to_location_id: h.a.location_id,
          quantity: 1,
          movement_type: 'transfer',
          created_at: after,
        });
        expect(
          await (await ctx.probe()).stockMovedAfter([item], effects),
        ).toEqual([]);
        // Control: the same row in the organization of A does block.
        const own = await movement({
          to_location_id: h.a.location_id,
          created_at: after,
          source_module: null,
        });
        expect(
          await (await ctx.probe()).stockMovedAfter([item], effects),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'stock_moved_after',
            ref: { ref_table: 'inventory_movements', ref_id: own },
            effect_kind: 'inventory_movement',
          },
        ]);
      });
    });

    it('legacy synchronous writers: products upload/file and upload-session (initial stock, no source_module) and the adjustments upload (Batch ID, no source_module) block', async () => {
      // Shapes written today by ProductsService.create → updateStock
      // (products upload/file and upload-session; StockLevelManager maps
      // 'initial' to the enum value 'stock_in') and by
      // InventoryAdjustmentsService (adjustments upload): no import mark.
      const writers: Record<string, HarnessValue>[] = [
        {
          movement_type: 'stock_in',
          source_module: null,
          reason: 'Initial stock on product creation',
        },
        {
          movement_type: 'stock_in',
          source_module: null,
          reason: 'Initial stock on product creation (legacy)',
        },
        {
          movement_type: 'adjustment',
          source_module: null,
          reason: 'Adjustment: count (Batch ID: 7) - carga masiva',
        },
      ];
      for (const writer of writers) {
        await withTwoStores(async (h) => {
          const { ctx, item, effects, movement } = await stockFixture(h);
          const id = await movement({
            to_location_id: h.a.location_id,
            created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
            ...writer,
          });
          expect(
            await (await ctx.probe()).stockMovedAfter([item], effects),
          ).toEqual([
            {
              item_id: item.id,
              reason: 'stock_moved_after',
              ref: { ref_table: 'inventory_movements', ref_id: id },
              effect_kind: 'inventory_movement',
            },
          ]);
        });
      }
    });

    it('a later adjustment of the legacy importer and a later synchronous sale both block', async () => {
      await withTwoStores(async (h) => {
        const legacy = await stockFixture(h);
        await legacy.movement({
          to_location_id: h.a.location_id,
          created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
          source_module: null,
          reason: 'bulk upload',
        });
        expect(
          reasons(
            await (
              await legacy.ctx.probe()
            ).stockMovedAfter([legacy.item], legacy.effects),
          ),
        ).toEqual({ [legacy.item.id]: 'stock_moved_after' });
      });
      await withTwoStores(async (h) => {
        const sale = await stockFixture(h);
        await sale.movement({
          from_location_id: h.a.location_id,
          movement_type: 'sale',
          created_at: naiveUtc(new Date(NOW.getTime() + 2 * HOUR)),
          source_module: 'order_item_cancellation',
        });
        expect(
          reasons(
            await (
              await sale.ctx.probe()
            ).stockMovedAfter([sale.item], sale.effects),
          ),
        ).toEqual({ [sale.item.id]: 'stock_moved_after' });
      });
    });

    it('cost layers: consumed below qty or gone → cost_layer_consumed; intact → free', async () => {
      await withTwoStores(async (h) => {
        const { ctx, productId, item } = await stockFixture(h);
        const layer = (await h.insert('inventory_cost_layers', {
          organization_id: h.a.organization_id,
          product_id: productId,
          location_id: h.a.location_id,
          quantity_remaining: 5,
          unit_cost: 10,
        })) as number;
        const layerEffect = await ctx.effect(item, {
          kind: 'cost_layer',
          ref_table: 'inventory_cost_layers',
          ref_id: layer,
          qty: '5',
        });
        let probe = await ctx.probe();
        expect(await probe.costLayerConsumed([item], [layerEffect])).toEqual(
          [],
        );
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE inventory_cost_layers SET quantity_remaining = 3 WHERE id = ${layer} AND organization_id = ${h.a.organization_id}`,
        );
        probe = await ctx.probe();
        expect(await probe.costLayerConsumed([item], [layerEffect])).toEqual([
          {
            item_id: item.id,
            reason: 'cost_layer_consumed',
            ref: { ref_table: 'inventory_cost_layers', ref_id: layer },
            effect_kind: 'cost_layer',
          },
        ]);
        const gone = await ctx.effect(item, {
          kind: 'cost_layer_consumed',
          ref_table: 'inventory_cost_layers',
          ref_id: 2_000_000_000,
          qty: '2',
        });
        expect(reasons(await probe.costLayerConsumed([item], [gone]))).toEqual({
          [item.id]: 'cost_layer_consumed',
        });
      });
    });

    it('cost layer consumed by a later item of the same run is not later activity; by anyone else it is', async () => {
      await withTwoStores(async (h) => {
        const { ctx, productId, item } = await stockFixture(h);
        const layer = (await h.insert('inventory_cost_layers', {
          organization_id: h.a.organization_id,
          product_id: productId,
          location_id: h.a.location_id,
          quantity_remaining: 3,
          unit_cost: 10,
        })) as number;
        const layerEffect = await ctx.effect(item, {
          kind: 'cost_layer',
          ref_table: 'inventory_cost_layers',
          ref_id: layer,
          qty: '5',
        });
        const later = await ctx.item({
          entity: 'inventory_adjustments',
          action: 'stock_set',
          movement: 'stock_adjust',
        });
        await ctx.effect(later, {
          kind: 'cost_layer_consumed',
          ref_table: 'inventory_cost_layers',
          ref_id: layer,
          qty: '2',
        });
        expect(
          await (await ctx.probe()).costLayerConsumed([item], [layerEffect]),
        ).toEqual([]);

        await h.tx.$executeRaw(
          Prisma.sql`UPDATE inventory_cost_layers SET quantity_remaining = 2 WHERE id = ${layer} AND organization_id = ${h.a.organization_id}`,
        );
        expect(
          reasons(
            await (await ctx.probe()).costLayerConsumed([item], [layerEffect]),
          ),
        ).toEqual({ [item.id]: 'cost_layer_consumed' });
      });
    });

    it.each(['blocked', 'failed'] as const)(
      'cost layer consumed by an item of the same run that stays alive (%s) is not given back → cost_layer_consumed; the same consumer pending → free',
      async (status) => {
        await withTwoStores(async (h) => {
          const { ctx, productId, item } = await stockFixture(h);
          // X loaded 10 units into layer L; Y (same run) consumed 4 of them.
          const layer = (await h.insert('inventory_cost_layers', {
            organization_id: h.a.organization_id,
            product_id: productId,
            location_id: h.a.location_id,
            quantity_remaining: 6,
            unit_cost: 10,
          })) as number;
          const layerEffect = await ctx.effect(item, {
            kind: 'cost_layer',
            ref_table: 'inventory_cost_layers',
            ref_id: layer,
            qty: '10',
          });
          const consumer = await ctx.item({
            entity: 'inventory_adjustments',
            action: 'stock_set',
            movement: 'stock_adjust',
          });
          await ctx.effect(consumer, {
            kind: 'cost_layer_consumed',
            ref_table: 'inventory_cost_layers',
            ref_id: layer,
            qty: '4',
          });
          expect(
            await (await ctx.probe()).costLayerConsumed([item], [layerEffect]),
          ).toEqual([]);

          await h.tx.$executeRaw(
            Prisma.sql`UPDATE import_run_items SET revert_status = ${status} WHERE id = ${consumer.id} AND store_id = ${h.a.store_id}`,
          );
          expect(
            await (await ctx.probe()).costLayerConsumed([item], [layerEffect]),
          ).toEqual([
            {
              item_id: item.id,
              reason: 'cost_layer_consumed',
              ref: { ref_table: 'inventory_cost_layers', ref_id: layer },
              effect_kind: 'cost_layer',
            },
          ]);
        });
      },
    );

    it('reservations that would leave the available stock below zero → stock_moved_after', async () => {
      await withTwoStores(async (h) => {
        const { ctx, productId, item, effects } = await stockFixture(h);
        const level = (await h.insert('stock_levels', {
          product_id: productId,
          location_id: h.a.location_id,
          quantity_on_hand: 5,
          quantity_reserved: 0,
          quantity_available: 5,
        })) as number;
        let probe = await ctx.probe();
        expect(await probe.reservationsShort([item], effects)).toEqual([]);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE stock_levels SET quantity_reserved = 2, quantity_available = 3 WHERE id = ${level} AND location_id = ${h.a.location_id}`,
        );
        probe = await ctx.probe();
        expect(await probe.reservationsShort([item], effects)).toEqual([
          {
            item_id: item.id,
            reason: 'stock_moved_after',
            ref: { ref_table: 'stock_levels', ref_id: level },
          },
        ]);
      });
    });

    it('organization adjustment: same probe with the organization and the location of another store explicit', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const productId = await ctx.product();
        const item = await ctx.item({
          entity: 'org_inventory_adjustments',
          entity_id: 1,
          action: 'stock_set',
          movement: 'org_adjustment',
        });
        const effects = [
          await ctx.effect(item, {
            kind: 'inventory_adjustment',
            ref_table: 'inventory_adjustments',
            ref_id: 1,
            product_id: productId,
            location_id: h.c.location_id,
            qty: '2',
          }),
        ];
        await h.insert('inventory_movements', {
          organization_id: h.a.organization_id,
          product_id: productId,
          from_location_id: h.c.location_id,
          quantity: 1,
          movement_type: 'sale',
          created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
        });
        expect(
          reasons(await (await ctx.probe()).stockMovedAfter([item], effects)),
        ).toEqual({ [item.id]: 'stock_moved_after' });
      });
    });
  });

  describe('entry_pending (§9.4 step 2)', () => {
    async function adjustmentItem(
      ctx: Ctx,
      refStatus: string | null,
      appliedAt = NOW,
    ) {
      const item = await ctx.item({
        entity: 'inventory_adjustments',
        entity_id: 77,
        action: 'stock_set',
        movement: 'initial_stock',
        applied_at: appliedAt,
      });
      const effects = [
        await ctx.effect(item, {
          kind: 'inventory_adjustment',
          ref_table: 'inventory_adjustments',
          ref_id: 77,
          product_id: 1,
          location_id: ctx.store.location_id,
          qty: '1',
        }),
      ];
      if (refStatus)
        effects.push(
          await ctx.effect(item, {
            kind: 'accounting_entry',
            ref_table: 'accounting_entries',
            ref_status: refStatus,
          }),
        );
      return { item, effects };
    }

    async function accountingEntry(
      h: TwoStoreHarness,
      values: Record<string, HarnessValue>,
    ) {
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        name: 'Entidad A',
        scope: 'STORE',
      })) as number;
      const period = (await h.insert('fiscal_periods', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        name: 'Dic 2026',
        start_date: new Date('2026-12-01T00:00:00Z'),
        end_date: new Date('2026-12-31T00:00:00Z'),
        status: 'open',
      })) as number;
      return (await h.insert('accounting_entries', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        fiscal_period_id: period,
        entry_number: `AE-${uid()}`,
        entry_date: new Date('2026-12-10T00:00:00Z'),
        status: 'posted',
        ...values,
      })) as number;
    }

    it('three states of the entry: posted → free; real failure → entry_pending; not written yet → entry_pending', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const { item, effects } = await adjustmentItem(ctx, 'posted');
        const entry = await accountingEntry(h, {
          source_type: 'inventory.adjusted',
          source_id: 77,
        });
        expect(await (await ctx.probe()).entryPending([item], effects)).toEqual(
          [],
        );

        await h.tx.$executeRaw(
          Prisma.sql`UPDATE accounting_entries SET source_id = NULL WHERE id = ${entry} AND organization_id = ${h.a.organization_id}`,
        );
        const failure = (await h.insert('accounting_entry_failures', {
          organization_id: h.a.organization_id,
          handler_key: 'inventory.adjusted',
          source_type: 'inventory.adjusted',
          source_id: 77,
          event_payload: {},
          error_message: 'mapping lookup failed',
          updated_at: NOW,
        })) as number;
        expect(await (await ctx.probe()).entryPending([item], effects)).toEqual(
          [
            {
              item_id: item.id,
              reason: 'entry_pending',
              effect_kind: 'accounting_entry',
              ref: { ref_table: 'accounting_entry_failures', ref_id: failure },
            },
          ],
        );

        await h.tx.$executeRaw(
          Prisma.sql`UPDATE accounting_entry_failures SET resolved_at = now() WHERE id = ${failure} AND organization_id = ${h.a.organization_id}`,
        );
        // No entry, no open failure, applied 1 minute ago.
        expect(
          await (
            await ctx.probe(new Date(NOW.getTime() + 60_000))
          ).entryPending([item], effects),
        ).toEqual([
          {
            item_id: item.id,
            reason: 'entry_pending',
            effect_kind: 'accounting_entry',
          },
        ]);
      });
    });

    it('emit_pending → entry_pending; an omission SKIPPED_* or ≥ 10 min without entry → free', async () => {
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const emit = await adjustmentItem(ctx, 'emit_pending');
        expect(
          reasons(
            await (await ctx.probe()).entryPending([emit.item], emit.effects),
          ),
        ).toEqual({ [emit.item.id]: 'entry_pending' });
      });
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const { item, effects } = await adjustmentItem(ctx, null);
        await h.insert('accounting_entry_failures', {
          organization_id: h.a.organization_id,
          handler_key: 'inventory.adjusted',
          source_type: 'inventory.adjusted',
          source_id: 77,
          event_payload: { skip_cause: 'SKIPPED_FLOW_DISABLED' },
          error_message: 'SKIPPED_FLOW_DISABLED: flujo apagado',
          updated_at: NOW,
        });
        expect(await (await ctx.probe()).entryPending([item], effects)).toEqual(
          [],
        );
      });
      await withTwoStores(async (h) => {
        const ctx = await context(h);
        const { item, effects } = await adjustmentItem(ctx, null);
        expect(
          await (
            await ctx.probe(new Date(NOW.getTime() + ENTRY_PENDING_GRACE_MS))
          ).entryPending([item], effects),
        ).toEqual([]);
      });
    });
  });

  describe('posted entries (§6.6 steps 2-4)', () => {
    async function posted(
      h: TwoStoreHarness,
      period: { status: string; start: string; end: string },
      entryDate: string,
      values: Record<string, HarnessValue> = {},
    ) {
      const ctx = await context(h);
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        name: 'Entidad',
        scope: 'STORE',
      })) as number;
      const periodId = (await h.insert('fiscal_periods', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        name: 'P',
        start_date: new Date(period.start),
        end_date: new Date(period.end),
        status: period.status,
      })) as number;
      const entry = (await h.insert('accounting_entries', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        fiscal_period_id: periodId,
        entry_number: `AE-${uid()}`,
        entry_date: new Date(entryDate),
        status: 'posted',
        ...values,
      })) as number;
      const item = await ctx.item({
        entity: 'opening_balances',
        entity_id: entry,
        action: 'posted',
        movement: 'opening_balance',
      });
      return { ctx, entity, periodId, entry, item };
    }
    const DEC = {
      status: 'open',
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-31T00:00:00Z',
    };

    it('open period, nothing after → free; voided with its reversal → already_reverted', async () => {
      await withTwoStores(async (h) => {
        const { ctx, entity, periodId, entry, item } = await posted(
          h,
          DEC,
          '2026-12-10T00:00:00Z',
        );
        expect(await (await ctx.probe()).postedEntries([item])).toEqual([]);
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE accounting_entries SET status = 'voided' WHERE id = ${entry} AND organization_id = ${h.a.organization_id}`,
        );
        const reversal = (await h.insert('accounting_entries', {
          organization_id: h.a.organization_id,
          accounting_entity_id: entity,
          fiscal_period_id: periodId,
          entry_number: `AE-R-${uid()}`,
          entry_date: new Date('2026-12-10T00:00:00Z'),
          status: 'posted',
          reversal_of_entry_id: entry,
        })) as number;
        expect(await (await ctx.probe()).postedEntries([item])).toEqual([
          {
            item_id: item.id,
            reason: 'already_reverted',
            ref: { ref_table: 'accounting_entries', ref_id: reversal },
            effect_kind: 'accounting_entry',
          },
        ]);
      });
    });

    it('bank reconciliation, abierta: directa, agrupada o ajuste aprobado → entry_reconciled', async () => {
      await withTwoStores(async (h) => {
        const { ctx, entry, item } = await posted(
          h,
          DEC,
          '2026-12-10T00:00:00Z',
        );
        const account = (await h.insert('bank_accounts', {
          organization_id: h.a.organization_id,
          name: 'Banco',
          account_number: '1',
          bank_name: 'B',
        })) as number;
        const reconciliation = (await h.insert('bank_reconciliations', {
          bank_account_id: account,
          period_start: new Date('2026-12-01'),
          period_end: new Date('2026-12-31'),
          opening_balance: 0,
          statement_balance: 0,
        })) as number;
        const transaction = (await h.insert('bank_transactions', {
          bank_account_id: account,
          transaction_date: new Date('2026-12-10'),
          description: 'x',
          amount: 1,
          type: 'credit',
        })) as number;
        const held = [
          {
            item_id: item.id,
            reason: 'entry_reconciled',
            ref: { ref_table: 'bank_reconciliations', ref_id: reconciliation },
            effect_kind: 'accounting_entry',
          },
        ];
        const now = async () => (await ctx.probe()).postedEntries([item]);
        // Crossed with a movement, in a reconciliation that is still open.
        const match = (await h.insert('bank_reconciliation_matches', {
          reconciliation_id: reconciliation,
          bank_transaction_id: transaction,
          accounting_entry_id: entry,
        })) as number;
        expect(await now()).toEqual(held);
        // One of the entries grouped under a single movement.
        await h.tx.$executeRaw(Prisma.sql`UPDATE bank_reconciliation_matches SET accounting_entry_id = NULL WHERE id = ${match}`);
        expect(await now()).toEqual([]);
        const grouped = (await h.insert('bank_reconciliation_match_items', { match_id: match, accounting_entry_id: entry, amount: 1 })) as number;
        expect(await now()).toEqual(held);
        // An adjustment of the reconciliation: only the approved one.
        await h.tx.$executeRaw(Prisma.sql`DELETE FROM bank_reconciliation_match_items WHERE id = ${grouped}`);
        const adjustment = (await h.insert('bank_reconciliation_adjustments', {
          reconciliation_id: reconciliation, accounting_entry_id: entry, status: 'discarded', concept: 'comision', amount: 1,
        })) as number;
        expect(await now()).toEqual([]);
        await h.tx.$executeRaw(Prisma.sql`UPDATE bank_reconciliation_adjustments SET status = 'approved' WHERE id = ${adjustment}`);
        expect(await now()).toEqual(held);
      });
    });

    it('declaration presented covering the date (open period too) → declaration_presented', async () => {
      await withTwoStores(async (h) => {
        const { ctx, entity, item } = await posted(
          h,
          DEC,
          '2026-12-10T00:00:00Z',
        );
        const declaration = (await h.insert('tax_declaration_drafts', {
          organization_id: h.a.organization_id,
          accounting_entity_id: entity,
          declaration_type: 'vat',
          status: 'submitted',
          period_year: 2026,
          period_start: new Date('2026-11-01'),
          period_end: new Date('2026-12-31'),
        })) as number;
        expect(await (await ctx.probe()).postedEntries([item])).toEqual([
          {
            item_id: item.id,
            reason: 'declaration_presented',
            ref: { ref_table: 'tax_declaration_drafts', ref_id: declaration },
            effect_kind: 'accounting_entry',
          },
        ]);
      });
    });

    it('closed period of another year → period_closed', async () => {
      await withTwoStores(async (h) => {
        const { ctx, item } = await posted(
          h,
          {
            status: 'closed',
            start: '2025-12-01T00:00:00Z',
            end: '2025-12-31T00:00:00Z',
          },
          '2025-12-15T00:00:00Z',
        );
        expect(
          reasons(await (await ctx.probe()).postedEntries([item])),
        ).toEqual({ [item.id]: 'period_closed' });
      });
    });
  });

  it('provisioned: settled payroll → payroll_settled; created user logged in after → user_logged_in_after_import', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        name: 'E',
        scope: 'STORE',
      })) as number;
      const user = (await h.insert('users', {
        organization_id: h.a.organization_id,
        username: `emp-${uid()}`,
        first_name: 'E',
        last_name: 'P',
        password: 'x',
        last_login: naiveUtc(new Date(NOW.getTime() - HOUR)),
      })) as number;
      const employee = (await h.insert('employees', {
        organization_id: h.a.organization_id,
        user_id: user,
        employee_code: `E-${uid()}`,
        first_name: 'E',
        last_name: 'P',
        document_type: 'CC',
        document_number: `${uid()}`,
        hire_date: NOW,
        base_salary: 1,
      })) as number;
      const receipt = {
        employee_id: employee,
        user_id: user,
        user_created: true,
        store_user_created: true,
        role_ids_added: [],
      };
      const item = await ctx.item({
        entity: 'employees',
        entity_id: employee,
        action: 'provisioned',
        movement: 'employee_provision',
        receipt,
      });
      let probe = await ctx.probe();
      expect(await probe.provisioned([item])).toEqual([]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE users SET last_login = ${naiveUtc(new Date(NOW.getTime() + HOUR))}::timestamp WHERE id = ${user} AND organization_id = ${h.a.organization_id}`,
      );
      probe = await ctx.probe();
      expect(reasons(await probe.provisioned([item]))).toEqual({
        [item.id]: 'user_logged_in_after_import',
      });

      const payroll = (await h.insert('payroll_runs', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        payroll_number: `N-${uid()}`,
        period_start: NOW,
        period_end: NOW,
        status: 'paid',
        created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
      })) as number;
      await h.insert('payroll_items', {
        payroll_run_id: payroll,
        employee_id: employee,
        accounting_entity_id: entity,
        base_salary: 1,
        worked_days: 30,
        created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
      });
      probe = await ctx.probe();
      expect(await probe.provisioned([item])).toEqual([
        {
          item_id: item.id,
          reason: 'payroll_settled',
          ref: { ref_table: 'payroll_runs', ref_id: payroll },
        },
      ]);
    });
  });

  it('CxC de apertura: payment → payment_registered; collection activity → used_downstream; clean → free', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const ar = (await h.insert('accounts_receivable', {
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        customer_id: h.a.user_id,
        source_type: 'import_opening',
        original_amount: 100,
        balance: 100,
        issue_date: new Date('2026-12-01'),
        due_date: new Date('2026-12-31'),
      })) as number;
      const item = await ctx.item({
        entity: 'receivables_opening',
        entity_id: ar,
        receipt: { ar_id: ar, opening_entry_id: 1 },
      });
      expect(await (await ctx.probe()).receivablesOpening([item])).toEqual([]);
      const activity = (await h.insert('ar_collection_activities', {
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        accounts_receivable_id: ar,
        channel: 'call',
        result: 'promise',
        contacted_at: NOW,
        created_by_user_id: h.a.user_id,
      })) as number;
      expect(await (await ctx.probe()).receivablesOpening([item])).toEqual([
        {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'ar_collection_activities', ref_id: activity },
        },
      ]);
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE accounts_receivable SET paid_amount = 10 WHERE id = ${ar} AND organization_id = ${h.a.organization_id}`,
      );
      expect(
        reasons(await (await ctx.probe()).receivablesOpening([item])),
      ).toEqual({ [item.id]: 'payment_registered' });
    });
  });

  it('CxP de apertura: payment schedule → payment_registered; written_off → used_downstream; clean → free', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'Prov',
        code: `P-${uid()}`,
      })) as number;
      const ap = (await h.insert('accounts_payable', {
        organization_id: h.a.organization_id,
        store_id: h.a.store_id,
        supplier_id: supplier,
        source_type: 'import_opening',
        original_amount: 50,
        balance: 50,
        issue_date: new Date('2026-12-01'),
        due_date: new Date('2026-12-31'),
      })) as number;
      const item = await ctx.item({
        entity: 'payables_opening',
        entity_id: ap,
        receipt: { ap_id: ap, opening_entry_id: 1 },
      });
      expect(await (await ctx.probe()).payablesOpening([item])).toEqual([]);
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE accounts_payable SET status = 'written_off' WHERE id = ${ap} AND organization_id = ${h.a.organization_id}`,
      );
      expect(
        reasons(await (await ctx.probe()).payablesOpening([item])),
      ).toEqual({ [item.id]: 'used_downstream' });
      const schedule = (await h.insert('ap_payment_schedules', {
        accounts_payable_id: ap,
        scheduled_date: new Date('2026-12-20'),
        amount: 50,
      })) as number;
      expect(await (await ctx.probe()).payablesOpening([item])).toEqual([
        {
          item_id: item.id,
          reason: 'payment_registered',
          ref: { ref_table: 'ap_payment_schedules', ref_id: schedule },
        },
      ]);
      // A scheduled payment that was cancelled is no payment.
      await h.tx.$executeRaw(Prisma.sql`UPDATE ap_payment_schedules SET status = 'cancelled' WHERE id = ${schedule}`);
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE accounts_payable SET status = 'open' WHERE id = ${ap} AND organization_id = ${h.a.organization_id}`,
      );
      expect(await (await ctx.probe()).payablesOpening([item])).toEqual([]);
    });
  });

  it('CxP de apertura linked to a purchase reception (ap_reception_links) → used_downstream', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'Prov',
        code: `P-${uid()}`,
      })) as number;
      const ap = (await h.insert('accounts_payable', {
        organization_id: h.a.organization_id,
        store_id: h.a.store_id,
        supplier_id: supplier,
        source_type: 'import_opening',
        original_amount: 50,
        balance: 50,
        issue_date: new Date('2026-12-01'),
        due_date: new Date('2026-12-31'),
      })) as number;
      const item = await ctx.item({
        entity: 'payables_opening',
        entity_id: ap,
        receipt: { ap_id: ap, opening_entry_id: 1 },
      });
      // Only the payable column is under test: the reception FK is off for this row.
      await h.tx.$executeRawUnsafe(
        `SET LOCAL session_replication_role = replica`,
      );
      const link = (await h.insert('ap_reception_links', {
        accounts_payable_id: ap,
        reception_id: 2_000_000_000,
        gross_amount: 50,
      })) as number;
      await h.tx.$executeRawUnsafe(
        `SET LOCAL session_replication_role = origin`,
      );
      expect(await (await ctx.probe()).payablesOpening([item])).toEqual([
        {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'ap_reception_links', ref_id: link },
        },
      ]);
    });
  });

  it('OC en borrador, gasto, transacción bancaria, serial y habitación', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'Prov',
        code: `P-${uid()}`,
      })) as number;
      const po = (await h.insert('purchase_orders', {
        organization_id: h.a.organization_id,
        supplier_id: supplier,
        location_id: h.a.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      const poItem = await ctx.item({
        entity: 'purchase_orders',
        entity_id: po,
        movement: 'purchase',
      });
      const expense = (await h.insert('expenses', {
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        amount: 10,
        expense_date: NOW,
        state: 'pending',
      })) as number;
      const expenseItem = await ctx.item({
        entity: 'expenses',
        entity_id: expense,
        movement: 'expense',
      });
      const account = (await h.insert('bank_accounts', {
        organization_id: h.a.organization_id,
        name: 'Banco',
        account_number: '1',
        bank_name: 'B',
      })) as number;
      const bankTx = (await h.insert('bank_transactions', {
        bank_account_id: account,
        transaction_date: new Date('2026-12-10'),
        description: 'x',
        amount: 1,
        type: 'credit',
      })) as number;
      const bankItem = await ctx.item({
        entity: 'bank_statement',
        entity_id: bankTx,
        movement: 'bank_statement',
      });
      const productId = await ctx.product();
      const serial = (await h.insert('inventory_serial_numbers', {
        product_id: productId,
        serial_number: `SN-${uid()}`,
        status: 'in_stock',
      })) as number;
      const serialItem = await ctx.item({
        entity: 'serial_numbers',
        entity_id: serial,
        movement: 'serial_create',
      });
      const unitType = (await h.insert('lodging_unit_types', {
        store_id: h.a.store_id,
        product_id: productId,
        name: 'Doble',
        max_adults: 2,
        max_occupancy: 2,
      })) as number;
      const unit = (await h.insert('lodging_units', {
        store_id: h.a.store_id,
        unit_type_id: unitType,
        code: `H-${uid()}`,
      })) as number;
      const roomItem = await ctx.item({
        entity: 'rooms',
        entity_id: unit,
        movement: 'room_create',
      });

      let probe = await ctx.probe();
      expect(await probe.purchaseDrafts([poItem])).toEqual([]);
      expect(await probe.expenses([expenseItem])).toEqual([]);
      expect(await probe.bankTransactions([bankItem])).toEqual([]);
      expect(await probe.serials([serialItem])).toEqual([]);
      expect(await probe.rooms([roomItem])).toEqual([]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE purchase_orders SET status = 'approved' WHERE id = ${po} AND organization_id = ${h.a.organization_id}`,
      );
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE expenses SET state = 'paid' WHERE id = ${expense} AND store_id = ${h.a.store_id}`,
      );
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE bank_transactions SET is_reconciled = true WHERE id = ${bankTx} AND bank_account_id = ${account}`,
      );
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE inventory_serial_numbers SET status = 'sold' WHERE id = ${serial} AND product_id = ${productId}`,
      );
      const reservation = (await h.insert('lodging_reservations', {
        store_id: h.a.store_id,
        customer_id: h.a.user_id,
        reservation_number: `R-${uid()}`,
        arrival_date: new Date('2026-12-20'),
        departure_date: new Date('2026-12-22'),
      })) as number;
      const reservationRoom = (await h.insert('lodging_reservation_rooms', {
        store_id: h.a.store_id,
        reservation_id: reservation,
        unit_type_id: unitType,
        unit_id: unit,
        arrival_date: new Date('2026-12-20'),
        departure_date: new Date('2026-12-22'),
      })) as number;

      probe = await ctx.probe();
      expect(await probe.purchaseDrafts([poItem])).toEqual([
        {
          item_id: poItem.id,
          reason: 'used_downstream',
          ref: { ref_table: 'purchase_orders', ref_id: po },
        },
      ]);
      expect(await probe.expenses([expenseItem])).toEqual([
        {
          item_id: expenseItem.id,
          reason: 'payment_registered',
          ref: { ref_table: 'expenses', ref_id: expense },
        },
      ]);
      expect(await probe.bankTransactions([bankItem])).toEqual([
        {
          item_id: bankItem.id,
          reason: 'entry_reconciled',
          ref: { ref_table: 'bank_transactions', ref_id: bankTx },
        },
      ]);
      expect(await probe.serials([serialItem])).toEqual([
        {
          item_id: serialItem.id,
          reason: 'used_downstream',
          ref: { ref_table: 'inventory_serial_numbers', ref_id: serial },
        },
      ]);
      expect(await probe.rooms([roomItem])).toEqual([
        {
          item_id: roomItem.id,
          reason: 'used_downstream',
          ref: {
            ref_table: 'lodging_reservation_rooms',
            ref_id: reservationRoom,
          },
        },
      ]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE expenses SET state = 'approved' WHERE id = ${expense} AND store_id = ${h.a.store_id}`,
      );
      expect(
        reasons(await (await ctx.probe()).expenses([expenseItem])),
      ).toEqual({ [expenseItem.id]: 'used_downstream' });
      // §9.5: a cancelled expense is already undone outside.
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE expenses SET state = 'cancelled' WHERE id = ${expense} AND store_id = ${h.a.store_id}`,
      );
      expect(
        reasons(await (await ctx.probe()).expenses([expenseItem])),
      ).toEqual({ [expenseItem.id]: 'already_reverted' });
    });
  });

  it('a variant added to a foreign product: free without uses; OC draft, transfer, return or cost layer outside the run → used_downstream', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const foreignProduct = await ctx.product({ name: 'Camiseta existente' });
      const variants: Record<string, number> = {};
      for (const name of [
        'libre',
        'oc',
        'traslado',
        'devolucion',
        'capa',
        'oc_propia',
        'stock_run',
      ]) {
        variants[name] = (await h.insert('product_variants', {
          product_id: foreignProduct,
          sku: name,
        })) as number;
      }
      const targets = await Promise.all(
        Object.entries(variants).map(async ([name, variantId]) => ({
          name,
          item_id: (
            await ctx.item({
              entity: PROBE_VARIANT_ENTITY,
              entity_id: variantId,
              group_key: 'foreign',
              row_ref: `s1:${name}`,
            })
          ).id,
          variant_id: variantId,
        })),
      );
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'P',
        code: `P-${uid()}`,
      })) as number;
      const draft = (await h.insert('purchase_orders', {
        organization_id: h.a.organization_id,
        supplier_id: supplier,
        location_id: h.a.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      const poLine = (await h.insert('purchase_order_items', {
        purchase_order_id: draft,
        product_id: foreignProduct,
        product_variant_id: variants.oc,
        quantity_ordered: 1,
      })) as number;
      const transfer = (await h.insert('stock_transfers', {
        organization_id: h.a.organization_id,
        from_location_id: h.a.location_id,
        to_location_id: h.c.location_id,
      })) as number;
      const transferLine = (await h.insert('stock_transfer_items', {
        stock_transfer_id: transfer,
        product_id: foreignProduct,
        product_variant_id: variants.traslado,
        quantity: 1,
      })) as number;
      const returnOrder = (await h.insert('return_orders', {
        organization_id: h.a.organization_id,
      })) as number;
      const returnLine = (await h.insert('return_order_items', {
        return_order_id: returnOrder,
        product_id: foreignProduct,
        product_variant_id: variants.devolucion,
        quantity: 1,
      })) as number;
      const layer = (await h.insert('inventory_cost_layers', {
        organization_id: h.a.organization_id,
        product_id: foreignProduct,
        product_variant_id: variants.capa,
        location_id: h.a.location_id,
        quantity_remaining: 1,
        unit_cost: 1,
      })) as number;
      // The run's own draft PO (an item of this run) does not block.
      const ownPo = (await h.insert('purchase_orders', {
        organization_id: h.a.organization_id,
        supplier_id: supplier,
        location_id: h.a.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      await h.insert('purchase_order_items', {
        purchase_order_id: ownPo,
        product_id: foreignProduct,
        product_variant_id: variants.oc_propia,
        quantity_ordered: 1,
      });
      await ctx.item({
        entity: 'purchase_orders',
        entity_id: ownPo,
        movement: 'purchase',
      });
      // Stock loaded by the run itself also blocks: compensated to 0, never deleted.
      const runStock = (await h.insert('inventory_movements', {
        organization_id: h.a.organization_id,
        product_id: foreignProduct,
        product_variant_id: variants.stock_run,
        to_location_id: h.a.location_id,
        quantity: 3,
        movement_type: 'adjustment',
        source_module: importSourceModule(ctx.run.public_id),
      })) as number;

      const found = await (await ctx.probe()).variantReferences(targets);
      const byName = Object.fromEntries(
        targets.map((t) => [
          t.name,
          found.find((f) => f.item_id === t.item_id)?.ref ?? null,
        ]),
      );
      expect(byName).toEqual({
        libre: null,
        oc: { ref_table: 'purchase_order_items', ref_id: poLine },
        traslado: { ref_table: 'stock_transfer_items', ref_id: transferLine },
        devolucion: { ref_table: 'return_order_items', ref_id: returnLine },
        capa: { ref_table: 'inventory_cost_layers', ref_id: layer },
        oc_propia: null,
        stock_run: { ref_table: 'inventory_movements', ref_id: runStock },
      });
      expect(found.every((f) => f.reason === 'used_downstream')).toBe(true);
    });
  });

  // ─── Review fixes (u3-01 review 2) ────────────────────────────────────────

  it('«Dividir»: a part 2 partially_reverted that keeps a live stock load on the product of part 1 still blocks it (dependents and stock); once that load is compensated it does not', async () => {
    await withTwoStores(async (h) => {
      const split = '6f1e2d3c-4444-4222-8333-944455556666';
      const part1 = await context(h, h.a, {
        split_group_id: split,
        split_part: 1,
      });
      const part2 = contextFor(
        h,
        await h.createRun(h.a, {
          split_group_id: split,
          split_part: 2,
          status: 'partially_reverted',
        }),
        h.a,
      );
      const productId = await part1.product();
      const item = await part1.item({
        entity: 'products',
        entity_id: productId,
      });
      const adjustment = await part1.item({
        entity: 'inventory_adjustments',
        entity_id: productId,
        action: 'stock_set',
        movement: 'initial_stock',
        applied_at: new Date(NOW.getTime() - 2 * HOUR),
      });
      const adjustmentEffects = [
        await part1.effect(adjustment, {
          kind: 'inventory_adjustment',
          ref_table: 'inventory_adjustments',
          ref_id: 1,
          product_id: productId,
          location_id: h.a.location_id,
          qty: '5',
        }),
      ];
      // Part 2 loaded 10 units of P (its stock item is still alive) and
      // created a customer that its partial undo did revert.
      const stockItem = await part2.item({
        entity: 'inventory_adjustments',
        entity_id: productId,
        action: 'stock_set',
        movement: 'initial_stock',
      });
      await part2.item({
        entity: 'customers',
        entity_id: 1,
        revert_status: 'reverted',
      });
      const load = (await h.insert('inventory_movements', {
        organization_id: h.a.organization_id,
        product_id: productId,
        to_location_id: h.a.location_id,
        quantity: 10,
        movement_type: 'adjustment',
        created_at: naiveUtc(new Date(NOW.getTime() - HOUR)),
        source_module: importSourceModule(part2.run.public_id),
      })) as number;
      await part2.effect(stockItem, {
        kind: 'inventory_adjustment',
        ref_table: 'inventory_movements',
        ref_id: load,
        product_id: productId,
        location_id: h.a.location_id,
        qty: '10',
      });

      let probe = await part1.probe();
      expect(probe.run.partial_sibling_run_ids).toEqual([part2.run.id]);
      expect(
        await probe.createdDependents([item], PRODUCT_DEPENDENTS),
      ).toEqual([
        {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'inventory_movements', ref_id: load },
        },
      ]);
      expect(
        await probe.stockMovedAfter([adjustment], adjustmentEffects),
      ).toEqual([
        {
          item_id: adjustment.id,
          reason: 'stock_moved_after',
          ref: { ref_table: 'inventory_movements', ref_id: load },
          effect_kind: 'inventory_movement',
        },
      ]);

      // A later undo of part 2 compensates that load: it stops counting.
      const revert2 = await h.createRevert(part2.run, { status: 'completed' });
      const compensation = (await h.insert('inventory_movements', {
        organization_id: h.a.organization_id,
        product_id: productId,
        from_location_id: h.a.location_id,
        quantity: 10,
        movement_type: 'adjustment',
        created_at: naiveUtc(new Date(NOW.getTime() - HOUR / 2)),
        source_module: importRevertSourceModule(revert2),
      })) as number;
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_run_effects SET compensated_by_ref_id = ${compensation} WHERE item_id = ${stockItem.id} AND store_id = ${h.a.store_id}`,
      );
      probe = await part1.probe();
      expect(
        await probe.createdDependents([item], PRODUCT_DEPENDENTS),
      ).toEqual([]);
      expect(
        await probe.stockMovedAfter([adjustment], adjustmentEffects),
      ).toEqual([]);
    });
  });

  it('a variant added to a foreign product with a line in an OWN purchase order that is blocked (approved) → used_downstream; pending own PO → free', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const foreignProduct = await ctx.product({ name: 'Camiseta existente' });
      const variant = (await h.insert('product_variants', {
        product_id: foreignProduct,
        sku: 'M',
      })) as number;
      const variantItem = await ctx.item({
        entity: PROBE_VARIANT_ENTITY,
        entity_id: variant,
        group_key: 'foreign',
      });
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'P',
        code: `P-${uid()}`,
      })) as number;
      const order = (await h.insert('purchase_orders', {
        organization_id: h.a.organization_id,
        supplier_id: supplier,
        location_id: h.a.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      const line = (await h.insert('purchase_order_items', {
        purchase_order_id: order,
        product_id: foreignProduct,
        product_variant_id: variant,
        quantity_ordered: 1,
      })) as number;
      const orderItem = await ctx.item({
        entity: 'purchase_orders',
        entity_id: order,
        movement: 'purchase',
      });
      const target = [{ item_id: variantItem.id, variant_id: variant }];
      expect(await (await ctx.probe()).variantReferences(target)).toEqual([]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_run_items SET revert_status = 'blocked', revert_reason = 'used_downstream' WHERE id = ${orderItem.id} AND store_id = ${h.a.store_id}`,
      );
      expect(await (await ctx.probe()).variantReferences(target)).toEqual([
        {
          item_id: variantItem.id,
          reason: 'used_downstream',
          ref: { ref_table: 'purchase_order_items', ref_id: line },
        },
      ]);
    });
  });

  // ─── Review fixes (u3-01 review 4) ────────────────────────────────────────

  it('a variant with a line in an OWN purchase order whose undo FAILED (rolled back, still alive) → used_downstream; reverted → free', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const foreignProduct = await ctx.product({ name: 'Camiseta existente' });
      const variant = (await h.insert('product_variants', {
        product_id: foreignProduct,
        sku: 'M',
      })) as number;
      const variantItem = await ctx.item({
        entity: PROBE_VARIANT_ENTITY,
        entity_id: variant,
        group_key: 'foreign',
      });
      const supplier = (await h.insert('suppliers', {
        organization_id: h.a.organization_id,
        name: 'P',
        code: `P-${uid()}`,
      })) as number;
      const order = (await h.insert('purchase_orders', {
        organization_id: h.a.organization_id,
        supplier_id: supplier,
        location_id: h.a.location_id,
        order_number: `OC-${uid()}`,
        status: 'approved',
      })) as number;
      const line = (await h.insert('purchase_order_items', {
        purchase_order_id: order,
        product_id: foreignProduct,
        product_variant_id: variant,
        quantity_ordered: 1,
      })) as number;
      const orderItem = await ctx.item({
        entity: 'purchase_orders',
        entity_id: order,
        movement: 'purchase',
        revert_status: 'failed',
      });
      const target = [{ item_id: variantItem.id, variant_id: variant }];
      expect(await (await ctx.probe()).variantReferences(target)).toEqual([
        {
          item_id: variantItem.id,
          reason: 'used_downstream',
          ref: { ref_table: 'purchase_order_items', ref_id: line },
        },
      ]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${orderItem.id} AND store_id = ${h.a.store_id}`,
      );
      expect(await (await ctx.probe()).variantReferences(target)).toEqual([]);
    });
  });

  it('«Dividir»: outside inventory_movements, a row with the load mark of a partially_reverted sibling still blocks (fails closed); with the mark of the own run it does not', async () => {
    await withTwoStores(async (h) => {
      const split = '7a2b3c4d-5555-4333-8444-a55566667777';
      const part1 = await context(h, h.a, {
        split_group_id: split,
        split_part: 1,
      });
      const part2 = contextFor(
        h,
        await h.createRun(h.a, {
          split_group_id: split,
          split_part: 2,
          status: 'partially_reverted',
        }),
        h.a,
      );
      const productId = await part1.product();
      const item = await part1.item({
        entity: 'products',
        entity_id: productId,
      });
      // `sku` stands in for a future `source_module` column of a non-movement
      // table (today only inventory_movements has one).
      const marked: CreatedDependentsSpec = {
        entity_table: PRODUCTS,
        dependents: [
          {
            table: 'product_variants',
            column: 'product_id',
            tenant: 'none',
            source_module_column: 'sku',
          },
        ],
      };
      const variant = (await h.insert('product_variants', {
        product_id: productId,
        sku: importSourceModule(part2.run.public_id),
      })) as number;
      let probe = await part1.probe();
      expect(probe.run.partial_sibling_run_ids).toEqual([part2.run.id]);
      expect(await probe.createdDependents([item], marked)).toEqual([
        {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'product_variants', ref_id: variant },
        },
      ]);

      await h.tx.$executeRaw(
        Prisma.sql`UPDATE product_variants SET sku = ${importSourceModule(part1.run.public_id)} WHERE id = ${variant} AND product_id = ${productId}`,
      );
      probe = await part1.probe();
      expect(await probe.createdDependents([item], marked)).toEqual([]);
    });
  });

  it('C9 fails closed: a created item without after (or with an unreadable key) → changed_after_import', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const productId = await ctx.product();
      const noAfter = await ctx.item({
        entity: 'products',
        entity_id: productId,
        after_hash: 'x'.repeat(64),
      });
      const badKey = await ctx.item({
        entity: 'products',
        entity_id: await ctx.product(),
        after: { 'name"; --': 'Camiseta' },
        after_hash: 'y'.repeat(64),
      });
      expect(
        reasons(
          await (await ctx.probe()).changedAfterImport([noAfter, badKey], PRODUCTS),
        ),
      ).toEqual({
        [noAfter.id]: 'changed_after_import',
        [badKey.id]: 'changed_after_import',
      });
    });
  });

  it('C9 fails closed without aborting the transaction: a key that is a valid identifier but not a column (relation, @map field) → changed_after_import, and the transaction keeps working', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const productId = await ctx.product({ name: 'Camiseta' });
      const notAColumn = await ctx.item({
        entity: 'products',
        entity_id: productId,
        after: { name: 'Camiseta', product_categories: 'Ropa' },
        after_hash: computeImportAfterHash(
          { name: 'Camiseta', product_categories: 'Ropa' },
          ['name', 'product_categories'],
        ),
      });
      const otherId = await ctx.product({ name: 'Camiseta' });
      const fine = await ctx.item({
        entity: 'products',
        entity_id: otherId,
        after: { name: 'Camiseta' },
        after_hash: computeImportAfterHash({ name: 'Camiseta' }, ['name']),
      });
      const probe = await ctx.probe();
      expect(
        reasons(await probe.changedAfterImport([notAColumn, fine], PRODUCTS)),
      ).toEqual({ [notAColumn.id]: 'changed_after_import' });
      // The transaction was not aborted: the next query still runs.
      expect(
        await h.tx.products.count({ where: { id: productId } }),
      ).toBe(1);
    });
  });

  it('after_hash parity: a hash captured with the typed client (as the writer does) matches the raw read of the probe for text, decimal, enum, boolean, timestamp and json columns', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const productId = await ctx.product({
        name: 'Camiseta',
        base_price: '10.50',
        weight: '1.250',
        state: 'inactive',
        is_on_sale: true,
        online_purchase_generated_at: new Date('2026-12-01T15:30:00.000Z'),
        dimensions: { width: 10, height: 2.5, unit: 'cm' },
      });
      const columns = [
        'name',
        'base_price',
        'weight',
        'cost_price',
        'state',
        'is_on_sale',
        'online_purchase_generated_at',
        'dimensions',
      ];
      // Same read as BulkImportTargetAdapter.readColumns → computeAfterHashes.
      const select: Record<string, boolean> = { id: true };
      for (const column of columns) select[column] = true;
      const [typed] = await (
        h.tx.products as unknown as {
          findMany(args: unknown): Promise<Record<string, unknown>[]>;
        }
      ).findMany({ where: { id: productId }, select });
      const after: Record<string, unknown> = {};
      for (const column of columns) after[column] = typed[column];
      const item = await ctx.item({
        entity: 'products',
        entity_id: productId,
        after: JSON.parse(JSON.stringify(after)) as Record<string, unknown>,
        after_hash: computeImportAfterHash(after, columns),
      });
      expect(
        await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
      ).toEqual([]);
      // And a real change in any of those columns is still seen.
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE products SET dimensions = '{"width": 11, "height": 2.5, "unit": "cm"}'::jsonb WHERE id = ${productId} AND store_id = ${h.a.store_id}`,
      );
      expect(
        await (await ctx.probe()).changedAfterImport([item], PRODUCTS),
      ).toEqual([{ item_id: item.id, reason: 'changed_after_import' }]);
    });
  });

  it('provisioned: a payroll settled BEFORE applied_at does not block; one settled after does; a password reset used after → user_logged_in_after_import', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        name: 'E',
        scope: 'STORE',
      })) as number;
      const user = (await h.insert('users', {
        organization_id: h.a.organization_id,
        username: `emp-${uid()}`,
        first_name: 'E',
        last_name: 'P',
        password: 'x',
      })) as number;
      const employee = (await h.insert('employees', {
        organization_id: h.a.organization_id,
        user_id: user,
        employee_code: `E-${uid()}`,
        first_name: 'E',
        last_name: 'P',
        document_type: 'CC',
        document_number: `${uid()}`,
        hire_date: NOW,
        base_salary: 1,
      })) as number;
      const item = await ctx.item({
        entity: 'employees',
        entity_id: employee,
        action: 'provisioned',
        movement: 'employee_provision',
        receipt: {
          employee_id: employee,
          user_id: user,
          user_created: true,
          store_user_created: true,
          role_ids_added: [],
        },
      });
      const payroll = async (at: Date): Promise<number> => {
        const id = (await h.insert('payroll_runs', {
          organization_id: h.a.organization_id,
          accounting_entity_id: entity,
          payroll_number: `N-${uid()}`,
          period_start: at,
          period_end: at,
          status: 'paid',
          created_at: naiveUtc(at),
          approved_at: naiveUtc(at),
        })) as number;
        await h.insert('payroll_items', {
          payroll_run_id: id,
          employee_id: employee,
          accounting_entity_id: entity,
          base_salary: 1,
          worked_days: 30,
          created_at: naiveUtc(at),
        });
        return id;
      };
      await payroll(new Date(NOW.getTime() - 24 * HOUR));
      expect(await (await ctx.probe()).provisioned([item])).toEqual([]);

      await h.insert('password_reset_tokens', {
        user_id: user,
        token: `t-${uid()}`,
        expires_at: naiveUtc(new Date(NOW.getTime() + 24 * HOUR)),
        used: true,
        created_at: naiveUtc(new Date(NOW.getTime() + HOUR)),
      });
      expect(await (await ctx.probe()).provisioned([item])).toEqual([
        {
          item_id: item.id,
          reason: 'user_logged_in_after_import',
          ref: { ref_table: 'users', ref_id: user },
        },
      ]);

      const after = await payroll(new Date(NOW.getTime() + HOUR));
      expect(await (await ctx.probe()).provisioned([item])).toEqual([
        {
          item_id: item.id,
          reason: 'payroll_settled',
          ref: { ref_table: 'payroll_runs', ref_id: after },
        },
      ]);
    });
  });

  it('posted entry without accounting_entity_id: a presented declaration of the organization → declaration_presented (fail closed)', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        name: 'Entidad',
        scope: 'STORE',
      })) as number;
      const periodId = (await h.insert('fiscal_periods', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        name: 'P',
        start_date: new Date('2026-12-01T00:00:00Z'),
        end_date: new Date('2026-12-31T00:00:00Z'),
        status: 'open',
      })) as number;
      const entry = (await h.insert('accounting_entries', {
        organization_id: h.a.organization_id,
        fiscal_period_id: periodId,
        entry_number: `AE-${uid()}`,
        entry_date: new Date('2026-12-10T00:00:00Z'),
        status: 'posted',
      })) as number;
      const item = await ctx.item({
        entity: 'opening_balances',
        entity_id: entry,
        action: 'posted',
        movement: 'opening_balance',
      });
      const declaration = (await h.insert('tax_declaration_drafts', {
        organization_id: h.a.organization_id,
        accounting_entity_id: entity,
        declaration_type: 'vat',
        status: 'accepted',
        period_year: 2026,
        period_start: new Date('2026-11-01'),
        period_end: new Date('2026-12-31'),
      })) as number;
      expect(await (await ctx.probe()).postedEntries([item])).toEqual([
        {
          item_id: item.id,
          reason: 'declaration_presented',
          ref: { ref_table: 'tax_declaration_drafts', ref_id: declaration },
          effect_kind: 'accounting_entry',
        },
      ]);
    });
  });

  it('items of another run or store are reported not_found by outOfRun, never free', async () => {
    await withTwoStores(async (h) => {
      const ctx = await context(h);
      const other = contextFor(h, await h.createRun(h.a), h.a);
      const productId = await ctx.product();
      const own = await ctx.item({ entity: 'products', entity_id: productId });
      const foreign = await other.item({
        entity: 'products',
        entity_id: productId,
      });
      const probe = await ctx.probe();
      expect(probe.outOfRun([own, foreign])).toEqual([
        { item_id: foreign.id, reason: 'not_found' },
      ]);
    });
  });
});
