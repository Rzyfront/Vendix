import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { OrgLocationsService } from '../../domains/organization/inventory/locations/org-locations.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import {
  OPERATING_SCOPE_TX_LIMITS,
  OperatingScopeMigrationService,
} from './operating-scope-migration.service';

/**
 * QUI-1269 — como administrador, quiero que el cambio de modo operativo termine
 * o me diga que el sistema está ocupado, sin dejar nada a medias.
 *
 * Lo que una base simulada no demuestra: que PostgreSQL corta la espera y la
 * consulta larga, y que el trigger de periodos cerrados no frena el cambio. El
 * esquema de CI sale de `migrate diff`, sin triggers: se instala aquí desde sus
 * migraciones y se quita al final.
 */
const migration = (name: string) =>
  readFileSync(
    join(__dirname, '../../../prisma/migrations', name, 'migration.sql'),
    'utf8',
  );
const GUARD_TRIGGER = 'trg_block_closed_fiscal_period_entries';

function guardTriggerSql(): string {
  const sql = migration(
    '20260702100008_add_fiscal_period_closed_guard_trigger',
  );
  const start = sql.indexOf(`CREATE TRIGGER ${GUARD_TRIGGER}`);
  const end = sql.indexOf(';', start);
  if (start < 0 || end < 0) {
    throw new Error('No se encontró el trigger en la migración');
  }
  return sql.slice(start, end + 1);
}

describeDestructiveE2E(
  'Cambio de modo operativo contra Postgres real (QUI-1269)',
  () => {
    jest.setTimeout(60_000);
    const prisma = new GlobalPrismaService();
    const db = prisma.withoutScope();
    const run = Date.now();
    const limits = { ...OPERATING_SCOPE_TX_LIMITS };
    const service = new OperatingScopeMigrationService(
      prisma,
      { invalidateScopeCache: jest.fn() } as any,
      { getFiscalScope: async () => 'STORE' } as any,
      { log: jest.fn() } as any,
      new OrgLocationsService({} as any, prisma, {} as any),
    );
    let pool: Pool;
    let sequence = 0;

    /** Organización consolidada, con un asiento en periodo abierto y otro en cerrado. */
    async function createOrganization() {
      sequence += 1;
      const key = `modo-${run}-${sequence}`;
      const org = await db.organizations.create({
        data: {
          name: key,
          slug: key,
          email: `${key}@example.com`,
          account_type: 'MULTI_STORE_ORG',
          operating_scope: 'ORGANIZATION',
        },
      });
      await db.stores.create({
        data: { name: key, slug: key, organization_id: org.id },
      });
      const user = await db.users.create({
        data: {
          organization_id: org.id,
          username: key,
          password: 'x',
          first_name: 'Prueba',
          last_name: 'QUI-1269',
        },
      });
      await db.inventory_locations.create({
        data: {
          organization_id: org.id,
          name: 'Bodega Central',
          code: key,
          type: 'warehouse',
          is_central_warehouse: true,
          is_active: true,
        },
      });
      const createEntry = async (name: string) => {
        const period = await db.fiscal_periods.create({
          data: {
            organization_id: org.id,
            name,
            start_date: new Date('2026-01-01'),
            end_date: new Date('2026-01-31'),
          },
        });
        const entry = await db.accounting_entries.create({
          data: {
            organization_id: org.id,
            entry_number: `${key}-${name}`,
            fiscal_period_id: period.id,
            entry_date: new Date('2026-01-15'),
          },
        });
        return { periodId: period.id, entryId: entry.id };
      };
      const open = await createEntry('abierto');
      const closed = await createEntry('cerrado');
      await db.fiscal_periods.update({
        where: { id: closed.periodId },
        data: { status: 'closed' },
      });
      return {
        id: org.id,
        userId: user.id,
        openEntryId: open.entryId,
        closedEntryId: closed.entryId,
      };
    }

    /** Todo lo que el cambio a Por tienda escribe. */
    async function snapshot(organization_id: number) {
      const where = { organization_id };
      const [org, warehouse, entities, flagged, audits] = await Promise.all([
        db.organizations.findUniqueOrThrow({ where: { id: organization_id } }),
        db.inventory_locations.findFirstOrThrow({
          where: { ...where, is_central_warehouse: true },
        }),
        db.accounting_entities.count({ where }),
        db.accounting_entries.findMany({
          where: { ...where, is_historical_consolidated: true },
          select: { id: true },
        }),
        db.operating_scope_audit_log.count({ where }),
      ]);
      return {
        scope: org.operating_scope,
        warehouseActive: warehouse.is_active,
        entities,
        flagged: flagged.map((entry) => entry.id),
        audits,
      };
    }
    const UNTOUCHED = {
      scope: 'ORGANIZATION',
      warehouseActive: true,
      entities: 0,
      flagged: [],
      audits: 0,
    };

    beforeAll(async () => {
      assertDisposableDatabase();
      pool = new Pool({ connectionString: process.env.DATABASE_URL });
      await pool.query(
        migration('20260702100010_fix_fiscal_period_guard_delete_return'),
      );
      await pool.query(
        `DROP TRIGGER IF EXISTS ${GUARD_TRIGGER} ON accounting_entries`,
      );
      await pool.query(guardTriggerSql());
    });

    afterEach(() => {
      Object.assign(OPERATING_SCOPE_TX_LIMITS, limits);
    });

    afterAll(async () => {
      await pool?.query(
        `DROP TRIGGER IF EXISTS ${GUARD_TRIGGER} ON accounting_entries`,
      );
      await pool?.end();
      await prisma.$disconnect();
    });

    it('termina con un asiento en periodo cerrado: marca el abierto y no toca el cerrado', async () => {
      const org = await createOrganization();
      await expect(
        db.accounting_entries.update({
          where: { id: org.closedEntryId },
          data: { is_historical_consolidated: true },
        }),
      ).rejects.toThrow('fiscal_period_closed');

      await service.applyChange(org.id, 'STORE', org.userId);

      expect(await snapshot(org.id)).toEqual({
        scope: 'STORE',
        warehouseActive: false,
        entities: 1,
        flagged: [org.openEntryId],
        audits: 1,
      });
    });

    it('si otra sesión tiene la organización, corta la espera sin cambiar nada y el reintento funciona', async () => {
      const org = await createOrganization();
      OPERATING_SCOPE_TX_LIMITS.lockTimeout = 500;
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(
          'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
          [org.id],
        );
        const started = Date.now();
        await expect(
          service.applyChange(org.id, 'STORE', org.userId),
        ).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001' });
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
      expect(await snapshot(org.id)).toEqual(UNTOUCHED);

      await service.applyChange(org.id, 'STORE', org.userId);
      expect((await snapshot(org.id)).scope).toBe('STORE');
    });

    it('si la marca de asientos se alarga, la corta a mitad, revierte todo y suelta la organización', async () => {
      const org = await createOrganization();
      // Plazo total de 4 s: los asientos disponen de 2 s y tardarían 20 s.
      OPERATING_SCOPE_TX_LIMITS.timeout = 4_000;
      await pool.query(`
        CREATE OR REPLACE FUNCTION qui_1269_slow_entry() RETURNS TRIGGER AS $$
        BEGIN
          PERFORM pg_sleep(20);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER qui_1269_slow_entry BEFORE UPDATE ON accounting_entries
          FOR EACH ROW EXECUTE FUNCTION qui_1269_slow_entry();
      `);
      try {
        const started = Date.now();
        await expect(
          service.applyChange(org.id, 'STORE', org.userId),
        ).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001' });
        expect(Date.now() - started).toBeLessThan(10_000);
        // La fila quedó libre: NOWAIT falla si alguien la tiene.
        await pool.query(
          'SELECT id FROM organizations WHERE id = $1 FOR UPDATE NOWAIT',
          [org.id],
        );
        expect(await snapshot(org.id)).toEqual(UNTOUCHED);
      } finally {
        await pool.query(`
          DROP TRIGGER IF EXISTS qui_1269_slow_entry ON accounting_entries;
          DROP FUNCTION IF EXISTS qui_1269_slow_entry();
        `);
      }
    });
  },
);
