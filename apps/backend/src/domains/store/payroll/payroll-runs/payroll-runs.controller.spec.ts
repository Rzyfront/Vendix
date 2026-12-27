import { readFileSync } from 'fs';
import { join } from 'path';
import { PayrollRunsController } from './payroll-runs.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';

/**
 * FQ1 · TQ1.2 (N-04): sin guarda, cualquier usuario de la tienda listaba, aprobaba o pagaba nóminas.
 * Reflexión: cada handler lleva `PermissionsGuard` y su `@Permissions` con un
 * nombre que existe en el seed (`permissions-roles.seed.ts`).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const EXPECTED: Record<string, string[]> = {
  'GET /': ['store:payroll:runs:read'],
  'GET stats': ['store:payroll:runs:read'],
  'GET bank-export/banks': ['store:payroll:runs:read'],
  'GET :id': ['store:payroll:runs:read'],
  'POST /': ['store:payroll:runs:create'],
  'PATCH :id': ['store:payroll:runs:manage'],
  'DELETE :id': ['store:payroll:runs:manage'],
  'GET :id/legal-values-notice': ['store:payroll:runs:read'],
  'POST :id/calculate': ['store:payroll:runs:manage'],
  'PATCH :id/approve': ['store:payroll:runs:manage'],
  'PATCH :id/revert-approval': ['store:payroll:runs:manage'],
  'PATCH :id/regularize-withholdings': ['store:payroll:runs:manage'],
  'PATCH :id/send': ['store:payroll:runs:manage'],
  'PATCH :id/pay': ['store:payroll:runs:manage'],
  'PATCH :id/cancel': ['store:payroll:runs:manage'],
  'POST :id/send-dian': ['store:payroll:runs:manage'],
  'GET :id/dian-status': ['store:payroll:runs:read'],
  'GET :id/validate-bank-data': ['store:payroll:runs:read'],
  'POST :id/items/:itemId/send-adjustment': ['store:payroll:runs:manage'],
  'POST :id/export-ach': ['store:payroll:runs:manage'],
};

describe('PayrollRunsController — guardas y permisos (TQ1.2 (N-04))', () => {
  const routes = routeHandlerPermissions(PayrollRunsController);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(PayrollRunsController)).toBe(true);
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
