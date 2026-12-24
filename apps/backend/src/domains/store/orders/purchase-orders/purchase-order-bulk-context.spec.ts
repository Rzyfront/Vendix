import {
  inheritedTaxes,
  loadBulkPurchaseContext,
  neededQuantity,
} from './purchase-order-bulk-context';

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

describe('inheritedTaxes', () => {
  const line = (over: any = {}) => ({
    quantity_ordered: 10,
    tax_rate: null,
    tax_type: 'iva',
    purchase_order_item_taxes: [],
    ...over,
  });

  it('distingue «sin impuesto» de «no se sabe»', () => {
    expect(inheritedTaxes(line())).toBeNull();
    expect(inheritedTaxes(line({ tax_rate: '0' }))).toEqual([]);
    expect(inheritedTaxes(line({ tax_rate: '19.00' }))).toEqual([
      { tax_type: 'iva', calc_mode: 'percent', tax_rate: 19 },
    ]);
  });

  it('hereda la tarifa y no el monto que imprimió la factura', () => {
    const [iva, ibua] = inheritedTaxes(
      line({
        purchase_order_item_taxes: [
          {
            tax_type: 'iva',
            calc_mode: 'percent',
            tax_rate: '19',
            base_mode: 'net_plus_prior',
            sequence: 30,
            is_inclusive: true,
            amount_override: '1899.99',
          },
          {
            tax_type: 'ibua',
            calc_mode: 'fixed_per_unit',
            fixed_amount_per_unit: null,
            tax_amount: '500',
            sequence: 10,
          },
        ],
      }),
    )!;
    expect(iva).toMatchObject({ tax_rate: 19, base_mode: 'net_plus_prior' });
    expect(iva).not.toHaveProperty('amount_override');
    // El costo heredado ya es el neto: el impuesto siempre se suma.
    expect(iva).not.toHaveProperty('is_inclusive');
    expect(ibua.fixed_amount_per_unit).toBe(50);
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
      $queryRaw: jest.fn(async () => []),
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

  it('sin proveedor vinculado usa el de la última compra, si se le puede pedir', async () => {
    const prisma = prismaWith([], []);
    prisma.supplier_products = many();
    prisma.$queryRaw = jest.fn(async () => [
      { item_id: 1, order_id: 1 },
      { item_id: 2, order_id: 2 },
    ]);
    const goods = { state: 'active', supplier_category: 'goods', store_id: null };
    const item = (product_id: number) => ({
      product_id,
      product_variant_id: null,
      quantity_ordered: 1,
      unit_price_net: '800',
      unit_cost: '800',
      tax_rate: '19',
      tax_type: 'iva',
      purchase_order_item_taxes: [],
    });
    // De la compra más reciente a la más vieja.
    prisma.purchase_orders.findMany.mockResolvedValueOnce([
      {
        supplier_id: 7,
        suppliers: { ...goods, state: 'inactive' },
        purchase_order_items: [item(1)],
      },
      {
        supplier_id: 8,
        suppliers: { ...goods, store_id: 99 },
        purchase_order_items: [item(1)],
      },
      { supplier_id: 10, suppliers: goods, purchase_order_items: [item(1)] },
      { supplier_id: 11, suppliers: goods, purchase_order_items: [item(1)] },
    ]);
    const context = await loadBulkPurchaseContext(prisma, {
      store_id: 1,
      product_ids: [1],
    });
    expect(context.supplier_links).toEqual([
      { product_id: 1, supplier_id: 10, cost_per_unit: null, min_order_qty: null },
    ]);
    expect(prisma.suppliers.findMany.mock.calls[0][0].where.id.in).toEqual([10]);
    expect(context.last_costs[2]).toMatchObject({
      supplier_id: 10,
      unit_price: 800,
      taxes: [{ tax_type: 'iva', tax_rate: 19 }],
    });
  });

  it('en una orden a medias solo viene en camino lo que falta por llegar', async () => {
    const prisma = prismaWith([], []);
    const line = (product_id: number, received: number) => ({
      product_id,
      product_variant_id: null,
      quantity_ordered: 20,
      quantity_received: received,
    });
    prisma.purchase_orders.findMany.mockResolvedValueOnce([
      {
        id: 7,
        order_number: 'PO-7',
        purchase_order_items: [line(1, 20), line(2, 5), line(3, 0)],
      },
    ]);
    const context = await loadBulkPurchaseContext(prisma, {
      store_id: 1,
      product_ids: [1, 2, 3],
    });
    expect(context.on_order.map((row) => row.product_id)).toEqual([2, 3]);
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
