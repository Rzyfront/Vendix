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
  'DELETE uvt-values/:year': ['withholding:write'],
  'GET official-concepts': ['withholding:read'],
  'POST official-concepts/:code/follow': ['withholding:write'],
  'DELETE concepts/:id/official': ['withholding:write'],
  'POST calculate': ['withholding:read'],
  'POST preview': [
    'withholding:read',
    'store:pos:access',
    'store:cash_registers:open_session',
  ],
  'GET purchase-notice/:purchaseOrderId': [
    'withholding:read',
    'store:orders:purchase_orders:pay',
    'store:accounts_payable:payment',
  ],
  'GET support-document-notice/:invoiceId': [
    'withholding:read',
    'store:orders:purchase_orders:pay',
    'store:accounts_payable:payment',
  ],
  'POST apply/:invoiceId': ['withholding:write'],
  // R9 · DT-76 — retención tardía: ver y decidir.
  'GET late': ['withholding:read'],
  'POST late/:id/resolve': ['withholding:write'],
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

  // RQ1.8: todos los roles del seed que cobran en el POS siguen viendo la
  // retención del carrito. La guarda evalúa con OR, así que basta con que el
  // rol tenga uno de los permisos del handler.
  const POS_ROLE_BLOCKS: Record<string, RegExp> = {
    cashier: /const cashierPermissions = [\s\S]*?\n  \);/,
    employee: /const employeePermissions = [\s\S]*?\n  \);/,
    carrier: /const carrierPermissions = [\s\S]*?\n  \);/,
    waiter: /const waiterPermissionNames: string\[\] = \[[\s\S]*?\n  \];/,
  };

  it.each(Object.keys(POS_ROLE_BLOCKS))(
    'el rol %s del seed pasa la vista previa de la retención (POST preview)',
    (role) => {
      const block = SEED.match(POS_ROLE_BLOCKS[role])?.[0] ?? '';
      expect(block).not.toBe('');
      const preview = routes.find((r) => r.route === 'POST preview');
      const granted = (preview?.permissions ?? []).filter((n) => block.includes(`'${n}'`));
      expect(granted.length).toBeGreaterThan(0);
    },
  );

  it('employee no recibe withholding:read: la vista previa no abre el resto del módulo', () => {
    const block = SEED.match(POS_ROLE_BLOCKS.employee)?.[0] ?? '';
    expect(block).not.toContain("'withholding:read'");
    const others = routes.filter((r) => r.route !== 'POST preview');
    expect(others.every((r) => !r.permissions.some((n) => block.includes(`'${n}'`)))).toBe(true);
  });
});
