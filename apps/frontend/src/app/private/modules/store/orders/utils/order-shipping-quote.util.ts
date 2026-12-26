import type { Address, OrderItem } from '../interfaces/order.interface';

export interface ShippingQuoteItem {
  product_id: number;
  quantity: number;
  /** Valor de la línea completa, con impuesto. */
  price: number;
  /** Peso de la línea completa. */
  weight?: number;
}

/** Peso de la línea: el pesado al vender o el de la ficha por las unidades. */
function lineWeight(line: OrderItem): number | undefined {
  const type = line.products?.product_type;
  if (type && type !== 'physical') return undefined;
  const weighed = Number(line.weight ?? 0);
  return weighed || Number(line.products?.weight ?? 0) * Number(line.quantity) || undefined;
}

/**
 * Líneas de la orden como las cotiza el servidor (`shippingQuoteItemsOf`): el
 * cotizador suma valores de LÍNEA. Sin ítems libres ni líneas canceladas, igual
 * que el Punto de Venta.
 */
export function shippingQuoteItems(lines: readonly OrderItem[]): ShippingQuoteItem[] {
  return lines
    .filter((line) => Number(line.product_id) > 0 && line.cancelled_at == null)
    .map((line) => {
      const tax = (line.order_item_taxes ?? []).reduce(
        (sum, row) => sum + Number(row?.tax_amount ?? 0),
        0,
      );
      return {
        product_id: Number(line.product_id),
        quantity: Number(line.quantity),
        price: Math.round((Number(line.total_price) + tax) * 100) / 100,
        weight: lineWeight(line),
      };
    });
}

/** Dirección completa: municipio y coordenadas deciden la zona y la distancia. */
export function shippingQuoteAddress(address: Address) {
  return {
    country_code: address.country_code || '',
    state_province: address.state_province || undefined,
    city: address.city || undefined,
    address_line1: address.address_line1 || undefined,
    postal_code: address.postal_code || undefined,
    municipality_code: address.municipality_code || undefined,
    latitude: address.latitude != null ? Number(address.latitude) : undefined,
    longitude: address.longitude != null ? Number(address.longitude) : undefined,
  };
}
