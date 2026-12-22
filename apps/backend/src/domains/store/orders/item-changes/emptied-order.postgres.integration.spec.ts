import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { PriceResolverService } from '../../products/services/price-resolver.service';
import { OrderFlowService } from '../order-flow/order-flow.service';
import { RefundCalculationService } from '../order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../order-flow/services/refund-flow.service';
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
  let productId: number;
  let sequence = 0;

  const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const history = new OrderHistoryService(prisma);
  // Caja apagada: el egreso del cajón tiene sus propios specs.
  const settings = { getSettings: async () => ({}) };
  const audit = { logCustom: async () => undefined };
  const stock = { releaseReservationsByReference: async () => undefined };
  const none = undefined;

  const refundFlow = new RefundFlowService(
    prisma, events as any, new RefundCalculationService(prisma), stock as any,
    settings as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, none, none, none, history,
  );
  const orderFlow = new OrderFlowService(
    prisma, events as any, settings as any, {} as any, {} as any, stock as any,
    {} as any, {} as any, audit as any, none, none, none, refundFlow, none, none, history,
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
  async function onlineOrder(state: 'created' | 'pending_payment', payment: Record<string, unknown>) {
    sequence += 1;
    const order = await db.orders.create({
      data: {
        store_id: storeId,
        order_number: `VAC-${run}-${sequence}`,
        state,
        subtotal_amount: 0,
        grand_total: 0,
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
          create: [{ amount: PRICE, store_payment_method_id: onlineMethodId, ...payment } as any],
        },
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
      include: { order_items: true, payments: true, refunds: true },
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

  beforeEach(() => events.emit.mockClear());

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
    ).toEqual([[PRICE, 0, 0, 'completed']]);
    const completed = events.emit.mock.calls.filter(([name]) => name === 'refund.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0][1]).toMatchObject({ amount: 0, subtotal: 0, accounting_delivery: 'not_booked' });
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
});
