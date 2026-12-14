import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import type { ImportStagingRow } from '../contracts/imports-contract';
import type { ImportRunItemF0 as ImportRunItem } from '../contracts/imports-f0-legacy.types';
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
 * El writer (RecipesBulkImportHandler) y Prisma son falsos.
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
    expect(adapter.movements).toEqual(['create', 'update', 'upsert']);
    expect(adapter.dependsOn).toEqual(['products']);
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
      { table_id: '1', movement: 'upsert' },
    );
    expect(result.map((r) => [r.action, r.existing_id])).toEqual([
      ['update', 30],
      ['update', 31],
      ['create', null],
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
