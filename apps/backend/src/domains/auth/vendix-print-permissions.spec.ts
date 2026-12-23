import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { VENDIX_PRINT_PERMISSIONS as P } from '../store/vendix-print/vendix-print.constants';

/** Configurar: dueño, admin y gerente. Imprimir: los roles que ya imprimen hoy. */
const PRINTS = ['supervisor', 'cashier', 'employee', 'waiter', 'kitchen', 'receptionist'];
const NEVER = ['customer', 'carrier', 'housekeeper', 'accountant', 'fiscal_supervisor'];
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270425091000_vendix_print_permissions/migration.sql',
);

describe('permisos de Vendix Print', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });
  const granted = (role: string) =>
    fake.permissionNamesOf(role).filter((name) => name.startsWith('store:vendix_print:')).sort();

  it.each(['owner', 'admin', 'manager'])('%s configura e imprime', (role) => {
    expect(granted(role)).toEqual(Object.values(P).sort());
  });
  it.each(PRINTS)('%s solo imprime', (role) => expect(granted(role)).toEqual([P.PRINT]));
  it.each(NEVER)('%s no recibe ninguno', (role) => expect(granted(role)).toEqual([]));

  it('la migración concede lo mismo que el seed, solo a roles de sistema y solo con INSERT', () => {
    const raw = readFileSync(MIGRATION, 'utf8');
    expect(raw).toMatch(/^-- DATA IMPACT:/m);
    const sql = raw.replace(/--[^\n]*/g, '');
    const pairs = [...sql.matchAll(/\('(\w+)', '(store:vendix_print:\w+)'\)/g)].map(
      ([, role, permission]) => `${role}|${permission}`,
    );
    const expected = ['super_admin', 'owner', 'admin', 'manager', ...PRINTS].flatMap((role) =>
      granted(role).map((permission) => `${role}|${permission}`),
    );
    expect(pairs.sort()).toEqual(expected.sort());
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
  });
});
