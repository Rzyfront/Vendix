/**
 * QUI-1308 — motivos rápidos para cancelar una orden o un ítem. Una sola
 * lista para todas las pantallas (detalle de la orden, mesas, estaciones):
 * tocar uno llena el campo de motivo, que sigue siendo editable.
 */
export const CANCEL_REASON_PRESETS: readonly string[] = [
  'Error de mesero',
  'Cliente canceló',
  'Producto en mal estado',
  'Producto agotado',
  'Demora en la preparación',
];
