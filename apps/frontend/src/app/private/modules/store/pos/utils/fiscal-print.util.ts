import type { Order } from '../../orders/interfaces/order.interface';
import type { PosFiscalStatus } from '../services/pos-fiscal.service';

/** Tope para esperar a la DIAN antes de imprimir: la caja no se queda bloqueada. */
export const FISCAL_PRINT_TIMEOUT_MS = 10_000;

/** Pausas entre consultas del estado fiscal; después se repite la última. */
export const FISCAL_POLL_DELAYS_MS: readonly number[] = [1500, 2500, 4000];

export const FISCAL_PRINT_TIMEOUT_MESSAGE =
  'La DIAN tardó más de lo esperado en responder. El comprobante de contingencia está disponible para imprimir.';

/** La tienda emite sola la factura electrónica de ese carril (por defecto, el mostrador). */
export function emitsInvoiceAutomatically(
  activeFiscalAreas: readonly string[] | null | undefined,
  settings: unknown,
  lane: 'pos' | 'ecommerce' = 'pos',
): boolean {
  if (!activeFiscalAreas?.includes('invoicing')) return false;
  const invoicing = (
    settings as { invoicing?: Partial<Record<'pos' | 'ecommerce', { auto_emit?: boolean }>> } | null | undefined
  )?.invoicing;
  return Boolean(invoicing?.[lane]?.auto_emit);
}

type InvoiceLaneOrder = Pick<Order, 'state' | 'channel' | 'delivery_type' | 'payment_form' | 'bookings'> & {
  created_by_user_id?: number | null;
};

/** Mostrador, mesa o pedido de WhatsApp que registró la tienda. Espejo de `isPresentialPosSale`. */
function isPresentialSale(order: InvoiceLaneOrder): boolean {
  return (
    order.channel === 'pos' ||
    (order.channel === 'whatsapp' && order.created_by_user_id != null) ||
    order.delivery_type === 'dine_in'
  );
}

/**
 * ¿El cobro de esta orden guardada emite su factura ahora mismo? Espejo de las dos
 * compuertas del servidor (`emitPosSaleCompletedIfFullyPaid` y
 * `emitDeliveredOrderInvoiceIfReady`): un pedido con entrega se factura al estar
 * entregado, y cada carril tiene su propio ajuste.
 */
export function chargeEmitsInvoice(
  order: InvoiceLaneOrder,
  activeFiscalAreas: readonly string[] | null | undefined,
  settings: unknown,
): boolean {
  const presential = isPresentialSale(order);
  if (presential && order.delivery_type !== 'home_delivery') {
    return emitsInvoiceAutomatically(activeFiscalAreas, settings);
  }
  const delivered = order.state === 'delivered' || order.state === 'finished';
  // La orden de una reserva de alquiler se factura al pagarse, sin entrega.
  const rental = !presential && !!order.bookings?.length;
  if (!rental && (!delivered || order.payment_form === '2')) return false;
  return emitsInvoiceAutomatically(activeFiscalAreas, settings, presential ? 'pos' : 'ecommerce');
}

export function invoiceIssuedMessage(invoiceNumber: string | null | undefined): string {
  return invoiceNumber
    ? `Factura ${invoiceNumber} aceptada por la DIAN`
    : 'Factura aceptada por la DIAN';
}

export function invoiceFailedMessage(status: Pick<PosFiscalStatus, 'message'> | null | undefined): string {
  const reason = status?.message || 'Error en validación DIAN';
  return `No se pudo emitir la factura electrónica (${reason}). El comprobante de contingencia está disponible para imprimir.`;
}
