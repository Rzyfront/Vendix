import { Prisma } from '@prisma/client';

/**
 * QUI-1533 · `orders.channel` dice de DÓNDE vino el pedido; el carril dice QUIÉN
 * lo atiende. Son dos preguntas distintas desde que el pedido que registra la
 * tienda (Bandeja del CRM o un flujo de WhatsApp) queda con canal `whatsapp`:
 * la persona ya lo tomó, así que se cobra, factura, descuenta y va a cocina como
 * cualquier venta de caja. El que arma el cliente en la tienda en línea y termina
 * por WhatsApp no tiene quien lo registre y sigue el carril en línea.
 *
 * Toda regla que antes preguntaba `channel === 'pos'` para decidir una operación
 * usa {@link saleLane}. Listados, filtros y reportes muestran `channel` tal cual.
 */
export interface SaleLaneOrder {
  channel?: string | null;
  /** Obligatorio al leer la orden: sin él, un pedido de chat parece en línea. */
  created_by_user_id: number | null | undefined;
}

/** `'pos'` si lo atiende la caja; si no, el canal de la orden. */
export function saleLane(order: SaleLaneOrder): string | null {
  if (order.channel === 'whatsapp' && order.created_by_user_id != null) return 'pos';
  return order.channel ?? null;
}

export const isCounterSale = (order: SaleLaneOrder): boolean => saleLane(order) === 'pos';

/** Pedido de WhatsApp que registró la tienda, como filtro de Prisma. */
export const STAFF_WHATSAPP_WHERE = {
  channel: 'whatsapp',
  created_by_user_id: { not: null },
} satisfies Prisma.ordersWhereInput;

/** {@link isCounterSale} como filtro de Prisma. */
export const COUNTER_SALE_WHERE = {
  OR: [{ channel: 'pos' }, STAFF_WHATSAPP_WHERE],
} satisfies Prisma.ordersWhereInput;

/** {@link saleLane} en SQL, para la orden con alias `o`. */
export const SALE_LANE_SQL = Prisma.sql`(CASE
  WHEN o.channel::text = 'whatsapp' AND o.created_by_user_id IS NOT NULL THEN 'pos'
  ELSE o.channel::text
END)`;
