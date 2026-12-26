import type { CartItemDTO } from './shipping-calculator.service';

type Amount = { toString(): string } | number | string | null;

export interface ShippingQuoteOrderLine {
  product_id?: number | null;
  quantity?: Amount;
  /** Base de la línea completa, sin impuesto. */
  total_price?: Amount;
  /** Peso de la línea completa (producto vendido por peso). */
  weight?: Amount;
  cancelled_at?: Date | string | null;
  order_item_taxes?: ReadonlyArray<{ tax_amount?: Amount } | null> | null;
  products?: { weight?: Amount; product_type?: string | null } | null;
}

/**
 * Líneas guardadas de una orden como las espera el cotizador de envío: valor y
 * peso de la línea COMPLETA, con impuesto. Igual que el Punto de Venta, sin los
 * ítems libres (no tienen producto) y sin las líneas canceladas.
 */
export function shippingQuoteItemsOf(
  lines: ReadonlyArray<ShippingQuoteOrderLine> | null | undefined,
): CartItemDTO[] {
  return (lines ?? []).flatMap((line) => {
    if (typeof line.product_id !== 'number' || line.cancelled_at != null) return [];
    const quantity = Number(line.quantity ?? 0);
    const tax = (line.order_item_taxes ?? []).reduce(
      (sum, row) => sum + Number(row?.tax_amount ?? 0),
      0,
    );
    const unit_weight = Number(line.products?.weight ?? 0);
    return [
      {
        product_id: line.product_id,
        quantity,
        price: Math.round((Number(line.total_price ?? 0) + tax) * 100) / 100,
        weight:
          Number(line.weight ?? 0) || (unit_weight ? unit_weight * quantity : undefined),
        product_type: line.products?.product_type || undefined,
      },
    ];
  });
}
