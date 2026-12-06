/**
 * QUI-1160 — a service priced at exactly $0 is a legitimate "Sin costo" offer
 * (a free tour, a courtesy appointment). Only services qualify: a physical
 * product at $0 is still treated as a price that was never configured.
 */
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
