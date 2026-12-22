import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RefundFlowService } from './refund-flow.service';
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
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { buildOrder, buildOrderItem } from 'src/testing/money-fixtures';

/**
 * QUI-576 (regla A, P3-1 de la ronda 3) — cancelar una venta POS de contado
 * cobrada en efectivo a un cliente agente retenedor, de punta a punta:
 *
 *   `cancelOrder` → `recordCancellationCashRefund(…, neto, retención)`
 *   → `RefundCalculationService.calculateCancellationCashRefund` (real)
 *   → `refund.completed` (real) → `AutoEntryService.onRefundCompleted` (real).
 *
 * Los argumentos con que `cancelOrder` llama a `recordCancellationCashRefund`
 * los fija `order-flow.service.spec.ts` («cancelación con retención…»); aquí
 * entran tal cual y se sigue el dinero hasta el asiento.
 *
 * Venta: 100.000 (84.033,61 + IVA 15.966,39). El cliente retuvo 2.689,09
 * (retefuente 2.100,85 + reteica 588,24) y pagó 97.310,91 en efectivo.
 */
describe('Cancelación de una venta POS con retención sufrida — cableado hasta el asiento', () => {
  const ORDER_ID = 9101;
  const CASH_PAYMENT_ID = 6101;
  const NET = new Prisma.Decimal('97310.91');
  const WITHHELD = new Prisma.Decimal('2689.09');

  const MAPPINGS: Record<string, string> = {
    'refund.completed.revenue': '417501',
    'refund.completed.vat_payable': '240802',
    'refund.completed.cash': '110505',
    'withholding.suffered.retefuente_receivable': '135515',
    'withholding.suffered.reteica_receivable': '135518',
    // Cuentas del RETENEDOR: la sufrida nunca debe usarlas.
    'withholding.practiced.retefuente_payable': '236525',
    'withholding.practiced.reteica_payable': '236801',
  };

  const sourceOrder = () =>
    buildOrder({
      id: ORDER_ID,
      state: 'finished',
      subtotal_amount: new Prisma.Decimal('84033.61'),
      grand_total: new Prisma.Decimal(100000),
      tax_amount: new Prisma.Decimal(0),
      payments: [{ id: CASH_PAYMENT_ID, amount: NET, withheld_amount: WITHHELD }],
      refunds: [],
      order_items: [
        buildOrderItem({
          id: 1,
          product_name: 'P1',
          quantity: 1,
          unit_price: new Prisma.Decimal(100000),
          total_price: new Prisma.Decimal(100000),
          tax_rate: new Prisma.Decimal(0),
          tax_amount_item: new Prisma.Decimal(0),
          order_item_taxes: [],
        }),
      ],
    });

  const tx = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
    withholding_calculations: { findMany: jest.fn() },
    refunds: { findMany: jest.fn(), create: jest.fn() },
  };
  const prisma = {
    stores: { findUnique: jest.fn() },
    order_events: { findMany: jest.fn().mockResolvedValue([]) },
    order_items: { findMany: jest.fn() },
  };

  let refundFlow: RefundFlowService;
  let eventEmitter: { emit: jest.Mock };

  beforeEach(async () => {
    jest.clearAllMocks();
    tx.orders.findFirst.mockResolvedValue(sourceOrder());
    tx.accounts_receivable.findMany.mockResolvedValue([]);
    tx.refunds.findMany.mockResolvedValue([]);
    tx.refunds.create.mockImplementation(async ({ data }: any) => ({ id: 880, ...data }));
    tx.withholding_calculations.findMany.mockResolvedValue([
      {
        concept_id: 11,
        withholding_type: 'retefuente',
        base_amount: new Prisma.Decimal(84034),
        withholding_rate: new Prisma.Decimal('0.025'),
        withholding_amount: new Prisma.Decimal('2100.85'),
        concept: { code: 'RETCOMP-025' },
      },
      {
        concept_id: 12,
        withholding_type: 'reteica',
        base_amount: new Prisma.Decimal(84034),
        withholding_rate: new Prisma.Decimal('0.007'),
        withholding_amount: new Prisma.Decimal('588.24'),
        concept: { code: 'RETEICABOG-966' },
      },
    ]);
    prisma.stores.findUnique.mockResolvedValue({ organization_id: 6 });
    prisma.order_items.findMany.mockResolvedValue([
      { order_item_taxes: [{ tax_type: 'iva', tax_amount: new Prisma.Decimal('15966.39') }] },
    ]);
    eventEmitter = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RefundFlowService,
        { provide: EventEmitter2, useValue: eventEmitter },
        {
          provide: RefundCalculationService,
          useValue: new RefundCalculationService(prisma as unknown as StorePrismaService),
        },
        { provide: StorePrismaService, useValue: prisma },
        { provide: RequestContextService, useValue: { getUserId: () => 1 } },
        { provide: StockLevelManager, useValue: {} },
        { provide: SettingsService, useValue: {} },
        { provide: SessionsService, useValue: {} },
        { provide: MovementsService, useValue: {} },
        { provide: SerialNumberEnforcementService, useValue: {} },
        { provide: InventorySerialNumbersService, useValue: {} },
        { provide: WalletService, useValue: {} },
        { provide: WalletBalanceService, useValue: {} },
        { provide: PaymentGatewayService, useValue: {} },
        { provide: ManualRefundDeliveryService, useValue: {} },
      ],
    }).compile();
    refundFlow = module.get(RefundFlowService);
  });

  const buildAutoEntry = () => {
    const accountingPrisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue({
        accounting_entries: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        invoices: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
        order_events: { findFirst: jest.fn().mockResolvedValue(null) },
        refunds: { findMany: jest.fn().mockResolvedValue([]) },
        return_orders: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key] ? { account_code: MAPPINGS[key], source: 'default' } : null,
      ),
    };
    const service = new AutoEntryService(
      accountingPrisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, create };
  };

  const cents = (n: number) => Math.round(Number(n) * 100);

  it('sale el neto de caja, se reversa toda la 1355xx y el asiento cuadra al centavo sin 2365/2367/2368', async () => {
    const order = {
      id: ORDER_ID,
      store_id: 10,
      stores: { organization_id: 6 },
      currency: 'COP',
      grand_total: new Prisma.Decimal(100000),
      tax_amount: new Prisma.Decimal('15966.39'),
      shipping_cost: new Prisma.Decimal(0),
      shipping_tax_amount: new Prisma.Decimal(0),
      shipping_tax_type: null,
      tip_amount: new Prisma.Decimal(0),
      payments: [{ id: CASH_PAYMENT_ID, state: 'succeeded' }],
    };

    // Mismos argumentos que arma `cancelOrder` (`cashReversal.amount`,
    // `cashReversal.withheld`).
    const result = await refundFlow.recordCancellationCashRefund(
      tx as any, order, [CASH_PAYMENT_ID], NET, 'El cliente desistió', WITHHELD,
    );

    // Documental = lo saldado; la reversa queda persistida entera.
    const created = tx.refunds.create.mock.calls[0][0].data;
    expect(new Prisma.Decimal(created.amount).toFixed(2)).toBe('100000.00');
    expect(new Prisma.Decimal(created.withholding_reversed).toFixed(2)).toBe('2689.09');
    expect(result.breakdown.cash.toFixed(2)).toBe('97310.91');

    await refundFlow.emitCancellationCashRefund(order, result);
    const [eventName, payload] = eventEmitter.emit.mock.calls[0];
    expect(eventName).toBe('refund.completed');
    // De caja sale el NETO.
    expect(payload.amount).toBe(97310.91);
    expect(payload.is_full_refund).toBe(true);
    expect(payload.withholding_reversal.map((l: any) => [l.account_role, l.amount])).toEqual([
      ['withholding.suffered.retefuente_receivable', 2100.85],
      ['withholding.suffered.reteica_receivable', 588.24],
    ]);

    const { service: autoEntry, create } = buildAutoEntry();
    await autoEntry.onRefundCompleted(payload);

    expect(create).toHaveBeenCalledTimes(1);
    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    const debit = lines.reduce((s: number, l: any) => s + cents(l.debit_amount), 0);
    const credit = lines.reduce((s: number, l: any) => s + cents(l.credit_amount), 0);
    const creditTo = (code: string) =>
      lines.filter((l: any) => l.account_code === code).reduce((s: number, l: any) => s + cents(l.credit_amount), 0);

    // Cuadra al centavo contra el bruto de la venta.
    expect(debit).toBe(credit);
    expect(debit).toBe(cents(100000));
    // Caja: el neto. 1355xx: lo que la venta debitó, completo (saldo cero).
    expect(creditTo('110505')).toBe(cents(97310.91));
    expect(creditTo('135515')).toBe(cents(2100.85));
    expect(creditTo('135518')).toBe(cents(588.24));
    // La retención sufrida nunca toca cuentas del retenedor.
    expect(lines.some((l: any) => /^(2365|2367|2368)/.test(String(l.account_code)))).toBe(false);
  });
});
