import { VendixHttpException } from '../../../common/errors';
import { OrderStockCommitService } from '../inventory/shared/services/order-stock-commit.service';
import { Test, TestingModule } from '@nestjs/testing';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { WebhookEvent } from './interfaces';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { TableSessionsService } from '../tables/table-sessions.service';
import { InvoicingService } from '../invoicing/invoicing.service';
import { InvoiceFlowService } from '../invoicing/invoice-flow/invoice-flow.service';

describe('WebhookHandlerService', () => {
  let service: WebhookHandlerService;
  let prisma: StorePrismaService;
  // Colaborador simulado: el servicio usa confirmPayment/cancelOrder y, desde
  // #1512, también reactivateOrder. Tiparlo como `any` evita que cada método
  // nuevo rompa el typecheck de los specs.
  let orderFlow: any;
  let projectTablePayment: jest.Mock;
  let closeTableSession: jest.Mock;

  const mockWompiEvent: WebhookEvent = {
    processor: 'wompi',
    eventType: 'transaction.updated',
    data: {
      transaction: { id: 'trx-1', status: 'APPROVED', reference: 'vendix_7_1_1700000000000', amount_in_cents: 10000 },
    },
    rawBody: '{"event": "transaction.updated"}',
    storeId: 7,
  };

  beforeEach(async () => {
    projectTablePayment = jest.fn().mockResolvedValue(null);
    closeTableSession = jest.fn();
    const mockPrismaService: any = {
      payments: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        // Other settled payments on the order (late reopen guard).
        count: jest.fn().mockResolvedValue(0),
      },
      orders: {
        findUnique: jest.fn().mockResolvedValue({id: 1, store_id: 7, state: 'pending_payment', grand_total: 100, payments: []}),
        update: jest.fn(),
      },
      invoices: {
        findFirst: jest.fn(),
      },
      // «El pago gana siempre»: no booking on the order unless a test says so.
      bookings: {
        count: jest.fn().mockResolvedValue(0),
      },
      // Late reopen guard: no history, no refunds unless a test says so.
      order_events: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      refunds: {
        count: jest.fn().mockResolvedValue(0),
      },
      table_sessions: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      order_items: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // Dedup guard: 1 inserted row = this event has not been seen. Returning 0
      // would make every test below exit early as a duplicate.
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: 'pending_payment' }]),
    };
    // updatePaymentStatus wraps lookup + compare-and-swap + order transition in
    // ONE transaction. Handing the same object back as `tx` keeps the tests'
    // spies authoritative inside the transaction too.
    mockPrismaService.$transaction = jest.fn((cb: any) => cb(mockPrismaService));
    // A gateway webhook carries no tenant, so the handler reads through
    // `withoutScope()`. Returning the same object keeps every `jest.spyOn(
    // prisma.payments, ...)` in these tests effective — a separate unscoped
    // double would silently ignore them and the assertions would go vacuous.
    mockPrismaService.withoutScope = jest.fn(() => mockPrismaService);
    // count: 1 = this transaction won the compare-and-swap. With 0 the handler
    // concludes a concurrent webhook already finalized the row and bails out.
    mockPrismaService.payments.updateMany.mockResolvedValue({ count: 1 });

    orderFlow = { confirmPayment: jest.fn().mockResolvedValue({state:'processing',payment_confirmation_applied:true}), cancelOrder: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookHandlerService,
        { provide: OrderStockCommitService, useValue: { commitOrderDelivery: jest.fn().mockResolvedValue({totalCost:0,committedItemCount:0}) } },
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // The handler re-enters a store context before delegating. The stub runs
        // the callback inline: these tests assert webhook parsing, not context
        // propagation (owned by StoreContextRunner's own tests).
        {
          provide: StoreContextRunner,
          useValue: {
            runInStoreContext: jest.fn(
              (_storeId: number, cb: () => unknown) => cb(),
            ),
          },
        },
        {
          provide: OrderFlowService,
          useValue: orderFlow,
        },
        {
          provide: TableSessionsService,
          useValue: { projectOrderPaymentToTableSession: projectTablePayment, closeSession: closeTableSession },
        },
        // A.3 CP-facturacion-fixes: webhook auto-send deps.
        {
          provide: InvoicingService,
          useValue: {
            getElectronicEmissionEligibility: jest.fn(),
            // Paso 3 (unificación auto-emisión): compuerta por carril en
            // autoSendOrderInvoice().
            getPosInvoicingSettings: jest.fn(),
            getEcommerceInvoicingSettings: jest.fn(),
          },
        },
        {
          provide: InvoiceFlowService,
          useValue: { validate: jest.fn(), send: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<WebhookHandlerService>(WebhookHandlerService);
    prisma = module.get<StorePrismaService>(StorePrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('handleWebhook', () => {
    it('should handle an approved Wompi transaction', async () => {
      const mockPayment = {
        id: 1,
        order_id: 1,
      };

      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payments, 'update').mockResolvedValue({});
      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue({
        id: 1, store_id: 7, grand_total: 100,
        payments: [],
      });
      jest.spyOn(prisma.orders, 'update').mockResolvedValue({});

      await expect(service.handleWebhook(mockWompiEvent)).resolves.not.toThrow();
    });

    it.each(['stripe', 'paypal', 'bank_transfer'])('un aviso de «%s» no se usa: no toca pagos ni órdenes', async (processor) => {
      const update = jest.spyOn(service as any, 'updatePaymentStatus');
      await service.handleWebhook({ processor, eventType: 'any', data: { transactionId: 'ref-1' }, rawBody: '{}' });
      expect(update).not.toHaveBeenCalled();
      expect(prisma.payments.findFirst).not.toHaveBeenCalled();
      expect(prisma.payments.updateMany).not.toHaveBeenCalled();
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
      expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
    });

    it('looks up the notice among the Wompi payments of the store that received it', async () => {
      const find = prisma.payments.findFirst as jest.Mock;
      find.mockResolvedValue(null);
      await service.handleWebhook(mockWompiEvent);
      const ofStore = {
        orders: { store_id: 7 },
        store_payment_method: { system_payment_method: { type: 'wompi' } },
      };
      const { id, reference } = mockWompiEvent.data.transaction;
      expect(find.mock.calls.map(([args]) => args.where)).toEqual([
        { ...ofStore, gateway_reference: reference },
        { ...ofStore, transaction_id: id },
        { ...ofStore, transaction_id: reference },
      ]);
    });

    it('applies nothing without the store of the notice', async () => {
      await service.handleWebhook({ ...mockWompiEvent, storeId: undefined });
      const txn = { ...mockWompiEvent.data.transaction, payment_link_id: 'wl_9' };
      await expect(
        service.applyWompiTransaction(txn, undefined as unknown as number),
      ).resolves.toBeNull();
      expect(prisma.payments.findFirst).not.toHaveBeenCalled();
      expect(prisma.payments.updateMany).not.toHaveBeenCalled();
    });

    it('hands the payment link over with the store of the notice', async () => {
      (prisma.payments.findFirst as jest.Mock).mockResolvedValue(null);
      const handlePaymentCompleted = jest.fn();
      (service as any).paymentLinksService = { handlePaymentCompleted };
      const txn = { ...mockWompiEvent.data.transaction, payment_link_id: 'wl_9' };
      await service.handleWebhook({ ...mockWompiEvent, data: { transaction: txn } });
      expect(handlePaymentCompleted).toHaveBeenCalledWith('wl_9', txn, 7);
    });

    it.each([[{ not: null }], [['wl_9']], [9], [true], [''], ['  '], [null], [undefined]])(
      'ignores a payment link code that is not a non-empty text: %p',
      async (payment_link_id) => {
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue(null);
        const handlePaymentCompleted = jest.fn();
        (service as any).paymentLinksService = { handlePaymentCompleted };
        const txn = { ...mockWompiEvent.data.transaction, payment_link_id };
        await service.handleWebhook({ ...mockWompiEvent, data: { transaction: txn } });
        expect(handlePaymentCompleted).not.toHaveBeenCalled();
      },
    );

    it('should handle unknown processor gracefully', async () => {
      const unknownEvent: WebhookEvent = {
        processor: 'unknown',
        eventType: 'test.event',
        data: {},
        rawBody: '{}',
      };

      await expect(service.handleWebhook(unknownEvent)).resolves.not.toThrow();
    });

    it('should handle payment not found gracefully', async () => {
      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(null);

      await expect(service.handleWebhook(mockWompiEvent)).resolves.not.toThrow();
    });

    it('should handle errors gracefully', async () => {
      jest
        .spyOn(prisma.payments, 'findFirst')
        .mockRejectedValue(new Error('Database error'));

      // jest-circus dropped the jasmine `fail` global; a rejects assertion
      // also reports a failure when the call unexpectedly resolves.
      await expect(service.handleWebhook(mockWompiEvent)).rejects.toThrow(
        'Database error',
      );
    });
  });

  describe('updatePaymentStatus', () => {
    it('should update payment status to succeeded', async () => {
      const mockPayment = {
        id: 1,
        order_id: 1,
      };

      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(mockPayment);
      jest.spyOn(prisma.payments, 'update').mockResolvedValue({});
      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue({
        id: 1, store_id: 7, grand_total: 100,
        payments: [],
      });
      jest.spyOn(prisma.orders, 'update').mockResolvedValue({});

      await expect(service['updatePaymentStatus']('pi_1234567890', 'succeeded', {})).resolves.not.toThrow();
    });

    it('should set paid_at when status is succeeded', async () => {
      const mockPayment = {
        id: 1,
        order_id: 1,
      };

      const casSpy = (prisma as any).payments.updateMany as jest.Mock;
      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue(mockPayment);

      await service['updatePaymentStatus']('pi_1234567890', 'succeeded', {});

      // The write is a compare-and-swap: the WHERE excludes terminal states so
      // a second concurrent webhook cannot overwrite a finalized payment.
      expect(casSpy).toHaveBeenCalledTimes(1);
      const args = casSpy.mock.calls[0][0];
      expect(args.where.id).toBe(1);
      expect(args.where.state.notIn).toContain('succeeded');
      expect(args.data.state).toBe('succeeded');
      expect(args.data.paid_at).toBeInstanceOf(Date);
    });

    it('does NOT touch the order when the compare-and-swap loses', async () => {
      jest
        .spyOn(prisma.payments, 'findFirst')
        .mockResolvedValue({ id: 1, order_id: 1, state: 'pending' });
      (prisma as any).payments.updateMany.mockResolvedValue({ count: 0 });

      const result = await service['updatePaymentStatus'](
        'pi_1234567890',
        'succeeded',
        {},
      );

      // count 0 means another transaction already finalized the row and owns the
      // order transition — driving it twice is what double-confirms an order.
      expect(result.transitioned).toBe(false);
      expect(result.shouldConfirmOrder).toBe(false);
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    });
  });

  describe('#1512 r1 P1-1: cancelación automática del pedido por pago rechazado', () => {
    it('cancela el pedido abierto marcando la liberación como automática (sus reservas pueden volver con un pago tardío)', async () => {
      jest.spyOn(prisma.payments, 'findFirst').mockResolvedValue({ id: 1, order_id: 1, state: 'pending' });
      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue({
        id: 1, store_id: 7, state: 'pending_payment', active_financial_split_id: null, grand_total: 100, payments: [],
      });

      await service['updatePaymentStatus']('pi_1234567890', 'failed', { transaction: { status_message: 'Fondos insuficientes' } });

      expect(orderFlow.cancelOrder).toHaveBeenCalledWith(1, { reason: 'Fondos insuficientes' }, false, {
        autoReleaseReason: 'payment_failed',
      });
    });
  });

  describe('Addi (QUI-1406)', () => {
    const addi = { reference: 'addi_7_1_ab' };
    const given = (paymentState: string, orderState: string) => {
      const payment = { id: 70, order_id: 1, state: paymentState, amount: 100, gateway_response: { addi } };
      const db = prisma as any;
      db.payments.findUnique.mockResolvedValue(payment);
      db.payments.findFirst.mockResolvedValue(payment);
      db.orders.findUnique.mockResolvedValue({ id: 1, store_id: 7, state: orderState, grand_total: 100, payments: [payment], order_items: [] });
      db.$queryRaw.mockResolvedValue([{ id: 1, state: orderState }]);
      return db;
    };

    it('un aviso tardío no cuenta como dinero: ni confirma el pedido ni lo contabiliza', async () => {
      const db = given('cancelled', 'cancelled');
      await service.applyAddiPayment(70, 'succeeded', { addi }, 'app-1');
      const { data } = db.payments.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        state: 'cancelled',
        paid_at: expect.any(Date),
        transaction_id: 'app-1',
        // What `returnLateApprovals` looks for.
        gateway_response: { late_return: { status: 'pending' }, gateway_event: { addi } },
      });
      expect(data.gateway_response).not.toHaveProperty('reconciliation_required');
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
      const emitted = (service as any).eventEmitter.emit.mock.calls.map(([name]: [string]) => name);
      expect(emitted).not.toContain('payment.received');
    });

    it('la aprobación de un pago fallido con el pedido abierto otra vez no se pierde: queda por atender', async () => {
      const db = given('failed', 'pending_payment');
      await service.applyAddiPayment(70, 'succeeded', { addi }, 'app-1');
      expect(db.payments.updateMany.mock.calls[0][0]).toMatchObject({
        where: { state: 'failed' },
        data: {
          state: 'cancelled',
          gateway_response: { late_return: { status: 'pending' } },
        },
      });
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    });

    it('con Wompi no cambia nada: su aprobación tardía sigue recibida y por conciliar', async () => {
      const db = given('cancelled', 'cancelled');
      await service['updatePaymentStatus']('wompi-1', 'succeeded', { transaction: { id: 'wompi-1' } });
      const { data } = db.payments.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        state: 'succeeded',
        gateway_response: {
          reconciliation_required: true,
          reconciliation_reason: 'approved_after_local_cancellation',
        },
      });
      expect(data.gateway_response).not.toHaveProperty('late_return');
    });

    it('no cancela solo un pedido con una compra tardía por resolver', async () => {
      const db = given('cancelled', 'pending_payment');
      (await db.payments.findFirst()).gateway_response = { addi, late_return: { status: 'pending' } };
      await service.cancelUnpaidAddiOrder(1, 'cancelled', { addi });
      expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
    });

    it('lo que ya se devolvió no vuelve a entrar si Addi repite su aviso', async () => {
      const db = given('refunded', 'cancelled');
      await service.applyAddiPayment(70, 'succeeded', { addi }, 'app-1');
      expect(db.payments.updateMany).not.toHaveBeenCalled();
    });

    it.each(['cancelled', 'succeeded'])(
      'un aviso repetido no revive el pago de un pedido que la tienda canceló (pago %s)',
      async (state) => {
        const db = given(state, 'cancelled');
        (await db.payments.findFirst()).paid_at = new Date();
        await service.applyAddiPayment(70, 'succeeded', { addi }, 'app-1');
        expect(db.payments.updateMany).not.toHaveBeenCalled();
      },
    );

    it('sin aprobar, cancela el pedido y con eso libera su inventario', async () => {
      const db = given('pending', 'pending_payment');
      const payment = await db.payments.findFirst();
      db.payments.updateMany.mockImplementation(async ({ data }: any) => {
        Object.assign(payment, data);
        return { count: 1 };
      });
      await service.applyAddiPayment(70, 'cancelled', { addi });
      expect(orderFlow.cancelOrder).toHaveBeenCalledTimes(1);
      given('cancelled', 'pending_payment');
      await service.cancelUnpaidAddiOrder(1, 'cancelled', { addi });
      expect(orderFlow.cancelOrder).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['tiene un abono', { state: 'succeeded', amount: 30 }],
      ['le devolvieron parte de un abono', { state: 'partially_refunded', amount: 30 }],
      ['queda por cobrar al entregar', { state: 'pending', amount: 100 }],
      ['la tienda anuló un pago', { state: 'cancelled', amount: 100, gateway_response: { cancelled_by: 'owner' } }],
    ])('no cancela solo el pedido si %s, tampoco si pasa mientras se bloquea', async (_case, other) => {
      const db = given('cancelled', 'pending_payment');
      const order = await db.orders.findUnique();
      const attended = { ...order, payments: [...order.payments, other] };

      await service.cancelUnpaidAddiOrder(1, 'cancelled', { addi });
      const { assertStillCancelable } = (orderFlow.cancelOrder as jest.Mock).mock.calls[0][3];
      expect(() => assertStillCancelable(order)).not.toThrow();
      expect(() => assertStillCancelable(attended)).toThrow();

      (orderFlow.cancelOrder as jest.Mock).mockClear();
      db.orders.findUnique.mockResolvedValue(attended);
      await service.cancelUnpaidAddiOrder(1, 'cancelled', { addi });
      expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
    });

    it('si Addi aprobó otro valor mientras se cerraba, el pago sigue abierto para revisarlo', async () => {
      const db = given('pending', 'pending_payment');
      (await db.payments.findFirst()).gateway_response = { addi: { ...addi, review: true } };
      await service.applyAddiPayment(70, 'cancelled', { addi });
      expect(db.payments.updateMany).not.toHaveBeenCalled();
      expect(orderFlow.cancelOrder).not.toHaveBeenCalled();
    });
  });

  describe('table payment projection (B.2)', () => {
    it('delegates projection to order confirmation without a second webhook write', async () => {
      (prisma.orders.findUnique as jest.Mock).mockResolvedValue({
        id: 1, store_id: 7, state: 'pending_payment', channel: 'pos', delivery_type: 'dine_in',
      });
      await service['confirmOrderPaid'](1);

      expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
      expect(projectTablePayment).not.toHaveBeenCalled();
      expect(prisma.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(closeTableSession).not.toHaveBeenCalled();
    });

    it('propagates an OrderFlow projection failure after the payment commit', async () => {
      (prisma.orders.findUnique as jest.Mock).mockResolvedValue({
        id: 1, store_id: 7, state: 'pending_payment', channel: 'pos', delivery_type: 'dine_in',
      });
      const projectionError = new Error('table projection failed after commit');
      orderFlow.confirmPayment.mockRejectedValueOnce(projectionError);

      await expect(service['confirmOrderPaid'](1)).rejects.toBe(projectionError);
      expect(projectTablePayment).not.toHaveBeenCalled();
      expect(prisma.payments.update).not.toHaveBeenCalled();
      expect(prisma.table_sessions.findFirst).not.toHaveBeenCalled();
      expect((service as any).orderStockCommit.commitOrderDelivery).not.toHaveBeenCalled();
    });

    it('releases webhook dedup after projection failure and repairs on terminal replay without another monetary effect', async () => {
      const payment = { id: 31, order_id: 1, state: 'pending', gateway_response: null };
      let orderState = 'pending_payment';
      const order = () => ({
        id: 1, store_id: 7, state: orderState, grand_total: 100,
        channel: 'pos', delivery_type: 'dine_in',
        payments: [{ state: payment.state, amount: 100 }],
      });
      (prisma.payments.findFirst as jest.Mock).mockImplementation(async () => payment);
      (prisma.orders.findUnique as jest.Mock).mockImplementation(async () => order());
      ((prisma as any).$queryRaw as jest.Mock).mockImplementation(async () => [{ id: 1, state: orderState }]);
      ((prisma as any).payments.updateMany as jest.Mock).mockImplementation(async () => {
        payment.state = 'succeeded';
        return { count: 1 };
      });
      const dedup = (prisma as any).$executeRaw as jest.Mock;
      dedup.mockReset().mockResolvedValueOnce(1).mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      const receipt = jest.spyOn(service as any, 'emitPaymentReceivedAccounting')
        .mockResolvedValue(undefined);
      const stock = (service as any).orderStockCommit.commitOrderDelivery as jest.Mock;
      const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice')
        .mockResolvedValue(undefined);
      const projectionError = new Error('table projection failed after commit');
      const confirmationProjection = jest.fn().mockRejectedValueOnce(projectionError)
        .mockResolvedValue(undefined);
      orderFlow.confirmPayment.mockImplementation(async () => {
        // OrderFlow committed its payment/order transition before projecting.
        expect(payment.state).toBe('succeeded');
        orderState = 'processing';
        await confirmationProjection();
        return { state: 'processing', payment_confirmation_applied: false };
      });

      await expect(service.handleWebhook(mockWompiEvent)).rejects.toBe(projectionError);
      expect(payment.state).toBe('succeeded');
      expect(dedup).toHaveBeenCalledTimes(2); // insert + release
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(stock).not.toHaveBeenCalled();
      expect(autoSend).not.toHaveBeenCalled();

      await expect(service.handleWebhook(mockWompiEvent)).resolves.toBeUndefined();
      expect(confirmationProjection).toHaveBeenCalledTimes(2);
      expect(orderFlow.confirmPayment).toHaveBeenCalledTimes(2);
      expect((prisma as any).payments.updateMany).toHaveBeenCalledTimes(1);
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(stock).toHaveBeenCalledTimes(1);
      // The existing no-op replay fiscal gate remains the webhook's owner.
      expect(autoSend).toHaveBeenCalledTimes(1);
      expect(projectTablePayment).not.toHaveBeenCalled();
      expect(dedup).toHaveBeenCalledTimes(3); // replay re-claims the released event

      await expect(service.handleWebhook(mockWompiEvent)).resolves.toBeUndefined();
      expect(dedup).toHaveBeenCalledTimes(4); // successful replay now deduplicates
      expect(confirmationProjection).toHaveBeenCalledTimes(2);
      expect(stock).toHaveBeenCalledTimes(1);
      expect(autoSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateOrderStatus', () => {
    it('should update order status when fully paid', async () => {
      const mockOrder = {
        id: 1,
        store_id: 7,
        state: 'pending_payment',
        grand_total: 100.0,
        payments: [
          {
            state: 'succeeded',
            amount: 100.0,
          },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      await service['updateOrderStatus'](1);

      // The order transition is NOT a direct orders.update: it delegates to
      // OrderFlowService, which owns the audit trail and the stock side-effects.
      expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
    });

    it('should not update order status if already processing', async () => {
      const mockOrder = {
        id: 1,
        state: 'processing',
        grand_total: 100.0,
        payments: [
          {
            state: 'succeeded',
            amount: 100.0,
          },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      await service['updateOrderStatus'](1);

      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    });
  });

  describe('confirmOrderPaid — invoice auto-send (A.3 CP-facturacion-fixes)', () => {
  // channel/delivery_type: fijados por defecto a un ecommerce corriente
  // (Paso 3 — compuerta por carril). Los tests de la compuerta los
  // sobrescriben vía setup({ channel, deliveryType }).
  const pendingOrder = {
    id: 1,
    state: 'pending_payment',
    store_id: 4,
    channel: 'ecommerce',
    delivery_type: 'home_delivery',
  };

  const setup = (over: {
    invoice?: any;
    eligible?: boolean;
    sendFails?: boolean;
    channel?: string;
    deliveryType?: string;
    posAutoEmit?: boolean;
    ecommerceAutoEmit?: boolean;
  } = {}) => {
    const {
      invoice = { id: 50, status: 'draft' },
      eligible = true,
      sendFails = false,
      channel = pendingOrder.channel,
      deliveryType = pendingOrder.delivery_type,
      posAutoEmit = true,
      ecommerceAutoEmit = true,
    } = over;
    (prisma.orders.findUnique as jest.Mock).mockResolvedValue({
      ...pendingOrder,
      channel,
      delivery_type: deliveryType,
    });
    (prisma.invoices.findFirst as jest.Mock).mockResolvedValue(invoice);
    const invoicing = (service as any).invoicing as {
      getElectronicEmissionEligibility: jest.Mock;
      getPosInvoicingSettings: jest.Mock;
      getEcommerceInvoicingSettings: jest.Mock;
    };
    invoicing.getElectronicEmissionEligibility.mockResolvedValue(
      eligible ? { eligible: true, reason: null } : { eligible: false, reason: 'area off' },
    );
    invoicing.getPosInvoicingSettings.mockResolvedValue({
      auto_emit: posAutoEmit,
      on_failure: 'queue',
    });
    invoicing.getEcommerceInvoicingSettings.mockResolvedValue({
      auto_emit: ecommerceAutoEmit,
    });
    const flow = (service as any).invoiceFlow as {
      validate: jest.Mock;
      send: jest.Mock;
    };
    flow.validate.mockResolvedValue({ id: 50, status: 'validated' });
    if (sendFails) {
      flow.send.mockRejectedValue(new Error('DIAN timeout'));
    } else {
      flow.send.mockResolvedValue({ id: 50, status: 'sent' });
    }
    return { flow, invoicing };
  };

  it('auto-sends the draft after payment confirmation and clears the flag', async () => {
    const { flow } = setup();

    await expect(
      (service as any).confirmOrderPaid(1),
    ).resolves.toBeUndefined();
    expect(flow.validate).toHaveBeenCalledWith(50);
    expect(flow.send).toHaveBeenCalledWith(50);
    expect(prisma.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { fiscal_alert_code: null },
    });
  });

  it('flags the order and never throws when emission fails', async () => {
    setup({ sendFails: true });

    await expect(
      (service as any).confirmOrderPaid(1),
    ).resolves.toBeUndefined();
    expect(prisma.orders.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
    });
  });

  it('skips silently when the store is not eligible (draft kept for manual send)', async () => {
    const { flow } = setup({ eligible: false });

    await expect(
      (service as any).confirmOrderPaid(1),
    ).resolves.toBeUndefined();
    expect(flow.validate).not.toHaveBeenCalled();
    expect(flow.send).not.toHaveBeenCalled();
    expect(prisma.orders.update).not.toHaveBeenCalledWith({
      where: { id: 1 },
      data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
    });
  });

  // F2-R10 (DT-34, DT-44): plan sin emisión o área sin activar no marcan la
  // orden; el fallo real con el área activa sí, y el log es `error`, no `warn`.
  describe('F2 · candado de emisión en el webhook', () => {
    const vendixError = (code: string) =>
      new VendixHttpException(
        { code, httpStatus: 403, devMessage: code } as never,
        `bloqueado ${code}`,
      );

    it('PLAN_MODULE_NOT_INCLUDED al enviar ⇒ sin marca, log de error con el código', async () => {
      const { flow } = setup();
      flow.send.mockRejectedValue(vendixError('PLAN_MODULE_NOT_INCLUDED'));
      const errorLog = jest.spyOn((service as any).logger, 'error');

      await expect((service as any).confirmOrderPaid(1)).resolves.toBeUndefined();

      expect(prisma.orders.update).not.toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[PLAN_MODULE_NOT_INCLUDED]'));
    });

    it('INVOICING_AREA_001 al enviar ⇒ sin marca', async () => {
      const { flow } = setup();
      flow.send.mockRejectedValue(vendixError('INVOICING_AREA_001'));

      await expect((service as any).confirmOrderPaid(1)).resolves.toBeUndefined();

      expect(prisma.orders.update).not.toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      });
    });

    it('fallo real con el área activa ⇒ marca «Factura sin emitir» y log de error', async () => {
      setup({ sendFails: true });
      const errorLog = jest.spyOn((service as any).logger, 'error');
      const warnLog = jest.spyOn((service as any).logger, 'warn');

      await expect((service as any).confirmOrderPaid(1)).resolves.toBeUndefined();

      expect(prisma.orders.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('invoice auto-send failed'));
      expect(warnLog).not.toHaveBeenCalledWith(expect.stringContaining('invoice auto-send failed'));
    });

    // F5-R8 (Q6 = A) · fix P2-5: con el área activa y pendientes no sale
    // nada a la DIAN; el borrador queda para envío manual y el log es `error`.
    it('emisión retenida por pendientes ⇒ no valida ni envía, log de error con el código', async () => {
      const { flow, invoicing } = setup();
      invoicing.getElectronicEmissionEligibility.mockResolvedValue({
        eligible: false,
        reason: 'pendientes',
        code: 'INVOICING_PENDING_001',
        alert: true,
      });
      const errorLog = jest.spyOn((service as any).logger, 'error');

      await expect((service as any).confirmOrderPaid(1)).resolves.toBeUndefined();

      expect(flow.validate).not.toHaveBeenCalled();
      expect(flow.send).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[INVOICING_PENDING_001]'));
    });

    it('no elegible por plan ⇒ sin marca ni intento de envío (igual que antes)', async () => {
      const { flow, invoicing } = setup();
      invoicing.getElectronicEmissionEligibility.mockResolvedValue({
        eligible: false,
        reason: 'plan',
        code: 'PLAN_MODULE_NOT_INCLUDED',
        alert: false,
      });

      await expect((service as any).confirmOrderPaid(1)).resolves.toBeUndefined();

      expect(flow.send).not.toHaveBeenCalled();
      expect(prisma.orders.update).not.toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      });
    });
  });

  describe('compuerta por carril (Paso 3 — unificación auto-emisión)', () => {
    it('tienda en línea: no emite cuando invoicing.ecommerce.auto_emit es false', async () => {
      const { flow } = setup({
        channel: 'ecommerce',
        deliveryType: 'home_delivery',
        ecommerceAutoEmit: false,
      });

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(flow.validate).not.toHaveBeenCalled();
      expect(flow.send).not.toHaveBeenCalled();
      expect(prisma.orders.update).not.toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
      });
    });

    // Orden POS con confirmación APLICADA: `confirmPayment` ya disparó
    // POS_SALE_COMPLETED_EVENT y el listener es el único dueño de la emisión.
    // posAutoEmit=true a propósito: si la salida temprana faltara, la compuerta
    // por carril dejaría pasar el envío y el test caería.
    it('mostrador con confirmación aplicada: NO llama autoSendOrderInvoice ni InvoiceFlow (el listener POS es el dueño)', async () => {
      const { flow } = setup({
        channel: 'pos',
        deliveryType: 'direct_delivery',
        posAutoEmit: true,
      });
      const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice');

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
      expect(autoSend).not.toHaveBeenCalled();
      expect(flow.validate).not.toHaveBeenCalled();
      expect(flow.send).not.toHaveBeenCalled();
    });

    describe('mostrador con confirmación NO aplicada (replay: la orden ya estaba confirmada)', () => {
      beforeEach(() => {
        orderFlow.confirmPayment.mockResolvedValue({
          state: 'processing',
          payment_confirmation_applied: false,
        });
      });

      it('conserva el camino previo: con invoicing.pos.auto_emit=true envía por aquí', async () => {
        const { flow } = setup({
          channel: 'pos',
          deliveryType: 'direct_delivery',
          posAutoEmit: true,
        });
        const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice');

        await expect(
          (service as any).confirmOrderPaid(1),
        ).resolves.toBeUndefined();
        expect(autoSend).toHaveBeenCalledWith(1, 'pos', 'direct_delivery');
        expect(flow.validate).toHaveBeenCalledWith(50);
        expect(flow.send).toHaveBeenCalledWith(50);
      });

      it('conserva el camino previo: con invoicing.pos.auto_emit=false no envía', async () => {
        const { flow } = setup({
          channel: 'pos',
          deliveryType: 'direct_delivery',
          posAutoEmit: false,
        });
        const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice');

        await expect(
          (service as any).confirmOrderPaid(1),
        ).resolves.toBeUndefined();
        // Llega a la compuerta por carril (no es la salida temprana del
        // listener) y es ELLA la que corta.
        expect(autoSend).toHaveBeenCalledWith(1, 'pos', 'direct_delivery');
        expect(flow.validate).not.toHaveBeenCalled();
        expect(flow.send).not.toHaveBeenCalled();
        expect(prisma.orders.update).not.toHaveBeenCalledWith({
          where: { id: 1 },
          data: { fiscal_alert_code: 'INVOICE_AUTO_SEND_FAILED' },
        });
      });
    });

    // Mesa abierta por QR y pagada online por el comensal: `confirmPayment`
    // ya disparó POS_SALE_COMPLETED_EVENT (misma compuerta
    // `isPresentialPosSale`). Enviar aquí también sería la doble transmisión
    // que la salida temprana existe para impedir. ecommerceAutoEmit=true y
    // posAutoEmit=true a propósito: ninguna compuerta de carril cortaría.
    it('mesa por QR (ecommerce + dine_in) con confirmación aplicada: NO llama autoSendOrderInvoice (el listener POS es el dueño)', async () => {
      const { flow } = setup({
        channel: 'ecommerce',
        deliveryType: 'dine_in',
        posAutoEmit: true,
        ecommerceAutoEmit: true,
      });
      const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice');

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
      expect(autoSend).not.toHaveBeenCalled();
      expect(flow.validate).not.toHaveBeenCalled();
      expect(flow.send).not.toHaveBeenCalled();
    });

    it('ecommerce de domicilio con confirmación aplicada: SIGUE por autoSendOrderInvoice (carril tienda en línea)', async () => {
      const { flow } = setup({
        channel: 'ecommerce',
        deliveryType: 'home_delivery',
        posAutoEmit: false,
        ecommerceAutoEmit: true,
      });
      const autoSend = jest.spyOn(service as any, 'autoSendOrderInvoice');

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(autoSend).toHaveBeenCalledWith(1, 'ecommerce', 'home_delivery');
      expect(flow.validate).toHaveBeenCalledWith(50);
      expect(flow.send).toHaveBeenCalledWith(50);
    });

    it('mesa por QR con confirmación NO aplicada (replay) manda por invoicing.pos.auto_emit, no por ecommerce', async () => {
      orderFlow.confirmPayment.mockResolvedValue({
        state: 'processing',
        payment_confirmation_applied: false,
      });
      const { flow } = setup({
        channel: 'ecommerce',
        deliveryType: 'dine_in',
        posAutoEmit: true,
        ecommerceAutoEmit: false,
      });

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(flow.validate).toHaveBeenCalledWith(50);
      expect(flow.send).toHaveBeenCalledWith(50);
    });

    it('factura ya accepted limpia la alerta fiscal sin importar las banderas de auto_emit', async () => {
      setup({
        invoice: { id: 50, status: 'accepted' },
        posAutoEmit: false,
        ecommerceAutoEmit: false,
      });

      await expect(
        (service as any).confirmOrderPaid(1),
      ).resolves.toBeUndefined();
      expect(prisma.orders.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { fiscal_alert_code: null },
      });
    });
  });
});
  describe('anulación vs confirmación', () => {
    it('APPROVED tardío conserva dinero y conciliación sin revivir ni consumir', async () => {
      const initial = { id: 8, order_id: 1, state: 'pending' };
      (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ ...initial, state: 'cancelled' });
      (prisma.orders.findUnique as jest.Mock).mockResolvedValue({ id: 1, store_id: 7, state: 'cancelled' });
      ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([{id: 1, state: 'cancelled'}]);
      const result = await service['updatePaymentStatus']('txn', 'succeeded', {status: 'APPROVED'}, {matchedPayment: initial});
      expect(result).toMatchObject({transitioned:true, reconciliationRequired:true, shouldConfirmOrder:false});
      expect(prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({state:'cancelled'}),
        data: expect.objectContaining({state:'succeeded', gateway_response: expect.objectContaining({reconciliation_required:true})}),
      }));
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
      expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
    });

    describe('el pago gana siempre (pedido con reservas)', () => {
      const LATE_EVENT = 'order.late_payment_bookings';
      let orderState: string;
      const arrange = (opts: {
        bookings: number;
        cancelledBookings: number;
        otherSettled?: boolean;
        /** Who cancelled the order last (default: the automatic cancel on a failed payment). */
        cancelledBy?: 'payment' | 'admin' | 'admin_after_payment';
        refunds?: number;
      }) => {
        orderState = 'cancelled';
        const cancelledBy = opts.cancelledBy ?? 'payment';
        // order_events ids: the automatic cancel writes state_changed (10) and
        // bookings_auto_released (11) in one transaction; a later manual cancel is 20.
        ((prisma as any).order_events.findFirst as jest.Mock).mockImplementation(async ({ where }: any) => {
          if (where.event_type === 'state_changed') return { id: cancelledBy === 'admin_after_payment' ? 20 : 10 };
          if (where.event_type === 'bookings_auto_released' && cancelledBy !== 'admin') {
            return { id: 11, payload: { booking_ids: [5], reason: 'payment_failed' } };
          }
          return null;
        });
        ((prisma as any).refunds.count as jest.Mock).mockResolvedValue(opts.refunds ?? 0);
        const payments = [
          { id: 8, state: 'succeeded', amount: 100, withheld_amount: 0 },
          ...(opts.otherSettled ? [{ id: 9, state: 'succeeded', amount: 50, withheld_amount: 0 }] : []),
        ];
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'cancelled', gateway_response: {} });
        (prisma.payments.findUnique as jest.Mock).mockResolvedValue({ id: 8, gateway_response: { reconciliation_required: true } });
        (prisma.orders.findUnique as jest.Mock).mockImplementation(async () => ({
          id: 1, store_id: 7, state: orderState, grand_total: 100, payments,
        }));
        ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([{ id: 1, state: 'cancelled' }]);
        ((prisma as any).bookings.count as jest.Mock).mockImplementation(async ({ where }: any) =>
          where.status === 'cancelled' ? opts.cancelledBookings : opts.bookings);
        (prisma.payments.count as jest.Mock).mockResolvedValue(opts.otherSettled ? 1 : 0);
        orderFlow.reactivateOrder = jest.fn(async () => { orderState = 'pending_payment'; return { state: 'pending_payment' }; });
        orderFlow.confirmPayment.mockImplementation(async () => { orderState = 'processing'; return { state: 'processing', payment_confirmation_applied: true }; });
      };

      it('APPROVED sobre pedido cancelado con reserva: reabre auditado, queda pagado y entrega las reservas', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(result).toMatchObject({ transitioned: true, reconciliationRequired: true, reopenClaimed: true });
        // The reopen is claimed on the payment inside the locked transaction.
        expect(prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ gateway_response: expect.objectContaining({ late_payment_reopen_claimed: true }) }),
        }));
        expect(orderFlow.reactivateOrder).toHaveBeenCalledWith(1, { reason: expect.stringContaining('pago #8') });
        // The payment loses its reconciliation flag so a replay resumes the normal flow.
        expect(prisma.payments.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
          where: { id: 8, state: { in: ['succeeded', 'captured'] } },
          data: expect.objectContaining({ gateway_response: expect.objectContaining({ reconciliation_required: false }) }),
        }));
        expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
        expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, {
          store_id: 7, order_id: 1, payment_id: 8, order_reopened: true,
        });
      });

      it('Addi (QUI-1406): nunca reabre el pedido con reservas; queda por revisar, sin contar como dinero, y no avisa dos veces', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        (prisma.payments.findUnique as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'cancelled', gateway_response: {} });

        await service.applyAddiPayment(8, 'succeeded', { addi: { reference: 'addi_7_1_ab' } }, 'app-1');

        expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
        expect((prisma.payments.updateMany as jest.Mock).mock.calls[0][0].data).toMatchObject({
          // Not money of the order until it is known whether Addi pays it or cancels it.
          state: 'cancelled',
          gateway_response: { late_return: { status: 'pending' }, order_state: 'cancelled', previous_payment_state: 'cancelled' },
        });
        const emitted = (service as any).eventEmitter.emit.mock.calls.map(([name]: [string]) => name);
        expect(emitted).not.toContain('payment.received');
        // «Pago recibido… devuelve el dinero» would make the store pay back what Addi cancels.
        expect(emitted).not.toContain(LATE_EVENT);
      });

      it('si no se puede reabrir (p. ej. stock) el pago queda en conciliación, sin error, y se avisa con el pedido cancelado', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        orderFlow.reactivateOrder = jest.fn(async () => { throw new Error('ORD_VALIDATE_001'); });

        await expect(service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' })).resolves.toMatchObject({ transitioned: true });

        expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
        expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, {
          store_id: 7, order_id: 1, payment_id: 8, order_reopened: false,
        });
      });

      it('con otro pago ya cobrado en el pedido cancelado no se reabre (lo decide el mostrador)', async () => {
        arrange({ bookings: 1, cancelledBookings: 1, otherSettled: true });
        await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });
        expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
      });

      it('APPROVED normal sobre pedido pendiente con una reserva liberada (job de abandonadas) la entrega al dominio de reservas', async () => {
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'pending', gateway_response: {} });
        (prisma.orders.findUnique as jest.Mock).mockResolvedValue({ id: 1, store_id: 7, state: 'pending_payment', grand_total: 100, payments: [{ id: 8, state: 'succeeded', amount: 100, withheld_amount: 0 }] });
        ((prisma as any).bookings.count as jest.Mock).mockResolvedValue(1);

        await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(orderFlow.confirmPayment).toHaveBeenCalled();
        expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, {
          store_id: 7, order_id: 1, payment_id: 8, order_reopened: true,
        });
      });

      it('aprobación concurrente (webhook + retorno del checkout): la segunda no reabre, no transiciona ni anuncia', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        // The first approval committed its claim; the order is still cancelled while it reopens.
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({
          id: 8, order_id: 1, state: 'succeeded',
          gateway_response: { reconciliation_required: true, late_payment_reopen_claimed: true },
        });

        const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(result.transitioned).toBe(false);
        expect(prisma.payments.updateMany).not.toHaveBeenCalled();
        expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
        expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('un pago reembolsado que vuelve a aprobarse no reabre el pedido', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'refunded', gateway_response: {} });

        const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(result.transitioned).toBe(false);
        expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
      });

      describe('solo se reabre lo que canceló el propio pago (1512-r2 P1-1)', () => {
        it('pedido cancelado por el admin + pago tardío: no se reabre, queda en conciliación y se alerta', async () => {
          arrange({ bookings: 1, cancelledBookings: 1, cancelledBy: 'admin' });
          const accounting = jest.spyOn(service as any, 'emitPaymentReceivedAccounting');

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result).toMatchObject({ transitioned: true, reconciliationRequired: true, reopenClaimed: false });
          expect(prisma.payments.updateMany).toHaveBeenCalledTimes(1);
          expect(prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ gateway_response: expect.objectContaining({ reconciliation_required: true }) }),
          }));
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
          expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
          expect(accounting).not.toHaveBeenCalled();
          expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, {
            store_id: 7, order_id: 1, payment_id: 8, order_reopened: false,
          });
        });

        it('cancelado por el pago, reactivado y cancelado después por el admin: la última cancelación manda', async () => {
          arrange({ bookings: 1, cancelledBookings: 1, cancelledBy: 'admin_after_payment' });

          await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
          expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, expect.objectContaining({ order_reopened: false }));
        });

        it('la guarda lee el historial de la tienda del pedido', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });

          await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect((prisma as any).order_events.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { store_id: 7, order_id: 1, event_type: 'state_changed', to_state: 'cancelled' },
          }));
          expect((prisma as any).bookings.count).toHaveBeenCalledWith({ where: { store_id: 7, order_id: 1 } });
          expect(orderFlow.reactivateOrder).toHaveBeenCalled();
        });
      });

      describe('ya cobrado y cancelado después: nunca se reabre (1512-r2 P1-2)', () => {
        it('cobrado → cancelado con devolución → APPROVED tardío de otro intento: no reabre, conciliación y alerta', async () => {
          // P1 (id 9) was charged, then cancelOrder left it `cancelled` with a refund.
          arrange({ bookings: 1, cancelledBookings: 1, refunds: 1 });
          const accounting = jest.spyOn(service as any, 'emitPaymentReceivedAccounting');

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result).toMatchObject({ transitioned: true, reconciliationRequired: true, reopenClaimed: false });
          expect((prisma as any).refunds.count).toHaveBeenCalledWith({ where: { order_id: 1, orders: { store_id: 7 } } });
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
          expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
          expect(accounting).not.toHaveBeenCalled();
          expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, expect.objectContaining({ order_reopened: false }));
        });

        it('… APPROVED repetido del mismo pago (ya cobrado, hoy cancelado): no reabre ni lo cuenta como dinero nuevo (QUI-1361)', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });
          // The payment was charged before (paid_at) and returned when the order was cancelled.
          (prisma.payments.findFirst as jest.Mock).mockResolvedValue({
            id: 8, order_id: 1, state: 'cancelled', paid_at: new Date('2026-11-30T10:00:00Z'), gateway_response: {},
          });
          const accounting = jest.spyOn(service as any, 'emitPaymentReceivedAccounting');

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result).toMatchObject({ transitioned: false, reconciliationRequired: false });
          expect(prisma.payments.updateMany).not.toHaveBeenCalled();
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
          expect(accounting).not.toHaveBeenCalled();
          expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
        });

        it('un pago parcialmente reembolsado que vuelve a aprobarse no reabre', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });
          (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'partially_refunded', gateway_response: {} });

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result.transitioned).toBe(false);
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        });

        it('con un pago registrado en el historial del pedido no se reabre', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });
          ((prisma as any).order_events.count as jest.Mock).mockResolvedValue(1);

          await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect((prisma as any).order_events.count).toHaveBeenCalledWith({
            where: { store_id: 7, order_id: 1, event_type: { in: ['payment_registered', 'refund_created'] } },
          });
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        });
      });

      describe('reapertura reclamada que nunca terminó (1512-r2 P2-1)', () => {
        const claimed = (updatedAt: Date) => ({
          id: 8, order_id: 1, state: 'succeeded', updated_at: updatedAt,
          gateway_response: { reconciliation_required: true, late_payment_reopen_claimed: true },
        });

        it('un reintento encuentra el claim viejo con el pedido aún cancelado: alerta al admin sin reabrir', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });
          (prisma.payments.findFirst as jest.Mock).mockResolvedValue(claimed(new Date(Date.now() - 10 * 60 * 1000)));

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result).toMatchObject({ transitioned: false, staleReopenClaim: true });
          expect(prisma.payments.updateMany).not.toHaveBeenCalled();
          expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
          expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(LATE_EVENT, {
            store_id: 7, order_id: 1, payment_id: 8, order_reopened: false,
          });
        });

        it('un claim reciente (la primera aprobación sigue reabriendo) no alerta', async () => {
          arrange({ bookings: 1, cancelledBookings: 1 });
          (prisma.payments.findFirst as jest.Mock).mockResolvedValue(claimed(new Date()));

          const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

          expect(result.staleReopenClaim).toBe(false);
          expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
        });
      });

      it('un abono parcial sobre un pedido abierto no reactiva sus reservas liberadas (1512-r2 P2-2)', async () => {
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'pending', gateway_response: {} });
        (prisma.orders.findUnique as jest.Mock).mockResolvedValue({ id: 1, store_id: 7, state: 'pending_payment', grand_total: 100, payments: [{ id: 8, state: 'succeeded', amount: 40, withheld_amount: 0 }] });
        ((prisma as any).bookings.count as jest.Mock).mockResolvedValue(1);

        await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
        expect((service as any).eventEmitter.emit).not.toHaveBeenCalledWith(LATE_EVENT, expect.anything());
      });

      it('webhook repetido: el pago ya aprobado no vuelve a reabrir ni a anunciar reservas', async () => {
        arrange({ bookings: 1, cancelledBookings: 1 });
        orderState = 'processing';
        (prisma.payments.findFirst as jest.Mock).mockResolvedValue({ id: 8, order_id: 1, state: 'succeeded', gateway_response: { reconciliation_required: false } });
        ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([{ id: 1, state: 'processing' }]);

        const result = await service['updatePaymentStatus']('txn', 'succeeded', { status: 'APPROVED' });

        expect(result.transitioned).toBe(false);
        expect(orderFlow.reactivateOrder).not.toHaveBeenCalled();
        expect((service as any).eventEmitter.emit).not.toHaveBeenCalledWith(LATE_EVENT, expect.anything());
      });
    });

    it('no reanuda un pago marcado para conciliación aunque la orden se reactive', async () => {
      (prisma.payments.findFirst as jest.Mock).mockResolvedValue({id:8,order_id:1,state:'succeeded',gateway_response:{reconciliation_required:true}});
      (prisma.orders.findUnique as jest.Mock).mockResolvedValue({id:1,store_id:7,state:'processing',grand_total:100,payments:[{state:'succeeded',amount:100}]});
      ((prisma as any).$queryRaw as jest.Mock).mockResolvedValue([{id:1,state:'processing'}]);
      const result = await service['updatePaymentStatus']('txn','succeeded',{});
      expect(result.shouldConfirmOrder).toBe(false);
      expect(prisma.payments.updateMany).not.toHaveBeenCalled();
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    });

    it('no-op de confirmación cancelada no cierra mesa ni invoca stock', async () => {
      (prisma.orders.findUnique as jest.Mock).mockResolvedValue({id:1,store_id:7,state:'pending_payment'});
      orderFlow.confirmPayment.mockResolvedValue({state:'cancelled',payment_confirmation_applied:false});
      await service['confirmOrderPaid'](1);
      expect(orderFlow.confirmPayment).toHaveBeenCalledWith(1, { source: 'webhook' });
      expect((service as any).orderStockCommit.commitOrderDelivery).not.toHaveBeenCalled();
      expect(prisma.table_sessions.findFirst).not.toHaveBeenCalled();
      expect(projectTablePayment).not.toHaveBeenCalled();
    });

    it('dedup de Wompi distingue estados de una misma transacción', () => {
      const event = (status: string): WebhookEvent => ({processor:'wompi',eventType:'transaction.updated',data:{transaction:{id:'same-txn',status}}});
      expect(service['extractDedupKey'](event('PENDING'))).not.toBe(service['extractDedupKey'](event('APPROVED')));
      expect(service['extractDedupKey'](event('APPROVED'))).toBe(service['extractDedupKey'](event('APPROVED')));
    });
  });

});
