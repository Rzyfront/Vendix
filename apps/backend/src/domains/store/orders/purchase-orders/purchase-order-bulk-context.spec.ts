import { loadBulkPurchaseContext, neededQuantity } from './purchase-order-bulk-context';

describe('neededQuantity', () => {
  it.each([
    ['la cantidad de reorden manda', { reorder_quantity: 24, max_stock_level: 100 }, 10, 3, 24],
    ['hasta el stock máximo', { max_stock_level: 50 }, 10, 3, 47],
    ['sin nada, hasta el doble del mínimo', {}, 10, 3, 17],
    ['un máximo por debajo del mínimo no sirve', { max_stock_level: 5 }, 10, 3, 17],
    ['con existencias negativas también repone lo vendido', {}, 10, -5, 25],
    ['siempre pide al menos una', {}, 0, 0, 1],
  ])('%s', (_name, product, threshold, available, expected) => {
    expect(neededQuantity(product, threshold, available)).toBe(expected);
  });
});

describe('loadBulkPurchaseContext', () => {
  const many = (rows: any[] = []) => ({ findMany: jest.fn(async () => rows) });
  function prismaWith(products: any[], levels: any[]) {
    return {
      store_settings: {
        findFirst: jest.fn(async () => ({
          settings: { inventory: { low_stock_threshold: 10 } },
        })),
      },
      products: many(products),
      stock_levels: many(levels),
      stores: { findFirst: jest.fn(async () => ({ default_location_id: 6 })) },
      inventory_locations: many([
        { id: 5, name: 'A', is_default: true },
        { id: 6, name: 'B', is_default: false },
      ]),
      supplier_products: many([
        { product_id: 1, supplier_id: 10, cost_per_unit: '12.5', min_order_qty: null },
      ]),
      suppliers: many([{ id: 10, name: 'S', state: 'active' }]),
      purchase_orders: many(),
    } as any;
  }

  it('suma las bodegas, repone por variante y ordena lo más urgente primero', async () => {
    const prisma = prismaWith(
      [
        { id: 1, reorder_point: 10, product_variants: [] },
        { id: 2, reorder_point: 10, product_variants: [] },
        {
          id: 3,
          reorder_point: 4,
          product_variants: [
            { id: 31, track_inventory_override: null },
            { id: 32, track_inventory_override: null },
            { id: 33, track_inventory_override: false },
          ],
        },
      ],
      [
        { product_id: 1, product_variant_id: null, quantity_available: 4 },
        { product_id: 1, product_variant_id: null, quantity_available: 4 },
        { product_id: 2, product_variant_id: null, quantity_available: 11 },
        { product_id: 3, product_variant_id: 32, quantity_available: 9 },
      ],
    );
    const context = await loadBulkPurchaseContext(prisma, {
      store_id: 1,
      low_stock: { category_id: 7 },
    });
    expect(context.low_stock).toEqual([
      { product_id: 3, product_variant_id: 31, available: 0, needed: 8 },
      { product_id: 1, product_variant_id: null, available: 8, needed: 12 },
    ]);
    expect(context.locations.find((row) => row.is_default)?.id).toBe(6);
    expect(context.supplier_links[0].cost_per_unit).toBe(12.5);
  });

  it('acota proveedores y bodegas a la tienda', async () => {
    const prisma = prismaWith([], []);
    await loadBulkPurchaseContext(prisma, {
      store_id: 1,
      product_ids: [1],
      supplier_ids: [99],
    });
    const own = [{ store_id: 1 }, { store_id: null }];
    expect(prisma.suppliers.findMany.mock.calls[0][0].where.OR).toEqual(own);
    expect(
      prisma.supplier_products.findMany.mock.calls[0][0].where.suppliers.OR,
    ).toEqual(own);
    expect(
      prisma.inventory_locations.findMany.mock.calls[0][0].where,
    ).toMatchObject({ store_id: 1, is_active: true });
  });
});
