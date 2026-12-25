import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { AttendanceController } from '../store/attendance/attendance.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/** QUI-1375 · Ver lo propio es de todo el personal; lo demás, de dueño y administrador. */
const SELF = 'store:attendance:self';
const READ = 'store:attendance:read';
const CORRECT = 'store:attendance:correct';
const CONFIGURE = 'store:attendance:configure';
const ALL = [SELF, READ, CORRECT, CONFIGURE];
const ADMINS = ['super_admin', 'owner', 'admin'];
const STAFF = [
  'manager',
  'supervisor',
  'employee',
  'cashier',
  'carrier',
  'waiter',
  'kitchen',
  'receptionist',
  'housekeeper',
  'fiscal_supervisor',
  'accountant',
  'plant_manager',
  'production_planner',
  'production_operator',
];
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270501090100_attendance_permissions/migration.sql',
);

describe('permisos de Asistencia', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  const held = (role: string) =>
    fake
      .permissionNamesOf(role)
      .filter((name) => name.startsWith('store:attendance:'))
      .sort();

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(ADMINS)('el seed da los cuatro a %s', (role) => {
    expect(held(role)).toEqual([...ALL].sort());
  });

  it.each(STAFF)('el seed da a %s solo ver lo suyo', (role) => {
    expect(held(role)).toEqual([SELF]);
  });

  it('un cliente no recibe ninguno', () => {
    expect(held('customer')).toEqual([]);
  });

  it('la migración concede lo mismo que el seed, solo con INSERT', () => {
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const granted = [...sql.matchAll(/\('(\w+)', '(store:attendance:\w+)'\)/g)]
      .map(([, role, permission]) => `${role} ${permission}`)
      .sort();
    expect(granted).toEqual(
      [...ADMINS, ...STAFF]
        .flatMap((role) => held(role).map((name) => `${role} ${name}`))
        .sort(),
    );
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql.match(/ON CONFLICT/g)).toHaveLength(2);
    expect(sql).not.toMatch(/\b(UPDATE|TRUNCATE|DROP|CASCADE|DELETE FROM)\b/);
  });

  it.each([
    ['live', READ],
    ['people', READ],
    ['records', READ],
    ['export', READ],
    ['history', READ],
    ['correct', CORRECT],
    ['getSettings', CONFIGURE],
    ['saveSettings', CONFIGURE],
    ['testLocation', CONFIGURE],
    ['exclusions', CONFIGURE],
    ['exclude', CONFIGURE],
    ['removeExclusion', CONFIGURE],
  ] as const)('%s exige %s', (method, permission) => {
    expect(
      new Reflector().get<string[]>(
        PERMISSIONS_KEY,
        AttendanceController.prototype[method],
      ),
    ).toEqual([permission]);
  });

  it('M3 · lo propio no pide permiso: un rol personalizado también lo ve', () => {
    for (const method of [
      'status',
      'consent',
      'acceptConsent',
      'checkIn',
      'checkOut',
      'mine',
    ] as const) {
      expect(
        new Reflector().get(
          PERMISSIONS_KEY,
          AttendanceController.prototype[method],
        ),
      ).toBeUndefined();
    }
  });
});
