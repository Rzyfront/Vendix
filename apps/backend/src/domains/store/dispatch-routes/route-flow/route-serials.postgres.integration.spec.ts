import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchNoteEventsListener } from '../../dispatch-notes/listeners/dispatch-note-events.listener';
import { DispatchNumberGenerator } from '../../dispatch-notes/utils/dispatch-number-generator';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { PaymentFromDispatchRouteListener } from '../../orders/order-flow/listeners/payment-from-dispatch-route.listener';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { DispatchRoutesService } from '../dispatch-routes.service';
import { CashSettlementService } from './cash-settlement.service';
import { RouteFlowService } from './route-flow.service';

/**
 * Como encargado de despacho, quiero que la ruta me pida el número de serie al
 * salir, y al cerrar si salió sin él, para que bodega y seriales coincidan.
 */
describeDestructiveE2E('Números de serie en la ruta contra Postgres real', () => {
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
  let emitted: [string, any][] = [];
  events.onAny((name, payload) => void emitted.push([String(name), payload]));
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
  const enforcement = new SerialNumberEnforcementService(prisma, serials);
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
    prisma, stock, allocator, enforcement, serials, undefined, validator,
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
  const flow = new RouteFlowService(
    prisma,
    events,
    new CashSettlementService(prisma, events, session),
    {} as any,
    orderFlow,
    new DispatchNoteFlowService(prisma, events, enforcement, serials, orderFlow),
    new DispatchNumberGenerator(prisma),
  );
  const routes = new DispatchRoutesService(
    prisma,
    { generateNextNumber: async () => `N${run}-${sequence}` } as any,
    {} as any,
    flow,
    events,
  );
  const payments = new PaymentFromDispatchRouteListener(orderFlow, runner);
  const notes = new DispatchNoteEventsListener(
    prisma, stock, commit, serials, events, undefined, orderFlow, runner, validator,
  );
  on('payment.received', (e) => payments.handlePaymentReceived(e));
  on('dispatch_note.confirmed', (e) => notes.handleConfirmed(e));
  on('dispatch_note.delivered', (e) => notes.handleDelivered(e));
  on('dispatch_note.received', (e) => notes.handleReceived(e));

  type World = Awaited<ReturnType<typeof world>>;
  const as = <T>(w: { store_id: number }, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: w.store_id,
        organization_id,
        user_id,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  type Line = 'serial' | 'plain';
  /**
   * Tienda propia: 10 unidades de cada producto (el de serie, con sus 10
   * números) y una remisión de 3 × 1.000 por cada entrada de `lines`.
   */
  async function world(options: {
    lines: Line[];
    /** `draft`: por salir. `dispatched`: ya salió, sin haber pedido seriales. */
    route: 'draft' | 'dispatched' | 'none';
    note?: 'draft' | 'confirmed';
    /** La orden ya se llevó sus seriales al venderse. */
    sold_with_order?: boolean;
    /** La misma remisión trae el producto en dos líneas iguales de 3. */
    twin_line?: boolean;
  }) {
    sequence += 1;
    const tag = `s${run}-${sequence}`;
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, store_settings: { create: { settings: {} } } },
    });
    const w0 = { store_id: store.id };
    const location = await db.inventory_locations.create({
      data: { organization_id, store_id: store.id, name: 'Principal', code: tag, is_default: true },
    });
    await db.stores.update({
      where: { id: store.id },
      data: { default_location_id: location.id },
    });
    const product = (kind: Line) =>
      db.products.create({
        data: {
          store_id: store.id,
          name: kind === 'serial' ? 'Cámara' : 'Cable',
          slug: `${tag}-${kind}`,
          base_price: 1000,
          cost_price: 600,
          track_inventory: true,
          requires_serial_numbers: kind === 'serial',
          stock_quantity: 10,
          stock_levels: {
            create: { location_id: location.id, quantity_on_hand: 10, quantity_available: 10 },
          },
        },
      });
    const products = { serial: await product('serial'), plain: await product('plain') };
    const pool: number[] = [];
    for (let n = 0; n < 10; n++) {
      const row = await db.inventory_serial_numbers.create({
        data: {
          product_id: products.serial.id,
          serial_number: `${tag}-${n}`,
          status: 'in_stock',
          location_id: location.id,
        },
      });
      pool.push(row.id);
    }
    const register = await db.cash_registers.create({
      data: { store_id: store.id, name: 'Caja', code: tag },
    });
    const cash = await db.cash_register_sessions.create({
      data: { cash_register_id: register.id, store_id: store.id, opened_by: user_id, opening_amount: 0 },
    });
    const route =
      options.route === 'none'
        ? null
        : await db.dispatch_routes.create({
            data: {
              store_id: store.id,
              route_number: tag,
              status: options.route,
              planned_date: new Date('2026-12-24'),
              driver_user_id: user_id,
            },
          });
    const stops: {
      stop_id: number;
      note_id: number;
      line_id: number;
      twin_line_id: number;
      order_id: number;
    }[] = [];
    for (const [index, kind] of options.lines.entries()) {
      const item = products[kind];
      const order = await db.orders.create({
        data: {
          store_id: store.id,
          order_number: `${tag}-${index}`,
          customer_id,
          state: options.route === 'dispatched' ? 'shipped' : 'processing',
          channel: 'pos',
          delivery_type: 'home_delivery',
          subtotal_amount: 3000,
          grand_total: 3000,
          remaining_balance: 3000,
          order_items: {
            create: {
              product_id: item.id,
              product_name: item.name,
              quantity: 3,
              unit_price: 1000,
              total_price: 3000,
            },
          },
        },
        include: { order_items: true },
      });
      const order_item_id = order.order_items[0].id;
      await as(w0, () =>
        stock.reserveStock(item.id, undefined, location.id, 3, 'order', order.id, user_id, false),
      );
      if (options.sold_with_order) {
        for (const serial_id of pool.slice(0, 3)) {
          await db.inventory_serial_numbers.update({
            where: { id: serial_id },
            data: { status: 'sold' },
          });
          await db.sales_document_serials.create({
            data: {
              serial_number_id: serial_id,
              document_item_type: 'order_item',
              document_item_id: order_item_id,
            },
          });
        }
      }
      const note = await db.dispatch_notes.create({
        data: {
          store_id: store.id,
          dispatch_number: `${tag}-${index}`,
          status: options.note ?? (options.route === 'dispatched' ? 'confirmed' : 'draft'),
          customer_id,
          customer_name: 'Cliente',
          customer_address: { address_line1: 'Calle 1', city: 'Cali' },
          order_id: order.id,
          dispatch_location_id: location.id,
          needs_collection: true,
          subtotal_amount: 3000,
          grand_total: 3000,
          dispatch_note_items: {
            create: {
              product_id: item.id,
              location_id: location.id,
              ordered_quantity: 3,
              dispatched_quantity: 3,
              unit_price: 1000,
              total_price: 3000,
              sales_order_item_id: order_item_id,
            },
          },
        },
        include: { dispatch_note_items: true },
      });
      let twin_line_id = 0;
      if (options.twin_line) {
        await as(w0, () =>
          stock.reserveStock(item.id, undefined, location.id, 3, 'order', order.id, user_id, false),
        );
        const twin_item = await db.order_items.create({
          data: {
            order_id: order.id,
            product_id: item.id,
            product_name: item.name,
            quantity: 3,
            unit_price: 1000,
            total_price: 3000,
          },
        });
        twin_line_id = (
          await db.dispatch_note_items.create({
            data: {
              dispatch_note_id: note.id,
              product_id: item.id,
              location_id: location.id,
              ordered_quantity: 3,
              dispatched_quantity: 3,
              unit_price: 1000,
              total_price: 3000,
              sales_order_item_id: twin_item.id,
            },
          })
        ).id;
        const totals = { subtotal_amount: 6000, grand_total: 6000 };
        await db.orders.update({
          where: { id: order.id },
          data: { ...totals, remaining_balance: 6000 },
        });
        await db.dispatch_notes.update({ where: { id: note.id }, data: totals });
      }
      const stop = route
        ? await db.dispatch_route_stops.create({
            data: { route_id: route.id, dispatch_note_id: note.id, stop_sequence: index + 1 },
          })
        : null;
      stops.push({
        stop_id: stop?.id ?? 0,
        note_id: note.id,
        line_id: note.dispatch_note_items[0].id,
        twin_line_id,
        order_id: order.id,
      });
    }
    return {
      store_id: store.id,
      route_id: route?.id ?? 0,
      session_id: cash.id,
      pool,
      stops,
      products,
    };
  }

  const pick = (w: World, stop: number, from: number, units = 3) => ({
    dispatch_note_item_id: w.stops[stop].line_id,
    serial_ids: w.pool.slice(from, from + units),
  });
  const dispatch = async (w: World, item_serials?: object[]) => {
    await as(w, () => flow.dispatch(w.route_id, undefined, item_serials as any));
    await drain();
  };
  const settle = async (w: World, stop: number, dto: object = {}) => {
    await as(w, () =>
      flow.settleStop(w.route_id, w.stops[stop].stop_id, {
        result: 'delivered',
        collected_amount: 3000,
        payment_method: 'cash',
        change_amount: 0,
        ...dto,
      } as any),
    );
    await drain();
  };
  /** Vuelve 1 de 3 y se cobra lo entregado. */
  const oneBack = (w: World, stop: number, line: object = {}) => ({
    result: 'partial',
    partial_collection_mode: 'delivered_only',
    partial_items: [
      {
        dispatch_note_item_id: w.stops[stop].line_id,
        undelivered_quantity: 1,
        reason: 'rejected_by_customer',
        disposition: 'restock',
        ...line,
      },
    ],
    collected_amount: 2000,
  });
  const close = async (w: World, declared_cash: number, item_serials?: object[]) => {
    await as(w, () =>
      flow.close(w.route_id, {
        declared_cash,
        cash_register_session_id: w.session_id,
        item_serials,
      } as any),
    );
    await drain();
  };
  const quickClose = async (w: World, choices: object[], item_serials?: object[]) => {
    const stops = choices.map((choice, i) => ({
      stop_id: w.stops[i].stop_id,
      action: 'deliver' as const,
      ...choice,
    }));
    await as(w, async () => {
      const shown = await flow.previewQuickClose(w.route_id, { stops } as any);
      await flow.quickClose(w.route_id, {
        stops,
        preview_token: shown.token,
        received_total: shown.summary.expected_total,
        cash_register_session_id: w.session_id,
        item_serials,
      } as any);
    });
    await drain();
  };

  const statuses = async (w: World) => {
    const rows = await db.inventory_serial_numbers.findMany({
      where: { product_id: w.products.serial.id },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => row.status);
  };
  const count = (list: string[], status: string) => list.filter((s) => s === status).length;
  const onHand = async (w: World, kind: Line = 'serial') =>
    Number(
      (
        await db.stock_levels.findFirstOrThrow({
          where: { product_id: w.products[kind].id },
        })
      ).quantity_on_hand,
    );
  /** Cada unidad en bodega tiene su número, y ninguno sobra. */
  const expectMatch = async (w: World, on_hand: number) => {
    const list = await statuses(w);
    expect(await onHand(w)).toBe(on_hand);
    expect(count(list, 'in_stock') + count(list, 'reserved')).toBe(on_hand);
  };
  const routeStatus = async (w: World) =>
    (await db.dispatch_routes.findUniqueOrThrow({ where: { id: w.route_id } })).status;
  const noteStatus = async (w: World, stop = 0) =>
    (await db.dispatch_notes.findUniqueOrThrow({ where: { id: w.stops[stop].note_id } })).status;
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => null,
      (error) => error,
    );
  /** Lo que la ruta movió en plata: orden, caja y avisos a contabilidad. */
  const money = async (w: World) => {
    const orders = await db.orders.findMany({
      where: { store_id: w.store_id },
      include: { payments: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
    const moves = await db.cash_register_movements.findMany({
      where: { store_id: w.store_id },
      orderBy: { id: 'asc' },
    });
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: w.route_id } });
    return {
      orders: orders.map((o) => [
        o.state,
        Number(o.remaining_balance),
        o.payments.map((p) => Number(p.amount)),
      ]),
      cash: moves.map((m) => [m.type, m.payment_method, Number(m.amount)]),
      route: [route.status, Number(route.total_collected), Number(route.cash_variance)],
      events: emitted
        .filter(([, payload]) => payload?.store_id === w.store_id)
        .map(([name, p]) =>
          [name, p.amount, p.total_amount, p.total_cost].map((v) => (v == null ? null : String(v))),
        )
        .sort((a, b) => a.join().localeCompare(b.join())),
    };
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const organization = await db.organizations.create({
      data: { name: `Seriales ${run}`, slug: `seriales-${run}`, email: `s-${run}@test.local` },
    });
    organization_id = organization.id;
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${name}-s${run}`,
          email: `${name}-s${run}@test.local`,
          password: 'x',
          first_name: name,
          last_name: 'Prueba',
          organization_id,
        },
      });
    user_id = (await person('conductor')).id;
    customer_id = (await person('cliente')).id;
  });

  afterEach(async () => {
    await Promise.allSettled(running.splice(0));
    emitted = [];
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  describe('al salir', () => {
    it('dice qué números faltan y no despacha nada', async () => {
      const w = await world({ lines: ['serial', 'plain', 'serial'], route: 'draft' });
      const error = await failure(dispatch(w));
      const response = error?.getResponse?.();
      expect(error?.errorCode).toBe('SERIAL_REQUIRED_001');
      expect(response.details.serial_lines).toEqual([
        expect.objectContaining({
          dispatch_note_item_id: w.stops[0].line_id,
          product_name: 'Cámara',
          dispatched_quantity: 3,
        }),
        expect.objectContaining({ dispatch_note_item_id: w.stops[2].line_id }),
      ]);
      expect(await routeStatus(w)).toBe('draft');
      expect(await noteStatus(w, 1)).toBe('draft');
      expect(count(await statuses(w), 'in_stock')).toBe(10);
    });

    it('manda los números en bodega para elegir, sin los que ya salieron', async () => {
      const w = await world({ lines: ['serial', 'serial'], route: 'draft' });
      await db.inventory_serial_numbers.update({
        where: { id: w.pool[0] },
        data: { status: 'sold' },
      });
      const { details } = (await failure(dispatch(w)))!.getResponse();
      expect(details.available_serials.map((s: any) => s.id)).toEqual(w.pool.slice(1));
      expect(details.available_serials[0]).toEqual({
        id: w.pool[1],
        serial_number: expect.any(String),
        product_id: w.products.serial.id,
        product_variant_id: null,
        location_id: details.serial_lines[0].location_id,
      });
      // Si uno ya no sirve, vuelve a mandar todo para no empezar de cero.
      const rejected = (await failure(dispatch(w, [pick(w, 0, 0), pick(w, 1, 5)])))!.getResponse();
      expect(rejected.message).toContain('ya no está disponible');
      expect(rejected.details).toMatchObject({
        rejected_item_id: w.stops[0].line_id,
        serial_lines: details.serial_lines,
        available_serials: details.available_serials,
      });
      expect(await routeStatus(w)).toBe('draft');
    });

    it('con los números elegidos sale, y lo entregado queda vendido', async () => {
      const w = await world({ lines: ['serial', 'plain', 'serial'], route: 'draft' });
      await dispatch(w, [pick(w, 0, 0), pick(w, 2, 5)]);
      expect(await routeStatus(w)).toBe('dispatched');
      expect((await statuses(w)).flatMap((s, i) => (s === 'reserved' ? [i] : []))).toEqual([
        0, 1, 2, 5, 6, 7,
      ]);
      await expectMatch(w, 10);
      for (const stop of [0, 1, 2]) await settle(w, stop);
      await close(w, 9000);
      expect((await statuses(w)).flatMap((s, i) => (s === 'sold' ? [i] : []))).toEqual([
        0, 1, 2, 5, 6, 7,
      ]);
      await expectMatch(w, 4);
      expect(await onHand(w, 'plain')).toBe(7);
    });

    it.each([
      ['repetido en dos remisiones', (w: World) => [pick(w, 0, 0), pick(w, 1, 0)]],
      ['incompleto', (w: World) => [pick(w, 0, 0, 2), pick(w, 1, 5)]],
    ])('no acepta un número %s y no deja nada a medias', async (_name, choose) => {
      const w = await world({ lines: ['serial', 'serial'], route: 'draft' });
      const error = await failure(dispatch(w, choose(w)));
      expect(['SERIAL_REQUIRED_001', 'SERIAL_DUP_001']).toContain(error?.errorCode);
      expect(await routeStatus(w)).toBe('draft');
      expect(count(await statuses(w), 'in_stock')).toBe(10);
    });

    it('dos toques seguidos la despachan una sola vez', async () => {
      const w = await world({ lines: ['serial'], route: 'draft' });
      const results = await Promise.allSettled([
        dispatch(w, [pick(w, 0, 0)]),
        dispatch(w, [pick(w, 0, 3)]),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(count(await statuses(w), 'reserved')).toBe(3);
    });

    it('sin productos con serial sale con los pasos de hoy', async () => {
      const w = await world({ lines: ['plain', 'plain'], route: 'draft' });
      await dispatch(w);
      expect(await routeStatus(w)).toBe('dispatched');
      expect(await noteStatus(w)).toBe('confirmed');
    });

    it('la orden que ya se vendió con sus números no los vuelve a pedir', async () => {
      const w = await world({ lines: ['serial'], route: 'draft', sold_with_order: true });
      await dispatch(w);
      expect(await routeStatus(w)).toBe('dispatched');
      await settle(w, 0);
      await close(w, 3000);
      expect(count(await statuses(w), 'sold')).toBe(3);
    });
  });

  describe('al planear', () => {
    it('la remisión con serial espera en borrador; la otra se confirma', async () => {
      const w = await world({ lines: ['serial', 'plain'], route: 'none' });
      await as(w, () =>
        routes.create({
          driver_user_id: user_id,
          planned_date: '2026-12-24',
          stops: w.stops.map((s) => ({ dispatch_note_id: s.note_id })),
        } as any),
      );
      await drain();
      expect(await noteStatus(w, 0)).toBe('draft');
      expect(await noteStatus(w, 1)).toBe('confirmed');
    });

    it('agregada a una ruta en la calle, pide los números en ese momento', async () => {
      const w = await world({ lines: ['serial'], route: 'none' });
      const route = await db.dispatch_routes.create({
        data: {
          store_id: w.store_id,
          route_number: `calle-${sequence}`,
          status: 'dispatched',
          planned_date: new Date('2026-12-24'),
          driver_user_id: user_id,
        },
      });
      const add = (item_serials?: object[]) =>
        as(w, () =>
          routes.addStops(
            route.id,
            { stops: [{ dispatch_note_id: w.stops[0].note_id }], item_serials } as any,
            { requireSerials: true },
          ),
        );
      expect((await failure(add()))?.errorCode).toBe('SERIAL_REQUIRED_001');
      expect(await db.dispatch_route_stops.count({ where: { route_id: route.id } })).toBe(0);
      await add([pick(w, 0, 0)]);
      await drain();
      expect(await noteStatus(w)).toBe('confirmed');
      expect(count(await statuses(w), 'reserved')).toBe(3);
    });
  });

  describe('al volver', () => {
    it.each(['normal', 'rápido'])(
      'cierre %s: el que volvió queda disponible y los demás vendidos',
      async (mode) => {
        const w = await world({ lines: ['serial'], route: 'draft' });
        await dispatch(w, [pick(w, 0, 0)]);
        const back = { serial_number_ids: [w.pool[1]] };
        if (mode === 'normal') {
          await settle(w, 0, oneBack(w, 0, back));
          await close(w, 2000);
        } else {
          await quickClose(w, [
            {
              items: [
                { dispatch_note_item_id: w.stops[0].line_id, undelivered_quantity: 1, ...back },
              ],
            },
          ]);
        }
        expect(await routeStatus(w)).toBe('closed');
        expect((await statuses(w)).slice(0, 4)).toEqual(['sold', 'in_stock', 'sold', 'in_stock']);
        await expectMatch(w, 8);
      },
    );

    const twins = [
      ['normal', 'primera'],
      ['normal', 'segunda'],
      ['rápido', 'primera'],
      ['rápido', 'segunda'],
    ];
    it.each(twins)(
      'cierre %s con el mismo producto en dos líneas: vuelve 1 de la %s y no pide nada más',
      async (mode, which) => {
        const w = await world({ lines: ['serial'], route: 'draft', twin_line: true });
        const { line_id, twin_line_id } = w.stops[0];
        await dispatch(w, [
          pick(w, 0, 0),
          { dispatch_note_item_id: twin_line_id, serial_ids: w.pool.slice(3, 6) },
        ]);
        const second = which === 'segunda';
        const back = {
          dispatch_note_item_id: second ? twin_line_id : line_id,
          serial_number_ids: [w.pool[second ? 4 : 1]],
        };
        if (mode === 'normal') {
          await settle(w, 0, { ...oneBack(w, 0, back), collected_amount: 5000 });
          await close(w, 5000);
        } else {
          await quickClose(w, [{ items: [{ ...back, undelivered_quantity: 1 }] }]);
        }
        expect(await routeStatus(w)).toBe('closed');
        const list = await statuses(w);
        expect(count(list, 'sold')).toBe(5);
        expect(list[second ? 4 : 1]).toBe('in_stock');
        await expectMatch(w, 5);
      },
    );

    it('rechazada: sus números siguen apartados y no se venden', async () => {
      const w = await world({ lines: ['serial'], route: 'draft' });
      await dispatch(w, [pick(w, 0, 0)]);
      await settle(w, 0, { result: 'rejected', collected_amount: 0, payment_method: undefined });
      await close(w, 0);
      expect(await routeStatus(w)).toBe('closed');
      expect(count(await statuses(w), 'sold')).toBe(0);
      await expectMatch(w, 10);
    });
  });

  describe('ruta que ya estaba en la calle sin números', () => {
    it('entregada: el cierre pide los que salieron y con ellos cierra', async () => {
      const w = await world({ lines: ['serial', 'plain'], route: 'dispatched' });
      await settle(w, 0);
      await settle(w, 1);
      const error = await failure(close(w, 6000));
      expect(error?.errorCode).toBe('SERIAL_REQUIRED_001');
      expect(error.getResponse().details.serial_lines).toEqual([
        expect.objectContaining({
          dispatch_note_item_id: w.stops[0].line_id,
          dispatched_quantity: 3,
        }),
      ]);
      expect(await routeStatus(w)).not.toBe('closed');
      await close(w, 6000, [pick(w, 0, 4)]);
      expect(await routeStatus(w)).toBe('closed');
      expect((await statuses(w)).flatMap((s, i) => (s === 'sold' ? [i] : []))).toEqual([4, 5, 6]);
      await expectMatch(w, 7);
    });

    it('parcial: solo pide los entregados; el que volvió sigue disponible', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched' });
      await settle(w, 0, oneBack(w, 0));
      const error = await failure(close(w, 2000));
      expect(error?.getResponse().details.serial_lines[0].dispatched_quantity).toBe(2);
      await close(w, 2000, [pick(w, 0, 0, 2)]);
      expect(count(await statuses(w), 'sold')).toBe(2);
      await expectMatch(w, 8);
    });

    it('mismo producto en dos líneas: pide 5 de las 6 que salieron, no más', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched', twin_line: true });
      await settle(w, 0, {
        ...oneBack(w, 0, { dispatch_note_item_id: w.stops[0].twin_line_id }),
        collected_amount: 5000,
      });
      const lines = (await failure(close(w, 5000)))?.getResponse().details.serial_lines;
      const units = lines.map((l: any) => l.dispatched_quantity);
      expect(units.reduce((a: number, b: number) => a + b, 0)).toBe(5);
      let from = 0;
      await close(
        w,
        5000,
        lines.map((l: any) => ({
          dispatch_note_item_id: l.dispatch_note_item_id,
          serial_ids: w.pool.slice(from, (from += l.dispatched_quantity)),
        })),
      );
      expect(count(await statuses(w), 'sold')).toBe(5);
      await expectMatch(w, 5);
    });

    it('dos toques al cerrar con números la cierran una sola vez', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched' });
      await settle(w, 0);
      const results = await Promise.allSettled([
        close(w, 3000, [pick(w, 0, 0)]),
        close(w, 3000, [pick(w, 0, 3)]),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(count(await statuses(w), 'sold')).toBe(3);
      await expectMatch(w, 7);
    });

    it('parcial con un desechado: también pide cuál se dañó', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched' });
      await settle(w, 0, oneBack(w, 0, { disposition: 'discard', disposition_reason: 'Roto' }));
      const lines = (await failure(close(w, 2000)))?.getResponse().details.serial_lines;
      expect(lines.map((l: any) => [l.product_name, l.dispatched_quantity])).toEqual([
        ['Cámara', 2],
        ['Cámara (desechado)', 1],
      ]);
      await close(w, 2000, [
        { dispatch_note_item_id: lines[0].dispatch_note_item_id, serial_ids: w.pool.slice(0, 2) },
        { dispatch_note_item_id: lines[1].dispatch_note_item_id, serial_ids: [w.pool[2]] },
      ]);
      expect((await statuses(w)).slice(0, 4)).toEqual(['sold', 'sold', 'damaged', 'in_stock']);
      await expectMatch(w, 7);
    });

    it('rechazada: cierra sin pedir nada', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched' });
      await settle(w, 0, { result: 'rejected', collected_amount: 0, payment_method: undefined });
      await close(w, 0);
      expect(await routeStatus(w)).toBe('closed');
      await expectMatch(w, 10);
    });

    it('cierre rápido: los pide, no deja nada a medias y con ellos cierra', async () => {
      const w = await world({ lines: ['serial'], route: 'dispatched' });
      const choice = [
        { items: [{ dispatch_note_item_id: w.stops[0].line_id, undelivered_quantity: 1 }] },
      ];
      const error = await failure(quickClose(w, choice));
      expect(error?.errorCode).toBe('SERIAL_REQUIRED_001');
      expect(error.getResponse().details.serial_lines).toEqual([
        expect.objectContaining({
          dispatch_note_item_id: w.stops[0].line_id,
          dispatched_quantity: 2,
        }),
      ]);
      expect(await routeStatus(w)).toBe('dispatched');
      expect(await noteStatus(w)).toBe('confirmed');
      expect(await db.payments.count({ where: { orders: { store_id: w.store_id } } })).toBe(0);
      await quickClose(w, choice, [pick(w, 0, 0, 2)]);
      expect(await routeStatus(w)).toBe('closed');
      expect(count(await statuses(w), 'sold')).toBe(2);
      await expectMatch(w, 8);
    });
  });

  it.each(['normal', 'rápido'])(
    'cierre %s: caja, cartera y avisos contables son los mismos con o sin serial',
    async (mode) => {
      const outcome = async (kind: Line) => {
        const w = await world({ lines: [kind, kind], route: 'draft' });
        const first = kind === 'serial' ? { serial_number_ids: [w.pool[0]] } : {};
        await dispatch(w, kind === 'serial' ? [pick(w, 0, 0), pick(w, 1, 3)] : undefined);
        if (mode === 'normal') {
          await settle(w, 0, oneBack(w, 0, first));
          await settle(w, 1);
          await close(w, 5000);
        } else {
          await quickClose(w, [
            {
              items: [
                { dispatch_note_item_id: w.stops[0].line_id, undelivered_quantity: 1, ...first },
              ],
            },
            {},
          ]);
        }
        return money(w);
      };
      const plain = await outcome('plain');
      expect(plain.route[0]).toBe('closed');
      expect(plain.events.length).toBeGreaterThan(3);
      expect(await outcome('serial')).toEqual(plain);
    },
  );
});
