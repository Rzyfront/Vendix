import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { ShippingController } from '../store/shipping/shipping.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/**
 * Hotfix pos-direccion-cliente (12-dic-2026, P2).
 *
 * Como dueño de la tienda, quiero que solo owner, admin, manager y supervisor
 * (o el rol al que yo se lo asigne) puedan poner a mano el precio del envío, para que el cajero cobre
 * siempre la tarifa configurada.
 */
const PERMISSION = 'store:pos:shipping_price_override';
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270314090000_pos_shipping_price_override_permission/migration.sql',
);

describe('permiso store:pos:shipping_price_override', () => {
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(['owner', 'admin', 'manager', 'supervisor'])('el seed lo da a %s', (role) => {
    expect(fake.permissionNamesOf(role)).toContain(PERMISSION);
  });

  it.each(['cashier', 'employee', 'waiter'])(
    'el seed NO lo da a %s',
    (role) => {
      expect(fake.permissionNamesOf(role)).not.toContain(PERMISSION);
    },
  );

  it('la migración crea el permiso y lo da solo a owner/admin/manager/supervisor de sistema, idempotente y solo con INSERT', () => {
    const executable = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    expect(executable).toContain(`'${PERMISSION}'`);
    expect(executable).toContain(
      `r."name" IN ('owner', 'admin', 'manager', 'supervisor')`,
    );
    expect(executable).toContain(`r."organization_id" IS NULL`);
    expect(executable).toContain('ON CONFLICT ("role_id", "permission_id") DO NOTHING');
    expect(executable.match(/ON CONFLICT/g)).toHaveLength(2);
    expect(executable).not.toMatch(/cashier/);
    expect(executable).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|CASCADE)\b/i);
  });

  it('POST /store/shipping/manual-quote exige el permiso específico (no los del POS)', () => {
    const required = new Reflector().get<string[]>(
      PERMISSIONS_KEY,
      ShippingController.prototype.quoteManualShipping,
    );
    expect(required).toEqual([PERMISSION]);
  });
});
