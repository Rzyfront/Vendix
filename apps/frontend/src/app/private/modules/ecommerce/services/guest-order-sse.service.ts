import {
  HttpClient,
  HttpDownloadProgressEvent,
  HttpEventType,
} from '@angular/common/http';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { environment } from '../../../../../environments/environment';
import {
  OrderProgress,
  parseOrderProgress,
} from '../../../../shared/utils/order-progress.util';

/**
 * Connection state for the guest order stream. Exposed as a signal so the
 * zoneless guest template can render a "Reconectando…" hint without RxJS.
 */
export type GuestSseConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'error'
  | 'closed';

/** Kitchen lifecycle events emitted by the guest stream (allowlist subset). */
export type GuestKitchenEventType =
  | 'kitchen.fired'
  | 'kitchen.preparing'
  | 'kitchen.ready'
  | 'kitchen.delivered';

/** Live payment row carried by the `snapshot` event (whitelist-projected). */
export interface GuestSsePayment {
  payment_id: number | null;
  state: string;
  has_receipt: boolean;
}

/** Live ETA fields carried by the `snapshot` event. */
export interface GuestSseEta {
  estimated_ready_at: string | null;
  estimated_delivered_at: string | null;
  prep_minutes_max: number | null;
}

/** Loose shape of the SSE payloads (only `type` is guaranteed). */
interface GuestSseEvent {
  type: string;
  [key: string]: unknown;
}

interface GuestSseTicketItem {
  order_item_id?: unknown;
  product_name?: unknown;
  quantity?: unknown;
  status?: unknown;
}

/**
 * CP-853-fix (paso 5) — clave de cocina por línea de orden: dos líneas del
 * mismo producto ya no comparten estado. `product_name` solo cuando el id
 * falta (payload viejo); null si no hay ninguna clave usable.
 */
function kitchenItemKey(raw: {
  order_item_id?: unknown;
  product_name?: unknown;
}): number | string | null {
  if (typeof raw?.order_item_id === 'number') return raw.order_item_id;
  if (typeof raw?.product_name === 'string' && raw.product_name) {
    return raw.product_name;
  }
  return null;
}

/**
 * Backoff schedule: 1s, 2s, 4s, 8s, 16s, capped at 30s. Same visible-backoff
 * approach as `TableSessionSseService` / `KdsSseService`.
 */
const MAX_BACKOFF_MS = 30_000;

/** Cada cuánto se revisa la conexión y, si no la hay, se consulta el pedido. */
const CHECK_EVERY_MS = 20_000;
/** El servidor late cada 30 s: más de esto en silencio es una conexión muerta. */
const SILENCE_LIMIT_MS = 75_000;
/** Con la página oculta más de esto, al volver se reconecta siempre. */
const HIDDEN_LIMIT_MS = 10_000;

/** Pedido que se sigue: por enlace de invitado o por la cuenta del cliente. */
type LiveTarget =
  | { key: string; kind: 'guest'; token: string; storeId: number | null }
  | { key: string; kind: 'account'; orderId: number };

/** Kitchen statuses the guest UI understands (KDS vocabulary + QUI-761 `expired`). */
const KNOWN_KITCHEN_STATUSES = new Set([
  'pending',
  'in_preparation',
  'ready',
  'delivered',
  'cancelled',
  'expired',
]);

/**
 * Fallback status per kitchen event type, used when a ticket item arrives
 * without a usable `status` (the projection usually carries it).
 */
const KITCHEN_EVENT_STATUS: Record<GuestKitchenEventType, string> = {
  'kitchen.fired': 'pending',
  'kitchen.preparing': 'in_preparation',
  'kitchen.ready': 'ready',
  'kitchen.delivered': 'delivered',
};

/**
 * Mapeo defensivo de una fila cruda de pago al shape vivo
 * (`GuestSsePayment`). Compartido por `applyOrder` y
 * `applyPaymentUpdated`: `null` si no hay `state` usable; `payment_id`
 * sólo cuando es número (`null` en otro caso) y `has_receipt` sólo con
 * `true` estricto. Cada llamador decide qué hacer con un `payment_id`
 * nulo (el snapshot lo conserva, el evento en vivo descarta la fila).
 */
function toGuestPayment(
  raw: Record<string, unknown>,
): GuestSsePayment | null {
  if (typeof raw?.['state'] !== 'string') return null;
  return {
    payment_id:
      typeof raw['payment_id'] === 'number'
        ? (raw['payment_id'] as number)
        : null,
    state: raw['state'] as string,
    has_receipt: raw['has_receipt'] === true,
  };
}

/**
 * Conexión en vivo de la página del pedido (invitado y cuenta).
 *
 * - Invitado (`connect`): `EventSource`; el token uuid en el path es su única
 *   credencial.
 * - Cuenta (`connectAccount`, QUI-1486): la misma lectura por `HttpClient`, así
 *   la sesión viaja en el encabezado y nunca en la dirección.
 *
 * En CADA conexión el servidor comprueba de nuevo a quién pertenece el pedido
 * y manda un `snapshot` fresco, así que reconectar es ponerse al día. La
 * conexión se rehace sola tras un corte, al volver de otra aplicación, al
 * recuperar la red y cuando se queda muda. Mientras no haya conexión se llama
 * a `refresh` cada cierto tiempo (consulta de respaldo). Solo se declara
 * `open` («En vivo») con el primer mensaje recibido, no al abrir.
 *
 * Seguridad: el token es la capability guest — jamás se loguea (F3).
 *
 * Diseño zoneless (`vendix-zoneless-signals`): todo estado vivo es SIGNAL;
 * conexión, timers y escuchas se limpian en `disconnect()` y `onDestroy`.
 */
@Injectable({ providedIn: 'root' })
export class GuestOrderSseService {
  private readonly apiUrl = environment.apiUrl;
  private readonly destroyRef = inject(DestroyRef);

  private readonly http = inject(HttpClient);

  /** Cierra la conexión actual; `null` = no hay ninguna abierta. */
  private closeSource: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private target: LiveTarget | null = null;
  private refresh: (() => void) | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  /** Último dato recibido (o intento de conexión). */
  private lastActivityAt = 0;
  private hiddenAt: number | null = null;
  private destroyed = false;
  private mediaQuery: MediaQueryList | null = null;
  private readonly onMediaChange = (e: MediaQueryListEvent): void => {
    this.prefersReducedMotion.set(e.matches);
  };

  readonly connectionState = signal<GuestSseConnectionState>('idle');
  /** Wall-clock tick of the last parsed event (drives "live" affordances). */
  readonly lastEventAt = signal<number>(0);

  // ── Fused live state (written by events, read by the guest page) ──────
  /** Order `state` from `snapshot` + `order.status_changed`. */
  readonly orderState = signal<string | null>(null);
  /** Avance del pedido calculado por el servidor (QUI-1486). */
  readonly progress = signal<OrderProgress | null>(null);
  /** `delivery_type` from `snapshot` + `order.shipping_assigned`. */
  readonly deliveryType = signal<string | null>(null);
  /**
   * Per-dish kitchen status keyed by `order_item_id` (fallback
   * `product_name` when the id is missing). Immutable writes.
   */
  readonly kitchenByProduct = signal<Readonly<Record<string, string>>>({});
  /** Payment rows from `snapshot` + `order.payment_updated`. */
  readonly paymentsLive = signal<GuestSsePayment[]>([]);
  /** ETA fields from `snapshot`. */
  readonly eta = signal<GuestSseEta | null>(null);

  /** `prefers-reduced-motion: reduce` as a live signal (default false SSR). */
  readonly prefersReducedMotion = signal<boolean>(false);

  constructor() {
    if (typeof window !== 'undefined' && 'matchMedia' in window) {
      this.mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.prefersReducedMotion.set(this.mediaQuery.matches);
      this.mediaQuery.addEventListener('change', this.onMediaChange);
    }

    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.mediaQuery?.removeEventListener('change', this.onMediaChange);
      this.mediaQuery = null;
      this.disconnect();
    });
  }

  /**
   * Sigue el pedido del invitado. Idempotente para el mismo token; sin token
   * no hay suscripción.
   *
   * `storeId` viaja como query param porque `EventSource` NO puede enviar el
   * header `x-store-id` (`DomainResolverMiddleware` lee `req.query.store_id`;
   * sin tienda el stream responde 403 — mismo patrón que mesa).
   */
  connect(
    token: string,
    storeId: number | null | undefined,
    refresh?: () => void,
  ): void {
    if (!token) return;
    this.start(
      {
        key: `guest:${token}`,
        kind: 'guest',
        token,
        storeId: typeof storeId === 'number' ? storeId : null,
      },
      refresh,
    );
  }

  /** Sigue un pedido de la cuenta con la sesión iniciada. */
  connectAccount(orderId: number, refresh: () => void): void {
    if (!Number.isInteger(orderId) || orderId <= 0) return;
    this.start({ key: `account:${orderId}`, kind: 'account', orderId }, refresh);
  }

  /** Close the stream, cancel reconnects and clear the fused live state. */
  disconnect(): void {
    this.stop();
    this.orderState.set(null);
    this.progress.set(null);
    this.deliveryType.set(null);
    this.kitchenByProduct.set({});
    this.paymentsLive.set([]);
    this.eta.set(null);
    this.lastEventAt.set(0);
  }

  // ─── private ─────────────────────────────────────────────────────────

  private start(target: LiveTarget, refresh?: () => void): void {
    if (this.destroyed || this.target?.key === target.key) return;
    if (this.target) this.disconnect();
    this.target = target;
    this.refresh = refresh ?? null;
    this.reconnectAttempt = 0;
    this.hiddenAt = null;
    if (typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
      window.addEventListener('pageshow', this.onPageShow);
      window.addEventListener('online', this.onOnline);
      window.addEventListener('offline', this.onOffline);
    }
    this.checkTimer = setInterval(() => this.check(), CHECK_EVERY_MS);
    this.open();
  }

  /** Suelta la conexión, los timers y las escuchas; conserva lo ya mostrado. */
  private stop(): void {
    this.clearReconnectTimer();
    this.teardownSource();
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
    if (typeof window !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
      window.removeEventListener('pageshow', this.onPageShow);
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('offline', this.onOffline);
    }
    this.target = null;
    this.refresh = null;
    this.connectionState.set('closed');
  }

  private readonly onVisibility = (): void => {
    if (document.visibilityState !== 'visible') {
      this.hiddenAt = Date.now();
      return;
    }
    const hiddenFor = this.hiddenAt == null ? 0 : Date.now() - this.hiddenAt;
    this.hiddenAt = null;
    // El celular congela la conexión sin avisar: puede figurar abierta y estar
    // muerta. Tras una ausencia real se rehace siempre.
    if (hiddenFor >= HIDDEN_LIMIT_MS || this.connectionState() !== 'open') {
      this.reconnectNow();
    }
  };

  /** Volver con «Atrás»: la página sale de la memoria con la conexión cerrada. */
  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) this.reconnectNow();
  };

  private readonly onOnline = (): void => this.reconnectNow();

  private readonly onOffline = (): void => this.connectionLost();

  private reconnectNow(): void {
    if (!this.target) return;
    this.clearReconnectTimer();
    this.teardownSource();
    this.reconnectAttempt = 1;
    this.open();
  }

  private connectionLost(): void {
    this.teardownSource();
    this.connectionState.set('error');
    this.scheduleReconnect();
  }

  private check(): void {
    if (
      this.closeSource &&
      Date.now() - this.lastActivityAt > SILENCE_LIMIT_MS
    ) {
      this.reconnectNow();
    }
    const visible =
      typeof document === 'undefined' || document.visibilityState === 'visible';
    if (visible && this.connectionState() !== 'open') this.refresh?.();
  }

  private open(): void {
    const target = this.target;
    if (this.destroyed || !target) return;
    this.lastActivityAt = Date.now();
    this.connectionState.set(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    );
    if (target.kind === 'account') {
      this.openAccountStream(target.orderId);
    } else {
      this.openEventSource(target.token, target.storeId);
    }
  }

  private openEventSource(token: string, storeId: number | null): void {
    // Sin `EventSource` queda la consulta de respaldo.
    if (typeof EventSource === 'undefined') {
      this.connectionState.set('error');
      return;
    }

    const query = storeId != null ? `?store_id=${storeId}` : '';
    const url = `${this.apiUrl}/ecommerce/invoice-data/${encodeURIComponent(token)}/stream${query}`;

    let es: EventSource;
    try {
      es = new EventSource(url);
    } catch {
      this.connectionLost();
      return;
    }
    this.closeSource = () => es.close();
    es.onmessage = (event: MessageEvent) => this.handleMessage(event.data);
    // Reconexión propia con backoff visible en vez del retry fijo interno de
    // EventSource. Cada reapertura re-emite `snapshot`.
    es.onerror = () => this.connectionLost();
  }

  private openAccountStream(orderId: number): void {
    let read = 0;
    const subscription = this.http
      .get(`${this.apiUrl}/ecommerce/account/orders/${orderId}/stream`, {
        observe: 'events',
        responseType: 'text',
        reportProgress: true,
      })
      .subscribe({
        next: (event) => {
          if (event.type !== HttpEventType.DownloadProgress) return;
          const text = (event as HttpDownloadProgressEvent).partialText ?? '';
          // Solo bloques completos: el último puede llegar partido.
          const end = text.lastIndexOf('\n\n');
          if (end < read) return;
          const lines = text.slice(read, end).split('\n');
          read = end + 2;
          for (const line of lines) {
            if (line.startsWith('data:')) this.handleMessage(line.slice(5).trim());
          }
        },
        error: () => this.connectionLost(),
        complete: () => this.connectionLost(),
      });
    this.closeSource = () => subscription.unsubscribe();
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string' || !data) return;
    this.lastActivityAt = Date.now();
    // Heartbeats (`: heartbeat`): solo prueban que la conexión sigue viva.
    if (data.startsWith(':')) return;

    let parsed: GuestSseEvent;
    try {
      parsed = JSON.parse(data) as GuestSseEvent;
    } catch {
      return;
    }
    if (typeof parsed.type !== 'string' || !parsed.type) return;
    // CP-853-fix (paso 5): el primer mensaje válido prueba que el stream
    // vive — ahí se reinicia el backoff y se declara «En vivo», no al abrir
    // (una conexión denegada abre y se corta sin datos).
    this.reconnectAttempt = 0;
    this.connectionState.set('open');
    this.lastEventAt.set(Date.now());

    // `parsed` es `Record`-ish: `noPropertyAccessFromIndexSignature`
    // obliga corchetes en todo lo que no sea el `type` declarado.
    switch (parsed.type) {
      case 'snapshot': {
        this.applyOrder(
          parsed['order'] as Record<string, unknown> | undefined,
        );
        return;
      }

      case 'order.progress': {
        this.applyProgress(parsed);
        return;
      }

      case 'kitchen.fired':
      case 'kitchen.preparing':
      case 'kitchen.ready':
      case 'kitchen.delivered': {
        this.applyKitchenEvent(
          parsed.type as GuestKitchenEventType,
          parsed['ticket'] as Record<string, unknown> | undefined,
        );
        return;
      }

      case 'order.status_changed': {
        const next = parsed['new_state'];
        if (typeof next === 'string' && next) {
          this.orderState.set(next);
        }
        return;
      }

      case 'order.shipping_assigned': {
        const deliveryType = parsed['delivery_type'];
        if (typeof deliveryType === 'string' && deliveryType) {
          this.deliveryType.set(deliveryType);
        }
        return;
      }

      case 'order.payment_updated': {
        this.applyPaymentUpdated(parsed['payments'] as unknown);
        return;
      }

      case 'link_expired': {
        // Tipo de cierre RESERVADO (dependencia F2 del plan — hoy el token
        // guest no expira, así que nunca se emite). Si algún día llega, el
        // vínculo murió: corte limpio SIN reconnect (reintentar rebotaría el
        // deny en un loop de backoff contra un token muerto).
        this.stop();
        return;
      }

      default:
        // Tipo desconocido — ya quedó el tick en `lastEventAt` para debug.
        return;
    }
  }

  /**
   * Funde el `snapshot` inicial (mismo shape vivo del summary, proyectado
   * con whitelist) en los signals. Llega en cada (re)conexión, así que
   * también es el re-calientamiento tras un corte. La consulta de respaldo del
   * invitado entra por aquí con la misma forma.
   */
  applyOrder(order: Record<string, unknown> | undefined): void {
    if (!order || typeof order !== 'object') return;

    this.applyProgress(order);
    if (
      typeof order['delivery_type'] === 'string' &&
      order['delivery_type']
    ) {
      this.deliveryType.set(order['delivery_type'] as string);
    }

    const eta: GuestSseEta = {
      estimated_ready_at:
        typeof order['estimated_ready_at'] === 'string'
          ? (order['estimated_ready_at'] as string)
          : null,
      estimated_delivered_at:
        typeof order['estimated_delivered_at'] === 'string'
          ? (order['estimated_delivered_at'] as string)
          : null,
      prep_minutes_max:
        typeof order['prep_minutes_max'] === 'number'
          ? (order['prep_minutes_max'] as number)
          : null,
    };
    this.eta.set(eta);

    if (Array.isArray(order['items'])) {
      const next: Record<string, string> = {};
      for (const raw of order['items'] as Array<Record<string, unknown>>) {
        const key = kitchenItemKey({
          order_item_id: raw?.['order_item_id'],
          product_name: raw?.['product_name'],
        });
        const status = raw?.['kitchen_status'];
        if (
          key != null &&
          typeof status === 'string' &&
          KNOWN_KITCHEN_STATUSES.has(status)
        ) {
          next[key] = status;
        }
      }
      this.kitchenByProduct.set(next);
    }

    if (Array.isArray(order['payments'])) {
      const payments: GuestSsePayment[] = [];
      for (const raw of order['payments'] as Array<Record<string, unknown>>) {
        const mapped = toGuestPayment(raw);
        if (mapped) payments.push(mapped);
      }
      this.paymentsLive.set(payments);
    }
  }

  private applyProgress(source: Record<string, unknown>): void {
    const state = source['state'];
    if (typeof state === 'string' && state) this.orderState.set(state);
    const progress = parseOrderProgress(source['progress']);
    if (progress) this.progress.set(progress);
  }

  /**
   * Funde un evento `order.payment_updated` en `paymentsLive` por
   * `payment_id` (mismo shape por pago que el snapshot: `payment_id`,
   * `state`, `has_receipt`). Escritura inmutable para que zoneless
   * reaccione; sin cambios no hay `set`.
   */
  private applyPaymentUpdated(rawPayments: unknown): void {
    if (!Array.isArray(rawPayments) || rawPayments.length === 0) return;
    const next: GuestSsePayment[] = this.paymentsLive().map((p) => ({ ...p }));
    let changed = false;
    for (const raw of rawPayments as Array<Record<string, unknown>>) {
      const incoming = toGuestPayment(raw);
      // Sin `payment_id` numérico no hay clave de fusión: se descarta la
      // fila en vez de duplicarla con push (el idx -1 forzado de antes).
      if (!incoming || incoming.payment_id == null) continue;
      const idx = next.findIndex(
        (p) => p.payment_id === incoming.payment_id,
      );
      if (idx < 0) {
        next.push(incoming);
        changed = true;
      } else if (
        next[idx].state !== incoming.state ||
        next[idx].has_receipt !== incoming.has_receipt
      ) {
        next[idx] = incoming;
        changed = true;
      }
    }
    if (changed) {
      this.paymentsLive.set(next);
    }
  }

  /**
   * Funde un evento `kitchen.*` en `kitchenByProduct` por `order_item_id`
   * (fallback `product_name`). Cada ítem trae su propio `status`; si falta
   * o no es vocabulario conocido, se usa el estado que implica el tipo de
   * evento. Escritura inmutable para que zoneless reaccione.
   */
  private applyKitchenEvent(
    type: GuestKitchenEventType,
    ticket: Record<string, unknown> | undefined,
  ): void {
    const rawItems = ticket?.['items'];
    if (!Array.isArray(rawItems) || rawItems.length === 0) return;
    const fallback = KITCHEN_EVENT_STATUS[type];
    const next: Record<string, string> = { ...this.kitchenByProduct() };
    let changed = false;
    for (const raw of rawItems as GuestSseTicketItem[]) {
      const key = kitchenItemKey(raw ?? {});
      if (key == null) continue;
      const itemStatus = raw?.status;
      const status =
        typeof itemStatus === 'string' &&
        KNOWN_KITCHEN_STATUSES.has(itemStatus)
          ? itemStatus
          : fallback;
      if (next[key] !== status) {
        next[key] = status;
        changed = true;
      }
    }
    if (changed) {
      this.kitchenByProduct.set(next);
    }
  }

  /**
   * CP-853-fix (paso 5) — una subida de comprobante confirmada por el
   * servidor gana sobre el SSE: se refleja en `paymentsLive` para que un
   * evento rancio no la revierta al fusionar. Sin cambios no hay `set`.
   */
  markReceiptUploaded(paymentId: number, hasReceipt: boolean): void {
    const current = this.paymentsLive();
    const idx = current.findIndex((p) => p.payment_id === paymentId);
    if (idx < 0 || current[idx].has_receipt === hasReceipt) return;
    this.paymentsLive.set(
      current.map((p, i) =>
        i === idx ? { ...p, has_receipt: hasReceipt } : p,
      ),
    );
  }

  private scheduleReconnect(): void {
    if (this.destroyed || !this.target) return;

    this.reconnectAttempt += 1;
    const delay = Math.min(
      1_000 * 2 ** (this.reconnectAttempt - 1),
      MAX_BACKOFF_MS,
    );
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Reapertura = re-resolución server-side del binding + `snapshot`
      // fresco; el backoff se resetea al primer mensaje válido.
      this.open();
    }, delay);
  }

  private teardownSource(): void {
    const close = this.closeSource;
    this.closeSource = null;
    close?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
