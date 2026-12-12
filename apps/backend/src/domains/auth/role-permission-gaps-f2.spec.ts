import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';

/**
 * permisos-roles F2 (12-dic-2026).
 *
 * Como cajero, empleado, supervisor, mesero, recepcionista, supervisor fiscal u
 * operario de planta, quiero que los módulos que mi panel me muestra por
 * defecto carguen sin 403, para hacer mi trabajo diario sin pedirle al dueño.
 *
 * Fija la matriz EXPLÍCITA de permisos agregados por rol (seed y migración
 * dicen lo mismo), que cada uno lo pide algún endpoint real, que la migración
 * solo inserta, y que lo de dinero, configuración o fiscal quedó fuera
 * («Para decidir»).
 */
const ADDED_F2: Record<string, string[]> = {
  cashier: ['store:quotations:read', 'store:quotations:read:one'],
  supervisor: [
    'store:customers:read',
    'store:dispatch_routes:read',
    'store:dispatch_routes:read:one',
    'store:layaway:read',
    'store:quotations:read',
    'store:quotations:read:one',
    'store:product_options:read',
    'store:tables:read',
    'store:table_sessions:read',
    'store:kds:read',
    'store:menus:read',
    'store:settings:read',
    'store:business_hours:read',
  ],
  employee: [
    'store:settings:read',
    'store:inventory:stock_levels:read',
    'store:promotions:read',
    'store:product_options:read',
    'store:wallets:read',
    'store:customers:create',
    'store:reservations:create',
    'store:reservations:queue:read',
  ],
  waiter: [
    'store:menus:read',
    'store:kds:read',
    'store:kds_sessions:read',
    'store:categories:read',
    'store:brands:read',
    'store:product_options:read',
    'store:taxes:read',
    'store:promotions:read',
    'store:reservations:read',
  ],
  receptionist: [
    'store:categories:read',
    'store:brands:read',
    'store:product_options:read',
    'store:taxes:read',
    'store:promotions:read',
  ],
  fiscal_supervisor: [
    'invoicing:read',
    'store:accounting:journal_entries:read',
    'store:accounting:chart_of_accounts:read',
    'store:accounting:fiscal_periods:read',
    'store:accounting:account_mappings:read',
    'store:accounting:reports:read',
    'store:accounts_receivable:read',
    'store:accounts_payable:read',
    'withholding:read',
    'exogenous:read',
    'store:exogenous:config:read',
    'taxes:ica:read',
    'store:payroll:read',
    'store:payroll:runs:read',
    'store:payroll:settlements:read',
    'store:payroll:novelties:read',
    'store:payroll:advances:read',
    'store:payroll:settings:read',
    'payroll:read',
    'organization:accounting:chart_of_accounts:read',
    'organization:accounting:journal_entries:read',
    'organization:accounting:fiscal_periods:read',
    'organization:accounting:account_mappings:read',
    'reports:financial:read',
    'organization:accounts_receivable:read',
    'organization:accounts_payable:read',
    'organization:exogenous:read',
    'organization:exogenous:config:read',
    'organization:taxes:ica:read',
    'organization:payroll:employees:read',
    'organization:payroll:runs:read',
    'organization:payroll:settlements:read',
    'organization:payroll:novelties:read',
  ],
  plant_manager: ['store:products:read', 'store:inventory:locations:read'],
  production_planner: ['store:products:read', 'store:inventory:locations:read'],
  production_operator: ['store:products:read'],
};

/** «Para decidir»: dinero, precio, configuración o fiscal. Ningún rol los recibe aquí. */
const PENDING_DECISION: Record<string, string[]> = {
  cashier: [
    'store:quotations:create',
    'store:quotations:update',
    'store:quotations:convert',
    'invoicing:write',
    'store:price-tiers:read',
    'store:layaway:create',
  ],
  supervisor: [
    'store:pos:access',
    'store:price-tiers:read',
    'store:cash_registers:movements',
    // También protege exportaciones XLSX masivas de analítica.
    'store:analytics:read',
  ],
  employee: [
    'store:pos:access',
    'store:dispatch_notes:confirm',
    'store:dispatch_notes:deliver',
  ],
  waiter: [
    'store:kds_sessions:create',
    'store:kds_sessions:update',
    'store:coupons:validate',
    'store:price-tiers:read',
    'store:reservations:create',
    'store:reservations:update',
  ],
  receptionist: ['store:coupons:validate', 'store:price-tiers:read', 'store:settings:read'],
  fiscal_supervisor: [
    'invoicing:write',
    'store:exogenous:preview',
    'organization:exogenous:preview',
    'taxes:ica:report',
    'store:payroll:runs:manage',
    'organization:accounts_payable:export',
    // También protege el recálculo de la retención del empleado (escribe).
    'store:payroll:employees:read',
  ],
};

const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270313090000_role_permission_gaps_f2/migration.sql',
);

function decoratorSource(): string {
  const root = resolve(__dirname, '..', '..');
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (
        full.endsWith('.ts') &&
        !full.endsWith('.spec.ts') &&
        // La lista del recepcionista vive aquí: no cuenta como uso.
        !full.endsWith('lodging-roles.constant.ts')
      ) {
        chunks.push(readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root);
  return chunks.join('\n');
}

describe('permisos-roles F2 · matriz de permisos agregados por rol', () => {
  let held: Record<string, string[]>;

  beforeAll(async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    held = Object.fromEntries(
      Object.keys({ ...ADDED_F2, ...PENDING_DECISION }).map((role) => [
        role,
        fake.permissionNamesOf(role),
      ]),
    );
  });

  const addedCases = Object.entries(ADDED_F2).flatMap(([role, names]) =>
    names.map((name) => [role, name] as const),
  );
  const pendingCases = Object.entries(PENDING_DECISION).flatMap(([role, names]) =>
    names.map((name) => [role, name] as const),
  );

  it.each(addedCases)('el seed da al rol %s el permiso %s', (role, name) => {
    expect(held[role]).toContain(name);
  });

  it.each(pendingCases)('el seed NO da al rol %s el permiso %s (Para decidir)', (role, name) => {
    expect(held[role]).not.toContain(name);
  });

  it('cada permiso agregado lo pide algún endpoint real (@Permissions)', () => {
    const source = decoratorSource();
    const unused = [...new Set(Object.values(ADDED_F2).flat())].filter(
      (name) => !source.includes(`'${name}'`),
    );
    expect(unused).toEqual([]);
  });

  it('la migración da exactamente la matriz, solo a roles de sistema y solo con INSERT', () => {
    const executable = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const pairs = [...executable.matchAll(/\('([a-z_]+)', '([^']+)'\)/g)]
      .map((m) => `${m[1]} ${m[2]}`)
      .sort();
    const expected = Object.entries(ADDED_F2)
      .flatMap(([role, names]) => names.map((name) => `${role} ${name}`))
      .sort();

    expect(pairs).toEqual(expected);
    expect(pairs).toHaveLength(75);
    expect(executable).toContain(`r."organization_id" IS NULL`);
    expect(executable).toContain('ON CONFLICT ("role_id", "permission_id") DO NOTHING');
    expect(executable).toContain(`SET LOCAL lock_timeout = '5s'`);
    expect(executable).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP)\b/i);
  });

  it('el encabezado de la migración declara DATA IMPACT', () => {
    expect(readFileSync(MIGRATION, 'utf8')).toMatch(/-- DATA IMPACT:/);
  });
});
