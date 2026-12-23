import {
  effect,
  inject,
  Injectable,
  signal,
  untracked,
} from '@angular/core';
import { environment } from '../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';

/**
 * Tipos de evento del SSE de detalle de orden. Coinciden con el kind
 * discriminator del backend `OrderSseService.pushOrderEvent`.
 */
export type OrderDetailEventKind =
  | 'order.created'
  | 'order.items.updated'
  | 'order.status_changed'
  | 'order.shipping_assigned'
  | 'order.payment_updated'
  /** Cambio de estado de una orden de producción ligada a la venta. */
  | 'order.production_status_changed';

export interface OrderDetailEvent {
  id: number;
  kind: OrderDetailEventKind;
  order_id: number;
  /** ISO timestamp del backend. */
  occurred_at: string;
  /** Payload crudo por si la UI necesita desglose (new_state, etc.). */
  raw: unknown;
}

export type OrderDetailConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'closed';

/** Avisos de cocina o Barra que cambian qué se puede entregar de la orden. */
const KITCHEN_TICKET_EVENTS: ReadonlySet<string> = new Set([
  'ticket.created', 'ticket.started', 'ticket.ready', 'ticket.updated',
  'ticket.delivered', 'ticket.cancelled', 'ticket.reverted',
]);

/**
 * Backoff 1s -> 30s. Sin polling fallback (a diferencia del KDS): si el
 * SSE se cae, el detalle sigue mostrando los datos que cargo via REST.
 * El usuario puede refrescar manualmente o navegar fuera y volver.
 */
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/**
 * Carril B - B3: cliente SSE para el detalle de orden. Replica el patron
 * de KdsSseService (EventSource manual con backoff, no auto-reconnect del
 * browser) pero:
 *  - Filtra por `payload.data.order_id` porque el hub del backend es por
 *    `store_id` (compartido con notifications y otros consumidores).
 *  - No tiene snapshot inicial: el detalle ya cargo la orden via
 *    GET /store/orders/:id antes de abrir el stream; aqui solo entran
 *    cambios en vivo.
 *  - No tiene modo manual / polling: el fallback del KDS existe porque
 *    el board necesita datos frescos siempre; aqui el detalle es
 *    tolerante a quedarse sin updates (el usuario puede refrescar).
 *
 * Consumo tipico en el page:
 *   const sse = inject(OrderDetailSseService);
 *   effect(() => {
 *     const evt = sse.lastRelevantEvent();
 *     if (evt) ordersFacade.refresh();
 *   });
 *   sse.connect(orderId);
 */
@Injectable({ providedIn: 'root' })
export class OrderDetailSseService {
  private readonly apiUrl = environment.apiUrl;
  private readonly basePath = '/store/orders/stream';
  private readonly streamTicket = inject(StreamTicketService);

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private currentOrderId: number | null = null;
  private generation = 0;
  private destroyed = false;

  readonly connectionState = signal<OrderDetailConnectionState>('idle');
  readonly lastRelevantEvent = signal<OrderDetailEvent | null>(null);
  /**
   * QUI-1368 — sube cuando la cocina o la Barra mueve un ticket de esta orden, y
   * al volver de un corte (lo que pasó sin conexión no se reenvía). `0` = nada.
   */
  readonly kitchenChange = signal(0);
  /** Ultimo evento que vio el stream, sea relevante o no (debug/UI). */
  readonly lastEvent = signal<OrderDetailEvent | null>(null);

  constructor() {
    // Si el servicio es destruido (cambio de ruta), cerramos la conexion.
    // providedIn:'root' rara vez se destruye, pero defendemos igual.
    effect(() => {
      // No leemos nada del effect; solo queremos registrar la limpieza
      // cuando `destroyed` pase a true (manejado por ngOnDestroy abajo).
      untracked(() => undefined);
    });
  }

  /**
   * Abre el SSE para el detalle de una orden. Idempotente: si ya esta
   * abierto para el mismo `orderId`, no-op; si es otro `orderId`,
   * reconecta con el nuevo filtro.
   */
  connect(orderId: number): void {
    if (this.destroyed) return;
    if (this.currentOrderId === orderId) {
      // Ya estamos conectados o conectando a esta orden.
      if (
        this.connectionState() === 'open' ||
        this.connectionState() === 'connecting'
      ) {
        return;
      }
    }
    this.disconnect();
    this.currentOrderId = orderId;
    void this.openEventSource();
  }

  disconnect(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connectionState.set('closed');
    this.currentOrderId = null;
    // El servicio es root: sin limpiar, el último evento de la orden A
    // dispararía una recarga extra al abrir la orden B.
    this.lastRelevantEvent.set(null);
    this.kitchenChange.set(0);
    this.reconnectAttempt = 0;
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.disconnect();
  }

  // === internals =========================================================

  private async openEventSource(): Promise<void> {
    if (this.destroyed || this.currentOrderId == null) return;
    const generation = ++this.generation;
    this.connectionState.set('connecting');

    let url: string;
    try {
      url = await this.streamTicket.streamUrl(`${this.apiUrl}${this.basePath}`);
    } catch (err) {
      if (
        generation !== this.generation ||
        this.destroyed ||
        this.currentOrderId == null
      ) {
        return;
      }
      if (this.streamTicket.isAuthError(err)) {
        this.connectionState.set('idle');
        return;
      }
      this.scheduleReconnect();
      return;
    }

    if (
      generation !== this.generation ||
      this.destroyed ||
      this.currentOrderId == null
    ) {
      return;
    }

    const es = new EventSource(url);
    this.eventSource = es;

    es.onopen = () => {
      if (this.eventSource !== es) return;
      const wasDown = this.reconnectAttempt > 0;
      this.reconnectAttempt = 0;
      this.connectionState.set('open');
      if (wasDown) this.kitchenChange.update((n) => n + 1);
    };

    es.onmessage = (ev) => {
      if (this.eventSource !== es) return;
      this.handleMessage(ev.data);
    };

    es.onerror = () => {
      // El browser intenta auto-reconectar, pero a delay fijo y sin
      // visibilidad. Cerramos y manejamos nosotros con backoff.
      try {
        es.close();
      } catch {
        // ignore
      }
      if (this.eventSource !== es) return;
      this.eventSource = null;
      this.scheduleReconnect();
    };
  }

  private handleMessage(rawData: string | null): void {
    if (!rawData) return;
    let payload: {
      id?: number;
      type?: string;
      data?: { order_id?: number; kind?: OrderDetailEventKind } & Record<
        string,
        unknown
      >;
      ticket?: { order_id?: number };
      created_at?: string;
    } | null = null;
    try {
      payload = JSON.parse(rawData);
    } catch {
      return; // payload binario o mal formado — ignoramos
    }
    if (payload?.type && KITCHEN_TICKET_EVENTS.has(payload.type)) {
      if (this.currentOrderId != null && payload.ticket?.order_id === this.currentOrderId) {
        this.kitchenChange.update((n) => n + 1);
      }
      return;
    }
    if (!payload || !payload.data || typeof payload.data !== 'object') return;

    const orderId = payload.data.order_id;
    const kind = payload.data.kind;
    if (typeof orderId !== 'number' || !kind) return;

    const evt: OrderDetailEvent = {
      id: payload.id ?? 0,
      kind,
      order_id: orderId,
      occurred_at: payload.created_at ?? new Date().toISOString(),
      raw: payload.data,
    };
    this.lastEvent.set(evt);

    // Filtro por la orden que esta mirando el detalle. El hub del backend
    // es por store_id y trae TODAS las ordenes del store; solo nos
    // importan las de `currentOrderId`.
    if (this.currentOrderId != null && orderId === this.currentOrderId) {
      this.lastRelevantEvent.set(evt);
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.currentOrderId == null) {
      this.connectionState.set('closed');
      return;
    }
    this.connectionState.set('reconnecting');
    this.reconnectAttempt += 1;
    const delay = Math.min(
      BACKOFF_INITIAL_MS * Math.pow(2, this.reconnectAttempt - 1),
      BACKOFF_MAX_MS,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openEventSource();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
