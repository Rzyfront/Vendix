import { readFileSync } from 'fs';
import { join } from 'path';
import { ExecutionContext, ParseIntPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { VendixHttpException } from '@common/errors';
import { ExogenousConfigController } from './exogenous-config.controller';
import { ExogenousConfigScopeService } from './exogenous-config-scope.service';
import { OrgExogenousConfigController } from '../../../organization/exogenous/org-exogenous-config.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';

/**
 * FF1 · TF1.3 (R2 · DT-49, A3 · DT-85, A5; RF2.3, RF0.2): permiso propio de la
 * configuración de formatos, sembrado por seed, y la tienda solo edita cuando
 * es la entidad fiscal.
 */
const SEED = readFileSync(
  join(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const routes_for = (prefix: string) => ({
  'GET templates/:year': [`${prefix}exogenous:config:read`],
  'GET :year': [`${prefix}exogenous:config:read`],
  'GET :year/:format_code': [`${prefix}exogenous:config:read`],
  'POST :year/:format_code': [`${prefix}exogenous:config:write`],
  'PUT :year/:format_code/concepts/:concept_code': [`${prefix}exogenous:config:write`],
  'PUT :year/:format_code/minor-amount-basis': [`${prefix}exogenous:config:write`],
  'GET :year/:format_code/history': [`${prefix}exogenous:config:read`],
  // FF3 (QUI-1110): copiar entre años y restaurar usan el mismo permiso de escritura.
  'POST :year/copy-from/:source_year': [`${prefix}exogenous:config:write`],
  'POST :year/:format_code/restore': [`${prefix}exogenous:config:write`],
  'POST :year/:format_code/concepts/:concept_code/restore': [`${prefix}exogenous:config:write`],
});

describe.each([
  ['tienda', ExogenousConfigController, 'store:'],
  ['organización', OrgExogenousConfigController, 'organization:'],
])('Configuración de exógena desde la %s — guardas y permisos', (_label, controller, prefix) => {
  const routes = routeHandlerPermissions(controller);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(controller)).toBe(true);
  });

  it('cada handler exige su permiso propio de configuración', () => {
    expect(Object.fromEntries(routes.map((r) => [r.route, r.permissions]))).toEqual(
      routes_for(prefix),
    );
  });

  it('todos los permisos, incluida la vista previa, existen en el seed', () => {
    const names = [
      ...new Set([...routes.flatMap((r) => r.permissions), `${prefix}exogenous:preview`]),
    ];
    expect(names.filter((n) => !SEED.includes(`name: '${n}'`))).toEqual([]);
  });

  it('ninguna ruta reutiliza los permisos genéricos de exógena', () => {
    const generic = ['exogenous:read', 'exogenous:write', 'organization:exogenous:read', 'organization:exogenous:write'];
    expect(routes.flatMap((r) => r.permissions).filter((p) => generic.includes(p))).toEqual([]);
  });

  it('el año pasa por ParseIntPipe', () => {
    for (const { handler } of routes) {
      const args = Object.values(
        Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, handler) ?? {},
      ) as Array<{ data?: string; pipes?: unknown[] }>;
      expect({ handler, pipes: args.find((a) => a.data === 'year')?.pipes }).toEqual({
        handler,
        pipes: [ParseIntPipe],
      });
    }
  });
});

describe('ExogenousConfigScopeService — de qué NIT es la configuración (A1, A5)', () => {
  const make = (scope: 'STORE' | 'ORGANIZATION') => {
    const fiscal = {
      getFiscalScope: jest.fn().mockResolvedValue(scope),
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(scope === 'STORE' ? 31 : 30),
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: scope === 'STORE' ? 31 : 30 }),
    };
    return { fiscal, service: new ExogenousConfigScopeService(fiscal as any) };
  };

  it('bajo ORGANIZATION la tienda no edita: 403 con mensaje en español', async () => {
    const { fiscal, service } = make('ORGANIZATION');
    const attempt = service.resolve({ caller: 'store', access: 'write', organization_id: 1, store_id: 5 });
    await expect(attempt).rejects.toBeInstanceOf(VendixHttpException);
    const error = await attempt.catch((e: VendixHttpException) => e);
    expect((error as VendixHttpException).getStatus()).toBe(403);
    expect((error as VendixHttpException).getResponse()).toMatchObject({
      error_code: 'EXOGENOUS_CONFIG_READ_ONLY',
      message: 'La exógena la configura la organización; desde la tienda solo puedes consultarla.',
    });
    expect(fiscal.resolveAccountingEntityForFiscal).not.toHaveBeenCalled();
  });

  it('bajo ORGANIZATION la tienda consulta la entidad de la organización', async () => {
    const { fiscal, service } = make('ORGANIZATION');
    const ctx = await service.resolve({ caller: 'store', access: 'read', organization_id: 1, store_id: 5, user_id: 9 });
    expect(ctx).toEqual({ organization_id: 1, accounting_entity_id: 30, user_id: 9 });
    expect(fiscal.findFiscalAccountingEntityId).toHaveBeenCalledWith({ organization_id: 1, store_id: null });
  });

  it('bajo ORGANIZATION la organización edita su entidad', async () => {
    const { fiscal, service } = make('ORGANIZATION');
    const ctx = await service.resolve({ caller: 'organization', access: 'write', organization_id: 1, store_id: null });
    expect(ctx?.accounting_entity_id).toBe(30);
    expect(fiscal.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({ organization_id: 1, store_id: null });
  });

  it('bajo STORE la tienda edita la entidad de su tienda', async () => {
    const { fiscal, service } = make('STORE');
    const ctx = await service.resolve({ caller: 'store', access: 'write', organization_id: 1, store_id: 5 });
    expect(ctx?.accounting_entity_id).toBe(31);
    expect(fiscal.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({ organization_id: 1, store_id: 5 });
  });

  it('lectura sin entidad fiscal todavía → null; el detalle exige la entidad', async () => {
    const { fiscal, service } = make('ORGANIZATION');
    fiscal.findFiscalAccountingEntityId.mockResolvedValue(null);
    const ctx = await service.resolve({ caller: 'organization', access: 'read', organization_id: 1, store_id: null });
    expect(ctx).toBeNull();
    expect(() => service.requireContext(ctx)).toThrow(VendixHttpException);
  });
});

describe('PermissionsGuard — la configuración exige su permiso propio (R2 · DT-49, paso 9)', () => {
  // Filas tal como las siembra `permissions-roles.seed.ts`.
  const OLD = [
    { name: 'organization:exogenous:read', path: '/api/organization/exogenous/reports', method: 'GET', status: 'active' },
    { name: 'organization:exogenous:write', path: '/api/organization/exogenous/reports/generate', method: 'POST', status: 'active' },
    { name: 'exogenous:read', path: '/api/store/exogenous/reports', method: 'GET', status: 'active' },
    { name: 'exogenous:write', path: '/api/store/exogenous/reports/generate', method: 'POST', status: 'active' },
  ];
  const CONFIG_WRITE = {
    name: 'organization:exogenous:config:write',
    path: '/api/organization/exogenous/config/:year/:format_code',
    method: 'POST',
    status: 'active',
  };

  const attempt = (required: string[], routePath: string, method: string, holds: unknown[]) => {
    jest.spyOn(Reflector.prototype, 'getAllAndOverride').mockReturnValue(required);
    const context = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({
          user: { roles: ['manager'], permissions: holds },
          method,
          route: { path: routePath },
          url: routePath,
        }),
      }),
    } as unknown as ExecutionContext;
    return new PermissionsGuard(new Reflector()).canActivate(context);
  };

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['organization:exogenous:config:write', '/api/organization/exogenous/config/:year/:format_code', 'POST'],
    ['organization:exogenous:config:write', '/api/organization/exogenous/config/:year/:format_code/concepts/:concept_code', 'PUT'],
    ['store:exogenous:config:write', '/api/store/exogenous/config/:year/:format_code', 'POST'],
    ['organization:exogenous:config:read', '/api/organization/exogenous/config/:year', 'GET'],
  ])('con solo los permisos de reportes de exógena, %s en %s %s → 403 AUTH_PERM_001', (required, path, method) => {
    let error: unknown;
    try {
      attempt([required], path, method, OLD);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(403);
    expect((error as VendixHttpException).errorCode).toBe('AUTH_PERM_001');
  });

  it('control positivo: con organization:exogenous:config:write sí edita', () => {
    expect(
      attempt(['organization:exogenous:config:write'], '/api/organization/exogenous/config/:year/:format_code/concepts/:concept_code', 'PUT', [...OLD, CONFIG_WRITE]),
    ).toBe(true);
  });
});
