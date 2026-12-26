import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { seedPermissionsAndRoles } from '../../../../../prisma/seeds/permissions-roles.seed';
import { ResponseService } from '../../../../common/responses/response.service';
import { fakeSeedClient } from '../../../../testing/fake-seed-client';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { StoreShippingMethodsService } from '../services/store-shipping-methods.service';
import { ShippingCalculatorService } from '../shipping-calculator.service';
import { ShippingController } from '../shipping.controller';
import { ShippingService } from '../shipping.service';
import { StoreShippingMethodsController } from './store-shipping-methods.controller';
import { StoreShippingZonesController } from './store-shipping-zones.controller';

/** QUI-1373: crear, editar y eliminar zonas y tarifas exige permiso en el servidor. */
const WRITE = ['store:settings:write', 'store:settings:update'];
const isWrite = (route: string) => !route.startsWith('GET ');

describe('Permisos de zonas y tarifas de envío (QUI-1373)', () => {
  const zones = routeHandlerPermissions(StoreShippingZonesController);
  const legacy = routeHandlerPermissions(ShippingController).filter((r) =>
    /^\S+ (zones|rates)/.test(r.route),
  );

  it.each(zones.filter((r) => isWrite(r.route)).map((r) => [r.route, r] as const))(
    '%s exige permiso de Configuración',
    (_route, r) => {
      expect(r.permissions).toEqual(WRITE);
      expect(hasPermissionsGuard(StoreShippingZonesController, r.handler)).toBe(true);
    },
  );

  it.each(legacy.filter((r) => isWrite(r.route)).map((r) => [r.route, r] as const))(
    'ruta antigua %s exige el mismo permiso',
    (_route, r) => {
      expect(r.permissions).toEqual(WRITE);
      expect(hasPermissionsGuard(ShippingController, r.handler)).toBe(true);
    },
  );

  it('cubre todas las escrituras y deja abiertas las lecturas que usan POS y órdenes', () => {
    expect(zones.filter((r) => isWrite(r.route))).toHaveLength(10);
    expect(legacy.filter((r) => isWrite(r.route))).toHaveLength(6);
    for (const r of [...zones, ...legacy].filter((x) => !isWrite(x.route))) {
      expect(r.permissions).toEqual([]);
    }
  });
});

/** Los métodos usan los mismos permisos que zonas y tarifas, con los roles reales del seed. */
describe('Permisos de métodos de envío', () => {
  const WRITES: Array<['post' | 'put' | 'patch' | 'delete', string, string]> = [
    ['post', '/shipping/methods', 'createMethod'],
    ['put', '/shipping/methods/5', 'updateMethod'],
    ['delete', '/shipping/methods/5', 'deleteMethod'],
    ['patch', '/store/shipping-methods/5/enable', 'reEnableForStore'],
    ['post', '/store/shipping-methods/enable/5', 'enableForStore'],
    ['patch', '/store/shipping-methods/5', 'updateStoreMethod'],
    ['patch', '/store/shipping-methods/5/disable', 'disableForStore'],
    ['delete', '/store/shipping-methods/5', 'removeFromStore'],
    ['post', '/store/shipping-methods/reorder', 'reorderMethods'],
  ];
  const READS = [
    '/shipping/methods',
    '/store/shipping-methods',
    '/store/shipping-methods/available',
    '/store/shipping-methods/stats',
    '/store/shipping-methods/5',
    '/store/shipping-methods/5/policy',
  ];
  const seed = fakeSeedClient();
  const called = jest.fn();
  let app: INestApplication;
  let role: string;

  beforeAll(async () => {
    await seedPermissionsAndRoles(seed.client as never);
    // Doble sin `then`: Nest espera los providers y lo tomaría por promesa.
    const service = new Proxy({} as Record<string, unknown>, {
      get: (_target, name) =>
        typeof name !== 'string' || ['then', 'onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown'].includes(name)
          ? undefined
          : async () => {
              called(name);
              return {};
            },
    });
    const module = await Test.createTestingModule({
      controllers: [ShippingController, StoreShippingMethodsController],
      providers: [
        ResponseService,
        { provide: ShippingService, useValue: service },
        { provide: ShippingCalculatorService, useValue: service },
        { provide: StoreShippingMethodsService, useValue: service },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.use((req: Record<string, unknown>, _res: unknown, next: () => void) => {
      const names = new Set(seed.permissionNamesOf(role));
      req.user = {
        id: 1,
        store_id: 100,
        roles: [role],
        permissions: seed.permissions.filter((p) => names.has(p.name)),
      };
      next();
    });
    await app.init();
  });

  beforeEach(() => called.mockClear());
  afterAll(() => app.close());

  it('la matriz cubre todas las escrituras de métodos', () => {
    const own = routeHandlerPermissions(StoreShippingMethodsController).filter((r) => isWrite(r.route));
    const legacy = routeHandlerPermissions(ShippingController).filter((r) => /^(?!GET )\S+ methods/.test(r.route));
    expect(own).toHaveLength(6);
    expect(legacy).toHaveLength(3);
    for (const r of [...own, ...legacy]) expect(r.permissions).toEqual(WRITE);
  });

  describe.each(['customer', 'cashier'])('%s', (name) => {
    it.each(WRITES)('%s %s responde 403 sin llegar al servicio', async (verb, url) => {
      role = name;
      await request(app.getHttpServer())[verb](url).send({}).expect(403);
      expect(called).not.toHaveBeenCalled();
    });
  });

  describe.each(['owner', 'admin'])('%s', (name) => {
    it.each(WRITES)('%s %s llega al servicio', async (verb, url, method) => {
      role = name;
      const res = await request(app.getHttpServer())[verb](url).send({});
      expect([200, 201]).toContain(res.status);
      expect(called).toHaveBeenCalledWith(method);
    });
  });

  describe.each(['customer', 'cashier', 'owner', 'admin'])('%s', (name) => {
    it.each(READS)('GET %s sigue abierta', async (url) => {
      role = name;
      await request(app.getHttpServer()).get(url).expect(200);
    });
  });

  it('los administran los mismos roles base que zonas y tarifas', () => {
    const roles = seed.roles
      .filter((r) => (r.organization_id ?? null) === null)
      .map((r) => r.name as string)
      .filter((r) => seed.permissionNamesOf(r).some((p) => WRITE.includes(p)));
    expect(roles.sort()).toEqual(['admin', 'manager', 'owner', 'super_admin', 'supervisor']);
  });
});
