import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import { FiscalProductionReadinessService } from '../../domains/store/invoicing/providers/fiscal-production-readiness.service';
import { TaxDeclarationDraftService } from '../../domains/fiscal-operations/services/tax-declaration-draft.service';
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
  '../../../prisma/migrations/20270608143000_fiscal_scope_scheduled_changes/migration.sql',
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
            generator.generateNextNumber({ ...input, organization_id: org.id }),
        } as any,
        {} as any,
      );
      // Las demás puertas tienen sus propios specs.
      for (const gate of ['assertDraftNumberable', 'assertFiscalDocumentEmittable']) {
        jest.spyOn(flow as any, gate).mockResolvedValue(undefined);
      }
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
