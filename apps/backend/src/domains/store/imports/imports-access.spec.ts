import { readFileSync } from 'fs';
import { join } from 'path';
import { seedPermissionsAndRoles } from '../../../../prisma/seeds/permissions-roles.seed';
import { seedDefaultTemplates } from '../../../../prisma/seeds/default-templates.seed';
import { MODULE_INDUSTRIES } from '../../../common/access/module-industries';
import { ROLE_DEFAULT_PANEL_UI_KEYS } from '../../../common/utils/role-panel-defaults.util';
import { getDefaultStoreSettings } from '../settings/defaults/default-store-settings';
import {
  IMPORT_PERMISSIONS,
  IMPORTS_PANEL_UI_KEY,
} from './contracts/imports-contract';

/**
 * T0.2 (odd/tasks/importador-universal.md, S12 · §7, §10.1).
 *
 * Como dueño, administrador o gerente de una tienda, cuando Vendix siembra
 * permisos en un deploy, quiero recibir los del importador que me tocan y ver
 * el menú «Importador» en mis tiendas nuevas, para poder importar, consultar el
 * historial y deshacer sin pedir accesos a soporte. El archivo original (D21)
 * lo descargan el dueño y el administrador, y solo el dueño lo elimina. Los
 * roles operativos (cajero, empleado, supervisor…) no reciben ninguno.
 *
 * Corre los seeds REALES contra un cliente en memoria.
 */

type Row = Record<string, any>;

function fakeSeedClient() {
  const permissions: Row[] = [];
  const roles: Row[] = [];
  const templates: Row[] = [];
  const grants = new Map<number, Set<number>>();
  let nextPermissionId = 1;
  let nextRoleId = 1;

  const client = {
    organizations: {
      findFirst: jest.fn(async () => null),
    },
    permissions: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const row = permissions.find((p) => p.name === where.name);
        return row ? { id: row.id } : null;
      }),
      create: jest.fn(async ({ data }: Row) => {
        // Mirrors the DB unique constraint on (path, method).
        if (permissions.some((p) => p.path === data.path && p.method === data.method)) {
          throw Object.assign(new Error('unique (path, method)'), { code: 'P2002' });
        }
        const row = { ...data, id: nextPermissionId++, status: 'active' };
        permissions.push(row);
        return row;
      }),
      findMany: jest.fn(async (args: Row = {}) => {
        const names: string[] | undefined = args.where?.name?.in;
        return permissions
          .filter((p) => !names || names.includes(p.name))
          .map((p) => ({ ...p }));
      }),
    },
    roles: {
      findFirst: jest.fn(
        async ({ where }: Row) =>
          roles.find(
            (r) =>
              r.name === where.name &&
              (r.organization_id ?? null) === (where.organization_id ?? null) &&
              (where.store_id === undefined || (r.store_id ?? null) === where.store_id),
          ) ?? null,
      ),
      create: jest.fn(async ({ data }: Row) => {
        const row = { ...data, id: nextRoleId++ };
        roles.push(row);
        return row;
      }),
      // QUI-1199 templates derivation: every role but super_admin.
      findMany: jest.fn(async ({ where }: Row = {}) =>
        roles
          .filter((r) => where?.name?.not === undefined || r.name !== where.name.not)
          .map((r) => ({ id: r.id, name: r.name })),
      ),
    },
    role_permissions: {
      // Every grant of this fake is active (`granted = true`).
      findMany: jest.fn(async ({ where }: Row) =>
        [...(grants.get(where.role_id) ?? new Set<number>())].map((id) => ({
          permissions: { name: permissions.find((p) => p.id === id)?.name as string },
        })),
      ),
      createMany: jest.fn(async ({ data }: Row) => {
        let count = 0;
        for (const { role_id, permission_id } of data as Row[]) {
          const set = grants.get(role_id) ?? new Set<number>();
          if (!set.has(permission_id)) count++;
          set.add(permission_id);
          grants.set(role_id, set);
        }
        return { count };
      }),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    default_templates: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: Row) => {
        templates.push(data);
        return data;
      }),
    },
  };

  const permissionNamesOf = (roleName: string) => {
    const role = roles.find((r) => r.name === roleName && (r.organization_id ?? null) === null);
    if (!role) throw new Error(`role ${roleName} not seeded`);
    const ids = grants.get(role.id) ?? new Set<number>();
    return permissions.filter((p) => ids.has(p.id)).map((p) => p.name as string);
  };

  return { client, permissions, roles, templates, permissionNamesOf };
}

/**
 * `PANEL_UI_FALLBACK` is the source of the panel_ui whitelist
 * (`PANEL_UI_ALLOWED_KEYS`) and of the defaults. It is a private field of a
 * Prisma-injected service, so it is read from source, as the drift spec does.
 */
function fallbackKeys(appType: 'STORE_ADMIN' | 'ORG_ADMIN'): Record<string, string> {
  const source = readFileSync(
    join(__dirname, '../../../common/services/default-panel-ui.service.ts'),
    'utf8',
  );
  const start = source.indexOf(`${appType}: {`);
  expect(start).toBeGreaterThan(-1);
  const block = source.slice(start, source.indexOf('\n      },', start));
  return Object.fromEntries(
    [...block.matchAll(/^\s*([a-z0-9_]+):\s*(true|false)/gm)].map((m) => [m[1], m[2]]),
  );
}

const IMPORT_NAMES: readonly string[] = Object.values(IMPORT_PERMISSIONS);

/** Permisos del importador de CADA rol de sistema, escritos uno a uno (§11.1). */
const EXPECTED_BY_ROLE: Record<string, string[]> = {
  super_admin: [
    'store:imports:use',
    'store:imports:read',
    'store:imports:revert',
    'store:imports:archive:read',
    'store:imports:archive:delete',
    'store:imports:archive:export',
  ],
  owner: [
    'store:imports:use',
    'store:imports:read',
    'store:imports:revert',
    'store:imports:archive:read',
    'store:imports:archive:delete',
    'store:imports:archive:export',
  ],
  admin: [
    'store:imports:use',
    'store:imports:read',
    'store:imports:revert',
    'store:imports:archive:read',
    'store:imports:archive:export',
  ],
  manager: ['store:imports:use', 'store:imports:read', 'store:imports:revert'],
  supervisor: [],
  cashier: [],
  employee: [],
  waiter: [],
  kitchen: [],
  receptionist: [],
  housekeeper: [],
  carrier: [],
  customer: [],
  fiscal_supervisor: [],
  accountant: [],
  plant_manager: [],
  production_planner: [],
  production_operator: [],
};

describe('Importador · permisos store:imports:* y panel_ui settings_imports (T0.2)', () => {
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => logSpy.mockRestore());

  it('siembra los seis permisos con su ruta y método, sin chocar con otra fila', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as any);

    const rows = fake.permissions
      .filter((p) => IMPORT_NAMES.includes(p.name))
      .map((p) => [p.name, p.method, p.path, p.is_system_permission]);
    expect(rows).toEqual([
      ['store:imports:use', 'POST', '/api/store/imports', false],
      ['store:imports:read', 'GET', '/api/store/imports', false],
      ['store:imports:revert', 'POST', '/api/store/imports/:id/revert', false],
      [
        'store:imports:archive:read',
        'GET',
        '/api/store/imports/:public_id/sources/:source_id/original',
        false,
      ],
      [
        'store:imports:archive:delete',
        'DELETE',
        '/api/store/imports/:public_id/sources/:source_id/original',
        false,
      ],
      ['store:imports:archive:export', 'POST', '/api/store/imports/archive/:archive_id/export', false],
    ]);
  });

  it('cada rol de sistema recibe exactamente los suyos', async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as any);

    const held = Object.fromEntries(
      fake.roles
        .filter((r) => r.organization_id == null)
        .map((r) => [
          r.name,
          fake.permissionNamesOf(r.name).filter((n) => n.startsWith('store:imports:')),
        ]),
    );
    expect(held).toEqual(EXPECTED_BY_ROLE);
  });

  it('settings_imports es un módulo de todas las industrias', () => {
    expect(IMPORTS_PANEL_UI_KEY).toBe('settings_imports');
    expect(MODULE_INDUSTRIES[IMPORTS_PANEL_UI_KEY]).toBe('all');
  });

  it('settings_imports es una clave conocida y visible por defecto en STORE_ADMIN', () => {
    expect(fallbackKeys('STORE_ADMIN')[IMPORTS_PANEL_UI_KEY]).toBe('true');
    expect(fallbackKeys('ORG_ADMIN')[IMPORTS_PANEL_UI_KEY]).toBeUndefined();
  });

  it('el gerente la tiene por defecto y los roles operativos no', () => {
    const storeRoles = ROLE_DEFAULT_PANEL_UI_KEYS.STORE_ADMIN;
    expect(storeRoles.manager).toContain(IMPORTS_PANEL_UI_KEY);
    for (const role of ['supervisor', 'cashier', 'waiter', 'kitchen', 'carrier', 'employee']) {
      expect({ role, has: storeRoles[role]?.includes(IMPORTS_PANEL_UI_KEY) ?? false })
        .toEqual({ role, has: false });
    }
  });

  it('las tiendas nuevas nacen con settings_imports visible', () => {
    const panelUi = getDefaultStoreSettings().panel_ui as Record<string, Record<string, boolean>>;
    expect(panelUi.STORE_ADMIN[IMPORTS_PANEL_UI_KEY]).toBe(true);
  });

  it('la plantilla user_settings_default incluye settings_imports en STORE_ADMIN', async () => {
    const fake = fakeSeedClient();
    await seedDefaultTemplates(fake.client as any);

    const userDefault = fake.templates.find((t) => t.template_name === 'user_settings_default');
    expect(userDefault?.template_data.panel_ui.STORE_ADMIN[IMPORTS_PANEL_UI_KEY]).toBe(true);
  });
});
