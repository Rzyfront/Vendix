import { readFileSync } from 'fs';
import { join } from 'path';
import { PilaReportController } from './pila-report.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';

/**
 * FQ1 · TQ1.2 (N-04): los `@Permissions` de PILA no se evaluaban (faltaba la guarda).
 * Reflexión: cada handler lleva `PermissionsGuard` y su `@Permissions` con un
 * nombre que existe en el seed (`permissions-roles.seed.ts`).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const EXPECTED: Record<string, string[]> = {
  'GET report': ['store:payroll:runs:read'],
  'GET generate': ['store:payroll:runs:read'],
  'GET export': ['store:payroll:runs:read'],
  'GET flat-file': ['store:payroll:runs:read'],
  'GET submissions': ['store:payroll:runs:read'],
};

describe('PilaReportController — guardas y permisos (TQ1.2 (N-04))', () => {
  const routes = routeHandlerPermissions(PilaReportController);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(PilaReportController)).toBe(true);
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
