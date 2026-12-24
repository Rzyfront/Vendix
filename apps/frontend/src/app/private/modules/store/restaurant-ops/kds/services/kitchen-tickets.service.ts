import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import {
  parseApiError,
  withApiErrorReference,
  InsufficientStockItem,
} from '../../../../../../../app/core/utils/parse-api-error';
import { DEFAULT_ERROR_MESSAGE } from '../../../../../../../app/core/utils/error-messages';
import {
  KitchenTicket,
  KitchenTicketStatus,
  KdsSnapshotResponse,
  FirePreview,
} from '../interfaces';

/** Result of `POST /store/kitchen-fire` (fire-to-kitchen). */
export interface FireOrderItemsResult {
  kitchen_ticket_id: number;
  /** One ticket per KDS station; primary first. */
  kitchen_ticket_ids?: number[];
  /** Líneas que de verdad fueron a cocina; el backend omite, p. ej., las producidas por lotes. */
  fired_item_ids?: number[];
  cogs_total: number;
  order_id: number;
  ticket?: KitchenTicket;
  /**
   * Presente cuando `allow_negative_stock` / `allow_ingredient_overuse`
   * dejaron pasar la operación con faltantes: no bloqueó, pero el
   * inventario quedó en negativo. Plan no-overselling-stock-guard-plan.md
   * paso 9 — el frontend lo muestra como toast de advertencia.
   */
  stock_warnings?: InsufficientStockItem[];
}

/** Result of `POST /store/kitchen-fire/resend` (QUI-762). */
export interface ResendOrderItemsResult {
  ticketId?: number;
  ticketIds?: number[];
  firedItemIds?: number[];
  cancelledTicketIds?: number[];
  /** Ver `FireOrderItemsResult.stock_warnings`. */
  stock_warnings?: InsufficientStockItem[];
}

/** Motivo declarado al reenviar un plato a cocina. QUI-762. */
export type ResendReason = 'lost_command' | 'remake_dish';

/**
 * Structured error thrown by ticket mutations. Unlike the snapshot/fire
 * paths (which throw a plain string), mutations preserve the backend
 * `error_code` so the board can branch on specific cases — e.g.
 * `KITCHEN_TICKET_NO_RECIPE` → "ir a recetas" dialog — instead of showing a
 * generic toast.
 */
export interface KitchenMutationError {
  code: string | null;
  message: string;
  details?: any;
  /**
   * CP-POLLO-ARABE-727 F.1 — A.8 parcial. Se propaga SIN hornear en
   * `message`: `kds-board-page`/`table-session-page` ya leen este campo con
   * `readApiErrorRequestId(err)` y lo añaden ellos mismos con
   * `withApiErrorReference` al armar el toast (mismo patrón que usan para el
   * `error_code` estructurado). Hornearlo aquí también duplicaría la
   * referencia en ese camino.
   */
  request_id?: string;
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: any;
}

/**
 * Store-scoped HTTP service for the Kitchen Display System (Restaurant
 * Suite — Phase F). Wraps every mutation that the KDS board needs
 * (start/ready/delivered/cancel) plus the REST snapshot endpoint used
 * to warm up before the SSE stream attaches.
 *
 * The SSE stream itself is owned by `KdsSseService` — this class
 * intentionally does NOT open EventSource (single responsibility).
 */
@Injectable({ providedIn: 'root' })
export class KitchenTicketsService {
  private readonly apiUrl = environment.apiUrl;
  private readonly basePath = '/store/kitchen-fire';
  private http = inject(HttpClient);

  // ─── Snapshot ────────────────────────────────────────────────────────

  getSnapshot(
    windowMinutes: number = 120,
    /** QUI-1329 — cuántos cerrados completos por estación y estado. */
    closedLimit?: number,
  ): Observable<KdsSnapshotResponse> {
    let params = new HttpParams();
    params = params.set('windowMinutes', String(windowMinutes));
    if (closedLimit !== undefined) params = params.set('closedLimit', String(closedLimit));

    return this.http
      .get<ApiResponse<KdsSnapshotResponse>>(
        `${this.apiUrl}${this.basePath}/snapshot`,
        { params },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1329 — tickets completos por id: «Ver más» y enlaces a tickets ya cerrados. */
  getTicketsByIds(ids: number[]): Observable<KitchenTicket[]> {
    return this.http
      .get<ApiResponse<KitchenTicket[]>>(`${this.apiUrl}${this.basePath}/tickets/lookup`, {
        params: new HttpParams().set('ids', ids.join(',')),
      })
      .pipe(
        map((res) => res.data ?? []),
        catchError(this.handleError),
      );
  }

  // ─── Ticket mutations ────────────────────────────────────────────────

  start(ticketId: number): Observable<KitchenTicket> {
    return this.mutateTicket(ticketId, 'start');
  }

  markReady(ticketId: number): Observable<KitchenTicket> {
    return this.mutateTicket(ticketId, 'ready');
  }

  markDelivered(ticketId: number): Observable<KitchenTicket> {
    return this.mutateTicket(ticketId, 'delivered');
  }

  /**
   * QUI-1278 — entrega UNA línea «Por entregar» (un toque). Devuelve el ticket
   * completo; el tablero lo reconcilia igual que el resto de mutaciones.
   */
  deliverItem(itemId: number): Observable<KitchenTicket> {
    return this.mutateItem(itemId, 'deliver');
  }

  /** QUI-1327 — marca (o desmarca) UN plato como listo. Devuelve el ticket completo. */
  setItemReady(itemId: number, ready: boolean): Observable<KitchenTicket> {
    return this.mutateItem(itemId, ready ? 'ready' : 'undo-ready');
  }

  private mutateItem(
    itemId: number,
    action: 'deliver' | 'ready' | 'undo-ready',
  ): Observable<KitchenTicket> {
    return this.http
      .post<ApiResponse<KitchenTicket>>(
        `${this.apiUrl}${this.basePath}/ticket-items/${itemId}/${action}`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleMutationError),
      );
  }

  /**
   * QUI-1301 — cocina híbrida «Al enviar a cocina»: pide al backend qué
   * comandas debe imprimir ESTE equipo. El reclamo es atómico por ticket, así
   * un doble clic, un reintento u otra pantalla no imprimen dos veces.
   */
  claimFirePrint(ticketIds: number[]): Observable<number[]> {
    return this.http
      .post<ApiResponse<{ ticket_ids: number[] }>>(
        `${this.apiUrl}${this.basePath}/tickets/print-claim`,
        { ticket_ids: ticketIds },
      )
      .pipe(
        map((res) => res.data?.ticket_ids ?? []),
        catchError(this.handleError),
      );
  }

  /**
   * QUI-1333 — la comanda se imprimió a mano («Imprimir comanda»): el backend
   * deja `manual_printed_at`, así en híbrida una cancelación parcial posterior
   * genera la hoja de corrección. Devuelve los ids marcados ahora.
   */
  markManualPrint(ticketIds: number[]): Observable<number[]> {
    return this.http
      .post<ApiResponse<{ ticket_ids: number[] }>>(
        `${this.apiUrl}${this.basePath}/tickets/print-mark`,
        { ticket_ids: ticketIds },
      )
      .pipe(
        map((res) => res.data?.ticket_ids ?? []),
        catchError(this.handleError),
      );
  }

  cancel(
    ticketId: number,
    reason: string,
    disposition?: 'reuse' | 'waste',
  ): Observable<KitchenTicket> {
    return this.mutateTicket(ticketId, 'cancel', disposition ? { reason, disposition } : { reason });
  }

  /**
   * Revierte el ticket al estado inmediatamente anterior
   * (in_preparation → pending, ready → in_preparation,
   * delivered → ready, cancelled → ready). El backend resuelve el
   * estado destino y devuelve el ticket actualizado; el board lo
   * reconcilia vía el evento SSE `ticket.reverted`.
   */
  revert(ticketId: number): Observable<KitchenTicket> {
    return this.mutateTicket(ticketId, 'revert');
  }

  /**
   * Fire a batch of order items to the kitchen (creates a
   * `kitchen_ticket` and triggers the inventory + COGS seam in
   * Phase D). Returns the new ticket summary.
   */
  /**
   * Previsualiza el envío: devuelve el árbol de receta de cada item elegible para
   * que el modal de confirmación pueda desmarcar ingredientes. QUI-655.
   *
   * NO consume nada. Comparte el seam de explosión con el envío real, así que lo
   * que el modal muestra y lo que se consume no pueden discrepar.
   */
  /**
   * Verificacion del ticket antes de cocinar — QUI-655.
   *
   * Parte del TICKET y no de la elegibilidad para enviar, que es lo que dejaba al
   * modal vacio: `/preview` descarta items ya consumidos, y al verificar el item ya
   * paso por el fire.
   *
   * Devuelve el MISMO contrato que el preview mas `excluded_component_ids`, para
   * que el modal se reutilice sin bifurcar.
   */
  getTicketVerification(ticketId: number): Observable<FirePreview & {
    items: Array<FirePreview['items'][number] & { excluded_component_ids: number[] }>;
  }> {
    return this.http
      .get<ApiResponse<any>>(
        `${this.apiUrl}${this.basePath}/tickets/${ticketId}/verification`,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  previewFire(payload: {
    order_id: number;
    order_item_ids: number[];
  }): Observable<FirePreview> {
    return this.http
      .post<ApiResponse<FirePreview>>(
        `${this.apiUrl}${this.basePath}/preview`,
        payload,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  fireOrderItems(payload: {
    order_id: number;
    order_item_ids: number[];
    notes?: string;
    /**
     * QUI-655 — exclusiones confirmadas en el modal, por item. Ausente equivale a
     * "todos los componentes marcados": el backend tiene ese default y no hay que
     * mandar recetas completas en el camino rápido.
     */
    exclusions?: Array<{
      order_item_id: number;
      component_product_ids: number[];
      applies_to_units?: number;
      notes?: string;
    }>;
    item_notes?: Array<{
      order_item_id: number;
      notes: string;
    }>;
  }): Observable<FireOrderItemsResult> {
    return this.http
      .post<ApiResponse<FireOrderItemsResult>>(
        `${this.apiUrl}${this.basePath}`,
        payload,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * QUI-762 — reenviar un plato ya enviado a cocina, declarando el motivo.
   *
   * El backend OBLIGA a `reason` (`lost_command` o `remake_dish`); sin valor
   * o con uno no enumerado, responde 400 con `SYS_VALIDATION_001` y el detalle
   * de los valores aceptados. El 422 `KITCHEN_FIRE_NOT_RESENDABLE` indica que
   * el ítem no está en condición de reenviarse — el modal lo muestra tal cual
   * (regla 4 del spec). Esta capa no reescribe mensajes: deja pasar el
   * `parseApiError` con la `userMessage` curada por el backend.
   */
  resendOrderItems(payload: {
    order_id: number;
    order_item_ids: number[];
    reason: ResendReason;
  }): Observable<ResendOrderItemsResult> {
    return this.http
      .post<ApiResponse<ResendOrderItemsResult>>(
        `${this.apiUrl}${this.basePath}/resend`,
        payload,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  private mutateTicket(
    ticketId: number,
    action: 'start' | 'ready' | 'delivered' | 'cancel' | 'revert',
    body: Record<string, string> = {},
  ): Observable<KitchenTicket> {
    return this.http
      .post<ApiResponse<KitchenTicket>>(
        `${this.apiUrl}${this.basePath}/tickets/${ticketId}/${action}`,
        body,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleMutationError),
      );
  }

  // ─── Status label helper (Spanish) ───────────────────────────────────

  static statusLabel(status: KitchenTicketStatus): string {
    switch (status) {
      case 'pending':
        return 'Pendiente';
      case 'in_preparation':
        return 'En preparación';
      case 'ready':
        return 'Listo';
      case 'delivered':
        return 'Entregado';
      case 'cancelled':
        return 'Cancelado';
      case 'expired':
        return 'Vencido';
    }
  }

  // ─── Error mapping ───────────────────────────────────────────────────

  private deriveErrorMessage(error: any): string {
    // CP-POLLO-ARABE-727 F.1 / C.2 — migrado a `parseApiError` (aduana única
    // del repo). El orden anterior leía `error?.error?.message` ANTES de la
    // rama 403: un 403 del guard (`AUTH_PERM_001`, devMessage 'Access denied',
    // 13 chars < MIN_PRESENTABLE_LENGTH) pasaba tal cual al toast del cocinero
    // en inglés. parseApiError lo descarta y cae a
    // `ERROR_MESSAGES[AUTH_PERM_001]`. La red por status de abajo solo actúa
    // cuando parseApiError cayó al DEFAULT (para no degradar 404/409/5xx).
    const parsed = parseApiError(error);
    if (parsed.userMessage !== DEFAULT_ERROR_MESSAGE) {
      return parsed.userMessage;
    }
    switch (error?.status) {
      case 401:
        return 'No autorizado';
      case 403:
        return 'No tienes permisos suficientes';
      case 404:
        return 'Ticket de cocina no encontrado';
      case 409:
        return 'Conflicto: el ticket ya cambió de estado';
      default:
        return typeof error?.status === 'number' && error.status >= 500
          ? 'Error del servidor. Inténtalo más tarde'
          : DEFAULT_ERROR_MESSAGE;
    }
  }

  private handleError = (error: any): Observable<never> => {
    // eslint-disable-next-line no-console
    console.error('KitchenTicketsService Error:', error);
    // CP-POLLO-ARABE-727 F.1 — A.8 parcial. Este camino normaliza el error a
    // un string plano (snapshot/preview/fire), así que — igual que
    // `TablesService.handleError` — la referencia de soporte se hornea aquí:
    // no sobrevive ningún objeto crudo hasta el componente donde
    // `readApiErrorRequestId` pudiera leerla después.
    const message = this.deriveErrorMessage(error);
    return throwError(() =>
      withApiErrorReference(message, parseApiError(error).request_id),
    );
  };

  /**
   * Error handler for ticket mutations. Preserves the backend `error_code`
   * + `details` (e.g. `KITCHEN_TICKET_NO_RECIPE`) so the KDS board can branch
   * to an actionable dialog instead of a generic toast. The snapshot/fire
   * paths keep `handleError` (string) so their existing consumers' contract
   * is unchanged.
   */
  private handleMutationError = (error: any): Observable<never> => {
    // eslint-disable-next-line no-console
    console.error('KitchenTicketsService Error:', error);
    const mutationError: KitchenMutationError = {
      code: error?.error?.error_code ?? error?.error?.code ?? null,
      message: this.deriveErrorMessage(error),
      details: error?.error?.details ?? null,
      // CP-POLLO-ARABE-727 F.1 — A.8 parcial. Campo crudo, sin hornear en
      // `message`: `onMutationError` (kds-board-page) y
      // `onKitchenMutationError` (table-session-page) lo leen con
      // `readApiErrorRequestId(err)` y arman la referencia ellos mismos.
      request_id: parseApiError(error).request_id,
    };
    return throwError(() => mutationError);
  };
}
