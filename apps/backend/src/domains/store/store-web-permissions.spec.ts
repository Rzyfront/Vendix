import { ExecutionContext, RequestMethod, Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { hasPermissionsGuard, routeHandlerPermissions } from '../../testing/controller-permissions';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { PermissionsGuard } from '../auth/guards/permissions.guard';

// Los controladores se importan solo por sus rutas: los servicios no hacen falta.
jest.mock('./ecommerce/ecommerce.service', () => ({ EcommerceService: class {} }));
jest.mock('./domains/domains.service', () => ({ StoreDomainsService: class {} }));

import { DomainRegistrationGuard } from '../../common/services/rate-limit/domain-registration.guard';
import { StoreDomainsController } from './domains/domains.controller';
import { EcommerceController } from './ecommerce/ecommerce.controller';

/**
 * Como dueño, administrador o gerente quiero configurar la tienda en línea y
 * los dominios desde sus pantallas.
 */
interface Route {
  controller: Type<unknown>;
  handler: string;
  method: string;
  path: string;
}

const routesOf = (controller: Type<unknown>, base: string): Route[] =>
  routeHandlerPermissions(controller).map(({ handler, route }) => {
    const [method, path] = route.split(' ');
    return { controller, handler, method, path: path === '/' ? base : `${base}/${path}` };
  });

const ROUTES = [
  ...routesOf(EcommerceController, '/api/store/ecommerce'),
  ...routesOf(StoreDomainsController, '/api/store/domains'),
];
const GET = RequestMethod[RequestMethod.GET];
/** Consultas que actualizan el estado del dominio. */
const STATUS_REFRESH = ['refreshCertificateStatus', 'refreshCloudFrontStatus'];
const isGuarded = (r: Route) => r.method !== GET || STATUS_REFRESH.includes(r.handler);
const GUARDED = ROUTES.filter(isGuarded).map((r) => [`${r.method} ${r.path}`, r] as const);
const READS = ROUTES.filter((r) => !isGuarded(r)).map((r) => [`${r.method} ${r.path}`, r] as const);

describe('Tienda en línea y dominios: permisos por ruta', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  let rows: Map<string, { name: string; path: string; method: string; status: string }>;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    rows = new Map((await fake.client.permissions.findMany()).map((p) => [p.name, p as never]));
  });

  afterAll(() => jest.restoreAllMocks());

  /** Corre los `PermissionsGuard` que la ruta tiene puestos, con el rol real del seed. */
  const attempt = (role: string, { controller, handler, method, path }: Route): boolean => {
    if (!hasPermissionsGuard(controller, handler)) return true;
    const permissions = fake.permissionNamesOf(role).map((name) => rows.get(name));
    const request = { user: { roles: [role], permissions }, method, route: { path }, url: path };
    return new PermissionsGuard(new Reflector()).canActivate({
      getHandler: () => controller.prototype[handler],
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);
  };

  it('cubre todas las rutas de los dos controladores', () => {
    expect(GUARDED).toHaveLength(5 + 12 + STATUS_REFRESH.length);
    expect(READS).toHaveLength(2 + 6);
  });

  it.each(GUARDED)('%s: el cajero recibe 403', (_name, route) => {
    let error: unknown;
    try {
      attempt('cashier', route);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(403);
    expect(error).toMatchObject({ errorCode: ErrorCodes.AUTH_PERM_001.code });
  });

  it.each(GUARDED)('%s: dueño, administrador y gerente pueden', (_name, route) => {
    for (const role of ['owner', 'admin', 'manager', 'super_admin']) {
      expect(attempt(role, route)).toBe(true);
    }
  });

  it.each(READS)('%s: abre para el personal de la tienda', (_name, route) => {
    for (const role of ['owner', 'admin', 'manager', 'supervisor', 'cashier', 'employee', 'waiter']) {
      expect(attempt(role, route)).toBe(true);
    }
  });

  it('crear dominios conserva su límite, después del permiso', () => {
    for (const handler of ['create', 'createRoot', 'createRootAssignment'] as const) {
      expect(Reflect.getMetadata(GUARDS_METADATA, StoreDomainsController.prototype[handler])).toEqual([
        PermissionsGuard,
        DomainRegistrationGuard,
      ]);
    }
  });
});
