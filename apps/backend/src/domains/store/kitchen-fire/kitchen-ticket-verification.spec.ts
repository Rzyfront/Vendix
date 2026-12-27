import { KitchenFireService } from './kitchen-fire.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1457 — al enviar, una preparación por lotes se quita entera, con su id. La
 * verificación explota la receta hasta los insumos: debe nombrar la preparación
 * y marcar lo que sale de ella, o la cocina no se entera de lo que quitaron.
 */
describe('KitchenFireService — lo quitado en la verificación del ticket (QUI-1457)', () => {
  const [BURGER_RECIPE, SAUCE_RECIPE] = [500, 501];
  const [SAUCE, ONION, TOMATO, CHILI] = [80, 81, 90, 91];
  const NAMES = new Map([
    [SAUCE, 'Salsa BBQ'],
    [ONION, 'Cebolla'],
    [TOMATO, 'Tomate'],
    [CHILI, 'Ají'],
  ]);
  // Tomate va en el plato y también dentro de la salsa.
  const FULL_BOM = [
    { component_product_id: TOMATO, quantity: 50, depth: 1, path_recipe_ids: [BURGER_RECIPE] },
    { component_product_id: ONION, quantity: 20, depth: 1, path_recipe_ids: [BURGER_RECIPE] },
    { component_product_id: TOMATO, quantity: 30, depth: 2, path_recipe_ids: [BURGER_RECIPE, SAUCE_RECIPE] },
    { component_product_id: CHILI, quantity: 5, depth: 2, path_recipe_ids: [BURGER_RECIPE, SAUCE_RECIPE] },
  ];

  async function verify(excluded: number[], names = NAMES) {
    const recipes = {
      findMany: jest.fn(async ({ where }: any) =>
        where.product_id.in.includes(SAUCE) ? [{ id: SAUCE_RECIPE, product_id: SAUCE }] : [],
      ),
    };
    const prisma = {
      order_item_options: { findMany: jest.fn().mockResolvedValue([]) },
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      products: {
        findMany: jest.fn(async ({ where }: any) =>
          where.id.in
            .filter((id: number) => names.has(id))
            .map((id: number) => ({ id, name: names.get(id), sku: null, stock_unit: 'g' })),
        ),
      },
      recipes,
    };
    const service = new KitchenFireService(
      prisma as any,
      { explodeBom: jest.fn().mockResolvedValue(FULL_BOM) } as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
    jest.spyOn(service as any, 'getTicketForStore').mockResolvedValue({
      ticket: {
        order_id: 1,
        items: [
          {
            order_item_id: 10,
            product_id: 1,
            product_variant_id: null,
            quantity: 1,
            notes: null,
            exclusions: excluded.map((component_product_id) => ({ component_product_id })),
            product: {
              name: 'Hamburguesa',
              recipes: [{ id: BURGER_RECIPE, is_active: true, product_variant_id: null }],
            },
          },
        ],
      },
      store_id: 1,
    });
    const { items } = await service.getTicketVerification(55);
    return { item: items[0], recipes, removed: items[0].components.map((c) => c.removed) };
  }

  it('nombra la preparación quitada y marca solo sus insumos', async () => {
    const { item, removed, recipes } = await verify([SAUCE, ONION]);
    expect(item.excluded_components).toEqual([
      { component_product_id: SAUCE, name: 'Salsa BBQ' },
      { component_product_id: ONION, name: 'Cebolla' },
    ]);
    // El tomate del plato sigue; el de la salsa no.
    expect(removed).toEqual([false, true, true, true]);
    // La receta base del producto, nunca la de una variante.
    expect(recipes.findMany.mock.calls[0][0].where).toEqual({
      product_id: { in: [SAUCE] },
      product_variant_id: null,
      is_active: true,
    });
  });

  it('un insumo directo no consulta más recetas', async () => {
    const { removed, recipes } = await verify([ONION]);
    expect(removed).toEqual([false, true, false, false]);
    expect(recipes.findMany).not.toHaveBeenCalled();
  });

  it('sin el nombre de un quitado no inventa uno: el id sigue en la lista', async () => {
    const { item } = await verify([SAUCE], new Map());
    expect(item.excluded_component_ids).toEqual([SAUCE]);
    expect(item.excluded_components).toEqual([]);
  });
});
