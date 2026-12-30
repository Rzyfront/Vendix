import type { Prisma } from '@prisma/client';
import { bookingMarkersOf, stripBookingMarker } from '@common/utils/booking-note-marker.util';
import type { OrderHistoryService } from '../orders/order-history/order-history.service';
import { loadAutoDeliveryStore } from './auto-delivery.util';
import { TERMINAL_ORDER_STATES } from './kds-delivery.util';
import { comandaMayBeOnPaper, isKitchenAutoFireOn, queueCorrectionInTx } from './kitchen-auto-fire.util';
import { KITCHEN_CORRECTION_MARK } from './kitchen-correction-document.util';
import { normalizeKitchenMode } from './kitchen-mode.util';
import { loadKitchenPaper } from './kitchen-paper.util';
import { DEAD_KITCHEN_ITEM_STATES } from './kitchen-station-document.util';

/**
 * QUI-1512 — hoja de corrección cuando cambia lo que dice la comanda sin cambiar
 * unidades: la nota de un plato, «Para llevar» o la nota de la orden.
 *
 * `document_id`: `"<ticketId>:correction:details:<eventId>[:<kdsId>]"`. El antes y
 * el ahora no caben en el id: quedan en el historial de la orden, en el evento
 * `kitchen_corrected`. `kdsId` = solo lo de esa estación (cocina física con reglas
 * de impresión por área).
 */
export interface KitchenDetailCorrectionDocument {
  ticketId: number;
  eventId: number;
  kdsId: number | null;
}

export const kitchenDetailCorrectionDocumentId = (
  ticketId: number,
  eventId: number,
  kdsId?: number,
): string =>
  `${ticketId}:${KITCHEN_CORRECTION_MARK}:details:${eventId}${kdsId ? `:${kdsId}` : ''}`;

const DETAIL_RE = new RegExp(
  `^([1-9]\\d*):${KITCHEN_CORRECTION_MARK}:details:([1-9]\\d*)(?::([1-9]\\d*))?$`,
);

export function parseKitchenDetailCorrectionDocumentId(
  documentId: number | string,
): KitchenDetailCorrectionDocument | null {
  const match = DETAIL_RE.exec(String(documentId));
  if (!match) return null;
  return {
    ticketId: Number(match[1]),
    eventId: Number(match[2]),
    kdsId: match[3] ? Number(match[3]) : null,
  };
}

export interface KitchenLineDetailChange {
  order_item_id: number;
  note?: { before: string | null; after: string | null };
  takeaway?: { before: boolean; after: boolean };
}

/** Lo que cambió, sin marcadores internos. Es también el payload del evento. */
export interface KitchenDetailChanges {
  lines: KitchenLineDetailChange[];
  order_note?: { before: string | null; after: string | null };
}

/** `null` = ese evento no es de esa orden: no hay hoja que armar. */
export async function loadKitchenDetailChanges(
  client: any,
  where: { event_id: number; store_id: number; order_id: number },
): Promise<(KitchenDetailChanges & { created_at: Date }) | null> {
  const event = await client.order_events.findFirst({
    where: {
      id: where.event_id,
      store_id: where.store_id,
      order_id: where.order_id,
      event_type: 'kitchen_corrected',
    },
    select: { payload: true, created_at: true },
  });
  if (!event) return null;
  const payload = (event.payload ?? {}) as Partial<KitchenDetailChanges>;
  return {
    lines: payload.lines ?? [],
    ...(payload.order_note && { order_note: payload.order_note }),
    created_at: event.created_at,
  };
}

/** Los renglones que dicen el cambio en la hoja. */
export function kitchenDetailLabels(change: KitchenLineDetailChange): string[] {
  const labels: string[] = [];
  if (change.takeaway) {
    labels.push(change.takeaway.after ? 'Ahora: PARA LLEVAR' : 'Ya NO es para llevar');
  }
  if (change.note) {
    const { before, after } = change.note;
    if (before) labels.push(`Nota antes: ${before}`);
    labels.push(after ? `Nota ahora: ${after}` : 'Ahora: sin nota');
  }
  return labels;
}

/** Nota que ve una persona: sin el marcador interno de la reserva. */
export const visibleNote = (note: string | null | undefined): string | null =>
  stripBookingMarker(note ?? null)?.trim() || null;

/**
 * Guarda la nota de una línea y la copia a cocina en lo que aún no se prepara. La
 * reserva que el POS dejó en la nota (`[BOOKING:{…}]`, QUI-1152) se conserva.
 * Devuelve los tickets que cambiaron en pantalla.
 */
export async function writeItemNoteInTx(
  tx: Prisma.TransactionClient,
  args: { order_id: number; order_item_id: number; current: string | null; note: string | null },
): Promise<number[]> {
  const stored = [args.note, ...bookingMarkersOf(args.current)].filter(Boolean).join(' ') || null;
  await tx.order_items.updateMany({
    where: { id: args.order_item_id, order_id: args.order_id },
    data: { notes: stored, updated_at: new Date() },
  });
  const pending = await tx.kitchen_ticket_items.findMany({
    where: { order_item_id: args.order_item_id, status: 'pending' },
    select: { kitchen_ticket_id: true },
  });
  if (pending.length > 0) {
    await tx.kitchen_ticket_items.updateMany({
      where: { order_item_id: args.order_item_id, status: 'pending' },
      data: { notes: args.note },
    });
  }
  return [...new Set(pending.map((row) => row.kitchen_ticket_id))];
}

/**
 * Corrige las comandas que ya están en papel. Con «Enviar a cocina al pedir»
 * apagado no sale nada solo: el cambio va en la siguiente impresión. Una comanda
 * todavía en cola tampoco necesita hoja, porque saldrá ya con lo nuevo.
 *
 * Se llama ANTES de enviar platos nuevos a cocina: su comanda nace corregida.
 */
export async function queueDetailCorrectionsInTx(
  tx: Prisma.TransactionClient,
  args: {
    store_id: number;
    order_id: number;
    organization_id?: number | null;
    changes: KitchenDetailChanges;
    history: OrderHistoryService | undefined;
    requested_by?: number | null;
  },
): Promise<Array<{ document_id: string; central: boolean }>> {
  const { store_id, order_id, changes, history } = args;
  if (!history || (changes.lines.length === 0 && !changes.order_note)) return [];
  const row = await tx.store_settings.findFirst({
    where: { store_id },
    select: { settings: true },
  });
  const settings = (row?.settings ?? null) as { restaurant?: { kitchen_mode?: unknown } } | null;
  const mode = normalizeKitchenMode(settings?.restaurant?.kitchen_mode);
  if (mode === 'virtual' || !isKitchenAutoFireOn(settings?.restaurant)) return [];

  const order = await tx.orders.findFirst({
    where: { id: order_id, store_id },
    select: {
      state: true,
      delivery_type: true,
      service_session_id: true,
      table_sessions: { take: 1, select: { id: true } },
    },
  });
  if (!order || TERMINAL_ORDER_STATES.has(order.state)) return [];
  const tickets = await tx.kitchen_tickets.findMany({
    where: { store_id, order_id },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      table_id: true,
      auto_printed_at: true,
      manual_printed_at: true,
      items: { select: { order_item_id: true, status: true, is_delivery_only: true } },
    },
  });
  if (tickets.length === 0) return [];

  // Un domicilio o un pedido directo ya dicen cómo se empacan: la marca no cambia el papel.
  const atTable =
    order.table_sessions.length > 0 ||
    order.service_session_id != null ||
    tickets.some((ticket) => ticket.table_id != null);
  const packedByOrder =
    order.delivery_type === 'home_delivery' ||
    (order.delivery_type === 'direct_delivery' && !atTable);
  const lines = changes.lines
    .map(({ takeaway, ...line }) => ({
      ...line,
      ...(takeaway && !packedByOrder && { takeaway }),
    }))
    .filter((line: KitchenLineDetailChange) => line.note || line.takeaway);
  if (lines.length === 0 && !changes.order_note) return [];

  const physical = mode === 'physical';
  const tasks = await tx.kitchen_print_tasks.findMany({
    where: {
      store_id,
      kitchen_ticket_id: { in: tickets.map((ticket) => ticket.id) },
      kind: 'comanda',
    },
    select: { kitchen_ticket_id: true, status: true, error_code: true, claim_id: true },
  });
  // Física con «Entregas automáticas»: el plato queda entregado al enviarse, pero va en el papel.
  const showsDelivered = physical && (await loadAutoDeliveryStore(tx, store_id, settings)) != null;
  const paper = await loadKitchenPaper(tx, store_id, order_id, { settings });

  /** Línea viva → comandas en papel que la traen. */
  const onPaper = tickets
    .filter((ticket) => {
      const own = tasks.filter((task) => task.kitchen_ticket_id === ticket.id);
      if (own.length > 0) return own.some(comandaMayBeOnPaper);
      // Sin fila en la cola la imprimió una pantalla.
      return physical || ticket.auto_printed_at != null || ticket.manual_printed_at != null;
    })
    .map((ticket) => ({
      id: ticket.id,
      line_ids: new Set<number>([
        ...ticket.items
          .filter(
            (item) =>
              // QUI-1518 — en híbrida lo «Por entregar» es de la pantalla, no del papel.
              (physical || !item.is_delivery_only) &&
              (!(DEAD_KITCHEN_ITEM_STATES as readonly string[]).includes(item.status) ||
                (showsDelivered && item.status === 'delivered')),
          )
          .map((item) => item.order_item_id),
        ...(paper?.sends ?? [])
          .filter(
            (send) =>
              send.ticket_id === ticket.id &&
              send.quantity > 0 &&
              !send.line.cancelled_at &&
              (!send.line.delivered_at || paper?.autoDelivery),
          )
          .map((send) => send.line.id),
      ]),
    }))
    .filter((ticket) =>
      changes.order_note
        ? ticket.line_ids.size > 0
        : lines.some((line) => ticket.line_ids.has(line.order_item_id)),
    );
  if (onPaper.length === 0) return [];

  const payload: KitchenDetailChanges = {
    lines: lines.filter((line) => onPaper.some((ticket) => ticket.line_ids.has(line.order_item_id))),
    ...(changes.order_note && { order_note: changes.order_note }),
  };
  const event = await history.record(tx, {
    orderId: order_id,
    storeId: store_id,
    organizationId: args.organization_id ?? null,
    type: 'kitchen_corrected',
    actorUserId: args.requested_by ?? null,
    payload: payload as unknown as Prisma.InputJsonObject,
  });
  if (!event) return [];

  // Física: una hoja con todo lo de la orden. Híbrida: una por estación.
  const targets = physical ? onPaper.slice(-1) : onPaper;
  const sheets: Array<{ document_id: string; central: boolean }> = [];
  for (const { id: ticket_id } of targets) {
    const document_id = kitchenDetailCorrectionDocumentId(ticket_id, event.id);
    const central = await queueCorrectionInTx(tx, {
      store_id,
      order_id,
      ticket_id,
      document_id,
      requested_by: args.requested_by,
    });
    sheets.push({ document_id, central });
  }
  return sheets;
}
