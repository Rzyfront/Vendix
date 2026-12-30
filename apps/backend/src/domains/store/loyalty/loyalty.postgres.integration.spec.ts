import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { hideLoyaltyPermissions } from './settings/loyalty-platform';
import { isLoyaltyOpen, LoyaltySettingsService } from './settings/loyalty-settings.service';

const MIGRATIONS = join(__dirname, '../../../../prisma/migrations');
const NAMES = readdirSync(MIGRATIONS)
  .filter((name) => /^\d+_(loyalty_|refunds_created_at)/.test(name))
  .sort();

const OURS = `(rel.relname LIKE 'loyalty_%' OR rel.relname IN ('store_loyalty_settings', 'coupons', 'crm_campaigns', 'refunds'))`;

/** Lo que la base tiene hoy de fidelidad, para comparar esquema y migraciones. */
async function catalog(db: Client) {
  const list = async (sql: string) =>
    (await db.query<{ line: string }>(sql)).rows.map((row) => row.line).sort();
  return {
    columns: await list(`
      SELECT concat_ws(' ', rel.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) AS line
        FROM pg_attribute a
        JOIN pg_class rel ON rel.oid = a.attrelid AND rel.relkind = 'r'
        JOIN pg_namespace n ON n.oid = rel.relnamespace AND n.nspname = 'public'
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attnum > 0 AND NOT a.attisdropped AND ${OURS}`),
    keys: await list(`
      SELECT concat_ws(' ', rel.relname, c.conname, pg_get_constraintdef(c.oid)) AS line
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
       WHERE c.contype IN ('p', 'f') AND ${OURS}`),
    indexes: await list(`
      SELECT pg_get_indexdef(i.indexrelid) AS line
        FROM pg_index i
        JOIN pg_class rel ON rel.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = rel.relnamespace AND n.nspname = 'public'
       WHERE i.indisvalid AND ${OURS}`),
  };
}

/**
 * QUI-1492 — el CI arma su base desde el esquema: aquí se quita lo de fidelidad y se
 * vuelve a crear con las migraciones de verdad, dos veces.
 */
describeDestructiveE2E('Tarjeta de fidelidad contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(60_000);
  const run = Date.now();
  let db: Client;
  let fromSchema: Awaited<ReturnType<typeof catalog>>;
  const global = new GlobalPrismaService();
  const store = new StorePrismaService();
  const organization = new OrganizationPrismaService();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const settings = new LoyaltySettingsService(global, audit as never);
  const tenant = {} as Record<'a' | 'b' | 'other', { organization_id: number; store_id: number }>;
  let programId: number;

  const as = <T>(who: { organization_id: number; store_id?: number }, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { ...who, is_super_admin: false, is_owner: true, permissions: [] } as never,
      // Prisma consulta al esperar la promesa: hay que hacerlo dentro del contexto.
      async () => await fn(),
    );

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    fromSchema = await catalog(db);
    const tables = await db.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables
        WHERE schemaname = 'public' AND (tablename LIKE 'loyalty_%' OR tablename = 'store_loyalty_settings')`,
    );
    await db.query(`DROP TABLE ${tables.rows.map((t) => `"${t.name}"`).join(', ')} CASCADE`);
    await db.query('ALTER TABLE coupons DROP COLUMN loyalty_reward_id, DROP COLUMN max_units');
    await db.query('ALTER TABLE crm_campaigns DROP COLUMN loyalty_program_id');
    await db.query('DROP INDEX refunds_created_at_idx');
    await db.query(
      `INSERT INTO roles (name, is_system_role) SELECT 'cashier', TRUE
        WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = 'cashier' AND organization_id IS NULL)`,
    );

    for (const round of [1, 2]) {
      for (const name of NAMES) {
        const sql = readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8');
        await db.query(sql).catch((error: Error) => {
          throw new Error(`${name}, vuelta ${round}: ${error.message}`);
        });
      }
    }

    const org = async (key: string) =>
      (
        await global.organizations.create({
          data: { name: `Loyalty ${key}`, slug: `loy-${key}-${run}`, email: `loy-${key}-${run}@example.com` },
        })
      ).id;
    const shop = async (key: string, organization_id: number) => ({
      organization_id,
      store_id: (
        await global.stores.create({
          data: { name: `Loyalty ${key}`, slug: `loy-${key}-${run}`, organization_id, industries: ['retail'] },
        })
      ).id,
    });
    const [one, two] = [await org('uno'), await org('dos')];
    tenant.a = await shop('a', one);
    tenant.b = await shop('b', one);
    tenant.other = await shop('c', two);

    const { organization_id, store_id } = tenant.a;
    const customer = await global.users.create({
      data: {
        organization_id, email: `loy-${run}@example.com`, username: `loy-${run}`, password: 'x',
        first_name: 'Cliente', last_name: 'Prueba',
      },
    });
    const program = await global.loyalty_programs.create({
      data: { organization_id, owner_store_id: store_id, name: 'Prueba', stores: { create: { store_id } } },
    });
    programId = program.id;
    const version = await global.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', stamps_required: 8,
        reward_type: 'percent', reward_value: 10, claim_days: 30,
      },
    });
    const account = await global.loyalty_accounts.create({
      data: {
        organization_id, program_id: program.id, customer_id: customer.id,
        cycle_version_id: version.id, enrolled_store_id: store_id,
      },
    });
    await global.loyalty_cards.create({
      data: {
        account_id: account.id, token_hash: 'a'.repeat(64), token_enc: 'x', scan_code: `VXF${run}`,
        created_via: 'pos',
      },
    });
    const reward = await global.loyalty_rewards.create({
      data: {
        organization_id, account_id: account.id, program_version_id: version.id, cycle_no: 1,
        source: 'cycle', earned_store_id: store_id, reward_type: 'percent', reward_value: 10,
      },
    });
    await global.loyalty_ledger.create({
      data: {
        organization_id, store_id, account_id: account.id, cycle_no: 1, kind: 'purchase', stamps: 1,
        source_type: 'order', source_id: 1, reward_id: reward.id, idempotency_key: `order:1:${run}`,
      },
    });
    await global.loyalty_evaluations.create({
      data: { source_type: 'order', source_id: 1, store_id, account_id: account.id, status: 'done' },
    });
    await global.store_loyalty_settings.create({ data: { store_id } });
  });

  afterAll(async () => {
    await db.end();
    await Promise.all([global.$disconnect(), store.$disconnect(), organization.$disconnect()]);
  });

  it('las migraciones, corridas dos veces, dejan lo mismo que el esquema', async () => {
    expect(NAMES).toHaveLength(15);
    const migrated = await catalog(db);
    expect(migrated.columns).toEqual(fromSchema.columns);
    expect(migrated.keys).toEqual(fromSchema.keys);
    // Las migraciones agregan los índices parciales, que Prisma no modela.
    expect(migrated.indexes).toEqual(expect.arrayContaining(fromSchema.indexes));
    const extra = migrated.indexes.filter((line) => !fromSchema.indexes.includes(line));
    expect(extra.map((line) => /INDEX (\S+)/.exec(line)![1])).toEqual(
      expect.arrayContaining([
        'coupons_store_loyalty_reward_uq',
        'loyalty_accounts_program_phone_uq',
        'loyalty_ledger_source_uq',
        'loyalty_passes_pending_idx',
        'loyalty_program_stores_active_store_uq',
        'loyalty_rewards_account_cycle_uq',
        'loyalty_wallet_issuers_active_platform_uq',
      ]),
    );
  });

  it('ninguna llave borra en cascada y todas quedaron validadas', async () => {
    const { rows } = await db.query(
      `SELECT c.conname, c.confdeltype, c.convalidated FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         LEFT JOIN pg_class target ON target.oid = c.confrelid
        WHERE (${OURS} OR target.relname LIKE 'loyalty_%')
          AND (rel.relname LIKE '%loyalty%' OR c.conname LIKE '%loyalty%' OR c.conname = 'coupons_max_units_check')`,
    );
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.filter((row) => row.confdeltype === 'c' || !row.convalidated)).toEqual([]);
  });

  it('la migración de permisos los concede y no los repite', async () => {
    const { rows } = await db.query(
      `SELECT p.name FROM role_permissions rp
         JOIN roles r ON r.id = rp.role_id AND r.name = 'cashier' AND r.organization_id IS NULL
         JOIN permissions p ON p.id = rp.permission_id
        WHERE p.name LIKE 'store:loyalty:%' ORDER BY p.name`,
    );
    expect(rows.map((row) => row.name)).toEqual([
      'store:loyalty:enroll', 'store:loyalty:read', 'store:loyalty:redeem',
    ]);
  });

  it.each([
    'UPDATE loyalty_ledger SET stamps = 5',
    'UPDATE loyalty_ledger SET actor_user_id = NULL',
    'DELETE FROM loyalty_ledger',
    'TRUNCATE loyalty_ledger CASCADE',
  ])('el libro rechaza desde la base: %s', async (sql) => {
    await expect(db.query(sql)).rejects.toThrow(/append-only/);
    expect((await db.query('SELECT stamps FROM loyalty_ledger')).rows).toEqual([{ stamps: 1 }]);
  });

  it('la base rechaza un segundo premio del ciclo, la misma venta dos veces y reglas imposibles', async () => {
    const reward = await db.query('SELECT * FROM loyalty_rewards LIMIT 1');
    const { organization_id, account_id, program_version_id, earned_store_id } = reward.rows[0];
    await expect(
      db.query(
        `INSERT INTO loyalty_rewards (organization_id, account_id, program_version_id, cycle_no, source, earned_store_id, reward_type)
         VALUES ($1, $2, $3, 1, 'cycle', $4, 'fixed')`,
        [organization_id, account_id, program_version_id, earned_store_id],
      ),
    ).rejects.toThrow('loyalty_rewards_account_cycle_uq');
    await expect(
      db.query(
        `INSERT INTO loyalty_ledger (account_id, organization_id, store_id, cycle_no, kind, stamps, source_type, source_id, idempotency_key)
         VALUES ($1, $2, $3, 1, 'purchase', 1, 'order', 1, 'otra')`,
        [account_id, organization_id, earned_store_id],
      ),
    ).rejects.toThrow('loyalty_ledger_source_uq');
    for (const [column, value] of [['stamps_required', 2], ['welcome_stamps', 4], ['claim_days', 366]]) {
      await expect(
        db.query(`UPDATE loyalty_program_versions SET ${column} = ${value}`),
      ).rejects.toThrow(`loyalty_program_versions_${column}_check`);
    }
  });

  const SHARED = [
    'loyalty_programs', 'loyalty_program_versions', 'loyalty_accounts', 'loyalty_cards', 'loyalty_rewards',
  ] as const;
  const OWN = [
    'store_loyalty_settings', 'loyalty_program_stores', 'loyalty_ledger', 'loyalty_evaluations',
  ] as const;

  it.each([...SHARED, ...OWN])('%s: solo lo lee su tienda', async (model) => {
    const count = (who: keyof typeof tenant) => as(tenant[who], () => (store as any)[model].count());
    expect(await count('a')).toBe(1);
    expect(await count('b')).toBe(0);
    expect(await count('other')).toBe(0);
    const inOrg = (who: keyof typeof tenant) =>
      as({ organization_id: tenant[who].organization_id }, () => (organization as any)[model].count());
    expect(await inOrg('a')).toBe(1);
    expect(await inOrg('other')).toBe(0);
  });

  it('por número tampoco se lee ni se cambia desde otra tienda, y sin tienda se niega', async () => {
    const { id } = await global.loyalty_rewards.findFirstOrThrow();
    for (const who of [tenant.b, tenant.other]) {
      expect(await as(who, () => store.loyalty_rewards.findUnique({ where: { id } }))).toBeNull();
      const changed = await as(who, () =>
        store.loyalty_rewards.updateMany({ where: { id }, data: { status: 'used' } }),
      );
      expect(changed).toEqual({ count: 0 });
    }
    await expect(
      as({ organization_id: tenant.a.organization_id }, () => store.loyalty_programs.findMany()),
    ).rejects.toThrow('store context required');
  });

  it('una sede que entra al programa ve sus tarjetas, no el libro de la otra; al salir deja de verlas', async () => {
    const key = { program_id: programId, store_id: tenant.b.store_id };
    await global.loyalty_program_stores.create({ data: key });
    expect(await as(tenant.b, () => store.loyalty_accounts.count())).toBe(1);
    expect(await as(tenant.b, () => store.loyalty_ledger.count())).toBe(0);
    await global.loyalty_program_stores.update({
      where: { program_id_store_id: key },
      data: { active: false },
    });
    expect(await as(tenant.b, () => store.loyalty_accounts.count())).toBe(0);
  });

  it('cupones y campañas responden sin los datos nuevos, y quien los pide los recibe', async () => {
    const { store_id } = tenant.a;
    const { id } = await global.coupons.create({
      data: {
        store_id, code: `C${run}`, name: 'Cupón', discount_type: 'PERCENTAGE', discount_value: 5,
        valid_from: new Date(), valid_until: new Date(Date.now() + 86_400_000),
      },
    });
    await global.crm_campaigns.create({ data: { store_id, name: 'Campaña', channel: 'email', coupon_id: id } });
    const coupon: any = await as(tenant.a, () => store.coupons.findFirst({ where: { id }, include: { crm_campaigns: true } }));
    expect(coupon.code).toBe(`C${run}`);
    expect(JSON.stringify(coupon)).not.toMatch(/loyalty|max_units/);
    expect(
      await as(tenant.a, () =>
        store.coupons.findFirst({ where: { id }, select: { loyalty_reward_id: true, max_units: true } }),
      ),
    ).toEqual({ loyalty_reward_id: null, max_units: null });
  });

  it('sin fila está apagada; encenderla en Vendix no alcanza sin tienda permitida', async () => {
    const { store_id } = tenant.a;
    const owner = { ...tenant.a, user_id: 1 };
    const open = async () => isLoyaltyOpen(await settings.switches(store_id));
    expect(await settings.switches(store_id)).toEqual({
      platform_enabled: false, allowed: false, enabled: false, blocked: false,
    });
    expect(await hideLoyaltyPermissions(global)).toEqual({ NOT: { name: { startsWith: 'store:loyalty:' } } });
    await expect(settings.setEnabled(owner, true)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });

    await settings.updatePlatform({ enabled: true }, null);
    expect(await hideLoyaltyPermissions(global)).toEqual({});
    await expect(settings.setEnabled(owner, true)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });

    await settings.setAllowed(store_id, true, null);
    await settings.setEnabled(owner, true);
    expect(await open()).toBe(true);
    expect(isLoyaltyOpen(await settings.switches(tenant.b.store_id))).toBe(false);

    await settings.updatePlatform({ enabled: false }, null);
    expect(await open()).toBe(false);
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
    expect(await open()).toBe(true);
    expect(await hideLoyaltyPermissions(global, store_id)).toEqual({});
    await settings.setAllowed(store_id, false, null);
    expect(await open()).toBe(false);
    // Ofrecida a todas, pero bloqueada en esta: sus roles no la nombran.
    expect(await hideLoyaltyPermissions(global, store_id)).toEqual({ NOT: { name: { startsWith: 'store:loyalty:' } } });
    expect(await hideLoyaltyPermissions(global, tenant.b.store_id)).toEqual({});
    await settings.updatePlatform({ enabled: false, all_stores: false }, null);
  });

  it('dos personas a la vez no se pisan los interruptores', async () => {
    const stores = [tenant.a, tenant.b, tenant.other].map((t) => t.store_id);
    await Promise.all([
      ...stores.map((id) => settings.setAllowed(id, true, null)),
      settings.updatePlatform({ google: true }, null),
    ]);
    const platform = await settings.platform();
    expect(platform.stores.sort((x, y) => x - y)).toEqual([...stores].sort((x, y) => x - y));
    expect(platform).toMatchObject({ enabled: false, all_stores: false, google: true });
  });
});
