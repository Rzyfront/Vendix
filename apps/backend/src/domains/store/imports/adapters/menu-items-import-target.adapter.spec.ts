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
import type {
  ImportRunItemF0 as ImportRunItem,
  ImportTargetHandlerF0,
} from '../contracts/imports-f0-legacy.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  DISH_PRODUCT_DEPENDENTS,
  MenuItemsImportTargetAdapter,
  type MenuItemImportBefore,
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
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  } as Record<string, ReturnType<typeof delegate>> & {
    $transaction: jest.Mock;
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
    expect(adapter.dependsOn).toEqual(['products', 'recipes']);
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

  it('loads after products and recipes (products → recetas → platos)', () => {
    const { adapter, prisma } = setup();
    const registry = new ImportTargetRegistry();
    const recipes = new RecipesImportTargetAdapter(
      {
        entity: 'recipes',
        requiredPermission: 'store:recipes:create',
      } as unknown as RecipesBulkImportHandler,
      prisma as unknown as StorePrismaService,
    );
    const products = {
      key: 'products',
      entity: 'products',
      requiredPermission: 'store:products:create',
      movements: ['create'],
      dependsOn: [],
    } as unknown as ImportTargetHandlerF0;
    registry.registerF0(adapter);
    registry.registerF0(recipes);
    registry.registerF0(products);
    expect(registry.loadOrder(['menu_items', 'recipes', 'products'])).toEqual([
      'products',
      'recipes',
      'menu_items',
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
    const { adapter } = setup();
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

describe('MenuItemsImportTargetAdapter.applyPage — before del deshacer', () => {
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
    expect(results.map((r) => [r.status, r.before])).toEqual([
      [
        'created',
        {
          dish_visibility: null,
          collateral: { menu_id: 20, section_id: 30, product_id: 500 },
        },
      ],
      // Same menu and dish, new section (the fake service hands id 30 again).
      ['created', { dish_visibility: null, collateral: { section_id: 30 } }],
    ]);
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
    expect(results.map((r) => [r.status, r.before ?? null])).toEqual([
      // Row 1 created the menu, the section and the dish, then failed.
      ['failed', null],
      // Row 2 reuses them: it now carries them, so its undo withdraws them.
      [
        'created',
        {
          dish_visibility: null,
          collateral: { menu_id: 20, section_id: 30, product_id: 500 },
        },
      ],
      // Already claimed: row 3 only reports the dish it created itself.
      ['created', { dish_visibility: null, collateral: { product_id: 500 } }],
    ]);
    expect(w.menusService.create).toHaveBeenCalledTimes(1);
    expect(w.menuSectionsService.createSection).toHaveBeenCalledTimes(1);
  });

  it('captures the visibility of an existing dish before addItem promotes it', async () => {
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
            { id: 9, is_sellable: false, available_for_ecommerce: false },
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
    expect(result).toMatchObject({
      status: 'created',
      id: 409,
      before: {
        dish_visibility: {
          product_id: 9,
          is_sellable: false,
          available_for_ecommerce: false,
        },
        collateral: null,
      },
    });
    // Existing menu and section: the writer created nothing.
    expect(result).not.toHaveProperty('collateral');
    expect(store.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [9] } },
      select: { id: true, is_sellable: true, available_for_ecommerce: true },
    });
  });

  it('a failed row gets no before', async () => {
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
    expect(result).not.toHaveProperty('before');
  });
});

// ─── Undo (F0 path, Prisma falso) ────────────────────────────────────────────

const before = (value: MenuItemImportBefore): Record<string, unknown> =>
  value as unknown as Record<string, unknown>;

describe('MenuItemsImportTargetAdapter.revert', () => {
  it('takes the dish out of its section, store-scoped through the section', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 9 },
    ]);
    prisma.menu_section_items.count.mockResolvedValue(1);
    await expect(adapter.revert(item())).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.menu_section_items.deleteMany).toHaveBeenCalledWith({
      where: { id: 70, menu_section: { store_id: 1 } },
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('puts back the visibility flags of an existing dish left on no menu', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 9 },
    ]);
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: true, available_for_ecommerce: true },
    ]);
    const outcome = await adapter.revert(
      item({
        before: before({
          dish_visibility: {
            product_id: 9,
            is_sellable: true,
            available_for_ecommerce: false,
          },
          collateral: null,
        }),
      }),
    );
    expect(outcome).toEqual({ status: 'reverted' });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 9, store_id: 1 },
      data: { available_for_ecommerce: false, updated_at: expect.any(Date) },
    });
  });

  it('keeps flags someone changed after the load, and keeps them while the dish is on another menu', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 9 },
    ]);
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: false, available_for_ecommerce: false },
    ]);
    const hidden = before({
      dish_visibility: {
        product_id: 9,
        is_sellable: false,
        available_for_ecommerce: false,
      },
      collateral: null,
    });
    const changed = await adapter.revert(item({ before: hidden }));
    expect(changed.status).toBe('reverted');
    expect(changed.message).toContain('cambió después de la importación');
    expect(prisma.products.updateMany).not.toHaveBeenCalled();

    prisma.menu_section_items.count.mockResolvedValue(1);
    prisma.products.findMany.mockResolvedValue([
      { id: 9, is_sellable: true, available_for_ecommerce: true },
    ]);
    await expect(adapter.revert(item({ before: hidden }))).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('withdraws the dish product, section and menu the row created, in reverse order', async () => {
    const { adapter, prisma } = setup();
    const calls: string[] = [];
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 500 },
    ]);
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
    const outcome = await adapter.revert(
      item({
        before: before({
          dish_visibility: null,
          collateral: { menu_id: 20, section_id: 30, product_id: 500 },
        }),
      }),
    );
    expect(outcome).toEqual({ status: 'reverted' });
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

  it('blocks without touching anything when the created dish was already used', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 500 },
    ]);
    prisma.products.findMany.mockResolvedValue([{ id: 500 }]);
    prisma.kitchen_ticket_items.findMany.mockResolvedValue([{ id: 8 }]);
    const outcome = await adapter.revert(
      item({
        before: before({
          dish_visibility: null,
          collateral: { menu_id: 20, section_id: 30, product_id: 500 },
        }),
      }),
    );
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

  it('keeps a section and a menu that hold something else', async () => {
    const { adapter, prisma } = setup();
    prisma.menu_section_items.findMany.mockResolvedValue([
      { id: 70, product_id: 9 },
    ]);
    prisma.menu_sections.findMany.mockResolvedValue([{ id: 30 }]);
    prisma.menus.findMany.mockResolvedValue([{ id: 20 }]);
    // 1st count: placements of the dish; 2nd: items left in the section.
    prisma.menu_section_items.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(2);
    prisma.menu_sections.count.mockResolvedValue(1);
    const outcome = await adapter.revert(
      item({
        before: before({
          dish_visibility: null,
          collateral: { menu_id: 20, section_id: 30 },
        }),
      }),
    );
    expect(outcome).toEqual({
      status: 'reverted',
      message:
        'La sección creada tiene otros platos; se conserva. El menú creado tiene otras secciones; se conserva.',
    });
    expect(prisma.menu_sections.deleteMany).not.toHaveBeenCalled();
    expect(prisma.menus.deleteMany).not.toHaveBeenCalled();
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

    let nextItemId = 1;
    const asItem = (
      store: HarnessStore,
      entityId: number,
      value: MenuItemImportBefore | undefined,
    ): ImportRunItemV2 =>
      ({
        id: nextItemId++,
        run_id: 1,
        store_id: store.store_id,
        organization_id: store.organization_id,
        table_id: 1,
        row_ref: `Hoja1!${nextItemId}`,
        entity: 'menu_items',
        entity_id: entityId,
        action: 'created',
        movement: 'create',
        group_key: null,
        undo_mode: 'best_effort',
        normalized_row: null,
        before: (value ?? null) as Record<string, unknown> | null,
        after: null,
        after_hash: null,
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
        expect(empanada.before?.collateral).toEqual({
          menu_id: expect.any(Number),
          section_id: expect.any(Number),
          product_id: expect.any(Number),
        });
        expect(limonada.before).toEqual({
          dish_visibility: {
            product_id: lemonade,
            is_sellable: true,
            available_for_ecommerce: false,
          },
          collateral: null,
        });
        const createdDish = empanada.before!.collateral!.product_id!;
        const menuId = empanada.before!.collateral!.menu_id!;
        const sectionId = empanada.before!.collateral!.section_id!;
        // addItem promoted the existing dish.
        expect(
          await count(
            h,
            Prisma.sql`SELECT count(*) AS n FROM products WHERE id = ${lemonade} AND available_for_ecommerce`,
          ),
        ).toBe(1);

        const items = [
          asItem(h.a, empanada.id!, empanada.before),
          asItem(h.a, limonada.id!, limonada.before),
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
        const {
          product_id: dishId,
          menu_id: menuId,
          section_id: sectionId,
        } = result.before!.collateral!;
        const recipeId = await h.insert('recipes', {
          store_id: h.a.store_id,
          product_id: dishId!,
        });
        const items = [asItem(h.a, result.id!, result.before)];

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
        const {
          menu_id: menuId,
          section_id: sectionId,
          product_id: dishId,
        } = result.before!.collateral!;
        await h.insert('menu_section_items', {
          menu_section_id: sectionId!,
          product_id: soup,
        });

        const [outcome] = await as(() =>
          adapter.revert(
            [asItem(h.a, result.id!, result.before)],
            [],
            ctxOf(h),
          ),
        );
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
        // Faulty engine: B's section item stamped as an item of store A.
        const forged = asItem(h.a, result.id!, result.before);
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
        const {
          menu_id: menuId,
          section_id: sectionId,
          product_id: dishId,
        } = result.before!.collateral!;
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
