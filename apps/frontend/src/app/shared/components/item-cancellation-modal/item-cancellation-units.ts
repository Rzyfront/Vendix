/**
 * QUI-1333 — cuántas unidades de una línea se pueden elegir al cancelarla.
 *
 * Espejo de `partialCancelBlockReason` del backend: una línea por peso, con
 * unidades reembolsadas, con una adición cobrada por línea o con una
 * promoción, cupón o descuento con dinero (en la línea o en la orden) solo se cancela
 * entera (1 = sin selector, flujo de siempre). En el resto, de 1 a su
 * cantidad. Módulo puro (sin Angular) para probarlo sin TestBed.
 */
import {
  PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE,
  PartialCancelDiscountOrder,
  hasQuantityDependentDiscount,
} from './partial-cancel-discount';

export interface CancellableUnitsLine {
  quantity?: number | string | null;
  weight?: number | string | null;
  refunded_qty?: number | null;
  discount_amount?: number | string | null;
  order_item_options?: ReadonlyArray<{ scope?: string | null } | null> | null;
}

/**
 * Descuentos de la orden que dependen de la cantidad: `discount_amount` (ahí
 * cae el cupón) y las filas `order_promotions` con su monto. `coupon_id` solo
 * no cuenta: un cupón de $0 no mueve dinero.
 */
export type CancellableUnitsOrder = PartialCancelDiscountOrder;

/** Mismo texto que el backend: sale del contrato compartido. */
export const PARTIAL_CANCEL_PROMO_NOTICE = PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE;

/**
 * QUI-1333 r3 — aviso cuando una línea de varias unidades no admite la
 * parcial por una promoción, cupón o descuento con dinero (la parcial no
 * vuelve a cotizarlos). null = no aplica. El criterio es
 * `hasQuantityDependentDiscount`, el MISMO archivo (copia byte a byte de
 * `libs/shared-types/partial-cancel-discount.ts`) que usa el backend.
 */
export function partialCancelPromoNotice(
  line: CancellableUnitsLine | null | undefined,
  order: CancellableUnitsOrder | null | undefined,
): string | null {
  const qty = Math.floor(Number(line?.quantity ?? 0));
  if (!Number.isFinite(qty) || qty <= 1) return null;
  return hasQuantityDependentDiscount(line, order) ? PARTIAL_CANCEL_PROMO_NOTICE : null;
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
