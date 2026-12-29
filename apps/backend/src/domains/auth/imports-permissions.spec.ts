import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { Pool, PoolClient } from 'pg';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { redactSensitiveRoute } from '../../common/utils/sensitive-route.util';
import { ImportArchiveController } from '../store/imports/archive/import-archive.controller';
import { ImportsController } from '../store/imports/imports.controller';
import { PermissionsGuard } from './guards/permissions.guard';
import { PENDING_DECISION } from './permission-role-decisions';

/**
 * u6-00b · permisos del importador en producción (S20, S27, D21).
 *
 * Como dueño, administrador o gerente de una tienda, quiero abrir Importación
 * inteligente apenas se publique, para subir mis archivos sin pedir accesos.
 *
 * Aceptación: los tres la abren; el gerente no descarga ni elimina el archivo
 * original; el administrador lo descarga pero no lo elimina; solo el dueño lo
 * elimina; el cajero recibe 403.
 *
 * u6-04 suma `archive:export` en su propia migración: dueño y administrador
 * descargan en Excel las filas del archivo histórico; el gerente y el cajero, no.
 *
 * El último bloque corre las migraciones en Postgres, sobre tablas temporales:
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
const USE = 'store:imports:use';
const READ = 'store:imports:read';
const REVERT = 'store:imports:revert';
const ARCHIVE_READ = 'store:imports:archive:read';
const ARCHIVE_DELETE = 'store:imports:archive:delete';
const ARCHIVE_EXPORT = 'store:imports:archive:export';
const ALL = [USE, READ, REVERT, ARCHIVE_READ, ARCHIVE_DELETE, ARCHIVE_EXPORT];

const GRANTS: Record<string, string[]> = {
  super_admin: ALL,
  owner: ALL,
  admin: [USE, READ, REVERT, ARCHIVE_READ, ARCHIVE_EXPORT],
  manager: [USE, READ, REVERT],
};
const PAIRS = Object.entries(GRANTS)
  .flatMap(([role, names]) => names.map((name) => `${role} ${name}`))
  .sort();

const OPERATIONAL_ROLES = [
  'accountant',
  'carrier',
  'cashier',
  'employee',
  'fiscal_supervisor',
  'housekeeper',
  'kitchen',
  'plant_manager',
  'production_operator',
  'production_planner',
  'receptionist',
  'supervisor',
  'waiter',
];

const SQL = readFileSync(
  resolve(
    __dirname,
    '../../../prisma/migrations/20270425090000_imports_permissions/migration.sql',
  ),
  'utf8',
);
/** u6-04: only `archive:export`. */
const EXPORT_SQL = readFileSync(
  resolve(
    __dirname,
    '../../../prisma/migrations/20270622090000_imports_archive_export_permission/migration.sql',
  ),
  'utf8',
);
const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '');
const executable = withoutComments(SQL);
const exportExecutable = withoutComments(EXPORT_SQL);
const both = `${executable}\n${exportExecutable}`;
const FIRST_PAIRS = PAIRS.filter((pair) => !pair.endsWith(` ${ARCHIVE_EXPORT}`));

const isImports = (name: string) => name.startsWith('store:imports:');

interface PermissionRow {
  name: string;
  description: string;
  path: string;
  method: string;
  status: string;
  is_system_permission: boolean;
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

const migrationPermissions = (): PermissionRow[] =>
  [
    ...both.matchAll(
      /\('([^']+)', '([^']+)',\s*'([^']+)', '([A-Z]+)', '(\w+)', (TRUE|FALSE), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP\)/g,
    ),
  ]
    .map(([, name, description, path, method, status, system]) => ({
      name,
      description,
      path,
      method,
      status,
      is_system_permission: system === 'TRUE',
    }))
    .sort(byName);

const migrationPairs = (sql = both) =>
  [...sql.matchAll(/\('([a-z_]+)', '(store:[^']+)'\)/g)].map((m) => `${m[1]} ${m[2]}`).sort();

/** Does the real guard let `permissions` through a handler asking for `required`? */
function allows(
  required: string[],
  permissions: PermissionRow[],
  route: { method: string; path: string },
): boolean {
  const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
  const guard = new PermissionsGuard(reflector);
  Object.assign(guard, { logger: { warn: jest.fn() } });
  const request = {
    method: route.method,
    route: { path: route.path },
    user: { id: 1, roles: [], permissions },
  };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  try {
    return guard.canActivate(context as never);
  } catch (error) {
    expect((error as { getStatus(): number }).getStatus()).toBe(403);
    return false;
  }
}

/** What a role holding `permissions` may do in the importer. */
function access(permissions: PermissionRow[]) {
  const reflector = new Reflector();
  const required = (handler: (...args: never[]) => unknown) =>
    reflector.get<string[]>('permissions', handler);
  // u6-01 publishes both routes; the seed rows already carry their pattern.
  const original = '/api/store/imports/:public_id/sources/:source_id/original';
  return {
    create: allows(required(ImportsController.prototype.create), permissions, {
      method: 'POST',
      path: '/api/store/imports',
    }),
    view: allows(required(ImportsController.prototype.get), permissions, {
      method: 'GET',
      path: '/api/store/imports/:public_id',
    }),
    download: allows([ARCHIVE_READ], permissions, { method: 'GET', path: original }),
    remove: allows([ARCHIVE_DELETE], permissions, { method: 'DELETE', path: original }),
    consult: allows(required(ImportArchiveController.prototype.entries), permissions, {
      method: 'POST',
      path: '/api/store/imports/archive/:archive_id/entries',
    }),
    export: allows(required(ImportArchiveController.prototype.export), permissions, {
      method: 'POST',
      path: '/api/store/imports/archive/:archive_id/export',
    }),
  };
}

const EXPECTED_ACCESS = {
  owner: { create: true, view: true, download: true, remove: true, consult: true, export: true },
  admin: { create: true, view: true, download: true, remove: false, consult: true, export: true },
  manager: { create: true, view: true, download: false, remove: false, consult: false, export: false },
  cashier: { create: false, view: false, download: false, remove: false, consult: false, export: false },
};

describe('u6-00b · permisos del importador: seed, migración y decisiones', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  let logSpy: jest.SpyInstance;

  beforeAll(async () => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });
  afterAll(() => logSpy.mockRestore());

  it('las migraciones crean las mismas filas de permissions que el seed', () => {
    const seeded = fake.permissions
      .filter((p) => isImports(p.name))
      .map(({ name, description, path, method, status, is_system_permission }) => ({
        name,
        description,
        path,
        method,
        status,
        is_system_permission,
      }))
      .sort(byName);
    expect(seeded.map((p) => p.name).sort()).toEqual([...ALL].sort());
    expect(migrationPermissions()).toEqual(seeded);
  });

  it('ninguna otra fila del seed usa las rutas del importador (único path + method)', () => {
    for (const row of migrationPermissions()) {
      expect(
        fake.permissions
          .filter((p) => p.path === row.path && p.method === row.method)
          .map((p) => p.name),
      ).toEqual([row.name]);
    }
  });

  it('las migraciones y el seed dan los mismos pares (rol, permiso)', () => {
    const seeded = fake.roles
      .flatMap((r) =>
        fake
          .permissionNamesOf(r.name)
          .filter(isImports)
          .map((name) => `${r.name} ${name}`),
      )
      .sort();
    expect(seeded).toEqual(PAIRS);
    expect(migrationPairs()).toEqual(PAIRS);
    expect(PAIRS).toHaveLength(20);
    expect(migrationPairs(executable)).toEqual(FIRST_PAIRS);
  });

  it('los roles que crea en una base sin seed son idénticos a los del seed', () => {
    const created = [...executable.matchAll(/\('(owner|admin|manager)', '([^':]+)'\)/g)].map(
      ([, name, description]) => ({ name, description }),
    );
    expect(created).toEqual(
      ['owner', 'admin', 'manager'].map((name) => ({
        name,
        description: fake.roles.find((r) => r.name === name)?.description,
      })),
    );
  });

  it('solo inserta, solo en roles de sistema, con lock_timeout y DATA IMPACT', () => {
    expect(SQL).toMatch(/-- DATA IMPACT:/);
    expect(executable).toContain(`SET LOCAL lock_timeout = '5s'`);
    expect(executable.match(/INSERT INTO/g)).toHaveLength(3);
    expect(executable.match(/r\."organization_id" IS NULL/g)).toHaveLength(2);
    expect(executable.match(/ON CONFLICT[^;]*DO NOTHING/g)).toHaveLength(2);
    expect(executable).not.toMatch(/\b(DELETE FROM|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
  });

  it('a quien no puede consultar el archivo se le niega sin dejar escrito el documento que buscó', () => {
    const warn = jest.fn();
    const guard = new PermissionsGuard({ getAllAndOverride: () => [ARCHIVE_READ] } as unknown as Reflector);
    Object.assign(guard, { logger: { warn } });
    const request = {
      method: 'GET',
      originalUrl: '/api/store/imports/archive/7/entries?limit=5&document=52.123.456',
      user: { id: 9, roles: [], permissions: [] },
    };
    const context = { getHandler: () => undefined, getClass: () => undefined, switchToHttp: () => ({ getRequest: () => request }) };
    expect(() => guard.canActivate(context as never)).toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('/api/store/imports/archive/7/entries?limit=5&document=[REDACTED]');
    expect(warn.mock.calls[0][0]).not.toContain('52.123');
  });

  it('ni el nombre, si alguien lo pone en la dirección, solo o junto al documento (u6-37)', () => {
    const base = '/api/store/imports/archive/kinds/historical_sales/entries';
    expect(redactSensitiveRoute(`${base}?name=Laura%20G%C3%B3mez&limit=5`)).toBe(`${base}?name=[REDACTED]&limit=5`);
    expect(redactSensitiveRoute(`${base}?document=52123456&limit=5&name=Laura`)).toBe(`${base}?document=[REDACTED]&limit=5&name=[REDACTED]`);
    expect(redactSensitiveRoute('/api/store/products?name=Laura')).toBe('/api/store/products?name=Laura');
  });

  it('la de archive:export solo inserta su permiso, con lock_timeout y DATA IMPACT', () => {
    expect(EXPORT_SQL).toMatch(/-- DATA IMPACT:/);
    expect(exportExecutable).toContain(`SET LOCAL lock_timeout = '5s'`);
    expect(exportExecutable.match(/INSERT INTO/g)).toHaveLength(2);
    expect(exportExecutable.match(/r\."organization_id" IS NULL/g)).toHaveLength(1);
    expect(exportExecutable.match(/ON CONFLICT[^;]*DO NOTHING/g)).toHaveLength(2);
    expect(exportExecutable).not.toMatch(/\b(DELETE FROM|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
    expect(migrationPairs(exportExecutable)).toEqual(
      ['admin', 'owner', 'super_admin'].map((role) => `${role} ${ARCHIVE_EXPORT}`),
    );
  });

  it('cada rol operativo del seed tiene los seis en PENDING_DECISION', () => {
    const decided = [...Object.keys(GRANTS), 'customer'];
    expect(
      fake.roles
        .map((r) => r.name as string)
        .filter((name) => !decided.includes(name))
        .sort(),
    ).toEqual(OPERATIONAL_ROLES);
    for (const role of OPERATIONAL_ROLES) {
      expect({ role, pending: PENDING_DECISION[role].filter(isImports) }).toEqual({
        role,
        pending: ALL,
      });
    }
  });

  it.each(Object.entries(EXPECTED_ACCESS))(
    'el guard real aplica el reparto al rol %s',
    (role, expected) => {
      const names = fake.permissionNamesOf(role);
      const rows = fake.permissions.filter((p) => names.includes(p.name)) as PermissionRow[];
      expect(access(rows)).toEqual(expected);
    },
  );
});

describeDestructiveE2E('u6-00b · la migración en Postgres', () => {
  let pool: Pool;
  let db: PoolClient;

  beforeAll(async () => {
    assertDisposableDatabase();
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  });
  afterAll(async () => pool?.end());

  // Temporary copies (same columns and uniques) shadow the real tables, so
  // nothing outside this transaction changes.
  beforeEach(async () => {
    db = await pool.connect();
    await db.query('BEGIN');
    for (const table of ['roles', 'permissions', 'role_permissions']) {
      await db.query(
        `CREATE TEMP TABLE "${table}" (LIKE public."${table}" INCLUDING ALL) ON COMMIT DROP`,
      );
    }
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
    db.release();
  });

  const snapshot = async () => {
    const tables: Record<string, unknown[]> = {};
    for (const table of ['roles', 'permissions', 'role_permissions']) {
      tables[table] = (await db.query(`SELECT * FROM "${table}" ORDER BY "id"`)).rows;
    }
    return tables;
  };
  const permissionsOf = async (role: string): Promise<PermissionRow[]> =>
    (
      await db.query(
        `SELECT p.* FROM "role_permissions" rp
           JOIN "roles" r ON r."id" = rp."role_id" AND r."organization_id" IS NULL
           JOIN "permissions" p ON p."id" = rp."permission_id"
          WHERE r."name" = $1 AND rp."granted"`,
        [role],
      )
    ).rows;

  it('sin seed: dueño, administrador y gerente quedan con su acceso y el cajero con ninguno', async () => {
    await db.query(SQL);
    await db.query(EXPORT_SQL);
    for (const [role, expected] of Object.entries(EXPECTED_ACCESS)) {
      expect({ role, ...access(await permissionsOf(role)) }).toEqual({ role, ...expected });
    }
  });

  it('correrla dos veces no cambia nada', async () => {
    await db.query(SQL);
    await db.query(EXPORT_SQL);
    const first = await snapshot();
    expect(first.permissions).toHaveLength(6);
    await db.query(SQL);
    await db.query(EXPORT_SQL);
    expect(await snapshot()).toEqual(first);
  });

  it('con roles existentes: no los duplica ni toca lo que ya había, ni un rol personalizado', async () => {
    // `manager` y `cashier` de sistema, y un «manager» propio de la organización 7.
    await db.query(
      `INSERT INTO "roles" ("name", "description", "is_system_role", "organization_id") VALUES
         ('super_admin', 'x', TRUE, NULL), ('owner', 'x', TRUE, NULL), ('admin', 'x', TRUE, NULL),
         ('manager', 'x', TRUE, NULL), ('cashier', 'x', TRUE, NULL), ('manager', 'propio', FALSE, 7)`,
    );
    // Base que ya corrió el seed de F0: el permiso existe y el dueño lo negó.
    await db.query(
      `INSERT INTO "permissions" ("name", "description", "path", "method")
       VALUES ('${USE}', 'texto anterior', '/api/store/imports', 'POST')`,
    );
    await db.query(
      `INSERT INTO "role_permissions" ("role_id", "permission_id", "granted")
       SELECT r."id", p."id", FALSE FROM "roles" r, "permissions" p
        WHERE r."name" = 'admin' AND p."name" = '${USE}'`,
    );
    const before = await snapshot();
    await db.query(SQL);
    await db.query(EXPORT_SQL);
    const after = await snapshot();

    expect(after.roles).toEqual(before.roles);
    expect(after.permissions).toEqual(expect.arrayContaining(before.permissions));
    expect(after.role_permissions).toEqual(expect.arrayContaining(before.role_permissions));
    const pairs = await db.query(
      `SELECT r."name" || ' ' || p."name" AS pair, r."organization_id"
         FROM "role_permissions" rp
         JOIN "roles" r ON r."id" = rp."role_id"
         JOIN "permissions" p ON p."id" = rp."permission_id"`,
    );
    expect(pairs.rows.map((r) => r.pair).sort()).toEqual(PAIRS);
    expect(pairs.rows.every((r) => r.organization_id === null)).toBe(true);
  });
});
