import type { Invoice } from '../interfaces/invoice.interface';

/** Facturas de venta: las notas y los documentos soporte no llevan el código. */
const SALE_INVOICE_TYPES: readonly string[] = ['sales_invoice', 'pos_equivalent_document'];

/**
 * QUI-1536 — orden de la que nace la factura, con la misma regla que imprime el
 * PDF (`order-reference.ts` del backend). `null` en la facturación directa.
 */
export function invoiceOrderReference(
  invoice: Pick<Invoice, 'invoice_type' | 'order'> | null | undefined,
): { label: string; code: string } | null {
  const number = invoice?.order?.order_number?.trim();
  if (!number || !SALE_INVOICE_TYPES.includes(invoice?.invoice_type ?? '')) return null;
  return {
    label: invoice?.order?.channel === 'pos' ? 'Orden POS' : 'Orden',
    code: number.startsWith('#') ? number : `#${number}`,
  };
}
