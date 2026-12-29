import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';

const COUNTER = ['store:loyalty:enroll', 'store:loyalty:read', 'store:loyalty:redeem'];
const ADJUST = 'store:loyalty:adjust';
const MANAGE = 'store:loyalty:manage';
const PLATFORM = 'superadmin:loyalty:manage';
const MATRIX: Record<string, string[]> = {
  super_admin: [...COUNTER, ADJUST, MANAGE, PLATFORM],
  owner: [...COUNTER, ADJUST, MANAGE],
  admin: [...COUNTER, ADJUST, MANAGE],
  manager: [...COUNTER, ADJUST, MANAGE],
  supervisor: [...COUNTER, ADJUST],
  cashier: COUNTER,
  waiter: COUNTER,
};
const NONE = [
  'employee', 'receptionist', 'kitchen', 'housekeeper', 'carrier', 'customer', 'accountant',
  'fiscal_supervisor', 'plant_manager', 'production_planner', 'production_operator',
];
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270626090800_loyalty_permissions/migration.sql',
);

/** QUI-1492 — quién entrega la tarjeta, usa premios, corrige sellos y la configura. */
describe('permisos de la tarjeta de fidelidad', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });
  const granted = (role: string) =>
    fake.permissionNamesOf(role).filter((name) => name.includes(':loyalty:')).sort();
  const sql = () => readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');

  it.each(Object.entries(MATRIX))('%s recibe justo lo suyo', (role, names) => {
    expect(granted(role)).toEqual([...names].sort());
  });
  it.each(NONE)('%s no recibe ninguno', (role) => expect(granted(role)).toEqual([]));

  it('la migración crea las mismas filas que el seed', () => {
    const rows = [
      ...sql().matchAll(/\('([^']+)', '([^']+)', '([^']+)', '(\w+)', 'active', (TRUE|FALSE)\)/g),
    ].map(([, name, description, path, method, system]) => ({
      name, description, path, method, is_system_permission: system === 'TRUE',
    }));
    const seeded = fake.permissions
      .filter((row) => (row.name as string).includes(':loyalty:'))
      .map(({ name, description, path, method, is_system_permission }) => ({
        name, description, path, method, is_system_permission,
      }));
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(rows.sort(byName)).toEqual((seeded as typeof rows).sort(byName));
    expect(rows).toHaveLength(6);
  });

  it('la migración concede lo mismo que el seed, solo a roles de sistema y solo con INSERT', () => {
    const pairs = [...sql().matchAll(/\('(\w+)', '(\w+:loyalty:\w+)'\)/g)].map(
      ([, role, permission]) => `${role}|${permission}`,
    );
    const expected = Object.entries(MATRIX).flatMap(([role, names]) =>
      names.map((name) => `${role}|${name}`),
    );
    expect(pairs.sort()).toEqual(expected.sort());
    expect(readFileSync(MIGRATION, 'utf8')).toMatch(/^-- DATA IMPACT:/m);
    expect(sql()).toContain('r."organization_id" IS NULL');
    expect(sql()).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql()).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
  });
});
