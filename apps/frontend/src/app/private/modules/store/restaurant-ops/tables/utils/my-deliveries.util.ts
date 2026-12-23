import { TableSession, TableSessionOrderItem } from '../interfaces';
import {
  canDeliverLine,
  latestKitchenStatus,
} from '../../kds/utils/order-item-service-state.util';

/**
 * QUI-1304 — «Mis entregas»: lo que el mesero ya puede llevar a sus mesas.
 *
 * Decisión de Rafael (19-dic): la lista muestra SOLO lo entregable.
 *  - Un plato (preparable) aparece cuando cocina lo marcó «listo».
 *    Pendiente, en preparación, sin enviar o vencido no aparece.
 *  - Con cocina física no hay KDS que marque «listo»: el plato aparece en
 *    cuanto se envió a cocina, igual que en la pantalla de la mesa.
 *  - Lo que no se prepara (bebidas, productos directos) aparece de una vez,
 *    salvo que se entregue por KDS: espera a que su estación lo marque
 *    «listo», como un plato (QUI-1366).
 * Ya entregado o cancelado nunca aparece. La entrega se hace por la línea de
 * la cuenta (`PATCH table-sessions/:id/items/:orderItemId/deliver`), el mismo
 * camino de la pantalla de la mesa, que sirve a meseros sin dueño de estación.
 */

/** Etiqueta de estación para lo que no pasa por ninguna estación del KDS. */
export const DIRECT_DELIVERY_STATION = 'Directo';

export interface DeliveryLine {
  sessionId: number;
  orderItemId: number;
  name: string;
  variantLabel: string | null;
  quantity: number;
  /** Adiciones de la línea, ya como texto («Ajo», «Queso · extra»). */
  addons: string[];
  notes: string | null;
  isTakeaway: boolean;
  /** Desde cuándo espera (ms): envío a cocina o, sin cocina, alta en la cuenta. */
  since: number;
}

export interface DeliveryGroup {
  /** `sesión:ticket` (o `sesión:direct` para lo que no pasa por el KDS). */
  key: string;
  sessionId: number;
  tableName: string;
  /** Cliente de la cuenta o, sin cliente, el mesero que la abrió. */
  personLabel: string;
  station: string;
  ticketNumber: number | null;
  since: number;
  lines: DeliveryLine[];
}

export interface DeliverableOptions {
  /** La tienda opera con cocina física (`restaurant.kitchen_mode === 'physical'`). */
  physicalKitchen?: boolean;
}

/**
 * ¿Se puede entregar esta línea ahora mismo? Es la regla de la pantalla de la
 * mesa (`canDeliverLine`) con dos precisiones de esta lista:
 *  - una línea que ya tiene fila en el KDS pasa por cocina aunque no sea un
 *    plato (como en el backend, `canDeliverItem`);
 *  - lo vencido (`expired`) no aparece: la lista es «solo listos» y se entrega
 *    desde la mesa.
 */
export function isDeliverableNow(
  item: TableSessionOrderItem,
  options: DeliverableOptions = {},
): boolean {
  const status = latestKitchenStatus(item);
  if (status === 'expired') return false;
  return canDeliverLine({
    delivered: item.delivered_at != null || status === 'delivered',
    cancelled: item.cancelled_at != null || status === 'cancelled',
    needsKitchen: status != null || item.item_type === 'prepared',
    kitchenStatus: status,
    physicalKitchen: options.physicalKitchen === true,
  });
}

function toMs(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function personLabelOf(session: TableSession): string {
  const customer = session.order?.customer;
  if (customer) return `${customer.first_name} ${customer.last_name}`.trim();
  const alias = session.order?.customer_alias?.trim();
  if (alias) return alias;
  const waiter = session.table?.waiter;
  return waiter ? `${waiter.first_name} ${waiter.last_name}`.trim() : '';
}

/**
 * Agrupa lo entregable de las sesiones abiertas por ticket de cocina (lo que
 * no pasa por cocina va en un grupo «Directo» por mesa). Orden: lo más antiguo
 * primero, en los grupos y dentro de cada grupo.
 */
export function buildDeliveryGroups(
  sessions: readonly TableSession[],
  options: DeliverableOptions = {},
): DeliveryGroup[] {
  const groups = new Map<string, DeliveryGroup>();
  for (const session of sessions) {
    if (session.closed_at) continue;
    const fallbackSince = toMs(session.opened_at) ?? 0;
    const tableName = session.table?.name ?? `Mesa #${session.table_id}`;
    const personLabel = personLabelOf(session);
    for (const item of session.order?.order_items ?? []) {
      if (!isDeliverableNow(item, options)) continue;
      const row = item.kitchen_ticket_items?.[0] ?? null;
      const ticket = row?.kitchen_ticket ?? null;
      const since = toMs(ticket?.fired_at) ?? toMs(item.created_at) ?? fallbackSince;
      const key = `${session.id}:${row ? row.kitchen_ticket_id : 'direct'}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          sessionId: session.id,
          tableName,
          personLabel,
          station: row ? ticket?.station_name || 'Cocina' : DIRECT_DELIVERY_STATION,
          ticketNumber: ticket?.daily_number ?? null,
          since,
          lines: [],
        };
        groups.set(key, group);
      }
      group.since = Math.min(group.since, since);
      group.lines.push({
        sessionId: session.id,
        orderItemId: item.id,
        name: item.product_name,
        variantLabel: item.variant_label ?? null,
        quantity: Number(item.quantity) || 1,
        addons: (item.order_item_options ?? []).map((o) =>
          o.note ? `${o.option_name} · ${o.note}` : o.option_name,
        ),
        notes: item.notes?.trim() || null,
        isTakeaway: item.is_takeaway === true,
        since,
      });
    }
  }
  const list = Array.from(groups.values());
  for (const g of list) {
    g.lines.sort((a, b) => a.since - b.since || a.orderItemId - b.orderItemId);
  }
  return list.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
}

/** «5 min», «1 h 12 min». */
export function elapsedLabel(since: number, now: number): string {
  const mins = Math.max(0, Math.floor((now - since) / 60000));
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}
