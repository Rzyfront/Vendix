import {
  loadComboLeaves,
  resolveComboAvailability,
} from './combo-availability.helper';

/**
 * QUI-432 — a combo outside restaurants is available while every tracked
 * product it includes covers `quantity per combo`; the storefront, the cart,
 * the checkout and the POS read it from here.
 */
describe('combo-availability.helper', () => {
  const STORE_ID = 9;
  const COMBO = 100;
  const VASO = 1;
  const LICUADORA = 2;
  const BOLSA = 3;
  const KIT = 50;

  type Item = {
    component_product_id: number;
    quantity: number;
    track?: boolean;
    name?: string;
    waste_percent?: number;
  };

  function recipe(productId: number, items: Item[], yieldQty = 1) {
    return {
      product_id: productId,
      yield_quantity: yieldQty,
      waste_percent: 0,
      items: items.map((i) => ({
        component_product_id: i.component_product_id,
        quantity: i.quantity,
        waste_percent: i.waste_percent ?? 0,
        waste_mode: 'percent',
        waste_absolute: 0,
        component_product: {
          id: i.component_product_id,
          name: i.name ?? `P${i.component_product_id}`,
          track_inventory: i.track ?? true,
          is_batch_produced: false,
        },
      })),
    };
  }

  function buildDb(opts: {
    industries?: string[];
    combos?: number[];
    recipes?: ReturnType<typeof recipe>[];
    stock?: Array<{ product_id: number; quantity_available: number }>;
  }) {
    return {
      stores: {
        findFirst: jest.fn().mockResolvedValue({ industries: opts.industries ?? ['retail'] }),
      },
      products: {
        findMany: jest
          .fn()
          .mockResolvedValue((opts.combos ?? [COMBO]).map((id) => ({ id }))),
      },
      recipes: {
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            (opts.recipes ?? []).filter((r) => where.product_id.in.includes(r.product_id)),
          ),
        ),
      },
      stock_levels: {
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            (opts.stock ?? []).filter((s) => where.product_id.in.includes(s.product_id)),
          ),
        ),
      },
    };
  }

  it('limits the combo by the scarcest tracked product (floor of stock / quantity)', async () => {
    const db = buildDb({
      recipes: [
        recipe(COMBO, [
          { component_product_id: VASO, quantity: 2, name: 'Vaso' },
          { component_product_id: LICUADORA, quantity: 1, name: 'Licuadora' },
        ]),
      ],
      stock: [
        { product_id: VASO, quantity_available: 7 },
        { product_id: LICUADORA, quantity_available: 2 },
        { product_id: LICUADORA, quantity_available: 3 },
      ],
    });
    const result = await resolveComboAvailability(db, STORE_ID, [COMBO]);
    expect(result.get(COMBO)).toMatchObject({ available: 3, limiting_component: 'Vaso' });
  });

  it('is sold out (0) when one included product has no stock, naming it', async () => {
    const db = buildDb({
      recipes: [
        recipe(COMBO, [
          { component_product_id: VASO, quantity: 2, name: 'Vaso' },
          { component_product_id: LICUADORA, quantity: 1, name: 'Licuadora' },
        ]),
      ],
      stock: [{ product_id: VASO, quantity_available: 10 }],
    });
    const result = await resolveComboAvailability(db, STORE_ID, [COMBO]);
    expect(result.get(COMBO)).toMatchObject({
      available: 0,
      limiting_component: 'Licuadora',
    });
  });

  it('ignores products that do not track inventory; none tracked → always available (null)', async () => {
    const db = buildDb({
      recipes: [recipe(COMBO, [{ component_product_id: BOLSA, quantity: 1, track: false }])],
    });
    const result = await resolveComboAvailability(db, STORE_ID, [COMBO]);
    expect(result.get(COMBO)).toMatchObject({ available: null });
    expect(db.stock_levels.findMany).not.toHaveBeenCalled();
  });

  it('restaurants keep today’s behavior: nothing is resolved', async () => {
    const db = buildDb({
      industries: ['restaurant'],
      recipes: [recipe(COMBO, [{ component_product_id: VASO, quantity: 1 }])],
    });
    expect((await resolveComboAvailability(db, STORE_ID, [COMBO])).size).toBe(0);
    expect(db.recipes.findMany).not.toHaveBeenCalled();
  });

  it('a combo without an active recipe (or an empty one) is absent, like at the commit', async () => {
    const db = buildDb({ recipes: [recipe(COMBO, [])] });
    expect((await loadComboLeaves(db, STORE_ID, [COMBO])).size).toBe(0);
    const none = buildDb({ recipes: [] });
    expect((await loadComboLeaves(none, STORE_ID, [COMBO])).size).toBe(0);
  });

  it('a product that is not a combo is never resolved', async () => {
    const db = buildDb({ combos: [] });
    expect((await loadComboLeaves(db, STORE_ID, [COMBO])).size).toBe(0);
    expect(db.recipes.findMany).not.toHaveBeenCalled();
  });

  it('nested combos explode to their leaves with the recipe yield', async () => {
    const db = buildDb({
      recipes: [
        recipe(COMBO, [
          { component_product_id: KIT, quantity: 1 },
          { component_product_id: VASO, quantity: 1 },
        ]),
        // KIT yields 2 units out of 4 Licuadoras → 2 Licuadoras per KIT.
        recipe(KIT, [{ component_product_id: LICUADORA, quantity: 4 }], 2),
      ],
    });
    const leaves = (await loadComboLeaves(db, STORE_ID, [COMBO])).get(COMBO);
    expect(leaves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ product_id: LICUADORA, quantity: 2 }),
        expect.objectContaining({ product_id: VASO, quantity: 1 }),
      ]),
    );
    expect(leaves?.some((l) => l.product_id === KIT)).toBe(false);
  });

  it('narrows the stock read with the POS display scope', async () => {
    const db = buildDb({
      recipes: [recipe(COMBO, [{ component_product_id: VASO, quantity: 1 }])],
      stock: [{ product_id: VASO, quantity_available: 4 }],
    });
    await resolveComboAvailability(db, STORE_ID, [COMBO], {
      stockLevelsWhere: { location_id: 77 },
    });
    expect(db.stock_levels.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          location_id: 77,
          product_id: { in: [VASO] },
          product_variant_id: null,
        }),
      }),
    );
  });
});
