import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ORGANIZATION_WIDE_ROLES } from '../../../../common/utils/vendix-user.util';
import { InsightStore, INSIGHTS_PERMISSION } from './payment-insights.types';

/**
 * Sedes que la persona puede ver en el panel: la tienda en la que está (el
 * guard ya comprobó su permiso) y las demás de su organización en las que
 * también tiene `store:payments:view` y a las que puede entrar. Es la misma
 * regla del cambio de tienda: dueño y administrador entran a todas; los demás,
 * solo a las suyas.
 */
@Injectable()
export class PaymentInsightsScopeService {
  constructor(private readonly prisma: StorePrismaService) {}

  async allowedStores(): Promise<{ current: number; stores: InsightStore[] }> {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const current = ctx.store_id;
    // Lectura entre tiendas deliberada, acotada a la organización del contexto.
    const db = this.prisma.withoutScope();
    // Una llave de API o una IA conectada es de una sola tienda.
    const onlyCurrent = !ctx.user_id || !ctx.organization_id || ctx.auth_source === 'api_key' || ctx.external_ai === true;
    const stores = await db.stores.findMany({
      where: onlyCurrent
        ? { id: current }
        : { organization_id: ctx.organization_id, OR: [{ id: current }, { is_active: true }] },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    if (onlyCurrent || stores.length <= 1) return { current, stores };

    const [roles, links] = await Promise.all([
      db.user_roles.findMany({
        where: { user_id: ctx.user_id },
        select: {
          store_id: true,
          roles: {
            select: {
              name: true,
              role_permissions: {
                where: { permissions: { name: INSIGHTS_PERMISSION, status: 'active' } },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      }),
      db.store_users.findMany({
        where: { user_id: ctx.user_id, store_id: { in: stores.map((store) => store.id) } },
        select: { store_id: true },
      }),
    ]);
    const linked = new Set(links.map((link) => link.store_id));
    const allowed = stores.filter((store) => {
      if (store.id === current) return true;
      const inStore = roles.filter((role) => role.store_id === null || role.store_id === store.id);
      const canView = inStore.some((role) => (role.roles?.role_permissions.length ?? 0) > 0);
      const canEnter =
        linked.has(store.id) || inStore.some((role) => ORGANIZATION_WIDE_ROLES.includes(role.roles?.name ?? ''));
      return canView && canEnter;
    });
    return { current, stores: allowed };
  }

  /** Las sedes pedidas; sin pedir ninguna, todas las permitidas. Una ajena se rechaza. */
  async resolve(requested?: number[]): Promise<{ current: number; stores: InsightStore[]; selected: InsightStore[] }> {
    const { current, stores } = await this.allowedStores();
    if (!requested?.length) return { current, stores, selected: stores };
    const selected = stores.filter((store) => requested.includes(store.id));
    if (selected.length !== new Set(requested).size) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_INSIGHTS_STORE_DENIED);
    }
    return { current, stores, selected };
  }
}
