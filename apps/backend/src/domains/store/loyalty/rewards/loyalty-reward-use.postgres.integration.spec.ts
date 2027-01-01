import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PaymentTimeoutCleanupJob } from '../../../../jobs/payment-timeout-cleanup.job';
import { EcommercePrismaService } from '../../../../prisma/services/ecommerce-prisma.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { CheckoutService } from '../../../ecommerce/checkout/checkout.service';
import { EcommerceLoyaltyService } from '../../../ecommerce/loyalty/ecommerce-loyalty.service';
import { StorefrontPriceService } from '../../../ecommerce/shared/services/storefront-price.service';
import { AccountMappingService } from '../../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { CouponsService } from '../../coupons/coupons.service';
import { CustomersService } from '../../customers/customers.service';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { StockValidatorService } from '../../inventory/shared/services/stock-validator.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import {
  projectOrderInvoiceLines,
  selectBillableOrderInvoiceLines,
} from '../../invoicing/utils/order-invoice-lines.util';
import { OrderItemChangesService } from '../../orders/item-changes/order-item-changes.service';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { RefundCalculationService } from '../../orders/order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../../orders/order-flow/services/refund-flow.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { OrdersService } from '../../orders/orders.service';
import { PaymentsService } from '../../payments/payments.service';
import { PriceResolverService } from '../../products/services/price-resolver.service';
import { OpenOrderPromotionService } from '../../promotions/open-order-promotion.service';
import { PromotionEngineService } from '../../promotions/promotion-engine/promotion-engine.service';
import { RecipesService } from '../../recipes/recipes.service';
import { TableSessionsService } from '../../tables/table-sessions.service';
import { TaxesService } from '../../taxes/taxes.service';
import { newCardToken, newScanCode } from '../cards/card-codes';
import { LoyaltyCardsService } from '../cards/loyalty-cards.service';
import { LoyaltyTurnService } from '../cards/loyalty-turn.service';
import { LoyaltyEvaluatorService, SWEEP_WINDOWS } from '../evaluator/loyalty-evaluator.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltySalesService } from '../sales/loyalty-sales.service';
import { readLoyaltySale } from '../ledger/sale-facts.reader';
import { cleanupVariantForeignKeys } from '../../products/services/product-variant.service';
import { releaseRewardVariants } from '../programs/reward-variant.guard';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import type { LoyaltySource } from '../rules/loyalty-rules.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { claimLoyaltyRewardInTx } from './loyalty-reward-claim.util';
import { LoyaltyRewardSweepJob } from './loyalty-reward-sweep.job';
import { LoyaltyRewardsService } from './loyalty-rewards.service';

jest.mock('../../../../email/email.service', () => ({ EmailService: class EmailService {} }));

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');

/** Lo que no participa en el premio: cualquier llamada responde vacío. */
const quiet = (known: object = {}): any =>
  new Proxy(known, {
    get: (target: any, key) =>
      key in target ? target[key] : key === 'then' ? undefined : async () => undefined,
  });

interface Shop { store_id: number; organization_id: number; location_id: number; cash_id: number; tax_id: number }
interface Item { id: number; price: number; variant_id?: number }

/**
 * QUI-1492 — como cajero, quiero que el premio de la tarjeta se descuente una sola vez y
 * quede bien en la orden, el inventario y la contabilidad. El cobro, la mesa, las
 * devoluciones, los candados y los asientos son los de verdad.
 */
describeDestructiveE2E('Usar el premio contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  // 20 cobros a la vez en un proceso ocupan las 20 conexiones de siempre: aquí se mide el
  // premio, no el tamaño del grupo de conexiones.
  process.env.DATABASE_POOL_MAX = '40';
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const user = { id: 0, roles: ['super_admin'] };
  let next = 0;
  let organization_id: number;
  let cash_system_id: number;

  // ── Los servicios ──────────────────────────────────────────────────────────
  const sent: Array<[string, any]> = [];
  const events: any = {
    emit: (name: string, event: unknown) => sent.push([name, event]),
    emitAsync: async () => [],
  };
  const settings = quiet({
    getSettings: async () => ({ checkout: { require_customer_data: false }, pos: { allow_anonymous_sales: true } }),
    getStoreCurrency: async () => 'COP',
  });
  const operating = new OperatingScopeService(prisma);
  const stock = new StockLevelManager(
    prisma, new InventoryTransactionsService(prisma), quiet({ emit: () => true }), operating,
    new CostingService(prisma, globalPrisma, operating), new CostingMethodResolverService(globalPrisma),
  );
  const allocator = new SellableStockAllocator(prisma);
  const serials = new InventorySerialNumbersService(prisma);
  const serialRules = new SerialNumberEnforcementService(prisma, serials);
  const validator = new StockValidatorService(prisma, stock, allocator);
  const commit = new OrderStockCommitService(
    prisma, stock, allocator, serialRules, serials, new RecipesService(prisma, quiet()), validator,
  );
  const history = new OrderHistoryService(prisma);
  const fiscal = new FiscalScopeService(prisma);
  const coupons = new CouponsService(prisma);
  const engine = new PromotionEngineService(prisma);
  const loyalty = new LoyaltySettingsService(globalPrisma, quiet());
  const rewards = new LoyaltyRewardsService(globalPrisma, loyalty);
  const sweep = new LoyaltyRewardSweepJob(globalPrisma, new LoyaltyLedgerService(globalPrisma, loyalty, quiet(), { announce: jest.fn() } as never));
  const refundFlow = new RefundFlowService(
    prisma, events, new RefundCalculationService(prisma), stock, settings, quiet(), quiet(), serialRules, serials,
    quiet(), quiet(), quiet(), quiet(), undefined, undefined, undefined, history,
  );
  const lazy: any = { get: () => tables };
  const orderFlow = new OrderFlowService(
    prisma, events, settings, quiet(), quiet(), stock, quiet({ computeEta: () => ({ readyAt: null, deliveredAt: null }) }),
    commit, quiet(), quiet(), undefined, lazy, refundFlow, undefined, undefined, history, validator, allocator,
  );
  const tables: TableSessionsService = new TableSessionsService(
    prisma, quiet(), settings, quiet(), quiet({ push: () => undefined }), events, quiet(), quiet(),
    quiet({ sendDeliveryLinesInTx: async () => ({ createdTicketIds: [], settings: {} }) }), stock, orderFlow, history,
    validator, allocator, new OpenOrderPromotionService(engine, coupons), engine,
  );
  const payments = new PaymentsService(
    prisma, quiet(), stock, validator, commit, allocator, new TaxesService(prisma, fiscal), events, settings, engine,
    coupons, quiet(), quiet(), quiet(), quiet(), quiet(), quiet(), quiet(), new PriceResolverService(),
    quiet({ resolveSufferedByOperation: async () => ({ lines: [], uvt_value_used: 0, counterparty_type: null }) }),
    quiet(), tables, serialRules, serials, quiet(), undefined, undefined, history,
  );
  const orders = new OrdersService(
    prisma, quiet(), events, settings, quiet(), stock, allocator, quiet(), orderFlow, engine, coupons, quiet(),
    quiet({ pushOrderEvent: () => undefined }), undefined, undefined, history, validator,
  );
  const itemChanges = new OrderItemChangesService(
    prisma, orderFlow, orders, quiet({ sendDeliveryLinesInTx: async () => ({ createdTicketIds: [] }) }), stock, validator,
    allocator, quiet({ pushOrderEvent: () => undefined }), quiet(), engine, coupons, new PriceResolverService(), events,
    history,
  );
  const shopper = new EcommercePrismaService();
  const secrets = new LoyaltySecretsService();
  const customers = new CustomersService(prisma, events);
  const cards = new LoyaltyCardsService(
    globalPrisma, loyalty, secrets, quiet(), customers, history, quiet(), quiet(),
  );
  const prices = new PriceResolverService();
  const checkout = new CheckoutService(
    shopper, prisma, quiet(), new TaxesService(prisma, fiscal), events, settings, stock, validator, prices,
    new StorefrontPriceService(prices), quiet(), quiet(), quiet(), quiet(), quiet(), quiet(),
    quiet({ createRequest: async () => ({ id: 1, token: 'pedido' }) }), quiet(), operating, quiet(), quiet(), quiet(), customers, engine,
    coupons, quiet({ getBlockedProductIds: async () => new Set() }), quiet(), undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, cards,
  );
  const timeout = new PaymentTimeoutCleanupJob(
    globalPrisma, events, history, quiet({ cancelOrderBookings: async () => ({ cancelled: [] }) }),
  );
  const mapping = new AccountMappingService(prisma, quiet(), quiet({ keys: async () => [] }), fiscal);
  const listener = Object.assign(Object.create(AccountingEventsListener.prototype), {
    auto_entry_service: new AutoEntryService(
      prisma, mapping, fiscal, quiet({ isAreaEnabled: async () => true, isSubflowEnabled: async () => true }),
      new AccountingEntryFailureService(prisma, quiet()),
    ),
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    isFlowEnabled: async () => true,
    requireFlow: async () => true,
  }) as AccountingEventsListener;

  // ── El mundo ───────────────────────────────────────────────────────────────
  const as = <T>(shop: Shop, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: shop.store_id, organization_id: shop.organization_id, user_id: user.id,
        is_super_admin: false, is_owner: true, roles: ['owner'], permissions: [],
      } as never,
      fn,
    );

  const newCustomer = async (first_name = 'Ana') => {
    const tag = `${first_name}-${run}-${++next}`;
    return (
      await db.users.create({
        data: { organization_id, email: `${tag}@example.com`, username: tag, password: 'x', first_name, last_name: 'Prueba' },
      })
    ).id;
  };

  const newShop = async (): Promise<Shop> => {
    const tag = `pr-${run}-${++next}`;
    const store = await db.stores.create({
      data: {
        name: tag, slug: tag, organization_id, tax_id: '900111222', timezone: 'America/Bogota', industries: ['retail'],
        store_settings: { create: { settings: {} } },
        store_loyalty_settings: { create: { enabled: true } },
      },
    });
    const location = await db.inventory_locations.create({
      data: { organization_id, store_id: store.id, name: 'Principal', code: tag, is_default: true },
    });
    await db.stores.update({ where: { id: store.id }, data: { default_location_id: location.id } });
    const method = await db.store_payment_methods.create({
      data: { store_id: store.id, system_payment_method_id: cash_system_id, state: 'enabled' },
    });
    const tax = await db.tax_categories.create({
      data: {
        store_id: store.id, name: `INC 8% ${tag}`, tax_type: 'inc', is_inclusive: true,
        tax_rates: { create: { store_id: store.id, name: 'INC 8%', rate: 0.08, is_inclusive: true } },
      },
    });
    return { store_id: store.id, organization_id, location_id: location.id, cash_id: method.id, tax_id: tax.id };
  };

  /** Un producto con su precio final (INC 8 % incluido) y su costo. */
  const newProduct = async (shop: Shop, name: string, price: number, cost: number): Promise<Item> => {
    const tag = `${name}-${run}-${++next}`;
    const product = await db.products.create({
      data: {
        store_id: shop.store_id, name, slug: tag.toLowerCase(), base_price: price,
        cost_price: cost, track_inventory: true, stock_quantity: 100, state: 'active',
        available_for_ecommerce: true,
        product_tax_assignments: { create: { tax_category_id: shop.tax_id, is_inclusive: true } },
        stock_levels: {
          create: {
            location_id: shop.location_id, quantity_on_hand: 100, quantity_available: 100, cost_per_unit: cost,
          },
        },
      } as any,
    });
    return { id: product.id, price };
  };

  interface World {
    shop: Shop; burger: Item; lemonade: Item; customer_id: number;
    program_id: number; version_id: number; account_id: number;
  }
  const newWorld = async (): Promise<World> => {
    const shop = await newShop();
    const [burger, lemonade] = [
      await newProduct(shop, 'Hamburguesa', 22_000, 8_000), await newProduct(shop, 'Limonada', 8_000, 3_000),
    ];
    const customer_id = await newCustomer();
    const program = await db.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: shop.store_id, name: 'Prueba', status: 'active',
        stores: { create: { store_id: shop.store_id } },
      },
    });
    const version = await db.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 0, stamps_required: 8,
        welcome_stamps: 0, cooldown_minutes: 0, reward_type: 'product', reward_product_id: burger.id, claim_days: 30,
      } as any,
    });
    await db.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    const account = await db.loyalty_accounts.create({
      data: {
        organization_id, program_id: program.id, customer_id, cycle_version_id: version.id,
        enrolled_store_id: shop.store_id,
      },
    });
    return {
      shop, burger, lemonade, customer_id, program_id: program.id, version_id: version.id, account_id: account.id,
    };
  };

  const newReward = async (w: World, extra: object = {}) =>
    (
      await db.loyalty_rewards.create({
        data: {
          organization_id, account_id: w.account_id, program_version_id: w.version_id, cycle_no: ++next,
          source: 'manual', earned_store_id: w.shop.store_id, reward_type: 'product', product_id: w.burger.id,
          product_name: 'Hamburguesa', fallback_value: 22_000, status: 'available',
          expires_at: new Date(Date.now() + 20 * 86_400_000), ...extra,
        } as any,
      })
    ).id;
  const rewardOf = (id: number) => db.loyalty_rewards.findUniqueOrThrow({ where: { id } });
  const prepare = (shop: Shop, id: number) => as(shop, () => rewards.prepare(id, shop.store_id));

  // ── Vender ─────────────────────────────────────────────────────────────────
  interface Line { item: Item; quantity?: number; extra?: object }
  const itemsOf = (lines: Line[]) =>
    lines.map(({ item, quantity = 1, extra }) => ({
      product_id: item.id, product_name: `P${item.id}`, quantity,
      unit_price: item.price, total_price: item.price * quantity, ...extra,
    }));
  const charge = (w: World, lines: Line[], extra: object = {}): Promise<any> =>
    as(w.shop, () =>
      payments.processPosPayment(
        {
          items: itemsOf(lines), customer_id: w.customer_id, subtotal: 0, total_amount: 0, currency: 'COP',
          requires_payment: true, store_payment_method_id: w.shop.cash_id, delivery_type: 'direct_delivery',
          amount_received: 200_000, ...extra,
        } as any,
        user,
      ),
    );
  const saved = async (order_id: number) => {
    const order = await db.orders.findUniqueOrThrow({
      where: { id: order_id },
      include: { order_items: { orderBy: { id: 'asc' } }, payments: true, coupon_uses: true },
    });
    return { ...order, total: Number(order.grand_total) };
  };
  /** Asienta lo que las ventas avisaron, como lo haría Contabilidad. */
  const book = async (shop: Shop) => {
    for (const [name, event] of sent) {
      if (name === 'payment.received') await as(shop, () => listener.handlePaymentReceived(event));
      if (name === 'order.completed') await as(shop, () => listener.handleOrderCompleted(event));
    }
  };
  /** Débito − crédito de cada cuenta del libro. */
  const ledgerOf = async (shop: Shop) => {
    const lines = await db.accounting_entry_lines.findMany({
      where: { entry: { store_id: shop.store_id } }, include: { account: { select: { code: true } } },
    });
    const totals: Record<string, number> = {};
    for (const { account, debit_amount, credit_amount } of lines) {
      totals[account.code] =
        Math.round(((totals[account.code] ?? 0) + Number(debit_amount) - Number(credit_amount)) * 100) / 100;
    }
    return totals;
  };
  /** $22.000 con INC incluido se guarda como $21.999,99, con premio o sin él. */
  const pesos = (value: unknown) => Math.round(Number(value));
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'sin error',
      (error: any) => error.errorCode ?? error.message,
    );

  beforeAll(async () => {
    assertDisposableDatabase();
    const sql = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await sql.connect();
    // El esquema no trae los únicos parciales: los ponen las migraciones de verdad.
    await sql.query(migration('20270626090000_loyalty_core'));
    await sql.query(migration('20270626090600_loyalty_coupon_reward_index').replace(/CONCURRENTLY /g, ''));
    await sql.end();
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
    process.env.LOYALTY_ENCRYPTION_KEY ??= 'clave-de-prueba-solo-para-este-spec-0001';
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    if (!(await db.roles.findFirst({ where: role }))) await db.roles.create({ data: role });
    organization_id = (
      await db.organizations.create({
        data: { name: 'Premios', slug: `premios-${run}`, email: `premios-${run}@example.com`, fiscal_scope: 'STORE' },
      })
    ).id;
    user.id = await newCustomer('Cajero');
    cash_system_id = (
      await db.system_payment_methods.create({
        data: { name: `cash-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'internal', processing_mode: 'DIRECT' },
      })
    ).id;
    await loyalty.updatePlatform({ enabled: true, all_stores: true }, null);
  });
  beforeEach(() => {
    sent.length = 0;
  });
  afterAll(() => Promise.all([prisma.$disconnect(), globalPrisma.$disconnect(), shopper.$disconnect()]));

  // ── Mirar y devolver ───────────────────────────────────────────────────────
  type Saved = Awaited<ReturnType<typeof saved>>;
  const lineOf = (order: Saved, item: Item) => order.order_items.find((line) => line.product_id === item.id)!;
  const discountOf = (order: Saved, item: Item) => Number(lineOf(order, item).discount_amount);
  const paid = (order: Saved) => order.payments.map((p) => [Number(p.amount), p.state]);
  const stockOf = async (item: Item) =>
    Number(
      (await db.stock_levels.aggregate({ where: { product_id: item.id }, _sum: { quantity_on_hand: true } }))
        ._sum.quantity_on_hand,
    );
  const giveBack = (w: World, order: Saved, items: Item[]): Promise<any> =>
    as(w.shop, () =>
      refundFlow.createRefund(order.id, {
        items: items.map((item) => ({
          order_item_id: lineOf(order, item).id, quantity: Number(lineOf(order, item).quantity),
          inventory_action: 'restock', location_id: w.shop.location_id,
        })),
        include_shipping: false, refund_method: 'cash', reason: 'Prueba',
      } as any),
    );
  const sellPrize = async (w: World, extra: Line[] = [{ item: w.lemonade }]) => {
    const reward_id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, reward_id);
    const response = await charge(w, [{ item: w.burger }, ...extra], { coupon_code });
    return { reward_id, coupon_code, order: await saved(response.order.id) };
  };
  const newPromotion = (w: World, value: number, item?: Item) =>
    db.promotions.create({
      data: {
        store_id: w.shop.store_id, name: `Promo ${value}`, type: 'percentage', value,
        scope: item ? 'product' : 'order', start_date: new Date(Date.now() - 86_400_000), state: 'active',
        is_auto_apply: true,
        ...(item ? { promotion_products: { create: { product_id: item.id } } } : {}),
      },
    });

  /** Mesa abierta con esos productos y, si llega, el premio ya puesto. */
  const openCheck = async (w: World, items: Item[], coupon_code?: string) => {
    const tag = `mesa-${run}-${++next}`;
    const table = await db.tables.create({
      data: { store_id: w.shop.store_id, name: tag, public_token: tag, status: 'occupied' },
    });
    const order = await db.orders.create({
      data: {
        store_id: w.shop.store_id, order_number: tag, state: 'draft', customer_id: w.customer_id,
        subtotal_amount: 0, grand_total: 0,
      },
    });
    const session = await db.table_sessions.create({
      data: { store_id: w.shop.store_id, table_id: table.id, order_id: order.id, opened_by: user.id },
    });
    await as(w.shop, () =>
      tables.addItems(session.id, { items: items.map((item) => ({ product_id: item.id, quantity: 1 })) } as any),
    );
    if (coupon_code) await as(w.shop, () => orders.applyOrderCoupon(order.id, { coupon_code }));
    return { order_id: order.id, session_id: session.id };
  };

  it('hamburguesa de premio y limonada: paga $8.000 y cuadran asiento, inventario y factura', async () => {
    const w = await newWorld();
    await new DefaultChartOfAccountsSeederService(globalPrisma, fiscal).seed({
      organization_id, store_id: w.shop.store_id,
    });
    const { reward_id, order } = await sellPrize(w);
    expect(order.total).toBe(8_000);
    expect(paid(order)).toEqual([[8_000, 'succeeded']]);
    expect([discountOf(order, w.burger), discountOf(order, w.lemonade)]).toEqual([20_370.37, 0]);
    expect(await rewardOf(reward_id)).toMatchObject({
      status: 'used', order_id: order.id, used_store_id: w.shop.store_id, used_by: user.id,
    });
    expect([
      Number((await rewardOf(reward_id)).cost_amount), pesos((await rewardOf(reward_id)).discount_gross),
    ]).toEqual([8_000, 22_000]);
    expect([await stockOf(w.burger), await stockOf(w.lemonade)]).toEqual([99, 99]);

    await book(w.shop);
    const ledger = await ledgerOf(w.shop);
    expect(ledger).toMatchObject({ 417510: 20_370.37 });
    expect(Math.abs(Object.values(ledger).reduce((sum, value) => sum + value, 0))).toBeLessThan(0.005);
    expect(Object.values(ledger).sort((a, b) => a - b)).toEqual(
      [-27_777.78, -11_000, -592.59, 8_000, 11_000, 20_370.37],
    );

    const items = await db.order_items.findMany({ where: { order_id: order.id }, include: { order_item_taxes: true } });
    const invoice = projectOrderInvoiceLines(items as any, order.discount_amount as any);
    expect(invoice.error).toBeFalsy();
    const { lines } = selectBillableOrderInvoiceLines(items as any, invoice.lines);
    const billed = lines.reduce(
      (sum, line) => sum + Number(line.base) + line.tax_amounts.reduce<number>((tax, value) => tax + Number(value), 0), 0,
    );
    expect(billed).toBeCloseTo(8_000, 2);
  });

  it('preparar el premio dos veces da el mismo código, y no sale en Cupones', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const [one, two] = await Promise.all([prepare(w.shop, id), prepare(w.shop, id)]);
    expect(two.coupon_code).toBe(one.coupon_code);
    expect(await db.coupons.count({ where: { loyalty_reward_id: id } })).toBe(1);
    expect((await as(w.shop, () => coupons.findAll({} as any))).data).toEqual([]);
    expect(await codeOf(as(w.shop, () => coupons.validate({ code: one.coupon_code, cart_subtotal: 22_000 } as any)))).toBe(
      'CPN_FIND_001',
    );
  });

  it('20 cobros a la vez en dos sedes: uno gana y los demás no dejan venta ni pago', async () => {
    const w = await newWorld();
    const other = await newShop();
    const twin = await newProduct(other, 'Hamburguesa', 22_000, 8_000);
    await db.loyalty_program_stores.create({ data: { program_id: w.program_id, store_id: other.store_id } });
    await db.loyalty_program_store_items.create({
      data: { version_id: w.version_id, store_id: other.store_id, role: 'reward', product_id: twin.id } as any,
    });
    const id = await newReward(w);
    const here = await prepare(w.shop, id);
    const there = await prepare(other, id);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? charge({ ...w, shop: other }, [{ item: twin }], { coupon_code: there.coupon_code })
          : charge(w, [{ item: w.burger }, { item: w.lemonade }], { coupon_code: here.coupon_code }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const shops = { store_id: { in: [w.shop.store_id, other.store_id] } };
    const left = await db.orders.findMany({ where: shops, include: { payments: true } });
    expect(left.map((order) => order.id)).toEqual([(await rewardOf(id)).order_id]);
    expect(left[0].payments.length).toBeLessThanOrEqual(1);
    expect((await rewardOf(id)).status).toBe('used');
    expect(
      (await db.coupons.findMany({ where: { loyalty_reward_id: id } })).reduce((sum, c) => sum + c.current_uses, 0),
    ).toBeLessThanOrEqual(1);
    const reasons = results.flatMap((r) => (r.status === 'rejected' ? [r.reason.errorCode] : []));
    expect(new Set(reasons)).toEqual(new Set(['LOYALTY_REWARD_TAKEN']));
  });

  it('solo la hamburguesa de premio: queda en $0 y el premio usado', async () => {
    const w = await newWorld();
    const { reward_id, order } = await sellPrize(w, []);
    expect(order.total).toBe(0);
    expect((await rewardOf(reward_id)).status).toBe('used');
    expect(await stockOf(w.burger)).toBe(99);
  });

  it('a crédito: el premio queda usado al confirmar la venta', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const response = await charge(w, [{ item: w.burger }, { item: w.lemonade }], {
      coupon_code, requires_payment: false, payment_form: '2', credit_type: 'free',
      store_payment_method_id: undefined, amount_received: undefined,
    });
    const order = await saved(response.order.id);
    expect([order.total, order.payments.length]).toEqual([8_000, 0]);
    expect((await rewardOf(id)).status).toBe('used');
  });

  it('repetir el reclamo nunca pasa de usado a apartado', async () => {
    const w = await newWorld();
    const { reward_id, order } = await sellPrize(w);
    const before = await rewardOf(reward_id);
    for (const settled of [false, true, false]) {
      await db.$transaction((tx) => claimLoyaltyRewardInTx(tx, { coupon_id: order.coupon_id!, order_id: order.id, settled }));
    }
    expect(await rewardOf(reward_id)).toEqual(before);
  });

  it('devolver solo la limonada, cerrada a mano: la orden queda devuelta y el premio sigue usado', async () => {
    const w = await newWorld();
    const { reward_id, order } = await sellPrize(w);
    const lemonade = lineOf(order, w.lemonade);
    const refund = await db.refunds.create({
      data: {
        order_id: order.id, payment_id: order.payments[0].id, amount: 8_000, state: 'processing', refund_method: 'cash',
        subtotal_refund: 7_407.41, tax_refund: 592.59, reason: 'Prueba',
        refund_items: {
          create: {
            order_item_id: lemonade.id, quantity: 1, refund_amount: 7_407.41, tax_amount: 592.59,
            inventory_action: 'no_return',
          },
        },
      } as any,
    });
    await as(w.shop, () =>
      refundFlow.manuallyResolveRefund(
        order.id, refund.id, 'completed', 'Devuelto en efectivo', user.id, `manual-${run}`, 'cash' as any,
      ),
    );
    expect((await saved(order.id)).state).toBe('refunded');
    expect((await rewardOf(reward_id)).status).toBe('used');
    await sweep.run();
    expect((await rewardOf(reward_id)).status).toBe('used');
  });

  it('devolver solo la hamburguesa de $0: el premio vuelve, sin dinero ni nota crédito', async () => {
    const w = await newWorld();
    const { reward_id, coupon_code, order } = await sellPrize(w);
    sent.length = 0;
    await giveBack(w, order, [w.burger]);
    const [refund] = await db.refunds.findMany({ where: { order_id: order.id } });
    expect([refund.state, Number(refund.amount)]).toEqual(['completed', 0]);
    expect(await rewardOf(reward_id)).toMatchObject({ status: 'available', order_id: null, used_at: null });
    expect(await stockOf(w.burger)).toBe(100);
    expect(await db.invoices.count({ where: { store_id: w.shop.store_id } })).toBe(0);
    const again = await charge(w, [{ item: w.burger }], { coupon_code });
    expect(await rewardOf(reward_id)).toMatchObject({ status: 'used', order_id: again.order.id });
  });

  it('si después se borra la presentación, la venta conserva cuál fue el premio y, al devolverla, vale lo que valía', async () => {
    const w = await newWorld();
    const variant = await db.product_variants.create({
      data: { product_id: w.burger.id, name: 'Sencilla', sku: `sen-${run}-${++next}`, price_override: 15_000 },
    });
    const reward_id = await newReward(w, { variant_id: variant.id, fallback_value: 15_000 });
    const { coupon_code } = await prepare(w.shop, reward_id);
    await db.stock_levels.create({
      data: {
        product_id: w.burger.id, product_variant_id: variant.id, location_id: w.shop.location_id,
        quantity_on_hand: 5, quantity_available: 5, cost_per_unit: 5_000,
      } as any,
    });
    const single = { item: { ...w.burger, price: 15_000 }, extra: { product_variant_id: variant.id } };
    const sold = await charge(w, [single, { item: w.lemonade }], { coupon_code });
    const order = await saved(sold.order.id);
    expect(pesos(order.total)).toBe(8_000);
    await db.$transaction(async (tx: any) => {
      await releaseRewardVariants(tx, [variant]);
      await cleanupVariantForeignKeys(tx, variant.id);
      await tx.product_variants.delete({ where: { id: variant.id } });
    });
    const sale = await readLoyaltySale(db as any, { type: 'order', id: order.id });
    const units = Object.fromEntries(sale!.lines.map((line) => [line.product_id, line.reward_units]));
    expect(units).toEqual({ [w.burger.id]: 1, [w.lemonade.id]: 0 });

    await giveBack(w, order, [w.burger]);
    expect(await rewardOf(reward_id)).toMatchObject({ status: 'available', product_id: null, variant_id: null });
    const again = await prepare(w.shop, reward_id);
    expect(again).toMatchObject({ product_id: null, variant_id: null });
    const second = await saved((await charge(w, [{ item: w.burger }], { coupon_code: again.coupon_code })).order.id);
    expect(pesos(second.total)).toBe(7_000);
  });

  it('devolver la hamburguesa, anular el otro pago y volver a cobrar: no toma el premio otra vez', async () => {
    const w = await newWorld();
    /** Entregada con dos pagos ($5.000 y $3.000), sin la hamburguesa y con el segundo pago anulado. */
    const reopened = async () => {
      const { reward_id, coupon_code, order } = await sellPrize(w);
      await db.payments.update({ where: { id: order.payments[0].id }, data: { amount: 5_000 } });
      await db.payments.create({
        data: {
          order_id: order.id, store_payment_method_id: w.shop.cash_id, amount: 3_000, currency: 'COP',
          state: 'succeeded', paid_at: new Date(),
        } as any,
      });
      await db.orders.update({ where: { id: order.id }, data: { state: 'delivered' } });
      await giveBack(w, await saved(order.id), [w.burger]);
      expect((await rewardOf(reward_id)).status).toBe('available');
      await as(w.shop, () => orderFlow.cancelPayment(order.id, { reason: 'Prueba' } as any, 'Cajero'));
      return { reward_id, coupon_code, order_id: order.id, coupon_id: order.coupon_id };
    };
    const payAgain = async (order_id: number) => {
      const before = (await saved(order_id)).payments.map((p) => p.id);
      await as(w.shop, () =>
        orderFlow.payOrder(order_id, {
          store_payment_method_id: w.shop.cash_id, payment_type: 'direct', amount_received: 10_000,
        } as any),
      );
      const { payments: rows } = await saved(order_id);
      return rows.filter((p) => !before.includes(p.id)).map((p) => [Number(p.amount), p.state]);
    };

    // Sigue libre: el cliente lo conserva y el cupón queda en la orden como historia.
    const free = await reopened();
    expect((await payAgain(free.order_id)).map(([, state]) => state)).toEqual(['succeeded']);
    expect(await rewardOf(free.reward_id)).toMatchObject({ status: 'available', order_id: null });
    expect((await saved(free.order_id)).coupon_id).toBe(free.coupon_id);

    // Ya lo usó en otra compra: el cobro del saldo no se frena.
    const spent = await reopened();
    const other = await charge(w, [{ item: w.burger }], { coupon_code: spent.coupon_code });
    expect((await payAgain(spent.order_id)).map(([, state]) => state)).toEqual(['succeeded']);
    expect(await rewardOf(spent.reward_id)).toMatchObject({ status: 'used', order_id: other.order.id });
  });

  it('un premio apartado antes de vencer se cobra después, también con la función apagada', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
    expect((await rewardOf(id)).status).toBe('reserved');
    await db.loyalty_rewards.update({ where: { id }, data: { expires_at: new Date(Date.now() - 1_000) } });
    const late = await newReward(w);
    const { coupon_code: unused } = await prepare(w.shop, late);
    await loyalty.updatePlatform({ enabled: false }, null);
    try {
      expect(await codeOf(prepare(w.shop, late))).not.toBe('sin error');
      expect(await codeOf(charge(w, [{ item: w.burger }], { coupon_code: unused }))).toBe('CPN_FIND_001');
      await charge(w, [], { table_session_id: check.session_id, order_id: undefined });
      const order = await saved(check.order_id);
      expect([order.total, paid(order)]).toEqual([8_000, [[8_000, 'succeeded']]]);
      expect((await rewardOf(id)).status).toBe('used');
    } finally {
      await loyalty.updatePlatform({ enabled: true }, null);
    }
  });

  it('mesa: al quitar el producto del premio, el premio vuelve y lo dice', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
    const cancel = (item: Item) =>
      as(w.shop, async () => {
        const line = lineOf(await saved(check.order_id), item);
        return tables.cancelOrderItem(check.session_id, line.id, 'Ya no lo quiere');
      });
    const view = await cancel(w.burger);
    expect(view.loyalty_reward_released).toBe(true);
    expect((await rewardOf(id)).status).toBe('available');
    expect(await saved(check.order_id)).toMatchObject({ coupon_id: null, coupon_code: null, total: 8_000 });
  });

  it('mesa: al quitar la limonada, el premio se queda con su hamburguesa', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
    const view = await as(w.shop, async () =>
      tables.cancelOrderItem(check.session_id, lineOf(await saved(check.order_id), w.lemonade).id, 'Ya no la quiere'),
    );
    expect(view.loyalty_reward_released).toBeUndefined();
    expect([(await rewardOf(id)).status, (await saved(check.order_id)).total]).toEqual(['reserved', 0]);
  });

  it('mesa: al cobrar, el premio cuesta lo que cuesta su producto; sin costo escrito, no se inventa', async () => {
    const w = await newWorld();
    const costOf = async () => {
      const id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, id);
      const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
      // La línea de mesa nace sin costo: de ahí no puede salir.
      expect(lineOf(await saved(check.order_id), w.burger).cost_price).toBeNull();
      await charge(w, [], { table_session_id: check.session_id });
      const { status, cost_amount } = await rewardOf(id);
      return [status, cost_amount == null ? null : Number(cost_amount)];
    };
    expect(await costOf()).toEqual(['used', 8_000]);
    await db.products.update({ where: { id: w.burger.id }, data: { cost_price: null } });
    expect(await costOf()).toEqual(['used', null]);
  });

  it('mesa: al agregar productos actualiza lo que vale un premio de porcentaje', async () => {
    const w = await newWorld();
    const id = await newReward(w, { reward_type: 'percent', reward_value: 10, product_id: null, fallback_value: null });
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger], coupon_code);
    expect(pesos((await rewardOf(id)).discount_gross)).toBe(2_200);
    const view = await as(w.shop, () =>
      tables.addItems(check.session_id, { items: [{ product_id: w.lemonade.id, quantity: 1 }] } as any),
    );
    expect(view.loyalty_reward_released).toBeUndefined();
    expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id: check.order_id });
    expect([pesos((await rewardOf(id)).discount_gross), pesos((await saved(check.order_id)).total)]).toEqual([3_000, 27_000]);
  });

  it('mesa: si al agregar un producto el premio deja de aplicar, vuelve y lo dice', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger], coupon_code);
    await newPromotion(w, 100, w.burger); // la promoción ya la deja gratis
    const view = await as(w.shop, () =>
      tables.addItems(check.session_id, { items: [{ product_id: w.lemonade.id, quantity: 1 }] } as any),
    );
    expect(view.loyalty_reward_released).toBe(true);
    expect((await rewardOf(id)).status).toBe('available');
    expect(await saved(check.order_id)).toMatchObject({ coupon_id: null, coupon_code: null, total: 8_000 });
  });

  it.each([
    ['20 % en la hamburguesa', 20, true, 17_600, 8_000],
    ['10 % en toda la orden', 10, false, 19_800, 7_200],
  ])('con promoción de %s paga lo mismo en caja y en mesa', async (_name, value, on_burger, prize, total) => {
    const w = await newWorld();
    await newPromotion(w, value, on_burger ? w.burger : undefined);
    const { reward_id, order } = await sellPrize(w);
    expect([order.total, pesos((await rewardOf(reward_id)).discount_gross)]).toEqual([total, prize]);

    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger], coupon_code);
    await as(w.shop, () => tables.addItems(check.session_id, { items: [{ product_id: w.lemonade.id, quantity: 1 }] } as any));
    await charge(w, [], { table_session_id: check.session_id });
    const table = await saved(check.order_id);
    expect([table.total, paid(table)]).toEqual([total, [[total, 'succeeded']]]);
    expect((await rewardOf(id)).status).toBe('used');
  });

  it('tres hamburguesas: descuenta una', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const response = await charge(w, [{ item: w.burger, quantity: 3 }], { coupon_code });
    expect(pesos((await saved(response.order.id)).total)).toBe(44_000);
  });

  it('solo lo usa su dueño, y no sin cliente', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const stranger = await newCustomer('Luis');
    expect(await codeOf(charge({ ...w, customer_id: stranger }, [{ item: w.burger }], { coupon_code }))).toBe(
      'LOYALTY_REWARD_OTHER_CUSTOMER',
    );
    expect(await db.orders.count({ where: { store_id: w.shop.store_id } })).toBe(0);
    expect((await rewardOf(id)).status).toBe('available');
  });

  it('cancelar lo suelta; reactivar lo toma o dice en qué orden está', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const order = await db.orders.create({
      data: {
        store_id: w.shop.store_id, order_number: `R-${run}-${++next}`, state: 'created', customer_id: w.customer_id,
        subtotal_amount: 20_370.37, tax_amount: 1_629.63, grand_total: 22_000,
        order_items: {
          create: {
            product_id: w.burger.id, product_name: 'Hamburguesa', quantity: 1, unit_price: 20_370.37,
            final_unit_price: 22_000, total_price: 20_370.37, tax_amount_item: 1_629.63, tax_rate: 0.08,
          },
        },
      } as any,
    });
    await as(w.shop, () => orders.applyOrderCoupon(order.id, { coupon_code }));
    expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id: order.id });
    const cancel = () => as(w.shop, () => orderFlow.cancelOrder(order.id, { reason: 'Prueba' } as any));
    const reactivate = () => as(w.shop, () => orderFlow.reactivateOrder(order.id, {}));
    await cancel();
    expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
    await reactivate();
    expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id: order.id });
    await cancel();
    const other = await charge(w, [{ item: w.burger }], { coupon_code });
    expect(await codeOf(reactivate())).toBe('LOYALTY_REWARD_TAKEN');
    expect((await saved(order.id)).state).toBe('cancelled');
    expect((await rewardOf(id)).order_id).toBe(other.order.id);
  });

  it('cambiar o quitar el cupón de la orden suelta el premio', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
    expect((await saved(check.order_id)).total).toBe(8_000);
    await as(w.shop, () => orders.applyOrderCoupon(check.order_id, { coupon_code: null }));
    expect([(await rewardOf(id)).status, pesos((await saved(check.order_id)).total)]).toEqual(['available', 30_000]);
  });

  describe('modificar en la caja una orden creada sin cobrar que tiene un premio', () => {
    const newCoupon = (w: World, code: string) =>
      db.coupons.create({
        data: {
          store_id: w.shop.store_id, code: `${code}${run}${++next}`, name: 'Diez', discount_type: 'PERCENTAGE',
          discount_value: 10, valid_from: new Date(Date.now() - 86_400_000),
          valid_until: new Date(Date.now() + 86_400_000),
        } as any,
      });
    const edit = (w: World, order_id: number, coupon_code?: string) =>
      as(w.shop, () =>
        orders.updateOrderFromEditor(order_id, {
          customer_id: w.customer_id, coupon_code, items: itemsOf([{ item: w.burger }, { item: w.lemonade }]),
        } as any),
      );
    /** Orden en `created` con el premio puesto desde el detalle o desde el editor. */
    const created = async (from_editor = false) => {
      const w = await newWorld();
      await db.store_users.create({ data: { store_id: w.shop.store_id, user_id: w.customer_id } });
      const reward_id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, reward_id);
      const { id: order_id } = await db.orders.create({
        data: {
          store_id: w.shop.store_id, order_number: `E-${run}-${++next}`, state: 'created', customer_id: w.customer_id,
          subtotal_amount: 0, grand_total: 0,
          order_items: {
            create: [w.burger, w.lemonade].map(({ id, price }) => ({
              product_id: id, product_name: `P${id}`, quantity: 1, unit_price: price, total_price: price,
            })),
          },
        } as any,
      });
      await edit(w, order_id, from_editor ? coupon_code : undefined);
      if (!from_editor) await as(w.shop, () => orders.applyOrderCoupon(order_id, { coupon_code }));
      expect(await rewardOf(reward_id)).toMatchObject({ status: 'reserved', order_id });
      return { w, reward_id, coupon_code, order_id };
    };
    const usesOf = async (code: string) =>
      (await db.coupons.findFirstOrThrow({ where: { code } })).current_uses;

    it.each([['el detalle', false], ['el editor', true]])('puesto desde %s: se quita y se puede volver a poner', async (_name, from_editor) => {
      const { w, reward_id, coupon_code, order_id } = await created(from_editor);
      await edit(w, order_id);
      const without = await saved(order_id);
      expect([pesos(without.total), without.coupon_id, without.coupon_uses.length]).toEqual([30_000, null, 0]);
      expect(await rewardOf(reward_id)).toMatchObject({ status: 'available', order_id: null });
      expect(await usesOf(coupon_code)).toBe(0);

      await edit(w, order_id, coupon_code);
      const again = await saved(order_id);
      expect([pesos(again.total), again.coupon_uses.length, await usesOf(coupon_code)]).toEqual([8_000, 1, 1]);
      expect(await rewardOf(reward_id)).toMatchObject({ status: 'reserved', order_id });
    });

    it('se cambia por un cupón normal y de vuelta por el premio', async () => {
      const { w, reward_id, coupon_code, order_id } = await created();
      const { code } = await newCoupon(w, 'NORMAL');
      await edit(w, order_id, code);
      expect(pesos((await saved(order_id)).total)).toBe(27_000);
      expect((await rewardOf(reward_id)).status).toBe('available');
      expect([await usesOf(coupon_code), await usesOf(code)]).toEqual([0, 1]);
      await edit(w, order_id, coupon_code);
      expect(pesos((await saved(order_id)).total)).toBe(8_000);
      expect((await rewardOf(reward_id)).status).toBe('reserved');
      expect([await usesOf(coupon_code), await usesOf(code)]).toEqual([1, 0]);
    });

    it('se cambia por otro premio, y el mismo código en minúsculas no lo cuenta dos veces', async () => {
      const { w, reward_id, coupon_code, order_id } = await created();
      const other = await newReward(w);
      const { coupon_code: other_code } = await prepare(w.shop, other);
      await edit(w, order_id, other_code);
      expect([(await rewardOf(reward_id)).status, (await rewardOf(other)).status]).toEqual(['available', 'reserved']);
      expect([await usesOf(coupon_code), await usesOf(other_code)]).toEqual([0, 1]);
      await edit(w, order_id, other_code.toLowerCase());
      const order = await saved(order_id);
      expect([pesos(order.total), order.coupon_uses.length, await usesOf(other_code)]).toEqual([8_000, 1, 1]);
      expect((await rewardOf(other)).status).toBe('reserved');
    });
  });

  it('mesa: al cambiar o quitar el cliente, el premio vuelve a su dueño y la cuenta lo dice', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const stranger = await newCustomer('Luis');
    for (const customer_id of [stranger, null]) {
      const check = await openCheck(w, [w.burger, w.lemonade], coupon_code);
      const assign = (value: number | null) => as(w.shop, () => tables.assignCustomer(check.session_id, value));
      expect((await assign(w.customer_id)).loyalty_reward_released).toBeUndefined();
      expect([(await rewardOf(id)).status, (await saved(check.order_id)).total]).toEqual(['reserved', 8_000]);
      expect((await assign(customer_id)).loyalty_reward_released).toBe(true);
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      const order = await saved(check.order_id);
      expect([pesos(order.total), order.customer_id, order.coupon_id]).toEqual([30_000, customer_id, null]);
    }
  });

  /** Orden creada sin cobrar, fuera de una mesa, con el premio puesto. */
  const looseOrder = async (w: World, lines: Array<[Item, number]>) => {
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const net = (value: number) => Math.round((value / 1.08) * 100) / 100;
    const { id: order_id } = await db.orders.create({
      data: {
        store_id: w.shop.store_id, order_number: `D-${run}-${++next}`, state: 'created', customer_id: w.customer_id,
        subtotal_amount: 0, grand_total: 0,
        order_items: {
          create: lines.map(([item, quantity]) => ({
            product_id: item.id, product_name: `P${item.id}`, quantity, unit_price: net(item.price),
            final_unit_price: item.price, total_price: net(item.price * quantity),
            tax_amount_item: item.price - net(item.price), tax_rate: 0.08,
          })),
        },
      } as any,
    });
    await as(w.shop, () => orders.applyOrderCoupon(order_id, { coupon_code }));
    expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
    return { id, coupon_code, order_id };
  };
  const cancelLine = (w: World, order_id: number, line_id: number, units: object = {}) =>
    as(w.shop, () => orderFlow.cancelOrderItem(order_id, line_id, 'Ya no lo quiere', undefined, units as any));
  const headerOf = ({ total, discount_amount, tax_amount, coupon_id }: Saved) => ({
    total: pesos(total), discount: Number(discount_amount), tax: pesos(tax_amount), coupon_id,
  });

  describe('cancelar un producto desde el detalle de la orden', () => {
    it('el premio vuelve con su descuento: se cobra lo demás completo y el premio sirve una sola vez', async () => {
      const w = await newWorld();
      const combo = await newProduct(w.shop, 'Combo', 50_000, 20_000);
      const { id, coupon_code, order_id } = await looseOrder(w, [[w.burger, 1], [combo, 1]]);
      expect(pesos((await saved(order_id)).total)).toBe(50_000);
      await cancelLine(w, order_id, lineOf(await saved(order_id), w.burger).id);
      expect(headerOf(await saved(order_id))).toEqual({ total: 50_000, discount: 0, tax: 3_704, coupon_id: null });
      expect(pesos((await saved(order_id)).remaining_balance)).toBe(50_000);
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });

      await as(w.shop, () =>
        orderFlow.payOrder(order_id, {
          store_payment_method_id: w.shop.cash_id, payment_type: 'direct', amount_received: 60_000,
        } as any),
      );
      expect((await saved(order_id)).payments.map((p) => pesos(p.amount))).toEqual([50_000]);
      const again = await charge(w, [{ item: w.burger }, { item: w.lemonade }], { coupon_code });
      expect(await rewardOf(id)).toMatchObject({ status: 'used', order_id: again.order.id });
    });

    it('con tres hamburguesas: no deja quitar solo una y, al quitarlas todas, se va todo el descuento', async () => {
      const w = await newWorld();
      const { id, order_id } = await looseOrder(w, [[w.burger, 3], [w.lemonade, 1]]);
      const line_id = lineOf(await saved(order_id), w.burger).id;
      expect(await codeOf(cancelLine(w, order_id, line_id, { quantity: 1, expectedQuantity: 3 }))).toBe(
        'ORD_ITEM_PARTIAL_CANCEL_001',
      );
      expect((await rewardOf(id)).status).toBe('reserved');
      await cancelLine(w, order_id, line_id);
      expect(headerOf(await saved(order_id))).toEqual({ total: 8_000, discount: 0, tax: 593, coupon_id: null });
      expect((await rewardOf(id)).status).toBe('available');
    });

    it('quitar otro producto deja el premio con el suyo', async () => {
      const w = await newWorld();
      const { id, order_id } = await looseOrder(w, [[w.burger, 1], [w.lemonade, 1]]);
      await cancelLine(w, order_id, lineOf(await saved(order_id), w.lemonade).id);
      expect([pesos((await saved(order_id)).total), (await rewardOf(id)).status]).toEqual([0, 'reserved']);
    });

    it('en una mesa: el premio vuelve y la limonada se cobra completa', async () => {
      const w = await newWorld();
      const id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, id);
      const { order_id } = await openCheck(w, [w.burger, w.lemonade], coupon_code);
      await cancelLine(w, order_id, lineOf(await saved(order_id), w.burger).id);
      expect(headerOf(await saved(order_id))).toEqual({ total: 8_000, discount: 0, tax: 593, coupon_id: null });
      expect((await rewardOf(id)).status).toBe('available');
    });

    it('en una mesa con dos hamburguesas: el premio pasa a la otra y no se cobra su impuesto', async () => {
      const w = await newWorld();
      const id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, id);
      const { order_id } = await openCheck(w, [w.burger, w.burger, w.lemonade], coupon_code);
      const prize = (await saved(order_id)).order_items.find((line) => Number(line.discount_amount) > 0)!;
      await cancelLine(w, order_id, prize.id);
      const order = await saved(order_id);
      expect([order.total, pesos(order.tax_amount)]).toEqual([8_000, 593]);
      expect(order.coupon_id).not.toBeNull();
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
    });
  });

  describe('«Modificar Orden» después de cancelar el producto del premio', () => {
    const modify = (w: World, order_id: number, changes: object) =>
      as(w.shop, async () => {
        const { version } = await itemChanges.preview(order_id, changes as any);
        return itemChanges.apply(order_id, { ...changes, expected_version: version } as any);
      });
    const add = (...items: Item[]) => ({ add: items.map(({ id }) => ({ product_id: id, quantity: 1 })) });
    const pay = (w: World, order_id: number) =>
      as(w.shop, () =>
        orderFlow.payOrder(order_id, {
          store_payment_method_id: w.shop.cash_id, payment_type: 'direct', amount_received: 60_000,
        } as any),
      );
    const cancelled = async (all: boolean) => {
      const w = await newWorld();
      const { id, coupon_code, order_id } = await looseOrder(w, [[w.burger, 1], [w.lemonade, 1]]);
      const before = await saved(order_id);
      expect(before.coupon_uses).toHaveLength(1);
      await cancelLine(w, order_id, lineOf(before, w.burger).id);
      if (all) await cancelLine(w, order_id, lineOf(before, w.lemonade).id);
      expect((await saved(order_id)).coupon_uses).toHaveLength(0);
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      return { w, id, coupon_code, order_id };
    };

    it.each([['la hamburguesa', false], ['los dos productos', true]])(
      'se cancela y se vuelve a agregar %s: se cobra completo y el premio sirve en otra venta, una vez',
      async (_name, all) => {
        const { w, id, coupon_code, order_id } = await cancelled(all);
        await modify(w, order_id, add(...(all ? [w.burger, w.lemonade] : [w.burger])));
        expect(headerOf(await saved(order_id))).toEqual({ total: 30_000, discount: 0, tax: 2_222, coupon_id: null });
        await pay(w, order_id);
        expect((await saved(order_id)).payments.map((p) => pesos(p.amount))).toEqual([30_000]);
        expect((await rewardOf(id)).status).toBe('available');

        const sale = [{ item: w.burger }, { item: w.lemonade }];
        const other = await charge(w, sale, { coupon_code });
        expect(pesos((await saved(other.order.id)).total)).toBe(8_000);
        expect(await rewardOf(id)).toMatchObject({ status: 'used', order_id: other.order.id });
        expect(await codeOf(charge(w, sale, { coupon_code }))).toBe('LOYALTY_REWARD_TAKEN');
      },
    );

    it('se puede cambiar lo que queda sin que el premio soltado lo impida', async () => {
      const { w, order_id } = await cancelled(false);
      const { id } = lineOf(await saved(order_id), w.lemonade);
      await modify(w, order_id, { update: [{ order_item_id: id, quantity: 2 }] });
      expect(pesos((await saved(order_id)).total)).toBe(16_000);
    });

    it('nunca descuenta un premio sin apartarlo', async () => {
      const w = await newWorld();
      const { id, coupon_code, order_id } = await looseOrder(w, [[w.burger, 1], [w.lemonade, 1]]);
      await db.loyalty_rewards.update({ where: { id }, data: { status: 'available', order_id: null } });
      await modify(w, order_id, add(w.lemonade));
      expect(pesos((await saved(order_id)).total)).toBe(16_000);
      const reward = await rewardOf(id);
      expect(reward).toMatchObject({ status: 'reserved', order_id });
      expect(pesos(reward.discount_gross)).toBe(22_000);
      expect(await codeOf(charge(w, [{ item: w.burger }], { coupon_code }))).toBe('LOYALTY_REWARD_TAKEN');
    });
  });

  describe('cambiar el cliente de una orden sin cobrar que tiene el premio', () => {
    /** Orden con el premio, ya a nombre de otro cliente; `sent` = su estado tras elegir contra entrega. */
    const reassigned = async (sent?: 'pending_payment' | 'shipped') => {
      const w = await newWorld();
      const { id, coupon_code, order_id } = await looseOrder(w, [[w.burger, 1], [w.lemonade, 1]]);
      if (sent) {
        const cod = await db.system_payment_methods.create({
          data: {
            name: `cod-${run}-${++next}`, display_name: 'Contra entrega', type: 'cash', provider: 'internal',
            processing_mode: 'ON_DELIVERY',
          },
        });
        const { id: cod_id } = await db.store_payment_methods.create({
          data: { store_id: w.shop.store_id, system_payment_method_id: cod.id, state: 'enabled' },
        });
        const shipping = await db.shipping_methods.create({
          data: { store_id: w.shop.store_id, name: 'Domicilio', type: 'own_fleet' },
        });
        await db.orders.update({
          where: { id: order_id }, data: { delivery_type: 'home_delivery', shipping_method_id: shipping.id },
        });
        await as(w.shop, () =>
          orderFlow.payOrder(
            order_id, { store_payment_method_id: cod_id, payment_type: 'direct' } as any, { allowCodPromise: true },
          ),
        );
        expect((await saved(order_id)).state).toBe('pending_payment');
        await db.orders.update({ where: { id: order_id }, data: { state: sent } });
      }
      const company = await newCustomer('Empresa');
      await db.store_users.create({ data: { store_id: w.shop.store_id, user_id: company } });
      await as(w.shop, () => orders.update(order_id, { customer_id: company } as any));
      expect((await saved(order_id)).customer_id).toBe(company);
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
      return { w, id, coupon_code, order_id };
    };
    const pay = (w: World, order_id: number) =>
      as(w.shop, () =>
        orderFlow.payOrder(order_id, {
          store_payment_method_id: w.shop.cash_id, payment_type: 'direct', amount_received: 50_000,
        } as any),
      );
    const received = async (order_id: number) =>
      (await saved(order_id)).payments.filter((p) => p.state === 'succeeded').map((p) => pesos(p.amount));

    it.each(['pending_payment', 'shipped'] as const)('contra entrega en %s: el pago se registra y el premio queda usado', async (sent) => {
      const { w, id, order_id } = await reassigned(sent);
      await pay(w, order_id);
      expect(await received(order_id)).toEqual([8_000]);
      expect(await rewardOf(id)).toMatchObject({ status: 'used', order_id });
    });

    it('sin confirmar la venta: no se cobra con el premio de otro; al quitar el código, sí', async () => {
      const { w, id, order_id } = await reassigned();
      await expect(pay(w, order_id)).rejects.toMatchObject({ errorCode: 'LOYALTY_REWARD_OTHER_CUSTOMER' });
      expect([(await saved(order_id)).state, await received(order_id)]).toEqual(['created', []]);
      await as(w.shop, () => orders.applyOrderCoupon(order_id, { coupon_code: null }));
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      await pay(w, order_id);
      expect(await received(order_id)).toEqual([30_000]);
    });
  });

  describe('dos renglones de la misma hamburguesa a distinto precio', () => {
    /** Dos con queso a $26.000 y dos sencillas a $22.000: el premio va en las sencillas. */
    const lines = (w: World): Array<[Item, number]> => [[{ ...w.burger, price: 26_000 }, 2], [w.burger, 2]];
    const idsOf = (order: Saved) => {
      const [plain, cheese] = [...order.order_items].sort((a, b) => Number(a.unit_price) - Number(b.unit_price));
      expect([Number(cheese.discount_amount), pesos(plain.discount_amount)]).toEqual([0, 20_370]);
      return { cheese: cheese.id, plain: plain.id };
    };
    const sell = async () => {
      const w = await newWorld();
      await db.products.update({ where: { id: w.burger.id }, data: { allow_pos_price_override: true } });
      const reward_id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, reward_id);
      const response = await charge(
        w,
        lines(w).map(([item, quantity]) => ({
          item, quantity, extra: { final_unit_price: item.price, is_price_overridden: item.price !== w.burger.price, price_override_reason: 'Con queso' },
        })),
        { coupon_code },
      );
      const order = await saved(response.order.id);
      expect(pesos(order.total)).toBe(74_000);
      return { w, reward_id, coupon_code, order_id: order.id, ...idsOf(order) };
    };
    const refund = (w: World, order_id: number, order_item_id: number) =>
      as(w.shop, () =>
        refundFlow.createRefund(order_id, {
          items: [{ order_item_id, quantity: 2, inventory_action: 'restock', location_id: w.shop.location_id }],
          include_shipping: false, refund_method: 'cash', reason: 'Prueba',
        } as any),
      );

    it('sin cobrar, quitar las de queso: el premio sigue apartado', async () => {
      const w = await newWorld();
      const { id, order_id } = await looseOrder(w, lines(w));
      await cancelLine(w, order_id, idsOf(await saved(order_id)).cheese);
      expect(pesos((await saved(order_id)).total)).toBe(22_000);
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
    });

    it('sin cobrar, quitar las sencillas: el premio vuelve y las de queso se cobran completas', async () => {
      const w = await newWorld();
      const { id, order_id } = await looseOrder(w, lines(w));
      await cancelLine(w, order_id, idsOf(await saved(order_id)).plain);
      expect(headerOf(await saved(order_id))).toEqual({ total: 52_000, discount: 0, tax: 3_852, coupon_id: null });
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
    });

    it('pagada, devolver las de queso: el premio sigue usado', async () => {
      const { w, reward_id, coupon_code, order_id, cheese } = await sell();
      await refund(w, order_id, cheese);
      expect(await rewardOf(reward_id)).toMatchObject({ status: 'used', order_id });
      expect(await codeOf(charge(w, [{ item: w.burger }], { coupon_code }))).toBe('LOYALTY_REWARD_TAKEN');
    });

    it('pagada, devolver las sencillas: el premio vuelve', async () => {
      const { w, reward_id, order_id, plain } = await sell();
      await refund(w, order_id, plain);
      expect(await rewardOf(reward_id)).toMatchObject({ status: 'available', order_id: null });
    });
  });

  it('el código en minúsculas también sirve al cobrar', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { coupon_code } = await prepare(w.shop, id);
    const response = await charge(w, [{ item: w.burger }, { item: w.lemonade }], { coupon_code: coupon_code.toLowerCase() });
    expect(await saved(response.order.id)).toMatchObject({ total: 8_000, coupon_code });
    expect((await rewardOf(id)).status).toBe('used');
  });

  it('el respaldo no suelta el premio de una orden que se reactiva mientras la revisa', async () => {
    const w = await newWorld();
    const { reward_id, order } = await sellPrize(w);
    await db.$executeRaw`UPDATE orders SET state = 'cancelled' WHERE id = ${order.id}`;
    let checking: Promise<void> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE orders SET state = 'created' WHERE id = ${order.id}`;
      checking = sweep.run(); // todavía la ve cancelada y espera el candado
      await new Promise((done) => setTimeout(done, 1_000));
    });
    await checking;
    expect(await rewardOf(reward_id)).toMatchObject({ status: 'used', order_id: order.id });
  });

  it('el respaldo suelta el de una orden cancelada y cierra el de una vendida', async () => {
    const w = await newWorld();
    const { reward_id, order } = await sellPrize(w);
    await db.loyalty_rewards.update({ where: { id: reward_id }, data: { status: 'reserved', used_at: null } });
    await db.$executeRaw`UPDATE orders SET updated_at = now() at time zone 'utc' - interval '1 hour' WHERE id = ${order.id}`;
    // Contra entrega: mientras el dinero no llegue, sigue apartado.
    const payment = { where: { id: order.payments[0].id } };
    await db.payments.update({ ...payment, data: { state: 'pending' } });
    await sweep.run();
    expect((await rewardOf(reward_id)).status).toBe('reserved');
    await db.payments.update({ ...payment, data: { state: 'succeeded' } });
    await sweep.run();
    expect((await rewardOf(reward_id)).status).toBe('used');
    await db.$executeRaw`UPDATE orders SET state = 'cancelled' WHERE id = ${order.id}`;
    await sweep.run();
    expect(await rewardOf(reward_id)).toMatchObject({ status: 'available', order_id: null });
  });

  it('si la tienda pide la tarjeta, el premio solo sale con la de su dueño', async () => {
    const w = await newWorld();
    const id = await newReward(w);
    const { account_id } = await rewardOf(id);
    const ask = (code?: string) => codeOf(as(w.shop, () => rewards.prepare(id, w.shop.store_id, code)));
    await db.store_loyalty_settings.update({
      where: { store_id: w.shop.store_id }, data: { redeem_requires_card: true },
    });
    const scan_code = `VXF${String(run).padStart(16, '0')}`;
    const card = await db.loyalty_cards.create({
      data: { account_id, token_hash: `t${run}`.padEnd(64, '0'), token_enc: 'x', scan_code, created_via: 'pos' },
    });
    expect([await ask(), await ask(scan_code)]).toEqual(['LOYALTY_REWARD_CARD_REQUIRED', 'LOYALTY_REWARD_CARD_REQUIRED']);
    await db.loyalty_cards.update({ where: { id: card.id }, data: { link_status: 'confirmed' } });
    expect(await ask(scan_code)).toBe('sin error');
  });

  it('antes de cobrar, la unidad que regala el premio no suma sello', async () => {
    const w = await newWorld();
    await db.loyalty_program_versions.update({
      where: { id: w.version_id }, data: { earn_mode: 'product', max_stamps_per_sale: 5 },
    });
    await db.loyalty_program_items.create({ data: { version_id: w.version_id, product_id: w.burger.id } });
    const { coupon_code } = await prepare(w.shop, await newReward(w));
    const sales = new LoyaltySalesService(globalPrisma, loyalty, new LoyaltyLedgerService(globalPrisma, loyalty, quiet(), { announce: jest.fn() } as never));
    const stamps = async (quantity: number, code?: string) =>
      (
        await sales.preview(w.shop.store_id, {
          customer_id: w.customer_id, coupon_code: code, discounts: code ? 22_000 : 0,
          items: [{ product_id: w.burger.id, quantity, total: 22_000 * quantity }, { product_id: w.lemonade.id, quantity: 1, total: 8_000 }],
        })
      ).stamps;
    expect([await stamps(2), await stamps(2, coupon_code), await stamps(1, coupon_code)]).toEqual([2, 1, 0]);
  });

  it('antes de cobrar, con dos presentaciones la unidad gratis es la que gana el premio', async () => {
    const w = await newWorld();
    const [large, small] = await Promise.all(
      [['Grande', 22_000], ['Sencilla', 15_000]].map(([name, price]) =>
        db.product_variants.create({
          data: { product_id: w.burger.id, name: String(name), sku: `dos-${name}-${run}`, price_override: price } as any,
        }),
      ),
    );
    const { coupon_code } = await prepare(w.shop, await newReward(w, { variant_id: small.id, fallback_value: 15_000 }));
    const ledger = { preview: jest.fn().mockResolvedValue({ stamps: 0, reason: null, account_id: null }) };
    const sales = new LoyaltySalesService(globalPrisma, loyalty, ledger as never);
    const lines = async () => {
      await sales.preview(w.shop.store_id, {
        customer_id: w.customer_id, coupon_code, discounts: 15_000,
        items: [
          { product_id: w.burger.id, variant_id: large.id, quantity: 1, total: 22_000 },
          { product_id: w.burger.id, variant_id: small.id, quantity: 1, total: 15_000 },
        ],
      });
      return ledger.preview.mock.lastCall![0].lines.map((line: any) => [line.variant_id, line.net_amount, line.reward_units]);
    };
    expect(await lines()).toEqual([[large.id, 22_000, 0], [small.id, 0, 1]]);

    // La presentación que entrega esta sede manda sobre la que se ganó.
    await db.loyalty_program_store_items.create({
      data: { version_id: w.version_id, store_id: w.shop.store_id, role: 'reward', product_id: w.burger.id, variant_id: large.id },
    });
    expect(await lines()).toEqual([[large.id, 7_000, 1], [small.id, 15_000, 0]]);
  });

  it('un cupón normal sigue igual', async () => {
    const w = await newWorld();
    const coupon = await db.coupons.create({
      data: {
        store_id: w.shop.store_id, code: `DIEZ${run}`, name: 'Diez', discount_type: 'PERCENTAGE', discount_value: 10,
        valid_from: new Date(Date.now() - 86_400_000), valid_until: new Date(Date.now() + 86_400_000),
      } as any,
    });
    const response = await charge(w, [{ item: w.burger }, { item: w.lemonade }], { coupon_code: coupon.code });
    const order = await saved(response.order.id);
    expect([pesos(order.total), order.coupon_uses.length]).toEqual([27_000, 1]);
    expect((await db.coupons.findUniqueOrThrow({ where: { id: coupon.id } })).current_uses).toBe(1);
  });

  /** Como cliente, quiero usar mi premio en un pedido en línea o por WhatsApp, una sola vez. */
  describe('pedidos en línea y por WhatsApp', () => {
    type Channel = 'online' | 'whatsapp';
    const CHANNELS: Channel[] = ['online', 'whatsapp'];
    afterEach(() => jest.restoreAllMocks());
    // El número de pedido sale del conteo de órdenes del día: si una prueba
    // mueve `created_at` fuera del día (`letItExpire`), el siguiente pedido
    // repetiría el número y chocaría con la llave única. Aquí se mide el premio,
    // no la numeración, así que cada pedido de esta sección lleva uno propio.
    beforeEach(() => {
      jest.spyOn(checkout as any, 'generateOrderNumber').mockImplementation(async () => `L-${run}-${++next}`);
    });

    /** La tienda en línea: `null` = un invitado, sin entrar con su cuenta. */
    const visit = <T>(shop: Shop, customer_id: number | null, fn: () => Promise<T>): Promise<T> =>
      RequestContextService.runIsolated(
        {
          store_id: shop.store_id, organization_id: shop.organization_id, user_id: customer_id ?? undefined,
          is_super_admin: false, is_owner: false, roles: [], permissions: [],
        } as never,
        fn,
      );
    const pickup = async (shop: Shop) =>
      (
        (await db.shipping_methods.findFirst({ where: { store_id: shop.store_id } })) ??
        (await db.shipping_methods.create({ data: { store_id: shop.store_id, name: 'Recoger', type: 'pickup' } }))
      ).id;

    interface Buy { channel?: Channel; buyer?: number | null; card?: string; extra?: object }
    const buy = async (w: World, lines: Line[], coupon_code?: string, how: Buy = {}): Promise<any> => {
      const { channel = 'online', buyer = w.customer_id, card, extra } = how;
      const dto = {
        items: lines.map(({ item, quantity = 1 }) => ({
          product_id: item.id, product_variant_id: item.variant_id, quantity,
        })),
        shipping_method_id: await pickup(w.shop), coupon_code,
        ...(channel === 'online' ? { payment_method_id: w.shop.cash_id } : {}), ...extra,
      } as any;
      return visit(w.shop, buyer, () =>
        channel === 'online' ? checkout.checkout(dto, undefined, undefined, card) : checkout.whatsappCheckout(dto, card),
      );
    };
    const quote = (w: World, lines: Line[], coupon_code: string, { buyer = w.customer_id, card }: Buy = {}) =>
      visit(w.shop, buyer, () =>
        checkout.previewCouponDiscount(
          {
            coupon_code,
            items: lines.map(({ item, quantity = 1 }) => ({
              product_id: item.id, product_variant_id: item.variant_id, quantity,
            })),
          } as any,
          card,
        ),
      );
    const newCode = async (w: World, extra?: object) => {
      const id = await newReward(w, extra);
      return { id, code: (await prepare(w.shop, id)).coupon_code };
    };
    const newCard = async (account_id: number, link_status: string) => {
      const token = newCardToken();
      await db.loyalty_cards.create({
        data: {
          account_id, link_status, token_hash: secrets.hmac('token', token), token_enc: 'x',
          scan_code: newScanCode(), created_via: 'pos',
        },
      });
      return token;
    };
    const leftIn = async (w: World) => {
      const order = { store_id: w.shop.store_id };
      return [
        await db.orders.count({ where: order }), await db.payments.count({ where: { orders: order } }),
        await db.coupon_uses.count({ where: { order } }),
      ];
    };
    /** Pasan más de dos horas sin que llegue el pago. */
    const letItExpire = async (order_id: number) => {
      await db.$executeRaw`
        UPDATE orders SET created_at = now() at time zone 'utc' - interval '3 hours' WHERE id = ${order_id}`;
      await timeout.handlePendingPaymentTimeout();
      return (await saved(order_id)).state;
    };

    it('20 pedidos a la vez con el mismo premio: queda uno y los demás no dejan pedido ni pago', async () => {
      const w = await newWorld();
      const { id, code } = await newCode(w);
      await pickup(w.shop);
      // Dos pedidos a la vez pueden pedir el mismo número y chocar por eso: aquí se mide el premio.
      jest.spyOn(checkout as any, 'generateOrderNumber').mockImplementation(async () => `L-${run}-${++next}`);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          buy(w, [{ item: w.burger }, { item: w.lemonade }], code, { channel: CHANNELS[i % 2] }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(new Set(results.flatMap((r) => (r.status === 'rejected' ? [r.reason.errorCode] : [])))).toEqual(
        new Set(['LOYALTY_REWARD_TAKEN']),
      );
      const [orders_left, payments_left, uses_left] = await leftIn(w);
      expect([orders_left, uses_left]).toEqual([1, 1]);
      expect(payments_left).toBeLessThanOrEqual(1);
      const won = await db.orders.findFirstOrThrow({ where: { store_id: w.shop.store_id } });
      expect(won).toMatchObject({ coupon_code: code, customer_id: w.customer_id });
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id: won.id });
      expect((await db.coupons.findFirstOrThrow({ where: { loyalty_reward_id: id } })).current_uses).toBe(1);
    });

    /** El impuesto va aparte del precio publicado: la caja cobra 22.000 + 8 %. */
    const taxApart = async (w: World) => {
      await db.tax_categories.update({ where: { id: w.shop.tax_id }, data: { is_inclusive: false } });
      await db.tax_rates.updateMany({ where: { tax_category_id: w.shop.tax_id }, data: { is_inclusive: false } });
      await db.product_tax_assignments.updateMany({
        where: { tax_category_id: w.shop.tax_id }, data: { is_inclusive: false },
      });
    };
    it.each<[string, (w: World) => Promise<unknown>, Line['quantity'], object]>([
      ['sin promoción', async () => undefined, 1, {}],
      ['tres hamburguesas', async () => undefined, 3, {}],
      ['con promoción en la hamburguesa', (w) => newPromotion(w, 10, w.burger), 1, {}],
      ['con impuesto aparte', taxApart, 1, {}],
      ['premio de porcentaje', async () => undefined, 1, { reward_type: 'percent', reward_value: 15, product_id: null }],
    ])('%s: cobra lo mismo que la caja, y la vista previa lo dice', async (_name, change, quantity, extra) => {
      const w = await newWorld();
      await change(w);
      const lines = [{ item: w.burger, quantity }, { item: w.lemonade }];
      const counter = await saved(
        (await charge(w, lines, { coupon_code: (await newCode(w, extra)).code })).order.id,
      );
      for (const channel of CHANNELS) {
        const { id, code } = await newCode(w, extra);
        const seen = await quote(w, lines, code);
        const order = await saved((await buy(w, lines, code, { channel })).order_id);
        const reward = await rewardOf(id);
        expect([channel, order.total]).toEqual([channel, counter.total]);
        expect(reward).toMatchObject({ status: 'reserved', order_id: order.id });
        expect(seen).toMatchObject({ valid: true, discount_amount: Number(reward.discount_gross) });
      }
    });

    it('sin pagar en 2 horas: se cancela y el premio vuelve; si el pago llega tarde, se toma otra vez', async () => {
      const w = await newWorld();
      const { id, code } = await newCode(w);
      const { order_id } = await buy(w, [{ item: w.burger }, { item: w.lemonade }], code);
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
      expect(await letItExpire(order_id)).toBe('cancelled');
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });

      const reactivate = () => as(w.shop, () => orderFlow.reactivateOrder(order_id, {}));
      await reactivate();
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });

      // Ya lo usó en otra compra: el pedido viejo no vuelve con un premio que no tiene.
      await as(w.shop, () => orderFlow.cancelOrder(order_id, { reason: 'Prueba' } as any));
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      const other = await buy(w, [{ item: w.burger }], code, { channel: 'whatsapp' });
      expect(await codeOf(reactivate())).toBe('LOYALTY_REWARD_TAKEN');
      expect((await saved(order_id)).state).toBe('cancelled');
      expect((await rewardOf(id)).order_id).toBe(other.order_id);
    });

    it('en $0 con premio sigue vivo a las 2 horas; en $0 con un cupón normal se cancela como hoy', async () => {
      const w = await newWorld();
      const { id, code } = await newCode(w);
      const free = await buy(w, [{ item: w.burger }], code);
      expect((await saved(free.order_id)).total).toBe(0);
      expect(await rewardOf(id)).toMatchObject({ status: 'used', order_id: free.order_id });
      expect(await letItExpire(free.order_id)).toBe('pending_payment');
      expect((await rewardOf(id)).status).toBe('used');

      const coupon = await newCoupon(w, 100);
      const normal = await buy(w, [{ item: w.burger }], coupon.code);
      expect((await saved(normal.order_id)).total).toBe(0);
      expect(await letItExpire(normal.order_id)).toBe('cancelled');
    });

    /** Otro medio de pago de la tienda; el de siempre es efectivo. */
    const newMethod = async (shop: Shop, type: 'wompi' | 'addi') => {
      const system = await db.system_payment_methods.create({
        data: {
          name: `${type}-${run}-${++next}`, display_name: type, type, provider: type, processing_mode: 'ONLINE',
        },
      });
      const method = await db.store_payment_methods.create({
        data: { store_id: shop.store_id, system_payment_method_id: system.id, state: 'enabled' },
      });
      return { payment_method_id: method.id };
    };

    it.each(['wompi', 'addi'] as const)(
      '%s: si el premio deja el pedido en $0 no queda un cobro por hacer, y la tienda lo cierra sin cobrar',
      async (type) => {
        const w = await newWorld();
        const extra = await newMethod(w.shop, type);
        const { id, code } = await newCode(w);
        const free = await buy(w, [{ item: w.burger }], code, { extra });
        expect(free).toMatchObject({ total: 0, nothing_to_pay: true });
        expect(await db.payments.count({ where: { order_id: free.order_id } })).toBe(0);
        expect(await letItExpire(free.order_id)).toBe('pending_payment');

        await as(w.shop, () => orderFlow.fastTrackOrder(free.order_id, {} as any));
        const order = await saved(free.order_id);
        expect([order.state, order.total, order.coupon_uses.length]).toEqual(['finished', 0, 1]);
        expect(await rewardOf(id)).toMatchObject({ status: 'used', order_id: free.order_id });
        expect((await db.coupons.findFirstOrThrow({ where: { loyalty_reward_id: id } })).current_uses).toBe(1);
      },
    );

    it.each(['wompi', 'addi'] as const)(
      '%s: con saldo, o en $0 por un cupón normal, el cobro nace como siempre',
      async (type) => {
        const w = await newWorld();
        const extra = await newMethod(w.shop, type);
        const { code } = await newCode(w);
        const owed = await buy(w, [{ item: w.burger }, { item: w.lemonade }], code, { extra });
        const normal = await buy(w, [{ item: w.burger }], (await newCoupon(w, 100)).code, { extra });
        for (const [order, amount] of [[owed, 8_000], [normal, 0]] as const) {
          expect(order).toMatchObject({ total: amount, nothing_to_pay: false });
          const [payment, ...others] = await db.payments.findMany({ where: { order_id: order.order_id } });
          expect([Number(payment.amount), payment.state, others.length]).toEqual([amount, 'pending', 0]);
        }
      },
    );

    describe('si el pedido no se pudo terminar, el premio vuelve', () => {
      const givenBack = async (w: World, id: number) => {
        const order = await db.orders.findFirstOrThrow({ where: { store_id: w.shop.store_id } });
        expect(order.state).toBe('cancelled');
        expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      };

      it.each(CHANNELS)('sin inventario al apartarlo (%s)', async (channel) => {
        const w = await newWorld();
        const { id, code } = await newCode(w);
        jest.spyOn(stock, 'reserveStock').mockRejectedValueOnce(new VendixHttpException(ErrorCodes.INV_STOCK_001));
        await expect(buy(w, [{ item: w.burger }, { item: w.lemonade }], code, { channel })).rejects.toBeInstanceOf(
          VendixHttpException,
        );
        await givenBack(w, id);
      });

      it('no se pudo guardar el comprobante de la transferencia', async () => {
        const w = await newWorld();
        const { id, code } = await newCode(w);
        const system = await db.system_payment_methods.create({
          data: {
            name: `bank-${run}`, display_name: 'Transferencia', type: 'bank_transfer', provider: 'internal',
            processing_mode: 'DIRECT',
          },
        });
        const method = await db.store_payment_methods.create({
          data: { store_id: w.shop.store_id, system_payment_method_id: system.id, state: 'enabled' },
        });
        jest.spyOn(checkout as any, 'uploadCheckoutReceipt').mockRejectedValueOnce(new Error('sin archivo'));
        const dto = {
          items: [{ product_id: w.burger.id, quantity: 1 }, { product_id: w.lemonade.id, quantity: 1 }],
          shipping_method_id: await pickup(w.shop), payment_method_id: method.id, coupon_code: code,
        } as any;
        expect(
          await codeOf(visit(w.shop, w.customer_id, () => checkout.checkout(dto, { buffer: Buffer.from('x') } as any))),
        ).toBe('sin archivo');
        await givenBack(w, id);
      });
    });

    it('el premio de otra persona se rechaza al cotizar y al comprar', async () => {
      const w = await newWorld();
      const { id, code } = await newCode(w);
      const buyer = await newCustomer('Luis');
      expect(await quote(w, [{ item: w.burger }], code, { buyer })).toMatchObject({ valid: false, discount_amount: 0 });
      for (const channel of CHANNELS) {
        expect(await codeOf(buy(w, [{ item: w.burger }], code, { channel, buyer }))).toBe('LOYALTY_REWARD_NOT_YOURS');
      }
      expect(await leftIn(w)).toEqual([0, 0, 0]);
      expect((await rewardOf(id)).status).toBe('available');
    });

    it('sin entrar con la cuenta: solo con la tarjeta confirmada en la caja y a nombre de su dueño', async () => {
      const w = await newWorld();
      const phone = `301${String(run).slice(-7)}`;
      await db.users.update({ where: { id: w.customer_id }, data: { phone } });
      await db.store_users.create({ data: { store_id: w.shop.store_id, user_id: w.customer_id } });
      const role = await db.roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
      await db.user_roles.create({ data: { user_id: w.customer_id, role_id: role.id } });
      const { id, code } = await newCode(w);
      const lines = [{ item: w.burger }, { item: w.lemonade }];
      const guest = (typed: string) => ({ guest_customer: { first_name: 'Ana', last_name: 'Prueba', phone: typed } });
      const confirmed = await newCard(w.account_id, 'confirmed');
      const fresh = await newCard(w.account_id, 'unconfirmed');
      for (const channel of CHANNELS) {
        // Escribir el celular del dueño no basta, tampoco con un enlace sin confirmar.
        for (const card of [undefined, 'enlace-falso', fresh]) {
          expect(await codeOf(buy(w, lines, code, { channel, buyer: null, card, extra: guest(phone) }))).toBe(
            'LOYALTY_REWARD_SIGN_IN',
          );
        }
        // Con la tarjeta, pero el pedido quedaría a nombre de otra persona.
        expect(
          await codeOf(buy(w, lines, code, { channel, buyer: null, card: confirmed, extra: guest('3029990000') })),
        ).toBe('LOYALTY_REWARD_SIGN_IN');
      }
      expect(await quote(w, lines, code, { buyer: null })).toMatchObject({ valid: false });
      expect(await quote(w, lines, code, { buyer: null, card: confirmed })).toMatchObject({ valid: true });
      expect(await leftIn(w)).toEqual([0, 0, 0]);
      const { order_id } = await buy(w, lines, code, { buyer: null, card: confirmed, extra: guest(phone) });
      expect(await rewardOf(id)).toMatchObject({ status: 'reserved', order_id });
    });

    it('el código en minúsculas también sirve', async () => {
      const w = await newWorld();
      const { id, code } = await newCode(w);
      const { order_id } = await buy(w, [{ item: w.burger }, { item: w.lemonade }], code.toLowerCase());
      expect(await saved(order_id)).toMatchObject({ coupon_code: code });
      expect((await rewardOf(id)).order_id).toBe(order_id);
    });

    const newCoupon = (w: World, value: number) =>
      db.coupons.create({
        data: {
          store_id: w.shop.store_id, code: `LINEA${run}${++next}`, name: 'Normal', discount_type: 'PERCENTAGE',
          discount_value: value, valid_from: new Date(Date.now() - 86_400_000), valid_until: new Date(Date.now() + 86_400_000),
        } as any,
      });
    it.each(CHANNELS)('un cupón normal sigue igual (%s), también con la función apagada', async (channel) => {
      const w = await newWorld();
      const lines = [{ item: w.burger }, { item: w.lemonade }];
      const buyWithCoupon = async () => {
        const coupon = await newCoupon(w, 10);
        const order = await saved((await buy(w, lines, coupon.code, { channel })).order_id);
        const { current_uses } = await db.coupons.findUniqueOrThrow({ where: { id: coupon.id } });
        return [pesos(order.total), order.coupon_id, order.coupon_code, order.coupon_uses.length, current_uses];
      };
      expect(await buyWithCoupon()).toEqual([27_000, null, null, 1, 1]);
      const { id, code } = await newCode(w);
      await loyalty.updatePlatform({ enabled: false }, null);
      try {
        expect(await buyWithCoupon()).toEqual([27_000, null, null, 1, 1]);
        expect(await codeOf(buy(w, lines, code, { channel }))).toBe('CPN_FIND_001');
        expect(await quote(w, lines, code)).toMatchObject({ valid: false });
      } finally {
        await loyalty.updatePlatform({ enabled: true, all_stores: true }, null);
      }
      expect((await rewardOf(id)).status).toBe('available');
    });
  });

  /**
   * Cierre: como dueño, quiero que activar, comprar, ganar, usar el premio y anular cuadren
   * de punta a punta, y que apagar y encender la función no pierda ni duplique nada.
   */
  describe('de punta a punta', () => {
    const settled = new LoyaltyLedgerService(
      globalPrisma, loyalty, { report: jest.fn() } as never, { announce: jest.fn() } as never,
    );
    let asked: LoyaltySource[] = [];
    const evaluator = new LoyaltyEvaluatorService(
      globalPrisma, loyalty, settled, { add: async (sources: LoyaltySource[]) => asked.push(...sources) } as never,
      { report: jest.fn(), late: jest.fn(), caughtUp: jest.fn() } as never,
    );
    const noRedis = { set: jest.fn().mockRejectedValue(new Error('sin Redis')) };
    const realCards = new LoyaltyCardsService(
      globalPrisma, loyalty, secrets, settled, customers, history, new LoyaltyTurnService(noRedis as never), evaluator,
    );
    const site = new EcommerceLoyaltyService(
      globalPrisma, loyalty, realCards, { checkEnroll: async () => undefined } as never,
      { announceTableChanged: jest.fn() } as never, {} as never, { isEnforce: () => false } as never,
      { signUrl: async () => undefined } as never, { available: async () => false } as never, rewards,
    );
    site.enroll_floor_ms = 0;

    /** El barrido de cada 5 minutos, con la cola atendida enseguida. */
    const catchUp = async () => {
      asked = [];
      await evaluator.sweep(SWEEP_WINDOWS.recent);
      for (const source of asked) await settled.evaluate(source);
      return asked.length;
    };
    const turn = (enabled: boolean) => loyalty.updatePlatform({ enabled }, null);
    const stampsRequired = (w: World, stamps_required: number) =>
      db.loyalty_program_versions.update({ where: { id: w.version_id }, data: { stamps_required } });
    const cardOf = async (account_id: number) =>
      (await db.loyalty_accounts.findUniqueOrThrow({ where: { id: account_id } })).stamps_balance;
    const movements = (account_id: number) =>
      db.loyalty_ledger.findMany({ where: { account_id }, orderBy: { id: 'asc' } });
    const stampsOf = async (order_id: number) =>
      (await db.loyalty_ledger.aggregate({ where: { source_type: 'order', source_id: order_id, kind: { in: ['purchase', 'reversal'] } }, _sum: { stamps: true } }))
        ._sum.stamps ?? 0;
    const buyLemonade = async (w: World) => saved((await charge(w, [{ item: w.lemonade }])).order.id);
    const rewardsOf = (account_id: number) =>
      db.loyalty_rewards.findMany({ where: { account_id }, orderBy: { id: 'asc' } });
    const badCards = async () => (await evaluator.unbalanced()).map((row) => row.id);

    afterEach(() => turn(true));

    it('QR de la mesa → pagar → sello → completar → premio en caja → anular', async () => {
      const w = await newWorld();
      await stampsRequired(w, 2);
      const check = await openCheck(w, [w.burger, w.lemonade]);
      await db.orders.update({ where: { id: check.order_id }, data: { customer_id: null } });
      const { order_number } = await saved(check.order_id);
      const phone = `301${String(run % 1000).padStart(3, '0')}${String(++next).padStart(4, '0')}`;
      const { card_token } = await site.enroll(
        { store_id: w.shop.store_id, organization_id, customer_id: null } as never,
        {
          first_name: 'Ana', phone, marketing_opt_in: false, terms_version: `1.${w.version_id}`,
          source: 'table_qr', table_token: order_number,
        } as never,
        { ip: '10.0.0.1' },
      );
      const card = await db.loyalty_cards.findUniqueOrThrow({
        where: { token_hash: secrets.hmac('token', card_token!) }, include: { account: true },
      });
      const { id: account_id, customer_id } = card.account;
      await catchUp();
      expect(await cardOf(account_id)).toBe(0); // la mesa sigue sin pagar

      await charge(w, [], { table_session_id: check.session_id, customer_id: undefined });
      await catchUp();
      expect([await cardOf(account_id), await stampsOf(check.order_id)]).toEqual([1, 1]);

      await realCards.confirmAtCounter({ card_public_id: card.public_id, store_id: w.shop.store_id, user_id: user.id });
      const mine: World = { ...w, account_id, customer_id: customer_id! };
      const second = await buyLemonade(mine);
      await catchUp();
      const [reward] = await rewardsOf(account_id);
      expect([await cardOf(account_id), reward.status]).toEqual([0, 'available']);

      const { coupon_code } = await prepare(w.shop, reward.id);
      const third = await saved((await charge(mine, [{ item: w.burger }, { item: w.lemonade }], { coupon_code })).order.id);
      await catchUp();
      expect([third.total, await cardOf(account_id), (await rewardOf(reward.id)).status]).toEqual([8_000, 1, 'used']);
      expect(await codeOf(charge(mine, [{ item: w.burger }], { coupon_code }))).not.toBe('sin error');
      expect([await stockOf(w.burger), await stockOf(w.lemonade)]).toEqual([98, 97]);

      await giveBack(mine, third, [w.burger, w.lemonade]);
      await catchUp();
      expect([await cardOf(account_id), await stampsOf(third.id)]).toEqual([0, 0]);
      expect(await rewardOf(reward.id)).toMatchObject({ status: 'available', order_id: null });
      expect([await stockOf(w.burger), await stockOf(w.lemonade)]).toEqual([99, 98]);
      // La que completó la tarjeta sigue contando.
      expect(await stampsOf(second.id)).toBe(1);
      expect(await badCards()).not.toContain(account_id);
    });

    it('encender, apagar y volver a encender no pierde ni duplica', async () => {
      const w = await newWorld();
      const first = await buyLemonade(w);
      await catchUp();
      expect(await cardOf(w.account_id)).toBe(1);

      await turn(false);
      const off = await buyLemonade(w);
      expect(await catchUp()).toBe(0);
      expect(await settled.evaluate({ type: 'order', id: off.id })).toBeNull();
      expect((await movements(w.account_id)).length).toBe(1);

      await turn(true);
      await catchUp();
      expect([await cardOf(w.account_id), await stampsOf(off.id)]).toEqual([2, 1]);

      await turn(false);
      await giveBack(w, first, [w.lemonade]);
      await catchUp();
      expect(await cardOf(w.account_id)).toBe(2);
      for (const enabled of [true, false, true]) {
        await turn(enabled);
        await catchUp();
      }
      expect([await cardOf(w.account_id), await stampsOf(first.id), await stampsOf(off.id)]).toEqual([1, 0, 1]);
      expect((await movements(w.account_id)).map((row) => row.stamps)).toEqual([1, 1, -1]);
      expect(await badCards()).not.toContain(w.account_id);
    });

    it('un día de ventas: sellos, premios, inventario y contabilidad dan lo mismo', async () => {
      const w = await newWorld();
      await stampsRequired(w, 3);
      await new DefaultChartOfAccountsSeederService(globalPrisma, fiscal).seed({
        organization_id, store_id: w.shop.store_id,
      });
      const orders_sold: number[] = [];
      for (let n = 0; n < 6; n++) {
        orders_sold.push((await buyLemonade(w)).id);
        await catchUp();
      }
      const won = await rewardsOf(w.account_id);
      expect(won.map((row) => row.status)).toEqual(['available', 'available']);
      for (const { id } of won) {
        const { coupon_code } = await prepare(w.shop, id);
        orders_sold.push((await charge(w, [{ item: w.burger }, { item: w.lemonade }], { coupon_code })).order.id);
        await catchUp();
      }
      await book(w.shop);
      const books = await ledgerOf(w.shop); // antes de devolver
      const last = await saved(orders_sold.at(-1)!);
      await giveBack(w, last, [w.lemonade]); // solo lo pagado: el premio ya se consumió
      await catchUp();

      // Ventas contra sellos.
      const stamps = await Promise.all(orders_sold.map(stampsOf));
      expect(stamps).toEqual([1, 1, 1, 1, 1, 1, 1, 0]);
      expect(await cardOf(w.account_id)).toBe(7 - 2 * 3);

      // Premios contra órdenes, cupones, inventario y contabilidad.
      const used = await rewardsOf(w.account_id);
      expect(used.map((row) => [row.status, row.order_id])).toEqual([['used', orders_sold[6]], ['used', orders_sold[7]]]);
      expect(await db.coupon_uses.count({ where: { order_id: { in: orders_sold } } })).toBe(2);
      expect([await stockOf(w.burger), await stockOf(w.lemonade)]).toEqual([98, 93]);
      const given = used.reduce((sum, row) => sum + Number(row.discount_gross), 0);
      expect(pesos(given)).toBe(44_000);
      expect(pesos(books[417510] * 1.08)).toBe(44_000);
      expect(Math.abs(Object.values(books).reduce((sum, value) => sum + value, 0))).toBeLessThan(0.005);
      const cost = 2 * 8_000 + 8 * 3_000;
      expect(Object.values(books)).toEqual(expect.arrayContaining([cost, -cost]));
      expect(await badCards()).not.toContain(w.account_id);
    });

    it('apagada, una venta queda igual que en una tienda sin tarjeta y no escribe nada', async () => {
      const sellIn = async (with_program: boolean) => {
        const w = await newWorld();
        if (!with_program) {
          await db.loyalty_program_stores.deleteMany({ where: { store_id: w.shop.store_id } });
          await db.store_loyalty_settings.deleteMany({ where: { store_id: w.shop.store_id } });
        }
        await new DefaultChartOfAccountsSeederService(globalPrisma, fiscal).seed({
          organization_id, store_id: w.shop.store_id,
        });
        sent.length = 0;
        const response = await charge(w, [{ item: w.burger }, { item: w.lemonade, quantity: 2 }]);
        const order = await saved(response.order.id);
        await catchUp();
        await book(w.shop);
        const { state, subtotal_amount, discount_amount, tax_amount, grand_total, remaining_balance, coupon_id, coupon_code } = order;
        const sale = {
          answer: Object.keys(response).sort(), events: sent.map(([name]) => name),
          order: { state, coupon_id, coupon_code, money: [subtotal_amount, discount_amount, tax_amount, grand_total, remaining_balance].map(Number) },
          lines: order.order_items.map((line) => [Number(line.unit_price), line.quantity, Number(line.total_price), Number(line.discount_amount)]),
          paid: paid(order), stock: [await stockOf(w.burger), await stockOf(w.lemonade)], books: await ledgerOf(w.shop),
        };
        return { w, order, sale };
      };
      await turn(false);
      const plain = await sellIn(false);
      const hidden = await sellIn(true);
      expect(hidden.sale).toEqual(plain.sale);
      expect(await movements(hidden.w.account_id)).toEqual([]);
      expect(await db.loyalty_evaluations.count({ where: { store_id: { in: [plain.w.shop.store_id, hidden.w.shop.store_id] } } })).toBe(0);
      expect(await codeOf(prepare(hidden.w.shop, await newReward(hidden.w)))).not.toBe('sin error');
    });

    it('premio sin existencias: no se vende ni se gasta; al llegar, sí', async () => {
      const w = await newWorld();
      const id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, id);
      const setStock = (quantity: number) =>
        db.stock_levels.updateMany({
          where: { product_id: w.burger.id }, data: { quantity_on_hand: quantity, quantity_available: quantity },
        });
      const lines = [{ item: w.burger }, { item: w.lemonade }];
      await setStock(0);
      expect(await codeOf(charge(w, lines, { coupon_code }))).not.toBe('sin error');
      expect(await rewardOf(id)).toMatchObject({ status: 'available', order_id: null });
      expect(await db.payments.count({ where: { orders: { store_id: w.shop.store_id } } })).toBe(0);
      await setStock(1);
      expect((await saved((await charge(w, lines, { coupon_code })).order.id)).total).toBe(8_000);
      expect([(await rewardOf(id)).status, await stockOf(w.burger)]).toEqual(['used', 0]);
    });

    it('si el producto sube de precio, el premio cubre el precio del día', async () => {
      const w = await newWorld();
      const id = await newReward(w);
      const { coupon_code } = await prepare(w.shop, id);
      await db.products.update({ where: { id: w.burger.id }, data: { base_price: 25_000 } });
      const burger = { ...w.burger, price: 25_000 };
      const order = await saved((await charge(w, [{ item: burger }, { item: w.lemonade }], { coupon_code })).order.id);
      expect([order.total, pesos((await rewardOf(id)).discount_gross)]).toEqual([8_000, 25_000]);
    });

    it('dos fichas de la misma persona son dos tarjetas, y ninguna usa el premio de la otra', async () => {
      const w = await newWorld();
      const other_id = await newCustomer('Ana');
      const other = await db.loyalty_accounts.create({
        data: {
          organization_id, program_id: w.program_id, customer_id: other_id, cycle_version_id: w.version_id,
          enrolled_store_id: w.shop.store_id,
        },
      });
      await buyLemonade(w);
      await buyLemonade({ ...w, customer_id: other_id });
      await catchUp();
      expect([await cardOf(w.account_id), await cardOf(other.id)]).toEqual([1, 1]);
      const { coupon_code } = await prepare(w.shop, await newReward(w));
      expect(await codeOf(charge({ ...w, customer_id: other_id }, [{ item: w.burger }], { coupon_code }))).not.toBe('sin error');
    });
  });
});
