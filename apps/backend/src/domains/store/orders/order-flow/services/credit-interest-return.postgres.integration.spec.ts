import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../../../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  ManualRefundDeliveryService,
} from '../../../accounting/auto-entries/manual-refund-delivery.service';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { ArEventsListener } from '../../../accounts-receivable/listeners/ar-events.listener';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { PaymentsService } from '../../../payments/payments.service';
import { RecipesService } from '../../../recipes/recipes.service';
import { OrderHistoryService } from '../../order-history/order-history.service';
import {
  computeOrderPendingBalance,
  orderBalanceDue,
  pendingBalanceOrderWhere,
} from '../../shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../shared/refund-cancelled-lines.util';
import type { CreateReturnDecisionDto } from '../dto/return-decision.dto';
import { OrderFlowService } from '../order-flow.service';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { RefundMethodsService } from './refund-methods.service';
import { ReturnDecisionService } from './return-decision.service';
import { ReturnedMoneyService } from './returned-money.service';

jest.mock('../../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/**
 * QUI-1398 — como cajero, cuando un cliente devuelve productos de una venta a crédito
 * con intereses, quiero elegir qué pasa con los que aún debe y con los que ya pagó, para
 * que el cliente, la Cartera, el dinero y la contabilidad digan lo mismo.
 *
 * Venta de $1.000.000 (4 productos de $250.000) más $100.000 de intereses en cuotas
 * reales. Son reales las cuotas, la Cartera, la devolución y los asientos; la caja se
 * simula.
 */
describeDestructiveE2E('Intereses al devolver una venta a crédito (QUI-1398, Postgres real)', () => {
  jest.setTimeout(120_000);
  const UNIT = 250_000;
  const SALE = 1_000_000;
  const INTEREST = 100_000;
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const user = { id: 0 };
  let organizationId: number;
  let storeId: number;
  let locationId: number;
  let customerId: number;
  let cashId: number;
  let sequence = 0;
  let incomeCode: string;
  let receivableCode: string;

  const events = new EventEmitter2();
  let running: Promise<unknown>[] = [];
  const settle = async () => {
    while (running.length) await Promise.all(running.splice(0));
  };
  const scope = new OperatingScopeService(prisma);
  const fiscalScope = new FiscalScopeService(prisma);
  const gate = new FiscalGateService(
    new FiscalStatusResolverService(globalPrisma, fiscalScope),
    globalPrisma,
  );
  const mapping = new AccountMappingService(
    prisma,
    { get: async () => undefined, set: async () => undefined, del: async () => undefined } as any,
    { keys: async () => [], del: async () => 0 } as any,
    fiscalScope,
  );
  const failures = new AccountingEntryFailureService(prisma, { add: async () => undefined } as any);
  const autoEntry = new AutoEntryService(prisma, mapping, fiscalScope, gate, failures);
  const books = new AccountingEventsListener(autoEntry, mapping, gate, {} as any, failures);

  const sessions = {
    assertSessionForSales: async () => undefined,
    getActiveSession: async () => null,
  } as any;
  const movements = {
    resolveSaleActor: async () => null,
    resolveCompensationSessionId: async () => null,
    recordModuleCashMovement: async () => undefined,
    recordRefundCashMovementDurable: async () => undefined,
    recordRefundMovement: async () => undefined,
    recordNonCashRefundMovement: async () => undefined,
  } as any;
  const receivables = new AccountsReceivableService(prisma, events, movements, sessions);
  const cartera = new ArEventsListener(receivables, prisma);

  events.on('credit_sale.created', (e) => running.push(cartera.handleCreditSaleCreated(e)));
  events.on('credit_sale.created', (e) => running.push(books.handleCreditSaleCreated(e)));
  events.on('installment_payment.received', (e) =>
    running.push(cartera.handleInstallmentPaymentReceived(e)));
  events.on('installment_payment.received', (e) =>
    running.push(books.handleInstallmentPaymentReceived(e)));
  events.on('ar.payment_registered', (e) => running.push(books.handleArPaymentRegistered(e)));
  events.on('refund.completed', (e) => running.push(books.handleRefundCompleted(e)));

  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: jest.fn() } as any,
    scope,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
  );
  const allocator = new SellableStockAllocator(prisma);
  const serials = new InventorySerialNumbersService(prisma);
  const serialRules = new SerialNumberEnforcementService(prisma, serials);
  const validator = new StockValidatorService(prisma, stock, allocator);
  const commit = new OrderStockCommitService(
    prisma, stock, allocator, serialRules, serials, new RecipesService(prisma, {} as any), validator,
  );
  const history = new OrderHistoryService(prisma);
  const delivery = new ManualRefundDeliveryService(prisma, autoEntry, failures, gate);
  const wallet = { creditForRefund: jest.fn(async (..._args: any[]) => undefined) };
  const settingsService = { getSettings: async () => ({}) } as any;
  const refundFlow = new RefundFlowService(
    prisma, events, new RefundCalculationService(prisma), stock, settingsService, sessions,
    movements, serialRules, serials, wallet as any, {} as any, {} as any, delivery,
    undefined, undefined, undefined, history,
  );
  const returns = new ReturnDecisionService(
    prisma,
    refundFlow,
    new ReturnedMoneyService(
      prisma, refundFlow, new RefundMethodsService(prisma), sessions, history, delivery, events,
      { get: () => null } as any,
    ),
    commit, stock, allocator, validator, serialRules, serials, history, events,
  );
  const payments = Object.assign(Object.create(PaymentsService.prototype), { prisma }) as any;
  const orderFlow = new OrderFlowService(
    prisma, events, settingsService, sessions, movements, stock, {} as any, commit as any,
    { logCustom: async () => undefined } as any, undefined, undefined, undefined, refundFlow,
  );

  const as = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: storeId, organization_id: organizationId, user_id: user.id,
        is_super_admin: false, is_owner: true, permissions: [],
      } as never,
      fn,
    );

  interface Sale { id: number; items: number[]; ar_id: number }
  interface SaleOptions { rate?: number; credit_type?: 'installments' | 'free'; prices?: number[] }

  /** Venta a crédito entregada, por el mismo camino del POS: cuotas, Cartera y asientos. */
  async function sell(options: SaleOptions = {}): Promise<Sale> {
    const prices = options.prices ?? [UNIT, UNIT, UNIT, UNIT];
    const total = prices.reduce((sum, price) => sum + price, 0);
    const tag = `${run}-${++sequence}`;
    const product = await db.products.create({
      data: {
        store_id: storeId, name: `Producto ${tag}`, slug: `p-${tag}`, base_price: UNIT,
        cost_price: 1000, track_inventory: true, stock_quantity: 20,
        stock_levels: {
          create: {
            location_id: locationId, quantity_on_hand: 20, quantity_available: 20, cost_per_unit: 1000,
          },
        },
      } as any,
    });
    const order = await db.orders.create({
      data: {
        store_id: storeId, order_number: `C-${tag}`, customer_id: customerId, state: 'processing',
        channel: 'pos', payment_form: '2', subtotal_amount: total, grand_total: total,
        order_items: {
          create: prices.map((price) => ({
            product_id: product.id, product_name: 'Producto', quantity: 1, unit_price: price,
            total_price: price,
          })),
        },
      } as any,
      include: { order_items: { orderBy: { id: 'asc' } } },
    });
    const credit_type = options.credit_type ?? 'installments';
    // 30 % anual en cuatro meses: 10 % de la venta. El crédito libre cobra la tasa completa.
    const interest_rate = options.rate ?? (credit_type === 'free' ? 0.1 : 0.3);
    await as(() =>
      payments.createOrderInstallments(
        {
          credit_type,
          installment_terms: {
            num_installments: 4, frequency: 'monthly', first_installment_date: '2030-01-15',
            interest_rate, interest_type: 'simple',
          },
        },
        { id: order.id, total_amount: total },
        { db, user_id: user.id, store_id: storeId, cash_register_enabled: false },
      ),
    );
    const interest_amount = await payments.creditSaleInterest(db, order.id);
    // Como el POS: el aviso sale dentro de la solicitud, con su tienda.
    await as(async () => events.emit('credit_sale.created', {
      order_id: order.id, organization_id: organizationId, store_id: storeId,
      order_number: order.order_number, customer_id: customerId, subtotal_amount: total,
      tax_amount: 0, total_amount: total, interest_amount, user_id: user.id,
    }));
    await settle();
    await as(() =>
      commit.commitOrderDelivery(order.id, {
        movementType: 'sale', blockOnInsufficient: true, consumeSerials: true, reason: 'Venta',
      }),
    );
    await db.orders.update({ where: { id: order.id }, data: { state: 'finished' } });
    const ar = await db.accounts_receivable.findFirstOrThrow({ where: { source_id: order.id, store_id: storeId } });
    return { id: order.id, items: order.order_items.map((item) => item.id), ar_id: ar.id };
  }

  /** Abono desde Cartera. */
  const pay = async (sale: Sale, amount: number) => {
    await as(() => receivables.registerPayment(sale.ar_id, { amount, payment_method: 'cash' }, user.id));
    await settle();
  };
  /** Abono desde la orden. */
  const payAtCounter = async (sale: Sale, amount: number) => {
    await as(() => orderFlow.registerCreditPayment(sale.id, { store_payment_method_id: cashId, amount } as any));
    await settle();
  };

  type Money = NonNullable<CreateReturnDecisionDto['money']>;
  const giveBack = async (
    sale: Sale,
    items: number[],
    answers: Partial<Money> = {},
    request_key = `k-${++sequence}`,
    decision: 'refund' | 'store_credit' = 'refund',
  ) => {
    const result = await as(() =>
      returns.decide(
        sale.id,
        {
          request_key, reason: 'Llegó dañado',
          lines: items.map((order_item_id) => ({
            order_item_id, quantity: 1, decision, inventory_action: 'restock',
          })),
          money: { ...(decision === 'refund' ? { refund_method: 'cash' } : {}), include_shipping: false, ...answers },
        } as CreateReturnDecisionDto,
        user,
      ),
    );
    await settle();
    return result;
  };
  const quote = (sale: Sale, items: number[], answers: object = {}) =>
    as(() =>
      refundFlow.previewRefund(sale.id, {
        items: items.map((order_item_id) => ({
          order_item_id, quantity: 1, inventory_action: 'restock',
        })),
        refund_method: 'cash', include_shipping: false, reason: 'Llegó dañado', ...answers,
      } as any),
    );

  /** Lo que dice cada parte del sistema de esta venta. */
  async function look(sale: Sale) {
    const [order, ar, installments, refunds, abonos] = await Promise.all([
      db.orders.findUniqueOrThrow({ where: { id: sale.id }, include: { payments: true } }),
      db.accounts_receivable.findUniqueOrThrow({ where: { id: sale.ar_id } }),
      db.order_installments.findMany({ where: { order_id: sale.id } }),
      db.refunds.findMany({ where: { order_id: sale.id }, orderBy: { id: 'asc' } }),
      db.ar_payments.findMany({ where: { accounts_receivable_id: sale.ar_id } }),
    ]);
    const lines = await db.accounting_entry_lines.findMany({
      where: {
        entry: {
          organization_id: organizationId,
          OR: [
            { source_type: { in: ['credit_sale.created', 'credit_sale.interest'] }, source_id: sale.id },
            // Su `source_id` es el asiento que ajusta: la orden va en el documento.
            {
              source_type: 'credit_sale.interest_adjusted',
              source_document_type: 'order', source_document_id: sale.id,
            },
            { source_type: { startsWith: 'refund.' }, source_id: { in: refunds.map((row) => row.id) } },
            { source_type: 'installment_payment', source_id: { in: order.payments.map((row) => row.id) } },
            { source_type: 'ar_payment', source_id: { in: abonos.map((row) => row.id) } },
          ],
        },
      } as any,
      include: { account: { select: { code: true } } },
    });
    const net = (code: string) =>
      lines.filter((line) => line.account.code === code)
        .reduce((sum, line) => sum + Number(line.debit_amount) - Number(line.credit_amount), 0);
    const cents = (value: number) => Math.round(value * 100) / 100 + 0;
    return {
      cliente: Number(order.remaining_balance),
      cuotas: cents(installments
        .filter((row) => row.state !== 'cancelled')
        .reduce((sum, row) => sum + Number(row.remaining_balance), 0)),
      cartera: Number(ar.balance),
      cxc: cents(net(receivableCode)),
      ingreso: cents(-net(incomeCode)),
      devuelto: cents(refunds.reduce((sum, row) => sum + Number(row.amount) + Number(row.interest_refund), 0)),
    };
  }
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(() => 'sin error', (error: any) => error.errorCode ?? error.message);
  const pendingEntries = () =>
    db.accounting_entry_failures.count({
      where: { organization_id: organizationId, handler_key: MANUAL_REFUND_DELIVERY_KEY, resolved_at: null },
    });

  beforeAll(async () => {
    assertDisposableDatabase();
    // Vive solo en una migración: es lo que impide dos asientos del mismo movimiento.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
    const tag = `int-${run}`;
    organizationId = (
      await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    storeId = (
      await db.stores.create({
        data: { name: tag, slug: tag, organization_id: organizationId, tax_id: `${run}` },
      })
    ).id;
    await db.store_settings.create({ data: { store_id: storeId, settings: {} } });
    locationId = (
      await db.inventory_locations.create({
        data: {
          organization_id: organizationId, store_id: storeId, name: 'Principal', code: tag, is_default: true,
        },
      })
    ).id;
    await db.stores.update({ where: { id: storeId }, data: { default_location_id: locationId } });
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${name}-${tag}`, email: `${name}-${tag}@example.com`, password: 'x',
          first_name: name, last_name: 'Prueba', organization_id: organizationId,
        },
      });
    user.id = (await person('cajero')).id;
    customerId = (await person('cliente')).id;
    const system = await db.system_payment_methods.create({
      data: { name: `cash-${tag}`, display_name: 'Efectivo', type: 'cash', provider: 'internal' },
    });
    cashId = (
      await db.store_payment_methods.create({
        data: { store_id: storeId, system_payment_method_id: system.id },
      })
    ).id;
    await new DefaultChartOfAccountsSeederService(globalPrisma, fiscalScope).seed({
      organization_id: organizationId, store_id: storeId,
    });
    const code = async (mapping_key: string) =>
      (await mapping.resolve({ organization_id: organizationId, store_id: storeId, mapping_key }))!
        .account_code as string;
    incomeCode = await code('credit_sale.created.interest_income');
    receivableCode = await code('credit_sale.created.accounts_receivable');
  });

  afterEach(() => {
    wallet.creditForRefund.mockClear();
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  it('venta de $1.000.000 + $100.000 pagada completa: el cliente queda en $0 y el ingreso es $100.000', async () => {
    const sale = await sell();
    expect(await look(sale)).toMatchObject({
      cliente: SALE + INTEREST, cuotas: SALE + INTEREST, cartera: SALE + INTEREST,
      cxc: SALE + INTEREST, ingreso: INTEREST,
    });
    const installments = await db.order_installments.findMany({ where: { order_id: sale.id } });
    expect(installments.reduce((sum, row) => sum + Number(row.interest_amount), 0)).toBe(INTEREST);
    await payAtCounter(sale, 275_000);
    expect(await look(sale)).toMatchObject({ cliente: 825_000, cuotas: 825_000, cartera: 825_000, cxc: 825_000 });
    await pay(sale, 825_000);
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: INTEREST, devuelto: 0,
    });
  });

  describe('devolución total', () => {
    const owed = 60_000;
    it.each([
      // pagado, respuestas, queda debiendo, se le devuelve, ingreso
      ['pendientes, quitarlos', SALE, { interest_owed: 'forgive' }, 0, SALE, 0],
      ['pendientes, que los siga debiendo', SALE, { interest_owed: 'keep' }, INTEREST, SALE, INTEREST],
      ['pagados, devolverlos', SALE + INTEREST, { interest_paid: 'refund' }, 0, SALE + INTEREST, 0],
      ['pagados, conservarlos', SALE + INTEREST, { interest_paid: 'keep' }, 0, SALE, INTEREST],
      ['mixtos, quitar y devolver', SALE + 40_000, { interest_owed: 'forgive', interest_paid: 'refund' }, 0, SALE + 40_000, 0],
      ['mixtos, quitar y conservar', SALE + 40_000, { interest_owed: 'forgive', interest_paid: 'keep' }, 0, SALE, 40_000],
      ['mixtos, seguir debiendo y devolver', SALE + 40_000, { interest_owed: 'keep', interest_paid: 'refund' }, owed, SALE + 40_000, owed],
      ['mixtos, seguir debiendo y conservar', SALE + 40_000, { interest_owed: 'keep', interest_paid: 'keep' }, owed, SALE, INTEREST],
    ] as Array<[string, number, Partial<Money>, number, number, number]>)(
      '%s',
      async (_name, paid, answers, balance, refunded, income) => {
        const sale = await sell();
        await pay(sale, paid);
        const seen = await quote(sale, sale.items, answers);
        expect(seen.interest).toMatchObject({ balance_after: balance, customer_refund: refunded });
        await giveBack(sale, sale.items, answers);
        expect(await look(sale)).toEqual({
          cliente: balance, cuotas: balance, cartera: balance, cxc: balance, ingreso: income,
          devuelto: refunded,
        });
        expect(await pendingEntries()).toBe(0);
      },
    );
  });

  it('parcial: solo la parte de lo devuelto, y tres parciales suman exactamente el total', async () => {
    // Tres productos distintos: ninguna parte de los intereses da un número cerrado.
    const sale = await sell({ prices: [333_333, 333_333, 333_334] });
    await pay(sale, SALE + 40_000);
    const answers = { interest_owed: 'forgive', interest_paid: 'refund' } as const;
    let owed = 0;
    let paid = 0;
    for (const item of sale.items) {
      const { interest } = await quote(sale, [item]);
      owed += Math.round(interest!.owed * 100);
      paid += Math.round(interest!.paid * 100);
      await giveBack(sale, [item], answers);
      const now = await look(sale);
      expect(now.cliente).toBeCloseTo(interest!.balance - interest!.owed, 2);
      expect([now.cuotas, now.cartera, now.cxc]).toEqual([now.cliente, now.cliente, now.cliente]);
    }
    expect([owed, paid]).toEqual([60_000_00, 40_000_00]);
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: 0, devuelto: SALE + 40_000,
    });
  });

  it('parciales con respuestas distintas: cada una decide solo su parte', async () => {
    const sale = await sell();
    await pay(sale, SALE);
    await giveBack(sale, [sale.items[0]], { interest_owed: 'keep' });
    expect(await look(sale)).toMatchObject({ cliente: 100_000, cartera: 100_000, cxc: 100_000, ingreso: 100_000 });
    await giveBack(sale, [sale.items[1]], { interest_owed: 'forgive' });
    expect(await look(sale)).toMatchObject({ cliente: 75_000, cuotas: 75_000, cartera: 75_000, cxc: 75_000, ingreso: 75_000 });
    // El cliente paga lo que debía: ahora son intereses pagados.
    await pay(sale, 75_000);
    expect((await quote(sale, sale.items.slice(2))).interest).toMatchObject({ owed: 0, paid: 50_000 });
    await giveBack(sale, sale.items.slice(2), { interest_paid: 'refund' });
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: 25_000, devuelto: SALE + 50_000,
    });
  });

  it('si los sigue debiendo tras devolver todo, los puede pagar en Cartera', async () => {
    const sale = await sell();
    await pay(sale, SALE);
    await giveBack(sale, sale.items, { interest_owed: 'keep' });
    // «Sin pagar» y «Saldo» de la lista de órdenes dicen lo mismo que Cartera.
    const unpaid = () =>
      db.orders.findFirst({
        where: { AND: [{ id: sale.id }, pendingBalanceOrderWhere()] },
        include: { payments: true, refunds: COMPLETED_REFUNDS_NET_SELECT },
      });
    const listed = (await unpaid())!;
    expect(listed.state).toBe('refunded');
    expect([computeOrderPendingBalance(listed), orderBalanceDue(listed)]).toEqual([INTEREST, INTEREST]);
    await pay(sale, INTEREST);
    expect(await unpaid()).toBeNull();
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: INTEREST, devuelto: SALE,
    });
  });

  it('crédito libre, sin cuotas: las mismas opciones', async () => {
    const sale = await sell({ credit_type: 'free' });
    await pay(sale, SALE + 40_000);
    await giveBack(sale, sale.items.slice(0, 2), { interest_owed: 'forgive', interest_paid: 'refund' });
    expect(await look(sale)).toEqual({
      cliente: 30_000, cuotas: 0, cartera: 30_000, cxc: 30_000, ingreso: 50_000, devuelto: 520_000,
    });
  });

  it('como saldo a favor, los intereses devueltos también van a la billetera', async () => {
    const sale = await sell();
    await pay(sale, SALE + INTEREST);
    await giveBack(sale, sale.items, { interest_paid: 'refund' }, undefined, 'store_credit');
    expect(wallet.creditForRefund.mock.calls.map(([, amount]) => amount)).toEqual([SALE + INTEREST]);
    expect(await look(sale)).toMatchObject({ cliente: 0, cartera: 0, cxc: 0, ingreso: 0 });
  });

  it('mitad en dinero y mitad a favor: los intereses se reparten y suman el total', async () => {
    const sale = await sell();
    await pay(sale, SALE + 40_000);
    await as(() =>
      returns.decide(
        sale.id,
        {
          request_key: `k-${++sequence}`, reason: 'Llegó dañado',
          lines: sale.items.map((order_item_id, index) => ({
            order_item_id, quantity: 1, decision: index < 2 ? 'refund' : 'store_credit',
            inventory_action: 'restock',
          })),
          money: {
            refund_method: 'cash', include_shipping: false,
            interest_owed: 'forgive', interest_paid: 'refund',
            // Cada medio trae su mitad, como la muestra la pantalla.
            interest_seen: { owed: 30_000, paid: 20_000 },
            credit_interest_seen: { owed: 30_000, paid: 20_000 },
          },
        } as CreateReturnDecisionDto,
        user,
      ),
    );
    await settle();
    expect(wallet.creditForRefund.mock.calls.map(([, amount]) => amount)).toEqual([520_000]);
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: 0, devuelto: SALE + 40_000,
    });
    expect(await pendingEntries()).toBe(0);
  });

  it('sin respuesta, o con otros montos que los que vio, no se mueve nada', async () => {
    const sale = await sell();
    await pay(sale, SALE + 40_000);
    const before = await look(sale);
    const all = { interest_owed: 'forgive', interest_paid: 'refund' } as const;
    expect(await codeOf(giveBack(sale, sale.items))).toBe('REFUND_INTEREST_DECISION_001');
    expect(await codeOf(giveBack(sale, sale.items, { interest_owed: 'keep' }))).toBe('REFUND_INTEREST_DECISION_001');
    expect(await codeOf(giveBack(sale, sale.items, { ...all, interest_seen: { owed: INTEREST, paid: 0 } })))
      .toBe('REFUND_INTEREST_CHANGED_001');
    expect(await look(sale)).toEqual(before);
    expect(await db.order_return_decisions.count({ where: { order_id: sale.id } })).toBe(0);
    await giveBack(sale, sale.items, { ...all, interest_seen: { owed: 60_000, paid: 40_000 } });
    expect((await look(sale)).devuelto).toBe(SALE + 40_000);
  });

  it('el reembolso directo de la orden no decide: manda a «Devolver»', async () => {
    const sale = await sell();
    await pay(sale, SALE);
    const direct = as(() =>
      refundFlow.createRefund(sale.id, {
        items: sale.items.map((order_item_id) => ({ order_item_id, quantity: 1, inventory_action: 'restock' })),
        refund_method: 'cash', include_shipping: false, reason: 'Llegó dañado', interest_owed: 'keep',
      } as any),
    );
    expect(await codeOf(direct)).toBe('REFUND_INTEREST_USE_RETURNS_001');
    expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(0);
  });

  it('repetir la solicitud, o dos a la vez, devuelve una sola vez', async () => {
    const sale = await sell();
    await pay(sale, SALE + INTEREST);
    const answers = { interest_paid: 'refund' } as const;
    await Promise.allSettled([
      giveBack(sale, sale.items, answers, 'misma'),
      giveBack(sale, sale.items, answers, 'misma'),
      giveBack(sale, sale.items, answers, 'otra-persona'),
    ]);
    await settle();
    await giveBack(sale, sale.items, answers, 'misma').catch(() => undefined);
    expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(1);
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: 0, devuelto: SALE + INTEREST,
    });
  });

  it('si algo falla al final, no queda nada a medias', async () => {
    const sale = await sell();
    await pay(sale, SALE + 40_000);
    const before = await look(sale);
    const spy = jest.spyOn(refundFlow as any, 'queueInterestEntry').mockRejectedValueOnce(new Error('se cayó'));
    const answers = { interest_owed: 'forgive', interest_paid: 'refund' } as const;
    expect(await codeOf(giveBack(sale, sale.items, answers))).not.toBe('sin error');
    spy.mockRestore();
    await settle();
    expect(await look(sale)).toEqual(before);
    expect(await db.refunds.count({ where: { order_id: sale.id, state: 'completed' } })).toBe(0);
  });

  it('el historial dice quién decidió y qué', async () => {
    const sale = await sell();
    await pay(sale, SALE + 40_000);
    await giveBack(sale, sale.items, { interest_owed: 'forgive', interest_paid: 'keep' });
    const row = await db.order_events.findFirstOrThrow({
      where: { order_id: sale.id, event_type: 'refund_created' },
    });
    expect(row).toMatchObject({
      actor_user_id: user.id,
      payload: { interest: { forgiven: 60_000, kept_paid: 40_000, refunded: 0, kept_owed: 0, balance_after: 0 } },
    });
  });

  it('sin intereses, la devolución es la de siempre', async () => {
    const sale = await sell({ rate: 0 });
    await pay(sale, SALE);
    expect(await quote(sale, sale.items)).not.toHaveProperty('interest');
    await giveBack(sale, sale.items);
    expect(await look(sale)).toEqual({
      cliente: 0, cuotas: 0, cartera: 0, cxc: 0, ingreso: 0, devuelto: SALE,
    });
  });
});
