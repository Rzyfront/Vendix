import { Cart } from '../services/cart.service';

/**
 * QUI-1227: impuestos ya incluidos en el total del carrito.
 *
 * Los precios de la tienda en línea vienen con impuesto incluido, así que
 * el impuesto de cada línea es `total × tasa / (1 + tasa)`. Con una
 * promoción, el impuesto baja en la misma proporción que el subtotal.
 * Es una cifra informativa para el detalle del carrito; el cobro real lo
 * calcula el servidor al confirmar.
 */
export function cartTaxIncluded(cart: Cart | null | undefined): number {
  if (!cart?.items?.length) return 0;
  const gross = cart.items.reduce((sum, item) => {
    const rate = Number(item.tax_rate ?? 0);
    if (!(rate > 0)) return sum;
    const total = Number(item.total_price ?? 0);
    return sum + (total * rate) / (1 + rate);
  }, 0);
  const subtotal = Number(cart.subtotal ?? 0);
  const discount = Number(cart.promotion_discount ?? 0);
  const ratio =
    discount > 0 && subtotal > 0
      ? Math.max(0, Number(cart.promotional_subtotal ?? subtotal) / subtotal)
      : 1;
  return Math.round(gross * ratio * 100) / 100;
}

/** Total a pagar del carrito: subtotal promocional si hay descuento. */
export function cartPayableTotal(cart: Cart | null | undefined): number {
  if (!cart) return 0;
  return (cart.promotion_discount ?? 0) > 0
    ? (cart.promotional_subtotal ?? cart.subtotal ?? 0)
    : (cart.subtotal ?? 0);
}
