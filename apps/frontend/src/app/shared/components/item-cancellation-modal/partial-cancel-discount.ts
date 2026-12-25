/**
 * PARTIAL CANCEL DISCOUNT RULE — cuándo una promoción, cupón o descuento
 * bloquea la cancelación parcial de unidades (QUI-1333, decisión de Rafael r3;
 * criterio de dinero fijado en la corrección 4).
 *
 * Canonical source. Same pattern as `whatsapp-templates.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/domains/store/orders/order-flow/utils/partial-cancel-discount.ts
 *   - apps/frontend/src/app/shared/components/item-cancellation-modal/partial-cancel-discount.ts
 *
 * `apps/backend/src/domains/store/orders/order-flow/utils/partial-cancel-discount.spec.ts`
 * fails if any copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Regla: la parcial no vuelve a cotizar promociones ni cupones, así que se
 * bloquea solo si hay un descuento que MUEVE DINERO (> 0): el propio de la
 * línea, el de la orden (ahí cae el cupón) o una fila de promoción con monto.
 * Un cupón o una promoción de $0 (p. ej. no alcanzó el mínimo, o solo envío
 * gratis) no altera los montos de las líneas: no bloquea. `coupon_id` por sí
 * solo NO cuenta.
 *
 * Pure functions: no imports, no runtime dependencies.
 */

/** Decimal de Prisma, número o string serializado. */
export type PartialCancelMoney =
  | { toString(): string }
  | number
  | string
  | null
  | undefined;

export const PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE =
  'Este ítem tiene una promoción o descuento; la cancelación parcial no está disponible';

export interface PartialCancelDiscountLine {
  discount_amount?: PartialCancelMoney;
}

export interface PartialCancelDiscountOrder {
  discount_amount?: PartialCancelMoney;
  /** Filas de `order_promotions`; solo cuentan las de monto > 0. */
  order_promotions?: ReadonlyArray<{
    discount_amount?: PartialCancelMoney;
  } | null> | null;
}

const moneyOf = (value: PartialCancelMoney): number => {
  const n = Number(value == null ? 0 : value.toString());
  return Number.isFinite(n) ? n : 0;
};

/** true = hay un descuento con dinero que la parcial no sabría repartir. */
export function hasQuantityDependentDiscount(
  line: PartialCancelDiscountLine | null | undefined,
  order: PartialCancelDiscountOrder | null | undefined,
): boolean {
  return (
    moneyOf(line?.discount_amount) > 0 ||
    moneyOf(order?.discount_amount) > 0 ||
    (order?.order_promotions ?? []).some(
      (p) => moneyOf(p?.discount_amount) > 0,
    )
  );
}
