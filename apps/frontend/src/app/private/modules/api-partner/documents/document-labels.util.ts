import type { SelectorOption } from '../../../../shared/components/selector/selector.component';

export const DOCUMENT_TYPE_LABEL: Record<string, string> = {
  sales_invoice: 'Factura de venta',
  credit_note: 'Nota crédito',
  debit_note: 'Nota débito',
  export_invoice: 'Factura de exportación',
  support_document: 'Documento soporte',
  support_adjustment_note: 'Nota de ajuste a documento soporte',
  pos_equivalent_document: 'Documento equivalente POS',
  equivalent_adjustment_note: 'Nota de ajuste a documento equivalente',
};

export const DIAN_STATUS_LABEL: Record<string, string> = {
  pending: 'Pendiente',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
  error: 'Con error',
  not_applicable: 'No aplica',
};

/** Badge key of the table `status` badges for each DIAN status. */
export const DIAN_STATUS_BADGE: Record<string, string> = {
  pending: 'pending',
  accepted: 'active',
  rejected: 'error',
  error: 'error',
  not_applicable: 'inactive',
};

export const DOCUMENT_TYPE_OPTIONS: SelectorOption[] = Object.entries(DOCUMENT_TYPE_LABEL).map(
  ([value, label]) => ({ value, label }),
);

export const DIAN_STATUS_OPTIONS: SelectorOption[] = ['pending', 'accepted', 'rejected', 'error'].map(
  (value) => ({ value, label: DIAN_STATUS_LABEL[value] }),
);

/** Invoices carry a CUFE; notes, support and equivalent documents a CUDE. */
export function uniqueCodeLabel(invoiceType: string): 'CUFE' | 'CUDE' {
  return invoiceType === 'sales_invoice' || invoiceType === 'export_invoice' ? 'CUFE' : 'CUDE';
}
