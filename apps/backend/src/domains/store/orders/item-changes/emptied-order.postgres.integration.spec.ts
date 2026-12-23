import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentTimeoutCleanupJob } from '../../../../jobs/payment-timeout-cleanup.job';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  ManualRefundDeliveryService,
} from '../../accounting/auto-entries/manual-refund-delivery.service';
import { FinancialAnalyticsService } from '../../analytics/services/financial-analytics.service';
import { computeSessionProductSales } from '../../analytics/services/session-product-sales.calculator';
import { PriceResolverService } from '../../products/services/price-resolver.service';
import { OrderFlowService } from '../order-flow/order-flow.service';
import { RefundPayoutChannel } from '../order-flow/dto/resolve-refund.dto';
import { RefundCalculationService } from '../order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../order-flow/services/refund-flow.service';
import { WebhookHandlerService } from '../../payments/services/webhook-handler.service';
import { OrderHistoryService } from '../order-history/order-history.service';
import { OrdersService } from '../orders.service';
import { OrderItemChangesService } from './order-item-changes.service';

/**
 * QUI-1311 — como cajero, quiero que un doble clic en «Modificar» o «Cancelar»
 * sobre una orden sin productos activos cuente una sola vez, para no abrir dos
 * ventas ni devolver dos veces el mismo dinero.
 *
 * Un mock solo prueba el orden de las llamadas. Aquí el bloqueo de la orden, la
 * numeración, la mesa y los reembolsos corren de verdad, en conexiones distintas.
 */
describeDestructiveE2E('Orden sin ítems activos contra Postgres real (QUI-1311)', () => {
  jest.setTimeout(60_000);
  const PRICE = 20_000;
  const SHIPPING = 5_000;
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let storeId: number;
  let userId: number;
  let methodId: number;
  let onlineMethodId: number;
  let transferMethodId: number;
  let productId: number;
  let sequence = 0;

  const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const history = new OrderHistoryService(prisma);
  // Caja apagada: el egreso del cajón tiene sus propios specs.
  const settings = { getSettings: async () => ({}) };
  const audit = { logCustom: async () => undefined };
  const stock = {
    releaseReservationsByReference: async () => undefined,
    releaseReservationQuantity: async () => undefined,
  };
  const sessions = { assertSessionForSales: async () => undefined };
  const none = undefined;

  // El asiento se corta en el motor contable: aquí importa con qué valores llega.
  const postRefund = jest.fn(async (_payload: any) => ({ id: 1 }));
  const delivery = new ManualRefundDeliveryService(
    prisma,
    { onRefundCompleted: postRefund } as any,
    { enqueueRetry: async () => undefined, recordAttempt: async () => undefined } as any,
    { isSubflowEnabled: async () => true } as any,
  );
  const refundFlow = new RefundFlowService(
    prisma, events as any, new RefundCalculationService(prisma), stock as any,
    settings as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, delivery, none, none, none, history,
  );
  const orderFlow = new OrderFlowService(
    prisma, events as any, settings as any, sessions as any, {} as any, stock as any,
    {} as any, {} as any, audit as any, none, none, none, refundFlow, none, none, history,
  );
  const webhook = new WebhookHandlerService(
    prisma, events as any,
    { runInStoreContext: (_id: number, fn: () => Promise<unknown>) => asStaff(fn) } as any,
    orderFlow, {} as any, {} as any, {} as any,
  );
  const orders: any = Object.assign(Object.create(OrdersService.prototype), {
    prisma,
    assertSaleVatAllowed: async () => undefined,
    findOne: async (id: number) => ({ id }),
  });
  const itemChanges = new OrderItemChangesService(
    prisma,
    orderFlow,
    orders,
    {
      sendDeliveryLinesInTx: async () => ({ createdTicketIds: [] }),
      emitDeliveryTicketsAfterCommit: async () => undefined,
    } as any,
    stock as any,
    {
      resolveEffectiveTracking: () => false,
      resolveInventoryPolicy: async () => ({ allowOversell: false }),
      findInsufficientLines: async () => [],
      assertLinesAvailable: async () => [],
    } as any,
    {} as any,
    { pushOrderEvent: () => undefined } as any,
    audit as any,
    { quoteDiscounts: async () => ({ total_discount: 0, order_promotions_snapshot: [] }) } as any,
    {} as any,
    new PriceResolverService(),
    events as any,
    history,
  );

  const asStaff = <T>(fn: () => Promise<T>): Promise<T> =>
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

  /** Venta entregada con los productos ya reembolsados; `shipping` sigue cobrado. */
  async function emptiedOrder(shipping = 0) {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `VAC-${run}-${sequence}`,
        state: shipping > 0 ? 'delivered' : 'refunded',
        subtotal_amount: PRICE,
        shipping_cost: shipping,
        grand_total: PRICE + shipping,
        currency: 'COP',
        order_items: {
          create: [
            {
              product_id: productId,
              product_name: 'Almuerzo',
              quantity: 1,
              refunded_qty: 1,
              unit_price: PRICE,
              total_price: PRICE,
              delivered_at: new Date(),
            },
          ],
        },
      },
    });
    const payment = await db.payments.create({
      data: {
        order_id: order.id,
        amount: PRICE + shipping,
        state: shipping > 0 ? 'partially_refunded' : 'refunded',
        paid_at: new Date(),
        store_payment_method_id: methodId,
      },
    });
    await db.refunds.create({
      data: {
        order_id: order.id,
        payment_id: payment.id,
        amount: PRICE,
        subtotal_refund: PRICE,
        state: 'completed',
        refund_method: 'cash',
      },
    });
    return order.id;
  }

  /** Venta en línea con todos sus productos cancelados antes de entregar. */
  async function onlineOrder(
    state: 'created' | 'pending_payment',
    payment: Record<string, unknown>,
    shipping = 0,
    over: Record<string, unknown> = {},
  ) {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `VAC-${run}-${sequence}`,
        state,
        subtotal_amount: 0,
        shipping_cost: shipping,
        grand_total: shipping,
        currency: 'COP',
        order_items: {
          create: [
            {
              product_id: productId,
              product_name: 'Almuerzo',
              quantity: 1,
              unit_price: PRICE,
              total_price: PRICE,
              cancelled_at: new Date(),
            },
          ],
        },
        payments: {
          create: [{ amount: PRICE + shipping, store_payment_method_id: onlineMethodId, ...payment } as any],
        },
        ...over,
      },
    });
    return order.id;
  }

  async function seat(orderId: number, closed_at: Date | null) {
    const table = await db.tables.create({
      data: {
        store_id: storeId,
        name: `Mesa ${run}-${sequence}`,
        public_token: `vac-${run}-${sequence}`,
      },
    });
    return db.table_sessions.create({
      data: { store_id: storeId, table_id: table.id, order_id: orderId, opened_by: userId, closed_at },
    });
  }

  const add = () => ({ add: [{ product_id: productId, quantity: 1 }] });
  const versionOf = async (orderId: number) =>
    (await asStaff(() => itemChanges.preview(orderId, add() as any))).version;
  const save = (orderId: number, expected_version: string): Promise<any> =>
    asStaff(() => itemChanges.apply(orderId, { ...add(), expected_version } as any));
  const cancel = (orderId: number) =>
    asStaff(() => orderFlow.cancelOrder(orderId, { reason: 'Cliente desistió' } as any));

  /** Todo lo que la orden anterior debe conservar al seguir en otra. */
  const snapshot = (id: number) =>
    db.orders.findUniqueOrThrow({
      where: { id },
      // Sin orden explícito Postgres devuelve las filas en cualquiera.
      include: {
        order_items: { orderBy: { id: 'asc' } },
        payments: { orderBy: { id: 'asc' } },
        refunds: { orderBy: { id: 'asc' } },
      },
    });
  const continuations = (orderId: number) =>
    db.order_events.findMany({
      where: {
        event_type: 'order_continued',
        payload: { path: ['from_order_id'], equals: orderId },
      },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: { name: `Vac ${run}`, slug: `vac-${run}`, email: `vac-${run}@example.com` },
    });
    organizationId = org.id;
    const store = await db.stores.create({
      data: { name: `Vac ${run}`, slug: `vac-${run}`, organization_id: org.id },
    });
    storeId = store.id;
    const user = await db.users.create({
      data: {
        organization_id: org.id,
        username: `vac-${run}`,
        email: `vac-user-${run}@example.com`,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Caja',
      },
    });
    userId = user.id;
    const system = await db.system_payment_methods.create({
      data: { name: `cash-vac-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'internal' },
    });
    const method = await db.store_payment_methods.create({
      data: { store_id: storeId, system_payment_method_id: system.id },
    });
    methodId = method.id;
    const gateway = await db.system_payment_methods.create({
      data: {
        name: `wompi-vac-${run}`, display_name: 'Wompi', type: 'wompi', provider: 'wompi',
        processing_mode: 'ONLINE',
      },
    });
    onlineMethodId = (
      await db.store_payment_methods.create({
        data: { store_id: storeId, system_payment_method_id: gateway.id },
      })
    ).id;
    const transfer = await db.system_payment_methods.create({
      data: {
        name: `transfer-vac-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal',
      },
    });
    transferMethodId = (
      await db.store_payment_methods.create({
        data: { store_id: storeId, system_payment_method_id: transfer.id },
      })
    ).id;
    const product = await db.products.create({
      data: {
        store_id: storeId,
        name: `Limonada ${run}`,
        slug: `limonada-${run}`,
        base_price: new Prisma.Decimal(8_000),
        track_inventory: false,
        state: 'active',
      },
    });
    productId = product.id;
  });

  beforeEach(() => {
    events.emit.mockClear();
    events.emitAsync.mockClear();
  });

  // Base desechable y nombres únicos por corrida: como el resto de specs
  // contra Postgres, no se borra nada al terminar.
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('doble clic en «Guardar»: una sola orden nueva, un solo producto y la anterior intacta', async () => {
    const orderId = await emptiedOrder();
    const before = await snapshot(orderId);
    const version = await versionOf(orderId);

    const results = await Promise.all([save(orderId, version), save(orderId, version)]);

    expect(await continuations(orderId)).toHaveLength(1);
    const created = results.find((r) => r.new_order);
    const repeated = results.find((r) => r.already_continued);
    expect(repeated.order.id).toBe(created.new_order.id);
    const next = await snapshot(created.new_order.id);
    expect(next.state).toBe('created');
    expect(next.order_items).toHaveLength(1);
    expect(Number(next.grand_total)).toBe(8_000);
    expect(next.payments).toHaveLength(0);
    expect(await snapshot(orderId)).toEqual(before);
  });

  it('dos órdenes distintas a la vez: cada nueva con su propio número', async () => {
    const ids = [await emptiedOrder(), await emptiedOrder()];
    const versions = [await versionOf(ids[0]), await versionOf(ids[1])];
    const [a, b] = await Promise.all(ids.map((id, i) => save(id, versions[i])));
    expect(a.new_order.order_number).not.toBe(b.new_order.order_number);
  });

  it('mesa abierta: pasa a la orden nueva; mesa cerrada: se queda con la anterior', async () => {
    const seated = await emptiedOrder();
    const open = await seat(seated, null);
    const moved = await save(seated, await versionOf(seated));
    const session = await db.table_sessions.findUniqueOrThrow({ where: { id: open.id } });
    expect(session.order_id).toBe(moved.new_order.id);

    const left = await emptiedOrder();
    const closed = await seat(left, new Date());
    const next = await save(left, await versionOf(left));
    expect(
      (await db.table_sessions.findUniqueOrThrow({ where: { id: closed.id } })).order_id,
    ).toBe(left);
    expect(await db.table_sessions.count({ where: { order_id: next.new_order.id } })).toBe(0);
  });

  it('doble clic en «Cancelar» con el envío cobrado: lo devuelve una sola vez', async () => {
    const orderId = await emptiedOrder(SHIPPING);

    const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const order = await snapshot(orderId);
    expect(order.state).toBe('cancelled');
    expect(order.refunds.map((r) => [Number(r.amount), r.state])).toEqual([
      [PRICE, 'completed'],
      [SHIPPING, 'completed'],
    ]);
    expect(order.payments.map((p) => p.state)).toEqual(['refunded']);
    expect(events.emit.mock.calls.filter(([name]) => name === 'refund.completed')).toHaveLength(1);
  });

  it('cancelar una venta ya reembolsada deja igual el reporte de productos de las dos cajas', async () => {
    const register = await db.cash_registers.create({
      data: { store_id: storeId, name: 'Caja', code: `VAC-${run}` },
    });
    const shift = (day: number) =>
      db.cash_register_sessions.create({
        data: {
          cash_register_id: register.id, store_id: storeId, opened_by: userId, closed_by: userId,
          status: 'closed', opening_amount: 0,
          opened_at: new Date(Date.UTC(2026, 11, day, 13)), closed_at: new Date(Date.UTC(2026, 11, day, 23)),
        },
      });
    const [sale, back] = [await shift(14), await shift(15)];
    const sell = async (shipping: number) => {
      const orderId = await emptiedOrder(shipping);
      const [order_item] = await db.order_items.findMany({ where: { order_id: orderId } });
      const [refund] = await db.refunds.findMany({ where: { order_id: orderId } });
      await db.refunds.update({ where: { id: refund.id }, data: { cash_session_id: back.id } });
      await db.refund_items.create({
        data: { refund_id: refund.id, order_item_id: order_item.id, quantity: 1, refund_amount: PRICE, tax_amount: 0 },
      });
      await db.cash_register_movements.create({
        data: { session_id: sale.id, store_id: storeId, user_id: userId, type: 'sale', amount: PRICE, order_id: orderId },
      });
      return orderId;
    };
    const report = (id: number) =>
      computeSessionProductSales(db as any, { store_id: storeId, session_ids: [id] });
    const products = async () => {
      const [a, b] = [await report(sale.id), await report(back.id)];
      return [a.rows, a.totals, a.orders_count, b.rows, b.totals];
    };
    const orderIds = [await sell(0), await sell(SHIPPING)];
    const before = await products();
    expect((await report(sale.id)).totals).toMatchObject({ sold_quantity: 2, net_amount: 2 * PRICE });
    expect((await report(back.id)).totals).toMatchObject({ returned_quantity: 2, net_amount: -2 * PRICE });

    for (const orderId of orderIds) await cancel(orderId);

    expect(await products()).toEqual(before);
    // El cierre ya no suma ninguna: el cuadre lo explica con el valor vendido.
    expect((await report(sale.id)).reconciliation).toMatchObject({
      close_sales_amount: 0,
      causes: [{ kind: 'fully_refunded_orders', count: 2, amount: 2 * PRICE }],
    });
  });

  it('pago en línea anulado y pagado después: «Cancelar» lo devuelve una vez y sin asiento', async () => {
    const orderId = await onlineOrder('created', {
      state: 'succeeded',
      paid_at: new Date(),
      gateway_response: {
        reconciliation_required: true,
        reconciliation_reason: 'approved_after_local_cancellation',
      },
    });

    const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const order = await snapshot(orderId);
    expect(order.state).toBe('cancelled');
    expect(
      order.refunds.map((r) => [Number(r.amount), Number(r.tax_refund), Number(r.shipping_refund), r.state]),
    ).toEqual([[PRICE, 0, 0, 'processing']]);
    // La pasarela no lo devolvió: se avisa y queda pendiente, sin asiento.
    expect(events.emit.mock.calls.filter(([name]) => name === 'refund.completed')).toHaveLength(0);
    const [done] = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    expect(done.value.warnings).toEqual([expect.stringContaining('Devuélvelo a mano')]);
    // La tasa de devoluciones no lo cuenta: nunca fue una venta.
    const analytics: any = Object.assign(Object.create(FinancialAnalyticsService.prototype), { prisma });
    const from = new Date(run - 60_000);
    const unbooked = () => analytics.aggregateUnbookedRefunds(storeId, from, new Date(Date.now() + 60_000));
    const before = await unbooked();
    expect(await payByHand(orderId, order.refunds[0].id)).toEqual([]);
    expect((await unbooked()) - before).toBe(PRICE);
    expect(await analytics.aggregateRefundedSalesCancelled(storeId, from, new Date(Date.now() + 60_000))).toEqual(expect.any(Number));
  });

  it('productos reembolsados en efectivo y un pago en línea que entró tarde: «Cancelar» devuelve el de línea, sin asiento', async () => {
    const orderId = await onlineOrder('created', {
      state: 'refunded',
      paid_at: new Date(),
      gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' },
    });
    const [onlinePayment] = (await snapshot(orderId)).payments;
    await db.orders.update({ where: { id: orderId }, data: { state: 'refunded', grand_total: PRICE } });
    await db.order_items.updateMany({
      where: { order_id: orderId }, data: { cancelled_at: null, refunded_qty: 1, delivered_at: new Date() },
    });
    await db.payments.create({
      data: { order_id: orderId, amount: PRICE, state: 'refunded', store_payment_method_id: methodId },
    });
    // El reembolso de ítems queda enlazado al pago de menor id: el de línea.
    await db.refunds.create({
      data: {
        order_id: orderId, payment_id: onlinePayment.id, amount: PRICE, subtotal_refund: PRICE,
        state: 'completed', refund_method: 'cash',
      },
    });

    const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const order = await snapshot(orderId);
    expect(order.state).toBe('cancelled');
    const added = order.refunds.filter((r) => r.refund_method !== 'cash');
    expect(order.refunds).toHaveLength(2);
    expect(added.map((r) => [r.payment_id, Number(r.amount), r.state])).toEqual([[onlinePayment.id, PRICE, 'processing']]);
    expect(events.emit.mock.calls.filter(([name]) => name === 'refund.completed')).toHaveLength(0);
    expect(await payByHand(orderId, added[0].id)).toEqual([]);
  });

  it('dos pagos en efectivo, cancelar, reactivar y un pago nuevo: «Cancelar» devuelve el nuevo completo', async () => {
    const orderId = await onlineOrder(
      'created',
      { amount: 12_000, state: 'succeeded', store_payment_method_id: methodId },
      0,
      { subtotal_amount: PRICE, grand_total: PRICE },
    );
    await db.order_items.updateMany({ where: { order_id: orderId }, data: { cancelled_at: null } });
    // Como el cobro del punto de venta: sin `paid_at`.
    await db.payments.create({
      data: { order_id: orderId, amount: 8_000, state: 'succeeded', store_payment_method_id: methodId },
    });
    await cancel(orderId);
    const first = await snapshot(orderId);
    expect(first.payments.map((p) => p.state)).toEqual(['cancelled', 'cancelled']);
    expect(first.refunds.map((r) => [r.payment_id, Number(r.amount), r.state])).toEqual([[null, PRICE, 'completed']]);

    await asStaff(() => orderFlow.reactivateOrder(orderId, { reason: 'Se retoma' } as any));
    await db.order_items.updateMany({ where: { order_id: orderId }, data: { cancelled_at: new Date() } });
    const late = await db.payments.create({
      data: {
        order_id: orderId, amount: 8_000, state: 'succeeded', paid_at: new Date(),
        store_payment_method_id: onlineMethodId,
        gateway_response: { reconciliation_required: true },
      },
    });
    const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const order = await snapshot(orderId);
    expect(order.state).toBe('cancelled');
    expect(order.refunds.map((r) => [r.payment_id, Number(r.amount)])).toEqual([[null, PRICE], [late.id, 8_000]]);
  });

  /** La tienda devuelve el dinero y pulsa «Resolver manualmente»: lo que se asienta. */
  async function payByHand(orderId: number, refundId: number) {
    postRefund.mockClear();
    await asStaff(() =>
      refundFlow.manuallyResolveRefund(
        orderId, refundId, 'completed', 'Devuelto por transferencia', userId,
        `manual-${run}-${refundId}`, RefundPayoutChannel.BANK_TRANSFER,
      ),
    );
    expect((await db.refunds.findUniqueOrThrow({ where: { id: refundId } })).state).toBe('completed');
    const delivery = await db.accounting_entry_failures.findFirstOrThrow({
      where: { handler_key: MANUAL_REFUND_DELIVERY_KEY, source_id: refundId },
    });
    expect(delivery.resolved_at).not.toBeNull();
    return postRefund.mock.calls.map(([payload]) => payload);
  }

  const emitted = (event: string) =>
    events.emit.mock.calls
      .concat(events.emitAsync.mock.calls as any)
      .filter(([name]) => name === event)
      .map(([, payload]) => payload);

  it.each([
    ['en línea, sin envío', 'online', 0],
    ['en línea, con envío', 'online', SHIPPING],
    ['transferencia, sin envío', 'transfer', 0],
    ['transferencia, con envío', 'transfer', SHIPPING],
  ])(
    'cobro pendiente que se paga con la orden ya vacía (%s): entra y sale por el mismo valor en los libros',
    async (_name, kind, shipping) => {
      const online = kind === 'online';
      const reference = `late-${run}-${sequence}`;
      const orderId = await onlineOrder(
        'pending_payment',
        {
          state: 'pending',
          gateway_reference: reference,
          ...(online ? {} : { store_payment_method_id: transferMethodId }),
        },
        shipping,
      );
      const paymentId = (await snapshot(orderId)).payments[0].id;
      const approve = () =>
        online
          ? (webhook as any).updatePaymentStatus(reference, 'succeeded', { status: 'APPROVED' })
          : asStaff(() =>
              orderFlow.confirmPayment(orderId, { source: 'http', paymentId, manualValidation: true }),
            );

      // La pasarela repite el aviso y el personal hace doble clic.
      await Promise.allSettled([approve(), approve()]);

      const received = emitted('payment.received');
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        payment_id: paymentId, amount: shipping, received_amount: PRICE + shipping,
        subtotal_amount: 0, tax_amount: 0, discount_amount: 0, tip_amount: 0, shipping_amount: shipping,
      });
      const paid = await snapshot(orderId);
      expect(paid.payments[0].state).toBe('succeeded');
      expect([Number(paid.total_paid), Number(paid.remaining_balance)]).toEqual([PRICE + shipping, 0]);

      const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const order = await snapshot(orderId);
      expect(order.state).toBe('cancelled');
      expect(order.refunds.map((r) => [Number(r.amount), r.state])).toEqual([
        [PRICE + shipping, online ? 'processing' : 'completed'],
      ]);
      if (online) {
        // Pendiente hasta devolverlo a mano; ahí sale por lo mismo que entró.
        expect(emitted('refund.completed')).toHaveLength(0);
        const posted = await payByHand(orderId, order.refunds[0].id);
        expect(posted).toEqual(
          shipping > 0
            ? [expect.objectContaining({ amount: shipping, subtotal: 0, shipping, tax_amount: 0, tip_amount: 0 })]
            : [],
        );
        return;
      }
      const completed = emitted('refund.completed');
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ amount: shipping, shipping, tax: 0 });
      expect(completed[0].accounting_delivery).toBe(shipping > 0 ? undefined : 'not_booked');
    },
  );

  it.each([
    // [caso, deuda al aprobarse, lo que se devuelve, saldo a favor]
    ['cabe en la deuda', PRICE, PRICE, 0],
    ['con sobrante', 12_000, 12_000, 8_000],
    ['sin deuda: todo es sobrante', 0, 0, PRICE],
  ])(
    'abono a crédito pendiente que se paga con la orden ya vacía (%s): «Cancelar» devuelve solo lo que bajó la deuda',
    async (_name, debt, returned, kept) => {
      const reference = `credit-${run}-${sequence}`;
      const orderId = await onlineOrder(
        'pending_payment',
        {
          state: 'pending', gateway_reference: reference,
          gateway_response: { payment_type: 'online', credit_payment_leg: true },
        },
        0,
        { payment_form: '2', credit_type: 'free', remaining_balance: debt },
      );
      const approve = () =>
        (webhook as any).updatePaymentStatus(reference, 'succeeded', { status: 'APPROVED' });

      await Promise.allSettled([approve(), approve()]);

      // Libros: lo aplicado baja cartera; el sobrante queda a favor, una sola vez.
      expect(emitted('installment_payment.received').map((e) => e.amount)).toEqual(debt > 0 ? [debt] : []);
      expect(emitted('credit.online_payment_unapplied').map((e) => e.unapplied_amount)).toEqual(kept > 0 ? [kept] : []);
      const paid = await snapshot(orderId);
      expect([paid.state, Number(paid.total_paid), Number(paid.remaining_balance)]).toEqual(['pending_payment', debt, 0]);

      const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

      const done = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
      expect(done).toHaveLength(1);
      const order = await snapshot(orderId);
      expect(order.state).toBe('cancelled');
      // La pasarela no devolvió: queda por pagar a mano y la salida se asienta al pagarla.
      expect(order.refunds.map((r) => [Number(r.amount), r.state])).toEqual(
        returned > 0 ? [[returned, 'processing']] : [],
      );
      expect(emitted('refund.completed')).toHaveLength(0);
      expect(order.payments.map((p) => p.state)).toEqual([returned > 0 ? 'cancelled' : 'succeeded']);
      const warnings: string[] = done[0].value.warnings ?? [];
      expect(warnings.some((w) => w.includes('El cliente conserva'))).toBe(kept > 0);
      // Cancelar no toca el saldo a favor: no lo asienta otra vez.
      expect(emitted('credit.online_payment_unapplied')).toHaveLength(kept > 0 ? 1 : 0);
    },
  );

  describe('crédito con productos cancelados después de vender: «Resolver manualmente» asienta lo que falta', () => {
    const line = (quantity: number, unit: number, rate: number) => ({
      product_id: productId, product_name: 'Almuerzo', quantity, unit_price: unit, total_price: unit * quantity,
      tax_rate: rate,
      ...(rate > 0
        ? { order_item_taxes: { create: [{ tax_name: 'IVA', tax_type: 'iva' as const, tax_rate: rate, tax_amount: unit * quantity * rate }] } }
        : {}),
    });
    /** Venta a crédito sin entregar, con su cuenta por cobrar. */
    async function creditOrder(lines: ReturnType<typeof line>[], totals: { subtotal: number; tax?: number; tip?: number }, over = {}) {
      sequence += 1;
      const { subtotal, tax = 0, tip = 0 } = totals;
      const customer = await db.users.create({
        data: {
          organization_id: organizationId, username: `cred-${run}-${sequence}`, email: `cred-${run}-${sequence}@example.com`,
          password: 'x', first_name: 'Luz', last_name: 'Cliente',
        },
      });
      const order = await db.orders.create({
        data: {
          store_id: storeId, order_number: `VAC-${run}-${sequence}`, state: 'processing', payment_form: '2', credit_type: 'free',
          customer_id: customer.id, subtotal_amount: subtotal, tax_amount: tax, tip_amount: tip,
          grand_total: subtotal + tax + tip, remaining_balance: subtotal + tax + tip, currency: 'COP',
          order_items: { create: lines }, ...over,
        },
      });
      await db.accounts_receivable.create({
        data: {
          store_id: storeId, organization_id: organizationId, customer_id: customer.id, source_type: 'credit_sale', source_id: order.id,
          original_amount: subtotal + tax + tip, balance: subtotal + tax + tip, issue_date: new Date(), due_date: new Date(), status: 'open',
        },
      });
      return order.id;
    }
    const itemsOf = (orderId: number) => db.order_items.findMany({ where: { order_id: orderId }, orderBy: { id: 'asc' } });
    /** «Cancelar» 1 de 2 unidades, por el mismo camino de la pantalla. */
    async function cancelOneUnit(orderId: number, orderItemId: number) {
      (orderFlow as any).kitchenFireService = {};
      try {
        await asStaff(() =>
          prisma.$transaction(async (tx: any) =>
            orderFlow.cancelOrderItemUnitsInTx(tx, {
              order: await orderFlow.getOrder(orderId, tx), orderItemId, units: 1, expectedQuantity: 2, reason: 'Pidió una menos',
            }),
          ),
        );
      } finally {
        (orderFlow as any).kitchenFireService = undefined;
      }
    }
    const pay = (orderId: number, amount: number, state: 'succeeded' | 'partially_refunded', method: number) =>
      db.payments.create({ data: { order_id: orderId, amount, state, paid_at: new Date(), store_payment_method_id: method } });
    /** Reembolso de una línea antes de entregarla: la saca de la orden. */
    async function refundLine(orderId: number, paymentId: number, orderItemId: number, net: number, tax: number, tip = 0) {
      await db.refunds.create({
        data: {
          order_id: orderId, payment_id: paymentId, amount: net + tax + tip, subtotal_refund: net, tax_refund: tax, shipping_refund: 0,
          state: 'completed', refund_method: 'cash',
          refund_items: { create: [{ order_item_id: orderItemId, quantity: 1, refund_amount: net + tax, tax_amount: tax }] },
        },
      });
      await db.order_items.update({ where: { id: orderItemId }, data: { cancelled_at: new Date(), refunded_qty: 1 } });
    }

    it('2 unidades de $100.000 + 19 %, una cancelada en parte y la otra reembolsada: $100.000 y $19.000 de impuesto', async () => {
      const orderId = await creditOrder([line(2, 100_000, 0.19)], { subtotal: 200_000, tax: 38_000 });
      const [item] = await itemsOf(orderId);
      await cancelOneUnit(orderId, item.id);
      const reduced = await snapshot(orderId);
      expect([reduced.order_items[0].quantity, Number(reduced.grand_total), Number(reduced.remaining_balance)]).toEqual([1, 119_000, 238_000]);
      const payment = await pay(orderId, 238_000, 'partially_refunded', onlineMethodId);
      await db.orders.update({ where: { id: orderId }, data: { total_paid: 238_000, remaining_balance: 0, grand_total: 0 } });
      await refundLine(orderId, payment.id, item.id, 100_000, 19_000);

      const results = await Promise.allSettled([cancel(orderId), cancel(orderId)]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const { refunds } = await snapshot(orderId);
      expect(refunds.map((r) => [Number(r.amount), Number(r.subtotal_refund), Number(r.tax_refund), r.state])).toEqual([
        [119_000, 100_000, 19_000, 'completed'],
        [119_000, 100_000, 19_000, 'processing'],
      ]);
      expect(await payByHand(orderId, refunds[1].id)).toEqual([
        expect.objectContaining({ amount: 119_000, subtotal: 100_000, tax_amount: 19_000, tip_amount: 0, shipping: 0 }),
      ]);
    });

    it('2 unidades de $100.000 + 19 %, bajada a 1 con «Modificar» y la otra reembolsada: $100.000 y $19.000 de impuesto', async () => {
      const orderId = await creditOrder([line(2, 100_000, 0.19)], { subtotal: 200_000, tax: 38_000 }, { state: 'created' });
      const [item] = await itemsOf(orderId);
      const change = { update: [{ order_item_id: item.id, quantity: 1 }] };
      const { version } = await asStaff(() => itemChanges.preview(orderId, change as any));
      await asStaff(() => itemChanges.apply(orderId, { ...change, expected_version: version } as any));
      const reduced = await snapshot(orderId);
      expect([reduced.order_items[0].quantity, Number(reduced.grand_total)]).toEqual([1, 119_000]);
      const payment = await pay(orderId, 238_000, 'partially_refunded', onlineMethodId);
      await db.orders.update({ where: { id: orderId }, data: { total_paid: 238_000, remaining_balance: 0, grand_total: 0 } });
      await refundLine(orderId, payment.id, item.id, 100_000, 19_000);

      await cancel(orderId);

      const { refunds } = await snapshot(orderId);
      expect(refunds.map((r) => [Number(r.amount), Number(r.subtotal_refund), Number(r.tax_refund)])).toEqual([
        [119_000, 100_000, 19_000], [119_000, 100_000, 19_000],
      ]);
      expect(await payByHand(orderId, refunds[1].id)).toEqual([
        expect.objectContaining({ amount: 119_000, subtotal: 100_000, tax_amount: 19_000, tip_amount: 0, shipping: 0 }),
      ]);
    });

    it('propina por porcentaje que bajó al cancelar: sale de su cuenta y no de productos', async () => {
      const orderId = await creditOrder([line(2, 50_000, 0)], { subtotal: 100_000, tip: 10_000 }, { tip_type: 'percentage', tip_value: 10 });
      const [item] = await itemsOf(orderId);
      await cancelOneUnit(orderId, item.id);
      expect(Number((await snapshot(orderId)).tip_amount)).toBe(5_000);
      const payment = await pay(orderId, 110_000, 'partially_refunded', onlineMethodId);
      await db.orders.update({ where: { id: orderId }, data: { total_paid: 110_000, remaining_balance: 0 } });
      await refundLine(orderId, payment.id, item.id, 50_000, 0);

      await cancel(orderId);

      const { refunds } = await snapshot(orderId);
      expect(await payByHand(orderId, refunds[1].id)).toEqual([
        expect.objectContaining({ amount: 60_000, subtotal: 50_000, tax_amount: 0, tip_amount: 10_000 }),
      ]);
    });

    it('dos pagos en línea, centavos, envío con IVA y propina por porcentaje: entre los dos asientos sale justo lo vendido', async () => {
      // 2 × $3.333,33 + 19 % ($1.266,67), envío $5.000 (IVA $798,32) y propina del 10 % ($793,33).
      const total = 13_726.66;
      const orderId = await creditOrder([line(2, 3_333.33, 0.19)], { subtotal: 6_666.66, tax: 1_266.67, tip: 793.33 }, {
        tip_type: 'percentage', tip_value: 10, shipping_cost: 5_000, shipping_tax_amount: 798.32, shipping_tax_type: 'iva',
        grand_total: total, remaining_balance: total,
      });
      const [item] = await itemsOf(orderId);
      await cancelOneUnit(orderId, item.id);
      await db.order_items.update({ where: { id: item.id }, data: { cancelled_at: new Date() } });
      await pay(orderId, 10_000, 'succeeded', onlineMethodId);
      await pay(orderId, 3_726.66, 'succeeded', onlineMethodId);
      await db.orders.update({
        where: { id: orderId }, data: { total_paid: total, remaining_balance: 0, subtotal_amount: 0, tax_amount: 0, tip_amount: 0, grand_total: 5_000 },
      });

      await cancel(orderId);

      const { refunds } = await snapshot(orderId);
      expect(refunds.map((r) => [Number(r.amount), r.state])).toEqual([[10_000, 'processing'], [3_726.66, 'processing']]);
      const posted = [...(await payByHand(orderId, refunds[0].id)), ...(await payByHand(orderId, refunds[1].id))];
      expect(posted).toHaveLength(2);
      const sum = (key: string) => Number(posted.reduce((acc, p) => acc.plus(p[key]), new Prisma.Decimal(0)));
      expect(['amount', 'subtotal', 'tax_amount', 'shipping', 'tip_amount'].map(sum)).toEqual([total, 6_666.66, 2_064.99, 5_000, 793.33]);
      for (const p of posted) expect(Math.min(p.subtotal, p.tax_amount, p.shipping, p.tip_amount)).toBeGreaterThanOrEqual(0);
    });

    it('propina ya devuelta y el resto en efectivo y en línea: las dos salidas quedan con su asiento', async () => {
      const orderId = await creditOrder([line(1, 50_000, 0), line(1, 50_000, 0)], { subtotal: 100_000, tip: 10_000 });
      const [a, b] = await itemsOf(orderId);
      await db.order_items.update({ where: { id: b.id }, data: { cancelled_at: new Date() } });
      const cash = await pay(orderId, 90_000, 'partially_refunded', methodId);
      await pay(orderId, 20_000, 'succeeded', onlineMethodId);
      await db.orders.update({ where: { id: orderId }, data: { total_paid: 110_000, remaining_balance: 0, subtotal_amount: 0, grand_total: 10_000 } });
      await refundLine(orderId, cash.id, a.id, 50_000, 0, 10_000);

      await cancel(orderId);

      const { refunds } = await snapshot(orderId);
      expect(refunds.map((r) => [r.refund_method, Number(r.amount), r.state])).toEqual([
        ['cash', 60_000, 'completed'], ['cash', 30_000, 'completed'], ['original_payment', 20_000, 'processing'],
      ]);
      expect(refunds[1].gateway_response).toEqual({ refund_tip_amount: 0 });
      const [inCash] = emitted('refund.completed');
      expect(inCash).toMatchObject({ amount: 30_000, subtotal: 30_000 });
      expect(inCash.tip_amount).toBeUndefined();
      expect(await payByHand(orderId, refunds[2].id)).toEqual([
        expect.objectContaining({ amount: 20_000, subtotal: 20_000, tip_amount: 0 }),
      ]);
    });
  });

  it('cobro en línea pendiente: los productos nuevos van a otra orden y ese cobro no la toca', async () => {
    const orderId = await onlineOrder('pending_payment', { state: 'pending' });
    const before = await snapshot(orderId);

    const saved = await save(orderId, await versionOf(orderId));

    expect(saved.new_order.id).not.toBe(orderId);
    expect(await snapshot(orderId)).toEqual(before);
    expect((await snapshot(saved.new_order.id)).payments).toHaveLength(0);
  });

  it('«Guardar» y «Cancelar» a la vez: la anterior se cancela y nunca queda una venta a medias', async () => {
    const orderId = await emptiedOrder();
    const version = await versionOf(orderId);

    const [saved, cancelled] = await Promise.allSettled([save(orderId, version), cancel(orderId)]);

    expect(cancelled.status).toBe('fulfilled');
    expect((await snapshot(orderId)).state).toBe('cancelled');
    expect(await continuations(orderId)).toHaveLength(saved.status === 'fulfilled' ? 1 : 0);
  });

  it('la limpieza de pagos abandonados no cierra la orden sin ítems, y sí la que conserva uno', async () => {
    const over = { channel: 'ecommerce', created_at: new Date(Date.now() - 3 * 60 * 60 * 1000) };
    const cancelled = await onlineOrder('pending_payment', { state: 'pending' }, 0, over);
    const refunded = await onlineOrder('pending_payment', { state: 'refunded' }, 0, over);
    await db.order_items.updateMany({
      where: { order_id: refunded }, data: { cancelled_at: null, refunded_qty: 1 },
    });
    const live = await onlineOrder('pending_payment', { state: 'pending' }, 0, over);
    await db.order_items.updateMany({ where: { order_id: live }, data: { cancelled_at: null } });
    const job = new PaymentTimeoutCleanupJob(
      db as any, events as any, history, { cancelOrderBookings: async () => ({ cancelled: [] }) } as any,
    );

    await asStaff(() => job.handlePendingPaymentTimeout());

    const states = await Promise.all([cancelled, refunded, live].map(async (id) => (await snapshot(id)).state));
    expect(states).toEqual(['pending_payment', 'pending_payment', 'cancelled']);
  });
});
