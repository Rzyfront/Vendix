import { Reflector } from '@nestjs/core';
import { ExecutionContext } from '@nestjs/common';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { VendixHttpException } from 'src/common/errors';

// El controlador se importa solo para leer los `@Permissions` REALES de sus
// handlers; sus servicios no hacen falta (y arrastrarían Prisma).
jest.mock('./addresses.service', () => ({ AddressesService: class {} }));
jest.mock('./dian-municipalities.service', () => ({
  DianMunicipalitiesService: class {},
}));
jest.mock('@common/responses/response.service', () => ({
  ResponseService: class {},
}));

import { AddressesController } from './addresses.controller';

/**
 * Hotfix «No pudimos cargar los departamentos DANE» en el POS.
 *
 * Como mesero (rol `waiter`) en el POS de la tienda, quiero elegir
 * departamento y ciudad del domicilio en «Finalizar venta» para registrar la
 * venta con envío. El rol `waiter` vende (`store:pos:access`,
 * `store:customers:create`) pero no tiene `store:addresses:read`, y los
 * catálogos DANE lo exigían: 403 en producción.
 *
 * Estos specs fijan, con la metadata real del controlador y el guard real:
 * - los 3 endpoints de catálogo (departamentos, municipios y `resolve`) abren
 *   para quien vende en el POS o crea clientes/direcciones;
 * - siguen cerrados para el `customer` de la tienda en línea y para quien no
 *   tiene ninguno de esos permisos;
 * - el resto de `/store/addresses` NO se abrió (sigue en `store:addresses:*`);
 * - el super-admin sigue pasando por su bypass.
 */
describe('AddressesController — permisos de los catálogos DANE', () => {
  const reflector = new Reflector();
  let guard: PermissionsGuard;

  const DANE_HANDLERS = [
    'listDianDepartments',
    'searchDianMunicipalities',
    'resolveDianMunicipality',
  ] as const;

  const named = (name: string) => ({
    name,
    path: '/api/unrelated',
    method: 'GET',
    status: 'active',
  });

  // Permisos del rol `waiter` tal como los siembra `permissions-roles.seed.ts`
  // (los relevantes para el POS): sin ningún `store:addresses:*`.
  const WAITER = [
    named('store:pos:access'),
    named('store:orders:create'),
    named('store:orders:read'),
    named('store:orders:update'),
    named('store:orders:order_flow:create'),
    named('store:customers:create'),
    named('store:customers:read'),
    named('store:products:read'),
  ];

  // Mesero que solo PREVENDE: guarda órdenes pero no cobra en el POS (sin
  // `store:pos:access`), no crea clientes y no tiene permisos de direcciones.
  const WAITER_PRESALE_ONLY = [
    named('store:orders:create'),
    named('store:orders:read'),
    named('store:orders:update'),
    named('store:orders:order_flow:create'),
    named('store:products:read'),
  ];

  // `customer` de la tienda en línea: crea órdenes pero no vende en el POS.
  const CUSTOMER = [
    named('store:orders:create'),
    named('store:orders:read'),
    named('store:products:read'),
    named('organization:addresses:read'),
  ];

  const handler = (name: keyof AddressesController) =>
    AddressesController.prototype[name] as unknown as () => unknown;

  function attempt(
    handlerName: keyof AddressesController,
    user: { roles: string[]; permissions: Array<Record<string, unknown>> },
  ): boolean {
    const context = {
      getHandler: () => handler(handlerName),
      getClass: () => AddressesController,
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          method: 'GET',
          route: { path: '/api/store/addresses/dian/departments' },
          url: '/api/store/addresses/dian/departments',
        }),
      }),
    } as unknown as ExecutionContext;
    return guard.canActivate(context);
  }

  beforeEach(() => {
    guard = new PermissionsGuard(reflector);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(DANE_HANDLERS)(
    '%s acepta cualquiera de los permisos de captura de dirección o venta',
    (name) => {
      expect(
        reflector.get<string[]>('permissions', handler(name)).slice().sort(),
      ).toEqual(
        [
          'store:addresses:create',
          'store:addresses:read',
          'store:customers:create',
          'store:orders:order_flow:create',
          'store:orders:update',
          'store:pos:access',
        ].sort(),
      );
    },
  );

  it.each(DANE_HANDLERS)(
    '%s: un mesero (waiter) sin store:addresses:read pasa el guard',
    (name) => {
      expect(attempt(name, { roles: ['waiter'], permissions: WAITER })).toBe(
        true,
      );
    },
  );

  it.each(DANE_HANDLERS)(
    '%s: un mesero que guarda órdenes sin cobrar ni gestionar direcciones pasa',
    (name) => {
      expect(
        attempt(name, { roles: ['waiter'], permissions: WAITER_PRESALE_ONLY }),
      ).toBe(true);
    },
  );

  it.each(DANE_HANDLERS)(
    '%s: quien tiene store:addresses:read (cajero, dueño) sigue pasando',
    (name) => {
      expect(
        attempt(name, {
          roles: ['cashier'],
          permissions: [named('store:addresses:read')],
        }),
      ).toBe(true);
    },
  );

  it.each(DANE_HANDLERS)(
    '%s: el customer de la tienda en línea sigue rechazado',
    (name) => {
      expect(() =>
        attempt(name, { roles: ['customer'], permissions: CUSTOMER }),
      ).toThrow(VendixHttpException);
    },
  );

  it.each(DANE_HANDLERS)('%s: el super-admin sigue pasando', (name) => {
    expect(attempt(name, { roles: ['super_admin'], permissions: [] })).toBe(
      true,
    );
  });

  it('el resto de /store/addresses NO se abrió al POS', () => {
    const others: Array<[keyof AddressesController, string]> = [
      ['findAll', 'store:addresses:read'],
      ['findOne', 'store:addresses:read'],
      ['create', 'store:addresses:create'],
      ['update', 'store:addresses:update'],
      ['remove', 'store:addresses:delete'],
    ];
    for (const [name, permission] of others) {
      expect(reflector.get<string[]>('permissions', handler(name))).toEqual([
        permission,
      ]);
      expect(() =>
        attempt(name, { roles: ['waiter'], permissions: WAITER }),
      ).toThrow(VendixHttpException);
      expect(() =>
        attempt(name, { roles: ['waiter'], permissions: WAITER_PRESALE_ONLY }),
      ).toThrow(VendixHttpException);
    }
  });
});
