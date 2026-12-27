import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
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
    // Compra de 1 unidad a 5.000: el promedio queda en 4.000.
    await as(shop, () =>
      prisma.$transaction(async (tx) => {
        const received = await costing.calculateCostOnReceipt(
          {
            product_id: coffee.product_id, location_id: shop.locationId, quantity_received: 1,
            unit_cost: 5000, costing_method: 'weighted_average',
          } as any,
          tx,
        );
        await stock.updateStock(
          {
            product_id: coffee.product_id, location_id: shop.locationId, quantity_change: 1,
            movement_type: 'stock_in', unit_cost: received.new_cost_per_unit, movement_unit_cost: 5000,
          },
          tx as any,
        );
      }),
    );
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
});
