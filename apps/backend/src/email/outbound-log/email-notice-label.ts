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
 * QUI-1198 r9 H13: the electronic invoice travels as the DIAN ZIP (XML,
 * AttachedDocument and the PDF when the whole ZIP fits the 2 MB limit). The
 * inbox names it for what it is, so the store knows the PDF is inside.
 */
export const INVOICE_ZIP_DESCRIPTION = 'Factura electrónica (ZIP con el PDF y el XML de la DIAN)';

export function emailAttachmentDescription(
  originKey: string | null | undefined,
  filename: string,
  contentType: string | null | undefined,
): string | null {
  if (originKey !== 'invoice_delivery') return null;
  const isZip = contentType === 'application/zip' || /\.zip$/i.test(filename);
  return isZip ? INVOICE_ZIP_DESCRIPTION : null;
}
