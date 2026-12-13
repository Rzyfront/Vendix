import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentGatewayService, PaymentValidatorService } from './services';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { TaxesService } from '../taxes/taxes.service';
import { resolveLineTotals as resolveLineTotalsPure } from '../taxes/utils/tax-inclusive-math.util';
import { SettingsService } from '../settings/settings.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { CouponsService } from '../coupons/coupons.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { PaymentEncryptionService } from './services/payment-encryption.service';
import { InvoiceDataRequestsService } from '../invoicing/invoice-data-requests/invoice-data-requests.service';
import { WompiClientFactory } from './processors/wompi/wompi.factory';
import { WompiProcessor } from './processors/wompi/wompi.processor';
import { FiscalInvoiceThresholdService } from '@common/services/fiscal-invoice-threshold.service';
import { OrderStockCommitService } from '../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { PriceResolverService } from '../products/services/price-resolver.service';
import { WithholdingFlowService } from '../withholding-tax/withholding-flow.service';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { TableSessionsService } from '../tables/table-sessions.service';
import { SerialNumberEnforcementService } from '../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../inventory/serial-numbers/inventory-serial-numbers.service';
import { RequestContextService } from '@common/context/request-context.service';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes } from 'src/common/errors';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { POS_SALE_COMPLETED_EVENT } from '../invoicing/pos/pos-sale-completed.event';

/**
 * S7 (abono general): a POS cash sale paid with LESS than the total, flagged
 * `is_partial_payment`, creates the order OPEN (`pending_payment`) with the
 * paid amount registered and the balance pending, so `flow/pay` can settle it.
 */
describe('PaymentsService POS partial payment (abono)', () => {
  let service: PaymentsService;
  let prisma: StorePrismaService;
  let emitMock: jest.Mock;
  let settingsMock: { getSettings: jest.Mock; getStoreCurrency: jest.Mock };

  const posUser: any = { id: 1, email: 'cajero@example.com', organization_id: 1, roles: ['super_admin'] };
  const CASH_METHOD_ID = 7;
  const CARD_METHOD_ID = 8;

  const saleOrder = {
    id: 30,
    order_number: 'ORD-30',
    store_id: 1,
    state: 'created',
    delivery_type: 'direct_delivery',
    customer_id: 5,
    grand_total: 100000,
    subtotal_amount: 100000,
    discount_amount: 0,
    tax_amount: 0,
    tip_amount: 0,
    order_items: [],
    stores: { id: 1, organization_id: 55, industries: [] },
  };

  interface Harness {
    tx: any;
    order: { grand_total: number; total_paid: number; remaining_balance: number; state: string };
    paymentsCreated: any[];
    orderUpdates: any[];
    movements: any[];
  }

  const methodRow = (id: number, type: string) => ({
    id,
    display_name: type,
    system_payment_method: { type, processing_mode: 'DIRECT', display_name: type },
  });

  /** Stateful `tx`: records payments, order updates and cash movements; anything else is inert. */
  const makeHarness = (): Harness => {
    const order = { grand_total: 100000, total_paid: 0, remaining_balance: 0, state: 'created' };
    const paymentsCreated: any[] = [];
    const orderUpdates: any[] = [];
    const movements: any[] = [];
    const inert = (method: string | symbol) => jest.fn().mockResolvedValue(method === 'findMany' ? [] : null);
    const overrides: Record<string, Record<string, any>> = {
      store_payment_methods: {
        findMany: jest.fn().mockResolvedValue([methodRow(CASH_METHOD_ID, 'cash'), methodRow(CARD_METHOD_ID, 'card')]),
        findFirst: jest.fn(async ({ where }: any) =>
          methodRow(where.id, where.id === CARD_METHOD_ID ? 'card' : 'cash'),
        ),
      },
      payments: {
        create: jest.fn(async ({ data }: any) => {
          const row = {
            id: 500 + paymentsCreated.length,
            ...data,
            store_payment_method: { system_payment_method: { display_name: 'cash' } },
          };
          paymentsCreated.push(row);
          return row;
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orders: {
        findUnique: jest.fn(async () => ({
          ...saleOrder,
          grand_total: new Prisma.Decimal(order.grand_total),
          total_paid: new Prisma.Decimal(order.total_paid),
          remaining_balance: new Prisma.Decimal(order.remaining_balance),
          state: order.state,
        })),
        findFirst: jest.fn().mockResolvedValue({ service_session_id: null, currency: 'COP', tip_amount: 0 }),
        update: jest.fn(async ({ data }: any) => {
          orderUpdates.push(data);
          if (data.state) order.state = data.state;
          if (data.total_paid !== undefined) order.total_paid = data.total_paid;
          if (data.remaining_balance !== undefined) order.remaining_balance = data.remaining_balance;
          return { ...saleOrder, ...data };
        }),
      },
      cash_register_sessions: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
      cash_register_movements: {
        create: jest.fn(async ({ data }: any) => {
          movements.push(data);
          return { id: 800 + movements.length };
        }),
      },
    };
    const tx: any = new Proxy(
      { $queryRaw: jest.fn().mockResolvedValue([{ id: 9 }]) },
      {
        get: (target: any, prop) => {
          if (prop in target) return target[prop];
          if (typeof prop === 'symbol' || prop === 'then') return undefined;
          return new Proxy(overrides[prop as string] ?? {}, {
            get: (model: any, method) => model[method] ?? inert(method),
          });
        },
      },
    );
    return { tx, order, paymentsCreated, orderUpdates, movements };
  };

  const buildDto = (overrides: any = {}): any => ({
    store_id: 1,
    currency: 'COP',
    items: [],
    customer_id: 5,
    requires_payment: true,
    is_draft: false,
    delivery_type: 'direct_delivery',
    total_amount: 100000,
    ...overrides,
  });

  const cashLeg = (amount: number, extra: any = {}) => ({ store_payment_method_id: CASH_METHOD_ID, amount, ...extra });

  const arrange = (order: any = saleOrder, extra: Record<string, unknown> = {}) => {
    const harness = makeHarness();
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 55 } as any);
    (prisma as any).$transaction = jest.fn(async (cb: any) => cb(harness.tx));
    jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
      order: { ...order },
      hasSerialized: false,
      promotionsSnapshot: [],
      appliedPromotions: [],
      couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
      kitchenFire: null,
      closedSessionId: null,
      tableSessionOrderId: null,
      ...extra,
    });
    jest.spyOn(service as any, 'enforcePosDiscountApproval').mockResolvedValue({ status: 'free' });
    const updateStatus = jest.spyOn(service as any, 'updateOrderPaymentStatus');
    updateStatus.mockImplementation(async (tx: any, orderId: number, paymentState: string) => {
      await tx.orders.update({
        where: { id: orderId },
        data: { state: paymentState === 'succeeded' ? 'finished' : paymentState },
      });
    });
    const inventory = jest.spyOn(service as any, 'updateInventoryFromOrder').mockResolvedValue({ totalCost: 0 });
    return { harness, updateStatus, inventory };
  };

  const emitted = (name: string) => emitMock.mock.calls.filter((call) => call[0] === name);

  beforeEach(async () => {
    emitMock = jest.fn();
    settingsMock = {
      getSettings: jest.fn().mockResolvedValue({
        checkout: { require_customer_data: false },
        pos: { cash_register: { enabled: true } },
      }),
      getStoreCurrency: jest.fn().mockResolvedValue('COP'),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PaymentGatewayService, useValue: { processPayment: jest.fn() } },
        {
          provide: StorePrismaService,
          useValue: {
            payments: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
            store_users: { findMany: jest.fn() },
            stores: { findUnique: jest.fn() },
            coupons: { findFirst: jest.fn() },
            $transaction: jest.fn(),
          },
        },
        { provide: PaymentValidatorService, useValue: {} },
        { provide: WebhookHandlerService, useValue: {} },
        { provide: StockLevelManager, useValue: { updateStock: jest.fn(), reserveStock: jest.fn() } },
        {
          provide: TaxesService,
          useValue: {
            calculateProductTaxes: jest.fn(),
            resolveLineTotals: jest.fn((...args: Parameters<TaxesService['resolveLineTotals']>) =>
              resolveLineTotalsPure(...args),
            ),
          },
        },
        { provide: EventEmitter2, useValue: { emit: emitMock } },
        { provide: SettingsService, useValue: settingsMock },
        {
          provide: PromotionEngineService,
          useValue: { resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }) },
        },
        { provide: CouponsService, useValue: { validate: jest.fn(), registerUse: jest.fn() } },
        { provide: SessionsService, useValue: { getActiveSession: jest.fn(), assertSessionForSales: jest.fn() } },
        { provide: MovementsService, useValue: { recordSaleMovement: jest.fn() } },
        { provide: PaymentEncryptionService, useValue: { decryptConfig: jest.fn() } },
        {
          provide: InvoiceDataRequestsService,
          useValue: { createRequest: jest.fn().mockResolvedValue({ token: 'tok' }) },
        },
        { provide: WompiClientFactory, useValue: { getClient: jest.fn() } },
        { provide: WompiProcessor, useValue: {} },
        {
          provide: FiscalInvoiceThresholdService,
          useValue: { assertInvoiceNotRequired: jest.fn(), evaluate: jest.fn() },
        },
        {
          provide: OrderStockCommitService,
          useValue: { commitOrderDelivery: jest.fn().mockResolvedValue({ totalCost: 0, committedItemCount: 0 }) },
        },
        { provide: SellableStockAllocator, useValue: { allocateForOrderItem: jest.fn(), allocateForLine: jest.fn() } },
        {
          provide: StockValidatorService,
          useValue: {
            assertLinesAvailable: jest.fn().mockResolvedValue([]),
            assertIngredientsAvailable: jest.fn().mockResolvedValue(undefined),
            resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false, allowIngredientOveruse: true }),
          },
        },
        { provide: PriceResolverService, useValue: { resolveEffectivePrice: jest.fn() } },
        {
          provide: WithholdingFlowService,
          useValue: {
            applyToOrder: jest.fn(),
            resolveSuffered: jest.fn().mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
            resolveSufferedByOperation: jest
              .fn()
              .mockResolvedValue({ lines: [], uvt_value_used: 0, counterparty_type: null }),
            persistWithholdingLines: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: KitchenFireService, useValue: { fireOrder: jest.fn() } },
        {
          provide: TableSessionsService,
          useValue: { emitSessionClosed: jest.fn(), projectOrderPaymentToTableSession: jest.fn() },
        },
        { provide: SerialNumberEnforcementService, useValue: { assertSerialsForSale: jest.fn() } },
        { provide: InventorySerialNumbersService, useValue: { consumeForOrder: jest.fn() } },
        {
          provide: AuditService,
          useValue: { logCustom: jest.fn(), logCreate: jest.fn(), logUpdate: jest.fn(), logDelete: jest.fn(), log: jest.fn() },
        },
        { provide: OrderHistoryService, useValue: { record: jest.fn().mockResolvedValue(null) } },
      ],
    }).compile();

    service = module.get(PaymentsService);
    prisma = module.get(StorePrismaService);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('abono accepted (is_partial_payment=true, 0 < paid < total)', () => {
    it('multi-tender: leaves the order pending_payment with total_paid and remaining_balance, one succeeded payment per leg', async () => {
      const { harness } = arrange();

      const result: any = await service.processPosPayment(
        buildDto({
          is_partial_payment: true,
          payments: [cashLeg(30000, { amount_received: 50000 }), { store_payment_method_id: CARD_METHOD_ID, amount: 10000 }],
        }),
        posUser,
      );

      expect(harness.paymentsCreated.map((p) => [p.amount, p.state])).toEqual([
        [30000, 'succeeded'],
        [10000, 'succeeded'],
      ]);
      expect(harness.order.state).toBe('pending_payment');
      expect(harness.order.total_paid).toBe(40000);
      expect(harness.order.remaining_balance).toBe(60000);
      expect(result.order.status).toBe('pending_payment');
      expect(result.order.total_paid).toBe('40000');
      expect(result.order.remaining_balance).toBe('60000');
      expect(result.order.is_partial).toBe(true);
    });

    it('scalar: amount_received is the paid amount (no change, payment row for the paid amount only)', async () => {
      const { harness } = arrange();

      await service.processPosPayment(
        buildDto({ is_partial_payment: true, store_payment_method_id: CASH_METHOD_ID, amount_received: 25000 }),
        posUser,
      );

      expect(harness.paymentsCreated).toHaveLength(1);
      expect(harness.paymentsCreated[0]).toMatchObject({ amount: 25000, state: 'succeeded' });
      expect(harness.paymentsCreated[0].gateway_response.change).toBe(0);
      expect(harness.order.total_paid).toBe(25000);
      expect(harness.order.remaining_balance).toBe(75000);
      expect(harness.order.state).toBe('pending_payment');
    });

    it('registers the cash-register movement for the cash portion exactly like a normal POS payment', async () => {
      const { harness } = arrange();

      await service.processPosPayment(
        buildDto({ is_partial_payment: true, payments: [cashLeg(40000)] }),
        posUser,
      );

      expect(harness.movements).toEqual([
        expect.objectContaining({
          session_id: 9,
          type: 'sale',
          amount: 40000,
          payment_method: 'cash',
          order_id: saleOrder.id,
        }),
      ]);
    });

    it('does not auto-emit the electronic invoice, does not commit stock and does not announce the order as paid', async () => {
      const { inventory } = arrange();

      await service.processPosPayment(buildDto({ is_partial_payment: true, payments: [cashLeg(40000)] }), posUser);

      expect(emitted(POS_SALE_COMPLETED_EVENT)).toHaveLength(0);
      expect(inventory).not.toHaveBeenCalled();
      expect(emitted('order.paid')).toHaveLength(0);
      expect(emitted('order.completed')).toHaveLength(0);
      // the money did enter: payment.received carries only the paid portion
      expect(emitted('payment.received')).toEqual([
        ['payment.received', expect.objectContaining({ order_id: saleOrder.id, amount: 40000 })],
      ]);
    });

    it('passes the paid amount (cents) to the booking deposit rule so a reservation deposit counts', async () => {
      const tx = { store_payment_methods: { findFirst: jest.fn() } };

      const paidNow = await (service as any).posSalePaidNow(
        tx,
        buildDto({ is_partial_payment: true, payments: [cashLeg(30000), { store_payment_method_id: CARD_METHOD_ID, amount: 10000 }] }),
      );

      expect(paidNow).toBe(4000000);
    });

    it('keeps a deposit that is under the station minimum visible: paidNow is the partial amount, never "full"', async () => {
      const tx = { store_payment_methods: { findFirst: jest.fn() } };

      const paidNow = await (service as any).posSalePaidNow(
        tx,
        buildDto({ is_partial_payment: true, payments: [cashLeg(15000)] }),
      );

      expect(paidNow).toBe(1500000);
    });
  });

  describe('rejections', () => {
    it('is_partial_payment on a credit sale (requires_payment=false) is rejected with the new code', async () => {
      arrange();
      await expect(
        service.processPosPayment(buildDto({ is_partial_payment: true, requires_payment: false }), posUser),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.POS_PARTIAL_NOT_ALLOWED_001.code });
    });

    it('is_partial_payment on a draft is rejected with the new code', async () => {
      arrange();
      await expect(
        service.processPosPayment(buildDto({ is_partial_payment: true, is_draft: true, requires_payment: false }), posUser),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.POS_PARTIAL_NOT_ALLOWED_001.code });
    });

    it('is_partial_payment with a paid amount of 0 is rejected and writes nothing', async () => {
      const { harness } = arrange();
      await expect(
        service.processPosPayment(
          buildDto({ is_partial_payment: true, store_payment_method_id: CASH_METHOD_ID, amount_received: 0 }),
          posUser,
        ),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.POS_PARTIAL_AMOUNT_001.code });
      expect(harness.paymentsCreated).toHaveLength(0);
    });

    it('is_partial_payment with no paid amount at all (scalar without amount_received) is rejected', async () => {
      arrange();
      await expect(
        service.processPosPayment(
          buildDto({ is_partial_payment: true, store_payment_method_id: CASH_METHOD_ID }),
          posUser,
        ),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.POS_PARTIAL_AMOUNT_001.code });
    });

    it('is_partial_payment on a table bill is rejected (the session closes only when fully paid)', async () => {
      const { harness } = arrange(saleOrder, { tableSessionOrderId: saleOrder.id });
      await expect(
        service.processPosPayment(buildDto({ is_partial_payment: true, payments: [cashLeg(40000)] }), posUser),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.POS_PARTIAL_NOT_ALLOWED_001.code });
      expect(harness.paymentsCreated).toHaveLength(0);
    });
  });

  describe('zero regression', () => {
    it('without the flag, a multi-tender underpayment is rejected exactly as before (PAY_MULTI_TENDER_SUM_MISMATCH)', async () => {
      const { harness } = arrange();
      await expect(
        service.processPosPayment(buildDto({ payments: [cashLeg(40000)] }), posUser),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.PAY_MULTI_TENDER_SUM_MISMATCH.code });
      expect(harness.paymentsCreated).toHaveLength(0);
    });

    it('without the flag, a scalar cash underpayment is rejected exactly as before', async () => {
      arrange();
      await expect(
        service.processPosPayment(
          buildDto({ store_payment_method_id: CASH_METHOD_ID, amount_received: 40000 }),
          posUser,
        ),
      ).rejects.toThrow(new BadRequestException('El monto recibido no puede ser menor al total de la orden.'));
    });

    it('with the flag but paid >= total it is a normal full payment (order paid, stock committed, invoice emitted)', async () => {
      const { harness, inventory } = arrange();

      const result: any = await service.processPosPayment(
        buildDto({ is_partial_payment: true, payments: [cashLeg(100000)] }),
        posUser,
      );

      expect(harness.paymentsCreated.map((p) => p.amount)).toEqual([100000]);
      expect(harness.order.total_paid).toBe(100000);
      expect(harness.order.remaining_balance).toBe(0);
      expect(harness.order.state).toBe('finished');
      expect(inventory).toHaveBeenCalledTimes(1);
      expect(emitted(POS_SALE_COMPLETED_EVENT)).toHaveLength(1);
      expect(emitted('order.paid')).toHaveLength(1);
      expect(result.order.is_partial).toBeUndefined();
    });

    it('a normal full payment without the flag is unchanged', async () => {
      const { harness, inventory } = arrange();

      await service.processPosPayment(buildDto({ payments: [cashLeg(100000)] }), posUser);

      expect(harness.order.state).toBe('finished');
      expect(inventory).toHaveBeenCalledTimes(1);
      expect(emitted(POS_SALE_COMPLETED_EVENT)).toHaveLength(1);
    });
  });
});
