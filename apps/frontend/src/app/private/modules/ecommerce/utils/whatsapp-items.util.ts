import { CartItem } from '../services/cart.service';
import { WhatsappCheckoutRequest } from '../services/checkout.service';

/**
 * Líneas del carrito para el pedido directo por WhatsApp
 * (`POST /ecommerce/checkout/whatsapp`). Única copia para el botón del
 * carrito/su barra y «Continuar por WhatsApp» del checkout, así no se separan.
 * La presentación elegida viaja: sin ella el pedido sale al precio de la
 * presentación por defecto. Adiciones y reservas no caben en este endpoint.
 */
export function toWhatsappItems(
  items: ReadonlyArray<CartItem> | null | undefined,
): NonNullable<WhatsappCheckoutRequest['items']> {
  return (items ?? []).map((item) => ({
    product_id: item.product_id,
    product_variant_id: item.product_variant_id || undefined,
    quantity: item.quantity,
    price_tier_id: item.price_tier?.id ?? undefined,
    notes: item.notes?.trim() || undefined,
  }));
}
