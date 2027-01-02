import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { IMPORT_TARGET_PERMISSIONS } from '../store/imports/contracts/imports-contract';
import { PENDING_DECISION } from './permission-role-decisions';

/**
 * u3-12 · permisos para importar los saldos iniciales de cartera (§5.5).
 *
 * Como dueño, administrador o supervisor fiscal, quiero cargar lo que me deben
 * y lo que debo al empezar en Vendix, sin que el gerente ni el cajero puedan
 * crear deudas desde un archivo.
 */
const RECEIVABLE = 'store:accounts_receivable:import_opening';
const PAYABLE = 'store:accounts_payable:import_opening';
const BOTH = [PAYABLE, RECEIVABLE];
const GRANTED = ['admin', 'fiscal_supervisor', 'owner', 'super_admin'];
const PAIRS = GRANTED.flatMap((role) => BOTH.map((name) => `${role} ${name}`)).sort();

const SQL = readFileSync(
  resolve(__dirname, '../../../prisma/migrations/20270707080100_opening_portfolio_permissions/migration.sql'),
  'utf8',
);
const executable = SQL.replace(/--[^\n]*/g, '');

describe('u3-12 · permisos de la cartera de apertura: seed, migración y decisiones', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  let logSpy: jest.SpyInstance;

  beforeAll(async () => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });
  afterAll(() => logSpy.mockRestore());

  const isOpening = (name: string) => BOTH.includes(name);

  it('son los que pide el Importador al cargar y al deshacer', () => {
    expect(IMPORT_TARGET_PERMISSIONS.receivables_opening.load.opening_balance).toContain(RECEIVABLE);
    expect(IMPORT_TARGET_PERMISSIONS.receivables_opening.revert).toContain(RECEIVABLE);
    expect(IMPORT_TARGET_PERMISSIONS.payables_opening.load.opening_balance).toContain(PAYABLE);
    expect(IMPORT_TARGET_PERMISSIONS.payables_opening.revert).toContain(PAYABLE);
  });

  it('la migración crea las mismas filas que el seed, con ruta propia', () => {
    const rows = [
      ...executable.matchAll(/\('([^']+)', '([^']+)',\s*'([^']+)', '([A-Z]+)', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP\)/g),
    ].map(([, name, description, path, method]) => ({ name, description, path, method }));
    const seeded = fake.permissions.filter((p) => isOpening(p.name)).map(({ name, description, path, method }) => ({ name, description, path, method }));
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(rows.sort(byName)).toEqual(seeded.sort(byName));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(fake.permissions.filter((p) => p.path === row.path && p.method === row.method)).toHaveLength(1);
    }
  });

  it('la migración y el seed dan los mismos pares: dueño, administrador y supervisor fiscal', () => {
    const seeded = fake.roles.flatMap((r) => fake.permissionNamesOf(r.name).filter(isOpening).map((name) => `${r.name} ${name}`));
    expect(seeded.sort()).toEqual(PAIRS);
    expect([...executable.matchAll(/\('([a-z_]+)', '(store:[^']+)'\)/g)].map((m) => `${m[1]} ${m[2]}`).sort()).toEqual(PAIRS);
  });

  it('cada rol que no los recibe tiene su decisión escrita', () => {
    const others = fake.roles.map((r) => r.name as string).filter((name) => !GRANTED.includes(name) && name !== 'customer');
    for (const role of others) {
      expect({ role, pending: (PENDING_DECISION[role] ?? []).filter(isOpening).sort() }).toEqual({ role, pending: BOTH });
    }
  });

  it('solo inserta, solo en roles de sistema, con lock_timeout y DATA IMPACT', () => {
    expect(SQL).toMatch(/-- DATA IMPACT:/);
    expect(executable).toContain(`SET LOCAL lock_timeout = '5s'`);
    expect(executable.match(/INSERT INTO/g)).toHaveLength(2);
    expect(executable.match(/r\."organization_id" IS NULL/g)).toHaveLength(1);
    expect(executable.match(/ON CONFLICT[^;]*DO NOTHING/g)).toHaveLength(2);
    expect(executable).not.toMatch(/\b(DELETE FROM|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
  });
});
