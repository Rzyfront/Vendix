import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Reflector } from '@nestjs/core';
import { BANK_RECONCILIATION_CAUSES_APPLICATION } from '../../../prisma/seeds/bank-reconciliation-ai.application';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { ReconciliationController } from '../store/accounting/bank-reconciliation/reconciliation.controller';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';

/** QUI-1330 (P5, P11) · Reabrir y aprobar ajustes no van con el de conciliar. */
const REOPEN = 'store:accounting:bank_reconciliation:reopen';
const APPROVE = 'store:accounting:bank_reconciliation:approve_adjustments';
const ROLES = ['accountant', 'admin', 'owner', 'super_admin'];
const sqlOf = (name: string) =>
  readFileSync(
    resolve(__dirname, `../../../prisma/migrations/${name}/migration.sql`),
    'utf8',
  ).replace(/^\s*--[^\n]*/gm, '');

describe('permisos de la conciliación bancaria', () => {
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  it.each(ROLES)('el seed deja reabrir a %s', (role) => {
    expect(fake.permissionNamesOf(role)).toContain(REOPEN);
  });

  it.each([
    'manager',
    'supervisor',
    'cashier',
    'employee',
    'fiscal_supervisor',
  ])('el seed NO deja reabrir a %s', (role) => {
    expect(fake.permissionNamesOf(role)).not.toContain(REOPEN);
  });

  it('la migración lo concede a los mismos roles, solo con INSERT', () => {
    const sql = sqlOf('20270430090200_bank_reconciliation_reopen_permission');
    const granted = [
      ...sql.matchAll(new RegExp(`\\('(\\w+)', '${REOPEN}'\\)`, 'g')),
    ];
    expect(granted.map(([, role]) => role).sort()).toEqual(ROLES);
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql.match(/ON CONFLICT/g)).toHaveLength(2);
    expect(sql).not.toMatch(/\b(UPDATE|TRUNCATE|DROP|CASCADE|DELETE)\b/);
  });

  it.each([
    ['reopen', REOPEN],
    ['approveAdjustments', APPROVE],
    ['manualAdjustment', APPROVE],
    ['discardAdjustment', APPROVE],
    ['adjustments', 'store:accounting:bank_reconciliation:read'],
    ['report', 'store:accounting:bank_reconciliation:read'],
    ['explain', 'store:accounting:bank_reconciliation:update'],
    ['complete', 'store:accounting:bank_reconciliation:update'],
  ] as const)('%s exige %s', (method, permission) => {
    expect(
      new Reflector().get<string[]>(
        PERMISSIONS_KEY,
        ReconciliationController.prototype[method],
      ),
    ).toEqual([permission]);
  });

  it('la aplicación de IA nace apagada, igual en el seed y en la migración', () => {
    const app = BANK_RECONCILIATION_CAUSES_APPLICATION;
    const sql = sqlOf('20270430090300_bank_reconciliation_causes_ai_app');
    expect(app.is_active).toBe(false);
    expect(sql).toMatch(/"ai_model_type_enum", false,/);
    for (const text of [
      app.key,
      app.name,
      app.description,
      app.system_prompt,
    ]) {
      expect(sql).toContain(text);
    }
  });
});
