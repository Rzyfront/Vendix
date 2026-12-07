/**
 * QUI-1112 (FQ7): origen de una cuenta por cobrar/pagar en lenguaje de negocio.
 * Muestra el tipo en español y el número del documento («Venta a crédito
 * ORD-1045»); nunca el tipo técnico ni el id interno (DT-68).
 */
const CARTERA_ORIGIN_LABELS: Record<string, string> = {
  credit_sale: 'Venta a crédito',
  order: 'Orden de venta',
  invoice: 'Factura',
  purchase_order: 'Orden de compra',
  expense: 'Gasto',
  support_document: 'Documento soporte',
  vendor_support_document: 'Documento soporte',
  service_deposit: 'Anticipo de servicio',
  layaway_payment: 'Plan separe',
  manual: 'Registro manual',
};

export function carteraOriginLabel(row: {
  source_type?: string | null;
  document_number?: string | null;
}): string {
  const type = CARTERA_ORIGIN_LABELS[row.source_type ?? ''] ?? 'Documento';
  const number = row.document_number?.trim();
  return number ? `${type} ${number}` : type;
}
