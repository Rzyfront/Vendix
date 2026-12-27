import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import type {
  ApplyCtx,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
} from '../contracts/imports-contract';
import type { BulkImportUndoItem as ImportRunItem } from './bulk-import-target.adapter';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import {
  RecipesImportTargetAdapter,
  snapshotRecipeItems,
} from './recipes-import-target.adapter';

/**
 * T0.4 · S4, S7 (odd/tasks/importador-universal.md §2.2, §4.2, §9.1, §9.2).
 *
 * Como dueño de un restaurante que importa sus recetas en el Importador,
 * quiero que cada línea (plato + insumo) se una a su producto final y a sus
 * insumos del catálogo, que la receta existente se reconozca para reemplazar
 * sus insumos y que al deshacer vuelvan los insumos anteriores si nadie los
 * cambió, para cargar el recetario sin dañar el costeo de mis platos.
 *
 * Pasos en pantalla (cuando F1 conecte el adaptador): subir un Excel con una
 * fila por insumo → en Revisar, «Queso» repetido en la misma receta se marca
 * duplicado, pero no en las variantes M y L; al deshacer una receta
 * actualizada, sus insumos vuelven a los de antes.
 *
 * u3-07 · S12 · D2: si la receta tiene varias filas (una por insumo), deshacer
 * la restaura una vez y las demás filas se leen deshechas, no «cambió después».
 *
 * Unidad: el writer (RecipesBulkImportHandler) y Prisma son falsos.
 * Postgres: el writer real sobre el harness de dos tiendas (u3-01), siempre
 * con rollback.
 */

const delegate = () => ({
  findMany: jest.fn().mockResolvedValue([]),
  updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  count: jest.fn().mockResolvedValue(0),
  deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  createMany: jest.fn().mockResolvedValue({ count: 1 }),
});

function setup() {
  const handler = {
    entity: 'recipes',
    defaultUploadType: 'recipes',
    defaultApplyEndpoint: 'store/bulk-import/recipes/apply',
    requiredPermission: 'store:recipes:create',
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  };
  const prisma = {
    recipes: delegate(),
    recipe_items: delegate(),
    products: delegate(),
    production_orders: delegate(),
    import_staging_rows: delegate(),
    $transaction: jest.fn(),
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => unknown) =>
    fn(prisma),
  );
  const adapter = new RecipesImportTargetAdapter(
    handler as unknown as RecipesBulkImportHandler,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, prisma };
}

const row = (id: number, data: Record<string, unknown>): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
});

const item = (extra: Partial<ImportRunItem>): ImportRunItem => ({
  run_id: 1,
  store_id: 1,
  entity: 'recipes',
  entity_id: 30,
  action: 'updated',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

const STORED_ITEMS = [
  {
    component_product_id: 9,
    quantity: '0.15',
    waste_percent: '0',
    waste_mode: 'percent',
    waste_absolute: '0',
    is_optional: false,
    notes: null,
  },
  {
    component_product_id: 4,
    quantity: '1',
    waste_percent: '5',
    waste_mode: 'percent',
    waste_absolute: '0',
    is_optional: true,
    notes: 'tostado',
  },
];

describe('RecipesImportTargetAdapter — contract', () => {
  it('relates a recipe line to its final product and ingredient, loading after products', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('recipes');
    expect(adapter.requiredPermission).toBe('store:recipes:create');
    expect(adapter.movements).toEqual(['create', 'update']);
    expect(adapter.dependsOn).toEqual(['products', 'menu_items']);
    expect(
      adapter.relations.map((r) => [
        r.field,
        r.target,
        r.target_field,
        r.on_missing,
      ]),
    ).toEqual([
      ['recipe_product_sku', 'products', 'sku', 'error'],
      ['recipe_product_name', 'products', 'name', 'error'],
      ['component_sku', 'products', 'sku', 'error'],
      ['component_name', 'products', 'name', 'error'],
    ]);
    expect(adapter.fields.find((f) => f.key === 'quantity')).toMatchObject({
      required: true,
      type: 'number',
    });
  });
});

describe('RecipesImportTargetAdapter.validateRows', () => {
  it('flags an ingredient repeated in one recipe, but not across variants or ingredients', async () => {
    const { adapter } = setup();
    const result = await adapter.validateRows(
      [
        row(1, {
          recipe_product_name: 'Pizza',
          component_name: 'Queso',
          quantity: '1',
        }),
        row(2, {
          recipe_product_name: 'pizza',
          component_name: ' queso',
          quantity: '2',
        }),
        row(3, {
          recipe_product_name: 'Pizza',
          component_name: 'Harina',
          quantity: '1',
        }),
        row(4, {
          recipe_product_name: 'Pizza',
          variant_sku: 'M',
          component_name: 'Queso',
          quantity: '1',
        }),
        row(5, {
          recipe_product_name: 'Pizza',
          variant_sku: 'L',
          component_name: 'Queso',
          quantity: '1',
        }),
      ],
      { table_id: '1', movement: 'create' },
    );
    const dup = result.map((r) =>
      r.issues.some((i) => i.code === 'duplicate_in_file'),
    );
    expect(dup).toEqual([true, true, false, false, false]);
  });

  it('applies the writer line rules', async () => {
    const { adapter } = setup();
    const [bad, noProduct] = await adapter.validateRows(
      [
        row(1, {
          recipe_product_sku: 'P-1',
          component_sku: 'p-1',
          quantity: '0',
          yield_quantity: '0',
          yield_unit: 'porción*',
          waste_percent: '120',
        }),
        row(2, { component_name: 'Harina' }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(codes(bad.issues)).toEqual([
      'invalid_ingredient_quantity',
      'invalid_yield_quantity',
      'invalid_yield_unit',
      'invalid_waste_percent',
      'recipe_self_reference',
    ]);
    expect(codes(noProduct.issues)).toEqual([
      'required',
      'recipe_product_required',
    ]);
  });

  it('finds the existing recipe through its final product (and variant)', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([
      {
        id: 11,
        sku: 'PIZ',
        name: 'Pizza',
        product_variants: [{ id: 21, sku: 'PIZ-M', name: 'M' }],
      },
      { id: 12, sku: null, name: 'Sopa', product_variants: [] },
    ]);
    prisma.recipes.findMany.mockResolvedValue([
      { id: 30, product_id: 11, product_variant_id: 21 },
      { id: 31, product_id: 12, product_variant_id: null },
    ]);

    const result = await adapter.validateRows(
      [
        row(1, {
          recipe_product_sku: 'piz',
          variant_sku: 'M',
          component_name: 'Queso',
          quantity: '1',
        }),
        row(2, {
          recipe_product_name: 'Sopa',
          component_name: 'Papa',
          quantity: '1',
        }),
        row(3, {
          recipe_product_name: 'Arepa',
          component_name: 'Maíz',
          quantity: '1',
        }),
      ],
      { table_id: '1', movement: 'update' },
    );
    expect(result.map((r) => [r.action, r.existing_id])).toEqual([
      ['update', 30],
      ['update', 31],
      ['error', null],
    ]);
    // Only non-archived products of the store are read.
    expect(prisma.products.findMany.mock.calls[0][0].where.state).toEqual({
      not: 'archived',
    });

    const [missing] = await adapter.validateRows(
      [
        row(3, {
          recipe_product_name: 'Arepa',
          component_name: 'Maíz',
          quantity: '1',
        }),
      ],
      { table_id: '1', movement: 'update' },
    );
    expect(missing).toMatchObject({ status: 'error', action: 'error' });
    expect(codes(missing.issues)).toEqual(['not_found_for_update']);

    const [exists] = await adapter.validateRows(
      [
        row(2, {
          recipe_product_name: 'Sopa',
          component_name: 'Papa',
          quantity: '1',
        }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(exists).toMatchObject({
      status: 'warning',
      action: 'create',
      existing_id: 31,
    });
    expect(codes(exists.issues)).toEqual(['exists_in_store']);
  });
});

describe('RecipesImportTargetAdapter.previewTree', () => {
  const recipes = async (rows: ImportStagingRow[]) =>
    (await setup().adapter.previewTree(rows)).map((g) => [g.group_key, g.head_row_id, g.row_ids]);

  it('cada receta es un solo grupo aunque sus líneas estén separadas, y cada variante es otra', async () => {
    expect(
      await recipes([
        row(1, { recipe_product_sku: 'HAMB-01', component_sku: 'PAN' }),
        row(2, { recipe_product_name: 'Pizza', variant_sku: 'M', component_sku: 'QUESO' }),
        row(3, { recipe_product_sku: ' hamb-01 ', component_sku: 'CARNE' }),
        row(4, { recipe_product_name: 'PIZZA', variant_sku: 'L', component_sku: 'QUESO' }),
        row(5, { recipe_product_name: 'pizza', variant_sku: 'm', component_sku: 'SALSA' }),
      ]),
    ).toEqual([
      ['Hoja1!1', 1, [1, 3]],
      ['Hoja1!2', 2, [2, 5]],
      ['Hoja1!4', 4, [4]],
    ]);
  });

  it('una línea con solo el nombre va con el SKU que otra línea le da; con SKU distintos, el mismo nombre no las une', async () => {
    expect(
      await recipes([
        row(1, { recipe_product_name: 'Jugo', component_sku: 'AGUA' }),
        row(2, { recipe_product_sku: 'J-1', recipe_product_name: 'Jugo', component_sku: 'MORA' }),
        row(3, { recipe_product_sku: 'J-2', recipe_product_name: 'Jugo', component_sku: 'LULO' }),
      ]),
    ).toEqual([
      ['Hoja1!1', 1, [1, 2]],
      ['Hoja1!3', 3, [3]],
    ]);
  });

  it('una línea con error sigue en su receta pero no la encabeza; sin producto final, va sola', async () => {
    expect(
      await recipes([
        { ...row(1, { recipe_product_sku: 'HAMB-01', component_sku: 'NO-EXISTE' }), status: 'error', action: 'error' },
        row(2, { recipe_product_sku: 'HAMB-01', component_sku: 'PAN' }),
        row(3, { component_sku: 'PAN' }),
        row(4, { component_sku: 'PAN' }),
      ]),
    ).toEqual([
      ['Hoja1!2', 2, [1, 2]],
      ['Hoja1!3', 3, [3]],
      ['Hoja1!4', 4, [4]],
    ]);
  });
});

describe('RecipesImportTargetAdapter — undo of an update (ingredient lines)', () => {
  it('captures the ingredient lines as before and hashes them order-independently', async () => {
    const { adapter, prisma } = setup();
    prisma.recipes.findMany.mockResolvedValue([
      { id: 30, items: STORED_ITEMS },
    ]);
    const before = await adapter.snapshotBefore(
      [30],
      ['quantity', 'component_name'],
    );
    expect(before[30].items).toEqual(snapshotRecipeItems(STORED_ITEMS));
    expect(
      (before[30].items as { component_product_id: number }[]).map(
        (i) => i.component_product_id,
      ),
    ).toEqual([4, 9]);

    const hashes = await adapter.computeAfterHashes([30], ['quantity']);
    prisma.recipes.findMany.mockResolvedValue([
      { id: 30, items: [...STORED_ITEMS].reverse() },
    ]);
    expect((await adapter.computeAfterHashes([30], ['notes']))[30]).toBe(
      hashes[30],
    );
  });

  it('restores the previous lines while nobody changed the imported ones', async () => {
    const { adapter, prisma } = setup();
    const imported = [{ ...STORED_ITEMS[0], quantity: '0.2' }];
    const after_hash = computeImportAfterHash(
      { items: snapshotRecipeItems(imported) },
      ['items'],
    );
    prisma.recipes.findMany.mockImplementation(
      (args: { select?: { items?: unknown } }) =>
        Promise.resolve(
          args.select?.items ? [{ id: 30, items: imported }] : [{ id: 30 }],
        ),
    );

    await expect(
      adapter.revert(
        item({
          before: { items: snapshotRecipeItems(STORED_ITEMS) },
          after_hash,
        }),
      ),
    ).resolves.toEqual({ status: 'reverted' });
    expect(prisma.recipe_items.deleteMany).toHaveBeenCalledWith({
      where: { recipe_id: 30 },
    });
    expect(prisma.recipe_items.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({
        recipe_id: 30,
        component_product_id: 4,
        quantity: '1',
        is_optional: true,
        notes: 'tostado',
      }),
      expect.objectContaining({
        recipe_id: 30,
        component_product_id: 9,
        quantity: '0.15',
      }),
    ]);
  });

  it('does not restore lines changed after the import, nor without before', async () => {
    const { adapter, prisma } = setup();
    prisma.recipes.findMany.mockImplementation(
      (args: { select?: { items?: unknown } }) =>
        Promise.resolve(
          args.select?.items ? [{ id: 30, items: STORED_ITEMS }] : [{ id: 30 }],
        ),
    );
    await expect(
      adapter.revert(
        item({ before: { items: [] }, after_hash: 'otra-huella' }),
      ),
    ).resolves.toMatchObject({
      status: 'skipped',
      reason: 'changed_after_import',
    });
    await expect(
      adapter.revert(item({ before: null, after_hash: 'x' })),
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: 'window_expired',
    });
    expect(prisma.recipe_items.deleteMany).not.toHaveBeenCalled();
    expect(prisma.recipe_items.createMany).not.toHaveBeenCalled();
  });

  it('a sibling line of a recipe already restored reads as reverted, without writing', async () => {
    const { adapter, prisma } = setup();
    prisma.recipes.findMany.mockImplementation(
      (args: { select?: { items?: unknown } }) =>
        Promise.resolve(
          args.select?.items ? [{ id: 30, items: STORED_ITEMS }] : [{ id: 30 }],
        ),
    );
    await expect(
      adapter.revert(
        item({
          before: { items: snapshotRecipeItems(STORED_ITEMS) },
          after_hash: 'huella-de-lo-importado',
        }),
      ),
    ).resolves.toEqual({ status: 'reverted' });
    expect(prisma.recipe_items.deleteMany).not.toHaveBeenCalled();
    expect(prisma.recipe_items.createMany).not.toHaveBeenCalled();
  });

  it('captures after over the same ingredient lines it hashes', async () => {
    const { adapter, prisma } = setup();
    prisma.recipes.findMany.mockResolvedValue([
      { id: 30, items: STORED_ITEMS },
    ]);
    const after = await adapter.captureAfter([30], ['quantity']);
    expect(after[30]).toEqual({ items: snapshotRecipeItems(STORED_ITEMS) });
    const hashes = await adapter.computeAfterHashes([30], ['quantity']);
    expect(hashes[30]).toBe(computeImportAfterHash(after[30], ['items']));
  });

  it('does not touch a recipe of another store', async () => {
    const { adapter, prisma } = setup();
    // The store-scoped read finds nothing.
    await expect(
      adapter.revert(item({ before: { items: [] }, after_hash: 'x' })),
    ).resolves.toMatchObject({ status: 'skipped', reason: 'not_found' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('RecipesImportTargetAdapter — undo of a creation', () => {
  it('archives a created recipe, unless it was already produced', async () => {
    const { adapter, prisma } = setup();
    prisma.recipes.findMany.mockResolvedValue([{ id: 30 }]);
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.recipes.updateMany).toHaveBeenCalledWith({
      where: { id: 30 },
      data: { status: 'archived', is_active: false },
    });

    prisma.production_orders.count.mockResolvedValue(1);
    await expect(
      adapter.revert(item({ action: 'created' })),
    ).resolves.toMatchObject({
      status: 'blocked',
      message: 'Ya se usó en órdenes de producción; no se archiva.',
    });
  });
});

// ─── Postgres: contrato con filas en la base (harness de dos tiendas) ────────

describeTwoStores('RecipesImportTargetAdapter · Postgres (two stores)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  /** The real recipes writer; `RecipesService` writes what the native one does. */
  function load(h: TwoStoreHarness, store: HarnessStore) {
    const tx = h.tx;
    const replaceItems = async (
      recipeId: number,
      items: { component_product_id: number; quantity: number }[],
    ) => {
      await tx.recipe_items.deleteMany({ where: { recipe_id: recipeId } });
      await tx.recipe_items.createMany({
        data: items.map((it) => ({
          recipe_id: recipeId,
          component_product_id: it.component_product_id,
          quantity: it.quantity,
        })),
      });
    };
    const writer = new RecipesBulkImportHandler(
      {} as never,
      {
        replaceItems,
        create: (dto: { product_id: number }) =>
          tx.recipes.create({
            data: {
              store_id: store.store_id,
              product_id: dto.product_id,
              yield_quantity: 1,
              yield_unit: 'und',
              is_active: false,
            },
          }),
        update: (id: number, dto: { is_active: boolean }) =>
          tx.recipes.updateMany({
            where: { id, store_id: store.store_id },
            data: { is_active: dto.is_active },
          }),
      } as never,
      new BulkColumnMapperService(),
    );
    const adapter = new RecipesImportTargetAdapter(
      writer,
      {} as unknown as StorePrismaService,
    );
    const applyCtx = {
      tx,
      snapshot: { store_id: store.store_id },
      run_public_id: '00000000-0000-0000-0000-000000000003',
    } as unknown as ApplyCtx;
    const as = <T>(fn: () => Promise<T>) =>
      RequestContextService.runIsolated(
        {
          organization_id: store.organization_id,
          store_id: store.store_id,
          user_id: store.user_id,
          is_super_admin: false,
          is_owner: true,
          permissions: ['store:recipes:create', 'store:recipes:update'],
        } as never,
        fn,
      );
    return { adapter, as, applyCtx };
  }

  let nextItemId = 1;
  const asItem = (
    store: HarnessStore,
    entityId: number,
    action: 'created' | 'updated',
    before: Record<string, unknown> | null,
    afterHash: string | null = null,
  ): ImportRunItemV2 =>
    ({
      id: nextItemId++,
      run_id: 1,
      store_id: store.store_id,
      table_id: '1',
      row_ref: `Hoja1!${nextItemId}`,
      entity: 'recipes',
      entity_id: entityId,
      action,
      movement: action === 'created' ? 'create' : 'update',
      group_key: null,
      undo_mode: 'best_effort',
      normalized_row: null,
      before,
      after: null,
      after_hash: afterHash,
      receipt: null,
      applied_at: new Date().toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    }) as unknown as ImportRunItemV2;

  const ctxOf = (h: TwoStoreHarness): RevertCtx => ({
    tx: h.tx,
    revert_public_id: '00000000-0000-0000-0000-000000000001',
    now: new Date(),
  });

  const lines = async (h: TwoStoreHarness, recipeId: number) =>
    (
      await h.tx.recipe_items.findMany({
        where: { recipe_id: recipeId },
        select: { component_product_id: true, quantity: true },
        orderBy: { component_product_id: 'asc' },
      })
    ).map((l) => [l.component_product_id, String(l.quantity)]);

  /**
   * A recipe of `store` with one line (`cheese` x 1), updated by the writer
   * to two lines; two staging lines of the run point at it (two items).
   */
  async function loadUpdate(h: TwoStoreHarness, store: HarnessStore) {
    const loaded = load(h, store);
    const product = (await h.insert('products', {
      store_id: store.store_id,
      name: 'Pizza',
    })) as number;
    const cheese = (await h.insert('products', {
      store_id: store.store_id,
      name: 'Queso',
    })) as number;
    const ham = (await h.insert('products', {
      store_id: store.store_id,
      name: 'Jamón',
    })) as number;
    const recipeId = (await h.insert('recipes', {
      store_id: store.store_id,
      product_id: product,
      yield_quantity: 1,
      yield_unit: 'und',
    })) as number;
    await h.insert('recipe_items', {
      recipe_id: recipeId,
      component_product_id: cheese,
      quantity: 1,
    });
    const { adapter, as, applyCtx } = loaded;
    const before = await as(() =>
      adapter.snapshotBefore([recipeId], ['quantity'], applyCtx),
    );
    const [result] = await as(() =>
      adapter.applyPage(
        {} as never,
        [
          {
            row_number: 1,
            action: 'update',
            existing_id: recipeId,
            issues: [],
            data: {
              items: [
                { component_product_id: cheese, quantity: 2 },
                { component_product_id: ham, quantity: 1 },
              ],
            },
          },
        ],
        {} as never,
      ),
    );
    expect(result.status).toBe('updated');
    const hashes = await as(() =>
      adapter.computeAfterHashes([recipeId], ['quantity'], applyCtx),
    );
    const items = [1, 2].map(() =>
      asItem(store, recipeId, 'updated', before[recipeId], hashes[recipeId]),
    );
    return { recipeId, cheese, ham, items, loaded };
  }

  it('undo of an updated recipe with two lines restores its previous ingredients once', async () => {
    await withTwoStores(async (h) => {
      const { recipeId, cheese, items, loaded } = await loadUpdate(h, h.a);
      const { adapter, as } = loaded;
      await expect(
        as(() => adapter.laterActivity(items, ctxOf(h))),
      ).resolves.toEqual([]);
      const outcomes = await as(() => adapter.revert(items, [], ctxOf(h)));
      expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);
      expect(await lines(h, recipeId)).toEqual([[cheese, '1']]);
    });
  });

  it('the probe flags lines changed after the import and the undo keeps them', async () => {
    await withTwoStores(async (h) => {
      const { recipeId, cheese, ham, items, loaded } = await loadUpdate(h, h.a);
      const { adapter, as } = loaded;
      await h.tx.recipe_items.updateMany({
        where: { recipe_id: recipeId, component_product_id: ham },
        data: { quantity: 3 },
      });
      await expect(
        as(() => adapter.laterActivity([items[0]], ctxOf(h))),
      ).resolves.toEqual([
        { item_id: items[0].id, reason: 'changed_after_import' },
      ]);
      const [outcome] = await as(() =>
        adapter.revert([items[0]], [], ctxOf(h)),
      );
      expect(outcome).toMatchObject({
        status: 'blocked',
        reason: 'changed_after_import',
      });
      expect(await lines(h, recipeId)).toEqual([
        [cheese, '2'],
        [ham, '3'],
      ]);
    });
  });

  it('two stores: an item of store B is left untouched by the undo of store A', async () => {
    await withTwoStores(async (h) => {
      const { recipeId, cheese, ham, items } = await loadUpdate(h, h.b);
      const a = load(h, h.a);
      // Faulty engine: B's item stamped as an item of store A.
      const forged = {
        ...items[0],
        store_id: h.a.store_id,
      } as ImportRunItemV2;
      await expect(
        a.as(() => a.adapter.laterActivity([forged], ctxOf(h))),
      ).resolves.toEqual([{ item_id: forged.id, reason: 'not_found' }]);
      const [outcome] = await a.as(() =>
        a.adapter.revert([forged], [], ctxOf(h)),
      );
      expect(outcome).toMatchObject({
        status: 'not_applicable',
        reason: 'not_found',
      });
      expect(await lines(h, recipeId)).toEqual([
        [cheese, '2'],
        [ham, '1'],
      ]);
      // B's own capture through A's run context reads nothing of B.
      await expect(
        a.as(() =>
          a.adapter.snapshotBefore([recipeId], ['quantity'], a.applyCtx),
        ),
      ).resolves.toEqual({});
    });
  });
});
