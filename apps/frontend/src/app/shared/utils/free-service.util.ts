/**
 * QUI-1160 — a service priced at exactly $0 is a legitimate "Sin costo" offer
 * (a free tour, a courtesy appointment). Only services qualify: a physical
 * product at $0 is still treated as a price that was never configured.
 */
import { isPlanProduct, type ServiceRuleFields } from './service-rules.util';

export const FREE_SERVICE_LABEL = 'Sin costo';

export function isFreeService(
  product:
    | {
        product_type?: string | null;
        price?: number | string | null;
      }
    | null
    | undefined,
): boolean {
  if (!product || product.product_type !== 'service') return false;
  if (product.price === null || product.price === undefined) return false;
  const price = Number(product.price);
  return Number.isFinite(price) && Math.round(price * 100) === 0;
}

/** Product fields the «Sin costo» label reads (storefront card, POS grid, product list). */
export interface FreeServiceLabelFields extends ServiceRuleFields {
  price?: number | string | null;
  /** Server flag: `isPlanProduct` evaluated on the product (catalog). */
  is_plan?: boolean | null;
  has_variants?: boolean | null;
  variant_count?: number | string | null;
}

/**
 * QUI-1160 pulido (r3 P2-A) — whether the «Sin costo» LABEL applies. A $0 base price
 * is not the real price of a plan/tour (priced per event), a service with variants
 * (priced per variant) or a station rented at its own rate (`station_rate`, priced
 * by the time slot): those keep showing their price as before. Display only: the
 * sale gates keep using `isFreeService`.
 */
export function showsFreeServiceLabel(
  product: FreeServiceLabelFields | null | undefined,
): boolean {
  if (!product || !isFreeService(product)) return false;
  const plan =
    typeof product.is_plan === 'boolean' ? product.is_plan : isPlanProduct(product);
  if (plan) return false;
  if (product.has_variants === true || Number(product.variant_count ?? 0) > 0) return false;
  return product.rental_pricing_mode !== 'station_rate';
}

/**
 * QUI-1160 (PR #1683 P2-4) — an online order with nothing to charge that is made
 * only of services («Sin costo»): it skips the payment gateway (Wompi cannot
 * charge $0). A $0 order with any product (100 % coupon) keeps the previous flow.
 * An empty cart or an unknown total never qualifies.
 */
export function isFreeServiceOnlyOrder(
  total: number | string | null | undefined,
  items: ReadonlyArray<{ product?: { product_type?: string | null } | null }> | null | undefined,
): boolean {
  if (total === null || total === undefined || total === '') return false;
  const amount = Number(total);
  if (!Number.isFinite(amount) || Math.round(amount * 100) !== 0) return false;
  const lines = items ?? [];
  return lines.length > 0 && lines.every((item) => item.product?.product_type === 'service');
}
