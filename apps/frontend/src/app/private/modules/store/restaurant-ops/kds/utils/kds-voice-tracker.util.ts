import type { KdsClosedTicketRef, KitchenTicket, KitchenTicketStatus } from '../interfaces';
import { isPastPrepTime } from './kds-urgency.util';
import { hasDeliveryLines, isDeliveryOnly, type KdsVoiceKind } from './kds-voice-phrases.util';

export type KdsVoiceEvent =
  | { kind: Exclude<KdsVoiceKind, 'expired'>; ticket: KitchenTicket }
  | { kind: 'expired'; count: number };

interface KnownTicket {
  status: KitchenTicketStatus;
  updatedAt: number;
  businessDate: string | null;
  delayed: boolean;
}

const STATUS_ORDER: KitchenTicketStatus[] = [
  'pending',
  'in_preparation',
  'ready',
  'delivered',
  'cancelled',
  'expired',
];

const STATUS_KIND: Partial<Record<KitchenTicketStatus, Exclude<KdsVoiceKind, 'expired'>>> = {
  pending: 'new',
  in_preparation: 'preparing',
  ready: 'ready',
  delivered: 'delivered',
  cancelled: 'cancelled',
};

/**
 * Deduce qué cambió entre dos estados del tablero.
 *
 * Compara estados y no eventos SSE a propósito: el tablero también se alimenta
 * de snapshots (reconexión, modo manual cada 10 s, «Refrescar») y un mismo
 * cambio llega por varias vías. Comparando contra lo ya visto, cada cambio sale
 * una vez venga por donde venga.
 */
export class KdsVoiceTracker {
  /** `null` = aún sin línea base: lo primero que se vea no se anuncia. */
  private known: Map<number, KnownTicket> | null = null;
  private lastClosed: ReadonlyMap<number, KdsClosedTicketRef> | null = null;

  reset(): void {
    this.known = null;
    this.lastClosed = null;
  }

  sync(
    tickets: KitchenTicket[],
    businessDate: string,
    now: number,
    closed?: ReadonlyMap<number, KdsClosedTicketRef>,
    autoDelivery = false,
  ): KdsVoiceEvent[] {
    if (!this.known) {
      this.known = new Map(tickets.map((t) => [t.id, this.remember(t, isPastPrepTime(t, now))]));
      this.learnClosed(this.known, closed);
      return [];
    }

    const known = this.known;
    const events: KdsVoiceEvent[] = [];

    // Los del día que cerró salen del tablero; los que nadie entregó vencieron.
    let expired = 0;
    for (const [id, ticket] of known) {
      if (ticket.businessDate == null || ticket.businessDate >= businessDate) continue;
      if (isLive(ticket.status)) expired++;
      known.delete(id);
    }
    if (expired > 0) events.push({ kind: 'expired', count: expired });

    for (const ticket of tickets) {
      const before = known.get(ticket.id);
      const updatedAt = toTime(ticket.updated_at);
      // Una foto que salió del servidor antes del último cambio no lo deshace.
      if (before && updatedAt < before.updatedAt) continue;

      const current = this.remember(ticket, before?.delayed ?? false);
      known.set(ticket.id, current);

      if (before?.status !== ticket.status) {
        const wentBack =
          before && STATUS_ORDER.indexOf(ticket.status) < STATUS_ORDER.indexOf(before.status);
        // QUI-1458 — con entregas automáticas «Listo» entrega en el acto: si el
        // tablero no alcanzó a ver el «Listo» (modo manual), se dice «listo».
        const missedReady =
          autoDelivery &&
          ticket.status === 'delivered' &&
          ticket.ready_at != null &&
          before != null &&
          isCooking(before.status);
        // QUI-1278 — un ticket nuevo con líneas «Por entregar» nace listo, pero
        // se anuncia como nuevo; y uno de puras entregas no «prepara» ni «se lista».
        const kind = missedReady
          ? 'ready'
          : !before && hasDeliveryLines(ticket) && isLive(ticket.status)
            ? 'new'
            : wentBack
              ? 'reverted'
              : STATUS_KIND[ticket.status];
        const silent =
          before != null &&
          isDeliveryOnly(ticket) &&
          (kind === 'preparing' || kind === 'ready');
        if (kind && !silent) events.push({ kind, ticket });
      }

      if (
        !current.delayed &&
        isCooking(ticket.status) &&
        !isDeliveryOnly(ticket) &&
        isPastPrepTime(ticket, now)
      ) {
        current.delayed = true;
        events.push({ kind: 'delayed', ticket });
      }
    }
    this.learnClosed(known, closed);
    return events;
  }

  /**
   * QUI-1329 — el tablero solo guarda los cerrados recientes. Los demás se
   * aprenden en silencio desde su índice: así no se anuncian al traerlos con
   * «Ver más», no cuentan como vencidos y, si se deshacen, suena «volvió».
   */
  private learnClosed(
    known: Map<number, KnownTicket>,
    closed?: ReadonlyMap<number, KdsClosedTicketRef>,
  ): void {
    if (!closed || closed === this.lastClosed) return;
    this.lastClosed = closed;
    for (const ref of closed.values()) {
      const before = known.get(ref.id);
      if (!before || toTime(ref.updated_at) > before.updatedAt) {
        known.set(ref.id, this.remember(ref, true));
      }
    }
  }

  private remember(
    ticket: Pick<KitchenTicket, 'status' | 'updated_at' | 'business_date'>,
    delayed: boolean,
  ): KnownTicket {
    const date = ticket.business_date;
    return {
      status: ticket.status,
      updatedAt: toTime(ticket.updated_at),
      businessDate:
        date == null ? null : (date instanceof Date ? date.toISOString() : String(date)).slice(0, 10),
      delayed,
    };
  }
}

/** Todavía en cocina: un ticket listo ya no se «demora» en prepararse. */
export function isCooking(status: KitchenTicketStatus): boolean {
  return status === 'pending' || status === 'in_preparation';
}

function isLive(status: KitchenTicketStatus): boolean {
  return isCooking(status) || status === 'ready';
}

function toTime(value: string | Date | null | undefined): number {
  const time = value == null ? NaN : new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}
