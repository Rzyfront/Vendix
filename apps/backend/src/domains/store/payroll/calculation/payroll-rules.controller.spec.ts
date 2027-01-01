import { readFileSync } from 'fs';
import { join } from 'path';
import { PayrollRulesController } from './payroll-rules.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';

/**
 * FQ1 · TQ1.2 (N-04): las reglas de nómina se leían y cambiaban sin permiso.
 * Reflexión: cada handler lleva `PermissionsGuard` y su `@Permissions` con un
 * nombre que existe en el seed (`permissions-roles.seed.ts`).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const EXPECTED: Record<string, string[]> = {
  'GET /': ['store:payroll:rules:read'],
  'GET available-updates': ['store:payroll:rules:read'],
  'POST :year/apply-defaults': ['store:payroll:rules:update'],
  'GET :year': ['store:payroll:rules:read'],
  'GET :year/legal-minimums': ['store:payroll:rules:read'],
  'PATCH :year': ['store:payroll:rules:update'],
};

describe('PayrollRulesController — guardas y permisos (TQ1.2 (N-04))', () => {
  const routes = routeHandlerPermissions(PayrollRulesController);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(PayrollRulesController)).toBe(true);
  });

  it('cada handler HTTP declara exactamente el permiso esperado', () => {
    const actual = Object.fromEntries(routes.map((r) => [r.route, r.permissions]));
    expect(actual).toEqual(EXPECTED);
  });

  it('ningún handler queda con @Permissions vacío', () => {
    expect(routes.filter((r) => r.permissions.length === 0)).toEqual([]);
  });

  it('todos los permisos existen en el seed', () => {
    const names = [...new Set(routes.flatMap((r) => r.permissions))];
    expect(names.filter((n) => !SEED.includes(`name: '${n}'`))).toEqual([]);
  });
});
