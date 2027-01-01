import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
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

/**
 * QUI-1160 (PR #1683 P1-2): a POS sale with nothing of value (a «Sin costo»
 * service at $0, no discount) finishes without a payment method and leaves no
 * $0 `payments` row. A 100 % coupon and a table bill keep asking for a method.
 */
describe('PaymentsService POS sale with nothing to charge (QUI-1160)', () => {
  let service: PaymentsService;
  let prisma: StorePrismaService;
  let emitMock: jest.Mock;

  const posUser: any = { id: 1, email: 'cajero@example.com', organization_id: 1, roles: ['super_admin'] };

  const freeOrder = {
    id: 20,
    order_number: 'ORD-20',
    store_id: 1,
    state: 'created',
    delivery_type: 'direct_delivery',
    customer_id: null,
    grand_total: 0,
    subtotal_amount: 0,
    discount_amount: 0,
    tax_amount: 0,
    tip_amount: 0,
    order_items: [],
    stores: { id: 1, organization_id: 55, industries: [] },
  };

  // Permissive `tx`: any `tx.<model>.<method>()` resolves to an inert empty value.
  const makeTx = (): any =>
    new Proxy(
      {},
      {
        get: () =>
          new Proxy(
            {},
            { get: (_t, method) => jest.fn().mockResolvedValue(method === 'findMany' ? [] : null) },
          ),
      },
    );

  const buildDto = (overrides: any = {}): any => ({
    store_id: 1,
    currency: 'COP',
    items: [],
    payments: [],
    customer_id: null,
    requires_payment: true,
    is_draft: false,
    delivery_type: 'direct_delivery',
    ...overrides,
  });

  const arrange = (order: any, extra: Record<string, unknown> = {}) => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 55 } as any);
    (prisma as any).$transaction = jest.fn(async (cb: any) => cb(makeTx()));
    jest.spyOn(service as any, 'createOrUpdateOrderFromPos').mockResolvedValue({
      order,
      hasSerialized: false,
      promotionsSnapshot: [],
      appliedPromotions: [],
      couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
      kitchenFire: null,
      closedSessionId: null,
      tableSessionOrderId: null,
      ...extra,
    });
    // A discount flow is not under test: no approval is required.
    jest.spyOn(service as any, 'enforcePosDiscountApproval').mockResolvedValue({ status: 'free' });
    const updateStatus = jest.spyOn(service as any, 'updateOrderPaymentStatus').mockResolvedValue(undefined);
    const chargeTx = jest.spyOn(service as any, 'processPosPaymentTransaction');
    const inventory = jest
      .spyOn(service as any, 'updateInventoryFromOrder')
      .mockResolvedValue({ totalCost: 0 });
    return { updateStatus, chargeTx, inventory };
  };

  const emitted = (name: string) => emitMock.mock.calls.filter((call) => call[0] === name);

  beforeEach(async () => {
    emitMock = jest.fn();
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
        {
          provide: SettingsService,
          useValue: {
            getSettings: jest.fn().mockResolvedValue({ checkout: { require_customer_data: false } }),
            getStoreCurrency: jest.fn().mockResolvedValue('COP'),
          },
        },
        {
          provide: PromotionEngineService,
          useValue: { resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }) },
        },
        { provide: CouponsService, useValue: { validate: jest.fn(), registerUse: jest.fn() } },
        { provide: SessionsService, useValue: { getActiveSession: jest.fn(), assertSessionForSales: jest.fn() } },
        { provide: MovementsService, useValue: { recordSaleMovement: jest.fn() } },
        { provide: PaymentEncryptionService, useValue: { decryptConfig: jest.fn() } },
        { provide: InvoiceDataRequestsService, useValue: { createRequestIfBillable: jest.fn() } },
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

  it('finishes a $0 sale with no method: no payment row, order paid in full, no income event', async () => {
    const { updateStatus, chargeTx } = arrange(freeOrder);

    const result: any = await service.processPosPayment(buildDto(), posUser);

    expect(chargeTx).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(
      expect.anything(),
      freeOrder.id,
      'succeeded',
      false,
      false,
      expect.objectContaining({ fromState: 'created', storeId: 1 }),
    );
    expect(emitted('payment.received')).toHaveLength(0);
    expect(result.order.payment_status).toBe('succeeded');
  });

  it('an anonymous $0 sale with nothing to charge creates no invoice-data request (no $0 e-invoice link)', async () => {
    arrange(freeOrder);
    const createRequest = (service as any).invoiceDataRequestsService.createRequestIfBillable as jest.Mock;

    const result: any = await service.processPosPayment(buildDto(), posUser);

    expect(result.success).toBe(true);
    expect(createRequest).not.toHaveBeenCalled();
    expect(result.order.invoice_data_token).toBeUndefined();
  });

  it('an anonymous sale that goes through a method still creates the invoice-data request (previous behavior)', async () => {
    const couponOrder = { ...freeOrder, subtotal_amount: 100000, discount_amount: 100000 };
    arrange(couponOrder);
    jest
      .spyOn(service as any, 'resolvePosPaymentRoute')
      .mockResolvedValue({ isDigitalPayment: false, isOnDelivery: false });
    jest
      .spyOn(service as any, 'processPosPaymentTransaction')
      .mockResolvedValue({ id: 99, state: 'succeeded', amount: 0 });
    const createRequest = (service as any).invoiceDataRequestsService.createRequestIfBillable as jest.Mock;
    createRequest.mockResolvedValue({ token: 'tok-1' });

    const result: any = await service.processPosPayment(buildDto({ store_payment_method_id: 7 }), posUser);

    expect(createRequest).toHaveBeenCalledWith(1, couponOrder.id);
    expect(result.order.invoice_data_token).toBe('tok-1');
  });

  it('QUI-1528: a sale with nothing to invoice finishes without an invoice-data link', async () => {
    arrange({ ...freeOrder, subtotal_amount: 12000, discount_amount: 12000 });
    jest
      .spyOn(service as any, 'resolvePosPaymentRoute')
      .mockResolvedValue({ isDigitalPayment: false, isOnDelivery: false });
    jest
      .spyOn(service as any, 'processPosPaymentTransaction')
      .mockResolvedValue({ id: 99, state: 'succeeded', amount: 0 });
    const createRequest = (service as any).invoiceDataRequestsService.createRequestIfBillable as jest.Mock;
    createRequest.mockResolvedValue(null);

    const result: any = await service.processPosPayment(buildDto({ store_payment_method_id: 7 }), posUser);

    expect(result.success).toBe(true);
    expect(createRequest).toHaveBeenCalledTimes(1);
    expect(result.order).not.toHaveProperty('invoice_data_token');
  });

  it('a $0 sale with stock still books its cost (COGS), without income', async () => {
    const { inventory } = arrange(freeOrder);
    inventory.mockResolvedValue({ totalCost: 5000 });

    await service.processPosPayment(buildDto(), posUser);

    expect(emitted('order.completed')).toEqual([
      ['order.completed', expect.objectContaining({ order_id: freeOrder.id, total_cost: 5000, store_id: 1 })],
    ]);
    expect(emitted('payment.received')).toHaveLength(0);
  });

  it('a 100 % coupon ($0 total with subtotal and discount) still asks for a method', async () => {
    const { updateStatus } = arrange({ ...freeOrder, subtotal_amount: 100000, discount_amount: 100000 });

    await expect(service.processPosPayment(buildDto(), posUser)).rejects.toMatchObject({
      errorCode: ErrorCodes.PAY_METHOD_DISABLED_001.code,
    });
    expect(updateStatus).not.toHaveBeenCalled();
  });

  describe('QUI-1528: a $12.000 coupon covers a $12.000 sale', () => {
    const covered = { ...freeOrder, subtotal_amount: 12000, discount_amount: 12000 };

    const charge = async (order: any) => {
      const mocks = arrange(order);
      jest
        .spyOn(service as any, 'resolvePosPaymentRoute')
        .mockResolvedValue({ isDigitalPayment: false, isOnDelivery: false });
      mocks.chargeTx.mockResolvedValue({ id: 99, state: 'succeeded', amount: order.grand_total });
      // «Esperar la confirmación» with the sale charged by transfer.
      ((service as any).settingsService.getSettings as jest.Mock).mockResolvedValue({
        checkout: { require_customer_data: false },
        transfer_verification: { on_charge: 'wait' },
      });
      const transfer = jest.spyOn(service as any, 'chargesOneTransfer').mockResolvedValue(true);
      const result: any = await service.processPosPayment(buildDto({ store_payment_method_id: 7 }), posUser);
      return { ...mocks, transfer, result };
    };

    it('records its $0 payment and closes the sale, without waiting for a transfer', async () => {
      const { chargeTx, updateStatus, transfer, result } = await charge(covered);

      expect(result.success).toBe(true);
      expect(chargeTx).toHaveBeenCalledTimes(1);
      expect(transfer).not.toHaveBeenCalled();
      expect(updateStatus.mock.calls[0].slice(1, 3)).toEqual([covered.id, 'succeeded']);
    });

    it('a partial coupon paid by transfer still waits for its confirmation', async () => {
      const { transfer } = await charge({ ...covered, subtotal_amount: 20000, grand_total: 8000 });

      expect(transfer).toHaveBeenCalledTimes(1);
    });
  });

  it('a $0 table bill still asks for a method (its session closes through the payment)', async () => {
    const { updateStatus } = arrange(freeOrder, { tableSessionOrderId: freeOrder.id });

    await expect(service.processPosPayment(buildDto(), posUser)).rejects.toMatchObject({
      errorCode: ErrorCodes.PAY_METHOD_DISABLED_001.code,
    });
    expect(updateStatus).not.toHaveBeenCalled();
  });

  describe('hotfix prod 9-dic: «Reservar y cobrar $0» de una reserva con anticipo de estación', () => {
    const depositEvent = { store_id: 1, deposit_id: 64, amount: 500000, payment_method_type: 'cash', customer_id: 9, booking_id: 273, session_id: null, user_id: 1 };
    const arrangeBookingSale = (events: unknown[]) => {
      const mocks = arrange(freeOrder, { lineBookingIds: [273] });
      (service as any).createOrUpdateOrderFromPos.mockImplementation(
        async (_tx: unknown, _dto: unknown, _user: unknown, lineDepositEvents: unknown[]) => {
          lineDepositEvents.push(...events);
          return {
            order: freeOrder, hasSerialized: false, promotionsSnapshot: [], appliedPromotions: [],
            couponInfo: { coupon_id: null, coupon_code: null, discount_amount: 0 },
            kitchenFire: null, closedSessionId: null, tableSessionOrderId: null, lineBookingIds: [273],
          };
        },
      );
      const lineBookings = {
        attachSaleDepositsInTx: jest.fn().mockResolvedValue(undefined),
        announceCreated: jest.fn().mockResolvedValue(undefined),
        announceDeposits: jest.fn().mockResolvedValue(undefined),
      };
      (service as any).orderLineBookings = lineBookings;
      return { ...mocks, lineBookings };
    };

    it('the deposit received with the sale becomes a payment of the sale order, after the sale is settled', async () => {
      const { updateStatus, lineBookings } = arrangeBookingSale([depositEvent]);

      const result: any = await service.processPosPayment(buildDto(), posUser);

      expect(result.success).toBe(true);
      expect(lineBookings.attachSaleDepositsInTx).toHaveBeenCalledTimes(1);
      expect(lineBookings.attachSaleDepositsInTx).toHaveBeenCalledWith(expect.anything(), {
        storeId: 1,
        orderId: freeOrder.id,
        events: [depositEvent],
        userId: posUser.id,
      });
      // The sale's own state path runs first: the deposit never changes what the sale charges.
      expect(lineBookings.attachSaleDepositsInTx.mock.invocationCallOrder[0]).toBeGreaterThan(
        updateStatus.mock.invocationCallOrder[0],
      );
      expect(lineBookings.announceDeposits).toHaveBeenCalledWith([depositEvent]);
    });

    it('r2: a draft never gets the deposit as a payment', async () => {
      const { lineBookings } = arrangeBookingSale([depositEvent]);

      const outcome: any = await service
        .processPosPayment(buildDto({ is_draft: true, requires_payment: false }), posUser)
        .catch((error: unknown) => ({ error }));

      expect(outcome?.error).toBeUndefined();
      expect(lineBookings.attachSaleDepositsInTx).not.toHaveBeenCalled();
    });

    it('regression: a booking sale without a station deposit attaches nothing', async () => {
      const { lineBookings } = arrangeBookingSale([]);

      await service.processPosPayment(buildDto(), posUser);

      expect(lineBookings.attachSaleDepositsInTx).not.toHaveBeenCalled();
    });
  });

  it('a $0 sale with a chosen method keeps the method path (previous behavior)', async () => {
    arrange(freeOrder);
    const route = jest
      .spyOn(service as any, 'resolvePosPaymentRoute')
      .mockRejectedValue(new Error('method path'));

    await expect(
      service.processPosPayment(buildDto({ store_payment_method_id: 7 }), posUser),
    ).rejects.toThrow('method path');
    expect(route).toHaveBeenCalled();
  });
});
