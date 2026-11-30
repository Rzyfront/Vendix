import type {
  AddToPopCartRequest,
  PopProductConfigResult,
} from '../interfaces/pop-cart.interface';

/**
 * QUI-978 — Campos de unidad que el modal «Configurar producto» entrega y la
 * línea del carrito tiene que llevar hasta la orden de compra.
 *
 * La grilla de productos del POP abre su propio modal y armaba la línea solo
 * con cantidad, costo y lote: la unidad de compra elegida («Compra = kg») se
 * perdía y el backend recibía la cantidad en la unidad de inventario (1000 kg
 * entraban como 1000 g y el costo del kilo quedaba como costo del gramo).
 * `pop.component` ya los propagaba; este helper es la misma regla para
 * cualquier punto que convierta el resultado del modal en una línea.
 *
 * Solo copia lo que el modal trae (ausente = la línea queda como siempre).
 */
export function configResultCartFields(
  result: PopProductConfigResult,
): Pick<
  AddToPopCartRequest,
  | 'purchase_uom_id'
  | 'stock_uom_id'
  | 'contentPerPackage'
  | 'sale_unit_config'
  | 'sale_unit_tier'
> {
  return {
    ...(result.purchase_uom_id !== undefined
      ? { purchase_uom_id: result.purchase_uom_id }
      : {}),
    ...(result.stock_uom_id !== undefined
      ? { stock_uom_id: result.stock_uom_id }
      : {}),
    ...(result.contentPerPackage !== undefined
      ? { contentPerPackage: result.contentPerPackage }
      : {}),
    ...(result.sale_unit_config
      ? { sale_unit_config: result.sale_unit_config }
      : {}),
    ...(result.sale_unit_tier ? { sale_unit_tier: result.sale_unit_tier } : {}),
  };
}

/**
 * QUI-978 — Unidades de compra/inventario de una línea del carrito para la
 * vista previa de costo. Misma precedencia que `cartToPurchaseOrderRequest`:
 * la sección «Unidad de venta» tocada gana sobre las unidades de la línea.
 * Solo viajan ids presentes (el DTO no acepta `null`).
 */
export function previewLineUnits(item: {
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  sale_unit_config?: {
    purchase_uom_id: number | null;
    stock_uom_id: number | null;
  } | null;
}): { purchase_uom_id?: number; stock_uom_id?: number } {
  const source = item.sale_unit_config ?? item;
  const purchase = source.purchase_uom_id;
  const stock = source.stock_uom_id;
  return {
    ...(purchase != null ? { purchase_uom_id: Number(purchase) } : {}),
    ...(stock != null ? { stock_uom_id: Number(stock) } : {}),
  };
}
