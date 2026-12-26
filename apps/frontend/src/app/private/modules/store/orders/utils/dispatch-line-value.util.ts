import type { OrderItem } from '../interfaces/order.interface';

/**
 * Unidades de precio por cada unidad despachada de una línea de la orden: 1 en
 * los productos por unidad; 0,001 si se vende por kilo y se despacha en gramos.
 *
 * Sale de lo que la línea ya vale en la orden (`total_price`). Una línea vieja
 * no guardó su escala: vale la del producto, si el total confirma que la usó.
 * Misma regla del servidor (`order-line-value.util.ts`).
 */
export function dispatchPriceRatio(line: OrderItem): number {
  const plain = Number(line.unit_price) * Number(line.quantity);
  const total = Number(line.total_price ?? NaN);
  if (!(plain > 0) || !Number.isFinite(total)) return 1;
  const byMeasure =
    Number(line.weight ?? 0) > 0 ||
    Number(line.price_unit_quantity ?? 1) > 1 ||
    (line.price_unit_quantity == null &&
      Number(line.products?.price_unit_quantity ?? 1) > 1 &&
      total <= plain / 2 + 0.01);
  return !byMeasure || Math.abs(total - plain) < 0.01 ? 1 : total / plain;
}

/** Valor de `quantity` unidades despachadas; por unidad, precio × cantidad. */
export function dispatchLineValue(unitPrice: number, quantity: number, ratio = 1): number {
  const plain = Number(unitPrice) * quantity;
  return ratio === 1 ? plain : Math.round(plain * ratio * 100) / 100;
}

/**
 * Impuesto de la línea COMPLETA de un producto pesado al vender; `undefined` en
 * los demás. En esas líneas `tax_amount_item` no sirve solo: el Punto de Venta
 * guarda el de toda la línea y las órdenes el de un kilo. Manda el desglose, y
 * sin él se lee como lo hace el servidor (`resolveOrderLineTaxTotal`).
 */
export function weighedLineTax(line: OrderItem): number | undefined {
  const weight = Number(line.weight ?? 0);
  if (!(weight > 0)) return undefined;
  const rows = line.order_item_taxes ?? [];
  const tax = rows.length
    ? rows.reduce((sum, row) => sum + Number(row?.tax_amount ?? 0), 0)
    : Number(line.tax_amount_item ?? 0) * weight;
  return Math.round(tax * 100) / 100;
}
