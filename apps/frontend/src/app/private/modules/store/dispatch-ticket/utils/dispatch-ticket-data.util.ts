import type { Address, Order } from '../../orders/interfaces/order.interface';
import type { DispatchTicketData } from '../models/dispatch-ticket-data.model';
import { dispatchTicketLineTexts } from './dispatch-ticket-line.util';

/** Dirección guardada o, en órdenes de invitado, su snapshot (JSON u objeto). */
function shippingAddress(order: Order): Partial<Address> | null {
  const saved = order.addresses_orders_shipping_address_idToaddresses;
  if (saved?.address_line1?.toString().trim()) return saved;
  let snapshot: unknown = order.shipping_address_snapshot;
  if (typeof snapshot === 'string' && snapshot.trim()) {
    try {
      snapshot = JSON.parse(snapshot);
    } catch {
      snapshot = { address_line1: snapshot };
    }
  }
  return snapshot && typeof snapshot === 'object' ? (snapshot as Partial<Address>) : null;
}

/**
 * `Order → DispatchTicketData`, para el respaldo local del tiquete. El nombre
 * sigue el orden del detalle: alias, razón social, nombre y Consumidor Final.
 */
export function orderDispatchTicketData(
  order: Order,
  { dispatchedAt, courierName }: { dispatchedAt?: Date | null; courierName?: string } = {},
): DispatchTicketData {
  const address = shippingAddress(order);
  const user = order.users;
  const customerName =
    order.customer_alias?.trim() ||
    user?.legal_name?.trim() ||
    `${user?.first_name || ''} ${user?.last_name || ''}`.trim() ||
    'Consumidor Final';
  const at = dispatchedAt && !Number.isNaN(dispatchedAt.getTime()) ? dispatchedAt : new Date();

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    // Va al tiquete: sin la hora de 12 o 24 de la persona (QUI-1395).
    dateFormatted: at.toLocaleString(),
    storeName: order.stores?.name || 'Vendix',
    customer: {
      name: customerName,
      addressLine1: address?.address_line1 || '',
      addressLine2: address?.address_line2,
      city: address?.city,
    },
    items: (order.order_items || [])
      .filter((item) => item.cancelled_at == null)
      .map((item) => ({
        sku: item.products?.sku || item.product_variants?.sku || item.variant_sku || '',
        productName: item.product_name,
        orderedQty: Number(item.quantity || 0),
        dispatchedQty: Number(item.quantity || 0),
        ...dispatchTicketLineTexts(item),
      })),
    ...(courierName ? { courierName } : {}),
  };
}
