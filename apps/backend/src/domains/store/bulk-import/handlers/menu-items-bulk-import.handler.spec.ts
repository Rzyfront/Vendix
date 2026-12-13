import { RequestContextService } from '@common/context/request-context.service';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { MenuItemsBulkImportHandler } from './menu-items-bulk-import.handler';

// applyPage results are pinned on the keys the legacy path returns today, with
// their exact values. Keys added later (the approved plan lets u3-04 and u3-07
// return extra ids, additively) are ignored here; any legacy key that changes
// value, disappears or appears where it did not before still fails.
const LEGACY_APPLY_KEYS = ['row', 'status', 'id', 'label', 'code', 'message'] as const;
function legacyApplyView(results: any[]): Record<string, unknown>[] {
  return results.map((r) =>
    Object.fromEntries(
      LEGACY_APPLY_KEYS.filter((k) => k in r).map((k) => [k, r[k]]),
    ),
  );
}

// Writes of this writer: menusService.create, menuSectionsService.createSection/addItem
// and productsService.create (new dishes). Side records (recipes, categories,
// stations) are NOT created by this handler today: it has no dependency on those
// services at all, so there is nothing to call (build() does not even inject them).

const ALL = ['store:menus:update', 'store:menus:create', 'store:products:create'];

function product(over: Record<string, unknown> = {}): any {
  return {
    id: 1,
    name: 'Bandeja Paisa',
    sku: 'BP-1',
    usage_nature: 'sale',
    is_ingredient: false,
    is_sellable: true,
    lodging_unit_type: null,
    ...over,
  };
}

function build(opts: { menus?: any[]; products?: any[] } = {}) {
  const prisma = {
    menus: { findMany: jest.fn().mockResolvedValue(opts.menus ?? []) },
    products: { findMany: jest.fn().mockResolvedValue(opts.products ?? []) },
  };
  const menusService = { create: jest.fn(async (dto: any) => ({ id: 20, ...dto })) };
  const menuSectionsService = {
    createSection: jest.fn(async (_m: number, dto: any) => ({ id: 30, ...dto })),
    addItem: jest.fn(async (_m: number, _s: number, dto: any) => ({ id: 400 + dto.product_id })),
  };
  const productsService = { create: jest.fn(async (dto: any) => ({ id: 500, ...dto })) };
  const handler = new MenuItemsBulkImportHandler(
    prisma as any,
    menusService as any,
    menuSectionsService as any,
    productsService as any,
    new BulkColumnMapperService(),
  );
  return { handler, prisma, menusService, menuSectionsService, productsService };
}

function ctx(
  rows: Array<Record<string, string>>,
  input: Record<string, unknown> = { uniqueness_rule: 'reject' },
  permissions: string[] = ALL,
): any {
  return {
    store_id: 10,
    organization_id: 1,
    user_id: 7,
    permissions,
    raw_rows: rows.map((mapped, i) => ({ row_number: i + 1, raw: mapped, mapped })),
    headers: Object.keys(rows[0] ?? {}),
    mapped_columns: [],
    unmapped_with_data: [],
    missing_required: [],
    untrusted_warnings: [],
    input,
  };
}

function inContext<T>(fn: () => Promise<T>, permissions: string[] = ALL): Promise<T> {
  return RequestContextService.asyncLocalStorage.run(
    { store_id: 10, organization_id: 1, user_id: 7, permissions } as any,
    fn,
  );
}

function prepared(row: number, data: Record<string, unknown>): any {
  return {
    row_number: row,
    action: 'create',
    issues: [],
    data: {
      menu_name: 'Carta',
      section_name: 'Fuertes',
      product_id: 1,
      product_name: 'Bandeja Paisa',
      will_create_product: false,
      ...data,
    },
  };
}

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MenuItemsBulkImportHandler: happy path', () => {
  it('dryRun: an existing dish by SKU or name -> create row with the exact data and no issues', async () => {
    const { handler, prisma } = build({
      products: [product(), product({ id: 2, name: 'Sancocho', sku: null })],
    });
    const out = await handler.dryRun(
      ctx([
        { menu_name: 'Carta', section_name: 'Fuertes', sku: 'bp-1', sort_order: '3', description: ' rico ' },
        { menu_name: 'Carta', section_name: 'Fuertes', product_name: 'SANCOCHO' },
      ]),
    );

    expect(prisma.menus.findMany).toHaveBeenCalledWith({
      include: { sections: { include: { items: { select: { product_id: true } } } } },
    });
    expect(prisma.products.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { state: { not: 'archived' } } }),
    );
    expect(out.issues).toEqual([]);
    expect(out.duplicates).toEqual([]);
    expect(out.pending_decisions).toEqual([]);
    expect(out.rows).toEqual([
      {
        row_number: 1,
        action: 'create',
        issues: [],
        data: {
          menu_name: 'Carta',
          section_name: 'Fuertes',
          product_id: 1,
          product_name: 'Bandeja Paisa',
          sku: 'bp-1', // el SKU se conserva tal como viene en el archivo
          base_price: undefined,
          cost_price: undefined,
          description: 'rico',
          sort_order: 3,
          will_create_product: false,
        },
      },
      {
        row_number: 2,
        action: 'create',
        issues: [],
        data: {
          menu_name: 'Carta',
          section_name: 'Fuertes',
          product_id: 2,
          product_name: 'SANCOCHO',
          sku: undefined,
          base_price: undefined,
          cost_price: undefined,
          description: undefined,
          sort_order: undefined,
          will_create_product: false,
        },
      },
    ]);
  });

  it('dryRun: uses default_menu_name/default_section_name when the row does not bring them', async () => {
    const { handler } = build({ products: [product()] });
    const out = await handler.dryRun(
      ctx([{ product_name: 'Bandeja Paisa' }], {
        uniqueness_rule: 'reject',
        default_menu_name: 'Carta',
        default_section_name: 'Fuertes',
      }),
    );
    expect(out.rows[0].action).toBe('create');
    expect(out.rows[0].data).toMatchObject({ menu_name: 'Carta', section_name: 'Fuertes' });
  });

  it('dryRun: create_missing_dishes with price and permission sets will_create_product', async () => {
    const { handler } = build();
    const out = await handler.dryRun(
      ctx([{ menu_name: 'Carta', section_name: 'Postres', product_name: 'Flan', base_price: '8.500', cost_price: '3000' }], {
        uniqueness_rule: 'reject',
        create_missing_dishes: true,
      }),
    );
    expect(out.rows[0].action).toBe('create');
    expect(out.rows[0].data).toMatchObject({
      product_id: null,
      product_name: 'Flan',
      base_price: 8500,
      cost_price: 3000,
      will_create_product: true,
    });
  });

  it('applyPage: creates the menu and section and links the dish; returns created with id and label', async () => {
    const { handler, menusService, menuSectionsService, productsService, prisma } = build();
    const out = await inContext(() =>
      handler.applyPage({} as any, [prepared(1, { sort_order: 2 })], {} as any),
    );

    expect(prisma.menus.findMany).toHaveBeenCalledWith({ include: { sections: true } });
    expect(menusService.create).toHaveBeenCalledWith({ name: 'Carta', is_active: true });
    expect(menuSectionsService.createSection).toHaveBeenCalledWith(20, { name: 'Fuertes' });
    expect(menuSectionsService.addItem).toHaveBeenCalledWith(20, 30, { product_id: 1, sort_order: 2 });
    expect(productsService.create).not.toHaveBeenCalled();
    expect(legacyApplyView(out)).toEqual([
      { row: 1, status: 'created', id: 401, label: 'Carta / Fuertes / Bandeja Paisa' },
    ]);
  });

  it('applyPage: reuses the existing menu and section (does not create them) by case-insensitive name', async () => {
    const { handler, menusService, menuSectionsService } = build({
      menus: [{ id: 7, name: 'CARTA', sections: [{ id: 8, name: 'fuertes' }] }],
    });
    await inContext(() => handler.applyPage({} as any, [prepared(1, {})], {} as any));
    expect(menusService.create).not.toHaveBeenCalled();
    expect(menuSectionsService.createSection).not.toHaveBeenCalled();
    expect(menuSectionsService.addItem).toHaveBeenCalledWith(7, 8, { product_id: 1, sort_order: undefined });
  });

  it('applyPage: a new dish is created once as prepared/sellable and reused by the following rows', async () => {
    const { handler, productsService, menuSectionsService } = build();
    const row = (n: number, section: string) =>
      prepared(n, {
        section_name: section,
        product_id: null,
        product_name: 'Flan',
        sku: 'FL-1',
        base_price: 8500,
        cost_price: 3000,
        description: 'postre',
        will_create_product: true,
      });
    const out = await inContext(() =>
      handler.applyPage({} as any, [row(1, 'Postres'), row(2, 'Otros')], {} as any),
    );

    expect(productsService.create).toHaveBeenCalledTimes(1);
    expect(productsService.create).toHaveBeenCalledWith({
      name: 'Flan',
      sku: 'FL-1',
      base_price: 8500,
      cost_price: 3000,
      description: 'postre',
      product_type: 'prepared',
      is_sellable: true,
    });
    expect(menuSectionsService.addItem).toHaveBeenCalledTimes(2);
    expect(menuSectionsService.addItem.mock.calls.map((c) => c[2].product_id)).toEqual([500, 500]);
    expect(out.map((r) => r.status)).toEqual(['created', 'created']);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MenuItemsBulkImportHandler: invalid row', () => {
  it('dryRun: missing required columns emit MISSING_REQUIRED_COLUMNS at row 1', async () => {
    const { handler } = build();
    const c = ctx([{ menu_name: 'Carta', section_name: 'S', product_name: 'X' }]);
    c.missing_required = [['product_name', 'sku']];
    const out = await handler.dryRun(c);
    expect(out.issues[0]).toEqual({
      row: 1,
      code: 'MISSING_REQUIRED_COLUMNS',
      severity: 'error',
      message: 'Faltan columnas obligatorias para platos: product_name o sku.',
    });
  });

  it('dryRun: an empty row accumulates MENU_NAME_REQUIRED, SECTION_NAME_REQUIRED and DISH_REQUIRED with exact messages', async () => {
    const { handler } = build();
    const out = await handler.dryRun(ctx([{ description: 'x' }]));
    expect(out.rows[0].action).toBe('error');
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'menu_name',
        code: 'MENU_NAME_REQUIRED',
        severity: 'error',
        message: 'Falta el nombre del menú (incluye columna Menú o pasa default_menu_name).',
      },
      {
        row: 1,
        field: 'section_name',
        code: 'SECTION_NAME_REQUIRED',
        severity: 'error',
        message: 'Falta el nombre de la sección (incluye columna Sección o pasa default_section_name).',
      },
      {
        row: 1,
        field: 'product_name',
        code: 'DISH_REQUIRED',
        severity: 'error',
        message: 'Falta el nombre o SKU del plato.',
      },
    ]);
  });

  it('dryRun: menu/section names longer than 100 characters', async () => {
    const { handler } = build({ products: [product()] });
    const long = 'a'.repeat(101);
    const out = await handler.dryRun(
      ctx([{ menu_name: long, section_name: long, product_name: 'Bandeja Paisa' }]),
    );
    expect(out.issues.map((i) => [i.code, i.message])).toEqual([
      ['MENU_NAME_TOO_LONG', 'El nombre del menú no puede superar 100 caracteres.'],
      ['SECTION_NAME_TOO_LONG', 'El nombre de la sección no puede superar 100 caracteres.'],
    ]);
  });

  it('dryRun: a new menu without store:menus:create -> MENU_CREATE_PERMISSION_REQUIRED', async () => {
    const { handler } = build({ products: [product()] });
    const out = await handler.dryRun(
      ctx([{ menu_name: 'Nueva', section_name: 'S', product_name: 'Bandeja Paisa' }], { uniqueness_rule: 'reject' }, ['store:menus:update']),
    );
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'menu_name',
        code: 'MENU_CREATE_PERMISSION_REQUIRED',
        severity: 'error',
        message:
          'El menú "Nueva" no existe y crearlo exige el permiso store:menus:create, que tu rol no tiene. Usa un menú existente o pide ese permiso.',
      },
    ]);
  });

  it('dryRun: an unknown dish without create_missing_dishes -> PRODUCT_NOT_FOUND', async () => {
    const { handler } = build();
    const out = await handler.dryRun(
      ctx([{ menu_name: 'Carta', section_name: 'S', product_name: 'Fantasma' }]),
    );
    expect(out.rows[0].action).toBe('error');
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'product_name',
        code: 'PRODUCT_NOT_FOUND',
        severity: 'error',
        message:
          'No existe el plato "Fantasma" en el catálogo de productos. Créalo primero o activa create_missing_dishes=true (requiere columna Precio).',
      },
    ]);
  });

  it('dryRun: create_missing_dishes without price and without products permission', async () => {
    const { handler } = build();
    const input = { uniqueness_rule: 'reject', create_missing_dishes: true };
    const noPrice = await handler.dryRun(
      ctx([{ menu_name: 'C', section_name: 'S', product_name: 'Flan' }], input),
    );
    expect(noPrice.issues).toEqual([
      {
        row: 1,
        field: 'base_price',
        code: 'DISH_PRICE_REQUIRED',
        severity: 'error',
        message:
          'El plato no existe en el catálogo; para crearlo automáticamente indica un precio válido (>= 0).',
      },
    ]);
    const noPerm = await handler.dryRun(
      ctx([{ menu_name: 'C', section_name: 'S', product_name: 'Flan', base_price: '100' }], input, ['store:menus:create']),
    );
    expect(noPerm.issues).toEqual([
      {
        row: 1,
        field: 'product_name',
        code: 'PRODUCT_CREATE_PERMISSION_REQUIRED',
        severity: 'error',
        message: 'El plato "Flan" no existe y crearlo exige el permiso store:products:create, que tu rol no tiene.',
      },
    ]);
  });

  it('dryRun: create_missing_dishes with only a SKU (no name) -> DISH_NAME_REQUIRED', async () => {
    const { handler } = build();
    const out = await handler.dryRun(
      ctx([{ menu_name: 'C', section_name: 'S', sku: 'ZZ', base_price: '100' }], {
        uniqueness_rule: 'reject',
        create_missing_dishes: true,
      }),
    );
    expect(out.issues.map((i) => i.code)).toEqual(['DISH_NAME_REQUIRED']);
    expect(out.issues[0].message).toBe('Para crear un plato nuevo se requiere su nombre.');
  });

  it('dryRun: lodging and pure supply products cannot be added to the menu', async () => {
    const { handler } = build({
      products: [
        product({ id: 3, name: 'Cabana', sku: null, lodging_unit_type: { id: 1 } }),
        product({ id: 4, name: 'Sal', sku: null, usage_nature: 'ingredient' }),
        product({ id: 5, name: 'Harina', sku: null, is_ingredient: true, is_sellable: false }),
      ],
    });
    const out = await handler.dryRun(
      ctx([
        { menu_name: 'C', section_name: 'S', product_name: 'Cabana' },
        { menu_name: 'C', section_name: 'S', product_name: 'Sal' },
        { menu_name: 'C', section_name: 'S', product_name: 'Harina' },
      ]),
    );
    expect(out.rows.map((r) => r.action)).toEqual(['error', 'error', 'error']);
    expect(out.issues.map((i) => [i.row, i.code, i.message])).toEqual([
      [1, 'MENU_ITEM_LODGING_FORBIDDEN', '"Cabana" es una unidad de hospedaje y no puede agregarse a un menú.'],
      [2, 'MENU_ITEM_NOT_SALE_NATURE', '"Sal" está marcado como insumo puro y no es vendible en menú.'],
      [3, 'MENU_ITEM_NOT_SALE_NATURE', '"Harina" está marcado como insumo puro y no es vendible en menú.'],
    ]);
  });

  it('applyPage: a product without id and without will_create_product -> failed with the exact message', async () => {
    const { handler, menuSectionsService } = build();
    const out = await inContext(() =>
      handler.applyPage({} as any, [prepared(1, { product_id: null })], {} as any),
    );
    expect(menuSectionsService.addItem).not.toHaveBeenCalled();
    expect(legacyApplyView(out)).toEqual([
      {
        row: 1,
        status: 'failed',
        label: 'Bandeja Paisa',
        message: 'No se encontró el producto para vincular al menú.',
      },
    ]);
  });

  it('applyPage: addItem throws -> failed with response.message, then message, then the generic one; continues with the next row', async () => {
    const { handler, menuSectionsService } = build({ products: [] });
    menuSectionsService.addItem
      .mockRejectedValueOnce({ response: { message: 'Ya existe en la sección' } })
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce({})
      .mockResolvedValueOnce({ id: 999 });
    const out = await inContext(() =>
      handler.applyPage({} as any, [prepared(1, {}), prepared(2, {}), prepared(3, {}), prepared(4, {})], {} as any),
    );
    expect(legacyApplyView(out)).toEqual([
      { row: 1, status: 'failed', label: 'Bandeja Paisa', message: 'Ya existe en la sección' },
      { row: 2, status: 'failed', label: 'Bandeja Paisa', message: 'boom' },
      { row: 3, status: 'failed', label: 'Bandeja Paisa', message: 'No se pudo agregar el plato al menú.' },
      { row: 4, status: 'created', id: 999, label: 'Carta / Fuertes / Bandeja Paisa' },
    ]);
  });

  it('applyPage: the service returns no id when creating the menu -> failed with the requireNumericId error', async () => {
    const { handler, menusService } = build();
    menusService.create.mockResolvedValueOnce({} as any);
    const out = await inContext(() => handler.applyPage({} as any, [prepared(1, {})], {} as any));
    expect(legacyApplyView(out)).toEqual([
      {
        row: 1,
        status: 'failed',
        label: 'Bandeja Paisa',
        message: 'El servicio no devolvió el identificador del menú.',
      },
    ]);
  });

  it('applyPage: without permission to create the menu/dish the row fails and nothing is written', async () => {
    const { handler, menusService, productsService } = build({
      menus: [{ id: 7, name: 'Existente', sections: [{ id: 8, name: 'S' }] }],
    });
    const out = await inContext(
      () =>
        handler.applyPage(
          {} as any,
          [
            prepared(1, { menu_name: 'Nuevo' }),
            prepared(2, { menu_name: 'Existente', section_name: 'S', product_id: null, product_name: 'Flan', will_create_product: true }),
          ],
          {} as any,
        ),
      ['store:menus:update'],
    );
    expect(menusService.create).not.toHaveBeenCalled();
    expect(productsService.create).not.toHaveBeenCalled();
    expect(legacyApplyView(out)).toEqual([
      {
        row: 1,
        status: 'failed',
        code: 'MENU_CREATE_PERMISSION_REQUIRED',
        label: 'Bandeja Paisa',
        message: 'El menú "Nuevo" no existe y crearlo exige el permiso store:menus:create.',
      },
      {
        row: 2,
        status: 'failed',
        code: 'PRODUCT_CREATE_PERMISSION_REQUIRED',
        label: 'Flan',
        message: 'El plato "Flan" no existe y crearlo exige el permiso store:products:create.',
      },
    ]);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — MenuItemsBulkImportHandler: duplicates', () => {
  const menus = [
    {
      name: 'Carta',
      sections: [{ name: 'Fuertes', items: [{ product_id: 1 }] }],
    },
  ];

  it('already in the section, rule reject -> MENU_SECTION_ITEM_DUP (error)', async () => {
    const { handler } = build({ menus, products: [product()] });
    const out = await handler.dryRun(
      ctx([{ menu_name: 'carta', section_name: 'FUERTES', product_name: 'Bandeja Paisa' }]),
    );
    expect(out.rows[0].action).toBe('error');
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'product_name',
        code: 'MENU_SECTION_ITEM_DUP',
        severity: 'error',
        message: '"Bandeja Paisa" ya existe en la sección "FUERTES" del menú "carta".',
      },
    ]);
  });

  it('already in the section, rule skip -> action skip + warning MENU_SECTION_ITEM_DUP_SKIPPED', async () => {
    const { handler } = build({ menus, products: [product()] });
    const out = await handler.dryRun(
      ctx([{ menu_name: 'Carta', section_name: 'Fuertes', product_name: 'Bandeja Paisa' }], { uniqueness_rule: 'skip' }),
    );
    expect(out.rows[0].action).toBe('skip');
    expect(out.issues).toEqual([
      {
        row: 1,
        field: 'product_name',
        code: 'MENU_SECTION_ITEM_DUP_SKIPPED',
        severity: 'warning',
        message: '"Bandeja Paisa" ya está en "Carta / Fuertes"; omitido.',
      },
    ]);
  });

  it('repeated in the file, rule reject: only the second row is DUPLICATE_IN_FILE (error)', async () => {
    const { handler } = build({ products: [product()] });
    const row = { menu_name: 'Carta', section_name: 'Fuertes', product_name: 'Bandeja Paisa' };
    const out = await handler.dryRun(ctx([row, { ...row, sku: 'bp-1' }]));
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'error']);
    expect(out.issues).toEqual([
      {
        row: 2,
        code: 'DUPLICATE_IN_FILE',
        severity: 'error',
        message: 'Plato repetido dentro de la misma sección "Fuertes" en el archivo.',
      },
    ]);
  });

  it('repeated in the file, rule skip: the second row is skip + warning DUPLICATE_IN_FILE_SKIPPED', async () => {
    const { handler } = build({ products: [product()] });
    const row = { menu_name: 'Carta', section_name: 'Fuertes', product_name: 'Bandeja Paisa' };
    const out = await handler.dryRun(ctx([row, row], { uniqueness_rule: 'skip' }));
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'skip']);
    expect(out.issues).toEqual([
      {
        row: 2,
        code: 'DUPLICATE_IN_FILE_SKIPPED',
        severity: 'warning',
        message: 'Plato duplicado en la misma sección "Fuertes"; fila omitida.',
      },
    ]);
  });

  it('the same dish in different sections is not a duplicate', async () => {
    const { handler } = build({ products: [product()] });
    const out = await handler.dryRun(
      ctx([
        { menu_name: 'Carta', section_name: 'A', product_name: 'Bandeja Paisa' },
        { menu_name: 'Carta', section_name: 'B', product_name: 'Bandeja Paisa' },
      ]),
    );
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'create']);
    expect(out.issues).toEqual([]);
  });
});
