import { readFileSync } from 'fs';
import { join } from 'path';
import { WithholdingTaxController } from './withholding-tax.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../testing/controller-permissions';

/**
 * FQ1 · TQ1.3 (I-11): los `@Permissions` de retenciones no se evaluaban (faltaba `PermissionsGuard`).
 * Reflexión: cada handler lleva `PermissionsGuard` y su `@Permissions` con un
 * nombre que existe en el seed (`permissions-roles.seed.ts`).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const EXPECTED: Record<string, string[]> = {
  'GET concepts': ['withholding:read'],
  'POST concepts': ['withholding:write'],
  'PUT concepts/:id': ['withholding:write'],
  'DELETE concepts/:id': ['withholding:delete'],
  'GET uvt-values': ['withholding:read'],
  'POST uvt-values': ['withholding:write'],
  'POST calculate': ['withholding:read'],
  'POST preview': ['withholding:read', 'store:pos:access'],
  'POST apply/:invoiceId': ['withholding:write'],
  'GET calculations': ['withholding:read'],
  'GET certificates/employee/:employeeId': ['withholding:read'],
  'GET certificates/suffered/:counterpartyType/:counterpartyId': ['withholding:read'],
  'GET certificates/:supplierId': ['withholding:read'],
  'GET stats': ['withholding:read'],
};

describe('WithholdingTaxController — guardas y permisos (TQ1.3 (I-11))', () => {
  const routes = routeHandlerPermissions(WithholdingTaxController);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(WithholdingTaxController)).toBe(true);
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

  it('el POS (store:pos:access) conserva la vista previa de la retención', () => {
    const preview = routes.find((r) => r.route === 'POST preview');
    expect(preview?.permissions).toContain('store:pos:access');
    const cashier_block = SEED.match(/const cashierPermissions = [\s\S]*?\n  \);/)?.[0] ?? '';
    expect(cashier_block).toContain('store:pos:access');
    expect(cashier_block).not.toContain('withholding:read');
  });
});
