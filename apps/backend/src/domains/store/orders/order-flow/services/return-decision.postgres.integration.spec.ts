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
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { FinancialAnalyticsService } from '../../../analytics/services/financial-analytics.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { RecipesService } from '../../../recipes/recipes.service';
import { OrderHistoryService } from '../../order-history/order-history.service';
import { ITEM_DELIVERY_NOTE } from '../../shared/booked-sale-cost.util';
import {
  RETURN_DECISION_COST_EVENT,
  type ReturnDecisionCostEvent,
} from '../../shared/return-decision-cost.event';
import {
  REFUND_RESTOCK_COST_EVENT,
  type RefundRestockCostEvent,
} from '../../shared/refund-restock-cost.event';
import type { CreateReturnDecisionDto, ReturnDecisionLineDto } from '../dto/return-decision.dto';
import { assertReturnNoteFits } from '../utils/return-decision-limits.util';
import { RefundCalculationService } from './refund-calculation.service';
import { RefundFlowService } from './refund-flow.service';
import { RefundMethodsService } from './refund-methods.service';
import { ReturnDecisionService } from './return-decision.service';
import { ReturnedMoneyService } from './returned-money.service';

jest.mock('../../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/**
 * QUI-1402 — como cajero, quiero decidir qué se hace con cada producto devuelto
 * (devolver el dinero, reponer, saldo a favor o que lo asuma el cliente), para que el
 * dinero y el inventario digan lo que de verdad pasó.
 *
 * Son reales la decisión, el reembolso, los candados y el inventario. De la contabilidad
 * se mira el evento que recibe; la caja y la billetera se simulan.
 */
describeDestructiveE2E('Decidir en cada devolución contra Postgres real (QUI-1402)', () => {
  jest.setTimeout(120_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const user = { id: 0 };
  let organizationId: number;
  let customerId: number;
  let cashMethodId: number;
  let sequence = 0;
  let costs: ReturnDecisionCostEvent[] = [];

  const events = new EventEmitter2();
  events.on(RETURN_DECISION_COST_EVENT, (event: ReturnDecisionCostEvent) => costs.push(event));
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
  const serials = new InventorySerialNumbersService(prisma);
  const serialRules = new SerialNumberEnforcementService(prisma, serials);
  const validator = new StockValidatorService(prisma, stock, allocator);
  const recipes = new RecipesService(prisma, {} as any);
  const commit = new OrderStockCommitService(
    prisma, stock, allocator, serialRules, serials, recipes, validator,
  );
  const history = new OrderHistoryService(prisma);
  const sessions = { assertSessionForSales: async () => undefined } as any;
  const delivery = { deliver: async () => undefined, enqueue: async () => undefined } as any;
  const wallet = { creditForRefund: jest.fn(async () => undefined) };
  const refundFlow = new RefundFlowService(
    prisma,
    events,
    new RefundCalculationService(prisma),
    stock,
    { getSettings: async () => ({}) } as any,
    sessions,
    {
      resolveSaleActor: async () => null,
      resolveCompensationSessionId: async () => null,
      recordRefundCashMovementDurable: async () => undefined,
      recordRefundMovement: async () => undefined,
      recordNonCashRefundMovement: async () => undefined,
    } as any,
    serialRules,
    serials,
    wallet as any,
    {} as any,
    {} as any,
    delivery,
    undefined,
    undefined,
    undefined,
    history,
  );
  const returnedMoney = new ReturnedMoneyService(
    prisma, refundFlow, new RefundMethodsService(prisma), sessions, history, delivery, events,
    { get: () => null } as any,
  );
  const returns = new ReturnDecisionService(
    prisma, refundFlow, returnedMoney, commit, stock, allocator, validator, serialRules, serials,
    history, events,
  );

  interface Shop { storeId: number; locationId: number }
  interface Sale { shop: Shop; id: number; items: number[] }

  const as = <T>(shop: Shop, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: shop.storeId, organization_id: organizationId, user_id: user.id,
        is_super_admin: false, is_owner: true, permissions: [],
      } as never,
      fn,
    );

  async function openShop(settings: object = {}): Promise<Shop> {
    const tag = `${run}-${++sequence}`;
    const store = await db.stores.create({
      data: {
        name: `Tienda ${tag}`, slug: `dev-${tag}`, organization_id: organizationId,
        store_settings: { create: { settings } },
      },
    });
    const location = await db.inventory_locations.create({
      data: {
        organization_id: organizationId, store_id: store.id, name: 'Principal',
        code: `DV-${tag}`, is_default: true,
      },
    });
    await db.stores.update({ where: { id: store.id }, data: { default_location_id: location.id } });
    return { storeId: store.id, locationId: location.id };
  }

  async function addProduct(shop: Shop, units = 10, extra: object = {}): Promise<number> {
    const tag = `${run}-${++sequence}`;
    const product = await db.products.create({
      data: {
        store_id: shop.storeId, name: `Producto ${tag}`, slug: `p-${tag}`, base_price: 1000,
        cost_price: 600, track_inventory: true, stock_quantity: units,
        stock_levels: {
          create: {
            location_id: shop.locationId, quantity_on_hand: units, quantity_available: units,
            cost_per_unit: 600,
          },
        },
        ...extra,
      } as any,
    });
    return product.id;
  }

  /** Venta entregada: su inventario ya salió. */
  async function sell(
    shop: Shop,
    lines: Array<{ product_id: number; quantity?: number; extra?: object }>,
    opts: { paid?: number; state?: string; order?: object; deliver?: boolean; note?: string } = {},
  ): Promise<Sale> {
    const total = lines.reduce((sum, line) => sum + (line.quantity ?? 1) * 1000, 0);
    const paid = opts.paid ?? total;
    const order = await db.orders.create({
      data: {
        store_id: shop.storeId, order_number: `V-${run}-${++sequence}`, customer_id: customerId,
        state: 'processing', channel: 'pos', subtotal_amount: total, grand_total: total,
        total_paid: paid, remaining_balance: total - paid,
        ...opts.order,
        order_items: {
          create: lines.map((line) => ({
            product_id: line.product_id, product_name: `Línea ${line.product_id}`,
            quantity: line.quantity ?? 1, unit_price: 1000,
            total_price: (line.quantity ?? 1) * 1000,
            ...line.extra,
          })),
        },
      } as any,
      include: { order_items: { orderBy: { id: 'asc' } } },
    });
    if (paid > 0) {
      const method = await db.store_payment_methods.upsert({
        where: {
          store_id_system_payment_method_id: {
            store_id: shop.storeId, system_payment_method_id: cashMethodId,
          },
        },
        update: {},
        create: { store_id: shop.storeId, system_payment_method_id: cashMethodId },
      });
      await db.payments.create({
        data: {
          order_id: order.id, amount: paid, currency: 'COP', state: 'succeeded',
          store_payment_method_id: method.id,
        },
      });
    }
    if (opts.deliver !== false) {
      await as(shop, () =>
        commit.commitOrderDelivery(order.id, {
          movementType: 'sale', blockOnInsufficient: true, consumeSerials: true,
          reason: opts.note ?? 'Venta',
        }),
      );
    }
    await db.orders.update({ where: { id: order.id }, data: { state: (opts.state ?? 'finished') as any } });
    return { shop, id: order.id, items: order.order_items.map((item) => item.id) };
  }

  const line = (
    order_item_id: number,
    decision: ReturnDecisionLineDto['decision'],
    inventory_action: ReturnDecisionLineDto['inventory_action'],
    extra: Partial<ReturnDecisionLineDto> = {},
  ): ReturnDecisionLineDto => ({ order_item_id, quantity: 1, decision, inventory_action, ...extra });

  const decide = (
    sale: Sale,
    lines: ReturnDecisionLineDto[],
    extra: Partial<CreateReturnDecisionDto> = {},
  ) =>
    as(sale.shop, () =>
      returns.decide(
        sale.id,
        { request_key: `k-${++sequence}`, reason: 'Llegó dañado', lines, ...extra },
        user,
      ),
    );
  const cash = { refund_method: 'cash' as const, include_shipping: false };

  const onHand = async (shop: Shop, product_id: number, product_variant_id: number | null = null) =>
    (await db.stock_levels.findFirstOrThrow({
      where: { product_id, product_variant_id, location_id: shop.locationId },
    })).quantity_on_hand;

  /** Todo lo que dice cuánto vendió, cobró, debe y tributa el pedido. */
  const moneyOf = async (sale: Sale) => {
    const order = await db.orders.findUniqueOrThrow({
      where: { id: sale.id },
      include: {
        payments: true, refunds: true, invoices: true,
        order_items: { orderBy: { id: 'asc' }, include: { order_item_taxes: true } },
      },
    });
    const { updated_at: _u, ...rest } = order as any;
    return JSON.stringify(rest, (key, value) => (key === 'updated_at' ? undefined : value));
  };
  /** Remisión del pedido y la devolución que llegó con ella. */
  const returnNote = async (sale: Sale, product_id: number, units: number, status = 'received') => {
    const note = (extra: object) =>
      db.dispatch_notes.create({
        data: {
          store_id: sale.shop.storeId, dispatch_number: `R-${run}-${++sequence}`,
          customer_id: customerId, customer_name: 'Cliente', emission_date: new Date(),
          updated_at: new Date(), ...extra,
        } as any,
      });
    const out = await note({ order_id: sale.id, status: 'delivered', delivered_at: new Date() });
    return note({
      status, direction: 'inbound', subtype: 'customer_return', reason: 'defective',
      related_dispatch_id: out.id,
      dispatch_note_items: {
        create: [{
          product_id, ordered_quantity: units, dispatched_quantity: units,
          sales_order_item_id: sale.items[0], location_id: sale.shop.locationId,
        }],
      },
    });
  };
  const rowsOf = (sale: Sale) =>
    db.order_return_decisions.findMany({ where: { order_id: sale.id }, orderBy: { id: 'asc' } });
  const paymentOf = async (sale: Sale) =>
    (await db.payments.findFirstOrThrow({ where: { order_id: sale.id } })).id;
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'sin error',
      (error: any) => error.errorCode ?? error.message,
    );

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Devoluciones ${run}`, slug: `devoluciones-${run}`,
        email: `devoluciones-${run}@example.com`, tax_id: `DV${run}`, state: 'active',
      },
    });
    organizationId = org.id;
    const person = (name: string) =>
      db.users.create({
        data: {
          username: `${name}-${run}`, email: `${name}-${run}@example.com`, password: 'x',
          first_name: name, last_name: 'Prueba', organization_id: org.id,
        },
      });
    user.id = (await person('cajero')).id;
    customerId = (await person('cliente')).id;
    cashMethodId = (
      await db.system_payment_methods.create({
        data: { name: `cash-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'manual' },
      })
    ).id;
  });

  beforeEach(() => {
    costs = [];
    wallet.creditForRefund.mockClear();
  });

  afterAll(async () => {
    await prisma.$disconnect?.();
    await globalPrisma.$disconnect?.();
  });

  describe('Reponer el producto', () => {
    it('sale una unidad, la dañada no vuelve a la venta y el dinero queda igual', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      expect(await onHand(shop, product)).toBe(8);
      const before = await moneyOf(sale);

      const result = await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);

      expect(result).toMatchObject({ is_repeated: false, money_error: null, refunds: [] });
      expect(await onHand(shop, product)).toBe(7);
      expect(await moneyOf(sale)).toBe(before);
      const [row] = await rowsOf(sale);
      expect(row).toMatchObject({
        decision: 'replace', reason: 'Llegó dañado', decided_by_user_id: user.id,
        replacement_status: 'delivered', refund_id: null, inventory_action: 'write_off',
      });
      expect(Number(row.replacement_cost)).toBe(600);
      expect(row.created_at).toBeInstanceOf(Date);
      expect(costs).toMatchObject([
        { movement: 'delivered', total_cost: 600, decision_id: row.id, occurred_at: expect.any(Date) },
      ]);
      const history_rows = await db.order_events.findMany({ where: { order_id: sale.id } });
      expect(history_rows.map((event) => String(event.event_type))).toContain('return_decided');
    });

    it('si lo devuelto sirve para vender, entra una y sale otra: la tienda no asume nada', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      await decide(sale, [line(sale.items[0], 'replace', 'restock')]);
      expect(await onHand(shop, product)).toBe(9);
      expect(costs.map((cost) => [cost.movement, cost.total_cost])).toEqual([
        ['returned', 600], ['delivered', 600],
      ]);
    });

    it('QUI-1419: lo entregado solo no resta un costo que no se asentó; su reposición, sí', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }], { note: ITEM_DELIVERY_NOTE });
      await decide(sale, [line(sale.items[0], 'replace', 'restock')]);
      expect(await onHand(shop, product)).toBe(9);
      expect(costs.map((cost) => [cost.movement, cost.total_cost])).toEqual([['delivered', 600]]);
      // En los reportes la unidad que volvió sigue contando.
      expect(Number((await rowsOf(sale))[0].returned_cost)).toBe(600);

      costs = [];
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await onHand(shop, product)).toBe(10);
      expect(costs.map((cost) => [cost.movement, cost.total_cost])).toEqual([['returned', 600]]);
    });

    it('con adiciones que vuelven a la venta la tienda tampoco asume nada', async () => {
      const shop = await openShop();
      const [product, addon] = [await addProduct(shop), await addProduct(shop)];
      const order_item_options = {
        create: [{
          store_id: shop.storeId, group_name: 'Extras', option_name: 'Tapa', scope: 'per_unit',
          price_delta: 0, component_type: 'product', component_product_id: addon, quantity: 1,
        }],
      };
      const sale = await sell(shop, [
        { product_id: product, quantity: 2, extra: { fulfillment_destination: 'stock', order_item_options } },
      ]);
      const stockNow = async () => [await onHand(shop, product), await onHand(shop, addon)];
      expect(await stockNow()).toEqual([8, 8]);

      await decide(sale, [line(sale.items[0], 'replace', 'restock')]);
      expect(await stockNow()).toEqual([8, 8]);
      expect(costs).toMatchObject([
        { movement: 'returned', total_cost: 1200 }, { movement: 'delivered', total_cost: 1200 },
      ]);

      costs = [];
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await stockNow()).toEqual([9, 9]);
      expect(costs).toMatchObject([{ movement: 'returned', total_cost: 1200 }]);

      // Reponerla después y que vuelva otra vez: el producto y su adición entran juntos.
      await decide(sale, [line(sale.items[0], 'replace', 'no_return')]);
      expect(await stockNow()).toEqual([8, 8]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await stockNow()).toEqual([9, 9]);
    });

    it('lo repuesto se puede devolver después en dinero, y se devuelve una sola vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
      expect(await onHand(shop, product)).toBe(9);
      const refunds = await db.refunds.findMany({ where: { order_id: sale.id } });
      expect(refunds.map((row) => [Number(row.amount), row.state])).toEqual([[1000, 'completed']]);
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off')])),
      ).toMatch(/RET_DECISION_QUANTITY_001|REF_VALIDATE_001/);
      expect(await onHand(shop, product)).toBe(9);
    });

    /** Contabilidad real de la tienda, con su plan de cuentas. */
    async function openBooks(shop: Shop): Promise<AutoEntryService> {
      await db.stores.update({ where: { id: shop.storeId }, data: { tax_id: `${run}${sequence}` } });
      const fiscal = new FiscalScopeService(prisma);
      await new DefaultChartOfAccountsSeederService(globalPrisma, fiscal).seed({
        organization_id: organizationId, store_id: shop.storeId,
      });
      return new AutoEntryService(
        prisma,
        new AccountMappingService(
          prisma,
          { get: async () => undefined, set: async () => undefined, del: async () => undefined } as any,
          { keys: async () => [], del: async () => 0 } as any,
          fiscal,
        ),
        fiscal,
        new FiscalGateService(new FiscalStatusResolverService(globalPrisma, fiscal), globalPrisma),
        new AccountingEntryFailureService(prisma, { add: async () => undefined } as any),
      );
    }

    /**
     * Como contador, quiero que devolver en dinero lo que antes se repuso regrese su costo,
     * aunque la venta no lo hubiera cargado, para que inventario y existencias coincidan.
     */
    it('QUI-1419: entregado solo, repuesto y devuelto en dinero: los libros quedan en cero', async () => {
      const shop = await openShop();
      const books = await openBooks(shop);
      const restocked: RefundRestockCostEvent[] = [];
      const listen = (event: RefundRestockCostEvent) => restocked.push(event);
      events.on(REFUND_RESTOCK_COST_EVENT, listen);

      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }], { note: ITEM_DELIVERY_NOTE });
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      expect(costs).toMatchObject([{ movement: 'delivered', total_cost: 600 }]);
      await as(shop, () => books.onReturnDecisionCost(costs[0]));

      await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
      events.off(REFUND_RESTOCK_COST_EVENT, listen);
      expect(await onHand(shop, product)).toBe(9);
      expect(restocked).toMatchObject([{ order_id: sale.id, total_cost: 600 }]);
      await as(shop, () => books.onRefundRestocked(restocked[0]));

      const entries = await db.accounting_entries.findMany({
        where: { store_id: shop.storeId },
        orderBy: { id: 'asc' },
        include: { accounting_entry_lines: { include: { account: { select: { code: true } } } } },
      });
      expect(entries.map((entry) => [entry.source_type, Number(entry.total_debit)])).toEqual([
        ['return_decision.delivered', 600], ['refund.restocked', 600],
      ]);
      const balance: Record<string, number> = {};
      for (const row of entries.flatMap((entry) => entry.accounting_entry_lines)) {
        balance[row.account.code] =
          (balance[row.account.code] ?? 0) + Number(row.debit_amount) - Number(row.credit_amount);
      }
      expect(Object.keys(balance)).toHaveLength(2);
      expect(Object.values(balance)).toEqual([0, 0]);
      expect(
        await db.accounting_entry_failures.count({ where: { store_id: shop.storeId } }),
      ).toBe(0);
    });

    it('QUI-1419: vendido sin contabilidad, repuesto uno y devueltos dos aparte: el costo vuelve una vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      const books = await openBooks(shop);
      const restocked: RefundRestockCostEvent[] = [];
      const listen = (event: RefundRestockCostEvent) => restocked.push(event);
      events.on(REFUND_RESTOCK_COST_EVENT, listen);

      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await as(shop, () => books.onReturnDecisionCost(costs[0]));
      for (const refund of [0, 1]) {
        await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
        expect(restocked[refund]).toMatchObject({ order_id: sale.id, total_cost: 600 });
        await as(shop, () => books.onRefundRestocked(restocked[refund]));
      }
      events.off(REFUND_RESTOCK_COST_EVENT, listen);

      const entries = await db.accounting_entries.findMany({
        where: { store_id: shop.storeId }, orderBy: { id: 'asc' },
      });
      expect(entries.map((entry) => [entry.source_type, Number(entry.total_debit)])).toEqual([
        ['return_decision.delivered', 600], ['refund.restocked', 600],
      ]);
      const skipped = await db.accounting_entry_failures.findMany({ where: { store_id: shop.storeId } });
      expect(skipped.map((row) => [row.source_type, row.source_id])).toEqual([
        ['refund.restocked', restocked[1].refund_id],
      ]);
      expect(skipped[0].error_message).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
    });

    it('QUI-1419: dos reembolsos a la vez con una sola reposición: el costo vuelve una vez, también al reintentar', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      const books = await openBooks(shop);
      const restocked: RefundRestockCostEvent[] = [];
      const listen = (event: RefundRestockCostEvent) => restocked.push(event);
      events.on(REFUND_RESTOCK_COST_EVENT, listen);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await as(shop, () => books.onReturnDecisionCost(costs[0]));
      for (const _refund of [0, 1]) {
        await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
      }
      events.off(REFUND_RESTOCK_COST_EVENT, listen);
      expect(restocked.map((event) => event.total_cost)).toEqual([600, 600]);

      const returnedEntries = async () =>
        (
          await db.accounting_entries.findMany({
            where: { store_id: shop.storeId, source_type: 'refund.restocked' },
          })
        ).map((entry) => Number(entry.total_debit));
      await as(shop, () => Promise.all(restocked.map((event) => books.onRefundRestocked(event))));
      expect(await returnedEntries()).toEqual([600]);

      // Sin ese asiento, los dos vuelven a esperar y se reintentan juntos.
      const waiting = await db.accounting_entry_failures.findFirstOrThrow({
        where: { store_id: shop.storeId, source_type: 'refund.restocked' },
      });
      const payload = waiting.event_payload as any;
      await db.accounting_entry_lines.deleteMany({
        where: { entry: { store_id: shop.storeId, source_type: 'refund.restocked' } },
      });
      await db.accounting_entries.deleteMany({
        where: { store_id: shop.storeId, source_type: 'refund.restocked' },
      });
      await as(shop, () =>
        Promise.all(
          restocked.map(({ refund_id, cost_exits }) =>
            books.postRetriedEntry({
              ...payload, source_id: refund_id, cost_exits, entry_date: new Date(payload.entry_date),
            }),
          ),
        ),
      );
      expect(await returnedEntries()).toEqual([600]);
    });

    it('QUI-1419: lo que asume el cliente solo resta el costo que la venta cargó', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const books = await openBooks(shop);
      for (const is_booked of [false, true]) {
        costs = [];
        const sale = await sell(shop, [{ product_id: product }]);
        if (is_booked) {
          await as(shop, () =>
            books.onOrderCompleted({
              order_id: sale.id, organization_id: organizationId, store_id: shop.storeId, total_cost: 600,
            }),
          );
        }
        await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
        expect(costs).toMatchObject([{ movement: 'returned', total_cost: 600 }]);
        await as(shop, () => books.onReturnDecisionCost(costs[0]));
        const entries = await db.accounting_entries.count({
          where: { store_id: shop.storeId, source_type: 'return_decision.returned', source_id: costs[0].decision_id },
        });
        expect(entries).toBe(is_booked ? 1 : 0);
      }
    });

    /**
     * Como dueño de un restaurante, quiero que un plato devuelto sin devolver el dinero
     * regrese su costo a Contabilidad, para que el costo de ventas no quede de más.
     */
    it.each(['kitchen.fired', 'scheduled_order.produced'] as const)(
      'QUI-1419: pedido solo de platos (%s): su costo vuelve al asumirlo, al reponerlo y al reintentar',
      async (source) => {
        const shop = await openShop();
        const books = await openBooks(shop);
        const rice = await addProduct(shop, 1000);
        const dish = await addProduct(shop, 0, { product_type: 'prepared', track_inventory: false });
        const kds = await db.kds.create({
          data: { store_id: shop.storeId, name: 'Cocina', code: `K-${run}-${++sequence}` },
        });
        const cook = async (is_booked = true) => {
          const sale = await sell(
            shop,
            [{ product_id: dish, extra: { inventory_consumed_at_fire: true } }],
            { deliver: false },
          );
          await as(shop, () =>
            prisma.$transaction((tx: any) =>
              stock.updateStock(
                {
                  product_id: rice, location_id: shop.locationId, quantity_change: -10,
                  movement_type: 'consumption' as any, reason: 'Cocina', create_movement: true,
                  order_item_id: sale.items[0], user_id: user.id,
                },
                tx,
              ),
            ),
          );
          const cost = {
            order_id: sale.id, organization_id: organizationId, store_id: shop.storeId,
            total_cost: 6000, consumed_line_count: 1,
          };
          let post: () => Promise<unknown>;
          if (source === 'kitchen.fired') {
            const ticket = await db.kitchen_tickets.create({
              data: {
                store_id: shop.storeId, order_id: sale.id, kds_id: kds.id,
                items: { create: [{ order_item_id: sale.items[0], product_id: dish, quantity: 1 }] },
              },
            });
            post = () => books.onKitchenFired({ ...cost, kitchen_ticket_id: ticket.id });
          } else {
            const schedule = await db.order_fulfillment_schedules.create({
              data: {
                store_id: shop.storeId, order_id: sale.id,
                scheduled_start: new Date(), scheduled_end: new Date(),
              },
            });
            post = () => books.onScheduledOrderProduced({ ...cost, schedule_id: schedule.id });
          }
          if (is_booked) await as(shop, post);
          costs = [];
          return { sale, post };
        };
        const returnedOf = async (decision_id: number) =>
          (
            await db.accounting_entries.findMany({
              where: {
                store_id: shop.storeId, source_type: 'return_decision.returned', source_id: decision_id,
              },
            })
          ).map((entry) => Number(entry.total_debit));

        const assumed = await cook();
        // El arroz sube de 600 a 900: los 10 que vuelven entran por los 600 con que salieron.
        const rice_level = { product_id: rice, location_id: shop.locationId };
        await db.stock_levels.updateMany({ where: rice_level, data: { cost_per_unit: 900 } });
        await decide(assumed.sale, [line(assumed.sale.items[0], 'customer_assumes', 'restock')]);
        const level = await db.stock_levels.findFirstOrThrow({ where: rice_level });
        expect(level.quantity_on_hand).toBe(1000);
        expect(Number(level.cost_per_unit)).toBe(897);
        await db.stock_levels.updateMany({ where: rice_level, data: { cost_per_unit: 600 } });
        expect(costs).toMatchObject([{ movement: 'returned', total_cost: 6000 }]);
        await as(shop, () => books.onReturnDecisionCost(costs[0]));
        expect(await returnedOf(costs[0].decision_id)).toEqual([6000]);

        const replaced = await cook();
        await decide(replaced.sale, [line(replaced.sale.items[0], 'replace', 'restock')]);
        expect(costs.map((cost) => [cost.movement, cost.total_cost])).toEqual([
          ['returned', 6000], ['delivered', 6000],
        ]);
        for (const cost of costs) await as(shop, () => books.onReturnDecisionCost(cost));
        expect(await returnedOf(costs[0].decision_id)).toEqual([6000]);
        expect(await db.accounting_entry_failures.count({ where: { store_id: shop.storeId } })).toBe(0);

        // Quedó omitida porque faltaba el costo de la cocina; al entrar, el reintento la mete.
        const late = await cook(false);
        await decide(late.sale, [line(late.sale.items[0], 'customer_assumes', 'restock')]);
        await as(shop, () => books.onReturnDecisionCost(costs[0]));
        expect(await returnedOf(costs[0].decision_id)).toEqual([]);
        const waiting = await db.accounting_entry_failures.findFirstOrThrow({
          where: { store_id: shop.storeId, source_type: 'return_decision.returned' },
        });
        expect(waiting.error_message).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
        // Quien cambia de modo fiscal solo lo ve pendiente cuando el costo ya entró.
        expect(await as(shop, () => books.noticeCanPost(waiting))).toBe(false);
        await as(shop, late.post);
        expect(await as(shop, () => books.noticeCanPost(waiting))).toBe(true);
        const payload = waiting.event_payload as any;
        const event = { ...payload, entry_date: new Date(payload.entry_date) };
        expect(await as(shop, () => books.retryHoldReason(event))).toBeNull();
        await as(shop, () => books.postRetriedEntry(event));
        expect(await returnedOf(costs[0].decision_id)).toEqual([6000]);
      },
    );

    /**
     * Como dueño de un restaurante, quiero que devolver en dinero un plato de varios mueva
     * solo su costo, para que el inventario contable coincida con la bodega.
     */
    it.each([
      ['restock', 'write_off'],
      ['write_off', 'restock'],
    ] as const)('QUI-1419: dos platos en dos reembolsos (%s y %s): cada uno mueve su costo', async (...actions) => {
      const shop = await openShop();
      const books = await openBooks(shop);
      const rice = await addProduct(shop, 1000);
      const dish = await addProduct(shop, 0, { product_type: 'prepared', track_inventory: false });
      const kds = await db.kds.create({
        data: { store_id: shop.storeId, name: 'Cocina', code: `K-${run}-${++sequence}` },
      });
      const sale = await sell(
        shop,
        [{ product_id: dish, quantity: 2, extra: { inventory_consumed_at_fire: true } }],
        { deliver: false },
      );
      await as(shop, () =>
        prisma.$transaction((tx: any) =>
          stock.updateStock(
            {
              product_id: rice, location_id: shop.locationId, quantity_change: -20,
              movement_type: 'consumption' as any, reason: 'Cocina', create_movement: true,
              order_item_id: sale.items[0], user_id: user.id,
            },
            tx,
          ),
        ),
      );
      const ticket = await db.kitchen_tickets.create({
        data: {
          store_id: shop.storeId, order_id: sale.id, kds_id: kds.id,
          items: { create: [{ order_item_id: sale.items[0], product_id: dish, quantity: 2 }] },
        },
      });
      await as(shop, () =>
        books.onKitchenFired({
          order_id: sale.id, organization_id: organizationId, store_id: shop.storeId,
          total_cost: 12000, consumed_line_count: 1, kitchen_ticket_id: ticket.id,
        }),
      );

      const dish_entries = () =>
        db.accounting_entries.findMany({
          where: { store_id: shop.storeId, source_type: 'order_item.refund_dish_disposition' },
          orderBy: { id: 'asc' },
        });
      const flow = refundFlow as any;
      flow.kitchenFireService = {
        cancelTicketItemsForRefund: async () => ({ cancelledTicketIds: [], updatedTicketIds: [] }),
      };
      flow.autoEntryService = books;
      try {
        for (const [index, action] of actions.entries()) {
          await decide(sale, [line(sale.items[0], 'refund', action)], { money: cash });
          // El primero ya mueve lo suyo, sin esperar a que la línea se devuelva completa.
          expect((await dish_entries()).map((entry) => Number(entry.total_debit))).toEqual(
            Array(index + 1).fill(6000),
          );
        }
      } finally {
        flow.kitchenFireService = undefined;
        flow.autoEntryService = undefined;
      }

      const refund_items = await db.refund_items.findMany({
        where: { order_item_id: sale.items[0] }, orderBy: { id: 'asc' },
      });
      expect((await dish_entries()).map((entry) => entry.source_id)).toEqual(
        refund_items.map((row) => row.id),
      );
      // Vuelve a la bodega el arroz de un plato y los libros dicen lo mismo.
      expect(await onHand(shop, rice)).toBe(990);
      const balance: Record<string, number> = {};
      const rows = await db.accounting_entry_lines.findMany({
        where: { entry: { store_id: shop.storeId } },
        include: { account: { select: { code: true } } },
      });
      for (const row of rows) {
        const group = row.account.code.slice(0, 2);
        balance[group] =
          (balance[group] ?? 0) + Number(row.debit_amount) - Number(row.credit_amount);
      }
      expect(balance).toEqual({ '14': -6000, '52': 6000, '61': 0 });

      // El mismo reembolso avisado otra vez no agrega otro asiento.
      await as(shop, () =>
        books.onPreparedDishDisposition({
          order_id: sale.id, order_item_id: sale.items[0], refund_item_id: refund_items[0].id,
          organization_id: organizationId, store_id: shop.storeId, disposition: 'waste', total_cost: 6000,
        }),
      );
      expect(await dish_entries()).toHaveLength(2);
      expect(await db.accounting_entry_failures.count({ where: { store_id: shop.storeId } })).toBe(0);
    });

    it('QUI-1419: anular una entrega solo resta el costo que ella cargó', async () => {
      const shop = await openShop();
      const books = await openBooks(shop);
      for (const is_booked of [false, true]) {
        const note = await db.dispatch_notes.create({
          data: {
            store_id: shop.storeId, dispatch_number: `R-${run}-${++sequence}`, customer_id: customerId,
            customer_name: 'Cliente', emission_date: new Date(), updated_at: new Date(),
            status: 'voided', delivered_at: new Date(), voided_at: new Date(),
          } as any,
        });
        const event = {
          dispatch_note_id: note.id, dispatch_number: note.dispatch_number,
          organization_id: organizationId, store_id: shop.storeId, total_cost: 600,
        };
        if (is_booked) await as(shop, () => books.onDispatchNoteDelivered(event));
        await as(shop, () =>
          books.onDispatchNoteVoided({
            ...event, direction: 'outbound', subtype: 'customer_delivery', occurred_at: new Date(),
          }),
        );
        const voids = await db.accounting_entries.findMany({
          where: { store_id: shop.storeId, source_type: 'dispatch_note.void', source_id: note.id },
        });
        expect(voids.map((entry) => Number(entry.total_debit))).toEqual(is_booked ? [600] : []);
      }
    });

    /**
     * Como contador, quiero que cada unidad que vuelve regrese el costo de la salida que la
     * sacó, para que el inventario de los libros valga lo mismo que la bodega.
     */
    describe('QUI-1419: cada unidad regresa el costo de la salida que la sacó', () => {
      let restocked: RefundRestockCostEvent[] = [];
      const listen = (event: RefundRestockCostEvent) => restocked.push(event);
      beforeEach(() => {
        restocked = [];
        events.on(REFUND_RESTOCK_COST_EVENT, listen);
      });
      afterEach(() => events.off(REFUND_RESTOCK_COST_EVENT, listen));

      const entriesOf = async (shop: Shop) =>
        (
          await db.accounting_entries.findMany({ where: { store_id: shop.storeId }, orderBy: { id: 'asc' } })
        ).map((entry) => [entry.source_type, Number(entry.total_debit)]);
      const stockValue = async (shop: Shop, product_id: number) => {
        const level = await db.stock_levels.findFirstOrThrow({
          where: { product_id, location_id: shop.locationId },
        });
        return Math.round(level.quantity_on_hand * Number(level.cost_per_unit));
      };
      /** Lo que hoy cuesta el producto: la reposición sale a ese costo. */
      const reprice = (product_id: number, cost_per_unit: number) =>
        db.stock_levels.updateMany({ where: { product_id }, data: { cost_per_unit } });
      const saleEntry = (books: AutoEntryService, sale: Sale, total_cost: number) =>
        as(sale.shop, () =>
          books.onOrderCompleted({
            order_id: sale.id, organization_id: organizationId, store_id: sale.shop.storeId, total_cost,
          }),
        );

      it.each([
        ['más barata', 400],
        ['más cara', 900],
      ])('reposición %s que la venta: el reembolso regresa el de la reposición', async (_case, cost) => {
        const shop = await openShop();
        const books = await openBooks(shop);
        const product = await addProduct(shop);
        const sale = await sell(shop, [{ product_id: product }]);
        await saleEntry(books, sale, 600);
        await reprice(product, cost);
        const before = await stockValue(shop, product);

        await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
        const [{ decision_id }] = costs;
        await as(shop, () => books.onReturnDecisionCost(costs[0]));
        await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
        await as(shop, () => books.onRefundRestocked(restocked[0]));

        expect(restocked).toMatchObject([{ total_cost: cost, cost_exits: [{ decision_id, cost }] }]);
        expect(await entriesOf(shop)).toEqual([
          ['order.completed', 600], ['return_decision.delivered', cost], ['refund.restocked', cost],
        ]);
        // Salió y volvió la misma unidad: la bodega vale lo de antes de reponer.
        expect(await stockValue(shop, product)).toBe(before);
      });

      it('dos vendidas y una repuesta: vuelve primero la repuesta y luego la de la venta', async () => {
        const shop = await openShop();
        const books = await openBooks(shop);
        const product = await addProduct(shop);
        const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
        await saleEntry(books, sale, 1200);
        await reprice(product, 900);
        await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
        await as(shop, () => books.onReturnDecisionCost(costs[0]));
        for (const refund of [0, 1]) {
          await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
          await as(shop, () => books.onRefundRestocked(restocked[refund]));
        }
        expect(restocked.map((event) => event.total_cost)).toEqual([900, 600]);
        expect((await entriesOf(shop)).slice(2)).toEqual([
          ['refund.restocked', 900], ['refund.restocked', 600],
        ]);
      });

      it.each([
        ['reembolso', 'refund', 'refund.restocked'],
        ['decisión sin dinero', 'customer_assumes', 'return_decision.returned'],
      ] as const)(
        'dos remisiones, una sin su costo en los libros (%s): solo vuelve el de la otra',
        async (_case, decision, source_type) => {
          const shop = await openShop();
          const books = await openBooks(shop);
          const ids = [await addProduct(shop), await addProduct(shop)];
          const sale = await sell(shop, ids.map((product_id) => ({ product_id })), { deliver: false });
          for (const order_item_id of sale.items) {
            const note = await db.dispatch_notes.create({
              data: {
                store_id: shop.storeId, dispatch_number: `R-${run}-${++sequence}`, customer_id: customerId,
                customer_name: 'Cliente', emission_date: new Date(), updated_at: new Date(),
                order_id: sale.id, status: 'delivered', delivered_at: new Date(),
              } as any,
            });
            await as(shop, () =>
              commit.commitOrderLines(sale.id, [order_item_id], {
                blockOnInsufficient: true, reason: `Despacho remisión #${note.id}`,
              }),
            );
            // Solo la primera entrega quedó en los libros.
            if (order_item_id === sale.items[0]) {
              await as(shop, () =>
                books.onDispatchNoteDelivered({
                  dispatch_note_id: note.id, dispatch_number: note.dispatch_number,
                  organization_id: organizationId, store_id: shop.storeId, total_cost: 600,
                }),
              );
            }
          }
          // Primero la que no está en los libros: la otra no le presta su costo.
          for (const item of [sale.items[1], sale.items[0]]) {
            await decide(
              sale, [line(item, decision, 'restock')], decision === 'refund' ? { money: cash } : {},
            );
          }
          for (const event of restocked) await as(shop, () => books.onRefundRestocked(event));
          for (const event of costs) await as(shop, () => books.onReturnDecisionCost(event));
          expect(await entriesOf(shop)).toEqual([
            ['dispatch_note.delivered', 600], [source_type, 600],
          ]);
          const [booked] = await db.accounting_entries.findMany({
            where: { store_id: shop.storeId, source_type },
          });
          const last = decision === 'refund' ? restocked[1].refund_id : costs[1].decision_id;
          expect(booked.source_id).toBe(last);
        },
      );

      it('anular una devolución sin asiento de recepción no reversa nada; con él, lo que cargó', async () => {
        const shop = await openShop();
        const books = await openBooks(shop);
        for (const received of [0, 300, 600]) {
          const product = await addProduct(shop);
          const sale = await sell(shop, [{ product_id: product }]);
          await saleEntry(books, sale, 600);
          const note = await returnNote(sale, product, 1);
          const event = {
            dispatch_note_id: note.id, dispatch_number: note.dispatch_number,
            organization_id: organizationId, store_id: shop.storeId, subtype: 'customer_return',
            occurred_at: new Date(),
          };
          if (received > 0) {
            await as(shop, () => books.onDispatchNoteReceived({ ...event, total_cost: received }));
          }
          // Hoy el producto cuesta $700; entró a $600.
          await as(shop, () =>
            books.onDispatchNoteVoided({
              ...event, direction: 'inbound', total_cost: 700, received_cost: 600,
            }),
          );
          const voids = await db.accounting_entries.findMany({
            where: { store_id: shop.storeId, source_type: 'dispatch_note.void', source_id: note.id },
          });
          expect(voids.map((entry) => Number(entry.total_debit))).toEqual(
            received === 0 ? [] : [received === 600 ? 700 : 350],
          );
        }
      });
    });

    it('sin existencias lo dice, no mueve nada y deja elegir otra opción', async () => {
      const shop = await openShop();
      const product = await addProduct(shop, 1);
      const sale = await sell(shop, [{ product_id: product }]);
      expect(await codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off')])))
        .toBe('RET_DECISION_STOCK_001');
      expect(await rowsOf(sale)).toEqual([]);
      expect(await onHand(shop, product)).toBe(0);
      expect(costs).toEqual([]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'no_return')]);
      expect(await rowsOf(sale)).toHaveLength(1);
    });

    it('queda pendiente, no se cobra ni se devuelve mientras tanto, y se entrega una sola vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop, 1);
      const sale = await sell(shop, [{ product_id: product }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off', { replace_later: true })]);
      const [row] = await rowsOf(sale);
      expect(row.replacement_status).toBe('pending');
      expect(costs).toEqual([]);
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      expect(lines[0]).toMatchObject({ available: 0, pending_replacement: 1 });
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'refund', 'no_return')], { money: cash })),
      ).toBe('RET_DECISION_QUANTITY_001');

      const deliver = () => as(shop, () => returns.deliver(sale.id, row.id, {}, user));
      expect(await codeOf(deliver())).toBe('RET_DECISION_STOCK_001');
      await db.stock_levels.updateMany({
        where: { product_id: product }, data: { quantity_on_hand: 5, quantity_available: 5 },
      });
      const codes = await Promise.all([codeOf(deliver()), codeOf(deliver())]);
      expect(codes.sort()).toEqual(['RET_DECISION_PENDING_001', 'sin error']);
      expect(await onHand(shop, product)).toBe(4);
      expect(costs).toHaveLength(1);
      expect((await rowsOf(sale))[0]).toMatchObject({
        replacement_status: 'delivered', replacement_by_user_id: user.id,
      });
    });

    it('si ya no se repone, las unidades vuelven a quedar por decidir', async () => {
      const shop = await openShop();
      const product = await addProduct(shop, 1);
      const sale = await sell(shop, [{ product_id: product }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off', { replace_later: true })]);
      const [row] = await rowsOf(sale);
      await as(shop, () => returns.cancel(sale.id, row.id, user));
      // La unidad ya está en la tienda: se devuelve el dinero, pero no entra otra vez.
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash })),
      ).toBe('RET_DECISION_ALREADY_BACK_001');
      await decide(sale, [line(sale.items[0], 'refund', 'no_return')], { money: cash });
      expect(await onHand(shop, product)).toBe(0);
      expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(1);
    });

    it('la tienda que permite vender sin existencias también puede reponer', async () => {
      const shop = await openShop({ inventory: { allow_negative_stock: true } });
      const product = await addProduct(shop, 1);
      const sale = await sell(shop, [{ product_id: product }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      expect(await onHand(shop, product)).toBe(-1);
    });

    it('saca el empaque completo, la variante vendida y los productos del combo', async () => {
      const shop = await openShop();
      const pack = await addProduct(shop, 24);
      const packed = await sell(shop, [
        { product_id: pack, quantity: 2, extra: { stock_units_consumed: 12 } },
      ]);
      expect(await onHand(shop, pack)).toBe(12);
      await decide(packed, [line(packed.items[0], 'replace', 'write_off')]);
      expect(await onHand(shop, pack)).toBe(6);

      const shirt = await addProduct(shop, 0);
      const variant = await db.product_variants.create({
        data: { product_id: shirt, sku: `S-${run}`, name: 'Talla M' } as any,
      });
      await db.stock_levels.create({
        data: {
          product_id: shirt, product_variant_id: variant.id, location_id: shop.locationId,
          quantity_on_hand: 5, quantity_available: 5, cost_per_unit: 700,
        },
      });
      const sized = await sell(shop, [
        { product_id: shirt, extra: { product_variant_id: variant.id } },
      ]);
      await decide(sized, [line(sized.items[0], 'replace', 'write_off')]);
      expect(await onHand(shop, shirt, variant.id)).toBe(3);

      const [soap, towel] = [await addProduct(shop), await addProduct(shop)];
      const kit = await addProduct(shop, 0, { is_combo: true, track_inventory: false });
      await db.recipes.create({
        data: {
          store_id: shop.storeId, product_id: kit, yield_quantity: 1, yield_unit: 'un', is_active: true,
          items: {
            create: [
              { component_product_id: soap, quantity: 2 },
              { component_product_id: towel, quantity: 1 },
            ],
          },
        } as any,
      });
      const combo = await sell(shop, [{ product_id: kit, quantity: 2 }]);
      expect([await onHand(shop, soap), await onHand(shop, towel)]).toEqual([6, 8]);
      costs = [];
      await decide(combo, [line(combo.items[0], 'replace', 'no_return')]);
      expect([await onHand(shop, soap), await onHand(shop, towel)]).toEqual([4, 7]);
      expect(costs).toMatchObject([{ movement: 'delivered', total_cost: 1800 }]);
    });

    it('un plato vuelve a sacar sus insumos, y si el cliente lo asume pueden volver', async () => {
      const shop = await openShop();
      const rice = await addProduct(shop, 1000);
      const dish = await addProduct(shop, 0, { product_type: 'prepared', track_inventory: false });
      const sale = await sell(
        shop,
        [{ product_id: dish, quantity: 2, extra: { fulfillment_destination: 'production' } }],
        { deliver: false },
      );
      await as(shop, () =>
        prisma.$transaction((tx: any) =>
          stock.updateStock(
            {
              product_id: rice, location_id: shop.locationId, quantity_change: -300,
              movement_type: 'consumption' as any, reason: 'Cocina', create_movement: true,
              order_item_id: sale.items[0], user_id: user.id,
            },
            tx,
          ),
        ),
      );
      expect(await onHand(shop, rice)).toBe(700);
      await decide(sale, [line(sale.items[0], 'replace', 'no_return')]);
      expect(await onHand(shop, rice)).toBe(550);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await onHand(shop, rice)).toBe(700);
    });

    it('con seriales, la persona elige cuál entrega y el cambio queda en la venta', async () => {
      const shop = await openShop();
      const phone = await addProduct(shop, 3, { requires_serial_numbers: true });
      for (const n of [1, 2, 3]) {
        await db.inventory_serial_numbers.create({
          data: { product_id: phone, serial_number: `IMEI-${run}-${n}`, location_id: shop.locationId },
        });
      }
      const sale = await sell(shop, [{ product_id: phone }], { order: { delivery_type: 'pickup' } });
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      const [sold] = lines[0].sold_serials;
      const [next] = lines[0].available_serials;
      expect(lines[0]).toMatchObject({ is_serialized: true, serials_per_unit: 1, replaceable: 2 });
      expect(await codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off')])))
        .toBe('RET_DECISION_SERIAL_001');
      await decide(sale, [
        line(sale.items[0], 'replace', 'write_off', {
          returned_serial_ids: [sold.id], replacement_serial_ids: [next.id],
        }),
      ]);
      const status = async (id: number) =>
        (await db.inventory_serial_numbers.findUniqueOrThrow({ where: { id } })).status;
      expect(await status(next.id)).toBe('sold');
      expect(await status(sold.id)).not.toBe('in_stock');
      expect(await status(sold.id)).not.toBe('sold');
      const after = await as(shop, () => returns.getOptions(sale.id));
      expect(after.lines[0].sold_serials.map((serial) => serial.id)).toEqual([next.id]);
      expect((await rowsOf(sale))[0]).toMatchObject({
        returned_serials: sold.serial_number, replacement_serials: next.serial_number,
      });
    });
  });

  describe('Lo que ya pasó con el pedido', () => {
    it('una remisión anulada y entregada otra vez no repone el doble', async () => {
      const shop = await openShop();
      const soap = await addProduct(shop);
      const kit = await addProduct(shop, 0, { is_combo: true, track_inventory: false });
      await db.recipes.create({
        data: {
          store_id: shop.storeId, product_id: kit, yield_quantity: 1, yield_unit: 'un', is_active: true,
          items: { create: [{ component_product_id: soap, quantity: 2 }] },
        } as any,
      });
      const plain = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: plain }, { product_id: kit }]);
      await db.order_items.updateMany({
        where: { order_id: sale.id }, data: { inventory_committed: false },
      });
      await as(shop, () =>
        commit.commitOrderDelivery(sale.id, {
          movementType: 'sale', blockOnInsufficient: true, consumeSerials: true, reason: 'Otra entrega',
        }),
      );
      const before = [await onHand(shop, plain), await onHand(shop, soap)];
      expect(before).toEqual([8, 6]);
      await decide(sale, [
        line(sale.items[0], 'replace', 'no_return'), line(sale.items[1], 'replace', 'no_return'),
      ]);
      expect([await onHand(shop, plain), await onHand(shop, soap)]).toEqual([7, 4]);
    });

    it('lo que volvió con una remisión no se decide otra vez, y al revés tampoco se recibe', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 3 }]);
      await returnNote(sale, product, 2);
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      expect(lines[0]).toMatchObject({ available: 3, decidable: 1, held: 1 });
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off', { quantity: 2 })])),
      ).toBe('RET_DECISION_QUANTITY_001');
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      const late = await returnNote(sale, product, 1, 'confirmed');
      const receive = () => prisma.$transaction((tx: any) => assertReturnNoteFits(tx, late));
      expect(await codeOf(as(shop, receive))).toBe('RET_DECISION_ALREADY_BACK_001');
    });

    it('devolver el dinero de lo que ya volvió con una remisión no lo mete otra vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 3 }]);
      await returnNote(sale, product, 1);
      const before = await onHand(shop, product);
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      expect(lines[0]).toMatchObject({ available: 3, returnable: 2, held: 2 });
      const back = (decision: 'refund' | 'store_credit', quantity: number, action: 'restock' | 'no_return') =>
        decide(sale, [line(sale.items[0], decision, action, { quantity })], { money: cash });

      for (const decision of ['refund', 'store_credit'] as const) {
        expect(await codeOf(back(decision, 3, 'restock'))).toBe('RET_DECISION_ALREADY_BACK_001');
      }
      expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(0);
      expect(await onHand(shop, product)).toBe(before);

      // Las dos que tenía el cliente sí entran; de la otra solo sale el dinero.
      await back('refund', 2, 'restock');
      expect(await onHand(shop, product)).toBe(before + 2);
      expect(await codeOf(back('refund', 1, 'restock'))).toBe('RET_DECISION_ALREADY_BACK_001');
      const { refunds } = await back('refund', 1, 'no_return');
      expect(refunds.map((row) => Number(row.amount))).toEqual([1000]);
      expect(await onHand(shop, product)).toBe(before + 2);
    });

    for (const how of ['decisión', 'remisión'] as const) {
      for (const first of ['restock', 'no_return'] as const) {
        it(`dos unidades y una ya volvió por ${how}: en dos devoluciones, primero ${first}`, async () => {
          const shop = await openShop();
          const product = await addProduct(shop);
          const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
          // La remisión de prueba no mueve existencias: solo la decisión suma la que volvió.
          if (how === 'decisión') await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
          else await returnNote(sale, product, 1);
          const before = await onHand(shop, product);
          const back = (action: 'restock' | 'no_return', quantity = 1) =>
            decide(sale, [line(sale.items[0], 'refund', action, { quantity })], { money: cash });

          const { lines } = await as(shop, () => returns.getOptions(sale.id));
          expect(lines[0]).toMatchObject({ available: 2, returnable: 1, held: 1 });
          expect(await codeOf(back('restock', 2))).toBe('RET_DECISION_ALREADY_BACK_001');

          await back(first);
          const second = first === 'restock' ? 'no_return' : 'restock';
          if (second === 'no_return') {
            expect(await codeOf(back('restock'))).toBe('RET_DECISION_ALREADY_BACK_001');
          }
          await back(second);
          expect(await onHand(shop, product)).toBe(before + 1);
          const refunds = await db.refunds.findMany({ where: { order_id: sale.id } });
          expect(refunds.map((row) => Number(row.amount))).toEqual([1000, 1000]);
          expect(await codeOf(back('no_return'))).not.toBe('sin error');
          expect(await onHand(shop, product)).toBe(before + 1);
        });
      }
    }

    it('reponer dos cuando una ya volvió: la que estaba y luego la que falta, cada una entra una vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await onHand(shop, product)).toBe(9);
      await decide(sale, [line(sale.items[0], 'replace', 'no_return')]);
      expect(await onHand(shop, product)).toBe(8);
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      expect(lines[0]).toMatchObject({ available: 2, decidable: 2, held: 2 });
      await decide(sale, [line(sale.items[0], 'replace', 'restock')]);
      expect(await onHand(shop, product)).toBe(8);
    });

    for (const first of ['no_return', 'restock'] as const) {
      it(`reponer con serial cuando una ya volvió, primero ${first}: cada serial queda donde está`, async () => {
        const shop = await openShop();
        const phone = await addProduct(shop, 5, { requires_serial_numbers: true });
        for (const n of [1, 2, 3, 4, 5]) {
          await db.inventory_serial_numbers.create({
            data: { product_id: phone, serial_number: `RS-${sequence}-${run}-${n}`, location_id: shop.locationId },
          });
        }
        const sale = await sell(shop, [{ product_id: phone, quantity: 2 }], { order: { delivery_type: 'pickup' } });
        const options = async () => (await as(shop, () => returns.getOptions(sale.id))).lines[0];
        const start = await options();
        const [a, b] = start.sold_serials.map((serial) => serial.id);
        const [c, d] = start.available_serials.map((serial) => serial.id);
        const swap = (action: 'restock' | 'no_return', extra: object) =>
          decide(sale, [line(sale.items[0], 'replace', action, extra)]);
        await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock', { returned_serial_ids: [a] })]);

        if (first === 'no_return') {
          // Se repone A, que está en la tienda: el cliente conserva B.
          await swap('no_return', { replacement_serial_ids: [c] });
          expect((await options()).sold_serials.map((serial) => serial.id).sort()).toEqual([b, c].sort());
          expect((await rowsOf(sale))[1].returned_serials).toBeNull();
          expect(await codeOf(swap('restock', { replacement_serial_ids: [d] }))).toBe('RET_DECISION_SERIAL_001');
          await swap('restock', { returned_serial_ids: [b], replacement_serial_ids: [d] });
        } else {
          await swap('restock', { returned_serial_ids: [b], replacement_serial_ids: [c] });
          await swap('no_return', { replacement_serial_ids: [d] });
        }

        expect((await options()).sold_serials.map((serial) => serial.id).sort()).toEqual([c, d].sort());
        const rows = await db.inventory_serial_numbers.findMany({ where: { id: { in: [a, b, c, d] } } });
        const status = new Map(rows.map((row) => [row.id, String(row.status)]));
        expect([a, b, c, d].map((id) => status.get(id))).toEqual(['in_stock', 'in_stock', 'sold', 'sold']);
        expect(await onHand(shop, phone)).toBe(3);
      });
    }

    it('reponer tres con serial cuando una ya volvió: solo dejan la venta los dos del cliente', async () => {
      const shop = await openShop();
      const phone = await addProduct(shop, 9, { requires_serial_numbers: true });
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
        await db.inventory_serial_numbers.create({
          data: { product_id: phone, serial_number: `RT-${sequence}-${run}-${n}`, location_id: shop.locationId },
        });
      }
      const sale = await sell(shop, [{ product_id: phone, quantity: 4 }], { order: { delivery_type: 'pickup' } });
      const options = async () => (await as(shop, () => returns.getOptions(sale.id))).lines[0];
      const start = await options();
      const [a, b, c, d] = start.sold_serials.map((serial) => serial.id);
      const next = start.available_serials.slice(0, 3).map((serial) => serial.id);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock', { returned_serial_ids: [a] })]);
      await decide(sale, [
        line(sale.items[0], 'replace', 'no_return', {
          quantity: 3, returned_serial_ids: [b, c], replacement_serial_ids: next,
        }),
      ]);
      expect((await options()).sold_serials.map((serial) => serial.id).sort()).toEqual([d, ...next].sort());
    });

    for (const decision of ['refund', 'store_credit'] as const) {
      it(`${decision}: una ya volvió y la otra no va a volver: sale todo junto y nada entra a bodega`, async () => {
        const shop = await openShop();
        const product = await addProduct(shop);
        const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
        await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
        const before = await onHand(shop, product);
        const all = [line(sale.items[0], decision, 'no_return', { quantity: 2 })];
        const { refunds } = await decide(sale, all, { money: cash });
        expect(refunds.map((row) => Number(row.amount))).toEqual([2000]);
        expect(await onHand(shop, product)).toBe(before);
        // No queda ninguna por devolver que pueda entrar otra vez.
        expect(await codeOf(decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash })))
          .not.toBe('sin error');
        expect(await onHand(shop, product)).toBe(before);
      });
    }

    it('para devolver todo en un solo reembolso, primero se registra que la otra volvió', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      await decide(sale, [line(sale.items[0], 'refund', 'no_return', { quantity: 2 })], { money: cash });
      expect(await onHand(shop, product)).toBe(10);
      const refunds = await db.refunds.findMany({ where: { order_id: sale.id } });
      expect(refunds.map((row) => Number(row.amount))).toEqual([2000]);
    });

    it('una remisión de un pedido sin decisiones se recibe como siempre', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const note = await returnNote(sale, product, 5, 'confirmed');
      expect(await codeOf(as(shop, () => prisma.$transaction((tx: any) => assertReturnNoteFits(tx, note)))))
        .toBe('sin error');
    });

    it('un serial que no volvió sale de la venta; si ya no se repone, vuelve a ella', async () => {
      const shop = await openShop();
      const phone = await addProduct(shop, 4, { requires_serial_numbers: true });
      for (const n of [1, 2, 3, 4]) {
        await db.inventory_serial_numbers.create({
          data: { product_id: phone, serial_number: `SN-${sequence}-${run}-${n}`, location_id: shop.locationId },
        });
      }
      const sale = await sell(shop, [{ product_id: phone, quantity: 2 }], { order: { delivery_type: 'pickup' } });
      const sold = async () =>
        (await as(shop, () => returns.getOptions(sale.id))).lines[0].sold_serials.map((row) => row.id);
      const [kept, lost] = await sold();
      const [next] = (await as(shop, () => returns.getOptions(sale.id))).lines[0].available_serials;
      const swap = (extra: object) => decide(sale, [line(sale.items[0], 'replace', 'no_return', extra)]);
      expect(await codeOf(swap({ replacement_serial_ids: [next.id] }))).toBe('RET_DECISION_SERIAL_001');

      await swap({ replace_later: true, returned_serial_ids: [lost] });
      expect(await sold()).toEqual([kept]);
      const [row] = await rowsOf(sale);
      await as(shop, () => returns.cancel(sale.id, row.id, user));
      expect((await sold()).sort()).toEqual([kept, lost].sort());

      await swap({ replacement_serial_ids: [next.id], returned_serial_ids: [lost] });
      expect((await sold()).sort()).toEqual([kept, next.id].sort());
    });
  });

  describe('El cliente lo asume', () => {
    it('si se queda con el producto, nada se mueve y queda registrado', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }], { paid: 0, state: 'delivered' });
      const before = await moneyOf(sale);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'no_return')], {
        reason: 'Producto dañado',
      });
      expect(await moneyOf(sale)).toBe(before);
      expect(await onHand(shop, product)).toBe(9);
      expect(costs).toEqual([]);
      expect(await rowsOf(sale)).toMatchObject([
        { decision: 'customer_assumes', reason: 'Producto dañado', decided_by_user_id: user.id },
      ]);
    });

    it('si el producto queda en la tienda, vuelve a la venta una sola vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const before = await moneyOf(sale);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      expect(await moneyOf(sale)).toBe(before);
      expect(await onHand(shop, product)).toBe(10);
      expect(costs).toMatchObject([{ movement: 'returned', total_cost: 600 }]);
      expect(await codeOf(decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')])))
        .toBe('RET_DECISION_ALREADY_BACK_001');
      expect(await onHand(shop, product)).toBe(10);
    });
  });

  describe('Dinero', () => {
    it('una decisión por producto: uno se devuelve, otro queda a favor y otro se repone', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop), await addProduct(shop), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })));
      const result = await decide(
        sale,
        [
          line(sale.items[0], 'refund', 'restock'),
          line(sale.items[1], 'store_credit', 'write_off'),
          line(sale.items[2], 'replace', 'no_return'),
        ],
        { money: cash },
      );
      expect(result.refunds.map((row) => [row.refund_method, Number(row.amount)])).toEqual([
        ['cash', 1000], ['store_credit', 1000],
      ]);
      expect(wallet.creditForRefund).toHaveBeenCalledTimes(1);
      const rows = await rowsOf(sale);
      expect(rows.map((row) => [row.decision, row.refund_id != null]).sort()).toEqual([
        ['refund', true], ['replace', false], ['store_credit', true],
      ]);
      expect(await Promise.all(ids.map((id) => onHand(shop, id)))).toEqual([10, 9, 8]);
    });

    const withShipping = {
      paid: 2220,
      order: { shipping_cost: 200, tip_amount: 20, grand_total: 2220, remaining_balance: 0 },
    };
    const shippingOf = async (sale: Sale) =>
      (await db.refunds.findMany({ where: { order_id: sale.id }, orderBy: { id: 'asc' } })).map(
        (row) => [row.refund_method, Number(row.shipping_refund), Number(row.amount)],
      );

    it('dinero y saldo a favor: entre los dos devuelven todo el envío, y la propina una sola vez', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })), withShipping);
      const result = await decide(
        sale,
        [line(sale.items[0], 'refund', 'restock'), line(sale.items[1], 'store_credit', 'restock')],
        { money: { refund_method: 'cash', include_shipping: true, tip_mode: 'full' } },
      );
      expect(result.money_error).toBeNull();
      expect(await shippingOf(sale)).toEqual([['cash', 100, 1120], ['store_credit', 100, 1100]]);
      const order = await db.orders.findUniqueOrThrow({ where: { id: sale.id } });
      expect(order.state).toBe('refunded');
    });

    it('sin entregar: el primer reembolso saca su producto del pedido y el envío no cambia', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop), await addProduct(shop), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })), {
        deliver: false, state: 'processing', paid: 3300,
        order: { shipping_cost: 300, grand_total: 3300, remaining_balance: 0 },
      });
      // Lo que hace la cancelación real con los totales: la línea sale y el envío se queda.
      const flow = jest.spyOn(refundFlow as any, 'resolveOrderFlowService').mockResolvedValue({
        getOrder: async () => ({}),
        cancelRefundedUndeliveredLinesInTx: async (tx: any, _order: unknown, lines: any[]) => {
          await tx.order_items.updateMany({
            where: { id: { in: lines.map((row) => row.orderItemId) } },
            data: { cancelled_at: new Date() },
          });
          await tx.orders.update({
            where: { id: sale.id },
            data: {
              subtotal_amount: { decrement: 1000 * lines.length },
              grand_total: { decrement: 1000 * lines.length },
            },
          });
        },
      });
      const result = await decide(
        sale,
        [line(sale.items[0], 'refund', 'restock'), line(sale.items[1], 'store_credit', 'restock')],
        { money: { refund_method: 'cash', include_shipping: true } },
      );
      flow.mockRestore();
      expect(result.money_error).toBeNull();
      expect(await shippingOf(sale)).toEqual([['cash', 100, 1100], ['store_credit', 100, 1100]]);
    });

    it('si el dinero no se puede devolver, tampoco se repone nada', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })), {
        paid: 0, state: 'delivered',
      });
      expect(
        await codeOf(
          decide(
            sale,
            [line(sale.items[0], 'refund', 'restock'), line(sale.items[1], 'replace', 'write_off')],
            { money: cash },
          ),
        ),
      ).not.toBe('sin error');
      expect(await rowsOf(sale)).toEqual([]);
      expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(0);
      expect(await Promise.all(ids.map((id) => onHand(shop, id)))).toEqual([9, 9]);
    });

    it('una parte del dinero: el producto vuelve y el pedido baja solo eso', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const result = await decide(sale, [line(sale.items[0], 'partial_refund', 'restock')], {
        partial: { amount: 400, refund_method: 'cash', order_effect: 'discount', expected_paid: 1000 },
      });
      expect(result.refunds.map((row) => [Number(row.amount), row.state])).toEqual([[400, 'completed']]);
      expect(await onHand(shop, product)).toBe(10);
      expect((await rowsOf(sale))[0].refund_id).toBe(result.refunds[0].id);
    });
  });

  describe('Una parte del dinero sin que vuelva el producto', () => {
    const part = {
      partial: {
        amount: 400, refund_method: 'cash' as const, order_effect: 'discount' as const, expected_paid: 1000,
      },
    };

    it('pagado y sin entregar: sale el dinero, el producto sigue en el pedido y después se entrega', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }], { deliver: false, state: 'processing' });
      const { lines } = await as(shop, () => returns.getOptions(sale.id));
      expect(lines[0]).toMatchObject({ is_delivered: false, available: 1 });

      const partial = { ...part.partial, payment_id: await paymentOf(sale) };
      // Lo que no ha salido no puede volver.
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'partial_refund', 'restock')], { partial })),
      ).toBe('RET_DECISION_NOT_DELIVERED_001');
      expect(await db.refunds.count({ where: { order_id: sale.id, state: 'completed' } })).toBe(0);

      const result = await decide(sale, [line(sale.items[0], 'partial_refund', 'no_return')], { partial });
      expect(result).toMatchObject({ money_error: null });
      expect(result.refunds.map((row) => [Number(row.amount), row.state])).toEqual([[400, 'completed']]);
      expect(await rowsOf(sale)).toMatchObject([
        { decision: 'partial_refund', inventory_action: 'no_return', refund_id: result.refunds[0].id },
      ]);
      expect(await onHand(shop, product)).toBe(10);
      expect(costs).toEqual([]);
      const order = await db.orders.findUniqueOrThrow({
        where: { id: sale.id }, include: { order_items: true },
      });
      expect(Number(order.grand_total)).toBe(600);
      expect(order.order_items[0]).toMatchObject({ quantity: 1, cancelled_at: null });
      const after = await as(shop, () => returns.getOptions(sale.id));
      expect(after.lines[0]).toMatchObject({ available: 1 });
      await as(shop, () =>
        commit.commitOrderDelivery(sale.id, {
          movementType: 'sale', blockOnInsufficient: true, consumeSerials: true, reason: 'Entrega',
        }),
      );
      expect(await onHand(shop, product)).toBe(9);
    });

    it('lo que ya volvió con una remisión: sale el dinero y no entra otra vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      await returnNote(sale, product, 1);
      const before = await onHand(shop, product);
      const partial = { ...part.partial, payment_id: await paymentOf(sale) };
      expect(
        await codeOf(decide(sale, [line(sale.items[0], 'partial_refund', 'restock')], { partial })),
      ).toBe('RET_DECISION_QUANTITY_001');
      const result = await decide(sale, [line(sale.items[0], 'partial_refund', 'no_return')], { partial });
      expect(result.refunds.map((row) => Number(row.amount))).toEqual([400]);
      expect(await onHand(shop, product)).toBe(before);
    });

    it('no pasa de las unidades del pedido', async () => {
      const shop = await openShop();
      const sale = await sell(shop, [{ product_id: await addProduct(shop) }]);
      expect(
        await codeOf(
          decide(sale, [line(sale.items[0], 'partial_refund', 'no_return', { quantity: 2 })], {
            partial: { ...part.partial, payment_id: await paymentOf(sale) },
          }),
        ),
      ).toBe('RET_DECISION_QUANTITY_001');
    });
  });

  describe('Analíticas', () => {
    const analytics = new FinancialAnalyticsService(
      prisma, { get: async () => undefined, set: async () => undefined } as any,
    );
    const month = (n: number) => ({ date_from: `2025-${n}-01`, date_to: `2025-${n}-30` }) as any;
    const profit = (shop: Shop, n: number) =>
      as(shop, () => analytics.getProfitLossSummary(month(n)));

    it('la utilidad y el reporte cuentan la reposición el mes en que se entregó', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2, extra: { cost_price: 600 } }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      const [replaced, assumed] = await rowsOf(sale);
      // Se decidió en noviembre y se entregó en diciembre.
      await db.order_return_decisions.update({
        where: { id: replaced.id },
        data: { created_at: new Date('2025-11-29T15:00:00Z'), replacement_at: new Date('2025-12-05T15:00:00Z') },
      });
      await db.order_return_decisions.update({
        where: { id: assumed.id }, data: { created_at: new Date('2025-11-29T15:00:00Z') },
      });

      const [november, december] = [await profit(shop, 11), await profit(shop, 12)];
      expect([november.costs.cost_of_goods_sold, december.costs.cost_of_goods_sold]).toEqual([-600, 600]);
      expect([november.bottom_line.net_profit, december.bottom_line.net_profit]).toEqual([600, -600]);
      expect(december.cash.net_profit).toBe(-600);

      const list = (n: number) => as(shop, () => analytics.getReturnsWithoutRefundList(month(n)));
      const summary = (n: number) => as(shop, () => analytics.getRefundsSummary(month(n)));
      expect((await list(11)).data).toMatchObject([{ id: assumed.id, store_cost: 0 }]);
      expect((await list(12)).data).toMatchObject([
        { id: replaced.id, store_cost: 600, created_at: '2025-12-05T15:00:00.000Z' },
      ]);
      expect((await summary(11)).without_refund).toMatchObject({ customer_units: 1, store_cost: 0 });
      expect((await summary(12)).without_refund).toMatchObject({ replaced_units: 1, store_cost: 600 });
    });

    it('sin control de inventario, reponer cuesta lo que costó en la venta, sin asiento', async () => {
      const shop = await openShop();
      const free = { track_inventory: false };
      const plain = await addProduct(shop, 0, free);
      const service = await addProduct(shop, 0, { ...free, product_type: 'service' });
      const dish = await addProduct(shop, 0, { ...free, product_type: 'prepared' });
      const [soap, card] = [await addProduct(shop), await addProduct(shop, 0, free)];
      const kit = await addProduct(shop, 0, { ...free, is_combo: true });
      await db.recipes.create({
        data: {
          store_id: shop.storeId, product_id: kit, yield_quantity: 1, yield_unit: 'un', is_active: true,
          items: {
            create: [
              { component_product_id: soap, quantity: 1 }, { component_product_id: card, quantity: 1 },
            ],
          },
        } as any,
      });
      const at = new Date('2025-11-20T15:00:00Z');
      const day = () =>
        db.order_return_decisions.updateMany({
          where: { store_id: shop.storeId }, data: { created_at: at },
        });
      const delivered = () =>
        db.order_return_decisions.updateMany({
          where: { store_id: shop.storeId, replacement_status: 'delivered' },
          data: { replacement_at: at },
        });
      const seen = async () => {
        await day();
        await delivered();
        const summary = await as(shop, () => analytics.getRefundsSummary(month(11)));
        return [summary.without_refund.store_cost, (await profit(shop, 11)).costs.cost_of_goods_sold];
      };
      const sold = (product_id: number, extra: object = {}) =>
        sell(shop, [{ product_id, quantity: 2, extra: { cost_price: 600, ...extra } }]);

      const damaged = await sold(plain);
      await decide(damaged, [line(damaged.items[0], 'replace', 'write_off')]);
      expect(costs).toEqual([]);
      expect(await seen()).toEqual([600, 600]);

      // Uno por otro igual no cuesta; lo que asume el cliente y vuelve baja el costo.
      const swapped = await sold(plain);
      await decide(swapped, [line(swapped.items[0], 'replace', 'restock')]);
      expect(await seen()).toEqual([600, 600]);
      await decide(swapped, [line(swapped.items[0], 'customer_assumes', 'restock')]);
      expect(await seen()).toEqual([600, 0]);

      // Entregada después, y por paquete de 6.
      const packed = await sold(plain, { stock_units_consumed: 12, cost_price: 100 });
      await decide(packed, [line(packed.items[0], 'replace', 'write_off', { replace_later: true })]);
      expect(await seen()).toEqual([600, 0]);
      const [pending] = await rowsOf(packed);
      await as(shop, () => returns.deliver(packed.id, pending.id, {}, user));
      expect(await seen()).toEqual([1200, 600]);

      for (const product of [service, dish]) {
        const sale = await sold(product);
        await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      }
      expect(await seen()).toEqual([2400, 1800]);
      const cooked = await sold(dish);
      await decide(cooked, [line(cooked.items[0], 'replace', 'restock')]);
      expect(await seen()).toEqual([2400, 1800]);
      expect(costs).toEqual([]);

      // Combo con una parte controlada: lo que falta sale de lo que costó en la venta.
      const combo = await sold(kit, { cost_price: 1000 });
      await decide(combo, [line(combo.items[0], 'replace', 'write_off')]);
      expect(costs).toMatchObject([{ movement: 'delivered', total_cost: 600 }]);
      expect(await seen()).toEqual([3400, 2800]);
    });

    it('el detalle va del más reciente al más antiguo por la fecha que muestra', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 3 }]);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'no_return')]);
      const [late, assumed] = await rowsOf(sale);
      await db.order_return_decisions.update({
        where: { id: late.id },
        data: { created_at: new Date('2025-11-02T15:00:00Z'), replacement_at: new Date('2025-11-25T15:00:00Z') },
      });
      await db.order_return_decisions.update({
        where: { id: assumed.id }, data: { created_at: new Date('2025-11-10T15:00:00Z') },
      });
      const page = (n: number) =>
        as(shop, () => analytics.getReturnsWithoutRefundList({ ...month(11), page: n, limit: 1 }));
      expect(await page(1)).toMatchObject({ total: 2, data: [{ id: late.id }] });
      expect(await page(2)).toMatchObject({ total: 2, data: [{ id: assumed.id }] });
    });

    it('con adiciones, lo que vuelve baja el costo de la venta y no más', async () => {
      const shop = await openShop();
      const [product, addon] = [await addProduct(shop), await addProduct(shop)];
      const order_item_options = {
        create: [{
          store_id: shop.storeId, group_name: 'Extras', option_name: 'Tapa', scope: 'per_unit',
          price_delta: 0, component_type: 'product', component_product_id: addon, quantity: 1,
        }],
      };
      const sale = await sell(shop, [{
        product_id: product,
        extra: { fulfillment_destination: 'stock', cost_price: 600, order_item_options },
      }]);
      const today = new Date().toISOString().slice(0, 10);
      const near = (days: number) =>
        new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
      const now = () =>
        as(shop, () => analytics.getProfitLossSummary({ date_from: near(-1), date_to: near(1) } as any));
      expect((await now()).costs.cost_of_goods_sold).toBe(600);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      const assumed = await now();
      expect(assumed.costs.cost_of_goods_sold).toBe(0);
      expect(assumed.cash.net_profit).toBe(1000);
    });

    it('reponer una unidad que ya había vuelto no le cuesta a la tienda, y la nueva puede volver', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const [changed, late] = [
        await sell(shop, [{ product_id: product }]), await sell(shop, [{ product_id: product }]),
      ];
      // El cliente lo asumía y el dueño cambió de idea.
      await decide(changed, [line(changed.items[0], 'customer_assumes', 'restock')]);
      await decide(changed, [line(changed.items[0], 'replace', 'no_return')]);
      // «Reponer cuando llegue», «Ya no se repone» y al final sí.
      await decide(late, [line(late.items[0], 'replace', 'restock', { replace_later: true })]);
      const [pending] = await rowsOf(late);
      await as(shop, () => returns.cancel(late.id, pending.id, user));
      await decide(late, [line(late.items[0], 'replace', 'no_return')]);
      expect(await onHand(shop, product)).toBe(8);

      await db.order_return_decisions.updateMany({
        where: { store_id: shop.storeId, replacement_status: 'delivered' },
        data: { replacement_at: new Date('2025-11-20T15:00:00Z') },
      });
      const { data } = await as(shop, () => analytics.getReturnsWithoutRefundList(month(11)));
      expect(data.map((row) => [row.replacement_status, row.store_cost])).toEqual([
        ['delivered', 0], ['delivered', 0],
      ]);
      expect((await as(shop, () => analytics.getRefundsSummary(month(11)))).without_refund)
        .toMatchObject({ replaced_units: 2, store_cost: 0 });

      const { lines } = await as(shop, () => returns.getOptions(changed.id));
      expect(lines[0]).toMatchObject({ available: 1, returnable: 1, held: 1 });
      for (const sale of [changed, late]) {
        await decide(sale, [line(sale.items[0], 'refund', 'restock')], { money: cash });
      }
      expect(await onHand(shop, product)).toBe(10);
      expect(await codeOf(decide(changed, [line(changed.items[0], 'customer_assumes', 'restock')])))
        .not.toBe('sin error');
    });
  });

  describe('Ganancias por dinero cobrado cuando el cliente todavía debe', () => {
    const analytics = new FinancialAnalyticsService(
      prisma, { get: async () => undefined, set: async () => undefined } as any,
    );
    const cashProfit = async (shop: Shop, month: number) =>
      (await as(shop, () =>
        analytics.getProfitLossSummary({
          date_from: `2025-${month}-01`, date_to: `2025-${month}-30`,
        } as any),
      )).cash.net_profit;
    const november = new Date('2025-11-20T15:00:00Z');
    const december = new Date('2025-12-05T15:00:00Z');

    it('pagado, vuelve una parte del dinero y la sigue debiendo: gana solo lo que quedó', async () => {
      const shop = await openShop();
      const sale = await sell(shop, [{ product_id: await addProduct(shop), extra: { cost_price: 600 } }]);
      await decide(sale, [line(sale.items[0], 'partial_refund', 'restock')], {
        partial: { amount: 400, refund_method: 'cash', order_effect: 'owed', expected_paid: 1000 },
      });
      await db.payments.updateMany({ where: { order_id: sale.id }, data: { paid_at: november } });
      await db.refunds.updateMany({
        where: { order_id: sale.id }, data: { processed_at: november, created_at: november },
      });
      await db.order_return_decisions.updateMany({
        where: { order_id: sale.id }, data: { created_at: november },
      });
      expect(await cashProfit(shop, 11)).toBe(600);
    });

    it('a crédito sin abonos no hay ganancia hasta que el cliente paga', async () => {
      const shop = await openShop();
      const sale = await sell(shop, [{ product_id: await addProduct(shop), extra: { cost_price: 600 } }], { paid: 0 });
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'restock')]);
      await db.order_return_decisions.updateMany({
        where: { order_id: sale.id }, data: { created_at: november },
      });
      expect(await cashProfit(shop, 11)).toBe(0);
      await db.payments.create({
        data: {
          order_id: sale.id, amount: 1000, currency: 'COP', state: 'succeeded', paid_at: december,
        },
      });
      expect([await cashProfit(shop, 11), await cashProfit(shop, 12)]).toEqual([0, 1000]);
    });

    it('a crédito, cambiar uno por otro igual no da pérdida ni ganancia', async () => {
      const shop = await openShop();
      const sale = await sell(shop, [{ product_id: await addProduct(shop), extra: { cost_price: 600 } }], { paid: 0 });
      await decide(sale, [line(sale.items[0], 'replace', 'restock')]);
      // Volvió en noviembre y la reposición se entregó en diciembre.
      await db.order_return_decisions.updateMany({
        where: { order_id: sale.id }, data: { created_at: november, replacement_at: december },
      });
      expect([await cashProfit(shop, 11), await cashProfit(shop, 12)]).toEqual([0, 0]);
    });
  });

  describe('Dinero que falla o espera', () => {
    it('lo que no se había entregado queda como vuelto a la venta, no como «no volvió»', async () => {
      const shop = await openShop();
      const sale = await sell(shop, [{ product_id: await addProduct(shop) }], {
        deliver: false, state: 'processing',
      });
      // Sacar la línea del pedido se prueba aparte: aquí importa qué queda guardado.
      const flow = jest.spyOn(refundFlow as any, 'resolveOrderFlowService').mockResolvedValue({
        getOrder: async () => ({}), cancelRefundedUndeliveredLinesInTx: async () => undefined,
      });
      await decide(sale, [line(sale.items[0], 'refund', 'no_return')], { money: cash });
      flow.mockRestore();
      const [row] = await rowsOf(sale);
      expect(row).toMatchObject({ decision: 'refund', inventory_action: 'restock' });
      expect(row.location_id).toBe(shop.locationId);
    });

    it('si el saldo a favor falla después del dinero, lo dice, también al repetir el envío', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })));
      const real = refundFlow.createRefund.bind(refundFlow);
      const spy = jest.spyOn(refundFlow, 'createRefund').mockImplementation((id, dto, hook) =>
        dto.refund_method === 'store_credit' ? Promise.reject(new Error('caída')) : real(id, dto, hook));
      const send = () =>
        decide(
          sale,
          [line(sale.items[0], 'refund', 'restock'), line(sale.items[1], 'store_credit', 'restock')],
          { request_key: 'dos-partes', money: cash },
        );
      const first = await send();
      const again = await send();
      spy.mockRestore();
      expect(first.money_error).toContain(`«Línea ${ids[1]}»`);
      expect(again).toMatchObject({ is_repeated: true, money_error: expect.stringContaining(`«Línea ${ids[1]}»`) });
      // El primer envío podría seguir en curso: no manda a repetir sin mirar el pedido.
      expect(first.money_error).toContain('haz esa devolución otra vez');
      expect(again.money_error).toContain('revisa el pedido antes de repetir');
      expect((await rowsOf(sale)).map((row) => row.decision)).toEqual(['refund']);
      expect(await Promise.all(ids.map((id) => onHand(shop, id)))).toEqual([10, 9]);
    });

    it('con una reposición pendiente no sale dinero suelto; el historial dice cómo va el dinero', async () => {
      const shop = await openShop();
      const ids = [await addProduct(shop, 1), await addProduct(shop)];
      const sale = await sell(shop, ids.map((product_id) => ({ product_id })));
      await decide(sale, [line(sale.items[0], 'replace', 'write_off', { replace_later: true })]);
      const part = () =>
        decide(sale, [line(sale.items[1], 'partial_refund', 'no_return')], {
          partial: { amount: 400, refund_method: 'cash', order_effect: 'discount', expected_paid: 2000 },
        });
      expect(await codeOf(part())).toBe('REF_VALIDATE_001');
      const options = await as(shop, () => returnedMoney.getOptions(sale.id));
      expect(options).toMatchObject({ payments: [], blocked_reason: expect.stringContaining('por reponer') });
      const [row] = await rowsOf(sale);
      await as(shop, () => returns.cancel(sale.id, row.id, user));
      await part();
      const [last] = await as(shop, () => returns.list(sale.id));
      expect(last).toMatchObject({ decision: 'partial_refund', refunds: { state: 'completed' } });
    });

    it('un reembolso de Vex queda registrado con la decisión', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const money = await as(shop, () =>
        returns.refund(
          sale.id,
          {
            items: [{ order_item_id: sale.items[0], quantity: 1, inventory_action: 'restock' }],
            include_shipping: false, refund_method: 'cash', reason: 'Vencido',
          } as any,
          { decision: 'refund', request_key: 'vex-1' },
          user,
        ),
      );
      expect(await rowsOf(sale)).toMatchObject([
        { decision: 'refund', refund_id: (money as any).id, reason: 'Vencido', decided_by_user_id: user.id },
      ]);
    });
  });

  describe('Una sola vez', () => {
    it('dos personas deciden la misma unidad a la vez: solo una queda', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const { version } = await as(shop, () => returns.getOptions(sale.id));
      const codes = await Promise.all([
        codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off')], { expected_version: version })),
        codeOf(
          decide(sale, [line(sale.items[0], 'refund', 'restock')], {
            expected_version: version, money: cash,
          }),
        ),
      ]);
      expect(codes.filter((code) => code === 'sin error')).toHaveLength(1);
      expect(await rowsOf(sale)).toHaveLength(1);
    });

    it('el mismo envío repetido, seguido o a la vez, mueve todo una sola vez', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 3 }]);
      const send = (key: string, lines: ReturnDecisionLineDto[], extra = {}) =>
        decide(sale, lines, { request_key: key, ...extra });
      const swap = [line(sale.items[0], 'replace', 'write_off')];
      const twice = await Promise.all([send('a', swap), send('a', swap)]);
      expect(twice.map((result) => result.is_repeated).sort()).toEqual([false, true]);
      expect((await send('a', swap)).is_repeated).toBe(true);
      const back = [line(sale.items[0], 'refund', 'restock')];
      await Promise.all([send('b', back, { money: cash }), send('b', back, { money: cash })]);
      expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(1);
      expect(await onHand(shop, product)).toBe(7);
      expect(await rowsOf(sale)).toHaveLength(2);
    });

    it('otra tienda no ve ni decide el pedido', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }]);
      const foreign: Sale = { ...sale, shop: await openShop() };
      expect(await codeOf(as(foreign.shop, () => returns.getOptions(sale.id)))).toBe('ORD_FIND_001');
      expect(await codeOf(decide(foreign, [line(sale.items[0], 'replace', 'write_off')])))
        .toBe('ORD_FIND_001');
    });

    it('en una mesa abierta se repone lo ya servido sin cambiar la cuenta', async () => {
      const shop = await openShop();
      const [served, waiting] = [await addProduct(shop), await addProduct(shop)];
      const sale = await sell(
        shop,
        [{ product_id: served, extra: { delivered_at: new Date() } }, { product_id: waiting }],
        { paid: 0, state: 'processing', deliver: false },
      );
      await as(shop, () =>
        commit.commitOrderLines(sale.id, [sale.items[0]], { blockOnInsufficient: true }),
      );
      const before = await moneyOf(sale);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      expect(await onHand(shop, served)).toBe(8);
      expect(await moneyOf(sale)).toBe(before);
      expect(await codeOf(decide(sale, [line(sale.items[1], 'replace', 'write_off')])))
        .toBe('RET_DECISION_NOT_DELIVERED_001');
    });

    it('una venta con factura aceptada queda igual al reponer o asumir: nada que corregir', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }]);
      const entity = await db.accounting_entities.create({
        data: { organization_id: organizationId, scope: 'ORGANIZATION', name: `Entidad ${run}` },
      });
      await db.invoices.create({
        data: {
          organization_id: organizationId, store_id: shop.storeId, order_id: sale.id,
          accounting_entity_id: entity.id,
          invoice_number: `F-${run}`, invoice_type: 'sales_invoice', status: 'accepted',
          issue_date: new Date(), subtotal_amount: 2000, total_amount: 2000,
        } as any,
      });
      const before = await moneyOf(sale);
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'no_return')]);
      expect(await moneyOf(sale)).toBe(before);
      expect(await db.refunds.count({ where: { order_id: sale.id } })).toBe(0);
    });

    it('a crédito, reponer o asumir no cambia lo que debe el cliente, y los lotes siguen como en una venta', async () => {
      const shop = await openShop();
      const product = await addProduct(shop, 10, { requires_batch_tracking: true });
      await db.inventory_batches.create({
        data: { product_id: product, batch_number: `L-${run}`, quantity: 10, location_id: shop.locationId },
      });
      const sale = await sell(shop, [{ product_id: product, quantity: 2 }], {
        paid: 500, order: { payment_form: '2', credit_type: 'free' },
      });
      await db.accounts_receivable.create({
        data: {
          store_id: shop.storeId, organization_id: organizationId, customer_id: customerId,
          source_type: 'credit_sale', source_id: sale.id, original_amount: 2000, paid_amount: 500,
          balance: 1500, issue_date: new Date(), due_date: new Date(),
        },
      });
      const facts = async () => [
        await moneyOf(sale),
        await db.accounts_receivable.findMany({ where: { source_id: sale.id, store_id: shop.storeId } }),
        await db.inventory_batches.findMany({ where: { product_id: product } }),
      ];
      const before = await facts();
      await decide(sale, [line(sale.items[0], 'replace', 'write_off')]);
      await decide(sale, [line(sale.items[0], 'customer_assumes', 'no_return')]);
      expect(await facts()).toEqual(before);
      expect(await onHand(shop, product)).toBe(7);
    });

    it('lo que no se ha entregado no se repone: contraentrega en camino', async () => {
      const shop = await openShop();
      const product = await addProduct(shop);
      const sale = await sell(shop, [{ product_id: product }], {
        paid: 0, state: 'shipped', deliver: false,
      });
      expect(await codeOf(decide(sale, [line(sale.items[0], 'replace', 'write_off')])))
        .toBe('RET_DECISION_NOT_DELIVERED_001');
    });
  });
});
