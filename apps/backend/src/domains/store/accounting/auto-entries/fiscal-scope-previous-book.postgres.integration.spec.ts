import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1451 — Como dueño que pasó sus tiendas a una sola empresa, quiero que lo
 * que venía de antes se salde donde estaba, para que ningún libro quede con una
 * deuda que ya se pagó.
 *
 * Los asientos se registran de verdad y con el cliente con alcance: el libro de
 * la tienda solo se ve si el contexto lo dice. NIT y nombres inventados.
 */
const NIT = '900111222';
const ADVANCE = '280505';
const VAT_GENERATED = '240802';
const VAT_DEDUCTIBLE = '240804';
const VAT_PAYABLE = '240810';
const RECEIVABLE = '132005';
const PAYABLE = '231505';

describeDestructiveE2E('Libro anterior de la tienda tras pasar a la organización (QUI-1451)', () => {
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
  const failures = new AccountingEntryFailureService(prisma, {
    add: async () => undefined,
  } as any);
  const service = new AutoEntryService(
    prisma,
    mapping,
    scope,
    { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any,
    failures,
  );

  interface Company {
    organization_id: number;
    user_id: number;
    store_id: number;
    store_book: number;
  }

  const as = <T>(company: Company, fn: () => Promise<T>, store_id?: number) =>
    RequestContextService.runIsolated(
      {
        organization_id: company.organization_id,
        store_id,
        user_id: company.user_id,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      },
      fn,
    );

  async function company(): Promise<Company> {
    const tag = `pb-${run}-${++sequence}`;
    const organization = await db.organizations.create({
      data: {
        name: tag,
        slug: tag,
        email: `${tag}@example.com`,
        account_type: 'MULTI_STORE_ORG',
        operating_scope: 'ORGANIZATION',
        fiscal_scope: 'STORE',
      },
    });
    const organization_id = organization.id;
    const user = await db.users.create({
      data: {
        organization_id,
        username: tag,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Prueba',
      },
    });
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, tax_id: NIT },
    });
    await new DefaultChartOfAccountsSeederService(global, scope).seed({
      organization_id,
      store_id: store.id,
    });
    const entity = await db.accounting_entities.findFirstOrThrow({
      where: { organization_id, store_id: store.id },
    });
    await db.accounting_entities.update({ where: { id: entity.id }, data: { tax_id: NIT } });
    return { organization_id, user_id: user.id, store_id: store.id, store_book: entity.id };
  }

  /** El cambio de modo ya aplicado (el traspaso tiene su propio spec). */
  async function unify({ organization_id, user_id }: Company): Promise<number> {
    await db.organizations.update({
      where: { id: organization_id },
      data: { fiscal_scope: 'ORGANIZATION' },
    });
    await db.fiscal_scope_audit_log.create({
      data: {
        organization_id,
        previous_value: 'STORE',
        new_value: 'ORGANIZATION',
        changed_by_user_id: user_id,
      },
    });
    const entity = await db.accounting_entities.create({
      data: {
        organization_id,
        scope: 'ORGANIZATION',
        fiscal_scope: 'ORGANIZATION',
        name: 'Empresa',
        tax_id: NIT,
      },
    });
    scope.invalidateFiscalScopeCache(organization_id);
    await new DefaultChartOfAccountsSeederService(global, scope).seed({ organization_id });
    return entity.id;
  }

  /** Saldo (débito − crédito) de una cuenta en un libro. */
  async function balance(accounting_entity_id: number, code: string): Promise<number> {
    const { _sum } = await db.accounting_entry_lines.aggregate({
      where: {
        entry: { accounting_entity_id },
        account: { code, accounting_entity_id },
      },
      _sum: { debit_amount: true, credit_amount: true },
    });
    return Number(_sum.debit_amount ?? 0) - Number(_sum.credit_amount ?? 0);
  }
  const balances = (book: number, codes: string[]) =>
    Promise.all(codes.map((code) => balance(book, code)));
  const pending = ({ organization_id }: Company) =>
    db.accounting_entry_failures.findMany({
      where: { organization_id, resolved_at: null },
      select: { source_type: true, error_message: true },
    });

  const createOrder = (store_id: number) =>
    db.orders.create({ data: { store_id, order_number: `PB-${run}-${++sequence}` } });

  async function layaway(shop: Company) {
    const plan = await db.layaway_plans.create({
      data: {
        store_id: shop.store_id,
        customer_id: shop.user_id,
        plan_number: `PS-${++sequence}`,
        total_amount: 200_000,
        remaining_amount: 200_000,
        num_installments: 2,
      },
    });
    const pay = async (amount: number) => {
      const payment = await db.layaway_payments.create({
        data: { layaway_plan_id: plan.id, amount, state: 'succeeded' },
      });
      await as(
        shop,
        () =>
          service.onLayawayPaymentReceived({
            payment_id: payment.id,
            plan_number: plan.plan_number,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            amount,
            payment_method: 'cash',
          }),
        shop.store_id,
      );
    };
    return { plan, pay };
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

  it('un apartado abonado antes y entregado después queda en cero, con la cuenta que eligió su tienda', async () => {
    const shop = await company();
    // La tienda lleva sus anticipos en una cuenta propia.
    const parent = await db.chart_of_accounts.findFirstOrThrow({
      where: { accounting_entity_id: shop.store_book, code: ADVANCE },
    });
    const { id: _id, created_at: _c, updated_at: _u, ...copy } = parent;
    const own = await db.chart_of_accounts.create({
      data: { ...copy, code: '280599', name: 'Anticipos de clientes tienda' },
    });
    const keys = ['layaway.payment.customer_advance', 'wallet.debit.customer_advance'];
    await db.accounting_account_mappings.createMany({
      data: keys.map((mapping_key) => ({
        organization_id: shop.organization_id,
        store_id: shop.store_id,
        mapping_key,
        account_id: own.id,
      })),
    });
    const { plan, pay } = await layaway(shop);
    await pay(150_000);
    const book = async () => [
      await balance(shop.store_book, '280599'),
      await balance(shop.store_book, ADVANCE),
    ];
    expect(await book()).toEqual([-150_000, 0]);

    const organization_book = await unify(shop);
    await pay(50_000);
    expect(await book()).toEqual([-200_000, 0]);
    const complete = () =>
      as(
        shop,
        () =>
          service.onLayawayCompleted({
            plan_id: plan.id,
            plan_number: plan.plan_number,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            total_amount: 200_000,
          }),
        shop.store_id,
      );
    await complete();
    // La misma entrega otra vez no agrega nada.
    await complete();

    expect(await book()).toEqual([0, 0]);
    expect(await balance(organization_book, ADVANCE)).toBe(0);
    expect(await pending(shop)).toEqual([]);
  });

  it('el saldo a favor de antes, usado después, sale del libro de la tienda y no descuadra el de la organización', async () => {
    const shop = await company();
    const wallet = await db.wallets.create({
      data: {
        store_id: shop.store_id,
        organization_id: shop.organization_id,
        customer_id: shop.user_id,
      },
    });
    let left = 0;
    const move = async (type: 'credit' | 'debit', amount: number, payment_id?: number) => {
      const before = left;
      left += type === 'credit' ? amount : -amount;
      await db.wallet_transactions.create({
        data: {
          wallet_id: wallet.id,
          type,
          state: 'completed',
          amount,
          balance_before: before,
          balance_after: left,
          ...(payment_id && { reference_type: 'payment', reference_id: payment_id }),
        },
      });
    };
    await move('credit', 100_000);
    await as(
      shop,
      () =>
        service.onWalletCredited({
          wallet_id: wallet.id,
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          amount: 100_000,
          reference_type: 'topup',
        }),
      shop.store_id,
    );
    const organization_book = await unify(shop);
    await move('credit', 60_000);
    await as(
      shop,
      () =>
        service.onWalletCredited({
          wallet_id: wallet.id,
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          amount: 60_000,
          reference_type: 'topup',
        }),
      shop.store_id,
    );
    const spend = async (amount: number) => {
      const order = await createOrder(shop.store_id);
      const payment = await db.payments.create({
        data: { order_id: order.id, amount, state: 'succeeded' },
      });
      await move('debit', amount, payment.id);
      await as(
        shop,
        () =>
          service.onPaymentReceived({
            payment_id: payment.id,
            order_id: order.id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            payment_method: 'wallet',
            amount,
            subtotal_amount: amount,
            tax_amount: 0,
          }),
        shop.store_id,
      );
    };
    // Primero se gasta lo de antes: 70.000 de la tienda; luego 30.000 y 30.000.
    await spend(70_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(-30_000);
    expect(await balance(organization_book, ADVANCE)).toBe(-60_000);
    await spend(60_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, ADVANCE)).toBe(-30_000);
    await spend(30_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, ADVANCE)).toBe(0);
    // Lo que la tienda le debe a la organización es lo que esta le reconoció.
    expect(await balance(shop.store_book, PAYABLE)).toBe(-100_000);
    expect(await balance(organization_book, RECEIVABLE)).toBe(100_000);
    expect(await pending(shop)).toEqual([]);
  });

  describe('IVA de un bimestre partido por el cambio', () => {
    /** Una factura con su asiento: IVA generado, o descontable si es de compra. */
    async function document(
      shop: Company,
      book: number,
      tax: number,
      kind: 'vat_generated' | 'vat_deductible' = 'vat_generated',
    ) {
      const sale = kind === 'vat_generated';
      const invoice = await db.invoices.create({
        data: {
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          accounting_entity_id: book,
          invoice_type: 'sales_invoice',
          fiscal_document_type: 'sales_invoice',
          invoice_number: `PB${++sequence}`,
          status: 'accepted',
          issue_date: new Date(),
        },
      });
      const line = (account_code: string, debit: number, credit: number) => ({
        account_code,
        description: 'Prueba',
        debit_amount: debit,
        credit_amount: credit,
      });
      await as(
        shop,
        () =>
          service.createAutoEntry({
            source_type: 'invoice.validated',
            source_id: invoice.id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            accounting_entity_id: book,
            description: 'Factura',
            lines: sale
              ? [line('130505', tax, 0), line(VAT_GENERATED, 0, tax)]
              : [line(VAT_DEDUCTIBLE, tax, 0), line('220505', 0, tax)],
          }),
        shop.store_id,
      );
      return { invoice_id: invoice.id, tax, kind };
    }

    type Documents = Awaited<ReturnType<typeof document>>[];
    const declare = async (shop: Company, book: number, documents: Documents) => {
      const today = new Date();
      const draft = await db.tax_declaration_drafts.create({
        data: {
          organization_id: shop.organization_id,
          accounting_entity_id: book,
          declaration_type: 'vat',
          period_year: today.getUTCFullYear(),
          period_start: today,
          period_end: today,
        },
      });
      await setLines(draft.id, documents);
      return draft;
    };
    const setLines = async (declaration_id: number, documents: Documents) => {
      await db.tax_declaration_lines.deleteMany({ where: { declaration_id } });
      await db.tax_declaration_lines.createMany({
        data: documents.map((row) => ({
          declaration_id,
          line_type: row.kind,
          source_type: 'invoice',
          source_id: row.invoice_id,
          description: 'IVA',
          tax_amount: row.tax,
        })),
      });
    };
    const totalOf = (documents: Documents, kind: string) =>
      documents.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.tax, 0);
    const CODES = [VAT_GENERATED, VAT_DEDUCTIBLE, VAT_PAYABLE, RECEIVABLE, PAYABLE];

    it('cada libro queda sin IVA pendiente y solo la organización lo debe; corregir y anular también cuadran', async () => {
      const shop = await company();
      const old_sale = await document(shop, shop.store_book, 190_000);
      const old_purchase = await document(shop, shop.store_book, 40_000, 'vat_deductible');
      const organization_book = await unify(shop);
      const new_sale = await document(shop, organization_book, 95_000);
      const documents = [old_sale, old_purchase, new_sale];
      const draft = await declare(shop, organization_book, documents);
      const event = (rows: Documents) => ({
        declaration_id: draft.id,
        organization_id: shop.organization_id,
        accounting_entity_id: organization_book,
        generated_tax_amount: totalOf(rows, 'vat_generated'),
        deductible_tax_amount: totalOf(rows, 'vat_deductible'),
        period_end: draft.period_end,
      });
      // Se aprueba desde el panel de la organización: sin tienda en contexto.
      const settle = (rows: Documents) => as(shop, () => service.onVatSettlement(event(rows)));

      await settle(documents);
      await settle(documents);
      expect(await balances(shop.store_book, CODES)).toEqual([0, 0, 0, 0, -150_000]);
      expect(await balances(organization_book, CODES)).toEqual([0, 0, -245_000, 150_000, 0]);

      // Se recalcula sin la compra: cada libro corrige lo suyo.
      const corrected = [old_sale, new_sale];
      await setLines(draft.id, corrected);
      await settle(corrected);
      expect(await balances(shop.store_book, CODES)).toEqual([0, 40_000, 0, 0, -190_000]);
      expect(await balances(organization_book, CODES)).toEqual([0, 0, -285_000, 190_000, 0]);

      // Anularla devuelve el IVA a donde estaba.
      await as(shop, () => service.onVatSettlementReversed(event(corrected)));
      expect(await balances(shop.store_book, CODES)).toEqual([-190_000, 40_000, 0, 0, 0]);
      expect(await balances(organization_book, CODES)).toEqual([-95_000, 0, 0, 0, 0]);
      expect(await pending(shop)).toEqual([]);
    });

    it('con el mes de la tienda ya cerrado, su parte se registra hoy y no se pierde', async () => {
      const shop = await company();
      const old_sale = await document(shop, shop.store_book, 190_000);
      const organization_book = await unify(shop);
      const end = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 0, 31));
      await db.fiscal_periods.create({
        data: {
          organization_id: shop.organization_id,
          accounting_entity_id: shop.store_book,
          name: 'Enero',
          start_date: new Date(Date.UTC(end.getUTCFullYear(), 0, 1)),
          end_date: end,
          status: 'closed',
        },
      });
      const draft = await declare(shop, organization_book, [old_sale]);
      await as(shop, () =>
        service.onVatSettlement({
          declaration_id: draft.id,
          organization_id: shop.organization_id,
          accounting_entity_id: organization_book,
          generated_tax_amount: 190_000,
          deductible_tax_amount: 0,
          period_end: end,
        }),
      );
      expect(await balances(shop.store_book, CODES)).toEqual([0, 0, 0, 0, -190_000]);
      expect(await balances(organization_book, CODES)).toEqual([0, 0, -190_000, 190_000, 0]);
      expect(await pending(shop)).toEqual([]);
    });
  });
});
