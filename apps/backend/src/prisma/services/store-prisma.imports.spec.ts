import * as fs from 'fs';
import * as path from 'path';
import { Pool, PoolClient } from 'pg';
import { Test, TestingModule } from '@nestjs/testing';

import { RequestContextService } from '@common/context/request-context.service';

import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import { StorePrismaService } from './store-prisma.service';
import { nextImportRunNumber } from '../../domains/store/imports/runs/import-run-number';

/**
 * Tablas del importador universal v2 (ODD importador-universal §4, u1-01).
 *
 * Como dueño de una tienda que usa el importador, quiero que mis importaciones,
 * sus archivos, filas, decisiones, rastro de deshacer y caché de mapeos vivan
 * solo en mi tienda, para que nadie de otra tienda pueda verlos ni que un dato
 * de otra importación quede colgado de la mía.
 *
 * Dos niveles:
 * 1. Unitario (siempre corre): las tablas están en `store_scoped_models`
 *    y el FILTRO QUE LLEGA A LA CONSULTA lleva la tienda del contexto.
 * 2. Postgres real (solo con `VENDIX_DESTRUCTIVE_E2E=1` y una base desechable):
 *    vuelve a aplicar las dos migraciones reales encima de la base ya migrada
 *    (idempotencia), y prueba FKs compuestas, únicos, el índice parcial de
 *    fusión de ítems, tamaños de `row_ref`/`group_key`, el enum y el
 *    correlativo por tienda (con el helper de producción). Las filas corren
 *    dentro de UNA transacción que se revierte al final; el esquema aplicado
 *    sí queda (base desechable).
 */
const IMPORT_MODELS = [
  'import_runs',
  'import_sources',
  'import_tables',
  'import_decisions',
  'import_staging_rows',
  'import_run_items',
  'import_run_effects',
  'import_reverts',
  'import_row_outcomes',
  'import_mapping_cache',
  'import_archives',
  'import_archive_entries',
  'import_archive_attachments',
  'import_migrations',
] as const;

async function buildService(): Promise<StorePrismaService> {
  const module: TestingModule = await Test.createTestingModule({
    providers: [StorePrismaService],
  }).compile();
  return module.get<StorePrismaService>(StorePrismaService);
}

describe('StorePrismaService · aislamiento de las tablas del importador universal', () => {
  let service: StorePrismaService;

  beforeEach(async () => {
    service = await buildService();
  });

  afterEach(() => jest.restoreAllMocks());

  /** Devuelve los args con los que la extensión llamó a la consulta real. */
  async function scopedArgs(model: string, operation: string, args: any) {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 2, store_id: 3 } as any);
    const query = jest.fn().mockResolvedValue(null);
    await (service as any).applyStoreScoping(model, operation, args, query);
    return query.mock.calls[0][0];
  }

  it('los modelos están registrados en store_scoped_models', () => {
    const registered: string[] = (service as any).store_scoped_models;
    expect(registered).toEqual(expect.arrayContaining([...IMPORT_MODELS]));
  });

  it.each(IMPORT_MODELS)(
    '%s: un `where: { id }` gana el filtro de la tienda del contexto',
    async (model) => {
      await expect(
        scopedArgs(model, 'findFirst', { where: { id: 41 } }),
      ).resolves.toMatchObject({ where: { id: 41, store_id: 3 } });
      await expect(
        scopedArgs(model, 'findMany', { where: {} }),
      ).resolves.toMatchObject({ where: { store_id: 3 } });
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: create toma la tienda del contexto, nunca la del payload',
    async (model) => {
      const args = await scopedArgs(model, 'create', {
        data: { store_id: 99, organization_id: 2 },
      });
      expect(args.data.store_id).toBe(3);
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: sin tienda en contexto no se consulta (rechaza, nunca devuelve todo)',
    async (model) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 2 } as any);
      const query = jest.fn();
      await expect(
        (service as any).applyStoreScoping(
          model,
          'findFirst',
          { where: { id: 41 } },
          query,
        ),
      ).rejects.toThrow(/store context required/);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: el servicio expone el delegate con scoping',
    (model) => {
      expect((service as any)[model]).toBeDefined();
    },
  );
});

const readMigration = (name: string) =>
  fs.readFileSync(
    path.resolve(__dirname, `../../../prisma/migrations/${name}/migration.sql`),
    'utf8',
  );
/** F0 publicada en develop (#1864): no se edita; la v2 aditiva la lleva a §4.6. */
const F0_MIGRATION_SQL = readMigration('20270303090000_import_gateway_tables');
const TABLES_MIGRATION_SQL = readMigration('20270315090000_import_gateway_tables_v2');
const ENUM_MIGRATION_SQL = readMigration('20270315090100_import_notification_types');

/** `pg` no entiende `?schema=public` del DATABASE_URL de Prisma. */
function pgConnectionString(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('schema');
  return parsed.toString();
}

describeDestructiveE2E('migración v2 de import_* contra Postgres real', () => {
  jest.setTimeout(60_000);

  const tag = `u101-${Date.now()}`;
  let pool: Pool;
  let db: PoolClient;
  let userId: number;
  const storeA = { id: 0, org: 0 };
  const storeB = { id: 0, org: 0 };

  /** Ejecuta en un savepoint y devuelve el SQLSTATE del error (o null). */
  async function sqlState(sql: string, params: unknown[] = []) {
    await db.query('SAVEPOINT probe');
    try {
      await db.query(sql, params);
      await db.query('RELEASE SAVEPOINT probe');
      return null;
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT probe');
      return (error as { code?: string }).code ?? 'unknown';
    }
  }

  async function one<T = any>(sql: string, params: unknown[] = []): Promise<T> {
    const res = await db.query(sql, params);
    return res.rows[0] as T;
  }

  /** Asigna el «#N» con el MISMO helper y SQL que `ImportRunsService`. */
  async function newRun(store: { id: number; org: number }) {
    const number = await nextImportRunNumber(
      {
        $executeRawUnsafe: (sql, ...values) => db.query(sql, values),
        $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) =>
          (await db.query(sql, values)).rows as T,
      },
      store.id,
    );
    return one<{ id: number; public_id: string; number: number }>(
      `INSERT INTO import_runs (store_id, organization_id, user_id, number)
       VALUES ($1, $2, $3, $4) RETURNING id, public_id, number`,
      [store.id, store.org, userId, number],
    );
  }

  async function newSource(
    run: number,
    store: { id: number; org: number },
    extra: { s3_key?: string; split_group_id?: string } = {},
  ) {
    return one<{ id: number }>(
      `INSERT INTO import_sources
         (run_id, store_id, organization_id, sha256, file_name, size_bytes, s3_key, split_group_id)
       VALUES ($1, $2, $3, repeat('a', 64), 'Clientes.xlsx', 10, $4, $5::uuid)
       RETURNING id`,
      [run, store.id, store.org, extra.s3_key ?? null, extra.split_group_id ?? null],
    );
  }

  async function newTable(
    run: number,
    source: number,
    store: { id: number; org: number },
    tableKey = 's1',
  ) {
    return one<{ id: string }>(
      `INSERT INTO import_tables (run_id, store_id, organization_id, source_id, table_key)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [run, store.id, store.org, source, tableKey],
    );
  }

  async function newItem(
    run: number,
    table: string,
    store: { id: number; org: number },
    action: string,
    entityId: number | null = 501,
  ) {
    return one<{ id: string }>(
      `INSERT INTO import_run_items
         (run_id, store_id, organization_id, table_id, entity, entity_id, action)
       VALUES ($1, $2, $3, $4, 'products', $5, $6) RETURNING id`,
      [run, store.id, store.org, table, entityId, action],
    );
  }

  /** Run con fuente y tabla en una tienda: el andamiaje de casi todos los casos. */
  async function scaffold(store: { id: number; org: number }) {
    const run = await newRun(store);
    const source = await newSource(run.id, store);
    const table = await newTable(run.id, source.id, store);
    return { run, source, table };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    pool = new Pool({
      connectionString: pgConnectionString(process.env.DATABASE_URL as string),
    });
    db = await pool.connect();

    // Camino real F0 → v2 → v2: la F0 va primero (orden de `migrate deploy`) y
    // la v2 se aplica DOS veces seguidas; ninguna falla. Sobre una base que ya
    // trae ambas, la F0 se salta sus tablas y la v2 vuelve a dejar la forma final.
    // OJO: este DDL y los valores del enum SÍ quedan en la base (por eso el
    // guard exige una base desechable); solo las filas se revierten.
    await db.query(`BEGIN; ${F0_MIGRATION_SQL}; COMMIT;`);
    for (let pass = 0; pass < 2; pass++) {
      await db.query(`BEGIN; ${TABLES_MIGRATION_SQL}; COMMIT;`);
      await db.query(ENUM_MIGRATION_SQL);
    }

    await db.query('BEGIN');
    for (const [store, label] of [
      [storeA, 'a'],
      [storeB, 'b'],
    ] as const) {
      const org = await one<{ id: number }>(
        `INSERT INTO organizations (name, slug, email)
         VALUES ($1::text, $1::text, $1::text || '@example.com') RETURNING id`,
        [`${tag}-${label}`],
      );
      const st = await one<{ id: number }>(
        `INSERT INTO stores (name, slug, organization_id) VALUES ($1::text, $1::text, $2) RETURNING id`,
        [`${tag}-${label}`, org.id],
      );
      store.id = st.id;
      store.org = org.id;
    }
    const user = await one<{ id: number }>(
      `INSERT INTO users (username, password, first_name, last_name, organization_id)
       VALUES ($1, 'x', 'Imp', 'Test', $2) RETURNING id`,
      [tag, storeA.org],
    );
    userId = user.id;
  });

  afterAll(async () => {
    if (db) {
      await db.query('ROLLBACK');
      db.release();
    }
    if (pool) await pool.end();
  });

  it('crea las nueve tablas con solo FKs ON DELETE RESTRICT', async () => {
    const tables = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [[...IMPORT_MODELS]],
    );
    expect(tables.rows.map((r) => r.tablename).sort()).toEqual(
      [...IMPORT_MODELS].sort(),
    );
    const fks = await db.query(
      `SELECT conname, confdeltype FROM pg_constraint
       WHERE contype = 'f' AND conrelid::regclass::text = ANY($1)`,
      [[...IMPORT_MODELS]],
    );
    expect(fks.rows.length).toBeGreaterThanOrEqual(19);
    expect(fks.rows.filter((r) => r.confdeltype !== 'r')).toEqual([]);
  });

  it('los tres tipos de notificación existen tras aplicar la migración dos veces', async () => {
    const res = await db.query(
      `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'notification_type_enum' AND e.enumlabel LIKE 'import_%'`,
    );
    expect(res.rows.map((r) => r.enumlabel).sort()).toEqual([
      'import_completed',
      'import_needs_review',
      'import_undo_expiring',
    ]);
  });

  it('dos runs de la misma tienda reciben number consecutivos y los de otra tienda empiezan en 1', async () => {
    const a1 = await newRun(storeA);
    const a2 = await newRun(storeA);
    const b1 = await newRun(storeB);
    expect(a1.number).toBe(1);
    expect(a2.number).toBe(2);
    expect(b1.number).toBe(1);
    expect(
      await sqlState(
        `INSERT INTO import_runs (store_id, organization_id, user_id, number)
         VALUES ($1, $2, $3, $4)`,
        [storeA.id, storeA.org, userId, a1.number],
      ),
    ).toBe('23505');
  });

  it('una lectura desde la tienda B no ve el run de la tienda A', async () => {
    const run = await newRun(storeA);
    const service = await buildService();
    // La consulta real recibe el `where` que arma el scoping y lo ejecuta tal cual.
    const query = async (args: { where: { public_id: string; store_id?: number } }) => {
      const res = await db.query(
        `SELECT id FROM import_runs
         WHERE public_id = $1 AND ($2::int IS NULL OR store_id = $2)`,
        [args.where.public_id, args.where.store_id ?? null],
      );
      return res.rows[0] ?? null;
    };
    const readAs = async (store: { id: number; org: number }) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: store.org, store_id: store.id } as any);
      try {
        return await (service as any).applyStoreScoping(
          'import_runs',
          'findFirst',
          { where: { public_id: run.public_id } },
          query,
        );
      } finally {
        jest.restoreAllMocks();
      }
    };
    await expect(readAs(storeB)).resolves.toBeNull();
    await expect(readAs(storeA)).resolves.toEqual({ id: run.id });
  });

  it('una lectura desde la tienda B no ve el run de la tienda A por el cliente Prisma real', async () => {
    // Punta a punta: getter del servicio → extensión de scoping → SQL que genera
    // Prisma. El cliente usa su propia conexión, así que el andamiaje se
    // confirma aparte y se borra por id al final (base desechable).
    const ids = { orgs: [] as number[], stores: [] as number[], user: 0, run: 0 };
    const service = await buildService();
    const readAs = async (store: { id: number; org: number }, publicId: string) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: store.org, store_id: store.id } as any);
      try {
        return await (service as any).import_runs.findFirst({
          where: { public_id: publicId },
          select: { id: true },
        });
      } finally {
        jest.restoreAllMocks();
      }
    };
    try {
      const stores: { id: number; org: number }[] = [];
      for (const label of ['ra', 'rb']) {
        const org = await pool.query(
          `INSERT INTO organizations (name, slug, email)
           VALUES ($1::text, $1::text, $1::text || '@example.com') RETURNING id`,
          [`${tag}-${label}`],
        );
        const st = await pool.query(
          `INSERT INTO stores (name, slug, organization_id) VALUES ($1::text, $1::text, $2) RETURNING id`,
          [`${tag}-${label}`, org.rows[0].id],
        );
        ids.orgs.push(org.rows[0].id);
        ids.stores.push(st.rows[0].id);
        stores.push({ id: st.rows[0].id, org: org.rows[0].id });
      }
      const [a, b] = stores;
      const user = await pool.query(
        `INSERT INTO users (username, password, first_name, last_name, organization_id)
         VALUES ($1, 'x', 'Imp', 'Test', $2) RETURNING id`,
        [`${tag}-r`, a.org],
      );
      ids.user = user.rows[0].id;
      const run = await pool.query(
        `INSERT INTO import_runs (store_id, organization_id, user_id, number)
         VALUES ($1, $2, $3, 1) RETURNING id, public_id`,
        [a.id, a.org, ids.user],
      );
      ids.run = Number(run.rows[0].id);

      await expect(readAs(b, run.rows[0].public_id)).resolves.toBeNull();
      const own = await readAs(a, run.rows[0].public_id);
      expect(Number(own?.id)).toBe(ids.run);
    } finally {
      await (service as any).baseClient.$disconnect();
      if (ids.run) await pool.query('DELETE FROM import_runs WHERE id = $1', [ids.run]);
      if (ids.user) await pool.query('DELETE FROM users WHERE id = $1', [ids.user]);
      if (ids.stores.length) await pool.query('DELETE FROM stores WHERE id = ANY($1)', [ids.stores]);
      if (ids.orgs.length) await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [ids.orgs]);
    }
  });

  it('una hija con el run de otra tienda falla por la FK compuesta (run_id, store_id)', async () => {
    const run = await newRun(storeA);
    expect(
      await sqlState(
        `INSERT INTO import_sources (run_id, store_id, organization_id, sha256, file_name, size_bytes)
         VALUES ($1, $2, $3, repeat('a', 64), 'x.csv', 1)`,
        [run.id, storeB.id, storeB.org],
      ),
    ).toBe('23503');
  });

  it('una decisión, un ítem o una fila del run A colgados de una tabla del run B fallan', async () => {
    const a = await scaffold(storeA);
    const b = await scaffold(storeA);
    expect(
      await sqlState(
        `INSERT INTO import_decisions (run_id, store_id, organization_id, table_id, kind, impact)
         VALUES ($1, $2, $3, $4, 'movement', 'high')`,
        [a.run.id, storeA.id, storeA.org, b.table.id],
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
         VALUES ($1, $2, $3, $4, 'products', 1, 'created')`,
        [a.run.id, storeA.id, storeA.org, b.table.id],
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status)
         VALUES ($1, $2, $3, $4, 'r', 1, 'create', 'valid')`,
        [a.run.id, storeA.id, storeA.org, b.table.id],
      ),
    ).toBe('23503');
    expect(
      await sqlState(
        `INSERT INTO import_tables (run_id, store_id, organization_id, source_id, table_key)
         VALUES ($1, $2, $3, $4, 's9')`,
        [a.run.id, storeA.id, storeA.org, b.source.id],
      ),
    ).toBe('23503');
    // Decisión del run (sin tabla): MATCH SIMPLE deja pasar el NULL.
    expect(
      await sqlState(
        `INSERT INTO import_decisions (run_id, store_id, organization_id, kind, impact)
         VALUES ($1, $2, $3, 'ai_consent', 'low')`,
        [a.run.id, storeA.id, storeA.org],
      ),
    ).toBeNull();
  });

  it('un efecto con item_id de otro run y un ítem con revert_id de otro run fallan', async () => {
    const a = await scaffold(storeA);
    const b = await scaffold(storeA);
    const itemB = await newItem(b.run.id, b.table.id, storeA, 'created');
    expect(
      await sqlState(
        `INSERT INTO import_run_effects (run_id, store_id, organization_id, item_id, kind, ref_table)
         VALUES ($1, $2, $3, $4, 'inventory_movement', 'inventory_movements')`,
        [a.run.id, storeA.id, storeA.org, itemB.id],
      ),
    ).toBe('23503');
    const revertB = await one<{ id: number }>(
      `INSERT INTO import_reverts (run_id, store_id, organization_id, user_id, scope)
       VALUES ($1, $2, $3, $4, 'all') RETURNING id`,
      [b.run.id, storeA.id, storeA.org, userId],
    );
    expect(
      await sqlState(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action, revert_id)
         VALUES ($1, $2, $3, $4, 'products', 9, 'created', $5)`,
        [a.run.id, storeA.id, storeA.org, a.table.id, revertB.id],
      ),
    ).toBe('23503');
  });

  it('dos ítems created/updated de la misma entidad en el mismo run violan el índice parcial', async () => {
    const a = await scaffold(storeA);
    await newItem(a.run.id, a.table.id, storeA, 'created', 777);
    expect(
      await sqlState(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
         VALUES ($1, $2, $3, $4, 'products', 777, 'updated')`,
        [a.run.id, storeA.id, storeA.org, a.table.id],
      ),
    ).toBe('23505');
    // Otra acción (price_set) sobre la misma entidad sí entra; repetida, no.
    await newItem(a.run.id, a.table.id, storeA, 'price_set', 777);
    expect(
      await sqlState(
        `INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
         VALUES ($1, $2, $3, $4, 'products', 777, 'price_set')`,
        [a.run.id, storeA.id, storeA.org, a.table.id],
      ),
    ).toBe('23505');
    // La misma entidad en otro run no choca.
    const b = await scaffold(storeA);
    await expect(newItem(b.run.id, b.table.id, storeA, 'created', 777)).resolves.toBeDefined();
    // entity_id NULL mientras se escribe un asiento histórico (§6.1).
    await expect(newItem(a.run.id, a.table.id, storeA, 'posted', null)).resolves.toBeDefined();
  });

  it('row_ref y group_key de 120 caracteres entran y de 121 fallan, cada columna por separado', async () => {
    const a = await scaffold(storeA);
    const short = 'k';
    const staging = (rowRef: string, groupKey: string, row: number) =>
      sqlState(
        `INSERT INTO import_staging_rows
           (run_id, store_id, organization_id, table_id, row_ref, group_key, row_number, action, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'create', 'valid')`,
        [a.run.id, storeA.id, storeA.org, a.table.id, rowRef, groupKey, row],
      );
    expect(await staging('r'.repeat(120), 'g'.repeat(120), 1)).toBeNull();
    expect(await staging('r'.repeat(121), short, 2)).toBe('22001');
    expect(await staging(short, 'g'.repeat(121), 3)).toBe('22001');

    const item = (rowRef: string, groupKey: string, entityId: number) =>
      sqlState(
        `INSERT INTO import_run_items
           (run_id, store_id, organization_id, table_id, entity, entity_id, action, row_ref, group_key)
         VALUES ($1, $2, $3, $4, 'products', $5, 'created', $6, $7)`,
        [a.run.id, storeA.id, storeA.org, a.table.id, entityId, rowRef, groupKey],
      );
    expect(await item('r'.repeat(120), 'g'.repeat(120), 9001)).toBeNull();
    expect(await item('r'.repeat(121), short, 9002)).toBe('22001');
    expect(await item(short, 'g'.repeat(121), 9003)).toBe('22001');
  });

  it('insertar dos veces la fila (table_id, 7) o la tabla (run_id, source_id, Hoja1) viola su único', async () => {
    const a = await scaffold(storeA);
    const row = () =>
      sqlState(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status)
         VALUES ($1, $2, $3, $4, 'x', 7, 'create', 'valid')`,
        [a.run.id, storeA.id, storeA.org, a.table.id],
      );
    expect(await row()).toBeNull();
    expect(await row()).toBe('23505');
    await newTable(a.run.id, a.source.id, storeA, 'Hoja1');
    expect(
      await sqlState(
        `INSERT INTO import_tables (run_id, store_id, organization_id, source_id, table_key)
         VALUES ($1, $2, $3, $4, 'Hoja1')`,
        [a.run.id, storeA.id, storeA.org, a.source.id],
      ),
    ).toBe('23505');
  });

  it('dos fuentes hermanas con la misma s3_key y el mismo split_group_id en runs distintos se insertan', async () => {
    const group = (await one<{ g: string }>('SELECT gen_random_uuid() AS g')).g;
    const key = `imports/${storeA.org}/${storeA.id}/${tag}/original.xlsx`;
    const r1 = await newRun(storeA);
    const r2 = await newRun(storeA);
    await newSource(r1.id, storeA, { s3_key: key, split_group_id: group });
    await expect(
      newSource(r2.id, storeA, { s3_key: key, split_group_id: group }),
    ).resolves.toBeDefined();
    const count = await one<{ n: string }>(
      'SELECT count(*) AS n FROM import_sources WHERE s3_key = $1 AND split_group_id = $2',
      [key, group],
    );
    expect(Number(count.n)).toBe(2);
  });

  it('borrar un run con hijas falla (RESTRICT, nunca CASCADE)', async () => {
    const a = await scaffold(storeA);
    expect(await sqlState('DELETE FROM import_runs WHERE id = $1', [a.run.id])).toBe(
      '23503',
    );
  });

  /**
   * Corre `fn` en un esquema propio y vacío (savepoint revertido al final): la F0
   * y la v2 crean ahí sus tablas, como en una base que solo traía la F0. Las FKs
   * de la F0/v2 se saltan (su nombre ya existe en `public`); lo que se prueba es
   * la conversión de columnas y datos.
   */
  async function inF0Schema(fn: () => Promise<void>) {
    const schema = `u101_f0_${Date.now()}`;
    await db.query('SAVEPOINT f0_schema');
    try {
      await db.query(`CREATE SCHEMA "${schema}"`);
      await db.query(`SELECT set_config('search_path', $1, true)`, [
        `"${schema}", public`,
      ]);
      await db.query(F0_MIGRATION_SQL);
      await fn();
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT f0_schema');
    }
  }

  it('sobre una base con runs F0 la v2 aplica dos veces, numera por tienda y conserva los datos', async () => {
    await inF0Schema(async () => {
      await db.query(
        `INSERT INTO import_runs (store_id, organization_id, user_id, created_at) VALUES
           ($1, $2, $5, now() - interval '2 days'),
           ($3, $4, $5, now() - interval '1 day'),
           ($1, $2, $5, now())`,
        [storeA.id, storeA.org, storeB.id, storeB.org, userId],
      );
      const runA = await one<{ id: number }>(
        `SELECT id FROM import_runs WHERE store_id = $1 ORDER BY created_at LIMIT 1`,
        [storeA.id],
      );
      await db.query(
        `INSERT INTO import_sources
           (run_id, store_id, organization_id, s3_key, sha256, file_name, size_bytes, detected_type)
         VALUES ($1, $2, $3, 'imports/f0.xlsx', repeat('a', 64), 'f0.xlsx', 10, 'sheet')`,
        [runA.id, storeA.id, storeA.org],
      );

      await db.query(TABLES_MIGRATION_SQL);
      await db.query(TABLES_MIGRATION_SQL);

      const runs = await db.query(
        `SELECT store_id, number, origin FROM import_runs ORDER BY created_at`,
      );
      expect(runs.rows).toEqual([
        { store_id: storeA.id, number: 1, origin: 'ui' },
        { store_id: storeB.id, number: 1, origin: 'ui' },
        { store_id: storeA.id, number: 2, origin: 'ui' },
      ]);
      const source = await one(
        `SELECT format_class, s3_key, storage_status FROM import_sources`,
      );
      expect(source).toEqual({
        format_class: 'sheet',
        s3_key: 'imports/f0.xlsx',
        storage_status: 'pending_upload',
      });
      const nullable = await one<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'import_runs'
           AND column_name = 'number'`,
      );
      expect(nullable.is_nullable).toBe('NO');
    });
  });

  it('con filas F0 en import_staging_rows la v2 aborta sin aplicar nada', async () => {
    await inF0Schema(async () => {
      const run = await one<{ id: number }>(
        `INSERT INTO import_runs (store_id, organization_id, user_id)
         VALUES ($1, $2, $3) RETURNING id`,
        [storeA.id, storeA.org, userId],
      );
      await db.query(
        `INSERT INTO import_staging_rows
           (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status)
         VALUES ($1, $2, $3, 'hoja1', 'r1', 1, 'create', 'valid')`,
        [run.id, storeA.id, storeA.org],
      );

      expect(await sqlState(TABLES_MIGRATION_SQL)).toBe('P0001');

      const added = await one<{ n: string }>(
        `SELECT count(*) AS n FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'import_runs'
           AND column_name = 'number'`,
      );
      expect(Number(added.n)).toBe(0);
      const rows = await one<{ n: string }>(`SELECT count(*) AS n FROM import_staging_rows`);
      expect(Number(rows.n)).toBe(1);
    });
  });
});
