import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import { FiscalProductionReadinessService } from '../../domains/store/invoicing/providers/fiscal-production-readiness.service';
import { declaredEntityIds } from '../../domains/fiscal-operations/services/declared-entities.util';
import { TaxDeclarationDraftService } from '../../domains/fiscal-operations/services/tax-declaration-draft.service';
import { resolvePaymentInvoiceBranch } from '../../domains/store/accounting/auto-entries/payment-invoice-branch.util';
import { DocumentEmailInboxService } from '../../domains/received-documents/services/document-email-inbox.service';
import { AutoEntryService } from '../../domains/store/accounting/auto-entries/auto-entry.service';
import { InvoiceFlowService } from '../../domains/store/invoicing/invoice-flow/invoice-flow.service';
import { InvoiceNumberGenerator } from '../../domains/store/invoicing/utils/invoice-number-generator';
import { FiscalScopeMigrationService } from './fiscal-scope-migration.service';
import { FiscalScopeScheduleService } from './fiscal-scope-schedule.service';
import { FiscalScopeService } from './fiscal-scope.service';

/**
 * QUI-1451 — como dueño, quiero pasar mis tiendas a una sola empresa sin perder
 * la habilitación, el certificado ni el número en que va cada tienda.
 *
 * Lo que una base simulada no demuestra: que todo entra o nada entra, que dos
 * emisiones a la vez con el cambio nunca repiten número y que el programado se
 * aplica una sola vez. NIT y nombres inventados.
 */
const MIGRATION = join(
  __dirname,
  '../../../prisma/migrations/20270613110000_fiscal_scope_scheduled_changes/migration.sql',
);
const NIT = '900111222';
const CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';
const DAY_MS = 24 * 60 * 60 * 1000;

describeDestructiveE2E(
  'Paso al modo de la organización contra Postgres real (QUI-1451)',
  () => {
    jest.setTimeout(90_000);
    const prisma = new GlobalPrismaService();
    const db = prisma.withoutScope();
    const run = Date.now();
    const fiscalScope = new FiscalScopeService(prisma as any);
    const events = { emit: jest.fn() };
    const audit = { log: jest.fn() };
    const migration = new FiscalScopeMigrationService(
      prisma,
      fiscalScope,
      audit as any,
      events as any,
    );
    const schedule = new FiscalScopeScheduleService(
      prisma,
      migration,
      audit as any,
      events as any,
    );
    const generator = new InvoiceNumberGenerator(
      prisma as any,
      fiscalScope,
      { reveal: (row: any) => row?.technical_key ?? null } as any,
    );
    let pool: Pool;
    let sequence = 0;
    let manager_role_id: number;

    async function createStore(
      organization_id: number,
      name: string,
      prefix: string,
      current_number: number,
    ) {
      const key = `${name}-${run}-${sequence}`.toLowerCase();
      const store = await db.stores.create({
        data: {
          name,
          slug: key,
          organization_id,
          legal_name: 'Empresa Inventada SAS',
          tax_id: NIT,
        },
      });
      await db.store_settings.create({
        data: {
          store_id: store.id,
          settings: {
            fiscal_data: {
              nit: NIT,
              legal_name: 'Empresa Inventada SAS',
              municipality_code: '11001',
              department: 'Bogotá',
              city: 'Bogotá',
              fiscal_address: 'Calle 1 # 2-3',
            },
          },
        },
      });
      const entity = await db.accounting_entities.create({
        data: {
          organization_id,
          store_id: store.id,
          scope: 'STORE',
          fiscal_scope: 'STORE',
          name,
          tax_id: NIT,
        },
      });
      const config = await db.dian_configurations.create({
        data: {
          organization_id,
          store_id: store.id,
          accounting_entity_id: entity.id,
          name,
          nit: NIT,
          configuration_type: 'invoicing',
          software_id: `software-${name}`,
          software_pin_encrypted: 'pin-cifrado',
          certificate_s3_key: `cert/${name}.p12`,
          certificate_expiry: new Date(Date.now() + 300 * DAY_MS),
          environment: 'production',
          enablement_status: 'enabled',
          enabled_at: new Date(),
          test_set_id: `set-${name}`,
        },
      });
      const resolution = await db.invoice_resolutions.create({
        data: {
          organization_id,
          store_id: store.id,
          accounting_entity_id: entity.id,
          document_type: 'sales_invoice',
          resolution_number: `18760${prefix}`,
          resolution_date: new Date(),
          prefix,
          range_from: 1,
          range_to: 5000,
          current_number,
          valid_from: new Date(Date.now() - DAY_MS),
          valid_to: new Date(Date.now() + 300 * DAY_MS),
          technical_key: CLTEC,
        },
      });
      return { store, entity, config, resolution };
    }

    async function createOrganization(prefixes: [string, string] = ['NOR', 'SUR']) {
      sequence += 1;
      const key = `nit-${run}-${sequence}`;
      const org = await db.organizations.create({
        data: {
          name: key,
          slug: key,
          email: `${key}@example.com`,
          account_type: 'MULTI_STORE_ORG',
          operating_scope: 'ORGANIZATION',
          fiscal_scope: 'STORE',
        },
      });
      const user = await db.users.create({
        data: {
          organization_id: org.id,
          username: key,
          password: 'x',
          first_name: 'Prueba',
          last_name: 'QUI-1451',
        },
      });
      await db.user_roles.create({
        data: { user_id: user.id, role_id: manager_role_id },
      });
      const north = await createStore(org.id, 'Norte', prefixes[0], 37);
      const south = await createStore(org.id, 'Sur', prefixes[1], 120);
      return { org, user, north, south };
    }

    const nextNumber = (
      organization_id: number,
      side: { store: { id: number }; entity: { id: number } },
      accounting_entity_id?: number,
    ) =>
      generator.generateNextNumber({
        organization_id,
        store_id: side.store.id,
        accounting_entity_id: accounting_entity_id ?? side.entity.id,
        document_type: 'sales_invoice',
      });

    const scopeOf = async (id: number) =>
      (await db.organizations.findUniqueOrThrow({ where: { id } })).fiscal_scope;

    beforeAll(async () => {
      assertDisposableDatabase();
      pool = new Pool({ connectionString: process.env.DATABASE_URL });
      // El esquema del CI no trae el índice parcial. Dos veces: es idempotente.
      const sql = readFileSync(MIGRATION, 'utf8');
      await pool.query(sql);
      await pool.query(sql);
      // El programado comprueba el día del cambio el permiso de quien lo pidió.
      const permission = await db.permissions.upsert({
        where: { name: 'organization:settings:fiscal_scope:write' },
        update: {},
        create: {
          name: 'organization:settings:fiscal_scope:write',
          path: `/qui-1451-${run}`,
          method: 'POST',
        },
      });
      const role = await db.roles.create({
        data: {
          name: `qui-1451-${run}`,
          role_permissions: { create: { permission_id: permission.id, granted: true } },
        },
      });
      manager_role_id = role.id;
    });

    afterAll(async () => {
      await pool?.end();
      await prisma.$disconnect();
    });

    it('conserva habilitación, certificado y consecutivo de las dos tiendas; la factura anterior no se mueve', async () => {
      const { org, user, north, south } = await createOrganization();
      const issued = await db.invoices.create({
        data: {
          organization_id: org.id,
          store_id: north.store.id,
          accounting_entity_id: north.entity.id,
          resolution_id: north.resolution.id,
          invoice_type: 'sales_invoice',
          fiscal_document_type: 'sales_invoice',
          invoice_number: 'NOR37',
          status: 'accepted',
          issue_date: new Date(Date.now() - 40 * DAY_MS),
        },
      });
      await db.invoice_number_recycles.create({
        data: {
          organization_id: org.id,
          accounting_entity_id: north.entity.id,
          store_id: north.store.id,
          resolution_id: north.resolution.id,
          document_type: 'sales_invoice',
          prefix: 'NOR',
          number: 20,
          reason: 'draft_deleted',
        },
      });

      await migration.applyChange(org.id, 'ORGANIZATION', user.id, 'Un solo NIT', false, {
        principal_store_id: south.store.id,
      });

      const entity = await db.accounting_entities.findFirstOrThrow({
        where: { organization_id: org.id, store_id: null },
      });
      expect(entity.tax_id).toBe(NIT);
      const configs = await db.dian_configurations.findMany({
        where: { organization_id: org.id, store_id: null },
      });
      expect(configs).toHaveLength(1);
      expect(configs[0]).toMatchObject({
        accounting_entity_id: entity.id,
        software_id: 'software-Sur',
        certificate_s3_key: 'cert/Sur.p12',
        test_set_id: 'set-Sur',
        enablement_status: 'enabled',
        environment: 'production',
        enablement_inherited_from_id: south.config.id,
      });
      const rows = await db.invoice_resolutions.findMany({
        where: { organization_id: org.id },
        include: { establishments: true },
        orderBy: { id: 'asc' },
      });
      expect(
        rows.map((r) => [r.id, r.accounting_entity_id, r.store_id, r.current_number]),
      ).toEqual([
        [north.resolution.id, entity.id, north.store.id, 37],
        [south.resolution.id, entity.id, south.store.id, 120],
      ]);
      expect(rows.map((r) => r.establishments.map((e) => e.store_id))).toEqual([
        [north.store.id],
        [south.store.id],
      ]);
      // La factura anterior y la configuración de la tienda quedan como estaban.
      expect(
        (await db.invoices.findUniqueOrThrow({ where: { id: issued.id } }))
          .accounting_entity_id,
      ).toBe(north.entity.id);
      expect(
        (await db.dian_configurations.findUniqueOrThrow({ where: { id: north.config.id } }))
          .enablement_status,
      ).toBe('enabled');

      // Un documento anterior se envía con la configuración de la organización,
      // aunque la de su tienda siga habilitada.
      const readiness = new FiscalProductionReadinessService(
        { withoutScope: () => db } as any,
        {} as any,
      );
      for (const accounting_entity_id of [north.entity.id, entity.id]) {
        const config = await readiness.resolveOwnSoftwareConfig({
          organization_id: org.id,
          store_id: north.store.id,
          accounting_entity_id,
          configuration_type: 'invoicing',
          requireProduction: false,
        });
        expect(config.id).toBe(configs[0].id);
      }

      // Primero el número liberado, luego el siguiente; cada tienda con lo suyo.
      expect((await nextNumber(org.id, north, entity.id)).invoice_number).toBe('NOR20');
      expect((await nextNumber(org.id, north, entity.id)).invoice_number).toBe('NOR38');
      expect((await nextNumber(org.id, south, entity.id)).invoice_number).toBe('SUR121');
      // Un borrador de antes del cambio sigue la misma numeración.
      expect((await nextNumber(org.id, north)).invoice_number).toBe('NOR39');
      expect(await scopeOf(org.id)).toBe('ORGANIZATION');
    });

    /** Un asiento ya registrado, con sus totales. */
    const posted = async (
      side: { store: { id: number }; entity: { id: number; organization_id: number } },
      source_type: string,
      source_id: number,
      total: number,
      accounting_entity_id = side.entity.id,
    ) => {
      const organization_id = side.entity.organization_id;
      const period = await db.fiscal_periods.create({
        data: {
          organization_id,
          accounting_entity_id,
          name: `${source_type}-${source_id}`.slice(0, 50),
          start_date: new Date(),
          end_date: new Date(),
        },
      });
      return db.accounting_entries.create({
        data: {
          organization_id,
          store_id: side.store.id,
          accounting_entity_id,
          entry_number: `T-${period.id}`,
          status: 'posted',
          fiscal_period_id: period.id,
          entry_date: new Date(),
          source_type,
          source_id,
          total_debit: total,
          total_credit: total,
        },
      });
    };

    const createOrder = (store_id: number) =>
      db.orders.create({
        data: { store_id, order_number: `O-${run}-${(sequence += 1)}` },
      });

    const pay = (order_id: number, amount: number) =>
      db.payments.create({ data: { order_id, amount, state: 'succeeded' } });

    const newFlow = (organization_id: number) => {
      const flow = new InvoiceFlowService(
        { withoutScope: () => db, invoices: db.invoices } as any,
        {} as any,
        events as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {
          generateNextNumber: (input: any) =>
            generator.generateNextNumber({ ...input, organization_id }),
        } as any,
        {} as any,
      );
      // Las demás puertas tienen sus propios specs.
      for (const gate of ['assertDraftNumberable', 'assertFiscalDocumentEmittable']) {
        jest.spyOn(flow as any, gate).mockResolvedValue(undefined);
      }
      return flow;
    };

    /** Asientos reales sobre la base; se mira a qué entidad los manda. */
    const newAutoEntry = () => {
      const service = new AutoEntryService(
        prisma as any,
        {
          resolveForPosting: async () => ({ account_code: '130505', source: 'default' }),
        } as any,
        { resolveAccountingEntityForFiscal: async () => null } as any,
        { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any,
        { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
      );
      const create = jest
        .spyOn(service, 'createAutoEntry')
        .mockResolvedValue({ id: 1 } as any);
      const entityOf = (source_type: string) => {
        const call = create.mock.calls.find(([event]) => event.source_type === source_type);
        if (!call) throw new Error(`Sin asiento ${source_type}`);
        return call[0].accounting_entity_id;
      };
      return { service, create, entityOf };
    };

    const applyUnified = async (org_id: number, user_id: number, store_id: number) => {
      await migration.applyChange(org_id, 'ORGANIZATION', user_id, undefined, false, {
        principal_store_id: store_id,
      });
      return db.accounting_entities.findFirstOrThrow({
        where: { organization_id: org_id, store_id: null },
      });
    };

    /** Una retención practicada sin factura, como las guardan la nómina y las compras. */
    const withhold = async (
      side: { store: { id: number }; entity: { id: number; organization_id: number } },
      counterparty_type: string | null,
      accounting_entity_id: number | null = side.entity.id,
    ) => {
      const organization_id = side.entity.organization_id;
      const concept = await db.withholding_concepts.create({
        data: {
          organization_id,
          code: `C-${(sequence += 1)}`,
          name: 'Salarios y pagos laborales',
          rate: 0.01,
          applies_to: 'other',
        },
      });
      return db.withholding_calculations.create({
        data: {
          organization_id,
          store_id: side.store.id,
          accounting_entity_id,
          concept_id: concept.id,
          role: 'practiced',
          counterparty_type,
          withholding_type: 'retefuente',
          base_amount: 5_000_000,
          withholding_rate: 0.01,
          withholding_amount: 50_000,
          uvt_value_used: 0,
          year: new Date().getUTCFullYear(),
        },
      });
    };

    const payrollRun = (
      side: { store: { id: number }; entity: { id: number; organization_id: number } },
      status: 'approved' | 'paid',
    ) =>
      db.payroll_runs.create({
        data: {
          organization_id: side.entity.organization_id,
          store_id: side.store.id,
          accounting_entity_id: side.entity.id,
          payroll_number: `NOM-${run}-${(sequence += 1)}`,
          status,
          frequency: 'monthly',
          period_start: new Date(Date.now() - 40 * DAY_MS),
          period_end: new Date(Date.now() - 10 * DAY_MS),
        },
      });

    const blockersOf = async (org_id: number, user_id: number, store_id: number) =>
      (
        await migration.proposeChange(org_id, 'ORGANIZATION', user_id, undefined, {
          principal_store_id: store_id,
        })
      ).blockers;

    describe('retenciones sin factura', () => {
      it('la de una nómina no impide el cambio; la nómina sin pagar o con su asiento pendiente, sí', async () => {
        const { org, user, north } = await createOrganization();
        const payroll = await payrollRun(north, 'approved');
        const row = await withhold(north, 'employee');
        const codes = async () =>
          (await blockersOf(org.id, user.id, north.store.id)).map((b) => b.code);

        expect(await codes()).toEqual(['FISCAL_SCOPE_PENDING_PAYROLL_RUNS']);

        await db.payroll_runs.update({ where: { id: payroll.id }, data: { status: 'paid' } });
        const failure = await db.accounting_entry_failures.create({
          data: {
            organization_id: org.id,
            store_id: north.store.id,
            handler_key: 'payroll.approved',
            source_type: 'payroll.approved',
            source_id: payroll.id,
            event_payload: {},
            error_message: 'Mes cerrado',
          },
        });
        expect(await codes()).toEqual(['FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES']);

        await db.accounting_entry_failures.update({
          where: { id: failure.id },
          data: { resolved_at: new Date() },
        });
        expect(await codes()).toEqual([]);

        const entity = await applyUnified(org.id, user.id, north.store.id);
        expect(await scopeOf(org.id)).toBe('ORGANIZATION');
        // Se queda en el libro de su tienda y la declaración de la organización la incluye.
        expect(
          (await db.withholding_calculations.findUniqueOrThrow({ where: { id: row.id } }))
            .accounting_entity_id,
        ).toBe(north.entity.id);
        expect(
          await declaredEntityIds(db, {
            organization_id: org.id,
            accounting_entity_id: entity.id,
            fiscal_scope: 'ORGANIZATION',
            declaration_type: 'withholding',
            period_start: new Date(Date.now() - 30 * DAY_MS),
            period_end: new Date(),
          }),
        ).toContain(north.entity.id);
      });

      it('la de una compra y la que no dice de quién es siguen contando', async () => {
        const { org, user, north } = await createOrganization();
        const pending = async () =>
          (await blockersOf(org.id, user.id, north.store.id)).map((b) => [
            b.code,
            b.details?.count,
          ]);
        await withhold(north, 'employee');
        await withhold(north, 'employee', null);
        expect(await pending()).toEqual([]);

        const purchase = await withhold(north, 'supplier');
        expect(await pending()).toEqual([['FISCAL_SCOPE_PENDING_WITHHOLDINGS', 1]]);

        await withhold(north, null);
        expect(await pending()).toEqual([['FISCAL_SCOPE_PENDING_WITHHOLDINGS', 2]]);

        await db.withholding_calculations.delete({ where: { id: purchase.id } });
        expect(await pending()).toEqual([['FISCAL_SCOPE_PENDING_WITHHOLDINGS', 1]]);
        await expect(applyUnified(org.id, user.id, north.store.id)).rejects.toThrow();
        expect(await scopeOf(org.id)).toBe('STORE');
      });
    });

    describe('lo que se salda después del cambio va al libro donde quedó', () => {
      it('ventas: retención del abono, castigo de cartera y devolución', async () => {
        const { org, user, north } = await createOrganization();
        const store_id = north.store.id;
        const organization_id = org.id;
        const order = await createOrder(store_id);
        await posted(north, 'credit_sale.created', order.id, 119_000);
        const receivable = await db.accounts_receivable.create({
          data: {
            store_id,
            organization_id,
            customer_id: user.id,
            source_type: 'credit_sale',
            source_id: order.id,
            original_amount: 119_000,
            balance: 119_000,
            issue_date: new Date(),
            due_date: new Date(),
          },
        });
        // Venta de mostrador, ya cobrada y sin factura.
        const cash_order = await createOrder(store_id);
        const cash = await pay(cash_order.id, 50_000);
        await posted(north, 'payment.received', cash.id, 50_000);
        await applyUnified(organization_id, user.id, store_id);
        const after = await createOrder(store_id);

        const { service, create, entityOf } = newAutoEntry();
        await service.onInstallmentWithholdingApplied({
          payment_id: 1,
          order_id: order.id,
          store_id,
          organization_id,
          credit_number: 'C-1',
          breakdown: { retefuente: 2_500 },
        });
        await service.onArWrittenOff({
          ar_id: receivable.id,
          organization_id,
          store_id,
          amount: 10_000,
          user_id: user.id,
        });
        await service.onRefundCompleted({
          refund_id: 1,
          order_id: cash_order.id,
          organization_id,
          store_id,
          amount: 50_000,
          effective_channel: 'cash',
        });
        for (const source of ['installment_withholding', 'ar_write_off', 'refund.completed']) {
          expect([source, entityOf(source)]).toEqual([source, north.entity.id]);
        }

        // Una venta posterior al cambio sigue en la entidad vigente.
        create.mockClear();
        await service.onRefundCompleted({
          refund_id: 2,
          order_id: after.id,
          organization_id,
          store_id,
          amount: 50_000,
          effective_channel: 'cash',
        });
        expect(entityOf('refund.completed')).toBeUndefined();
      });

      it('compras: pago y castigo de la deuda, pago de la orden y del gasto', async () => {
        const { org, user, north } = await createOrganization();
        const store_id = north.store.id;
        const organization_id = org.id;
        const supplier = await db.suppliers.create({
          data: { organization_id, name: 'Proveedor inventado', code: `P-${organization_id}` },
        });
        const location = await db.inventory_locations.create({
          data: { organization_id, store_id, name: 'Bodega', code: `B-${organization_id}` },
        });
        const purchase = await db.purchase_orders.create({
          data: {
            organization_id,
            supplier_id: supplier.id,
            location_id: location.id,
            order_number: `OC-${organization_id}`,
          },
        });
        const receive = () =>
          db.purchase_order_receptions.create({ data: { purchase_order_id: purchase.id } });
        const debt = (source_type: string, source_id: number) =>
          db.accounts_payable.create({
            data: {
              organization_id,
              store_id,
              supplier_id: supplier.id,
              source_type,
              source_id,
              original_amount: 100_000,
              balance: 100_000,
              issue_date: new Date(),
              due_date: new Date(),
            },
          });
        await posted(north, 'purchase_order.received', (await receive()).id, 100_000);
        await posted(north, 'expense.approved', 900_001, 40_000);
        const purchase_debt = await debt('purchase_order', purchase.id);
        const expense_debt = await debt('expense', 900_001);
        const entity = await applyUnified(organization_id, user.id, store_id);

        const { service, create, entityOf } = newAutoEntry();
        const payOrder = (payment_id: number, is_advance = false) => {
          create.mockClear();
          return service.onPurchaseOrderPayment({
            purchase_order_id: purchase.id,
            payment_id,
            organization_id,
            store_id,
            accounting_entity_id: entity.id,
            amount: 100_000,
            payment_method: 'cash',
            is_advance,
          });
        };
        const payable = { organization_id, store_id, amount: 1_000, user_id: user.id };
        for (const { id } of [purchase_debt, expense_debt]) {
          create.mockClear();
          await service.onApPaymentRegistered({ ...payable, ap_id: id, ap_payment_id: 1 });
          await service.onApWrittenOff({ ...payable, ap_id: id });
          expect(entityOf('ap_payment')).toBe(north.entity.id);
          expect(entityOf('ap_write_off')).toBe(north.entity.id);
        }
        await service.onExpensePaid({ ...payable, expense_id: 900_001 });
        expect(entityOf('expense.paid')).toBe(north.entity.id);

        await payOrder(1);
        expect(entityOf('purchase_order.payment')).toBe(north.entity.id);
        // Un anticipo nuevo no salda nada anterior.
        await payOrder(1, true);
        expect(entityOf('purchase_order.advance_payment')).toBe(entity.id);

        // El resto llegó después del cambio: primero se salda lo de la tienda.
        await posted(
          north,
          'purchase_order.received',
          (await receive()).id,
          100_000,
          entity.id,
        );
        await payOrder(1);
        expect(entityOf('purchase_order.payment')).toBe(north.entity.id);
        const paid = await db.purchase_order_payments.create({
          data: {
            purchase_order_id: purchase.id,
            amount: 100_000,
            payment_date: new Date(),
            payment_method: 'cash',
          },
        });
        await posted(north, 'purchase_order.payment', paid.id, 100_000);
        await payOrder(paid.id + 1);
        expect(entityOf('purchase_order.payment')).toBe(entity.id);
      });

      it('un borrador ya cobrado se queda con su cobro; uno sin cobrar pasa a la organización', async () => {
        const { org, user, north } = await createOrganization();
        const draftOf = async (collected: boolean) => {
          const order = await createOrder(north.store.id);
          const invoice = await db.invoices.create({
            data: {
              organization_id: org.id,
              store_id: north.store.id,
              accounting_entity_id: north.entity.id,
              order_id: order.id,
              invoice_type: 'sales_invoice',
              fiscal_document_type: 'sales_invoice',
              status: 'draft',
              issue_date: new Date(),
            },
          });
          if (collected) {
            const payment = await pay(order.id, 119_000);
            await posted(north, 'payment.received', payment.id, 119_000);
          }
          return { order, invoice };
        };
        const collected = await draftOf(true);
        const pending = await draftOf(false);
        const entity = await applyUnified(org.id, user.id, north.store.id);

        // Otro cobro del mismo pedido, todavía en borrador, va al mismo libro.
        const branch = await resolvePaymentInvoiceBranch(
          { invoices: db.invoices, withoutScope: () => db },
          { order_id: collected.order.id, organization_id: org.id },
        );
        expect(branch.receivable_entity_id).toBe(north.entity.id);

        const flow = newFlow(org.id);
        await flow.validate(collected.invoice.id);
        await flow.validate(pending.invoice.id);
        const entityOf = async (id: number) =>
          (await db.invoices.findUniqueOrThrow({ where: { id } })).accounting_entity_id;
        expect(await entityOf(collected.invoice.id)).toBe(north.entity.id);
        expect(await entityOf(pending.invoice.id)).toBe(entity.id);
      });
    });

    it('lo emitido después del cambio (un borrador y una nota de antes) entra en la declaración de IVA', async () => {
      const { org, user, north } = await createOrganization();
      const document = (data: {
        invoice_type: 'sales_invoice' | 'credit_note';
        status: 'draft' | 'accepted';
        base: number;
        invoice_number?: string;
        issue_date: Date;
        related_invoice_id?: number;
      }) => {
        const { base, ...rest } = data;
        return db.invoices.create({
          data: {
            ...rest,
            organization_id: org.id,
            store_id: north.store.id,
            accounting_entity_id: north.entity.id,
            fiscal_document_type: data.invoice_type,
            dian_status: data.status === 'accepted' ? 'accepted' : 'pending',
            subtotal_amount: base,
            tax_amount: base * 0.19,
            total_amount: base * 1.19,
            invoice_items: {
              create: [{ description: 'Producto', quantity: 1, unit_price: base, total_amount: base }],
            },
            invoice_taxes: {
              create: [
                {
                  tax_name: 'IVA',
                  tax_type: 'iva',
                  tax_rate: 19,
                  taxable_amount: base,
                  tax_amount: base * 0.19,
                },
              ],
            },
          },
        });
      };
      // Mediodía UTC del día de hoy en Colombia: siempre dentro del mismo mes.
      const bogota = new Date(Date.now() - 5 * 60 * 60 * 1000);
      const today = new Date(
        Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth(), bogota.getUTCDate(), 12),
      );
      const previous = await document({
        invoice_type: 'sales_invoice',
        status: 'accepted',
        base: 500_000,
        invoice_number: 'NOR37',
        issue_date: new Date(Date.now() - 70 * DAY_MS),
      });
      const draft = await document({
        invoice_type: 'sales_invoice',
        status: 'draft',
        base: 1_000_000,
        issue_date: today,
      });

      await migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, {
        principal_store_id: north.store.id,
      });
      const entity = await db.accounting_entities.findFirstOrThrow({
        where: { organization_id: org.id, store_id: null },
      });

      const flow = newFlow(org.id);
      await flow.validate(draft.id);
      expect(
        await db.invoices.findUniqueOrThrow({ where: { id: draft.id } }),
      ).toMatchObject({
        status: 'validated',
        invoice_number: 'NOR38',
        accounting_entity_id: entity.id,
      });
      await db.invoices.update({
        where: { id: draft.id },
        data: { status: 'accepted', dian_status: 'accepted' },
      });
      // La nota queda con su factura, en la entidad de la tienda.
      await document({
        invoice_type: 'credit_note',
        status: 'accepted',
        base: 100_000,
        invoice_number: 'NC1',
        issue_date: today,
        related_invoice_id: previous.id,
      });

      const declarations = new TaxDeclarationDraftService(
        prisma,
        {} as any,
        {} as any,
        { resolveEffectiveRules: async () => ({}) } as any,
        events as any,
        { getPlatformOrganizationId: async () => null } as any,
      );
      const { totals } = await declarations.preview(
        {
          organization_id: org.id,
          store_id: null,
          fiscal_scope: 'ORGANIZATION',
          operating_scope: 'ORGANIZATION',
          accounting_entity_id: entity.id,
          accounting_entity: entity,
        },
        {
          declaration_type: 'vat',
          period_year: bogota.getUTCFullYear(),
          period_month: bogota.getUTCMonth() + 1,
        } as any,
      );
      // 190.000 del borrador menos 19.000 de la nota.
      expect(totals.generated_tax_amount).toBe(171_000);
    });

    it('copia el plan de cuentas de la tienda principal, con su jerarquía y sus mapeos', async () => {
      const { org, user, north } = await createOrganization();
      const account = (code: string, parent_id: number | null, level: number) =>
        db.chart_of_accounts.create({
          data: {
            organization_id: org.id,
            accounting_entity_id: north.entity.id,
            code,
            name: `Cuenta ${code}`,
            account_type: 'asset',
            nature: 'debit',
            parent_id,
            level,
            accepts_entries: level === 3,
          },
        });
      const root = await account('1', null, 1);
      const group = await account('11', root.id, 2);
      const cash = await account('110505', group.id, 3);
      await db.accounting_account_mappings.create({
        data: {
          organization_id: org.id,
          store_id: north.store.id,
          mapping_key: 'payment.received.cash',
          account_id: cash.id,
        },
      });

      await migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, {
        principal_store_id: north.store.id,
      });

      const entity = await db.accounting_entities.findFirstOrThrow({
        where: { organization_id: org.id, store_id: null },
      });
      const copies = await db.chart_of_accounts.findMany({
        where: { accounting_entity_id: entity.id },
        include: { parent: { select: { code: true, accounting_entity_id: true } } },
        orderBy: { code: 'asc' },
      });
      expect(copies.map((c) => [c.code, c.parent?.code ?? null, c.accepts_entries])).toEqual([
        ['1', null, false],
        ['11', '1', false],
        ['110505', '11', true],
      ]);
      expect(copies[2].parent?.accounting_entity_id).toBe(entity.id);
      expect(
        await db.accounting_account_mappings.findFirstOrThrow({
          where: { organization_id: org.id, store_id: null },
        }),
      ).toMatchObject({ mapping_key: 'payment.received.cash', account_id: copies[2].id });
      // El de la tienda sigue igual: su contabilidad anterior lo usa.
      expect(
        await db.chart_of_accounts.count({ where: { accounting_entity_id: north.entity.id } }),
      ).toBe(3);
    });

    it('sin elegir la tienda principal no cambia nada', async () => {
      const { org, user } = await createOrganization();
      await expect(
        migration.applyChange(org.id, 'ORGANIZATION', user.id),
      ).rejects.toMatchObject({
        response: {
          blockers: [
            expect.objectContaining({ code: 'FISCAL_SCOPE_PRINCIPAL_STORE_REQUIRED' }),
          ],
        },
      });
      expect(await scopeOf(org.id)).toBe('STORE');
      expect(
        await db.accounting_entities.count({
          where: { organization_id: org.id, store_id: null },
        }),
      ).toBe(0);
    });

    it('si falla a mitad, todo queda como estaba y el reintento funciona', async () => {
      const { org, user, north, south } = await createOrganization();
      const options = { principal_store_id: north.store.id };
      await pool.query(`
        CREATE OR REPLACE FUNCTION qui_1451_fail() RETURNS TRIGGER AS $$
        BEGIN RAISE EXCEPTION 'falla a mitad'; END; $$ LANGUAGE plpgsql;
        CREATE TRIGGER qui_1451_fail BEFORE UPDATE ON invoice_resolutions
          FOR EACH ROW WHEN (OLD.id = ${south.resolution.id})
          EXECUTE FUNCTION qui_1451_fail();
      `);
      try {
        await expect(
          migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, options),
        ).rejects.toThrow();
      } finally {
        await pool.query(`
          DROP TRIGGER IF EXISTS qui_1451_fail ON invoice_resolutions;
          DROP FUNCTION IF EXISTS qui_1451_fail();
        `);
      }
      expect(await scopeOf(org.id)).toBe('STORE');
      expect(
        await db.dian_configurations.count({
          where: { organization_id: org.id, store_id: null },
        }),
      ).toBe(0);
      expect(
        (await db.invoice_resolutions.findUniqueOrThrow({ where: { id: north.resolution.id } }))
          .accounting_entity_id,
      ).toBe(north.entity.id);

      await migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, options);
      expect(await scopeOf(org.id)).toBe('ORGANIZATION');
    });

    it('con las dos tiendas numerando durante el cambio, ningún número se repite ni se salta', async () => {
      const { org, user, north, south } = await createOrganization();
      const emissions = Array.from({ length: 12 }, (_, i) =>
        nextNumber(org.id, i % 2 === 0 ? north : south),
      );
      const [, ...numbers] = await Promise.all([
        migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, {
          principal_store_id: north.store.id,
        }),
        ...emissions,
      ]);
      const issued = (numbers as Array<{ invoice_number: string }>)
        .map((n) => n.invoice_number)
        .sort();
      expect(issued).toEqual(
        [38, 39, 40, 41, 42, 43]
          .map((n) => `NOR${n}`)
          .concat([121, 122, 123, 124, 125, 126].map((n) => `SUR${n}`))
          .sort(),
      );
      expect(await scopeOf(org.id)).toBe('ORGANIZATION');
    });

    it('el buzón de facturas de proveedores sigue recibiendo: pasa a la organización y vuelve con su tienda', async () => {
      const { org, user, north, south } = await createOrganization();
      await db.organizations.update({ where: { id: org.id }, data: { state: 'active' } });
      const local_part = `facturas-${String(org.id).padStart(32, '0')}`;
      const address = { domain: 'correo.example.com', environment: 'test' };
      const owner = {
        organization_id: org.id,
        store_id: north.store.id,
        accounting_entity_id: north.entity.id,
      };
      const inbox = await db.document_reception_email_inboxes.create({
        data: {
          ...owner,
          ...address,
          local_part,
          enabled: true,
          created_by: user.id,
          updated_by: user.id,
          policy_version: 'v1',
          policy_accepted_at: new Date(),
        },
      });
      await db.document_reception_email_messages.create({
        data: {
          ...owner,
          ...address,
          inbox_id: inbox.id,
          local_part,
          recipient_alias: `${local_part}@${address.domain}`,
          ses_message_id: `ses-${org.id}`,
          raw_bucket: 'b',
          raw_key: 'k',
          received_at: new Date(),
        },
      });
      await db.document_reception_connections.create({
        data: { ...owner, name: 'Proveedor', connection_type: 'webhook', enabled: true },
      });
      await applyUnified(org.id, user.id, south.store.id);
      const entity = await db.accounting_entities.findFirstOrThrow({
        where: { organization_id: org.id, store_id: null },
      });
      const owners = async () => {
        const query = {
          where: { organization_id: org.id },
          select: { store_id: true, accounting_entity_id: true },
        };
        return [
          ...(await db.document_reception_email_inboxes.findMany(query)),
          ...(await db.document_reception_email_messages.findMany(query)),
          ...(await db.document_reception_connections.findMany(query)),
        ];
      };
      const moved = { store_id: north.store.id, accounting_entity_id: entity.id };
      expect(await owners()).toEqual([moved, moved, moved]);

      // El servicio que atiende cada correo lo acepta con el NIT de la empresa.
      const inboxes = new DocumentEmailInboxService(
        prisma,
        {} as any,
        fiscalScope,
        { canUseModule: async () => ({ allowed: true, has_record: true }) } as any,
      );
      jest.spyOn(inboxes as any, 'deliveryConfiguration').mockReturnValue(address);
      jest.spyOn(inboxes, 'isPilotAvailable').mockReturnValue(true);
      expect(await inboxes.resolveByAlias(`${local_part}@${address.domain}`)).toMatchObject({
        accounting_entity_id: entity.id,
        fiscal_scope: 'ORGANIZATION',
        fiscal_identity: { nit: NIT },
      });

      await db.invoice_resolutions.updateMany({
        where: { organization_id: org.id },
        data: { archived_at: new Date() },
      });
      await migration.applyChange(org.id, 'STORE', user.id, 'Volver a un NIT por tienda');
      const back = { store_id: north.store.id, accounting_entity_id: north.entity.id };
      expect(await owners()).toEqual([back, back, back]);
    });

    it('dos tiendas con el mismo prefijo activo: se avisa y no se mezcla', async () => {
      const { org, user, north } = await createOrganization(['FE', 'FE']);
      await expect(
        migration.applyChange(org.id, 'ORGANIZATION', user.id, undefined, false, {
          principal_store_id: north.store.id,
        }),
      ).rejects.toMatchObject({
        response: {
          blockers: [
            expect.objectContaining({ code: 'FISCAL_SCOPE_NUMBERING_COLLISION' }),
          ],
        },
      });
      expect(await scopeOf(org.id)).toBe('STORE');
    });

    describe('cambio programado', () => {
      const today = () => {
        const local = new Date(Date.now() - 5 * 60 * 60 * 1000);
        return new Date(`${local.toISOString().slice(0, 10)}T00:00:00.000Z`);
      };
      const plan = (organization_id: number, user_id: number, store_id: number) =>
        db.fiscal_scope_scheduled_changes.create({
          data: {
            organization_id,
            target_scope: 'ORGANIZATION',
            scheduled_for: today(),
            principal_store_id: store_id,
            nit: NIT,
            requested_by_user_id: user_id,
          },
        });

      it('dos procesos a la vez lo aplican una sola vez', async () => {
        const { org, user, north } = await createOrganization();
        const row = await plan(org.id, user.id, north.store.id);

        await Promise.all([schedule.applyDue(), schedule.applyDue()]);
        await schedule.applyDue();

        expect(await scopeOf(org.id)).toBe('ORGANIZATION');
        expect(
          await db.fiscal_scope_audit_log.count({ where: { organization_id: org.id } }),
        ).toBe(1);
        expect(
          await db.fiscal_scope_scheduled_changes.findUniqueOrThrow({ where: { id: row.id } }),
        ).toMatchObject({ status: 'applied', audit_log_id: expect.any(Number) });
      });

      it('con facturas del mes nuevo no cambia nada, queda sin aplicar y avisa', async () => {
        const { org, user, north } = await createOrganization();
        const row = await plan(org.id, user.id, north.store.id);
        await db.invoices.create({
          data: {
            organization_id: org.id,
            store_id: north.store.id,
            accounting_entity_id: north.entity.id,
            invoice_type: 'sales_invoice',
            fiscal_document_type: 'sales_invoice',
            invoice_number: 'NOR38',
            status: 'accepted',
            issue_date: new Date(),
          },
        });
        events.emit.mockClear();

        await schedule.applyDue();

        expect(await scopeOf(org.id)).toBe('STORE');
        expect(
          (await db.fiscal_scope_scheduled_changes.findUniqueOrThrow({ where: { id: row.id } }))
            .status,
        ).toBe('failed');
        expect(events.emit).toHaveBeenCalledWith(
          'organization.fiscal_scope_schedule_notice',
          expect.objectContaining({ kind: 'failed', organization_id: org.id }),
        );
      });

      it('con la retención de una nómina pagada se deja programado y ese día se aplica', async () => {
        const { org, user, north } = await createOrganization();
        await payrollRun(north, 'paid');
        await withhold(north, 'employee');
        const invoice = await db.invoices.create({
          data: {
            organization_id: org.id,
            store_id: north.store.id,
            accounting_entity_id: north.entity.id,
            invoice_type: 'sales_invoice',
            fiscal_document_type: 'sales_invoice',
            invoice_number: 'NOR38',
            status: 'accepted',
            issue_date: new Date(),
          },
        });
        expect(
          (await blockersOf(org.id, user.id, north.store.id)).map((b) => b.code),
        ).toEqual(['FISCAL_SCOPE_NOT_PERIOD_START']);

        const { id } = await schedule.schedule(org.id, user.id, {
          principal_store_id: north.store.id,
        });

        // Llega el día 1: lo facturado ya es del mes anterior.
        await db.invoices.update({
          where: { id: invoice.id },
          data: { issue_date: new Date(Date.now() - 40 * DAY_MS) },
        });
        await db.fiscal_scope_scheduled_changes.update({
          where: { id },
          data: { scheduled_for: today() },
        });
        await schedule.applyDue();

        expect(await scopeOf(org.id)).toBe('ORGANIZATION');
        expect(
          (await db.fiscal_scope_scheduled_changes.findUniqueOrThrow({ where: { id } })).status,
        ).toBe('applied');
      });

      it('una organización no puede tener dos cambios pendientes', async () => {
        const { org, user, north } = await createOrganization();
        await plan(org.id, user.id, north.store.id);
        await expect(plan(org.id, user.id, north.store.id)).rejects.toMatchObject({
          code: 'P2002',
        });
        await schedule.cancel(org.id, user.id);
        await schedule.applyDue();
        expect(await scopeOf(org.id)).toBe('STORE');
      });
    });
  },
);
