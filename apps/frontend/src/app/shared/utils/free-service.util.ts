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
