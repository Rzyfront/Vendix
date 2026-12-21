/**
 * QUI-1333 — cuántas unidades de una línea se pueden elegir al cancelarla.
 *
 * Espejo de `partialCancelBlockReason` del backend: una línea por peso, con
 * unidades reembolsadas, con una adición cobrada por línea o con una
 * promoción, cupón o descuento (en la línea o en la orden) solo se cancela
 * entera (1 = sin selector, flujo de siempre). En el resto, de 1 a su
 * cantidad. Módulo puro (sin Angular) para probarlo sin TestBed.
 */
export interface CancellableUnitsLine {
  quantity?: number | string | null;
  weight?: number | string | null;
  refunded_qty?: number | null;
  discount_amount?: number | string | null;
  order_item_options?: ReadonlyArray<{ scope?: string | null } | null> | null;
}

/** Descuentos de la orden que dependen de la cantidad. */
export interface CancellableUnitsOrder {
  discount_amount?: number | string | null;
  coupon_id?: number | null;
  order_promotions?: ReadonlyArray<unknown> | null;
}

/** Mismo texto que `PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE` del backend. */
export const PARTIAL_CANCEL_PROMO_NOTICE =
  'Este ítem tiene una promoción o descuento; la cancelación parcial no está disponible';

/**
 * QUI-1333 r3 — aviso cuando una línea de varias unidades no admite la
 * parcial por una promoción, cupón o descuento (la parcial no vuelve a
 * cotizarlos). null = no aplica (una unidad o sin descuentos).
 */
export function partialCancelPromoNotice(
  line: CancellableUnitsLine | null | undefined,
  order: CancellableUnitsOrder | null | undefined,
): string | null {
  const qty = Math.floor(Number(line?.quantity ?? 0));
  if (!Number.isFinite(qty) || qty <= 1) return null;
  const blocked =
    Number(line?.discount_amount ?? 0) > 0 ||
    Number(order?.discount_amount ?? 0) > 0 ||
    order?.coupon_id != null ||
    (order?.order_promotions?.length ?? 0) > 0;
  return blocked ? PARTIAL_CANCEL_PROMO_NOTICE : null;
}

export function partialCancelMaxUnits(
  line: CancellableUnitsLine | null | undefined,
  order?: CancellableUnitsOrder | null,
): number {
  const qty = Math.floor(Number(line?.quantity ?? 0));
  if (!Number.isFinite(qty) || qty <= 1) return 1;
  if (partialCancelPromoNotice(line, order)) return 1;
  if (Number(line?.weight ?? 0) > 0) return 1;
  if ((line?.refunded_qty ?? 0) > 0) return 1;
  if (line?.order_item_options?.some((o) => o?.scope === 'per_line')) return 1;
  return qty;
}

/**
 * Campos de cantidad del body de cancelación. Sin selector (línea de 1 unidad
 * o que solo se cancela entera): nada extra, el flujo de siempre. Con
 * selector: las unidades elegidas y la cantidad que se vio, para que un doble
 * clic (o un cambio desde otro equipo) no cancele de más; elegir todas sigue
 * siendo la cancelación de siempre del lado del servidor.
 */
export function partialCancelFields(
  lineQuantity: number,
  units: number | null | undefined,
): { quantity?: number; expected_quantity?: number } {
  const qty = Math.floor(Number(lineQuantity));
  if (units == null || !(qty > 1) || !(units >= 1)) return {};
  return { quantity: Math.min(qty, Math.floor(units)), expected_quantity: qty };
}
