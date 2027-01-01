import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { colombiaToday } from '@common/services/official-fiscal-resolver';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { AutoEntryService } from './auto-entry.service';
import {
  MANUAL_REFUND_DELIVERY_KEY,
  MANUAL_REFUND_DELIVERY_SOURCE,
  ManualRefundDeliveryService,
} from './manual-refund-delivery.service';
import { AccountingEntryRetryProcessor } from './processors/accounting-entry-retry.processor';
import { PayrollFlowService } from '../../payroll/payroll-runs/payroll-flow.service';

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

  /** La empresa vuelve a «cada tienda con su NIT»: rige otra vez el libro de la tienda. */
  async function separate({ organization_id, user_id }: Company): Promise<void> {
    await db.organizations.update({
      where: { id: organization_id },
      data: { fiscal_scope: 'STORE' },
    });
    await db.fiscal_scope_audit_log.create({
      data: {
        organization_id,
        previous_value: 'ORGANIZATION',
        new_value: 'STORE',
        changed_by_user_id: user_id,
      },
    });
    scope.invalidateFiscalScopeCache(organization_id);
  }

  /** Factura a crédito ya contabilizada en un libro. */
  async function creditInvoice(shop: Company, book: number, amount: number) {
    const order = await createOrder(shop.store_id);
    const invoice = await db.invoices.create({
      data: {
        organization_id: shop.organization_id,
        store_id: shop.store_id,
        accounting_entity_id: book,
        order_id: order.id,
        invoice_type: 'sales_invoice',
        fiscal_document_type: 'sales_invoice',
        invoice_number: `PB${++sequence}`,
        status: 'accepted',
        issue_date: new Date(),
        subtotal_amount: amount,
        total_amount: amount,
      },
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
          lines: [
            { account_code: '130505', description: 'Cartera', debit_amount: amount, credit_amount: 0 },
            { account_code: '413505', description: 'Venta', debit_amount: 0, credit_amount: amount },
          ],
        }),
      shop.store_id,
    );
    return order;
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

  /** Billetera de un cliente: su libro de movimientos y los asientos que genera. */
  async function walletOf(shop: Company) {
    const wallet = await db.wallets.create({
      data: {
        store_id: shop.store_id,
        organization_id: shop.organization_id,
        customer_id: shop.user_id,
      },
    });
    let left = 0;
    const move = async (
      type: 'credit' | 'debit',
      amount: number,
      reference_type?: string,
      reference_id?: number,
    ) => {
      const before = left;
      left += type === 'credit' ? amount : -amount;
      return db.wallet_transactions.create({
        data: {
          wallet_id: wallet.id,
          type,
          state: 'completed',
          amount,
          balance_before: before,
          balance_after: left,
          reference_type,
          reference_id,
        },
      });
    };
    const topUp = async (amount: number) => {
      const movement = await move('credit', amount, 'topup');
      await as(
        shop,
        () =>
          service.onWalletCredited({
            wallet_id: wallet.id,
            wallet_transaction_id: movement.id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            amount,
            reference_type: 'topup',
          }),
        shop.store_id,
      );
    };
    const collect = async (order_id: number, amount: number, payment_method: string) => {
      const payment = await db.payments.create({
        data: { order_id, amount, state: 'succeeded' },
      });
      if (payment_method === 'wallet') await move('debit', amount, 'payment', payment.id);
      await as(
        shop,
        () =>
          service.onPaymentReceived({
            payment_id: payment.id,
            order_id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            payment_method,
            amount,
            subtotal_amount: amount,
            tax_amount: 0,
          }),
        shop.store_id,
      );
      return payment;
    };
    const spend = async (amount: number) =>
      collect((await createOrder(shop.store_id)).id, amount, 'wallet');
    return { move, topUp, collect, spend };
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
    // Los abonos y la entrega del separé leen la cuenta de su clave principal.
    const keys = ['layaway.completed.customer_advance', 'wallet.debit.customer_advance'];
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
    const { topUp, spend } = await walletOf(shop);
    await topUp(100_000);
    const organization_book = await unify(shop);
    await topUp(60_000);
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

  it('un separé de antes, cancelado a saldo a favor y gastado después, no deja nada vivo en ningún libro', async () => {
    const shop = await company();
    const { plan, pay } = await layaway(shop);
    await pay(150_000);
    const organization_book = await unify(shop);
    const { move, topUp, spend } = await walletOf(shop);
    // Lo recargado y gastado antes de la devolución no cuenta como de la tienda.
    await topUp(80_000);
    await spend(80_000);

    await move('credit', 150_000, 'layaway_cancel_refund', plan.id);
    await as(
      shop,
      () =>
        service.onLayawayCancelled({
          plan_id: plan.id,
          plan_number: plan.plan_number,
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          total_paid: 150_000,
          refund_amount: 150_000,
          cancellation_fee: 0,
          refund_method: 'wallet',
        }),
      shop.store_id,
    );
    expect(await balance(shop.store_book, ADVANCE)).toBe(-150_000);

    await spend(150_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, ADVANCE)).toBe(0);
    expect(await balance(shop.store_book, PAYABLE)).toBe(-150_000);
    expect(await balance(organization_book, RECEIVABLE)).toBe(150_000);
    expect(await pending(shop)).toEqual([]);
  });

  it('una venta de antes devuelta a saldo a favor se gasta desde su tienda; la de después, no se traslada', async () => {
    const shop = await company();
    const { move, collect, spend } = await walletOf(shop);
    const refund = async (order_id: number, amount: number) => {
      const row = await db.refunds.create({
        data: { order_id, amount, subtotal_refund: amount, state: 'completed' },
      });
      await move('credit', amount, 'refund', row.id);
      await as(
        shop,
        () =>
          service.onRefundCompleted({
            refund_id: row.id,
            order_id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            amount,
            subtotal: amount,
            tax_amount: 0,
            effective_channel: 'store_credit',
          }),
        shop.store_id,
      );
    };
    const old_order = await createOrder(shop.store_id);
    await collect(old_order.id, 90_000, 'cash');
    const organization_book = await unify(shop);
    const new_order = await createOrder(shop.store_id);
    await collect(new_order.id, 40_000, 'cash');

    await refund(old_order.id, 90_000);
    await refund(new_order.id, 40_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(-90_000);
    expect(await balance(organization_book, ADVANCE)).toBe(-40_000);

    await spend(130_000);
    expect(await balance(shop.store_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, RECEIVABLE)).toBe(90_000);
    expect(await pending(shop)).toEqual([]);
  });

  it('una factura de antes pagada con saldo recargado después también cierra en los dos libros', async () => {
    const shop = await company();
    const { topUp, collect } = await walletOf(shop);
    const order = await creditInvoice(shop, shop.store_book, 70_000);
    const organization_book = await unify(shop);
    await topUp(70_000);
    await collect(order.id, 70_000, 'wallet');

    expect(await balance(shop.store_book, ADVANCE)).toBe(0);
    expect(await balance(organization_book, ADVANCE)).toBe(0);
    expect(await balance(shop.store_book, '130505')).toBe(0);
    expect(await balance(organization_book, PAYABLE)).toBe(-70_000);
    expect(await balance(shop.store_book, RECEIVABLE)).toBe(70_000);
    expect(await pending(shop)).toEqual([]);
  });

  describe('ida y vuelta: la empresa vuelve a «cada tienda con su NIT»', () => {
    it('una factura de la organización, cobrada después, se salda en su libro y con sus cuentas', async () => {
      const shop = await company();
      const organization_book = await unify(shop);
      // La organización eligió su propia cuenta de caja.
      const cash = await db.chart_of_accounts.findFirstOrThrow({
        where: { accounting_entity_id: organization_book, code: '110505' },
      });
      const { id: _id, created_at: _c, updated_at: _u, ...copy } = cash;
      const own = await db.chart_of_accounts.create({
        data: { ...copy, code: '110599', name: 'Caja general de la empresa' },
      });
      await db.accounting_account_mappings.create({
        data: {
          organization_id: shop.organization_id,
          store_id: null,
          mapping_key: 'payment.received.cash',
          account_id: own.id,
        },
      });
      const paid = await creditInvoice(shop, organization_book, 70_000);
      const in_parts = await creditInvoice(shop, organization_book, 50_000);
      await separate(shop);

      const { collect } = await walletOf(shop);
      await collect(paid.id, 70_000, 'cash');
      const payment = await db.payments.create({
        data: { order_id: in_parts.id, amount: 50_000, state: 'succeeded' },
      });
      await as(
        shop,
        () =>
          service.onInstallmentPaymentReceived({
            payment_id: payment.id,
            amount: 50_000,
            store_id: shop.store_id,
            organization_id: shop.organization_id,
            credit_number: 'CR-1',
            installment_number: 1,
            customer_id: shop.user_id,
            order_id: in_parts.id,
          } as Parameters<AutoEntryService['onInstallmentPaymentReceived']>[0]),
        shop.store_id,
      );

      expect(await balance(organization_book, '130505')).toBe(0);
      expect(await balance(organization_book, '110599')).toBe(120_000);
      expect(await balance(shop.store_book, '130505')).toBe(0);
      expect(await pending(shop)).toEqual([]);

      // Una venta nueva sigue yendo al libro de la tienda.
      await collect((await createOrder(shop.store_id)).id, 10_000, 'cash');
      expect(await balance(organization_book, '110599')).toBe(120_000);
      expect(await balance(shop.store_book, '110505')).toBe(10_000);
    });

    it('el saldo a favor recargado en la organización se gasta desde su libro, y ninguno queda negativo', async () => {
      const shop = await company();
      const { topUp, spend } = await walletOf(shop);
      const organization_book = await unify(shop);
      await topUp(100_000);
      await separate(shop);
      await topUp(60_000);

      await spend(70_000);
      expect(await balance(organization_book, ADVANCE)).toBe(-30_000);
      expect(await balance(shop.store_book, ADVANCE)).toBe(-60_000);
      await spend(90_000);
      expect(await balance(organization_book, ADVANCE)).toBe(0);
      expect(await balance(shop.store_book, ADVANCE)).toBe(0);
      expect(await balance(organization_book, PAYABLE)).toBe(-100_000);
      expect(await balance(shop.store_book, RECEIVABLE)).toBe(100_000);
      expect(await pending(shop)).toEqual([]);
    });
  });

  // ── Lo que se le debe a otros: empleados y proveedores ─────────────────────

  const SEVERANCE = '251005';
  const SALARIES = '250505';
  const SUPPLIERS = '220505';
  const SUPPLIER_ADVANCE = '133005';
  const SHORTFALL = '510595';

  /** Cambia de modo y devuelve en qué libro nace lo viejo y en cuál se salda. */
  const SENSES = [
    ['de la tienda a la organización', false],
    ['de vuelta a la tienda', true],
  ] as const;
  async function twoBooks(back: boolean) {
    const shop = await company();
    if (!back) {
      return {
        shop,
        old_book: async () => shop.store_book,
        switchMode: () => unify(shop),
      };
    }
    const organization_book = await unify(shop);
    return {
      shop,
      old_book: async () => organization_book,
      switchMode: async () => {
        await separate(shop);
        return shop.store_book;
      },
    };
  }

  async function employee(shop: Company) {
    const person = await db.employees.create({
      data: {
        organization_id: shop.organization_id,
        employee_code: `E-${++sequence}`,
        first_name: 'Eva',
        last_name: 'Prueba',
        document_type: 'CC',
        document_number: String(1000 + sequence),
        hire_date: new Date('2026-01-01'),
        contract_type: 'indefinite',
        base_salary: 2_000_000,
        employee_stores: { create: { store_id: shop.store_id, is_primary: true } },
      },
    });
    return person.id;
  }
  /** «Reintentar» en la bandeja de pendientes, por el camino real. */
  async function retry(shop: Company, source_type: string) {
    const row = await db.accounting_entry_failures.findFirstOrThrow({
      where: { organization_id: shop.organization_id, source_type, resolved_at: null },
    });
    await new AccountingEntryRetryProcessor(service, failures, {} as any, {} as any).process({
      data: { failure_id: row.id },
    } as any);
  }
  /** El próximo asiento de ese tipo falla una vez y queda en la bandeja. */
  function failOnce(source_type: string) {
    const real = service.postAutoEntry.bind(service);
    const spy = jest.spyOn(service, 'postAutoEntry').mockImplementation(async (event, ...rest) => {
      if (event.source_type !== source_type) return real(event, ...rest);
      spy.mockRestore();
      throw new Error('fallo de prueba');
    });
  }

  describe.each(SENSES)('anticipos a empleados, %s', (_name, back) => {
    const EMPLOYEE_ADVANCE = '133015';
    async function advances(shop: Company) {
      const employee_id = await employee(shop);
      const event = (advance: { id: number; advance_number: string }, amount: number) => ({
        advance_id: advance.id,
        advance_number: advance.advance_number,
        organization_id: shop.organization_id,
        store_id: shop.store_id,
        amount,
        employee: { id: employee_id, name: 'Eva Prueba' },
      });
      const create = (amount: number) =>
        db.employee_advances.create({
          data: {
            organization_id: shop.organization_id,
            employee_id,
            advance_number: `ADV-${++sequence}`,
            amount_requested: amount,
            amount_approved: amount,
            amount_pending: amount,
            status: 'approved',
            advance_date: new Date(),
          },
        });
      const post = <T>(fn: () => Promise<T>) => as(shop, fn, shop.store_id);
      const deliver = async (amount: number) => {
        const advance = await create(amount);
        await post(() =>
          service.onEmployeeAdvanceDelivered({ ...event(advance, amount), payment_source: 'cash' }),
        );
        return advance;
      };
      /** Nómina aprobada que descuenta cada anticipo. */
      const payroll = async (
        accounting_entity_id: number,
        discounts: Array<[{ id: number }, number]>,
        store_id: number | null = shop.store_id,
      ) => {
        const discount = discounts.reduce((sum, [, amount]) => sum + amount, 0);
        const payroll_run = await db.payroll_runs.create({
          data: {
            organization_id: shop.organization_id,
            store_id,
            accounting_entity_id,
            payroll_number: `NOM-${run}-${++sequence}`,
            status: 'approved',
            frequency: 'monthly',
            period_start: new Date('2026-11-01'),
            period_end: new Date('2026-11-30'),
            payroll_items: {
              create: {
                employee_id,
                accounting_entity_id,
                base_salary: 2_000_000,
                worked_days: 30,
                earnings: { total: 2_000_000 },
                deductions: { advance_deduction: discount, total: discount },
                total_earnings: 2_000_000,
                total_deductions: discount,
                net_pay: 2_000_000 - discount,
                advance_payments: {
                  create: discounts.map(([advance, amount]) => ({
                    advance_id: advance.id,
                    amount,
                    payment_date: new Date(),
                    payment_type: 'payroll_deduction',
                  })),
                },
              },
            },
          },
        });
        const approve = () =>
          post(() =>
            service.onPayrollApproved({
              payroll_run_id: payroll_run.id,
              organization_id: shop.organization_id,
              store_id: store_id ?? undefined,
              accounting_entity_id,
            }),
          );
        return { id: payroll_run.id, approve };
      };
      return { create, deliver, payroll, event, post };
    }

    it('la nómina siguiente lo descuenta y ningún libro queda con la deuda', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, payroll } = await advances(shop);
      const from = await old_book();
      const old_advance = await deliver(300_000);
      const to = await switchMode();
      const new_advance = await deliver(50_000);
      expect(await balances(from, [EMPLOYEE_ADVANCE])).toEqual([300_000]);

      // Una sola nómina con anticipos de los dos libros; repetir el aviso no duplica.
      const first = await payroll(to, [[old_advance, 100_000], [new_advance, 50_000]]);
      await first.approve();
      await first.approve();
      expect(await balances(from, [EMPLOYEE_ADVANCE, RECEIVABLE])).toEqual([200_000, 100_000]);
      expect(await balances(to, [EMPLOYEE_ADVANCE, PAYABLE])).toEqual([0, -100_000]);

      const second = await payroll(to, [[old_advance, 200_000]]);
      await second.approve();
      expect(await balances(from, [EMPLOYEE_ADVANCE, RECEIVABLE])).toEqual([0, 300_000]);
      expect(await balances(to, [EMPLOYEE_ADVANCE, PAYABLE])).toEqual([0, -300_000]);
      expect(await pending(shop)).toEqual([]);
    });

    it('si la causación falla, reintentarla desde la bandeja también traslada', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, payroll } = await advances(shop);
      const from = await old_book();
      const advance = await deliver(300_000);
      const to = await switchMode();
      const { approve } = await payroll(to, [[advance, 300_000]]);
      failOnce('payroll.approved');
      await expect(approve()).rejects.toThrow('fallo de prueba');
      expect(await balances(from, [EMPLOYEE_ADVANCE])).toEqual([300_000]);

      await retry(shop, 'payroll.approved');
      expect(await balances(from, [EMPLOYEE_ADVANCE])).toEqual([0]);
      expect(await balances(to, [EMPLOYEE_ADVANCE])).toEqual([0]);
      expect(await pending(shop)).toEqual([]);
    });

    it('una entrega que esperaba en la bandeja cuadra con la nómina que ya la descontó', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, payroll, create, event, post } = await advances(shop);
      const from = await old_book();
      await deliver(1_000);
      const advance = await create(300_000);
      failOnce('employee_advance.delivered');
      await expect(
        post(() =>
          service.onEmployeeAdvanceDelivered({ ...event(advance, 300_000), payment_source: 'cash' }),
        ),
      ).rejects.toThrow('fallo de prueba');
      // Se causó antes del cambio; la entrega se asienta después, en el libro vigente.
      await (await payroll(from, [[advance, 300_000]])).approve();
      const to = await switchMode();
      await retry(shop, 'employee_advance.delivered');
      expect(await balances(from, [EMPLOYEE_ADVANCE])).toEqual([1_000]);
      expect(await balances(to, [EMPLOYEE_ADVANCE])).toEqual([0]);
      expect(await pending(shop)).toEqual([]);
    });

    it('revertir la aprobación devuelve la deuda al libro de la entrega', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, payroll, post } = await advances(shop);
      const from = await old_book();
      const advance = await deliver(300_000);
      const to = await switchMode();
      const { id, approve } = await payroll(to, [[advance, 300_000]]);
      await approve();
      expect(await balances(from, [EMPLOYEE_ADVANCE])).toEqual([0]);

      const flow = new PayrollFlowService(
        prisma, {} as any, {} as any, {} as any, {} as any, {} as any,
      );
      jest.spyOn(flow as any, 'withTransmission').mockImplementation(async (row: any) => row);
      await post(() => flow.revertApproval(id));
      expect(await balances(from, [EMPLOYEE_ADVANCE, RECEIVABLE])).toEqual([300_000, 0]);
      expect(await balances(to, [EMPLOYEE_ADVANCE, PAYABLE])).toEqual([0, 0]);

      // QUI-1419: aprobada de nuevo se traslada otra vez, y otra reversión también lo deshace.
      for (let round = 0; round < 2; round++) {
        await db.payroll_runs.update({ where: { id }, data: { status: 'approved' } });
        await approve();
        await approve();
        expect(await balances(from, [EMPLOYEE_ADVANCE, RECEIVABLE])).toEqual([0, 300_000]);
        expect(await balances(to, [EMPLOYEE_ADVANCE, PAYABLE])).toEqual([0, -300_000]);
        await post(() => flow.revertApproval(id));
        expect(await balances(from, [EMPLOYEE_ADVANCE, RECEIVABLE])).toEqual([300_000, 0]);
        expect(await balances(to, [EMPLOYEE_ADVANCE, PAYABLE])).toEqual([0, 0]);
      }
      expect(await pending(shop)).toEqual([]);
    });

    it('el traslado queda en el mes de la nómina, como su causación (QUI-1419)', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, payroll } = await advances(shop);
      const from = await old_book();
      const advance = await deliver(300_000);
      const { organization_id } = shop;
      // Entregado antes de que cerrara el período de la nómina.
      await db.accounting_entries.updateMany({
        where: { organization_id, source_type: 'employee_advance.delivered', source_id: advance.id },
        data: { entry_date: new Date('2026-11-10') },
      });
      const to = await switchMode();
      await (await payroll(to, [[advance, 300_000]])).approve();

      const entries = await db.accounting_entries.findMany({
        where: {
          organization_id,
          source_type: {
            in: ['advance_deduction.carried_out', 'advance_deduction.carried_in', 'payroll.approved'],
          },
        },
        select: { source_type: true, accounting_entity_id: true, entry_date: true },
      });
      expect(
        Object.fromEntries(
          entries.map((entry) => [
            entry.source_type,
            [entry.accounting_entity_id, entry.entry_date.toISOString().slice(0, 10)],
          ]),
        ),
      ).toEqual({
        'advance_deduction.carried_out': [from, '2026-11-30'],
        'advance_deduction.carried_in': [to, '2026-11-30'],
        'payroll.approved': [to, '2026-11-30'],
      });
      expect(await pending(shop)).toEqual([]);
    });

    it('un pago por banco entra a la cuenta de ese banco en el libro de la entrega', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { deliver, event, post } = await advances(shop);
      const from = await old_book();
      const parent = await db.chart_of_accounts.findFirstOrThrow({
        where: { accounting_entity_id: from, code: { startsWith: '1110' }, accepts_entries: true },
      });
      const { id: _id, created_at: _c, updated_at: _u, ...copy } = parent;
      const chart = await db.chart_of_accounts.create({
        data: { ...copy, code: '11100577', name: 'Banco inventado' },
      });
      const bank = await db.bank_accounts.create({
        data: {
          organization_id: shop.organization_id,
          name: 'Banco inventado',
          account_number: '001',
          bank_name: 'Banco inventado',
          chart_account_id: chart.id,
        },
      });
      const advance = await deliver(300_000);
      await switchMode();
      const payment = await db.employee_advance_payments.create({
        data: { advance_id: advance.id, amount: 300_000, payment_date: new Date(), payment_type: 'manual' },
      });
      await post(() =>
        service.onEmployeeAdvancePayment({
          ...event(advance, 300_000),
          payment_id: payment.id,
          payment_source: 'bank',
          bank_account_id: bank.id,
        }),
      );
      expect(await balances(from, [EMPLOYEE_ADVANCE, '11100577'])).toEqual([0, 300_000]);
      expect(await pending(shop)).toEqual([]);
    });
  });

  describe.each(SENSES)('saldo a favor cuyo cobro falló, %s', (_name, back) => {
    it('al reintentarlo desde la bandeja también se traslada, una sola vez', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const from = await old_book();
      const { topUp, spend } = await walletOf(shop);
      await topUp(100_000);
      const to = await switchMode();
      failOnce('payment.received');
      await expect(spend(100_000)).rejects.toThrow('fallo de prueba');
      expect(await balance(from, ADVANCE)).toBe(-100_000);

      await retry(shop, 'payment.received');
      expect(await balance(from, ADVANCE)).toBe(0);
      expect(await balance(to, ADVANCE)).toBe(0);
      expect(await pending(shop)).toEqual([]);
    });
  });

  describe.each(SENSES)('prestaciones de un empleado, %s', (_name, back) => {
    /** Lo que dejó la nómina del mes: el gasto y la deuda de cesantías. */
    const accrue = (shop: Company, book: number, amount: number, source_id: number) =>
      as(
        shop,
        () =>
          service.createAutoEntry({
            source_type: 'payroll_item',
            source_id,
            organization_id: shop.organization_id,
            store_id: shop.store_id,
            accounting_entity_id: book,
            description: 'Nómina',
            lines: [
              { account_code: SHORTFALL, description: 'Gasto', debit_amount: amount, credit_amount: 0 },
              { account_code: SEVERANCE, description: 'Cesantías', debit_amount: 0, credit_amount: amount },
            ],
          }),
        shop.store_id,
      );

    /** 5.000.000 provisionados antes del cambio, 300.000 después y una liquidación por 5.500.000. */
    async function settle() {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const employee_id = await employee(shop);
      const from = await old_book();
      await accrue(shop, from, 5_000_000, 1);
      const to = await switchMode();
      await accrue(shop, to, 300_000, 2);

      const settlement = await db.payroll_settlements.create({
        data: {
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          accounting_entity_id: to,
          employee_id,
          settlement_number: `LIQ-${sequence}`,
          termination_date: new Date(),
          termination_reason: 'voluntary_resignation',
          hire_date: new Date('2026-01-01'),
          days_worked: 300,
          base_salary: 2_000_000,
          contract_type: 'indefinite',
        },
      });
      const event = {
        settlement_id: settlement.id,
        settlement_number: settlement.settlement_number,
        organization_id: shop.organization_id,
        store_id: shop.store_id,
        employee_name: 'Eva Prueba',
        severance: 5_500_000,
        severance_interest: 0,
        bonus: 0,
        vacation: 0,
        pending_salary: 0,
        indemnification: 0,
      };
      const approve = (expense_date?: Date) =>
        as(
          shop,
          () => service.onSettlementApproved({ ...event, accounting_entity_id: to, expense_date }),
          shop.store_id,
        );
      return { shop, from, to, event, approve };
    }

    it('usa primero lo provisionado antes: el gasto queda una sola vez y no queda deuda', async () => {
      const { shop, from, to, event, approve } = await settle();
      await approve();
      // Repetir el evento no traslada ni registra nada más.
      await approve();

      expect(await balances(from, [SEVERANCE, PAYABLE])).toEqual([0, -5_000_000]);
      expect(await balances(to, [SEVERANCE, RECEIVABLE, SALARIES])).toEqual([
        0, 5_000_000, -5_500_000,
      ]);
      // 5.000.000 + 300.000 de las nóminas y solo 200.000 que de verdad faltaban.
      expect((await balance(from, SHORTFALL)) + (await balance(to, SHORTFALL))).toBe(5_500_000);

      await as(
        shop,
        () =>
          service.onSettlementPaid({
            ...event,
            health_deduction: 0,
            pension_deduction: 0,
            net_settlement: 5_500_000,
          }),
        shop.store_id,
      );
      expect(await balance(to, SALARIES)).toBe(0);
      expect(await pending(shop)).toEqual([]);
    });

    it.each([
      ['los dos lados del traslado quedan en ese mes', false],
      ['con ese mes ya cerrado en el libro anterior, su lado queda hoy y no se pierde', true],
    ])('si el gasto va al mes pasado: %s', async (_case, closed) => {
      const { shop, from, to, approve } = await settle();
      // El mes pasado en Colombia, como decide «hoy» el producto: en UTC, el último
      // día del mes desde las 7 p. m. ya es el mes siguiente.
      const [year, month] = colombiaToday().split('-').map(Number);
      const chosen = new Date(Date.UTC(year, month - 1, 0));
      if (closed) {
        await db.fiscal_periods.create({
          data: {
            organization_id: shop.organization_id,
            accounting_entity_id: from,
            name: 'Mes pasado',
            start_date: new Date(Date.UTC(chosen.getUTCFullYear(), chosen.getUTCMonth(), 1)),
            end_date: chosen,
            status: 'closed',
          },
        });
      }
      await approve(chosen);

      const entries = await db.accounting_entries.findMany({
        where: {
          organization_id: shop.organization_id,
          source_type: { in: ['settlement.carried_out', 'settlement.carried_in', 'settlement.approved'] },
        },
        select: { source_type: true, accounting_entity_id: true, entry_date: true },
      });
      const placed = Object.fromEntries(
        entries.map((entry) => [
          entry.source_type,
          [entry.accounting_entity_id, entry.entry_date.getTime() === chosen.getTime()],
        ]),
      );
      expect(placed).toEqual({
        'settlement.carried_out': [from, !closed],
        'settlement.carried_in': [to, true],
        'settlement.approved': [to, true],
      });
      expect(await balances(from, [SEVERANCE, PAYABLE])).toEqual([0, -5_000_000]);
      expect(await balances(to, [SEVERANCE, RECEIVABLE])).toEqual([0, 5_000_000]);
      expect(await pending(shop)).toEqual([]);
    });

    /**
     * QUI-1419 — como contador, quiero que el lado del traslado que espera por mes cerrado
     * conserve su día, para que no aparezca en el mes en que lo reintento.
     */
    it('con ese mes y el actual cerrados en el libro anterior, su lado espera con el día de hoy', async () => {
      const { shop, from, approve } = await settle();
      const today = new Date();
      const chosen = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
      await db.fiscal_periods.updateMany({
        where: { accounting_entity_id: from },
        data: { status: 'closed' },
      });
      await db.fiscal_periods.create({
        data: {
          organization_id: shop.organization_id,
          accounting_entity_id: from,
          name: 'Mes pasado',
          start_date: new Date(Date.UTC(chosen.getUTCFullYear(), chosen.getUTCMonth(), 1)),
          end_date: chosen,
          status: 'closed',
        },
      });
      const local_day = () =>
        new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
      const before = local_day();
      await approve(chosen);

      const waiting = await db.accounting_entry_failures.findFirstOrThrow({
        where: {
          organization_id: shop.organization_id,
          source_type: 'settlement.carried_out',
          resolved_at: null,
        },
      });
      const { entry_date } = waiting.event_payload as { entry_date?: string };
      expect([before, local_day()]).toContain(entry_date?.slice(0, 10));
    });
  });

  describe.each(SENSES)('intereses de una venta a crédito, %s', (_name, back) => {
    const INTEREST = '421005';
    const CUSTOMERS = '130505';
    const CASH = '110505';
    const INTEREST_ENTRY = 'credit_sale.interest';

    async function creditSale(shop: Company) {
      const order = await createOrder(shop.store_id);
      const data = {
        order_id: order.id,
        organization_id: shop.organization_id,
        store_id: shop.store_id,
      };
      const post = <T>(fn: () => Promise<T>) => as(shop, fn, shop.store_id);
      return {
        order,
        sell: () =>
          post(() =>
            service.onCreditSaleCreated({
              ...data,
              subtotal_amount: 100_000,
              tax_amount: 0,
              total_amount: 100_000,
            }),
          ),
        charge: () =>
          post(() => service.onCreditSaleInterest({ ...data, interest_amount: 20_000 })),
      };
    }
    /** La devolución le entrega en efectivo los intereses pagados, por el camino real. */
    async function giveBack(shop: Company, order_id: number) {
      const refund = await db.refunds.create({
        data: { order_id, amount: 100_000, interest_refund: 20_000, state: 'completed' },
      });
      const { id } = await db.accounting_entry_failures.create({
        data: {
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          handler_key: MANUAL_REFUND_DELIVERY_KEY,
          source_type: MANUAL_REFUND_DELIVERY_SOURCE,
          source_id: refund.id,
          error_message: 'PENDING_DELIVERY',
          event_payload: {
            version: 1,
            refund_id: refund.id,
            order_id,
            store_id: shop.store_id,
            organization_id: shop.organization_id,
            user_id: shop.user_id,
            payout_channel: 'cash',
            prior_refund_ids: [],
            interest: {
              refunded: 20_000,
              payouts: [{ effective_channel: 'cash', amount: 20_000 }],
            },
          },
        },
      });
      const delivery = new ManualRefundDeliveryService(prisma, service, failures, {
        isAreaEnabled: async () => true,
        isSubflowEnabled: async () => true,
      } as any);
      await delivery.deliver(id);
      // Entregarla otra vez no agrega nada.
      await delivery.deliver(id);
    }

    it('los que se devuelven después salen del libro de la venta', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const from = await old_book();
      const { order, sell, charge } = await creditSale(shop);
      await sell();
      await charge();
      expect(await balances(from, [INTEREST, CUSTOMERS])).toEqual([-20_000, 120_000]);

      const to = await switchMode();
      await giveBack(shop, order.id);
      expect(await balances(from, [INTEREST, CUSTOMERS, CASH])).toEqual([0, 120_000, -20_000]);
      expect(await balances(to, [INTEREST, CUSTOMERS, CASH])).toEqual([0, 0, 0]);
      expect(await pending(shop)).toEqual([]);
    });

    it('si la venta es de antes de registrar intereses, también', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const from = await old_book();
      const { order, sell } = await creditSale(shop);
      await sell();
      const to = await switchMode();
      await giveBack(shop, order.id);
      // Lo pagado de más seguía restando en la cartera de esa venta.
      expect(await balances(from, [INTEREST, CUSTOMERS, CASH])).toEqual([0, 120_000, -20_000]);
      expect(await balances(to, [INTEREST, CUSTOMERS, CASH])).toEqual([0, 0, 0]);
      expect(await pending(shop)).toEqual([]);
    });

    it.each(['credit_sale.created', INTEREST_ENTRY])(
      'si %s falló y se reintenta después, queda en el libro de la otra parte',
      async (failed) => {
        const { shop, old_book, switchMode } = await twoBooks(back);
        const from = await old_book();
        const { sell, charge } = await creditSale(shop);
        failOnce(failed);
        if (failed === INTEREST_ENTRY) await sell();
        await expect((failed === INTEREST_ENTRY ? charge : sell)()).rejects.toThrow(
          'fallo de prueba',
        );
        if (failed !== INTEREST_ENTRY) await charge();
        const to = await switchMode();
        await retry(shop, failed);
        expect(await balances(from, [INTEREST, CUSTOMERS])).toEqual([-20_000, 120_000]);
        expect(await balances(to, [INTEREST, CUSTOMERS])).toEqual([0, 0]);
        expect(await pending(shop)).toEqual([]);
      },
    );
  });

  describe.each(SENSES)('proveedores, %s', (_name, back) => {
    async function purchase(shop: Company) {
      const supplier = await db.suppliers.create({
        data: {
          organization_id: shop.organization_id,
          name: 'Proveedor inventado',
          code: `P-${++sequence}`,
        },
      });
      const location = await db.inventory_locations.create({
        data: {
          organization_id: shop.organization_id,
          store_id: shop.store_id,
          name: 'Bodega',
          code: `B-${sequence}`,
        },
      });
      const order = await db.purchase_orders.create({
        data: {
          organization_id: shop.organization_id,
          supplier_id: supplier.id,
          location_id: location.id,
          order_number: `OC-${run}-${sequence}`,
          order_date: new Date(),
          created_by_user_id: shop.user_id,
        },
      });
      const base = {
        purchase_order_id: order.id,
        organization_id: shop.organization_id,
        store_id: shop.store_id,
      };
      const post = <T>(fn: () => Promise<T>) => as(shop, fn, shop.store_id);
      return {
        order,
        receive: async (total_amount: number, notes?: string) => {
          const { id } = await db.purchase_order_receptions.create({
            data: { purchase_order_id: order.id, notes },
          });
          await post(() =>
            service.onPurchaseOrderReceived({ ...base, reception_id: id, total_amount }),
          );
          return id;
        },
        pay: async (amount: number, is_advance = false) => {
          const { id } = await db.purchase_order_payments.create({
            data: {
              purchase_order_id: order.id,
              amount,
              payment_method: 'cash',
              payment_date: new Date(),
              created_by_user_id: shop.user_id,
            },
          });
          await post(() =>
            service.onPurchaseOrderPayment({
              ...base,
              payment_id: id,
              amount,
              payment_method: 'cash',
              is_advance,
            }),
          );
        },
        cross: (reception_id: number, amount: number) =>
          post(() => service.onPurchaseOrderAdvanceReclass({ ...base, reception_id, amount })),
      };
    }

    it('un anticipo pagado antes se cruza con la mercancía recibida después', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { pay, receive, cross } = await purchase(shop);
      const from = await old_book();
      await pay(100_000, true);
      const to = await switchMode();
      await pay(20_000, true);

      const first = await receive(80_000);
      await cross(first, 80_000);
      await cross(first, 80_000);
      expect(await balances(from, [SUPPLIER_ADVANCE])).toEqual([20_000]);
      const second = await receive(40_000);
      await cross(second, 40_000);

      expect(await balances(from, [SUPPLIER_ADVANCE, SUPPLIERS, RECEIVABLE])).toEqual([
        0, 0, 100_000,
      ]);
      expect(await balances(to, [SUPPLIER_ADVANCE, SUPPLIERS, PAYABLE])).toEqual([
        0, 0, -100_000,
      ]);
      expect(await pending(shop)).toEqual([]);
    });

    it('un solo pago de lo recibido en los dos libros no deja a ninguno debiendo', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { pay, receive } = await purchase(shop);
      const from = await old_book();
      await receive(50_000);
      const to = await switchMode();
      await receive(70_000);

      await pay(90_000);
      expect(await balance(from, SUPPLIERS)).toBe(0);
      expect(await balance(to, SUPPLIERS)).toBe(-30_000);
      await pay(30_000);
      expect(await balances(from, [SUPPLIERS])).toEqual([0]);
      expect(await balances(to, [SUPPLIERS])).toEqual([0]);
      expect(await pending(shop)).toEqual([]);
    });

    it.each([
      ['suelta', false],
      ['de una orden de compra', true],
    ])('anular una remisión %s recibida antes borra su deuda donde quedó', async (_kind, linked) => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const { order, receive } = await purchase(shop);
      const from = await old_book();
      const note = await db.dispatch_notes.create({
        data: {
          store_id: shop.store_id,
          dispatch_number: `R-${++sequence}`,
          direction: 'inbound',
          subtype: 'purchase_receipt',
          purchase_order_id: linked ? order.id : null,
        },
      });
      const event = {
        dispatch_note_id: note.id,
        dispatch_number: note.dispatch_number,
        organization_id: shop.organization_id,
        store_id: shop.store_id,
        subtype: 'purchase_receipt',
        total_cost: 60_000,
        occurred_at: new Date(),
      };
      if (linked) await receive(60_000, `[DN-RCP#${note.id}]`);
      else await as(shop, () => service.onDispatchNoteReceived(event), shop.store_id);
      expect(await balance(from, SUPPLIERS)).toBe(-60_000);
      const to = await switchMode();
      if (linked) await receive(10_000);

      await as(
        shop,
        () => service.onDispatchNoteVoided({ ...event, direction: 'inbound' }),
        shop.store_id,
      );
      expect(await balance(from, SUPPLIERS)).toBe(0);
      expect(await balance(to, SUPPLIERS)).toBe(linked ? -10_000 : 0);
      expect(await pending(shop)).toEqual([]);
    });
  });

  describe.each(SENSES)('gastos y costo que vuelve, %s (QUI-1419)', (_name, back) => {
    const INVENTORY = '143505';
    const COGS = '613505';

    it('un pago que esperó a su aprobación entra al libro de ella, en su día', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const from = await old_book();
      const { organization_id, store_id } = shop;
      const expense = { expense_id: ++sequence, organization_id, store_id, amount: 80_000 };
      const post = <T>(fn: () => Promise<T>) => as(shop, fn, store_id);
      failOnce('expense.approved');
      await expect(
        post(() => service.onExpenseApproved({ ...expense, expense_date: new Date('2026-11-20') })),
      ).rejects.toThrow('fallo de prueba');
      await expect(
        post(() =>
          service.onExpensePaid({ ...expense, paid_at: new Date('2026-12-05T15:00:00.000Z') }),
        ),
      ).rejects.toThrow('WAITS_FOR_ENTRY');
      await retry(shop, 'expense.approved');
      expect(await balance(from, SUPPLIERS)).toBe(-80_000);

      const to = await switchMode();
      await retry(shop, 'expense.paid');
      expect(await balance(from, SUPPLIERS)).toBe(0);
      expect(await balance(to, SUPPLIERS)).toBe(0);
      const entries = await db.accounting_entries.findMany({
        where: { organization_id, source_type: { in: ['expense.approved', 'expense.paid'] } },
        orderBy: { id: 'asc' },
        select: { accounting_entity_id: true, entry_date: true },
      });
      expect(
        entries.map((entry) => [
          entry.accounting_entity_id,
          entry.entry_date.toISOString().slice(0, 10),
        ]),
      ).toEqual([[from, '2026-11-20'], [from, '2026-12-05']]);
      expect(await pending(shop)).toEqual([]);
    });

    it('lo reabastecido de una venta de antes sale del costo donde se cargó', async () => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const from = await old_book();
      const { organization_id, store_id } = shop;
      const order = await createOrder(store_id);
      const post = <T>(fn: () => Promise<T>) => as(shop, fn, store_id);
      await post(() =>
        service.createAutoEntry({
          source_type: 'order.completed',
          source_id: order.id,
          organization_id,
          store_id,
          accounting_entity_id: from,
          description: 'Costo de la venta',
          lines: [
            { account_code: COGS, description: 'Costo', debit_amount: 40_000, credit_amount: 0 },
            { account_code: INVENTORY, description: 'Inventario', debit_amount: 0, credit_amount: 40_000 },
          ],
        }),
      );
      const to = await switchMode();
      const refund = await db.refunds.create({
        data: { order_id: order.id, amount: 100_000, state: 'completed' },
      });
      const event = {
        refund_id: refund.id,
        order_id: order.id,
        order_number: order.order_number,
        organization_id,
        store_id,
        total_cost: 40_000,
        restocked_at: new Date(),
      };
      await post(() => service.onRefundRestocked(event));
      await post(() => service.onRefundRestocked(event));
      expect(await balances(from, [COGS, INVENTORY])).toEqual([0, 0]);
      expect(await balances(to, [COGS, INVENTORY])).toEqual([0, 0]);
      expect(await pending(shop)).toEqual([]);
    });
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

    it.each(SENSES)('anular lo declarado antes del cambio, %s, lo reversa en su libro', async (_name, back) => {
      const { shop, old_book, switchMode } = await twoBooks(back);
      const book = await old_book();
      const sale = await document(shop, book, 190_000);
      const draft = await declare(shop, book, [sale]);
      const event = {
        declaration_id: draft.id,
        organization_id: shop.organization_id,
        store_id: back ? undefined : shop.store_id,
        accounting_entity_id: book,
        generated_tax_amount: 190_000,
        deductible_tax_amount: 0,
        period_end: draft.period_end,
      };
      await as(shop, () => service.onVatSettlement(event), shop.store_id);
      expect(await balances(book, CODES)).toEqual([0, 0, -190_000, 0, 0]);
      await switchMode();
      await as(shop, () => service.onVatSettlementReversed(event), shop.store_id);
      expect(await balances(book, CODES)).toEqual([-190_000, 0, 0, 0, 0]);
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
