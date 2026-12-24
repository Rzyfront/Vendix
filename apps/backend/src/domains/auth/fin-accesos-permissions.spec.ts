import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type ExecutionContext, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { ReconciliationController } from '../store/accounting/bank-reconciliation/reconciliation.controller';
import { BankAccountsController } from '../store/payments/controllers/bank-accounts.controller';
import { StorePaymentMethodsController } from '../store/payments/controllers/store-payment-methods.controller';
import { PaymentsController } from '../store/payments/payments.controller';
import { ProductTaxesController } from '../store/products/tax-review/product-taxes.controller';
import { PermissionsGuard } from './guards/permissions.guard';

/**
 * T37.5, T37.6 y T37.7: quién aprueba impuestos y ajustes, y quién ve Métodos
 * de pago. Corre el seed real y el `PermissionsGuard` real, por rol.
 */
const TAXES = 'store:products:taxes:approve';
const ADJUSTMENTS = 'store:accounting:bank_reconciliation:approve_adjustments';
const METHODS = 'store:payment_methods:manage';
const HOLDERS: Record<string, string[]> = {
  [TAXES]: ['accountant', 'owner', 'super_admin'],
  [ADJUSTMENTS]: ['accountant', 'owner', 'super_admin'],
  [METHODS]: ['admin', 'manager', 'owner', 'super_admin'],
};
const ROLES = [
  'super_admin',
  'owner',
  'admin',
  'manager',
  'accountant',
  'supervisor',
  'cashier',
  'employee',
  'waiter',
  'fiscal_supervisor',
];

type Controller = { prototype: object };
const TAX_WRITES = ['applyExcel', 'revert'];
const ADJUSTMENT_WRITES = [
  'approveAdjustments',
  'manualAdjustment',
  'discardAdjustment',
];
const METHOD_SCREEN = [
  'getAvailable',
  'getStats',
  'reEnable',
  'enable',
  'update',
  'disable',
  'remove',
  'reorder',
];
const PROTECTED: Array<[string, Controller, string[]]> = [
  [TAXES, ProductTaxesController, TAX_WRITES],
  [ADJUSTMENTS, ReconciliationController, ADJUSTMENT_WRITES],
  [METHODS, StorePaymentMethodsController, METHOD_SCREEN],
  [METHODS, PaymentsController, ['createStorePaymentMethod']],
];

const guard = new PermissionsGuard(new Reflector());
/** La ruta y el método salen del propio decorador, como en Nest. */
function allows(controller: Controller, method: string, permissions: string[]) {
  const handler = (controller.prototype as Record<string, unknown>)[
    method
  ] as object;
  const verb = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'][
    Reflect.getMetadata('method', handler) as number
  ];
  const base = Reflect.getMetadata('path', controller) as string;
  const sub = Reflect.getMetadata('path', handler) as string;
  const path = `/api/${base}/${sub}`.replace(/\/+$/, '');
  const request = {
    method: verb,
    route: { path },
    user: {
      roles: ['rol del negocio'],
      permissions: permissions.map((name) => ({
        ...rows.get(name),
        name,
        status: 'active',
      })),
    },
  };
  try {
    return guard.canActivate({
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);
  } catch (error) {
    denied = (error as { errorCode: string }).errorCode;
    return false;
  }
}

let denied: string;
let fake: ReturnType<typeof fakeSeedClient>;
let rows: Map<string, { path: string; method: string }>;

describe('accesos de finanzas por rol (T37.5, T37.6, T37.7)', () => {
  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    const all = (await fake.client.permissions.findMany()) as Array<{
      name: string;
      path: string;
      method: string;
    }>;
    rows = new Map(all.map((row) => [row.name, row]));
  });
  afterAll(() => jest.restoreAllMocks());

  it.each(Object.entries(HOLDERS))('el seed da %s solo a %j', (name, roles) => {
    expect(
      ROLES.filter((role) => fake.permissionNamesOf(role).includes(name)).sort(),
    ).toEqual(roles);
  });

  it('la migración crea las mismas filas y concede a los mismos roles, solo con INSERT', () => {
    const sql = readFileSync(
      resolve(
        __dirname,
        '../../../prisma/migrations/20270501090200_owner_accountant_approvals_and_payment_methods/migration.sql',
      ),
      'utf8',
    ).replace(/^\s*--[^\n]*/gm, '');
    for (const [name, roles] of Object.entries(HOLDERS)) {
      const granted = [...sql.matchAll(/\('(\w+)', '([\w:]+)'\)/g)].filter(
        (match) => match[2] === name,
      );
      expect(granted.map((match) => match[1]).sort()).toEqual(roles);
      expect(sql).toContain(`'${rows.get(name)!.path}'`);
    }
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql.match(/ON CONFLICT/g)).toHaveLength(2);
    expect(sql).not.toMatch(/\b(UPDATE|TRUNCATE|DROP|CASCADE|DELETE)\b/);
  });

  describe.each(PROTECTED)('%s', (permission, controller, methods) => {
    it.each(methods)('%s: pasan solo los roles con el permiso', (method) => {
      expect(
        ROLES.filter((role) =>
          allows(controller, method, fake.permissionNamesOf(role)),
        ).sort(),
      ).toEqual(HOLDERS[permission]);
    });

    it.each(methods)(
      '%s: un rol creado por el negocio entra solo si tiene ese permiso',
      (method) => {
        // El peor caso: el negocio le copió todo lo del gerente menos este.
        const custom = fake
          .permissionNamesOf('manager')
          .filter((name) => name !== permission);
        expect(allows(controller, method, custom)).toBe(false);
        expect(allows(controller, method, [permission])).toBe(true);
      },
    );
  });

  it('el rechazo dice quién puede; con permisos alternativos sigue el genérico', () => {
    const none = ['store:users:read'];
    for (const permissions of [none, []]) {
      for (const [controller, method, code] of [
        [ReconciliationController, 'approveAdjustments', 'AUTH_PERM_ADJUSTMENTS_001'],
        [StorePaymentMethodsController, 'update', 'AUTH_PERM_PAYMENT_METHODS_001'],
        [StorePaymentMethodsController, 'getEnabled', 'AUTH_PERM_001'],
        [ReconciliationController, 'explain', 'AUTH_PERM_001'],
      ] as Array<[Controller, string, string]>) {
        expect(allows(controller, method, permissions)).toBe(false);
        expect(denied).toBe(code);
      }
    }
  });

  it('el gerente conserva cruzar, buscar causas, cerrar y contabilizar asientos', () => {
    const manager = fake.permissionNamesOf('manager');
    for (const method of ['adjustments', 'explain', 'complete', 'report']) {
      expect(allows(ReconciliationController, method, manager)).toBe(true);
    }
    expect(manager).toEqual(
      expect.arrayContaining([
        'store:accounting:journal_entries:post',
        'store:products:bulk_update',
        'store:products:update',
        'store:settings:write',
      ]),
    );
  });

  it('el gerente prepara el Excel de impuestos y el contador lo hace completo', () => {
    const manager = fake.permissionNamesOf('manager');
    const accountant = fake.permissionNamesOf('accountant');
    for (const method of ['exportExcel', 'previewExcel', 'changes']) {
      expect(allows(ProductTaxesController, method, manager)).toBe(true);
      expect(allows(ProductTaxesController, method, accountant)).toBe(true);
    }
  });

  it('cobrar sigue igual: la lista de métodos se lee sin el permiso nuevo', () => {
    for (const method of ['getEnabled', 'findOne']) {
      expect(
        allows(StorePaymentMethodsController, method, ['store:settings:read']),
      ).toBe(true);
    }
    const cashier = fake.permissionNamesOf('cashier');
    expect(allows(StorePaymentMethodsController, 'getEnabled', cashier)).toBe(
      true,
    );
  });

  it('un rol del negocio solo con Métodos de pago abre y usa toda la pantalla', () => {
    for (const method of ['getAvailable', 'getStats', 'getEnabled', 'findOne']) {
      expect(
        allows(StorePaymentMethodsController, method, [
          'store:payment_methods:manage',
        ]),
      ).toBe(true);
    }
    for (const method of ['list', 'create', 'update', 'close']) {
      expect(allows(BankAccountsController, method, [METHODS])).toBe(true);
    }
    expect(allows(BankAccountsController, 'create', ['store:settings:write'])).toBe(true);
    expect(allows(BankAccountsController, 'create', ['store:settings:read'])).toBe(false);
  });
});
