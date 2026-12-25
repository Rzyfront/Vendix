import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { McpConnectionsController } from '../store/mcp/connections/mcp-connections.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/** QUI-1385 · Conectar lo propio y administrar lo de todos son permisos distintos. */
const CONNECT = 'store:integrations:mcp';
const MANAGE = 'store:integrations:mcp:manage';
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270603110100_mcp_permissions/migration.sql',
);

describe('permisos de la conexión con IA', () => {
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(['super_admin', 'owner', 'admin'])('el seed los da a %s', (role) => {
    expect(fake.permissionNamesOf(role)).toEqual(
      expect.arrayContaining([CONNECT, MANAGE]),
    );
  });

  it.each(['manager', 'supervisor', 'cashier', 'employee', 'waiter'])(
    'el seed NO los da a %s',
    (role) => {
      expect(fake.permissionNamesOf(role)).not.toContain(CONNECT);
      expect(fake.permissionNamesOf(role)).not.toContain(MANAGE);
    },
  );

  it.each([CONNECT, MANAGE])(
    'la migración concede %s a los mismos roles que el seed, solo con INSERT',
    (permission) => {
      const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
      const granted = [
        ...sql.matchAll(new RegExp(`\\('(\\w+)', '${permission}'\\)`, 'g')),
      ];
      expect(granted.map(([, role]) => role).sort()).toEqual([
        'admin',
        'owner',
        'super_admin',
      ]);
      expect(sql).toContain('r."organization_id" IS NULL');
      expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
      expect(sql.match(/ON CONFLICT/g)).toHaveLength(2);
      expect(sql).not.toMatch(/\b(UPDATE|TRUNCATE|DROP|CASCADE|DELETE FROM)\b/);
    },
  );

  it.each([
    ['settings', CONNECT],
    ['list', CONNECT],
    ['create', CONNECT],
    ['revoke', CONNECT],
    ['activity', CONNECT],
    ['updateSettings', MANAGE],
  ] as const)('%s exige %s', (method, permission) => {
    expect(
      new Reflector().get<string[]>(
        PERMISSIONS_KEY,
        McpConnectionsController.prototype[method],
      ),
    ).toEqual([permission]);
  });
});
