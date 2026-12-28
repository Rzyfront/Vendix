import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RefundFlowService } from './refund-flow.service';
import { RefundPayoutChannel } from '../dto/resolve-refund.dto';
import { RefundCalculationService } from './refund-calculation.service';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { SettingsService } from '../../../settings/settings.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { WalletService } from '../../../wallet/wallet.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import { ManualRefundDeliveryService } from '../../../accounting/auto-entries/manual-refund-delivery.service';
import { OrderHistoryService } from '../../order-history/order-history.service';
import { Prisma } from '@prisma/client';

/**
 * Plan order-truth-and-invoice-tz — paso 6 verificación. `OrderHistoryService
 * .record` fue cableado en `createRefund` y `manuallyResolveRefund`
 * (486ccab81) pero ningún spec afirmaba las llamadas. Archivo NUEVO — no
 * toca `refund-flow.service.spec.ts` (1480+ líneas). Reusa el mismo provider
 * set de ese spec y sólo agrega `OrderHistoryService` para poder inspeccionar
 * los argumentos de `record`.
 *
 * `RequestContextService` se deja SIN mockear (igual que el spec existente):
 * `RefundFlowService` invoca `RequestContextService.getUserId()` como
 * llamada ESTÁTICA — un provider inyectado por DI es inerte para ella. Sin
 * un `RequestContextService.run(...)` activo, `getUserId()` resuelve
 * `undefined`, lo que en `createRefund` desactiva a propósito la rama de
 * movimiento de caja (`if (userId && movesCash)`), evitando mockear
 * `SettingsService.getSettings()` (no expuesto por este provider set).
 */
describe('RefundFlowService — order_events (plan order-truth-and-invoice-tz)', () => {
  let service: RefundFlowService;
  let orderHistoryService: { record: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let manualRefundDelivery: { deliver: jest.Mock; enqueue: jest.Mock };

  const mockPrisma = {
    orders: { findFirst: jest.fn(), update: jest.fn() },
    stores: { findUnique: jest.fn() },
    inventory_locations: { findFirst: jest.fn() },
    refunds: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    accounting_entry_failures: { create: jest.fn() },
    $queryRaw: jest.fn(),
    refund_items: { create: jest.fn(), findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    payments: { update: jest.fn(), findFirst: jest.fn() },
    cash_register_movements: { findFirst: jest.fn() },
    audit_logs: { create: jest.fn() },
    $transaction: jest.fn(),
  };

  const mockMovements = {
    recordRefundMovement: jest.fn(),
    resolveCompensationSessionId: jest.fn(),
  };
  const mockPaymentGateway = {
    reversePaymentWithProcessor: jest.fn(),
    ensureWompiTransactionId: jest.fn(async (payment: any) => payment.transaction_id),
  };
  const mockWallet = { getOrCreateWallet: jest.fn(), creditForRefund: jest.fn() };

  const mockCalculationService = {
    calculate: jest.fn(),
    preview: jest.fn(),
    calculateCancellationCashRefund: jest.fn(),
    calculateCancellationRefund: jest.fn(),
  };

  const mockStockLevelManager = { updateStock: jest.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    jest.clearAllMocks();
    eventEmitter = { emit: jest.fn() };
    manualRefundDelivery = {
      deliver: jest.fn().mockResolvedValue(undefined),
      enqueue: jest.fn().mockResolvedValue(undefined),
    };
    orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
    mockPrisma.$transaction.mockImplementation((cb: any) => cb(mockPrisma));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RefundFlowService,
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: RefundCalculationService, useValue: mockCalculationService },
        { provide: StorePrismaService, useValue: mockPrisma },
        { provide: RequestContextService, useValue: { getUserId: () => undefined } },
        { provide: StockLevelManager, useValue: mockStockLevelManager },
        { provide: SettingsService, useValue: {} },
        { provide: SessionsService, useValue: { assertSessionForSales: jest.fn() } },
        { provide: MovementsService, useValue: mockMovements },
        { provide: SerialNumberEnforcementService, useValue: { isSerialized: () => Promise.resolve(false) } },
        { provide: InventorySerialNumbersService, useValue: { returnSerial: jest.fn() } },
        { provide: WalletService, useValue: mockWallet },
        { provide: WalletBalanceService, useValue: { credit: jest.fn().mockResolvedValue(undefined) } },
        { provide: PaymentGatewayService, useValue: mockPaymentGateway },
        { provide: ManualRefundDeliveryService, useValue: manualRefundDelivery },
        { provide: OrderHistoryService, useValue: orderHistoryService },
      ],
    }).compile();

    service = module.get(RefundFlowService);
  });

  describe('createRefund', () => {
    const ORDER_ID = 9001;

    it('reembolso completo en efectivo: registra refund_created y state_changed →refunded', async () => {
      const orderFixture = {
        id: ORDER_ID,
        store_id: 10,
        state: 'delivered',
        order_number: 'ORD-REF-1',
        currency: 'COP',
        customer_id: null,
        stores: { id: 10, organization_id: 9 },
        order_items: [],
        payments: [
          {
            id: 5001,
            state: 'succeeded',
            store_payment_method: { system_payment_method: { type: 'cash' } },
          },
        ],
      };

      mockCalculationService.calculate.mockResolvedValue({
        items: [],
        total_refund: new Prisma.Decimal('59.50'),
        subtotal_refund: new Prisma.Decimal('50.00'),
        tax_refund: new Prisma.Decimal('9.50'),
        shipping_refund: new Prisma.Decimal(0),
        shipping_tax_refund: 0,
        shipping_tax_type: null,
        is_full_refund: true,
        max_refundable: new Prisma.Decimal('59.50'),
      });
      mockPrisma.stores.findUnique.mockResolvedValue({ default_location_id: null, organization_id: 9 });
      mockPrisma.orders.findFirst.mockImplementation(async (args: any) =>
        args?.include ? orderFixture : { state: 'delivered' },
      );
      mockPrisma.refunds.create.mockImplementation(async ({ data }: any) => ({ id: 81, ...data }));
      mockPrisma.refunds.update.mockResolvedValue({ id: 81, payment_id: 5001, state: 'completed' });
      mockPrisma.payments.update.mockResolvedValue({});
      mockPrisma.orders.update.mockResolvedValue({});
      mockPrisma.order_items.findMany.mockResolvedValue([]);
      mockPrisma.$queryRaw.mockResolvedValue(undefined);

      const dto: any = {
        items: [],
        refund_method: 'cash',
        reason: 'Producto dañado',
        include_shipping: false,
      };
      await service.createRefund(ORDER_ID, dto);

      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          orderId: ORDER_ID,
          storeId: 10,
          organizationId: 9,
          type: 'refund_created',
          paymentId: 5001,
          amount: '59.5',
          payload: expect.objectContaining({
            refund_method: 'cash',
            is_full_refund: true,
          }),
        }),
      );
      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          orderId: ORDER_ID,
          type: 'state_changed',
          fromState: 'delivered',
          toState: 'refunded',
        }),
      );
    });

    it('reembolso parcial: registra refund_created y NO un state_changed', async () => {
      const orderFixture = {
        id: ORDER_ID,
        store_id: 10,
        state: 'delivered',
        order_number: 'ORD-REF-3',
        currency: 'COP',
        customer_id: null,
        stores: { id: 10, organization_id: 9 },
        order_items: [],
        payments: [
          {
            id: 5001,
            state: 'succeeded',
            store_payment_method: { system_payment_method: { type: 'cash' } },
          },
        ],
      };

      mockCalculationService.calculate.mockResolvedValue({
        items: [],
        total_refund: new Prisma.Decimal('20.00'),
        subtotal_refund: new Prisma.Decimal('20.00'),
        tax_refund: new Prisma.Decimal(0),
        shipping_refund: new Prisma.Decimal(0),
        shipping_tax_refund: 0,
        shipping_tax_type: null,
        is_full_refund: false,
        max_refundable: new Prisma.Decimal('59.50'),
      });
      mockPrisma.stores.findUnique.mockResolvedValue({ default_location_id: null, organization_id: 9 });
      mockPrisma.orders.findFirst.mockImplementation(async (args: any) =>
        args?.include ? orderFixture : { state: 'delivered' },
      );
      mockPrisma.refunds.create.mockImplementation(async ({ data }: any) => ({ id: 82, ...data }));
      mockPrisma.refunds.update.mockResolvedValue({ id: 82, payment_id: 5001, state: 'completed' });
      mockPrisma.payments.update.mockResolvedValue({});
      mockPrisma.order_items.findMany.mockResolvedValue([]);
      mockPrisma.$queryRaw.mockResolvedValue(undefined);

      const dto: any = {
        items: [],
        refund_method: 'cash',
        reason: 'Un ítem con falla',
        include_shipping: false,
      };
      await service.createRefund(ORDER_ID, dto);

      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ type: 'refund_created', paymentId: 5001, amount: '20' }),
      );
      expect(orderHistoryService.record).not.toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ type: 'state_changed' }),
      );
      expect(mockPrisma.orders.update).not.toHaveBeenCalled();
    });
  });

  describe('manuallyResolveRefund', () => {
    const ORDER_ID = 9002;
    const REFUND_ID = 701;
    const USER_ID = 55;

    it('resuelve a completed y cubre el total: registra refund_resolved y state_changed →refunded', async () => {
      const orderFixture = {
        id: ORDER_ID,
        store_id: 10,
        state: 'delivered',
        customer_id: null,
        order_number: 'ORD-REF-2',
        payments: [{ id: 6001, state: 'succeeded' }],
        grand_total: new Prisma.Decimal('59.50'),
        shipping_cost: new Prisma.Decimal(0),
        shipping_tax_amount: new Prisma.Decimal(0),
        shipping_tax_type: null,
        stores: { organization_id: 9 },
        order_items: [],
        refunds: [],
      };
      const refundFixture = {
        id: REFUND_ID,
        order_id: ORDER_ID,
        state: 'pending_approval',
        amount: new Prisma.Decimal('59.50'),
        payment_id: 6001,
        refund_transaction_id: null,
        refund_items: [],
      };

      mockPrisma.orders.findFirst.mockResolvedValue(orderFixture);
      mockPrisma.refunds.findFirst.mockResolvedValue(refundFixture);
      mockPrisma.refunds.findMany.mockResolvedValue([]); // prior completed refunds
      mockPrisma.refunds.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.accounting_entry_failures.create.mockResolvedValue({ id: 501 });
      mockPrisma.payments.update.mockResolvedValue({});
      mockPrisma.orders.update.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue(undefined);

      await service.manuallyResolveRefund(
        ORDER_ID,
        REFUND_ID,
        'completed',
        'Transferencia confirmada por el banco',
        USER_ID,
        'REF-TRX-1',
        RefundPayoutChannel.BANK_TRANSFER,
      );

      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          orderId: ORDER_ID,
          storeId: 10,
          organizationId: 9,
          type: 'refund_resolved',
          paymentId: 6001,
          amount: '59.5',
          actorUserId: USER_ID,
          payload: expect.objectContaining({
            refund_id: REFUND_ID,
            target_state: 'completed',
          }),
        }),
      );
      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          orderId: ORDER_ID,
          type: 'state_changed',
          fromState: 'delivered',
          toState: 'refunded',
        }),
      );
    });

    it('resuelve a failed: registra refund_resolved y NUNCA un state_changed', async () => {
      const orderFixture = {
        id: ORDER_ID,
        store_id: 10,
        state: 'delivered',
        customer_id: null,
        order_number: 'ORD-REF-4',
        payments: [{ id: 6002, state: 'succeeded' }],
        grand_total: new Prisma.Decimal('59.50'),
        shipping_cost: new Prisma.Decimal(0),
        shipping_tax_amount: new Prisma.Decimal(0),
        shipping_tax_type: null,
        stores: { organization_id: 9 },
        order_items: [],
        refunds: [],
      };
      const refundFixture = {
        id: REFUND_ID,
        order_id: ORDER_ID,
        state: 'pending_approval',
        amount: new Prisma.Decimal('59.50'),
        payment_id: 6002,
        refund_transaction_id: null,
        refund_items: [],
      };

      mockPrisma.orders.findFirst.mockResolvedValue(orderFixture);
      mockPrisma.refunds.findFirst.mockResolvedValue(refundFixture);
      mockPrisma.refunds.findMany.mockResolvedValue([]);
      mockPrisma.refunds.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.$queryRaw.mockResolvedValue(undefined);

      await service.manuallyResolveRefund(
        ORDER_ID,
        REFUND_ID,
        'failed',
        'La pasarela rechazó la reversión',
        USER_ID,
      );

      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          type: 'refund_resolved',
          paymentId: 6002,
          payload: expect.objectContaining({ target_state: 'failed' }),
        }),
      );
      expect(orderHistoryService.record).not.toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ type: 'state_changed' }),
      );
      expect(mockPrisma.orders.update).not.toHaveBeenCalled();
    });
  });
  describe('recordCancellationCashRefund / recordCancellationPendingRefunds', () => {
    const ORDER_ID = 9301;
    const STORE_ID = 55;
    const cancelOrderFixture = {
      id: ORDER_ID,
      store_id: STORE_ID,
      stores: { organization_id: 4 },
      grand_total: new Prisma.Decimal(100000),
      tax_amount: new Prisma.Decimal(0),
      shipping_cost: new Prisma.Decimal(0),
      shipping_tax_amount: new Prisma.Decimal(0),
      shipping_tax_type: null,
      tip_amount: new Prisma.Decimal(0),
      currency: 'COP',
      payments: [{ id: 801, state: 'succeeded' }],
    };
    const breakdownOf = (amount: number) => ({
      amount: new Prisma.Decimal(amount),
      subtotal: new Prisma.Decimal(amount),
      tax: new Prisma.Decimal(0),
      shipping: new Prisma.Decimal(0),
    });

    it('efectivo con un solo pago: refund_created con paymentId, monto y refund_method cash en el tx del llamador', async () => {
      const tx: any = { refunds: { create: jest.fn().mockResolvedValue({ id: 7001 }) } };
      mockCalculationService.calculateCancellationCashRefund.mockResolvedValue(breakdownOf(40000));

      await service.recordCancellationCashRefund(
        tx, cancelOrderFixture as any, [801], new Prisma.Decimal(40000), 'Cliente desistió',
      );

      expect(orderHistoryService.record).toHaveBeenCalledTimes(1);
      expect(orderHistoryService.record).toHaveBeenCalledWith(tx, {
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 4,
        type: 'refund_created',
        paymentId: 801,
        amount: '40000',
        payload: { reason: 'Cliente desistió', refund_id: 7001, refund_method: 'cash' },
      });
      // Documental: nunca cambia el estado de la orden.
      expect(orderHistoryService.record.mock.calls.some(([, evt]: any) => evt.type === 'state_changed')).toBe(false);
    });

    it('efectivo con varios pagos: paymentId null', async () => {
      const tx: any = { refunds: { create: jest.fn().mockResolvedValue({ id: 7002 }) } };
      mockCalculationService.calculateCancellationCashRefund.mockResolvedValue(breakdownOf(60000));

      await service.recordCancellationCashRefund(
        tx, cancelOrderFixture as any, [801, 802], new Prisma.Decimal(60000), 'x',
      );

      expect(orderHistoryService.record).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ type: 'refund_created', paymentId: null, amount: '60000' }),
      );
    });

    it('piernas pendientes: un refund_created por pierna (pago y abono CxP), salta cero y duplicados', async () => {
      const tx: any = {
        refunds: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null) // pierna pago 802
            .mockResolvedValueOnce(null) // pierna abono ar 31
            .mockResolvedValueOnce({ id: 1 }), // pierna pago 803 ya existe
          create: jest
            .fn()
            .mockResolvedValueOnce({ id: 7101 })
            .mockResolvedValueOnce({ id: 7102 }),
        },
      };
      mockCalculationService.calculate.mockResolvedValue({ max_refundable: 100000 });
      mockCalculationService.calculateCancellationRefund
        .mockResolvedValueOnce(breakdownOf(30000))
        .mockResolvedValueOnce(breakdownOf(20000));

      await service.recordCancellationPendingRefunds(
        tx,
        cancelOrderFixture as any,
        [
          { payment_id: 802, amount: 30000, method_label: 'pago #802 (card)' },
          { ar_payment_id: 31, amount: 20000, method_label: 'abono #31' },
          { payment_id: 804, amount: 0, method_label: 'pago #804 (card)' },
          { payment_id: 803, amount: 10000, method_label: 'pago #803 (card)' },
        ] as any,
        'Cancelación',
      );

      // ADR-13: las piernas nacen `processing` (estado de libro), nunca `requested`.
      expect(tx.refunds.create).toHaveBeenCalledTimes(2);
      for (const [arg] of tx.refunds.create.mock.calls) {
        expect(arg.data.state).toBe('processing');
      }
      expect(orderHistoryService.record).toHaveBeenCalledTimes(2);
      expect(orderHistoryService.record).toHaveBeenNthCalledWith(1, tx, {
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 4,
        type: 'refund_created',
        paymentId: 802,
        amount: '30000',
        payload: { reason: 'Cancelación', refund_id: 7101, refund_method: 'original_payment', ar_payment_id: null },
      });
      expect(orderHistoryService.record).toHaveBeenNthCalledWith(2, tx, {
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 4,
        type: 'refund_created',
        paymentId: null,
        amount: '20000',
        payload: { reason: 'Cancelación', refund_id: 7102, refund_method: 'original_payment', ar_payment_id: 31 },
      });
    });

    it('QUI-1406: lo que Addi pagó con el pedido cancelado queda por devolver a mano, sin asiento', async () => {
      const tx: any = {
        refunds: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 7201 }),
        },
      };
      const amount = new Prisma.Decimal(200000);
      mockCalculationService.calculateCancellationRefund.mockResolvedValueOnce({
        ...breakdownOf(200000), shippingTax: new Prisma.Decimal(0), tip: new Prisma.Decimal(0),
      });

      await service.recordCancellationPendingRefunds(
        tx,
        { ...cancelOrderFixture, retained_remainder: amount } as any,
        [{ payment_id: 802, amount, unbooked_amount: amount, method_label: 'x', method_type: 'addi', manual_payout: true }],
        'Pago tardío',
      );

      expect(tx.refunds.create.mock.calls[0][0].data).toMatchObject({
        state: 'processing',
        payment_id: 802,
        gateway_response: { manual_payout_required: true, gateway_cannot_return: true, unbooked_amount: 200000 },
      });
    });

    it('piernas que exceden el techo: lanza antes de crear y no registra', async () => {
      const tx: any = { refunds: { findFirst: jest.fn(), create: jest.fn() } };
      mockCalculationService.calculate.mockResolvedValue({ max_refundable: 50000 });

      await expect(
        service.recordCancellationPendingRefunds(
          tx,
          cancelOrderFixture as any,
          [{ payment_id: 802, amount: 30000, method_label: 'x' }] as any,
          'Cancelación',
          new Prisma.Decimal(40000),
        ),
      ).rejects.toMatchObject({ errorCode: 'REF_VALIDATE_001' });
      expect(tx.refunds.create).not.toHaveBeenCalled();
      expect(orderHistoryService.record).not.toHaveBeenCalled();
    });
  });

  describe('completeCancellationNonCashRefunds (ADR-13)', () => {
    const ORDER_ID = 9401;
    const STORE_ID = 55;
    const order = { id: ORDER_ID, store_id: STORE_ID, grand_total: new Prisma.Decimal(60000) };
    const resultOf = (refundId: number, paymentId: number, method: string) =>
      ({
        refund: { id: refundId, payment_id: paymentId },
        breakdown: {
          amount: new Prisma.Decimal(60000),
          subtotal: new Prisma.Decimal(60000),
          tax: new Prisma.Decimal(0),
          shipping: new Prisma.Decimal(0),
          shippingTax: new Prisma.Decimal(0),
          shippingTaxType: null,
        },
        leg: { payment_id: paymentId, amount: new Prisma.Decimal(60000), method_label: 'x', method_type: method },
      }) as any;
    const paymentOf = (id: number, type: string, transaction_id: string | null = null) => ({
      id,
      state: 'cancelled',
      transaction_id,
      store_payment_method: { system_payment_method: { type } },
    });

    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(7);
      mockPrisma.refunds.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.$queryRaw.mockResolvedValue([{ id: ORDER_ID, state: 'cancelled' }]);
      mockPrisma.stores.findUnique.mockResolvedValue({ organization_id: 4 });
      mockPrisma.order_items.findMany.mockResolvedValue([]);
      mockPrisma.orders.findFirst.mockResolvedValue({ customer_id: 31 });
      mockPrisma.cash_register_movements.findFirst
        .mockResolvedValueOnce({ payment_method: 'bank_transfer' }) // sale
        .mockResolvedValueOnce(null); // sin contra-movimiento previo
      mockMovements.resolveCompensationSessionId.mockResolvedValue(88);
    });
    afterEach(() => jest.restoreAllMocks());

    it('transferencia: completed + movimiento bank_transfer order_cancelled + un solo refund.completed', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(801, 'bank_transfer'));

      await service.completeCancellationNonCashRefunds(order, [resultOf(382, 801, 'bank_transfer')]);

      expect(mockPrisma.refunds.updateMany).toHaveBeenCalledWith({
        where: { id: 382, state: { in: ['processing', 'failed'] } },
        data: expect.objectContaining({ state: 'completed', processed_at: expect.any(Date) }),
      });
      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ type: 'refund_resolved', paymentId: 801 }),
      );
      expect(mockMovements.recordRefundMovement).toHaveBeenCalledWith(
        88,
        expect.objectContaining({
          amount: 60000,
          payment_method: 'bank_transfer',
          payment_id: 801,
          reference: 'order_cancelled',
        }),
      );
      const completed = eventEmitter.emit.mock.calls.filter(([name]: any) => name === 'refund.completed');
      expect(completed).toHaveLength(1);
      expect(completed[0][1]).toMatchObject({
        refund_id: 382,
        effective_channel: 'bank_transfer',
        refund_method: 'original_payment',
      });
      expect(mockPaymentGateway.reversePaymentWithProcessor).not.toHaveBeenCalled();
    });

    it.each([
      [60000, { amount: 0, subtotal: 0, accounting_delivery: 'not_booked' }],
      [20000, { amount: 40000, subtotal: 40000 }],
    ])('QUI-1311: devuelve todo el pago y asienta solo lo que se había asentado (%s sin asiento)', async (unbooked, expected) => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(808, 'wompi', 'tx-8'));
      mockPaymentGateway.reversePaymentWithProcessor.mockResolvedValue({ status: 'succeeded', refundId: 'r', gatewayResponse: {} });
      mockPrisma.refunds.update.mockResolvedValue({});
      const result = resultOf(389, 808, 'wompi');
      result.leg.unbooked_amount = new Prisma.Decimal(unbooked);

      await service.completeCancellationNonCashRefunds(order, [result]);

      expect(mockPaymentGateway.reversePaymentWithProcessor).toHaveBeenCalledWith('tx-8', 60000, { cancelledSale: true });
      const [[, event]] = eventEmitter.emit.mock.calls.filter(([name]: any) => name === 'refund.completed');
      expect(event).toMatchObject(expected);
      expect(event.accounting_delivery).toBe((expected as any).accounting_delivery);
    });

    it('wompi que falla en una venta de contado: el reembolso queda pendiente, se audita y se avisa', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(802, 'wompi', 'tx-1'));
      mockPaymentGateway.reversePaymentWithProcessor.mockRejectedValue(new Error('wompi down'));
      mockPrisma.refunds.update.mockResolvedValue({});

      await service.completeCancellationNonCashRefunds(order, [resultOf(383, 802, 'wompi')]);

      expect(mockPaymentGateway.reversePaymentWithProcessor).toHaveBeenCalledWith('tx-1', 60000, { cancelledSale: true });
      expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'payment.cancel.cash_reversal_issue',
          metadata: expect.objectContaining({ cause: 'gateway_reversal_failed', refund_id: 383 }),
        }),
      });
      expect(mockPrisma.refunds.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 383, state: 'processing' },
          data: expect.objectContaining({
            gateway_response: expect.objectContaining({ manual_payout_required: true, message: 'wompi down' }),
          }),
        }),
      );
      expect(eventEmitter.emit).not.toHaveBeenCalledWith('refund.completed', expect.anything());
      expect(mockMovements.recordRefundMovement).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith('refund.cancellation_unreturned', expect.objectContaining({
        order_id: ORDER_ID, refund_id: 383, amount: 60000, awaiting_gateway: false,
      }));
    });

    describe('venta a crédito (QUI-1287)', () => {
      const credit = { ...order, payment_form: '2' };
      const placeholder = 'adr12:cancel:o1:p802';
      const legOf = (refundId: number, paymentId: number) => {
        const result = resultOf(refundId, paymentId, 'wompi');
        result.refund.refund_transaction_id = placeholder;
        return result;
      };

      it.each([
        ['Wompi lanza un error', () => mockPaymentGateway.reversePaymentWithProcessor.mockRejectedValue(new Error('wompi down'))],
        ['Wompi responde que no', () => mockPaymentGateway.reversePaymentWithProcessor.mockResolvedValue({
          status: 'failed', refundId: 'void_tx-1', message: 'Transaction APPROVED', gatewayResponse: {},
        })],
      ])('%s: queda pendiente de devolver a mano, sin asiento ni movimiento de caja', async (_name, fail) => {
        mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(802, 'wompi', 'tx-1'));
        fail();
        mockPrisma.refunds.update.mockResolvedValue({});

        await expect(
          service.completeCancellationNonCashRefunds(credit, [legOf(383, 802)]),
        ).resolves.toMatchObject({ manual_payout_total: 60000, awaiting_gateway_total: 0 });

        expect(mockPrisma.refunds.updateMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.refunds.updateMany).toHaveBeenLastCalledWith({
          where: { id: 383, state: 'processing' },
          data: expect.objectContaining({
            gateway_response: expect.objectContaining({ manual_payout_required: true }),
          }),
        });
        expect(eventEmitter.emit).not.toHaveBeenCalledWith('refund.completed', expect.anything());
        expect(mockMovements.recordRefundMovement).not.toHaveBeenCalled();
        expect(orderHistoryService.record).not.toHaveBeenCalled();
        expect(mockPrisma.audit_logs.create).toHaveBeenCalledTimes(1);
      });

      it('QUI-1311: si solo se devuelve una parte del pago, no anula el cobro completo en Wompi', async () => {
        mockPrisma.payments.findFirst.mockResolvedValue({
          ...paymentOf(802, 'wompi', 'tx-1'), amount: new Prisma.Decimal(100000),
        });
        mockPrisma.refunds.update.mockResolvedValue({});
        await expect(
          service.completeCancellationNonCashRefunds(credit, [legOf(383, 802)]),
        ).resolves.toMatchObject({ manual_payout_total: 60000, awaiting_gateway_total: 0 });
        expect(mockPaymentGateway.reversePaymentWithProcessor).not.toHaveBeenCalled();
      });

      it('si Wompi sí devuelve, se cierra como completada', async () => {
        mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(802, 'wompi', 'tx-1'));
        mockPaymentGateway.reversePaymentWithProcessor.mockResolvedValue({ status: 'succeeded', refundId: 'r-1', gatewayResponse: {} });
        mockPrisma.refunds.update.mockResolvedValue({});
        await expect(
          service.completeCancellationNonCashRefunds(credit, [legOf(383, 802)]),
        ).resolves.toMatchObject({ manual_payout_total: 0, awaiting_gateway_total: 0 });
        expect(eventEmitter.emit).toHaveBeenCalledWith('refund.completed', expect.anything());
      });

      it('la transferencia de un abono se sigue cerrando en el acto', async () => {
        mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(801, 'bank_transfer'));
        await expect(
          service.completeCancellationNonCashRefunds(credit, [resultOf(382, 801, 'bank_transfer')]),
        ).resolves.toMatchObject({ manual_payout_total: 0, awaiting_gateway_total: 0 });
        expect(eventEmitter.emit).toHaveBeenCalledWith('refund.completed', expect.anything());
      });
    });

    describe('abono de Cartera devuelto al cancelar', () => {
      const credit = { ...order, payment_form: '2' };
      const abonoOf = (method: string) => {
        const result = resultOf(391, 0, method);
        result.refund.payment_id = null;
        result.leg = { ...result.leg, payment_id: null, ar_payment_id: 31 };
        return result;
      };
      const wire = (received: { user_id: number } | null, notice: any = { status: 'recorded', session_id: 88 }) => {
        mockPrisma.cash_register_movements.findFirst.mockReset().mockImplementation(async ({ where }: any) =>
          where.type === 'cash_in' && where.source_type === 'ar_payment' && where.source_id === 31 ? received : null);
        (service as any).settingsService.getSettings = jest.fn(async () => ({ pos: { cash_register: { enabled: true } } }));
        const durable = jest.fn(async () => notice);
        (mockMovements as any).recordRefundCashMovementDurable = durable;
        return durable;
      };

      it('en efectivo: sale una vez de la caja, como las demás devoluciones en efectivo', async () => {
        const durable = wire({ user_id: 3 });
        await service.completeCancellationNonCashRefunds(credit, [abonoOf('cash')]);
        expect(durable).toHaveBeenCalledTimes(1);
        expect(durable).toHaveBeenCalledWith(expect.objectContaining({
          user_id: 7, refund_id: 391, order_id: ORDER_ID, payment_id: null, amount: 60000, channel: 'cash',
        }));

        // El cierre repetido no reclama la devolución: no vuelve a salir.
        mockPrisma.refunds.updateMany.mockResolvedValue({ count: 0 });
        await service.completeCancellationNonCashRefunds(credit, [abonoOf('cash')]);
        expect(durable).toHaveBeenCalledTimes(1);
      });

      it('sin caja abierta: queda en cola y con la constancia de siempre', async () => {
        wire({ user_id: 3 }, { status: 'pending', failure_id: 5, reason: 'no_open_session' });
        await service.completeCancellationNonCashRefunds(credit, [abonoOf('cash')]);
        expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ metadata: expect.objectContaining({ cause: 'cash_out_queued', refund_id: 391 }) }),
        });
      });

      it('un abono que no fue en efectivo, o que nunca entró a una caja, no saca nada', async () => {
        let durable = wire({ user_id: 3 });
        await service.completeCancellationNonCashRefunds(credit, [abonoOf('bank_transfer')]);
        expect(durable).not.toHaveBeenCalled();
        durable = wire(null);
        await service.completeCancellationNonCashRefunds(credit, [abonoOf('cash')]);
        expect(durable).not.toHaveBeenCalled();
      });
    });

    describe('contado sin ítems activos (QUI-1311)', () => {
      const legOf = (amount: number, unbooked = 0) => {
        const result = resultOf(383, 802, 'wompi');
        result.breakdown.amount = new Prisma.Decimal(amount);
        result.leg.unbooked_amount = new Prisma.Decimal(unbooked);
        return result;
      };
      beforeEach(() => {
        mockPrisma.payments.findFirst.mockResolvedValue({
          ...paymentOf(802, 'wompi', 'tx-1'), amount: new Prisma.Decimal(8500),
        });
        mockPrisma.refunds.update.mockResolvedValue({});
        mockPaymentGateway.reversePaymentWithProcessor.mockReset();
        mockPaymentGateway.reversePaymentWithProcessor.mockRejectedValue(new Error('Payment cannot be refunded'));
      });

      it.each([
        ['parcial', 500, 0, 0],
        ['completa, con una parte sin asiento', 8500, 8000, 1],
      ])('devolución %s: queda pendiente, avisa el monto y no asienta la salida', async (_n, amount, unbooked, calls) => {
        await expect(
          service.completeCancellationNonCashRefunds(order, [legOf(amount, unbooked)]),
        ).resolves.toMatchObject({ manual_payout_total: amount, awaiting_gateway_total: 0 });
        expect(mockPaymentGateway.reversePaymentWithProcessor).toHaveBeenCalledTimes(calls);
        expect(mockPrisma.refunds.updateMany).toHaveBeenCalledTimes(1);
        const { data } = mockPrisma.refunds.updateMany.mock.lastCall[0];
        expect(data.gateway_response.manual_payout_required).toBe(true);
        expect(data.gateway_response.unbooked_amount).toBe(unbooked > 0 ? unbooked : undefined);
        expect(eventEmitter.emit).not.toHaveBeenCalledWith('refund.completed', expect.anything());
        expect(mockMovements.recordRefundMovement).not.toHaveBeenCalled();
      });

      it('si la pasarela sí devuelve, se cierra como completada y sin aviso', async () => {
        mockPaymentGateway.reversePaymentWithProcessor.mockResolvedValue({ status: 'succeeded', refundId: 'r', gatewayResponse: {} });
        await expect(
          service.completeCancellationNonCashRefunds(order, [legOf(8500)]),
        ).resolves.toMatchObject({ manual_payout_total: 0, awaiting_gateway_total: 0 });
        expect(eventEmitter.emit).toHaveBeenCalledWith('refund.completed', expect.anything());
      });
    });

    it('wompi que reversa con éxito: registra historial, movimiento y un solo refund.completed', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(806, 'wompi', 'tx-2'));
      mockPaymentGateway.reversePaymentWithProcessor.mockResolvedValue({
        status: 'succeeded', refundId: 'wo-refund-1', gatewayResponse: {},
      });
      mockPrisma.refunds.update.mockResolvedValue({});
      mockPrisma.cash_register_movements.findFirst.mockReset();
      mockPrisma.cash_register_movements.findFirst
        .mockResolvedValueOnce({ payment_method: 'wompi' })
        .mockResolvedValueOnce(null);

      await service.completeCancellationNonCashRefunds(order, [resultOf(387, 806, 'wompi')]);

      expect(mockPrisma.refunds.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ state: 'completed' }),
      }));
      expect(mockPrisma.audit_logs.create).not.toHaveBeenCalled();
      expect(orderHistoryService.record).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({ type: 'refund_resolved', paymentId: 806 }),
      );
      expect(mockMovements.recordRefundMovement).toHaveBeenCalledWith(
        88,
        expect.objectContaining({ payment_method: 'wompi', payment_id: 806, reference: 'order_cancelled' }),
      );
      const completed = eventEmitter.emit.mock.calls.filter(([name]: any) => name === 'refund.completed');
      expect(completed).toHaveLength(1);
      expect(completed[0][1]).toMatchObject({ refund_id: 387, effective_channel: 'gateway' });
    });

    it('keepGatewayFunds (saldo a favor / retención de reserva): no reversa por la pasarela, cierra completed y no audita', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(807, 'wompi', 'tx-3'));
      mockPrisma.cash_register_movements.findFirst.mockReset();
      mockPrisma.cash_register_movements.findFirst.mockResolvedValue(null);

      await service.completeCancellationNonCashRefunds(order, [resultOf(388, 807, 'wompi')], { keepGatewayFunds: true });

      expect(mockPaymentGateway.reversePaymentWithProcessor).not.toHaveBeenCalled();
      expect(mockPrisma.audit_logs.create).not.toHaveBeenCalled();
      expect(mockPrisma.refunds.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 388, state: { in: ['processing', 'failed'] } },
          data: expect.objectContaining({ state: 'completed' }),
        }),
      );
      const completed = eventEmitter.emit.mock.calls.filter(([name]: any) => name === 'refund.completed');
      expect(completed).toHaveLength(1);
    });

    it('voucher/wallet: canal store_credit y crédito a la wallet del cliente', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(803, 'wallet'));

      await service.completeCancellationNonCashRefunds(order, [resultOf(384, 803, 'wallet')]);

      expect(mockWallet.creditForRefund).toHaveBeenCalledWith(31, 60000, {
        refund_id: 384, order_id: ORDER_ID, user_id: 7,
      });
      const completed = eventEmitter.emit.mock.calls.filter(([name]: any) => name === 'refund.completed');
      expect(completed[0][1]).toMatchObject({ effective_channel: 'store_credit' });
    });

    it('sin sesión abierta: no registra movimiento, audita y aun así cierra y emite', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(804, 'bank_transfer'));
      mockMovements.resolveCompensationSessionId.mockResolvedValue(null);

      await service.completeCancellationNonCashRefunds(order, [resultOf(385, 804, 'bank_transfer')]);

      expect(mockMovements.recordRefundMovement).not.toHaveBeenCalled();
      expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ cause: 'no_open_session_non_cash' }),
        }),
      });
      expect(eventEmitter.emit.mock.calls.filter(([n]: any) => n === 'refund.completed')).toHaveLength(1);
    });

    it('cierre ya hecho (claim 0): no emite ni asienta nada', async () => {
      mockPrisma.payments.findFirst.mockResolvedValue(paymentOf(805, 'bank_transfer'));
      mockPrisma.refunds.updateMany.mockResolvedValue({ count: 0 });

      await service.completeCancellationNonCashRefunds(order, [resultOf(386, 805, 'bank_transfer')]);

      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(mockMovements.recordRefundMovement).not.toHaveBeenCalled();
    });
  });
});
