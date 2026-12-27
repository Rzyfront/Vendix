/**
 * Etiquetas en español de los estados de orden, para los mensajes del dry-run.
 * Duplica a propósito el mapa que el frontend tiene en `formatStatus`: el
 * backend redacta el motivo completo (el modal solo lo pinta), así que no puede
 * depender de que el cliente sepa traducir el enum.
 */
export const ORDER_STATE_LABELS: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pago Pendiente',
  processing: 'Procesando',
  shipped: 'Enviada',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
  finished: 'Finalizada',
};

/** Etiquetas del canal de venta, iguales a las de la lista de Órdenes. */
export const ORDER_CHANNEL_LABELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Online',
  agent: 'IA',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
};
