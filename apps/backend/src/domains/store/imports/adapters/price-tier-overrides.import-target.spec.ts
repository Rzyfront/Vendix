import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { PriceTiersService } from '../../price-tiers/price-tiers.service';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type ImportStagingRow,
} from '../contracts/imports-contract';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  PRICE_TIER_OVERRIDE_TRACKED_COLUMNS,
  PriceTierOverridesImportTarget,
} from './price-tier-overrides.import-target';

/**
 * u3-08 · listas de precio (overrides por producto)
 * (odd/tasks/importador-universal.md §5.3.1 «Listas de precio», H13, §9.3
 * filas `created`/`updated`; R7, R8, D2 · S7, S8, S12).
 *
 * Como dueño de una tienda en Vendix, quiero cargar mi lista de precios
 * mayorista desde un Excel en el Importador y, si me equivoco, deshacer la
 * carga para que cada producto vuelva al precio que tenía en esa lista.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → archivo con SKU,
 * Lista y Precio → Revisar (filas «Crear» y «Actualizar») → Cargar →
 * Historial → «Deshacer». Lo que se ve: tras cargar, la lista «Mayorista» de
 * cada producto muestra el precio del archivo; tras deshacer, el precio que
 * se creó desaparece y el que se cambió vuelve al anterior; si alguien cambió
 * ese precio después de la carga, la fila queda «bloqueada» y no se toca.
 *
 * The Postgres block runs the REAL writer (`PriceTiersService` with
 * `{ tx }`), the REAL probe of u3-01 and the REAL undo inside the two-store
 * harness transaction (always rolled back).
 */

const HOUR = 3600 * 1000;

const staging = (
  id: number,
  data: Record<string, unknown>,
  extra: Partial<ImportStagingRow> = {},
): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `r${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

/** Raw client double that finds nothing (parse-only checks). */
const emptyDb = () => ({ $queryRaw: jest.fn(async () => []) });

const withStore = <T>(storeId: number, organizationId: number, fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ store_id: storeId, organization_id: organizationId } as never, fn);

/** A client that fails on ANY use: proves a path never touches it. */
const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('PriceTierOverridesImportTarget · contract', () => {
  const target = new PriceTierOverridesImportTarget({} as never, {} as never);

  it('declares the §5.5 permissions and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual(IMPORT_TARGET_PERMISSIONS.price_tier_overrides.load);
    expect(target.revertPermission).toEqual(IMPORT_TARGET_PERMISSIONS.price_tier_overrides.revert);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('price_tier_overrides')).toBe(target);
  });

  it('create and update, exact undo, low impact (D13), page atomicity, after products', () => {
    expect(target.movements).toEqual(['create', 'update']);
    expect(target.undo).toBe('exact');
    expect(target.atomicity).toBe('page');
    expect(target.impact()).toBe('low');
    expect(target.dependsOn).toEqual(['products']);
    expect(target.fields.map((f) => f.key)).toEqual([
      'sku',
      'price_tier',
      ...PRICE_TIER_OVERRIDE_TRACKED_COLUMNS,
    ]);
  });
});

describe('PriceTierOverridesImportTarget · row rules', () => {
  const target = new PriceTierOverridesImportTarget(
    { withoutScope: () => emptyDb() } as never,
    {} as never,
  );
  const validate = (data: Record<string, unknown>) =>
    withStore(7, 3, () => target.validateRows([staging(1, data)], { table_id: 't1' })).then((v) => v[0]);

  it('SKU and list are required; a row without price, margin or units is an error', async () => {
    const v = await validate({ sku: '', price_tier: '' });
    expect(v.status).toBe('error');
    expect(v.issues.map((i) => [i.field, i.code])).toEqual(
      expect.arrayContaining([
        ['sku', 'required'],
        ['price_tier', 'required'],
        ['override_price', 'required'],
      ]),
    );
  });

  it('price ≥ 0 with two decimals, 0 is rejected with its reason, units ≥ 2 integer, margin ≤ 999,99', async () => {
    const negative = await validate({ sku: 'A', price_tier: 'Mayorista', override_price: -1 });
    expect(negative.issues).toEqual([expect.objectContaining({ field: 'override_price', code: 'invalid' })]);
    const decimals = await validate({ sku: 'A', price_tier: 'Mayorista', override_price: 10.123 });
    expect(decimals.issues).toEqual([expect.objectContaining({ field: 'override_price', code: 'invalid' })]);
    const zero = await validate({ sku: 'A', price_tier: 'Mayorista', override_price: 0 });
    expect(zero.issues).toEqual([
      expect.objectContaining({ field: 'override_price', code: 'invalid', message: expect.stringContaining('deja la celda vacía') }),
    ]);
    const units = await validate({ sku: 'A', price_tier: 'Mayorista', override_units_per_package: 1 });
    expect(units.issues).toEqual([expect.objectContaining({ field: 'override_units_per_package', code: 'invalid' })]);
    const margin = await validate({ sku: 'A', price_tier: 'Mayorista', override_profit_margin: 1000 });
    expect(margin.issues).toEqual([expect.objectContaining({ field: 'override_profit_margin', code: 'invalid' })]);
  });

  it('a well-formed row whose SKU is not in the store fails with not_found', async () => {
    const v = await validate({ sku: 'NO-EXISTE', price_tier: 'Mayorista', override_price: 1000 });
    expect(v).toMatchObject({ status: 'error', action: 'error' });
    expect(v.issues).toEqual([expect.objectContaining({ field: 'sku', code: 'not_found' })]);
  });

  it('without a store in the request context it fails closed', async () => {
    await expect(target.validateRows([staging(1, { sku: 'A' })], { table_id: 't1' })).rejects.toThrow(
      /needs a store/,
    );
  });

  it('excluded rows get no entry; skipped rows stay skipped', async () => {
    const out = await withStore(7, 3, () =>
      target.validateRows(
        [
          staging(1, { sku: 'A' }, { status: 'excluded' }),
          staging(2, { sku: 'A' }, { action: 'skip' }),
        ],
        { table_id: 't1' },
      ),
    );
    expect(out).toEqual([{ row_id: 2, status: 'valid', action: 'skip', existing_id: null, issues: [] }]);
  });
});

// ─── Postgres (real writer, probe and undo) ──────────────────────────────────

describeTwoStores('PriceTierOverridesImportTarget · load and undo over Postgres', () => {
  afterAll(() => closeTwoStoreHarness());

  let seq = 0;

  const product = (h: TwoStoreHarness, store: HarnessStore, sku: string, values: Record<string, unknown> = {}) =>
    h.insert('products', {
      store_id: store.store_id,
      name: `Producto ${sku}`,
      slug: `p-${process.pid}-${++seq}`,
      sku,
      base_price: '10000',
      cost_price: '6000',
      state: 'active',
      ...values,
    } as never) as Promise<number>;

  const variant = (h: TwoStoreHarness, productId: number, sku: string) =>
    h.insert('product_variants', { product_id: productId, sku, name: sku, price_override: '11000' } as never) as Promise<number>;

  const tier = (h: TwoStoreHarness, store: HarnessStore, name: string, values: Record<string, unknown> = {}) =>
    h.insert('price_tiers', {
      store_id: store.store_id,
      name,
      kind: 'customer_tier',
      is_active: true,
      discount_percentage: '0',
      ...values,
    } as never) as Promise<number>;

  const override = (
    h: TwoStoreHarness,
    productId: number,
    tierId: number,
    values: Record<string, unknown> = {},
  ) =>
    h.insert('product_price_tier_overrides', {
      product_id: productId,
      price_tier_id: tierId,
      variant_id: null,
      override_price: '9000',
      override_profit_margin: null,
      override_units_per_package: null,
      ...values,
    } as never) as Promise<number>;

  const overrideRow = async (h: TwoStoreHarness, id: number) =>
    (
      await h.tx.$queryRaw<
        { id: number; product_id: number; variant_id: number | null; override_price: string | null; override_profit_margin: string | null; override_units_per_package: number | null }[]
      >(Prisma.sql`
        SELECT id, product_id, variant_id, override_price::text AS override_price,
          override_profit_margin::text AS override_profit_margin, override_units_per_package
        FROM product_price_tier_overrides WHERE id = ${id}`)
    )[0] ?? null;

  const overridesOf = async (h: TwoStoreHarness, tierId: number) =>
    h.tx.$queryRaw<{ product_id: number; variant_id: number | null; override_price: string | null; override_units_per_package: number | null }[]>(
      Prisma.sql`
        SELECT product_id, variant_id, override_price::text AS override_price, override_units_per_package
        FROM product_price_tier_overrides WHERE price_tier_id = ${tierId}
        ORDER BY product_id, variant_id NULLS FIRST`,
    );

  const target = (h: TwoStoreHarness) =>
    new PriceTierOverridesImportTarget(
      { withoutScope: () => h.tx } as never,
      // In the tx path the writer never uses its scoped client.
      new PriceTiersService(forbidden('scoped prisma of the writer')),
    );

  const applyCtx = (h: TwoStoreHarness, store: HarnessStore, run: HarnessRun): ApplyCtx => ({
    tx: h.tx,
    run_public_id: run.public_id,
    snapshot: {
      run_id: run.id,
      public_id: run.public_id,
      store_id: store.store_id,
      organization_id: store.organization_id,
      user_id: store.user_id,
      roles: [],
      permissions: [],
      request_id: `import:${run.public_id}`,
    },
  });

  const item = async (
    h: TwoStoreHarness,
    run: HarnessRun,
    values: {
      entity_id: number;
      action: 'created' | 'updated';
      before?: Record<string, unknown> | null;
      after: Record<string, unknown>;
      after_hash: string;
    },
  ): Promise<ImportRunItem> => {
    const appliedAt = new Date(Date.now() - HOUR);
    const rowRef = `r${++seq}`;
    const movement = values.action === 'updated' ? 'update' : 'create';
    const id = (await h.insert('import_run_items', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: run.table_id,
      row_ref: rowRef,
      entity: 'price_tier_overrides',
      entity_id: values.entity_id,
      action: values.action,
      movement,
      undo_mode: 'exact',
      applied_at: appliedAt,
      before: (values.before ?? null) as never,
      after: values.after as never,
      after_hash: values.after_hash,
    })) as number;
    return {
      id,
      run_id: run.id,
      store_id: run.store_id,
      table_id: String(run.table_id),
      row_ref: rowRef,
      entity: 'price_tier_overrides',
      entity_id: values.entity_id,
      action: values.action,
      movement,
      group_key: null,
      undo_mode: 'exact',
      normalized_row: null,
      before: values.before ?? null,
      after: values.after,
      after_hash: values.after_hash,
      receipt: null,
      applied_at: appliedAt.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    };
  };

  const columns = [...PRICE_TIER_OVERRIDE_TRACKED_COLUMNS];

  /**
   * The runner's sequence for one page (u2-05): validate → before of the
   * existing overrides → applyPage in `ctx.tx` → after and after_hash → items.
   */
  const load = async (h: TwoStoreHarness, store: HarnessStore, run: HarnessRun, rows: ImportStagingRow[]) => {
    const adapter = target(h);
    const ctx = applyCtx(h, store, run);
    return withStore(store.store_id, store.organization_id, async () => {
      const validations = await adapter.validateRows(rows, { table_id: 't1' });
      const ready = rows.map((row) => {
        const v = validations.find((x) => x.row_id === row.id);
        return { ...row, action: v?.action ?? row.action, status: v?.status ?? row.status, existing_id: v?.existing_id ?? null, issues: v?.issues ?? [] };
      });
      const existingIds = ready.flatMap((r) => (r.existing_id ? [r.existing_id] : []));
      const before = await adapter.snapshotBefore(existingIds, columns, ctx);
      const results = await adapter.applyPage(ready, ctx);
      const writtenIds = results.flatMap((r) => (r.entity_id ? [r.entity_id] : []));
      const after = await adapter.captureAfter(writtenIds, columns, ctx);
      const hashes = await adapter.computeAfterHashes(writtenIds, columns, ctx);
      const items: ImportRunItem[] = [];
      for (const r of results) {
        if (r.status !== 'created' && r.status !== 'updated') continue;
        const id = r.entity_id as number;
        items.push(
          await item(h, run, {
            entity_id: id,
            action: r.status,
            before: r.status === 'updated' ? (before[id] as Record<string, unknown>) : null,
            after: after[id] as Record<string, unknown>,
            after_hash: hashes[id],
          }),
        );
      }
      return { validations, results, items };
    });
  };

  const revertCtx = (h: TwoStoreHarness) => ({ tx: h.tx, revert_public_id: 'rev', now: new Date() });

  /** Store A with a «Mayorista» list: P1 without override, P2 at 9.000 (caja x6), P3 with a variant. */
  const wholesale = async (h: TwoStoreHarness) => {
    const mayorista = await tier(h, h.a, 'Mayorista', { code: 'MAY' });
    const p1 = await product(h, h.a, `P1-${seq}`);
    const p2 = await product(h, h.a, `P2-${seq}`);
    const p3 = await product(h, h.a, `P3-${seq}`);
    const v3 = await variant(h, p3, `P3-XL-${seq}`);
    const existing = await override(h, p2, mayorista, { override_price: '9000', override_units_per_package: 6 });
    const sku = async (id: number) =>
      (await h.tx.$queryRaw<{ sku: string }[]>(Prisma.sql`SELECT sku FROM products WHERE id = ${id}`))[0].sku;
    const vsku = (await h.tx.$queryRaw<{ sku: string }[]>(Prisma.sql`SELECT sku FROM product_variants WHERE id = ${v3}`))[0].sku;
    return { mayorista, p1, p2, p3, v3, existing, sku1: await sku(p1), sku2: await sku(p2), vsku };
  };

  it('apply of a wholesale list leaves that list\'s price overrides (create, update keeping units, variant)', async () => {
    await withTwoStores(async (h) => {
      const w = await wholesale(h);
      const run = await h.createRun(h.a);
      const { validations, results } = await load(h, h.a, run, [
        staging(1, { sku: w.sku1, price_tier: 'mayorista', override_price: 12000 }),
        staging(2, { sku: w.sku2, price_tier: 'MAY', override_price: '9500' }),
        staging(3, { sku: w.vsku, price_tier: 'Mayorista', override_price: 10500 }),
      ]);

      expect(validations.map((v) => [v.row_id, v.status, v.action])).toEqual([
        [1, 'valid', 'create'],
        [2, 'valid', 'update'],
        [3, 'valid', 'create'],
      ]);
      expect(validations[1].existing_id).toBe(w.existing);
      expect(results.map((r) => [Number(r.row_id), r.status])).toEqual([
        [1, 'created'],
        [2, 'updated'],
        [3, 'created'],
      ]);
      expect(results[1].entity_id).toBe(w.existing);
      expect(await overridesOf(h, w.mayorista)).toEqual([
        { product_id: w.p1, variant_id: null, override_price: '12000.00', override_units_per_package: null },
        // An empty «Unidades por paquete» keeps the caja x6 already there.
        { product_id: w.p2, variant_id: null, override_price: '9500.00', override_units_per_package: 6 },
        { product_id: w.p3, variant_id: w.v3, override_price: '10500.00', override_units_per_package: null },
      ]);
    });
  });

  it('revert gives back the previous price: the created overrides go away, the updated one returns to 9.000 — writing only through ctx.tx', async () => {
    await withTwoStores(async (h) => {
      const w = await wholesale(h);
      const run = await h.createRun(h.a);
      const { items } = await load(h, h.a, run, [
        staging(1, { sku: w.sku1, price_tier: 'Mayorista', override_price: 12000 }),
        staging(2, { sku: w.sku2, price_tier: 'Mayorista', override_price: 9500, override_units_per_package: 12 }),
      ]);
      const created = items.find((i) => i.action === 'created') as ImportRunItem;
      const updated = items.find((i) => i.action === 'updated') as ImportRunItem;
      expect(updated.before).toEqual({ override_price: '9000', override_profit_margin: null, override_units_per_package: 6 });

      // Neither the adapter's nor the writer's scoped client may be used by
      // the undo: every read and write goes through ctx.tx.
      const writer = new PriceTiersService(forbidden('scoped prisma of the writer'));
      const remove = jest.spyOn(writer, 'removeProductOverride');
      const undo = new PriceTierOverridesImportTarget(forbidden('scoped prisma of the adapter'), writer);
      const ctx = revertCtx(h);

      expect(await undo.laterActivity(items, ctx)).toEqual([]);
      // Outside any request context: the undo runs the writer with the run's store.
      const outcomes = await undo.revert(items, [], ctx);

      expect(outcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ item_id: created.id, status: 'reverted', message_key: 'imports.revert.price_tier_overrides.removed' }),
          expect.objectContaining({ item_id: updated.id, status: 'reverted', message_key: 'imports.revert.price_tier_overrides.restored' }),
        ]),
      );
      expect(remove).toHaveBeenCalledWith(w.p1, w.mayorista, undefined, { tx: h.tx });
      expect(await overrideRow(h, created.entity_id as number)).toBeNull();
      expect(await overridesOf(h, w.mayorista)).toEqual([
        { product_id: w.p2, variant_id: null, override_price: '9000.00', override_units_per_package: 6 },
      ]);
    });
  });

  it('laterActivity with an override changed after the import returns changed_after_import, and revert leaves it untouched', async () => {
    await withTwoStores(async (h) => {
      const w = await wholesale(h);
      const run = await h.createRun(h.a);
      const { items } = await load(h, h.a, run, [
        staging(1, { sku: w.sku1, price_tier: 'Mayorista', override_price: 12000 }),
        staging(2, { sku: w.sku2, price_tier: 'Mayorista', override_price: 9500 }),
      ]);
      // Someone changes both prices in the price-list screen after the load.
      await h.tx.$executeRaw(Prisma.sql`
        UPDATE product_price_tier_overrides SET override_price = 13000
        WHERE price_tier_id = ${w.mayorista}`);

      const ctx = revertCtx(h);
      const adapter = target(h);
      const later = await adapter.laterActivity(items, ctx);
      expect(later.map((l) => [l.item_id, l.reason]).sort()).toEqual(
        items.map((i) => [i.id, 'changed_after_import']).sort(),
      );

      const outcomes = await adapter.revert(items, [], ctx);
      expect(outcomes.map((o) => o.status)).toEqual(['blocked', 'blocked']);
      expect(outcomes.every((o) => o.reason === 'changed_after_import')).toBe(true);
      expect((await overridesOf(h, w.mayorista)).map((o) => o.override_price)).toEqual(['13000.00', '13000.00']);
    });
  });

  it('an override of another store is never deleted (probe, undo and writer)', async () => {
    await withTwoStores(async (h) => {
      const tierB = await tier(h, h.b, 'Mayorista');
      const productB = await product(h, h.b, `B-${++seq}`);
      const overrideB = await override(h, productB, tierB, { override_price: '7000' });
      const run = await h.createRun(h.a);
      const adapter = target(h);
      const ctx = applyCtx(h, h.a, run);
      // An item of store A's run pointing at B's override id (a wrong id).
      const after = (await adapter.captureAfter([overrideB], columns, { ...ctx, snapshot: { ...ctx.snapshot, store_id: h.b.store_id } }))[overrideB] as Record<string, unknown>;
      const hash = (await adapter.computeAfterHashes([overrideB], columns, { ...ctx, snapshot: { ...ctx.snapshot, store_id: h.b.store_id } }))[overrideB];
      const it = await item(h, run, { entity_id: overrideB, action: 'created', after, after_hash: hash });

      expect(await adapter.laterActivity([it], revertCtx(h))).toEqual([{ item_id: it.id, reason: 'not_found' }]);
      const [outcome] = await adapter.revert([it], [], revertCtx(h));
      expect(outcome).toMatchObject({ item_id: it.id, status: 'not_applicable', reason: 'not_found' });

      // The writer with store A's context and B's keys deletes nothing.
      const writer = new PriceTiersService(forbidden('scoped prisma of the writer'));
      await expect(
        withStore(h.a.store_id, h.a.organization_id, () =>
          writer.removeProductOverride(productB, tierB, undefined, { tx: h.tx }),
        ),
      ).resolves.toEqual({ deleted: false });
      expect(await overrideRow(h, overrideB)).toMatchObject({ id: overrideB, override_price: '7000.00' });
      // And store A's snapshot never reads B's override.
      expect(await adapter.captureAfter([overrideB], columns, ctx)).toEqual({});
    });
  });

  it('validation only sees the store: lists and SKUs of another store are not found; repeated key, inactive list, sale unit on variants and movement mismatch', async () => {
    await withTwoStores(async (h) => {
      const w = await wholesale(h);
      await tier(h, h.b, 'Solo en B');
      const skuB = `SKU-B-${++seq}`;
      await product(h, h.b, skuB);
      await tier(h, h.a, 'Vieja', { is_active: false });
      await tier(h, h.a, 'Caja', { kind: 'sale_unit', units_per_package: 6 });
      const noCostSku = `SIN-COSTO-${++seq}`;
      await product(h, h.a, noCostSku, { cost_price: null });
      const adapter = target(h);

      const out = await withStore(h.a.store_id, h.a.organization_id, () =>
        adapter.validateRows(
          [
            staging(1, { sku: w.sku1, price_tier: 'Solo en B', override_price: 1000 }),
            staging(2, { sku: skuB, price_tier: 'Mayorista', override_price: 1000 }),
            staging(3, { sku: w.sku1, price_tier: 'Mayorista', override_price: 1000 }),
            staging(4, { sku: w.sku1, price_tier: 'MAY', override_price: 1100 }),
            staging(5, { sku: w.sku1, price_tier: 'Vieja', override_price: 1000 }),
            staging(6, { sku: w.vsku, price_tier: 'Caja', override_price: 1000 }),
            // Margin alone: fine with a cost, an error without one.
            staging(7, { sku: w.sku2, price_tier: 'Mayorista', override_profit_margin: 25 }),
            staging(8, { sku: noCostSku, price_tier: 'Mayorista', override_profit_margin: 25 }),
          ],
          { table_id: 't1' },
        ),
      );
      const codes = Object.fromEntries(out.map((v) => [v.row_id, v.issues.map((i) => i.code)]));
      expect(codes).toEqual({
        1: ['not_found'],
        2: ['not_found'],
        3: [],
        4: ['duplicate_in_file'],
        5: ['inactive'],
        6: ['variants_exclusive'],
        7: [],
        8: ['margin_without_cost'],
      });

      const byMovement = await withStore(h.a.store_id, h.a.organization_id, async () => ({
        create: await adapter.validateRows([staging(1, { sku: w.sku2, price_tier: 'Mayorista', override_price: 1 })], { table_id: 't1', movement: 'create' }),
        update: await adapter.validateRows([staging(1, { sku: w.sku1, price_tier: 'Mayorista', override_price: 1 })], { table_id: 't1', movement: 'update' }),
      }));
      expect(byMovement.create[0].issues.map((i) => i.code)).toEqual(['exists_in_store']);
      expect(byMovement.update[0].issues.map((i) => i.code)).toEqual(['not_found_for_update']);
    });
  });

  it('applyPage refuses a request context of another store and re-checks existence (changed since preview)', async () => {
    await withTwoStores(async (h) => {
      const w = await wholesale(h);
      const run = await h.createRun(h.a);
      const adapter = target(h);
      const ctx = applyCtx(h, h.a, run);

      await expect(
        withStore(h.b.store_id, h.b.organization_id, () =>
          adapter.applyPage([staging(1, { sku: w.sku1, price_tier: 'Mayorista', override_price: 1000 })], ctx),
        ),
      ).rejects.toThrow(/is not the run store/);

      // Preview said «create», but P2 already has a price in the list.
      const [result] = await withStore(h.a.store_id, h.a.organization_id, () =>
        adapter.applyPage([staging(1, { sku: w.sku2, price_tier: 'Mayorista', override_price: 1000 }, { action: 'create' })], ctx),
      );
      expect(result).toMatchObject({ status: 'error', error: { code: 'changed_since_preview' } });
      expect((await overrideRow(h, w.existing))?.override_price).toBe('9000.00');
    });
  });
});
