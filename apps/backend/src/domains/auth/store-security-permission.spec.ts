import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { StoreSecurityController } from '../store/security/store-security.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/** QUI-1228 · Ver y cerrar son permisos distintos, solo de quien administra usuarios. */
const READ = 'store:security:read';
const CLOSE = 'store:security:sessions:close';
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270426083000_store_security_permissions/migration.sql',
);

describe('permisos de Seguridad de la tienda', () => {
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(['super_admin', 'owner', 'admin'])('el seed los da a %s', (role) => {
    expect(fake.permissionNamesOf(role)).toEqual(
      expect.arrayContaining([READ, CLOSE]),
    );
  });

  it.each(['manager', 'supervisor', 'cashier', 'employee', 'waiter'])(
    'el seed NO los da a %s',
    (role) => {
      expect(fake.permissionNamesOf(role)).not.toContain(READ);
      expect(fake.permissionNamesOf(role)).not.toContain(CLOSE);
    },
  );

  it.each([READ, CLOSE])(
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
    ['sessions', READ],
    ['loginAttempts', READ],
    ['audit', READ],
    ['people', READ],
    ['closeOne', CLOSE],
    ['closeUser', CLOSE],
    ['closeOthers', CLOSE],
  ] as const)('%s exige %s', (method, permission) => {
    expect(
      new Reflector().get<string[]>(
        PERMISSIONS_KEY,
        StoreSecurityController.prototype[method],
      ),
    ).toEqual([permission]);
  });
});
