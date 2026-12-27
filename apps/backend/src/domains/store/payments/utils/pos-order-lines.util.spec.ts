import { createPosOrderWithLines, loadPosLineCatalog } from './pos-order-lines.util';

describe('pos-order-lines.util (QUI-1396)', () => {
  describe('createPosOrderWithLines', () => {
    const line = (id: number, extra = {}) => ({
      products: { connect: { id } },
      product_name: `P${id}`,
      quantity: 1,
      ...extra,
    });

    function buildTx() {
      return {
        orders: { create: jest.fn(async (_args: any) => ({ id: 900, stores: { id: 3 } })) },
        order_items: {
          // La base no promete devolver las filas en orden.
          createManyAndReturn: jest.fn(async ({ data }: any) =>
            data.map((row: any, i: number) => ({ id: 61 + i, ...row })).reverse(),
          ),
        },
        order_item_taxes: { createMany: jest.fn() },
        order_item_options: { createMany: jest.fn() },
      };
    }

    it('una sola línea sigue por el create anidado de siempre', async () => {
      const tx = buildTx();
      const data = { store_id: 3, order_items: { create: [line(1)] } };
      await createPosOrderWithLines(tx, data);
      expect(tx.orders.create).toHaveBeenCalledWith({ data, include: { order_items: true, stores: true } });
      expect(tx.order_items.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('varias líneas: mismo orden que el create anidado y cada impuesto y adición en su línea', async () => {
      const tx = buildTx();
      const order = await createPosOrderWithLines(tx, {
        store_id: 3,
        order_items: {
          create: [
            line(1, {
              product_variants: { connect: { id: 10 } },
              applied_price_tier: { connect: { id: 2 } },
              order_item_taxes: { create: [{ tax_name: 'IVA' }, { tax_name: 'INC' }] },
            }),
            line(2, { order_item_options: { create: [{ option_name: 'Fresas' }] } }),
            { product_name: 'Trabajo', quantity: 2, order_item_taxes: { create: [{ tax_name: 'IVA' }] } },
          ],
        },
      });

      expect(tx.orders.create).toHaveBeenCalledWith({ data: { store_id: 3 }, include: { stores: true } });
      const rows = tx.order_items.createManyAndReturn.mock.calls[0][0].data;
      expect(rows.map((r: any) => [r.order_id, r.product_name, r.product_id, r.product_variant_id, r.applied_price_tier_id])).toEqual([
        [900, 'Trabajo', null, null, null],
        [900, 'P2', 2, null, null],
        [900, 'P1', 1, 10, 2],
      ]);
      expect(rows.some((r: any) => 'products' in r || 'order_item_taxes' in r)).toBe(false);
      expect(tx.order_item_taxes.createMany).toHaveBeenCalledWith({
        data: [
          { tax_name: 'IVA', order_item_id: 61 },
          { tax_name: 'IVA', order_item_id: 63 },
          { tax_name: 'INC', order_item_id: 63 },
        ],
      });
      expect(tx.order_item_options.createMany).toHaveBeenCalledWith({
        data: [{ option_name: 'Fresas', order_item_id: 62 }],
      });
      expect(order.order_items.map((i: any) => i.id)).toEqual([61, 62, 63]);
      expect(order.stores).toEqual({ id: 3 });
    });

    // Orden que deja el `create` anidado, medido contra Postgres.
    it.each([
      ['solo catálogo', ['c1', 'c2', 'c3', 'c4'], ['c4', 'c3', 'c2', 'c1']],
      ['solo personalizadas', ['x1', 'x2', 'x3', 'x4'], ['x1', 'x2', 'x3', 'x4']],
      ['catálogo primero, mezcladas', ['c1', 'x2', 'c3', 'x4'], ['x2', 'x4', 'c3', 'c1']],
      ['personalizada primero, mezcladas', ['x1', 'c2', 'x3', 'c4'], ['x1', 'x3', 'c4', 'c2']],
    ])('orden de las líneas en el recibo: %s', async (_name, sold, saved) => {
      const tx = buildTx();
      await createPosOrderWithLines(tx, {
        store_id: 3,
        order_items: {
          create: sold.map((name, i) => ({
            product_name: name,
            quantity: 1,
            ...(name.startsWith('c') ? { products: { connect: { id: i + 1 } } } : {}),
          })),
        },
      });
      const rows = tx.order_items.createManyAndReturn.mock.calls[0][0].data;
      expect(rows.map((r: any) => r.product_name)).toEqual(saved);
    });
  });

  describe('loadPosLineCatalog', () => {
    const build = () => ({
      tx: {
        products: { findMany: jest.fn(async () => [{ id: 1 }, { id: 2 }]) },
        product_variants: { findMany: jest.fn(async () => [{ id: 10, product_id: 1 }]) },
      },
      taxes: { loadProductTaxAssignments: jest.fn(async (_ids: number[], _options: any) => new Map()) },
    });

    it('con un solo producto (o personalizados) no junta nada', async () => {
      const { tx, taxes } = build();
      expect(
        await loadPosLineCatalog(tx, taxes, 3, [
          { product_id: 1 },
          { product_id: 1, product_variant_id: 10 },
          { product_id: 2, item_type: 'custom' },
        ]),
      ).toBeNull();
      expect(tx.products.findMany).not.toHaveBeenCalled();
    });

    it('lee solo productos de la tienda y la variante solo vale con su producto', async () => {
      const { tx, taxes } = build();
      const catalog = await loadPosLineCatalog(tx, taxes, 3, [
        { product_id: 1, product_variant_id: 10 },
        { product_id: 2, product_variant_id: 10 },
      ]);
      expect((tx.products.findMany.mock.calls as any)[0][0].where).toEqual({ id: { in: [1, 2] }, store_id: 3 });
      expect(taxes.loadProductTaxAssignments).toHaveBeenCalledWith([1, 2], { client: tx, store_id: 3 });
      expect(catalog!.variants.has('1:10')).toBe(true);
      expect(catalog!.variants.has('2:10')).toBe(false);
    });
  });
});
