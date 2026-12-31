import { RequestContextService } from '@common/context/request-context.service';
import { OrderFlowService } from './order-flow.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PaymentType } from './dto';
import { Prisma } from '@prisma/client';
import {
  createPrismaMock,
  mockRequestContext,
  PrismaMock,
} from 'src/testing/prisma-mock';
import { buildOrder, buildPayment } from 'src/testing/money-fixtures';
import { OrderHistoryService } from '../order-history/order-history.service';
import { resolvePaymentReceivedSaleFields } from '../../payments/utils/payment-sale-share.util';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * Plan order-truth-and-invoice-tz — paso 6 verificación. `OrderHistoryService
 * .record` fue cableado en cada escritor de estado/pago de `OrderFlowService`
 * (b8db4e0ba..a5f5a17b1) pero ningún spec afirmaba las llamadas. Este archivo
 * es NUEVO a propósito — no toca `order-flow.service.spec.ts` (4700+ líneas) —
 * y cubre, por sitio de llamada: `type`, `fromState`/`toState`, `storeId` e
 * ids relevantes.
 *
 * Convención de mock: `orderHistoryService` entra como el 16º parámetro
 * posicional (`@Optional()`, último del constructor). La mayoría de los casos
 * usan un stub `{ record: jest.fn() }` e inspeccionan los argumentos de la
 * llamada; los casos que afirman una NO-escritura ("no registra
 * state_changed") usan la `OrderHistoryService` REAL para que su guarda
 * `fromState === toState` (order-history.service.ts:53-59) se ejecute de
 * verdad contra un `tx.order_events.create` espiado.
 */
// `mockRequestContext` (usado por confirmPayment/cancelPayment/cancelOrder
// más abajo) espía `RequestContextService.getContext` con
// `jest.spyOn(...).mockReturnValue(...)`. Ese spy sobrevive entre `it()` de
// TODO el archivo si nadie lo restaura: un grupo posterior que dependa del
// contexto real (sin ALS activo, `getUserId()` -> `undefined`) heredaría el
// `user_id` mockeado por un grupo anterior. Restaurar tras cada test aisla
// los casos entre si.
afterEach(() => {
  jest.restoreAllMocks();
});

describe('OrderFlowService.updateOrderState — order_events (plan order-truth-and-invoice-tz)', () => {
  const ORDER_ID = 9001;

  it('newState="finished" (rama transaccional): registra state_changed con fromState real y source mapeado', async () => {
    const prismaMock = createPrismaMock({ orders: ['findUnique', 'update'], order_items: ['findMany'] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.orders.findUnique.mockImplementation(async (args: any) => {
      if (args?.select?.internal_notes !== undefined) return { internal_notes: null };
      return {
        state: 'delivered',
        store_id: 100,
        order_number: 'ORD-1',
        stores: { organization_id: 1 },
      };
    });
    prismaMock.orders.update.mockResolvedValue({
      id: ORDER_ID,
      store_id: 100,
      stores: { id: 100, name: 'Test Store', store_code: 'T1', organization_id: 1 },
      order_items: [],
      payments: [],
    });
    const orderStockCommit = {
      commitOrderDelivery: jest.fn().mockResolvedValue({ totalCost: 0 }),
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      orderStockCommit as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    await (service as any).updateOrderState(
      ORDER_ID,
      'finished',
      { auto_finished: true },
      { source: 'job' },
    );

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'state_changed',
        fromState: 'delivered',
        toState: 'finished',
        source: 'job',
      }),
    );
  });

  it('newState genérico (rama no transaccional): registra state_changed con el previous_order leído', async () => {
    const prismaMock = createPrismaMock({ orders: ['findUnique', 'update'], order_items: ['findMany'] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.orders.findUnique.mockResolvedValue({
      state: 'processing',
      store_id: 100,
      order_number: 'ORD-2',
      stores: { organization_id: 1 },
    });
    prismaMock.orders.update.mockResolvedValue({
      id: ORDER_ID,
      store_id: 100,
      stores: { id: 100, name: 'Test Store', store_code: 'T1' },
      order_items: [],
      payments: [],
    });
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    await (service as any).updateOrderState(ORDER_ID, 'shipped', {}, {});

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'state_changed',
        fromState: 'processing',
        toState: 'shipped',
        source: undefined,
      }),
    );
  });

  it('opts.historyFromState pisa el estado leído de la fila (fix 5db736e6f)', async () => {
    const prismaMock = createPrismaMock({ orders: ['findUnique', 'update'], order_items: ['findMany'] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    // La fila real dice 'processing' (el claim transitorio de payOrder) —
    // el historial debe mostrar el `historyFromState` explícito, NUNCA esto.
    prismaMock.orders.findUnique.mockResolvedValue({
      state: 'processing',
      store_id: 100,
      order_number: 'ORD-3',
      stores: { organization_id: 1 },
    });
    prismaMock.orders.update.mockResolvedValue({
      id: ORDER_ID,
      store_id: 100,
      stores: { id: 100, name: 'Test Store', store_code: 'T1' },
      order_items: [],
      payments: [],
    });
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    await (service as any).updateOrderState(
      ORDER_ID,
      'shipped',
      {},
      { historyFromState: 'created' },
    );

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        type: 'state_changed',
        fromState: 'created', // NO 'processing' — ese es el bug que el fix cierra.
        toState: 'shipped',
      }),
    );
  });
});

describe('OrderFlowService.payOrder — payment_registered / state_changed', () => {
  const ORDER_ID = 1;

  it('delivered sin pago liquidado: registra payment_registered por tramo y NO un state_changed a finished', async () => {
    let paySeq = 500;
    const prismaMock: any = {
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      // `createLegPayments` corre dentro de `this.prisma.$transaction(async
      // (tx) => …)` (commit bb6ba552c); resolver con el MISMO `prismaMock`
      // para que `tx.payments`/`tx.orders` y `orderHistoryService.record(tx,
      // …)` — comparado más abajo contra `prismaMock` — sigan siendo el mismo
      // objeto.
      $transaction: jest.fn(async (callback: any) => callback(prismaMock)),
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
        }),
      },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: ++paySeq,
          ...data,
        })),
        count: jest.fn().mockResolvedValue(0),
      },
      orders: {
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          const sel = args?.select;
          if (sel?.state !== undefined && sel?.payment_form !== undefined) {
            return { state: 'delivered', payment_form: null };
          }
          if (sel?.coupon_id !== undefined) {
            return { id: ORDER_ID, coupon_id: null, coupon_code: null, discount_amount: null, store_id: 4 };
          }
          return {
            id: ORDER_ID,
            active_financial_split_id: null,
            delivery_type: 'direct_delivery',
            shipping_method_id: null,
            order_items: [],
          };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ id: ORDER_ID }),
      },
    };

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, { assertSessionForSales: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'processing',
      delivery_type: 'direct_delivery',
      store_id: 4,
      customer_id: 44,
      currency: 'COP',
      subtotal_amount: 50,
      tax_amount: 9.5,
      grand_total: 59.5,
      payments: [],
    });
    jest.spyOn(service as any, 'generateTransactionId').mockResolvedValue('TXN-1');
    jest.spyOn(service as any, 'recordPayOrderCashMovement').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);
    // La orden permanece en 'delivered' — updateOrderState real corre, pero
    // como fromState === toState ('delivered' → 'delivered') no es una
    // transición real. Sólo nos interesa que createLegPayments registre el
    // payment_registered; no forzamos aquí la escritura real de updateOrderState.
    jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: ORDER_ID, state: 'delivered' });

    const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };
    await service.payOrder(ORDER_ID, DTO);

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        type: 'payment_registered',
        amount: 59.5,
      }),
    );
    expect(orderHistoryService.record).not.toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'state_changed', toState: 'finished' }),
    );
  });

  it('shipped: registra sólo payment_registered — el guard real de OrderHistoryService suprime el state_changed no-op (fix 5db736e6f)', async () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      // Ídem — `createLegPayments` corre dentro de `$transaction`; este spec
      // lee `order_events.create` directamente sobre `prismaMock`, así que el
      // `tx` del callback debe ser el mismo objeto.
      $transaction: jest.fn(async (callback: any) => callback(prismaMock)),
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
        }),
      },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 501, ...data })),
      },
      orders: {
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          const sel = args?.select;
          if (sel?.state !== undefined && sel?.payment_form !== undefined) {
            return { state: 'shipped', payment_form: null };
          }
          if (sel?.coupon_id !== undefined) {
            return { id: ORDER_ID, coupon_id: null, coupon_code: null, discount_amount: null, store_id: 4 };
          }
          return {
            id: ORDER_ID,
            active_financial_split_id: null,
            delivery_type: 'direct_delivery',
            shipping_method_id: null,
            order_items: [],
          };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: 4,
          stores: { id: 4, name: 'Test Store', store_code: 'T1' },
          order_items: [],
          payments: [],
        }),
        findUnique: jest.fn().mockResolvedValue({
          state: 'processing',
          store_id: 4,
          order_number: 'ORD-SHIPPED',
          stores: { organization_id: 9 },
        }),
      },
      // Real OrderHistoryService target: la ÚNICA forma de probar "NO
      // registra" es dejar correr la guarda real (fromState === toState).
      order_events: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    const orderHistoryService = new OrderHistoryService({} as any);
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, { assertSessionForSales: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'processing',
      delivery_type: 'direct_delivery',
      store_id: 4,
      customer_id: 44,
      currency: 'COP',
      subtotal_amount: 50,
      tax_amount: 9.5,
      grand_total: 59.5,
      payments: [],
    });
    jest.spyOn(service as any, 'generateTransactionId').mockResolvedValue('TXN-1');
    jest.spyOn(service as any, 'recordPayOrderCashMovement').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);

    const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };
    await service.payOrder(ORDER_ID, DTO);

    const eventsCreated = prismaMock.order_events.create.mock.calls.map((c: any) => c[0].data);
    const paymentEvent = eventsCreated.find((d: any) => d.event_type === 'payment_registered');
    expect(paymentEvent).toBeDefined();
    expect(Number(paymentEvent.amount)).toBe(59.5);
    // La guarda real (order-history.service.ts:53-59) descarta fromState===toState
    // ('shipped'→'shipped'): CERO filas state_changed llegan a `create`.
    expect(eventsCreated.some((d: any) => d.event_type === 'state_changed')).toBe(false);
  });

  it('created con delivery_type que requiere fulfillment: registra state_changed created→processing, nunca processing→processing', async () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      // Ídem — ver nota de `$transaction` en el `it` anterior.
      $transaction: jest.fn(async (callback: any) => callback(prismaMock)),
      store_payment_methods: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
        }),
      },
      payments: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 601, ...data })),
        count: jest.fn().mockResolvedValue(0),
      },
      orders: {
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          const sel = args?.select;
          if (sel?.state !== undefined && sel?.payment_form !== undefined) {
            return { state: 'created', payment_form: null };
          }
          if (sel?.coupon_id !== undefined) {
            return { id: ORDER_ID, coupon_id: null, coupon_code: null, discount_amount: null, store_id: 4 };
          }
          return {
            id: ORDER_ID,
            active_financial_split_id: null,
            delivery_type: 'home_delivery',
            shipping_method_id: 7,
            order_items: [{ products: { product_type: 'product' } }],
          };
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: 4,
          stores: { id: 4, name: 'Test Store', store_code: 'T1' },
          order_items: [],
          payments: [],
        }),
        findUnique: jest.fn().mockResolvedValue({
          state: 'processing',
          store_id: 4,
          order_number: 'ORD-CREATED',
          stores: { organization_id: 9 },
        }),
      },
    };

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, { assertSessionForSales: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'processing',
      delivery_type: 'home_delivery',
      store_id: 4,
      customer_id: 44,
      currency: 'COP',
      subtotal_amount: 50,
      tax_amount: 9.5,
      grand_total: 59.5,
      payments: [],
    });
    jest.spyOn(service as any, 'generateTransactionId').mockResolvedValue('TXN-1');
    jest.spyOn(service as any, 'validateTransition').mockReturnValue(undefined);
    jest.spyOn(service as any, 'recordPayOrderCashMovement').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'emitPosSaleCompletedIfFullyPaid').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);

    const DTO: any = { store_payment_method_id: 1, payment_type: PaymentType.DIRECT };
    await service.payOrder(ORDER_ID, DTO);

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 4,
        organizationId: 9,
        type: 'state_changed',
        fromState: 'created',
        toState: 'processing',
      }),
    );
    expect(orderHistoryService.record).not.toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        type: 'state_changed',
        fromState: 'processing',
        toState: 'processing',
      }),
    );
  });
});

describe('OrderFlowService.confirmPayment — payment_registered + state_changed', () => {
  const ORDER_ID = 9001;
  let prismaMock: PrismaMock;

  const buildHarness = () => {
    prismaMock = createPrismaMock({
      orders: ['update', 'updateMany', 'findFirst'],
      payments: ['update', 'updateMany'],
    });
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'pending_payment' }]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, state: 'processing' });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, state: 'processing', payments: [] });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.updateMany.mockResolvedValue({ count: 1 });

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'commitCouponUseForOrder').mockResolvedValue(undefined);
    return { service, orderHistoryService };
  };

  const grandTotal = new Prisma.Decimal('59.50');
  const pendingOrder = () =>
    buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: grandTotal,
      total_paid: new Prisma.Decimal('0'),
      remaining_balance: grandTotal,
      stores: { organization_id: 1 },
      payments: [buildPayment({ id: 5001, state: 'pending', amount: grandTotal })],
    });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('sin opts.source: payment_registered + state_changed pending_payment→processing, source undefined', async () => {
    const { service, orderHistoryService } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder());

    await RequestContextService.runIsolated(
      { store_id: 1, organization_id: 1, user_id: 33, roles: ['cashier'] } as any,
      () => service.confirmPayment(ORDER_ID),
    );

    // QUI-1284 — cobra quien confirma el pago pendiente.
    expect(prismaMock.payments.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ collected_by_user_id: 33 }) }),
    );
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        type: 'payment_registered',
        paymentId: 5001,
        amount: '59.5',
        source: undefined,
      }),
    );
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        type: 'state_changed',
        fromState: 'pending_payment',
        toState: 'processing',
        source: undefined,
      }),
    );
  });

  it('con opts.source="webhook": solo cambia de estado; no registra el pago que sigue pendiente (QUI-1360)', async () => {
    const { service, orderHistoryService } = buildHarness();
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(pendingOrder());

    await service.confirmPayment(ORDER_ID, { source: 'webhook' });

    expect(orderHistoryService.record).not.toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'payment_registered' }),
    );
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'state_changed', source: 'webhook' }),
    );
  });
});

describe('OrderFlowService.cancelPayment — payment_cancelled + state_changed', () => {
  const ORDER_ID = 9001;
  let prismaMock: PrismaMock;

  const directCashPayment = (overrides: Record<string, unknown> = {}) =>
    buildPayment({
      id: 5001,
      state: 'succeeded',
      amount: new Prisma.Decimal('59.50'),
      store_payment_method: {
        system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
      },
      ...overrides,
    });

  const buildHarness = () => {
    prismaMock = createPrismaMock({
      orders: ['update', 'findFirst'],
      payments: ['update'],
      invoices: ['findFirst'],
      ar_payments: ['findMany'],
    });
    prismaMock.order_events = { findMany: jest.fn().mockResolvedValue([]) } as any;
    // B16: la reversa de caja corre en la tx de cancelPayment; sin `sale` no hay nada que compensar.
    prismaMock.cash_register_movements = { findMany: jest.fn().mockResolvedValue([]) } as any;
    prismaMock.ar_payments?.findMany.mockResolvedValue([]);
    prismaMock.invoices.findFirst.mockResolvedValue(null);
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, payments: [] });

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    return { service, orderHistoryService };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('fulfilled (delivered): registra payment_cancelled y NO un state_changed', async () => {
    const { service, orderHistoryService } = buildHarness();
    prismaMock.$queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ id: ORDER_ID, state: 'delivered' }])
      .mockResolvedValue([]);
    const order = buildOrder({
      id: ORDER_ID,
      state: 'delivered',
      grand_total: new Prisma.Decimal('59.50'),
      stores: { organization_id: 1 },
      payments: [directCashPayment()],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'payment_cancelled',
        paymentId: 5001,
        amount: '59.5',
      }),
    );
    expect(orderHistoryService.record).not.toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'state_changed' }),
    );
  });

  it('no-fulfilled (pending_payment): registra payment_cancelled + state_changed →created', async () => {
    const { service, orderHistoryService } = buildHarness();
    prismaMock.$queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ id: ORDER_ID, state: 'pending_payment' }])
      .mockResolvedValue([]);
    const order = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: new Prisma.Decimal('59.50'),
      stores: { organization_id: 1 },
      payments: [directCashPayment()],
    });
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        type: 'payment_cancelled',
        paymentId: 5001,
      }),
    );
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        type: 'state_changed',
        fromState: 'pending_payment',
        toState: 'created',
      }),
    );
  });

  it('anular otro abono deja la orden en created y conserva el dinero del que se devolvió en parte', async () => {
    const { service } = buildHarness();
    const order: any = buildOrder({
      id: ORDER_ID,
      state: 'pending_payment',
      grand_total: new Prisma.Decimal(80000),
      tip_amount: new Prisma.Decimal(0),
      stores: { organization_id: 1 },
      payments: [
        directCashPayment({ id: 5001, amount: new Prisma.Decimal(40000), state: 'partially_refunded' }),
        directCashPayment({ id: 5002, amount: new Prisma.Decimal(10000) }),
      ],
    } as any);
    prismaMock.refunds = {
      findMany: jest.fn().mockResolvedValue([{
        id: 1, state: 'completed', payment_id: 5001, amount: 20000, order_effect: 'discount',
        order_discount_amount: 20000, refund_items: [],
      }]),
    } as any;
    prismaMock.$queryRaw = jest.fn(async () => [{ id: ORDER_ID, state: 'pending_payment' }]) as any;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);

    await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');

    expect(prismaMock.payments.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.payments.update.mock.calls[0][0].where).toEqual({ id: 5002 });
    const { data } = prismaMock.orders.update.mock.calls[0][0];
    expect(data.state).toBe('created');
    expect([Number(data.total_paid), Number(data.remaining_balance)]).toEqual([20000, 60000]);
  });

  describe('QUI-1362: la mesa abierta deja de estar pagada', () => {
    const run = async (abono?: string) => {
      const { service } = buildHarness();
      const calls: string[] = [];
      const tables = {
        clearSessionPaidMark: jest.fn(async () => { calls.push('clear'); return 41; }),
        emitSessionPaymentVoided: jest.fn(() => { calls.push('mesa'); }),
      };
      (service as any).resolveTableSessions = () => tables;
      (service as any).eventEmitter.emit.mockImplementation((name: string) => { calls.push(name); });
      if (abono) {
        jest.spyOn(service as any, 'sumReceivableAbonosInTx').mockResolvedValue(new Prisma.Decimal(abono));
      }
      prismaMock.$queryRaw = jest.fn()
        .mockResolvedValueOnce([{ id: ORDER_ID, state: 'processing' }])
        .mockResolvedValue([]);
      jest.spyOn(service as any, 'getOrder').mockResolvedValue(buildOrder({
        id: ORDER_ID,
        state: 'processing',
        grand_total: new Prisma.Decimal('59.50'),
        stores: { organization_id: 1 },
        payments: [directCashPayment()],
      }));
      await service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');
      return { tables, calls };
    };

    it('quita la marca en la misma transacción y avisa al plano antes que a las demás pantallas', async () => {
      const { tables, calls } = await run();
      expect(tables.clearSessionPaidMark).toHaveBeenCalledWith(ORDER_ID, 100, prismaMock);
      expect(tables.emitSessionPaymentVoided).toHaveBeenCalledWith(100, 41, ORDER_ID);
      expect(calls).toEqual(['clear', 'mesa', 'payment.voided']);
    });

    it('si un abono vigente cubre toda la orden, la mesa sigue pagada', async () => {
      const { tables } = await run('59.50');
      expect(tables.clearSessionPaidMark).not.toHaveBeenCalled();
      expect(tables.emitSessionPaymentVoided).not.toHaveBeenCalled();
    });
  });

  describe('al anular un cobro también se anula su propina', () => {
    /** Consumo 100.000 + propina 10.000; la orden y los pagos guardan lo que escribe el servicio. */
    const setup = (payments: any[], overrides: Record<string, unknown> = {}) => {
      const { service, orderHistoryService } = buildHarness();
      const order: any = buildOrder({
        id: ORDER_ID,
        state: 'processing',
        grand_total: new Prisma.Decimal(110000),
        total_paid: new Prisma.Decimal(110000),
        remaining_balance: new Prisma.Decimal(0),
        stores: { organization_id: 1 },
        payments,
        ...overrides,
      });
      Object.assign(order, {
        tip_amount: new Prisma.Decimal(10000),
        tip_type: 'fixed',
        tip_value: new Prisma.Decimal(10000),
        tip_waiter_id: 8,
      });
      prismaMock.refunds = { findMany: jest.fn().mockResolvedValue([]) } as any;
      prismaMock.orders.update.mockImplementation(async ({ data }: any) => Object.assign(order, data));
      prismaMock.payments.update.mockImplementation(async ({ where, data }: any) =>
        Object.assign(order.payments.find((p: any) => p.id === where.id), data));
      prismaMock.$queryRaw = jest.fn(async () => [{ id: ORDER_ID, state: order.state }]) as any;
      jest.spyOn(service as any, 'getOrder').mockImplementation(async () => ({
        ...order, payments: order.payments.map((p: any) => ({ ...p })),
      }));
      const voidPayment = () => service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin');
      return { service, order, orderHistoryService, voidPayment };
    };
    const money = (order: any) => ({
      total: Number(order.grand_total),
      tip: Number(order.tip_amount),
      due: Number(order.remaining_balance),
    });
    const cash = (id: number, amount: number, charged_tip?: number, state = 'succeeded') =>
      directCashPayment({
        id,
        state,
        amount: new Prisma.Decimal(amount),
        gateway_response: charged_tip == null ? {} : { charged_tip },
      });

    it.each(['processing', 'delivered', 'shipped'])(
      'un solo cobro (%s): la orden queda en 100.000, sin propina',
      async (state) => {
        const { order, orderHistoryService, voidPayment } = setup([cash(5001, 110000)], { state });
        await voidPayment();

        expect(money(order)).toEqual({ total: 100000, tip: 0, due: 100000 });
        expect(order).toMatchObject({ tip_type: null, tip_value: null, tip_waiter_id: null });
        expect(orderHistoryService.record).toHaveBeenCalledWith(prismaMock, expect.objectContaining({
          type: 'order_updated',
          payload: expect.objectContaining({ changes: [
            { field: 'tip_amount', from: 10000, to: 0 },
            { field: 'grand_total', from: 110000, to: 100000 },
          ] }),
        }));
      },
    );

    it('cobro con varios métodos: se anulan todos y se va toda la propina', async () => {
      const { order, voidPayment } = setup([cash(5001, 50000, 4545.45), cash(5002, 60000, 5454.55)]);
      await voidPayment();
      expect(money(order)).toEqual({ total: 100000, tip: 0, due: 100000 });
    });

    it('con otro cobro vigente, solo quita la propina del anulado', async () => {
      const { order, voidPayment } = setup([
        cash(5001, 56000, 6000, 'partially_refunded'),
        cash(5002, 54000, 4000),
      ]);
      await voidPayment();
      expect(order.payments.map((p: any) => p.state)).toEqual(['partially_refunded', 'cancelled']);
      expect(money(order)).toMatchObject({ total: 106000, tip: 6000 });
      expect(order).toMatchObject({ tip_type: 'fixed', tip_waiter_id: 8 });
      expect(Number(order.tip_value)).toBe(6000);
    });

    it('al volver a cobrar con otro cobro vigente, las propinas asentadas suman la de la orden', async () => {
      const { order, voidPayment } = setup(
        [cash(5001, 55000, 5000, 'partially_refunded'), cash(5002, 55000, 5000)],
        { subtotal_amount: new Prisma.Decimal(100000), tax_amount: new Prisma.Decimal(0) },
      );
      await voidPayment();
      expect(money(order)).toMatchObject({ total: 105000, tip: 5000 });

      const again = await resolvePaymentReceivedSaleFields(
        {
          orders: { findUnique: async () => order },
          payments: {
            findMany: async ({ where }: any) =>
              order.payments.filter((p: any) => where.state.in.includes(p.state)),
          },
        },
        { order_id: ORDER_ID, payment_id: 5003, amount: 50000 },
      );
      // El primer cobro ya asentó 50.000 de venta y 5.000 de propina.
      expect(again).toMatchObject({ subtotal_amount: 50000, tip_amount: 0 });
    });

    it('abono de 5.000 con devolución parcial y saldo de 105.000: sale la propina del saldo', async () => {
      const { order, voidPayment } = setup([
        cash(5001, 5000, 454.55, 'partially_refunded'),
        cash(5002, 105000, 9545.45),
      ]);
      await voidPayment();
      expect(money(order)).toMatchObject({ total: 100454.55, tip: 454.55 });
    });

    it('con otro cobro vigente y sin saber de cuál era, la conserva', async () => {
      const { order, voidPayment } = setup([
        cash(5001, 56000, undefined, 'partially_refunded'),
        cash(5002, 54000),
      ]);
      await voidPayment();
      expect(money(order)).toMatchObject({ total: 110000, tip: 10000 });
    });

    it.each(['processing', 'delivered'])(
      'anular dos veces (%s) no la resta dos veces ni reversa dos veces el asiento',
      async (state) => {
        const { service, order, voidPayment } = setup([cash(5001, 110000)], { state });
        await voidPayment();
        await expect(voidPayment()).rejects.toThrow();

        expect(money(order)).toEqual({ total: 100000, tip: 0, due: 100000 });
        const voided = (service as any).eventEmitter.emit.mock.calls
          .filter(([name]: [string]) => name === 'payment.voided');
        expect(voided).toHaveLength(1);
        // El asiento del pago (con su propina) se reversa completo.
        expect(voided[0][1]).toMatchObject({ payment_id: 5001, amount: 110000 });
      },
    );

    it('a crédito la propina es parte de la deuda: anular el abono no la quita', async () => {
      const { service, order, voidPayment } = setup([cash(5001, 30000)], {
        payment_form: '2',
        total_paid: new Prisma.Decimal(30000),
        remaining_balance: new Prisma.Decimal(80000),
      });
      jest.spyOn(service as any, 'sumCreditStillPaidInTx').mockResolvedValue({
        total: new Prisma.Decimal(0), receivableOnly: new Prisma.Decimal(0),
      });
      jest.spyOn(service as any, 'restoreInstallmentsAfterVoid').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'restoreReceivableAfterVoid').mockResolvedValue(undefined);
      await voidPayment();
      expect(money(order)).toEqual({ total: 110000, tip: 10000, due: 110000 });
    });
  });
});

describe('OrderFlowService.cancelPayment — D: el stock comprometido no bloquea cancelar el PAGO (regla del dueño)', () => {
  const ORDER_ID = 9101;
  let prismaMock: PrismaMock;

  const cashPayment = () =>
    buildPayment({
      id: 5101,
      state: 'succeeded',
      amount: new Prisma.Decimal('59.50'),
      store_payment_method: {
        system_payment_method: { type: 'cash', processing_mode: 'DIRECT' },
      },
    });

  // Línea ya entregada con `deliverOrderItem` (stock descontado) antes de cobrar.
  const committedItem = {
    id: 77,
    product_id: 100,
    quantity: 1,
    inventory_committed: true,
    inventory_consumed_at_fire: false,
    delivered_at: new Date('2026-09-25T10:00:00Z'),
  };

  const buildHarness = (orderState: string) => {
    prismaMock = createPrismaMock({
      orders: ['update', 'findFirst'],
      payments: ['update'],
      invoices: ['findFirst'],
      ar_payments: ['findMany'],
      order_items: ['updateMany', 'update'],
    });
    prismaMock.order_events = { findMany: jest.fn().mockResolvedValue([]) } as any;
    // B16: la reversa de caja corre en la tx de cancelPayment; sin `sale` no hay nada que compensar.
    prismaMock.cash_register_movements = { findMany: jest.fn().mockResolvedValue([]) } as any;
    prismaMock.ar_payments?.findMany.mockResolvedValue([]);
    prismaMock.invoices.findFirst.mockResolvedValue(null);
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID });
    prismaMock.orders.findFirst.mockResolvedValue({ id: ORDER_ID, payments: [] });
    prismaMock.$queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ id: ORDER_ID, state: orderState }])
      .mockResolvedValue([]);

    const orderStockCommit = {
      commitOrderDelivery: jest.fn(),
      commitOrderLines: jest.fn(),
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    (service as any).orderStockCommit = orderStockCommit;
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      buildOrder({
        id: ORDER_ID,
        state: orderState,
        grand_total: new Prisma.Decimal('59.50'),
        total_paid: new Prisma.Decimal('59.50'),
        stores: { organization_id: 1 },
        order_items: [committedItem],
        payments: [cashPayment()],
      }),
    );
    return { service, orderHistoryService, orderStockCommit };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
  });

  it('processing con stock comprometido: anula el pago, vuelve a created con saldo completo y NO toca inventario', async () => {
    const { service, orderHistoryService, orderStockCommit } = buildHarness('processing');

    await service.cancelPayment(ORDER_ID, { reason: 'medio equivocado' } as any, 'admin');

    expect(prismaMock.payments.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5101 }, data: expect.objectContaining({ state: 'cancelled' }) }),
    );
    expect(prismaMock.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: expect.objectContaining({
        state: 'created',
        completed_at: null,
        total_paid: new Prisma.Decimal(0),
        remaining_balance: new Prisma.Decimal('59.50'),
      }),
    });
    // Estado cambia de verdad → el state_changed es real, no fabricado.
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'state_changed', fromState: 'processing', toState: 'created' }),
    );
    // La línea entregada conserva su flag: nada de inventario se mueve al anular.
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.order_items.update).not.toHaveBeenCalled();
    expect(orderStockCommit.commitOrderDelivery).not.toHaveBeenCalled();
    expect(orderStockCommit.commitOrderLines).not.toHaveBeenCalled();
  });

  it('processing con factura de venta emitida: rechaza ORD_PAYMENT_CANCEL_INVOICED_001 sin anular nada', async () => {
    const { service } = buildHarness('processing');
    prismaMock.invoices.findFirst.mockResolvedValue({ id: 3, status: 'accepted' });

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).rejects.toMatchObject({ errorCode: 'ORD_PAYMENT_CANCEL_INVOICED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });

  it('finished sigue rechazando ORD_PAYMENT_CANCEL_FINISHED_001 (sólo reembolso)', async () => {
    const { service } = buildHarness('finished');

    await expect(
      service.cancelPayment(ORDER_ID, { reason: 'QA' } as any, 'admin'),
    ).rejects.toMatchObject({ errorCode: 'ORD_PAYMENT_CANCEL_FINISHED_001' });
    expect(prismaMock.payments.update).not.toHaveBeenCalled();
    expect(prismaMock.orders.update).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.cancelOrder — state_changed →cancelled', () => {
  const ORDER_ID = 9001;

  const cancelableOrder = (overrides: Record<string, unknown> = {}) =>
    buildOrder({
      id: ORDER_ID,
      state: 'draft',
      order_number: 'POS-1',
      internal_notes: null,
      stores: { organization_id: 1 },
      payments: [],
      order_items: [],
      ...overrides,
    });

  it('cancela un draft: registra state_changed draft→cancelled', async () => {
    const prismaMock = createPrismaMock({
      orders: ['updateMany', 'update'],
      order_items: ['findMany'],
      payments: ['findMany', 'update'],
      table_sessions: ['findFirst'],
      invoices: ['findMany', 'findFirst'],
      accounts_receivable: ['findMany', 'update'],
      order_installments: ['updateMany'],
      kitchen_ticket_items: ['findMany'],
    });
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([]);
    prismaMock.invoices.findMany.mockResolvedValue([]);
    prismaMock.accounts_receivable.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'draft' }]);
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, store_id: 100, state: 'cancelled' });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.table_sessions.findFirst.mockResolvedValue(null);

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      { getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: { enabled: true } } }) } as any,
      { getActiveSession: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { createManualMovement: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { releaseReservationsByReference: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined,
      { recordCancellationPendingRefunds: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined,
      orderHistoryService as any,
    );

    const draft = { ...cancelableOrder(), state: 'draft', order_items: [] };
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(draft);

    await expect(service.cancelOrder(ORDER_ID, { reason: 'El cliente desistió' } as any)).resolves.toMatchObject({
      state: 'cancelled',
    });

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'state_changed',
        fromState: 'draft',
        toState: 'cancelled',
      }),
    );
  });
});

describe('OrderFlowService.deliverOrderItem — item_delivered', () => {
  const ORDER_ID = 2001;
  const ITEM_ID = 701;
  const STORE_ID = 4;
  const TICKET_ID = 55;

  it('estampa entrega y registra item_delivered con el actor', async () => {
    const eventEmitter = { emit: jest.fn() };
    const kitchenFireService = { emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined) };
    const orderView = {
      id: ORDER_ID,
      store_id: STORE_ID,
      state: 'processing',
      delivery_type: 'direct_delivery',
      stores: { organization_id: 9 },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: { findFirst: jest.fn().mockResolvedValue(orderView) },
      // kitchen_mode (modo cocina fisica): sin ajustes => 'virtual'.
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: ITEM_ID,
          order_id: ORDER_ID,
          product_name: 'Pollo asado',
          item_type: 'prepared',
          delivered_at: null,
          kitchen_ticket_items: [{ id: 900, status: 'ready' }],
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue({ id: 900, status: 'ready', kitchen_ticket_id: TICKET_ID }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ status: 'delivered' }]),
      },
      kitchen_tickets: {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ status: 'delivered' }]),
      },
    };
    // `deliverOrderItem` (plan order-truth-and-invoice-tz paso 5) envuelve el
    // commit de stock + stamp + historial en `this.prisma.$transaction`. La
    // convención del repo (`src/testing/prisma-mock.ts`) resuelve el callback
    // contra el MISMO mock, así que las llamadas hechas con `tx` adentro
    // (`tx.order_items.updateMany`, `orderHistoryService.record(tx, ...)`)
    // siguen viendo `prismaMock` — igual que afirma este test más abajo.
    prismaMock.$transaction = jest.fn((cb: any) => cb(prismaMock));
    // QUI-1192 r8: the delivery takes the order lifecycle lock (order row + payments).
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    const orderStockCommit = {
      commitOrderLines: jest.fn().mockResolvedValue(undefined),
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitter as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      orderStockCommit as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any,
      undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(orderView);

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 9,
        type: 'item_delivered',
        orderItemId: ITEM_ID,
        actorUserId: null,
      }),
    );
    expect(orderHistoryService.record.mock.calls[0][1]).not.toHaveProperty('payload');

    // QUI-1458 — «Entregas automáticas»: la misma entrega, y el historial lo dice.
    await service.deliverOrderItem(ORDER_ID, ITEM_ID, { returnOrder: false, automatic: true });
    expect(orderHistoryService.record).toHaveBeenLastCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'item_delivered', payload: { automatic: true } }),
    );

    // Lo que costó queda guardado para el asiento de la venta, también a mano.
    orderStockCommit.commitOrderLines.mockResolvedValue({ totalCost: 1200, committedItemCount: 1 });
    await service.deliverOrderItem(ORDER_ID, ITEM_ID, { returnOrder: false });
    expect(orderHistoryService.record).toHaveBeenLastCalledWith(
      prismaMock,
      expect.objectContaining({ type: 'item_delivered', payload: { stock_cost: 1200 } }),
    );
  });
});

describe('OrderFlowService.deliverOrderItem — la barra aún no lo marca listo (QUI-1366)', () => {
  it('la mesa y la orden no pueden entregarlo: 409 con la estación, sin sello ni descuento', async () => {
    const prismaMock: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: 2001,
          store_id: 4,
          state: 'processing',
          stores: { organization_id: 9, industries: ['restaurant'] },
        }),
      },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: 701,
          order_id: 2001,
          product_name: 'Cerveza',
          item_type: 'physical',
          skip_kds: true,
          products: { product_type: 'physical' },
          delivered_at: null,
          kitchen_ticket_items: [
            {
              id: 900,
              status: 'pending',
              is_delivery_only: true,
              kitchen_ticket: { kds: { name: 'Barra' } },
            },
          ],
        }),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    const commitOrderLines = jest.fn();
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { commitOrderLines } as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: 2001,
      store_id: 4,
      state: 'processing',
      stores: { organization_id: 9, industries: ['restaurant'] },
    });

    const err = await service.deliverOrderItem(2001, 701).catch((e: any) => e);

    expect(err.errorCode).toBe('ORDER_ITEM_NOT_DELIVERABLE');
    expect(JSON.stringify(err.getResponse())).toContain('todavía no está listo en Barra');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(commitOrderLines).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.deliverOrderItem — doble toque concurrente (QUI-1278)', () => {
  const ORDER_ID = 2001;
  const ITEM_ID = 701;

  it('si otro toque ya la entregó mientras esperaba el lock, no vuelve a estampar, descontar ni registrar historial', async () => {
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: 4,
          state: 'processing',
          stores: { organization_id: 9 },
        }),
      },
      order_items: {
        findFirst: jest
          .fn()
          // Lectura previa (fuera del lock): aún sin entregar.
          .mockResolvedValueOnce({
            id: ITEM_ID,
            order_id: ORDER_ID,
            product_name: 'Agua',
            item_type: 'physical',
            skip_kds: true,
            products: { product_type: 'physical' },
            delivered_at: null,
            kitchen_ticket_items: [{ id: 900, status: 'ready' }],
          })
          // Relectura bajo el lock: el primer toque ya la entregó.
          .mockResolvedValueOnce({
            cancelled_at: null,
            delivered_at: new Date('2026-12-01T12:00:00Z'),
            kitchen_ticket_items: [{ status: 'delivered' }],
          }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue({ id: 900, status: 'delivered', kitchen_ticket_id: 55 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ status: 'delivered' }]),
      },
      kitchen_tickets: {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ status: 'delivered' }]),
      },
    };
    prismaMock.$transaction = jest.fn((cb: any) => cb(prismaMock));
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    const orderStockCommit = { commitOrderLines: jest.fn().mockResolvedValue(undefined) };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      orderStockCommit as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      { emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      store_id: 4,
      state: 'processing',
      delivery_type: 'direct_delivery',
      stores: { organization_id: 9 },
    });

    await service.deliverOrderItem(ORDER_ID, ITEM_ID);

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(orderStockCommit.commitOrderLines).not.toHaveBeenCalled();
    expect(prismaMock.order_items.updateMany).not.toHaveBeenCalled();
    expect(orderHistoryService.record).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.cancelOrderItem — item_cancelled', () => {
  const ORDER_ID = 1017;
  const ITEM_ID = 501;

  const unfiredItem = () => ({
    id: ITEM_ID,
    product_name: 'Bandeja paisa',
    inventory_consumed_at_fire: false,
    cancelled_at: null,
    kitchen_ticket_items: [],
  });

  it('cancela un ítem no disparado y registra item_cancelled con motivo + tipo', async () => {
    const txMock: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      kitchen_tickets: { findFirst: jest.fn().mockResolvedValue(null) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ total_price: 50000, order_item_taxes: [] }]),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: { findFirst: jest.fn().mockResolvedValue(unfiredItem()) },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
    };
    const kitchenFireService = {
      cancelTicketInTx: jest.fn().mockResolvedValue(undefined),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any, {} as any, {} as any, {} as any,
      stockLevelManager as any,
      {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any,
      undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      store_id: 4,
      state: 'created',
      stores: { organization_id: 9 },
    });

    await service.cancelOrderItem(ORDER_ID, ITEM_ID, 'cliente se arrepintió');

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      txMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 4,
        organizationId: 9,
        type: 'item_cancelled',
        orderItemId: ITEM_ID,
        payload: expect.objectContaining({
          reason: 'cliente se arrepintió',
          cancellation_type: 'before_fire',
        }),
      }),
    );
  });
});

describe('OrderFlowService.cancelDeliveredOrderItem — item_delivery_reverted', () => {
  const ORDER_ID = 4017;
  const ITEM_ID = 801;

  it('reversa una entrega y registra item_delivery_reverted con destino', async () => {
    const txMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        // Se vuelve a leer con la orden bloqueada (QUI-1440).
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null, quantity: 2 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ total_price: 30000, order_item_taxes: [] }]),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: ITEM_ID,
          product_id: 11,
          product_variant_id: null,
          product_name: 'Pollo asado',
          quantity: 2,
          delivered_at: new Date('2026-09-10T12:00:00.000Z'),
          cancelled_at: null,
          // H2/H4 — `cancelDeliveredOrderItem` selects this to resolve the
          // ticket the item was fired under; empty ⇒ no ticket resolvable.
          kitchen_ticket_items: [],
        }),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
      // `inventory_committed` no viene en el fixture de `order_items.findFirst`
      // (undefined ⇒ falsy) ⇒ `cancelDeliveredOrderItem` toma la rama "nunca
      // comprometido" y libera la reserva en vez de reponer stock.
      releaseReservationQuantity: jest.fn().mockResolvedValue(undefined),
    };
    const auditService = { logCustom: jest.fn().mockResolvedValue(undefined) };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any, {} as any, {} as any, {} as any,
      stockLevelManager as any,
      {} as any, {} as any,
      auditService as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'created',
      store_id: 4,
      active_financial_split_id: null,
      payments: [],
      stores: { organization_id: 9 },
    });

    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'mosca en el plato', 'waste');

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      txMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: 4,
        organizationId: 9,
        type: 'item_delivery_reverted',
        orderItemId: ITEM_ID,
        actorUserId: null,
        payload: expect.objectContaining({ reason: 'mosca en el plato', destination: 'waste' }),
      }),
    );
  });
  it('reversa con reingreso de una línea de PESO ya descontada repone 180 g, no 1', async () => {
    const txMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'created' }]),
      kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        // Se vuelve a leer con la orden bloqueada (QUI-1440).
        findFirst: jest.fn().mockResolvedValue({ cancelled_at: null, quantity: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([{ total_price: 30000, order_item_taxes: [] }]),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({ active_financial_split_id: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const prismaMock: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: ITEM_ID,
          product_id: 11,
          product_variant_id: null,
          product_name: 'Queso costeño',
          quantity: 1,
          weight: '0.180',
          weight_unit: 'kg',
          stock_units_consumed: 180,
          inventory_committed: true,
          delivered_at: new Date('2026-09-10T12:00:00.000Z'),
          cancelled_at: null,
          // H2/H4 — `cancelDeliveredOrderItem` selects this to resolve the
          // ticket the item was fired under; empty ⇒ no ticket resolvable.
          kitchen_ticket_items: [],
        }),
      },
      $transaction: jest.fn((cb: any) => cb(txMock)),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
      // `inventory_committed` no viene en el fixture de `order_items.findFirst`
      // (undefined ⇒ falsy) ⇒ `cancelDeliveredOrderItem` toma la rama "nunca
      // comprometido" y libera la reserva en vez de reponer stock.
      releaseReservationQuantity: jest.fn().mockResolvedValue(undefined),
    };
    const auditService = { logCustom: jest.fn().mockResolvedValue(undefined) };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };

    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any, {} as any, {} as any, {} as any,
      stockLevelManager as any,
      {} as any, {} as any,
      auditService as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue({
      id: ORDER_ID,
      state: 'created',
      store_id: 4,
      active_financial_split_id: null,
      payments: [],
      stores: { organization_id: 9 },
    });

    await service.cancelDeliveredOrderItem(ORDER_ID, ITEM_ID, 'cliente devolvió', 'restock');

    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 11, quantity_change: 180, movement_type: 'return' }),
      txMock,
    );
    expect(stockLevelManager.releaseReservationQuantity).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.reconcileOrderFromDispatch — source listener', () => {
  const ORDER_ID = 55;
  const STORE_ID = 10;

  it('parcial (anyFulfilled, !allFulfilled) → shipped: registra state_changed con source listener', async () => {
    const prismaMock: any = {
      // Flujos P1.1: the generic state write runs in a transaction.
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prismaMock)),
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          state: 'processing',
          delivery_type: 'home_delivery',
          remaining_balance: 5000,
        }),
        findUnique: jest.fn().mockImplementation(async (args: any) => {
          if (args?.select?.internal_notes !== undefined) return { internal_notes: null };
          return {
            state: 'processing',
            store_id: STORE_ID,
            order_number: 'DSP-1',
            stores: { organization_id: 1 },
          };
        }),
        update: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: STORE_ID,
          stores: { id: STORE_ID, name: 'Test Store', store_code: 'T1' },
          order_items: [],
          payments: [],
        }),
      },
      dispatch_notes: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, status: 'delivered' },
          { id: 2, status: 'confirmed' },
        ]),
        count: jest.fn().mockResolvedValue(0),
      },
      dispatch_route_stops: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );

    await service.reconcileOrderFromDispatch(ORDER_ID, STORE_ID);

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        storeId: STORE_ID,
        type: 'state_changed',
        fromState: 'processing',
        toState: 'shipped',
        source: 'listener',
      }),
    );
  });
});

describe('OrderFlowService.autoFinishDeliveredOrders — source job', () => {
  it('finaliza una orden delivered vencida y registra state_changed con source job', async () => {
    const ORDER_ID = 9001;
    const prismaMock = createPrismaMock({ orders: ['findMany', 'findUnique', 'update'], order_items: ['findMany'] });
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.orders.findMany
      .mockResolvedValueOnce([{ id: ORDER_ID }]) // pass 1 (ecommerce)
      .mockResolvedValueOnce([]); // pass 2 (restaurant)
    prismaMock.orders.findUnique.mockImplementation(async (args: any) => {
      if (args?.select?.internal_notes !== undefined) return { internal_notes: null };
      return {
        state: 'delivered',
        store_id: 100,
        order_number: 'ORD-9',
        stores: { organization_id: 1 },
      };
    });
    prismaMock.orders.update.mockResolvedValue({
      id: ORDER_ID,
      store_id: 100,
      stores: { id: 100, name: 'Test Store', store_code: 'T1', organization_id: 1 },
      order_items: [],
      payments: [],
    });
    const orderStockCommit = { commitOrderDelivery: jest.fn().mockResolvedValue({ totalCost: 0 }) };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
      orderStockCommit as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);

    const finished = await service.autoFinishDeliveredOrders();

    expect(finished).toBe(1);
    expect(orderHistoryService.record).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        orderId: ORDER_ID,
        type: 'state_changed',
        toState: 'finished',
        source: 'job',
      }),
    );
  });
});

describe('OrderFlowService.applyDispatchCodPayment — payment_registered (listener)', () => {
  const ORDER_ID = 7301;
  const STORE_ID = 42;
  const NOTE_ID = 88;
  const PAYMENT_ID = 6601;

  const build = () => {
    const prismaMock = createPrismaMock({
      dispatch_notes: ['findFirst'],
      payments: ['findFirst', 'findMany', 'create', 'updateMany'],
      orders: ['findFirst', 'updateMany'],
    });
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({ order_id: ORDER_ID });
    prismaMock.payments.findFirst.mockResolvedValue(null);
    prismaMock.orders.findFirst.mockResolvedValue({
      id: ORDER_ID,
      currency: 'COP',
      total_paid: 20000,
      remaining_balance: 30000,
      customer_id: 12,
      stores: { organization_id: 3 },
    });
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.payments.create.mockResolvedValue({ id: PAYMENT_ID });
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    return { prismaMock, orderHistoryService, service };
  };

  it('rechaza el recaudo con SPLIT_ACCOUNT_LOCKED si la orden tiene cuentas independientes', async () => {
    const { prismaMock, orderHistoryService, service } = build();
    prismaMock.orders.findFirst.mockResolvedValue({
      id: ORDER_ID, currency: 'COP', total_paid: 0, remaining_balance: 30000,
      customer_id: 12, active_financial_split_id: 5, stores: { organization_id: 3 },
    });

    const error: any = await service
      .applyDispatchCodPayment({
        storeId: STORE_ID, dispatchNoteId: NOTE_ID, amount: 30000, correlationKey: 'k-split',
      })
      .catch((failure) => failure);

    expect(error.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(orderHistoryService.record).not.toHaveBeenCalled();
  });

  it('registra payment_registered en la MISMA tx del payments.create, con id/monto/método y source listener', async () => {
    const { prismaMock, orderHistoryService, service } = build();

    await service.applyDispatchCodPayment({
      storeId: STORE_ID,
      dispatchNoteId: NOTE_ID,
      stopId: 5,
      amount: 30000,
      correlationKey: 'dispatch_route_stop:5',
      paymentMethod: 'transfer',
      collectedByUserId: 33,
    });

    // QUI-1284 — cobra quien liquidó la parada.
    expect(prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ collected_by_user_id: 33 }) }),
    );

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(orderHistoryService.record).toHaveBeenCalledTimes(1);
    expect(orderHistoryService.record).toHaveBeenCalledWith(prismaMock, {
      orderId: ORDER_ID,
      storeId: STORE_ID,
      organizationId: 3,
      type: 'payment_registered',
      paymentId: PAYMENT_ID,
      amount: 30000,
      source: 'listener',
      payload: {
        payment_method: 'transfer',
        correlation_key: 'dispatch_route_stop:5',
        dispatch_note_id: NOTE_ID,
        stop_id: 5,
      },
    });
    // El helper no transiciona `orders.state`: jamás un state_changed.
    expect(
      orderHistoryService.record.mock.calls.some(([, evt]: any) => evt.type === 'state_changed'),
    ).toBe(false);
  });

  it('monto aplicado se recorta al saldo; método default cash; source explícito gana', async () => {
    const { orderHistoryService, service } = build();

    await service.applyDispatchCodPayment({
      storeId: STORE_ID,
      dispatchNoteId: NOTE_ID,
      amount: 45000,
      correlationKey: `dispatch_note:${NOTE_ID}`,
      source: 'job',
    });

    expect(orderHistoryService.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'payment_registered',
        paymentId: PAYMENT_ID,
        amount: 30000,
        source: 'job',
        payload: expect.objectContaining({ payment_method: 'cash', stop_id: null }),
      }),
    );
  });

  it('NO-OP idempotente (pago ya existe): no escribe pago ni evento', async () => {
    const { prismaMock, orderHistoryService, service } = build();
    prismaMock.payments.findFirst.mockResolvedValue({ id: 1 });

    await service.applyDispatchCodPayment({
      storeId: STORE_ID,
      dispatchNoteId: NOTE_ID,
      amount: 30000,
      correlationKey: `dispatch_note:${NOTE_ID}`,
    });

    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(orderHistoryService.record).not.toHaveBeenCalled();
  });
});

describe('OrderFlowService.cancelOrder — item_cancelled en cascada (cascade: true)', () => {
  const ORDER_ID = 9101;
  const PENDING_ITEM = 701;
  const ADVANCED_ITEM = 702;
  const UNFIRED_ITEM = 703;

  it('registra un item_cancelled por ítem KDS cancelado en cascada y un único state_changed', async () => {
    const prismaMock = createPrismaMock({
      orders: ['updateMany', 'update'],
      order_items: ['findMany', 'update'],
      payments: ['findMany', 'update'],
      table_sessions: ['findFirst'],
      invoices: ['findMany', 'findFirst'],
      accounts_receivable: ['findMany', 'update'],
      order_installments: ['updateMany'],
      kitchen_tickets: ['findFirst'],
      kitchen_ticket_items: ['findFirst', 'findMany'],
    });
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
    prismaMock.invoices.findMany.mockResolvedValue([]);
    prismaMock.accounts_receivable.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    const prepared = { product_type: 'prepared' };
    prismaMock.order_items.findMany.mockResolvedValueOnce([
      {
        id: PENDING_ITEM,
        inventory_consumed_at_fire: true,
        cancelled_at: null,
        products: prepared,
        kitchen_ticket_items: [{ kitchen_ticket_id: 55, kitchen_ticket: { id: 55, status: 'pending' } }],
      },
      {
        id: ADVANCED_ITEM,
        inventory_consumed_at_fire: true,
        cancelled_at: null,
        products: prepared,
        kitchen_ticket_items: [{ kitchen_ticket_id: 56, kitchen_ticket: { id: 56, status: 'ready' } }],
      },
      {
        id: UNFIRED_ITEM,
        inventory_consumed_at_fire: false,
        cancelled_at: null,
        products: { product_type: 'physical' },
        kitchen_ticket_items: [],
      },
    ]);
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.order_items.update.mockResolvedValue({});
    prismaMock.kitchen_tickets.findFirst.mockImplementation(async ({ where }: any) => ({
      status: where.id === 55 ? 'pending' : 'ready',
    }));
    prismaMock.kitchen_ticket_items.findFirst.mockResolvedValue({ status: 'ready' });
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, store_id: 100, state: 'cancelled' });
    prismaMock.payments.update.mockResolvedValue({});
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.table_sessions.findFirst.mockResolvedValue(null);

    const kitchenFireService = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      { getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: { enabled: true } } }) } as any,
      { getActiveSession: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { createManualMovement: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { releaseReservationsByReference: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any, undefined, undefined,
      { recordCancellationPendingRefunds: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      buildOrder({
        id: ORDER_ID,
        store_id: 100,
        state: 'processing',
        order_number: 'POS-9',
        internal_notes: null,
        stores: { organization_id: 1 },
        payments: [],
        order_items: [],
      }),
    );
    jest.spyOn(service as any, 'disposeConsumedPreparedLeaves').mockResolvedValue([]);
    jest.spyOn(service as any, 'auditPreparedDispositionInTx').mockResolvedValue(undefined);

    await service.cancelOrder(
      ORDER_ID,
      { reason: '  Mesa se fue  ', kitchenDisposition: 'waste' } as any,
    );

    const calls = orderHistoryService.record.mock.calls.map(([, evt]: any) => evt);
    const itemEvents = calls.filter((evt: any) => evt.type === 'item_cancelled');
    expect(itemEvents).toEqual([
      {
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'item_cancelled',
        orderItemId: PENDING_ITEM,
        payload: { reason: 'Mesa se fue', cancellation_type: 'after_fire_reused', cascade: true },
      },
      {
        orderId: ORDER_ID,
        storeId: 100,
        organizationId: 1,
        type: 'item_cancelled',
        orderItemId: ADVANCED_ITEM,
        // QUI-1349 — el plato ya estaba listo al cancelar.
        payload: { reason: 'Mesa se fue', cancellation_type: 'after_fire_waste', cascade: true, kitchen_ready: true },
      },
    ]);
    // El ítem no disparado no se cancela a nivel ítem → sin evento.
    expect(itemEvents.some((evt: any) => evt.orderItemId === UNFIRED_ITEM)).toBe(false);
    // Exactamente UN state_changed a nivel orden (el que ya existía).
    const stateEvents = calls.filter((evt: any) => evt.type === 'state_changed');
    expect(stateEvents).toEqual([
      expect.objectContaining({ fromState: 'processing', toState: 'cancelled', orderId: ORDER_ID }),
    ]);
    // Todos dentro de la tx (el mock de $transaction entrega el mismo prismaMock).
    for (const [tx] of orderHistoryService.record.mock.calls) expect(tx).toBe(prismaMock);
  });

  it('disposición reuse: el item_cancelled avanzado lleva cancellation_type after_fire_reused', async () => {
    const prismaMock = createPrismaMock({
      orders: ['updateMany', 'update'],
      order_items: ['findMany', 'update'],
      payments: ['findMany', 'update'],
      table_sessions: ['findFirst'],
      invoices: ['findMany', 'findFirst'],
      accounts_receivable: ['findMany', 'update'],
      order_installments: ['updateMany'],
      inventory_transactions: ['findMany'],
      kitchen_ticket_items: ['findFirst', 'findMany'],
    });
    mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
    prismaMock.invoices.findMany.mockResolvedValue([]);
    prismaMock.accounts_receivable.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw = jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]);
    prismaMock.order_items.findMany.mockResolvedValueOnce([
      {
        id: ADVANCED_ITEM,
        inventory_consumed_at_fire: true,
        cancelled_at: null,
        products: { product_type: 'prepared' },
        kitchen_ticket_items: [{ kitchen_ticket_id: 56, kitchen_ticket: { id: 56, status: 'in_preparation' } }],
      },
    ]);
    prismaMock.order_items.findMany.mockResolvedValue([]);
    prismaMock.order_items.update.mockResolvedValue({});
    prismaMock.inventory_transactions.findMany.mockResolvedValue([]);
    prismaMock.kitchen_ticket_items.findFirst.mockResolvedValue({ status: 'in_preparation' });
    prismaMock.kitchen_ticket_items.findMany.mockResolvedValue([]);
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.orders.update.mockResolvedValue({ id: ORDER_ID, store_id: 100, state: 'cancelled' });
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.table_sessions.findFirst.mockResolvedValue(null);

    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const kitchenFireService = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn().mockResolvedValue(undefined),
    };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      { emit: jest.fn() } as any,
      { getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: { enabled: true } } }) } as any,
      { getActiveSession: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { createManualMovement: jest.fn().mockResolvedValue({ id: 1 }) } as any,
      { releaseReservationsByReference: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any,
      { log: jest.fn().mockResolvedValue(undefined), logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      kitchenFireService as any, undefined, undefined,
      { recordCancellationPendingRefunds: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined,
      orderHistoryService as any,
    );
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(
      buildOrder({
        id: ORDER_ID,
        store_id: 100,
        state: 'processing',
        order_number: 'POS-9',
        internal_notes: null,
        stores: { organization_id: 1 },
        payments: [],
        order_items: [],
      }),
    );
    jest.spyOn(service as any, 'disposeConsumedPreparedLeaves').mockResolvedValue([]);
    jest.spyOn(service as any, 'auditPreparedDispositionInTx').mockResolvedValue(undefined);

    await service.cancelOrder(ORDER_ID, { reason: 'Error de comanda', kitchenDisposition: 'reuse' } as any);

    expect(orderHistoryService.record).toHaveBeenCalledWith(prismaMock, {
      orderId: ORDER_ID,
      storeId: 100,
      organizationId: 1,
      type: 'item_cancelled',
      orderItemId: ADVANCED_ITEM,
      payload: { reason: 'Error de comanda', cancellation_type: 'after_fire_reused', cascade: true },
    });
  });
});

describe('OrderFlowService.applyDispatchCodPayment — credit orders (payment_form 2, route collection)', () => {
  const ORDER_ID = 7401;
  const STORE_ID = 42;
  const NOTE_ID = 89;
  const PAYMENT_ID = 6701;

  const build = (orderOverrides: Record<string, unknown> = {}) => {
    const prismaMock = createPrismaMock({
      dispatch_notes: ['findFirst'],
      payments: ['findFirst', 'findMany', 'create', 'updateMany'],
      orders: ['findFirst', 'updateMany'],
      order_installments: ['findMany', 'update'],
    });
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({ order_id: ORDER_ID });
    prismaMock.payments.findFirst.mockResolvedValue(null);
    prismaMock.orders.findFirst.mockResolvedValue({
      id: ORDER_ID,
      order_number: 'ORD-7401',
      currency: 'COP',
      total_paid: 0,
      remaining_balance: 300,
      customer_id: 12,
      payment_form: '2',
      credit_type: 'installments',
      active_financial_split_id: null,
      stores: { organization_id: 3 },
      ...orderOverrides,
    });
    prismaMock.payments.findMany.mockResolvedValue([]);
    prismaMock.payments.create.mockResolvedValue({ id: PAYMENT_ID });
    prismaMock.orders.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.order_installments.findMany.mockResolvedValue([
      { id: 1, installment_number: 1, amount_paid: 0, remaining_balance: 100 },
      { id: 2, installment_number: 2, amount_paid: 0, remaining_balance: 200 },
    ]);
    const eventEmitter = { emit: jest.fn() };
    const orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    const service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitter as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      undefined, undefined, undefined, undefined, undefined, undefined,
      orderHistoryService as any,
    );
    return { prismaMock, eventEmitter, service };
  };

  const input = (amount: number, extra: Record<string, unknown> = {}) => ({
    storeId: STORE_ID,
    dispatchNoteId: NOTE_ID,
    stopId: 9,
    amount,
    correlationKey: 'dispatch_route_stop:9',
    ...extra,
  });

  it('cuotas: el recaudo parcial abona las cuotas en orden de número, baja el saldo y avisa a la CxC', async () => {
    const { prismaMock, eventEmitter, service } = build();

    await service.applyDispatchCodPayment(input(150));

    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { total_paid: 150, remaining_balance: 150 },
      }),
    );
    expect(prismaMock.order_installments.update).toHaveBeenCalledTimes(2);
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(1, {
      where: { id: 1 },
      data: expect.objectContaining({ amount_paid: 100, remaining_balance: 0, state: 'paid' }),
    });
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(2, {
      where: { id: 2 },
      data: expect.objectContaining({ amount_paid: 50, remaining_balance: 150, state: 'partial' }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({
        order_id: ORDER_ID,
        payment_id: PAYMENT_ID,
        amount: 150,
        store_id: STORE_ID,
        organization_id: 3,
      }),
    );
  });

  it('crédito libre con recaudo total: salda la orden, no toca cuotas y avisa a la CxC', async () => {
    const { prismaMock, eventEmitter, service } = build({ credit_type: 'free' });

    await service.applyDispatchCodPayment(input(300));

    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 300, remaining_balance: 0 } }),
    );
    expect(prismaMock.order_installments.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({ order_id: ORDER_ID, amount: 300 }),
    );
  });

  it('contra entrega (payment_form distinto de 2): sin cuotas ni evento de CxC', async () => {
    const { prismaMock, eventEmitter, service } = build({ payment_form: '1', credit_type: null });

    await service.applyDispatchCodPayment(input(300));

    expect(prismaMock.order_installments.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'installment_payment.received',
      expect.anything(),
    );
  });

  it('reintento con la misma llave: NO-OP, sin doble abono ni segundo evento', async () => {
    const { prismaMock, eventEmitter, service } = build();
    prismaMock.payments.findFirst.mockResolvedValue({ id: PAYMENT_ID });

    await service.applyDispatchCodPayment(input(150));

    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(prismaMock.order_installments.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('cuotas con retención: la orden y las cuotas consumen C + W, el pago en caja es solo C y el evento lleva W y su desglose', async () => {
    const { prismaMock, eventEmitter, service } = build();

    await service.applyDispatchCodPayment(
      input(100, { withholdingAmount: 20, withholdingBreakdown: { retefuente: 20 } }),
    );

    expect(prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 100 }) }),
    );
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 100, remaining_balance: 180 } }),
    );
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(1, {
      where: { id: 1 },
      data: expect.objectContaining({ amount_paid: 100, state: 'paid' }),
    });
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(2, {
      where: { id: 2 },
      data: expect.objectContaining({ amount_paid: 20, remaining_balance: 180, state: 'partial' }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({
        amount: 100,
        withholding_amount: 20,
        withholding_breakdown: { retefuente: 20 },
      }),
    );
  });

  it('cuotas con C = 0 y W > 0: se aplica W (saldo, cuotas, evento) con fila de pago en 0 que lleva la llave de idempotencia', async () => {
    const { prismaMock, eventEmitter, service } = build();

    await service.applyDispatchCodPayment(
      input(0, { withholdingAmount: 20, withholdingBreakdown: { retefuente: 20 } }),
    );

    expect(prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 0, gateway_reference: 'dispatch_route_stop:9' }),
      }),
    );
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 0, remaining_balance: 280 } }),
    );
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(1, {
      where: { id: 1 },
      data: expect.objectContaining({ amount_paid: 20, remaining_balance: 80, state: 'partial' }),
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({ amount: 0, withholding_amount: 20, withholding_breakdown: { retefuente: 20 } }),
    );
  });

  it('C = 0 y W = 0 en crédito: NO-OP (sin fila de pago)', async () => {
    const { prismaMock, eventEmitter, service } = build();
    await service.applyDispatchCodPayment(input(0));
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  // QUI-1376: lo que retuvo el cliente ya no se le sigue debiendo a la orden.
  it('contra entrega con C = 0 y retención: la orden baja lo retenido, sin plata', async () => {
    const { prismaMock, service } = build({ payment_form: '1', credit_type: null });
    await service.applyDispatchCodPayment(
      input(0, { withholdingAmount: 20, withholdingBreakdown: { retefuente: 20 } }),
    );
    expect(prismaMock.payments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 0, withheld_amount: 20 }),
    });
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 0, remaining_balance: 280 } }),
    );
  });

  it('contra entrega con C = 0 y sin retención: NO-OP', async () => {
    const { prismaMock, service } = build({ payment_form: '1', credit_type: null });
    expect(await service.applyDispatchCodPayment(input(0))).toBeNull();
    expect(prismaMock.payments.create).not.toHaveBeenCalled();
  });

  it('sobrecobro (C + W > saldo): W entra primero, el efectivo se recorta al resto y el saldo cierra en 0 con W intacta', async () => {
    const { prismaMock, eventEmitter, service } = build();

    await service.applyDispatchCodPayment(
      input(250, { withholdingAmount: 100, withholdingBreakdown: { retefuente: 100 } }),
    );

    expect(prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 200 }) }),
    );
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 200, remaining_balance: 0 } }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({ amount: 200, withholding_amount: 100, withholding_breakdown: { retefuente: 100 } }),
    );
  });

  it('B2: crédito sin stopId (remisión facturada): NO-OP, nada de cuotas ni evento ni pago', async () => {
    const { prismaMock, eventEmitter, service } = build();

    await service.applyDispatchCodPayment({
      storeId: STORE_ID,
      dispatchNoteId: NOTE_ID,
      amount: 300,
      correlationKey: `dispatch_note:${NOTE_ID}`,
    });

    expect(prismaMock.payments.create).not.toHaveBeenCalled();
    expect(prismaMock.order_installments.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('cod-auto-invoicing S6: contra entrega facturada a crédito, remisión cobrada sin planilla: salda la cartera una sola vez', async () => {
    const { prismaMock, eventEmitter, service } = build({ credit_type: 'free' });
    // 1.ª consulta: llave de idempotencia libre; 2.ª: la promesa contra entrega anulada.
    prismaMock.payments.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 90 });

    await service.applyDispatchCodPayment({
      storeId: STORE_ID,
      dispatchNoteId: NOTE_ID,
      amount: 300,
      correlationKey: `dispatch_note:${NOTE_ID}`,
    });

    expect(prismaMock.payments.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        order_id: ORDER_ID,
        store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
      },
      select: { id: true },
    });
    expect(prismaMock.payments.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.payments.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 300,
          gateway_reference: `dispatch_note:${NOTE_ID}`,
          gateway_response: expect.objectContaining({ payment_type: 'dispatch_note' }),
        }),
      }),
    );
    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 300, remaining_balance: 0 } }),
    );
    // Un solo asiento: el de cartera (DR Caja / CR CxC), nunca un payment.received.
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'installment_payment.received',
      expect.objectContaining({ order_id: ORDER_ID, amount: 300 }),
    );
  });

  it('crédito sin retención: el evento no lleva campos de retención (comportamiento previo)', async () => {
    const { eventEmitter, service } = build();

    await service.applyDispatchCodPayment(input(150));

    const payload = (eventEmitter.emit.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('withholding_amount');
    expect(payload).not.toHaveProperty('withholding_breakdown');
  });

  it('contra entrega con retención: el saldo baja C + W y el pago guarda lo retenido (QUI-1376)', async () => {
    const { prismaMock, eventEmitter, service } = build({ payment_form: '1', credit_type: null });

    await service.applyDispatchCodPayment(
      input(100, { withholdingAmount: 20, withholdingBreakdown: { retefuente: 20 } }),
    );

    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { total_paid: 100, remaining_balance: 180 } }),
    );
    expect(prismaMock.payments.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 100, withheld_amount: 20 }),
    });
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'installment_payment.received',
      expect.anything(),
    );
  });

  it('allocateCreditPaymentToInstallments: respeta installment_id primero y el resto en orden', async () => {
    const { prismaMock, service } = build();
    prismaMock.order_installments.findFirst = jest
      .fn()
      .mockResolvedValue({ id: 2, amount_paid: 0, remaining_balance: 200 });
    prismaMock.order_installments.findMany.mockResolvedValue([
      { id: 1, installment_number: 1, amount_paid: 0, remaining_balance: 100 },
    ]);

    await (service as any).allocateCreditPaymentToInstallments(prismaMock, ORDER_ID, 250, 2);

    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(1, {
      where: { id: 2 },
      data: expect.objectContaining({ amount_paid: 200, remaining_balance: 0, state: 'paid' }),
    });
    expect(prismaMock.order_installments.update).toHaveBeenNthCalledWith(2, {
      where: { id: 1 },
      data: expect.objectContaining({ amount_paid: 50, remaining_balance: 50, state: 'partial' }),
    });
  });
});
