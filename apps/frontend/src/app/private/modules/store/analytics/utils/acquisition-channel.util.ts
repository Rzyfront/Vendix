/**
 * QUI-627 — etiquetas de los canales de adquisición de clientes.
 *
 * El backend devuelve el canal de la primera venta consumada (`orders.channel`)
 * o `no_purchase` para los clientes vinculados sin compra. La misma etiqueta se
 * usa en la vista de Adquisición y en su reporte.
 */
export const NO_PURCHASE_CHANNEL = 'no_purchase';

export const ACQUISITION_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  pos: 'POS',
  ecommerce: 'Tienda online',
  agent: 'Agente IA',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
  [NO_PURCHASE_CHANNEL]: 'Sin compra',
};

export function acquisitionChannelLabel(channel: string | null | undefined): string {
  if (!channel) return 'Sin canal';
  return (
    ACQUISITION_CHANNEL_LABELS[channel] ??
    channel.charAt(0).toUpperCase() + channel.slice(1)
  );
}
