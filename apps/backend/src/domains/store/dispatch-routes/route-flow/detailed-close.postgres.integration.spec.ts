import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { DispatchAnalyticsService } from '../../analytics/services/dispatch-analytics.service';
import { CarrierDeliveryService } from '../../carrier/carrier-delivery.service';
import { DispatchRouteDataProvider } from '../../print-formats/providers/dispatch-route.provider';
import { SessionsService } from '../../cash-registers/sessions/sessions.service';
import { DispatchNotesService } from '../../dispatch-notes/dispatch-notes.service';
import { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNoteEventsListener } from '../../dispatch-notes/listeners/dispatch-note-events.listener';
import { DispatchNumberGenerator } from '../../dispatch-notes/utils/dispatch-number-generator';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { PaymentFromDispatchRouteListener } from '../../orders/order-flow/listeners/payment-from-dispatch-route.listener';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { RefundCalculationService } from '../../orders/order-flow/services/refund-calculation.service';
import { RefundCoverageService } from '../../orders/order-flow/services/refund-coverage.service';
import { RefundFlowService } from '../../orders/order-flow/services/refund-flow.service';
import { InvoicingService } from '../../invoicing/invoicing.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { assertRefundBilledInInvoice } from '../../invoicing/utils/order-refunded-lines.util';
import { withLiveRouteTotals } from '../utils/release-note-stops';
import { CashSettlementService } from './cash-settlement.service';
import { RouteFlowService } from './route-flow.service';

/**
 * QUI-1376 — como encargado de despacho, quiero que al liquidar y cerrar una
 * ruta la orden, la bodega y la caja queden iguales a lo entregado y cobrado.
 */
describeDestructiveE2E('Cierre detallado de ruta contra Postgres real (QUI-1376)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organization_id: number;
  let user_id: number;
  let customer_id: number;
  let sequence = 0;

  const events = new EventEmitter2();
  /** Avisos en curso: liquidar no los espera, la prueba sí. */
  let running: Promise<unknown>[] = [];
  const on = (name: string, handler: (payload: any) => Promise<unknown>) =>
    events.on(name, (payload: any) => {
      const work = handler(payload);
      running.push(work);
      return work;
    });
  const drain = async () => {
    while (running.length > 0) await Promise.all(running.splice(0));
  };

  const scope = new OperatingScopeService(prisma);
  const serials = new InventorySerialNumbersService(prisma);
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
  const runner = {
    runInStoreContext: (_id: number, fn: () => Promise<unknown>) => fn(),
  } as any;
  const session = { assertSessionForSales: async () => undefined } as any;
  const orderFlow = new OrderFlowService(
    prisma,
    events,
    { getSettings: async () => ({}) } as any,
    session,
    {} as any,
    stock,
    {} as any,
    commit,
    { log: async () => undefined, logCustom: async () => undefined } as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new OrderHistoryService(prisma),
    validator,
    allocator,
  );
  const routes = new RouteFlowService(
    prisma,
    events,
    new CashSettlementService(prisma, events, session),
    {} as any,
    orderFlow,
    new DispatchNoteFlowService(prisma, events, {} as any, {} as any, orderFlow),
    new DispatchNumberGenerator(prisma),
  );
  const payments = new PaymentFromDispatchRouteListener(orderFlow, runner);
  const notes = new DispatchNoteEventsListener(
    prisma, stock, commit, serials, events, undefined, orderFlow, runner, validator,
  );
  const sessions = new SessionsService(
    prisma, {} as any, events, {} as any, { getSettings: async () => ({}) } as any,
  );
  const carrier = new CarrierDeliveryService(
    prisma, {} as any, {} as any, {} as any, routes, events, {} as any, {} as any,
  );
  on('payment.received', (e) => payments.handlePaymentReceived(e));
  on('dispatch_note.delivered', (e) => notes.handleDelivered(e));
  on('dispatch_note.received', (e) => notes.handleReceived(e));

  const refunds = new RefundFlowService(
    prisma,
    events,
    new RefundCalculationService(prisma),
    stock,
    {} as any,
    session,
    { recordRefundMovement: async () => ({ status: 'recorded' }) } as any,
    { isSerialized: async () => false } as any,
    serials,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    // Como en producción: mantiene `refunded_qty`, que el cierre lee.
    new RefundCoverageService(prisma, {} as any),
  );
  let accounting_entity_id: number;
  const invoicing = new InvoicingService(
    prisma,
    {} as any,
    { emit: jest.fn() } as any,
    { resolveAccountingEntityForFiscal: async () => ({ id: accounting_entity_id }) } as any,
    {} as any,
    {} as any,
    { assertAreaActive: async () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  type Trip = Awaited<ReturnType<typeof openRoute>>;

  const asStaff = <T>(store_id: number, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id,
        organization_id,
        user_id,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /**
   * Tienda propia con la caja abierta y una ruta en la calle: 5 × 1.000.
   * `delivered_before`: unidades de la misma línea ya entregadas sin ruta.
   */
  async function openRoute(
    options: {
      box_units?: number;
      serials?: number;
      paid?: boolean;
      advance?: number;
      delivered_before?: number;
    } = {},
  ) {
    sequence += 1;
    const tag = `d${run}-${sequence}`;
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, store_settings: { create: { settings: {} } } },
    });
    const location = await db.inventory_locations.create({
      data: { organization_id, store_id: store.id, name: 'Principal', code: tag, is_default: true },
    });
    await db.stores.update({
      where: { id: store.id },
      data: { default_location_id: location.id },
    });
    const product = await db.products.create({
      data: {
        store_id: store.id,
        name: 'Producto',
        slug: tag,
        base_price: 1000,
        cost_price: 600,
        track_inventory: true,
        stock_quantity: 1000,
        stock_levels: {
          create: { location_id: location.id, quantity_on_hand: 1000, quantity_available: 1000 },
        },
      },
    });
    const register = await db.cash_registers.create({
      data: { store_id: store.id, name: 'Caja', code: tag },
    });
    const cash = await db.cash_register_sessions.create({
      data: { cash_register_id: register.id, store_id: store.id, opened_by: user_id, opening_amount: 0 },
    });
    const units = 5 * (options.box_units ?? 1);
    const earlier = options.delivered_before ?? 0;
    const total = 5000 + 1000 * earlier;
    const paid = options.paid ? total : (options.advance ?? 0);
    const order = await db.orders.create({
      data: {
        store_id: store.id,
        order_number: tag,
        customer_id,
        state: 'shipped',
        channel: 'pos',
        delivery_type: 'home_delivery',
        subtotal_amount: total,
        grand_total: total,
        remaining_balance: total - paid,
        total_paid: paid,
        ...(paid > 0
          ? { payments: { create: { amount: paid, state: 'succeeded', currency: 'COP' } } }
          : {}),
        order_items: {
          create: {
            product_id: product.id,
            product_name: 'Producto',
            quantity: 5 + earlier,
            unit_price: 1000,
            total_price: total,
            ...(options.box_units ? { stock_units_consumed: units } : {}),
          },
        },
      },
      include: { order_items: true },
    });
    await asStaff(store.id, () =>
      stock.reserveStock(
        product.id, undefined, location.id, units, 'order', order.id, user_id, false,
      ),
    );
    if (earlier > 0) {
      await db.stock_levels.updateMany({
        where: { product_id: product.id },
        data: {
          quantity_on_hand: { decrement: earlier },
          quantity_available: { decrement: earlier },
        },
      });
      await db.dispatch_notes.create({
        data: {
          store_id: store.id,
          dispatch_number: `${tag}-0`,
          status: 'delivered',
          customer_id,
          customer_name: 'Cliente',
          order_id: order.id,
          dispatch_location_id: location.id,
          subtotal_amount: 1000 * earlier,
          grand_total: 1000 * earlier,
          dispatch_note_items: {
            create: {
              product_id: product.id,
              location_id: location.id,
              ordered_quantity: earlier,
              dispatched_quantity: earlier,
              unit_price: 1000,
              total_price: 1000 * earlier,
              sales_order_item_id: order.order_items[0].id,
            },
          },
        },
      });
    }
    const note = await db.dispatch_notes.create({
      data: {
        store_id: store.id,
        dispatch_number: tag,
        status: 'confirmed',
        customer_id,
        customer_name: 'Cliente',
        order_id: order.id,
        dispatch_location_id: location.id,
        needs_collection: true,
        subtotal_amount: 5000,
        grand_total: 5000,
        dispatch_note_items: {
          create: {
            product_id: product.id,
            location_id: location.id,
            ordered_quantity: 5,
            dispatched_quantity: 5,
            unit_price: 1000,
            total_price: 5000,
            sales_order_item_id: order.order_items[0].id,
          },
        },
      },
      include: { dispatch_note_items: true },
    });
    const line_id = note.dispatch_note_items[0].id;
    const serial_ids: number[] = [];
    for (let n = 0; n < (options.serials ?? 0); n++) {
      const serial = await db.inventory_serial_numbers.create({
        data: {
          product_id: product.id,
          serial_number: `${tag}-${n}`,
          status: 'reserved',
          location_id: location.id,
        },
      });
      serial_ids.push(serial.id);
      await db.sales_document_serials.create({
        data: {
          serial_number_id: serial.id,
          document_item_type: 'dispatch_note_item',
          document_item_id: line_id,
        },
      });
    }
    const route = await db.dispatch_routes.create({
      data: {
        store_id: store.id,
        route_number: tag,
        status: 'dispatched',
        planned_date: new Date('2026-12-24'),
        driver_user_id: user_id,
      },
    });
    const stop = await db.dispatch_route_stops.create({
      data: { route_id: route.id, dispatch_note_id: note.id, stop_sequence: 1 },
    });
    return {
      store_id: store.id,
      route_id: route.id,
      stop_id: stop.id,
      order_id: order.id,
      order_item_id: order.order_items[0].id,
      product_id: product.id,
      session_id: cash.id,
      line_id,
      serial_ids,
    };
  }

  const settle = (trip: Trip, dto: object) =>
    asStaff(trip.store_id, () =>
      routes.settleStop(trip.route_id, trip.stop_id, { change_amount: 0, ...dto } as any),
    );
  const close = async (trip: Trip, declared_cash: number) => {
    await drain();
    await asStaff(trip.store_id, () =>
      routes.close(trip.route_id, { declared_cash, cash_register_session_id: trip.session_id }),
    );
    await drain();
  };
  /** «Cierre rápido» de la misma ruta con estas elecciones. */
  const quickClose = async (trip: Trip, stop: object = {}, difference = 0) => {
    const stops = [{ stop_id: trip.stop_id, action: 'deliver' as const, ...stop }];
    const preview = await asStaff(trip.store_id, async () => {
      const shown = await routes.previewQuickClose(trip.route_id, { stops });
      await routes.quickClose(trip.route_id, {
        stops,
        preview_token: shown.token,
        received_total: shown.summary.expected_total + difference,
        ...(difference !== 0 ? { difference_reason: 'Prueba' } : {}),
        cash_register_session_id: trip.session_id,
      });
      return shown;
    });
    await drain();
    return preview;
  };
  /** 2 de 5 unidades vuelven y solo se cobra lo entregado (3.000). */
  const partial = (trip: Trip, line: object = {}) => ({
    result: 'partial',
    partial_collection_mode: 'delivered_only',
    partial_items: [
      {
        dispatch_note_item_id: trip.line_id,
        undelivered_quantity: 2,
        reason: 'rejected_by_customer',
        disposition: 'restock',
        ...line,
      },
    ],
    collected_amount: 3000,
    payment_method: 'cash',
  });

  const outcome = async (trip: Trip) => {
    const order = await db.orders.findUniqueOrThrow({
      where: { id: trip.order_id },
      include: { payments: { orderBy: { id: 'asc' } } },
    });
    const level = await db.stock_levels.findFirstOrThrow({
      where: { product_id: trip.product_id },
    });
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: trip.route_id } });
    const moves = await db.cash_register_movements.findMany({
      where: { store_id: trip.store_id, type: 'sale' },
      orderBy: { id: 'asc' },
    });
    return {
      order: order.state,
      debt: Number(order.remaining_balance),
      payments: order.payments.map((p) => [Number(p.amount), Number(p.withheld_amount ?? 0)]),
      on_hand: Number(level.quantity_on_hand),
      reserved: Number(level.quantity_reserved),
      cash: moves.map((m) => [m.payment_method, Number(m.amount)]),
      variance: route.cash_variance == null ? null : Number(route.cash_variance),
    };
  };
  const returns = (trip: Trip) =>
    db.dispatch_notes.findMany({
      where: { store_id: trip.store_id, subtype: 'customer_return' },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    const organization = await db.organizations.create({
      data: { name: `Detallado ${run}`, slug: `detallado-${run}`, email: `d-${run}@test.local` },
    });
    organization_id = organization.id;
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${name}-${run}`,
          email: `${name}-${run}@test.local`,
          password: 'x',
          first_name: name,
          last_name: 'Prueba',
          organization_id,
        },
      });
    user_id = (await person('conductor')).id;
    customer_id = (await person('cliente')).id;
    accounting_entity_id = (
      await db.accounting_entities.create({
        data: { organization_id, scope: 'ORGANIZATION', name: `Detallado ${run}`, legal_name: 'Detallado' },
      })
    ).id;
  });

  afterEach(async () => {
    await Promise.allSettled(running.splice(0));
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  it('la retención del cliente también salda la orden', async () => {
    const trip = await openRoute();
    await db.users.update({
      where: { id: customer_id },
      data: { is_withholding_agent: true },
    });
    try {
      await settle(trip, {
        result: 'delivered',
        collected_amount: 4900,
        withholding_amount: 100,
        withholding_breakdown: { retefuente: 100 },
        payment_method: 'cash',
      });
      await close(trip, 4900);
    } finally {
      await db.users.update({
        where: { id: customer_id },
        data: { is_withholding_agent: false },
      });
    }
    expect(await outcome(trip)).toEqual({
      order: 'finished',
      debt: 0,
      payments: [[4900, 100]],
      on_hand: 995,
      reserved: 0,
      cash: [['cash', 4900]],
      variance: 0,
    });
  });

  describe('la orden traía un pago contra entrega pendiente', () => {
    const promise = async (trip: Trip, amount: number) => {
      const system = await db.system_payment_methods.upsert({
        where: { name: `contra-entrega-${run}` },
        update: {},
        create: {
          name: `contra-entrega-${run}`,
          display_name: 'Contra entrega',
          type: 'cash',
          provider: 'internal',
          processing_mode: 'ON_DELIVERY',
        },
      });
      const method = await db.store_payment_methods.create({
        data: {
          store_id: trip.store_id,
          system_payment_method_id: system.id,
          display_name: 'Contra entrega',
          state: 'enabled',
        },
      });
      await db.payments.create({
        data: {
          order_id: trip.order_id,
          store_payment_method_id: method.id,
          amount,
          currency: 'COP',
          state: 'pending',
        },
      });
    };
    /** Pagos por estado, sin contar el orden en que se crearon. */
    const byState = async (trip: Trip) =>
      (await db.payments.findMany({ where: { order_id: trip.order_id } }))
        .map((p) => `${p.state} ${Number(p.amount)}`)
        .sort();
    const canCharge = async (trip: Trip) =>
      (await asStaff(trip.store_id, () => orderFlow.getAvailableActions(trip.order_id)) as any[])
        .find((action) => action.code === 'pay')?.enabled ?? false;

    it('entrega completa: queda un solo pago, el recibido', async () => {
      const trip = await openRoute();
      await promise(trip, 5000);
      await settle(trip, { result: 'delivered', collected_amount: 5000, payment_method: 'cash' });
      await close(trip, 5000);
      expect(await byState(trip)).toEqual(['cancelled 5000', 'succeeded 5000']);
      expect(await outcome(trip)).toMatchObject({
        order: 'finished', debt: 0, on_hand: 995, reserved: 0, cash: [['cash', 5000]], variance: 0,
      });
      expect(await canCharge(trip)).toBe(false);
      const [entry] = await db.order_events.findMany({
        where: { order_id: trip.order_id, event_type: 'payment_registered' },
      });
      expect(entry.payload).toMatchObject({ payment_origin: 'cash_on_delivery' });
    });

    it('entrega parcial con recaudo combinado: se reemplaza una sola vez', async () => {
      const trip = await openRoute();
      await promise(trip, 5000);
      await settle(trip, { ...partial(trip), payment_breakdown: { cash: 2000, transfer: 1000 } });
      await close(trip, 2000);
      expect(await byState(trip)).toEqual(['cancelled 5000', 'succeeded 1000', 'succeeded 2000']);
      expect(await outcome(trip)).toMatchObject({
        order: 'finished', debt: 0, on_hand: 997,
        cash: [['cash', 2000], ['transfer', 1000]], variance: 0,
      });
      expect(await canCharge(trip)).toBe(false);
    });

    it('con abono previo: el abono se conserva y se reemplaza solo la promesa', async () => {
      const trip = await openRoute({ advance: 2000 });
      await promise(trip, 3000);
      await settle(trip, { result: 'delivered', collected_amount: 3000, payment_method: 'cash' });
      await close(trip, 3000);
      expect(await byState(trip)).toEqual(['cancelled 3000', 'succeeded 2000', 'succeeded 3000']);
      expect(await outcome(trip)).toMatchObject({ order: 'finished', debt: 0, cash: [['cash', 3000]] });
    });

    it('el abono ya cubría lo entregado: no hay recaudo y tampoco queda pendiente', async () => {
      const trip = await openRoute({ advance: 3000 });
      await promise(trip, 2000);
      await settle(trip, { ...partial(trip), collected_amount: 0, payment_method: undefined });
      await close(trip, 0);
      expect(await byState(trip)).toEqual(['cancelled 2000', 'succeeded 3000']);
      expect(await outcome(trip)).toMatchObject({ debt: 0, on_hand: 997, cash: [] });
      expect(await canCharge(trip)).toBe(false);
    });

    it('venta a crédito con recaudo en la ruta: baja la cartera lo recibido', async () => {
      const trip = await openRoute();
      await db.orders.update({ where: { id: trip.order_id }, data: { payment_form: '2' } });
      await promise(trip, 5000);
      await settle(trip, { result: 'delivered', collected_amount: 5000, payment_method: 'cash' });
      await close(trip, 5000);
      expect(await byState(trip)).toEqual(['cancelled 5000', 'succeeded 5000']);
      expect(await outcome(trip)).toMatchObject({ debt: 0, cash: [['cash', 5000]] });
    });

    it('rechazada: nadie pagó, la promesa sigue pendiente', async () => {
      const trip = await openRoute();
      await promise(trip, 5000);
      await settle(trip, { result: 'rejected', collected_amount: 0, reason: 'No estaba' });
      await close(trip, 0);
      expect(await byState(trip)).toEqual(['pending 5000']);
      expect(await outcome(trip)).toMatchObject({ debt: 5000, on_hand: 1000, cash: [] });
    });
  });

  it('recaudo combinado de una entrega parcial: un pago por medio y vuelven 2 unidades', async () => {
    const trip = await openRoute();
    await settle(trip, { ...partial(trip), payment_breakdown: { cash: 2000, transfer: 1000 } });
    await close(trip, 2000);
    expect(await outcome(trip)).toEqual({
      order: 'finished',
      debt: 0,
      payments: [[2000, 0], [1000, 0]],
      on_hand: 997,
      reserved: 0,
      cash: [['cash', 2000], ['transfer', 1000]],
      variance: 0,
    });
  });

  it('una caja de 10 que vuelve repone sus 10 unidades', async () => {
    const trip = await openRoute({ box_units: 10 });
    await settle(trip, partial(trip));
    await close(trip, 3000);
    expect((await outcome(trip)).on_hand).toBe(1000 - 30);
  });

  it('vuelven a bodega los seriales elegidos y los demás quedan vendidos', async () => {
    const trip = await openRoute({ serials: 5 });
    await expect(settle(trip, partial(trip))).rejects.toMatchObject({
      errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID',
    });
    const back = [trip.serial_ids[1], trip.serial_ids[3]];
    await settle(trip, partial(trip, { serial_number_ids: back }));
    await close(trip, 3000);
    const rows = await db.inventory_serial_numbers.findMany({
      where: { id: { in: trip.serial_ids } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual([
      'sold', 'in_stock', 'sold', 'in_stock', 'sold',
    ]);
  });

  it('en el cierre rápido también se elige qué seriales vuelven', async () => {
    const trip = await openRoute({ serials: 5 });
    const back = [trip.serial_ids[1], trip.serial_ids[3]];
    const items = (serial_number_ids?: number[]) => ({
      items: [
        { dispatch_note_item_id: trip.line_id, undelivered_quantity: 2, serial_number_ids },
      ],
    });
    const [row] = (
      await asStaff(trip.store_id, () =>
        routes.previewQuickClose(trip.route_id, {
          stops: [{ stop_id: trip.stop_id, action: 'deliver', ...items() }],
        }),
      )
    ).stops;
    expect(row.error).toContain('elegir cuáles vuelven (2)');
    expect(row.items[0].serials?.map((s) => s.id)).toEqual(trip.serial_ids);

    await quickClose(trip, items(back));
    const rows = await db.inventory_serial_numbers.findMany({
      where: { id: { in: trip.serial_ids } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual([
      'sold', 'in_stock', 'sold', 'in_stock', 'sold',
    ]);
  });

  it('la factura posterior sale por lo entregado, no por el total de la orden', async () => {
    const trip = await openRoute();
    await settle(trip, partial(trip));
    await close(trip, 3000);
    const invoice = await asStaff(trip.store_id, () =>
      invoicing.createFromOrder(trip.order_id),
    );
    expect(Number(invoice.total_amount)).toBe(3000);
    expect(invoice.invoice_items.map((i: any) => Number(i.quantity))).toEqual([3]);
  });

  describe('orden con queso por kilo y huevos por docena (I17)', () => {
    const dispatchNotes = new DispatchNotesService(
      prisma,
      new DispatchNumberGenerator(prisma),
      {} as any,
      { emit: jest.fn() } as any,
      validator,
      {} as any,
      {} as any,
      { recomputeOrderFulfillment: async () => undefined } as any,
    );

    /** $42.119 por unidad + 500 g a $20.000/kg + 24 huevos a $6.000/docena = $64.119. */
    async function measuredRoute(egg_units: number, advance = 0): Promise<Trip> {
      const trip = await openRoute();
      const location = await db.inventory_locations.findFirstOrThrow({
        where: { store_id: trip.store_id },
      });
      const sku = async (name: string, base_price: number, price_unit_quantity: number) =>
        db.products.create({
          data: {
            store_id: trip.store_id, name, slug: `${name}-${trip.order_id}`, base_price, price_unit_quantity,
            track_inventory: true, stock_quantity: 1000,
            stock_levels: {
              create: { location_id: location.id, quantity_on_hand: 1000, quantity_available: 1000 },
            },
          },
        });
      const eggs = await sku('huevo', 6000, 12);
      const cheese = await sku('queso', 20000, 1000);
      const box = await sku('caja', 42119, 1);
      const order = await db.orders.create({
        data: {
          store_id: trip.store_id, order_number: `I17-${trip.order_id}`, customer_id,
          state: 'processing', channel: 'pos', delivery_type: 'pickup',
          subtotal_amount: 64119, grand_total: 64119,
          remaining_balance: 64119 - advance, total_paid: advance,
          ...(advance > 0
            ? { payments: { create: { amount: advance, state: 'succeeded', currency: 'COP' } } }
            : {}),
          order_items: {
            create: [
              { product_id: eggs.id, product_name: 'Huevo', quantity: 24, unit_price: 6000, total_price: 12000, price_unit_quantity: 12 },
              { product_id: cheese.id, product_name: 'Queso', quantity: 500, unit_price: 20000, total_price: 10000, price_unit_quantity: 1000 },
              { product_id: box.id, product_name: 'Caja', quantity: 1, unit_price: 42119, total_price: 42119 },
            ],
          },
        },
        include: { order_items: { orderBy: { id: 'asc' } } },
      });
      const [egg_line, cheese_line, box_line] = order.order_items;
      const note: any = await asStaff(trip.store_id, () =>
        dispatchNotes.createFromOrder(order.id, {
          target_status: 'confirmed',
          items: [
            { order_item_id: egg_line.id, dispatched_quantity: egg_units, location_id: location.id },
            { order_item_id: cheese_line.id, dispatched_quantity: 500, location_id: location.id },
            { order_item_id: box_line.id, dispatched_quantity: 1, location_id: location.id },
          ],
        } as any),
      );
      const stop = await db.dispatch_route_stops.create({
        data: { route_id: trip.route_id, dispatch_note_id: note.id, stop_sequence: 2 },
      });
      return {
        ...trip,
        stop_id: stop.id,
        order_id: order.id,
        order_item_id: egg_line.id,
        product_id: eggs.id,
        line_id: note.dispatch_note_items.find((l: any) => l.product_id === eggs.id).id,
      };
    }
    const tenEggsBack = (trip: Trip, collected_amount: number) => ({
      ...partial(trip),
      partial_items: [
        {
          dispatch_note_item_id: trip.line_id,
          undelivered_quantity: 10,
          reason: 'rejected_by_customer',
          disposition: 'restock',
        },
      ],
      collected_amount,
    });
    const noteOf = async (trip: Trip) =>
      Number(
        (await db.dispatch_notes.findFirstOrThrow({ where: { order_id: trip.order_id } })).grand_total,
      );

    // Los 4 huevos que no salieron ($2.000) siguen en el saldo de la orden.
    it('remisión de $62.119; vuelven 10 huevos por $5.000 y se cobra lo demás', async () => {
      const trip = await measuredRoute(20);
      expect(await noteOf(trip)).toBe(62119);
      await expect(settle(trip, tenEggsBack(trip, 4119))).rejects.toMatchObject({
        errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH',
      });
      await settle(trip, tenEggsBack(trip, 57119));
      await drain();
      const [ret] = await returns(trip);
      expect(Number(ret.grand_total)).toBe(5000);
      expect(await outcome(trip)).toMatchObject({ debt: 2000, payments: [[57119, 0]] });
    });

    it('con abono previo se descuenta lo mismo y la factura sale por lo entregado', async () => {
      const trip = await measuredRoute(24, 20000);
      expect(await noteOf(trip)).toBe(64119);
      await settle(trip, tenEggsBack(trip, 39119));
      await drain();
      expect(await outcome(trip)).toMatchObject({ debt: 0, payments: [[20000, 0], [39119, 0]] });
      const invoice = await asStaff(trip.store_id, () => invoicing.createFromOrder(trip.order_id));
      expect(Number(invoice.total_amount)).toBe(59119);
    });

    it('dos toques a la vez dejan un pago y una devolución', async () => {
      const trip = await measuredRoute(20);
      const taps = await Promise.allSettled([
        settle(trip, tenEggsBack(trip, 57119)),
        settle(trip, tenEggsBack(trip, 57119)),
      ]);
      await drain();
      expect(taps.filter((tap) => tap.status === 'fulfilled')).toHaveLength(1);
      expect((await returns(trip)).map((ret) => Number(ret.grand_total))).toEqual([5000]);
      expect(await outcome(trip)).toMatchObject({ debt: 2000, payments: [[57119, 0]] });
    });
  });

  it('reembolsar lo que ya volvió por la ruta no repone la bodega otra vez', async () => {
    const trip = await openRoute({ paid: true });
    await settle(trip, {
      ...partial(trip),
      partial_collection_mode: undefined,
      collected_amount: 0,
      payment_method: undefined,
    });
    await close(trip, 0);
    const refund = (quantity: number) =>
      asStaff(trip.store_id, () =>
        refunds.createRefund(trip.order_id, {
          items: [
            { order_item_id: trip.order_item_id, quantity, inventory_action: 'restock' },
          ],
          include_shipping: false,
          reason: 'No se entregó',
          refund_method: 'cash',
        } as any),
      );
    expect((await outcome(trip)).on_hand).toBe(997);
    await refund(2);
    expect((await outcome(trip)).on_hand).toBe(997);
    // Una de las que sí recibió el cliente vuelve de verdad.
    await refund(1);
    expect((await outcome(trip)).on_hand).toBe(998);
  });

  it.each(['detallado', 'rápido'])(
    'el abono supera lo entregado: tras el cierre %s, reembolsar lo que volvió no resta dos veces',
    async (path) => {
      // 5.000 con abono de 4.000: vuelven 2 (2.000) y lo entregado vale 3.000.
      const trip = await openRoute({ advance: 4000 });
      if (path === 'detallado') {
        await settle(trip, { ...partial(trip), collected_amount: 0 });
        await close(trip, 0);
      } else {
        const preview = await quickClose(trip, {
          items: [{ dispatch_note_item_id: trip.line_id, undelivered_quantity: 2 }],
        });
        expect(preview.summary.refund_due_total).toBe(1000);
      }
      expect(await outcome(trip)).toMatchObject({ debt: 0, on_hand: 997, cash: [] });
      const refund = (quantity: number) =>
        asStaff(trip.store_id, () =>
          refunds.createRefund(trip.order_id, {
            items: [
              { order_item_id: trip.order_item_id, quantity, inventory_action: 'restock' },
            ],
            include_shipping: false,
            reason: 'No se entregó',
            refund_method: 'cash',
          } as any),
        );
      await refund(2);
      expect((await outcome(trip)).on_hand).toBe(997);
      const invoice = await asStaff(trip.store_id, () =>
        invoicing.createFromOrder(trip.order_id),
      );
      expect(Number(invoice.total_amount)).toBe(3000);
      expect(invoice.invoice_items.map((i: any) => Number(i.quantity))).toEqual([3]);
      // Una de las que sí recibió el cliente vuelve de verdad.
      await refund(1);
      expect((await outcome(trip)).on_hand).toBe(998);
    },
  );

  /** Reembolsa unidades de la línea; `by_route`: cuántas volvieron con la ruta. */
  const refundUnits = (trip: Trip, quantity: number, by_route?: number) => {
    const dto = {
      items: [
        {
          order_item_id: trip.order_item_id,
          quantity,
          inventory_action: 'restock',
          route_returned_quantity: by_route,
        },
      ],
      include_shipping: false,
      reason: 'Devolución',
      refund_method: 'cash',
    } as any;
    return asStaff(trip.store_id, async () => {
      const [item] = (await refunds.previewRefund(trip.order_id, dto)).items;
      return { asks: item.route_return, refund: await refunds.createRefund(trip.order_id, dto) };
    });
  };
  const invoiced = async (trip: Trip) => {
    const invoice = await asStaff(trip.store_id, () => invoicing.createFromOrder(trip.order_id));
    return {
      id: invoice.id,
      total: Number(invoice.total_amount),
      units: invoice.invoice_items.map((i: any) => Number(i.quantity)),
    };
  };

  it.each(['antes', 'después'])(
    'el abono supera lo entregado y el cliente devuelve una que sí recibió (factura %s)',
    async (when) => {
      // 5.000 con abono de 4.000; vuelven 2 con la ruta y el cliente tiene 3.
      const trip = await openRoute({ advance: 4000 });
      await settle(trip, { ...partial(trip), collected_amount: 0 });
      await close(trip, 0);
      const before = when === 'antes' ? await invoiced(trip) : null;
      expect((await outcome(trip)).on_hand).toBe(997);

      const { asks, refund } = await refundUnits(trip, 1, 0);
      expect(asks).toEqual({ min: 0, max: 1 });
      expect((await outcome(trip)).on_hand).toBe(998);
      if (before) {
        expect(before).toMatchObject({ total: 3000, units: [3] });
        // Esa unidad sí se facturó: la nota crédito se permite.
        const invoice = await db.invoices.findUniqueOrThrow({
          where: { id: before.id },
          include: { invoice_items: true },
        });
        await expect(
          assertRefundBilledInInvoice(
            db as any,
            invoice as any,
            await db.refunds.findUniqueOrThrow({
              where: { id: refund.id },
              include: { refund_items: true },
            }),
          ),
        ).resolves.toBeUndefined();
      } else {
        expect(await invoiced(trip)).toMatchObject({ total: 2000, units: [2] });
      }
      // Las 2 de la ruta ya están en bodega: reembolsarlas no suma otra vez.
      await refundUnits(trip, 2, 2);
      expect((await outcome(trip)).on_hand).toBe(998);
    },
  );

  it('un reembolso anterior a la ruta no se confunde con lo que volvió en ella', async () => {
    // 10 por 10.000 con abono de 8.500: 5 entregadas antes, de ellas se reembolsa 1.
    const trip = await openRoute({ delivered_before: 5, advance: 8500 });
    const state = (value: 'delivered' | 'shipped') =>
      db.orders.update({ where: { id: trip.order_id }, data: { state: value } });
    // Con la orden en camino y sin pagar del todo no se reembolsa: fue antes.
    await state('delivered');
    await refundUnits(trip, 1);
    await state('shipped');
    const on_hand = (await outcome(trip)).on_hand;
    await settle(trip, { ...partial(trip), collected_amount: 0 });
    await close(trip, 0);
    // La ruta llevó 5 y volvieron 2: el cliente se queda con 7.
    expect((await outcome(trip)).on_hand).toBe(on_hand - 3);
    expect(await invoiced(trip)).toMatchObject({ total: 7000, units: [7] });
    await refundUnits(trip, 2, 2);
    expect((await outcome(trip)).on_hand).toBe(on_hand - 3);
  });

  it('«Total a recaudar» resta el abono antes de liquidar, aunque entre después', async () => {
    const trip = await openRoute({ advance: 2000 });
    // Lo guardado al planear no resta el abono: se lee del saldo vivo.
    await db.dispatch_routes.update({
      where: { id: trip.route_id },
      data: { total_to_collect: 5000, is_carrier_route: true },
    });
    const shown = await asStaff(trip.store_id, async () => {
      const mine = await carrier.listMyRoutes({});
      const report = await new DispatchAnalyticsService(prisma).getPlanillas({
        date_from: '2026-12-01',
        date_to: '2026-12-31',
      } as any);
      return {
        repartidor_lista: (mine.data[0] as any).total_to_collect,
        repartidor_activa: (await carrier.getActiveRouteWithPayout()).route?.total_to_collect,
        repartidor_detalle: (await carrier.getMyRouteById(trip.route_id)).total_to_collect,
        reporte: report.data[0].total_to_collect,
        planilla: (
          await withLiveRouteTotals(prisma, [
            await db.dispatch_routes.findUniqueOrThrow({ where: { id: trip.route_id } }),
          ])
        )[0].total_to_collect,
      };
    });
    for (const [where, value] of Object.entries(shown)) {
      expect([where, Number(value)]).toEqual([where, 3000]);
    }
    const [recent] = await new DispatchRouteDataProvider(prisma).listRecent(trip.store_id, 5);
    expect(recent.total_formatted).toContain('3.000');
  });

  it.each([
    ['falta', 'detallado', 2500, 'cash_out'],
    ['sobra', 'detallado', 3500, 'cash_in'],
    ['falta', 'rápido', 2500, 'cash_out'],
    ['sobra', 'rápido', 3500, 'cash_in'],
  ])(
    'si al entregar la ruta %s dinero (cierre %s), el arqueo de la caja no lo cuenta otra vez',
    async (_name, path, declared, type) => {
      const trip = await openRoute();
      if (path === 'detallado') {
        await settle(trip, partial(trip));
        await close(trip, declared);
      } else {
        await quickClose(
          trip,
          { items: [{ dispatch_note_item_id: trip.line_id, undelivered_quantity: 2 }] },
          declared - 3000,
        );
      }
      const summary = await asStaff(trip.store_id, () =>
        sessions.getCashSummary(trip.session_id),
      );
      // En el cajón está lo que entregó el conductor: contado eso, la caja cuadra.
      expect(summary.expected_cash_total).toBe(declared);
      expect(
        (
          await db.cash_register_movements.findMany({
            where: { session_id: trip.session_id, type: { not: 'sale' } },
          })
        ).map((m) => [m.type, m.payment_method, Number(m.amount)]),
      ).toEqual([[type, 'cash', 500]]);
    },
  );

  it('un pago en línea que entra mientras se liquida no se cobra dos veces', async () => {
    const trip = await openRoute();
    let settling: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${trip.order_id} FOR UPDATE`;
      settling = settle(trip, {
        result: 'delivered',
        collected_amount: 5000,
        payment_method: 'cash',
      }).catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.orders.update({
        where: { id: trip.order_id },
        data: { remaining_balance: 0, total_paid: 5000 },
      });
    });
    expect(await settling).toMatchObject({
      errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH',
    });
    expect((await outcome(trip)).payments).toEqual([]);
  });

  it('la tarjeta cobrada en ruta queda como Datáfono, no como Stripe', async () => {
    const trip = await openRoute();
    const method = async (type: 'card' | 'voucher') => {
      const system = await db.system_payment_methods.create({
        data: { name: `${type}-${run}`, display_name: type, type, provider: 'test' },
      });
      return db.store_payment_methods.create({
        data: { store_id: trip.store_id, system_payment_method_id: system.id, state: 'enabled' },
      });
    };
    await method('card');
    const terminal = await method('voucher');
    await settle(trip, { result: 'delivered', collected_amount: 5000, payment_method: 'card' });
    await close(trip, 0);
    const [payment] = await db.payments.findMany({ where: { order_id: trip.order_id } });
    expect(payment.store_payment_method_id).toBe(terminal.id);
  });

  it('el motivo del cierre se suma a las notas de la ruta', async () => {
    const trip = await openRoute();
    await db.dispatch_routes.update({
      where: { id: trip.route_id },
      data: { notes: 'Salida temprano' },
    });
    await settle(trip, { result: 'rejected', collected_amount: 0 });
    await drain();
    await asStaff(trip.store_id, () =>
      routes.close(trip.route_id, {
        declared_cash: 100,
        cash_register_session_id: trip.session_id,
        notes: 'Sobró del cambio',
      }),
    );
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: trip.route_id } });
    expect(route.notes).toBe('Salida temprano\nCierre: Sobró del cambio');
  });

  it('dos toques a la vez dejan una entrega, un pago y una devolución', async () => {
    const trip = await openRoute();
    const taps = await Promise.allSettled([
      settle(trip, partial(trip)),
      settle(trip, partial(trip)),
    ]);
    expect(taps.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
    await close(trip, 3000);
    expect((await outcome(trip)).payments).toEqual([[3000, 0]]);
    expect(await returns(trip)).toHaveLength(1);
  });

  it('una ruta que otro equipo anuló primero no recibe el cobro', async () => {
    const trip = await openRoute();
    // El otro equipo tiene la planilla tomada y la anula mientras se liquida.
    let settling: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM dispatch_routes WHERE id = ${trip.route_id} FOR UPDATE`;
      settling = settle(trip, {
        result: 'delivered',
        collected_amount: 5000,
        payment_method: 'cash',
      }).catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.dispatch_routes.update({
        where: { id: trip.route_id },
        data: { status: 'voided' },
      });
    });
    expect(await settling).toMatchObject({
      errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED',
    });
    expect(await outcome(trip)).toMatchObject({ debt: 5000, payments: [], on_hand: 1000 });
  });

  it('una remisión rechazada no cobra, no descuenta bodega y puede salir en otra ruta', async () => {
    const trip = await openRoute();
    await expect(
      settle(trip, { result: 'rejected', collected_amount: 1000, payment_method: 'cash' }),
    ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
    await settle(trip, { result: 'rejected', collected_amount: 0, reason: 'No estaba' });
    await close(trip, 0);
    expect(await outcome(trip)).toMatchObject({
      debt: 5000,
      payments: [],
      on_hand: 1000,
      cash: [],
      variance: 0,
    });
    const note = await db.dispatch_route_stops.findUniqueOrThrow({
      where: { id: trip.stop_id },
      include: { dispatch_note: true },
    });
    expect(note.dispatch_note.status).toBe('confirmed');
  });
});
