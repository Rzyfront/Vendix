import { Injectable, inject, signal } from '@angular/core';
import { environment } from '../../../../../environments/environment';
import { StreamTicketService } from '../../../../core/services/stream-ticket.service';

/** Estado de conexión del stream SSE del pool (para UI opcional). */
export type PoolSseConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'closed';

/**
 * Ventana máxima de reconexión: reintentamos con backoff durante 5 minutos; si
 * se agota sin volver a `open`, dejamos de reintentar en silencio (el pool
 * sigue usable con recarga manual / pull-to-refresh).
 */
const POOL_RECONNECT_WINDOW_MS = 5 * 60_000;

/**
 * QUI-660 — aviso dirigido al repartidor: la tienda le asignó (o le quitó) una
 * planilla. El backend solo lo envía a su destinatario.
 */
export interface RouteAssignmentEvent {
  type: 'route_assigned' | 'route_unassigned';
  route_id: number;
  route_number: string;
}

/**
 * Interpreta el `data` de un mensaje del stream. Devuelve el aviso de
 * asignación si lo es; `null` para `pool_changed` y para cualquier otro
 * payload (incl. no-JSON), que se tratan como "nudge" del pool.
 */
export function parseRouteAssignmentEvent(data: string): RouteAssignmentEvent | null {
  try {
    const payload = JSON.parse(data) as Partial<RouteAssignmentEvent> | null;
    if (
      payload &&
      (payload.type === 'route_assigned' || payload.type === 'route_unassigned') &&
      typeof payload.route_id === 'number'
    ) {
      return {
        type: payload.type,
        route_id: payload.route_id,
        route_number: String(payload.route_number ?? ''),
      };
    }
  } catch {
    // payload no-JSON → nudge del pool
  }
  return null;
}

/** QUI-660 r3 — qué cambió la tienda en una planilla ya asignada. */
export type RouteUpdateChange =
  | 'dispatched'
  | 'voided'
  | 'stops_added'
  | 'edited'
  | 'reordered'
  | 'stop_updated'
  | 'closed';

const ROUTE_UPDATE_CHANGES: readonly RouteUpdateChange[] = [
  'dispatched',
  'voided',
  'stops_added',
  'edited',
  'reordered',
  'stop_updated',
  'closed',
];

/**
 * QUI-660 r3 — aviso dirigido: la tienda cambió una planilla asignada a este
 * repartidor (despachó, anuló, agregó/reordenó paradas, editó, liquidó o
 * liberó una parada, cerró).
 */
export interface RouteUpdatedEvent {
  type: 'route_updated';
  route_id: number;
  route_number: string;
  change: RouteUpdateChange;
}

/**
 * Hermano de {@link parseRouteAssignmentEvent}: devuelve el aviso
 * `route_updated` si lo es; `null` para cualquier otro payload. Un `change`
 * desconocido se trata como `edited` (refresco genérico).
 */
export function parseRouteUpdatedEvent(data: string): RouteUpdatedEvent | null {
  try {
    const payload = JSON.parse(data) as
      | (Omit<Partial<RouteUpdatedEvent>, 'change'> & { change?: unknown })
      | null;
    if (
      payload &&
      payload.type === 'route_updated' &&
      typeof payload.route_id === 'number'
    ) {
      const change = ROUTE_UPDATE_CHANGES.find((c) => c === payload.change) ?? 'edited';
      return {
        type: 'route_updated',
        route_id: payload.route_id,
        route_number: String(payload.route_number ?? ''),
        change,
      };
    }
  } catch {
    // payload no-JSON → nudge del pool
  }
  return null;
}

/** Texto del toast para un aviso `route_updated`. */
export function routeUpdatedMessage(event: RouteUpdatedEvent): string {
  switch (event.change) {
    case 'dispatched':
      return `La tienda despachó la planilla ${event.route_number}`;
    case 'voided':
      return `La tienda anuló la planilla ${event.route_number}`;
    case 'closed':
      return `La tienda cerró la planilla ${event.route_number}`;
    default:
      return `La tienda actualizó la planilla ${event.route_number}`;
  }
}

/**
 * SSE dedicado del pool de reparto (`GET /store/carrier/pool/stream`).
 *
 * Calco enfocado de `KdsSseService`: envuelve el `EventSource` del navegador con
 * reconexión explícita y backoff exponencial (1s → 2s → 4s → …, tope 30s). NO
 * mantiene estado de dominio — cada evento (`{ type: 'pool_changed' }`, o
 * cualquier ping) solo INCREMENTA el contador-signal `poolChanged`, y la página
 * del pool reacciona haciendo un **refetch** de `GET /store/carrier/pool`
 * (respetando `page`/`search` actuales) en vez de parchear la lista — así la
 * paginación/filtros y las desapariciones (órdenes reclamadas por otros) quedan
 * consistentes.
 *
 * Auth por `?stream_ticket=` efímero de un solo uso vía `StreamTicketService`
 * porque `EventSource` no envía cabeceras. El stream vive bajo `/store/carrier/*`,
 * el único prefijo que `DomainScopeGuard` abre al app_type `STORE_DELIVERY`.
 *
 * Zoneless-safe (ver `vendix-zoneless-signals`): el estado observado por la
 * plantilla vive en signals; los callbacks del `EventSource` escriben signals
 * directamente (sin `NgZone.run()` — la escritura del signal dispara el CD).
 */
@Injectable({ providedIn: 'root' })
export class PoolSseService {
  private readonly apiUrl = environment.apiUrl;
  private readonly streamPath = '/store/carrier/pool/stream';
  private readonly streamTicket = inject(StreamTicketService);

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private reconnectStartedAt: number | null = null;
  private generation = 0;
  private destroyed = false;

  /**
   * Contador monotónico de pings recibidos. Arranca en 0; cada evento del
   * stream lo incrementa. La página lo lee en un `effect` (ignorando el 0
   * inicial) para disparar el refetch.
   */
  readonly poolChanged = signal(0);
  /**
   * QUI-660 — último aviso de planilla asignada/desasignada (objeto nuevo en
   * cada aviso, así un `effect` reacciona aunque se repita la misma planilla).
   * No incrementa `poolChanged`: el pool no cambió.
   */
  readonly routeAssigned = signal<RouteAssignmentEvent | null>(null);
  /**
   * QUI-660 r3 — último aviso `route_updated` (objeto nuevo en cada aviso). No
   * incrementa `poolChanged`.
   */
  readonly routeUpdated = signal<RouteUpdatedEvent | null>(null);
  /**
   * QUI-660 — contador de reaperturas del stream tras una caída. Un aviso
   * emitido mientras el stream estaba caído se pierde; quien lo lea en un
   * `effect` (ignorando el 0 inicial) debe re-listar lo que dependa de avisos
   * (p. ej. las planillas asignadas).
   */
  readonly reconnected = signal(0);
  readonly connectionState = signal<PoolSseConnectionState>('idle');

  /** Abre el stream. Idempotente: no-op si ya está abierto/conectando. */
  connect(): void {
    if (this.destroyed) return;
    if (
      this.connectionState() === 'open' ||
      this.connectionState() === 'connecting'
    ) {
      return;
    }
    // Un connect deliberado (init de la página) arranca ventana de reconexión.
    this.reconnectStartedAt = null;
    this.reconnectAttempt = 0;
    void this.openEventSource();
  }

  /** Cierra el stream y cancela cualquier reconexión pendiente. */
  disconnect(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connectionState.set('closed');
    // El servicio es singleton: sin limpiar, al volver a montar la cáscara el
    // `effect` leería el último aviso y repetiría el toast.
    this.routeAssigned.set(null);
    this.routeUpdated.set(null);
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.disconnect();
  }

  // ─── private ─────────────────────────────────────────────────────────

  private async openEventSource(): Promise<void> {
    if (this.destroyed) return;
    const generation = ++this.generation;

    this.connectionState.set(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    );

    let url: string;
    try {
      url = await this.streamTicket.streamUrl(`${this.apiUrl}${this.streamPath}`);
    } catch (err) {
      if (generation !== this.generation || this.destroyed) return;
      if (this.streamTicket.isAuthError(err)) {
        this.connectionState.set('closed');
        return;
      }
      this.connectionState.set('reconnecting');
      this.scheduleReconnect();
      return;
    }

    if (generation !== this.generation || this.destroyed) return;

    let es: EventSource;
    try {
      es = new EventSource(url);
    } catch {
      this.connectionState.set('closed');
      this.scheduleReconnect();
      return;
    }
    this.eventSource = es;

    es.onopen = () => {
      if (this.eventSource !== es) return;
      const wasReconnect = this.reconnectAttempt > 0;
      this.reconnectAttempt = 0;
      this.reconnectStartedAt = null;
      this.connectionState.set('open');
      if (wasReconnect) this.reconnected.update((n) => n + 1);
    };

    es.onmessage = (event: MessageEvent) => {
      if (this.eventSource !== es) return;
      if (typeof event.data !== 'string') return;
      // Líneas de comentario SSE (heartbeats) empiezan con ":" — ignorar.
      if (event.data.startsWith(':')) return;
      // QUI-660: los avisos de asignación van a su propio signal; cualquier
      // otro evento (`pool_changed`) es un "nudge": la página hace refetch.
      const assignment = parseRouteAssignmentEvent(event.data);
      if (assignment) {
        this.routeAssigned.set(assignment);
        return;
      }
      const updated = parseRouteUpdatedEvent(event.data);
      if (updated) {
        this.routeUpdated.set(updated);
        return;
      }
      this.poolChanged.update((n) => n + 1);
    };

    es.onerror = () => {
      // Gestionamos la reconexión nosotros (backoff visible), cerrando el
      // source para no dejar que el EventSource reintente a ciegas.
      try {
        es.close();
      } catch {
        // ignore
      }
      if (this.eventSource !== es) return;
      this.eventSource = null;
      this.connectionState.set('reconnecting');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return;
    if (this.reconnectStartedAt === null) {
      this.reconnectStartedAt = Date.now();
    }
    // Límite por TIEMPO: reintentamos con backoff hasta agotar la ventana de
    // 5 min; si se agota sin volver a `open`, dejamos de reintentar en silencio.
    if (Date.now() - this.reconnectStartedAt >= POOL_RECONNECT_WINDOW_MS) {
      this.connectionState.set('closed');
      return;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(1_000 * 2 ** (this.reconnectAttempt - 1), 30_000);
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openEventSource();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
