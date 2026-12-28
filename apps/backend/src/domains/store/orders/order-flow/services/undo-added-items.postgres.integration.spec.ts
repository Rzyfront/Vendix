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
import { OrderHistoryService } from '../../order-history/order-history.service';
import { OrderFlowService } from '../order-flow.service';
import { UndoAddedItemsService } from './undo-added-items.service';

/**
 * QUI-1458 — como mesero, quiero deshacer lo que agregué por error aunque el
 * sistema lo esté entregando en ese mismo instante, para que las existencias
 * queden como estaban. Son reales los candados, el inventario y el historial.
 */
describeDestructiveE2E('«Deshacer» y la entrega automática contra Postgres real (QUI-1458)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;
  let locationId: number;
  let userId: number;
  let sequence = 0;

  const events = new EventEmitter2();
  const scope = new OperatingScopeService(prisma);
  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: jest.fn() } as any,
    scope,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
  );
  const allocator = new SellableStockAllocator(prisma);
  const serials = new InventorySerialNumbersService(prisma);
  const validator = new StockValidatorService(prisma, stock, allocator);
  const commit = new OrderStockCommitService(
    prisma,
    stock,
    allocator,
    new SerialNumberEnforcementService(prisma, serials),
    serials,
    new RecipesService(prisma, {} as any),
    validator,
  );
  const none = undefined;
  const orderFlow = new OrderFlowService(
    prisma,
    events,
    { getSettings: async () => ({}) } as any,
    {} as any,
    {} as any,
    stock,
    {} as any,
    commit,
    { logCustom: async () => undefined } as any,
    { emitTicketUpdatedEvent: async () => undefined } as any,
    none,
    none,
    none,
    none,
    none,
    new OrderHistoryService(prisma),
    validator,
  );
  const undo = new UndoAddedItemsService(prisma, orderFlow, events);

  const asWaiter = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Orden con dos bebidas de productos distintos, 10 unidades de cada uno. */
  async function openOrder(quantity = 1) {
    const tag = `${run}-${++sequence}`;
    const products: number[] = [];
    for (const name of ['Gaseosa', 'Agua']) {
      const product = await db.products.create({
        data: {
          store_id: storeId,
          name: `${name} ${tag}`,
          slug: `${name.toLowerCase()}-${tag}`,
          base_price: 1000,
          cost_price: 600,
          track_inventory: true,
          stock_quantity: 10,
          stock_levels: {
            create: {
              location_id: locationId,
              quantity_on_hand: 10,
              quantity_available: 10,
              cost_per_unit: 600,
            },
          },
        } as any,
      });
      products.push(product.id);
    }
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `DH-${tag}`,
        state: 'processing',
        channel: 'pos',
        subtotal_amount: 2000 * quantity,
        grand_total: 2000 * quantity,
        order_items: {
          create: products.map((product_id) => ({
            product_id,
            product_name: `Línea ${product_id}`,
            quantity,
            unit_price: 1000,
            total_price: 1000 * quantity,
          })),
        },
      } as any,
      include: { order_items: { orderBy: { id: 'asc' } } },
    });
    // Como la mesa: el historial dice quién agregó cada línea.
    await db.order_events.createMany({
      data: order.order_items.map((item) => ({
        store_id: storeId,
        order_id: order.id,
        order_item_id: item.id,
        event_type: 'item_added',
        actor_user_id: userId,
        actor_source: 'http',
      })),
    });
    return { id: order.id, products, items: order.order_items.map((item) => item.id) };
  }

  const onHand = async (product_id: number) =>
    (await db.stock_levels.findFirstOrThrow({ where: { product_id, location_id: locationId } }))
      .quantity_on_hand;

  const deliver = (orderId: number, itemId: number) =>
    asWaiter(() =>
      orderFlow.deliverOrderItem(orderId, itemId, { returnOrder: false, automatic: true }),
    );

  /** Espera a que `count` conexiones de esta base queden frenadas por un bloqueo. */
  async function waitForBlocked(count: number): Promise<void> {
    for (let attempt = 0; attempt < 400; attempt++) {
      const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      if (row.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`No se frenaron ${count} conexiones`);
  }

  /** Lanza las acciones en ese orden mientras otra conexión tiene la orden. */
  async function inLine(orderId: number, actions: Array<() => Promise<unknown>>) {
    let pending: Array<Promise<PromiseSettledResult<unknown>>> = [];
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
        for (const [index, action] of actions.entries()) {
          pending = [...pending, Promise.allSettled([action()]).then(([result]) => result)];
          await waitForBlocked(index + 1);
        }
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    return Promise.all(pending);
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: { name: `Deshacer ${run}`, slug: `deshacer-${run}`, email: `deshacer-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: {
        name: `Deshacer ${run}`,
        slug: `deshacer-${run}`,
        organization_id: org.id,
        industries: ['restaurant'],
        store_settings: { create: { settings: { restaurant: { auto_delivery: true } } } },
      } as any,
    });
    storeId = store.id;
    const location = await db.inventory_locations.create({
      data: {
        organization_id: org.id,
        store_id: store.id,
        name: 'Principal',
        code: `DH-${run}`,
        is_default: true,
      },
    });
    locationId = location.id;
    await db.stores.update({ where: { id: storeId }, data: { default_location_id: locationId } });
    userId = (
      await db.users.create({
        data: {
          username: `mesero-${run}`,
          email: `mesero-${run}@example.com`,
          password: 'x',
          first_name: 'Mesero',
          last_name: 'Prueba',
          organization_id: org.id,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  it('si la entrega gana por un instante, la unidad vuelve a existencias', async () => {
    const order = await openOrder();
    const [delivered, undone] = await inLine(order.id, [
      () => deliver(order.id, order.items[0]),
      () => asWaiter(() => undo.undo(order.id, [order.items[0]])),
    ]);

    expect(delivered.status).toBe('fulfilled');
    expect(undone).toEqual({
      status: 'fulfilled',
      value: { undone: [order.items[0]], failed: [] },
    });
    const line = await db.order_items.findUniqueOrThrow({ where: { id: order.items[0] } });
    expect(line.delivered_at).not.toBeNull();
    expect(line.cancelled_at).not.toBeNull();
    expect(await onHand(order.products[0])).toBe(10);
  });

  it('si «Deshacer» gana, la entrega no saca nada', async () => {
    const order = await openOrder();
    const [undone, delivered] = await inLine(order.id, [
      () => asWaiter(() => undo.undo(order.id, [order.items[0]])),
      () => deliver(order.id, order.items[0]),
    ]);

    expect(undone.status).toBe('fulfilled');
    expect(delivered.status).toBe('rejected');
    expect(await onHand(order.products[0])).toBe(10);
  });

  it('un doble «Deshacer» devuelve la unidad una sola vez', async () => {
    const order = await openOrder();
    await deliver(order.id, order.items[0]);
    expect(await onHand(order.products[0])).toBe(9);

    await inLine(order.id, [
      () => asWaiter(() => undo.undo(order.id, [order.items[0]])),
      () => asWaiter(() => undo.undo(order.id, [order.items[0]])),
    ]);
    expect(await onHand(order.products[0])).toBe(10);
  });

  it('al cerrar la venta suma el costo de lo entregado antes, sin sacarlo otra vez', async () => {
    const order = await openOrder();
    await deliver(order.id, order.items[0]);

    const closed = await asWaiter(() =>
      commit.commitOrderDelivery(order.id, {
        movementType: 'sale',
        blockOnInsufficient: true,
        consumeSerials: true,
        reason: 'Venta',
      }),
    );
    expect(Number(closed.totalCost)).toBe(1200);
    expect(await onHand(order.products[0])).toBe(9);
    expect(await onHand(order.products[1])).toBe(9);
  });

  // Como cocina al deshacer un «Listo»: la línea vuelve a estar sin entregar.
  const reopen = (itemId: number) =>
    db.order_items.update({
      where: { id: itemId },
      data: { delivered_at: null, delivered_by_user_id: null },
    });

  it('«Listo», deshacer y cancelar deja las existencias como al inicio', async () => {
    const order = await openOrder();
    await deliver(order.id, order.items[0]);
    await reopen(order.items[0]);
    expect(await onHand(order.products[0])).toBe(9);

    await asWaiter(() => orderFlow.cancelOrderItem(order.id, order.items[0], 'Ya no la quiere'));
    expect(await onHand(order.products[0])).toBe(10);
  });

  it('Contabilidad regresa el costo solo si el cierre de la venta ya lo asentó', async () => {
    const told: Array<{ order_id: number; total_cost: number }> = [];
    const listen = (event: { order_id: number; total_cost: number }) => told.push(event);
    events.on('order_item.accounting.restocked', listen);
    const reopenAndCancel = async (closed: boolean) => {
      const order = await openOrder();
      await deliver(order.id, order.items[0]);
      if (closed) {
        await db.order_events.create({
          data: {
            store_id: storeId, order_id: order.id, event_type: 'state_changed',
            to_state: 'delivered', actor_source: 'http',
          },
        });
      }
      await reopen(order.items[0]);
      await asWaiter(() => orderFlow.cancelOrderItem(order.id, order.items[0], 'Ya no la quiere'));
      expect(await onHand(order.products[0])).toBe(10);
      return order.id;
    };
    try {
      await reopenAndCancel(false);
      expect(told).toEqual([]);
      const order_id = await reopenAndCancel(true);
      expect(told).toEqual([expect.objectContaining({ order_id, total_cost: 600 })]);
    } finally {
      events.off('order_item.accounting.restocked', listen);
    }
  });

  it('cancelar parte de lo deshecho devuelve esa parte y la venta asienta solo lo que queda', async () => {
    const order = await openOrder(3);
    await deliver(order.id, order.items[0]);
    await reopen(order.items[0]);
    expect(await onHand(order.products[0])).toBe(7);

    await asWaiter(() =>
      orderFlow.cancelOrderItem(order.id, order.items[0], 'Ya no la quiere', undefined, {
        quantity: 1,
        expectedQuantity: 3,
      }),
    );
    expect(await onHand(order.products[0])).toBe(8);

    const closed = await asWaiter(() =>
      commit.commitOrderDelivery(order.id, {
        movementType: 'sale',
        blockOnInsufficient: true,
        consumeSerials: true,
        reason: 'Venta',
      }),
    );
    // Quedan 2 gaseosas y 3 aguas a $600.
    expect(Number(closed.totalCost)).toBe(3000);
    expect(await onHand(order.products[0])).toBe(8);
  });
});
