/**
 * QUI-576 — withholding certificates RECEIVED from withholding agent customers
 * (`withholding_calculations.role = 'suffered'` on a sale). The certificate is
 * a file in the order's dossier; these are the shapes of
 * `store/withholding-tax/received-certificates` and
 * `store/withholding-tax/orders/:orderId/certificate`.
 */

export interface ReceivedCertificateFile {
  file_id: number;
  original_name: string;
  mime_type: string;
  uploaded_at: string;
}

export interface OrderCertificateStatus {
  order_id: number;
  has_suffered_withholding: boolean;
  withholding_amount: number;
  has_certificate: boolean;
  certificate: ReceivedCertificateFile | null;
}

export interface ReceivedCertificateRow {
  order_id: number;
  order_number: string;
  order_date: string | null;
  customer: {
    id: number;
    name: string;
    document_number: string | null;
  } | null;
  withholding_amount: number;
  has_certificate: boolean;
  certificate: ReceivedCertificateFile | null;
}

export interface ReceivedCertificatesQuery {
  page?: number;
  limit?: number;
  customer_id?: number;
  search?: string;
  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, store timezone. */
  date_from?: string;
  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, store timezone (inclusive). */
  date_to?: string;
  status?: 'with' | 'without';
}

export interface UploadedOrderCertificate {
  order_id: number;
  stored_file_id: number;
  dossier_id: number;
  dossier_item_id: number;
  original_name: string;
  uploaded_at: string;
}

/** Files accepted as a certificate (same MIME rules as the backend). */
export const CERTIFICATE_FILE_ACCEPT =
  'application/pdf,image/jpeg,image/png,image/webp,.pdf,.jpg,.jpeg,.png,.webp';

/** Signed URL of a received certificate (Finance download, `withholding:read`). */
export interface CertificateDownloadUrl {
  url: string;
  expires_in: number;
  original_name: string;
  mime_type: string;
}
