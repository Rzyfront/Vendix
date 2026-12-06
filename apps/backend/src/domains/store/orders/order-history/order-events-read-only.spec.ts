import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { OrdersController } from '../orders.controller';
import { OrdersBulkController } from '../orders-bulk.controller';
import { OrderItemChangesController } from '../item-changes/order-item-changes.controller';

/**
 * Historial de auditoría inmutable — ningún endpoint de órdenes puede editar
 * ni borrar el historial: las únicas rutas que lo exponen son de lectura y
 * exigen el permiso de lectura de órdenes. (En la base, los triggers de
 * `20261231200000_order_events_append_only` bloquean UPDATE/DELETE/TRUNCATE.)
 */
describe('order_events — sin endpoints de edición', () => {
  const controllers = [OrdersController, OrdersBulkController, OrderItemChangesController];

  const routes = controllers.flatMap((controller) =>
    Object.getOwnPropertyNames(controller.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => {
        const handler = controller.prototype[name];
        return {
          handler: `${controller.name}.${name}`,
          path: Reflect.getMetadata(PATH_METADATA, handler) as string | undefined,
          method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined,
          permissions: Reflect.getMetadata(PERMISSIONS_KEY, handler) as string[] | undefined,
        };
      })
      .filter((route) => route.path !== undefined),
  );

  const historyRoutes = routes.filter((route) =>
    /timeline|events|history|historial|audit/i.test(route.path ?? ''),
  );

  it('existe la ruta de lectura del historial', () => {
    expect(historyRoutes.map((r) => r.path)).toContain(':id/timeline');
  });

  it('toda ruta del historial es GET y exige store:orders:read', () => {
    for (const route of historyRoutes) {
      expect({ handler: route.handler, method: route.method }).toEqual({
        handler: route.handler,
        method: RequestMethod.GET,
      });
      expect(route.permissions).toContain('store:orders:read');
    }
  });
});
