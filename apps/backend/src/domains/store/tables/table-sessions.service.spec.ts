import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { TableSessionsService } from './table-sessions.service';
import { TablesService } from './tables.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
// F-165: `resolveOrderLineFinals` (vía `findOne`) sólo expone `.total` — para
// observar `unclosed_residual_cents` (el campo que declara el contrato
// closest-below, F-158) hay que llamar al kernel directamente con los mismos
// insumos, igual que en `final-price.util.spec.ts`.
import { resolveLineTotals } from '../taxes/utils/tax-inclusive-math.util';

describe('TableSessionsService — open + addItems (Fase E smoke)', () => {
  let service: TableSessionsService;
  let tablesService: TablesService;
  let settingsService: any;
  let prismaMock: any;
  let context: any;
  let orderHistory: { record: jest.Mock; recordMany: jest.Mock };
  let orderFlowService: {
    markItemDelivered: jest.Mock;
    settlePaidTableOrder: jest.Mock;
    markFinishPendingAfterPayment: jest.Mock;
    markSaleReadyToCloseInTx: jest.Mock;
    closeMarkedSale: jest.Mock;
  };

  const STORE_ID = 100;
  const USER_ID = 42;

  beforeEach(() => {
    context = {
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
    };

    prismaMock = {
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
      tables: {
        findFirst: jest.fn(),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ status: 'available' }),
        update: jest.fn(),
      },
      table_sessions: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orders: {
        create: jest.fn(),
        update: jest.fn(),
        findFirst: jest.fn(),
        // findUnique se usa para leer `state` antes de mutar (legado).
        // El fix del P0 deja de consultarlo, pero el mock se mantiene para
        // que los asserts `expect(prismaMock.orders.findUnique).not.toHaveBeenCalled()`
        // tengan un spy válido con el cual comparar (jest exige mock o spy).
        findUnique: jest.fn(),
      },
      payments: {
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        // Otros pagos liquidados de la orden (reparto de cuenta dividida).
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      order_items: {
        create: jest.fn(),
        // QUI-1210: lectura fresca de los hechos de la línea antes de cancelar.
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      products: {
        findMany: jest.fn(),
      },
      product_tax_assignments: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      product_variants: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ industries: [] }),
      },
      stock_levels: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ currency: 'COP' }),
      },
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 100, state: 'draft', active_financial_split_id: null }]),
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(context);

    tablesService = {
      getById: jest.fn(),
      getActiveSession: jest.fn(),
    } as any;

    settingsService = {
      getStoreCurrency: jest.fn().mockResolvedValue('COP'),
      // openSession gates anonymous (customer_id null) opens behind
      // pos.allow_anonymous_sales — allow it so the smoke test can open.
      getSettings: jest.fn().mockResolvedValue({
        pos: { allow_anonymous_sales: true },
      }),
    };

    // Deps added after this smoke test was first written. Only
    // notificationsSseService.push is exercised here (emitSessionOpened fires
    // on open); the rest are stubbed so the 10-arg constructor is satisfied.
    const notificationsService = {
      createAndBroadcast: jest.fn().mockResolvedValue(undefined),
      sendToUser: jest.fn().mockResolvedValue(undefined),
    };
    const notificationsSseService = { push: jest.fn() };
    const eventEmitter = { emit: jest.fn() };
    const cashRegisterSessionsService = {
      getActiveSession: jest.fn(),
      assertSessionForSales: jest.fn().mockResolvedValue(undefined),
    };
    const cashRegisterMovementsService = { recordSaleMovement: jest.fn() };
    const kitchenFireService = {
      cancelTicketInTx: jest.fn(),
      emitTicketCancelledEvent: jest.fn(),
      emitTicketUpdatedEvent: jest.fn().mockResolvedValue(undefined),
      emitOpenDeliveryTicketsOfOrder: jest.fn().mockResolvedValue(undefined),
      // QUI-1278: con la entrega por KDS en «No» no se envía nada.
      sendDeliveryLinesInTx: jest
        .fn()
        .mockResolvedValue({ createdTicketIds: [], joinedTicketIds: [], orderItemIds: [] }),
      emitDeliveryTicketsAfterCommit: jest.fn().mockResolvedValue(undefined),
    };
    const stockLevelManager = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      reserveStock: jest.fn().mockResolvedValue(undefined),
      updateStock: jest.fn(),
    };
    const stockValidator = {
      assertLinesAvailable: jest.fn().mockResolvedValue([]),
      resolveEffectiveTracking: jest.fn((product, variant) =>
        variant?.track_inventory_override ?? product?.track_inventory ?? false),
      // docs/plans/no-overselling-stock-guard-plan.md step 9 — strict default
      // (allowOversell=false) preserves every pre-existing assertion
      // byte-for-byte; the oversell-path tests override this per-case.
      resolveInventoryPolicy: jest.fn().mockResolvedValue({
        allowOversell: false,
        allowIngredientOveruse: true,
      }),
    };
    const sellableStockAllocator = {
      allocateForLine: jest.fn(async (_storeId, _productId, _variantId, quantity) => ({
        slices: [{ location_id: 1, quantity }], allocated: quantity,
        available: quantity, shortfall: 0,
      })),
    };
    // Plan order-truth-and-invoice-tz (Step 6) — writer único de order_events.
    orderHistory = {
      record: jest.fn().mockResolvedValue(null),
      recordMany: jest.fn().mockResolvedValue(undefined),
    };
    orderFlowService = {
      markItemDelivered: jest.fn(),
      settlePaidTableOrder: jest.fn().mockResolvedValue(undefined),
      markFinishPendingAfterPayment: jest.fn().mockResolvedValue(undefined),
      markSaleReadyToCloseInTx: jest.fn().mockResolvedValue(false),
      closeMarkedSale: jest.fn().mockResolvedValue(undefined),
    };

    service = new TableSessionsService(
      prismaMock as any,
      tablesService as any,
      settingsService,
      notificationsService as any,
      notificationsSseService as any,
      eventEmitter as any,
      cashRegisterSessionsService as any,
      cashRegisterMovementsService as any,
      kitchenFireService as any,
      stockLevelManager as any,
      orderFlowService as any,
      orderHistory as any,
      stockValidator as any,
      sellableStockAllocator as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('projectOrderPaymentToTableSession (B.1)', () => {
    const orderId = 9001;
    const paymentId = 501;
    const sessionId = 77;
    const paidAt = new Date('2026-09-20T12:00:00.000Z');

    it('does nothing when the order has no table session', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(null);

      await expect(
        service.projectOrderPaymentToTableSession(orderId, paymentId),
      ).resolves.toBeNull();

      expect(prismaMock.table_sessions.findFirst).toHaveBeenNthCalledWith(1, {
        where: { order_id: orderId, store_id: STORE_ID, closed_at: null },
        orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
        select: { id: true, paid_at: true },
      });
      expect(prismaMock.table_sessions.findFirst).toHaveBeenNthCalledWith(2, {
        where: { order_id: orderId, store_id: STORE_ID },
        select: { id: true },
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });

    it('marks the open session inside its own transaction and emits only after commit', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: paidAt, order_id: orderId });
      const push = (service as any).notificationsSseService.push as jest.Mock;
      prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
        const result = await run(prismaMock);
        expect(push).not.toHaveBeenCalled();
        return result;
      });

      const projection = await service.projectOrderPaymentToTableSession(orderId, paymentId);

      expect(projection?.sessionId).toBe(sessionId);
      expect(prismaMock.table_sessions.findUnique).toHaveBeenCalledWith({
        where: { id: sessionId, store_id: STORE_ID },
        select: { id: true, paid_at: true, order_id: true },
      });
      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
        where: { id: sessionId, store_id: STORE_ID, paid_at: null },
        data: { paid_at: expect.any(Date), updated_at: expect.any(Date) },
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({
        type: 'session_paid',
        data: { table_session_id: sessionId, order_id: orderId, payment_id: paymentId },
      }));
    });

    it('rejects only-closed sessions with the typed projection code', async () => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 76 });

      await expect(
        service.projectOrderPaymentToTableSession(orderId, paymentId),
      ).rejects.toMatchObject({
        errorCode: 'POS_TABLE_SESSION_PROJECTION_FAILED_001',
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });

    it('S01.4: closed table session and this payment settles the order: returns null instead of throwing', async () => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 76 });
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100 });
      prismaMock.payments.findMany.mockResolvedValue([
        { id: 400, state: 'succeeded', amount: 40, withheld_amount: 0 },
        { id: paymentId, state: 'succeeded', amount: 60, withheld_amount: 0 },
      ]);

      await expect(
        service.projectOrderPaymentToTableSession(orderId, paymentId),
      ).resolves.toBeNull();

      expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });

    it.each([
      ['con el abono de Cartera queda saldada', 100, 0, true],
      ['aún debe', 80, 20, false],
    ])('QUI-1360: mesa a crédito ya cerrada, %s', async (_case, total_paid, remaining_balance, settles) => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 76 });
      prismaMock.orders.findUnique.mockResolvedValue({
        grand_total: 100, payment_form: '2', total_paid, remaining_balance,
      });
      prismaMock.payments.findMany.mockResolvedValue([
        { id: paymentId, state: 'succeeded', amount: total_paid - 40, withheld_amount: 0 },
      ]);

      const projection = service.projectOrderPaymentToTableSession(orderId, paymentId);
      if (settles) await expect(projection).resolves.toBeNull();
      else await expect(projection).rejects.toMatchObject({ errorCode: 'POS_TABLE_SESSION_PROJECTION_FAILED_001' });
    });

    it('S01.4: closed table session but the order is not settled: keeps the typed rejection', async () => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 76 });
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100 });
      prismaMock.payments.findMany.mockResolvedValue([
        { id: paymentId, state: 'succeeded', amount: 60, withheld_amount: 0 },
      ]);

      await expect(
        service.projectOrderPaymentToTableSession(orderId, paymentId),
      ).rejects.toMatchObject({
        errorCode: 'POS_TABLE_SESSION_PROJECTION_FAILED_001',
      });
    });

    it.each([
      ['lo que falta', 20, true],
      ['menos de lo que falta', 15, false],
    ])('QUI-1440: mesa ya cerrada con parte de un abono devuelta, el cobro trae %s', async (_case, amount, settles) => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 76 });
      // Abonó 70 y se le devolvieron 10: de 80 debía 20.
      prismaMock.orders.findUnique.mockResolvedValue({
        grand_total: 80, tip_amount: 0,
        refunds: [{
          state: 'completed', amount: 10, payment_id: 400, subtotal_refund: 10, tax_refund: 0, shipping_refund: 0,
          order_effect: 'owed', order_discount_amount: 0, refund_items: [],
        }],
      });
      prismaMock.payments.findMany.mockResolvedValue([
        { id: 400, state: 'partially_refunded', amount: 70, withheld_amount: 0 },
        { id: paymentId, state: 'succeeded', amount, withheld_amount: 0 },
      ]);

      const projection = service.projectOrderPaymentToTableSession(orderId, paymentId);
      if (settles) await expect(projection).resolves.toBeNull();
      else await expect(projection).rejects.toMatchObject({ errorCode: 'POS_TABLE_SESSION_PROJECTION_FAILED_001' });
    });

    it('QUI-1489: a closed table settled from Cuentas por cobrar has nothing left to mark', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 76 });

      await expect(service.projectOrderPaymentToTableSession(orderId, null)).resolves.toBeNull();
    });

    it('is idempotent on a second projection: no new paid_at or event', async () => {
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce({ id: sessionId, paid_at: null })
        .mockResolvedValueOnce({ id: sessionId, paid_at: paidAt });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: paidAt, order_id: orderId });
      prismaMock.table_sessions.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      await service.projectOrderPaymentToTableSession(orderId, paymentId);
      await service.projectOrderPaymentToTableSession(orderId, paymentId);

      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledTimes(2);
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).toHaveBeenCalledTimes(1);
    });

    it('stale concurrent read loses the paid_at claim and emits no duplicate session_paid', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockImplementation(async () =>
        prismaMock.table_sessions.updateMany.mock.calls.length
          ? { id: sessionId, paid_at: paidAt, order_id: orderId }
          : { id: sessionId, paid_at: null, order_id: orderId },
      );
      prismaMock.table_sessions.update.mockResolvedValue({ id: sessionId, paid_at: paidAt, order_id: orderId });
      prismaMock.table_sessions.updateMany.mockResolvedValue({ count: 0 });

      await service.projectOrderPaymentToTableSession(orderId, paymentId);

      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
        where: { id: sessionId, store_id: STORE_ID, paid_at: null },
        data: { paid_at: expect.any(Date), updated_at: expect.any(Date) },
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });

    it('uses a supplied transaction and defers the event to its owner', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: paidAt, order_id: orderId });

      const projection = await service.projectOrderPaymentToTableSession(
        orderId,
        paymentId,
        prismaMock as Prisma.TransactionClient,
      );

      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
      projection?.emitAfterCommit();
      projection?.emitAfterCommit();
      expect((service as any).notificationsSseService.push).toHaveBeenCalledTimes(1);
    });
  });

  describe('QUI-1362: anular el cobro de una mesa abierta', () => {
    it('quita la marca de pagada solo en la mesa abierta de esa orden', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: 77 });
      await expect(
        service.clearSessionPaidMark(9001, STORE_ID, prismaMock as Prisma.TransactionClient),
      ).resolves.toBe(77);
      expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledWith({
        where: { order_id: 9001, store_id: STORE_ID, closed_at: null, paid_at: { not: null } },
        select: { id: true },
      });
      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
        where: { id: 77, store_id: STORE_ID, closed_at: null },
        data: { paid_at: null, updated_at: expect.any(Date) },
      });
    });

    it('sin mesa abierta marcada no escribe nada', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(null);
      await expect(
        service.clearSessionPaidMark(9001, STORE_ID, prismaMock as Prisma.TransactionClient),
      ).resolves.toBeNull();
      expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('el plano en vivo no recibe como pagada una mesa anulada antes de esta versión', async () => {
      const paid_at = new Date('2026-12-22T14:00:00Z');
      const row = (id: number, order: Record<string, unknown>) => ({
        id, store_id: STORE_ID, table_id: id, order_id: id, opened_at: paid_at, paid_at, guest_count: 1, table: null,
        order: { id, state: 'created', grand_total: 100, payment_form: '1', users: null, ...order },
      });
      prismaMock.table_sessions.findMany = jest.fn().mockResolvedValue([
        row(1, { payments: [{ state: 'cancelled' }] }),
        row(2, { payments: [{ state: 'cancelled' }, { state: 'succeeded' }] }),
        row(3, { payments: [], payment_form: '2' }),
        row(4, { payments: [], grand_total: 0 }),
      ]);
      const sessions = await service.listActiveSessions();
      expect(sessions.map((s) => s.paid_at)).toEqual([null, paid_at, paid_at, paid_at]);
      expect(sessions[0].order).not.toHaveProperty('payments');
    });

    it('avisa al plano, y si el aviso falla no rompe la anulación', () => {
      const push = (service as any).notificationsSseService.push as jest.Mock;
      service.emitSessionPaymentVoided(STORE_ID, 77, 9001);
      expect(push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({
        type: 'session_payment_voided',
        data: { table_session_id: 77, order_id: 9001 },
      }));
      push.mockImplementationOnce(() => { throw new Error('sse'); });
      expect(() => service.emitSessionPaymentVoided(STORE_ID, 77, 9001)).not.toThrow();
    });
  });

  describe('QUI-1351: al saldar la cuenta se anulan los pagos que el comensal dejó por confirmar', () => {
    const via = (type: string) => ({ state: 'pending', store_payment_method: { system_payment_method: { type } } });
    const DINER = { id: 8, amount: 100, gateway_response: { table_session_id: 77, method_type: 'bank_transfer' }, ...via('bank_transfer') };
    const arrange = (pending: unknown[], received: number, claimed = 0) => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: 77, paid_at: new Date() });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: 77, paid_at: new Date(), order_id: 9001 });
      prismaMock.table_sessions.updateMany.mockResolvedValue({ count: claimed });
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, stores: { organization_id: 3 } });
      prismaMock.payments.findMany.mockImplementation(async ({ where }: any) =>
        where.state === 'pending' ? pending : [{ state: 'succeeded', amount: received, withheld_amount: 0 }],
      );
    };
    const push = () => (service as any).notificationsSseService.push as jest.Mock;

    it('los anula en la misma transacción, lo deja en el historial y avisa aunque la mesa ya estuviera pagada', async () => {
      arrange([DINER], 100);
      const projection = await service.projectOrderPaymentToTableSession(9001, 501, prismaMock as Prisma.TransactionClient);
      expect(prismaMock.payments.updateMany).toHaveBeenCalledWith({
        where: { id: 8, state: 'pending' },
        data: expect.objectContaining({
          state: 'cancelled',
          gateway_response: expect.objectContaining({ table_session_id: 77, cancellation_reason: expect.any(String) }),
        }),
      });
      expect(orderHistory.record).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({ type: 'payment_cancelled', paymentId: 8, amount: 100 }),
      );
      projection?.emitAfterCommit();
      expect(push()).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({ type: 'session_paid' }));
    });

    it('QUI-1360: a crédito, Wompi y un abono de Cartera saldan la cuenta: anula la transferencia pedida', async () => {
      arrange([DINER], 60);
      prismaMock.orders.findUnique.mockResolvedValue({
        grand_total: 100, payment_form: '2', total_paid: 100, remaining_balance: 0, stores: { organization_id: 3 },
      });
      await service.projectOrderPaymentToTableSession(9001, 501);
      expect(prismaMock.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 8, state: 'pending' }, data: expect.objectContaining({ state: 'cancelled' }),
      }));
    });

    it('si todavía falta dinero no anula nada', async () => {
      arrange([DINER], 60);
      await service.projectOrderPaymentToTableSession(9001, 501);
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
      expect(push()).not.toHaveBeenCalled();
    });

    it('no toca un pago pendiente que no pidió el comensal', async () => {
      arrange([{ id: 9, amount: 100, gateway_response: null, ...via('bank_transfer') }], 100);
      await service.projectOrderPaymentToTableSession(9001, 501);
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1519: anula también lo avisado con otro método; un pago en línea en curso no se toca', async () => {
      const mark = { source: 'staff', by_user_id: 4, by_name: 'M', at: 'x' };
      arrange([
        { id: 9, amount: 40, gateway_response: { reported_payment: mark }, ...via('voucher') },
        { id: 10, amount: 60, gateway_response: { table_session_id: 77 }, ...via('wompi') },
      ], 100);
      await service.projectOrderPaymentToTableSession(9001, 501);
      expect(prismaMock.payments.updateMany.mock.calls.map(([args]: any) => args.where.id)).toEqual([9]);
    });

    it('confirmar un pago ya anulado se rechaza: no dice «Pago confirmado»', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 9001, closed_at: null } as any);
      prismaMock.payments.findFirst.mockResolvedValue({
        id: 8, state: 'cancelled', amount: 100,
        store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
        orders: { id: 9001, store_id: STORE_ID, grand_total: 100, total_paid: 100 },
      });
      await expect(service.confirmPayment(77, 8)).rejects.toMatchObject({ errorCode: 'POS_TABLE_SESSION_ALREADY_CHARGED' });
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1519: el aviso que Pagos rechazó no se confirma en la mesa', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77, order_id: 9001, closed_at: null } as any);
      prismaMock.payments.findFirst.mockResolvedValue({
        id: 8, state: 'pending', amount: 100, receipt_uploaded_at: new Date('2026-12-29T09:00:00Z'),
        gateway_response: {
          reported_payment: { source: 'staff', by_user_id: 4, by_name: 'M', at: 'x' },
          metadata: { bank_rejected_at: '2026-12-29T10:00:00.000Z' },
        },
        store_payment_method: { system_payment_method: { type: 'bank_transfer' } },
        orders: { id: 9001, store_id: STORE_ID, grand_total: 100, total_paid: 0 },
      });
      await expect(service.confirmPayment(77, 8)).rejects.toMatchObject({ errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' });
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1343: pago en línea que entra solo por el webhook', () => {
    const event = {
      store_id: 3, order_id: 12, order_number: 'P-12', table_session_id: 5,
      payment_id: 77, amount: 60000, overpaid: false, overpaid_amount: 0, unbooked_amount: 0,
    };

    it('refresca la mesa abierta y no crea otro aviso', async () => {
      const notify = jest.fn();
      (service as any).notificationsService = { createAndBroadcast: notify };
      await service.handleGatewayTablePayment(event);
      expect((service as any).notificationsSseService.push).toHaveBeenCalledWith(3, expect.objectContaining({
        type: 'payment.confirmed', data: expect.objectContaining({ table_session_id: 5, payment_id: 77 }),
      }));
      expect(notify).not.toHaveBeenCalled();
    });

    it('si entró más de lo que se debía, avisa al personal con enlace a la orden', async () => {
      const notify = jest.fn();
      (service as any).notificationsService = { createAndBroadcast: notify };
      await service.handleGatewayTablePayment({
        ...event, overpaid: true, overpaid_amount: 50000, unbooked_amount: 50000,
      });
      expect(notify.mock.calls[0][3]).toMatch(/60\.000.*sobran.*50\.000.*contabilidad faltan.*50\.000/);
      expect(notify).toHaveBeenCalledWith(3, 'table_payment_confirmed', 'Pago en línea de más en una mesa',
        expect.stringContaining('P-12'), expect.objectContaining({ route: '/admin/orders/sales/12' }));
    });

    it.each([
      ['el cobro se anuló y cabe en la cuenta', { late: 'charge_voided' as const },
        /P-12, después de anularse o rechazarse ese cobro\. En contabilidad faltan .*60\.000/],
      ['el cobro se anuló y sobra', { late: 'charge_voided' as const, overpaid: true, overpaid_amount: 50000 },
        /ese cobro y sobran .*50\.000.*devuelve lo que sobra\. En contabilidad faltan .*60\.000/],
      ['la orden ya estaba cancelada', { late: 'order_closed' as const },
        /P-12, que ya estaba cancelada o reembolsada\. Revisa si hay que devolverlo\. En contabilidad/],
    ])('pago tardío (%s): avisa al personal', async (_case, extra, text) => {
      const notify = jest.fn();
      (service as any).notificationsService = { createAndBroadcast: notify };
      await service.handleGatewayTablePayment({ ...event, unbooked_amount: 60000, ...extra });
      expect(notify).toHaveBeenCalledWith(3, 'table_payment_confirmed', 'Pago en línea tardío en una mesa',
        expect.stringMatching(text), expect.objectContaining({ reason: 'table_late_approval' }));
    });
  });

  describe('confirmPayment — paid table projection (B.2)', () => {
    const orderId = 9001;
    const paymentId = 501;
    const sessionId = 77;

    const payment = (state: string, totalPaid: number, amount = 60) => ({
      id: paymentId,
      order_id: orderId,
      state,
      amount,
      currency: 'COP',
      store_payment_method: {
        display_name: 'Efectivo',
        system_payment_method: { type: 'cash', display_name: 'Efectivo' },
      },
      orders: {
        id: orderId,
        order_number: 'T-9001',
        store_id: STORE_ID,
        grand_total: 100,
        total_paid: totalPaid,
        subtotal_amount: 100,
        tax_amount: 0,
        discount_amount: 0,
        tip_amount: 0,
        customer_id: null,
        stores: { organization_id: 1 },
      },
    });

    beforeEach(() => {
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: sessionId,
        order_id: orderId,
        closed_at: null,
      } as any);
      // The settled payments ARE the balance: the previous ones (the fixture's
      // `total_paid`) plus this one once its conditional update won.
      let own: any = null;
      const find = prismaMock.payments.findFirst;
      prismaMock.payments.findMany.mockImplementation(async ({ where }: any) => {
        own = (await find.mock.results.at(-1)?.value) ?? own;
        const claimed = prismaMock.payments.updateMany.mock.calls.length > 0;
        const row = (id: number, amount: number) => ({ id, state: 'succeeded', amount, withheld_amount: 0 });
        return [
          ...(own?.orders.total_paid > 0 ? [row(1, own.orders.total_paid)] : []),
          ...(claimed ? [row(paymentId, own.amount)] : []),
        ].filter((item) => item.id !== where?.id?.not);
      });
    });

    it('QUI-1351: avisa a la orden DESPUÉS de guardar, para que mesa y detalle lean el pago ya confirmado', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 0));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 0 });
      let committed = false;
      prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
        const result = await run(prismaMock);
        committed = true;
        return result;
      });
      const announced: boolean[] = [];
      const emit = (service as any).eventEmitter.emit as jest.Mock;
      emit.mockImplementation((name: string) => {
        if (name === 'order.payments_changed') announced.push(committed);
        return true;
      });

      await service.confirmPayment(sessionId, paymentId);

      expect(announced).toEqual([true]);
      expect(emit).toHaveBeenCalledWith('order.payments_changed', {
        store_id: STORE_ID,
        order_id: orderId,
      });
    });

    it('QUI-1351: la lista de la mesa trae el comprobante de cada pago, con quién lo subió', async () => {
      const at = new Date('2026-12-22T15:00:00Z');
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, order_id: orderId, closed_at: null });
      prismaMock.payments.findMany.mockResolvedValue([
        { id: 1, order_id: orderId, amount: 60, state: 'succeeded', receipt_s3_key: 'k', receipt_uploaded_at: at },
        { id: 2, order_id: orderId, amount: 40, state: 'pending', receipt_s3_key: null, receipt_uploaded_at: null },
      ]);
      prismaMock.order_events = {
        findMany: jest.fn().mockResolvedValue([{ payment_id: 1, actor_label: 'Ana Mesera', created_at: at }]),
      };

      const rows = await service.listPayments(sessionId);

      expect(prismaMock.payments.findMany.mock.calls.at(-1)[0].where).toEqual({
        order_id: orderId,
        state: { in: expect.arrayContaining(['pending', 'succeeded', 'captured']) },
      });
      expect(rows).toEqual([
        expect.objectContaining({ id: 1, has_receipt: true, receipt_uploaded_by: 'Ana Mesera', receipt_uploaded_at: at }),
        expect.objectContaining({ id: 2, has_receipt: false, receipt_uploaded_by: null, receipt_uploaded_at: null }),
      ]);
      expect(JSON.stringify(rows)).not.toContain('receipt_s3_key');
    });

    it('QUI-1343: con un Wompi previo que no quedó en total_paid, el pago que completa salda la orden', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 0, 40));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 0 });
      prismaMock.payments.findMany.mockImplementation(async ({ where }: any) =>
        [
          { id: 1, state: 'succeeded', amount: 60, withheld_amount: 0 },
          ...(prismaMock.payments.updateMany.mock.calls.length
            ? [{ id: paymentId, state: 'succeeded', amount: 40, withheld_amount: 0 }]
            : []),
        ].filter((row) => row.id !== where?.id?.not),
      );
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });

      await service.confirmPayment(sessionId, paymentId);

      expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ total_paid: 100, remaining_balance: 0 }),
      }));
      expect(orderFlowService.settlePaidTableOrder).toHaveBeenCalledWith(orderId, USER_ID);
    });

    describe('QUI-1360: mesa a crédito con un abono hecho en Cuentas por cobrar', () => {
      const credit = (amount: number) => {
        const row = payment('pending', 0, amount);
        Object.assign(row.orders, { payment_form: '2', total_paid: 40, remaining_balance: 60 });
        prismaMock.payments.findFirst.mockResolvedValue(row);
        prismaMock.payments.findMany.mockImplementation(async ({ where }: any) =>
          prismaMock.payments.updateMany.mock.calls.length && where?.id?.not !== paymentId
            ? [{ id: paymentId, state: 'succeeded', amount, withheld_amount: 0 }]
            : [],
        );
        prismaMock.orders.findUnique.mockResolvedValue({
          grand_total: 100, payment_form: '2', store_id: STORE_ID, total_paid: 40, remaining_balance: 60,
        });
        prismaMock.ar_payments = { findMany: jest.fn().mockResolvedValue([{ amount: 40 }]) };
        prismaMock.order_installments = { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() };
        prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
        prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });
      };

      it('confirmar un pago parcial conserva el abono y no da la cuenta por pagada', async () => {
        credit(30);
        await service.confirmPayment(sessionId, paymentId);
        expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ total_paid: 70, remaining_balance: 30 }),
        }));
        expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
      });

      it('confirmar lo que falta deja el saldo en cero y la mesa pagada', async () => {
        credit(60);
        await service.confirmPayment(sessionId, paymentId);
        expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ total_paid: 100, remaining_balance: 0 }),
        }));
        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalled();
      });

      it.each(['cancelled', 'refunded'])('QUI-1361: con la venta a crédito en %s no se confirma el pago', async (state) => {
        credit(30);
        const row = await prismaMock.payments.findFirst();
        row.orders.state = state;
        prismaMock.payments.findFirst.mockResolvedValue(row);
        const error: any = await service.confirmPayment(sessionId, paymentId).catch((failure) => failure);
        expect(error.errorCode).toBe('ORD_CREDIT_CLOSED_001');
        expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
        expect(prismaMock.orders.update).not.toHaveBeenCalled();
      });

      it('un pago pedido por el total, antes del abono, no se confirma: solo faltan 60', async () => {
        credit(100);
        const error: any = await service.confirmPayment(sessionId, paymentId).catch((failure) => failure);
        expect(error.errorCode).toBe('POS_TABLE_BALANCE_CHANGED_001');
        expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
      });
    });

    it('does not bump the balance when the cash movement fails (same transaction)', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 0));
      settingsService.getSettings.mockResolvedValue({
        pos: { cash_register: { enabled: true } },
      });
      (service as any).cashRegisterSessionsService.getActiveSession.mockResolvedValue({
        id: 901,
      });
      const cashLock = jest
        .spyOn((service as any).cashRegisterMovementsService, 'recordSaleMovement')
        .mockRejectedValue(new Error('cash session closed before lock'));

      await expect(service.confirmPayment(sessionId, paymentId)).rejects.toThrow(
        'cash session closed before lock',
      );

      expect(cashLock).toHaveBeenCalledWith(
        901,
        expect.objectContaining({ order_id: orderId, payment_id: paymentId }),
        prismaMock,
      );
      // The conditional transition ran inside the same transaction that the
      // failed movement aborts; the balance is never bumped.
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('rejects with SPLIT_ACCOUNT_LOCKED and does not confirm when the order has an active financial split', async () => {
      const locked = payment('pending', 0);
      (locked.orders as any).active_financial_split_id = 4;
      prismaMock.payments.findFirst.mockResolvedValue(locked);
      prismaMock.payments.updateMany.mockClear();

      const error: any = await service.confirmPayment(sessionId, paymentId).catch((failure) => failure);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('SPLIT_ACCOUNT_LOCKED');
      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
    });

    describe('QUI-1343: el pago debe caber en lo que falta por cobrar', () => {
      const settled = (amount: number) =>
        prismaMock.payments.findMany.mockResolvedValue([
          { state: 'succeeded', amount, withheld_amount: 0 },
        ]);
      const confirm = () => service.confirmPayment(sessionId, paymentId).catch((failure) => failure);

      it.each([
        ['ya pagada', 100, 'POS_TABLE_SESSION_ALREADY_CHARGED'],
        ['con un saldo menor al pago', 70, 'POS_TABLE_BALANCE_CHANGED_001'],
      ])('cuenta %s: no confirma ni mueve la caja', async (_case, paid, code) => {
        prismaMock.payments.findFirst.mockResolvedValue(payment('pending', paid));
        settled(paid);
        const cash = jest.spyOn(service as any, 'recordStaffCashMovement');

        const error: any = await confirm();

        expect(error.errorCode).toBe(code);
        expect(error.getStatus()).toBe(409);
        expect(error.message).toContain(paid === 100 ? 'ya está pagada' : 'Este pago es de');
        expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
        expect(prismaMock.orders.update).not.toHaveBeenCalled();
        expect(cash).not.toHaveBeenCalled();
      });

      it('otro cobro tiene tomada la orden: espera; pasado el minuto ya no bloquea', async () => {
        const busy = payment('pending', 0);
        Object.assign(busy.orders, { state: 'processing', updated_at: new Date() });
        prismaMock.payments.findFirst.mockResolvedValue(busy);
        expect((await confirm()).errorCode).toBe('POS_TABLE_CHARGE_IN_PROGRESS_001');
        expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();

        Object.assign(busy.orders, { updated_at: new Date(Date.now() - 61_000) });
        expect(await confirm()).toEqual({ state: 'succeeded', payment_id: paymentId, order_id: orderId });
      });

      it('bloquea la orden antes de leer el pago y guarda lo que ese pago reconoció', async () => {
        prismaMock.payments.findFirst.mockResolvedValue({
          ...payment('pending', 0),
          gateway_response: { source: 'qr' },
        });
        prismaMock.orders.findUnique.mockResolvedValue({
          subtotal_amount: 100, discount_amount: 0, tax_amount: 0, shipping_cost: 0,
          shipping_tax_amount: 0, tip_amount: 0, grand_total: 100, total_paid: 0, order_items: [],
        });
        await confirm();
        expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          prismaMock.payments.findFirst.mock.invocationCallOrder[0],
        );
        expect(prismaMock.payments.update).toHaveBeenCalledWith({
          where: { id: paymentId },
          data: {
            gateway_response: {
              source: 'qr',
              recognized_sale: expect.objectContaining({ subtotal_amount: 60, tax_amount: 0, tip_amount: 0 }),
            },
          },
        });
      });
    });

    it('projects a settled check only after the payment transaction commits', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });
      let paymentCommitted = false;
      prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
        const result = await run(prismaMock);
        expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
        paymentCommitted = true;
        return result;
      });
      prismaMock.table_sessions.updateMany.mockImplementationOnce(async () => {
        expect(paymentCommitted).toBe(true);
        return { count: 1 };
      });

      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId,
      });

      // QUI-1284 — cobra quien confirma el pago del comensal.
      expect(prismaMock.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ collected_by_user_id: context.user_id }),
      }));
      expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ total_paid: 100, remaining_balance: 0 }),
      }));
      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledTimes(1);
      expect((service as any).notificationsSseService.push).toHaveBeenCalledWith(
        STORE_ID,
        expect.objectContaining({ type: 'session_paid' }),
      );

      // Plan order-truth-and-invoice-tz (Step 6) — payment_registered dentro
      // de la MISMA tx que confirma el pago y suma el saldo de la orden.
      expect(orderHistory.record).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          orderId,
          storeId: STORE_ID,
          organizationId: 1,
          type: 'payment_registered',
          paymentId,
          amount: 60,
        }),
      );
    });

    it('B10: two simultaneous confirmations create one movement and bump the balance once', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.payments.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      const cashSpy = jest
        .spyOn(service as any, 'recordStaffCashMovement')
        .mockResolvedValue(undefined);

      const results = await Promise.all([
        service.confirmPayment(sessionId, paymentId),
        service.confirmPayment(sessionId, paymentId),
      ]);

      expect(results).toEqual([
        { state: 'succeeded', payment_id: paymentId, order_id: orderId },
        { state: 'succeeded', payment_id: paymentId, order_id: orderId, payment_confirmation_applied: false },
      ]);
      expect(prismaMock.payments.updateMany).toHaveBeenCalledWith({
        where: { id: paymentId, state: 'pending' },
        data: expect.objectContaining({ state: 'succeeded' }),
      });
      expect(cashSpy).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.update).toHaveBeenCalledTimes(1);
      expect(orderHistory.record).toHaveBeenCalledTimes(1);
      // Un solo `payment.received` (asiento) y un solo aviso a las pantallas.
      expect((service as any).eventEmitter.emit.mock.calls.map(([name]: [string]) => name)).toEqual([
        'payment.received',
        'order.payments_changed',
      ]);
    });

    it('B10: the conditional transition runs before the cash movement', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 0));
      const order: string[] = [];
      prismaMock.payments.updateMany.mockImplementationOnce(async () => {
        order.push('cas');
        return { count: 0 };
      });
      jest.spyOn(service as any, 'recordStaffCashMovement').mockImplementation(async () => {
        order.push('movement');
      });

      await service.confirmPayment(sessionId, paymentId);

      expect(order).toEqual(['cas']);
    });

    it('B11: the payment that covers the grand total promotes the order after the money transaction', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });
      let committed = false;
      prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
        const result = await run(prismaMock);
        committed = true;
        return result;
      });
      orderFlowService.settlePaidTableOrder.mockImplementation(async () => {
        expect(committed).toBe(true);
      });

      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId,
      });

      expect(orderFlowService.settlePaidTableOrder).toHaveBeenCalledWith(orderId, USER_ID);
    });

    it('B11: a partial payment does not promote the order', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 20));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 20 });

      await service.confirmPayment(sessionId, paymentId);

      expect(orderFlowService.settlePaidTableOrder).not.toHaveBeenCalled();
    });

    it('B11: a failing promotion never reverts the payment; it is flagged effects_pending and a retry repairs it', async () => {
      prismaMock.payments.findFirst
        .mockResolvedValueOnce(payment('pending', 40))
        .mockResolvedValueOnce(payment('succeeded', 100));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });
      orderFlowService.settlePaidTableOrder.mockRejectedValueOnce(new Error('stock unavailable'));
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);

      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId, effects_pending: true,
      });
      expect(prismaMock.payments.updateMany).toHaveBeenCalledTimes(1);
      // The sweep can settle it unattended (B07 marker, kind table_settlement).
      expect(orderFlowService.markFinishPendingAfterPayment).toHaveBeenCalledWith(orderId, {
        kind: 'table_settlement',
        payment_ids: [paymentId],
        user_id: USER_ID,
        error: 'stock unavailable',
      });

      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId, payment_confirmation_applied: false,
      });
      expect(orderFlowService.settlePaidTableOrder).toHaveBeenCalledTimes(2);
      // The retry never charges again: no second CAS, movement or balance bump.
      expect(prismaMock.payments.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.update).toHaveBeenCalledTimes(1);
    });

    it('B11: a concurrent loser of the CAS neither settles nor flags (the winner owns the settlement)', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40));
      prismaMock.payments.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId, payment_confirmation_applied: false,
      });

      expect(orderFlowService.settlePaidTableOrder).not.toHaveBeenCalled();
      expect(orderFlowService.markFinishPendingAfterPayment).not.toHaveBeenCalled();
    });

    it('does not project a partial payment', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 20));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 20 });

      await service.confirmPayment(sessionId, paymentId);

      expect(prismaMock.orders.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ total_paid: 80, remaining_balance: 20 }),
      }));
      expect(prismaMock.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('cuenta dividida: payment.received lleva la porción del pago (D=C) y el último el remanente', async () => {
      const fullOrder = {
        subtotal_amount: 100,
        discount_amount: 0,
        tax_amount: 19,
        shipping_cost: 0,
        shipping_tax_amount: 0,
        tip_amount: 0,
        grand_total: 119,
      };
      const emitted = () =>
        ((service as any).eventEmitter.emit as jest.Mock).mock.calls
          .filter(([name]: any[]) => name === 'payment.received')
          .map(([, payload]: any[]) => payload);
      const balanced = (p: any) =>
        Math.round(p.amount * 100) + Math.round(p.discount_amount * 100) ===
        Math.round(p.subtotal_amount * 100) +
          Math.round(p.tax_amount * 100) +
          Math.round((p.shipping_amount ?? 0) * 100) +
          Math.round(p.tip_amount * 100);

      // Primer pago: 40 de 119.
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 0, 40));
      prismaMock.orders.findUnique.mockResolvedValue({ ...fullOrder, total_paid: 0 });
      prismaMock.payments.findMany.mockResolvedValue([]);
      await service.confirmPayment(sessionId, paymentId);

      // Segundo pago: 79, cierra la cuenta.
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40, 79));
      prismaMock.orders.findUnique.mockResolvedValue({ ...fullOrder, total_paid: 40 });
      prismaMock.payments.findMany.mockResolvedValue([{ amount: 40 }]);
      await service.confirmPayment(sessionId, paymentId);

      const [first, second] = emitted();
      expect(first).toEqual(
        expect.objectContaining({ amount: 40, subtotal_amount: 33.61, tax_amount: 6.39 }),
      );
      expect(balanced(first)).toBe(true);
      expect(balanced(second)).toBe(true);
      expect(Math.round((first.subtotal_amount + second.subtotal_amount) * 100)).toBe(10000);
      expect(Math.round((first.tax_amount + second.tax_amount) * 100)).toBe(1900);
    });

    it('repairs a succeeded retry once, without repeating the payment transition', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('succeeded', 100));
      const paidAt = new Date('2026-09-20T12:00:00.000Z');
      let sessionPaidAt: Date | null = null;
      prismaMock.table_sessions.findFirst.mockImplementation(async () => ({ id: sessionId, paid_at: sessionPaidAt }));
      prismaMock.table_sessions.findUnique.mockImplementation(async () => ({ id: sessionId, paid_at: sessionPaidAt, order_id: orderId }));
      prismaMock.table_sessions.updateMany.mockImplementation(async () => {
        if (sessionPaidAt) return { count: 0 };
        sessionPaidAt = paidAt;
        return { count: 1 };
      });

      await service.confirmPayment(sessionId, paymentId);
      await service.confirmPayment(sessionId, paymentId);

      expect(prismaMock.payments.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledTimes(2);
      expect((service as any).notificationsSseService.push).toHaveBeenCalledTimes(1);
    });

    it('expone ERR-33 tipado al final sin perder SSE/caja cuando la proyección falla', async () => {
      prismaMock.payments.findFirst.mockResolvedValue(payment('pending', 40));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: null, order_id: orderId });
      prismaMock.table_sessions.updateMany.mockRejectedValue(new Error('projection failed'));
      const cashSpy = jest
        .spyOn(service as any, 'recordStaffCashMovement')
        .mockResolvedValue(undefined);

      const error = await service.confirmPayment(sessionId, paymentId).catch((failure) => failure);

      // Typed at the end — never the raw projection error, never a 500.
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('POS_TABLE_SESSION_PROJECTION_FAILED_001');
      // The screen learns the money is in: it still prints the ticket.
      expect(error.getResponse().details).toMatchObject({ payment_applied: true, order_id: orderId });
      // Payment kept succeeded; balances committed.
      expect(prismaMock.payments.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.update).toHaveBeenCalledTimes(1);
      // Side effects NOT skipped: comensal SSE, staff notification, cash.
      expect((service as any).notificationsSseService.push).toHaveBeenCalledWith(
        STORE_ID,
        expect.objectContaining({ type: 'payment.confirmed' }),
      );
      expect((service as any).notificationsService.createAndBroadcast).toHaveBeenCalledWith(
        STORE_ID,
        'table_payment_confirmed',
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ table_session_id: sessionId, payment_id: paymentId }),
      );
      expect(cashSpy).toHaveBeenCalledTimes(1);
    });

    it('can retry a projection failure after the payment already committed', async () => {
      prismaMock.payments.findFirst
        .mockResolvedValueOnce(payment('pending', 40))
        .mockResolvedValueOnce(payment('succeeded', 100));
      prismaMock.orders.findUnique.mockResolvedValue({ grand_total: 100, total_paid: 40 });
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: sessionId, paid_at: null });
      prismaMock.table_sessions.findUnique.mockResolvedValue({ id: sessionId, paid_at: new Date(), order_id: orderId });
      prismaMock.table_sessions.updateMany
        .mockRejectedValueOnce(new Error('projection failed'))
        .mockResolvedValueOnce({ count: 1 });

      // T5/G2: the first attempt fails typed AFTER the payment committed —
      // never with the raw projection error — and the retry repairs it.
      const first = await service.confirmPayment(sessionId, paymentId).catch((failure) => failure);
      expect(first).toBeInstanceOf(VendixHttpException);
      expect(first.errorCode).toBe('POS_TABLE_SESSION_PROJECTION_FAILED_001');
      await expect(service.confirmPayment(sessionId, paymentId)).resolves.toEqual({
        state: 'succeeded', payment_id: paymentId, order_id: orderId, payment_confirmation_applied: false,
      });

      expect(prismaMock.payments.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledTimes(2);
      // First call still pushed `payment.confirmed`; the retry emits `session_paid`.
      expect((service as any).notificationsSseService.push).toHaveBeenCalledTimes(2);
      expect((service as any).notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
    });

    it('does not project a failed payment or a succeeded partial retry', async () => {
      prismaMock.payments.findFirst
        .mockResolvedValueOnce(payment('failed', 100))
        .mockResolvedValueOnce(payment('succeeded', 80));

      await service.confirmPayment(sessionId, paymentId);
      await service.confirmPayment(sessionId, paymentId);

      expect(prismaMock.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
    });
  });

  describe('openSession', () => {
    it('creates a draft order + table_session, flips table to occupied', async () => {
      (tablesService.getById as jest.Mock).mockResolvedValue({
        id: 5,
        store_id: STORE_ID,
        name: 'Mesa 5',
        zone: null,
        capacity: 4,
        status: 'available',
        pos_x: null,
        pos_y: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
      (tablesService.getActiveSession as jest.Mock).mockResolvedValue(
        null,
      );

      prismaMock.orders.create.mockResolvedValue({
        id: 9001,
        order_number: 'T-1234-001',
      });
      prismaMock.table_sessions.create.mockResolvedValue({
        id: 77,
        order_id: 9001,
        table_id: 5,
        opened_by: USER_ID,
        opened_at: new Date(),
        closed_at: null,
        guest_count: 4,
      });
      prismaMock.tables.update.mockResolvedValue({});
      prismaMock.$queryRaw
        // S7: the POS numbering is read first, then the cashier session lock.
        .mockResolvedValueOnce([{ seq: null }])
        .mockResolvedValueOnce([{ id: 515 }]);

      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 77,
        store_id: STORE_ID,
        table_id: 5,
        order_id: 9001,
        opened_by: USER_ID,
        opened_at: new Date(),
        closed_at: null,
        guest_count: 4,
        order: {
          id: 9001,
          state: 'draft',
          grand_total: new Prisma.Decimal(0),
          subtotal_amount: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          discount_amount: new Prisma.Decimal(0),
          order_items: [],
        },
        table: {
          id: 5,
          name: 'Mesa 5',
          zone: null,
          status: 'occupied',
        },
      });

      const result = await service.openSession({
        table_id: 5,
        guest_count: 4,
      } as any);

      expect(result.id).toBe(77);
      expect(result.previous_table_status).toBe('available');
      expect(prismaMock.tables.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 5 },
        select: { status: true },
      });
      expect(prismaMock.orders.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            state: 'draft',
            store_id: STORE_ID,
            origin_cash_session_id: 515,
            // S7: the POS numbering of the store, not "T-<epoch>-NNN".
            order_number: expect.stringMatching(/^POS-\d{4}-\d{4,}$/),
          }),
        }),
      );
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
    });

    it('QUI-1284: con código de vendedor la cuenta nace a nombre de su dueño y quien la abre sigue como creador', async () => {
      (tablesService.getById as jest.Mock).mockResolvedValue({ id: 5, status: 'available' });
      prismaMock.orders.create.mockResolvedValue({ id: 9001 });
      prismaMock.table_sessions.create.mockResolvedValue({ id: 77, order_id: 9001, table_id: 5 });
      (prismaMock as any).store_users = {
        findFirst: jest.fn().mockResolvedValue({
          user: { id: 2, first_name: 'Ana', last_name: 'Ruiz', state: 'active' },
        }),
      };
      jest.spyOn((service as any).settingsService, 'getSettings').mockResolvedValue({
        pos: { allow_anonymous_sales: true, seller_code_enabled: true, seller_code_required: true },
      });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77 } as any);

      await service.openSession({ table_id: 5, seller_code: 'A1' } as any);
      expect(prismaMock.orders.create.mock.calls[0][0].data).toMatchObject({
        created_by_user_id: USER_ID,
        seller_user_id: 2,
      });

      // Abrir una mesa no cobra: sin código no se bloquea.
      await service.openSession({ table_id: 5 } as any);
      expect(prismaMock.orders.create.mock.calls[1][0].data).not.toHaveProperty('seller_user_id');
    });

    it('opens a cleaning table and returns its prior status without blocking', async () => {
      (tablesService.getById as jest.Mock).mockResolvedValue({
        id: 5,
        status: 'cleaning',
      });
      prismaMock.orders.create.mockResolvedValue({ id: 9001 });
      prismaMock.table_sessions.create.mockResolvedValue({
        id: 77,
        order_id: 9001,
        table_id: 5,
        opened_by: USER_ID,
        opened_at: new Date(),
      });
      prismaMock.tables.findUniqueOrThrow.mockResolvedValue({
        status: 'cleaning',
      });
      prismaMock.tables.update.mockImplementation(async () => {
        expect(prismaMock.tables.findUniqueOrThrow).toHaveBeenCalledWith({
          where: { id: 5 },
          select: { status: true },
        });
        return { status: 'occupied' };
      });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 77 } as any);

      const result = await service.openSession({ table_id: 5 } as any);

      expect(result.previous_table_status).toBe('cleaning');
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.tables.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { status: 'occupied', updated_at: expect.any(Date) },
      });
      expect(prismaMock.table_sessions.create).toHaveBeenCalledTimes(1);
    });

    it('rejects when the table already has an open session', async () => {
      (tablesService.getById as jest.Mock).mockResolvedValue({
        id: 5,
        status: 'occupied',
      });
      (tablesService.getActiveSession as jest.Mock).mockResolvedValue({
        id: 99,
      });

      await expect(
        service.openSession({ table_id: 5 } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(prismaMock.orders.create).not.toHaveBeenCalled();
    });
  });

  describe('addItems', () => {
    const openSession = () => ({
      id: 1, order_id: 100, closed_at: null, table_id: 5,
      order: { id: 100, state: 'draft', order_items: [] },
      table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
    });
    const trackedProduct = () => ({
      id: 51, name: 'MODELO', base_price: 100,
      is_sellable: true, state: 'active', product_type: 'physical', track_inventory: true,
      product_variants: [], price_unit_quantity: null,
    });

    it('rejects an insufficient tracked item before creating a table line', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      const shortage = new VendixHttpException(
        ErrorCodes.INV_STOCK_INSUFFICIENT_LINES,
        'MODELO sin existencias',
        { items: [{ product_id: 51, product_variant_id: null, product_name: 'MODELO', kind: 'product', requested: 1, available: 0 }] },
      );
      (service as any).stockValidator.assertLinesAvailable.mockRejectedValueOnce(shortage);

      await expect(service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any))
        .rejects.toMatchObject({ errorCode: 'INV_STOCK_INSUFFICIENT_LINES' });
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    describe('QUI-1311 — cuenta que se quedó sin productos', () => {
      const PAID = { id: 9, state: 'succeeded', amount: 8000, withheld_amount: 0, gateway_response: null };
      const closedLine = { cancelled_at: new Date(), quantity: 1, refunded_qty: 0 };
      const add = (check: Record<string, unknown>) => {
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
        prismaMock.order_items.create.mockResolvedValue({ id: 707 });
        prismaMock.orders.update.mockResolvedValue({});
        prismaMock.orders.findFirst.mockResolvedValue({
          state: 'draft', payment_form: '1', total_paid: 0,
          order_items: [closedLine], payments: [PAID], refunds: [], ...check,
        });
        return service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any);
      };

      it('con un pago sin devolver no recibe productos: ese dinero no paga lo nuevo', async () => {
        await expect(add({})).rejects.toMatchObject({ errorCode: 'TABLE_SESSION_MONEY_RETAINED_001' });
        expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      });

      it.each([
        ['sin pagos', { payments: [] }],
        ['con el cobro en línea todavía pendiente', { payments: [{ ...PAID, state: 'pending' }] }],
        ['con el pago ya devuelto', { refunds: [{ state: 'completed', amount: 8000, payment_id: 9, notes: null }] }],
        ['con pago, pero con un producto activo', { order_items: [closedLine, { ...closedLine, cancelled_at: null }] }],
      ])('%s sigue recibiendo productos', async (_name, check) => {
        await add(check);
        expect(prismaMock.order_items.create).toHaveBeenCalledTimes(1);
      });
    });

    it('reserves a physical item in the table transaction', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 707 });
      prismaMock.orders.update.mockResolvedValue({});

      await service.addItems(1, { items: [{ product_id: 51, quantity: 2 }] } as any);

      expect((service as any).stockValidator.assertLinesAvailable).toHaveBeenCalledWith(
        [expect.objectContaining({ product_id: 51, quantity: 2 })],
        { tx: prismaMock, allowOversell: false },
      );
      expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalledWith(
        51, undefined, 1, 2, 'order', 100, USER_ID,
        true, prismaMock, undefined, false, undefined, false,
      );
    });

    it('QUI-1328: agregar un producto avisa en vivo, después del commit y aunque no genere ticket de cocina', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 708 });
      prismaMock.orders.update.mockResolvedValue({});
      const emit = (service as any).eventEmitter.emit as jest.Mock;
      const realTx = prismaMock.$transaction.getMockImplementation();
      prismaMock.$transaction.mockImplementation(async (...args: any[]) => {
        const out = await realTx(...args);
        expect(emit).not.toHaveBeenCalledWith('order.items_changed', expect.anything());
        return out;
      });

      await service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any);

      expect(emit).toHaveBeenCalledWith('order.items_changed', {
        store_id: STORE_ID,
        order_id: 100,
      });
    });

    it('QUI-1278: al agregar la línea la envía como «Por entregar» dentro de la misma transacción y emite el ticket después del commit', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 709 });
      prismaMock.orders.update.mockResolvedValue({});
      const kds = (service as any).kitchenFireService;
      let committed = false;
      const realTx = prismaMock.$transaction.getMockImplementation();
      prismaMock.$transaction.mockImplementation(async (...args: any[]) => {
        const out = await realTx(...args);
        committed = true;
        return out;
      });
      kds.sendDeliveryLinesInTx.mockImplementationOnce(async () => {
        expect(committed).toBe(false);
        // La línea ya quedó reservada antes de enviarse: el envío no toca inventario.
        expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalled();
        return { createdTicketIds: [900], joinedTicketIds: [], orderItemIds: [709] };
      });
      kds.emitDeliveryTicketsAfterCommit.mockImplementationOnce(async () => {
        expect(committed).toBe(true);
      });

      await service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any);

      expect(kds.sendDeliveryLinesInTx).toHaveBeenCalledWith(prismaMock, STORE_ID, 100);
      expect(kds.emitDeliveryTicketsAfterCommit).toHaveBeenCalledWith(STORE_ID, [900]);
      expect((service as any).stockLevelManager.updateStock).not.toHaveBeenCalled();
    });

    it('QUI-1458: con «Entregas automáticas» deja quién agregó cada línea; lo del comensal no', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 709 });
      prismaMock.orders.update.mockResolvedValue({});
      const kds = (service as any).kitchenFireService;
      const sent = (auto_delivery: boolean) => ({
        createdTicketIds: [], joinedTicketIds: [], orderItemIds: [], settings: { restaurant: { auto_delivery } },
      });
      const items = { items: [{ product_id: 51, quantity: 1 }] } as any;

      kds.sendDeliveryLinesInTx.mockResolvedValueOnce(sent(false));
      await service.addItems(1, items);
      kds.sendDeliveryLinesInTx.mockResolvedValueOnce(sent(true));
      await service.addItems(1, items, { channel: 'ecommerce' });
      expect(orderHistory.recordMany).not.toHaveBeenCalled();

      kds.sendDeliveryLinesInTx.mockResolvedValueOnce(sent(true));
      await service.addItems(1, items);
      expect(orderHistory.recordMany).toHaveBeenCalledWith(prismaMock, [
        expect.objectContaining({ type: 'item_added', orderId: 100, orderItemId: 709 }),
      ]);
    });

    it('QUI-1484: dice si la tienda envía a cocina lo agregado; al comensal no', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 710 });
      prismaMock.orders.update.mockResolvedValue({});
      const items = { items: [{ product_id: 51, quantity: 1 }] } as any;
      const add = (restaurant: object, options?: { channel: 'ecommerce' }) => {
        (service as any).kitchenFireService.sendDeliveryLinesInTx.mockResolvedValueOnce({
          createdTicketIds: [], joinedTicketIds: [], orderItemIds: [], settings: { restaurant },
        });
        return service.addItems(1, items, options);
      };

      expect((await add({ tables_auto_fire_on_add: true })).auto_fire_on_add).toBe(true);
      expect((await add({})).auto_fire_on_add).toBe(false);
      expect(await add({ tables_auto_fire_on_add: true }, { channel: 'ecommerce' })).not.toHaveProperty(
        'auto_fire_on_add',
      );
    });

    it('notas siempre visibles (mesa y mesa QR): la nota de cada producto se guarda recortada en la línea que cocina copia al ticket', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 708 });
      prismaMock.orders.update.mockResolvedValue({});

      await service.addItems(1, {
        items: [
          { product_id: 51, quantity: 1, notes: '  Término medio, sin sal  ' },
          { product_id: 51, quantity: 1, notes: '   ' },
        ],
      } as any);

      const created = prismaMock.order_items.create.mock.calls.map((c: any[]) => c[0].data);
      expect(created[0].notes).toBe('Término medio, sin sal');
      // Una nota vacía no pinta un espacio en blanco en cocina.
      expect(created[1].notes).toBeNull();
    });

    describe('QUI-999 — destino de la línea', () => {
      const producible = () => ({
        id: 52, name: 'Torta', base_price: 100,
        is_sellable: true, state: 'active', product_type: 'prepared', track_inventory: true,
        is_batch_produced: true, _count: { recipes: 1 },
        product_variants: [], price_unit_quantity: null,
      });
      const restaurantStore = () =>
        prismaMock.stores.findUnique.mockResolvedValue({ industries: ['restaurant'] });

      it('producible sin stock: línea a Producción, skip_kds=true, sin demanda ni reserva de stock propio', async () => {
        restaurantStore();
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([producible()]);
        prismaMock.order_items.create.mockResolvedValue({ id: 710 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, { items: [{ product_id: 52, quantity: 1 }] } as any);

        expect(prismaMock.order_items.create.mock.calls[0][0].data).toEqual(
          expect.objectContaining({ skip_kds: true, fulfillment_destination: 'production' }),
        );
        expect((service as any).stockValidator.assertLinesAvailable).toHaveBeenCalledWith(
          [],
          expect.anything(),
        );
        expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
      });

      it('producible con stock: sale del stock (defecto) y reserva como retail', async () => {
        restaurantStore();
        prismaMock.stock_levels.findMany.mockResolvedValue([
          { product_id: 52, product_variant_id: null, quantity_available: 9 },
        ]);
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([producible()]);
        prismaMock.order_items.create.mockResolvedValue({ id: 711 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, { items: [{ product_id: 52, quantity: 1 }] } as any);

        expect(prismaMock.order_items.create.mock.calls[0][0].data).toEqual(
          expect.objectContaining({ skip_kds: true, fulfillment_destination: 'stock' }),
        );
        expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalledTimes(1);
      });

      it('B4: the cashier choice "production" on a producible with stock is persisted and does not reserve', async () => {
        restaurantStore();
        prismaMock.stock_levels.findMany.mockResolvedValue([
          { product_id: 52, product_variant_id: null, quantity_available: 9 },
        ]);
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([producible()]);
        prismaMock.order_items.create.mockResolvedValue({ id: 714 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, {
          items: [{ product_id: 52, quantity: 1, fulfillment_destination: 'production' }],
        } as any);

        expect(prismaMock.order_items.create.mock.calls[0][0].data).toEqual(
          expect.objectContaining({ skip_kds: true, fulfillment_destination: 'production' }),
        );
        expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
      });

      it('B4: the server ignores the choice where the matrix does not allow one (non-producible dish stays kds)', async () => {
        restaurantStore();
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([
          { ...producible(), is_batch_produced: false },
        ]);
        prismaMock.order_items.create.mockResolvedValue({ id: 715 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, {
          items: [{ product_id: 52, quantity: 1, fulfillment_destination: 'production' }],
        } as any);

        expect(prismaMock.order_items.create.mock.calls[0][0].data).toEqual(
          expect.objectContaining({ skip_kds: false, fulfillment_destination: 'kds' }),
        );
      });

      it('plato no producible: va a KDS (skip_kds=false) y no reserva su stock, como hoy', async () => {
        restaurantStore();
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([
          { ...producible(), is_batch_produced: false },
        ]);
        prismaMock.order_items.create.mockResolvedValue({ id: 712 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, { items: [{ product_id: 52, quantity: 1 }] } as any);

        expect(prismaMock.order_items.create.mock.calls[0][0].data).toEqual(
          expect.objectContaining({ skip_kds: false, fulfillment_destination: 'kds' }),
        );
        expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
      });

      it('tienda no restaurante: sin destino ni skip_kds en la línea (comportamiento de hoy)', async () => {
        prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
        prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
        prismaMock.order_items.create.mockResolvedValue({ id: 713 });
        prismaMock.orders.update.mockResolvedValue({});

        await service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any);

        const data = prismaMock.order_items.create.mock.calls[0][0].data;
        expect(data).not.toHaveProperty('fulfillment_destination');
        expect(data).not.toHaveProperty('skip_kds');
        expect(prismaMock.stock_levels.findMany).not.toHaveBeenCalled();
      });
    });

    it('reserves a table item split across two locations without overselling either', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 708 });
      prismaMock.orders.update.mockResolvedValue({});
      (service as any).sellableStockAllocator.allocateForLine.mockResolvedValueOnce({
        slices: [{ location_id: 1, quantity: 1 }, { location_id: 2, quantity: 1 }],
        allocated: 2, available: 2, shortfall: 0,
      });

      await service.addItems(1, { items: [{ product_id: 51, quantity: 2 }] } as any);

      expect((service as any).stockLevelManager.reserveStock).toHaveBeenCalledTimes(2);
      expect((service as any).stockLevelManager.reserveStock).toHaveBeenNthCalledWith(1,
        51, undefined, 1, 1, 'order', 100, USER_ID,
        true, prismaMock, undefined, false, undefined, false,
      );
      expect((service as any).stockLevelManager.reserveStock).toHaveBeenNthCalledWith(2,
        51, undefined, 2, 1, 'order', 100, USER_ID,
        true, prismaMock, undefined, false, undefined, false,
      );
    });

    it('preserves the list-error contract if stock disappears before allocation', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 709 });
      (service as any).sellableStockAllocator.allocateForLine.mockResolvedValueOnce({
        slices: [], allocated: 0, available: 0, shortfall: 1,
      });

      await expect(service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any))
        .rejects.toMatchObject({
          errorCode: ErrorCodes.INV_STOCK_INSUFFICIENT_LINES.code,
          response: { details: { items: [expect.objectContaining({
            product_name: 'MODELO', requested: 1, available: 0,
          })] } },
        });
      expect((service as any).stockLevelManager.reserveStock).not.toHaveBeenCalled();
    });

    it('rechaza un producto inactivo antes de crear la línea', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([
        { ...trackedProduct(), state: 'inactive' },
      ]);

      await expect(service.addItems(1, { items: [{ product_id: 51, quantity: 1 }] } as any))
        .rejects.toMatchObject({
          errorCode: ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID.code,
        });
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
    });

    it('rejects adding items to a closed session', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: new Date(),
        table_id: 5,
        order: { state: 'draft', order_items: [] },
      });
      await expect(
        service.addItems(1, { items: [{ product_id: 1, quantity: 1 }] } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('rechaza agregar líneas a una cuenta con split activo antes de escribir ítems o totales', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { id: 100, state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([{
        id: 425,
        name: 'Servicio QA',
        base_price: 10000,
        is_sellable: true,
        state: 'active',
        product_type: 'service',
        track_inventory: false,
      }]);
      prismaMock.$queryRaw.mockResolvedValueOnce([{
        id: 100, state: 'draft', active_financial_split_id: 2,
      }]);

      await expect(service.addItems(1, {
        items: [{ product_id: 425, quantity: 1 }],
      } as any)).rejects.toMatchObject({ errorCode: 'SPLIT_ACCOUNT_LOCKED' });
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('appends lines and re-derives totals in a single transaction', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: {
          id: 100,
          state: 'draft',
          grand_total: 0,
          subtotal_amount: 0,
          tax_amount: 0,
          discount_amount: 0,
          order_items: [],
        },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 50,
          name: 'Hamburguesa',
          base_price: 25000,
          is_sellable: true,
          state: 'active',
          product_type: 'prepared',
          track_inventory: false,
        },
      ]);
      prismaMock.order_items.findMany.mockResolvedValue([
        { total_price: new Prisma.Decimal(50000), tax_amount_item: null },
      ]);
      prismaMock.order_items.create.mockResolvedValue({});
      prismaMock.orders.update.mockResolvedValue({});
      prismaMock.table_sessions.findFirst.mockResolvedValueOnce({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });

      await service.addItems(1, {
        items: [{ product_id: 50, quantity: 2 }],
      } as any);
      expect(prismaMock.order_items.create).toHaveBeenCalled();
      expect(prismaMock.orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 100 },
          data: expect.objectContaining({
            grand_total: expect.any(Prisma.Decimal),
          }),
        }),
      );
    });

    it('rejects a line without variant on ANY product with variants (not just prepared)', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 60,
          name: 'Camiseta',
          base_price: 50000,
          is_sellable: true,
          state: 'active',
          product_type: 'physical',
          track_inventory: false,
          product_variants: [{ id: 61 }],
        },
      ]);

      await expect(
        service.addItems(1, { items: [{ product_id: 60, quantity: 1 }] } as any),
      ).rejects.toMatchObject({ errorCode: 'PRODUCT_VARIANT_REQUIRED' });
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
    });

    it('prices the line with the VARIANT value (override), not the base price', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 60,
          name: 'Camiseta',
          base_price: 50000,
          is_sellable: true,
          state: 'active',
          product_type: 'physical',
          track_inventory: false,
          product_variants: [{ id: 61 }],
        },
      ]);
      prismaMock.product_variants.findMany.mockResolvedValue([
        {
          id: 61,
          product_id: 60,
          price_override: new Prisma.Decimal(65000),
          is_on_sale: false,
          sale_price: null,
        },
      ]);
      prismaMock.order_items.findMany.mockResolvedValue([]);
      prismaMock.order_items.create.mockResolvedValue({});
      prismaMock.orders.update.mockResolvedValue({});

      await service.addItems(1, {
        items: [{ product_id: 60, product_variant_id: 61, quantity: 2 }],
      } as any);
      expect(prismaMock.order_items.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            product_variant_id: 61,
            unit_price: new Prisma.Decimal(65000),
            total_price: new Prisma.Decimal(130000),
          }),
        }),
      );
    });

    // P2-2 — escalera de precio del POS (`resolveCatalogUnitBasePrice`):
    // oferta de variante → override de variante → oferta del producto → base.
    describe('P2-2 — oferta del producto en la cuenta de mesa', () => {
      const openSession = () =>
        prismaMock.table_sessions.findFirst.mockResolvedValue({
          id: 1,
          order_id: 100,
          closed_at: null,
          table_id: 5,
          order: { state: 'draft', order_items: [] },
          table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
        });

      beforeEach(() => {
        openSession();
        prismaMock.order_items.findMany.mockResolvedValue([]);
        prismaMock.order_items.create.mockResolvedValue({});
        prismaMock.orders.update.mockResolvedValue({});
      });

      it('cobra el sale_price de un producto sin variantes en oferta', async () => {
        prismaMock.products.findMany.mockResolvedValue([
          {
            id: 70,
            name: 'Limonada',
            base_price: 10000,
            is_on_sale: true,
            sale_price: new Prisma.Decimal(8000),
            is_sellable: true,
            state: 'active',
            product_type: 'physical',
            track_inventory: false,
            product_variants: [],
          },
        ]);

        await service.addItems(1, {
          items: [{ product_id: 70, quantity: 2 }],
        } as any);
        expect(prismaMock.order_items.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              unit_price: new Prisma.Decimal(8000),
              total_price: new Prisma.Decimal(16000),
              final_unit_price: new Prisma.Decimal(8000),
            }),
          }),
        );
      });

      it('ignora sale_price cuando is_on_sale=false', async () => {
        prismaMock.products.findMany.mockResolvedValue([
          {
            id: 70,
            name: 'Limonada',
            base_price: 10000,
            is_on_sale: false,
            sale_price: new Prisma.Decimal(8000),
            is_sellable: true,
            state: 'active',
            product_type: 'physical',
            track_inventory: false,
            product_variants: [],
          },
        ]);

        await service.addItems(1, {
          items: [{ product_id: 70, quantity: 1 }],
        } as any);
        expect(prismaMock.order_items.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              unit_price: new Prisma.Decimal(10000),
            }),
          }),
        );
      });

      it('el override de la variante gana sobre la oferta del producto', async () => {
        prismaMock.products.findMany.mockResolvedValue([
          {
            id: 60,
            name: 'Camiseta',
            base_price: 50000,
            is_on_sale: true,
            sale_price: new Prisma.Decimal(40000),
            is_sellable: true,
            state: 'active',
            product_type: 'physical',
            track_inventory: false,
            product_variants: [{ id: 61 }],
          },
        ]);
        prismaMock.product_variants.findMany.mockResolvedValue([
          {
            id: 61,
            product_id: 60,
            price_override: new Prisma.Decimal(65000),
            is_on_sale: false,
            sale_price: null,
          },
        ]);

        await service.addItems(1, {
          items: [{ product_id: 60, product_variant_id: 61, quantity: 1 }],
        } as any);
        expect(prismaMock.order_items.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              unit_price: new Prisma.Decimal(65000),
            }),
          }),
        );
      });

      it('la oferta del producto aplica a una variante sin override ni oferta propia', async () => {
        prismaMock.products.findMany.mockResolvedValue([
          {
            id: 60,
            name: 'Camiseta',
            base_price: 50000,
            is_on_sale: true,
            sale_price: new Prisma.Decimal(40000),
            is_sellable: true,
            state: 'active',
            product_type: 'physical',
            track_inventory: false,
            product_variants: [{ id: 61 }],
          },
        ]);
        prismaMock.product_variants.findMany.mockResolvedValue([
          {
            id: 61,
            product_id: 60,
            price_override: null,
            is_on_sale: false,
            sale_price: null,
          },
        ]);

        await service.addItems(1, {
          items: [{ product_id: 60, product_variant_id: 61, quantity: 1 }],
        } as any);
        expect(prismaMock.order_items.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              unit_price: new Prisma.Decimal(40000),
            }),
          }),
        );
      });
    });

    // F-129 (major, CP-pos-exclusive-tax-double-charge) — el único spec vivo
    // de este archivo para `addItems` (el de arriba, "prices the line with
    // the VARIANT value") prueba un producto SIN filas de impuesto: con cero
    // tasas base == bruto, así que sus asserts pasan bajo las DOS
    // convenciones (pre y post ADR-08) y el spec queda ciego al cambio que
    // ADR-08 introdujo. Este caso fija la convención NUEVA con una tasa
    // EXCLUSIVA 19% real: `unit_price` es la BASE despejada (no el
    // publicado), `tax_amount_item` es el impuesto POR UNIDAD DE PRECIO
    // (:824-831 — NUNCA por línea, ambos lectores ya multiplican por
    // `resolveLineUnits`/`resolvePriceUnits`), y `final_unit_price` es el
    // bruto. `quantity: 2` deja ver que `total_price` SÍ escala con las
    // unidades de línea mientras `tax_amount_item` NO (queda por-unidad).
    it('con impuesto: persiste unit_price=BASE, tax_amount_item POR UNIDAD y final_unit_price=BRUTO (ADR-08)', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 70,
          name: 'Pizza',
          base_price: 8403,
          is_sellable: true,
          state: 'active',
          product_type: 'prepared',
          track_inventory: false,
        },
      ]);
      // Mismo shape que consume `resolveFullTaxRowsByProductId` (:2637):
      // UN batch de `product_tax_assignments` con `tax_categories.tax_rates`
      // incluido, resuelto ANTES de abrir la transacción (:695-703).
      prismaMock.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 70,
          is_inclusive: false,
          tax_categories: {
            tax_type: 'iva',
            tax_rates: [{ id: 1, name: 'IVA', rate: 0.19, is_inclusive: false }],
          },
        },
      ]);
      prismaMock.order_items.findMany.mockResolvedValue([]);
      prismaMock.order_items.create.mockResolvedValue({});
      prismaMock.orders.update.mockResolvedValue({});

      await service.addItems(1, {
        items: [{ product_id: 70, quantity: 2 }],
      } as any);

      // Base 8403 + EXC 19% → cuota 1596,57 → bruto 9999,57 (mismos
      // importes que `final-price.util.spec.ts` F-151, para que la
      // diferencia base/bruto sea visible a simple vista).
      expect(prismaMock.order_items.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            unit_price: new Prisma.Decimal(8403),
            total_price: new Prisma.Decimal(16806),
            tax_amount_item: new Prisma.Decimal(1596.57),
            final_unit_price: new Prisma.Decimal(9999.57),
          }),
        }),
      );
    });

    describe('QUI-1277 — adiciones en la cuenta de mesa', () => {
      const snap = (option_id: number, name: string) => ({
        option_id, group_name: 'Ingredientes', option_name: name, scope: 'per_unit',
        price_delta: new Prisma.Decimal(5000), component_type: 'ingredient', component_product_id: 100 + option_id,
        component_variant_id: null, quantity: new Prisma.Decimal(30), uom: 'g',
      });
      const resolve = jest.fn();

      beforeEach(() => {
        resolve.mockReset().mockImplementation(async (_s: number, _p: number, ids: number[] = []) => {
          if (ids.length > 2) throw new Error('Puedes elegir máximo 2 en Ingredientes');
          return {
            unit_price_delta: new Prisma.Decimal(5000 * ids.length),
            snapshots: ids.map((id) => snap(id, `Ingrediente ${id}`)),
          };
        });
        (service as any).optionPricing = { resolve };
        prismaMock.table_sessions.findFirst.mockResolvedValue({
          id: 1, order_id: 100, closed_at: null, table_id: 5,
          order: { state: 'draft', order_items: [] },
          table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
        });
        prismaMock.products.findMany.mockResolvedValue([
          { id: 70, name: 'Pizza', base_price: 45000, is_sellable: true, state: 'active', product_type: 'prepared', track_inventory: false },
        ]);
        prismaMock.order_items.findMany.mockResolvedValue([]);
        prismaMock.order_items.create.mockResolvedValue({});
        prismaMock.orders.update.mockResolvedValue({});
      });
      const created = () => prismaMock.order_items.create.mock.calls.map(([arg]: any) => arg.data);

      it('pizza de 45.000 con dos ingredientes de 5.000 entra a 55.000 con sus adiciones y notas', async () => {
        await service.addItems(1, {
          items: [{ product_id: 70, quantity: 1, option_ids: [11, 12], option_notes: [{ option_id: 12, note: ' bien dorada ' }] }],
        } as any);
        const [line] = created();
        expect(Number(line.final_unit_price)).toBe(55000);
        expect(Number(line.total_price)).toBe(55000);
        expect(line.order_item_options.create).toEqual([
          expect.objectContaining({ store_id: STORE_ID, option_id: 11, note: null }),
          expect.objectContaining({ store_id: STORE_ID, option_id: 12, note: 'bien dorada' }),
        ]);
      });

      it('QUI-1396: las líneas de una petición comparten la lectura del ajuste', async () => {
        await service.addItems(1, {
          items: [{ product_id: 70, quantity: 1, option_ids: [11] }, { product_id: 70, quantity: 1, option_ids: [12] }],
        } as any);
        const [first, second] = resolve.mock.calls.map((call) => call[4].memo);
        expect(first).toBeDefined();
        expect(second).toBe(first);
      });

      it('con impuesto incluido (INC 8 %) el precio final sigue siendo 55.000 y la línea cuadra', async () => {
        prismaMock.product_tax_assignments.findMany.mockResolvedValue([
          { product_id: 70, is_inclusive: true, tax_categories: { tax_type: 'inc', tax_rates: [{ id: 1, name: 'INC', rate: 0.08, is_inclusive: true }] } },
        ]);
        await service.addItems(1, { items: [{ product_id: 70, quantity: 1, option_ids: [11, 12] }] } as any);
        const [line] = created();
        const [tax] = line.order_item_taxes.create;
        expect(Number(line.final_unit_price)).toBe(55000);
        expect(Number(line.total_price) + tax.tax_amount).toBeCloseTo(55000, 2);
        expect(tax.is_inclusive).toBe(true);
      });

      it('con impuesto por fuera la adición no vuelve a pagar impuesto: suma su precio final', async () => {
        prismaMock.product_tax_assignments.findMany.mockResolvedValue([
          { product_id: 70, is_inclusive: false, tax_categories: { tax_type: 'iva', tax_rates: [{ id: 1, name: 'IVA', rate: 0.19, is_inclusive: false }] } },
        ]);
        await service.addItems(1, { items: [{ product_id: 70, quantity: 1, option_ids: [11, 12] }] } as any);
        const [line] = created();
        // El despeje puede dejar un centavo inalcanzable (regla F-061 del cobro).
        expect(Math.abs(Number(line.final_unit_price) - (45000 * 1.19 + 10000))).toBeLessThanOrEqual(0.011);
        expect(line.order_item_taxes.create[0].is_inclusive).toBe(false);
      });

      it('dos pizzas con ingredientes distintos quedan en dos líneas', async () => {
        await service.addItems(1, {
          items: [
            { product_id: 70, quantity: 1, option_ids: [11] },
            { product_id: 70, quantity: 1, option_ids: [12] },
          ],
        } as any);
        expect(created().map((l: any) => l.order_item_options.create.map((o: any) => o.option_id))).toEqual([[11], [12]]);
      });

      it('un tercer ingrediente con máximo dos rechaza el lote y no escribe nada', async () => {
        await expect(
          service.addItems(1, { items: [{ product_id: 70, quantity: 1, option_ids: [11, 12, 13] }] } as any),
        ).rejects.toThrow('Puedes elegir máximo 2 en Ingredientes');
        expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      });

      it('sin adiciones la línea queda como siempre', async () => {
        await service.addItems(1, { items: [{ product_id: 70, quantity: 1 }] } as any);
        const [line] = created();
        expect(Number(line.final_unit_price)).toBe(45000);
        expect(line).not.toHaveProperty('order_item_options');
      });

      it('la cuenta devuelve las adiciones de cada línea sin su precio (la lee cocina)', async () => {
        await service.findOne(1);
        const { select } = prismaMock.table_sessions.findFirst.mock.calls.at(-1)[0].include.order.select.order_items;
        expect(select.order_item_options.select).toEqual({ option_id: true, group_name: true, option_name: true, note: true, scope: true });
      });
    });

    /**
     * QUI-INC — la cuenta abierta de un restaurante es EXACTAMENTE el caso
     * que produjo el defecto: `tax_categories` INC al 8 % e inclusiva. El
     * write site tenía un DOBLE default (`row.tax_type ?? 'iva'`,
     * `row.is_inclusive ?? false`) sobre filas que el resolver ya entregaba
     * completas; lo único que ese `??` podía hacer era enmascarar un hueco
     * del resolver y convertir un INC no propagado en el IVA del 8 % que la
     * DIAN aceptó en la tienda 105.
     */
    it('QUI-INC: una categoría INC persiste tax_type="inc" en order_item_taxes, no "iva"', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 70,
          name: 'Bandeja paisa',
          base_price: 1000,
          is_sellable: true,
          state: 'active',
          product_type: 'prepared',
          track_inventory: false,
        },
      ]);
      prismaMock.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 70,
          is_inclusive: true,
          tax_categories: {
            tax_type: 'inc',
            tax_rates: [{ id: 68, name: 'INC', rate: 0.08, is_inclusive: true }],
          },
        },
      ]);
      prismaMock.order_items.findMany.mockResolvedValue([]);
      prismaMock.order_items.create.mockResolvedValue({});
      prismaMock.orders.update.mockResolvedValue({});

      await service.addItems(1, {
        items: [{ product_id: 70, quantity: 1 }],
      } as any);

      const createArgs = (prismaMock.order_items.create as jest.Mock).mock
        .calls[0][0];
      const taxRow = createArgs.data.order_item_taxes.create[0];
      // Los cuatro campos fiscales vienen de la MISMA fila de catálogo: si el
      // `tax_rate_id` es el 68 (INC), `tax_type` no puede decir otra cosa.
      expect(taxRow).toMatchObject({
        tax_rate_id: 68,
        tax_name: 'INC',
        tax_type: 'inc',
        is_inclusive: true,
      });
      expect(taxRow.tax_type).not.toBe('iva');
    });

    /**
     * QUI-INC — el default canónico («sin tipar significa IVA») vive en el
     * RESOLVER, contra la `tax_categories` que es dueña de la columna, y no
     * en el punto de escritura. Esta prueba mira la salida del resolver
     * directamente: si alguien moviera el default de vuelta al `create`, el
     * resolver devolvería una fila sin tipo y esto quedaría en rojo.
     */
    it('QUI-INC: el default IVA de una categoría sin tipar lo pone el RESOLVER, no el create', async () => {
      prismaMock.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 70,
          is_inclusive: null,
          tax_categories: {
            tax_type: null,
            tax_rates: [{ id: 9, name: 'Genérico', rate: 0.19, is_inclusive: false }],
          },
        },
      ]);

      const rows = await (
        service as unknown as {
          resolveFullTaxRowsByProductId: (
            ids: number[],
          ) => Promise<Map<number, Array<Record<string, unknown>>>>;
        }
      ).resolveFullTaxRowsByProductId([70]);

      expect(rows.get(70)).toEqual([
        {
          tax_rate_id: 9,
          name: 'Genérico',
          rate: 0.19,
          tax_type: 'iva',
          is_inclusive: false,
        },
      ]);
    });

    // Hotfix promos-mesa — caso Pollo Árabe (store 105): 2 Pinchos de pollo a
    // 30.000 (INC 8 % incluido) con la promo «-30 %» de producto. Antes
    // `addItems` dejaba `discount = 0` "hasta el cobro" y la cuenta abierta
    // no mostraba la promo.
    it('la cuenta abierta persiste la promo cotizada: descuento base, impuesto post-descuento y total 42.000', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1,
        order_id: 100,
        closed_at: null,
        table_id: 5,
        order: { state: 'draft', order_items: [] },
        table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' },
      });
      prismaMock.products.findMany.mockResolvedValue([
        {
          id: 4273,
          name: 'Pinchos de pollo',
          base_price: 30000,
          is_sellable: true,
          state: 'active',
          product_type: 'prepared',
          track_inventory: false,
        },
      ]);
      prismaMock.product_tax_assignments.findMany.mockResolvedValue([
        {
          product_id: 4273,
          is_inclusive: true,
          tax_categories: {
            tax_type: 'inc',
            tax_rates: [{ id: 68, name: 'INC', rate: 0.08, is_inclusive: true }],
          },
        },
      ]);
      prismaMock.order_items.create.mockResolvedValue({ id: 900 });
      prismaMock.orders.update.mockResolvedValue({});
      // El recotizador deja las líneas ya retaxadas: la cabecera las lee así.
      const repriceInTx = jest.fn().mockResolvedValue({
        subtotal: 55555.56,
        tax_amount: 3111.11,
        discount_amount: 16666.67,
        items_total: 42000,
      });
      (service as any).openOrderPromotion = { repriceInTx };
      prismaMock.order_items.findMany.mockResolvedValue([
        {
          total_price: 55555.56,
          tax_amount_item: 1555.56,
          quantity: 2,
          weight: null,
          price_unit_quantity: null,
          order_item_taxes: [{ tax_amount: 3111.11 }],
        },
      ]);

      await service.addItems(1, {
        items: [{ product_id: 4273, quantity: 2 }],
      } as any);

      // La línea se crea con el bruto publicado (lo que cotiza el motor).
      expect(prismaMock.order_items.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            total_price: new Prisma.Decimal(55555.56),
            final_unit_price: new Prisma.Decimal(30000),
            // QUI-1396 — nace en 0: el recotizador no la reescribe sin promo.
            discount_amount: 0,
          }),
        }),
      );
      // Se recotiza DESPUÉS de crear la línea, en la misma transacción.
      expect(repriceInTx).toHaveBeenCalledWith(prismaMock, 100);
      expect(repriceInTx.mock.invocationCallOrder[0]).toBeGreaterThan(
        (prismaMock.order_items.create as jest.Mock).mock.invocationCallOrder[0],
      );
      const data = (prismaMock.orders.update as jest.Mock).mock.calls[0][0].data;
      expect(Number(data.subtotal_amount)).toBe(55555.56);
      expect(Number(data.tax_amount)).toBe(3111.11);
      expect(Number(data.discount_amount)).toBe(16666.67);
      expect(Number(data.grand_total)).toBe(42000);
    });

    it('sin recotizador la cabecera queda como antes: sin tocar discount_amount', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue(openSession());
      prismaMock.products.findMany.mockResolvedValue([trackedProduct()]);
      prismaMock.order_items.create.mockResolvedValue({ id: 707 });
      prismaMock.orders.update.mockResolvedValue({});
      prismaMock.order_items.findMany.mockResolvedValue([
        { total_price: 200, tax_amount_item: 0, quantity: 2, order_item_taxes: [] },
      ]);

      await service.addItems(1, { items: [{ product_id: 51, quantity: 2 }] } as any);

      const data = (prismaMock.orders.update as jest.Mock).mock.calls[0][0].data;
      expect(Number(data.grand_total)).toBe(200);
      expect(data).not.toHaveProperty('discount_amount');
    });
  });

  describe('QUI-1396 — validar sin armar la cuenta completa', () => {
    it.each([null, 9])('poner o quitar el cliente (%p) avisa a las otras pantallas después de guardar', async (customerId) => {
      const announce = jest.fn();
      (tablesService as any).announceTableChanged = announce;
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 1, table_id: 5, order_id: 100, closed_at: null, order: { id: 100, customer: { id: 3 } },
      } as any);
      prismaMock.users = { findUnique: jest.fn().mockResolvedValue({ id: 9 }) };
      prismaMock.orders.updateMany = jest.fn().mockImplementation(async () => {
        expect(announce).not.toHaveBeenCalled();
        return { count: 1 };
      });
      await service.assignCustomer(1, customerId);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith(expect.any(Number), 5);
    });

    it('listPayments no lee líneas, cocina ni impuestos', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1, order_id: 100, closed_at: null, order: { id: 100, state: 'draft' },
      });
      prismaMock.payments.findMany = jest.fn().mockResolvedValue([]);
      await expect(service.listPayments(1)).resolves.toEqual([]);
      const [args] = prismaMock.table_sessions.findFirst.mock.calls.at(-1);
      expect(args.select.order.select).toEqual({ id: true, state: true });
      expect(prismaMock.payments.findMany.mock.calls[0][0].where.order_id).toBe(100);
    });

    it('entregar una línea de otra cuenta se rechaza sin llegar a la orden', async () => {
      const deliver = jest.fn();
      (service as any).orderFlowService.deliverOrderItem = deliver;
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1, order_id: 100, closed_at: null, order: { id: 100, state: 'draft', order_items: [] },
      });
      await expect(service.markItemDelivered(1, 55)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_ADD_ITEMS_INVALID',
      });
      expect(deliver).not.toHaveBeenCalled();
    });

    it('entregar desde la mesa no arma además la vista del pedido', async () => {
      const deliver = jest.fn().mockResolvedValue(undefined);
      (service as any).orderFlowService.deliverOrderItem = deliver;
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1, order_id: 100, closed_at: null, order: { id: 100, state: 'draft', order_items: [{ id: 55 }] },
      });
      const view = { id: 1 } as any;
      jest.spyOn(service, 'findOne').mockResolvedValue(view);
      await expect(service.markItemDelivered(1, 55)).resolves.toBe(view);
      expect(deliver).toHaveBeenCalledWith(100, 55, { returnOrder: false, from: 'table' });
    });

    it('una cuenta cerrada no entrega', async () => {
      const deliver = jest.fn();
      (service as any).orderFlowService.deliverOrderItem = deliver;
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 1, order_id: 100, closed_at: new Date(), order: { id: 100, state: 'draft', order_items: [{ id: 55 }] },
      });
      await expect(service.markItemDelivered(1, 55)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_CLOSED',
      });
      expect(deliver).not.toHaveBeenCalled();
    });
  });

  describe('openTableSessionPublic (QR-por-mesa, Fase 7)', () => {
    const PUBLIC_STORE_ID = 200;

    /**
     * Runs `openTableSessionPublic` with a context that has NO
     * `user_id` (anonymous QR diner). Returns the mocks-backed result
     * and exposes the order creation payload for assertions.
     */
    async function runPublicOpen(tableId: number, existingSession: any) {
      (tablesService.getActiveSession as jest.Mock).mockResolvedValue(
        existingSession,
      );
      prismaMock.orders.create.mockResolvedValue({
        id: 7001,
        order_number: 'T-pub-001',
      });
      prismaMock.table_sessions.create.mockResolvedValue({
        id: 88,
        order_id: 7001,
        table_id: tableId,
        opened_by: null,
        opened_at: new Date(),
        closed_at: null,
        guest_count: null,
      });
      prismaMock.tables.update.mockResolvedValue({});
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 88,
        store_id: PUBLIC_STORE_ID,
        table_id: tableId,
        order_id: 7001,
        opened_by: null,
        opened_at: new Date(),
        closed_at: null,
        guest_count: null,
        order: {
          id: 7001,
          state: 'draft',
          grand_total: new Prisma.Decimal(0),
          subtotal_amount: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          discount_amount: new Prisma.Decimal(0),
          order_items: [],
        },
        table: {
          id: tableId,
          name: 'Mesa QR',
          zone: null,
          status: 'occupied',
        },
      });

      return service.openTableSessionPublic(tableId);
    }

    it('creates an anonymous session with opened_by=null and dine_in/ecommerce order', async () => {
      // Anonymous context: store_id present, user_id ABSENT.
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: PUBLIC_STORE_ID,
        organization_id: 1,
        is_super_admin: false,
      } as any);

      const result = await runPublicOpen(7, null);

      expect(result.id).toBe(88);
      expect(result.previous_table_status).toBe('available');
      expect(result.opened_by).toBeNull();
      // Order created with the QR-specific channel + delivery_type.
      expect(prismaMock.orders.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            store_id: PUBLIC_STORE_ID,
            channel: 'ecommerce',
            delivery_type: 'dine_in',
            customer_id: null,
            state: 'draft',
          }),
        }),
      );
      expect(prismaMock.orders.create.mock.calls.at(-1)[0].data)
        .not.toHaveProperty('origin_cash_session_id');
      // No cashier session is locked for an anonymous check (only the numbering is read).
      const rawSql = prismaMock.$queryRaw.mock.calls.map((c: any[]) => (c[0] as string[]).join('?'));
      expect(rawSql.some((sql: string) => sql.includes('cash_register_sessions'))).toBe(false);
      // Session created with opened_by null (anonymous opener).
      expect(prismaMock.table_sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            table_id: 7,
            store_id: PUBLIC_STORE_ID,
            opened_by: null,
            guest_count: null,
          }),
        }),
      );
      // Table flipped to occupied.
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 7 },
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
    });

    it('does NOT throw STORE_CONTEXT_001 when user_id is absent', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: PUBLIC_STORE_ID,
        organization_id: 1,
        is_super_admin: false,
      } as any);

      await expect(runPublicOpen(7, null)).resolves.not.toThrow();
      // Sanity: the store-only context was enough — no orders.create
      // rejection path was triggered by a missing user_id.
      expect(prismaMock.orders.create).toHaveBeenCalled();
    });

    it('is idempotent: a second call returns the existing active session', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: PUBLIC_STORE_ID,
        organization_id: 1,
        is_super_admin: false,
      } as any);

      // First call creates a fresh session (no active session yet).
      await runPublicOpen(7, null);
      expect(prismaMock.table_sessions.create).toHaveBeenCalledTimes(1);

      // Second call: an active session already exists for the table.
      // The helper returns it without creating a new one.
      (tablesService.getActiveSession as jest.Mock).mockResolvedValue({
        id: 88,
        order_id: 7001,
        table_id: 7,
      });
      prismaMock.table_sessions.findFirst.mockResolvedValue({
        id: 88,
        store_id: PUBLIC_STORE_ID,
        table_id: 7,
        order_id: 7001,
        opened_by: null,
        opened_at: new Date(),
        closed_at: null,
        guest_count: null,
        order: {
          id: 7001,
          state: 'draft',
          grand_total: new Prisma.Decimal(0),
          subtotal_amount: new Prisma.Decimal(0),
          tax_amount: new Prisma.Decimal(0),
          discount_amount: new Prisma.Decimal(0),
          order_items: [],
        },
        table: { id: 7, name: 'Mesa QR', zone: null, status: 'occupied' },
      });

      const second = await service.openTableSessionPublic(7);
      expect(second.id).toBe(88);
      // No NEW session created — create still at 1 call from the first open.
      expect(prismaMock.table_sessions.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('closeSession (FIX/ table-close-order — option 2)', () => {
    // Helper para armar una session activa con `order_id` mockeado.
    const mockSession = (overrides: Partial<{ closed_at: Date | null; order_id: number }> = {}) => ({
      id: 77,
      table_id: 5,
      store_id: STORE_ID,
      order_id: 10,
      closed_at: null,
      opened_at: new Date(),
      opened_by: USER_ID,
      ...overrides,
    });

    // ─── P0 revenue integrity (option 2) ─────────────────────────────────
    //
    // La versión previa de `closeSession` subía `orders.state` a `'finished'`
    // cuando el bound order estaba en `draft` / `created` / `pending_payment`.
    // Eso contaminaba `COMPLETED_SALE_STATES` (analytics-metrics.contract.ts:29
    // = ['delivered', 'finished']) y sumaba la orden a los ingresos del período
    // con `total_paid = 0` — overview-analytics / sales-analytics /
    // financial-analytics / weekly-report.
    //
    // Opción 2 del review: `closeSession` NO toca `orders.state`. La orden
    // queda en su estado editable y sigue siendo cobrable por el flujo de
    // pagos. La edición la bloquea `OrdersService.updateOrderFromEditor`
    // cuando la sesión está cerrada (síntoma QUI-726), no este método.

    it('does NOT touch the order state when the order is in "draft" (option 2)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      // orders.findUnique NO debe consultarse — no necesitamos leer state.
      expect(prismaMock.orders.findUnique).not.toHaveBeenCalled();
      // orders.update NO debe llamarse para cambio de estado.
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      // La sesión y la mesa sí deben haberse actualizado.
      expect(prismaMock.table_sessions.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });

    it('QUI-1366 — al cerrar reenvía a la barra lo que quedó por entregar; repetir el cierre no', async () => {
      const resend = (service as any).kitchenFireService.emitOpenDeliveryTicketsOfOrder;
      prismaMock.tables.update.mockResolvedValue({});
      // El aviso sale con la mesa ya cerrada: si no, la barra seguiría sin botón.
      prismaMock.table_sessions.update.mockImplementation(async () => {
        expect(resend).not.toHaveBeenCalled();
        return {};
      });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(mockSession());
      await service.closeSession(77);
      expect(resend).toHaveBeenCalledTimes(1);
      expect(resend).toHaveBeenCalledWith(10);

      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession({ closed_at: new Date() }),
      );
      await service.closeSession(77);
      expect(resend).toHaveBeenCalledTimes(1);
    });

    it('does NOT touch the order state when the order is in "created" (option 2)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      expect(prismaMock.orders.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('does NOT touch the order state when the order is in "pending_payment" (option 2)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      expect(prismaMock.orders.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('does NOT touch the order state when the order is in "processing" (KDS in flight)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('does NOT touch the order state when it is already "finished" (idempotency)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('does NOT fail when the session has no order_id', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession({ order_id: undefined as any }),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await expect(service.closeSession(77)).resolves.toBeDefined();

      // orders.findUnique should NOT have been queried.
      expect(prismaMock.orders.findUnique).not.toHaveBeenCalled();
      // orders.update should NOT have been called.
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('the order remains payable AFTER closeSession (regression guard)', async () => {
      // ─── Verifica el comentario del docblock ─────────────────────────
      // "The order is left in draft — it is paid via the normal payments
      // flow (which can happen with the session closed, e.g. someone pays
      // the check after stepping out of the restaurant)."
      //
      // Después de closeSession la orden debe seguir siendo cobrable. Como
      // aquí solo cerramos la sesión sin tocar la orden, una llamada
      // posterior al flujo de pagos (PaymentsService.processPosPayment,
      // OrderFlowService.transition, etc.) puede actuar sobre ella sin que
      // este método la haya dejado en un estado terminal.
      //
      // Spy sobre el Logger interno del service: como `logger` es privado
      // usamos bracket-access tipado a `any`. La aserción del log es
      // secundaria — las fuertes (`orders.*` no se llaman) ya garantizan
      // el invariante. Esto añade una capa de auditoría para grep post-mortem.
      const logSpy = jest
        .spyOn((service as any).logger, 'log')
        .mockImplementation(() => undefined);

      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        mockSession(),
      );
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      await service.closeSession(77);

      // El contrato: no se escribió NADA en orders durante el close.
      expect(prismaMock.orders.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      // El log debe mencionar explícitamente que el estado NO cambió.
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('order state unchanged'),
      );

      logSpy.mockRestore();
    });

    it('is idempotent: a second close on the same session is a no-op', async () => {
      // Cada cierre lee la sesión dos veces: lo mínimo para decidir y, al final,
      // la cuenta completa que devuelve. La segunda vez ya viene cerrada.
      const closed = mockSession({ closed_at: new Date() });
      (prismaMock.table_sessions.findFirst as jest.Mock)
        .mockResolvedValueOnce(mockSession())
        .mockResolvedValueOnce(mockSession())
        .mockResolvedValueOnce(closed)
        .mockResolvedValueOnce(closed);

      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});

      // First close — la transacción corre, ningún write a orders.
      await service.closeSession(77);
      expect(prismaMock.orders.update).toHaveBeenCalledTimes(0);
      expect(prismaMock.table_sessions.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);

      // Second close — short-circuit en `if (session.closed_at)`. Ningún write.
      await service.closeSession(77);
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      // Los counters siguen en los valores del primer close (no se duplican).
      expect(prismaMock.table_sessions.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });

    // ─── QUI-1440 — la cuenta quedó pagada al cancelar un producto ───────
    it('QUI-1440 — una cuenta pagada sin cobro se cierra con la mesa: marca en la transacción, cierre después', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...mockSession(), paid_at: null });
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});
      orderFlowService.markSaleReadyToCloseInTx.mockResolvedValue(true);

      await service.closeSession(77);

      expect(orderFlowService.markSaleReadyToCloseInTx).toHaveBeenCalledWith(
        expect.anything(), { id: 10, store_id: STORE_ID }, { from: 'account_close' },
      );
      // Orden bloqueada → mesa cerrada → marca → cierre de la venta.
      const at = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
      expect(at(prismaMock.$queryRaw)).toBeLessThan(at(prismaMock.table_sessions.update));
      expect(at(prismaMock.table_sessions.update)).toBeLessThan(at(orderFlowService.markSaleReadyToCloseInTx));
      expect(at(orderFlowService.markSaleReadyToCloseInTx)).toBeLessThan(at(orderFlowService.closeMarkedSale));
      expect(orderFlowService.closeMarkedSale).toHaveBeenCalledWith(10);
      // La mesa sigue sin escribir el estado de la orden.
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('QUI-1440 — si no se puede dejar la marca, la mesa tampoco se cierra', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...mockSession(), paid_at: null });
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});
      orderFlowService.markSaleReadyToCloseInTx.mockRejectedValue(new Error('sin conexión'));
      await expect(service.closeSession(77)).rejects.toThrow('sin conexión');
      expect(orderFlowService.closeMarkedSale).not.toHaveBeenCalled();
    });

    it('QUI-1440 — con saldo no cierra la venta, y una mesa ya cobrada no hace consultas de más', async () => {
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...mockSession(), paid_at: null });
      await service.closeSession(77);
      expect(orderFlowService.closeMarkedSale).not.toHaveBeenCalled();

      orderFlowService.markSaleReadyToCloseInTx.mockClear();
      prismaMock.$queryRaw.mockClear();
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...mockSession(), paid_at: new Date() });
      await service.closeSession(77);
      expect(orderFlowService.markSaleReadyToCloseInTx).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    });

    // ─── QUI-1313 — «No permitir cerrar mesa sin pago» ───────────────────
    describe('QUI-1313: flag «No permitir cerrar mesa sin pago»', () => {
      const unpaidOrder = {
        state: 'created',
        grand_total: 20000,
        remaining_balance: null,
        payment_form: '1',
        payments: [],
      };
      const flag = (on: boolean) =>
        settingsService.getSettings.mockResolvedValue({
          pos: { allow_anonymous_sales: true },
          restaurant: { block_close_without_payment: on },
        });

      beforeEach(() => {
        prismaMock.table_sessions.update.mockResolvedValue({});
        prismaMock.tables.update.mockResolvedValue({});
      });

      it('con el flag activo y saldo por cobrar NO cierra y dice cuánto falta', async () => {
        flag(true);
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
          mockSession(),
        );
        prismaMock.orders.findFirst.mockResolvedValue(unpaidOrder);

        const err = await service.closeSession(77).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(VendixHttpException);
        const response = (err as VendixHttpException).getResponse() as {
          error_code: string;
          message: string;
        };
        expect(response.error_code).toBe(
          ErrorCodes.TABLE_SESSION_UNPAID_BALANCE.code,
        );
        expect(response.message).toContain('falta cobrar $20.000');
        expect((err as VendixHttpException).getStatus()).toBe(409);
        // Nada se escribió: ni la sesión ni la mesa.
        expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
        expect(prismaMock.tables.update).not.toHaveBeenCalled();
      });

      it('con el flag activo y la cuenta pagada cierra como hoy', async () => {
        flag(true);
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
          mockSession(),
        );
        prismaMock.orders.findFirst.mockResolvedValue({
          ...unpaidOrder,
          state: 'processing',
          payments: [{ state: 'succeeded', amount: 20000, withheld_amount: 0 }],
        });

        await service.closeSession(77);

        expect(prismaMock.table_sessions.update).toHaveBeenCalledTimes(1);
        expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
      });

      it('con el flag apagado cierra aunque haya saldo, sin leer la orden', async () => {
        flag(false);
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
          mockSession(),
        );
        prismaMock.orders.findFirst.mockResolvedValue(unpaidOrder);

        await service.closeSession(77);

        expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
        expect(prismaMock.table_sessions.update).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('transferSession (cambio de mesa)', () => {
    const SRC = 5;
    const DST = 7;
    const SRC_SESSION_ID = 77;
    const DST_SESSION_ID = 88;
    const SRC_ORDER_ID = 9001;
    const DST_ORDER_ID = 9002;

    const tableRow = (id: number, name: string, status: string) => ({
      id,
      store_id: STORE_ID,
      name,
      zone: null,
      capacity: 4,
      status,
      pos_x: null,
      pos_y: null,
      public_token: `tok-${id}`,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const sessionRow = (id: number, tableId: number, orderId: number) => ({
      id,
      store_id: STORE_ID,
      table_id: tableId,
      order_id: orderId,
      opened_by: USER_ID,
      opened_at: new Date(),
      closed_at: null,
      paid_at: null,
      guest_count: 2,
    });
    const sessionView = (id: number, tableId: number, orderId: number) => ({
      ...sessionRow(id, tableId, orderId),
      order: {
        id: orderId,
        state: 'draft',
        grand_total: new Prisma.Decimal(50000),
        subtotal_amount: new Prisma.Decimal(50000),
        tax_amount: new Prisma.Decimal(0),
        discount_amount: new Prisma.Decimal(0),
        customer_alias: null,
        users: null,
        order_items: [],
      },
      table: {
        id: tableId,
        name: `Mesa ${tableId}`,
        zone: null,
        status: 'occupied',
        table_waiters: [],
      },
    });

    const ssePush = () =>
      (service as any).notificationsSseService.push as jest.Mock;

    beforeEach(() => {
      prismaMock.kitchen_tickets = {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      };
      prismaMock.table_sessions.update.mockResolvedValue({});
      prismaMock.tables.update.mockResolvedValue({});
    });

    function mockTablesForTransfer(opts: {
      srcSession: boolean;
      dstSession: boolean;
      dstStatus: string;
    }) {
      (tablesService.getById as jest.Mock).mockImplementation(
        async (id: number) => {
          if (id === SRC) return tableRow(SRC, 'Mesa 5', 'occupied');
          if (id === DST) return tableRow(DST, 'Mesa 7', opts.dstStatus);
          throw new Error(`unexpected table ${id}`);
        },
      );
      (tablesService.getActiveSession as jest.Mock).mockImplementation(
        async (id: number) => {
          if (id === SRC)
            return opts.srcSession
              ? sessionRow(SRC_SESSION_ID, SRC, SRC_ORDER_ID)
              : null;
          if (id === DST)
            return opts.dstSession
              ? sessionRow(DST_SESSION_ID, DST, DST_ORDER_ID)
              : null;
          return null;
        },
      );
    }

    /**
     * `findFirst` backs BOTH the in-tx re-reads (no `include`) and the
     * post-commit `findOne` views (`include` present). Dispatch on that.
     */
    function mockTransferReads(opts: {
      dstSession: boolean;
      raceOnTarget?: any;
      /**
       * Fila abierta que quedó sobre la mesa ORIGEN DESPUÉS de mover la
       * sesión trasladada (llegó por un swap concurrente). La rama de
       * traslado la consulta antes de liberar la mesa.
       */
      openOnSource?: any;
      /**
       * Re-lecturas in-tx. Se leen con `in` y no con `??` para poder
       * simular explícitamente `null` (fila borrada / no visible).
       */
      freshSrc?: any;
      freshDst?: any;
    }) {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockImplementation(
        async (args: any) => {
          if (args?.include) {
            if (args?.where?.id === SRC_SESSION_ID)
              return sessionView(SRC_SESSION_ID, DST, SRC_ORDER_ID);
            if (args?.where?.id === DST_SESSION_ID)
              return sessionView(DST_SESSION_ID, SRC, DST_ORDER_ID);
            return null;
          }
          if (args?.where?.id === SRC_SESSION_ID)
            return 'freshSrc' in opts
              ? opts.freshSrc
              : sessionRow(SRC_SESSION_ID, SRC, SRC_ORDER_ID);
          if (args?.where?.id === DST_SESSION_ID)
            return 'freshDst' in opts
              ? opts.freshDst
              : opts.dstSession
                ? sessionRow(DST_SESSION_ID, DST, DST_ORDER_ID)
                : null;
          if (
            args?.where?.table_id === DST &&
            args?.where?.closed_at === null
          )
            return opts.raceOnTarget ?? null;
          if (
            args?.where?.table_id === SRC &&
            args?.where?.closed_at === null
          )
            return opts.openOnSource ?? null;
          return null;
        },
      );
    }

    it('moves the session to an empty target (transfer)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({ dstSession: false });

      const result = await service.transferSession(SRC, DST);

      expect(result.mode).toBe('transfer');
      expect(result.source_session.id).toBe(SRC_SESSION_ID);
      expect(result.source_session.table_id).toBe(DST);
      expect(result.target_session).toBeNull();
      // Session row re-pointed, id stable.
      expect(prismaMock.table_sessions.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC_SESSION_ID },
          data: expect.objectContaining({ table_id: DST }),
        }),
      );
      // KDS tickets re-stamped by order.
      expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ order_id: SRC_ORDER_ID }),
          data: expect.objectContaining({ table_id: DST }),
        }),
      );
      // Statuses flip only in transfer mode. La mesa ORIGEN queda en
      // `cleaning` (mismo estado que deja `closeSession`), NUNCA en
      // `available`: saltarse el reset dejaría sentar un grupo nuevo en una
      // mesa sucia.
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'cleaning' }),
        }),
      );
      expect(prismaMock.tables.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'available' }),
        }),
      );
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: DST },
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
      // Orders / inventory untouched (anti-double-discount).
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      // Post-commit emits: session_moved + one table_status_changed/table.
      const types = ssePush().mock.calls.map((c: any) => c[1]?.type);
      expect(types).toContain('session_moved');
      expect(types.filter((t: string) => t === 'table_status_changed'))
        .toHaveLength(2);
    });

    it('swaps both sessions when the target is occupied (swap)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: true,
        dstStatus: 'occupied',
      });
      mockTransferReads({ dstSession: true });

      const result = await service.transferSession(SRC, DST);

      expect(result.mode).toBe('swap');
      expect(result.source_session.id).toBe(SRC_SESSION_ID);
      expect(result.source_session.table_id).toBe(DST);
      expect(result.target_session!.id).toBe(DST_SESSION_ID);
      expect(result.target_session!.table_id).toBe(SRC);
      // Ordered 3-step swap: transient close, move target, move+reopen source.
      const sessionWrites = (
        prismaMock.table_sessions.update as jest.Mock
      ).mock.calls.map((c: any) => c[0]);
      expect(sessionWrites).toHaveLength(3);
      expect(sessionWrites[0]).toEqual(
        expect.objectContaining({
          where: { id: SRC_SESSION_ID },
          data: expect.objectContaining({ closed_at: expect.any(Date) }),
        }),
      );
      expect(sessionWrites[0].data).not.toHaveProperty('table_id');
      expect(sessionWrites[1]).toEqual(
        expect.objectContaining({
          where: { id: DST_SESSION_ID },
          data: expect.objectContaining({ table_id: SRC }),
        }),
      );
      expect(sessionWrites[2]).toEqual(
        expect.objectContaining({
          where: { id: SRC_SESSION_ID },
          data: expect.objectContaining({ table_id: DST, closed_at: null }),
        }),
      );
      // Both orders' KDS tickets re-stamped to the opposite table.
      expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledTimes(2);
      expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ order_id: SRC_ORDER_ID }),
          data: expect.objectContaining({ table_id: DST }),
        }),
      );
      expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ order_id: DST_ORDER_ID }),
          data: expect.objectContaining({ table_id: SRC }),
        }),
      );
      // Both tables stay occupied.
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: DST },
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      const types = ssePush().mock.calls.map((c: any) => c[1]?.type);
      expect(types).toContain('session_moved');
    });

    it('rejects when the source has no open session', async () => {
      mockTablesForTransfer({
        srcSession: false,
        dstSession: false,
        dstStatus: 'available',
      });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_NOT_FOUND',
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('rejects a reserved target', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'reserved',
      });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_INVALID_STATUS',
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('rejects when source and target are the same table', async () => {
      await expect(service.transferSession(SRC, SRC)).rejects.toMatchObject({
        errorCode: 'SYS_INVALID_FIELD_VALUE_001',
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('rejects when the target is taken mid-flight (race guard)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({
        dstSession: false,
        raceOnTarget: sessionRow(999, DST, 1234),
      });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_ALREADY_OPEN',
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    // ------------------------------------------------------------------
    // F1 — re-lectura TOCTOU de la sesión ORIGEN en la rama de TRASLADO.
    // `sourceSession` se lee FUERA de la transacción; sin re-leerla dentro
    // el traslado escribe a ciegas. Estos tres tests fallan si se quita la
    // re-lectura (el servicio resolvería en vez de rechazar).
    // ------------------------------------------------------------------
    it('transfer: rejects when the source check was closed mid-flight (TOCTOU)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({
        dstSession: false,
        freshSrc: {
          ...sessionRow(SRC_SESSION_ID, SRC, SRC_ORDER_ID),
          closed_at: new Date(),
        },
      });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_ALREADY_OPEN',
      });
      // Nada se escribió: ni se re-apuntó una sesión CERRADA al destino ni
      // se marcó el destino `occupied` sin cuenta abierta (mesa fantasma).
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(prismaMock.kitchen_tickets.updateMany).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('transfer: rejects when the source check already moved to another table (TOCTOU)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      // Un swap concurrente ya movió la cuenta de SRC a la mesa 999.
      mockTransferReads({
        dstSession: false,
        freshSrc: sessionRow(SRC_SESSION_ID, 999, SRC_ORDER_ID),
      });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_ALREADY_OPEN',
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      // Clave: la mesa ORIGEN no se tocó. Liberarla habría huérfanado la
      // cuenta que el swap dejó encima de ella.
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('transfer: rejects when the source session row is gone mid-flight (TOCTOU)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({ dstSession: false, freshSrc: null });

      await expect(service.transferSession(SRC, DST)).rejects.toMatchObject({
        errorCode: 'TABLE_SESSION_ALREADY_OPEN',
      });
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
    });

    it('transfer: keeps the source table occupied when another open check landed on it', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      // La sesión origen sigue válida (pasa el TOCTOU), pero al momento de
      // liberar la mesa un swap concurrente ya dejó OTRA cuenta abierta
      // sobre SRC. Liberar la mesa la huérfanaría.
      mockTransferReads({
        dstSession: false,
        openOnSource: sessionRow(555, SRC, 7777),
      });

      const result = await service.transferSession(SRC, DST);

      expect(result.mode).toBe('transfer');
      expect(prismaMock.tables.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'occupied' }),
        }),
      );
      expect(prismaMock.tables.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'cleaning' }),
        }),
      );
      expect(prismaMock.tables.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SRC },
          data: expect.objectContaining({ status: 'available' }),
        }),
      );
      // El SSE anuncia el MISMO estado que quedó en base de datos.
      const srcStatusPush = ssePush().mock.calls.find(
        (c: any) =>
          c[1]?.type === 'table_status_changed' && c[1]?.data?.table_id === SRC,
      );
      expect(srcStatusPush![1].data.status).toBe('occupied');
    });

    it('transfer: announces `cleaning` for the source table over SSE (F3)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({ dstSession: false });

      await service.transferSession(SRC, DST);

      const srcStatusPush = ssePush().mock.calls.find(
        (c: any) =>
          c[1]?.type === 'table_status_changed' && c[1]?.data?.table_id === SRC,
      );
      expect(srcStatusPush![1].data.status).toBe('cleaning');
      const dstStatusPush = ssePush().mock.calls.find(
        (c: any) =>
          c[1]?.type === 'table_status_changed' && c[1]?.data?.table_id === DST,
      );
      expect(dstStatusPush![1].data.status).toBe('occupied');
    });

    // ------------------------------------------------------------------
    // F2 — el índice único parcial `table_sessions_one_open_per_table` es
    // la última defensa detrás de los guards check-then-act. Su P2002 debe
    // salir como 409 tipado, no como 500 crudo (el filtro global no
    // traduce errores de Prisma).
    // ------------------------------------------------------------------
    it('maps the partial-unique P2002 to TABLE_SESSION_ALREADY_OPEN instead of a raw 500', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({ dstSession: false });
      // Los dos traslados concurrentes vieron `raced === null`; el perdedor
      // choca contra el índice al escribir.
      prismaMock.table_sessions.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(
          'Unique constraint failed on the fields: (`table_id`)',
          {
            code: 'P2002',
            clientVersion: 'test',
            meta: { target: ['table_id'] },
          },
        ),
      );

      const err = await service
        .transferSession(SRC, DST)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err).toMatchObject({ errorCode: 'TABLE_SESSION_ALREADY_OPEN' });
      // Nada de SSE: la transacción no llegó a commitear.
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('maps a Prisma write-conflict/deadlock (P2034) to a retryable 409', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: true,
        dstStatus: 'occupied',
      });
      mockTransferReads({ dstSession: true });
      prismaMock.table_sessions.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(
          'Transaction failed due to a write conflict or a deadlock',
          { code: 'P2034', clientVersion: 'test' },
        ),
      );

      const err = await service
        .transferSession(SRC, DST)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err).toMatchObject({ errorCode: 'SYS_CONFLICT_001' });
      expect(ssePush()).not.toHaveBeenCalled();
    });

    it('rethrows unrelated Prisma errors untouched (no blanket swallow)', async () => {
      mockTablesForTransfer({
        srcSession: true,
        dstSession: false,
        dstStatus: 'available',
      });
      mockTransferReads({ dstSession: false });
      const raw = new Prisma.PrismaClientKnownRequestError('boom', {
        code: 'P2025',
        clientVersion: 'test',
      });
      prismaMock.table_sessions.update.mockRejectedValueOnce(raw);

      await expect(service.transferSession(SRC, DST)).rejects.toBe(raw);
    });
  });

  describe('reassignSessionToTable (G.2 / ADR-07)', () => {
    const ORDER_ID = 9001;
    const TARGET_ID = 7;
    const CLOSED_ID = 76;
    const NEW_ID = 77;
    const closedAt = new Date('2026-09-20T10:00:00Z');
    const openedAt = new Date('2026-09-23T10:00:00Z');
    const dto = { order_id: ORDER_ID, target_table_id: TARGET_ID };
    const newSession = {
      id: NEW_ID, store_id: STORE_ID, order_id: ORDER_ID, table_id: TARGET_ID,
      opened_by: USER_ID, opened_at: openedAt, closed_at: null, guest_count: 2,
    };

    beforeEach(() => {
      prismaMock.orders.findFirst
        .mockResolvedValueOnce({ id: ORDER_ID, store_id: STORE_ID })
        .mockResolvedValueOnce({ id: ORDER_ID, state: 'draft', active_financial_split_id: null });
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: ORDER_ID, state: 'draft' }])
        .mockResolvedValueOnce([]);
      prismaMock.table_sessions.findMany = jest.fn().mockResolvedValue([
        { id: CLOSED_ID, table_id: 5, closed_at: closedAt, guest_count: 2 },
      ]);
      prismaMock.table_sessions.findFirst.mockResolvedValue(null);
      prismaMock.table_sessions.create.mockResolvedValue(newSession);
      prismaMock.invoices = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.kitchen_tickets = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
      prismaMock.tables.findFirst.mockResolvedValue({
        id: TARGET_ID, store_id: STORE_ID, name: 'Mesa 7', zone: null, status: 'available',
      });
      prismaMock.tables.update.mockResolvedValue({});
      prismaMock.tables.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      jest.spyOn(service, 'findOne').mockResolvedValue(newSession as any);
    });

    const expectNoWrites = () => {
      expect(prismaMock.table_sessions.create).not.toHaveBeenCalled();
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.kitchen_tickets.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.orders.create).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    };

    it('locks, re-reads scoped eligibility, creates only a new session and re-stamps kitchen in one tx', async () => {
      const push = (service as any).notificationsSseService.push as jest.Mock;
      prismaMock.$transaction.mockImplementationOnce(async (run: any) => {
        const result = await run(prismaMock);
        expect(push).not.toHaveBeenCalled();
        return result;
      });

      await expect(service.reassignSessionToTable(dto)).resolves.toMatchObject(newSession);

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.orders.findFirst).toHaveBeenNthCalledWith(1, {
        where: { id: ORDER_ID, store_id: STORE_ID },
        select: { id: true, store_id: true },
      });
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[0])
        .toBeLessThan(prismaMock.orders.findFirst.mock.invocationCallOrder[1]);
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[1])
        .toBeLessThan(prismaMock.table_sessions.findMany.mock.invocationCallOrder[0]);
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { order_id: ORDER_ID, store_id: STORE_ID },
      }));
      expect(prismaMock.payments.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { order_id: ORDER_ID },
      }));
      expect(prismaMock.invoices.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { order_id: ORDER_ID, store_id: STORE_ID, financial_account_id: null },
      }));
      expect(prismaMock.table_sessions.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          order_id: ORDER_ID, table_id: TARGET_ID, store_id: STORE_ID,
          opened_by: USER_ID, guest_count: 2,
        }),
      });
      expect(prismaMock.kitchen_tickets.updateMany).toHaveBeenCalledWith({
        where: { order_id: ORDER_ID, store_id: STORE_ID },
        data: { table_id: TARGET_ID },
      });
      expect(prismaMock.tables.updateMany).toHaveBeenCalledWith({
        where: { id: TARGET_ID, store_id: STORE_ID, status: 'available' },
        data: { status: 'occupied', updated_at: expect.any(Date) },
      });
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.orders.create).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      expect(prismaMock.order_items.create).not.toHaveBeenCalled();
      expect(push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({ type: 'session_opened' }));
      expect(push).toHaveBeenCalledWith(STORE_ID, expect.objectContaining({
        type: 'table_status_changed',
        data: expect.objectContaining({ table_id: TARGET_ID, status: 'occupied' }),
      }));
    });

    it('rejects an order from another store before opening a transaction', async () => {
      prismaMock.orders.findFirst.mockReset().mockResolvedValue(null);
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_FIND_001.code,
      });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expectNoWrites();
    });

    it.each(['cancelled', 'refunded'])('rejects order state %s before writes', async (state) => {
      prismaMock.orders.findFirst.mockReset()
        .mockResolvedValueOnce({ id: ORDER_ID, store_id: STORE_ID })
        .mockResolvedValueOnce({ id: ORDER_ID, state, active_financial_split_id: null });
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_TABLE_REASSIGN_ORDER_STATE_001.code,
        response: { details: { state } },
      });
      expectNoWrites();
    });

    it('rejects an order without table history with typed 404', async () => {
      prismaMock.table_sessions.findMany.mockResolvedValue([]);
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.TABLE_SESSION_NOT_FOUND.code,
      });
      expectNoWrites();
    });

    it('rejects an order already holding an open table session', async () => {
      prismaMock.table_sessions.findMany.mockResolvedValue([{ id: 88, closed_at: null }]);
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code,
      });
      expectNoWrites();
    });

    it.each([
      ['payment', 'settled_payment'],
      ['split', 'active_financial_split'],
      ['invoice', 'issued_invoice'],
    ])('rejects %s financial evidence with details.reason', async (kind, reason) => {
      if (kind === 'payment') prismaMock.payments.findMany.mockResolvedValue([{ state: 'partially_refunded' }]);
      if (kind === 'split') {
        prismaMock.orders.findFirst.mockReset()
          .mockResolvedValueOnce({ id: ORDER_ID, store_id: STORE_ID })
          .mockResolvedValueOnce({ id: ORDER_ID, state: 'draft', active_financial_split_id: 3 });
      }
      if (kind === 'invoice') prismaMock.invoices.findMany.mockResolvedValue([{ status: 'rejected' }]);
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001.code,
        response: { details: { reason } },
      });
      expectNoWrites();
    });

    it.each([
      ['reserved', ErrorCodes.TABLE_INVALID_STATUS.code],
      ['cleaning', ErrorCodes.TABLE_INVALID_STATUS.code],
      ['occupied', ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code],
    ])('rejects target table status %s with %s', async (status, errorCode) => {
      prismaMock.tables.findFirst.mockResolvedValue({ id: TARGET_ID, store_id: STORE_ID, status });
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({ errorCode });
      expectNoWrites();
    });

    it('rolls back and returns typed conflict when target loses available-status CAS', async () => {
      prismaMock.tables.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.SYS_CONFLICT_001.code,
      });
      expect(prismaMock.table_sessions.create).not.toHaveBeenCalled();
      expect(prismaMock.kitchen_tickets.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });

    it('rejects a target table from another store with typed 404', async () => {
      prismaMock.tables.findFirst.mockResolvedValue(null);
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.TABLE_NOT_FOUND.code,
      });
      expectNoWrites();
    });

    it('rejects a raced target session before creating a new row', async () => {
      prismaMock.table_sessions.findFirst.mockResolvedValue({ id: 99 });
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({
        errorCode: ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code,
      });
      expectNoWrites();
    });

    it.each([
      ['P2002', ErrorCodes.TABLE_SESSION_ALREADY_OPEN.code],
      ['P2034', ErrorCodes.SYS_CONFLICT_001.code],
    ])('maps Prisma %s to %s without post-commit event', async (code, errorCode) => {
      prismaMock.table_sessions.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('raced', { code, clientVersion: 'test' }),
      );
      await expect(service.reassignSessionToTable(dto)).rejects.toMatchObject({ errorCode });
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
      expect(prismaMock.kitchen_tickets.updateMany).not.toHaveBeenCalled();
      expect((service as any).notificationsSseService.push).not.toHaveBeenCalled();
    });
  });

  describe('cancelOrderItem — proyección del soft cancel (carril D / D2)', () => {
    // Regresión del false-success: findOne traía cancelled_at /
    // cancellation_reason / cancellation_type en el select de Prisma pero
    // el remap los descartaba. El frontend pintaba el ítem como activo y
    // la guarda de idempotencia (`if orderItem.cancelled_at`) nunca se
    // activaba porque siempre veía `undefined`.
    const CANCELLED_AT = new Date('2026-09-01T12:00:00.000Z');
    const findOneRow = (itemOverrides: Record<string, unknown> = {}) => ({
      id: 83,
      store_id: STORE_ID,
      table_id: 5,
      order_id: 9001,
      opened_by: USER_ID,
      opened_at: new Date(),
      closed_at: null,
      paid_at: null,
      guest_count: 2,
      table: {
        id: 5,
        name: 'Mesa 5',
        zone: null,
        status: 'occupied',
        table_waiters: [],
      },
      order: {
        id: 9001,
        state: 'created',
        grand_total: new Prisma.Decimal(50000),
        subtotal_amount: new Prisma.Decimal(50000),
        tax_amount: new Prisma.Decimal(0),
        discount_amount: new Prisma.Decimal(0),
        customer_alias: null,
        users: null,
        order_items: [
          {
            id: 501,
            product_id: 11,
            product_variant_id: null,
            product_name: 'Bandeja paisa',
            quantity: 1,
            unit_price: new Prisma.Decimal(50000),
            total_price: new Prisma.Decimal(50000),
            inventory_consumed_at_fire: false,
            variant_attributes: null,
            variant_sku: null,
            product_variants: null,
            item_type: 'prepared',
            notes: null,
            is_takeaway: false,
            delivered_at: null,
            delivered_by_user_id: null,
            cancelled_at: null,
            cancellation_reason: null,
            cancellation_type: null,
            kitchen_ticket_items: [],
            ...itemOverrides,
          },
        ],
      },
    });

    it('findOne proyecta table.waiter desde opener, no desde table_waiters', async () => {
      const row = findOneRow();
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
        ...row,
        opener: { id: USER_ID, first_name: 'Ana', last_name: 'Rojas' },
        table: {
          ...row.table,
          table_waiters: [{ user: { id: 99, first_name: 'Otro', last_name: 'Mesero' } }],
        },
      });

      const view = await service.findOne(83);

      expect(view.table?.waiter).toEqual({ id: USER_ID, first_name: 'Ana', last_name: 'Rojas' });
      expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            opener: { select: { id: true, first_name: true, last_name: true } },
            table: { select: { id: true, name: true, zone: true, status: true } },
          }),
        }),
      );
      expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledTimes(1);
    });

    it('QUI-1356: findOne trae la foto firmada (variante o producto) sin consultar por línea; si falla, sale sin foto', async () => {
      const signUrl = jest.fn((key: string) =>
        key === 'rota.png' ? Promise.reject(new Error('S3')) : Promise.resolve(`https://cdn/${key}?firma`),
      );
      (service as any).s3Service = { signUrl };
      const row = findOneRow();
      const [base] = row.order.order_items;
      const products = (key: string) => ({ product_images: [{ image_url: key }] });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
        ...row,
        order: {
          ...row.order,
          order_items: [
            { ...base, id: 1, variant_image_url: 'variante.png', products: products('plato.png') },
            { ...base, id: 2, products: products('plato.png') },
            { ...base, id: 3, products: products('plato.png') },
            { ...base, id: 4, products: { product_images: [] } },
            { ...base, id: 5, products: products('rota.png') },
          ],
        },
      });

      const items = ((await service.findOne(83)).order as any).order_items;

      expect(items.map((it: any) => it.image_url)).toEqual([
        'https://cdn/variante.png?firma',
        'https://cdn/plato.png?firma',
        'https://cdn/plato.png?firma',
        null,
        null,
      ]);
      expect(signUrl).toHaveBeenCalledTimes(3);
      expect(prismaMock.table_sessions.findFirst).toHaveBeenCalledTimes(1);

      // La cuenta del comensal firma sus propias fotos: aquí no se firman otra vez.
      signUrl.mockClear();
      await service.findOne(83, { signImages: false });
      expect(signUrl).not.toHaveBeenCalled();
    });

    it('QUI-1304: findOne proyecta la estación del ticket y la hora de la línea para «Mis entregas»', async () => {
      const createdAt = new Date('2026-12-19T12:05:00.000Z');
      const firedAt = new Date('2026-12-19T12:10:00.000Z');
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          created_at: createdAt,
          kitchen_ticket_items: [
            {
              id: 1,
              status: 'ready',
              kitchen_ticket_id: 51,
              is_delivery_only: false,
              kitchen_ticket: {
                id: 51,
                status: 'ready',
                daily_number: 3,
                fired_at: firedAt,
                kds: { name: 'Barra' },
              },
            },
          ],
        }),
      );

      const item = ((await service.findOne(83)).order as any).order_items[0];

      expect(item.created_at).toEqual(createdAt);
      expect(item.kitchen_ticket_items[0].kitchen_ticket).toEqual({
        id: 51,
        status: 'ready',
        daily_number: 3,
        fired_at: firedAt,
        station_name: 'Barra',
      });
    });

    it('findOne deja waiter en null cuando la sesión no tiene opener', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
        ...findOneRow(),
        opened_by: null,
        opener: null,
      });

      expect((await service.findOne(83)).table?.waiter).toBeNull();
    });

    it('QUI-1152: findOne muestra la nota de la persona sin el marcador de la reserva', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          notes:
            'Llevar bloqueador [BOOKING:{"booking_id":null,"provider_name":"Ana Gómez","date":"2026-12-12"}]',
        }),
      );

      const item = ((await service.findOne(83)).order as any).order_items[0];

      expect(item.notes).toBe('Llevar bloqueador');
    });

    it('QUI-1152: findOne deja igual una nota sin reserva y en null una nota que solo trae la reserva', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValueOnce(
        findOneRow({ notes: 'Sin cebolla' }),
      );
      expect(((await service.findOne(83)).order as any).order_items[0].notes).toBe('Sin cebolla');

      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValueOnce(
        findOneRow({ notes: '[BOOKING:{"booking_id":null}]' }),
      );
      expect(((await service.findOne(83)).order as any).order_items[0].notes).toBeNull();
    });

    it('findOne expone cancelled_at / cancellation_reason / cancellation_type', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          cancelled_at: CANCELLED_AT,
          cancellation_reason: 'cliente se arrepintió',
          cancellation_type: 'before_fire',
        }),
      );

      const view = await service.findOne(83);
      const item = (view.order as any).order_items[0];

      expect(item.cancelled_at).toEqual(CANCELLED_AT);
      expect(item.cancellation_reason).toBe('cliente se arrepintió');
      expect(item.cancellation_type).toBe('before_fire');
    });

    it('findOne agrega final_unit_price / final_total_price (agregado 19%)', async () => {
      // Línea de sesión con variante: unit 10000 + EXC 19% → 11900 × 2.
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          id: 502,
          product_id: 7,
          product_variant_id: 31,
          quantity: 2,
          unit_price: new Prisma.Decimal(10000),
          total_price: new Prisma.Decimal(20000),
        }),
      );
      (prismaMock.product_tax_assignments.findMany as jest.Mock)
        .mockResolvedValue([
          {
            product_id: 7,
            is_inclusive: false,
            tax_categories: {
              is_inclusive: false,
              tax_rates: [{ rate: 0.19, is_inclusive: false }],
            },
          },
        ]);

      const view = await service.findOne(83);
      const item = (view.order as any).order_items[0];

      expect(
        prismaMock.product_tax_assignments.findMany,
      ).toHaveBeenCalledTimes(1);
      expect(
        prismaMock.product_tax_assignments.findMany,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { product_id: { in: [7] } },
        }),
      );
      expect(item.final_unit_price).toBe(11900);
      expect(item.final_total_price).toBe(23800);
      // Payloads existentes intactos.
      expect(Number(item.unit_price)).toBe(10000);
      expect(Number(item.total_price)).toBe(20000);
    });

    it('findOne inclusivo closest-below: unit 10000 + INC 19% → 9999.99 (residuo declarado)', async () => {
      // F-165: misma deriva closest-below que F-158 (`final-price.util.spec.ts`).
      // Con truncado a 2 decimales no existe base cuyo bruto dé 10.000,00
      // exacto (`tax-inclusive-math.util.ts:79-83,95`); el kernel elige el
      // mayor bruto por debajo y DECLARA el céntimo que no cierra. El
      // contrato NO promete que el bruto se conserve exacto — la expectativa
      // vieja (10000) estaba un día por detrás del kernel.
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          id: 503,
          product_id: 7,
          quantity: 1,
          unit_price: new Prisma.Decimal(10000),
          total_price: new Prisma.Decimal(10000),
        }),
      );
      (prismaMock.product_tax_assignments.findMany as jest.Mock)
        .mockResolvedValue([
          {
            product_id: 7,
            is_inclusive: true,
            tax_categories: {
              is_inclusive: true,
              tax_rates: [{ rate: 0.19, is_inclusive: true }],
            },
          },
        ]);

      const view = await service.findOne(83);
      const item = (view.order as any).order_items[0];

      expect(item.final_unit_price).toBe(9999.99);
      expect(item.final_total_price).toBe(9999.99);

      // `resolveOrderLineFinals` (el camino real de `findOne`) sólo expone
      // `.total`, no `unclosed_residual_cents` — esta aserción NO observa el
      // camino bajo prueba, llama al kernel aparte con los mismos insumos
      // para dejar constancia del residuo que la respuesta HTTP no declara
      // (mismo gap que F-158 documentó en `final-price.util.spec.ts`).
      expect(
        resolveLineTotals(10000, [{ rate: 0.19, is_inclusive: true }])
          .unclosed_residual_cents,
      ).toBe(1);
    });

    it('findOne cocina NO recibe finales y no dispara el batch (ADR-10)', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        ...context,
        roles: ['kitchen'],
      });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow(),
      );

      const view = await service.findOne(83);
      const item = (view.order as any).order_items[0];

      expect('final_unit_price' in item).toBe(false);
      expect('final_total_price' in item).toBe(false);
      expect(
        prismaMock.product_tax_assignments.findMany,
      ).not.toHaveBeenCalled();
      // El resto del payload de cocina sigue igual.
      expect(Number(item.unit_price)).toBe(50000);
    });

    it('QUI-1333: cancelOrderItem pasa a la mesa las comandas de corrección del seam', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
      (orderFlowService as any).cancelOrderItem = jest
        .fn()
        .mockResolvedValue({ id: 9001, kitchen_correction_document_ids: ['77:correction:5:2'] });

      const view = await service.cancelOrderItem(83, 501, 'cliente pidió menos', undefined, {
        quantity: 2,
        expectedQuantity: 4,
      });

      expect((orderFlowService as any).cancelOrderItem).toHaveBeenCalledWith(
        9001,
        501,
        'cliente pidió menos',
        undefined,
        expect.objectContaining({ quantity: 2, expectedQuantity: 4 }),
      );
      expect(view.kitchen_correction_document_ids).toEqual(['77:correction:5:2']);
    });

    it('QUI-1333: una petición vieja llega a la mesa marcada (no se canceló nada)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
      (orderFlowService as any).cancelOrderItem = jest
        .fn()
        .mockResolvedValue({ id: 9001, item_cancel_stale: true });

      const view = await service.cancelOrderItem(83, 501, 'doble clic', undefined, {
        quantity: 2,
        expectedQuantity: 4,
      });

      expect(view.item_cancel_stale).toBe(true);
      expect('kitchen_correction_document_ids' in view).toBe(false);
    });

    it('QUI-1333: sin comandas de corrección la vista de la mesa no cambia de forma', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
      (orderFlowService as any).cancelOrderItem = jest.fn().mockResolvedValue({ id: 9001 });

      const view = await service.cancelOrderItem(83, 501, 'cliente se arrepintió');

      expect('kitchen_correction_document_ids' in view).toBe(false);
    });

    it('cancelOrderItem recotiza la promo de la cuenta tras quitar la línea y ajusta la cabecera', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow(),
      );
      (orderFlowService as any).cancelOrderItem = jest.fn().mockResolvedValue({});
      const repriceInTx = jest.fn().mockResolvedValue({
        subtotal: 54629.63,
        tax_amount: 4370.37,
        discount_amount: 0,
        items_total: 59000,
      });
      (service as any).openOrderPromotion = { repriceInTx };
      // Cabecera que dejó el seam: conserva el descuento viejo de la promo.
      prismaMock.orders.findFirst.mockResolvedValue({
        grand_total: new Prisma.Decimal(42333.33),
        shipping_cost: new Prisma.Decimal(0),
        tip_amount: new Prisma.Decimal(0),
        remaining_balance: new Prisma.Decimal(42333.33),
        payment_form: null,
      });

      await service.cancelOrderItem(83, 501, 'cliente se arrepintió');

      expect(repriceInTx).toHaveBeenCalledWith(prismaMock, 9001);
      // QUI-1396 — la orden se bloquea (con su tienda) antes de leer la cabecera y las líneas.
      const lock = prismaMock.$queryRaw.mock.calls.findIndex((c: any[]) =>
        /FROM orders[\s\S]*store_id[\s\S]*FOR UPDATE/.test((c[0] as string[]).join('?')),
      );
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(prismaMock.$queryRaw.mock.calls[lock]).toContain(9001);
      const lockedAt = prismaMock.$queryRaw.mock.invocationCallOrder[lock];
      const header = prismaMock.orders.findFirst.mock.calls.findIndex(([args]: any[]) => args?.select?.shipping_cost);
      expect(lockedAt).toBeLessThan(prismaMock.orders.findFirst.mock.invocationCallOrder[header]);
      expect(lockedAt).toBeLessThan(repriceInTx.mock.invocationCallOrder[0]);
      expect(repriceInTx.mock.invocationCallOrder[0]).toBeGreaterThan(
        (orderFlowService as any).cancelOrderItem.mock.invocationCallOrder[0],
      );
      const data = (prismaMock.orders.update as jest.Mock).mock.calls[0][0].data;
      expect(Number(data.discount_amount)).toBe(0);
      expect(Number(data.tax_amount)).toBe(4370.37);
      expect(Number(data.grand_total)).toBe(59000);
      expect(Number(data.remaining_balance)).toBe(59000);

      // QUI-1328 — el aviso en vivo sale con el total ya recotizado.
      const emit = (service as any).eventEmitter.emit as jest.Mock;
      const call = emit.mock.calls.findIndex(([name]) => name === 'order.items_changed');
      expect(emit.mock.calls[call][1]).toEqual({ store_id: STORE_ID, order_id: 9001 });
      expect(emit.mock.invocationCallOrder[call]).toBeGreaterThan(
        (prismaMock.orders.update as jest.Mock).mock.invocationCallOrder[0],
      );
    });

    it('QUI-1458: al deshacer recotiza la cuenta, salvo que la cancelación ya lo hiciera con su cupón', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ id: 83 });
      const reprice = jest
        .spyOn(service as any, 'repriceOpenAccountAfterItemChange')
        .mockResolvedValue(undefined);
      const emit = (service as any).eventEmitter.emit as jest.Mock;
      const changes = () => emit.mock.calls.filter(([name]) => name === 'order.items_changed').length;
      const before = changes();

      await service.handleItemsUndone({ store_id: STORE_ID, order_id: 9001, repriced: true });
      expect(reprice).not.toHaveBeenCalled();
      await service.handleItemsUndone({ store_id: STORE_ID, order_id: 9001 });
      expect(reprice).toHaveBeenCalledWith(9001);
      expect(changes()).toBe(before + 2);
    });

    it('si la recotización tras cancelar falla, la cancelación no se rompe', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow(),
      );
      (orderFlowService as any).cancelOrderItem = jest.fn().mockResolvedValue({});
      (service as any).openOrderPromotion = {
        repriceInTx: jest.fn().mockRejectedValue(new Error('boom')),
      };
      prismaMock.orders.findFirst.mockResolvedValue({ grand_total: 0 });

      const view = await service.cancelOrderItem(83, 501, 'cliente se arrepintió');

      expect(view.id).toBe(83);
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('findOne expone el descuento de la línea y su total ya descontado (no para cocina)', async () => {
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          quantity: 2,
          unit_price: new Prisma.Decimal(27777.78),
          total_price: new Prisma.Decimal(55555.56),
          tax_amount_item: new Prisma.Decimal(1555.56),
          discount_amount: new Prisma.Decimal(16666.67),
          order_item_taxes: [
            {
              tax_rate: new Prisma.Decimal(0.08),
              tax_amount: new Prisma.Decimal(3111.11),
            },
          ],
        }),
      );

      const view = await service.findOne(83);
      const item = (view.order as any).order_items[0];

      expect(item.discount_amount).toBe(16666.67);
      expect(item.discounted_total_price).toBe(42000);
      // INC incluido: el tachado es el bruto (60.000), no la base (55.555,56),
      // igual que `total_before_discount` del detalle de la orden.
      expect(item.total_before_discount).toBe(60000);
      expect(item.total_before_discount - item.discounted_total_price).toBe(
        18000,
      );
    });

    describe('QUI-1210: la mesa solo quita lo no enviado, no entregado ni cobrado', () => {
      const FIRED = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
      const CHARGED = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
      const mockFresh = (line: Record<string, unknown> | null, payments: Array<{ state: string }> = []) => {
        (prismaMock.order_items.findFirst as jest.Mock).mockResolvedValue(
          line && { cancelled_at: null, delivered_at: null, inventory_consumed_at_fire: false, kitchen_ticket_items: [], ...line },
        );
        (prismaMock.payments.findMany as jest.Mock).mockResolvedValue(payments);
      };
      beforeEach(() => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
        (orderFlowService as any).cancelOrderItem = jest.fn().mockResolvedValue({});
      });
      const expectRejected = async (message: string) => {
        const err: any = await service.cancelOrderItem(83, 501, 'motivo').catch((e) => e);
        expect(err.errorCode).toBe(ErrorCodes.TABLE_SESSION_ITEM_NOT_REMOVABLE.code);
        expect(err.getResponse().message).toBe(message);
        expect((orderFlowService as any).cancelOrderItem).not.toHaveBeenCalled();
      };

      it('un plato sin enviar ni cobrar se cancela como antes', async () => {
        mockFresh({});
        await service.cancelOrderItem(83, 501, 'motivo');
        expect((orderFlowService as any).cancelOrderItem).toHaveBeenCalledWith(9001, 501, 'motivo', undefined, {
          rejectSentOrDeliveredMessage: 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden',
        });
      });

      it('un plato con ticket de cocina vivo no se cancela y el seam no se llama', async () => {
        mockFresh({ kitchen_ticket_items: [{ status: 'pending' }] });
        await expectRejected(FIRED);
      });

      it('un plato consumido al enviar o entregado no se cancela', async () => {
        mockFresh({ inventory_consumed_at_fire: true });
        await expectRejected(FIRED);
        mockFresh({ delivered_at: new Date() });
        await expectRejected(FIRED);
      });

      it('un ticket de cocina cancelado no bloquea', async () => {
        mockFresh({ kitchen_ticket_items: [{ status: 'cancelled' }] });
        await service.cancelOrderItem(83, 501, 'motivo');
        expect((orderFlowService as any).cancelOrderItem).toHaveBeenCalled();
      });

      it('con un pago liquidado responde CHARGED aunque el plato esté enviado', async () => {
        mockFresh({ kitchen_ticket_items: [{ status: 'pending' }] }, [{ state: 'succeeded' }]);
        await expectRejected(CHARGED);
      });

      it('con la sesión pagada y su pago vigente responde CHARGED', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...findOneRow(), paid_at: new Date() });
        mockFresh({}, [{ state: 'cancelled' }, { state: 'succeeded' }]);
        await expectRejected(CHARGED);
      });

      it('con el cobro anulado se puede quitar aunque siga la marca de pagada', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({ ...findOneRow(), paid_at: new Date() });
        mockFresh({}, [{ state: 'cancelled' }]);
        await service.cancelOrderItem(83, 501, 'motivo');
        expect((orderFlowService as any).cancelOrderItem).toHaveBeenCalled();
      });

      it('un pago no liquidado no cuenta como cobrado', async () => {
        mockFresh({}, [{ state: 'pending' }]);
        await service.cancelOrderItem(83, 501, 'motivo');
        expect((orderFlowService as any).cancelOrderItem).toHaveBeenCalled();
      });

      it('la vista expone has_settled_payment sin montos', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          order: { ...findOneRow().order, payments: [{ state: 'captured' }] },
        });
        const view = await service.findOne(83);
        expect((view.order as any).has_settled_payment).toBe(true);
      });

      it('QUI-1343: expone el saldo por cobrar según los pagos liquidados', async () => {
        const viewWith = async (payments: unknown[]) => {
          (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
            ...findOneRow(),
            paid_at: new Date(),
            order: { ...findOneRow().order, grand_total: 50000, payments },
          });
          return (await service.findOne(83)).order as any;
        };
        const pay = (state: string, amount: number, withheld_amount = 0) => ({ state, amount, withheld_amount });
        expect((await viewWith([pay('succeeded', 50000)])).balance_due).toBe(0);
        expect((await viewWith([pay('succeeded', 48000, 2000)])).balance_due).toBe(0);
        // Productos agregados después del pago: manda el saldo, no `paid_at`.
        expect((await viewWith([pay('succeeded', 35000)])).balance_due).toBe(15000);
        expect((await viewWith([pay('pending', 50000)])).balance_due).toBe(50000);
      });

      it('un cobro devuelto sin quitar productos se vuelve a cobrar en la mesa', async () => {
        const charge = (id: number) => ({ id, state: 'succeeded', amount: 30000, withheld_amount: 0 });
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          order: {
            ...findOneRow().order, grand_total: 100000, tip_amount: 0, payments: [charge(1), charge(2)],
            refunds: [{
              state: 'completed', amount: 30000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
            }],
          },
        });
        const order = (await service.findOne(83)).order as any;
        expect(order.balance_due).toBe(70000);
        expect(order.refunds).toBeUndefined();
        const { select } = (prismaMock.table_sessions.findFirst as jest.Mock).mock.calls.at(-1)[0].include.order;
        expect(select.refunds.where).toEqual({ state: 'completed' });
      });

      it('QUI-1360: a crédito, el saldo por cobrar descuenta lo abonado en Cuentas por cobrar', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          order: {
            ...findOneRow().order, grand_total: 50000, payment_form: '2', total_paid: 20000, remaining_balance: 30000, payments: [],
          },
        });
        expect(((await service.findOne(83)).order as any).balance_due).toBe(30000);
      });

      it.each([
        ['pagada, devuelta y reactivada: no debe nada', [{ paid_amount: 50000, balance: 0 }], 0],
        ['sin saldo guardado todavía: debe el total, como en el celular del comensal', [], 50000],
      ])('QUI-1361: a crédito %s', async (_case, receivables, due) => {
        prismaMock.accounts_receivable.findMany.mockResolvedValue(receivables);
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          order: { ...findOneRow().order, grand_total: 50000, payment_form: '2', total_paid: 0, remaining_balance: 0, payments: [] },
        });
        expect(((await service.findOne(83)).order as any).balance_due).toBe(due);
      });

      it('QUI-1362: expone la propina incluida en el total', async () => {
        const row = findOneRow();
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...row,
          order: { ...row.order, grand_total: 60000, tip_amount: 10000, payments: [{ state: 'cancelled', amount: 60000 }] },
        });
        const order = (await service.findOne(83)).order as any;
        expect(order).toMatchObject({ tip_amount: 10000, balance_due: 60000, has_settled_payment: false });
      });

      it('QUI-1492: marca la ficha compartida «Consumidor final» y no muestra ningún documento', async () => {
        const customerWith = async (document_number: string | null) => {
          (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
            ...findOneRow(),
            order: {
              ...findOneRow().order,
              users: { id: 5, first_name: 'Ana', last_name: 'Prueba', document_number },
              payments: [],
            },
          });
          return (await service.findOne(83)).order!.customer;
        };
        const plain = { id: 5, first_name: 'Ana', last_name: 'Prueba' };
        expect(await customerWith('222222222222')).toEqual({ ...plain, is_final_consumer: true });
        expect(await customerWith('1020304050')).toEqual(plain);
        expect(await customerWith(null)).toEqual(plain);
      });

      it('QUI-1492: expone el cupón de la cuenta y si es un premio; sin cupón no va a la base', async () => {
        const read = jest.fn().mockResolvedValue({ code: 'PREMIO-ABCD2345', loyalty_reward_id: 7 });
        prismaMock.coupons = { findFirst: read };
        const viewWith = async (coupon_id: number | null) => {
          (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
            ...findOneRow(),
            order: { ...findOneRow().order, coupon_id, payments: [] },
          });
          return (await service.findOne(83)).order as any;
        };
        expect(await viewWith(null)).not.toHaveProperty('coupon');
        expect(read).not.toHaveBeenCalled();

        expect((await viewWith(9)).coupon).toEqual({ code: 'PREMIO-ABCD2345', is_reward: true });
        read.mockResolvedValue({ code: 'AMIGOS10', loyalty_reward_id: null });
        expect((await viewWith(9)).coupon).toEqual({ code: 'AMIGOS10', is_reward: false });
      });
    });

    it('cancelOrderItem es idempotente: el segundo llamado ve cancelled_at y no reescribe', async () => {
      // La sesión ya trae el ítem cancelado → la guarda
      // `if (orderItem.cancelled_at)` debe cortocircuitar antes del
      // $transaction (auditoría: cancelled_at queda fijo en la primera
      // cancelación).
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
        findOneRow({
          cancelled_at: CANCELLED_AT,
          cancellation_reason: 'cliente se arrepintió',
          cancellation_type: 'before_fire',
        }),
      );

      const view = await service.cancelOrderItem(
        83,
        501,
        'segundo intento con otro motivo',
      );
      const item = (view.order as any).order_items[0];

      expect(item.cancelled_at).toEqual(CANCELLED_AT);
      expect(item.cancellation_reason).toBe('cliente se arrepintió');
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('updateItemNotes actualiza la nota del item y sincroniza kitchen_ticket_items si está pendiente', async () => {
      const row = findOneRow({ id: 501, notes: null });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(row);
      const txMock = {
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ notes: null }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        kitchen_ticket_items: {
          findMany: jest.fn().mockResolvedValue([{ kitchen_ticket_id: 7 }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      (prismaMock.$transaction as jest.Mock).mockImplementation((cb: any) => cb(txMock));

      await service.updateItemNotes(83, 501, '  Sin cebolla, por favor  ');

      expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: 501, order_id: 9001 },
        data: expect.objectContaining({ notes: 'Sin cebolla, por favor' }),
      });
      expect(txMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
        where: { order_item_id: 501, status: 'pending' },
        data: { notes: 'Sin cebolla, por favor' },
      });
      // SSE post-commit al KDS para el ticket afectado.
      expect(
        (service as any).kitchenFireService.emitTicketUpdatedEvent,
      ).toHaveBeenCalledWith(7);
    });

    it('updateItemNotes normaliza notas vacías a null', async () => {
      const row = findOneRow({ id: 501, notes: 'Nota previa' });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(row);
      const txMock = {
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ notes: null }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        kitchen_ticket_items: {
          findMany: jest.fn().mockResolvedValue([{ kitchen_ticket_id: 7 }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      (prismaMock.$transaction as jest.Mock).mockImplementation((cb: any) => cb(txMock));

      await service.updateItemNotes(83, 501, '   ');

      expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: 501, order_id: 9001 },
        data: expect.objectContaining({ notes: null }),
      });
    });

    it('QUI-1152: updateItemNotes conserva la reserva guardada y no acepta un marcador desde el body', async () => {
      const booking = '[BOOKING:{"booking_id":7,"notes":"a}]b"}]';
      const row = findOneRow({ id: 501, notes: `Nota previa ${booking}` });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(row);
      const txMock = {
        // La nota guardada (con la reserva) se lee de la base: `findOne` la limpia.
        order_items: {
          findFirst: jest.fn().mockResolvedValue({ notes: `Nota previa ${booking}` }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        kitchen_ticket_items: {
          findMany: jest.fn().mockResolvedValue([{ kitchen_ticket_id: 7 }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      (prismaMock.$transaction as jest.Mock).mockImplementation((cb: any) => cb(txMock));

      await service.updateItemNotes(83, 501, 'Llevar gorra [BOOKING:{"booking_id":99}]');

      expect(txMock.order_items.findFirst).toHaveBeenCalledWith({
        where: { id: 501, order_id: 9001 },
        select: { notes: true },
      });
      expect(txMock.order_items.updateMany).toHaveBeenCalledWith({
        where: { id: 501, order_id: 9001 },
        data: expect.objectContaining({ notes: `Llevar gorra ${booking}` }),
      });
      expect(txMock.kitchen_ticket_items.updateMany).toHaveBeenCalledWith({
        where: { order_item_id: 501, status: 'pending' },
        data: { notes: 'Llevar gorra' },
      });
    });

    it('updateItemNotes rechaza si el item está cancelado', async () => {
      const row = findOneRow({ id: 501, cancelled_at: new Date() });
      (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(row);

      await expect(
        service.updateItemNotes(83, 501, 'Nota'),
      ).rejects.toThrow();
    });

    describe('updateInformalNotes (QUI-898)', () => {
      it('guarda el texto recortado sin tocar order_items ni cocina', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
        (prismaMock.table_sessions.updateMany as jest.Mock).mockClear();
        (prismaMock.$transaction as jest.Mock).mockClear();

        await service.updateInformalNotes(83, '  Cliente pidió un vaso extra  ');

        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
          where: { id: 83, store_id: STORE_ID },
          data: expect.objectContaining({ informal_notes: 'Cliente pidió un vaso extra' }),
        });
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
        expect(
          (service as any).kitchenFireService.emitTicketUpdatedEvent,
        ).not.toHaveBeenCalled();
      });

      it.each(['', '   ', null, undefined])('normaliza %p a null', async (value) => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(findOneRow());
        (prismaMock.table_sessions.updateMany as jest.Mock).mockClear();

        await service.updateInformalNotes(83, value as any);

        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
          where: { id: 83, store_id: STORE_ID },
          data: expect.objectContaining({ informal_notes: null }),
        });
      });

      it('rechaza con TABLE_SESSION_CLOSED si la sesión está cerrada y no escribe', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          closed_at: new Date(),
        });
        (prismaMock.table_sessions.updateMany as jest.Mock).mockClear();

        await expect(service.updateInformalNotes(83, 'x')).rejects.toMatchObject({
          errorCode: ErrorCodes.TABLE_SESSION_CLOSED.code,
        });
        expect(prismaMock.table_sessions.updateMany).not.toHaveBeenCalled();
        expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      });
    });

    // QUI-1032 — dos meseros guardando la misma nota no deben pisarse.
    describe('updateInformalNotes concurrencia (QUI-1032)', () => {
      it('exige la versión leída e incrementa la versión al guardar', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue({
          ...findOneRow(),
          informal_notes: 'Nota de A',
          informal_notes_version: 2,
        });
        (prismaMock.table_sessions.updateMany as jest.Mock).mockClear();

        await service.updateInformalNotes(83, 'Nota de A + B', 2);

        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
          where: { id: 83, store_id: STORE_ID, informal_notes_version: 2 },
          data: expect.objectContaining({
            informal_notes: 'Nota de A + B',
            informal_notes_version: { increment: 1 },
          }),
        });
      });

      it('rechaza con 409 y no escribe si otro mesero ya guardó (versión vieja)', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock)
          // 1ª lectura: el cliente vio la versión 0
          .mockResolvedValueOnce({
            ...findOneRow(),
            informal_notes: 'Nota de A',
            informal_notes_version: 0,
          })
          // lectura posterior al choque: B ya escribió
          .mockResolvedValueOnce({
            ...findOneRow(),
            informal_notes: 'Nota de B',
            informal_notes_version: 1,
          });
        (prismaMock.table_sessions.updateMany as jest.Mock).mockResolvedValueOnce({
          count: 0,
        });

        await expect(
          service.updateInformalNotes(83, 'Nota de A encima de B', 0),
        ).rejects.toMatchObject({
          errorCode: ErrorCodes.TABLE_SESSION_NOTES_CONFLICT.code,
          status: 409,
        });

        // La nota de B sigue intacta: el UPDATE condicional no tocó la fila.
        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledTimes(1);
        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
          where: { id: 83, store_id: STORE_ID, informal_notes_version: 0 },
          data: expect.objectContaining({
            informal_notes: 'Nota de A encima de B',
          }),
        });
        expect(prismaMock.table_sessions.update).not.toHaveBeenCalled();
      });

      it('sin expected_version mantiene el comportamiento anterior (última escritura gana)', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock).mockResolvedValue(
          findOneRow(),
        );
        (prismaMock.table_sessions.updateMany as jest.Mock).mockClear();

        await service.updateInformalNotes(83, 'Nota suelta');

        expect(prismaMock.table_sessions.updateMany).toHaveBeenCalledWith({
          where: { id: 83, store_id: STORE_ID },
          data: expect.objectContaining({ informal_notes: 'Nota suelta' }),
        });
      });

      it('registra y devuelve la versión real escrita, no "la leída + 1"', async () => {
        (prismaMock.table_sessions.findFirst as jest.Mock)
          // lo que se leyó antes de escribir
          .mockResolvedValueOnce({ ...findOneRow(), informal_notes_version: 2 })
          // entre la lectura y el guardado (sin expected_version) entraron
          // otras escrituras: la fila quedó en la 5
          .mockResolvedValueOnce({
            ...findOneRow(),
            informal_notes: 'Nota suelta',
            informal_notes_version: 5,
          });
        const logSpy = jest
          .spyOn((service as any).logger, 'log')
          .mockImplementation(() => undefined);

        const result = await service.updateInformalNotes(83, 'Nota suelta');

        expect(result.informal_notes_version).toBe(5);
        expect(logSpy).toHaveBeenCalledWith(
          'Table informal notes updated: session=83 version=5',
        );
        logSpy.mockRestore();
      });
    });
  });
});
