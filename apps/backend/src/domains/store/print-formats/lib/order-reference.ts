/**
 * QUI-1536 — código de la orden que originó una factura, para cruzar factura
 * y venta. Una sola regla para el XML, el PDF, los impresos, el correo y la
 * pantalla. Se lee de la orden: nunca se guarda en `invoices.notes`.
 */
import { isSaleInvoiceType } from './order-shipping-address';

export interface OrderReference {
  /** «Orden POS» si la venta es del POS; «Orden» en los demás canales. */
  label: string;
  /** `orders.order_number` tal como lo ve el cajero, con `#`. */
  code: string;
}

/** Columnas de la orden que lee `invoiceOrderReference`. */
export const ORDER_REFERENCE_SELECT = { order_number: true, channel: true };

/** Tope de `/Invoice/cbc:Note` (Anexo Técnico 1.9, regla FAD13). */
const DIAN_INVOICE_NOTE_MAX = 500;

/** `undefined` en notas, soportes y facturas que no vienen de una orden. */
export function invoiceOrderReference(invoice: any): OrderReference | undefined {
  if (!isSaleInvoiceType(invoice?.invoice_type)) return undefined;
  const number = String(invoice.order?.order_number ?? '').trim();
  if (!number) return undefined;
  return {
    label: invoice.order.channel === 'pos' ? 'Orden POS' : 'Orden',
    code: number.startsWith('#') ? number : `#${number}`,
  };
}

/** «Orden POS: #ORD2612300001». */
export function invoiceOrderReferenceText(invoice: any): string | undefined {
  const reference = invoiceOrderReference(invoice);
  return reference && `${reference.label}: ${reference.code}`;
}

/**
 * Texto de `cbc:Note`: las notas de la factura más el código de la orden. La
 * nota es texto libre y no entra en el CUFE/CUDE. Si no caben las dos, van
 * solo las notas: pasarse del tope sería un rechazo con el consecutivo gastado.
 */
export function invoiceXmlNote(invoice: any): string | undefined {
  const notes: string | undefined = invoice?.notes || undefined;
  const reference = invoiceOrderReferenceText(invoice);
  if (!reference) return notes;
  const combined = notes ? `${notes}\n${reference}` : reference;
  return combined.length <= DIAN_INVOICE_NOTE_MAX ? combined : notes;
}
