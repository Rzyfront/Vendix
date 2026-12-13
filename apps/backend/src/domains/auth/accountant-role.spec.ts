import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ACCOUNTANT_PERMISSIONS,
  seedPermissionsAndRoles,
} from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { PENDING_DECISION } from './permission-role-decisions';
import { ASSIGNABLE_SYSTEM_ROLES } from '../../common/utils/role-scope.util';
import { ROLE_DEFAULT_PANEL_UI_KEYS } from '../../common/utils/role-panel-defaults.util';

/**
 * C5 (Parte C) · rol «Contador» (`accountant`).
 *
 * Como dueño en Configuración › Usuarios, quiero asignar el rol «Contador» a mi
 * contador externo, para que haga retenciones, exógena, reportes, declaraciones
 * y el cierre sin ver usuarios, planes ni pagos.
 *
 * Fija el set exacto, lo excluido, que fiscal_supervisor/supervisor/employee no
 * cambian y que seed y migración dan los mismos pares, solo con INSERT.
 */
const EXPECTED: string[] = [
  // Lectura
  'store:accounting:chart_of_accounts:read',
  'store:accounting:fiscal_periods:read',
  'store:accounting:account_mappings:read',
  'store:accounting:journal_entries:read',
  'store:accounting:bank_reconciliation:read',
  'store:accounting:budgets:read',
  'store:accounting:fixed_assets:read',
  'store:accounting:reports:read',
  'store:reports:read',
  'reports:financial:read',
  'withholding:read',
  'exogenous:read',
  'store:exogenous:config:read',
  'taxes:ica:read',
  'store:taxes:read',
  'store:fiscal:dashboard:read',
  'store:fiscal:obligations:read',
  'store:fiscal:declarations:read',
  'store:fiscal:close:read',
  'store:fiscal:evidence:read',
  'store:fiscal:history:read',
  'store:fiscal:rules:read',
  'store:settings:fiscal_status:read',
  'store:settings:fiscal_data:read',
  'invoicing:read',
  'invoicing:received:read',
  'invoicing:profiles:read',
  'store:accounts_receivable:read',
  'store:accounts_payable:read',
  // Escritura
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:update',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:void',
  'store:accounting:fiscal_periods:create',
  'store:accounting:fiscal_periods:update',
  'store:accounting:bank_reconciliation:create',
  'store:accounting:bank_reconciliation:update',
  'store:accounting:budgets:create',
  'store:accounting:budgets:update',
  'store:accounting:fixed_assets:write',
  'withholding:write',
  'exogenous:write',
  'store:exogenous:config:write',
  'store:exogenous:preview',
  'organization:exogenous:read',
  'organization:exogenous:preview',
  'taxes:ica:report',
  'store:fiscal:obligations:write',
  'store:fiscal:declarations:write',
  'store:fiscal:close:write',
  'store:fiscal:evidence:write',
  'store:taxes:create',
  'store:taxes:update',
];

const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270314090000_accountant_role/migration.sql',
);

const FORBIDDEN_PREFIXES = [
  'store:users:',
  'organization:users:',
  'organization:roles:',
  'subscriptions:',
  'reseller:plans:',
  'store:payments:',
  'store:payroll:',
  'organization:',
  'superadmin:',
];

describe('C5 · rol accountant', () => {
  let held: Record<string, string[]>;

  beforeAll(async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    held = Object.fromEntries(
      ['accountant', 'fiscal_supervisor', 'supervisor', 'employee'].map((r) => [
        r,
        fake.permissionNamesOf(r),
      ]),
    );
  });

  it('la lista del seed es exactamente el set decidido, sin repetidos', () => {
    expect([...ACCOUNTANT_PERMISSIONS].sort()).toEqual([...EXPECTED].sort());
    expect(new Set(ACCOUNTANT_PERMISSIONS).size).toBe(ACCOUNTANT_PERMISSIONS.length);
  });

  it('el seed crea el rol y le da exactamente ese set', () => {
    expect([...held.accountant].sort()).toEqual([...EXPECTED].sort());
  });

  // Única excepción de organización (reglas de Luna, 13-dic): el par de la exógena.
  const ORG_EXOGENOUS_PAIR = ['organization:exogenous:read', 'organization:exogenous:preview'];

  it('no tiene usuarios, roles, suscripción, pagos, configuración general, :delete ni organización (salvo el par de exógena)', () => {
    for (const name of held.accountant) {
      if (ORG_EXOGENOUS_PAIR.includes(name)) continue;
      expect(FORBIDDEN_PREFIXES.some((p) => name.startsWith(p))).toBe(false);
      expect(name.endsWith(':delete')).toBe(false);
    }
    expect(held.accountant).not.toContain('store:settings:read');
    expect(held.accountant).not.toContain('store:settings:update');
    expect(held.accountant).not.toContain('invoicing:write');
    expect(held.accountant).not.toContain('store:settings:fiscal_data:write');
    expect(held.accountant).not.toContain('store:settings:fiscal_status:write');
  });

  it('cada permiso de PENDING_DECISION.accountant queda fuera del rol', () => {
    for (const name of PENDING_DECISION.accountant) {
      expect(held.accountant).not.toContain(name);
    }
  });

  it('fiscal_supervisor, supervisor y employee no cambian (siguen sin lo decidido el 12-dic)', () => {
    for (const name of PENDING_DECISION.fiscal_supervisor) {
      expect(held.fiscal_supervisor).not.toContain(name);
    }
    for (const name of ['withholding:read', 'store:accounting:reports:read', 'store:fiscal:close:write']) {
      expect(held.fiscal_supervisor).not.toContain(name);
    }
    expect(held.supervisor).not.toContain('store:settings:read');
    expect(held.employee).not.toContain('store:settings:read');
    for (const role of ['fiscal_supervisor', 'supervisor', 'employee']) {
      for (const name of PENDING_DECISION[role]) {
        expect(held[role]).not.toContain(name);
      }
    }
  });

  it('es asignable en organización y tienda y tiene panel propio', () => {
    expect(ASSIGNABLE_SYSTEM_ROLES.organization).toContain('accountant');
    expect(ASSIGNABLE_SYSTEM_ROLES.store).toContain('accountant');
    const panel = ROLE_DEFAULT_PANEL_UI_KEYS.STORE_ADMIN.accountant;
    // Panel de fiscal_supervisor sin nómina (D3: el contador no tiene nómina).
    for (const key of ROLE_DEFAULT_PANEL_UI_KEYS.STORE_ADMIN.fiscal_supervisor) {
      if (key === 'payroll' || key.startsWith('payroll_')) {
        expect(panel).not.toContain(key);
      } else {
        expect(panel).toContain(key);
      }
    }
    for (const key of ['taxes', 'reports', 'accounting_exogenous', 'accounting_withholding_tax', 'fiscal_close']) {
      expect(panel).toContain(key);
    }
    expect(new Set(panel).size).toBe(panel.length);
  });

  describe('migración', () => {
    const raw = () => readFileSync(MIGRATION, 'utf8');
    const executable = () => raw().replace(/--[^\n]*/g, '');

    it('da los mismos pares que el seed, solo al rol global accountant', () => {
      const pairs = [...executable().matchAll(/\('([a-z_]+)', '([^']+)'\)/g)].map(
        (m) => `${m[1]} ${m[2]}`,
      );
      expect(pairs.sort()).toEqual(EXPECTED.map((n) => `accountant ${n}`).sort());
      expect(executable()).toContain('r."organization_id" IS NULL');
    });

    it('solo inserta, de forma idempotente y con lock_timeout', () => {
      const sql = executable();
      expect(sql).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
      expect(sql).toContain(`SET LOCAL lock_timeout = '5s'`);
      expect(sql).toContain('ON CONFLICT ("role_id", "permission_id") DO NOTHING');
      expect(sql).toMatch(
        /WHERE NOT EXISTS \(\s*SELECT 1 FROM "roles" r\s*WHERE r\."name" = 'accountant'\s*AND r\."organization_id" IS NULL/,
      );
      expect(sql).toMatch(/'accountant',\s*'Contador: contabilidad/);
    });

    it('declara DATA IMPACT con la cantidad real de pares', () => {
      expect(raw()).toContain(
        `-- DATA IMPACT: roles +1 (accountant, global) ; role_permissions +${EXPECTED.length}`,
      );
      expect(raw()).toContain('-- solo INSERT idempotente; no toca otros roles');
    });
  });
});
