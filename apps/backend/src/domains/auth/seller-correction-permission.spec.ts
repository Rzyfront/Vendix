import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { OrdersController } from '../store/orders/orders.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/** QUI-1284 · Solo quien administra usuarios corrige el vendedor de una orden. */
const PERMISSION = 'store:orders:seller:update';
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270410120500_orders_seller_update_permission/migration.sql',
);

describe(`permiso ${PERMISSION}`, () => {
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(['super_admin', 'owner', 'admin'])('el seed lo da a %s', (role) => {
    expect(fake.permissionNamesOf(role)).toContain(PERMISSION);
  });

  it.each(['manager', 'supervisor', 'cashier', 'employee', 'waiter'])(
    'el seed NO lo da a %s',
    (role) => {
      expect(fake.permissionNamesOf(role)).not.toContain(PERMISSION);
    },
  );

  it('el gerente filtra reportes por persona sin poder leer usuarios', () => {
    const manager = fake.permissionNamesOf('manager');
    expect(manager).toContain('store:analytics:read');
    expect(manager).not.toContain('store:users:read');
  });

  it('la migración concede lo mismo que el seed, solo a roles de sistema y solo con INSERT', () => {
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const granted = [...sql.matchAll(/\('(\w+)', 'store:orders:seller:update'\)/g)];
    expect(granted.map(([, role]) => role).sort()).toEqual([
      'admin',
      'owner',
      'super_admin',
    ]);
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql.match(/ON CONFLICT/g)).toHaveLength(2);
    expect(sql).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|CASCADE)\b/);
  });

  it('PATCH /store/orders/:id/seller lo exige', () => {
    expect(
      new Reflector().get<string[]>(
        PERMISSIONS_KEY,
        OrdersController.prototype.updateSeller,
      ),
    ).toEqual([PERMISSION]);
  });
});
