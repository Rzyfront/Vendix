/**
 * QUI-576 — Ítems del preview de la retención sufrida (POS).
 *
 * Agrupa el carrito por tipo de operación con la MISMA regla del backend
 * (`WithholdingFlowService.resolveSufferedByOperation`): sólo `service` es
 * servicio; el resto (físico, preparado, ítem libre) es bien. Base = neto de
 * la línea (`unitPrice × unidades`, como `order_items.total_price`); el
 * impuesto de cada grupo es su parte del impuesto post-descuento del resumen.
 * Así el neto que muestra y cobra el POS coincide con el que calcula el backend.
 *
 * LIMITACIÓN CONOCIDA (P3-3, sin arreglar a propósito): el impuesto
 * post-descuento del resumen ya respeta el alcance de cada promoción
 * (`pos-discount-tax.util.ts`), así que su TOTAL es el de la orden. Lo
 * aproximado es la división entre grupos: se reparte entre bienes y servicios
 * en proporción al impuesto PRE-descuento de cada grupo, como si el descuento
 * fuera global.
 * Una promoción de alcance `product` o `category` en el backend reduce el
 * impuesto SÓLO de las líneas objetivo (`retaxPosOrderItemsAfterDiscount` con
 * `discountSplit`). En un carrito mixto (bienes + servicios) con una promoción
 * sobre un solo grupo y un concepto ReteIVA activo, el `ivaAmount` por grupo
 * de este preview puede diferir unos pesos del que calcula el cobro: el neto
 * mostrado no cuadra con el del backend y, en multimétodo, el cobro se
 * rechaza con `PAY_MULTI_TENDER_SUM_MISMATCH`. Arreglo futuro: tomar el
 * impuesto por línea de ese cálculo antes de agrupar.
 */
import type { CartItem } from '../models/cart.model';
import { resolveLineUnits } from './line-units.util';

export interface WithholdingPreviewItem {
  product_type: string | null;
  base: number;
  ivaAmount: number;
}

function roundMoney(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function buildWithholdingPreviewItems(
  items: ReadonlyArray<CartItem> | null | undefined,
  summaryTax: number,
): WithholdingPreviewItem[] {
  const groups = new Map<'service' | 'goods', { base: number; preTax: number }>();
  for (const item of items ?? []) {
    const base = Number(item.unitPrice || 0) * resolveLineUnits(item);
    if (!(base > 0)) continue;
    const productType =
      item.itemType === 'custom' ? null : (item.product?.product_type ?? null);
    const key = productType === 'service' ? 'service' : 'goods';
    const acc = groups.get(key) ?? { base: 0, preTax: 0 };
    acc.base += base;
    acc.preTax += Number(item.taxAmount || 0);
    groups.set(key, acc);
  }
  if (groups.size === 0) return [];
  const preTaxTotal = [...groups.values()].reduce((sum, g) => sum + g.preTax, 0);
  const entries = [...groups.entries()];
  let taxLeft = roundMoney(summaryTax);
  return entries.map(([key, group], index) => {
    // El impuesto del resumen ya es post-descuento: se reparte por el peso
    // del impuesto pre-descuento de cada grupo (el último toma el residuo).
    const ivaAmount =
      index === entries.length - 1
        ? taxLeft
        : roundMoney(
            preTaxTotal > 0 ? (summaryTax * group.preTax) / preTaxTotal : 0,
          );
    taxLeft = roundMoney(taxLeft - ivaAmount);
    return {
      product_type: key === 'service' ? 'service' : null,
      base: roundMoney(group.base),
      ivaAmount,
    };
  });
}
