import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { CommissionCalculatorService } from '../commissions/services/commission-calculator.service';
import { CommissionEventsListener } from '../commissions/services/commission-events.listener';
import { MembershipPlansService } from '../membership-plans/membership-plans.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { RefundCalculationService } from '../orders/order-flow/services/refund-calculation.service';
import { RefundFlowService } from '../orders/order-flow/services/refund-flow.service';
import { PaymentsService } from '../payments/payments.service';
import { BankTransferProcessor } from '../payments/processors/bank-transfer/bank-transfer.processor';
import { CashPaymentProcessor } from '../payments/processors/cash/cash.processor';
import { VoucherPaymentProcessor } from '../payments/processors/voucher/voucher.processor';
import { PaymentGatewayService } from '../payments/services/payment-gateway.service';
import { PaymentValidatorService } from '../payments/services/payment-validator.service';
import { ShippingTaxService } from '../shipping/services/shipping-tax.service';
import { MembershipsService } from './memberships.service';

jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/**
 * Como dueño de un gimnasio, quiero que renovar un plan en el mostrador llegue
 * a mis libros igual que cualquier venta, tenga o no impuesto el plan.
 *
 * El cobro, la caja, el evento, el asiento y la comisión corren de verdad: con
 * mocks no se ve si el asiento cuadra, se repite o respeta los interruptores.
 */
describeDestructiveE2E(
  'Renovación en mostrador → contabilidad (Postgres real)',
  () => {
    jest.setTimeout(60_000);
    const PRICE = 100_000;
    const TAX = 19_000;
    const prisma = new StorePrismaService();
    const global = new GlobalPrismaService();
    const db = prisma.withoutScope();
    const run = Date.now();
    let organizationId: number;
    let storeId: number;
    let userId: number;
    let customerId: number;
    let sessionId: number;
    let cashId: number;
    let transferId: number;
    let terminalId: number;
    let plainPlanId: number;
    let taxedPlanId: number;

    const settings: Record<string, any> = {
      pos: { cash_register: { enabled: true, track_non_cash_payments: true } },
      fiscal_data: { tax_regime: 'COMUN', tax_responsibilities: ['O-48'] },
    };
    const settingsService = { getSettings: async () => settings } as any;
    // `emit` no espera a los listeners: la prueba guarda sus promesas.
    const events = new EventEmitter2();
    let running: Promise<unknown>[] = [];
    const settle = async () => {
      while (running.length) await Promise.all(running.splice(0));
    };

    const scope = new FiscalScopeService(prisma);
    // Sin caché: un interruptor apagado a mitad de la prueba se lee enseguida.
    const gate = () =>
      new FiscalGateService(
        new FiscalStatusResolverService(global, scope),
        global,
      );
    const mapping = new AccountMappingService(
      prisma,
      {
        get: async () => undefined,
        set: async () => undefined,
        del: async () => undefined,
      } as any,
      { keys: async () => [], del: async () => 0 } as any,
      scope,
    );
    const failures = new AccountingEntryFailureService(prisma, {
      add: async () => undefined,
    } as any);
    const autoEntry = new AutoEntryService(
      prisma,
      mapping,
      scope,
      gate(),
      failures,
    );
    const listener = new AccountingEventsListener(
      autoEntry,
      mapping,
      gate(),
      {} as any,
      failures,
    );
    const commissions = new CommissionEventsListener(
      new CommissionCalculatorService(prisma),
      events,
    );
    events.on('payment.received', (e) =>
      running.push(listener.handlePaymentReceived(e)),
    );
    events.on('payment.received', (e) =>
      running.push(commissions.handlePaymentReceived(e)),
    );
    events.on('refund.completed', (e) =>
      running.push(listener.handleRefundCompleted(e)),
    );

    const movements = new MovementsService(prisma, events);
    const sessions = new SessionsService(
      prisma,
      movements,
      events,
      {} as any,
      settingsService,
    );
    const gateway = new PaymentGatewayService(
      prisma,
      new PaymentValidatorService(prisma),
      {} as any,
    );
    gateway.registerProcessor(
      'cash',
      new CashPaymentProcessor(undefined as any),
    );
    gateway.registerProcessor('bank_transfer', new BankTransferProcessor());
    gateway.registerProcessor(
      'voucher',
      new VoucherPaymentProcessor(undefined as any),
    );
    const payments: PaymentsService = Object.assign(
      Object.create(PaymentsService.prototype),
      {
        prisma,
        paymentGateway: gateway,
        settingsService,
        sessionsService: sessions,
        movementsService: movements,
        eventEmitter: events,
        logger: {
          error: jest.fn(),
          warn: jest.fn(),
          log: jest.fn(),
          debug: jest.fn(),
        },
      },
    );
    const stock = {
      releaseReservationsByReference: async () => undefined,
      releaseReservationQuantity: async () => undefined,
    } as any;
    const none = undefined as any;
    const refundFlow = new RefundFlowService(
      prisma,
      events,
      new RefundCalculationService(prisma),
      stock,
      settingsService,
      sessions,
      movements,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      gateway,
      {} as any,
    );
    const orderFlow = new OrderFlowService(
      prisma,
      events,
      settingsService,
      sessions,
      movements,
      stock,
      {} as any,
      {
        commitOrderDelivery: async () => ({
          committedItemCount: 0,
          totalCost: 0,
          productionCogs: [],
        }),
      } as any,
      { logCustom: async () => undefined } as any,
      none,
      none,
      none,
      refundFlow,
    );
    const locks = new Map<string, string>();
    const redis = {
      set: async (key: string, owner: string) =>
        locks.has(key) ? null : (locks.set(key, owner), 'OK'),
      eval: async (_script: string, _n: number, key: string, owner: string) =>
        locks.get(key) === owner && locks.delete(key) ? 1 : 0,
    } as any;
    const memberships = new MembershipsService(
      prisma,
      new MembershipPlansService(prisma, new ShippingTaxService(prisma)),
      payments,
      orderFlow,
      { assertStoreCustomer: async () => undefined } as any,
      redis,
    );

    function asStaff<T>(fn: () => Promise<T>): Promise<T> {
      return RequestContextService.runIsolated(
        {
          store_id: storeId,
          organization_id: organizationId,
          user_id: userId,
          is_super_admin: false,
          is_owner: true,
          permissions: [],
        } as never,
        fn,
      );
    }

    const newMembership = (plan_id: number) =>
      db.memberships.create({
        data: { store_id: storeId, customer_id: customerId, plan_id },
      });

    const renew = (
      id: number,
      store_payment_method_id: number,
      amount?: number,
    ): Promise<any> =>
      asStaff(() =>
        memberships.renew(id, { store_payment_method_id, amount } as any, {
          id: userId,
          store_id: storeId,
        }),
      );

    async function renewed(planId: number, method = cashId, amount?: number) {
      const membership = await newMembership(planId);
      const result = await renew(membership.id, method, amount);
      await settle();
      const row = await db.memberships.findUniqueOrThrow({
        where: { id: membership.id },
      });
      return { membership, result, orderId: row.source_order_id as number };
    }

    /** Asientos de la orden (pago, factura y reembolso) con sus líneas «código D/C valor». */
    async function book(orderId: number) {
      const [paid, invoices, refunds] = await Promise.all([
        db.payments.findMany({
          where: { order_id: orderId },
          select: { id: true },
        }),
        db.invoices.findMany({
          where: { order_id: orderId },
          select: { id: true },
        }),
        db.refunds.findMany({
          where: { order_id: orderId },
          select: { id: true },
        }),
      ]);
      const ids = (rows: { id: number }[]) => ({ in: rows.map((r) => r.id) });
      const entries = await db.accounting_entries.findMany({
        where: {
          organization_id: organizationId,
          OR: [
            { source_type: 'payment.received', source_id: ids(paid) },
            { source_type: 'invoice.validated', source_id: ids(invoices) },
            { source_type: 'refund.completed', source_id: ids(refunds) },
          ],
        },
        include: {
          accounting_entry_lines: {
            include: { account: { select: { code: true } } },
          },
        },
        orderBy: { id: 'asc' },
      });
      return entries.map((entry) => ({
        source: entry.source_type,
        store_id: entry.store_id,
        status: entry.status,
        balanced: entry.total_debit.equals(entry.total_credit),
        lines: entry.accounting_entry_lines
          .map((l) =>
            Number(l.debit_amount) > 0
              ? `${l.account.code} D ${Number(l.debit_amount)}`
              : `${l.account.code} C ${Number(l.credit_amount)}`,
          )
          .sort(),
      }));
    }

    /** La cuenta sale del mapeo de la tienda, no de un código escrito en la prueba. */
    const codeOf = async (mapping_key: string) =>
      (await mapping.resolve({
        organization_id: organizationId,
        store_id: storeId,
        mapping_key,
      }))!.account_code as string;

    const invoice = async (orderId: number, tax: number) => {
      const entity = await scope.resolveAccountingEntityForFiscal({
        organization_id: organizationId,
        store_id: storeId,
      });
      const row = await db.invoices.create({
        data: {
          organization_id: organizationId,
          store_id: storeId,
          accounting_entity_id: entity.id,
          invoice_type: 'sales_invoice',
          invoice_number: `REN-${run}-${orderId}`,
          status: 'accepted',
          order_id: orderId,
          customer_id: customerId,
          subtotal_amount: PRICE,
          tax_amount: tax,
          total_amount: PRICE + tax,
          issue_date: new Date(),
        },
      });
      await asStaff(() =>
        listener.handleInvoiceAccepted({
          invoice_id: row.id,
          invoice_number: row.invoice_number!,
          invoice_type: row.invoice_type,
          organization_id: organizationId,
          store_id: storeId,
          accounting_entity_id: entity.id,
          subtotal_amount: PRICE,
          tax_amount: tax,
          tax_breakdown: tax
            ? [{ tax_type: 'iva', tax_amount: tax } as any]
            : [],
          total_amount: PRICE + tax,
        }),
      );
      return row.id;
    };

    beforeAll(async () => {
      assertDisposableDatabase();
      // Vive solo en una migración: es lo que impide dos asientos del mismo pago.
      await db.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
         ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
         WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
      );
      const tag = `ren-${run}`;
      organizationId = (
        await db.organizations.create({
          data: { name: tag, slug: tag, email: `${tag}@example.com` },
        })
      ).id;
      storeId = (
        await db.stores.create({
          data: {
            name: tag,
            slug: tag,
            organization_id: organizationId,
            tax_id: `${run}`,
          },
        })
      ).id;
      await db.store_settings.create({ data: { store_id: storeId, settings } });
      const user = (name: string) =>
        db.users.create({
          data: {
            organization_id: organizationId,
            username: `${name}-${run}`,
            email: `${name}-${run}@example.com`,
            password: 'x',
            first_name: name,
            last_name: 'Prueba',
          },
        });
      userId = (await user('caja')).id;
      customerId = (await user('socio')).id;
      const method = async (
        type: 'cash' | 'bank_transfer' | 'voucher',
        display_name: string,
      ) => {
        const system = await db.system_payment_methods.create({
          data: {
            name: `${type}-${tag}`,
            display_name,
            type,
            provider: 'internal',
            // El datáfono se siembra ONLINE aunque se cobre en el mostrador.
            processing_mode: type === 'voucher' ? 'ONLINE' : 'DIRECT',
          },
        });
        return (
          await db.store_payment_methods.create({
            data: { store_id: storeId, system_payment_method_id: system.id },
          })
        ).id;
      };
      cashId = await method('cash', 'Efectivo');
      transferId = await method('bank_transfer', 'Transferencia Bancaria');
      terminalId = await method('voucher', 'Datáfono');
      const register = await db.cash_registers.create({
        data: { store_id: storeId, name: 'Recepción', code: 'R1' },
      });
      sessionId = (
        await db.cash_register_sessions.create({
          data: {
            store_id: storeId,
            cash_register_id: register.id,
            opened_by: userId,
            opening_amount: 0,
          },
        })
      ).id;
      const category = await db.tax_categories.create({
        data: { store_id: storeId, name: 'IVA 19%', tax_type: 'iva' },
      });
      await db.tax_rates.create({
        data: {
          store_id: storeId,
          tax_category_id: category.id,
          name: 'IVA 19%',
          rate: 0.19,
        },
      });
      const plan = async (code: string, tax_category_id: number | null) =>
        (
          await db.membership_plans.create({
            data: {
              store_id: storeId,
              code,
              name: code,
              price: PRICE,
              tax_category_id,
            },
          })
        ).id;
      plainPlanId = await plan('Mensual', null);
      taxedPlanId = await plan('Mensual con IVA', category.id);
      await db.commission_rules.create({
        data: {
          store_id: storeId,
          name: 'Efectivo 5%',
          rule_type: 'payment_method',
          conditions: { payment_method: 'Efectivo' },
          commission_type: 'percentage',
          value: 0.05,
        },
      });
      await new DefaultChartOfAccountsSeederService(global, scope).seed({
        organization_id: organizationId,
        store_id: storeId,
      });
    });

    afterEach(settle);
    // Base desechable y nombres únicos por corrida: no se borra nada al terminar.
    afterAll(async () => {
      await Promise.all([prisma.$disconnect(), global.$disconnect()]);
    });

    describe.each([
      ['sin impuesto', () => plainPlanId, 0],
      ['con impuesto', () => taxedPlanId, TAX],
    ])('plan %s', (_label, planId, tax) => {
      const total = PRICE + tax;
      const sale = async (moneyKey: string) => ({
        source: 'payment.received',
        store_id: storeId,
        status: 'posted',
        balanced: true,
        lines: [
          `${await codeOf(moneyKey)} D ${total}`,
          `${await codeOf('payment.received.revenue')} C ${PRICE}`,
          ...(tax
            ? [`${await codeOf('payment.received.iva_payable')} C ${tax}`]
            : []),
        ].sort(),
      });

      it('en efectivo: un asiento a Caja e ingreso, un movimiento de caja y una comisión', async () => {
        const { result, orderId } = await renewed(planId());
        expect(result.renewed).toBe(true);
        expect(await book(orderId)).toEqual([
          await sale('payment.received.cash'),
        ]);

        const [payment] = await db.payments.findMany({
          where: { order_id: orderId },
        });
        const cash = await db.cash_register_movements.findMany({
          where: { payment_id: payment.id },
        });
        expect(
          cash.map((m) => [m.session_id, m.type, Number(m.amount)]),
        ).toEqual([[sessionId, 'sale', total]]);
        const commission = await db.commission_calculations.findMany({
          where: { source_type: 'payment', source_id: payment.id },
        });
        expect(commission.map((c) => Number(c.commission_amount))).toEqual([
          total * 0.05,
        ]);
      });

      it('con datáfono: cobra, extiende el plan y asienta contra Bancos', async () => {
        const { membership, result, orderId } = await renewed(
          planId(),
          terminalId,
        );
        expect(result.renewed).toBe(true);
        expect(await book(orderId)).toEqual([
          await sale('payment.received.bank'),
        ]);
        const row = await db.memberships.findUniqueOrThrow({
          where: { id: membership.id },
        });
        expect(row.status).toBe('active');
        expect(row.period_end!.getTime()).toBeGreaterThan(Date.now());
        const cash = await db.cash_register_movements.findMany({
          where: { order_id: orderId },
        });
        expect(
          cash.map((m) => [m.type, m.payment_method, Number(m.amount)]),
        ).toEqual([['sale', 'voucher', total]]);
      });

      it('por transferencia: nada mientras está pendiente; un solo asiento a Bancos al registrarla', async () => {
        const membership = await newMembership(planId());
        expect((await renew(membership.id, transferId)).renewed).toBe(false);
        await settle();
        const { order_id } = (await db.payments.findFirstOrThrow({
          where: { orders: { store_id: storeId } },
          orderBy: { id: 'desc' },
        }))!;
        expect(await book(order_id)).toEqual([]);

        await asStaff(() =>
          orderFlow.payOrder(order_id, {
            store_payment_method_id: transferId,
            payment_type: 'direct',
          } as any),
        );
        await settle();
        expect(await book(order_id)).toEqual([
          await sale('payment.received.bank'),
        ]);
        // La caja activa también refleja la transferencia, una vez.
        const cash = await db.cash_register_movements.findMany({
          where: { order_id },
        });
        expect(
          cash.map((m) => [m.type, m.payment_method, Number(m.amount)]),
        ).toEqual([['sale', 'bank_transfer', total]]);
      });

      it('con factura después: la factura no vuelve a sumar la venta', async () => {
        const { orderId } = await renewed(planId());
        const invoiceId = await invoice(orderId, tax);
        expect(await book(orderId)).toEqual([
          await sale('payment.received.cash'),
        ]);
        const row = await db.invoices.findUniqueOrThrow({
          where: { id: invoiceId },
        });
        expect(row.accounting_status).toBe('not_applicable');
      });

      it('reembolso total en efectivo: devuelve la caja y deja la venta en cero', async () => {
        const { orderId } = await renewed(planId());
        const [item] = await db.order_items.findMany({
          where: { order_id: orderId },
        });
        await asStaff(() =>
          refundFlow.createRefund(orderId, {
            items: [
              {
                order_item_id: item.id,
                quantity: 1,
                inventory_action: 'no_return',
              },
            ],
            include_shipping: false,
            refund_method: 'cash',
            reason: 'El socio desistió',
          } as any),
        );
        await settle();
        const [payment, refund, ...others] = await book(orderId);
        expect(others).toEqual([]);
        expect(payment).toEqual(await sale('payment.received.cash'));
        expect(refund).toMatchObject({
          source: 'refund.completed',
          balanced: true,
        });
        expect(refund.lines).toEqual(
          [
            `${await codeOf('refund.completed.cash')} C ${total}`,
            `${await codeOf('refund.completed.revenue')} D ${PRICE}`,
            ...(tax
              ? [`${await codeOf('refund.completed.iva_payable')} D ${tax}`]
              : []),
          ].sort(),
        );
      });

      it('el mismo pago avisado dos veces a la vez deja un solo asiento', async () => {
        const { orderId } = await renewed(planId());
        const [payment] = await db.payments.findMany({
          where: { order_id: orderId },
        });
        await db.accounting_entries.deleteMany({
          where: {
            organization_id: organizationId,
            source_type: 'payment.received',
            source_id: payment.id,
          },
        });
        await asStaff(() =>
          Promise.all([
            payments.announceCounterPayment(payment.id, userId),
            payments.announceCounterPayment(payment.id, userId),
          ]),
        );
        await settle();
        expect(await book(orderId)).toEqual([
          await sale('payment.received.cash'),
        ]);
      });
    });

    describe('cobrar en el POS una orden ya creada', () => {
      const savedOrder = (tax: number) =>
        db.orders.create({
          data: {
            store_id: storeId,
            customer_id: customerId,
            order_number: `ADO-${run}-${tax}-${Math.random().toString(36).slice(2, 8)}`,
            state: 'created',
            subtotal_amount: PRICE,
            tax_amount: tax,
            grand_total: PRICE + tax,
            currency: 'COP',
            order_items: {
              create: [
                {
                  product_name: 'Clase',
                  quantity: 1,
                  unit_price: PRICE,
                  total_price: PRICE,
                  tax_amount_item: tax,
                  updated_at: new Date(),
                  ...(tax && {
                    order_item_taxes: {
                      create: [
                        {
                          tax_name: 'IVA 19%',
                          tax_rate: 0.19,
                          tax_amount: tax,
                          tax_type: 'iva' as const,
                        },
                      ],
                    },
                  }),
                },
              ],
            },
          },
        });
      const charge = async (orderId: number, method: number, amount: number) => {
        await asStaff(() =>
          payments.processPayment(
            {
              orderId,
              customerId,
              amount,
              currency: 'COP',
              storePaymentMethodId: method,
              storeId,
            } as any,
            { id: userId, store_id: storeId },
          ),
        );
        await settle();
      };

      it.each([
        ['datáfono', () => terminalId, 'payment.received.bank', 0],
        ['datáfono', () => terminalId, 'payment.received.bank', TAX],
        ['efectivo', () => cashId, 'payment.received.cash', TAX],
      ])(
        'con %s: un solo asiento por lo cobrado',
        async (_label, method, moneyKey, tax) => {
          const order = await savedOrder(tax);
          await charge(order.id, method(), PRICE + tax);
          const entries = await book(order.id);
          expect(entries).toHaveLength(1);
          expect(entries[0]).toMatchObject({ status: 'posted', balanced: true });
          expect(entries[0].lines).toEqual(
            [
              `${await codeOf(moneyKey)} D ${PRICE + tax}`,
              `${await codeOf('payment.received.revenue')} C ${PRICE}`,
              ...(tax
                ? [`${await codeOf('payment.received.iva_payable')} C ${tax}`]
                : []),
            ].sort(),
          );
        },
      );

      it('en dos abonos: cada asiento lleva su parte y juntos suman la venta', async () => {
        const order = await savedOrder(TAX);
        await charge(order.id, terminalId, 59_500);
        await charge(order.id, cashId, 59_500);
        const revenue = await codeOf('payment.received.revenue');
        const iva = await codeOf('payment.received.iva_payable');
        const half = [`${revenue} C 50000`, `${iva} C 9500`];
        expect((await book(order.id)).map((e) => e.lines)).toEqual([
          [`${await codeOf('payment.received.bank')} D 59500`, ...half].sort(),
          [`${await codeOf('payment.received.cash')} D 59500`, ...half].sort(),
        ]);
      });
    });

    it('dos equipos a la vez: un solo cobro, un período y un asiento', async () => {
      const membership = await newMembership(plainPlanId);
      const clicks = await Promise.allSettled([
        renew(membership.id, cashId),
        renew(membership.id, cashId),
      ]);
      await settle();
      const charged = await db.payments.findMany({
        where: {
          state: 'succeeded',
          gateway_response: { path: ['membership_id'], equals: membership.id },
        },
      });
      expect(clicks.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
      expect(clicks.find((c) => c.status === 'rejected')).toMatchObject({
        reason: { status: 409 },
      });
      expect(charged).toHaveLength(1);
      expect(await book(charged[0].order_id)).toHaveLength(1);

      // El segundo equipo insiste con la pantalla vieja: tampoco cobra.
      const orders = () => db.orders.count({ where: { store_id: storeId } });
      const before = await orders();
      await expect(
        asStaff(() =>
          memberships.renew(
            membership.id,
            {
              store_payment_method_id: cashId,
              expected_period_end: null,
            } as any,
            { id: userId, store_id: storeId },
          ),
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(await orders()).toBe(before);
    });

    it('un monto escrito a mano se asienta por lo cobrado', async () => {
      const { orderId } = await renewed(plainPlanId, cashId, 80_000);
      const [entry] = await book(orderId);
      expect(entry.lines).toEqual(
        [
          `${await codeOf('payment.received.cash')} D 80000`,
          `${await codeOf('payment.received.revenue')} C 80000`,
        ].sort(),
      );
    });

    it.each([
      ['los pagos', { accounting: { enabled: true, payments: false } }],
      ['la contabilidad', { accounting: { enabled: false } }],
    ])(
      'con %s apagados en la tienda se cobra igual y no se asienta',
      async (_label, module_flows) => {
        const save = (value: unknown) =>
          db.store_settings.update({
            where: { store_id: storeId },
            data: { settings: value as any },
          });
        await save({ ...settings, module_flows });
        try {
          const { result, orderId } = await renewed(plainPlanId);
          expect(result.renewed).toBe(true);
          expect(await book(orderId)).toEqual([]);
        } finally {
          await save(settings);
        }
      },
    );
  },
);
