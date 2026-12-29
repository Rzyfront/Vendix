import { readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { AdjustmentType } from '../../wallet/dto/adjust-wallet.dto';
import { WalletBalanceService } from '../../wallet/services/wallet-balance.service';
import { WalletService } from '../../wallet/wallet.service';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

const CASH = '110505';
const BANK = '111005';
const ADVANCE = '280505';

/** La revisión que se corre a mano, sin su transacción de solo lectura. */
const REVIEW = readFileSync(
  join(__dirname, '../../../../../scripts/wallet-topups-without-entry.sql'),
  'utf8',
)
  .replace(/--.*$/gm, '')
  .replace('BEGIN TRANSACTION READ ONLY;', '')
  .replace('ROLLBACK;', '')
  .trim()
  .replace(/;$/, '');

/**
 * QUI-1499 — Como dueño, quiero que cada recarga de saldo a favor quede en la
 * contabilidad: la recarga, el aviso y el asiento son los de verdad.
 */
describeDestructiveE2E('Cada recarga de saldo a favor deja su asiento (QUI-1499)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const global = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let sequence = 0;

  const scope = new FiscalScopeService(prisma);
  const mapping = new AccountMappingService(
    prisma,
    { get: async () => undefined, set: async () => undefined, del: async () => undefined } as any,
    { keys: async () => [], del: async () => 0 } as any,
    scope,
  );
  const service = new AutoEntryService(
    prisma,
    mapping,
    scope,
    { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any,
    new AccountingEntryFailureService(prisma, { add: async () => undefined } as any),
  );
  const listener = Object.assign(Object.create(AccountingEventsListener.prototype), {
    auto_entry_service: service,
    logger: { log: jest.fn(), error: jest.fn() },
    isFlowEnabled: async () => true,
  }) as AccountingEventsListener;

  async function shop() {
    const tag = `wt-${run}-${++sequence}`;
    const { id: organization_id } = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com`, fiscal_scope: 'STORE' },
    });
    const { id: customer_id } = await db.users.create({
      data: { organization_id, username: tag, password: 'x', first_name: 'Ana', last_name: 'Prueba' },
    });
    const { id: store_id } = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, tax_id: '900111222' },
    });
    await new DefaultChartOfAccountsSeederService(global, scope).seed({ organization_id, store_id });
    const book = await db.accounting_entities.findFirstOrThrow({ where: { organization_id, store_id } });

    const as = <T>(fn: () => Promise<T>) =>
      RequestContextService.runIsolated(
        { organization_id, store_id, user_id: customer_id, is_super_admin: false, is_owner: true, permissions: [] },
        fn,
      );
    /** Lo que la billetera le avisó a contabilidad. */
    const sent: Array<[string, any]> = [];
    const wallets = new WalletService(
      prisma,
      new WalletBalanceService(prisma),
      { emit: (name: string, event: any) => sent.push([name, event]) } as any,
      { recordModuleCashMovement: async () => null } as any,
      { assertSessionForSales: async () => undefined } as any,
    );
    const deliver = async ([name, event]: [string, any]) =>
      as(() =>
        name === 'wallet.credited' ? listener.handleWalletCredited(event) : listener.handleWalletDebited(event),
      );
    const topUp = async (amount: number, payment_method: string) => {
      const { transaction } = await as(() => wallets.topUp(customer_id, { amount, payment_method }, customer_id));
      await deliver(sent[sent.length - 1]);
      return transaction;
    };
    const adjust = async (type: AdjustmentType, amount: number) => {
      await as(() => wallets.adjust(customer_id, { type, amount, reason: 'Prueba' }, customer_id));
      await deliver(sent[sent.length - 1]);
    };
    /** Saldo (débito − crédito) de una cuenta en el libro. */
    const balance = async (code: string) => {
      const { _sum } = await db.accounting_entry_lines.aggregate({
        where: { entry: { accounting_entity_id: book.id }, account: { code, accounting_entity_id: book.id } },
        _sum: { debit_amount: true, credit_amount: true },
      });
      return Number(_sum.debit_amount ?? 0) - Number(_sum.credit_amount ?? 0);
    };
    const entries = () => db.accounting_entries.count({ where: { organization_id } });
    const wallet = () => db.wallets.findFirstOrThrow({ where: { store_id, customer_id } });
    const review = async () =>
      (await db.$queryRawUnsafe<any[]>(REVIEW)).filter((row) => row.tienda_id === store_id);
    return { organization_id, store_id, customer_id, as, sent, deliver, topUp, adjust, balance, entries, wallet, review };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    // Vive solo en una migración: impide dos asientos del mismo documento.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
  });
  afterAll(() => Promise.all([prisma.$disconnect(), global.$disconnect()]));

  it('tres recargas del mismo cliente: tres asientos, efectivo en Caja y transferencia en Bancos', async () => {
    const t = await shop();
    await t.topUp(50_000, 'cash');
    await t.topUp(30_000, 'bank_transfer');
    await t.topUp(50_000, 'cash');
    expect(await t.entries()).toBe(3);
    expect(await Promise.all([CASH, BANK, ADVANCE].map(t.balance))).toEqual([100_000, 30_000, -130_000]);

    // El mismo aviso otra vez, uno por uno y a la vez, no duplica.
    for (const notice of t.sent) await t.deliver(notice);
    await Promise.all(t.sent.map(t.deliver));
    expect(await t.entries()).toBe(3);
    expect(await t.review()).toEqual([]);
  });

  it('gastar el saldo cuadra: lo que queda en la billetera es lo que dicen los libros', async () => {
    const t = await shop();
    await t.topUp(50_000, 'cash');
    await t.topUp(30_000, 'bank_transfer');
    const order = await db.orders.create({ data: { store_id: t.store_id, order_number: `WT-${run}-${++sequence}` } });
    const payment = await db.payments.create({ data: { order_id: order.id, amount: 60_000, state: 'succeeded' } });
    const { id: wallet_id } = await t.wallet();
    await t.as(() =>
      new WalletBalanceService(prisma).debit(wallet_id, 60_000, { reference_type: 'sale', reference_id: payment.id }),
    );
    await t.as(() =>
      service.onPaymentReceived({
        payment_id: payment.id, order_id: order.id, organization_id: t.organization_id, store_id: t.store_id,
        payment_method: 'wallet', amount: 60_000, subtotal_amount: 60_000, tax_amount: 0,
      }),
    );
    expect(await t.balance(ADVANCE)).toBe(-20_000);
    expect(Number((await t.wallet()).balance)).toBe(20_000);

    // Los ajustes manuales tampoco se pierden después del primero.
    await t.adjust(AdjustmentType.CREDIT, 5_000);
    await t.adjust(AdjustmentType.DEBIT, 4_000);
    await t.adjust(AdjustmentType.DEBIT, 1_000);
    expect(await t.balance(ADVANCE)).toBe(-20_000);
    expect(Number((await t.wallet()).balance)).toBe(20_000);
  });

  it('un asiento de antes no tapa una recarga nueva, y la revisión lista solo las que faltan', async () => {
    const t = await shop();
    const { id: wallet_id } = await t.as(() =>
      db.wallets.create({
        data: { store_id: t.store_id, organization_id: t.organization_id, customer_id: t.customer_id },
      }),
    );
    // Antes de la corrección: tres recargas y un solo asiento, con el número de la billetera.
    const balances = new WalletBalanceService(prisma);
    const before: Array<{ id: number }> = [];
    for (const [amount, method] of [[50_000, 'cash'], [30_000, 'bank_transfer'], [20_000, 'cash']] as const) {
      const { transaction } = await t.as(() =>
        balances.credit(wallet_id, amount, { reference_type: 'topup', description: `Top-up via ${method}` }),
      );
      before.push(transaction);
    }
    const old = (source_id: number) =>
      t.as(() =>
        service.createAutoEntry({
          source_type: 'wallet.credited', source_id, organization_id: t.organization_id, store_id: t.store_id,
          description: `Recarga wallet #${source_id} - topup`,
          lines: [
            { account_code: CASH, description: 'Caja', debit_amount: 50_000, credit_amount: 0 },
            { account_code: ADVANCE, description: 'Anticipo', debit_amount: 0, credit_amount: 50_000 },
          ],
        }),
      );
    await old(wallet_id);
    const missing = (await t.review()).map((row) => [row.recarga_id, Number(row.valor), row.medio, row.tienda_con_contabilidad]);
    expect(missing).toEqual([
      [before[1].id, 30_000, 'bank_transfer', true],
      [before[2].id, 20_000, 'cash', true],
    ]);

    // Otra billetera con el mismo número que una recarga nueva: no se confunden.
    const next = await t.topUp(10_000, 'cash');
    await old(next.id + 1);
    const after = await t.topUp(15_000, 'cash');
    expect(
      await db.accounting_entries.count({
        where: { organization_id: t.organization_id, source_type: 'wallet_transaction.credited', source_id: { in: [next.id, after.id] } },
      }),
    ).toBe(2);
    expect((await t.review()).map((row) => row.recarga_id)).toEqual([before[1].id, before[2].id]);
  });
});
