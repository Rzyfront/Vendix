import { KitchenFireService } from './kitchen-fire.service';
import { addonServedInYieldUnit, canonicalUomCode } from './addon-consumption';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1000 — the kitchen fire also consumes the add-ons of the fired dishes,
 * once, with the same helpers the scheduled-order production uses.
 */
describe('KitchenFireService — add-ons (QUI-1000)', () => {
  const DISH = 50;
  const BIZCOCHO = 900;

  function addon(overrides: Record<string, unknown> = {}) {
    return {
      scope: 'per_unit',
      component_type: 'ingredient',
      component_product_id: 700,
      component_variant_id: null,
      quantity: '80',
      ...overrides,
    };
  }

  function build(
    opts: {
      schedule?: { produced_at: Date | null } | null;
      available?: number;
      shortage?: boolean;
      allowOversell?: boolean;
    } = {},
  ) {
    const recipesService = {
      explodeBom: jest.fn(async (id: number, mult: Record<number, number>) =>
        id === 90
          ? [{ component_product_id: 901, quantity: 200 * mult[90], depth: 1, path_recipe_ids: [90] }]
          : [{ component_product_id: 201, quantity: 100 * mult[id], depth: 1, path_recipe_ids: [id] }],
      ),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn(async (pid: number) => 1000 + pid),
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 10 } }),
    };
    const stockValidator = {
      resolveInventoryPolicy: jest
        .fn()
        .mockResolvedValue({ allowIngredientOveruse: false, allowOversell: opts.allowOversell ?? false }),
      assertIngredientsAvailable: jest.fn().mockResolvedValue([]),
      // QUI-1000 R4 — an add-on component is guarded like a product.
      assertLinesAvailable: opts.shortage
        ? jest.fn(async (demand: Array<{ product_id: number }>, o: { allowOversell?: boolean }) => {
            // Only the add-on component (#700) is short.
            const short = demand.some((l) => l.product_id === 700);
            if (!short) return [];
            if (o?.allowOversell) return [{ product_id: 700, requested: 160, available: 0 }];
            throw Object.assign(new Error('Sin stock suficiente'), { errorCode: 'INV_STOCK_INSUFFICIENT_LINES' });
          })
        : jest.fn().mockResolvedValue([]),
      findInsufficientLines: jest.fn(async () =>
        opts.available === undefined ? [] : [{ product_id: BIZCOCHO, available: opts.available }],
      ),
    };
    const tx = {
      orders: { findFirst: jest.fn().mockResolvedValue({ id: 100, state: 'processing' }) },
      kds: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      kds_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        updateMany: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve({ count: Array.isArray(where?.id?.in) ? where.id.in.length : 1 }),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      order_fulfillment_schedules: {
        findFirst: jest.fn().mockResolvedValue(opts.schedule ?? null),
      },
      recipes: {
        findMany: jest.fn(async ({ where }: any) =>
          where.product_id === BIZCOCHO ? [{ id: 90, product_variant_id: null }] : [],
        ),
      },
      products: { findFirst: jest.fn().mockResolvedValue({ is_batch_produced: true }) },
      kitchen_tickets: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 55, items: [{ id: 1, order_item_id: 10 }] }),
      },
      kitchen_ticket_items: { update: jest.fn().mockResolvedValue({}) },
      kitchen_ticket_item_exclusions: { createMany: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(undefined),
    };
    const service = new KitchenFireService(
      {} as any,
      recipesService as any,
      stockLevelManager as any,
      stockValidator as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
    return { service, tx, recipesService, stockLevelManager, stockValidator };
  }

  function context(
    options: unknown[] | undefined,
    dish: { quantity?: number; bomLines?: unknown[] } = {},
  ) {
    const orderItem = {
      id: 10,
      product_id: DISH,
      product_name: 'Torta',
      quantity: dish.quantity ?? 2,
      product_variant_id: null,
      ...(options ? { order_item_options: options } : {}),
    };
    return {
      order: { id: 100, order_number: 'ORD-1' },
      firedItemIds: [10],
      skippedItemIds: [],
      preparedItems: [
        {
          orderItem,
          recipeId: 7,
          bomLines: dish.bomLines ?? [{ component_product_id: 201, quantity: 100, depth: 1, path_recipe_ids: [7] }],
        },
      ],
      recipeLessItems: [],
      locationByProduct: new Map<number, number>([[201, 1201]]),
      businessDate: '2026-11-09',
      user_id: 9,
    } as any;
  }

  const moves = (m: { updateStock: jest.Mock }) =>
    m.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change, p.order_item_id]);

  it('un plato sin adiciones descuenta exactamente como hoy y no consulta adiciones ni agenda', async () => {
    const { service, tx, stockLevelManager, stockValidator } = build();
    await service.fireOrderItemsInTx(tx as any, 1, context(undefined));
    expect(moves(stockLevelManager)).toEqual([[201, -200, 10]]);
    expect(tx.order_fulfillment_schedules.findFirst).not.toHaveBeenCalled();
    expect(tx.recipes.findMany).not.toHaveBeenCalled();
    // The only guard run is the in-tx one for the dish, with the dish demand alone.
    expect(stockValidator.assertIngredientsAvailable).toHaveBeenCalledTimes(1);
    expect(stockValidator.assertIngredientsAvailable.mock.calls[0][0]).toEqual([
      { product_id: 201, quantity: 200, used_by: 'Torta' },
    ]);
  });

  it('al mandar a cocina descuenta también el componente de cada adición (por unidad × cantidad)', async () => {
    const { service, tx, stockLevelManager } = build();
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon(), addon({ scope: 'per_line', component_type: 'product', component_product_id: 800, quantity: '1' })]),
    );
    expect(moves(stockLevelManager)).toEqual([
      [201, -200, 10],
      [700, -160, 10],
      [800, -1, 10],
    ]);
    expect(tx.order_items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { inventory_consumed_at_fire: true } }),
    );
  });

  it('QUI-1000 R4: una adición con receta descuenta el stock de su insumo, nunca los ingredientes de su receta', async () => {
    const { service, tx, stockLevelManager, recipesService } = build();
    // Ganache (product 20) HAS an active recipe: it must not be exploded.
    tx.recipes.findMany.mockImplementation(async ({ where }: any) =>
      where.product_id === 20 ? [{ id: 2, product_variant_id: null }] : [],
    );
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon({ component_type: 'recipe', component_product_id: 20, quantity: '1' })]),
    );
    // 1 per unit x 2 units of the Ganache itself, from its own stock.
    expect(moves(stockLevelManager)).toEqual([
      [201, -200, 10],
      [20, -2, 10],
    ]);
    expect(recipesService.explodeBom).not.toHaveBeenCalledWith(2, expect.anything(), expect.anything(), expect.anything());
  });

  it('QUI-1000 R4: una preparación de lote como adición descuenta su stock, sin producir el faltante', async () => {
    const { service, tx, stockLevelManager } = build({ available: 1 });
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon({ component_type: 'recipe', component_product_id: BIZCOCHO, quantity: '1' })]),
    );
    // 2 needed, 1 on the shelf: the 2 leave the Bizcocho's stock, no flour.
    expect(moves(stockLevelManager)).toEqual([
      [201, -200, 10],
      [BIZCOCHO, -2, 10],
    ]);
  });

  it('QUI-1000 R4: convierte la adición a la unidad de stock del insumo (0.25 kg → 250 g)', async () => {
    const { service, tx, stockLevelManager } = build();
    (tx as any).products.findFirst = jest.fn().mockResolvedValue({
      stock_unit: 'g',
      stock_uom: { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
    });
    (tx as any).units_of_measure = {
      findMany: jest.fn().mockResolvedValue([
        { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
        { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: '1000' },
      ]),
    };
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon({ component_type: 'recipe', component_product_id: 20, quantity: '0.25', uom: 'kg' })]),
    );
    expect(moves(stockLevelManager)).toEqual([
      [201, -200, 10],
      [20, -500, 10], // 0.25 kg x 2 units = 500 g
    ]);
  });

  it('QUI-1000 R5: una adición con unidad incompatible con su insumo falla con error de negocio y no mueve stock', async () => {
    const { service, tx, stockLevelManager } = build();
    (tx as any).products.findFirst = jest.fn().mockResolvedValue({
      name: 'Vela',
      stock_unit: 'unit',
      stock_uom: { code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: '1' },
    });
    (tx as any).units_of_measure = {
      findMany: jest.fn().mockResolvedValue([
        { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
        { code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: '1' },
      ]),
    };
    await expect(
      service.fireOrderItemsInTx(
        tx as any,
        1,
        context([addon({ option_name: 'Vela extra', quantity: '250', uom: 'g' })]),
      ),
    ).rejects.toMatchObject({
      errorCode: 'OPT_UOM_INCOMPATIBLE',
      message: expect.stringContaining('La adición «Vela extra» usa la unidad g'),
    });
    // Nothing moved: neither 250 "units" of the add-on nor the dish. The claim
    // of `addons_consumed_at` ran on this same `tx`, so the error rolls it back.
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(tx.order_items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 10, addons_consumed_at: null } }),
    );
  });

  it('QUI-1000 R5: 250 g sobre un insumo en kg descuenta 1 kg (stock entero), nunca 0', async () => {
    const { service, tx, stockLevelManager } = build();
    (tx as any).products.findFirst = jest.fn().mockResolvedValue({
      name: 'Queso',
      stock_unit: 'kg',
      stock_uom: { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: '1000' },
    });
    (tx as any).units_of_measure = {
      findMany: jest.fn().mockResolvedValue([
        { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
        { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: '1000' },
      ]),
    };
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon({ scope: 'per_line', quantity: '250', uom: 'g' })]),
    );
    expect(moves(stockLevelManager)).toEqual([
      [201, -200, 10],
      [700, -1, 10],
    ]);
  });

  it('sin sobreventa: el faltante del insumo de una adición bloquea con el guard de productos antes de mover stock', async () => {
    const { service, tx, stockLevelManager, stockValidator } = build({ shortage: true });
    await expect(service.fireOrderItemsInTx(tx as any, 1, context([addon()]))).rejects.toMatchObject({
      errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
    });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    const [demand, opts] = stockValidator.assertLinesAvailable.mock.calls.at(-1)!;
    expect(demand).toEqual([expect.objectContaining({ product_id: 700, quantity: 160, used_by: 'Torta' })]);
    expect(opts).toEqual({ tx, allowOversell: false });
  });

  it('con sobreventa: el insumo de la adición sin stock se usa igual y queda en negativo (con aviso)', async () => {
    const { service, tx, stockLevelManager } = build({ shortage: true, allowOversell: true });
    const result: any = await service.fireOrderItemsInTx(tx as any, 1, context([addon()]));
    const addonMove = stockLevelManager.updateStock.mock.calls.map(([p]) => p).find((p) => p.product_id === 700);
    expect(addonMove).toEqual(
      expect.objectContaining({ quantity_change: -160, allow_negative: true, validate_availability: false }),
    );
    expect(JSON.stringify(result)).toContain('"product_id":700');
  });

  it('el plato y su adición comparten el insumo: la guarda suma las dos demandas sobre esa fila', async () => {
    // 1 Bizcocho on the shelf. The dish uses 1 (batch rule) and the add-on
    // "Extra bizcocho" takes 1 more from the SAME stock row.
    const { service, tx, stockLevelManager, stockValidator } = build({ available: 1 });
    await service.fireOrderItemsInTx(
      tx as any,
      1,
      context([addon({ component_type: 'recipe', component_product_id: BIZCOCHO, quantity: '1' })], {
        quantity: 1,
        bomLines: [{ component_product_id: BIZCOCHO, quantity: 1, depth: 1, path_recipe_ids: [7], batch_recipe_id: 90 }],
      }),
    );
    expect(moves(stockLevelManager)).toEqual([
      [BIZCOCHO, -1, 10],
      [BIZCOCHO, -1, 10],
    ]);
    const [demand] = stockValidator.assertLinesAvailable.mock.calls.at(-1)!;
    expect(demand.filter((d: any) => d.product_id === BIZCOCHO).reduce((a: number, d: any) => a + d.quantity, 0)).toBe(2);
  });

  it('cada línea reclama sus adiciones con su propio marcador antes de descontarlas', async () => {
    const { service, tx } = build();
    await service.fireOrderItemsInTx(tx as any, 1, context([addon()]));
    expect(tx.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: 10, addons_consumed_at: null },
      data: { addons_consumed_at: expect.any(Date) },
    });
  });

  it('una línea cuyas adiciones ya se descontaron no las vuelve a descontar', async () => {
    const { service, tx, stockLevelManager } = build();
    tx.order_items.updateMany.mockImplementation(({ where }: any) =>
      Promise.resolve({
        count: where?.addons_consumed_at === null ? 0 : Array.isArray(where?.id?.in) ? where.id.in.length : 1,
      }),
    );
    await service.fireOrderItemsInTx(tx as any, 1, context([addon()]));
    expect(moves(stockLevelManager)).toEqual([[201, -200, 10]]);
  });

  it('una sola vez: si la producción del pedido programado ya arrancó, el disparo no repite las adiciones', async () => {
    const { service, tx, stockLevelManager } = build({ schedule: { produced_at: new Date() } });
    await service.fireOrderItemsInTx(tx as any, 1, context([addon()]));
    expect(moves(stockLevelManager)).toEqual([[201, -200, 10]]);
  });

  describe('payload del ticket', () => {
    it('lista las adiciones con cantidad, imagen firmada (o null), nota y receta de la preparación', async () => {
      const { service } = build();
      const prisma = {
        products: {
          findMany: jest.fn().mockResolvedValue([
            { id: 700, product_images: [{ image_url: 'k/fresa.webp' }] },
            { id: BIZCOCHO, product_images: [] },
          ]),
        },
        recipes: { findMany: jest.fn().mockResolvedValue([{ id: 90, product_id: BIZCOCHO, product_variant_id: null }]) },
      };
      (service as any).prisma = prisma;
      (service as any).s3Service = { signUrl: jest.fn(async (k: string) => `signed:${k}`) };
      // The payload is mutated in place: `addons` is added by signTicketPayload.
      const ticket: { id: number; items: Array<Record<string, unknown>> } = {
        id: 55,
        items: [
          {
            id: 1,
            quantity: 2,
            order_item: {
              is_takeaway: false,
              order_item_options: [
                { id: 5, group_name: 'Extras', option_name: 'Fresas', scope: 'per_unit', component_type: 'ingredient', component_product_id: 700, component_variant_id: null, quantity: '80', uom: 'g', note: 'sin semillas' },
                { id: 6, group_name: 'Base', option_name: 'Bizcocho', scope: 'per_line', component_type: 'recipe', component_product_id: BIZCOCHO, component_variant_id: null, quantity: '1', uom: null, note: null },
              ],
            },
          },
          { id: 2, quantity: 1, order_item: { is_takeaway: true, order_item_options: [] } },
        ],
      };
      await (service as any).signTicketPayload(ticket);
      expect(ticket.items[0].addons).toEqual([
        expect.objectContaining({ name: 'Fresas', quantity: 160, image_url: 'signed:k/fresa.webp', note: 'sin semillas', recipe_id: null }),
        expect.objectContaining({ name: 'Bizcocho', quantity: 1, image_url: null, note: null, recipe_id: 90 }),
      ]);
      // S15: el ticket sigue trayendo `order_item_options` crudas además de `addons`.
      expect(ticket.items[0].order_item).toEqual({
        is_takeaway: false,
        order_item_options: [
          expect.objectContaining({ id: 5, option_name: 'Fresas', quantity: '80' }),
          expect.objectContaining({ id: 6, option_name: 'Bizcocho', quantity: '1' }),
        ],
      });
      // A dish without add-ons keeps its payload and gets an empty list.
      expect(ticket.items[1].addons).toEqual([]);
      expect(ticket.items[1].order_item).toEqual({ is_takeaway: true, order_item_options: [] });
    });

    /**
     * QUI-1000 R2 — el rol kitchen no puede leer `GET /store/uom`: el ticket
     * trae la cantidad servida ya en la unidad del rendimiento de la receta.
     */
    describe('served_in_yield_unit', () => {
      const GANACHE = 910;
      const VELA = 920;
      const units = [
        { code: 'g', dimension: 'mass', factor_to_base: '1.000000' },
        { code: 'kg', dimension: 'mass', factor_to_base: '1000.000000' },
        { code: 'unit', dimension: 'count', factor_to_base: '1.000000' },
      ];

      function decorate(options: Array<Record<string, unknown>>, recipes: Array<Record<string, unknown>>) {
        const { service } = build();
        const prisma = {
          products: { findMany: jest.fn().mockResolvedValue([]) },
          recipes: { findMany: jest.fn().mockResolvedValue(recipes) },
          units_of_measure: { findMany: jest.fn().mockResolvedValue(units) },
        };
        (service as any).prisma = prisma;
        (service as any).s3Service = { signUrl: jest.fn() };
        const ticket: any = {
          id: 56,
          items: [{ id: 1, quantity: 1, order_item: { is_takeaway: false, order_item_options: options } }],
        };
        return { prisma, ticket, run: () => (service as any).signTicketPayload(ticket) };
      }

      const option = (overrides: Record<string, unknown>) => ({
        id: 7,
        group_name: 'Cubierta',
        option_name: 'Ganache',
        scope: 'per_line',
        component_type: 'recipe',
        component_product_id: GANACHE,
        component_variant_id: null,
        quantity: '250',
        uom: 'g',
        note: null,
        ...overrides,
      });

      it('250 g sobre una receta que rinde en kg llega como 0.25 kg', async () => {
        const { ticket, run } = decorate(
          [option({})],
          [{ id: 77, product_id: GANACHE, product_variant_id: null, yield_unit: 'kg' }],
        );
        await run();
        expect(ticket.items[0].addons[0]).toEqual(
          expect.objectContaining({ quantity: 250, uom: 'g', recipe_id: 77, served_in_yield_unit: { quantity: 0.25, unit: 'kg' } }),
        );
      });

      it('misma unidad: la cantidad tal cual y sin leer el catálogo de UoM', async () => {
        const { prisma, ticket, run } = decorate(
          [option({})],
          [{ id: 77, product_id: GANACHE, product_variant_id: null, yield_unit: 'g' }],
        );
        await run();
        expect(ticket.items[0].addons[0].served_in_yield_unit).toEqual({ quantity: 250, unit: 'g' });
        expect(prisma.units_of_measure.findMany).not.toHaveBeenCalled();
      });

      it('unidades incompatibles (und vs g) o desconocidas: null', async () => {
        const { ticket, run } = decorate(
          [
            option({ id: 8, component_product_id: VELA, uom: 'unit', quantity: '1' }),
            option({ id: 9, uom: 'porción' }),
          ],
          [
            { id: 78, product_id: VELA, product_variant_id: null, yield_unit: 'g' },
            { id: 77, product_id: GANACHE, product_variant_id: null, yield_unit: 'kg' },
          ],
        );
        await run();
        expect(ticket.items[0].addons.map((a: any) => a.served_in_yield_unit)).toEqual([null, null]);
      });

      it('QUI-1000 R4 (P2-3): alias de unidad (unit vs unidad/und/u) no es «unidades distintas» ni lee el catálogo', async () => {
        const { prisma, ticket, run } = decorate(
          [
            option({ id: 8, uom: 'unit', quantity: '2' }),
            option({ id: 9, uom: 'und', quantity: '3' }),
            option({ id: 10, uom: 'U', quantity: '1' }),
          ],
          [{ id: 77, product_id: GANACHE, product_variant_id: null, yield_unit: 'unidad' }],
        );
        await run();
        expect(ticket.items[0].addons.map((a: any) => a.served_in_yield_unit)).toEqual([
          { quantity: 2, unit: 'unidad' },
          { quantity: 3, unit: 'unidad' },
          { quantity: 1, unit: 'unidad' },
        ]);
        expect(prisma.units_of_measure.findMany).not.toHaveBeenCalled();
      });

      it('QUI-1000 R4 (P2-3): alias contra el catálogo (gr → kg, «Litro» por nombre)', () => {
        const catalog = [
          ...units,
          { code: 'ml', name: 'Mililitro', dimension: 'volume', factor_to_base: '1' },
          { code: 'L', name: 'Litro', dimension: 'volume', factor_to_base: '1000' },
        ];
        expect(addonServedInYieldUnit(250, 'gr', 'kg', catalog)).toEqual({ quantity: 0.25, unit: 'kg' });
        expect(addonServedInYieldUnit(500, 'ml', 'Litro', catalog)).toEqual({ quantity: 0.5, unit: 'Litro' });
        expect(canonicalUomCode('Unidades')).toBe('unit');
        expect(canonicalUomCode('porción')).toBe('porción');
      });

      it('adiciones que no son preparación no llevan conversión', async () => {
        const { ticket, run } = decorate([option({ component_type: 'ingredient' })], []);
        await run();
        expect(ticket.items[0].addons[0]).toEqual(
          expect.objectContaining({ recipe_id: null, served_in_yield_unit: null }),
        );
      });
    });
  });

  describe('remake por merma', () => {
    const item = (id: number, cancellation_type: string) => ({
      id, product_id: DISH, product_name: 'Torta', quantity: 2, product_variant_id: null, notes: null,
      inventory_consumed_at_fire: true, cancellation_type, cancelled_at: new Date('2026-09-23T10:00:00Z'),
      products: { id: DISH, kds_id: null }, product_variants: null,
    });

    function resendHarness(items: any[], reason: 'remake_dish' | 'lost_command') {
      const orderState = reason === 'lost_command' ? 'processing' : 'cancelled';
      const { service, tx, stockLevelManager } = build();
      // Stateful claim: the marker is already set from the first fire, and a
      // reset by the resend clears it.
      let addonsMarked = true;
      const state = { reset: false };
      (tx as any).$queryRaw = jest.fn().mockResolvedValue([{ id: 100 }]);
      tx.orders.findFirst.mockResolvedValue({ id: 100, state: orderState });
      (tx as any).kitchen_ticket_items = { ...tx.kitchen_ticket_items, findFirst: jest.fn().mockResolvedValue(null) };
      tx.order_items.updateMany.mockImplementation(({ where, data }: any) => {
        if (data?.addons_consumed_at === null) {
          addonsMarked = false;
          state.reset = true;
          return Promise.resolve({ count: where.id.in.length });
        }
        if (where?.addons_consumed_at === null) {
          if (addonsMarked) return Promise.resolve({ count: 0 });
          addonsMarked = true;
          return Promise.resolve({ count: 1 });
        }
        return Promise.resolve({ count: Array.isArray(where?.id?.in) ? where.id.in.length : 1 });
      });
      const order = { id: 100, store_id: 1, order_number: 'ORD-100', table_sessions: [], order_items: items };
      const prisma: any = {
        stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
        orders: { findFirst: jest.fn().mockResolvedValue(order), findUnique: jest.fn().mockResolvedValue({ state: orderState }) },
        kds: { findFirst: jest.fn().mockResolvedValue({ id: 5 }) },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
        kitchen_tickets: { findMany: jest.fn().mockResolvedValue([]) },
        kitchen_ticket_items: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn((fn: (t: any) => Promise<unknown>) => fn(tx)),
      };
      (service as any).prisma = prisma;
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 2, user_id: 3 } as any);
      jest.spyOn(service as any, 'getBusinessDate').mockResolvedValue('2026-09-23');
      jest.spyOn(service, 'prepareFireContext').mockResolvedValue(context([addon()]) as any);
      return { service, tx, stockLevelManager, state, run: () => service.resendOrderItems({ order_id: 100, order_item_ids: items.map((i) => i.id), reason }) };
    }

    it('rehacer un plato por merma vuelve a descontar sus adiciones', async () => {
      const { tx, stockLevelManager, run } = resendHarness([item(10, 'after_fire_waste')], 'remake_dish');
      await run();
      expect(tx.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [10] } },
        data: { addons_consumed_at: null },
      });
      expect(moves(stockLevelManager)).toContainEqual([700, -160, 10]);
    });

    it('lost_command: un plato reusado (no merma) no reinicia el marcador de adiciones', async () => {
      const { tx, state, run } = resendHarness([item(10, 'after_fire_reused')], 'lost_command');
      await run();
      expect(state.reset).toBe(false);
      expect(tx.order_items.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { addons_consumed_at: null } }),
      );
    });

    it('rehacer tras cancelar un plato reusado también reinicia el marcador y vuelve a descontar sus adiciones', async () => {
      const { tx, stockLevelManager, run } = resendHarness([item(10, 'after_fire_reused')], 'remake_dish');
      await run();
      expect(tx.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [10] } },
        data: { addons_consumed_at: null },
      });
      expect(moves(stockLevelManager)).toContainEqual([700, -160, 10]);
    });

    it('un reenvío por merma que no se puede disparar no limpia el marcador de adiciones', async () => {
      const { service, state, run } = resendHarness([item(10, 'after_fire_waste')], 'remake_dish');
      jest.spyOn(service, 'prepareFireContext').mockResolvedValue(null as any);
      await expect(run()).rejects.toMatchObject({ errorCode: 'KITCHEN_FIRE_NOT_RESENDABLE' });
      expect(state.reset).toBe(false);
    });
  });
});
