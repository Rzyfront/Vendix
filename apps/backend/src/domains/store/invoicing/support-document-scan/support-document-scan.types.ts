import type { DocumentScanSource } from '@common/ai-ingest/documents/form-instruction';

/** QUI-1548 — lectura con IA del soporte de una compra (cuenta de cobro, cotización…). */
export const SUPPORT_DOCUMENT_SCAN_APP_KEY = 'support_document_ocr';

/** La cuenta de cobro más, si hace falta, el RUT del proveedor y otro anexo. */
export const MAX_SUPPORT_DOCUMENT_SCAN_FILES = 3;
/** El mismo tope del soporte adjunto: lo que se lee también se puede guardar. */
export const SUPPORT_DOCUMENT_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH = 8000;

/** `platform`: el comprador es Vendix (Súper Admin), no una tienda. */
export type SupportDocumentScanContext = 'store' | 'platform';

/** Lo que falta para crear el documento; la pantalla pide solo esto. */
export type SupportDocumentMissingField =
  | 'vendor_document_type'
  | 'vendor_document_number'
  | 'vendor_name'
  | 'vendor_address'
  | 'vendor_city'
  | 'vendor_postal_code'
  | 'reference'
  | 'issue_date'
  | 'due_date'
  | 'lines'
  | 'line_description'
  | 'line_unit_price'
  | 'account_code';

export interface SupportDocumentMissing {
  field: SupportDocumentMissingField;
  /** Español, listo para mostrar. */
  label: string;
}

export interface SupportDocumentScanVendor {
  /** Código DIAN que admite el documento soporte ('31' NIT…); null si no se sabe. */
  document_type: string | null;
  document_number: string | null;
  /** Calculado del número; null si no es NIT. */
  verification_digit: string | null;
  name: string | null;
  person_type: 'NATURAL' | 'JURIDICA' | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  municipality_code: string | null;
  city_name: string | null;
  department_name: string | null;
  /** Del último documento de la plataforma; la IA no lo lee. */
  postal_code: string | null;
  /** Proveedor ya registrado en la tienda con ese documento. */
  existing_supplier: { id: number; name: string } | null;
}

export interface SupportDocumentScanLine {
  description: string | null;
  quantity: number;
  /** Antes de IVA; null si el documento no lo dice. */
  unit_price: number | null;
  /** Porcentaje (19 = 19 %). 0 si el documento no cobra IVA. */
  tax_rate: number;
}

export interface SupportDocumentScanResult {
  /** false: no se entendió nada útil; la pantalla sigue en manual. */
  readable: boolean;
  vendor: SupportDocumentScanVendor;
  document: {
    /** Número de la cuenta de cobro o factura del proveedor. */
    reference: string | null;
    issue_date: string | null;
    due_date: string | null;
    /** '1' contado, '2' crédito. */
    payment_form: '1' | '2' | null;
  };
  account: { code: string; name: string } | null;
  lines: SupportDocumentScanLine[];
  missing: SupportDocumentMissing[];
  /** Español, listo para mostrar. */
  warnings: string[];
  scan_source: DocumentScanSource | null;
}
