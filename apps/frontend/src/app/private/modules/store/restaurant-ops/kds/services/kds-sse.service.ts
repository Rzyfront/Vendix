import {
  effect,
  inject,
  Injectable,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import {
  KdsClosedTicketRef,
  KdsEvent,
  KitchenTicket,
} from '../interfaces';
import {
  closedKey,
  isClosed,
  KDS_CLOSED_RECENT,
  newestFirst,
  pruneClosed,
  toClosedRef,
  toTime,
} from '../utils/kds-closed-tickets.util';
import type { KdsDeliverableTypes } from '../utils/kds-deliverable-types';
import { KdsClockService } from './kds-clock.service';
import { KitchenTicketsService } from './kitchen-tickets.service';

/**
 * Internal connection state for the KDS SSE stream. Exposed via signal
 * so zoneless templates can render the "Reconectando…" / "Conectado"
 * status without needing RxJS.
 */
export type KdsConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'error'
  | 'closed';

export interface KdsReconnectAttempt {
  attempt: number;
  nextDelayMs: number;
  reason: string;
}

/**
 * Modo operativo del KDS.
 *  - `live`: conectado a SSE, recibiendo eventos en tiempo real.
 *  - `manual`: el stream se cayó reiteradamente y caímos a polling
 *    contra `/kitchen-fire/snapshot` cada `pollingIntervalMs`.
 */
export type KdsMode = 'live' | 'manual';

/** Configuración del fallback polling. Exportada para que el board pueda leerla. */
export const KDS_POLLING_INTERVAL_MS = 10_000;
/**
 * Ventana máxima de reconexión. Seguimos reintentando con backoff durante
 * 5 minutos; si se agota sin volver a `open`, dejamos de reintentar y caemos
 * a modo manual (polling) en silencio. Los intentos solo se reinician al
 * refrescar la página o pulsar "Reconectar".
 */
export const KDS_RECONNECT_WINDOW_MS = 5 * 60_000;
/** Lo traído con «Ver más» se suelta solo tras este tiempo sin volver a pedir. */
export const KDS_CLOSED_EXPANDED_MS = 10 * 60_000;
/** QUI-1458 — lo que un ticket entregado solo se queda a la vista antes de salir. */
export const KDS_AUTO_DELIVERED_MS = 3_500;

/**
 * KDS SSE service — wraps the browser's EventSource with explicit
 * reconnection, exponential backoff (1s → 2s → 4s → …, max 30s) and
 * snapshot reconciliation.
 *
 * Si la reconexión no vuelve a `open` dentro de `KDS_RECONNECT_WINDOW_MS`
 * (5 min), el servicio transiciona a `mode='manual'` y
 * arranca un `setInterval` contra `KitchenTicketsService.getSnapshot`
 * para mantener los tickets frescos sin SSE.
 *
 * Design notes (see `vendix-zoneless-signals`):
 *  - State is exposed as SIGNALS (not RxJS subjects). The KDS page
 *    consumes them directly. We never trigger manual change
 *    detection — zoneless reacts to the signal write itself.
 *  - We do NOT use the global `EventSource` auto-reconnect: the
 *    browser reconnects on TCP errors but at a fixed 3s delay and
 *    without any visibility. Instead we re-create the source ourselves
 *    with explicit backoff so the UI can show a counter.
 *  - The "snapshot" event from the server REPLACES the local tickets
 *    array; "ticket.*" events UPSERT by id. Old closed tickets leave memory
 *    (`pruneClosed`), active ones never do.
 */
@Injectable({ providedIn: 'root' })
export class KdsSseService {
  private readonly apiUrl = environment.apiUrl;
  private readonly basePath = '/store/kitchen-fire';
  private readonly ticketsService = inject(KitchenTicketsService);
  private readonly streamTicket = inject(StreamTicketService);

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private generation = 0;
  /**
   * Inicio de la ventana de reconexión (epoch ms); `null` cuando estamos
   * conectados. Se fija en el primer fallo del ciclo y se reinicia al
   * reconectar (`onopen`/`connect`) o al refrescar (`reset`).
   */
  private reconnectStartedAt: number | null = null;
  private destroyed = false;

  private readonly clock = inject(KdsClockService);
  /** Límite ampliado con «Ver más», por estación y estado. */
  private readonly closedLimits = new Map<string, number>();
  private collapseTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Tickets completos en memoria, en orden de llegada: TODOS los pendientes, en
   * preparación y listos, y solo los entregados y cancelados recientes
   * (QUI-1329). El resto del día está en `closed`, sin su contenido.
   */
  readonly tickets = signal<KitchenTicket[]>([]);
  /** Índice de todos los entregados y cancelados del día, por id. */
  readonly closed = signal<ReadonlyMap<number, KdsClosedTicketRef>>(new Map());
  readonly connectionState = signal<KdsConnectionState>('idle');
  /** `seq` numera los avisos: un salto indica que la señal se saltó alguno. */
  readonly lastEvent = signal<(KdsEvent & { seq?: number }) | null>(null);
  private eventSeq = 0;
  readonly lastError = signal<string | null>(null);
  readonly lastReconnect = signal<KdsReconnectAttempt | null>(null);
  /** Modo operativo (live o manual fallback). */
  readonly mode = signal<KdsMode>('live');
  /** Número de fallos consecutivos del SSE — se resetea al recibir 'open'. */
  readonly consecutiveFailures = signal<number>(0);
  /** True cuando tenemos tickets en cache local (snapshot ya cargado). */
  readonly hasSnapshot = signal<boolean>(false);
  /**
   * Sube con cada snapshot aplicado. Deja distinguir la foto recién traída del
   * servidor de los tickets que este servicio (root) conserva de una visita
   * anterior al tablero: la voz (QUI-1272) parte de la primera foto nueva.
   */
  readonly snapshotVersion = signal(0);
  /**
   * QUI-1458 — tickets que se acaban de entregar solos: el tablero los deja unos
   * segundos en «Listos» con «Entregado automáticamente». Solo visual: el ticket
   * ya está entregado en `tickets`.
   */
  readonly autoDelivered = signal<ReadonlySet<number>>(new Set());
  private readonly autoDeliveredTimers = new Map<number, ReturnType<typeof setTimeout>>();

  /**
   * QUI-1457 — lo último que dijo el servidor sobre «Pedir confirmación al
   * cambiar el estado»; `null` = aún nada, valen los ajustes ya cargados.
   */
  readonly confirmStatusChange = signal<boolean | null>(null);
  /** QUI-1505 — lo último que dijo el servidor sobre «Qué se entrega desde cocina». */
  readonly deliverableTypes = signal<KdsDeliverableTypes | null>(null);

  constructor() {
    // Reaccionar al cambio de modo arrancando/detiendo el polling.
    // El effect solo re-ejecuta cuando `mode()` cambia; la mutación
    // de `pollingTimer` no se trackea (untracked).
    effect(() => {
      const current = this.mode();
      untracked(() => {
        if (current === 'manual') {
          this.startPollingInternal();
        } else {
          this.stopPollingInternal();
        }
      });
    });
  }

  /** Open the SSE stream. Idempotent — calling twice is a no-op while open. */
  connect(windowMinutes: number = 120): void {
    if (this.destroyed) return;
    if (
      this.connectionState() === 'open' ||
      this.connectionState() === 'connecting'
    ) {
      return;
    }
    // Volvemos a modo live por si veníamos de manual.
    if (this.mode() !== 'live') {
      this.mode.set('live');
    }
    // Un connect deliberado (init de la página o botón "Reconectar") arranca
    // una ventana de reconexión nueva.
    this.reconnectStartedAt = null;
    this.reconnectAttempt = 0;
    void this.openEventSource(windowMinutes);
  }

  /** Close the SSE stream and cancel any pending reconnect. */
  disconnect(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    this.stopPollingInternal();
    this.collapseClosed();
    for (const id of [...this.autoDeliveredTimers.keys()]) this.releaseAutoDelivered(id);
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connectionState.set('closed');
  }

  /**
   * Hard reset — closes the stream, clears the backoff counter and
   * tickets cache. Useful when the user clicks "Refrescar" in the KDS.
   */
  reset(): void {
    this.disconnect();
    this.reconnectAttempt = 0;
    this.reconnectStartedAt = null;
    this.consecutiveFailures.set(0);
    this.tickets.set([]);
    this.closed.set(new Map());
    this.lastError.set(null);
    this.lastReconnect.set(null);
    this.hasSnapshot.set(false);
    this.connectionState.set('idle');
    this.mode.set('live');
  }

  /**
   * Reconcilia un snapshot completo (mismo shape que el evento
   * `snapshot` del SSE). Útil para que el botón "Refrescar" del board
   * fuerce la sincronización sin tocar la conexión SSE.
   */
  applySnapshot(
    tickets: KitchenTicket[],
    meta: {
      closed?: KdsClosedTicketRef[];
      server_ts?: number;
      confirm_status_change?: boolean;
      deliverable_types?: KdsDeliverableTypes;
    } = {},
  ): void {
    if (typeof meta.confirm_status_change === 'boolean') {
      this.confirmStatusChange.set(meta.confirm_status_change);
    }
    if (meta.deliverable_types) this.deliverableTypes.set(meta.deliverable_types);
    const next = new Map((tickets ?? []).map((t) => [t.id, t]));
    const closed = new Map(
      // Un servidor sin el índice (versión anterior) manda el día completo.
      (meta.closed ?? [...next.values()].filter(isClosed).map(toClosedRef)).map((ref) => [
        ref.id,
        ref,
      ]),
    );
    // El índice y los tickets son dos lecturas: manda el ticket completo.
    for (const ticket of next.values()) {
      if (isClosed(ticket)) closed.set(ticket.id, toClosedRef(ticket));
      else closed.delete(ticket.id);
    }
    for (const current of this.tickets()) {
      const seen = next.get(current.id) ?? closed.get(current.id);
      const time = toTime(current.updated_at);
      // La foto pudo salir del servidor antes que un evento ya aplicado: lo más
      // nuevo gana, y un ticket creado mientras viajaba no se pierde.
      const isNewer = seen
        ? time > toTime(seen.updated_at)
        : meta.server_ts != null && time >= meta.server_ts;
      if (isNewer) {
        next.set(current.id, current);
        if (isClosed(current)) closed.set(current.id, toClosedRef(current));
        else closed.delete(current.id);
      } else if (seen && !next.has(current.id) && current.status === seen.status) {
        // Página ya traída con «Ver más»: sigue vigente.
        next.set(current.id, current);
      }
    }
    this.clock.syncWithServer(meta.server_ts);
    this.closed.set(closed);
    this.tickets.set(pruneClosed([...next.values()], this.closedLimits));
    this.hasSnapshot.set(true);
    this.snapshotVersion.update((v) => v + 1);
  }

  /** A successful mutation response is a full server-confirmed ticket too. */
  reconcileConfirmedTicket(ticket: KitchenTicket): void {
    if (!ticket || !Number.isInteger(ticket.id)) return;
    const list = this.tickets();
    // Uno que ya salió de memoria se compara contra su índice.
    const current =
      list.find((t) => t.id === ticket.id) ?? this.closed().get(ticket.id);
    if (current && toTime(ticket.updated_at) < toTime(current.updated_at)) return;

    this.closed.update((refs) => {
      if (!isClosed(ticket) && !refs.has(ticket.id)) return refs;
      const next = new Map(refs);
      if (isClosed(ticket)) next.set(ticket.id, toClosedRef(ticket));
      else next.delete(ticket.id);
      return next;
    });
    this.tickets.set(
      pruneClosed([...list.filter((t) => t.id !== ticket.id), ticket], this.closedLimits),
    );
  }

  /** «Ver más»: trae del servidor estos cerrados y los deja en memoria. */
  async loadClosed(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const loaded = await firstValueFrom(this.ticketsService.getTicketsByIds(ids));
    if (this.destroyed) return;
    this.raiseClosedLimits(new Set(ids));
    for (const ticket of loaded) this.reconcileConfirmedTicket(ticket);
    if (this.collapseTimer) clearTimeout(this.collapseTimer);
    this.collapseTimer = setTimeout(() => this.collapseClosed(), KDS_CLOSED_EXPANDED_MS);
  }

  /** «Ver menos»: vuelve a dejar solo los cerrados recientes (de un estado o de todos). */
  collapseClosed(status?: KdsClosedTicketRef['status']): void {
    for (const key of [...this.closedLimits.keys()]) {
      if (!status || key.endsWith(`:${status}`)) this.closedLimits.delete(key);
    }
    if (this.closedLimits.size === 0 && this.collapseTimer) {
      clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
    }
    this.tickets.update((list) => pruneClosed(list, this.closedLimits));
  }

  /** Sube el límite de cada columna hasta que quepa el más viejo de los pedidos. */
  private raiseClosedLimits(ids: ReadonlySet<number>): void {
    const seen = new Map<string, number>();
    for (const ref of [...this.closed().values()].sort(newestFirst)) {
      const key = closedKey(ref);
      const position = (seen.get(key) ?? 0) + 1;
      seen.set(key, position);
      if (ids.has(ref.id) && position > (this.closedLimits.get(key) ?? KDS_CLOSED_RECENT)) {
        this.closedLimits.set(key, position);
      }
    }
  }

  /**
   * Fetch manual contra /snapshot. Devuelve la lista nueva y la aplica.
   * Usado por el botón "Refrescar" del board. Usamos `firstValueFrom`
   * (en vez de `.subscribe`) porque es un flujo async one-shot dentro de
   * una Promise — el observable HTTP completa solo y no necesita
   * gestión de suscripción manual.
   */
  async refreshSnapshot(windowMinutes: number = 120): Promise<KitchenTicket[]> {
    const resp = await firstValueFrom(
      this.ticketsService.getSnapshot(windowMinutes, KDS_CLOSED_RECENT),
    );
    this.applySnapshot(resp.tickets, resp);
    return resp.tickets;
  }

  /** Cleanup on service destroy (rare — service is root-provided). */
  ngOnDestroy(): void {
    this.destroyed = true;
    this.disconnect();
  }

  // ─── private ─────────────────────────────────────────────────────────

  private async openEventSource(windowMinutes: number): Promise<void> {
    if (this.destroyed) return;
    const generation = ++this.generation;

    this.connectionState.set(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    );

    let url: string;
    try {
      url = await this.streamTicket.streamUrl(
        `${this.apiUrl}${this.basePath}/stream`,
        { windowMinutes, closedLimit: KDS_CLOSED_RECENT },
      );
    } catch (err) {
      if (generation !== this.generation || this.destroyed) return;
      if (this.streamTicket.isAuthError(err)) {
        this.lastError.set('Sesión no válida o sin permisos');
        this.connectionState.set('closed');
        return;
      }
      this.lastError.set('No se pudo autenticar el stream de cocina');
      this.connectionState.set('error');
      this.consecutiveFailures.update((n) => n + 1);
      this.scheduleReconnect('ticket_failed', windowMinutes);
      return;
    }

    if (generation !== this.generation || this.destroyed) return;

    let es: EventSource;
    try {
      es = new EventSource(url);
    } catch (err) {
      this.lastError.set((err as Error).message);
      this.connectionState.set('error');
      this.consecutiveFailures.update((n) => n + 1);
      this.scheduleReconnect('construct_failed', windowMinutes);
      return;
    }
    this.eventSource = es;

    es.onopen = () => {
      if (this.eventSource !== es) return;
      this.reconnectAttempt = 0;
      this.reconnectStartedAt = null;
      this.consecutiveFailures.set(0);
      this.connectionState.set('open');
      this.lastError.set(null);
      // Volvemos a modo live si veníamos de manual.
      if (this.mode() !== 'live') {
        this.mode.set('live');
      }
    };

    es.onmessage = (event: MessageEvent) => {
      if (this.eventSource !== es) return;
      this.handleMessage(event);
    };

    es.onerror = () => {
      // EventSource will internally try to reconnect on its own, but we
      // close it and manage reconnects ourselves so the backoff is
      // visible to the UI.
      try {
        es.close();
      } catch {
        // ignore
      }
      if (this.eventSource !== es) return;
      this.eventSource = null;
      this.lastError.set('Reconectando con cocina…');
      this.connectionState.set('error');
      this.consecutiveFailures.update((n) => n + 1);
      this.scheduleReconnect('onerror', windowMinutes);
    };
  }

  private handleMessage(event: MessageEvent): void {
    if (typeof event.data !== 'string') return;
    // SSE comment lines (heartbeats) start with ":" — ignore them.
    if (event.data.startsWith(':')) return;
    let parsed: KdsEvent;
    try {
      parsed = JSON.parse(event.data) as KdsEvent;
    } catch {
      this.lastError.set('Malformed SSE payload');
      return;
    }
    // Quienes escuchan `lastEvent` solo miran los `ticket.*`: no se retiene la
    // foto del día dos veces.
    const seq = ++this.eventSeq;
    this.lastEvent.set(
      parsed.type === 'snapshot' ? { ...parsed, tickets: [], closed: [], seq } : { ...parsed, seq },
    );
    this.applyEvent(parsed);
  }

  /**
   * Reconcile a single KDS event against the current tickets cache.
   *  - snapshot       → replace whole array
   *  - ticket.*       → upsert by id (los cerrados viejos salen de memoria).
   */
  private applyEvent(event: KdsEvent): void {
    if (event.type === 'snapshot') {
      // Un error del servidor llega como foto vacía: no borra lo que ya se ve.
      if (!event.error) this.applySnapshot(event.tickets, event);
      return;
    }
    if (event.type === 'settings.updated') {
      this.confirmStatusChange.set(event.confirm_status_change);
      if (event.deliverable_types) this.deliverableTypes.set(event.deliverable_types);
      return;
    }
    // Todos los `ticket.*` (created/started/ready/updated/delivered/
    // cancelled/reverted) traen el ticket completo en `event.ticket` con el mismo
    // shape, por lo que `ticket.reverted` se reconcilia con el MISMO
    // upsert por id que `ticket.delivered` — sin lógica especial.
    if (!('ticket' in event) || !event.ticket) return;
    const incoming = event.ticket as KitchenTicket;
    const id = incoming?.id;
    if (typeof id !== 'number') return;

    this.trackAutoDelivered(event, incoming);
    this.reconcileConfirmedTicket(incoming);
  }

  private trackAutoDelivered(event: KdsEvent, ticket: KitchenTicket): void {
    if (ticket.status !== 'delivered') {
      this.releaseAutoDelivered(ticket.id);
      return;
    }
    if (event.type !== 'ticket.updated' || event.meta?.auto_delivered !== true) return;
    this.releaseAutoDelivered(ticket.id);
    this.autoDelivered.update((ids) => new Set(ids).add(ticket.id));
    this.autoDeliveredTimers.set(
      ticket.id,
      setTimeout(() => this.releaseAutoDelivered(ticket.id), KDS_AUTO_DELIVERED_MS),
    );
  }

  private releaseAutoDelivered(id: number): void {
    const timer = this.autoDeliveredTimers.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.autoDeliveredTimers.delete(id);
    this.autoDelivered.update((ids) => new Set([...ids].filter((other) => other !== id)));
  }

  private scheduleReconnect(reason: string, windowMinutes: number): void {
    if (this.destroyed) return;
    // Marca el inicio de la ventana de reconexión en el primer fallo del
    // ciclo. Se reinicia en `onopen`, `connect` y `reset`.
    if (this.reconnectStartedAt === null) {
      this.reconnectStartedAt = Date.now();
    }
    // Límite por TIEMPO (no por número de intentos): seguimos reintentando
    // con backoff hasta agotar la ventana de 5 min. Si se agota sin volver a
    // `open`, dejamos de reintentar y caemos a modo manual (polling cada
    // 10s) en silencio — sin reiniciar hasta un refresh/reconnect manual.
    if (Date.now() - this.reconnectStartedAt >= KDS_RECONNECT_WINDOW_MS) {
      this.transitionToManual();
      return;
    }
    this.reconnectAttempt += 1;
    // Exponential backoff: 1s, 2s, 4s, 8s, 16s, capped at 30s.
    const delay = Math.min(1_000 * 2 ** (this.reconnectAttempt - 1), 30_000);
    this.lastReconnect.set({
      attempt: this.reconnectAttempt,
      nextDelayMs: delay,
      reason,
    });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openEventSource(windowMinutes);
    }, delay);
  }

  private transitionToManual(): void {
    if (this.mode() === 'manual') return;
    this.mode.set('manual');
    // "Déjalo ir": ocultamos el aviso de error/reintento. El modo manual
    // (polling cada 10s) es la degradación silenciosa; el banner compacto de
    // modo manual comunica el estado sin alarmar. Los intentos NO se
    // reinician hasta un refresh/reconnect manual.
    this.lastError.set(null);
    this.lastReconnect.set(null);
    this.clearReconnectTimer();
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {
        // ignore
      }
      this.eventSource = null;
    }
    this.connectionState.set('closed');
  }

  /**
   * Llamado por el constructor (effect) o por transición manual. No
   * debe llamarse directamente desde fuera — usar `mode.set('manual')`
   * y dejar que el effect dispare `startPollingInternal`.
   */
  private startPollingInternal(
    intervalMs: number = KDS_POLLING_INTERVAL_MS,
  ): void {
    if (this.pollingTimer) return;
    // Primer fetch inmediato para no esperar el primer tick.
    void this.pollOnce();
    this.pollingTimer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
  }

  private stopPollingInternal(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  private async pollOnce(): Promise<void> {
    try {
      const tickets = await this.refreshSnapshot(120);
      // Si durante el polling volvió el SSE, el modo será 'live' y el
      // effect ya detuvo el timer — no pasa nada por haberlo disparado.
      if (tickets && this.mode() === 'manual') {
        // noop: el signal ya quedó actualizado.
      }
    } catch {
      // Silencioso: el siguiente tick reintentará.
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
