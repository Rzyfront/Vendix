import { getModulesHiddenByIndustries } from '../../../../../../shared/constants/industry-modules.constant';
import type { ProductionListOrder, ProductionListSite } from '../../interfaces';

/** Menu key that decides whether the industry of the store has each engine. */
const SITE_MODULE: Record<ProductionListSite, string> = {
  kitchen: 'restaurant_ops_production',
  plant: 'manufacturing_orders',
};

const SITE_READ_PERMISSION: Record<ProductionListSite, string> = {
  kitchen: 'store:production_orders:read',
  plant: 'store:manufacturing:orders:read',
};

/** Opening or closing the production session: either engine's permission works. */
export const PRODUCE_PERMISSIONS = [
  'store:production_orders:update',
  'store:manufacturing:orders:update',
] as const;

export const SITE_ROUTES: Record<
  ProductionListSite,
  { detail: string; day: string; active: string; create: string }
> = {
  kitchen: {
    detail: '/admin/manufacturing/kitchen/orders',
    day: '/admin/manufacturing/kitchen/day',
    active: '/admin/manufacturing/kitchen/active',
    create: '/admin/manufacturing/kitchen/new',
  },
  plant: {
    detail: '/admin/manufacturing/orders',
    day: '/admin/manufacturing/orders/day',
    active: '/admin/manufacturing/orders/active',
    create: '/admin/manufacturing/orders/new',
  },
};

/**
 * Engines this person works with: the industry of the store has them and they
 * may read them. A store that is both restaurant and factory gets the two.
 */
export function productionSites(
  industries: string[],
  hasPermission: (permission: string) => boolean,
): ProductionListSite[] {
  const hidden = getModulesHiddenByIndustries(industries);
  const sites = (['kitchen', 'plant'] as const).filter(
    (site) => !hidden.includes(SITE_MODULE[site]) && hasPermission(SITE_READ_PERMISSION[site]),
  );
  return sites.length ? [...sites] : ['plant'];
}

/** «Pedido 1234» or «Almacén»: who the order is made for. */
export function originLabel(order: ProductionListOrder): string {
  if (order.source !== 'order' && !order.sale_order) return 'Almacén';
  return order.sale_order ? `Pedido ${order.sale_order.order_number}` : 'Pedido';
}

export function formatQuantity(value: number | string | null | undefined): string {
  if (value == null) return '0';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return Number.isInteger(n) ? n.toString() : n.toFixed(2);
}
