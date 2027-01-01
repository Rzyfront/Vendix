import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ACCOUNTANT_PERMISSIONS,
  OPENING_PORTFOLIO_PERMISSIONS,
  seedPermissionsAndRoles,
} from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { ACCOUNTANT_DECLARED_SCOPE, PENDING_DECISION } from './permission-role-decisions';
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
/** Concedido después de crear el rol, con su propia migración y su spec. */
const ADDED_LATER = [
  'store:accounting:bank_reconciliation:reopen',
  // T37.5 y T37.7: aprueba impuestos en lista y ajustes de la conciliación.
  'store:accounting:bank_reconciliation:approve_adjustments',
  'store:products:taxes:approve',
  'store:attendance:self',
];
const EXPECTED: string[] = [
  // Lectura
  'store:accounting:chart_of_accounts:read',
  'store:accounting:fiscal_periods:read',
  'store:accounting:account_mappings:read',
  'store:accounting:journal_entries:read',
  'store:accounting:bank_reconciliation:read',
  'store:accounting:budgets:read',
  'store:accounting:consolidation:read',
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

/**
 * Snapshot EXPLÍCITO de los roles que C5 no debe tocar, tal como los da el seed
 * de origin/develop (4d8503436d, 13-dic-2026). Si uno cambia, no es C5: debe ir
 * en su propio PR con decisión de Rafael y actualizar este snapshot.
 * Supervisor + `store:pos:shipping_price_override`: hotfix #1873 (Rafael,
 * 12-dic-2026 23:43), entró a develop en su propio PR.
 * Supervisor + `store:loyalty:*` sin configurar: plan aprobado de QUI-1492.
 */
const FISCAL_SUPERVISOR_SNAPSHOT: string[] = [
  'invoicing:read',
  'invoicing:received:read',
  'organization:accounting:account_mappings:read',
  'organization:accounting:chart_of_accounts:read',
  'organization:accounting:fiscal_periods:read',
  'organization:accounting:journal_entries:read',
  'organization:exogenous:config:read',
  'organization:fiscal:close:read',
  'organization:fiscal:dashboard:read',
  'organization:fiscal:declarations:read',
  'organization:fiscal:evidence:read',
  'organization:fiscal:history:read',
  'organization:fiscal:obligations:read',
  'organization:fiscal:rules:read',
  'organization:fiscal:supervise',
  'organization:invoicing:read',
  'organization:invoicing:received:read',
  'organization:invoicing:resolutions:read',
  'organization:payroll:novelties:read',
  'organization:payroll:read',
  'organization:payroll:reports:read',
  'organization:payroll:settings:read',
  'organization:payroll:settlements:read',
  'organization:taxes:ica:read',
  'organization:withholding:read',
  'store:accounting:account_mappings:read',
  'store:accounting:chart_of_accounts:read',
  'store:accounting:fiscal_periods:read',
  'store:accounting:journal_entries:read',
  'store:accounts_payable:read',
  'store:accounts_receivable:read',
  'store:exogenous:config:read',
  'store:fiscal:close:read',
  'store:fiscal:dashboard:read',
  'store:fiscal:declarations:read',
  'store:fiscal:evidence:read',
  'store:fiscal:history:read',
  'store:fiscal:obligations:read',
  'store:fiscal:rules:read',
  'store:payroll:novelties:read',
  'store:payroll:settings:read',
  'store:payroll:settlements:read',
  'taxes:ica:read',
];

const SUPERVISOR_SNAPSHOT: string[] = [
  'exogenous:read',
  'organization:addresses:read',
  'organization:stores:read',
  'organization:users:read',
  'payroll:read',
  'store:accounting:bank_reconciliation:read',
  'store:accounting:budgets:read',
  'store:accounting:consolidation:read',
  'store:accounting:fixed_assets:read',
  'store:addresses:read',
  'store:brands:read',
  'store:brands:read:one',
  'store:brands:read:slug',
  'store:brands:read:store',
  'store:business_hours:read',
  'store:cash_registers:read',
  'store:cash_registers:reports',
  'store:categories:read',
  'store:categories:read:one',
  'store:coupons:read',
  'store:coupons:read:one',
  'store:coupons:validate',
  'store:customers:history:read',
  'store:customers:read',
  'store:data_collection:submissions:read',
  'store:data_collection:submissions:write',
  'store:data_collection:templates:read',
  'store:data_collection:templates:write',
  'store:dispatch_notes:confirm',
  'store:dispatch_notes:create',
  'store:dispatch_notes:delete',
  'store:dispatch_notes:deliver',
  'store:dispatch_notes:invoice',
  'store:dispatch_notes:print',
  'store:dispatch_notes:read',
  'store:dispatch_notes:read:one',
  'store:dispatch_notes:update',
  'store:dispatch_notes:void',
  'store:dispatch_routes:read',
  'store:dispatch_routes:read:one',
  'store:email_templates:read',
  'store:inventory:adjustments:read',
  'store:inventory:inventory:read',
  'store:inventory:locations:read',
  'store:inventory:movements:read',
  'store:inventory:serial_numbers:read',
  'store:inventory:stock_levels:read',
  'store:inventory:suppliers:read',
  'store:inventory:transactions:read',
  'store:kds:read',
  'store:kds_sessions:read',
  'store:kitchen_fire:read',
  'store:layaway:read',
  'store:loyalty:adjust',
  'store:loyalty:enroll',
  'store:loyalty:read',
  'store:loyalty:redeem',
  'store:menus:read',
  'store:metadata:read',
  'store:orders:bulk_print',
  'store:orders:bulk_update',
  'store:orders:create',
  'store:orders:delete',
  'store:orders:order_flow:cancel_delivered',
  'store:orders:order_flow:create',
  'store:orders:order_flow:reactivate',
  'store:orders:order_flow:read',
  'store:orders:purchase_orders:approve',
  'store:orders:purchase_orders:attach',
  'store:orders:purchase_orders:cancel',
  'store:orders:purchase_orders:create',
  'store:orders:purchase_orders:delete',
  'store:orders:purchase_orders:pay',
  'store:orders:purchase_orders:read',
  'store:orders:purchase_orders:receive',
  'store:orders:purchase_orders:update',
  'store:orders:read',
  'store:orders:read:one',
  'store:orders:return_orders:cancel',
  'store:orders:return_orders:create',
  'store:orders:return_orders:delete',
  'store:orders:return_orders:process',
  'store:orders:return_orders:read',
  'store:orders:return_orders:update',
  'store:orders:update',
  'store:payroll:advances:read',
  'store:payroll:novelties:read',
  'store:pos:shipping_price_override',
  'store:product_options:read',
  'store:products:read',
  'store:products:read:one',
  'store:products:read:slug',
  'store:products:read:store',
  'store:quotations:read',
  'store:quotations:read:one',
  'store:reservations:create',
  'store:reservations:queue:read',
  'store:reservations:read',
  'store:reservations:read:one',
  'store:reservations:send_confirmation',
  'store:reservations:update',
  'store:reservations:write',
  'store:reviews:moderate',
  'store:reviews:read',
  'store:reviews:read:one',
  'store:reviews:read:stats',
  'store:settings:write',
  'store:table_sessions:read',
  'store:tables:read',
  'store:taxes:read',
  'store:taxes:read:one',
  'store:vendix_print:print',
  'store:workflows:start',
  'store:workflows:task',
  'taxes:ica:read',
  'withholding:read',
];

const EMPLOYEE_SNAPSHOT: string[] = [
  'organization:addresses:read',
  'store:addresses:read',
  'store:brands:read',
  'store:brands:read:one',
  'store:brands:read:slug',
  'store:brands:read:store',
  'store:cash_registers:close_session',
  'store:cash_registers:movements',
  'store:cash_registers:open_session',
  'store:cash_registers:read',
  'store:categories:read',
  'store:categories:read:one',
  'store:coupons:read',
  'store:coupons:read:one',
  'store:coupons:validate',
  'store:crm_inbox:manage',
  'store:crm_inbox:read',
  'store:crm_pipeline:manage',
  'store:crm_pipeline:read',
  'store:crm_tasks:manage',
  'store:customers:history:read',
  'store:customers:read',
  'store:data_collection:submissions:read',
  'store:dispatch_notes:create',
  'store:dispatch_notes:print',
  'store:dispatch_notes:read',
  'store:dispatch_notes:read:one',
  'store:inventory:stock_levels:read',
  'store:orders:create',
  'store:orders:order_flow:create',
  'store:orders:order_flow:read',
  'store:orders:read',
  'store:orders:read:one',
  'store:product_options:read',
  'store:products:read',
  'store:products:read:one',
  'store:products:read:slug',
  'store:products:read:store',
  'store:promotions:read',
  'store:reservations:create',
  'store:reservations:queue:read',
  'store:reservations:read',
  'store:reservations:read:one',
  'store:reservations:write',
  'store:reviews:read',
  'store:reviews:read:one',
  'store:reviews:read:stats',
  'store:taxes:read',
  'store:taxes:read:one',
  'store:vendix_print:print',
  'store:wallets:read',
  'store:workflows:start',
  'store:workflows:task',
];

const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270316091000_accountant_role/migration.sql',
);

const FORBIDDEN_PREFIXES = [
  'store:users:',
  'organization:users:',
  'organization:roles:',
  'subscriptions:',
  'reseller:plans:',
  'store:payments:',
  'store:payroll:',
  'payroll:',
  'users:',
  'roles:',
  'payments:',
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
    expect([...ACCOUNTANT_PERMISSIONS].sort()).toEqual([...EXPECTED, ...ADDED_LATER].sort());
    expect(new Set(ACCOUNTANT_PERMISSIONS).size).toBe(ACCOUNTANT_PERMISSIONS.length);
  });

  it('el seed crea el rol y le da exactamente ese set', () => {
    expect([...held.accountant].sort()).toEqual([...EXPECTED, ...ADDED_LATER].sort());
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

  // r5 H3: cada permiso de escritura de contabilidad que el rol no recibe
  // queda declarado con motivo (nada fuera «en silencio»).
  it('declara con motivo la escritura de consolidación que no recibe', () => {
    expect(PENDING_DECISION.accountant).toContain('store:accounting:consolidation:write');
    expect(held.accountant).toContain('store:accounting:consolidation:read');
  });

  // H15: alcance declarado (Formulario 220 con salarios; account_code en conceptos
  // de retención). Se conserva por decisión C5 y no puede estar a la vez excluido.
  it('conserva el alcance declarado de retenciones y no lo excluye', () => {
    expect(Object.keys(ACCOUNTANT_DECLARED_SCOPE).sort()).toEqual(['withholding:read', 'withholding:write']);
    for (const name of Object.keys(ACCOUNTANT_DECLARED_SCOPE)) {
      expect(held.accountant).toContain(name);
      expect(PENDING_DECISION.accountant).not.toContain(name);
    }
  });

  it.each([
    ['fiscal_supervisor', FISCAL_SUPERVISOR_SNAPSHOT],
    ['supervisor', SUPERVISOR_SNAPSHOT],
    ['employee', EMPLOYEE_SNAPSHOT],
  ])('%s queda exactamente como en origin/develop', (role, snapshot) => {
    expect([...held[role]].sort()).toEqual(
      // QUI-1375: cada persona ve sus asistencias. u3-12 (Importador): el
      // supervisor fiscal importa los saldos iniciales de cartera.
      [
        ...snapshot,
        'store:attendance:self',
        ...(role === 'fiscal_supervisor' ? OPENING_PORTFOLIO_PERMISSIONS : []),
      ].sort(),
    );
  });

  it('fiscal_supervisor, supervisor y employee siguen sin lo decidido el 12-dic', () => {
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
      // Rol de sistema global: is_system_role TRUE, organization_id y store_id NULL.
      expect(sql).toMatch(
        /INSERT INTO "roles" \("name", "description", "is_system_role", "organization_id", "store_id", "created_at", "updated_at"\)\s*SELECT 'accountant',\s*'Contador: contabilidad[^']*',\s*TRUE, NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP\s*WHERE NOT EXISTS/,
      );
    });

    it('declara DATA IMPACT con la cantidad real de pares', () => {
      expect(raw()).toContain(
        `-- DATA IMPACT: roles +1 (accountant, global) ; role_permissions +${EXPECTED.length}`,
      );
      expect(raw()).toContain('-- solo INSERT idempotente; no toca otros roles');
    });
  });
});
