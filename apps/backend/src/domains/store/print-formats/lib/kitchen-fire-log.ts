/**
 * QUI-1443 · Rondas de un pedido, leídas de su historial (`order_events`).
 *
 * Cada envío a cocina deja UN evento `kitchen_fired` con las comandas que creó
 * (una por área). Es lo único que dice con certeza qué comandas salieron juntas
 * y cuáles fueron un reenvío: la hora de cada comanda no alcanza.
 */
export interface KitchenOrderEvent {
  event_type: string;
  order_item_id: number | null;
  payload: unknown;
  created_at: Date;
}

export interface KitchenFireLog {
  /** Comandas que aparecen en algún envío. */
  known: Set<number>;
  /** Número de ronda; sin entrada para un reenvío o un «Por entregar» suelto. */
  rounds: Map<number, number>;
  resent: Set<number>;
  /** Comandas que salieron en el mismo envío (incluida la propia). */
  together: Map<number, number[]>;
}

/** Los productos «Por entregar» de un envío se registran aparte, en la misma operación. */
const SAME_SEND_MS = 10_000;

export function readKitchenFires(events: readonly KitchenOrderEvent[]): KitchenFireLog {
  const log: KitchenFireLog = { known: new Set(), rounds: new Map(), resent: new Set(), together: new Map() };
  let last: { ids: number[]; at: number } | null = null;
  let round = 0;
  for (const event of events) {
    if (event.event_type !== 'kitchen_fired') continue;
    const payload = (event.payload ?? {}) as { ticket_ids?: unknown; resend?: unknown; kds_delivery?: unknown };
    const ids = (Array.isArray(payload.ticket_ids) ? payload.ticket_ids : []).map(Number).filter(Number.isInteger);
    if (ids.length === 0) continue;
    ids.forEach((id) => log.known.add(id));
    const at = new Date(event.created_at).getTime();
    if (payload.kds_delivery === true) {
      const group = last && at - last.at <= SAME_SEND_MS ? last.ids : [];
      group.push(...ids);
      ids.forEach((id) => log.together.set(id, group));
      continue;
    }
    last = { ids: [...ids], at };
    for (const id of ids) log.together.set(id, last.ids);
    if (payload.resend === true) {
      ids.forEach((id) => log.resent.add(id));
      continue;
    }
    round += 1;
    for (const id of ids) log.rounds.set(id, round);
  }
  return log;
}

/**
 * Cuándo se cancelaron esas unidades del plato; `undefined` si no quedó
 * registro. `before` distingue dos cancelaciones de la misma cantidad.
 */
export function cancelledAt(
  events: readonly KitchenOrderEvent[],
  orderItemId: number,
  units: number,
  before?: number | null,
): Date | undefined {
  const payloadOf = (e: KitchenOrderEvent) =>
    (e.payload ?? {}) as { quantity_cancelled?: unknown; quantity_before?: unknown };
  const matches = events.filter(
    (e) =>
      e.event_type === 'item_cancelled' &&
      e.order_item_id === orderItemId &&
      Number(payloadOf(e).quantity_cancelled) === units,
  );
  const exact = before == null ? [] : matches.filter((e) => Number(payloadOf(e).quantity_before) === before);
  return (exact.length ? exact : matches).pop()?.created_at;
}
