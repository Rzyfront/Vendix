import { bookingMarkersOf, stripBookingMarker } from '@common/utils/booking-note-marker.util';
import {
  TERMINAL_ORDER_STATES,
  isKitchenPaperLine,
  resolveKitchenPaperPolicy,
  type KdsDeliveryStorePolicy,
} from './kds-delivery.util';
import { normalizeKitchenMode, resolveHybridPrintPolicyFrom } from './kitchen-mode.util';

/**
 * QUI-1507 — la comanda de papel también lista, al final, los productos que no se
 * preparan y que la tienda eligió (`paper_delivery_mode` + `paper_delivery`).
 *
 * QUI-1518 — aplica en cocina física e híbrida, y no mira lo que va al KDS: un
 * producto «Por entregar» en pantalla sale en papel solo si se eligió aquí.
 *
 * Cambia SOLO el papel. No hay fila de cocina: ni inventario, ni estados, ni
 * entregas se enteran. Qué salió ya en papel queda en el historial de la orden,
 * en el `kitchen_fired` de cada envío (`payload.paper_items`), y de ahí sale lo
 * que falta por imprimir. Con el ajuste en «No» nadie pasa de la primera línea.
 */
export interface KitchenPaperRecord {
  order_item_id: number;
  product_id: number;
  product_variant_id: number | null;
  quantity: number;
  /** Híbrida: la comanda donde salió. Sin ella, la primera del envío. */
  ticket_id?: number;
}

const LINE_SELECT = {
  id: true,
  product_id: true,
  product_variant_id: true,
  quantity: true,
  notes: true,
  cancelled_at: true,
  delivered_at: true,
  service_line_kind: true,
  inventory_consumed_at_fire: true,
  fulfillment_destination: true,
  skip_kds: true,
  variant_attributes: true,
  variant_sku: true,
  product_variants: { select: { name: true } },
  products: {
    select: { id: true, name: true, sku: true, product_type: true, paper_delivery: true, kds_id: true },
  },
  kitchen_ticket_items: { select: { id: true, is_delivery_only: true } },
  // Lo que la hoja lee de la línea: para llevar, adiciones y valor (QUI-1506).
  is_takeaway: true,
  weight: true,
  price_unit_quantity: true,
  unit_price: true,
  total_price: true,
  discount_amount: true,
  tax_amount_item: true,
  order_item_taxes: { select: { tax_amount: true } },
  order_item_options: {
    orderBy: { id: 'asc' },
    select: { group_name: true, option_name: true, price_delta: true, note: true },
  },
} as const;

export interface KitchenPaperLine {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  quantity: number;
  notes: string | null;
  cancelled_at: Date | null;
  delivered_at: Date | null;
  [field: string]: any;
}

/** Unidades de una línea que salieron en la hoja de un envío. */
export interface KitchenPaperSend {
  ticket_id: number;
  line: KitchenPaperLine;
  quantity: number;
}

interface PaperEvent {
  event_type: string;
  order_item_id: number | null;
  payload: unknown;
}

const sum = (sends: KitchenPaperSend[], lineId: number): number =>
  sends.reduce((total, send) => total + (send.line.id === lineId ? send.quantity : 0), 0);

/** Deja la línea con `units` como mucho: sobra lo del último envío. */
function cap(sends: KitchenPaperSend[], lineId: number, units: number): void {
  let extra = sum(sends, lineId) - units;
  for (const send of [...sends].reverse()) {
    if (extra <= 0) return;
    if (send.line.id !== lineId) continue;
    const cut = Math.min(extra, send.quantity);
    send.quantity -= cut;
    extra -= cut;
  }
}

/** Qué salió en cada hoja, según el historial de la orden (en orden). Módulo puro. */
export function readKitchenPaper(
  events: readonly PaperEvent[],
  lines: readonly KitchenPaperLine[],
): KitchenPaperSend[] {
  const byId = new Map(lines.map((line) => [line.id, line]));
  const sends: KitchenPaperSend[] = [];
  const orphans: Array<KitchenPaperRecord & { ticket_id: number }> = [];
  for (const event of events) {
    const payload = (event.payload ?? {}) as {
      ticket_ids?: unknown;
      paper_items?: unknown;
      quantity_after?: unknown;
      quantity?: unknown;
    };
    if (event.event_type === 'item_cancelled' || event.event_type === 'item_updated') {
      // Se canceló una parte o se bajó la cantidad: lo que se agregue después
      // vuelve a ser nuevo.
      const left = Number(
        event.event_type === 'item_updated' ? payload.quantity : payload.quantity_after,
      );
      if (event.order_item_id != null && left > 0) cap(sends, event.order_item_id, left);
      continue;
    }
    if (event.event_type !== 'kitchen_fired' || !Array.isArray(payload.paper_items)) continue;
    const ticket_id = Number((payload.ticket_ids as unknown[] | undefined)?.[0]);
    if (!Number.isInteger(ticket_id)) continue;
    for (const record of payload.paper_items as KitchenPaperRecord[]) {
      const line = byId.get(record.order_item_id);
      const sheet = record.ticket_id ?? ticket_id;
      if (line) sends.push({ ticket_id: sheet, line, quantity: Number(record.quantity) || 0 });
      else orphans.push({ ...record, ticket_id: sheet });
    }
  }
  // Editar la orden borra las líneas y las crea de nuevo: el mismo producto ya salió.
  for (const orphan of orphans) {
    let units = Number(orphan.quantity) || 0;
    for (const line of lines) {
      if (units <= 0) break;
      if (line.cancelled_at || line.product_id !== orphan.product_id) continue;
      if ((line.product_variant_id ?? null) !== (orphan.product_variant_id ?? null)) continue;
      const quantity = Math.min(units, line.quantity - sum(sends, line.id));
      if (quantity <= 0) continue;
      sends.push({ ticket_id: orphan.ticket_id, line, quantity });
      units -= quantity;
    }
  }
  return sends;
}

export interface KitchenPaper {
  settings: unknown;
  orderState: string;
  scheduled: boolean;
  tableId: number | null;
  policy: KdsDeliveryStorePolicy;
  autoDelivery: boolean;
  lines: KitchenPaperLine[];
  /** Con unidades vivas. Una línea cancelada conserva las que salieron. */
  sends: KitchenPaperSend[];
}

/** `null` = la regla no aplica en esta tienda (o la orden no existe). */
export async function loadKitchenPaper(
  client: any,
  storeId: number,
  orderId: number,
  opts: { settings?: unknown; beforeLinesRead?: () => Promise<void> } = {},
): Promise<KitchenPaper | null> {
  const settings: unknown =
    opts.settings !== undefined
      ? opts.settings
      : ((
          await client.store_settings.findFirst({
            where: { store_id: storeId },
            select: { settings: true },
          })
        )?.settings ?? null);
  // Sin industria aún: si el ajuste está en «No» o no hay papel, no se lee más.
  if (!resolveKitchenPaperPolicy({ industries: ['restaurant'], settings }).enabled) return null;
  const store = await client.stores.findFirst({
    where: { id: storeId },
    select: { industries: true },
  });
  const policy = resolveKitchenPaperPolicy({ industries: store?.industries, settings });
  if (!policy.enabled) return null;
  await opts.beforeLinesRead?.();
  const order = await client.orders.findFirst({
    where: { id: orderId, store_id: storeId },
    select: {
      state: true,
      fulfillment_schedule: { select: { id: true } },
      table_sessions: { orderBy: { opened_at: 'desc' }, take: 1, select: { table_id: true } },
    },
  });
  if (!order) return null;
  const [rows, events] = await Promise.all([
    client.order_items.findMany({
      where: { order_id: orderId, product_id: { not: null }, service_line_kind: null },
      orderBy: { id: 'asc' },
      select: LINE_SELECT,
    }),
    client.order_events.findMany({
      where: {
        store_id: storeId,
        order_id: orderId,
        event_type: { in: ['kitchen_fired', 'item_cancelled', 'item_updated'] },
      },
      orderBy: { id: 'asc' },
      select: { event_type: true, order_item_id: true, payload: true },
    }),
  ]);
  // Cancelar la orden entera no marca cada línea que no pasa por cocina.
  const lines: KitchenPaperLine[] = rows.map((line: KitchenPaperLine) =>
    order.state === 'cancelled' && !line.cancelled_at ? { ...line, cancelled_at: new Date() } : line,
  );
  const sends = readKitchenPaper(events, lines);
  // Se redujo la cantidad editando la orden: la hoja nunca dice más que la línea.
  for (const line of lines) if (!line.cancelled_at) cap(sends, line.id, line.quantity);
  return {
    settings,
    orderState: order.state,
    scheduled: order.fulfillment_schedule != null,
    tableId: order.table_sessions?.[0]?.table_id ?? null,
    policy,
    autoDelivery:
      (settings as { restaurant?: { auto_delivery?: unknown } } | null)?.restaurant
        ?.auto_delivery === true,
    lines,
    sends,
  };
}

/** Lo elegido que todavía no ha salido en papel, con las unidades que faltan. */
export function pendingPaperOf(
  paper: KitchenPaper | null,
  opts: { orderItemIds?: number[]; allowScheduled?: boolean } = {},
): KitchenPaperRecord[] {
  if (!paper) return [];
  if (paper.scheduled && !opts.allowScheduled) return [];
  // Un programado solo de bebidas se cierra al cobrarlo, antes de su hora.
  const paidAhead = paper.scheduled && paper.orderState === 'finished';
  if (TERMINAL_ORDER_STATES.has(paper.orderState) && !paidAhead) return [];
  return paper.lines
    .filter(
      (line) =>
        !line.cancelled_at &&
        // Con «Entregas automáticas» queda entregado al pedirlo: igual va en el papel.
        (!line.delivered_at || paper.autoDelivery || paidAhead) &&
        !line.inventory_consumed_at_fire &&
        // Un plato ya sale por su comanda; la fila «Por entregar» es solo del KDS.
        !line.kitchen_ticket_items?.some((row: any) => !row.is_delivery_only) &&
        bookingMarkersOf(line.notes).length === 0 &&
        (!opts.orderItemIds || opts.orderItemIds.includes(line.id)) &&
        isKitchenPaperLine(paper.policy, {
          product: line.products,
          fulfillment_destination: line.fulfillment_destination,
          skip_kds: line.skip_kds,
        }),
    )
    .map((line) => ({
      order_item_id: line.id,
      product_id: line.product_id!,
      product_variant_id: line.product_variant_id ?? null,
      quantity: line.quantity - sum(paper.sends, line.id),
    }))
    .filter((record) => record.quantity > 0);
}

export const isHybridPaper = (paper: KitchenPaper): boolean =>
  normalizeKitchenMode(
    (paper.settings as { restaurant?: { kitchen_mode?: unknown } } | null)?.restaurant
      ?.kitchen_mode,
  ) === 'hybrid';

/** ¿Esa estación saca comanda en papel? En física, todas. */
export const stationPrintsPaper = (paper: KitchenPaper, kdsId: number): boolean =>
  !isHybridPaper(paper) ||
  !resolveHybridPrintPolicyFrom(
    (paper.settings as { restaurant?: unknown }).restaurant,
  ).screenOnlyKdsIds.has(kdsId);

/**
 * QUI-1518 — híbrida: cada estación imprime su comanda y alguna puede ser solo de
 * pantalla. Lo de papel sale en la de su estación; si esa no imprime, en la
 * primera que sí. `null` = ninguna del envío imprime: necesita su propia hoja.
 */
export function placeHybridPaper(
  paper: KitchenPaper,
  records: readonly KitchenPaperRecord[],
  tickets: ReadonlyArray<{ id: number; kds_id: number }>,
  defaultKdsId: number | null,
): KitchenPaperRecord[] | null {
  const printing = tickets.filter((ticket) => stationPrintsPaper(paper, ticket.kds_id));
  if (printing.length === 0) return null;
  const stationOf = new Map(
    paper.lines.map((line) => [line.id, line.products?.kds_id ?? defaultKdsId]),
  );
  return records.map((record) => {
    const own = printing.find((ticket) => ticket.kds_id === stationOf.get(record.order_item_id));
    return { ...record, ticket_id: (own ?? printing[0]).id };
  });
}

/**
 * Lo que va en papel, con la forma de un plato de la comanda. Su id es el de la
 * línea en NEGATIVO: nunca choca con el de una fila de cocina.
 */
export function kitchenPaperItems(sends: readonly KitchenPaperSend[]): any[] {
  const items = new Map<number, any>();
  for (const { ticket_id, line, quantity } of sends) {
    if (quantity <= 0) continue;
    // Más unidades en otro envío siguen siendo el mismo renglón.
    const same = items.get(line.id);
    if (same) {
      same.quantity += quantity;
      continue;
    }
    items.set(line.id, {
      id: -line.id,
      order_item_id: line.id,
      kitchen_ticket_id: ticket_id,
      status: line.cancelled_at ? 'cancelled' : 'in_preparation',
      is_delivery_only: true,
      on_paper_only: true,
      quantity,
      notes: stripBookingMarker(line.notes) || null,
      variant_label:
        line.product_variants?.name || line.variant_attributes || line.variant_sku || null,
      product: line.products,
      order_item: line,
      exclusions: [],
    });
  }
  return [...items.values()];
}

/** La línea en todos sus envíos: la corrección dice «quedan» sobre el total. */
export const paperItemOfLine = (paper: KitchenPaper | null, orderItemId: number): any[] =>
  paper ? kitchenPaperItems(paper.sends.filter((send) => send.line.id === orderItemId)) : [];

/** Lo que salió (o va a salir) en la hoja de ese envío, vivo o cancelado. */
export const paperItemsOfTicket = (paper: KitchenPaper | null, ticketId: number): any[] =>
  paper ? kitchenPaperItems(paper.sends.filter((send) => send.ticket_id === ticketId)) : [];

/** Lo que el detalle de la orden y la cuenta de la mesa necesitan para sus botones. */
export interface KitchenPaperView {
  /** Habilitan «Enviar a cocina». No dejan la orden esperando ni la bloquean. */
  kitchen_paper_pending_item_ids: number[];
  /** Hojas ya enviadas con algo vivo: «Imprimir comanda» las reimprime. */
  kitchen_paper_ticket_ids: number[];
}

/** Informativo: sin la regla o si falla, `null` y la pantalla queda como siempre. */
export async function loadKitchenPaperView(
  client: any,
  storeId: number,
  orderId: number,
  settings?: unknown,
): Promise<KitchenPaperView | null> {
  try {
    const paper = await loadKitchenPaper(client, storeId, orderId, { settings });
    if (!paper) return null;
    const live = paper.sends.filter((send) => !send.line.cancelled_at && send.quantity > 0);
    return {
      // Ya cerrada, solo la agenda la envía: su botón no pasa por aquí.
      kitchen_paper_pending_item_ids:
        paper.orderState === 'finished'
          ? []
          : pendingPaperOf(paper, { allowScheduled: true }).map((record) => record.order_item_id),
      kitchen_paper_ticket_ids: [...new Set(live.map((send) => send.ticket_id))],
    };
  } catch {
    return null;
  }
}
