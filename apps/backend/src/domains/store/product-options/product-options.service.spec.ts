import { RequestContextService } from '@common/context/request-context.service';
import { ProductOptionsService } from './product-options.service';
import { ProductOptionGroupInputDto } from './dto/product-options.dto';

/**
 * Validación de componentes al guardar un grupo: la variante del componente
 * debe ser una variante de ESE producto y de la tienda (el cliente scoped
 * filtra por `products.store_id`, así que una variante ajena no aparece).
 */
describe('ProductOptionsService.create — component_variant_id', () => {
  const s3 = { signUrl: jest.fn() };
  const variantsOfStore = [{ id: 701, product_id: 101 }];

  function build() {
    const prisma: any = {
      products: {
        findMany: jest.fn(async ({ where }: any) =>
          [{ id: 101 }, { id: 102 }].filter((p) => where.id.in.includes(p.id)),
        ),
      },
      product_variants: {
        findMany: jest.fn(async ({ where }: any) =>
          variantsOfStore.filter((v) => where.id.in.includes(v.id)),
        ),
      },
      recipes: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async () => ({ id: 1 })),
      product_option_groups: { findFirst: jest.fn(async () => ({ id: 1, options: [], assignments: [] })) },
    };
    return { service: new ProductOptionsService(prisma, s3 as any), prisma };
  }

  function dto(component_product_id: number, component_variant_id: number | null): ProductOptionGroupInputDto {
    return {
      name: 'Frutas',
      min_select: 0,
      max_select: 1,
      is_required: false,
      scope: 'per_unit',
      options: [
        {
          name: 'Fresas',
          price_delta: 5000,
          component_type: 'ingredient',
          component_product_id,
          component_variant_id,
          quantity: 80,
        },
      ],
    } as ProductOptionGroupInputDto;
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('acepta la variante que pertenece al producto componente', async () => {
    const { service, prisma } = build();
    await service.create(dto(101, 701));
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('rechaza una variante de otro producto de la tienda', async () => {
    const { service, prisma } = build();
    await expect(service.create(dto(102, 701))).rejects.toMatchObject({
      errorCode: 'OPT_COMPONENT_REQUIRED',
      message: 'La variante elegida no pertenece al componente de la adición.',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rechaza una variante inexistente o de otra tienda', async () => {
    const { service, prisma } = build();
    await expect(service.create(dto(101, 999))).rejects.toMatchObject({
      errorCode: 'OPT_COMPONENT_REQUIRED',
      message: 'La variante elegida no pertenece al componente de la adición.',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('sin variante sigue igual que hoy', async () => {
    const { service, prisma } = build();
    await service.create(dto(101, null));
    expect(prisma.product_variants.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });
});

/**
 * QUI-1000 R5 — la unidad de la adición debe convertirse a la unidad de
 * inventario de su insumo; si no, se rechaza al guardar (no al vender).
 */
describe('ProductOptionsService.create — unidad de la adición (QUI-1000 R5)', () => {
  const s3 = { signUrl: jest.fn() };
  const CATALOG = [
    { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
    { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: '1000' },
    { code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: '1' },
  ];
  const COMPONENTS = [
    { id: 101, name: 'Queso', stock_unit: 'g', stock_uom: CATALOG[0] },
    { id: 102, name: 'Vela', stock_unit: 'unit', stock_uom: CATALOG[2] },
  ];

  function build() {
    const prisma: any = {
      products: {
        findMany: jest.fn(async ({ where }: any) => COMPONENTS.filter((p) => where.id.in.includes(p.id))),
      },
      units_of_measure: { findMany: jest.fn(async () => CATALOG) },
      product_variants: { findMany: jest.fn(async () => []) },
      recipes: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async () => ({ id: 1 })),
      product_option_groups: { findFirst: jest.fn(async () => ({ id: 1, options: [], assignments: [] })) },
    };
    return { service: new ProductOptionsService(prisma, s3 as any), prisma };
  }

  function dto(component_product_id: number, uom?: string): ProductOptionGroupInputDto {
    return {
      name: 'Extras',
      min_select: 0,
      max_select: 1,
      is_required: false,
      scope: 'per_unit',
      options: [
        {
          name: 'Extra',
          price_delta: 1000,
          component_type: 'ingredient',
          component_product_id,
          quantity: 250,
          ...(uom ? { uom } : {}),
        },
      ],
    } as ProductOptionGroupInputDto;
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('rechaza una adición en g sobre un insumo que se cuenta en unidades', async () => {
    const { service, prisma } = build();
    await expect(service.create(dto(102, 'g'))).rejects.toMatchObject({
      errorCode: 'OPT_UOM_INCOMPATIBLE',
      message:
        'La adición «Extra» usa la unidad g, incompatible con la unidad de inventario del insumo «Vela» (unit). Corrige la adición.',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rechaza una unidad que no está en el catálogo', async () => {
    const { service, prisma } = build();
    await expect(service.create(dto(101, 'porción'))).rejects.toMatchObject({ errorCode: 'OPT_UOM_UNKNOWN' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('acepta otra unidad de la misma dimensión (kg sobre g), un alias o ninguna unidad', async () => {
    const { service, prisma } = build();
    await service.create(dto(101, 'kg'));
    await service.create(dto(102, 'unidad'));
    await service.create(dto(101));
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    // Only the kg add-on needed the catalog.
    expect(prisma.units_of_measure.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('ProductOptionsService.isEnabled', () => {
  const s3 = { signUrl: jest.fn() };
  const ON = { product_options: { enabled: true }, scheduled_orders: { enabled: true } };
  function build(settings: unknown, industries: string[] = ['restaurant']) {
    const prisma: any = {
      store_settings: { findFirst: jest.fn(async () => ({ settings, stores: { industries } })) },
    };
    return new ProductOptionsService(prisma, s3 as any);
  }

  it('QUI-1277: «Adiciones» funciona con «Pedidos programados» apagado o encendido', async () => {
    expect(await build(ON).isEnabled(1)).toBe(true);
    expect(
      await build({ product_options: { enabled: true }, scheduled_orders: { enabled: false } }).isEnabled(1),
    ).toBe(true);
    expect(await build({ product_options: { enabled: true } }).isEnabled(1)).toBe(true);
    expect(
      await build({ product_options: { enabled: false }, scheduled_orders: { enabled: true } }).isEnabled(1),
    ).toBe(false);
    // Fuera de restaurante, encenderlo no cambia nada.
    expect(await build({ product_options: { enabled: true } }, ['retail']).isEnabled(1)).toBe(false);
  });

  // QUI-1005: «Permitir adiciones en la tienda en línea» only gates the online
  // store; the counter keeps reading `isEnabled`.
  it('QUI-1005: la tienda en línea vende adiciones salvo que el dueño lo apague', async () => {
    const on = { product_options: { enabled: true }, scheduled_orders: { enabled: true } };
    expect(await build(on).isAllowedOnline(1)).toBe(true);
    expect(await build({ ...on, product_options: { enabled: true, allow_online: true } }).isAllowedOnline(1)).toBe(true);
    const off = { ...on, product_options: { enabled: true, allow_online: false } };
    expect(await build(off).isAllowedOnline(1)).toBe(false);
    expect(await build(off).isEnabled(1)).toBe(true);
  });

  it('QUI-1001: fuera de restaurante las adiciones no existen para la venta aunque los ajustes estén activos', async () => {
    expect(await build(ON, ['retail']).isEnabled(1)).toBe(false);
    expect(await build(ON, ['service', 'manufacturing']).isEnabled(1)).toBe(false);
    // Sin industrias se lee como retail (default de la columna).
    expect(await build(ON, []).isEnabled(1)).toBe(false);
    // Tienda multiindustria con restaurante: las ve (semántica OR del menú).
    expect(await build(ON, ['retail', 'restaurant']).isEnabled(1)).toBe(true);
  });

  it('QUI-1001: una tienda retail no recibe grupos aunque los tenga guardados (no se borran, solo no se leen)', async () => {
    const client: any = {
      product_categories: { findMany: jest.fn(async () => []) },
      product_option_group_assignments: { findMany: jest.fn(async () => [{ group_id: 1 }]) },
      product_option_groups: { findMany: jest.fn(async () => []) },
    };
    const groups = await build(ON, ['retail']).applicableForProduct(1, 5, { client });
    expect(groups).toEqual([]);
    expect(client.product_option_group_assignments.findMany).not.toHaveBeenCalled();
  });
});

/** QUI-994: cada adición muestra la imagen del producto al que apunta. */
describe('ProductOptionsService — imagen del componente', () => {
  const s3 = { signUrl: jest.fn(async (key?: string) => (key ? `signed:${key}` : undefined)) };
  const group = (images: Array<{ image_url: string }>) => ({
    id: 1,
    store_id: 1,
    name: 'Frutas',
    options: [
      {
        id: 9,
        name: 'Fresas',
        quantity: 80,
        component_product: { id: 101, name: 'Fresas', cost_price: 10, product_images: images },
      },
    ],
    assignments: [],
  });

  it('el detalle del grupo firma la imagen principal del componente (image_url)', async () => {
    const prisma: any = { product_option_groups: { findFirst: jest.fn(async () => group([{ image_url: 'stores/1/fresas.webp' }])) } };
    const service = new ProductOptionsService(prisma, s3 as any);
    const found: any = await service.findOne(1);
    expect(found.options[0].component_product).toEqual({ id: 101, name: 'Fresas', image_url: 'signed:stores/1/fresas.webp' });
    expect(s3.signUrl).toHaveBeenCalledWith('stores/1/fresas.webp');
  });

  it('sin imagen el componente devuelve image_url null', async () => {
    const prisma: any = { product_option_groups: { findFirst: jest.fn(async () => group([])) } };
    const service = new ProductOptionsService(prisma, s3 as any);
    const found: any = await service.findOne(1);
    expect(found.options[0].component_product.image_url).toBeNull();
  });

  it('el feed del POS (applicableForProduct) también trae la imagen firmada', async () => {
    const client: any = {
      product_categories: { findMany: jest.fn(async () => []) },
      product_option_group_assignments: { findMany: jest.fn(async () => [{ group_id: 1 }]) },
      product_option_groups: { findMany: jest.fn(async () => [group([{ image_url: 'k/f.webp' }])]) },
    };
    const prisma: any = {
      store_settings: {
        findFirst: jest.fn(async () => ({
          settings: { product_options: { enabled: true }, scheduled_orders: { enabled: true } },
          stores: { industries: ['restaurant'] },
        })),
      },
    };
    const service = new ProductOptionsService(prisma, s3 as any);
    const groups: any = await service.applicableForProduct(1, 5, { withCost: false, client });
    expect(groups[0].options[0].component_product.image_url).toBe('signed:k/f.webp');
  });
});

describe('ProductOptionsService.onlineProductIds (QUI-1277)', () => {
  function build(product_options: unknown, industries = ['restaurant']) {
    const client = {
      product_option_group_assignments: {
        findMany: jest.fn(async () => [
          { product_id: 5, category_id: null },
          { product_id: null, category_id: 9 },
        ]),
      },
      product_categories: { findMany: jest.fn(async () => [{ product_id: 5 }, { product_id: 6 }]) },
    };
    const prisma: any = {
      store_settings: {
        findFirst: jest.fn(async () => ({ settings: { product_options }, stores: { industries } })),
      },
      withoutScope: () => client,
    };
    return { service: new ProductOptionsService(prisma, {} as any), client };
  }

  it('reúne productos y categorías con adiciones, siempre de la tienda', async () => {
    const { service, client } = build({ enabled: true });
    expect(await service.onlineProductIds(1)).toEqual([5, 6]);
    const calls: any[] = [client.product_option_group_assignments, client.product_categories].map(
      (m) => (m.findMany.mock.calls as any[])[0][0].where,
    );
    expect(calls[0].store_id).toBe(1);
    expect(calls[1].products).toEqual({ store_id: 1 });
  });

  it('vacío si están apagadas, no se permiten en línea o no es restaurante', async () => {
    expect(await build({ enabled: false }).service.onlineProductIds(1)).toEqual([]);
    expect(await build({ enabled: true, allow_online: false }).service.onlineProductIds(1)).toEqual([]);
    expect(await build({ enabled: true }, ['retail']).service.onlineProductIds(1)).toEqual([]);
  });
});

/** QUI-1396: el carrito lee las adiciones de todas sus líneas en un solo lote. */
describe('ProductOptionsService.onlineGroupsForProducts', () => {
  const s3 = { signUrl: jest.fn(async () => null) };
  const links = [
    { product_id: 5, category_id: 50 },
    { product_id: 6, category_id: 50 },
    { product_id: 6, category_id: 60 },
  ];
  // En el orden de la consulta: primero los del producto, luego por categoría.
  const assignments = [
    { group_id: 2, product_id: 5, category_id: null },
    { group_id: 4, product_id: 7, category_id: null },
    { group_id: 3, product_id: null, category_id: 60 },
    { group_id: 1, product_id: null, category_id: 50 },
    { group_id: 2, product_id: null, category_id: 50 },
  ];
  const groups = [1, 2, 3, 4].map((id) => ({
    id,
    name: `Grupo ${id}`,
    options: id === 4 ? [] : [{ id: id * 10, component_product: { id: 1, product_images: [] } }],
  }));
  const pick = (cond: any, id: number | null) =>
    id !== null && (cond?.in ? cond.in.includes(id) : cond === id);

  function build(product_options: object) {
    const raw = {
      product_categories: {
        findMany: jest.fn(async ({ where }: any) => links.filter((l) => pick(where.product_id, l.product_id))),
      },
      product_option_group_assignments: {
        findMany: jest.fn(async ({ where }: any) =>
          assignments.filter((a) =>
            where.OR.some((o: any) => pick(o.product_id, a.product_id) || pick(o.category_id, a.category_id)),
          ),
        ),
      },
      product_option_groups: {
        findMany: jest.fn(async ({ where }: any) => groups.filter((g) => where.id.in.includes(g.id))),
      },
    };
    const prisma: any = {
      store_settings: {
        findFirst: jest.fn(async () => ({ settings: { product_options }, stores: { industries: ['restaurant'] } })),
      },
      withoutScope: () => raw,
    };
    return { service: new ProductOptionsService(prisma, s3 as any), prisma, raw };
  }

  it('da a cada producto los mismos grupos y en el mismo orden que applicableForProduct', async () => {
    const { service } = build({ enabled: true });
    const { enabled, allowed_online, groupsByProduct } = await service.onlineGroupsForProducts(1, [5, 6, 7, 8, 5]);
    expect([enabled, allowed_online]).toEqual([true, true]);
    for (const id of [5, 6, 7, 8]) {
      const single = await service.applicableForProduct(1, id);
      expect(groupsByProduct.get(id)!.map((g) => g.id)).toEqual(single.map((g) => g.id));
    }
    expect(groupsByProduct.get(5)!.map((g) => g.id)).toEqual([2, 1]);
  });

  it('en empate de orden sale primero el grupo creado antes, en la ficha y en el carrito', async () => {
    const { service, raw } = build({ enabled: true });
    await service.onlineGroupsForProducts(1, [5, 6]);
    await service.applicableForProduct(1, 5);
    const calls = raw.product_option_group_assignments.findMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    for (const [args] of calls) expect(args.orderBy.at(-1)).toEqual({ id: 'asc' });
  });

  it('consultas fijas con cualquier número de productos y atadas a la tienda', async () => {
    const { service, prisma, raw } = build({ enabled: true });
    await service.onlineGroupsForProducts(1, [5, 6, 7, 8]);
    expect(prisma.store_settings.findFirst).toHaveBeenCalledTimes(1);
    expect(raw.product_categories.findMany).toHaveBeenCalledTimes(1);
    expect(raw.product_option_group_assignments.findMany).toHaveBeenCalledTimes(1);
    expect(raw.product_option_groups.findMany).toHaveBeenCalledTimes(1);
    expect(raw.product_option_group_assignments.findMany.mock.calls[0][0].where.store_id).toBe(1);
    expect(raw.product_option_groups.findMany.mock.calls[0][0].where.store_id).toBe(1);
  });

  it('apagadas o no permitidas en línea: no se leen grupos', async () => {
    for (const ajuste of [{ enabled: false }, { enabled: true, allow_online: false }]) {
      const { service, raw } = build(ajuste);
      const result = await service.onlineGroupsForProducts(1, [5]);
      expect(result.enabled && result.allowed_online).toBe(false);
      expect(raw.product_option_groups.findMany).not.toHaveBeenCalled();
    }
  });
});
