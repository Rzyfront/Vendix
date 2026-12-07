import { Invoice } from '../../interfaces/invoice.interface';

/**
 * QUI-1114 — what a DIAN-rejected invoice accepts before being resent with the
 * same number (Rafael, option A). Same wording as the backend refusal
 * (`REJECTED_INVOICE_CORRECTION_SCOPE_MESSAGE`).
 */
export const REJECTED_INVOICE_CORRECTION_SCOPE =
  'Antes de reenviarla con el mismo número solo puedes corregir el cliente, los códigos y las descripciones. Si necesitas cambiar cantidades, precios, descuentos o impuestos, anula la factura y vuelve a facturar.';

const FINAL_CONSUMER_DOCUMENT_NUMBER = '222222222222';

/**
 * How the acquirer of a rejected invoice is corrected, mirroring the backend
 * rules of `PATCH :id/correct-rejected`:
 *  - `editable`: no linked customer — the invoice snapshot is what the DIAN
 *    receives, so it is edited here.
 *  - `customer_record`: linked customer — the resend reads the customer record,
 *    so the fix is made in Clientes.
 *  - `final_consumer`: Consumidor final stays Consumidor final.
 *  - `frozen`: holder comes from a contract or an order account.
 */
export type RejectedCorrectionAcquirerMode =
  | 'editable'
  | 'customer_record'
  | 'final_consumer'
  | 'frozen';

export function rejectedCorrectionAcquirerMode(
  invoice: Pick<
    Invoice,
    'customer_id' | 'contract_id' | 'financial_account_id' | 'customer_tax_id'
  > | null,
): RejectedCorrectionAcquirerMode {
  if (!invoice) return 'frozen';
  if (invoice.contract_id != null || invoice.financial_account_id) {
    return 'frozen';
  }
  if (invoice.customer_id != null) return 'customer_record';
  const digits = String(invoice.customer_tax_id ?? '').replace(/\D/g, '');
  if (digits === FINAL_CONSUMER_DOCUMENT_NUMBER) return 'final_consumer';
  return 'editable';
}

const DOCUMENT_TYPE_ALIASES: Record<string, string> = {
  CC: '13',
  NIT: '31',
  CE: '22',
  PP: '41',
  PASAPORTE: '41',
  PASSPORT: '41',
  TI: '12',
};

/** Snapshots may hold the acronym (`'NIT'`); the correction speaks DIAN codes. */
export function toDianDocumentTypeCode(value: string | null | undefined): string {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return '';
  return DOCUMENT_TYPE_ALIASES[raw] ?? raw;
}
