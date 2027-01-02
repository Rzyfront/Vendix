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
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { BulkPreparedRow } from '../../bulk-import/bulk-import.types';
import { MenuItemsBulkImportHandler } from '../../bulk-import/handlers/menu-items-bulk-import.handler';
import type { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import type { ServicesBulkImportHandler } from '../../bulk-import/handlers/services-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import type { RevertCtx } from '../contracts/import-target-handler.types';
import type {
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
} from '../contracts/imports-contract';
import { MenuItemsImportTarget, RecipesImportTarget } from './bulk-import-target.handler';
import { ProductsImportTargetAdapter } from './products-import-target.adapter';
import type { BulkImportUndoItem as ImportRunItem } from './bulk-import-target.adapter';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  DISH_PRODUCT_DEPENDENTS,
  MENU_ITEM_EFFECT_TABLES,
  MenuItemsImportTargetAdapter,
  type MenuItemsImportApplyRowResult,
} from './menu-items-import-target.adapter';
import { RecipesImportTargetAdapter } from './recipes-import-target.adapter';
import { RestaurantImportTargetsRegistrar } from './restaurant-import-targets.registrar';

/**
 * u3-07 · S7, S12 · R7, D2 (odd/tasks/importador-universal.md §5.3.1, §9).
 *
 * Como dueño de un restaurante en el Importador, quiero cargar mi carta (cada
 * plato en su menú y sección, creando los platos que faltan) y poder
 * deshacerla, para que la tienda quede exactamente como estaba: sin los platos,
 * secciones ni menús que creó la importación y con la visibilidad anterior de
 * los platos que ya existían.
 *
 * Pasos en pantalla (cuando O5 encienda el importador): subir un Excel de carta
 * con «Carta nueva / Entradas / Empanada» (plato que no existe, con precio) y
 * «Carta nueva / Entradas / Limonada» (producto existente oculto de la tienda en
 * línea) → confirmar «Crear los platos que faltan» → cargar → Historial →
 * Deshacer.
 *
 * Criterios observables:
 * - Tras deshacer, «Carta nueva» y «Entradas» ya no están en Menús, «Empanada»
 *   queda archivada y «Limonada» vuelve a no verse en la tienda en línea.
 * - Si «Empanada» ya tiene una receta, un pedido o una comanda, la fila queda
 *   bloqueada («Ya se usó») y no se toca nada.
 * - Si alguien agregó otro plato a «Entradas», la sección y el menú se
 *   conservan.
 *
 * Unidad: el writer real (`MenuItemsBulkImportHandler`) con servicios falsos.
 * Postgres: harness de dos tiendas (u3-01), siempre con rollback.
 */

const delegate = () => ({
  findMany: jest.fn().mockResolvedValue([]),
  updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  count: jest.fn().mockResolvedValue(0),
  deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
});

function setup() {
  const handler = {
    entity: 'menu_items',
    defaultUploadType: 'menu_items',
    defaultApplyEndpoint: 'store/bulk-import/menu-items/apply',
    requiredPermission: 'store:menus:update',
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  };
  const prisma = {
    menus: delegate(),
    menu_sections: delegate(),
    menu_availability_windows: delegate(),
    menu_section_items: delegate(),
    products: delegate(),
    recipes: delegate(),
    import_staging_rows: delegate(),
    ...Object.fromEntries(
      DISH_PRODUCT_DEPENDENTS.map((d) => [d.model, delegate()]),
    ),
    $transaction: jest.fn(),
    // `import_run_effects` of the run (the undo reads them back by run).
    $queryRaw: jest.fn().mockResolvedValue([]),
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  } as unknown as Record<string, ReturnType<typeof delegate>> & {
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
    withoutScope: () => unknown;
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn(prisma),
  );
  const adapter = new MenuItemsImportTargetAdapter(
    handler as unknown as MenuItemsBulkImportHandler,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, prisma, handler };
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

const item = (extra: Partial<ImportRunItem> = {}): ImportRunItem => ({
  id: 900,
  run_id: 1,
  store_id: 1,
  entity: 'menu_items',
  entity_id: 70,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

const dish = (extra: Record<string, unknown>) => ({
  sku: null,
  usage_nature: 'sale',
  is_ingredient: false,
  is_sellable: true,
  lodging_unit_type: null,
  ...extra,
});

describe('MenuItemsImportTargetAdapter — contract', () => {
  it('relates a dish to its menu, section, product and recipe', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('menu_items');
    expect(adapter.requiredPermission).toBe('store:menus:update');
    expect(adapter.movements).toEqual(['create']);
    expect(adapter.dependsOn).toEqual(['products']);
    expect(
      adapter.relations.map((r) => [r.field, r.target, r.on_missing]),
    ).toEqual([
      ['menu_name', 'menus', 'ask_create'],
      ['section_name', 'menu_sections', 'ask_create'],
      ['sku', 'products', 'ask_create'],
      ['product_name', 'products', 'ask_create'],
      ['sku', 'recipes', 'leave_empty'],
      ['product_name', 'recipes', 'leave_empty'],
    ]);
  });

  it('loads between products and recipes (products → platos → recetas)', () => {
    const { adapter, prisma } = setup();
    const registry = new ImportTargetRegistry();
    const recipes = new RecipesImportTargetAdapter(
      {
        entity: 'recipes',
        requiredPermission: 'store:recipes:create',
      } as unknown as RecipesBulkImportHandler,
      prisma as unknown as StorePrismaService,
    );
    const products = new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, new BulkColumnMapperService());
    registry.register(new MenuItemsImportTarget(adapter));
    registry.register(new RecipesImportTarget(recipes));
    registry.register(products);
    expect(registry.loadOrder(['menu_items', 'recipes', 'products'])).toEqual([
      'products',
      'menu_items',
      'recipes',
    ]);
  });

  it('the registrar registers dishes, recipes, plans and stations at boot', () => {
    const registry = new ImportTargetRegistry();
    const { prisma } = setup();
    const writer = (entity: string) => ({
      entity,
      defaultUploadType: entity,
      defaultApplyEndpoint: `store/bulk-import/${entity}/apply`,
      requiredPermission: 'store:menus:update',
    });
    new RestaurantImportTargetsRegistrar(
      registry,
      prisma as unknown as StorePrismaService,
      writer('menu_items') as unknown as MenuItemsBulkImportHandler,
      writer('recipes') as unknown as RecipesBulkImportHandler,
      writer('services') as unknown as ServicesBulkImportHandler,
      new BulkColumnMapperService(),
    ).onModuleInit();
    expect(
      ['menu_items', 'recipes', 'services', 'service_stations'].map(
        (key) => registry.get(key as never)?.key,
      ),
    ).toEqual(['menu_items', 'recipes', 'services', 'service_stations']);
  });
});

describe('MenuItemsImportTargetAdapter.validateRows', () => {
  it('requires menu, section and a dish, and flags the same dish twice in a section', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 5, name: 'Sopa', sku: null, usage_nature: 'sale', is_ingredient: false, is_sellable: true, lodging_unit_type: null }]);
    const result = await adapter.validateRows(
      [
        row(1, { product_name: 'Sopa' }),
        row(2, {
          menu_name: 'Carta',
          section_name: 'Entradas',
          product_name: 'Sopa',
        }),
        row(3, {
          menu_name: 'carta',
          section_name: 'entradas ',
          product_name: 'SOPA',
        }),
        row(4, {
          menu_name: 'Carta',
          section_name: 'Fuertes',
          product_name: 'Sopa',
        }),
        row(5, {
          menu_name: 'Carta',
          section_name: 'Fuertes',
          sort_order: '-1',
        }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(codes(result[0].issues)).toEqual(['required', 'required']);
    expect(codes(result[1].issues)).toEqual(['duplicate_in_file']);
    expect(codes(result[2].issues)).toEqual(['duplicate_in_file']);
    expect(result[3]).toMatchObject({ status: 'valid', action: 'create' });
    expect(codes(result[4].issues)).toEqual([
      'dish_required',
      'invalid_sort_order',
    ]);
  });

  it('skips a dish already in that section and rejects ingredients and lodging units', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([
      dish({ id: 1, name: 'Hamburguesa', sku: 'HAMB' }),
      dish({
        id: 2,
        name: 'Harina',
        usage_nature: 'ingredient',
        is_sellable: false,
      }),
      dish({ id: 3, name: 'Cabaña', lodging_unit_type: { id: 1 } }),
      dish({ id: 4, name: 'Servilletas', usage_nature: 'internal_use' }),
    ]);
    prisma.menus.findMany.mockResolvedValue([
      {
        name: 'Carta',
        sections: [{ name: 'Fuertes', items: [{ id: 70, product_id: 1 }] }],
      },
    ]);

    const [placed, otherSection, ingredient, lodging, internalUse] =
      await adapter.validateRows(
        [
          row(1, { menu_name: 'carta', section_name: 'FUERTES', sku: 'hamb' }),
          row(2, {
            menu_name: 'Carta',
            section_name: 'Postres',
            product_name: 'Hamburguesa',
          }),
          row(3, {
            menu_name: 'Carta',
            section_name: 'Postres',
            product_name: 'Harina',
          }),
          row(4, {
            menu_name: 'Carta',
            section_name: 'Postres',
            product_name: 'Cabaña',
          }),
          row(5, {
            menu_name: 'Carta',
            section_name: 'Postres',
            product_name: 'Servilletas',
          }),
        ],
        { table_id: '1', movement: 'create' },
      );
    expect(placed).toMatchObject({
      status: 'warning',
      action: 'skip',
      existing_id: 70,
    });
    expect(codes(placed.issues)).toEqual(['already_in_section']);
    expect(otherSection).toMatchObject({
      status: 'valid',
      action: 'create',
      existing_id: null,
    });
    expect(ingredient).toMatchObject({ status: 'error', action: 'error' });
    expect(codes(ingredient.issues)).toEqual(['menu_item_not_sale_nature']);
    expect(codes(lodging.issues)).toEqual(['menu_item_lodging_forbidden']);
    // Same rule as addItem: an internal-use product is rejected up front.
    expect(internalUse).toMatchObject({ status: 'error', action: 'error' });
    expect(codes(internalUse.issues)).toEqual(['menu_item_not_sale_nature']);
    expect(internalUse.issues[0].message).toContain('uso interno');
    // Store-scoped reads only: non-archived products, the menus the rows name.
    expect(prisma.products.findMany.mock.calls[0][0].where.state).toEqual({
      not: 'archived',
    });
  });
});

// ─── Load capture (writer real, servicios falsos) ────────────────────────────

const PERMS = [
  'store:menus:update',
  'store:menus:create',
  'store:products:create',
];

function realWriter(opts: { menus?: unknown[]; products?: unknown[] } = {}) {
  const prisma = {
    menus: { findMany: jest.fn().mockResolvedValue(opts.menus ?? []) },
    products: { findMany: jest.fn().mockResolvedValue(opts.products ?? []) },
  };
  const menusService = {
    create: jest.fn(async (dto: object) => ({ id: 20, ...dto })),
  };
  const menuSectionsService = {
    createSection: jest.fn(async (_m: number, dto: object) => ({
      id: 30,
      ...dto,
    })),
    addItem: jest.fn(
      async (_m: number, _s: number, dto: { product_id: number }) => ({
        id: 400 + dto.product_id,
      }),
    ),
  };
  const productsService = {
    create: jest.fn(async (dto: object) => ({ id: 500, ...dto })),
  };
  const writer = new MenuItemsBulkImportHandler(
    prisma as never,
    menusService as never,
    menuSectionsService as never,
    productsService as never,
    new BulkColumnMapperService(),
  );
  return { writer, prisma, menusService, menuSectionsService, productsService };
}

const prepared = (
  row: number,
  data: Record<string, unknown>,
): BulkPreparedRow => ({
  row_number: row,
  action: 'create',
  issues: [],
  data: {
    menu_name: 'Carta',
    section_name: 'Fuertes',
    product_id: null,
    product_name: 'Bandeja Paisa',
    will_create_product: false,
    ...data,
  },
});

const inStore = <T>(fn: () => Promise<T>, storeId = 10): Promise<T> =>
  RequestContextService.asyncLocalStorage.run(
    {
      store_id: storeId,
      organization_id: 1,
      user_id: 7,
      permissions: PERMS,
    } as never,
    fn,
  );

/** `relation_link` effect as `applyPage` reports it. */
const link = (ref_table: string, ref_id: number) => ({
  kind: 'relation_link',
  ref_table,
  ref_id,
});

describe('MenuItemsImportTargetAdapter.applyPage — efectos del deshacer', () => {
  it('reports the menu, section and dish the row created, and nothing for the rows that reuse them', async () => {
    const w = realWriter();
    const store = {
      products: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const adapter = new MenuItemsImportTargetAdapter(
      w.writer,
      store as unknown as StorePrismaService,
    );
    const results = await inStore(() =>
      adapter.applyPage(
        {} as never,
        [
          prepared(1, {
            product_name: 'Empanada',
            will_create_product: true,
            base_price: 3000,
          }),
          prepared(2, {
            product_name: 'Empanada',
            will_create_product: true,
            base_price: 3000,
            section_name: 'Entradas',
          }),
        ],
        {} as never,
      ),
    );
    expect(results.map((r) => [r.status, r.effects])).toEqual([
      [
        'created',
        [link('menus', 20), link('menu_sections', 30), link('products', 500)],
      ],
      // Same menu and dish, new section (the fake service hands id 30 again).
      ['created', [link('menu_sections', 30)]],
    ]);
    // Nothing goes to `before`: the contract keeps it for updated rows.
    expect(results.every((r) => !('before' in r))).toBe(true);
    expect(w.productsService.create).toHaveBeenCalledTimes(1);
  });

  it('hands the records a failed row created to the next created row that reuses them', async () => {
    const w = realWriter();
    w.menuSectionsService.addItem.mockRejectedValueOnce(
      new Error('El plato ya está en la sección.'),
    );
    const store = {
      products: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const adapter = new MenuItemsImportTargetAdapter(
      w.writer,
      store as unknown as StorePrismaService,
    );
    const empanada = {
      product_name: 'Empanada',
      will_create_product: true,
      base_price: 3000,
    };
    const results = await inStore(() =>
      adapter.applyPage(
        {} as never,
        [
          prepared(1, empanada),
          prepared(2, empanada),
          prepared(3, { ...empanada, product_name: 'Arepa', sku: 'arepa' }),
        ],
        {} as never,
      ),
    );
    expect(results.map((r) => [r.status, r.effects ?? null])).toEqual([
      // Row 1 created the menu, the section and the dish, then failed.
      ['failed', null],
      // Row 2 reuses them: it now carries them, so its undo withdraws them.
      [
        'created',
        [link('menus', 20), link('menu_sections', 30), link('products', 500)],
      ],
      // Already claimed: row 3 only reports the dish it created itself.
      ['created', [link('products', 500)]],
    ]);
    expect(w.menusService.create).toHaveBeenCalledTimes(1);
    expect(w.menuSectionsService.createSection).toHaveBeenCalledTimes(1);
  });

  it('records the visibility flags addItem promotes on an existing dish', async () => {
    const w = realWriter({
      menus: [
        { id: 20, name: 'Carta', sections: [{ id: 30, name: 'Fuertes' }] },
      ],
    });
    const store = {
      products: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 9, is_sellable: true, available_for_ecommerce: false },
          ]),
      },
    };
    const adapter = new MenuItemsImportTargetAdapter(
      w.writer,
      store as unknown as StorePrismaService,
    );
    const [result] = await inStore(() =>
      adapter.applyPage(
        {} as never,
        [prepared(1, { product_id: 9 })],
        {} as never,
      ),
    );
    // Only the flag that was `false`: `addItem` never demotes.
    expect(result).toMatchObject({
      status: 'created',
      id: 409,
      effects: [link('products.available_for_ecommerce', 9)],
    });
    // Existing menu and section: the writer created nothing.
    expect(result).not.toHaveProperty('collateral');
    expect(store.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [9] } },
      select: { id: true, is_sellable: true, available_for_ecommerce: true },
    });
  });

  it('a failed row without a created one keeps the menu and the section it created, for another call of the page (u5-30)', async () => {
    const w = realWriter();
    w.menuSectionsService.addItem.mockRejectedValueOnce(new Error('dup'));
    const adapter = new MenuItemsImportTargetAdapter(w.writer, {
      products: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as StorePrismaService);
    const [result] = await inStore(() =>
      adapter.applyPage(
        {} as never,
        [prepared(1, { product_id: 9 })],
        {} as never,
      ),
    );
    expect(result.status).toBe('failed');
    expect(result.effects).toEqual([link('menu_sections', 30), link('menus', 20)]);
    expect(result).not.toHaveProperty('collateral');
  });
  it('hands what a failed row created and nobody reused to the first created row of the page', async () => {
    const w = realWriter({
      menus: [
        { id: 21, name: 'Bebidas', sections: [{ id: 31, name: 'Frías' }] },
      ],
    });
    w.menuSectionsService.addItem.mockImplementation(
      async (_m: number, _s: number, dto: { product_id: number }) => {
        if (dto.product_id === 500) throw new Error('boom');
        return { id: 400 + dto.product_id };
      },
    );
    const adapter = new MenuItemsImportTargetAdapter(w.writer, {
      products: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as StorePrismaService);
    const rows = [
      prepared(1, {
        menu_name: 'Bebidas',
        section_name: 'Frías',
        product_id: 9,
      }),
      // Creates «Carta», «Fuertes» and «Empanada», then fails.
      prepared(2, {
        product_name: 'Empanada',
        will_create_product: true,
        base_price: 3000,
      }),
    ];
    const results = await inStore(() =>
      adapter.applyPage({} as never, rows, {} as never),
    );
    expect(results.map((r) => [r.status, r.effects ?? null])).toEqual([
      [
        'created',
        [link('products', 500), link('menu_sections', 30), link('menus', 20)],
      ],
      ['failed', null],
    ]);
    expect(results[1]).not.toHaveProperty('collateral');

    // The legacy apply never asks for it: its failed rows stay as they were.
    const legacy = await inStore(() =>
      w.writer.applyPage({} as never, rows, {} as never),
    );
    expect(legacy[1]).not.toHaveProperty('collateral');
  });

  it('without created rows, what the failed ones created stays on them for the first dish of another call (u5-30)', async () => {
    const w = realWriter();
    w.menuSectionsService.addItem.mockRejectedValue(new Error('boom'));
    const adapter = new MenuItemsImportTargetAdapter(w.writer, {
      products: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as StorePrismaService);
    const [result] = await inStore(() =>
      adapter.applyPage(
        {} as never,
        [prepared(1, { product_name: 'Empanada', will_create_product: true })],
        {} as never,
      ),
    );
    expect(result.status).toBe('failed');
    expect(result.effects).toEqual([link('products', 500), link('menu_sections', 30), link('menus', 20)]);
    expect(result).not.toHaveProperty('collateral');
  });
});

// ─── Undo (F0 path, Prisma falso) ────────────────────────────────────────────

/** Section item 70 of section 30 (menu 20), holding `product_id`. */
const placed = (product_id: number) => [
  { id: 70, product_id, menu_section_id: 30, menu_section: { menu_id: 20 } },
];

/** `import_run_effects` rows (`relation_link`) as the undo reads them. */
const runEffects = (...refs: [number, string, number][]) =>
  refs.map(([item_id, ref_table, ref_id]) => ({
    item_id: String(item_id),
    ref_table,
    ref_id,
  }));

describe('MenuItemsImportTargetAdapter.revert', () => {
  it('takes the dish out of its section, store-scoped through the section', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.menu_section_items.count.mockResolvedValue(1);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.menu_section_items.deleteMany).toHaveBeenCalledWith({
      where: { id: 70, menu_section: { store_id: 1 } },
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.menu_sections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.menus.deleteMany).not.toHaveBeenCalled();
  });

  it('reads what the run created from import_run_effects, run and store explicit', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    await adapter.revert(item({ run_id: 77, store_id: 5 }));
    // The item's own records, then the ones it carries for failed rows.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    const query = prisma.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(query.sql).toContain('FROM "import_run_effects" f');
    expect(query.sql).toContain('"f"."store_id" = ');
    expect(query.values).toEqual(
      expect.arrayContaining([
        77,
        5,
        'menu_items',
        'relation_link',
        [9, 30, 20],
      ]),
    );
    // Only effects recorded by this target's items count.
    expect(query.sql).toContain('JOIN "import_run_items" i');
    expect(query.sql).toContain('"i"."store_id" = ');
  });

  it('puts back the visibility flags the run promoted on an existing dish left on no menu', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.$queryRaw.mockResolvedValue(
      runEffects([900, MENU_ITEM_EFFECT_TABLES.available_for_ecommerce, 9]),
    );
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: true, available_for_ecommerce: true },
    ]);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 9, store_id: 1 },
      data: { available_for_ecommerce: false, updated_at: expect.any(Date) },
    });
  });

  it('keeps flags someone changed after the load', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.$queryRaw.mockResolvedValue(
      runEffects(
        [900, MENU_ITEM_EFFECT_TABLES.is_sellable, 9],
        [900, MENU_ITEM_EFFECT_TABLES.available_for_ecommerce, 9],
      ),
    );
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: false, available_for_ecommerce: false },
    ]);
    const changed = await adapter.revert(item());
    expect(changed.status).toBe('reverted');
    expect(changed.message).toContain('cambió después de la importación');
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('puts the flags back when the dish stays only on menus it had before the run', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.menu_section_items.count.mockResolvedValue(1);
    prisma.$queryRaw
      .mockResolvedValueOnce(
        runEffects([900, MENU_ITEM_EFFECT_TABLES.available_for_ecommerce, 9]),
      )
      // Placements since the run started: none (the other menu predates it).
      .mockResolvedValueOnce([{ n: 0 }]);
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: true, available_for_ecommerce: true },
    ]);
    await expect(adapter.revert(item({ run_id: 77 }))).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 9, store_id: 1 },
      data: { available_for_ecommerce: false, updated_at: expect.any(Date) },
    });
    const query = prisma.$queryRaw.mock.calls[1][0] as Prisma.Sql;
    expect(query.sql).toContain('FROM "menu_section_items" msi');
    expect(query.sql).toContain('"s"."store_id" = ');
    expect(query.sql).toContain('"r"."store_id" = ');
    expect(query.values).toEqual(expect.arrayContaining([9, 77, 1]));
  });

  it('keeps the flags while the dish is on a menu placed since the run started, or when that is unknown', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.menu_section_items.count.mockResolvedValue(1);
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: true, available_for_ecommerce: true },
    ]);
    const effects = runEffects([
      900,
      MENU_ITEM_EFFECT_TABLES.available_for_ecommerce,
      9,
    ]);
    for (const since of [[{ n: 1 }], [], [{ n: 'x' }]]) {
      prisma.$queryRaw
        .mockResolvedValueOnce(effects)
        .mockResolvedValueOnce(since);
      await expect(adapter.revert(item())).resolves.toEqual({
        status: 'reverted',
      });
    }
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('withdraws the dish product, section and menu the row created, in reverse order', async () => {
    const { adapter, prisma } = setup();
    const calls: string[] = [];
    prisma.menu_section_items.findMany.mockResolvedValue(placed(500));
    prisma.$queryRaw.mockResolvedValue(
      runEffects(
        [900, 'menus', 20],
        [900, 'menu_sections', 30],
        [900, 'products', 500],
      ),
    );
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 30 }]);
    prisma.menus.findMany.mockResolvedValue([{ id: 20 }]);
    prisma.menu_section_items.deleteMany.mockImplementation(async () => {
      calls.push('item');
      return { count: 1 };
    });
    prisma.products.updateMany.mockImplementation(async () => {
      calls.push('product');
      return { count: 1 };
    });
    prisma.menu_sections.deleteMany.mockImplementation(async () => {
      calls.push('section');
      return { count: 1 };
    });
    prisma.menus.deleteMany.mockImplementation(async () => {
      calls.push('menu');
      return { count: 1 };
    });
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(calls).toEqual(['item', 'product', 'section', 'menu']);
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 500, store_id: 1, state: { not: 'archived' } },
      data: { state: 'archived', updated_at: expect.any(Date) },
    });
    expect(prisma.menu_sections.deleteMany).toHaveBeenCalledWith({
      where: { id: 30, store_id: 1 },
    });
    expect(prisma.menus.deleteMany).toHaveBeenCalledWith({
      where: { id: 20, store_id: 1 },
    });
  });

  it('undo by items: the item that empties a collateral another item recorded withdraws it', async () => {
    const { adapter, prisma } = setup();
    // Item 901 recorded the menu, the section and the dish; it was undone
    // first, while item 900 still held them. Now 900 leaves them empty.
    prisma.menu_section_items.findMany.mockResolvedValue(placed(500));
    prisma.$queryRaw.mockResolvedValue(
      runEffects(
        [901, 'menus', 20],
        [901, 'menu_sections', 30],
        [901, 'products', 500],
      ),
    );
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 30 }]);
    prisma.menus.findMany.mockResolvedValue([{ id: 20 }]);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 500, store_id: 1, state: { not: 'archived' } },
      data: { state: 'archived', updated_at: expect.any(Date) },
    });
    expect(prisma.menu_sections.deleteMany).toHaveBeenCalledWith({
      where: { id: 30, store_id: 1 },
    });
    expect(prisma.menus.deleteMany).toHaveBeenCalledWith({
      where: { id: 20, store_id: 1 },
    });
  });

  it('blocks without touching anything when the created dish was already used', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(500));
    prisma.$queryRaw.mockResolvedValue(
      runEffects(
        [900, 'menus', 20],
        [900, 'menu_sections', 30],
        [900, 'products', 500],
      ),
    );
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.kitchen_ticket_items.findMany.mockResolvedValue([{ id: 8 }]);
    const outcome = await adapter.revert(item());
    expect(outcome).toEqual({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'El plato creado ya se usó en comandas; no se deshace.',
    });
    expect(prisma.menu_section_items.deleteMany).not.toHaveBeenCalled();
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.menu_sections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.menus.deleteMany).not.toHaveBeenCalled();
  });

  it('probes store-owned dependents with the store, the others through the store’s product', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(500));
    prisma.$queryRaw.mockResolvedValue(runEffects([900, 'products', 500]));
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.bookings.findMany.mockResolvedValue([{ id: 3 }]);
    await expect(adapter.revert(item())).resolves.toMatchObject({
      status: 'blocked',
      reason: 'used_downstream',
    });
    expect(prisma.bookings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { product_id: 500, store_id: 1 } }),
    );
    expect(prisma.order_items.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { product_id: 500 } }),
    );
  });

  it('keeps a section and a menu that hold something else; only the item that recorded them says so', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.$queryRaw.mockResolvedValue(
      runEffects([900, 'menus', 20], [900, 'menu_sections', 30]),
    );
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 30 }]);
    prisma.menus.findMany.mockResolvedValue([{ id: 20 }]);
    // 1st count: placements of the dish; 2nd: items left in the section.
    prisma.menu_section_items.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    prisma.menu_sections.count.mockResolvedValue(1);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
      message:
        'La sección creada tiene otros platos; se conserva. El menú creado tiene otras secciones; se conserva.',
    });
    expect(prisma.menu_sections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.menus.deleteMany).not.toHaveBeenCalled();

    // Another item of the run (recorded by 900) keeps them silently.
    prisma.menu_section_items.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    await expect(adapter.revert(item({ id: 901 }))).resolves.toEqual({
      status: 'reverted',
    });
  });

  it('sweeps what failed rows of its page created: archives the unused dish, deletes the empty section and menu', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.menu_section_items.count.mockResolvedValue(0);
    prisma.$queryRaw.mockResolvedValue(
      runEffects(
        [900, 'products', 500],
        [900, 'menu_sections', 31],
        [900, 'menus', 21],
      ),
    );
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 31 }]);
    prisma.menus.findMany.mockResolvedValue([{ id: 21 }]);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 500, store_id: 1, state: { not: 'archived' } },
      data: { state: 'archived', updated_at: expect.any(Date) },
    });
    expect(prisma.menu_sections.deleteMany).toHaveBeenCalledWith({
      where: { id: 31, store_id: 1 },
    });
    expect(prisma.menus.deleteMany).toHaveBeenCalledWith({
      where: { id: 21, store_id: 1 },
    });
    // Only this item's records, of this target, run and store.
    const sweep = prisma.$queryRaw.mock.calls.at(-1)![0] as Prisma.Sql;
    expect(sweep.values).toEqual(
      expect.arrayContaining([1, 'menu_items', ['900']]),
    );
  });

  it('keeps a swept record that is used or holds something, without blocking the item', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue(placed(9));
    prisma.$queryRaw.mockResolvedValue(
      runEffects([900, 'products', 500], [900, 'menu_sections', 31]),
    );
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.recipes.findMany.mockResolvedValue([{ id: 3 }]);
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 31 }]);
    prisma.menu_availability_windows.count.mockResolvedValue(1);
    const outcome = await adapter.revert(item());
    expect(outcome.status).toBe('reverted');
    expect(outcome.message).toContain('fila fallida');
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.menu_sections.deleteMany).not.toHaveBeenCalled();
  });

  it('does nothing when the section item is not the store’s (or is gone)', async () => {
    const { adapter, prisma } = setup();
    await expect(adapter.revert(item())).resolves.toMatchObject({
      status: 'skipped',
      reason: 'not_found',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.menu_section_items.deleteMany).not.toHaveBeenCalled();
  });

  it('has nothing to restore for an update (the writer never updates)', () => {
    const { adapter } = setup();
    expect(adapter.movements).not.toContain('update');
    expect(adapter.trackedColumns).toEqual(['sort_order']);
  });
});

// ─── Postgres: contrato con filas en la base (harness de dos tiendas) ────────

describeTwoStores(
  'MenuItemsImportTargetAdapter · Postgres (two stores)',
  () => {
    jest.setTimeout(120_000);
    afterAll(() => closeTwoStoreHarness());

    /** Store-scoped facade over the harness tx, as `StorePrismaService` reads. */
    const scoped = (tx: Prisma.TransactionClient, store: HarnessStore) => {
      const own = (where: Record<string, unknown> = {}) => ({
        ...where,
        store_id: store.store_id,
      });
      return {
        menus: {
          findMany: (args: { where?: Record<string, unknown> } = {}) =>
            tx.menus.findMany({ ...args, where: own(args.where) } as never),
        },
        products: {
          findMany: (args: { where?: Record<string, unknown> } = {}) =>
            tx.products.findMany({ ...args, where: own(args.where) } as never),
        },
      };
    };

    /**
     * The real writer over the harness: its services do what the native ones
     * write (`MenusService.create`, `createSection`, `addItem` with its flag
     * promotion, `ProductsService.create` of a prepared dish).
     */
    function load(h: TwoStoreHarness, store: HarnessStore) {
      const tx = h.tx;
      const facade = scoped(tx, store);
      const writer = new MenuItemsBulkImportHandler(
        facade as never,
        {
          create: (dto: { name: string }) =>
            tx.menus.create({
              data: {
                store_id: store.store_id,
                name: dto.name,
                is_active: true,
              },
            }),
        } as never,
        {
          createSection: (menuId: number, dto: { name: string }) =>
            tx.menu_sections.create({
              data: {
                store_id: store.store_id,
                menu_id: menuId,
                name: dto.name,
              },
            }),
          addItem: async (
            _menuId: number,
            sectionId: number,
            dto: { product_id: number },
          ) => {
            await tx.products.updateMany({
              where: { id: dto.product_id, store_id: store.store_id },
              data: { is_sellable: true, available_for_ecommerce: true },
            });
            return tx.menu_section_items.create({
              data: { menu_section_id: sectionId, product_id: dto.product_id },
            });
          },
        } as never,
        {
          create: async (dto: { name: string; base_price: number }) => ({
            id: await h.insert('products', {
              store_id: store.store_id,
              name: dto.name,
              base_price: dto.base_price,
              state: 'active',
              is_sellable: true,
              available_for_ecommerce: true,
            }),
          }),
        } as never,
        new BulkColumnMapperService(),
      );
      const adapter = new MenuItemsImportTargetAdapter(
        writer,
        facade as unknown as StorePrismaService,
      );
      const as = <T>(fn: () => Promise<T>) =>
        RequestContextService.runIsolated(
          {
            organization_id: store.organization_id,
            store_id: store.store_id,
            user_id: store.user_id,
            is_super_admin: false,
            is_owner: true,
            permissions: PERMS,
          } as never,
          fn,
        );
      return { adapter, as };
    }

    /**
     * What the runner does with a row result (§4.6): one `import_run_items`
     * row and its `effects` in `import_run_effects`, in the same transaction.
     * The undo then reads them back from the base, as in production.
     */
    let seq = 0;
    const persist = async (
      h: TwoStoreHarness,
      run: HarnessRun,
      result: MenuItemsImportApplyRowResult,
    ): Promise<ImportRunItemV2> => {
      seq += 1;
      const appliedAt = new Date();
      const id = (await h.insert('import_run_items', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        row_ref: `s1:r${seq}`,
        entity: 'menu_items',
        entity_id: result.id!,
        action: 'created',
        movement: 'create',
        applied_at: appliedAt,
      })) as number;
      for (const effect of result.effects ?? []) {
        await h.insert('import_run_effects', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          item_id: id,
          kind: effect.kind,
          ref_table: effect.ref_table,
          ref_id: effect.ref_id,
        });
      }
      return {
        id,
        run_id: run.id,
        store_id: run.store_id,
        table_id: String(run.table_id),
        row_ref: `s1:r${seq}`,
        entity: 'menu_items',
        entity_id: result.id!,
        action: 'created',
        movement: 'create',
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
      } as unknown as ImportRunItemV2;
    };

    /** Id the row result links in `table` (`relation_link` effect). */
    const linked = (
      result: MenuItemsImportApplyRowResult,
      table: string,
    ): number => {
      const effect = result.effects?.find((e) => e.ref_table === table);
      if (!effect?.ref_id) throw new Error(`no ${table} effect`);
      return effect.ref_id;
    };

    const ctxOf = (h: TwoStoreHarness): RevertCtx => ({
      tx: h.tx,
      revert_public_id: '00000000-0000-0000-0000-000000000001',
      now: new Date(),
    });

    const count = async (h: TwoStoreHarness, sql: Prisma.Sql) =>
      Number((await h.tx.$queryRaw<{ n: bigint }[]>(sql))[0].n);

    it('create_missing_dishes: undo withdraws the dish product, the menu and the section it created and restores the flags of an existing dish', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const lemonade = (await h.insert('products', {
          store_id: h.a.store_id,
          name: 'Limonada',
          state: 'active',
          usage_nature: 'sale',
          is_sellable: true,
          available_for_ecommerce: false,
        })) as number;

        const results = await as(() =>
          adapter.applyPage(
            {} as never,
            [
              prepared(1, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_name: 'Empanada',
                will_create_product: true,
                base_price: 3000,
              }),
              prepared(2, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_id: lemonade,
                product_name: 'Limonada',
              }),
            ],
            {} as never,
          ),
        );
        expect(results.map((r) => r.status)).toEqual(['created', 'created']);
        const [empanada, limonada] = results;
        const createdDish = linked(empanada, 'products');
        const menuId = linked(empanada, 'menus');
        const sectionId = linked(empanada, 'menu_sections');
        expect(limonada.effects).toEqual([
          {
            kind: 'relation_link',
            ref_table: 'products.available_for_ecommerce',
            ref_id: lemonade,
          },
        ]);
        // addItem promoted the existing dish.
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${lemonade} AND available_for_ecommerce`,
          ),
        ).toBe(1);

        const run = await h.createRun(h.a);
        const items = [
          await persist(h, run, empanada),
          await persist(h, run, limonada),
        ];
        await expect(
          as(() => adapter.laterActivity(items, ctxOf(h))),
        ).resolves.toEqual([]);
        // The engine undoes in reverse order of the load (u3-13).
        const outcomes = await as(() =>
          adapter.revert([...items].reverse(), [], ctxOf(h)),
        );
        expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);

        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_section_items WHERE id IN (${empanada.id}, ${limonada.id})`,
          ),
        ).toBe(0);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(0);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menus WHERE id = ${menuId}`,
          ),
        ).toBe(0);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${createdDish} AND state = 'archived'`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${lemonade} AND is_sellable AND NOT available_for_ecommerce AND state = 'active'`,
          ),
        ).toBe(1);
      });
    });

    it('a created dish already in a recipe is used_downstream: laterActivity flags it and revert touches nothing', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const [result] = await as(() =>
          adapter.applyPage(
            {} as never,
            [
              prepared(1, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_name: 'Empanada',
                will_create_product: true,
                base_price: 3000,
              }),
            ],
            {} as never,
          ),
        );
        const dishId = linked(result, 'products');
        const menuId = linked(result, 'menus');
        const sectionId = linked(result, 'menu_sections');
        const recipeId = await h.insert('recipes', {
          store_id: h.a.store_id,
          product_id: dishId,
        });
        const items = [await persist(h, await h.createRun(h.a), result)];

        await expect(
          as(() => adapter.laterActivity(items, ctxOf(h))),
        ).resolves.toEqual([
          {
            item_id: items[0].id,
            reason: 'used_downstream',
            ref: { ref_table: 'recipes', ref_id: recipeId },
          },
        ]);
        const [outcome] = await as(() => adapter.revert(items, [], ctxOf(h)));
        expect(outcome).toMatchObject({
          status: 'blocked',
          reason: 'used_downstream',
        });
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_section_items WHERE id = ${result.id}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menus WHERE id = ${menuId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${dishId} AND state = 'active'`,
          ),
        ).toBe(1);
      });
    });

    /** Existing dish hidden from ecommerce, on «Bebidas / Frías» since 2020. */
    const hiddenDishOnOldMenu = async (h: TwoStoreHarness) => {
      const lemonade = (await h.insert('products', {
        store_id: h.a.store_id,
        name: 'Limonada',
        state: 'active',
        usage_nature: 'sale',
        is_sellable: true,
        available_for_ecommerce: false,
      })) as number;
      const menu = (await h.insert('menus', {
        store_id: h.a.store_id,
        name: 'Bebidas',
        is_active: true,
      })) as number;
      const section = (await h.insert('menu_sections', {
        store_id: h.a.store_id,
        menu_id: menu,
        name: 'Frías',
      })) as number;
      await h.insert('menu_section_items', {
        menu_section_id: section,
        product_id: lemonade,
        created_at: new Date('2020-01-01T00:00:00Z'),
      });
      return lemonade;
    };

    const placeLemonade = (lemonade: number) =>
      prepared(1, {
        menu_name: 'Carta nueva',
        section_name: 'Entradas',
        product_id: lemonade,
        product_name: 'Limonada',
      });

    it('puts back the flags of a dish that stays only on a menu it had before the run; another target’s effect on it is not a created dish', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const lemonade = await hiddenDishOnOldMenu(h);
        const [result] = await as(() =>
          adapter.applyPage(
            {} as never,
            [placeLemonade(lemonade)],
            {} as never,
          ),
        );
        const run = await h.createRun(h.a);
        const item = await persist(h, run, result);
        // A products item of the same run links the same product: it must not
        // make the dish look created by this target (it would be archived).
        const foreign = (await h.insert('import_run_items', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          table_id: run.table_id,
          row_ref: 's9:r1',
          entity: 'products',
          entity_id: lemonade,
          action: 'updated',
          movement: 'update',
          applied_at: new Date(),
        })) as number;
        await h.insert('import_run_effects', {
          run_id: run.id,
          store_id: run.store_id,
          organization_id: run.organization_id,
          item_id: foreign,
          kind: 'relation_link',
          ref_table: 'products',
          ref_id: lemonade,
        });

        const [outcome] = await as(() => adapter.revert([item], [], ctxOf(h)));
        expect(outcome).toMatchObject({ status: 'reverted' });
        expect(outcome).not.toHaveProperty('message');
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${lemonade} AND state = 'active' AND is_sellable AND NOT available_for_ecommerce`,
          ),
        ).toBe(1);
        // Still on its old menu, as before the run.
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_section_items WHERE product_id = ${lemonade}`,
          ),
        ).toBe(1);
      });
    });

    it('keeps the flags while the dish is on a menu placed since the run started', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const lemonade = await hiddenDishOnOldMenu(h);
        const [result] = await as(() =>
          adapter.applyPage(
            {} as never,
            [placeLemonade(lemonade)],
            {} as never,
          ),
        );
        const run = await h.createRun(h.a);
        const item = await persist(h, run, result);
        // Someone places it on another menu after the run started.
        const later = (await h.insert('menus', {
          store_id: h.a.store_id,
          name: 'Almuerzos',
          is_active: true,
        })) as number;
        const laterSection = (await h.insert('menu_sections', {
          store_id: h.a.store_id,
          menu_id: later,
          name: 'Bebidas',
        })) as number;
        await h.insert('menu_section_items', {
          menu_section_id: laterSection,
          product_id: lemonade,
        });

        const [outcome] = await as(() => adapter.revert([item], [], ctxOf(h)));
        expect(outcome.status).toBe('reverted');
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${lemonade} AND available_for_ecommerce`,
          ),
        ).toBe(1);
      });
    });

    it('keeps the section and the menu it created when someone placed another dish there', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const soup = (await h.insert('products', {
          store_id: h.a.store_id,
          name: 'Sopa',
          state: 'active',
          usage_nature: 'sale',
          is_sellable: true,
          available_for_ecommerce: true,
        })) as number;
        const [result] = await as(() =>
          adapter.applyPage(
            {} as never,
            [
              prepared(1, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_name: 'Empanada',
                will_create_product: true,
                base_price: 3000,
              }),
            ],
            {} as never,
          ),
        );
        const menuId = linked(result, 'menus');
        const sectionId = linked(result, 'menu_sections');
        const dishId = linked(result, 'products');
        await h.insert('menu_section_items', {
          menu_section_id: sectionId,
          product_id: soup,
        });
        const item = await persist(h, await h.createRun(h.a), result);

        const [outcome] = await as(() => adapter.revert([item], [], ctxOf(h)));
        expect(outcome.status).toBe('reverted');
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menus WHERE id = ${menuId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${dishId} AND state = 'archived'`,
          ),
        ).toBe(1);
      });
    });

    it('undo by items in load order: the last item withdraws the section and the menu the first one recorded', async () => {
      await withTwoStores(async (h) => {
        const { adapter, as } = load(h, h.a);
        const results = await as(() =>
          adapter.applyPage(
            {} as never,
            [
              prepared(1, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_name: 'Empanada',
                will_create_product: true,
                base_price: 3000,
              }),
              prepared(2, {
                menu_name: 'Carta nueva',
                section_name: 'Entradas',
                product_name: 'Arepa',
                sku: 'arepa',
                will_create_product: true,
                base_price: 2000,
              }),
            ],
            {} as never,
          ),
        );
        const [first, second] = results;
        const menuId = linked(first, 'menus');
        const sectionId = linked(first, 'menu_sections');
        const run = await h.createRun(h.a);
        const items = [
          await persist(h, run, first),
          await persist(h, run, second),
        ];

        // The item that recorded them goes first: they still hold «Arepa».
        const [kept] = await as(() => adapter.revert([items[0]], [], ctxOf(h)));
        expect(kept.status).toBe('reverted');
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(1);

        const [last] = await as(() => adapter.revert([items[1]], [], ctxOf(h)));
        expect(last).toMatchObject({ status: 'reverted' });
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(0);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menus WHERE id = ${menuId}`,
          ),
        ).toBe(0);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id IN (${linked(first, 'products')}, ${linked(second, 'products')}) AND state = 'archived'`,
          ),
        ).toBe(2);
      });
    });

    it('two stores: an item of store B is left untouched by the undo of store A', async () => {
      await withTwoStores(async (h) => {
        const b = load(h, h.b);
        const [result] = await b.as(() =>
          b.adapter.applyPage(
            {} as never,
            [
              prepared(1, {
                menu_name: 'Carta B',
                section_name: 'Entradas',
                product_name: 'Arepa',
                will_create_product: true,
                base_price: 2000,
              }),
            ],
            {} as never,
          ),
        );
        const a = load(h, h.a);
        // Faulty engine: B's section item and effects stamped on a run of A.
        const forged = await persist(h, await h.createRun(h.a), result);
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
        const menuId = linked(result, 'menus');
        const sectionId = linked(result, 'menu_sections');
        const dishId = linked(result, 'products');
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_section_items WHERE id = ${result.id}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menu_sections WHERE id = ${sectionId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM menus WHERE id = ${menuId}`,
          ),
        ).toBe(1);
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${dishId} AND state = 'active'`,
          ),
        ).toBe(1);
      });
    });
  },
);
