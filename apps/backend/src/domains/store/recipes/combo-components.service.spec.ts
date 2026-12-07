import { ComboComponentsService } from './combo-components.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-432 — the combo components edited from the product form live in the
 * product's base recipe and every write reuses RecipesService.
 */
describe('ComboComponentsService (QUI-432)', () => {
  let prisma: any;
  let recipes: any;
  let service: ComboComponentsService;

  const storedRecipe = {
    items: [
      {
        component_product_id: 201,
        quantity: '1.0000',
        component_product: { name: 'Hamburguesa', sku: 'HAM' },
      },
    ],
  };

  beforeEach(() => {
    prisma = {
      product_variants: { count: jest.fn().mockResolvedValue(0) },
      recipes: { findFirst: jest.fn() },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }),
      },
      products: {
        findMany: jest.fn(async ({ where }: any) =>
          where.id.in.map((id: number) => ({
            id,
            name: `Producto ${id}`,
            state: 'active',
            _count: { product_variants: 0 },
          })),
        ),
      },
    };
    recipes = {
      create: jest.fn().mockResolvedValue({ id: 40 }),
      replaceItems: jest.fn().mockResolvedValue({}),
      restore: jest.fn().mockResolvedValue({}),
    };
    service = new ComboComponentsService(prisma, recipes);
  });

  it('getComponents returns the items of the active base recipe', async () => {
    prisma.recipes.findFirst.mockResolvedValue(storedRecipe);
    await expect(service.getComponents(5)).resolves.toEqual([
      { product_id: 201, quantity: 1, name: 'Hamburguesa', sku: 'HAM' },
    ]);
    expect(prisma.recipes.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { product_id: 5, product_variant_id: null, is_active: true },
      }),
    );
  });

  it('getComponents is empty when the product has no recipe', async () => {
    prisma.recipes.findFirst.mockResolvedValue(null);
    await expect(service.getComponents(5)).resolves.toEqual([]);
  });

  it('first save creates the base recipe (1 unidad) and stores the components', async () => {
    prisma.recipes.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storedRecipe);

    await service.syncComponents(5, [
      { product_id: 201, quantity: 1 },
      { product_id: 202, quantity: 2 },
    ]);

    // Created inactive and activated only after its components were stored.
    expect(recipes.create).toHaveBeenCalledWith({
      product_id: 5,
      yield_quantity: 1,
      yield_unit: 'unidad',
      is_active: false,
    });
    expect(recipes.replaceItems).toHaveBeenCalledWith(40, [
      { component_product_id: 201, quantity: 1 },
      { component_product_id: 202, quantity: 2 },
    ]);
    expect(recipes.restore).toHaveBeenCalledWith(40);
    expect(recipes.restore.mock.invocationCallOrder[0]).toBeGreaterThan(
      recipes.replaceItems.mock.invocationCallOrder[0],
    );
  });

  it('a failed first save leaves the new recipe inactive (never an empty active combo)', async () => {
    prisma.recipes.findFirst.mockResolvedValueOnce(null);
    recipes.replaceItems.mockRejectedValue(new Error('RECIPE_CYCLE_DETECTED'));
    await expect(
      service.syncComponents(5, [{ product_id: 201, quantity: 1 }]),
    ).rejects.toThrow('RECIPE_CYCLE_DETECTED');
    expect(recipes.create).toHaveBeenCalledWith(
      expect.objectContaining({ is_active: false }),
    );
    expect(recipes.restore).not.toHaveBeenCalled();
  });

  it('an active recipe is not reactivated again on edit', async () => {
    prisma.recipes.findFirst
      .mockResolvedValueOnce({ id: 40, is_active: true, items: [] })
      .mockResolvedValueOnce(storedRecipe);
    await service.syncComponents(5, [{ product_id: 201, quantity: 1 }]);
    expect(recipes.restore).not.toHaveBeenCalled();
  });

  it('an edit keeps waste, optional flag and notes of components already in the recipe', async () => {
    prisma.recipes.findFirst
      .mockResolvedValueOnce({
        id: 40,
        is_active: true,
        items: [
          {
            id: 7,
            component_product_id: 201,
            waste_percent: '5.00',
            waste_mode: 'percent',
            waste_absolute: '0.0000',
            is_optional: true,
            notes: 'sin cebolla',
          },
        ],
      })
      .mockResolvedValueOnce(storedRecipe);

    await service.syncComponents(5, [
      { product_id: 201, quantity: 3 },
      { product_id: 202, quantity: 1 },
    ]);

    expect(recipes.create).not.toHaveBeenCalled();
    expect(recipes.replaceItems).toHaveBeenCalledWith(40, [
      {
        id: 7,
        waste_percent: 5,
        waste_mode: 'percent',
        waste_absolute: 0,
        is_optional: true,
        notes: 'sin cebolla',
        component_product_id: 201,
        quantity: 3,
      },
      { component_product_id: 202, quantity: 1 },
    ]);
  });

  it('an inactive base recipe is reactivated after saving its components', async () => {
    prisma.recipes.findFirst
      .mockResolvedValueOnce({ id: 40, is_active: false, items: [] })
      .mockResolvedValueOnce(storedRecipe);

    await service.syncComponents(5, [{ product_id: 201, quantity: 1 }]);

    expect(recipes.replaceItems).toHaveBeenCalled();
    expect(recipes.restore).toHaveBeenCalledWith(40);
  });

  it('a product with variants is rejected with a clear message', async () => {
    prisma.product_variants.count.mockResolvedValue(2);
    await expect(
      service.syncComponents(5, [{ product_id: 201, quantity: 1 }]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_VARIANT_REQUIRED' });
    expect(recipes.replaceItems).not.toHaveBeenCalled();
  });

  it('a product repeated in two rows is rejected before anything is written', async () => {
    await expect(
      service.assertComponentsValid([
        { product_id: 201, quantity: 1 },
        { product_id: 201, quantity: 2 },
      ]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_ITEM_DUP' });
    expect(recipes.create).not.toHaveBeenCalled();
  });

  it('a missing or archived component is rejected', async () => {
    prisma.products.findMany.mockResolvedValue([
      { id: 201, name: 'Viejo', state: 'archived', _count: { product_variants: 0 } },
    ]);
    await expect(
      service.assertComponentsValid([
        { product_id: 201, quantity: 1 },
      ]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_COMPONENT_NOT_FOUND' });
    prisma.products.findMany.mockResolvedValue([]);
    await expect(
      service.assertComponentsValid([{ product_id: 999, quantity: 1 }]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_COMPONENT_NOT_FOUND' });
  });

  it('a component with variants, the combo itself or a zero quantity is rejected', async () => {
    prisma.products.findMany.mockResolvedValue([
      { id: 201, name: 'Camiseta', state: 'active', _count: { product_variants: 3 } },
    ]);
    await expect(
      service.assertComponentsValid([{ product_id: 201, quantity: 1 }]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_COMPONENT_HAS_VARIANTS' });
    await expect(
      service.assertComponentsValid([{ product_id: 5, quantity: 1 }], 5),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_SELF_REFERENCE' });
    await expect(
      service.assertComponentsValid([{ product_id: 201, quantity: 0 }]),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_ITEM_INVALID_QUANTITY' });
  });

  it('an inactive or serialized component is rejected', async () => {
    prisma.products.findMany.mockResolvedValue([
      { id: 201, name: 'Pausado', state: 'inactive', requires_serial_numbers: false, _count: { product_variants: 0 } },
    ]);
    await expect(
      service.assertComponentsValid([{ product_id: 201, quantity: 1 }]),
    ).rejects.toMatchObject({ errorCode: 'COMBO_COMPONENT_INACTIVE' });
    prisma.products.findMany.mockResolvedValue([
      { id: 201, name: 'Celular', state: 'active', requires_serial_numbers: true, _count: { product_variants: 0 } },
    ]);
    await expect(
      service.assertComponentsValid([{ product_id: 201, quantity: 1 }]),
    ).rejects.toMatchObject({ errorCode: 'COMBO_COMPONENT_REQUIRES_SERIAL' });
  });

  it('a combo with variants is rejected before its product is saved', async () => {
    prisma.product_variants.count.mockResolvedValue(1);
    await expect(
      service.assertComponentsValid([{ product_id: 201, quantity: 1 }], 5),
    ).rejects.toMatchObject({ errorCode: 'RECIPE_VARIANT_REQUIRED' });
  });

  it('a restaurant cannot rewrite its kitchen recipe through combo_items', async () => {
    prisma.stores.findUnique.mockResolvedValue({ industries: ['restaurant'] });
    const inStore = (fn: () => Promise<unknown>) =>
      RequestContextService.runIsolated(
        { store_id: 9, is_super_admin: false, is_owner: true },
        fn,
      ) as Promise<unknown>;

    await expect(
      inStore(() => service.syncComponents(5, [{ product_id: 201, quantity: 1 }])),
    ).rejects.toMatchObject({ errorCode: 'COMBO_ITEMS_MANAGED_BY_RECIPES' });
    expect(prisma.stores.findUnique).toHaveBeenCalledWith({
      where: { id: 9 },
      select: { industries: true },
    });
    expect(recipes.create).not.toHaveBeenCalled();
    expect(recipes.replaceItems).not.toHaveBeenCalled();
    expect(recipes.restore).not.toHaveBeenCalled();
  });

  it('a retail store in context saves its combo as before', async () => {
    prisma.recipes.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storedRecipe);
    await RequestContextService.runIsolated(
      { store_id: 9, is_super_admin: false, is_owner: true },
      () => service.syncComponents(5, [{ product_id: 201, quantity: 1 }]),
    );
    expect(recipes.replaceItems).toHaveBeenCalled();
  });

  it('an empty list is rejected', async () => {
    await expect(service.syncComponents(5, [])).rejects.toMatchObject({
      errorCode: 'RECIPE_ITEMS_REQUIRED',
    });
  });
});
