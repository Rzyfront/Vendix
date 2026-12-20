import AdmZip = require('adm-zip');
/**
 * QUI-1198 r1 H4: readable name of the fixed notice an email belongs to
 * (`crm_messages.origin_key`), shown as «Aviso: …» when the email has no
 * store template (`template_key`). The store sees which email it was
 * (invoice, booking confirmation...) instead of a bare «Notificación».
 */
const NOTICE_LABELS: Record<string, string> = {
  invoice_delivery: 'Factura electrónica',
  quotation: 'Cotización',
  data_collection_form: 'Formulario de datos',
  customer_updated: 'Actualización de datos',
  booking_reschedule_approved: 'Cambio de reserva aprobado',
  booking_reschedule_rejected: 'Cambio de reserva rechazado',
  lodging_booking_confirmation: 'Confirmación de reserva',
  lodging_receipt_rejected: 'Comprobante de reserva rechazado',
  lodging_guest_confirmation: 'Confirmación al huésped',
  lodging_guest_pre_arrival: 'Mensaje antes de la llegada',
  lodging_guest_post_stay: 'Mensaje después de la estadía',
  credit_installment_reminder: 'Recordatorio de cuota',
  scheduled_order_reminder: 'Recordatorio de pedido programado',
  service_reminder: 'Recordatorio de servicio',
  service_session_link: 'Acceso a la sesión de servicio',
  membership_access_credentials: 'Credenciales de membresía',
  signature_link: 'Enlace de firma',
  signature_otp: 'Código de firma',
  workflow_email: 'Correo de flujo',
  workflow_tracking_link: 'Enlace de seguimiento',
  pqr_received: 'PQR recibida',
  pqr_response: 'Respuesta a PQR',
  pqr_status: 'Cambio de estado de PQR',
  account_welcome: 'Bienvenida',
  account_password_reset: 'Recuperación de contraseña',
  account_locked: 'Cuenta bloqueada por intentos fallidos',
  order_created: 'Pedido creado',
  order_paid: 'Pedido pagado',
  order_shipped: 'Pedido enviado',
  order_delivered: 'Pedido entregado',
  order_cancelled: 'Pedido cancelado',
  order_refunded: 'Pedido reembolsado',
  product_template: 'Plantilla de producto',
};

/**
 * Label of a fixed notice, or `null` when the key has none: direct messages,
 * campaigns and resends already say what they are through their origin.
 */
export function emailNoticeLabel(originKey: string | null | undefined): string | null {
  if (!originKey) return null;
  return Object.prototype.hasOwnProperty.call(NOTICE_LABELS, originKey)
    ? NOTICE_LABELS[originKey]
    : null;
}

/**
 * QUI-1198 r9 H13 / r10 H3: the electronic invoice travels as the DIAN ZIP
 * (XML, AttachedDocument and the PDF only when the whole ZIP fits the 2 MB
 * limit, or when the PDF could be generated). The recorder reads the ZIP it
 * sent and stores what it really holds, so the inbox never promises a PDF
 * that did not go out.
 */
export const INVOICE_ZIP_WITH_PDF_DESCRIPTION =
  'Factura electrónica (ZIP con el PDF y el XML de la DIAN)';
export const INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION =
  'Factura electrónica (ZIP con el XML de la DIAN, sin el PDF)';
/** Rows recorded before r10, or a ZIP that could not be read. */
export const INVOICE_ZIP_DESCRIPTION = 'Factura electrónica (ZIP de la DIAN)';

function isInvoiceZip(
  originKey: string | null | undefined,
  filename: string,
  contentType: string | null | undefined,
): boolean {
  if (originKey !== 'invoice_delivery') return false;
  return contentType === 'application/zip' || /\.zip$/i.test(filename);
}

/**
 * Description stored when the email is recorded (resends keep the original
 * `origin_key`, so they are described from their own copy). Never throws: an
 * unreadable ZIP gets the generic text.
 */
export function describeSentAttachment(
  originKey: string | null | undefined,
  filename: string,
  contentType: string | null | undefined,
  content: unknown,
): string | null {
  if (!isInvoiceZip(originKey, filename, contentType)) return null;
  if (!Buffer.isBuffer(content)) return INVOICE_ZIP_DESCRIPTION;
  try {
    const entries = new AdmZip(content).getEntries();
    return entries.some((entry) => /\.pdf$/i.test(entry.entryName))
      ? INVOICE_ZIP_WITH_PDF_DESCRIPTION
      : INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION;
  } catch {
    return INVOICE_ZIP_DESCRIPTION;
  }
}

/** Description shown by the inbox: the stored one, or the generic text. */
export function emailAttachmentDescription(
  originKey: string | null | undefined,
  filename: string,
  contentType: string | null | undefined,
  stored?: string | null,
): string | null {
  if (stored) return stored;
  return isInvoiceZip(originKey, filename, contentType) ? INVOICE_ZIP_DESCRIPTION : null;
}
