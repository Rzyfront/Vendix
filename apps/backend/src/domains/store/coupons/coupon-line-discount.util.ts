/**
 * Descuento BRUTO del cupón por línea del caller, a partir de lo que responde
 * `CouponsService.validate` en `discount_by_line` (alineado con los `items` que
 * recibió). `lineIndexOf` traduce la posición del ítem al índice de la línea
 * (`null` = no se puede ubicar).
 *
 * Devuelve `null` —y el cupón se reparte por el bruto que queda, como siempre—
 * cuando no hay desglose (todos los cupones de hoy) o cuando un ítem con
 * descuento no se puede ubicar. Gemelo de `promotionDiscountByLine`.
 */
export function couponDiscountByLine(
  discountByItem: ReadonlyArray<number> | null | undefined,
  lineCount: number,
  lineIndexOf: (itemIndex: number) => number | null | undefined,
): number[] | null {
  if (!discountByItem?.some((value) => Number(value) > 0)) return null;
  const byLine = new Array<number>(lineCount).fill(0);
  for (const [itemIndex, value] of discountByItem.entries()) {
    const discount = Number(value) || 0;
    if (discount <= 0) continue;
    const index = lineIndexOf(itemIndex);
    if (index == null || !Number.isInteger(index) || index < 0 || index >= lineCount) {
      return null;
    }
    byLine[index] = Math.round((byLine[index] + discount) * 100) / 100;
  }
  return byLine;
}
