import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import {
  expandProduction,
  ProductionLineInput,
  ScheduledOrderProductionService,
} from './scheduled-order-production.service';

// Receta de la torta mediana (id 1): por unidad 300 g harina (#501) y 2 huevos (#502).
// Receta de la ganache (id 2): por g de ganache 0.6 g chocolate (#601) y 0.4 g crema (#602).
const RECIPES: Record<number, Array<{ component_product_id: number; quantity: number }>> = {
  1: [
    { component_product_id: 501, quantity: 300 },
    { component_product_id: 502, quantity: 2 },
  ],
  2: [
    { component_product_id: 601, quantity: 0.6 },
    { component_product_id: 602, quantity: 0.4 },
  ],
};
const RECIPE_BY_PRODUCT: Record<number, number> = { 10: 1, 20: 2 };

/**
 * Atribución del consumo a la sesión del día de la planta (production-attribution.util).
 * Por defecto: productos sin planta propia, tienda sin plantas y sin sesiones abiertas.
 */
function attributionTx(
  over: {
    products?: Array<{ id: number; production_plant_id: number | null }>;
    defaultPlant?: { id: number } | null;
    inactivePlants?: number[];
    openSessions?: Array<{ id: number; user_id: number; plant_id: number | null; started_at: Date }>;
  } = {},
) {
  return {
    products: { findMany: jest.fn().mockResolvedValue(over.products ?? []) },
    manufacturing_plants: {
      findFirst: jest.fn().mockResolvedValue(over.defaultPlant ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        (where.id.in as number[])
          .filter((id) => !(over.inactivePlants ?? []).includes(id))
          .map((id) => ({ id })),
      ),
    },
    production_sessions: {
      findMany: jest.fn(async ({ where }: any) =>
        (over.openSessions ?? [])
          .filter((s) => s.plant_id === where.plant_id)
          .sort((a, b) => a.started_at.getTime() - b.started_at.getTime()),
      ),
    },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
  };
}

const findRecipe = jest.fn(async (product_id: number) => RECIPE_BY_PRODUCT[product_id] ?? null);
const explode = jest.fn(async (recipe_id: number, units: number) =>
  RECIPES[recipe_id].map((l) => ({ component_product_id: l.component_product_id, quantity: l.quantity * units })),
);

function torta(overrides: Partial<ProductionLineInput> = {}): ProductionLineInput {
  return {
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    product_type: 'prepared',
    inventory_consumed: false,
    options: [
      // Fresas 80 g por unidad (insumo directo).
      { scope: 'per_unit', component_type: 'ingredient', component_product_id: 700, component_variant_id: null, quantity: 80 },
      // Ganache 150 g por unidad (preparación con receta: se descuenta SU stock).
      { scope: 'per_unit', component_type: 'recipe', component_product_id: 20, component_variant_id: null, quantity: 150 },
      // Vela: una por línea (producto vendible).
      { scope: 'per_line', component_type: 'product', component_product_id: 800, component_variant_id: null, quantity: 1 },
    ],
    ...overrides,
  };
}

function qty(consumption: Array<{ product_id: number; quantity: number }>, product_id: number) {
  return consumption.find((c) => c.product_id === product_id)?.quantity;
}

describe('expandProduction', () => {
  it('consolida receta base + adiciones (por unidad × cantidad, por línea × 1)', async () => {
    const { consumption, addon_consumption, consumed_line_ids } = await expandProduction(
      [torta()],
      findRecipe,
      explode,
    );
    expect(qty(consumption, 501)).toBe(600); // harina 300 × 2
    expect(qty(consumption, 502)).toBe(4);
    expect(qty(consumption, 700)).toBe(160); // fresas 80 × 2
    expect(qty(consumption, 20)).toBe(300); // ganache 150 × 2, de SU stock
    expect(qty(consumption, 800)).toBe(1); // vela por línea
    expect(consumed_line_ids).toEqual([1]);
    // La parte de adiciones, aparte, para aplicarle la política de sobreventa.
    expect(addon_consumption).toEqual([
      { product_id: 700, variant_id: null, quantity: 160 },
      { product_id: 20, variant_id: null, quantity: 300 },
      { product_id: 800, variant_id: null, quantity: 1 },
    ]);
  });

  it('QUI-1000 R4: una adición con receta descuenta el stock de su insumo, nunca los ingredientes de su receta', async () => {
    findRecipe.mockClear();
    explode.mockClear();
    const { consumption } = await expandProduction(
      [torta({ inventory_consumed: true, options: [torta().options[1]] })],
      findRecipe,
      explode,
    );
    expect(consumption).toEqual([{ product_id: 20, variant_id: null, quantity: 300 }]);
    expect(qty(consumption, 601)).toBeUndefined();
    expect(qty(consumption, 602)).toBeUndefined();
    expect(explode).not.toHaveBeenCalled();
    expect(findRecipe).not.toHaveBeenCalled();
  });

  it('QUI-1000 R4: convierte la cantidad de la adición a la unidad de stock del insumo', async () => {
    const addonToStock = jest.fn(async (_id: number, quantity: number, uom: string | null | undefined) =>
      uom === 'kg' ? quantity * 1000 : quantity,
    );
    const { consumption } = await expandProduction(
      [
        torta({
          inventory_consumed: true,
          options: [
            { scope: 'per_unit', component_type: 'recipe', component_product_id: 20, component_variant_id: null, quantity: 0.25, uom: 'kg' },
          ],
        }),
      ],
      findRecipe,
      explode,
      addonToStock,
    );
    // 0.25 kg × 2 unidades; the 4th argument names the add-on in a unit error (R5).
    expect(addonToStock).toHaveBeenCalledWith(20, 0.5, 'kg', undefined);
    expect(consumption).toEqual([{ product_id: 20, variant_id: null, quantity: 500 }]);
  });

  it('QUI-1000 R4: líneas con adiciones ya consumidas (addons_consumed_at) no las vuelven a descontar', async () => {
    const { consumption, addon_consumption } = await expandProduction(
      [torta({ inventory_consumed: true, addons_consumed: true })],
      findRecipe,
      explode,
    );
    expect(consumption).toEqual([]);
    expect(addon_consumption).toEqual([]);
  });

  it('suma el mismo insumo de varias líneas en un solo consumo', async () => {
    const { consumption } = await expandProduction(
      [torta({ options: [] }), torta({ id: 2, quantity: 1, options: [] })],
      findRecipe,
      explode,
    );
    expect(consumption.filter((c) => c.product_id === 501)).toEqual([
      { product_id: 501, variant_id: null, quantity: 900 },
    ]);
  });

  it('no repite la receta de una línea ya consumida; sus adiciones sí cuentan', async () => {
    const { consumption, consumed_line_ids } = await expandProduction(
      [torta({ inventory_consumed: true })],
      findRecipe,
      explode,
    );
    expect(qty(consumption, 501)).toBeUndefined();
    expect(qty(consumption, 700)).toBe(160);
    expect(consumed_line_ids).toEqual([]);
  });

  it('línea sin receta (vela suelta) no se marca: se descuenta al entregar', async () => {
    const { consumption, consumed_line_ids } = await expandProduction(
      [torta({ id: 5, product_id: 800, product_type: 'physical', quantity: 1, options: [] })],
      findRecipe,
      explode,
    );
    expect(consumption).toEqual([]);
    expect(consumed_line_ids).toEqual([]);
  });
});

describe('ScheduledOrderProductionService.start', () => {
  function build(lines: unknown[]) {
    const tx = {
      ...attributionTx(),
      order_items: {
        findMany: jest.fn().mockResolvedValue(lines),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      recipes: {
        findMany: jest.fn(async ({ where }: { where: { product_id: number } }) =>
          RECIPE_BY_PRODUCT[where.product_id] ? [{ id: RECIPE_BY_PRODUCT[where.product_id], product_variant_id: null }] : [],
        ),
      },
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(9),
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 100 } }),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    };
    const eventEmitter = { emit: jest.fn() };
    const service = new ScheduledOrderProductionService(
      {} as any,
      { registerProductionStartHook: jest.fn() } as any,
      { explodeBom: jest.fn(async (id: number, mult: Record<number, number>) => explode(id, mult[id])) } as any,
      stockLevelManager as any,
      { resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, allowOversell: false }), assertLinesAvailable: jest.fn().mockResolvedValue([]) } as any,
      eventEmitter as any,
      {} as any,
    );
    return { service, tx, stockLevelManager, eventEmitter };
  }

  const row = {
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    products: { product_type: 'prepared' },
    order_item_options: [
      { scope: 'per_unit', component_type: 'ingredient', component_product_id: 700, component_variant_id: null, quantity: '80' },
    ],
  };

  it('consume con movimientos `consumption`, marca la línea y emite el costo tras el commit', async () => {
    const { service, tx, stockLevelManager, eventEmitter } = build([row]);
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

    const calls = stockLevelManager.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change, p.movement_type]);
    expect(calls).toEqual([
      [501, -600, 'consumption'],
      [502, -4, 'consumption'],
      [700, -160, 'consumption'],
    ]);
    expect(stockLevelManager.releaseReservationQuantity).toHaveBeenCalledWith(
      'order', 40, 10, null, 2, 'cancelled', tx, { decrementOnHand: false },
    );
    expect(tx.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1] }, inventory_consumed_at_fire: false },
      data: { inventory_consumed_at_fire: true },
    });
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    (after as () => void)();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'scheduled_order.produced',
      expect.objectContaining({ schedule_id: 7, order_id: 40, total_cost: 300, consumed_line_count: 3 }),
    );
  });

  describe('atribución a la sesión de producción de la planta', () => {
    const ganache = {
      ...row,
      id: 2,
      product_id: 20,
      quantity: 100,
      order_item_options: [],
    };
    type Movement = {
      production_session_id: number | null;
      production_plant_id: number | null;
      production_business_date: Date | null;
    };
    const movements = (stockLevelManager: {
      updateStock: jest.Mock;
    }): Record<number, Movement> =>
      Object.fromEntries(
        stockLevelManager.updateStock.mock.calls.map(([p]) => [
          p.product_id,
          {
            production_session_id: p.production_session_id ?? null,
            production_plant_id: p.production_plant_id ?? null,
            production_business_date: p.production_business_date ?? null,
          },
        ]),
      );

    beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-12-01T15:00:00.000Z')));
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('con sesión abierta de la planta del producto (o de la planta por defecto) cada consumo se estampa con la sesión de SU planta', async () => {
      const { service, tx, stockLevelManager } = build([row, ganache]);
      Object.assign(
        tx,
        attributionTx({
          // La torta tiene planta propia (1); la ganache va a la planta por defecto (2).
          products: [
            { id: 10, production_plant_id: 1 },
            { id: 20, production_plant_id: null },
          ],
          defaultPlant: { id: 2 },
          openSessions: [
            { id: 56, user_id: 9, plant_id: 1, started_at: new Date('2026-12-01T13:00:00Z') },
            { id: 55, user_id: 8, plant_id: 1, started_at: new Date('2026-12-01T12:00:00Z') },
            { id: 60, user_id: 8, plant_id: 2, started_at: new Date('2026-12-01T12:30:00Z') },
          ],
        }),
      );

      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

      const bySession = (id: number) => ({
        production_session_id: id,
        production_plant_id: null,
        production_business_date: null,
      });
      // Planta 1: la primera sesión abierta de hoy (55); planta 2: la suya (60).
      expect(movements(stockLevelManager)).toEqual({
        501: bySession(55),
        502: bySession(55),
        700: bySession(55),
        601: bySession(60),
        602: bySession(60),
      });
      expect(tx.production_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            store_id: 3,
            plant_id: 1,
            status: 'open',
            business_date: new Date('2026-12-01T00:00:00.000Z'),
          },
        }),
      );
    });

    it('si la planta propia del producto está desactivada, su consumo va a la planta por defecto', async () => {
      const { service, tx, stockLevelManager } = build([row]);
      Object.assign(
        tx,
        attributionTx({
          products: [{ id: 10, production_plant_id: 1 }],
          defaultPlant: { id: 2 },
          inactivePlants: [1],
          openSessions: [
            { id: 55, user_id: 8, plant_id: 1, started_at: new Date('2026-12-01T12:00:00Z') },
            { id: 60, user_id: 8, plant_id: 2, started_at: new Date('2026-12-01T12:30:00Z') },
          ],
        }),
      );

      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

      expect(Object.values(movements(stockLevelManager)).map((m) => m.production_session_id)).toEqual(
        expect.arrayContaining([60]),
      );
      expect(
        Object.values(movements(stockLevelManager)).every((m) => m.production_session_id === 60),
      ).toBe(true);
      expect(tx.manufacturing_plants.findMany).toHaveBeenCalledWith({
        where: { id: { in: [1] }, store_id: 3, is_active: true },
        select: { id: true },
      });
    });

    it('prefiere la sesión de la planta del operador que pasa el pedido a producción', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, user_id: 9 } as any);
      const { service, tx, stockLevelManager } = build([row]);
      Object.assign(
        tx,
        attributionTx({
          products: [{ id: 10, production_plant_id: 1 }],
          openSessions: [
            { id: 55, user_id: 8, plant_id: 1, started_at: new Date('2026-12-01T12:00:00Z') },
            { id: 56, user_id: 9, plant_id: 1, started_at: new Date('2026-12-01T13:00:00Z') },
          ],
        }),
      );

      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

      Object.values(movements(stockLevelManager)).forEach((m) =>
        expect(m.production_session_id).toBe(56),
      );
    });

    it('sin sesión abierta de la planta NO bloquea: consume igual y deja planta + día de negocio pendientes de atribuir', async () => {
      const { service, tx, stockLevelManager, eventEmitter } = build([row, ganache]);
      Object.assign(
        tx,
        attributionTx({
          products: [
            { id: 10, production_plant_id: 1 },
            { id: 20, production_plant_id: null },
          ],
          defaultPlant: { id: 2 },
          // Solo la planta 2 tiene sesión abierta hoy.
          openSessions: [{ id: 60, user_id: 8, plant_id: 2, started_at: new Date('2026-12-01T12:30:00Z') }],
        }),
      );

      const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

      const pendingPlant1 = {
        production_session_id: null,
        production_plant_id: 1,
        production_business_date: new Date('2026-12-01T00:00:00.000Z'),
      };
      const m = movements(stockLevelManager);
      expect(m[501]).toEqual(pendingPlant1);
      expect(m[502]).toEqual(pendingPlant1);
      expect(m[700]).toEqual(pendingPlant1);
      expect(m[601]).toMatchObject({ production_session_id: 60 });
      expect(m[602]).toMatchObject({ production_session_id: 60 });
      (after as () => void)();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'scheduled_order.produced',
        expect.objectContaining({ total_cost: 500, consumed_line_count: 5 }),
      );
    });

    it('tienda sin plantas y sin sesión: el consumo queda pendiente sin planta, con el día de negocio de la tienda', async () => {
      const { service, tx, stockLevelManager } = build([row]);

      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

      Object.values(movements(stockLevelManager)).forEach((m) =>
        expect(m).toEqual({
          production_session_id: null,
          production_plant_id: null,
          production_business_date: new Date('2026-12-01T00:00:00.000Z'),
        }),
      );
    });
  });

  it('QUI-989: si al cobrar no se disparó nada, iniciar descuenta la receta base una sola vez, más las adiciones', async () => {
    const { service, tx, stockLevelManager } = build([row]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    const harina = stockLevelManager.updateStock.mock.calls.filter(([p]) => p.product_id === 501);
    expect(harina).toHaveLength(1);
    expect(harina[0][0].quantity_change).toBe(-600);
    expect(stockLevelManager.updateStock.mock.calls.some(([p]) => p.product_id === 700)).toBe(true);
  });

  describe('QUI-990 — preparaciones por lote', () => {
    // Torta (receta 1) lleva 1 Bizcocho (producto 900, de lote, receta 90: 200 g harina #901 por unidad).
    const BIZCOCHO = 900;
    const tortaRow = { ...row, quantity: 2, order_item_options: [] };

    function buildBatch(batchStock: number) {
      const base = build([tortaRow]);
      const recipes = {
        explodeBom: jest.fn(
          async (id: number, mult: Record<number, number>, _tx?: unknown, options?: { stopAtBatchProduced?: boolean }) => {
            if (id === 90) {
              return [{ component_product_id: 901, quantity: 200 * mult[90], depth: 1, path_recipe_ids: [90] }];
            }
            if (options?.stopAtBatchProduced) {
              return [
                { component_product_id: BIZCOCHO, quantity: 1 * mult[1], batch_recipe_id: 90, depth: 1, path_recipe_ids: [1] },
                { component_product_id: 502, quantity: 2 * mult[1], depth: 1, path_recipe_ids: [1] },
              ];
            }
            return explode(id, mult[id]);
          },
        ),
      };
      const stockValidator = {
        resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, allowOversell: false }),
        assertLinesAvailable: jest.fn().mockResolvedValue([]),
        findInsufficientLines: jest.fn(async (lines: Array<{ product_id: number; quantity: number }>) =>
          lines
            .filter((l) => l.product_id === BIZCOCHO && l.quantity > batchStock)
            .map((l) => ({ product_id: l.product_id, available: batchStock })),
        ),
      };
      const service = new ScheduledOrderProductionService(
        {} as any,
        { registerProductionStartHook: jest.fn() } as any,
        recipes as any,
        base.stockLevelManager as any,
        stockValidator as any,
        base.eventEmitter as any,
        {} as any,
      );
      base.stockLevelManager.getDefaultLocationForProduct.mockImplementation(async (pid: number) => 1000 + pid);
      return { ...base, service };
    }

    const moves = (m: { updateStock: jest.Mock }) =>
      m.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change, p.location_id]);

    it('con stock de lote lo consume y no toca los insumos del Bizcocho', async () => {
      const { service, tx, stockLevelManager } = buildBatch(4);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(moves(stockLevelManager)).toEqual([
        [BIZCOCHO, -2, 1000 + BIZCOCHO],
        [502, -4, 1502],
      ]);
    });

    it('sin stock de lote consume los insumos de su receta', async () => {
      const { service, tx, stockLevelManager } = buildBatch(0);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(moves(stockLevelManager)).toEqual([
        [901, -400, 1901],
        [502, -4, 1502],
      ]);
    });

    it('con stock parcial usa lo que hay y produce lo que falta', async () => {
      const { service, tx, stockLevelManager } = buildBatch(1);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(moves(stockLevelManager)).toEqual([
        [BIZCOCHO, -1, 1000 + BIZCOCHO],
        [901, -200, 1901],
        [502, -4, 1502],
      ]);
    });
  });

  it('QUI-1000: enviar a cocina y luego pasar a producción no descuenta las adiciones dos veces', async () => {
    // The fire already consumed the dish AND its add-ons and marked both.
    const { service, tx, stockLevelManager } = build([
      { ...row, inventory_consumed_at_fire: true, addons_consumed_at: new Date('2026-11-09T15:00:00Z') },
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('QUI-1000: una línea disparada antes de este cambio (adiciones sin descontar) las descuenta al iniciar, como antes', async () => {
    const { service, tx, stockLevelManager } = build([
      { ...row, inventory_consumed_at_fire: true, addons_consumed_at: null },
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change])).toEqual([[700, -160]]);
    expect(tx.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: 1, addons_consumed_at: null },
      data: { addons_consumed_at: expect.any(Date) },
    });
  });

  it('QUI-1000: si otra operación ya reclamó las adiciones de la línea, el inicio no las descuenta', async () => {
    const { service, tx, stockLevelManager } = build([{ ...row, products: { product_type: 'standard' } }]);
    tx.order_items.updateMany.mockImplementation(async ({ where }: any) => ({
      count: where?.addons_consumed_at === null ? 0 : 1,
    }));
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('QUI-1000: una línea sin disparar sigue descontando sus adiciones al iniciar (como hoy)', async () => {
    const { service, tx, stockLevelManager } = build([{ ...row, products: { product_type: 'standard' } }]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change])).toEqual([[700, -160]]);
  });

  describe('QUI-1000 R4 — la adición descuenta el stock de su insumo (aprobado por Rafael)', () => {
    const BIZCOCHO = 900;
    function withRecipeAddon(policy: { allowOversell: boolean }, guard: jest.Mock) {
      const addonRow = {
        ...row,
        products: { product_type: 'standard' },
        order_item_options: [
          { scope: 'per_unit', component_type: 'recipe', component_product_id: BIZCOCHO, component_variant_id: null, quantity: '1' },
        ],
      };
      const base = build([addonRow]);
      // The Bizcocho HAS a recipe (200 g harina #901): it must never be exploded.
      (base.tx as any).recipes.findMany = jest.fn(async ({ where }: any) =>
        where.product_id === BIZCOCHO ? [{ id: 90, product_variant_id: null }] : [],
      );
      const explodeBom = jest.fn(async (id: number, mult: Record<number, number>) => [
        { component_product_id: 901, quantity: 200 * mult[id], depth: 1, path_recipe_ids: [id] },
      ]);
      const service = new ScheduledOrderProductionService(
        {} as any,
        { registerProductionStartHook: jest.fn() } as any,
        { explodeBom } as any,
        base.stockLevelManager as any,
        {
          resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, ...policy }),
          assertLinesAvailable: guard,
        } as any,
        base.eventEmitter as any,
        {} as any,
      );
      return { ...base, service, explodeBom };
    }

    it('descuenta el Bizcocho (insumo de la adición), nunca la harina de su receta', async () => {
      const guard = jest.fn().mockResolvedValue([]);
      const { service, tx, stockLevelManager, explodeBom } = withRecipeAddon({ allowOversell: false }, guard);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(stockLevelManager.updateStock.mock.calls.map(([p]) => [p.product_id, p.quantity_change])).toEqual([
        [BIZCOCHO, -2],
      ]);
      expect(explodeBom).not.toHaveBeenCalled();
      // Mismo guard que un producto, con la política de sobreventa.
      expect(guard).toHaveBeenCalledWith(
        [{ product_id: BIZCOCHO, product_variant_id: null, quantity: 2 }],
        { tx, allowOversell: false },
      );
    });

    it('sin stock y con sobreventa permitida: se usa igual y el stock queda negativo', async () => {
      const guard = jest.fn().mockResolvedValue([{ product_id: BIZCOCHO, requested: 2, available: 0 }]);
      const { service, tx, stockLevelManager } = withRecipeAddon({ allowOversell: true }, guard);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(guard).toHaveBeenCalledWith(expect.any(Array), { tx, allowOversell: true });
      const [move] = stockLevelManager.updateStock.mock.calls.map(([p]) => p);
      expect(move).toEqual(
        expect.objectContaining({ product_id: BIZCOCHO, quantity_change: -2, allow_negative: true, validate_availability: false }),
      );
    });

    it('sin stock y sin sobreventa: bloquea con «Sin stock suficiente» y no mueve nada', async () => {
      const guard = jest.fn().mockRejectedValue(new Error('Sin stock suficiente: Bizcocho (pedido 2, disponible 0).'));
      const { service, tx, stockLevelManager } = withRecipeAddon({ allowOversell: false }, guard);
      await expect(service.start(tx as any, { id: 7, store_id: 3, order_id: 40 })).rejects.toThrow('Sin stock suficiente');
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    });
  });

  it('QUI-1012: venta cerrada programada después: lo descontado al cerrar no se vuelve a descontar; un preparado sin descontar se descuenta al iniciar', async () => {
    // Línea 2: descontada al cerrar la venta (`inventory_committed`). Línea 1:
    // preparado que el cierre no descontó (pendiente de cocina / sin inventario).
    const committed = { ...row, id: 2, product_id: 11, inventory_committed: true, order_item_options: [] };
    const { service, tx, stockLevelManager, eventEmitter } = build([committed, row]);
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });

    expect(stockLevelManager.updateStock.mock.calls.map(([p]) => p.product_id)).toEqual([501, 502, 700]);
    expect(tx.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1] }, inventory_consumed_at_fire: false },
      data: { inventory_consumed_at_fire: true },
    });
    (after as () => void)();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'scheduled_order.produced',
      expect.objectContaining({ order_id: 40, total_cost: 300 }),
    );
  });

  it('segundo inicio sobre líneas ya consumidas y sin adiciones no mueve stock', async () => {
    const { service, tx, stockLevelManager } = build([
      { ...row, inventory_consumed_at_fire: true, order_item_options: [] },
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(tx.order_items.updateMany).not.toHaveBeenCalled();
  });
});


describe('ScheduledOrderProductionService.sendToKitchen (QUI-989)', () => {
  function build(opts: { status?: string; items?: Array<{ id: number }>; auto?: boolean } = {}) {
    const schedule = { id: 7, store_id: 3, order_id: 40, status: opts.status ?? 'scheduled' };
    const client = {
      order_items: { findMany: jest.fn().mockResolvedValue(opts.items ?? [{ id: 11 }, { id: 12 }]) },
    };
    const prisma = {
      order_fulfillment_schedules: {
        findFirst: jest.fn().mockResolvedValue(schedule),
      },
      withoutScope: jest.fn().mockReturnValue(client),
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: { restaurant: { auto_delivery: opts.auto === true } } }),
      },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ state: 'processing', channel: 'pos', delivery_type: 'pickup' }),
      },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          { id: 21, item_type: 'physical', products: { product_type: 'physical', kds_delivery: null } },
        ]),
      },
    };
    const events = { emit: jest.fn() };
    const scheduledOrders = {
      registerProductionStartHook: jest.fn(),
      transition: jest.fn().mockResolvedValue({ ...schedule, status: 'in_production' }),
      transitionInTx: jest.fn().mockResolvedValue({ ...schedule, status: 'in_production' }),
    };
    const fireTx = { marker: 'fire-tx' };
    // The real fire runs `withinTx` inside its own transaction, then commits.
    const kitchenFire = {
      fireOrderItems: jest.fn(async (_dto: unknown, opts?: { withinTx?: (tx: unknown, after: Array<() => void>) => Promise<void> }) => {
        await opts?.withinTx?.(fireTx, []);
        return { ticketId: 1 };
      }),
      // QUI-1278: con la entrega por KDS en «No» no hay nada que enviar.
      sendPendingDeliveryLines: jest.fn().mockResolvedValue(null),
    };
    const service = new ScheduledOrderProductionService(
      prisma as any,
      scheduledOrders as any,
      {} as any,
      {} as any,
      {} as any,
      events as any,
      kitchenFire as any,
    );
    return { service, client, scheduledOrders, kitchenFire, fireTx, events };
  }

  let ctx: jest.SpyInstance;
  beforeEach(() => {
    ctx = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3 } as any);
  });
  afterEach(() => ctx.mockRestore());

  it('notas siempre visibles (programado): envía a cocina sin pisar las notas guardadas, que el disparo copia al ticket', async () => {
    const { service, kitchenFire } = build();
    await service.sendToKitchen(7);

    const [dto] = kitchenFire.fireOrderItems.mock.calls[0] as unknown as [Record<string, unknown>];
    // Sin `item_notes` ni `exclusions`: el ticket toma `order_items.notes` tal
    // como lo guardó el POS o el checkout al crear el pedido.
    expect(dto).not.toHaveProperty('item_notes');
    expect(dto).not.toHaveProperty('exclusions');
  });

  it('dispara a cocina solo los platos preparados que no son de lote ni están ya enviados, y pasa el pedido a producción', async () => {
    const { service, client, scheduledOrders, kitchenFire } = build();
    await service.sendToKitchen(7);

    // Exact filter (S28): no extra or missing predicate may slip in unnoticed.
    expect(client.order_items.findMany).toHaveBeenCalledWith({
      where: {
        order_id: 40,
        orders: { store_id: 3 },
        cancelled_at: null,
        skip_kds: false,
        product_id: { not: null },
        inventory_consumed_at_fire: false,
        inventory_committed: false,
        products: { product_type: 'prepared', is_batch_produced: false },
      },
      select: { id: true },
    });
    expect(kitchenFire.fireOrderItems).toHaveBeenCalledWith(
      { order_id: 40, order_item_ids: [11, 12] },
      expect.objectContaining({ withinTx: expect.any(Function) }),
    );
  });

  it('QUI-1000: el disparo y el paso a producción corren en la MISMA transacción', async () => {
    const { service, scheduledOrders, fireTx } = build();
    await service.sendToKitchen(7);
    expect(scheduledOrders.transitionInTx).toHaveBeenCalledWith(
      fireTx,
      7,
      'in_production',
      expect.any(Array),
      expect.any(String),
    );
    // The standalone (own-transaction) transition is never used.
    expect(scheduledOrders.transition).not.toHaveBeenCalled();
  });

  it('QUI-1000: si el paso a producción falla, el disparo falla entero (no queda medio enviado)', async () => {
    const { service, scheduledOrders } = build();
    scheduledOrders.transitionInTx.mockRejectedValue(new Error('start hook failed'));
    // fireOrderItems rethrows what withinTx throws, which rolls its transaction back.
    await expect(service.sendToKitchen(7)).rejects.toThrow('start hook failed');
  });

  it('no repite el estado si el pedido ya está en producción', async () => {
    const { service, scheduledOrders, kitchenFire } = build({ status: 'in_production' });
    await service.sendToKitchen(7);
    expect(kitchenFire.fireOrderItems).toHaveBeenCalledTimes(1);
    expect(scheduledOrders.transition).not.toHaveBeenCalled();
    expect(scheduledOrders.transitionInTx).not.toHaveBeenCalled();
  });

  it('es idempotente: sin platos pendientes no dispara y rechaza con SCHED_NOTHING_TO_SEND', async () => {
    const { service, kitchenFire } = build({ items: [] });
    await expect(service.sendToKitchen(7)).rejects.toMatchObject({
      errorCode: 'SCHED_NOTHING_TO_SEND',
    });
    expect(kitchenFire.fireOrderItems).not.toHaveBeenCalled();
  });

  it('QUI-1458: solo bebidas y «Entregas automáticas»: enviarlo lo confirma y pide su entrega', async () => {
    const { service, scheduledOrders, events } = build({ items: [], auto: true });
    await service.sendToKitchen(7);
    expect(scheduledOrders.transition).toHaveBeenCalledWith(7, 'in_production', expect.any(String));
    expect(events.emit).toHaveBeenCalledWith('order.auto_delivery_requested', {
      store_id: 3,
      order_id: 40,
      order_item_ids: [21],
      trigger: 'sent',
    });
  });

  it('QUI-1278: sin platos pero con bebidas de entrega por KDS, las envía y pasa a producción', async () => {
    const { service, kitchenFire, scheduledOrders, fireTx } = build({ items: [] });
    kitchenFire.sendPendingDeliveryLines.mockImplementation(
      async (_orderId: number, opts?: { withinTx?: (tx: unknown, after: Array<() => void>) => Promise<void> }) => {
        await opts?.withinTx?.(fireTx, []);
        return { kitchen_ticket_id: 9, kitchen_ticket_ids: [9] };
      },
    );
    const res = await service.sendToKitchen(7);
    expect(kitchenFire.fireOrderItems).not.toHaveBeenCalled();
    expect(kitchenFire.sendPendingDeliveryLines).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ allowScheduled: true }),
    );
    expect(scheduledOrders.transitionInTx).toHaveBeenCalled();
    expect((res as any).fired).toMatchObject({ kitchen_ticket_ids: [9] });
  });

  it('QUI-1507: en cocina física sale solo el papel y el pedido no cambia de estado', async () => {
    const { service, kitchenFire, scheduledOrders } = build({ items: [] });
    kitchenFire.sendPendingDeliveryLines.mockResolvedValue({ kitchen_ticket_ids: [9], paper_only: true });
    jest
      .spyOn(service as any, 'confirmWithoutKitchen')
      .mockRejectedValue(new VendixHttpException(ErrorCodes.SCHED_NOTHING_TO_SEND));
    const res = await service.sendToKitchen(7);
    expect(scheduledOrders.transitionInTx).not.toHaveBeenCalled();
    expect((res as any).fired).toMatchObject({ kitchen_ticket_ids: [9] });
  });

  it.each(['cancelled', 'delivered'])('rechaza un pedido %s con SCHED_KITCHEN_NOT_ALLOWED', async (status) => {
    const { service, kitchenFire } = build({ status });
    await expect(service.sendToKitchen(7)).rejects.toMatchObject({
      errorCode: 'SCHED_KITCHEN_NOT_ALLOWED',
    });
    expect(kitchenFire.fireOrderItems).not.toHaveBeenCalled();
  });
});

describe('ScheduledOrderProductionService.productionList (QUI-991)', () => {
  it('incluye la nota de la orden, la nota (dedicatoria) de cada línea y el alias cuando no hay usuario', async () => {
    const pick = (value: any, select: any): any => {
      if (Array.isArray(value)) return value.map((v) => pick(v, select));
      if (!select || value === null || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(select)
          .filter(([, sel]) => sel)
          .map(([k, sel]) => [k, sel === true ? value[k] : pick(value[k], (sel as any).select)]),
      );
    };
    const order = {
      id: 50,
      order_number: 'ORD-50',
      customer_alias: 'Valentina Ríos',
      notes: '  Entregar en portería, sin velas  ',
      users: null,
      order_items: [
        {
          product_name: 'Torta mediana',
          variant_attributes: null,
          quantity: 1,
          notes: 'Dedicatoria: Feliz cumpleaños, Sofía',
          order_item_options: [
            { group_name: 'Relleno', option_name: 'Ganache', quantity: 1, uom: 'unit', note: 'solo encima, en corona' },
          ],
        },
      ],
    };
    const schedule = {
      id: 1,
      status: 'in_production',
      order_id: 50,
      scheduled_start: new Date('2026-11-11T15:00:00.000Z'),
      scheduled_end: new Date('2026-11-11T17:00:00.000Z'),
    };
    const prisma: any = {
      store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
      order_fulfillment_schedules: {
        findMany: jest.fn(async (args: any) => [
          { ...schedule, order: pick(order, args.include.order.select) },
        ]),
      },
      withoutScope: () => prisma,
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
    const service = new ScheduledOrderProductionService(
      prisma,
      { registerProductionStartHook: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    const result: any = await service.productionList('2026-11-11');

    const entry = result.slots[0].orders[0];
    expect(entry.customer_name).toBe('Valentina Ríos');
    // Regla "las notas siempre se ven": nota de la orden, recortada.
    expect(entry.order_notes).toBe('Entregar en portería, sin velas');
    expect(entry.items[0].notes).toBe('Dedicatoria: Feliz cumpleaños, Sofía');
    expect(entry.items[0].options[0].option_name).toBe('Ganache');
    expect(entry.items[0].options[0].note).toBe('solo encima, en corona');
    jest.restoreAllMocks();
  });
});

describe('ScheduledOrderProductionService.productionList — variant orders (QUI-995 B2)', () => {
  const pick = (value: any, select: any): any => {
    if (Array.isArray(value)) return value.map((v) => pick(v, select));
    if (!select || value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(select)
        .filter(([, sel]) => sel)
        .map(([k, sel]) => [k, sel === true ? value[k] : pick(value[k], (sel as any).select)]),
    );
  };
  const run = async (items: any[], production_orders: any[]) => {
    const order = {
      id: 50, order_number: 'ORD-50', customer_alias: 'Ana', users: null, production_orders,
      order_items: items.map((i) => ({
        product_name: 'Torta', variant_attributes: null, quantity: 1, notes: null,
        fulfillment_destination: 'production', product_id: 10, order_item_options: [], ...i,
      })),
    };
    const schedule = {
      id: 1, status: 'in_production', order_id: 50,
      scheduled_start: new Date('2026-11-11T15:00:00.000Z'),
      scheduled_end: new Date('2026-11-11T17:00:00.000Z'),
    };
    const prisma: any = {
      store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
      order_fulfillment_schedules: {
        findMany: jest.fn(async (args: any) => [{ ...schedule, order: pick(order, args.include.order.select) }]),
      },
      withoutScope: () => prisma,
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
    const service = new ScheduledOrderProductionService(
      prisma, { registerProductionStartHook: jest.fn() } as any, {} as any, {} as any, {} as any,
      { emit: jest.fn() } as any, {} as any,
    );
    const result: any = await service.productionList('2026-11-11');
    jest.restoreAllMocks();
    return result.slots[0].orders[0].items;
  };

  it('two variants of one product link to THEIR OWN production order', async () => {
    const items = await run(
      [{ product_variant_id: 20 }, { product_variant_id: 21 }],
      [
        { id: 100, product_id: 10, product_variant_id: 20, order_number: 'OP-1', status: 'completed' },
        { id: 101, product_id: 10, product_variant_id: 21, order_number: 'OP-2', status: 'draft' },
      ],
    );
    expect(items.map((i: any) => i.production_order?.id)).toEqual([100, 101]);
  });

  it('a base product (no variant) still links to its order', async () => {
    const items = await run(
      [{ product_variant_id: null }],
      [{ id: 100, product_id: 10, product_variant_id: null, order_number: 'OP-1', status: 'draft' }],
    );
    expect(items[0].production_order).toEqual({ id: 100, order_number: 'OP-1', status: 'draft' });
  });
});

describe('ScheduledOrderProductionService — linked production orders (QUI-995)', () => {
  const linkedRow = (over: Record<string, unknown> = {}) => ({
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    addons_consumed_at: null,
    fulfillment_destination: 'production',
    products: { product_type: 'prepared' },
    orders: { production_orders: [{ id: 100, product_id: 10, status: 'draft' }] },
    order_item_options: [
      { scope: 'per_unit', component_type: 'ingredient', component_product_id: 700, component_variant_id: null, quantity: '80' },
    ],
    ...over,
  });

  function build(lines: unknown[]) {
    const tx = {
      ...attributionTx(),
      order_items: {
        findMany: jest.fn().mockResolvedValue(lines),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      production_orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      recipes: {
        findMany: jest.fn(async ({ where }: any) =>
          RECIPE_BY_PRODUCT[where.product_id] ? [{ id: RECIPE_BY_PRODUCT[where.product_id], product_variant_id: null }] : [],
        ),
      },
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(9),
      updateStock: jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 100 } }),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    };
    const service = new ScheduledOrderProductionService(
      {} as any,
      { registerProductionStartHook: jest.fn() } as any,
      { explodeBom: jest.fn(async (id: number, mult: Record<number, number>) => explode(id, mult[id])) } as any,
      stockLevelManager as any,
      { resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, allowOversell: false }), assertLinesAvailable: jest.fn().mockResolvedValue([]) } as any,
      { emit: jest.fn() } as any,
      {} as any,
    );
    return { service, tx, stockLevelManager };
  }

  it('start skips a line that has a linked production order (no consumption, no add-on claim) and moves the draft to in_progress', async () => {
    const { service, tx, stockLevelManager } = build([linkedRow()]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(tx.order_items.updateMany).not.toHaveBeenCalled();
    expect(tx.production_orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [100] }, status: 'draft' },
      data: expect.objectContaining({ status: 'in_progress', started_at: expect.any(Date) }),
    });
  });

  it('QUI-995 B2: starting moves EVERY linked variant order to in_progress, not only the first of the product', async () => {
    const orders = [
      { id: 100, product_id: 10, product_variant_id: 20, status: 'draft' },
      { id: 101, product_id: 10, product_variant_id: 21, status: 'draft' },
    ];
    const { service, tx } = build([
      linkedRow({ id: 1, product_variant_id: 20, orders: { production_orders: orders } }),
      linkedRow({ id: 2, product_variant_id: 21, orders: { production_orders: orders } }),
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(tx.production_orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [100, 101] }, status: 'draft' },
      data: expect.objectContaining({ status: 'in_progress' }),
    });
  });

  it('QUI-995 R3: a legacy NULL-variant order serves the variant line (links and starts) when the sale has no variant order', async () => {
    const { service, tx } = build([
      linkedRow({
        product_variant_id: 20,
        orders: { production_orders: [{ id: 100, product_id: 10, product_variant_id: null, status: 'draft' }] },
      }),
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(tx.production_orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [100] }, status: 'draft' },
      data: expect.objectContaining({ status: 'in_progress' }),
    });
  });

  it('QUI-995 B2: a variant line never falls back to the base order when another variant has its own order', async () => {
    const { service, tx } = build([
      linkedRow({
        product_variant_id: 20,
        orders: {
          production_orders: [
            { id: 100, product_id: 10, product_variant_id: null, status: 'draft' },
            { id: 101, product_id: 10, product_variant_id: 21, status: 'draft' },
          ],
        },
      }),
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(tx.production_orders.updateMany).not.toHaveBeenCalled();
  });

  it('A1: an unlinked `production` line is never consumed by the start (it belongs to production orders)', async () => {
    const { service, tx, stockLevelManager } = build([linkedRow({ orders: { production_orders: [] } })]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    expect(tx.order_items.updateMany).not.toHaveBeenCalled();
    expect(tx.production_orders.updateMany).not.toHaveBeenCalled();
  });

  it.each(['kds', 'stock'])(
    'A1: a `%s` line is left alone by the start (kds is consumed at the fire, stock at its commit)',
    async (destination) => {
      const { service, tx, stockLevelManager } = build([
        linkedRow({ fulfillment_destination: destination, orders: { production_orders: [] } }),
      ]);
      await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(tx.order_items.updateMany).not.toHaveBeenCalled();
    },
  );

  it('A1 control: a legacy line (destination NULL) is still consumed at start, add-ons included', async () => {
    const { service, tx, stockLevelManager } = build([
      linkedRow({ fulfillment_destination: null, orders: { production_orders: [] } }),
    ]);
    await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    const moved = stockLevelManager.updateStock.mock.calls.map(([p]: any[]) => p.product_id);
    expect(moved).toEqual(expect.arrayContaining([501, 502, 700]));
    expect(tx.order_items.updateMany).toHaveBeenCalledWith({
      where: { id: 1, addons_consumed_at: null },
      data: { addons_consumed_at: expect.any(Date) },
    });
  });
});

describe('ScheduledOrderProductionService.start — live sync of started production orders', () => {
  const linkedRow = {
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    addons_consumed_at: null,
    fulfillment_destination: 'production',
    products: { product_type: 'prepared' },
    orders: {
      production_orders: [
        { id: 100, product_id: 10, product_variant_id: null, status: 'draft' },
      ],
    },
    order_item_options: [],
  };

  function build(lines: unknown[], moved = 1, reload?: jest.Mock) {
    const tx = {
      ...attributionTx(),
      order_items: {
        findMany: jest.fn().mockResolvedValue(lines),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      production_orders: { updateMany: jest.fn().mockResolvedValue({ count: moved }) },
      recipes: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const findMany =
      reload ??
      jest.fn().mockResolvedValue([
        {
          id: 100,
          store_id: 3,
          order_id: 40,
          status: 'in_progress',
          started_at: new Date('2026-11-10T10:00:00Z'),
          produced_at: null,
          estimated_minutes: null,
        },
      ]);
    const prisma = { withoutScope: jest.fn().mockReturnValue({ production_orders: { findMany } }) };
    const eventEmitter = { emit: jest.fn() };
    const service = new ScheduledOrderProductionService(
      prisma as any,
      { registerProductionStartHook: jest.fn() } as any,
      { explodeBom: jest.fn() } as any,
      { updateStock: jest.fn(), releaseReservationQuantity: jest.fn() } as any,
      { resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowIngredientOveruse: true, allowOversell: false }), assertLinesAvailable: jest.fn().mockResolvedValue([]) } as any,
      eventEmitter as any,
      {} as any,
    );
    return { service, tx, eventEmitter, findMany };
  }

  const flush = () => new Promise((r) => setImmediate(r));

  it('emits production_order.updated per moved order only after the commit callback runs', async () => {
    const { service, tx, eventEmitter, findMany } = build([linkedRow]);
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    await flush();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(typeof after).toBe('function');
    (after as () => void)();
    await flush();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [100] } } }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'production_order.updated',
      expect.objectContaining({ id: 100, store_id: 3, order_id: 40, status: 'in_progress' }),
    );
  });

  it('emits nothing when no draft moved', async () => {
    const { service, tx, eventEmitter, findMany } = build([linkedRow], 0);
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    if (typeof after === 'function') after();
    await flush();
    expect(findMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('a failed reload never breaks the start nor the after callback', async () => {
    const { service, tx, eventEmitter } = build([linkedRow], 1, jest.fn().mockRejectedValue(new Error('db down')));
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    expect(() => (after as () => void)()).not.toThrow();
    await flush();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('previous behaviour holds: scheduled_order.produced still fires from the same after callback', async () => {
    const line = {
      ...linkedRow,
      fulfillment_destination: null,
      orders: { production_orders: [] },
      order_item_options: [
        { scope: 'per_unit', component_type: 'ingredient', component_product_id: 700, component_variant_id: null, quantity: '80' },
      ],
    };
    const { service, tx, eventEmitter } = build([line]);
    const stock = (service as any).stockLevelManager;
    stock.getDefaultLocationForProduct = jest.fn().mockResolvedValue(9);
    stock.updateStock = jest.fn().mockResolvedValue({ cost_snapshot: { total_cost: 50 } });
    const after = await service.start(tx as any, { id: 7, store_id: 3, order_id: 40 });
    (after as () => void)();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'scheduled_order.produced',
      expect.objectContaining({ schedule_id: 7, total_cost: 50 }),
    );
  });
});
