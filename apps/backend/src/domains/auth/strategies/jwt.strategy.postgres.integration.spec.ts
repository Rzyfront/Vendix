import { Client } from 'pg';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { loadActiveUserRoles } from '../../../common/utils/user-store-permissions.util';
import { loadStoreIndustries } from '../../../common/access/session-store-industries';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { JwtPayload, JwtStrategy } from './jwt.strategy';

/**
 * QUI-1396 — como persona que atiende con Vendix, quiero que cada pantalla
 * responda rápido sin que cambie lo que puedo hacer.
 *
 * Compara, campo por campo, la sesión que armaba el código anterior con la de
 * ahora, y comprueba que quitar un permiso o cerrar la sesión vale enseguida.
 */
describeDestructiveE2E('Sesión de cada petición contra Postgres real (QUI-1396)', () => {
  jest.setTimeout(60_000);
  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const strategy = new JwtStrategy({ get: () => 'x'.repeat(40) } as never, prisma);
  const run = Date.now();
  let organizationId: number;
  let storeA: number;
  let storeB: number;
  let bigRole: number;
  let cashierRole: number;

  /** Lo que devolvía `validate` antes del cambio, con las filas completas. */
  async function previousSession(payload: JwtPayload) {
    const user = await db.users.findUniqueOrThrow({ where: { id: payload.sub } });
    const userRoles = await loadActiveUserRoles(prisma, user.id, payload.store_id ?? null);
    const stores = payload.store_id
      ? await db.stores.findUnique({
          where: { id: payload.store_id },
          select: { id: true, name: true, slug: true, logo_url: true, store_type: true },
        })
      : null;
    return {
      id: user.id,
      email: user.email,
      first_name: user.first_name,
      last_name: user.last_name,
      fullName: `${user.first_name} ${user.last_name}`,
      organization_id: payload.organization_id,
      store_id: payload.store_id || null,
      app_type: payload.app_type,
      session_key: payload.sid ?? null,
      stores,
      user_roles: userRoles,
      roles: userRoles.map((ur) => ur.roles?.name || ''),
      permissions: userRoles.flatMap(
        (ur) =>
          ur.roles?.role_permissions?.map((rp) => ({
            name: rp.permissions?.name || '',
            path: rp.permissions?.path || '',
            method: rp.permissions?.method || '',
            status: rp.permissions?.status || '',
          })) || [],
      ),
    };
  }

  const byId = <T extends { id: number }>(rows: T[]) => [...rows].sort((a, b) => a.id - b.id);
  const byName = <T extends { name: string }>(rows: T[]) =>
    [...rows].sort((a, b) => a.name.localeCompare(b.name));

  async function person(name: string, assignments: Array<{ role_id: number | null; store_id: number | null }>) {
    const user = await db.users.create({
      data: {
        username: `${name}-${run}`,
        email: `${name}-${run}@example.test`,
        password: 'hash-that-must-not-travel',
        first_name: name,
        last_name: 'Prueba',
        state: 'active',
        organization_id: organizationId,
      },
    });
    for (const a of assignments) await db.user_roles.create({ data: { user_id: user.id, ...a } });
    return user.id;
  }

  const payload = (sub: number, extra: Partial<JwtPayload> = {}): JwtPayload => ({
    sub,
    organization_id: organizationId,
    store_id: storeA,
    app_type: 'STORE_ADMIN',
    ...extra,
  });

  async function openSession(userId: number, key: string, lastUsed: Date) {
    return db.refresh_tokens.create({
      data: {
        user_id: userId,
        token: `token-${key}`,
        expires_at: new Date(Date.now() + 86_400_000),
        session_key: key,
        store_id: storeA,
        app_type: 'STORE_ADMIN',
        last_used: lastUsed,
      },
    });
  }

  async function countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
    const spy = jest.spyOn(Client.prototype, 'query');
    try {
      const result = await fn();
      return { result, queries: spy.mock.calls.length };
    } finally {
      spy.mockRestore();
    }
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
    const organization = await db.organizations.create({
      data: { name: `Sesión ${run}`, slug: `sesion-${run}`, email: `sesion-${run}@example.test` } as never,
    });
    organizationId = organization.id;
    const store = (suffix: string, industries: string[]) =>
      db.stores.create({
        data: {
          name: `Tienda ${suffix} ${run}`,
          slug: `tienda-${suffix}-${run}`,
          organization_id: organizationId,
          industries,
        } as never,
      });
    storeA = (await store('a', ['restaurant', 'retail'])).id;
    storeB = (await store('b', ['retail'])).id;

    await db.permissions.createMany({
      data: Array.from({ length: 300 }, (_, i) => ({
        name: `qui1396:${run}:${String(i).padStart(3, '0')}`,
        description: `Permiso «${i}» con "comillas" y tilde á`,
        path: `/api/qui1396/${run}/${i}`,
        method: (['GET', 'POST', 'PATCH', 'DELETE', 'PUT'] as const)[i % 5],
        status: i % 50 === 0 ? ('inactive' as const) : ('active' as const),
      })),
    });
    const permissions = await db.permissions.findMany({
      where: { name: { startsWith: `qui1396:${run}:` } },
      orderBy: { id: 'asc' },
    });
    const role = async (name: string, storeId: number | null, count: number) => {
      const created = await db.roles.create({
        data: { name: `${name}-${run}`, description: null, organization_id: organizationId, store_id: storeId },
      });
      await db.role_permissions.createMany({
        data: permissions.slice(0, count).map((p) => ({ role_id: created.id, permission_id: p.id })),
      });
      return created.id;
    };
    bigRole = await role('dueño', null, 300);
    cashierRole = await role('caja', storeA, 12);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe('la sesión trae lo mismo que antes', () => {
    const cases: Array<[string, () => Array<{ role_id: number | null; store_id: number | null }>, () => Partial<JwtPayload>]> = [
      ['dueño de toda la organización', () => [{ role_id: bigRole, store_id: null }], () => ({})],
      ['cajero en su tienda', () => [{ role_id: cashierRole, store_id: storeA }], () => ({})],
      ['cajero de la tienda A mirando la B', () => [{ role_id: cashierRole, store_id: storeA }], () => ({ store_id: storeB })],
      ['mismo rol en la organización y en la tienda', () => [{ role_id: cashierRole, store_id: null }, { role_id: cashierRole, store_id: storeA }], () => ({})],
      ['panel de organización: solo lo de toda la organización', () => [{ role_id: bigRole, store_id: null }, { role_id: cashierRole, store_id: storeA }], () => ({ store_id: null, app_type: 'ORG_ADMIN' })],
      ['asignación sin rol', () => [{ role_id: null, store_id: storeA }], () => ({})],
      ['sin roles', () => [], () => ({ app_type: 'STORE_ECOMMERCE' })],
    ];

    it.each(cases)('%s', async (name, assignments, extra) => {
      const userId = await person(`caso${cases.findIndex(([n]) => n === name)}`, assignments());
      const token = payload(userId, extra());
      const before = await previousSession(token);
      const now = await strategy.validate(token);

      expect(Object.keys(now)).toEqual(Object.keys(before));
      const { user_roles: beforeRoles, permissions: beforePermissions, roles: beforeNames, ...beforeRest } = before;
      const { user_roles, permissions, roles, ...rest } = now;
      expect(rest).toEqual(beforeRest);
      expect([...roles].sort()).toEqual([...beforeNames].sort());
      expect(byName(permissions)).toEqual(byName(beforePermissions));
      // Lo único que ya no viaja en la sesión: las filas completas de permisos,
      // que nadie lee de ahí (se leen de `permissions`).
      expect(byId(user_roles)).toEqual(
        byId(beforeRoles).map(({ roles: r, ...assignment }) => {
          if (!r) return { ...assignment, roles: null };
          const { role_permissions: _rows, ...role } = r;
          return { ...assignment, roles: role };
        }),
      );
    });
  });

  it('quitar un permiso, un rol o la industria vale en la siguiente petición', async () => {
    const userId = await person('cambios', [{ role_id: cashierRole, store_id: storeA }]);
    const token = payload(userId);
    const first = await strategy.validate(token);
    expect(first.permissions).toHaveLength(12);
    await expect(loadStoreIndustries(prisma, first, storeA)).resolves.toEqual({
      industries: ['restaurant', 'retail'],
    });

    const [grant] = await db.role_permissions.findMany({ where: { role_id: cashierRole }, take: 1 });
    await db.role_permissions.delete({ where: { id: grant.id } });
    await db.stores.update({ where: { id: storeA }, data: { industries: ['retail'] } });
    const second = await strategy.validate(token);
    expect(second.permissions).toHaveLength(11);
    await expect(loadStoreIndustries(prisma, second, storeA)).resolves.toEqual({ industries: ['retail'] });

    await db.user_roles.deleteMany({ where: { user_id: userId } });
    await expect(strategy.validate(token)).resolves.toMatchObject({ roles: [], permissions: [] });
  });

  it('cerrar o dejar inactiva la sesión la saca en la siguiente petición', async () => {
    const userId = await person('cierre', []);
    const sid = `cierre-${run}`;
    const session = await openSession(userId, sid, new Date());
    await expect(strategy.validate(payload(userId, { sid }))).resolves.toMatchObject({ session_key: sid });
    await db.refresh_tokens.update({
      where: { id: session.id },
      data: { revoked: true, revoked_reason: 'closed_from_security' },
    });
    await expect(strategy.validate(payload(userId, { sid }))).rejects.toThrow('Token inválido o expirado');

    const idle = `inactiva-${run}`;
    await openSession(userId, idle, new Date(Date.now() - 24 * 3_600_000));
    await expect(strategy.validate(payload(userId, { sid: idle }))).rejects.toThrow('Token inválido o expirado');
  });

  it('una pantalla que abre 30 peticiones a la vez escribe la actividad una sola vez', async () => {
    const userId = await person('rafaga', []);
    const sid = `rafaga-${run}`;
    const old = new Date(Date.now() - 5 * 60_000);
    const session = await openSession(userId, sid, old);
    // Cuenta en la base cada escritura real de esa fila.
    const seq = `qui1396_writes_${run}`;
    await db.$executeRawUnsafe(`CREATE SEQUENCE ${seq}`);
    await db.$executeRawUnsafe(
      `CREATE FUNCTION ${seq}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('${seq}'); RETURN NULL; END $$`,
    );
    await db.$executeRawUnsafe(
      `CREATE TRIGGER ${seq}_tg AFTER UPDATE ON refresh_tokens FOR EACH ROW WHEN (NEW.id = ${session.id}) EXECUTE FUNCTION ${seq}_fn()`,
    );
    const writes = async () => {
      const [row] = await db.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT (CASE WHEN is_called THEN last_value ELSE 0 END)::int AS n FROM ${seq}`,
      );
      return row.n;
    };
    try {
      await Promise.all(Array.from({ length: 30 }, () => strategy.validate(payload(userId, { sid }))));
      expect(await writes()).toBe(1);
      const row = await db.refresh_tokens.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.last_used!.getTime()).toBeGreaterThan(old.getTime());
      // Con la actividad recién escrita, otra petición no vuelve a escribir.
      await strategy.validate(payload(userId, { sid }));
      expect(await writes()).toBe(1);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${seq}_tg ON refresh_tokens`);
      await db.$executeRawUnsafe(`DROP FUNCTION ${seq}_fn()`);
      await db.$executeRawUnsafe(`DROP SEQUENCE ${seq}`);
    }
  });

  it('usa cuatro consultas por petición', async () => {
    const userId = await person('consultas', [{ role_id: bigRole, store_id: null }]);
    const sid = `consultas-${run}`;
    await openSession(userId, sid, new Date());
    const { queries } = await countQueries(() => strategy.validate(payload(userId, { sid })));
    expect(queries).toBe(4);
  });
});
