/**
 * cod-auto-invoicing S4 — document rules of the POS «Nuevo cliente» form.
 *
 * Guests and Consumidor final never have to give a document: a customer
 * without one is saved and the electronic invoice (if any) goes out as
 * Consumidor final. Only the pair is enforced, the same rule as
 * `PosCustomerService.validateCustomerData`: a number needs its type and a
 * type needs its number.
 */
export interface CustomerDocumentRequirement {
  typeRequired: boolean;
  numberRequired: boolean;
}

export function customerDocumentRequirement(
  documentType: string | null | undefined,
  documentNumber: string | null | undefined,
): CustomerDocumentRequirement {
  const hasType = !!documentType?.trim();
  const hasNumber = !!documentNumber?.trim();
  return {
    typeRequired: hasNumber && !hasType,
    numberRequired: hasType,
  };
}

/** Helper text shown under the document when automatic invoicing is on. */
export function customerDocumentHint(autoEmit: boolean): string | null {
  return autoEmit
    ? 'Opcional. Sin documento, la factura electrónica saldrá a Consumidor final.'
    : null;
}

/** Generic DIAN Consumidor final document: it never identifies a buyer. */
const FINAL_CONSUMER_DOCUMENT = '222222222222';

/** The record shared by every sale without an identified customer. */
export const isFinalConsumerDocument = (number: string | null | undefined): boolean =>
  (number ?? '').replace(/\D/g, '') === FINAL_CONSUMER_DOCUMENT;

/** What the customer form holds, as far as the electronic invoice cares. */
export interface ElectronicInvoiceCustomerData {
  personType?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  legalName?: string | null;
  documentType?: string | null;
  documentNumber?: string | null;
}

/**
 * QUI-1320 — data still missing for an electronic invoice in the customer's
 * name. Mirrors the backend rule (`resolveAcquirerRail`): the invoice is
 * nominative only with document type + number (not the Consumidor final
 * one) and a name (razón social, or first and last name). Anything missing
 * sends the invoice to Consumidor final. Empty list = complete.
 */
export function missingElectronicInvoiceData(
  data: ElectronicInvoiceCustomerData,
): string[] {
  const missing: string[] = [];
  const number = (data.documentNumber ?? '').trim();
  if (!number || isFinalConsumerDocument(number)) {
    missing.push('el número de documento');
  } else if (!data.documentType?.trim()) {
    missing.push('el tipo de documento');
  }
  if (data.personType === 'JURIDICA') {
    if (!data.legalName?.trim()) missing.push('la razón social');
  } else {
    if (!data.firstName?.trim()) missing.push('el nombre');
    if (!data.lastName?.trim()) missing.push('el apellido');
  }
  return missing;
}

/**
 * QUI-1320 — warning shown when the customer is meant for an electronic
 * invoice but the form is incomplete: the sale is still saved and the
 * invoice goes out as Consumidor final (CF). `null` when nothing is missing.
 */
export function electronicInvoiceWarning(
  data: ElectronicInvoiceCustomerData,
): string | null {
  const missing = missingElectronicInvoiceData(data);
  if (missing.length === 0) return null;
  const list =
    missing.length === 1
      ? missing[0]
      : `${missing.slice(0, -1).join(', ')} y ${missing[missing.length - 1]}`;
  return missing.length === 1
    ? `Para la factura electrónica falta ${list}. Sin ese dato, la venta se emite a Consumidor final (CF).`
    : `Para la factura electrónica faltan ${list}. Sin esos datos, la venta se emite a Consumidor final (CF).`;
}
