import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { DispatchNoteEventsListener } from '../../../dispatch-notes/listeners/dispatch-note-events.listener';
import { OrderFlowService } from '../../../orders/order-flow/order-flow.service';
import { WebhookHandlerService } from '../../../payments/services/webhook-handler.service';
import { InventoryTransactionsService } from '../../transactions/inventory-transactions.service';
import { CostingMethodResolverService } from './costing-method-resolver.service';
import { CostingService } from './costing.service';
import { OrderStockCommitService } from './order-stock-commit.service';
import { SellableStockAllocator } from './sellable-stock-allocator.service';
import { StockLevelManager } from './stock-level-manager.service';
import { StockValidatorService } from './stock-validator.service';

/**
 * QUI-1365 — como dueño de una tienda con sobreventa activa, quiero que el
 * «disponible» sea real con varios pedidos, para saber cuánto reponer.
 *
 * Corren de verdad reserva, entrega, cancelación y reactivación: el descuadre
 * nacía de la suma de esos pasos sobre la misma fila de `stock_levels`.
 */
describeDestructiveE2E('Disponible con sobreventa contra Postgres real (QUI-1365)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let userId: number;
  let sequence = 0;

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
  const validator = new StockValidatorService(prisma, stock, allocator);
  const commit = new OrderStockCommitService(
    prisma,
    stock,
    allocator,
    { isSerialized: async () => false } as any,
    {} as any,
    undefined,
    validator,
  );
  // De la orden solo importa su estado: la escritura completa es de otro spec.
  const orderFlow: any = Object.assign(Object.create(OrderFlowService.prototype), {
    prisma,
    stockLevelManager: stock,
    stockValidator: validator,
    sellableStockAllocator: allocator,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    updateOrderState: (id: number, state: any, _meta: unknown, { inTx }: any) =>
      inTx.tx.orders.update({ where: { id }, data: { state } }),
    // Cancelar una línea: el recálculo de totales y la cocina son de otro spec.
    kitchenFireService: {},
    cancelLatestKitchenItemInTx: async () => null,
    recalcOrderTotalsAfterItemCancelInTx: async () => undefined,
  });
  // Entrega de la remisión: el evento real, sin lo que no mueve inventario.
  const dispatchListener = new DispatchNoteEventsListener(
    prisma, stock, commit, undefined, undefined, undefined, undefined, undefined, validator,
  );

  // Aprobación de la pasarela: solo el paso que descuenta el inventario.
  const webhook: any = new WebhookHandlerService(
    prisma, {} as any, {} as any, {} as any, {} as any, {} as any, commit,
    undefined, undefined, validator,
  );

  type Shop = { storeId: number; locationId: number; productId: number; oversell: boolean };
  type Delivery = 'sin remisión' | 'con remisión' | 'pago digital';

  const asStaff = <T>(shop: Shop, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: shop.storeId,
        organization_id: organizationId,
        user_id: userId,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Tienda propia por caso, con un producto y `onHand` unidades. */
  async function openShop(oversell: boolean, onHand = 0): Promise<Shop> {
    sequence += 1;
    const store = await db.stores.create({
      data: {
        name: `Sobreventa ${run}-${sequence}`,
        slug: `sobreventa-${run}-${sequence}`,
        organization_id: organizationId,
        store_settings: {
          create: { settings: { inventory: { allow_negative_stock: oversell } } },
        },
      },
    });
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId,
        store_id: store.id,
        name: 'Principal',
        code: `SV-${run}-${sequence}`,
        is_default: true,
      },
    });
    await db.stores.update({
      where: { id: store.id },
      data: { default_location_id: location.id },
    });
    const product = await db.products.create({
      data: {
        store_id: store.id,
        name: `Producto ${run}-${sequence}`,
        slug: `producto-sv-${run}-${sequence}`,
        base_price: 1000,
        cost_price: 600,
        track_inventory: true,
        stock_levels: {
          create: {
            location_id: location.id,
            quantity_on_hand: onHand,
            quantity_available: onHand,
          },
        },
      },
    });
    return { storeId: store.id, locationId: location.id, productId: product.id, oversell };
  }

  /** Pedido confirmado: reserva como la caja y como la tienda en línea. */
  async function placeOrder(shop: Shop, quantity: number, channel: 'pos' | 'ecommerce' = 'pos') {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: shop.storeId,
        order_number: `SV-${run}-${sequence}`,
        state: 'processing',
        channel,
        subtotal_amount: 1000 * quantity,
        grand_total: 1000 * quantity,
        order_items: {
          create: [
            {
              product_id: shop.productId,
              product_name: 'Producto',
              quantity,
              unit_price: 1000,
              total_price: 1000 * quantity,
            },
          ],
        },
      },
    });
    await asStaff(shop, () =>
      stock.reserveStock(
        shop.productId, undefined, shop.locationId, quantity, 'order', order.id,
        userId, false, undefined, undefined, false, undefined, shop.oversell,
      ),
    );
    return { id: order.id, quantity };
  }

  const deliver = (shop: Shop, order: { id: number; quantity: number }, how: Delivery) =>
    asStaff(shop, async () => {
      if (how === 'pago digital') {
        await webhook.commitConfirmedPosStock(order.id);
        return;
      }
      const opts = {
        blockOnInsufficient: false,
        allowNegativeOnShortfall: shop.oversell,
        consumeSerials: false,
        reason: how,
        userId,
      };
      if (how === 'con remisión') {
        const note = await db.dispatch_notes.create({
          data: {
            store_id: shop.storeId,
            dispatch_number: `SV-${run}-${order.id}`,
            status: 'delivered',
            delivered_at: new Date(),
            order_id: order.id,
            dispatch_note_items: {
              create: [{ product_id: shop.productId, dispatched_quantity: order.quantity }],
            },
          },
        });
        await dispatchListener.handleDelivered({
          dispatch_note_id: note.id,
          dispatch_number: note.dispatch_number,
          store_id: shop.storeId,
        } as any);
        return;
      }
      await db.$transaction((tx) =>
        commit.commitOrderDelivery(order.id, { ...opts, movementType: 'sale' }, tx as any),
      );
    });

  const cancel = async (shop: Shop, order: { id: number }) => {
    await asStaff(shop, () =>
      stock.releaseReservationsByReference('order', order.id, 'cancelled'),
    );
    await db.orders.update({ where: { id: order.id }, data: { state: 'cancelled' } });
  };

  const reactivate = (shop: Shop, order: { id: number }): Promise<any> =>
    asStaff(shop, () => orderFlow.reactivateOrder(order.id, { reason: 'cliente volvió' }));

  async function balance(shop: Shop) {
    const level = await db.stock_levels.findFirstOrThrow({
      where: { product_id: shop.productId },
    });
    const product = await db.products.findUniqueOrThrow({ where: { id: shop.productId } });
    // Lo que muestra el catálogo siempre es el mismo disponible.
    expect(product.stock_quantity).toBe(level.quantity_available);
    return {
      fisico: level.quantity_on_hand,
      reservado: level.quantity_reserved,
      disponible: level.quantity_available,
    };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Sobreventa ${run}`,
        slug: `sobreventa-${run}`,
        email: `sobreventa-${run}@example.com`,
        tax_id: `SV${run}`,
        state: 'active',
      },
    });
    organizationId = org.id;
    const user = await db.users.create({
      data: {
        username: `sobreventa-${run}`,
        email: `sobreventa-u-${run}@example.com`,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Prueba',
        organization_id: organizationId,
      },
    });
    userId = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await globalPrisma.$disconnect();
  });

  describe.each<[Delivery, 'pos' | 'ecommerce']>([
    ['sin remisión', 'pos'],
    ['con remisión', 'pos'],
    ['pago digital', 'pos'],
    ['sin remisión', 'ecommerce'],
    ['con remisión', 'ecommerce'],
  ])('sobreventa activa, %s, canal %s', (how, channel) => {
    it('un pedido de 5 entregado deja −5 y otro de 5 deja −10', async () => {
      const shop = await openShop(true);
      await deliver(shop, await placeOrder(shop, 5, channel), how);
      expect(await balance(shop)).toEqual({ fisico: -5, reservado: 0, disponible: -5 });
      await deliver(shop, await placeOrder(shop, 5, channel), how);
      expect(await balance(shop)).toEqual({ fisico: -10, reservado: 0, disponible: -10 });
    });

    it('dos pedidos de 5 pendientes a la vez también terminan en −10', async () => {
      const shop = await openShop(true);
      const a = await placeOrder(shop, 5, channel);
      const b = await placeOrder(shop, 5, channel);
      await deliver(shop, a, how);
      expect(await balance(shop)).toEqual({ fisico: -5, reservado: 5, disponible: -10 });
      await deliver(shop, b, how);
      expect(await balance(shop)).toEqual({ fisico: -10, reservado: 0, disponible: -10 });
    });

    it('uno de 3 entregado y otro de 5 cancelado deja −3', async () => {
      const shop = await openShop(true);
      const a = await placeOrder(shop, 3, channel);
      const b = await placeOrder(shop, 5, channel);
      await deliver(shop, a, how);
      await cancel(shop, b);
      expect(await balance(shop)).toEqual({ fisico: -3, reservado: 0, disponible: -3 });
    });

    it('con algunas unidades en bodega, lo que falta es exactamente lo sobrevendido', async () => {
      const shop = await openShop(true, 10);
      const a = await placeOrder(shop, 8, channel);
      const b = await placeOrder(shop, 5, channel);
      await deliver(shop, a, how);
      expect(await balance(shop)).toEqual({ fisico: 2, reservado: 5, disponible: -3 });
      await deliver(shop, b, how);
      expect(await balance(shop)).toEqual({ fisico: -3, reservado: 0, disponible: -3 });
    });
  });

  it('reponer con pedidos pendientes no inventa unidades al cancelarlos', async () => {
    const shop = await openShop(true);
    const order = await placeOrder(shop, 8);
    await asStaff(shop, () =>
      stock.updateStock({
        product_id: shop.productId,
        location_id: shop.locationId,
        quantity_change: 5,
        movement_type: 'stock_in',
        user_id: userId,
      }),
    );
    expect(await balance(shop)).toEqual({ fisico: 5, reservado: 8, disponible: -3 });
    await cancel(shop, order);
    expect(await balance(shop)).toEqual({ fisico: 5, reservado: 0, disponible: 5 });
  });

  it('reactivar un pedido cancelado respeta la sobreventa y vuelve a cuadrar', async () => {
    const shop = await openShop(true);
    const a = await placeOrder(shop, 3);
    const b = await placeOrder(shop, 5);
    await deliver(shop, a, 'sin remisión');
    await cancel(shop, b);
    await reactivate(shop, b);
    expect(await balance(shop)).toEqual({ fisico: -3, reservado: 5, disponible: -8 });
    await deliver(shop, b, 'sin remisión');
    expect(await balance(shop)).toEqual({ fisico: -8, reservado: 0, disponible: -8 });
  });

  it('reactivar un bulto reserva sus unidades reales y salta la línea ya cancelada', async () => {
    const shop = await openShop(true);
    const order = await placeOrder(shop, 1);
    await cancel(shop, order);
    await db.order_items.updateMany({
      where: { order_id: order.id },
      data: { stock_units_consumed: 50 },
    });
    await db.order_items.create({
      data: {
        order_id: order.id,
        product_id: shop.productId,
        product_name: 'Producto',
        quantity: 5,
        unit_price: 1000,
        total_price: 5000,
        cancelled_at: new Date(),
      },
    });
    const result = await reactivate(shop, order);
    expect(result.stock_warnings).toEqual([
      expect.objectContaining({ product_id: shop.productId, requested: 50, available: 0 }),
    ]);
    expect(await balance(shop)).toEqual({ fisico: 0, reservado: 50, disponible: -50 });
  });

  it('reactivar reparte entre bodegas igual que la venta', async () => {
    const shop = await openShop(false, 5);
    const second = await db.inventory_locations.create({
      data: {
        organization_id: organizationId,
        store_id: shop.storeId,
        name: 'Segunda',
        code: `SV2-${run}-${sequence}`,
        stock_levels: {
          create: { product_id: shop.productId, quantity_on_hand: 5, quantity_available: 5 },
        },
      },
    });
    const order = await placeOrder(shop, 5);
    await cancel(shop, order);
    await db.order_items.updateMany({ where: { order_id: order.id }, data: { quantity: 10 } });
    await reactivate(shop, order);
    const levels = await db.stock_levels.findMany({ where: { product_id: shop.productId } });
    expect(levels.map((l) => [l.location_id, l.quantity_available]).sort()).toEqual(
      [[shop.locationId, 0], [second.id, 0]].sort(),
    );
  });

  it.each([true, false])(
    'reactivar un combo aparta los productos que incluye (sobreventa %s)',
    async (oversell) => {
      const shop = await openShop(oversell, 3);
      const combo = await db.products.create({
        data: {
          store_id: shop.storeId,
          name: `Combo ${run}-${sequence}`,
          slug: `combo-sv-${run}-${sequence}`,
          base_price: 1000,
          track_inventory: false,
          is_combo: true,
        },
      });
      await db.recipes.create({
        data: {
          store_id: shop.storeId,
          product_id: combo.id,
          yield_quantity: 1,
          yield_unit: 'unidad',
          is_active: true,
          items: { create: [{ component_product_id: shop.productId, quantity: 2 }] },
        },
      });
      const order = await placeOrder(shop, 2);
      await cancel(shop, order);
      await db.order_items.updateMany({
        where: { order_id: order.id },
        data: { product_id: combo.id },
      });
      if (!oversell) {
        await expect(reactivate(shop, order)).rejects.toMatchObject({ errorCode: 'ORD_VALIDATE_001' });
        expect(await balance(shop)).toEqual({ fisico: 3, reservado: 0, disponible: 3 });
        return;
      }
      const result = await reactivate(shop, order);
      expect(result.stock_warnings).toEqual([
        expect.objectContaining({ product_id: shop.productId, requested: 4, available: 3 }),
      ]);
      expect(await balance(shop)).toEqual({ fisico: 3, reservado: 4, disponible: -1 });
    },
  );

  describe('cancelar solo la línea de un combo', () => {
    /** Pedido con una línea de `combos` combos (2 unidades c/u) y otra de 3 sueltas. */
    async function openComboOrder(combos: number) {
      const shop = await openShop(false, 20);
      const combo = await db.products.create({
        data: {
          store_id: shop.storeId,
          name: `Combo ${run}-${sequence}`,
          slug: `combo-linea-sv-${run}-${sequence}`,
          base_price: 1000,
          track_inventory: false,
          is_combo: true,
        },
      });
      await db.recipes.create({
        data: {
          store_id: shop.storeId,
          product_id: combo.id,
          yield_quantity: 1,
          yield_unit: 'unidad',
          is_active: true,
          items: { create: [{ component_product_id: shop.productId, quantity: 2 }] },
        },
      });
      const order = await placeOrder(shop, 3);
      const line = await db.order_items.create({
        data: {
          order_id: order.id,
          product_id: combo.id,
          product_name: 'Combo',
          quantity: combos,
          unit_price: 1000,
          total_price: 1000 * combos,
        },
      });
      return { shop, order, line };
    }

    const cancelLine = (
      shop: Shop,
      order: { id: number },
      orderItemId: number,
      partial?: { units: number; expectedQuantity: number },
    ) =>
      asStaff(shop, () =>
        prisma.$transaction((tx: any) => {
          const params = {
            order: { id: order.id, store_id: shop.storeId, stores: { organization_id: organizationId } },
            orderItemId,
            reason: 'el cliente ya no lo quiere',
          };
          return partial
            ? orderFlow.cancelOrderItemUnitsInTx(tx, { ...params, ...partial })
            : orderFlow.cancelOrderItemInTx(tx, params);
        }),
      );

    it('devuelve sus productos por partes y conserva lo de la otra línea', async () => {
      const { shop, order, line } = await openComboOrder(3);
      await cancel(shop, order);
      await reactivate(shop, order);
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 9, disponible: 11 });
      await cancelLine(shop, order, line.id, { units: 1, expectedQuantity: 3 });
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 7, disponible: 13 });
      await cancelLine(shop, order, line.id);
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 3, disponible: 17 });
    });

    it('si el combo nunca apartó, no suelta lo que apartó la otra línea', async () => {
      const { shop, order, line } = await openComboOrder(3);
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 3, disponible: 17 });
      await cancelLine(shop, order, line.id);
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 3, disponible: 17 });
    });
  });

  it('dos líneas del mismo producto dan un solo aviso con el total', async () => {
    const shop = await openShop(true, 2);
    const order = await placeOrder(shop, 5);
    await cancel(shop, order);
    await db.order_items.create({
      data: {
        order_id: order.id,
        product_id: shop.productId,
        product_name: 'Producto',
        quantity: 4,
        unit_price: 1000,
        total_price: 4000,
      },
    });
    const result = await reactivate(shop, order);
    expect(result.stock_warnings).toEqual([
      expect.objectContaining({ product_id: shop.productId, requested: 9, available: 2 }),
    ]);
    expect(await balance(shop)).toEqual({ fisico: 2, reservado: 9, disponible: -7 });
  });

  it('no deja reactivar el pedido de otra tienda', async () => {
    const shop = await openShop(true);
    const order = await placeOrder(shop, 5);
    await cancel(shop, order);
    // Sin nada por reservar: el rechazo tiene que venir de la orden misma.
    await db.order_items.updateMany({
      where: { order_id: order.id },
      data: { cancelled_at: new Date() },
    });
    const other = await openShop(true);
    await expect(reactivate(other, order)).rejects.toMatchObject({ status: 404 });
    const after = await db.orders.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.state).toBe('cancelled');
    expect(await balance(shop)).toEqual({ fisico: 0, reservado: 0, disponible: 0 });
  });

  it.each([true, false])(
    'dos reactivaciones a la vez reservan una sola vez (sobreventa %s)',
    async (oversell) => {
      const shop = await openShop(oversell, 20);
      const order = await placeOrder(shop, 5);
      await cancel(shop, order);
      const results = await Promise.allSettled([reactivate(shop, order), reactivate(shop, order)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({
        reason: { errorCode: 'ORD_STATUS_001' },
      });
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 5, disponible: 15 });
    },
  );

  it('cancelar un pedido espera a que termine la entrega de otro y no la pisa', async () => {
    const shop = await openShop(true);
    const a = await placeOrder(shop, 3);
    const b = await placeOrder(shop, 5);
    let cancelling: Promise<void> | undefined;
    await asStaff(shop, () =>
      db.$transaction(async (tx) => {
        await commit.commitOrderDelivery(
          a.id,
          {
            blockOnInsufficient: false,
            allowNegativeOnShortfall: true,
            consumeSerials: false,
            reason: 'entrega lenta',
            userId,
            movementType: 'sale',
          },
          tx as any,
        );
        // La entrega sigue abierta mientras el otro pedido intenta cancelarse.
        cancelling = cancel(shop, b);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }),
    );
    await cancelling;
    expect(await balance(shop)).toEqual({ fisico: -3, reservado: 0, disponible: -3 });
  });

  describe('sobreventa apagada: nada cambia', () => {
    it('entregar y cancelar con existencias cuadra', async () => {
      const shop = await openShop(false, 10);
      const a = await placeOrder(shop, 3);
      const b = await placeOrder(shop, 5);
      await deliver(shop, a, 'sin remisión');
      await cancel(shop, b);
      expect(await balance(shop)).toEqual({ fisico: 7, reservado: 0, disponible: 7 });
    });

    it('el pago digital confirmado conserva el piso en cero si falta stock', async () => {
      const shop = await openShop(false, 5);
      const order = await placeOrder(shop, 5);
      await db.stock_levels.updateMany({
        where: { product_id: shop.productId },
        data: { quantity_on_hand: 2, quantity_available: -3 },
      });
      await deliver(shop, order, 'pago digital');
      expect(await balance(shop)).toEqual({ fisico: 0, reservado: 0, disponible: 0 });
    });

    it('no deja reservar ni reactivar sin existencias', async () => {
      const shop = await openShop(false, 5);
      const a = await placeOrder(shop, 5);
      await cancel(shop, a);
      const b = await placeOrder(shop, 5);
      await expect(reactivate(shop, a)).rejects.toMatchObject({ errorCode: 'ORD_VALIDATE_001' });
      await expect(placeOrder(shop, 1)).rejects.toMatchObject({ errorCode: 'INV_STOCK_001' });
      await deliver(shop, b, 'sin remisión');
      expect(await balance(shop)).toEqual({ fisico: 0, reservado: 0, disponible: 0 });
    });

    it('conserva el recorte a cero si quedan reservas por encima del físico', async () => {
      const shop = await openShop(false, 10);
      const a = await placeOrder(shop, 4);
      await placeOrder(shop, 6);
      await db.stock_levels.updateMany({
        where: { product_id: shop.productId },
        data: { quantity_on_hand: 5, quantity_available: -5 },
      });
      await asStaff(shop, () =>
        stock.releaseReservationQuantity(
          'order', a.id, shop.productId, null, 4, 'consumed', undefined, { decrementOnHand: false },
        ),
      );
      expect(await balance(shop)).toEqual({ fisico: 5, reservado: 6, disponible: 0 });
    });
  });
});
