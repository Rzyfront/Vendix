import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { AccountsReceivableService } from '../../accounts-receivable/accounts-receivable.service';
import { ArEventsListener } from '../../accounts-receivable/listeners/ar-events.listener';
import { CommissionCalculatorService } from '../../commissions/services/commission-calculator.service';
import { CommissionEventsListener } from '../../commissions/services/commission-events.listener';
import { NotificationsEventsListener } from '../../notifications/notifications-events.listener';
import { DispatchNoteFlowService } from '../../dispatch-notes/dispatch-note-flow/dispatch-note-flow.service';
import { DispatchFulfillmentListener } from '../../dispatch-notes/listeners/dispatch-fulfillment.listener';
import { DispatchNoteEventsListener } from '../../dispatch-notes/listeners/dispatch-note-events.listener';
import { DispatchNumberGenerator } from '../../dispatch-notes/utils/dispatch-number-generator';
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
import type { QuickCloseStopDto } from '../dto/quick-close.dto';
import { CashSettlementService } from './cash-settlement.service';
import { RouteEffectsJob } from './route-effects.job';
import { RouteFlowService } from './route-flow.service';

/**
 * QUI-1376 — como encargado de despacho, quiero que cerrar la ruta por el
 * camino rápido o parada por parada deje exactamente lo mismo.
 *
 * Corren de verdad la liquidación, el pago de la orden, la salida y el
 * reingreso de inventario, la caja y el estado de la orden. De contabilidad se
 * compara el evento que recibe.
 */
describeDestructiveE2E('Cierre rápido de ruta contra Postgres real (QUI-1376)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let organizationId: number;
  let userId: number;
  let customerId: number;
  let agentId: number;
  let sequence = 0;

  const events = new EventEmitter2();
  /** Listeners en curso: el camino detallado no los espera, la prueba sí. */
  let running: Promise<unknown>[] = [];
  let emitted: Array<{ name: string; payload: any }> = [];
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
  const orderFlow = new OrderFlowService(
    prisma,
    events,
    { getSettings: async () => ({}) } as any,
    { assertSessionForSales: async () => undefined } as any,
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
  const numbers = new DispatchNumberGenerator(prisma);
  const noteFlow = new DispatchNoteFlowService(
    prisma,
    events,
    {} as any,
    {} as any,
    orderFlow,
  );
  const cash = new CashSettlementService(prisma, events, {
    assertSessionForSales: async () => undefined,
  } as any);
  const routes = new RouteFlowService(
    prisma,
    events,
    cash,
    {} as any,
    orderFlow,
    noteFlow,
    numbers,
  );
  const payments = new PaymentFromDispatchRouteListener(orderFlow, runner);
  const notes = new DispatchNoteEventsListener(
    prisma, stock, commit, undefined, events, undefined, orderFlow, runner, validator,
  );
  const fulfillment = new DispatchFulfillmentListener(prisma, events);
  on('payment.received', (e) => payments.handlePaymentReceived(e));
  on('dispatch_note.delivered', (e) => notes.handleDelivered(e));
  on('dispatch_note.delivered', (e) => fulfillment.handleFulfillmentChange(e));
  on('dispatch_note.received', (e) => notes.handleReceived(e));
  const commissions = new CommissionEventsListener(
    new CommissionCalculatorService(prisma),
    events,
  );
  const receivables = new ArEventsListener(
    new AccountsReceivableService(prisma, events, {} as any, {} as any),
    prisma,
  );
  const bell = new NotificationsEventsListener(
    {
      createAndBroadcast: (store_id: number, type: any, title: string, body: string, data: any) =>
        db.notifications.create({ data: { store_id, type, title, body, data } }),
    } as any,
    globalPrisma,
    {} as any,
    {} as any,
    {} as any,
    events,
    {} as any,
  );
  on('payment.received', (e) => commissions.handlePaymentReceived(e));
  on('payment.received', (e) => bell.handlePaymentReceived(e));
  on('installment_payment.received', (e) => receivables.handleInstallmentPaymentReceived(e));
  on('installment_payment.received', (e) => bell.handleInstallmentPaymentReceived(e));
  events.onAny((name, payload) => {
    emitted.push({ name: String(name), payload });
  });

  type NoteSeed = {
    /** Líneas `[unidades, precio unitario]`. */
    lines: Array<[number, number]>;
    /** Remisiones con la misma llave son de la misma orden. */
    order: string;
    /** Desde qué producto empiezan las líneas. El empate remisión ↔ línea de
     * orden va por producto: dos líneas del mismo no tienen orden estable. */
    product?: number;
    /** Pagado antes de la ruta (por orden; cuenta el de la primera). */
    paid?: number;
    /** A crédito por cuotas, o libre (se cobra completo al entregar). */
    credit?: boolean | 'free';
    /** Lo que falta se paga con datáfono al entregar: pago pendiente, saldo 0. */
    terminal?: boolean;
    agent?: boolean;
  };
  type Shop = {
    storeId: number;
    routeId: number;
    sessionId: number;
    stopIds: number[];
    itemIds: number[][];
    orderIds: number[];
  };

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

  /** Tienda propia, con su caja abierta y una ruta en la calle. */
  async function openRoute(seeds: NoteSeed[], settings: object = {}): Promise<Shop> {
    sequence += 1;
    const tag = `${run}-${sequence}`;
    const store = await db.stores.create({
      data: {
        name: `Ruta ${tag}`,
        slug: `ruta-${tag}`,
        organization_id: organizationId,
        store_settings: { create: { settings } },
      },
    });
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId,
        store_id: store.id,
        name: 'Principal',
        code: `RT-${tag}`,
        is_default: true,
      },
    });
    await db.stores.update({
      where: { id: store.id },
      data: { default_location_id: location.id },
    });
    // Uno tras otro: la comparación los empareja por orden de creación.
    const products: Array<{ id: number; name: string }> = [];
    for (const n of [1, 2]) {
      products.push(
        await db.products.create({
          data: {
            store_id: store.id,
            name: `Producto ${n}`,
            slug: `producto-${n}-${tag}`,
            base_price: 1000,
            cost_price: 600,
            track_inventory: true,
            stock_quantity: 1000,
            stock_levels: {
              create: {
                location_id: location.id,
                quantity_on_hand: 1000,
                quantity_available: 1000,
              },
            },
          },
        }),
      );
    }
    const register = await db.cash_registers.create({
      data: { store_id: store.id, name: 'Caja', code: `C-${tag}` },
    });
    const session = await db.cash_register_sessions.create({
      data: {
        cash_register_id: register.id,
        store_id: store.id,
        opened_by: userId,
        opening_amount: 0,
      },
    });
    const shop: Shop = {
      storeId: store.id,
      routeId: 0,
      sessionId: session.id,
      stopIds: [],
      itemIds: [],
      orderIds: [],
    };

    const orders = new Map<string, { id: number; items: Array<{ id: number }> }>();
    for (const key of new Set(seeds.map((s) => s.order))) {
      const own = seeds.filter((s) => s.order === key);
      const lines = own.flatMap((s) =>
        s.lines.map((l, i) => ({ l, product: products[(s.product ?? 0) + i] })),
      );
      const total = lines.reduce((a, { l }) => a + l[0] * l[1], 0);
      const paid = own[0].paid ?? 0;
      const order = await db.orders.create({
        data: {
          store_id: store.id,
          order_number: `OV-${tag}-${key}`,
          customer_id: own[0].agent ? agentId : customerId,
          state: 'shipped',
          channel: 'pos',
          delivery_type: 'home_delivery',
          subtotal_amount: total,
          grand_total: total,
          total_paid: paid,
          remaining_balance: own[0].terminal ? 0 : total - paid,
          ...(own[0].credit ? {
                payment_form: '2',
                credit_type: own[0].credit === 'free' ? 'free' : 'installments',
              } : {}),
          order_items: {
            create: lines.map(({ l, product }) => ({
              product_id: product.id,
              product_name: product.name,
              quantity: l[0],
              unit_price: l[1],
              total_price: l[0] * l[1],
            })),
          },
          ...(own[0].credit && own[0].credit !== 'free'
            ? {
                order_installments: {
                  create: [1, 2].map((n) => ({
                    installment_number: n,
                    amount: total / 2,
                    capital_amount: total / 2,
                    remaining_balance: total / 2,
                    due_date: new Date('2027-01-15'),
                  })),
                },
              }
            : {}),
        },
        include: { order_items: { orderBy: { id: 'asc' } } },
      });
      if (paid > 0) {
        await db.payments.create({
          data: { order_id: order.id, amount: paid, currency: 'COP', state: 'succeeded' },
        });
      }
      if (own[0].terminal) {
        const system = await db.system_payment_methods.upsert({
          where: { name: `voucher-${run}` },
          update: {},
          create: {
            name: `voucher-${run}`,
            display_name: 'Datáfono',
            type: 'voucher',
            provider: 'manual',
          },
        });
        const key = { store_id: store.id, system_payment_method_id: system.id };
        const method = await db.store_payment_methods.upsert({
          where: { store_id_system_payment_method_id: key },
          update: {},
          create: key,
        });
        await db.payments.create({
          data: {
            order_id: order.id,
            amount: total - paid,
            currency: 'COP',
            state: 'pending',
            store_payment_method_id: method.id,
          },
        });
      }
      for (const item of order.order_items) {
        await asStaff(shop, () =>
          stock.reserveStock(
            item.product_id!, undefined, location.id, item.quantity, 'order', order.id,
            userId, false,
          ),
        );
      }
      orders.set(key, { id: order.id, items: [...order.order_items] });
      shop.orderIds.push(order.id);
    }

    const route = await db.dispatch_routes.create({
      data: {
        store_id: store.id,
        route_number: `PLN-${tag}`,
        status: 'dispatched',
        planned_date: new Date('2026-12-24'),
        driver_user_id: userId,
      },
    });
    shop.routeId = route.id;
    for (const [i, seed] of seeds.entries()) {
      const order = orders.get(seed.order)!;
      const total = seed.lines.reduce((a, l) => a + l[0] * l[1], 0);
      const note = await db.dispatch_notes.create({
        data: {
          store_id: store.id,
          dispatch_number: `RM-${tag}-${i + 1}`,
          status: 'confirmed',
          confirmed_at: new Date(),
          customer_id: seed.agent ? agentId : customerId,
          customer_name: 'Cliente',
          order_id: order.id,
          dispatch_location_id: location.id,
          needs_collection: true,
          subtotal_amount: total,
          grand_total: total,
          dispatch_note_items: {
            create: seed.lines.map((l, j) => ({
              product_id: products[(seed.product ?? 0) + j].id,
              location_id: location.id,
              ordered_quantity: l[0],
              dispatched_quantity: l[0],
              unit_price: l[1],
              total_price: l[0] * l[1],
              sales_order_item_id: order.items.shift()!.id,
            })),
          },
        },
        include: { dispatch_note_items: { orderBy: { id: 'asc' } } },
      });
      const stop = await db.dispatch_route_stops.create({
        data: { route_id: route.id, dispatch_note_id: note.id, stop_sequence: i + 1 },
      });
      shop.stopIds.push(stop.id);
      shop.itemIds.push(note.dispatch_note_items.map((it) => it.id));
    }
    return shop;
  }

  /** Quita lo que siempre cambia entre dos tiendas: ids, números y horas. */
  const comparable = (value: any): any => {
    if (value == null || typeof value === 'boolean') return value;
    if (value instanceof Date) return 'fecha';
    if (Array.isArray(value)) return value.map(comparable);
    if (typeof value === 'object') {
      if (typeof value.toFixed === 'function') return Number(value).toFixed(2);
      return Object.fromEntries(
        Object.entries(value)
          // La nota de efectos es interna: dice lo mismo por otro camino.
          .filter(([k]) => !/^effects$|^id$|_id$|_ids$|_number$|^correlation_key$/.test(k))
          .map(([k, v]) => [k, comparable(v)]),
      );
    }
    if (typeof value === 'number') return value.toFixed(2);
    // Los textos llevan ids y horas embebidos; se compara lo demás.
    return String(value).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z|\d+/g, '#');
  };
  const sorted = (rows: any[]) =>
    rows
      .map(comparable)
      .map((r) => JSON.stringify(r))
      .sort();

  /** Todas las filas que toca cerrar una ruta, sin lo que cambia siempre. */
  async function snapshot(shop: Shop) {
    const byStore = { where: { store_id: shop.storeId }, orderBy: { id: 'asc' as const } };
    const stopWhere = { where: { route_id: shop.routeId }, orderBy: { stop_sequence: 'asc' as const } };
    const product = { products: { store_id: shop.storeId } };
    const orderWhere = { order_id: { in: shop.orderIds } };
    return {
      route: comparable(await db.dispatch_routes.findUniqueOrThrow({ where: { id: shop.routeId } })),
      stops: comparable(
        await db.dispatch_route_stops.findMany({
          ...stopWhere,
          include: {
            return_dispatch_note: {
              include: { dispatch_note_items: { orderBy: { id: 'asc' } } },
            },
          },
        }),
      ),
      history: sorted(
        await db.dispatch_route_stop_history.findMany({
          where: { stop: { route_id: shop.routeId } },
        }),
      ),
      notes: comparable(
        await db.dispatch_notes.findMany({
          ...byStore,
          include: { dispatch_note_items: { orderBy: { id: 'asc' } } },
        }),
      ),
      orders: comparable(
        await db.orders.findMany({
          ...byStore,
          include: { order_items: { orderBy: { id: 'asc' } }, order_installments: true },
        }),
      ),
      payments: sorted(await db.payments.findMany({ where: orderWhere })),
      order_events: sorted(
        (await db.order_events.findMany({ where: orderWhere })).map((e) =>
          e.event_type === 'balance_adjusted'
            ? // Con dos remisiones de una orden el saldo intermedio depende de
              // cuándo entra el pago de la anterior; el ajuste es el mismo.
              { type: e.event_type, amount: e.amount }
            : e,
        ),
      ),
      refunds: sorted(await db.refunds.findMany({ where: orderWhere })),
      withholdings: sorted(
        await db.withholding_calculations.findMany({ where: { store_id: shop.storeId } }),
      ),
      stock: comparable(await db.stock_levels.findMany({ where: product, orderBy: { id: 'asc' } })),
      reservations: sorted(await db.stock_reservations.findMany({ where: product })),
      movements: sorted(await db.inventory_movements.findMany({ where: product })),
      cash: sorted(
        await db.cash_register_movements.findMany({ where: { store_id: shop.storeId } }),
      ),
    };
  }

  /** Lo que reciben contabilidad, cartera, comisiones y avisos. */
  const eventsSeen = () =>
    sorted(
      emitted
        .filter((e) => e.name !== 'dispatch_route.carrier_route_updated')
        .map(({ name, payload: { defer_order_reconcile: _, ...payload } }) => ({
          name,
          ...payload,
        })),
    );

  type Decision = Omit<QuickCloseStopDto, 'stop_id' | 'items'> & {
    /** Unidades que volvieron, por línea. */
    back?: number[];
  };

  const toChoices = (shop: Shop, decisions: Record<number, Decision>): QuickCloseStopDto[] =>
    Object.entries(decisions).map(([index, { back, ...rest }]) => ({
      ...rest,
      stop_id: shop.stopIds[Number(index)],
      ...(back
        ? {
            items: back.map((undelivered_quantity, j) => ({
              dispatch_note_item_id: shop.itemIds[Number(index)][j],
              undelivered_quantity,
            })),
          }
        : {}),
    }));

  async function closeFast(
    shop: Shop,
    decisions: Record<number, Decision>,
    difference = 0,
  ) {
    const stops = toChoices(shop, decisions);
    return asStaff(shop, async () => {
      const preview = await routes.previewQuickClose(shop.routeId, { stops });
      expect(preview.stops.filter((s) => s.error)).toEqual([]);
      const result = await routes.quickClose(shop.routeId, {
        stops,
        preview_token: preview.token,
        received_total: preview.summary.expected_total + difference,
        difference_reason: difference ? 'Billete roto' : undefined,
        cash_register_session_id: shop.sessionId,
      });
      return { preview, result };
    });
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Rutas ${run}`,
        slug: `rutas-${run}`,
        email: `rutas-${run}@example.com`,
        tax_id: `RT${run}`,
        state: 'active',
      },
    });
    organizationId = org.id;
    const person = (name: string, extra: object = {}) =>
      db.users.create({
        data: {
          username: `${name}-${run}`,
          email: `${name}-${run}@example.com`,
          password: 'x',
          first_name: name,
          last_name: 'Prueba',
          organization_id: org.id,
          ...extra,
        },
      });
    userId = (await person('despacho')).id;
    customerId = (await person('cliente')).id;
    agentId = (await person('retenedor', { is_withholding_agent: true })).id;
    await db.withholding_concepts.create({
      data: {
        organization_id: org.id,
        code: `RF-${run}`,
        name: 'Retefuente',
        rate: 0.025,
        applies_to: 'purchase',
        withholding_type: 'retefuente',
      },
    });
  });

  beforeEach(() => {
    emitted = [];
    running = [];
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  const SEEDS: NoteSeed[] = [
    { order: 'a', lines: [[2, 10_000]] }, // 0 efectivo
    { order: 'b', lines: [[1, 33_333]] }, // 1 transferencia
    { order: 'c', lines: [[5, 7_001], [1, 4_000]] }, // 2 vuelven 2 de 5
    { order: 'd', lines: [[1, 50_000]], paid: 50_000 }, // 3 ya pagada
    { order: 'e', lines: [[3, 9_000]], paid: 27_000 }, // 4 ya pagada, vuelve 1
    { order: 'f', lines: [[4, 25_000]], credit: true }, // 5 cuotas, abona 30.000
    { order: 'g', lines: [[1, 12_000]] }, // 6 no se entregó
    { order: 'h', lines: [[1, 15_000]] }, // 7 rechazada
    { order: 'i', lines: [[1, 10_000]], paid: 8_000 }, // 8 misma orden, con abono
    { order: 'i', lines: [[4, 2_500]], product: 1 }, // 9 misma orden, vuelve 1
    { order: 'j', lines: [[1, 40_000]], agent: true }, // 10 retiene 1.000
    { order: 'k', lines: [[2, 6_000]] }, // 11 liquidada antes por el detallado
    { order: 'l', lines: [[1, 5_000]], paid: 10_000 }, // 12 pagada, dos remisiones
    { order: 'l', lines: [[1, 5_000]], product: 1 }, // 13
    { order: 'm', lines: [[1, 8_000]] }, // 14 datáfono
    { order: 'n', lines: [[1, 30_000]], paid: 20_000, agent: true }, // 15 retiene 1.000 en cada
    { order: 'n', lines: [[1, 30_000]], product: 1, agent: true }, // 16 remisión, con abono
    { order: 'o', lines: [[1, 30_000]], paid: 29_000, agent: true }, // 17 solo falta la retención
  ];
  const DECISIONS: Record<number, Decision> = {
    1: { action: 'deliver', payment_method: 'transfer' },
    2: { action: 'deliver', back: [2, 0] },
    4: { action: 'deliver', back: [1] },
    5: { action: 'deliver', collected_amount: 30_000 },
    6: { action: 'release' },
    7: { action: 'reject' },
    9: { action: 'deliver', back: [1] },
    10: { action: 'deliver', withholding_breakdown: { retefuente: 1_000 } },
    14: { action: 'deliver', payment_method: 'card' },
    15: { action: 'deliver', withholding_breakdown: { retefuente: 1_000 } },
    16: { action: 'deliver', withholding_breakdown: { retefuente: 1_000 } },
    17: { action: 'deliver', withholding_breakdown: { retefuente: 1_000 } },
  };

  const settleFirst = async (shop: Shop) => {
    await asStaff(shop, () =>
      routes.settleStop(shop.routeId, shop.stopIds[11], {
        result: 'delivered',
        collected_amount: 12_000,
        change_amount: 0,
        payment_method: 'cash',
      }),
    );
    await drain();
  };

  /** Los mismos datos, como los manda la pantalla de cada parada. */
  async function closeDetailed(shop: Shop, declared_cash: number, notes?: string) {
    const settle = async (index: number, dto: any) => {
      await asStaff(shop, () =>
        routes.settleStop(shop.routeId, shop.stopIds[index], { change_amount: 0, ...dto }),
      );
      await drain();
    };
    const cashOf = (amount: number) => ({
      result: 'delivered',
      collected_amount: amount,
      payment_method: 'cash',
    });
    const prepaid = { result: 'delivered', collected_amount: 0, payment_method: 'prepaid' };
    const back = (index: number, line: number, qty: number) => [
      {
        dispatch_note_item_id: shop.itemIds[index][line],
        undelivered_quantity: qty,
        reason: 'rejected_by_customer',
        disposition: 'restock',
      },
    ];
    await settle(0, cashOf(20_000));
    await settle(1, { ...cashOf(33_333), payment_method: 'transfer' });
    await settle(2, {
      ...cashOf(39_005 - 14_002),
      result: 'partial',
      partial_items: back(2, 0, 2),
      partial_collection_mode: 'delivered_only',
    });
    await settle(3, prepaid);
    await settle(4, {
      ...prepaid,
      result: 'partial',
      partial_items: back(4, 0, 1),
      partial_collection_mode: 'full',
    });
    await settle(5, cashOf(30_000));
    await asStaff(shop, () =>
      routes.releaseStop(shop.routeId, shop.stopIds[6], {
        reason: 'Cierre rápido: no se entregó, queda para otra ruta',
      }),
    );
    await settle(7, {
      ...cashOf(0),
      result: 'rejected',
      reason: 'Cierre rápido: el cliente la rechazó',
    });
    // Orden de 20.000 con abono de 8.000: la primera cobra 10.000, quedan
    // 2.000; la segunda devuelve 2.500, así que ya no se debe nada.
    await settle(8, cashOf(10_000));
    await settle(9, {
      ...cashOf(0),
      result: 'partial',
      partial_items: back(9, 0, 1),
      partial_collection_mode: 'delivered_only',
    });
    await settle(10, {
      ...cashOf(39_000),
      withholding_amount: 1_000,
      withholding_breakdown: { retefuente: 1_000 },
    });
    await settle(12, prepaid);
    await settle(13, prepaid);
    await settle(14, { ...cashOf(8_000), payment_method: 'card' });
    // Orden de 60.000 con abono de 20.000: 29.000 + 1.000 retenidos y quedan
    // 10.000 para la segunda, que trae 9.000.
    const withheld = { withholding_amount: 1_000, withholding_breakdown: { retefuente: 1_000 } };
    await settle(15, { ...cashOf(29_000), ...withheld });
    await settle(16, { ...cashOf(9_000), ...withheld });
    await settle(17, { ...cashOf(0), ...withheld });
    await asStaff(shop, () =>
      routes.close(shop.routeId, {
        declared_cash,
        notes,
        cash_register_session_id: shop.sessionId,
      }),
    );
    await drain();
  }

  it.each([
    ['la orden avanza al cerrar', {}],
    ['la orden avanza en cada parada', { dispatch: { order_state_update_mode: 'live' } }],
  ])('los dos caminos dejan las mismas filas y avisos: %s', async (_name, settings) => {
    const detailed = await openRoute(SEEDS, settings);
    await settleFirst(detailed);
    await closeDetailed(detailed, 172_003, 'Faltante: Billete roto');
    const detailedRows = await snapshot(detailed);
    const detailedEvents = eventsSeen();

    emitted = [];
    const fast = await openRoute(SEEDS, settings);
    await settleFirst(fast);
    // Rechazar una remisión ya pagada también avisa el dinero por devolver.
    const paidRejected = await asStaff(fast, () =>
      routes.previewQuickClose(fast.routeId, {
        stops: toChoices(fast, { 3: { action: 'reject' }, 6: { action: 'release' } }),
      }),
    );
    expect(paidRejected.summary.refund_due_total).toBe(50_000);
    const { preview } = await closeFast(fast, DECISIONS, -2_000);
    await drain();

    expect(preview.summary).toMatchObject({
      stops_count: 18,
      delivered_count: 16,
      removed_count: 2,
      expected_cash: 174_003,
      expected_total: 215_336,
      refund_due_total: 9_500,
      withholding_total: 4_000,
    });
    expect(await snapshot(fast)).toEqual(detailedRows);
    expect(eventsSeen()).toEqual(detailedEvents);
    // La comparación ignora los ids: lo devuelto debe saber su línea de la orden.
    const returned = await db.dispatch_note_items.findMany({
      where: { dispatch_note: { store_id: fast.storeId, subtype: 'customer_return' } },
    });
    expect(returned).toHaveLength(3);
    expect(returned.every((line) => line.sales_order_item_id != null)).toBe(true);

    // Que las dos salgan iguales no sirve si las dos salen mal.
    const [a, c] = await Promise.all(
      [fast.orderIds[0], fast.orderIds[2]].map((id) => db.orders.findUniqueOrThrow({ where: { id } })),
    );
    expect(a).toMatchObject({ state: 'finished' });
    expect(Number(a.remaining_balance)).toBe(0);
    expect(c).toMatchObject({ state: 'finished' });
    expect(Number(c.total_paid)).toBe(25_003);
    // Lo que la ruta metió en caja es lo que la orden registró: 38.000, no 39.000.
    const withheldOrders = await db.orders.findMany({
      where: { store_id: fast.storeId, customer_id: agentId },
      orderBy: { id: 'asc' },
      include: { payments: { orderBy: { id: 'asc' } } },
    });
    expect(
      withheldOrders.map((o) => [
        o.state,
        Number(o.remaining_balance),
        o.payments.map((p) => [Number(p.amount), Number(p.withheld_amount ?? 0)]),
      ]),
    ).toEqual([
      ['finished', 0, [[39_000, 1_000]]],
      ['finished', 0, [[20_000, 0], [29_000, 1_000], [9_000, 1_000]]],
      ['finished', 0, [[29_000, 0], [0, 1_000]]],
    ]);
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: fast.routeId } });
    expect(Number(route.cash_variance)).toBe(-2_000);
  });

  /** Orden de 20.000 con abono de 2.000 en dos remisiones; de la segunda vuelve 1. */
  const SHARED: NoteSeed[] = [
    { order: 'a', lines: [[1, 10_000]], paid: 2_000 },
    { order: 'a', lines: [[4, 2_500]], product: 1 },
  ];

  it('la planilla leída con IA deja lo mismo que el cierre rápido', async () => {
    const read = await openRoute(SHARED);
    const cash = { change_amount: 0, payment_method: 'cash' as const };
    const settle = (second: number) =>
      asStaff(read, () =>
        routes.settleStopsAtomically(read.routeId, [
          {
            kind: 'settle',
            stop_id: read.stopIds[0],
            dto: { ...cash, result: 'delivered', collected_amount: 10_000 },
          },
          {
            kind: 'settle',
            stop_id: read.stopIds[1],
            dto: {
              ...cash,
              result: 'partial',
              collected_amount: second,
              partial_collection_mode: 'delivered_only',
              partial_items: [
                {
                  dispatch_note_item_id: read.itemIds[1][0],
                  undelivered_quantity: 1,
                  reason: 'rejected_by_customer',
                  disposition: 'restock',
                },
              ],
            },
          },
        ]),
      );
    // Quedan 8.000 y vuelven 2.500: cobrar los 7.500 completos es de más.
    await expect(settle(7_500)).rejects.toMatchObject({
      errorCode: 'DISPATCH_ROUTE_BATCH_INVALID',
    });
    await settle(5_500);
    await drain();
    await asStaff(read, () =>
      routes.close(read.routeId, {
        declared_cash: 15_500,
        cash_register_session_id: read.sessionId,
      }),
    );
    await drain();

    const fast = await openRoute(SHARED);
    const { preview } = await closeFast(fast, { 1: { action: 'deliver', back: [1] } });
    await drain();
    expect(preview.summary.expected_total).toBe(15_500);
    expect(await snapshot(fast)).toEqual(await snapshot(read));
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: read.routeId } });
    expect([Number(route.total_to_collect), Number(route.cash_variance)]).toEqual([15_500, 0]);
  });

  it('dos equipos a la vez: cierra uno y nada se duplica', async () => {
    const shop = await openRoute([
      { order: 'a', lines: [[2, 10_000]] },
      { order: 'b', lines: [[5, 1_000]] },
    ]);
    const stops = toChoices(shop, { 1: { action: 'deliver', back: [2] } });
    const [one, two] = await asStaff(shop, async () => {
      const { token, summary } = await routes.previewQuickClose(shop.routeId, { stops });
      const confirm = () =>
        routes.quickClose(shop.routeId, {
          stops,
          preview_token: token,
          received_total: summary.expected_total,
          cash_register_session_id: shop.sessionId,
        });
      return Promise.all([confirm(), confirm()]);
    });
    await drain();
    expect([one.already_closed, two.already_closed].sort()).toEqual([false, true]);
    // Y otra vez, ya cerrada (la respuesta se perdió y la pantalla reintenta).
    const again = await asStaff(shop, () =>
      routes.quickClose(shop.routeId, {
        stops,
        preview_token: 'cualquiera',
        received_total: 0,
        cash_register_session_id: shop.sessionId,
      }),
    );
    expect(again.already_closed).toBe(true);

    expect(await db.payments.count({ where: { order_id: { in: shop.orderIds } } })).toBe(2);
    expect(
      await db.dispatch_notes.count({
        where: { store_id: shop.storeId, subtype: 'customer_return' },
      }),
    ).toBe(1);
    const cashIn = await db.cash_register_movements.findMany({
      where: { store_id: shop.storeId },
    });
    expect(cashIn.map((m) => Number(m.amount))).toEqual([23_000]);
    const levels = await db.stock_levels.findMany({
      where: { products: { store_id: shop.storeId } },
      orderBy: { id: 'asc' },
    });
    // Salen 2 + 5 y vuelven 2.
    expect(levels[0].quantity_on_hand).toBe(995);
  });

  it('si una remisión falla no queda nada a medias y dice cuál', async () => {
    const shop = await openRoute([
      { order: 'a', lines: [[2, 10_000]] },
      { order: 'b', lines: [[5, 1_000]] },
    ]);
    const before = await snapshot(shop);
    emitted = [];
    const spy = jest
      .spyOn(numbers, 'generateNextNumber')
      .mockRejectedValueOnce(new Error('sin número'));
    await expect(
      closeFast(shop, { 1: { action: 'deliver', back: [2] } }),
    ).rejects.toMatchObject({
      errorCode: 'DISPATCH_ROUTE_QUICK_CLOSE_FAILED',
      message: expect.stringMatching(/RM-\S+-2 \(Cliente\)/),
    });
    spy.mockRestore();
    expect(await snapshot(shop)).toEqual(before);
    expect(emitted).toEqual([]);
  });

  it('si entra un pago después de revisar la tabla, no cobra dos veces', async () => {
    const shop = await openRoute([{ order: 'a', lines: [[2, 10_000]] }]);
    const { token } = await asStaff(shop, () => routes.previewQuickClose(shop.routeId, {}));
    await db.orders.update({
      where: { id: shop.orderIds[0] },
      data: { total_paid: 20_000, remaining_balance: 0 },
    });
    await expect(
      asStaff(shop, () =>
        routes.quickClose(shop.routeId, {
          preview_token: token,
          received_total: 20_000,
          cash_register_session_id: shop.sessionId,
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_QUICK_CLOSE_STALE' });
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: shop.routeId } });
    expect(route.status).toBe('dispatched');
  });

  it('una remisión sacada queda libre para otra ruta y no se cobra', async () => {
    const shop = await openRoute([
      { order: 'a', lines: [[1, 10_000]] },
      { order: 'b', lines: [[1, 5_000]] },
    ]);
    await closeFast(shop, { 1: { action: 'release' } });
    await drain();
    const out = await db.dispatch_route_stops.findUniqueOrThrow({
      where: { id: shop.stopIds[1] },
      include: { dispatch_note: true },
    });
    expect(out.status).toBe('released');
    expect(out.dispatch_note.status).toBe('confirmed');
    expect(await db.payments.count({ where: { order_id: shop.orderIds[1] } })).toBe(0);
  });

  it('una parcial registrada antes aparece con lo que ya volvió', async () => {
    const shop = await openRoute([
      { order: 'a', lines: [[5, 1_000]] },
      { order: 'b', lines: [[1, 5_000]] },
    ]);
    await asStaff(shop, () =>
      routes.settleStop(shop.routeId, shop.stopIds[0], {
        result: 'partial',
        collected_amount: 3_000,
        change_amount: 0,
        payment_method: 'cash',
        partial_collection_mode: 'delivered_only',
        partial_items: [
          {
            dispatch_note_item_id: shop.itemIds[0][0],
            undelivered_quantity: 2,
            reason: 'rejected_by_customer',
            disposition: 'restock',
          },
        ],
      }),
    );
    await drain();
    const { preview } = await closeFast(shop, {});
    await drain();
    expect(preview.stops[0]).toMatchObject({
      source: 'registered',
      delivered_amount: 3_000,
      collected_amount: 3_000,
      items: [{ delivered_quantity: 3, undelivered_quantity: 2, undelivered_amount: 2_000 }],
    });
    expect(preview.summary).toMatchObject({
      items_delivered: 4,
      items_returned: 2,
      expected_total: 8_000,
    });
  });

  it('una parada cobrada antes en partes no deja un faltante falso', async () => {
    const shop = await openRoute([
      { order: 'a', lines: [[5, 1_000]] },
      { order: 'b', lines: [[1, 5_000]] },
    ]);
    await asStaff(shop, () =>
      routes.settleStop(shop.routeId, shop.stopIds[0], {
        result: 'delivered',
        collected_amount: 5_000,
        change_amount: 0,
        payment_method: 'cash',
        payment_breakdown: { cash: 2_000, transfer: 3_000 },
      }),
    );
    await drain();
    const { preview } = await closeFast(shop, {});
    await drain();
    expect(preview.summary).toMatchObject({ expected_total: 10_000, expected_cash: 7_000 });
    const route = await db.dispatch_routes.findUniqueOrThrow({ where: { id: shop.routeId } });
    expect(Number(route.declared_cash)).toBe(7_000);
    expect(Number(route.cash_variance)).toBe(0);
  });

  describe('dinero por devolver', () => {
    const money = async (shop: Shop, decisions: Record<number, Decision>) => {
      const { stops, summary } = await asStaff(shop, () =>
        routes.previewQuickClose(shop.routeId, { stops: toChoices(shop, decisions) }),
      );
      expect(stops.filter((s) => s.error)).toEqual([]);
      expect(summary.refund_due_total).toBe(stops.reduce((a, s) => a + s.refund_due, 0));
      return stops.map((s) => [s.refund_due, s.credit_undiscounted]);
    };

    it('a crédito avisa igual que de contado lo que el cliente ya pagó', async () => {
      const lines: Array<[number, number]> = [[2, 50]];
      const shop = await openRoute([
        { order: 'a', lines, paid: 100 }, // de contado, pagada
        { order: 'b', lines, paid: 100, credit: true }, // a crédito, pagada
        { order: 'c', lines, paid: 100, credit: true }, // pagada y rechazada
        { order: 'd', lines, paid: 70, credit: true }, // con abono: debe 30
        { order: 'e', lines, credit: true }, // sin abono
        { order: 'f', lines, paid: 40, credit: 'free' }, // libre: se cobran 60
      ]);
      const back: Decision = { action: 'deliver', back: [1] };
      const unpaid: Decision = { ...back, collected_amount: 0 };
      expect(
        await money(shop, { 0: back, 1: back, 2: { action: 'reject' }, 3: unpaid, 4: unpaid, 5: back }),
      ).toEqual([
        [50, 0],
        [50, 0],
        [100, 0],
        [20, 30],
        [0, 50],
        [50, 0],
      ]);
    });

    it('con datáfono pendiente dice cuánto cobrar y baja ese pago por lo que volvió', async () => {
      const lines: Array<[number, number]> = [[5, 20_000]];
      const shop = await openRoute([
        { order: 'a', lines, terminal: true }, // vuelven 2 de 5
        { order: 'b', lines, terminal: true }, // completa
        { order: 'c', lines, terminal: true }, // rechazada
        { order: 'd', lines, terminal: true, paid: 30_000 }, // con abono, vuelven 4
        { order: 'e', lines: [[1, 60_000]], terminal: true, paid: 30_000 }, // rechazada
        { order: 'e', lines: [[1, 40_000]], product: 1 }, // de 40.000 faltan 10.000
        { order: 'f', lines, terminal: true }, // parcial registrada antes
      ]);
      await asStaff(shop, () =>
        routes.settleStop(shop.routeId, shop.stopIds[6], {
          result: 'partial',
          collected_amount: 0,
          change_amount: 0,
          payment_method: 'prepaid',
          partial_collection_mode: 'full',
          partial_items: [
            {
              dispatch_note_item_id: shop.itemIds[6][0],
              undelivered_quantity: 1,
              reason: 'rejected_by_customer',
              disposition: 'restock',
            },
          ],
        }),
      );
      await drain();
      const { preview } = await closeFast(shop, {
        0: { action: 'deliver', back: [2] },
        2: { action: 'reject' },
        3: { action: 'deliver', back: [4] },
        4: { action: 'reject' },
      });
      await drain();
      expect(
        preview.stops.map((s) => [
          s.delivered_amount, s.card_due_amount, s.card_undiscounted, s.refund_due, s.already_paid,
        ]),
      ).toEqual([
        [60_000, 60_000, 0, 0, 0],
        [100_000, 100_000, 0, 0, 0],
        [0, 0, 100_000, 0, 0],
        [20_000, 0, 0, 10_000, 30_000],
        [0, 0, 60_000, 0, 0],
        [40_000, 10_000, 0, 0, 30_000],
        [80_000, 80_000, 0, 0, 0],
      ]);
      expect(preview.summary.expected_total).toBe(0);
      const terminal = async (order: number) =>
        (
          await db.payments.findMany({
            where: {
              order_id: shop.orderIds[order],
              store_payment_method_id: { not: null },
            },
          })
        ).map((p) => [p.state, Number(p.amount)]);
      expect(await terminal(0)).toEqual([['pending', 60_000]]);
      expect(await terminal(1)).toEqual([['pending', 100_000]]);
      // Rechazada: puede volver a salir, así que se sigue debiendo.
      expect(await terminal(2)).toEqual([['pending', 100_000]]);
      // El abono cubre lo entregado: no queda nada por cobrar.
      expect(await terminal(3)).toEqual([['cancelled', 0]]);
      expect(await terminal(5)).toEqual([['pending', 80_000]]);
    });

    /** «Registrar pago» de la orden con datáfono; sin monto, el que se debe. */
    const chargeCard = async (shop: Shop, order_id: number, amount?: number) => {
      const method = await db.store_payment_methods.findFirstOrThrow({
        where: {
          store_id: shop.storeId,
          system_payment_method: { type: 'voucher' },
        },
      });
      const shipping = await db.shipping_methods.create({
        data: { store_id: shop.storeId, name: 'Propio', type: 'own_fleet' },
      });
      await db.orders.update({
        where: { id: order_id },
        data: { shipping_method_id: shipping.id },
      });
      return asStaff(shop, () =>
        orderFlow.payOrder(order_id, {
          store_payment_method_id: method.id,
          payment_type: 'direct',
          ...(amount === undefined ? {} : { amount }),
        } as never),
      );
    };
    const paidOf = async (order_id: number) => {
      const order = await db.orders.findUniqueOrThrow({
        where: { id: order_id },
        include: { payments: true },
      });
      return {
        paid: Number(order.total_paid),
        balance: Number(order.remaining_balance),
        payments: order.payments.map((p) => [p.state, Number(p.amount)]),
      };
    };

    it.each(['rápido', 'detallado'])(
      'cierre %s: con datáfono se cobra y se asienta solo lo entregado',
      async (kind) => {
        const shop = await openRoute([
          { order: 'a', lines: [[5, 20_000]], terminal: true },
        ]);
        const back = { 0: { action: 'deliver' as const, back: [2] } };
        if (kind === 'rápido') await closeFast(shop, back);
        else {
          await asStaff(shop, () =>
            routes.settleStop(shop.routeId, shop.stopIds[0], {
              result: 'partial',
              collected_amount: 0,
              change_amount: 0,
              payment_method: 'prepaid',
              partial_items: [
                {
                  dispatch_note_item_id: shop.itemIds[0][0],
                  undelivered_quantity: 2,
                  reason: 'rejected_by_customer',
                  disposition: 'restock',
                },
              ],
            }),
          );
        }
        await drain();
        emitted.length = 0;
        await chargeCard(shop, shop.orderIds[0]);
        await drain();
        expect(await paidOf(shop.orderIds[0])).toEqual({
          paid: 60_000,
          balance: 0,
          payments: [['succeeded', 60_000]],
        });
        const [sale] = emitted.filter((e) => e.name === 'payment.received');
        expect(Number(sale.payload.amount)).toBe(60_000);
        expect(Number(sale.payload.subtotal_amount)).toBe(60_000);
        // Ya está pagada: no se le puede cobrar lo que volvió.
        await expect(chargeCard(shop, shop.orderIds[0])).rejects.toThrow();
      },
    );

    it('rechazada una de dos remisiones, se registra lo cobrado y queda debiendo la otra', async () => {
      const shop = await openRoute([
        { order: 'a', lines: [[1, 60_000]], terminal: true },
        { order: 'a', lines: [[1, 40_000]], product: 1 },
      ]);
      await closeFast(shop, { 0: { action: 'reject' } });
      await drain();
      await chargeCard(shop, shop.orderIds[0], 40_000);
      await drain();
      expect(await paidOf(shop.orderIds[0])).toEqual({
        paid: 40_000,
        balance: 60_000,
        payments: [['succeeded', 40_000]],
      });
    });

    it('con abono y dos remisiones, rechazar una avisa lo que la otra cobra de más', async () => {
      const seeds: NoteSeed[] = [
        { order: 'a', lines: [[1, 100]], paid: 100 },
        { order: 'a', lines: [[1, 100]], product: 1 },
      ];
      const shop = await openRoute(seeds);
      expect(await money(shop, { 0: { action: 'reject' } })).toEqual([[100, 0], [0, 0]]);
      // La otra queda para después: el abono la cubre y no hay que devolver.
      expect(await money(shop, { 0: { action: 'reject' }, 1: { action: 'release' } })).toEqual([
        [0, 0],
        [0, 0],
      ]);
    });

    it('lo retenido en una parada ya registrada no se avisa como dinero por devolver', async () => {
      const shop = await openRoute([
        { order: 'a', lines: [[2, 15_000]], agent: true },
        { order: 'a', lines: [[2, 15_000]], product: 1, agent: true },
      ]);
      await asStaff(shop, () =>
        routes.settleStop(shop.routeId, shop.stopIds[0], {
          result: 'delivered',
          collected_amount: 29_000,
          change_amount: 0,
          withholding_amount: 1_000,
          withholding_breakdown: { retefuente: 1_000 },
          payment_method: 'cash',
        }),
      );
      await drain();
      const second: Decision = {
        action: 'deliver',
        back: [1],
        withholding_breakdown: { retefuente: 500 },
      };
      expect(await money(shop, { 1: second })).toEqual([[0, 0], [0, 0]]);
    });

    it('lo devuelto antes por el detallado también cuenta, hasta que se devuelve', async () => {
      const shop = await openRoute([
        { order: 'a', lines: [[2, 50]], paid: 100 }, // pagada
        { order: 'b', lines: [[2, 50]], paid: 80 }, // debía 20 y volvieron 50
        { order: 'c', lines: [[2, 50]] }, // cobró solo lo entregado
        { order: 'd', lines: [[2, 50]] }, // cobró todo: se repone después
        { order: 'e', lines: [[1, 10]] },
      ]);
      const settle = async (index: number, collected: number, mode: 'full' | 'delivered_only') => {
        await asStaff(shop, () =>
          routes.settleStop(shop.routeId, shop.stopIds[index], {
            result: 'partial',
            collected_amount: collected,
            change_amount: 0,
            payment_method: index === 0 ? 'prepaid' : 'cash',
            partial_collection_mode: mode,
            partial_items: [
              {
                dispatch_note_item_id: shop.itemIds[index][0],
                undelivered_quantity: 1,
                reason: 'rejected_by_customer',
                disposition: 'restock',
              },
            ],
          }),
        );
        await drain();
      };
      await settle(0, 0, 'full');
      await settle(1, 0, 'delivered_only');
      await settle(2, 50, 'delivered_only');
      await settle(3, 100, 'full');
      expect((await money(shop, {})).map(([refund]) => refund)).toEqual([50, 30, 0, 0, 0]);

      await db.refunds.create({
        data: { order_id: shop.orderIds[0], amount: 50, state: 'completed', requested_at: new Date() },
      });
      expect((await money(shop, {})).map(([refund]) => refund)).toEqual([0, 30, 0, 0, 0]);
    });

    it('QUI-1397: el dinero devuelto sin producto con elección no paga lo que volvió', async () => {
      // Pedido de $100.000 pagado; vuelven $30.000 y se devuelven $20.000 sin producto.
      const due = async (
        order_effect: 'owed' | 'discount' | null,
        note?: 'return' | 'other',
      ): Promise<number> => {
        const shop = await openRoute([
          { order: 'a', lines: [[10, 10_000]], paid: 100_000 },
          { order: 'b', lines: [[1, 10]] },
        ]);
        await asStaff(shop, () =>
          routes.settleStop(shop.routeId, shop.stopIds[0], {
            result: 'partial',
            collected_amount: 0,
            change_amount: 0,
            payment_method: 'prepaid',
            partial_collection_mode: 'full',
            partial_items: [
              {
                dispatch_note_item_id: shop.itemIds[0][0],
                undelivered_quantity: 3,
                reason: 'rejected_by_customer',
                disposition: 'restock',
              },
            ],
          }),
        );
        await drain();
        const order_id = shop.orderIds[0];
        const refund = await db.refunds.create({
          data: {
            order_id,
            amount: 20_000,
            state: 'completed',
            requested_at: new Date(),
            order_effect,
          },
        });
        // Lo que deja la elección en el pedido.
        if (order_effect === 'owed') {
          await db.orders.update({
            where: { id: order_id },
            data: { total_paid: 80_000, remaining_balance: 20_000 },
          });
        }
        if (order_effect === 'discount') {
          await db.orders.update({
            where: { id: order_id },
            data: { grand_total: 80_000, total_paid: 80_000 },
          });
        }
        if (note) {
          const name = `Entidad ${shop.storeId}`;
          const entity = await db.accounting_entities.create({
            data: { organization_id: organizationId, scope: 'ORGANIZATION', name, legal_name: name },
          });
          const credit_note = await db.invoices.create({
            data: {
              organization_id: organizationId,
              accounting_entity_id: entity.id,
              store_id: shop.storeId,
              order_id,
              refund_id: refund.id,
              invoice_number: `NC-${shop.storeId}`,
              invoice_type: 'credit_note',
              issue_date: new Date(),
              total_amount: 30_000,
            },
          });
          const stop = await db.dispatch_route_stops.findUniqueOrThrow({
            where: { id: shop.stopIds[0] },
          });
          if (note === 'return') {
            await db.dispatch_return_resolutions.create({
              data: {
                return_dispatch_note_id: stop.return_dispatch_note_id!,
                decision: 'credit_note',
                credit_note_id: credit_note.id,
              },
            });
          }
        }
        return (await money(shop, {}))[0][0];
      };
      expect(await due(null)).toBe(10_000);
      expect(await due('owed')).toBe(10_000);
      expect(await due('discount')).toBe(30_000);
      // La nota de esa devolución ya incluye el descuento; otra nota, no.
      expect(await due('discount', 'return')).toBe(10_000);
      expect(await due('discount', 'other')).toBe(30_000);
    });
  });

  /**
   * Como encargado de despacho, quiero que un reinicio del servidor justo al
   * cerrar la ruta no deje cobros, inventario ni devoluciones a medias.
   *
   * El corte se simula con una promesa que nunca termina: lo que seguía en ese
   * proceso no llega a correr. La ruta retomada debe quedar igual que otra que
   * cerró sin corte, y un segundo repaso no debe cambiar nada.
   */
  describe('el servidor se reinicia después de guardar el cierre', () => {
    const job = new RouteEffectsJob(globalPrisma, new StoreContextRunner(globalPrisma), routes);
    const MINUTE = 60_000;
    let clock = Date.now();
    const sweep = async () => {
      clock += 16 * MINUTE;
      await job.run(new Date(clock));
      await drain();
    };

    /** Comisión de $100 por recaudo y la cartera de la venta a cuotas. */
    async function openShop() {
      const shop = await openRoute(SEEDS);
      await db.commission_rules.create({
        data: {
          store_id: shop.storeId,
          name: 'Por recaudo',
          rule_type: 'custom',
          conditions: {},
          commission_type: 'fixed',
          value: 100,
        },
      });
      await db.accounts_receivable.create({
        data: {
          store_id: shop.storeId,
          organization_id: organizationId,
          customer_id: customerId,
          source_type: 'credit_sale',
          source_id: shop.orderIds[5],
          original_amount: 100_000,
          balance: 100_000,
          issue_date: new Date('2026-12-24'),
          due_date: new Date('2027-01-24'),
        },
      });
      await settleFirst(shop);
      return shop;
    }

    /** Lo que mira la persona, más comisión, cartera y campana. */
    async function everything(shop: Shop) {
      const store = { where: { store_id: shop.storeId } };
      return {
        ...(await snapshot(shop)),
        commissions: sorted(await db.commission_calculations.findMany(store)),
        receivables: sorted(
          await db.accounts_receivable.findMany({ ...store, include: { ar_payments: true } }),
        ),
        bell: sorted(await db.notifications.findMany(store)),
      };
    }

    /** Los avisos distintos: contabilidad reconoce los repetidos por su llave. */
    const distinctEvents = () => [
      ...new Set(
        eventsSeen().map((row) => {
          const { replayed: _, ...event } = JSON.parse(row);
          // Postgres devuelve la venta guardada con las llaves en otro orden.
          return JSON.stringify(Object.entries(event).sort(([a], [b]) => (a < b ? -1 : 1)));
        }),
      ),
    ];

    const pending = (shop: Shop) =>
      db.dispatch_route_stop_history.count({
        where: {
          stop: { route_id: shop.routeId },
          metadata: { path: ['effects', 'state'], equals: 'pending' },
        },
      });

    let control: Awaited<ReturnType<typeof everything>>;
    let controlEvents: string[];
    beforeAll(async () => {
      emitted = [];
      const shop = await openShop();
      await closeFast(shop, DECISIONS, -2_000);
      await drain();
      control = await everything(shop);
      controlEvents = distinctEvents();
      expect(await pending(shop)).toBe(0);
      expect(control.commissions.length).toBeGreaterThan(8);
      expect(control.receivables[0]).toContain('30000.00');
    });

    /** Cierra y «apaga el servidor» cuando `target.method` se llama la vez `nth`. */
    async function closeAndDie(shop: Shop, target: any, method: string, nth: number, match?: string) {
      const original = target[method].bind(target);
      let calls = 0;
      let died!: () => void;
      const death = new Promise<void>((resolve) => (died = resolve));
      const spy = jest.spyOn(target, method).mockImplementation((...args: any[]) => {
        if (match && args[0] !== match) return original(...args);
        calls += 1;
        if (calls < nth) return original(...args);
        died();
        return new Promise(() => undefined);
      });
      void closeFast(shop, DECISIONS, -2_000);
      await death;
      spy.mockRestore();
      // Los listeners de ese proceso murieron con él, y la base le cerró la
      // conexión: así suelta el candado de la devolución que estaba recibiendo.
      running = [];
      await db.$queryRaw`
        SELECT pg_terminate_backend(pid, 5000)::text FROM (
          SELECT DISTINCT l.pid FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database AND d.datname = current_database()
          WHERE l.locktype = 'advisory' AND l.pid <> pg_backend_pid()
        ) dead`;
    }

    it.each<[string, () => [any, string, number, string?]]>([
      ['sin aplicar nada', () => [routes, 'runQuickCloseEffects', 1]],
      ['con un pago guardado sin avisar', () => [cash, 'emitPaymentReceived', 2]],
      ['con la cuota pagada y sin avisar', () => [cash, 'emitPaymentReceived', 4]],
      ['con la retención sin anotar', () => [cash, 'emitWithholding', 1]],
      ['con el inventario afuera y sin su costo', () => [notes, 'emitAndWait', 3]],
      ['con las paradas listas y sin terminar el cierre', () => [routes, 'emitCloseSideEffects', 1]],
      [
        'con una devolución en bodega y sin su asiento',
        () => [notes, 'emitAndWait', 1, 'dispatch_note.accounting.received'],
      ],
    ])('%s: el repaso termina lo que faltó y no repite nada', async (_name, cut) => {
      const shop = await openShop();
      emitted = [];
      const [target, method, nth, match] = cut();
      await closeAndDie(shop, target, method, nth, match);
      expect(await pending(shop)).toBeGreaterThan(0);

      await sweep();
      expect(await pending(shop)).toBe(0);
      expect(await everything(shop)).toEqual(control);
      const events = distinctEvents();
      // Cada recaudo sale con su pago: así contabilidad no lo asienta dos veces.
      expect(
        emitted
          .filter((e) => e.name === 'payment.received' && e.payload.replayed)
          .every((e) => e.payload.payment_id != null),
      ).toBe(true);

      emitted = [];
      await sweep();
      expect(emitted).toEqual([]);
      expect(await everything(shop)).toEqual(control);
      expect(events.filter((e) => !controlEvents.includes(e))).toEqual([]);
    });

    it('parada por parada: lo liquidado y el cierre también se retoman', async () => {
      const shop = await openRoute([{ order: 'a', lines: [[3, 10_000]] }]);
      const effects = jest.spyOn(routes as any, 'emitSettleSideEffects').mockResolvedValue(false);
      await asStaff(shop, () =>
        routes.settleStop(shop.routeId, shop.stopIds[0], {
          result: 'partial',
          collected_amount: 20_000,
          change_amount: 0,
          payment_method: 'cash',
          partial_items: [
            {
              dispatch_note_item_id: shop.itemIds[0][0],
              undelivered_quantity: 1,
              reason: 'rejected_by_customer',
              disposition: 'restock',
            },
          ],
          partial_collection_mode: 'delivered_only',
        } as any),
      );
      effects.mockRestore();
      const closing = jest.spyOn(routes as any, 'emitCloseSideEffects').mockResolvedValue(undefined);
      await asStaff(shop, () =>
        routes.close(shop.routeId, {
          declared_cash: 20_000,
          cash_register_session_id: shop.sessionId,
        }),
      );
      closing.mockRestore();
      expect(await db.payments.count({ where: { order_id: shop.orderIds[0] } })).toBe(0);

      // Recién guardado lo sigue haciendo el servidor: el repaso espera.
      await job.run(new Date());
      expect(await db.payments.count({ where: { order_id: shop.orderIds[0] } })).toBe(0);

      // Dos procesos a la vez: solo uno toma la ruta.
      clock += 16 * MINUTE;
      await Promise.all([job.run(new Date(clock)), job.run(new Date(clock))]);
      await drain();

      const order = await db.orders.findUniqueOrThrow({
        where: { id: shop.orderIds[0] },
        include: { payments: true },
      });
      expect(order).toMatchObject({ state: 'finished' });
      expect(order.payments.map((p) => Number(p.amount))).toEqual([20_000]);
      expect(Number(order.remaining_balance)).toBe(0);
      const levels = await db.stock_levels.findMany({
        where: { products: { store_id: shop.storeId } },
        orderBy: { id: 'asc' },
      });
      // Salieron 3 y volvió 1.
      expect(Number(levels[0].quantity_on_hand)).toBe(998);
    });

    it('si la orden se canceló antes del repaso, no le registra el recaudo', async () => {
      const shop = await openRoute([{ order: 'a', lines: [[1, 10_000]] }]);
      const effects = jest.spyOn(routes as any, 'emitSettleSideEffects').mockResolvedValue(false);
      await asStaff(shop, () =>
        routes.settleStop(shop.routeId, shop.stopIds[0], {
          result: 'delivered',
          collected_amount: 10_000,
          change_amount: 0,
          payment_method: 'cash',
        }),
      );
      effects.mockRestore();
      await db.orders.update({ where: { id: shop.orderIds[0] }, data: { state: 'cancelled' } });
      await sweep();
      expect(await db.payments.count({ where: { order_id: shop.orderIds[0] } })).toBe(0);
      expect(await pending(shop)).toBe(0);
    });
  });

  it('una ruta de 100 remisiones cierra con la transacción abierta poco tiempo', async () => {
    const shop = await openRoute(
      Array.from({ length: 100 }, (_, i) => ({
        order: `o${i}`,
        lines: [[5, 1_000 + i]] as Array<[number, number]>,
      })),
    );
    const times: number[] = [];
    const original = prisma.$transaction.bind(prisma);
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(async (...args: any[]) => {
      const start = Date.now();
      try {
        return await (original as any)(...args);
      } finally {
        times.push(Date.now() - start);
      }
    });
    // En una máquina lenta la respuesta sale antes de terminar los efectos.
    const effects = jest.spyOn(routes as any, 'runQuickCloseEffects');
    const start = Date.now();
    await closeFast(shop, { 7: { action: 'deliver', back: [2] }, 8: { action: 'release' } });
    const total = Date.now() - start;
    await effects.mock.results[0].value;
    spy.mockRestore();
    effects.mockRestore();
    await drain();
    process.stdout.write(
      `\n[QUI-1376] 100 remisiones: transacción ${times[0]} ms, respuesta ${total} ms\n`,
    );
    expect(times[0]).toBeLessThan(15_000);
    expect(await db.payments.count({ where: { order_id: { in: shop.orderIds } } })).toBe(99);
    expect(
      await db.orders.count({ where: { id: { in: shop.orderIds }, state: 'finished' } }),
    ).toBe(99);
  });
});
