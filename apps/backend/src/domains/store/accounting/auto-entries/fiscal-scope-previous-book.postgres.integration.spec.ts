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
      await db.wallet_transactions.create({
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
      await move('credit', amount, 'topup');
      await as(
        shop,
        () =>
          service.onWalletCredited({
            wallet_id: wallet.id,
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

  describe.each(SENSES)('prestaciones de un empleado, %s', (_name, back) => {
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

    it('usa primero lo provisionado antes: el gasto queda una sola vez y no queda deuda', async () => {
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
      const approve = () =>
        as(
          shop,
          () => service.onSettlementApproved({ ...event, accounting_entity_id: to }),
          shop.store_id,
        );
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
