import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../../testing/fake-seed-client';
import {
  canAccessTemplatesChannel,
  LEGACY_TEMPLATES_MANAGE_PERMISSIONS,
  LEGACY_TEMPLATES_READ_PERMISSIONS,
  TEMPLATES_PERMISSIONS,
  TEMPLATES_READ_ANY_OF,
  templatesPermissionsImpliedBy,
} from './templates-permissions.constant';

/**
 * QUI-1199 P4 (D3) · permisos de Configuración → Plantillas.
 *
 * Como dueño de una tienda que ya tiene roles propios (cajero, marketing,
 * encargado de WhatsApp), quiero que tras el despliegue cada persona siga
 * viendo y editando las plantillas que veía y editaba antes, ahora desde el
 * módulo Plantillas, sin que yo tenga que tocar sus roles.
 *
 * La migración da los permisos nuevos a los roles existentes (incluidos los
 * custom) y el seed hace lo mismo en bases nuevas: ambos siguen la regla de
 * `templatesPermissionsImpliedBy`, y este spec fija que no se separen.
 */
const MIGRATION = resolve(
  __dirname,
  '../../../../prisma/migrations/20270305090100_templates_unified/migration.sql',
);
const sql = readFileSync(MIGRATION, 'utf8');
const executable = sql.replace(/--[^\n]*/g, '');

/** `'a', 'b'` of the `WHERE p_old."name" IN (...)` that grants `permission`. */
function legacyListGranting(permission: string): string[] {
  const block = executable.split('INSERT INTO "role_permissions"').find((part) =>
    part.includes(`p_new."name" = '${permission}'`),
  );
  if (!block) throw new Error(`no grant block for ${permission}`);
  const list = /p_old\."name" IN \(([^)]*)\)/.exec(block)?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

describe('QUI-1199 · templatesPermissionsImpliedBy (D90)', () => {
  const READS = ['store:settings:read', 'store:email_templates:read', 'store:social_sales:read'];
  const MANAGES = ['store:settings:update', 'store:email_templates:write', 'store:social_sales:manage'];

  it.each([...LEGACY_TEMPLATES_READ_PERMISSIONS, ...LEGACY_TEMPLATES_MANAGE_PERMISSIONS])(
    'a single channel permission (%s) gives nothing',
    (legacy) => {
      expect(templatesPermissionsImpliedBy([legacy])).toEqual([]);
    },
  );

  it('two channels out of three give nothing', () => {
    expect(templatesPermissionsImpliedBy(['store:settings:update', 'store:email_templates:write'])).toEqual([]);
    expect(templatesPermissionsImpliedBy(['store:settings:read', 'store:social_sales:read'])).toEqual([]);
  });

  it('the read permission of the three channels gives read only', () => {
    expect(templatesPermissionsImpliedBy(READS)).toEqual([TEMPLATES_PERMISSIONS.READ]);
  });

  it('the manage permission of the three channels gives read and manage', () => {
    expect(templatesPermissionsImpliedBy(MANAGES)).toEqual([
      TEMPLATES_PERMISSIONS.READ,
      TEMPLATES_PERMISSIONS.MANAGE,
    ]);
  });

  it('a mix of read and manage permissions reads every channel but does not manage', () => {
    expect(
      templatesPermissionsImpliedBy(['store:settings:update', 'store:email_templates:read', 'store:social_sales:read']),
    ).toEqual([TEMPLATES_PERMISSIONS.READ]);
  });

  it('gives nothing to a role without template permissions', () => {
    expect(templatesPermissionsImpliedBy(['store:orders:read', 'store:settings:write'])).toEqual([]);
  });

  it('keeps the old read permissions valid on module reads, and every manage permission reads too (r6 H10)', () => {
    expect([...TEMPLATES_READ_ANY_OF]).toEqual([
      'store:templates:read',
      'store:templates:manage',
      'store:settings:read',
      'store:email_templates:read',
      'store:social_sales:read',
      'store:settings:update',
      'store:email_templates:write',
      'store:social_sales:manage',
      'invoicing:read',
      'store:crm_campaigns:send',
    ]);
  });

  it('H7: invoicing:read opens print and crm_campaigns:send opens WhatsApp, for reading only', () => {
    expect(canAccessTemplatesChannel(['invoicing:read'], 'print', 'read')).toBe(true);
    expect(canAccessTemplatesChannel(['invoicing:read'], 'print', 'manage')).toBe(false);
    expect(canAccessTemplatesChannel(['invoicing:read'], 'email', 'read')).toBe(false);
    expect(canAccessTemplatesChannel(['store:crm_campaigns:send'], 'whatsapp', 'read')).toBe(true);
    expect(canAccessTemplatesChannel(['store:crm_campaigns:send'], 'whatsapp', 'manage')).toBe(false);
    expect(canAccessTemplatesChannel(['store:crm_campaigns:send'], 'print', 'read')).toBe(false);
  });

  it('H7: those extra read permissions never derive the module permissions', () => {
    expect(templatesPermissionsImpliedBy(['invoicing:read', 'store:crm_campaigns:send'])).toEqual([]);
  });
});

describe('migration 20270305090100_templates_unified', () => {
  it('declares its data impact and never deletes, updates, drops, truncates or cascades', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    // FK actions and quoted permission names are not statements.
    const statements = executable
      .replace(/ON (?:DELETE|UPDATE) (?:RESTRICT|SET NULL|NO ACTION)/g, '')
      .replace(/'[^']*'/g, "''");
    expect(statements).not.toMatch(/\b(?:DELETE|UPDATE|TRUNCATE|DROP)\b/i);
    expect(statements).not.toMatch(/CASCADE/i);
  });

  it('only inserts with ON CONFLICT DO NOTHING', () => {
    const inserts = executable.match(/INSERT INTO "\w+"/g) ?? [];
    expect(inserts).toEqual([
      'INSERT INTO "permissions"',
      'INSERT INTO "role_permissions"',
      'INSERT INTO "role_permissions"',
    ]);
    expect(executable.match(/ON CONFLICT[^;]*DO NOTHING;/g)).toHaveLength(3);
  });

  it('is idempotent: every DDL is guarded', () => {
    expect(executable).toContain('CREATE TABLE IF NOT EXISTS "template_versions"');
    expect(executable.match(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/g)).toBeNull();
    expect(executable.match(/ADD COLUMN (?!IF NOT EXISTS)/g)).toBeNull();
    const constraints = executable.match(/ADD CONSTRAINT "(\w+)"/g) ?? [];
    expect(constraints.length).toBeGreaterThan(0);
    for (const add of constraints) {
      const name = /"(\w+)"/.exec(add)![1];
      expect(executable).toContain(`conname = '${name}'`);
    }
  });

  it('adds the columns with defaults that keep today behaviour', () => {
    expect(executable).toContain('ALTER TABLE "print_templates" ADD COLUMN IF NOT EXISTS "store_id" INTEGER;');
    // D8: every existing WhatsApp template stays active and keeps sending.
    expect(executable).toContain(
      'ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN NOT NULL DEFAULT TRUE;',
    );
    expect(executable).toContain('ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "edited_at" TIMESTAMP(6);');
  });

  it('guards channel and source of the versions and never cascades or nulls from stores', () => {
    expect(executable).toContain(`CHECK ("channel" IN ('print', 'email', 'whatsapp'))`);
    expect(executable).toContain(`CHECK ("source" IN ('original', 'manual', 'vex', 'restore', 'factory'))`);
    expect(executable).toMatch(/"template_versions_store_id_fkey"\s+FOREIGN KEY \("store_id"\) REFERENCES "stores"\("id"\) ON DELETE RESTRICT/);
    expect(executable).toMatch(/"print_templates_store_id_fkey"\s+FOREIGN KEY \("store_id"\) REFERENCES "stores"\("id"\) ON DELETE RESTRICT/);
  });

  it('grants the new permissions with the same rule as the code (all three channels, granted only)', () => {
    expect(legacyListGranting(TEMPLATES_PERMISSIONS.READ)).toEqual(
      [...LEGACY_TEMPLATES_READ_PERMISSIONS, ...LEGACY_TEMPLATES_MANAGE_PERMISSIONS].sort(),
    );
    expect(legacyListGranting(TEMPLATES_PERMISSIONS.MANAGE)).toEqual(
      [...LEGACY_TEMPLATES_MANAGE_PERMISSIONS].sort(),
    );
    const grants = executable.split('INSERT INTO "role_permissions"').slice(1);
    expect(grants).toHaveLength(2);
    for (const grant of grants) {
      // Revoked rows (granted = false) never count, and a single channel is not enough.
      expect(grant).toContain('rp."granted" = TRUE');
      expect(grant).toContain('GROUP BY rp."role_id"');
      expect(grant).toMatch(/HAVING/);
    }
    // read: one read-or-manage permission per channel; manage: the three manage ones.
    expect(grants[0]).toContain(`bool_or(p_old."name" IN ('store:settings:read', 'store:settings:update'))`);
    expect(grants[0]).toContain(`bool_or(p_old."name" IN ('store:email_templates:read', 'store:email_templates:write'))`);
    expect(grants[0]).toContain(`bool_or(p_old."name" IN ('store:social_sales:read', 'store:social_sales:manage'))`);
    expect(grants[1]).toContain('HAVING COUNT(DISTINCT p_old."name") = 3');
  });
});

describe('seed · permisos de Plantillas', () => {
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => logSpy.mockRestore());

  it('creates both rows with the same name, path and method as the migration', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);

    const rows = fake.permissions
      .filter((p) => String(p.name).startsWith('store:templates:'))
      .map((p) => [p.name, p.method, p.path, p.is_system_permission === true]);
    expect(rows).toEqual([
      ['store:templates:read', 'GET', '/api/store/templates', false],
      ['store:templates:manage', 'POST', '/api/store/templates', false],
    ]);
    for (const [name, method, path] of rows) {
      expect(executable).toContain(`('${name}',`);
      expect(executable).toMatch(new RegExp(`'${name}'[^)]*'${path}', '${method}'`));
    }
  });

  it('gives every seeded role exactly the template permissions its old ones imply', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);

    const mismatches = fake.roles
      .filter((role) => role.name !== 'super_admin')
      .map((role) => {
        const held = fake.permissionNamesOf(role.name, role.organization_id ?? null);
        const actual = held.filter((name) => name.startsWith('store:templates:')).sort();
        const expected = [...templatesPermissionsImpliedBy(held)].sort();
        return { role: role.name, actual, expected };
      })
      .filter(({ actual, expected }) => actual.join() !== expected.join());
    expect(mismatches).toEqual([]);
  });

  it('gives owner, admin and manager both; roles without the three channels none (D90)', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    const templatesOf = (role: string) =>
      fake.permissionNamesOf(role).filter((name) => name.startsWith('store:templates:')).sort();

    for (const role of ['owner', 'admin', 'manager']) {
      expect(templatesOf(role)).toEqual(['store:templates:manage', 'store:templates:read']);
    }
    // supervisor and cashier keep reading their channels through the old permission (OR).
    expect(templatesOf('supervisor')).toEqual([]);
    expect(templatesOf('cashier')).toEqual([]);
    expect(templatesOf('waiter')).toEqual([]);
    expect(templatesOf('customer')).toEqual([]);
  });

  it('H26: running the seed again only adds what the held permissions imply and never revokes', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    const roleId = fake.roles.find((r) => r.name === 'cashier')!.id;
    const idOf = (name: string) => fake.permissions.find((p) => p.name === name)!.id;
    // A role that gained the old read permission of every channel after the first run.
    for (const name of ['store:settings:read', 'store:email_templates:read', 'store:social_sales:read']) {
      fake.grants.get(roleId)!.add(idOf(name));
    }
    const before = new Set(fake.grants.get(roleId));
    await seedPermissionsAndRoles(fake.client as never);
    const after = fake.grants.get(roleId)!;
    expect(fake.permissionNamesOf('cashier').filter((n) => n.startsWith('store:templates:'))).toEqual([
      'store:templates:read',
    ]);
    for (const id of before) expect(after.has(id)).toBe(true);
  });
});
