import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';
import { ShippingController } from '../shipping.controller';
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
