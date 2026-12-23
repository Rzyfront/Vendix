import { readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { PaymentTimeoutCleanupJob } from '../../../../../jobs/payment-timeout-cleanup.job';
import { DispatchNoteEventsListener } from '../../../dispatch-notes/listeners/dispatch-note-events.listener';
import { OrderFlowService } from '../../../orders/order-flow/order-flow.service';
import { OrderItemChangesService } from '../../../orders/item-changes/order-item-changes.service';
import { OrdersService } from '../../../orders/orders.service';
import { WebhookHandlerService } from '../../../payments/services/webhook-handler.service';
import { InventoryAdjustmentsService } from '../../adjustments/inventory-adjustments.service';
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

  /** Remisión ya marcada como entregada, sin haber movido inventario todavía. */
  async function createNote(shop: Shop, quantity: number, orderId?: number, productIds = [shop.productId]) {
    sequence += 1;
    const note = await db.dispatch_notes.create({
      data: {
        store_id: shop.storeId,
        dispatch_number: `SV-${run}-N${sequence}`,
        status: 'delivered',
        delivered_at: new Date(),
        order_id: orderId,
        dispatch_note_items: {
          create: productIds.map((product_id) => ({ product_id, dispatched_quantity: quantity })),
        },
      },
    });
    return {
      dispatch_note_id: note.id,
      dispatch_number: note.dispatch_number,
      store_id: shop.storeId,
    } as any;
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
        await dispatchListener.handleDelivered(await createNote(shop, order.quantity, order.id));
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

  // La hoja de ruta (`settleStopsAtomically`) avisa cada entrega en un bucle, sin
  // esperar a que la anterior termine de mover el inventario.
  describe('entregas simultáneas del mismo producto', () => {
    const settleAll = (shop: Shop, events: any[]) =>
      asStaff(shop, async () => {
        const running: Array<Promise<void>> = [];
        for (const event of events) running.push(dispatchListener.handleDelivered(event));
        await Promise.all(running);
      });

    const movements = async (shop: Shop) =>
      (
        await db.inventory_transactions.aggregate({
          where: { product_id: shop.productId },
          _sum: { quantity_change: true },
        })
      )._sum.quantity_change;

    it.each([
      { count: 2, oversell: true, onHand: 0, left: -10 },
      { count: 3, oversell: true, onHand: 0, left: -15 },
      { count: 3, oversell: false, onHand: 100, left: 85 },
      { count: 12, oversell: true, onHand: 0, left: -60 },
    ])(
      '$count remisiones de 5 desde $onHand dejan $left (sobreventa $oversell)',
      async ({ count, oversell, onHand, left }) => {
        const shop = await openShop(oversell, onHand);
        const events: any[] = [];
        for (let i = 0; i < count; i += 1) {
          const order = await placeOrder(shop, 5);
          events.push(await createNote(shop, 5, order.id));
        }
        await settleAll(shop, events);
        expect(await balance(shop)).toEqual({ fisico: left, reservado: 0, disponible: left });
        expect(await movements(shop)).toBe(-5 * count);
      },
    );

    it('remisiones sueltas, sin pedido, también descuentan todas', async () => {
      const shop = await openShop(false, 100);
      const events = [
        await createNote(shop, 5),
        await createNote(shop, 5),
        await createNote(shop, 5),
      ];
      await settleAll(shop, events);
      expect(await balance(shop)).toEqual({ fisico: 85, reservado: 0, disponible: 85 });
    });

    it('con los productos en orden cruzado no se bloquean entre sí ni con una venta', async () => {
      const shop = await openShop(false, 100);
      const second = await db.products.create({
        data: {
          store_id: shop.storeId,
          name: `Otro ${run}-${sequence}`,
          slug: `otro-sv-${run}-${sequence}`,
          base_price: 1000,
          track_inventory: true,
          stock_levels: {
            create: {
              location_id: shop.locationId,
              quantity_on_hand: 100,
              quantity_available: 100,
            },
          },
        },
      });
      const pair = [shop.productId, second.id];
      const events: any[] = [];
      for (let i = 0; i < 6; i += 1) {
        events.push(await createNote(shop, 5, undefined, i % 2 ? pair : [...pair].reverse()));
      }
      const take = (tx: any, product_id: number) =>
        stock.updateStock(
          {
            product_id,
            location_id: shop.locationId,
            quantity_change: -1,
            movement_type: 'sale',
            user_id: userId,
          },
          tx,
        );
      // La venta tiene un producto tomado y pide el otro mientras salen las remisiones.
      const sale = asStaff(shop, () =>
        prisma.$transaction(async (tx: any) => {
          await take(tx, second.id);
          await new Promise((resolve) => setTimeout(resolve, 300));
          await take(tx, shop.productId);
        }),
      );
      await Promise.all([sale, settleAll(shop, events)]);
      expect(await balance(shop)).toEqual({ fisico: 69, reservado: 0, disponible: 69 });
      expect(await balance({ ...shop, productId: second.id })).toEqual({
        fisico: 69, reservado: 0, disponible: 69,
      });
    });

    it('venta, remisión, producción, cocina, traslado, ajuste y devolución a la vez suman todas', async () => {
      const shop = await openShop(true, 100);
      const order = await placeOrder(shop, 5);
      const event = await createNote(shop, 5, order.id);
      const move = (quantity_change: number, movement_type: any) =>
        stock.updateStock({
          product_id: shop.productId,
          location_id: shop.locationId,
          quantity_change,
          movement_type,
          user_id: userId,
        });
      await asStaff(shop, () =>
        Promise.all([
          dispatchListener.handleDelivered(event),
          move(-1, 'sale'),
          move(-2, 'consumption'),
          move(-3, 'transfer'),
          move(10, 'production'),
          move(-4, 'adjustment'),
          move(6, 'return'),
        ]),
      );
      expect(await balance(shop)).toEqual({ fisico: 101, reservado: 0, disponible: 101 });
    });

    it('cancelar un pedido por pago vencido no pisa la entrega de otro', async () => {
      const shop = await openShop(true, 0);
      const delivered = await placeOrder(shop, 5);
      const stale = await placeOrder(shop, 3);
      const job: any = Object.assign(Object.create(PaymentTimeoutCleanupJob.prototype), {
        prisma: globalPrisma,
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        eventEmitter: { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) },
        orderHistory: { record: jest.fn() },
        orderLineBookings: { cancelOrderBookings: jest.fn().mockResolvedValue({ cancelled: [] }) },
      });
      let cancelling: Promise<void> | undefined;
      await asStaff(shop, () =>
        db.$transaction(async (tx) => {
          await commit.commitOrderDelivery(
            delivered.id,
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
          cancelling = job.cancelStaleOrder({
            id: stale.id, order_number: 'X', store_id: shop.storeId,
          });
          await new Promise((resolve) => setTimeout(resolve, 300));
        }),
      );
      await cancelling;
      expect(await balance(shop)).toEqual({ fisico: -5, reservado: 0, disponible: -5 });
    });

    it('una reserva que ya se entregó no se devuelve otra vez al vencer', async () => {
      const shop = await openShop(true, 10);
      const order = await placeOrder(shop, 5);
      const reservation = await db.stock_reservations.findFirstOrThrow({
        where: { reserved_for_type: 'order', reserved_for_id: order.id },
      });
      await deliver(shop, order, 'con remisión');
      const job: any = Object.assign(Object.create(PaymentTimeoutCleanupJob.prototype), {
        prisma: globalPrisma,
      });
      await job.expireReservation(reservation);
      expect(await balance(shop)).toEqual({ fisico: 5, reservado: 0, disponible: 5 });
    });
  });

  describe('bajar la cantidad de un combo desde el editor de la orden', () => {
    const editor: any = new OrderItemChangesService(
      prisma,
      // Totales, cocina y estado del pedido son de otro spec.
      Object.assign(Object.create(orderFlow), {
        recalcOrderTotalsFromActiveLinesInTx: async () => undefined,
        syncOrderDeliveryAfterItemChange: async () => undefined,
        runOrderItemCancelEffectsAfterCommit: async () => undefined,
        getOrder: async (id: number) => ({ id }),
      }),
      Object.assign(Object.create(OrdersService.prototype), {
        assertTableOrderEditable: async () => undefined,
        assertSaleVatAllowed: async () => undefined,
        findOne: async (id: number) => ({ id }),
      }),
      { emitDeliveryTicketsAfterCommit: async () => undefined } as any,
      stock, validator, allocator,
      { pushOrderEvent: jest.fn() } as any,
      { logCustom: async () => undefined } as any,
      { quoteDiscounts: async () => ({ total_discount: 0, order_promotions_snapshot: [] }) } as any,
      {} as any, {} as any,
    );

    it('devuelve los productos que sobran y conserva los de la otra línea', async () => {
      const shop = await openShop(false, 20);
      const combo = await db.products.create({
        data: {
          store_id: shop.storeId,
          name: `Combo ${run}-${sequence}`,
          slug: `combo-editor-sv-${run}-${sequence}`,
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
          quantity: 3,
          unit_price: 1000,
          total_price: 3000,
        },
      });
      await cancel(shop, order);
      await reactivate(shop, order);
      await db.orders.update({ where: { id: order.id }, data: { state: 'created' } });
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 9, disponible: 11 });

      const change = (quantity: number) =>
        asStaff(shop, async () => {
          const dto: any = { update: [{ order_item_id: line.id, quantity }] };
          const preview = await editor.preview(order.id, dto);
          await editor.apply(order.id, { ...dto, expected_version: preview.version });
          return preview.lines[0];
        });

      expect(await change(1)).toMatchObject({ action: 'decrease', stock_effect: 'release' });
      expect(await balance(shop)).toEqual({ fisico: 20, reservado: 5, disponible: 15 });
    });
  });

  // R50: lo que entra sobre un físico negativo se suma; no lo sube a 0.
  describe('entradas sobre un físico negativo', () => {
    const inventory = new CostingService(prisma, globalPrisma, scope);

    /** Tienda que ya quedó debiendo `owed` unidades por ventas entregadas. */
    async function openOwing(owed: number, oversell = true) {
      const shop = await openShop(true);
      await deliver(shop, await placeOrder(shop, owed), 'sin remisión');
      expect(await balance(shop)).toEqual({ fisico: -owed, reservado: 0, disponible: -owed });
      if (!oversell) {
        await db.store_settings.updateMany({
          where: { store_id: shop.storeId },
          data: { settings: { inventory: { allow_negative_stock: false } } },
        });
      }
      return { ...shop, oversell };
    }

    const enter = (shop: Shop, quantity_change: number, movement_type: any, extra = {}) =>
      asStaff(shop, () =>
        stock.updateStock({
          product_id: shop.productId,
          location_id: shop.locationId,
          quantity_change,
          movement_type,
          user_id: userId,
          ...extra,
        }),
      );

    /** Recepción como la compra: primero el costo y después las unidades. */
    const receive = (shop: Shop, quantity: number, unit_cost: number) =>
      asStaff(shop, () =>
        prisma.$transaction(async (tx: any) => {
          const cost = await inventory.calculateCostOnReceipt(
            {
              product_id: shop.productId,
              location_id: shop.locationId,
              quantity_received: quantity,
              unit_cost,
              costing_method: 'weighted_average',
            },
            tx,
          );
          await stock.updateStock(
            {
              product_id: shop.productId,
              location_id: shop.locationId,
              quantity_change: quantity,
              movement_type: 'stock_in',
              unit_cost: cost.new_cost_per_unit,
              movement_unit_cost: unit_cost,
              user_id: userId,
            },
            tx,
          );
        }),
      );

    const costs = async (shop: Shop) => {
      const level = await db.stock_levels.findFirstOrThrow({ where: { product_id: shop.productId } });
      const product = await db.products.findUniqueOrThrow({ where: { id: shop.productId } });
      const layers = await db.inventory_cost_layers.aggregate({
        where: { product_id: shop.productId },
        _sum: { quantity_remaining: true },
      });
      return {
        bodega: Number(level.cost_per_unit),
        producto: Number(product.cost_price),
        capas: layers._sum.quantity_remaining ?? 0,
      };
    };

    it.each(['stock_in', 'return', 'adjustment', 'transfer', 'production'])(
      'en −10 entran 4 por %s y queda −6',
      async (type) => {
        const shop = await openOwing(10);
        await enter(shop, 4, type);
        expect(await balance(shop)).toEqual({ fisico: -6, reservado: 0, disponible: -6 });
        expect((await costs(shop)).capas).toBe(0);
      },
    );

    it('entregados 3 y 5, si vuelve el de 5 queda −3, también con la sobreventa ya apagada', async () => {
      for (const oversell of [true, false]) {
        const shop = await openOwing(8, oversell);
        await enter(shop, 5, 'return');
        expect(await balance(shop)).toEqual({ fisico: -3, reservado: 0, disponible: -3 });
      }
    });

    it('cancelar una línea ya entregada devuelve sus unidades sobre el negativo', async () => {
      const shop = await openShop(true);
      await deliver(shop, await placeOrder(shop, 3), 'sin remisión');
      const order = await placeOrder(shop, 5);
      await deliver(shop, order, 'sin remisión');
      const item = await db.order_items.findFirstOrThrow({ where: { order_id: order.id } });
      expect(item.inventory_committed).toBe(true);
      await db.order_items.update({ where: { id: item.id }, data: { delivered_at: new Date() } });
      await asStaff(shop, () =>
        orderFlow.cancelDeliveredOrderItem(order.id, item.id, 'el cliente lo devolvió', 'restock'),
      );
      expect(await balance(shop)).toEqual({ fisico: -3, reservado: 0, disponible: -3 });
    });

    it('con otro pedido pendiente, el disponible descuenta también lo reservado', async () => {
      const shop = await openOwing(10);
      const pending = await placeOrder(shop, 2);
      await enter(shop, 4, 'stock_in');
      expect(await balance(shop)).toEqual({ fisico: -6, reservado: 2, disponible: -8 });
      await cancel(shop, pending);
      expect(await balance(shop)).toEqual({ fisico: -6, reservado: 0, disponible: -6 });
    });

    it('una entrada que se reversa vuelve al negativo de antes', async () => {
      const shop = await openOwing(10);
      await enter(shop, 4, 'adjustment');
      await enter(shop, -4, 'adjustment');
      expect(await balance(shop)).toEqual({ fisico: -10, reservado: 0, disponible: -10 });
    });

    it('trasladar a una bodega en negativo suma en el destino', async () => {
      const shop = await openOwing(10);
      const origin = await db.inventory_locations.create({
        data: {
          organization_id: organizationId,
          store_id: shop.storeId,
          name: 'Origen',
          code: `SVO-${run}-${sequence}`,
          stock_levels: {
            create: {
              product_id: shop.productId, quantity_on_hand: 20, quantity_available: 20, cost_per_unit: 600,
            },
          },
        },
      });
      await asStaff(shop, () =>
        prisma.$transaction(async (tx: any) => {
          const move = { product_id: shop.productId, movement_type: 'transfer' as const, user_id: userId };
          await stock.updateStock({ ...move, location_id: origin.id, quantity_change: -12, validate_availability: true }, tx);
          await stock.updateStock({ ...move, location_id: shop.locationId, quantity_change: 12, unit_cost: 600 }, tx);
        }),
      );
      const levels = await db.stock_levels.findMany({ where: { product_id: shop.productId } });
      expect(levels.map((l) => [l.location_id, l.quantity_on_hand, l.quantity_available]).sort()).toEqual(
        [[shop.locationId, 2, 2], [origin.id, 8, 8]].sort(),
      );
      // De las 12 que llegaron, 10 cubrieron lo vendido: solo 2 quedan en capa.
      expect((await costs(shop)).capas).toBe(2);
    });

    it.each([
      { received: 4, left: -6 },
      { received: 10, left: 0 },
      { received: 15, left: 5 },
    ])(
      'comprar $received a 900 sobre −10 deja $left y el costo queda en 900',
      async ({ received, left }) => {
        const shop = await openOwing(10);
        await receive(shop, received, 900);
        expect(await balance(shop)).toEqual({ fisico: left, reservado: 0, disponible: left });
        expect(await costs(shop)).toEqual({ bodega: 900, producto: 900, capas: Math.max(0, left) });
      },
    );

    it('un insumo que vuelve de un plato reutilizado deja en capa solo lo que sobra', async () => {
      const shop = await openOwing(10);
      const giveBack = (quantity: number) =>
        asStaff(shop, () =>
          prisma.$transaction((tx: any) =>
            orderFlow.returnConsumedLeafToStockInTx(tx, {
              productId: shop.productId, variantId: null, locationId: shop.locationId, quantity,
              unitCost: 600, organizationId, reason: 'plato reutilizado', afterCommit: [],
            }),
          ),
        );
      await giveBack(4);
      expect(await balance(shop)).toEqual({ fisico: -6, reservado: 0, disponible: -6 });
      expect((await costs(shop)).capas).toBe(0);
      await giveBack(8);
      expect(await balance(shop)).toEqual({ fisico: 2, reservado: 0, disponible: 2 });
      expect((await costs(shop)).capas).toBe(2);
    });

    it('después de salir del negativo, el costo vuelve a promediar', async () => {
      const shop = await openOwing(10);
      await receive(shop, 15, 900);
      await receive(shop, 5, 1100);
      expect(await balance(shop)).toEqual({ fisico: 10, reservado: 0, disponible: 10 });
      expect(await costs(shop)).toEqual({ bodega: 1000, producto: 1000, capas: 10 });
    });

    it('un conteo físico deja el número contado', async () => {
      const shop = await openOwing(10);
      const adjustments: any = Object.assign(Object.create(InventoryAdjustmentsService.prototype), {
        prisma, stockLevelManager: stock, enforceAdjustmentApproval: async () => ({ status: 'free' }),
      });
      await asStaff(shop, () =>
        prisma.$transaction((tx: any) =>
          adjustments.createAdjustmentInTransaction(tx, {
            product_id: shop.productId,
            location_id: shop.locationId,
            type: 'count_variance',
            quantity_after: 8,
          }),
        ),
      );
      expect(await balance(shop)).toEqual({ fisico: 8, reservado: 0, disponible: 8 });
    });

    it('sin negativo previo todo sigue igual: el recorte a 0 y la capa completa', async () => {
      const shop = await openShop(false, 3);
      await enter(shop, -5, 'adjustment');
      expect(await balance(shop)).toEqual({ fisico: 0, reservado: 0, disponible: 0 });
      await receive(shop, 4, 900);
      expect(await balance(shop)).toEqual({ fisico: 4, reservado: 0, disponible: 4 });
      expect(await costs(shop)).toEqual({ bodega: 900, producto: 900, capas: 4 });
    });
  });

  it('la consulta de detección encuentra el descuadre y nada más', async () => {
    const shop = await openShop(true, 0);
    await deliver(shop, await placeOrder(shop, 5), 'con remisión');
    const sql = readFileSync(
      join(__dirname, '../../../../../../scripts/detect-oversell-available-mismatch.sql'),
      'utf8',
    );
    const query = sql.slice(sql.indexOf('WITH activas'), sql.indexOf('ROLLBACK;', sql.indexOf('WITH activas'))).trim().replace(/;$/, '');
    const found = async () =>
      ((await db.$queryRawUnsafe(query)) as any[]).filter((row) => row.producto_id === shop.productId);
    expect(await found()).toEqual([]);
    await db.stock_levels.updateMany({
      where: { product_id: shop.productId },
      data: { quantity_available: 2 },
    });
    expect(await found()).toEqual([
      expect.objectContaining({ disponible_correcto: -5, unidades_de_mas: 7 }),
    ]);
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
