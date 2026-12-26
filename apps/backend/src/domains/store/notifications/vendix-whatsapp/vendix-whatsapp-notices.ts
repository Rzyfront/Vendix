import type { VendixWhatsappTemplateKey } from '../../../../vendix-whatsapp/templates/vendix-whatsapp-templates';

export type VendixWhatsappNoticeKey = 'new_order' | 'payment_pending' | 'low_stock' | 'cash_discrepancy';

export interface VendixWhatsappNotice {
  key: VendixWhatsappNoticeKey;
  label: string;
  description: string;
  /** Flujos de la tienda que lo originan: apagado allí, no existe aquí. */
  flow_keys: readonly string[];
  /** Permiso para ver ese dato en Vendix. */
  permission: string;
  template: VendixWhatsappTemplateKey;
  /** Singular y plural para el resumen tras el horario sin mensajes. */
  noun: readonly [string, string];
}

/**
 * Avisos que pueden llegar por el WhatsApp de Vendix (S9). El cierre de caja
 * no está: sale con el detalle y los destinatarios de QUI-1379 (S10).
 */
export const VENDIX_WHATSAPP_NOTICES: readonly VendixWhatsappNotice[] = [
  {
    key: 'new_order',
    label: 'Pedidos nuevos',
    description: 'Cuando entra un pedido por la tienda en línea, WhatsApp o Vexi. No incluye las ventas de mostrador.',
    // Sin el flujo base `new_order`: es cada venta del punto de venta, y
    // agotaría el tope que comparte con el cierre de caja.
    flow_keys: ['new_order_ecommerce', 'new_order_whatsapp', 'new_order_agent'],
    permission: 'store:orders:read',
    template: 'new_order',
    noun: ['pedido nuevo', 'pedidos nuevos'],
  },
  {
    key: 'payment_pending',
    label: 'Pagos por confirmar',
    description: 'Cuando un cliente sube un comprobante en un enlace de pago.',
    flow_keys: ['payment_receipt_submitted'],
    permission: 'store:payment_requests:read',
    template: 'payment_pending',
    noun: ['pago por confirmar', 'pagos por confirmar'],
  },
  {
    key: 'low_stock',
    label: 'Poco inventario',
    description: 'Una vez al día por producto.',
    flow_keys: ['low_stock'],
    permission: 'store:inventory:stock_levels:read',
    template: 'low_stock',
    noun: ['producto con poco inventario', 'productos con poco inventario'],
  },
  {
    key: 'cash_discrepancy',
    label: 'Diferencias de caja',
    description: 'Cuando una caja cierra con faltante o sobrante.',
    flow_keys: ['cash_session_discrepancy'],
    permission: 'store:cash_registers:read',
    template: 'cash_discrepancy',
    noun: ['diferencia de caja', 'diferencias de caja'],
  },
];

/**
 * El cierre completo no se enciende aquí: la tienda elige quién lo recibe
 * (S10). Quien lo recibe solo decide si llega también en su horario sin
 * mensajes; nace apagado.
 */
export const CASH_CLOSE_PREFERENCE = 'cash_close';
export const CASH_CLOSE_FLOW = 'cash_close_report';

/** Quien además puede ver los montos de una caja (S11). */
export const CASH_AMOUNTS_PERMISSION = 'store:cash_registers:reports';

const BY_FLOW = new Map(
  VENDIX_WHATSAPP_NOTICES.flatMap((notice) => notice.flow_keys.map((key) => [key, notice] as const)),
);

export function noticeOfFlow(flow_key: string | null): VendixWhatsappNotice | undefined {
  return flow_key ? BY_FLOW.get(flow_key) : undefined;
}

/**
 * Clave del hecho, no del aviso: si el mismo pedido, comprobante o cierre se
 * avisa otra vez, el mensaje no se repite (S15). `null` = sin clave propia.
 */
export function noticeFactKey(
  notice: VendixWhatsappNoticeKey,
  data: Record<string, unknown>,
  store_day: string,
): string | null {
  const id = (name: string): number | null => {
    const value = Number(data[name]);
    return Number.isInteger(value) && value > 0 ? value : null;
  };
  const key = (prefix: string, name: string, rest = '') => {
    const value = id(name);
    return value === null ? null : `${prefix}:${value}${rest}`;
  };
  switch (notice) {
    case 'new_order':
      return key('order', 'order_id');
    case 'payment_pending':
      // Cada comprobante que sube el cliente es un hecho nuevo, sin clave
      // propia; el recordatorio de uno sin revisar es un hecho por día.
      return data.review_reminder_day
        ? key(
            'payment_review',
            'payment_request_id',
            `:${String(data.submitted_at)}:${Number(data.review_reminder_day)}`,
          )
        : null;
    case 'low_stock':
      return key('low_stock', 'product_id', `:${id('location_id') ?? 0}:${store_day}`);
    case 'cash_discrepancy':
      return key('cash_session', 'session_id');
  }
}

/** `3 pedidos nuevos y 1 producto con poco inventario`. */
export function digestText(keys: VendixWhatsappNoticeKey[]): string {
  const parts = VENDIX_WHATSAPP_NOTICES.flatMap((notice) => {
    const count = keys.filter((key) => key === notice.key).length;
    return count > 0 ? [`${count} ${notice.noun[count === 1 ? 0 : 1]}`] : [];
  });
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}` : (parts[0] ?? '');
}
