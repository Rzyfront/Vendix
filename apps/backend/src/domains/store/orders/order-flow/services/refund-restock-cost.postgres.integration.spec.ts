import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { DispatchNoteEventsListener } from '../../../dispatch-notes/listeners/dispatch-note-events.listener';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { RecipesService } from '../../../recipes/recipes.service';
import {
  DIGITAL_PAYMENT_SALE_NOTE,
  ITEM_DELIVERY_NOTE,
} from '../../shared/booked-sale-cost.util';
import type { CostExit } from '../../shared/cost-exit';
import {
  ORDER_ITEM_RESTOCK_COST_EVENT,
  REFUND_RESTOCK_COST_EVENT,
  type OrderItemRestockCostEvent,
  type RefundRestockCostEvent,
} from '../../shared/refund-restock-cost.event';
import { OrderFlowService } from '../order-flow.service';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';

/**
 * QUI-1419 — como contador, quiero que lo devuelto con «Reabastecer» regrese al
 * inventario por el costo con el que salió, para que existencias, valoración y
 * contabilidad digan lo mismo sin ajustes a mano.
 */
describeDestructiveE2E('Costo de lo que se devuelve y reabastece (QUI-1419)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let userId: number;
  let cashMethodId: number;
  let sequence = 0;
  let restocked: RefundRestockCostEvent[] = [];
  let reversed: OrderItemRestockCostEvent[] = [];

  const events = new EventEmitter2();
  events.on(REFUND_RESTOCK_COST_EVENT, (event: RefundRestockCostEvent) => restocked.push(event));
  events.on(ORDER_ITEM_RESTOCK_COST_EVENT, (event: OrderItemRestockCostEvent) => reversed.push(event));
  const scope = new OperatingScopeService(prisma);
  const costing = new CostingService(prisma, globalPrisma, scope);
  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: jest.fn() } as any,
    scope,
    costing,
    new CostingMethodResolverService(globalPrisma),
  );
  const allocator = new SellableStockAllocator(prisma);
  const serials = new InventorySerialNumbersService(prisma);
  const serialRules = new SerialNumberEnforcementService(prisma, serials);
  const commit = new OrderStockCommitService(
    prisma, stock, allocator, serialRules, serials,
    new RecipesService(prisma, {} as any),
    new StockValidatorService(prisma, stock, allocator),
  );
  const refunds = new RefundFlowService(
    prisma,
    events,
    new RefundCalculationService(prisma),
    stock,
    { getSettings: async () => ({}) } as any,
    { assertSessionForSales: async () => undefined } as any,
    {
      resolveSaleActor: async () => null,
      resolveCompensationSessionId: async () => null,
      recordRefundCashMovementDurable: async () => undefined,
      recordRefundMovement: async () => undefined,
      recordNonCashRefundMovement: async () => undefined,
    } as any,
    serialRules,
    serials,
    {} as any,
    {} as any,
    {} as any,
    { deliver: async () => undefined, enqueue: async () => undefined } as any,
  );

  // «Reversar entrega»: los totales, la cocina y la auditoría son de otros specs.
  const orderFlow: any = Object.assign(Object.create(OrderFlowService.prototype), {
    prisma,
    eventEmitter: events,
    stockLevelManager: stock,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    auditService: { logCustom: async () => undefined },
    cancelLatestKitchenItemInTx: async () => null,
    recalcOrderTotalsAfterItemCancelInTx: async () => undefined,
  });

  interface Shop { storeId: number; locationId: number }
  interface Item { product_id: number; product_variant_id?: number }

  const as = <T>(shop: Shop, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: shop.storeId, organization_id: organizationId, user_id: userId,
        is_super_admin: false, is_owner: true, permissions: [],
      } as never,
      fn,
    );

  async function openShop(settings: object = {}): Promise<Shop> {
    const tag = `${run}-${++sequence}`;
    const store = await db.stores.create({
      data: {
        name: `Tienda ${tag}`, slug: `rc-${tag}`, organization_id: organizationId,
        store_settings: { create: { settings } },
      },
    });
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId, store_id: store.id, name: 'Principal',
        code: `RC-${tag}`, is_default: true,
      },
    });
    await db.stores.update({ where: { id: store.id }, data: { default_location_id: location.id } });
    return { storeId: store.id, locationId: location.id };
  }

  /** Producto comprado a `cost`: con su saldo y su capa de costo. */
  async function addProduct(shop: Shop, units: number, cost: number, withVariant = false): Promise<Item> {
    const tag = `${run}-${++sequence}`;
    const product = await db.products.create({
      data: {
        store_id: shop.storeId, name: `Café ${tag}`, slug: `c-${tag}`, base_price: 5000,
        cost_price: cost, track_inventory: true, stock_quantity: units,
      } as any,
    });
    const variant = withVariant
      ? await db.product_variants.create({
          data: { product_id: product.id, sku: `V-${tag}`, name: 'Molido', cost_price: cost } as any,
        })
      : null;
    const key = {
      product_id: product.id, product_variant_id: variant?.id ?? null, location_id: shop.locationId,
    };
    await db.stock_levels.create({
      data: { ...key, quantity_on_hand: units, quantity_available: units, cost_per_unit: cost },
    });
    if (cost > 0) {
      await db.inventory_cost_layers.create({
        data: {
          ...key, organization_id: organizationId, quantity_remaining: units, unit_cost: cost,
          received_at: new Date('2026-11-01T12:00:00Z'),
        },
      });
    }
    return { product_id: product.id, ...(variant && { product_variant_id: variant.id }) };
  }

  /** Venta pagada en efectivo y entregada. `cost` es el del asiento de costo de venta. */
  async function sell(shop: Shop, item: Item, quantity: number, reason = 'Venta', other?: Item) {
    const total = quantity * 5000 * (other ? 2 : 1);
    const order = await db.orders.create({
      data: {
        store_id: shop.storeId, order_number: `V-${run}-${++sequence}`, state: 'processing',
        channel: 'pos', subtotal_amount: total, grand_total: total, total_paid: total, remaining_balance: 0,
        order_items: {
          create: [item, ...(other ? [other] : [])].map((sold) => ({
            ...sold, product_name: 'Café', quantity, unit_price: 5000, total_price: quantity * 5000,
          })),
        },
      } as any,
      include: { order_items: { orderBy: { id: 'asc' } } },
    });
    // Con otro producto, el primero se entrega solo antes de finalizar.
    if (other) {
      await as(shop, () =>
        commit.commitOrderLines(order.id, [order.order_items[0].id], {
          blockOnInsufficient: true, reason: ITEM_DELIVERY_NOTE,
        }),
      );
    }
    const method = await db.store_payment_methods.upsert({
      where: {
        store_id_system_payment_method_id: {
          store_id: shop.storeId, system_payment_method_id: cashMethodId,
        },
      },
      update: {},
      create: { store_id: shop.storeId, system_payment_method_id: cashMethodId },
    });
    await db.payments.create({
      data: {
        order_id: order.id, amount: total, currency: 'COP', state: 'succeeded',
        store_payment_method_id: method.id,
      },
    });
    const { totalCost } = await as(shop, () =>
      commit.commitOrderDelivery(order.id, {
        movementType: 'sale', blockOnInsufficient: true, consumeSerials: true, reason,
      }),
    );
    await db.orders.update({ where: { id: order.id }, data: { state: 'finished' } });
    return {
      id: order.id, item: order.order_items[0].id, other: order.order_items[1]?.id, cost: totalCost,
    };
  }

  const giveBack = (
    shop: Shop,
    sale: { id: number; item: number },
    quantity: number,
    inventory_action: 'restock' | 'write_off' | 'no_return' = 'restock',
  ) =>
    as(shop, () =>
      refunds.createRefund(sale.id, {
        items: [{ order_item_id: sale.item, quantity, inventory_action, location_id: shop.locationId }],
        include_shipping: false, refund_method: 'cash', reason: 'Cambio de opinión',
      } as any),
    );

  /** Compra de una unidad a `unit_cost`: mueve el costo promedio. */
  const buyOne = (shop: Shop, item: Item, unit_cost: number) =>
    as(shop, () =>
      prisma.$transaction(async (tx) => {
        const received = await costing.calculateCostOnReceipt(
          {
            product_id: item.product_id, location_id: shop.locationId, quantity_received: 1,
            unit_cost, costing_method: 'weighted_average',
          } as any,
          tx,
        );
        await stock.updateStock(
          {
            product_id: item.product_id, location_id: shop.locationId, quantity_change: 1,
            movement_type: 'stock_in', unit_cost: received.new_cost_per_unit, movement_unit_cost: unit_cost,
          },
          tx as any,
        );
      }),
    );

  /** Las tres cifras que el contador compara. */
  async function books(shop: Shop, item: Item) {
    const where = {
      product_id: item.product_id, product_variant_id: item.product_variant_id ?? null,
      location_id: shop.locationId,
    };
    const level = await db.stock_levels.findFirstOrThrow({ where });
    const layers = await db.inventory_cost_layers.findMany({ where });
    return {
      units: level.quantity_on_hand,
      units_with_cost: layers.reduce((sum, layer) => sum + layer.quantity_remaining, 0),
      value: Math.round(level.quantity_on_hand * Number(level.cost_per_unit ?? 0)),
      layers_value: Math.round(
        layers.reduce((sum, layer) => sum + layer.quantity_remaining * Number(layer.unit_cost), 0),
      ),
    };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    organizationId = (
      await db.organizations.create({
        data: {
          name: `Costos ${run}`, slug: `costos-${run}`, email: `costos-${run}@example.com`,
          tax_id: `RC${run}`, state: 'active',
        },
      })
    ).id;
    userId = (
      await db.users.create({
        data: {
          username: `cajero-${run}`, email: `cajero-${run}@example.com`, password: 'x',
          first_name: 'Cajero', last_name: 'Prueba', organization_id: organizationId,
        },
      })
    ).id;
    cashMethodId = (
      await db.system_payment_methods.create({
        data: { name: `cash-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'manual' },
      })
    ).id;
  });

  beforeEach(() => {
    restocked = [];
    reversed = [];
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  it('16 cafés: se vende uno, se devuelve y los 16 vuelven a tener costo', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 16, 3000);
    const sale = await sell(shop, coffee, 1);
    expect(await books(shop, coffee)).toMatchObject({ units: 15, units_with_cost: 15 });

    const refund = await giveBack(shop, sale, 1);

    expect(await books(shop, coffee)).toEqual({
      units: 16, units_with_cost: 16, value: 48000, layers_value: 48000,
    });
    expect(restocked).toEqual([
      expect.objectContaining({
        refund_id: refund.id, order_id: sale.id, store_id: shop.storeId,
        organization_id: organizationId, total_cost: sale.cost,
      }),
    ]);
  });

  it('una parte y luego el resto: cada devolución regresa lo suyo y entre todas, el costo completo', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 10, 3000);
    const sale = await sell(shop, coffee, 3);
    await giveBack(shop, sale, 1);
    expect(await books(shop, coffee)).toMatchObject({ units: 8, units_with_cost: 8, value: 24000 });
    await giveBack(shop, sale, 2);
    expect(await books(shop, coffee)).toMatchObject({ units: 10, units_with_cost: 10, value: 30000 });
    expect(restocked.map((event) => event.total_cost)).toEqual([3000, 6000]);
    expect(sale.cost).toBe(9000);
  });

  it('una variante devuelve el costo de esa variante', async () => {
    const shop = await openShop();
    const ground = await addProduct(shop, 5, 3500, true);
    const sale = await sell(shop, ground, 2);
    await giveBack(shop, sale, 2);
    expect(await books(shop, ground)).toEqual({
      units: 5, units_with_cost: 5, value: 17500, layers_value: 17500,
    });
    expect(restocked.map((event) => event.total_cost)).toEqual([7000]);
  });

  it('si el costo subió después de la venta, vuelve por el costo con el que salió', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 2, 3000);
    const sale = await sell(shop, coffee, 1);
    // El promedio queda en 4.000.
    await buyOne(shop, coffee, 5000);
    await giveBack(shop, sale, 1);
    expect(restocked.map((event) => event.total_cost)).toEqual([3000]);
    // 3.000 + 5.000 + 3.000: lo mismo que dicen los asientos.
    expect(await books(shop, coffee)).toEqual({
      units: 3, units_with_cost: 3, value: 11000, layers_value: 11000,
    });
  });

  it.each(['write_off', 'no_return'] as const)('lo que no vuelve a la bodega (%s) no mueve su costo', async (action) => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 5, 3000);
    const sale = await sell(shop, coffee, 1);
    await giveBack(shop, sale, 1, action);
    expect(await books(shop, coffee)).toMatchObject({ units: 4, units_with_cost: 4, value: 12000 });
    expect(restocked).toEqual([]);
  });

  it('un producto sin costo vuelve sin inventar uno', async () => {
    const shop = await openShop();
    const sample = await addProduct(shop, 5, 0);
    const sale = await sell(shop, sample, 1);
    // Le pusieron costo después de venderlo.
    await db.products.update({ where: { id: sample.product_id }, data: { cost_price: 9000 } });
    await giveBack(shop, sale, 1);
    expect((await books(shop, sample)).units).toBe(5);
    expect(restocked).toEqual([]);
  });

  it('de dos productos, el que se entregó solo no resta costo; el que salió al finalizar, sí', async () => {
    const shop = await openShop();
    const [alone, rest] = [await addProduct(shop, 5, 6000), await addProduct(shop, 5, 4000)];
    const sale = await sell(shop, alone, 1, 'Venta', rest);
    expect(sale.cost).toBe(4000);

    await giveBack(shop, sale, 1);
    expect(await books(shop, alone)).toMatchObject({ units: 5, units_with_cost: 5, value: 30000 });
    expect(restocked).toEqual([]);

    await giveBack(shop, { id: sale.id, item: sale.other }, 1);
    expect(await books(shop, rest)).toMatchObject({ units: 5, units_with_cost: 5, value: 20000 });
    expect(restocked.map((event) => event.total_cost)).toEqual([4000]);
  });

  it('una venta con pago digital confirmado después vuelve con su costo, sin restar uno en los libros', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 5, 3000);
    const sale = await sell(shop, coffee, 1, DIGITAL_PAYMENT_SALE_NOTE);
    await giveBack(shop, sale, 1);
    expect(await books(shop, coffee)).toMatchObject({ units: 5, units_with_cost: 5, value: 15000 });
    expect(restocked).toEqual([]);
  });

  /** Venta entregada y sin cobrar. `alone`: la línea se entregó sola, sin asiento de costo. */
  async function deliverUnpaid(shop: Shop, item: Item, quantity: number, alone = false) {
    const total = quantity * 5000;
    const order = await db.orders.create({
      data: {
        store_id: shop.storeId, order_number: `C-${run}-${++sequence}`, state: 'processing',
        channel: 'pos', subtotal_amount: total, grand_total: total, total_paid: 0, remaining_balance: total,
        order_items: {
          create: [{ ...item, product_name: 'Café', quantity, unit_price: 5000, total_price: total }],
        },
      } as any,
      include: { order_items: true },
    });
    const line = order.order_items[0].id;
    const reason = alone ? ITEM_DELIVERY_NOTE : 'Venta';
    await as(shop, () =>
      commit.commitOrderLines(order.id, [line], { blockOnInsufficient: true, reason }),
    );
    await db.order_items.update({ where: { id: line }, data: { delivered_at: new Date() } });
    return () =>
      as(shop, () => orderFlow.cancelDeliveredOrderItem(order.id, line, 'el cliente lo devolvió', 'restock'));
  }

  it('reversar una entrega sin cobrar: vuelve con su costo, una sola vez aunque hagan doble clic', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 5, 3000);
    const reverse = await deliverUnpaid(shop, coffee, 2);
    expect(await books(shop, coffee)).toMatchObject({ units: 3, units_with_cost: 3 });
    await Promise.all([reverse(), reverse()]);
    expect(await books(shop, coffee)).toEqual({
      units: 5, units_with_cost: 5, value: 15000, layers_value: 15000,
    });
    expect(reversed.map((event) => [event.store_id, event.total_cost])).toEqual([[shop.storeId, 6000]]);
  });

  it('reversar una línea que se entregó sola: vuelve con su costo, sin restar uno que no se contabilizó', async () => {
    const shop = await openShop();
    const coffee = await addProduct(shop, 5, 3000);
    const reverse = await deliverUnpaid(shop, coffee, 2, true);
    await reverse();
    expect(await books(shop, coffee)).toMatchObject({ units: 5, units_with_cost: 5, value: 15000 });
    expect(reversed).toEqual([]);
  });

  it('con PEPS, lo que vuelve repone su capa y el costo del saldo no se promedia', async () => {
    const shop = await openShop({ inventory: { costing_method: 'fifo' } });
    const coffee = await addProduct(shop, 4, 3000);
    const sale = await sell(shop, coffee, 2);
    await giveBack(shop, sale, 2);
    expect(await books(shop, coffee)).toMatchObject({ units: 4, units_with_cost: 4, layers_value: 12000 });
    expect(restocked.map((event) => event.total_cost)).toEqual([6000]);
  });

  /**
   * Como dueño de un restaurante, quiero que los insumos de un plato devuelto regresen por
   * el costo con el que salieron, para que existencias, valoración y contabilidad coincidan
   * aunque el insumo haya cambiado de precio entre la venta y la devolución.
   */
  describe('insumos de un plato', () => {
    /** Plato cocinado con una unidad del insumo por porción. */
    async function cook(shop: Shop, ingredient: Item, portions: number, is_paid: boolean) {
      const dish = await addProduct(shop, 0, 0);
      await db.products.update({
        where: { id: dish.product_id },
        data: { product_type: 'prepared', track_inventory: false },
      });
      const total = portions * 5000;
      const order = await db.orders.create({
        data: {
          store_id: shop.storeId, order_number: `P-${run}-${++sequence}`,
          state: is_paid ? 'finished' : 'processing', channel: 'pos', subtotal_amount: total,
          grand_total: total, total_paid: is_paid ? total : 0, remaining_balance: is_paid ? 0 : total,
          order_items: {
            create: [{
              ...dish, product_name: 'Plato', quantity: portions, unit_price: 5000, total_price: total,
              inventory_consumed_at_fire: true, delivered_at: new Date(),
            }],
          },
        } as any,
        include: { order_items: true },
      });
      const line = order.order_items[0].id;
      if (is_paid) {
        const method = await db.store_payment_methods.create({
          data: { store_id: shop.storeId, system_payment_method_id: cashMethodId },
        });
        await db.payments.create({
          data: {
            order_id: order.id, amount: total, currency: 'COP', state: 'succeeded',
            store_payment_method_id: method.id,
          },
        });
      }
      await as(shop, () =>
        prisma.$transaction((tx) =>
          stock.updateStock(
            {
              product_id: ingredient.product_id, location_id: shop.locationId,
              quantity_change: -portions, movement_type: 'consumption' as any, reason: 'Cocina',
              create_movement: true, order_item_id: line, user_id: userId,
            },
            tx as any,
          ),
        ),
      );
      return { id: order.id, item: line };
    }

    beforeAll(() => {
      (refunds as any).kitchenFireService = {
        cancelTicketItemsForRefund: async () => ({ cancelledTicketIds: [], updatedTicketIds: [] }),
      };
    });
    afterAll(() => {
      (refunds as any).kitchenFireService = undefined;
    });

    // Quedan 1 a 3.000 y 1 a 5.000 (promedio 4.000); vuelve una que salió a 3.000.
    const MATCHING = { units: 3, units_with_cost: 3, value: 11000, layers_value: 11000 };

    it('devuelto en dinero: vuelve por el costo con el que salió', async () => {
      const shop = await openShop();
      const rice = await addProduct(shop, 2, 3000);
      const sale = await cook(shop, rice, 1, true);
      await buyOne(shop, rice, 5000);
      await giveBack(shop, sale, 1);
      expect(await books(shop, rice)).toEqual(MATCHING);
    });

    it('entrega reversada sin cobrar: vuelve por el costo con el que salió', async () => {
      const shop = await openShop();
      const rice = await addProduct(shop, 2, 3000);
      const sale = await cook(shop, rice, 1, false);
      await buyOne(shop, rice, 5000);
      await as(shop, () =>
        orderFlow.cancelDeliveredOrderItem(sale.id, sale.item, 'el cliente lo devolvió', 'restock'),
      );
      expect(await books(shop, rice)).toEqual(MATCHING);
    });

    it('en dos reembolsos: las cifras coinciden después de cada uno', async () => {
      const shop = await openShop();
      const rice = await addProduct(shop, 4, 3000);
      const sale = await cook(shop, rice, 2, true);
      await buyOne(shop, rice, 6000);
      await giveBack(shop, sale, 1);
      expect(await books(shop, rice)).toEqual({
        units: 4, units_with_cost: 4, value: 15000, layers_value: 15000,
      });
      await giveBack(shop, sale, 1);
      expect(await books(shop, rice)).toEqual({
        units: 5, units_with_cost: 5, value: 18000, layers_value: 18000,
      });
    });

    it('con PEPS repone la capa una sola vez', async () => {
      const shop = await openShop({ inventory: { costing_method: 'fifo' } });
      const rice = await addProduct(shop, 4, 3000);
      const sale = await cook(shop, rice, 2, true);
      await giveBack(shop, sale, 2);
      expect(await books(shop, rice)).toMatchObject({ units: 4, units_with_cost: 4, layers_value: 12000 });
    });
  });

  describe('por remisión', () => {
    const notes = new DispatchNoteEventsListener(prisma, stock, commit, undefined, events);
    let booked: Array<[string, number]> = [];
    let received_costs: number[] = [];
    let exits: CostExit[][] = [];
    for (const name of ['cogs', 'received', 'void']) {
      events.on(
        `dispatch_note.accounting.${name}`,
        (event: { total_cost: number; received_cost?: number; cost_exits?: CostExit[] }) => {
          booked.push([name, Math.round(event.total_cost)]);
          if (event.received_cost) received_costs.push(event.received_cost);
          if (event.cost_exits) exits.push(event.cost_exits);
        },
      );
    }
    beforeEach(() => {
      booked = [];
      received_costs = [];
      exits = [];
    });

    /** Pedido de una unidad de cada producto; los de `alone` se entregan solos antes. */
    async function orderOf(shop: Shop, items: Item[], alone: Item[] = []) {
      const total = items.length * 5000;
      const order = await db.orders.create({
        data: {
          store_id: shop.storeId, order_number: `R-${run}-${++sequence}`, state: 'processing',
          channel: 'pos', subtotal_amount: total, grand_total: total, total_paid: total, remaining_balance: 0,
          order_items: {
            create: items.map((item) => ({
              ...item, product_name: 'Café', quantity: 1, unit_price: 5000, total_price: 5000,
            })),
          },
        } as any,
        include: { order_items: { orderBy: { id: 'asc' } } },
      });
      const lines = order.order_items
        .filter((line) => alone.some((item) => item.product_id === line.product_id))
        .map((line) => line.id);
      if (lines.length > 0) {
        await as(shop, () =>
          commit.commitOrderLines(order.id, lines, {
            blockOnInsufficient: true, reason: ITEM_DELIVERY_NOTE,
          }),
        );
      }
      return order;
    }
    type Order = Awaited<ReturnType<typeof orderOf>>;

    /** `lines`: solo esas líneas del pedido, por posición. */
    async function note(shop: Shop, order: Order, related_dispatch_id?: number, lines?: number[]) {
      const inbound = related_dispatch_id != null;
      const created = await db.dispatch_notes.create({
        data: {
          store_id: shop.storeId, dispatch_number: `N-${run}-${++sequence}`, status: 'confirmed',
          direction: inbound ? 'inbound' : 'outbound',
          subtype: inbound ? 'customer_return' : 'customer_delivery',
          customer_name: 'Cliente', confirmed_at: new Date(),
          ...(inbound
            ? { related_dispatch_id, to_location_id: shop.locationId }
            : { order_id: order.id }),
          dispatch_location_id: shop.locationId,
          dispatch_note_items: {
            create: order.order_items.filter((_, i) => !lines || lines.includes(i)).map((line) => ({
              product_id: line.product_id!, location_id: shop.locationId, ordered_quantity: 1,
              dispatched_quantity: 1, unit_price: 5000, total_price: 5000, sales_order_item_id: line.id,
            })),
          },
        } as any,
      });
      const event: any = {
        dispatch_note_id: created.id, dispatch_number: created.dispatch_number,
        store_id: shop.storeId, order_id: created.order_id, void_reason: 'prueba',
      };
      await as<unknown>(shop, () =>
        inbound ? notes.handleReceived(event) : notes.handleDelivered(event),
      );
      await db.dispatch_notes.update({
        where: { id: created.id },
        data: { status: inbound ? 'received' : 'delivered', delivered_at: new Date() },
      });
      return { id: created.id, void: () => as(shop, () => notes.handleVoided(event)) };
    }

    it('devolver lo que salió con la remisión regresa el costo que ella cargó', async () => {
      const shop = await openShop();
      const coffee = await addProduct(shop, 5, 6000);
      const order = await orderOf(shop, [coffee]);
      const delivery = await note(shop, order);
      await note(shop, order, delivery.id);
      expect(booked).toEqual([['cogs', 6000], ['received', 6000]]);
      expect(await books(shop, coffee)).toMatchObject({ units: 5, units_with_cost: 5, value: 30000 });
    });

    it('devolver algo que se entregó solo no resta un costo que no se cargó, ni al anularla', async () => {
      const shop = await openShop();
      const [alone, rest] = [await addProduct(shop, 5, 6000), await addProduct(shop, 5, 4000)];
      const order = await orderOf(shop, [alone, rest], [alone]);
      const delivery = await note(shop, order);
      const back = await note(shop, order, delivery.id);
      expect(booked).toEqual([['cogs', 4000], ['received', 4000]]);
      expect(await books(shop, alone)).toMatchObject({ units: 5, units_with_cost: 5, value: 30000 });

      await back.void();
      // De los $10.000 que salen, Contabilidad deshace la parte que la recepción cargó.
      expect(booked.slice(2)).toEqual([['void', 10000]]);
      expect(received_costs).toEqual([10000]);
      expect(await books(shop, alone)).toMatchObject({ units: 4, value: 24000 });
    });

    it('dos remisiones en un pedido: lo que vuelve dice cuál lo sacó, aunque se haya anulado y enviado otra vez', async () => {
      const shop = await openShop();
      const [first, second] = [await addProduct(shop, 5, 6000), await addProduct(shop, 5, 4000)];
      const order = await orderOf(shop, [first, second]);
      const undone = await note(shop, order, undefined, [0]);
      await undone.void();
      await db.dispatch_notes.update({ where: { id: undone.id }, data: { status: 'voided' } });
      expect(exits).toEqual([[{ dispatch_note_id: undone.id, cost: 6000 }]]);
      const again = await note(shop, order, undefined, [0]);
      const other = await note(shop, order, undefined, [1]);

      exits = [];
      // La devolución se hizo contra la remisión que no sacó ese producto.
      await note(shop, order, other.id, [0]);
      expect(exits).toEqual([[{ dispatch_note_id: again.id, cost: 6000 }]]);
      expect(await books(shop, first)).toMatchObject({ units: 5, units_with_cost: 5, value: 30000 });
    });

    it('anular la remisión regresa el costo con el que salió, no el de hoy', async () => {
      const shop = await openShop();
      const coffee = await addProduct(shop, 2, 6000);
      const delivery = await note(shop, await orderOf(shop, [coffee]));
      // El promedio queda en 8.000.
      await buyOne(shop, coffee, 10000);
      await delivery.void();
      expect(booked).toEqual([['cogs', 6000], ['void', 6000]]);
      expect(await books(shop, coffee)).toEqual({
        units: 3, units_with_cost: 3, value: 22000, layers_value: 22000,
      });
    });

    it('anular una remisión con algo que se entregó solo reversa solo lo que ella cargó', async () => {
      const shop = await openShop();
      const [alone, rest] = [await addProduct(shop, 5, 6000), await addProduct(shop, 5, 4000)];
      const delivery = await note(shop, await orderOf(shop, [alone, rest], [alone]));
      await delivery.void();
      expect(booked).toEqual([['cogs', 4000], ['void', 4000]]);
      expect(await books(shop, alone)).toMatchObject({ units: 5, value: 30000 });
      expect(await books(shop, rest)).toMatchObject({ units: 5, value: 20000 });
    });
  });
});
