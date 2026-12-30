import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Client } from 'pg';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../../accounting/auto-entries/auto-entry.service';
import { WalletBalanceService } from '../../wallet/services/wallet-balance.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LOYALTY_CREDIT_GRANTED, LOYALTY_CREDIT_REVERTED, LoyaltyCreditService } from './loyalty-credit.service';

jest.mock('../../../../email/email.service', () => ({ EmailService: class EmailService {} }));

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const CORE = migration('20270626090000_loyalty_core');
const PUBLICITY = migration('20270704090000_seed_puc_523560_propaganda_y_publicidad');

const EXPENSE = '523560';
const ADVANCE = '280505';
const PRIZE = 10_000;
const day = (n: number) => new Date(Date.UTC(2027, 6, 5 + n, 17));

/**
 * QUI-1492 — Como cliente, quiero que al llenar mi tarjeta me llegue el saldo a favor;
 * como dueño, que quede como gasto y no como dinero que entró a la caja.
 */
describeDestructiveE2E('Premio en saldo a favor contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const global = new GlobalPrismaService();
  const prisma = new StorePrismaService();
  const db = global.withoutScope();
  const run = Date.now();
  let sql: Client;
  let next = 0;
  /** ¿La tienda lleva en su contabilidad los movimientos de billetera? */
  let accounts_wallet = true;
  const posting_errors: string[] = [];

  const scope = new FiscalScopeService(prisma);
  const failures = new AccountingEntryFailureService(prisma, { add: async () => undefined } as never);
  const entries = new AutoEntryService(
    prisma,
    new AccountMappingService(
      prisma,
      { get: async () => undefined, set: async () => undefined, del: async () => undefined } as never,
      { keys: async () => [], del: async () => 0 } as never,
      scope,
    ),
    scope,
    { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as never,
    failures,
  );
  const listener = Object.assign(Object.create(AccountingEventsListener.prototype), {
    auto_entry_service: entries,
    logger: { log: jest.fn(), error: (message: string) => posting_errors.push(message) },
    isFlowEnabled: async () => accounts_wallet,
  }) as AccountingEventsListener;
  const events = new EventEmitter2();
  events.on(LOYALTY_CREDIT_GRANTED, (event) => listener.handleLoyaltyCreditGranted(event));
  events.on(LOYALTY_CREDIT_REVERTED, (event) => listener.handleLoyaltyCreditReverted(event));
  const announced = jest.spyOn(events, 'emitAsync');

  const wallets = new WalletBalanceService(prisma);
  const settings = new LoyaltySettingsService(global, { log: jest.fn().mockResolvedValue(undefined) } as never);
  const ledger = new LoyaltyLedgerService(
    global, settings, { report: jest.fn() } as never, new LoyaltyCreditService(wallets, events),
  );

  beforeAll(async () => {
    assertDisposableDatabase();
    sql = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await sql.connect();
    await sql.query(CORE);
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });
  beforeEach(() => {
    accounts_wallet = true;
    announced.mockClear();
  });
  afterEach(() => expect(posting_errors.splice(0)).toEqual([]));
  afterAll(async () => {
    await sql.end();
    await global.$disconnect();
    await prisma.$disconnect();
  });

  /** Tienda con su plan de cuentas y una tarjeta de 3 sellos que regala $10.000. */
  async function shop() {
    const tag = `saldo-${run}-${++next}`;
    const { id: organization_id } = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com`, fiscal_scope: 'STORE' },
    });
    const { id: customer_id } = await db.users.create({
      data: { organization_id, username: tag, password: 'x', first_name: 'Ana', last_name: 'Prueba' },
    });
    const { id: store_id } = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, tax_id: '900111222', timezone: 'America/Bogota' },
    });
    await db.store_loyalty_settings.create({ data: { store_id, enabled: true } });
    await new DefaultChartOfAccountsSeederService(global, scope).seed({ organization_id, store_id });
    const program = await db.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Prueba', status: 'active',
        stores: { create: { store_id, joined_at: day(-90) } },
      },
    });
    const version = await db.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 0, stamps_required: 3,
        welcome_stamps: 0, cooldown_minutes: 0, reward_type: 'store_credit', reward_value: PRIZE, claim_days: 30,
      },
    });
    await db.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    const account = await db.loyalty_accounts.create({
      data: {
        organization_id, program_id: program.id, customer_id, cycle_version_id: version.id,
        enrolled_store_id: store_id, created_at: day(-90),
      },
    });

    const buy = async (n: number) => {
      const { id } = await db.orders.create({
        data: {
          store_id, customer_id, order_number: `F-${run}-${++next}`, state: 'finished',
          subtotal_amount: 30_000, grand_total: 30_000,
          order_items: { create: [{ product_name: 'Producto', quantity: 1, unit_price: 30_000, total_price: 30_000 }] },
          payments: { create: [{ amount: 30_000, state: 'succeeded', paid_at: day(n) }] },
        },
      });
      return id;
    };
    const evaluate = (id: number) => ledger.evaluate({ type: 'order', id });
    const setState = async (id: number, state: 'cancelled' | 'finished') => {
      await db.orders.update({ where: { id }, data: { state } });
      return evaluate(id);
    };
    /** Tres compras: la última completa la tarjeta. */
    const fill = async () => {
      const orders: number[] = [];
      for (let n = 0; n < 3; n++) {
        orders.push(await buy(n));
        await evaluate(orders[n]);
      }
      return orders;
    };
    const wallet = () => db.wallets.findFirst({ where: { store_id, customer_id } });
    const money = async () => Number((await wallet())?.balance ?? 0);
    const spend = async (amount: number) => {
      const { id } = (await wallet())!;
      return db.$transaction((tx) => wallets.debitInTransaction(tx, id, amount, { reference_type: 'adjustment' }));
    };
    const card = async () => {
      const { stamps_balance } = await db.loyalty_accounts.findUniqueOrThrow({ where: { id: account.id } });
      const rewards = await db.loyalty_rewards.findMany({ where: { account_id: account.id }, orderBy: { id: 'asc' } });
      return { stamps: stamps_balance, rewards: rewards.map((reward) => reward.status) };
    };
    /** Los asientos: de qué son y sus líneas `[cuenta, débito, crédito]`. */
    const book = async () => {
      const rows = await db.accounting_entries.findMany({
        where: { organization_id },
        orderBy: { id: 'asc' },
        include: { accounting_entry_lines: { orderBy: { id: 'asc' }, include: { account: { select: { code: true } } } } },
      });
      return rows.map((row) => ({
        of: row.source_type,
        lines: row.accounting_entry_lines.map((line) => [
          line.account.code, Number(line.debit_amount), Number(line.credit_amount),
        ]),
      }));
    };
    return { organization_id, store_id, buy, evaluate, setState, fill, wallet, money, spend, card, book };
  }

  const GRANTED = { of: 'loyalty.credit_granted', lines: [[EXPENSE, PRIZE, 0], [ADVANCE, 0, PRIZE]] };
  const REVERTED = { of: 'loyalty.credit_reverted', lines: [[ADVANCE, PRIZE, 0], [EXPENSE, 0, PRIZE]] };

  it('al completar entra una sola vez, aunque la venta se mida muchas veces a la vez', async () => {
    const s = await shop();
    const orders = [await s.buy(0), await s.buy(1), await s.buy(2)];
    await s.evaluate(orders[0]);
    await s.evaluate(orders[1]);
    expect(await s.wallet()).toBeNull();
    await Promise.all(Array.from({ length: 8 }, () => s.evaluate(orders[2])));
    await s.evaluate(orders[2]);

    expect(await s.money()).toBe(PRIZE);
    expect(await s.card()).toEqual({ stamps: 0, rewards: ['credited'] });
    const moves = await db.wallet_transactions.findMany({
      where: { wallet: { store_id: s.store_id } }, include: { loyalty_reward: true },
    });
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'credit', state: 'completed', reference_type: 'loyalty_reward' });
    expect(moves[0].reference_id).toBe(moves[0].loyalty_reward!.id);

    // Gasto contra lo que se le debe al cliente: ni Caja ni Bancos, ni aviso de recarga.
    expect(await s.book()).toEqual([GRANTED]);
    expect(announced.mock.calls.map(([name]) => name)).toEqual([LOYALTY_CREDIT_GRANTED]);
    expect(await db.cash_register_movements.count({ where: { store_id: s.store_id } })).toBe(0);
  });

  it('dos compras distintas a la vez, con la billetera sin crear: un solo premio', async () => {
    const s = await shop();
    await s.evaluate(await s.buy(0));
    const rest = [await s.buy(1), await s.buy(2)];
    await Promise.all(rest.map((id) => s.evaluate(id)));
    expect(await s.money()).toBe(PRIZE);
    expect(await s.book()).toEqual([GRANTED]);
  });

  it('al devolver la compra con el saldo sin usar, sale y queda el asiento inverso', async () => {
    const s = await shop();
    const orders = await s.fill();
    await s.setState(orders[2], 'cancelled');
    await s.evaluate(orders[2]);
    expect(await s.money()).toBe(0);
    expect(await s.card()).toEqual({ stamps: 2, rewards: ['voided'] });
    expect(await s.book()).toEqual([GRANTED, REVERTED]);

    // Se vuelve a cobrar: es otro premio, con su propio asiento.
    await s.setState(orders[2], 'finished');
    expect(await s.money()).toBe(PRIZE);
    expect(await s.card()).toEqual({ stamps: 0, rewards: ['voided', 'credited'] });
    expect(await s.book()).toEqual([GRANTED, REVERTED, GRANTED]);
  });

  it('si ya lo gastó queda un sello en contra y el saldo no se toca, ni con una recarga después', async () => {
    const s = await shop();
    const orders = await s.fill();
    await s.spend(8_000);
    await s.setState(orders[2], 'cancelled');
    expect(await s.money()).toBe(2_000);
    expect(await s.card()).toEqual({ stamps: -1, rewards: ['used'] });

    const { id } = (await s.wallet())!;
    await db.$transaction((tx) => wallets.creditInTransaction(tx, id, 50_000, { reference_type: 'topup' }));
    await s.evaluate(orders[2]);
    expect(await s.money()).toBe(52_000);
    expect(await s.card()).toEqual({ stamps: -1, rewards: ['used'] });
    expect(await s.book()).toEqual([GRANTED]);
  });

  it('lo retenido para otro pago no cuenta como disponible', async () => {
    const s = await shop();
    const orders = await s.fill();
    await db.wallets.update({ where: { id: (await s.wallet())!.id }, data: { held_balance: 1 } });
    await s.setState(orders[2], 'cancelled');
    expect(await s.money()).toBe(PRIZE);
    expect((await s.card()).stamps).toBe(-1);
  });

  it('con la billetera inactiva la compra conserva su sello y el premio entra después', async () => {
    const s = await shop();
    const customer_id = (await db.loyalty_accounts.findFirstOrThrow({ where: { organization_id: s.organization_id } })).customer_id;
    const { id } = await db.wallets.create({
      data: { store_id: s.store_id, organization_id: s.organization_id, customer_id, is_active: false },
    });
    const orders = await s.fill();
    expect(await s.card()).toEqual({ stamps: 0, rewards: ['available'] });
    expect(await s.money()).toBe(0);
    await db.wallets.update({ where: { id }, data: { is_active: true } });
    await s.evaluate(orders[2]);
    expect(await s.card()).toEqual({ stamps: 0, rewards: ['credited'] });
    expect(await s.money()).toBe(PRIZE);
  });

  it('si el premio nunca se contabilizó, retirarlo no deja un asiento suelto', async () => {
    const s = await shop();
    accounts_wallet = false;
    const orders = await s.fill();
    accounts_wallet = true;
    await s.setState(orders[2], 'cancelled');
    expect(await s.money()).toBe(0);
    expect(await s.book()).toEqual([]);
  });

  it('con el interruptor de Vendix apagado no se crea billetera, premio ni asiento', async () => {
    const s = await shop();
    await settings.updatePlatform({ enabled: false }, null);
    try {
      expect((await s.fill()).length).toBe(3);
      expect(await s.wallet()).toBeNull();
      expect(await s.card()).toEqual({ stamps: 0, rewards: [] });
      expect(await s.book()).toEqual([]);
      expect(announced).not.toHaveBeenCalled();
    } finally {
      await settings.updatePlatform({ enabled: true }, null);
    }
  });

  it('la migración pone 523560 donde falta, una vez, y no toca un plan propio', async () => {
    const [old, foreign] = [await shop(), await shop()];
    const accounts = (organization_id: number) =>
      db.chart_of_accounts.findMany({ where: { organization_id, code: EXPENSE }, include: { parent: true } });
    for (const { organization_id } of [old, foreign]) {
      await db.chart_of_accounts.deleteMany({ where: { organization_id, code: EXPENSE } });
    }
    await db.chart_of_accounts.updateMany({
      where: { organization_id: foreign.organization_id, code: '5235' }, data: { name: 'Regalías' },
    });
    await sql.query(PUBLICITY);
    await sql.query(PUBLICITY);
    expect(await accounts(foreign.organization_id)).toEqual([]);
    const created = await accounts(old.organization_id);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      name: 'Propaganda y Publicidad', account_type: 'expense', nature: 'debit', level: 4,
      accepts_entries: true, is_active: true, parent: { code: '5235' },
    });
    await old.fill();
    expect(await old.book()).toEqual([GRANTED]);
  });
});
