/**
 * Usos de correo que pueden enviar una plantilla de la biblioteca (QUI-1131).
 * Antes vivían en los componentes de ajustes generales que QUI-1196 reemplazó
 * por Notificaciones; el diálogo de predeterminadas de Plantillas los sigue usando.
 */

export const AUTOMATIC_EMAILS: ReadonlyArray<{
  key: string;
  label: string;
  description: string;
}> = [
  {
    key: 'customer_updated',
    label: 'Actualizamos tus datos',
    description: 'Al completar datos del cliente desde el punto de venta.',
  },
  {
    key: 'scheduled_order_reminder',
    label: 'Recordatorio de pedido programado',
    description: 'Antes de la entrega o recogida de un pedido por encargo.',
  },
  {
    key: 'credit_installment_reminder',
    label: 'Recordatorio de cuota',
    description: 'Antes del vencimiento de una cuota de una venta a crédito.',
  },
  {
    key: 'service_reminder',
    label: 'Recordatorio de servicio',
    description: 'Cuando toca repetir un servicio (mantenimiento, control, etc.).',
  },
  {
    key: 'lodging_booking_confirmation',
    label: 'Confirmación de reserva (motor de reservas)',
    description: 'Al confirmarse el pago de una reserva del hotel en línea.',
  },
  {
    key: 'lodging_receipt_rejected',
    label: 'Comprobante de pago rechazado',
    description: 'Cuando el hotel rechaza el comprobante de una reserva en espera.',
  },
  {
    key: 'lodging_guest_confirmation',
    label: 'Mensaje al huésped: confirmación',
    description: 'Correo automático al huésped tras confirmar la reserva.',
  },
  {
    key: 'lodging_guest_pre_arrival',
    label: 'Mensaje al huésped: antes de llegar',
    description: 'Antes de la llegada. En tu plantilla, el enlace de check-in en línea es la variable {{stay.precheckin_url}}.',
  },
  {
    key: 'lodging_guest_post_stay',
    label: 'Mensaje al huésped: después de la estadía',
    description: 'Después de la salida. En tu plantilla, el enlace de reseña es la variable {{stay.review_url}}.',
  },
];

/** Momentos de la orden que pueden enviar una plantilla (`ORDER_TEMPLATE_EVENTS` del backend). */
export const ORDER_EMAIL_EVENTS: ReadonlyArray<{
  event: string;
  label: string;
  description: string;
}> = [
  { event: 'created', label: 'Orden creada', description: 'Se envía cuando se registra la orden.' },
  { event: 'paid', label: 'Pago recibido', description: 'Se envía cuando la orden queda pagada por completo.' },
  { event: 'shipped', label: 'Orden enviada', description: 'Se envía cuando la orden sale hacia el cliente.' },
  { event: 'delivered', label: 'Orden entregada', description: 'Se envía cuando el cliente recibe la orden.' },
  { event: 'cancelled', label: 'Orden cancelada', description: 'Se envía cuando se cancela la orden.' },
  { event: 'refunded', label: 'Orden reembolsada', description: 'Se envía cuando se reembolsa la orden.' },
];
