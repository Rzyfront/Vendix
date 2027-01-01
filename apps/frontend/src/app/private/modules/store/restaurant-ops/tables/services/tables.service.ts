import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, defer, of, throwError } from 'rxjs';
import { catchError, finalize, map, shareReplay, switchMap, tap } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import {
  parseApiError,
  withApiErrorReference,
} from '../../../../../../../app/core/utils/parse-api-error';
import {
  DEFAULT_ERROR_MESSAGE,
  ERROR_MESSAGES,
} from '../../../../../../../app/core/utils/error-messages';
import { mayHaveCharged } from '../../../../../../core/utils/request-outcome.util';
import {
  Table,
  BulkCreateTablesDto,
  BulkCreateTablesResult,
  BulkTablesPreview,
  TableZoneOrder,
  CreateTableDto,
  UpdateTableDto,
  TablePosition,
  TableQuery,
  OpenTableSessionDto,
  AddItemsToTableSessionDto,
  TableSession,
  SplitByItemsDto,
  SplitByAmountDto,
  SplitResult,
  SplitPreviewDto,
  SplitAccountCustomer,
  SplitAccountPayDto,
  SplitAccountPaymentResult,
  TableStatus,
  TableSessionAddItem,
  PayTableSessionDto,
  PayTableSessionResult,
  TableQrResponse,
  PaymentPendingView,
  ConfirmTablePaymentResult,
  TransferResult,
  TransferTableSessionDto,
  ReassignTableSessionDto,
  TableOrderReassignmentEvidence,
  OrderTableAssignmentPreview,
  AssignOrderToTableDto,
  AssignOrderToTableResult,
} from '../interfaces';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: any;
}

/**
 * Copy en español para los rechazos del cobro multimétodo. `parseApiError`
 * no tiene estos códigos en `ERROR_MESSAGES` (catálogo fuera del alcance de
 * este paso), así que `handleError` los traduce aquí.
 */
const MULTI_TENDER_ERROR_COPY: Record<string, string> = {
  PAY_MULTI_TENDER_SUM_MISMATCH:
    'La suma de los métodos no coincide con el total a cobrar. Revisa los montos e inténtalo de nuevo.',
  PAY_MULTI_TENDER_METHOD_NOT_ALLOWED:
    'Uno de los métodos no permite cobro combinado. Usa solo efectivo, tarjeta o transferencia.',
  PAY_MULTI_TENDER_MULTIPLE_CASH:
    'Solo se permite un pago en efectivo dentro del cobro combinado.',
  PAY_MULTI_TENDER_CASH_INSUFFICIENT:
    'El efectivo recibido es menor que el monto en efectivo. Revisa el recibido.',
};

/**
 * QUI-1032 — rechazo 409 `TABLE_SESSION_NOTES_CONFLICT` al guardar las notas
 * de la mesa: otra persona guardó entre la lectura y este guardado.
 *
 * `currentNotes` / `currentVersion` vienen de `details` del 409. Pueden faltar
 * (`undefined` / `null`) si el cuerpo no los trajo; en ese caso la pantalla
 * los toma de la sesión recargada.
 */
export class InformalNotesConflictError {
  constructor(
    readonly message: string,
    /** Nota vigente en el servidor; `undefined` = el 409 no la trajo. */
    readonly currentNotes: string | null | undefined,
    /** Versión vigente en el servidor; `null` = el 409 no la trajo. */
    readonly currentVersion: number | null,
  ) {}
}

interface PaginatedApiResponse<T> {
  success: boolean;
  data: T[];
  message?: string;
  meta: {
    pagination: {
      total: number;
      page: number;
      limit: number;
      pages?: number;
    };
  };
}

/** Tope de mesas por lectura parcial del plano (mismo del backend). */
export const FLOOR_MAP_PARTIAL_MAX = 100;

/** Acercamiento y posición del plano, con el tamaño en que se veían. */
export interface FloorViewSnapshot {
  zoom: number;
  panX: number;
  panY: number;
  width: number;
  height: number;
}

/**
 * Store-scoped HTTP service for the Tables + Table Sessions + Split
 * domain (Restaurant Suite — Fase E). One service for the three
 * controllers because the flows are tightly coupled (floor map opens
 * a session, session page triggers a split).
 */
@Injectable({ providedIn: 'root' })
export class TablesService {
  private readonly apiUrl = environment.apiUrl;
  private readonly http = inject(HttpClient);

  /**
   * Reactive single source of truth for the floor tables.
   * Auto-refreshed whenever getFloorMap() resolves (manual load, polling fallback, or SSE push).
   */
  readonly floorTables = signal<Table[]>([]);
  /** Lectura completa del plano en curso (para compartirla). */
  private fullFloorRead: Observable<Table[]> | null = null;
  private floorReadsInFlight = 0;
  /**
   * Cada lectura del plano lleva un número, en el orden en que salieron: la
   * última pedida, la completa que está a la vista y la de cada mesa releída
   * aparte. Dicen si lo que se ve es anterior a un aviso en vivo.
   */
  private floorReads = 0;
  private readonly shownFloorRead = signal(0);
  private readonly shownRowReads = signal<ReadonlyMap<number, number>>(new Map());

  /**
   * QUI-1389 — dónde estaba el plano al salir a «Ver orden» o a revisar un pago.
   * Lo usa una sola vez el siguiente plano que se monte.
   */
  floorViewToRestore: FloorViewSnapshot | null = null;

  // ─── Tables ────────────────────────────────────────────────────────

  listPaginated(
    query: TableQuery = {},
  ): Observable<PaginatedApiResponse<Table>> {
    let params = new HttpParams();
    if (query.page != null) params = params.set('page', String(query.page));
    if (query.limit != null) params = params.set('limit', String(query.limit));
    if (query.search) params = params.set('search', query.search);
    if (query.status) params = params.set('status', query.status);
    if (query.zone) params = params.set('zone', query.zone);

    return this.http
      .get<PaginatedApiResponse<Table>>(`${this.apiUrl}/store/tables`, {
        params,
      })
      .pipe(catchError(this.handleError));
  }

  /**
   * Plano de mesas. Con `tableIds` (hasta `FLOOR_MAP_PARTIAL_MAX`) relee solo
   * esas y las cambia en `floorTables`; las demás quedan como están. `shared`
   * aprovecha una lectura completa ya en curso: solo para la carga inicial,
   * nunca después de guardar un cambio.
   */
  getFloorMap(
    tableIds?: readonly number[] | null,
    { shared = false }: { shared?: boolean } = {},
  ): Observable<Table[]> {
    if (tableIds?.length) return this.readFloor(tableIds);
    if (shared && this.fullFloorRead) return this.fullFloorRead;
    const read: Observable<Table[]> = this.readFloor().pipe(
      finalize(() => {
        if (this.fullFloorRead === read) this.fullFloorRead = null;
      }),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    return defer(() => {
      this.fullFloorRead = read;
      return read;
    });
  }

  /** ¿Hay una lectura del plano sin responder? */
  isReadingFloor(): boolean {
    return this.floorReadsInFlight > 0;
  }

  private readFloor(tableIds?: readonly number[]): Observable<Table[]> {
    return defer(() => {
      const read = ++this.floorReads;
      this.floorReadsInFlight += 1;
      return this.http
        .get<ApiResponse<Table[]>>(`${this.apiUrl}/store/tables/floor-map`, {
          params: tableIds
            ? new HttpParams().set('table_ids', tableIds.join(','))
            : undefined,
        })
        .pipe(
          map((res) => res.data ?? []),
          tap((rows) =>
            tableIds
              ? this.applyFloorRows(tableIds, rows, read)
              : this.applyFloor(rows, read),
          ),
          catchError(this.handleError),
          finalize(() => (this.floorReadsInFlight -= 1)),
        );
    });
  }

  /**
   * Las respuestas pueden llegar en desorden: una lectura que salió antes nunca
   * pisa lo que ya trajo una que salió después.
   */
  private applyFloor(rows: Table[], read: number): void {
    if (read < this.shownFloorRead()) return;
    const rowReads = this.shownRowReads();
    const current = new Map(this.floorTables().map((t) => [t.id, t]));
    this.floorTables.set(
      rows.flatMap((row) =>
        (rowReads.get(row.id) ?? 0) > read ? (current.get(row.id) ?? []) : row,
      ),
    );
    this.shownFloorRead.set(read);
  }

  private applyFloorRows(
    tableIds: readonly number[],
    rows: Table[],
    read: number,
  ): void {
    if (read < this.shownFloorRead()) return;
    const rowReads = new Map(this.shownRowReads());
    const fresh = tableIds.filter((id) => (rowReads.get(id) ?? 0) < read);
    for (const id of fresh) rowReads.set(id, read);
    const asked = new Set(fresh);
    const byId = new Map(rows.map((row) => [row.id, row]));
    this.floorTables.update((tables) =>
      // Pedida y sin respuesta: la mesa ya no existe.
      tables.flatMap((t) => (asked.has(t.id) ? (byId.get(t.id) ?? []) : t)),
    );
    this.shownRowReads.set(rowReads);
  }

  /** Número de la última lectura del plano que se pidió. */
  lastFloorRead(): number {
    return this.floorReads;
  }

  /** Número de la lectura que trajo la cuenta tal como se ve en el plano. */
  shownReadOfSession(sessionId: number): number {
    const table = this.floorTables().find((t) => t.active_session?.id === sessionId);
    const row = table ? (this.shownRowReads().get(table.id) ?? 0) : 0;
    return Math.max(this.shownFloorRead(), row);
  }

  getById(id: number): Observable<Table> {
    return this.http
      .get<ApiResponse<Table>>(`${this.apiUrl}/store/tables/${id}`)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  create(dto: CreateTableDto): Observable<Table> {
    return this.http
      .post<ApiResponse<Table>>(`${this.apiUrl}/store/tables`, dto)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-899 — create several tables with the same configuration. */
  bulkCreate(dto: BulkCreateTablesDto): Observable<BulkCreateTablesResult> {
    return this.http
      .post<ApiResponse<BulkCreateTablesResult>>(
        `${this.apiUrl}/store/tables/bulk`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1386 — names the batch would create, before creating it. */
  previewBulk(quantity: number, namePrefix?: string): Observable<BulkTablesPreview> {
    let params = new HttpParams().set('quantity', String(quantity));
    if (namePrefix) params = params.set('name_prefix', namePrefix);
    return this.http
      .get<ApiResponse<BulkTablesPreview>>(
        `${this.apiUrl}/store/tables/bulk/preview`,
        { params },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1386 — tables by zone, in their current order. */
  getOrder(): Observable<TableZoneOrder[]> {
    return this.http
      .get<ApiResponse<TableZoneOrder[]>>(`${this.apiUrl}/store/tables/order`)
      .pipe(
        map((res) => res.data ?? []),
        catchError(this.handleError),
      );
  }

  /** QUI-1386 — saves the order of one zone for the whole team. */
  saveOrder(zone: string | null, tableIds: number[]): Observable<TableZoneOrder[]> {
    return this.http
      .patch<ApiResponse<TableZoneOrder[]>>(`${this.apiUrl}/store/tables/order`, {
        zone,
        table_ids: tableIds,
      })
      .pipe(
        map((res) => res.data ?? []),
        catchError(this.handleError),
      );
  }

  update(id: number, dto: UpdateTableDto): Observable<Table> {
    return this.http
      .patch<ApiResponse<Table>>(`${this.apiUrl}/store/tables/${id}`, dto)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1387 — guarda el lugar de varias mesas juntas: todas o ninguna. */
  updatePositions(positions: TablePosition[]): Observable<{ count: number }> {
    return this.http
      .patch<ApiResponse<{ count: number }>>(
        `${this.apiUrl}/store/tables/positions`,
        { positions },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  remove(id: number): Observable<void> {
    return this.http
      .delete<void>(`${this.apiUrl}/store/tables/${id}`)
      .pipe(catchError(this.handleError));
  }

  /**
   * Libera una mesa bloqueada (QUI-535 · paso 7).
   *
   * Devuelve la mesa a `available` cerrando ANTES su cuenta abierta si la
   * arrastra. No hay endpoint nuevo: compone los dos que ya existen, en el
   * único orden válido.
   *
   *   1. `POST /store/table-sessions/:sessionId/close` — solo cuando la
   *      mesa trae `active_session`. Es idempotente en el backend
   *      (`table-sessions.service.ts:781` corta en seco si `closed_at` ya
   *      estaba puesto) y deja la mesa en `cleaning`.
   *   2. `PATCH /store/tables/:id { status: 'available' }`.
   *
   * El orden NO es negociable: `TablesService.update` del backend
   * (`tables.service.ts:429`) rechaza pasar a `available` una mesa con
   * `table_sessions.closed_at IS NULL` con `TABLE_INVALID_STATUS`. Esa
   * validación preexistente es justamente la que garantiza la regla de
   * negocio — jamás se libera una mesa dejando su cuenta abierta —, así
   * que este helper la respeta en vez de esquivarla.
   *
   * Permisos ya existentes: `store:table_sessions:update` para el cierre y
   * `store:tables:update` para el PATCH.
   */
  releaseTable(
    tableId: number,
    activeSessionId?: number | null,
  ): Observable<Table> {
    const markAvailable = () => this.update(tableId, { status: 'available' });
    if (activeSessionId == null) return markAvailable();
    return this.closeSession(activeSessionId).pipe(
      switchMap(() => markAvailable()),
    );
  }

  /**
   * Obtiene el código QR de una mesa (`GET /store/tables/:id/qr`).
   * El backend devuelve `{ public_url, qr_data_url }` donde
   * `qr_data_url` es un PNG base64 data URL listo para `<img [src]>`.
   * Requiere el permiso `store:tables:read`.
   */
  getQr(id: number): Observable<TableQrResponse> {
    return this.http
      .get<ApiResponse<TableQrResponse>>(`${this.apiUrl}/store/tables/${id}/qr`)
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  // ─── Table sessions ────────────────────────────────────────────────

  openSession(dto: OpenTableSessionDto): Observable<TableSession> {
    return this.http
      .post<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  getSession(id: number): Observable<TableSession> {
    return this.http
      .get<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${id}`,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  addItems(
    sessionId: number,
    items: TableSessionAddItem[],
  ): Observable<TableSession & { loyalty_reward_released?: boolean }> {
    const dto: AddItemsToTableSessionDto = { items };
    return this.http
      .post<ApiResponse<TableSession & { loyalty_reward_released?: boolean }>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/add-items`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /** QUI-1458 — «Deshacer» lo recién agregado, con «Entregas automáticas». */
  undoAddedItems(orderId: number, orderItemIds: number[]): Observable<unknown> {
    return this.http
      .post(`${this.apiUrl}/store/orders/${orderId}/flow/items/undo-added`, {
        order_item_ids: orderItemIds,
      })
      .pipe(catchError(this.handleError));
  }

  /**
   * Removes a single order item from the session's draft order
   * (`DELETE /store/table-sessions/:id/items/:orderItemId`). Mirrors
   * `addItems`: the backend recalculates totals and returns the SAME
   * `TableSessionView` shape so the caller just replaces its local session.
   *
   * Backend gate (Frente 2): an un-fired item is deleted outright; a fired
   * item whose kitchen ticket is still `pending` cancels the ticket + returns
   * the fire-consumed stock; items in `in_preparation`/`ready`/`delivered`
   * are rejected with 409 `TABLE_SESSION_ITEM_FIRED`.
   */
  removeItem(sessionId: number, orderItemId: number): Observable<TableSession> {
    return this.http
      .delete<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/items/${orderItemId}`,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * carril D / lina — D2: cancela (soft cancel) un ítem de la cuenta de
   * mesa. El ítem NO se borra: queda visible marcado como cancelado pero
   * EXCLUIDO del subtotal/tax/grand_total (el backend filtra por
   * `cancelled_at IS NULL` al recalcular).
   *
   * Diferencias con {@link removeItem} (DELETE legacy):
   *  - Levanta la guarda `state === 'draft'`: bloquea solo si la orden
   *    está cobrada o en estado terminal. Acepta cancelación en
   *    `draft`, `created`, `pending_payment`, `processing`. ES EL BUG
   *    reportado por el dueño (no se podía cancelar un plato tras
   *    disparar a cocina).
   *  - Motivo obligatorio siempre (mín 3 caracteres). En ítems ya
   *    disparados a cocina el motivo queda como merma en
   *    `order_items.cancellation_reason`.
   *  - Stock: `before_fire` revierte, `after_fire_waste` registra merma
   *    sin reversión. El backend decide según `inventory_consumed_at_fire`.
   *
   * El endpoint es DEFINITIVO en `TableSessionsController`
   * (`POST /api/store/table-sessions/:id/items/:orderItemId/cancel`).
   */
  cancelOrderItem(
    sessionId: number,
    orderItemId: number,
    body: {
      reason: string;
      cancellation_type?: 'before_fire' | 'after_fire_reused' | 'after_fire_waste';
      /** QUI-1333 — unidades a cancelar (ausente = la línea entera). */
      quantity?: number;
      /** QUI-1333 — cantidad de la línea que se vio (idempotencia). */
      expected_quantity?: number;
    },
  ): Observable<TableSession & { kitchen_correction_document_ids?: string[]; item_cancel_stale?: boolean; loyalty_reward_released?: boolean }> {
    return this.http
      .post<ApiResponse<TableSession & { kitchen_correction_document_ids?: string[]; item_cancel_stale?: boolean; loyalty_reward_released?: boolean }>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/items/${orderItemId}/cancel`,
        body,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * QUI-652 — marca un item de la cuenta como entregado al cliente.
   *
   * La entrega es un hecho de SERVICIO, no de cocina, así que este endpoint
   * aplica a cualquier tipo de producto. Un plato preparado sigue exigiendo
   * estado `ready` en cocina (409 `ORDER_ITEM_NOT_DELIVERABLE`); una
   * cerveza en botella se entrega directo, porque nunca pasa por cocina y por
   * eso nunca tuvo un estado de entrega alcanzable.
   *
   * Idempotente: re-marcar devuelve la sesión sin mover la fecha de entrega.
   */
  markItemDelivered(
    sessionId: number,
    orderItemId: number,
  ): Observable<TableSession> {
    return this.http
      .patch<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/items/${orderItemId}/deliver`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * Actualiza la nota de un ítem en la cuenta de mesa.
   * `PATCH /store/table-sessions/:id/items/:orderItemId/notes`
   */
  updateItemNotes(
    sessionId: number,
    orderItemId: number,
    notes?: string | null,
  ): Observable<TableSession> {
    return this.http
      .patch<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/items/${orderItemId}/notes`,
        { notes: notes ?? null },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * QUI-898 — notas informales de la sesión (texto libre, sin efecto en
   * total, inventario ni cocina). `null` o vacío las limpia.
   * `PATCH /store/table-sessions/:id/informal-notes`
   */
  updateInformalNotes(
    sessionId: number,
    informal_notes: string | null,
    expected_version?: number,
  ): Observable<TableSession> {
    return this.http
      .patch<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/informal-notes`,
        {
          informal_notes: informal_notes ?? null,
          ...(expected_version === undefined
            ? {}
            : { expected_version }),
        },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleInformalNotesError),
      );
  }

  /**
   * QUI-1032 — si otro mesero guardó la nota antes, el backend responde 409.
   * El mesero necesita saber que su texto NO se guardó y VER la nota vigente,
   * no un "error al guardar" genérico. Por eso el conflicto no se aplana a
   * string (contrato del resto de errores): viaja como
   * `InformalNotesConflictError` con la nota y la versión que mandó el
   * servidor en `details`, para que la pantalla pinte el bloque de conflicto.
   */
  private handleInformalNotesError = (error: unknown): Observable<never> => {
    const parsed = parseApiError(error);
    if (parsed.errorCode !== 'TABLE_SESSION_NOTES_CONFLICT') {
      return this.handleError(error);
    }
    const details = (parsed.details ?? {}) as Record<string, unknown>;
    const rawNotes = details['current_notes'];
    const rawVersion = details['current_version'];
    return throwError(
      () =>
        new InformalNotesConflictError(
          withApiErrorReference(
            'Otro mesero guardó las notas de esta mesa. Revisa la nota actual antes de volver a guardar.',
            parsed.request_id,
          ),
          typeof rawNotes === 'string' || rawNotes === null ? rawNotes : undefined,
          typeof rawVersion === 'number' && Number.isInteger(rawVersion)
            ? rawVersion
            : null,
        ),
    );
  };

  /**
   * QUI-655 — receta activa de un producto, para el picker de "sin papas" al
   * tomar el pedido. Devuelve las lineas directas de la receta con su nombre.
   *
   * Se pide on-demand y no al listar el catalogo: seria N llamadas para una
   * captura que la mayoria de las veces nadie abre.
   */
  getRecipeByProduct(productId: number): Observable<
    Array<{ component_product_id: number; name: string; quantity: string | number }>
  > {
    return this.http
      .get<ApiResponse<any>>(
        `${this.apiUrl}/store/recipes/by-product/${productId}`,
      )
      .pipe(
        map((res) => {
          const items = res.data?.items ?? res.data?.recipe_items ?? [];
          return items.map((it: any) => ({
            component_product_id: it.component_product_id ?? it.product_id,
            name:
              it.component_product?.name ??
              it.products?.name ??
              `#${it.component_product_id ?? it.product_id}`,
            quantity: it.quantity,
          }));
        }),
        catchError(this.handleError),
      );
  }

  closeSession(sessionId: number): Observable<TableSession> {
    return this.http
      .post<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/close`,
        {},
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  /**
   * Mueve la cuenta abierta entre mesas ("Cambiar de mesa",
   * PLAN-cambio-mesa-swap · paso 4).
   *
   * Un solo `POST /store/table-sessions/transfer`: traslado cuando el
   * destino está vacío, swap atómico cuando está ocupado. Nunca se
   * compone con close+open (destruiría `opened_at`, el id de sesión que
   * ya referencian KDS y pagos, e `inventory_consumed_at_fire`).
   *
   * Refresca el signal `floorTables` vía `getFloorMap()` tras el éxito
   * para que el plano vea la nueva ubicación sin recarga manual.
   */
  transferSession(
    sourceTableId: number,
    targetTableId: number,
  ): Observable<TransferResult> {
    const dto: TransferTableSessionDto = {
      source_table_id: sourceTableId,
      target_table_id: targetTableId,
    };
    return this.http
      .post<ApiResponse<TransferResult>>(
        `${this.apiUrl}/store/table-sessions/transfer`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        tap(() => {
          // El backend ya movió la sesión; el floor-map local queda
          // desfasado. `getFloorMap` re-emite `floorTables` en su propio
          // tap. El observable de HttpClient completa solo, así que no
          // hay leak; si el refresco falla, la página recarga de todos
          // modos en `onTransferConfirmed` y aquí se ignora el error.
          this.getFloorMap()
            .pipe(catchError(() => of([] as Table[])))
            .subscribe();
        }),
        catchError(this.handleError),
      );
  }

  /** The session projection omits payments/invoices; fail closed without this read. */
  getOrderReassignmentEvidence(orderId: number): Observable<TableOrderReassignmentEvidence> {
    return this.http
      .get<ApiResponse<TableOrderReassignmentEvidence>>(`${this.apiUrl}/store/orders/${orderId}`)
      .pipe(map((res) => res.data), catchError(this.handleError));
  }

  /** Reassign an existing order, then refresh the local floor-map projection. */
  reassignOrderToTable(orderId: number, targetTableId: number): Observable<TableSession> {
    const dto: ReassignTableSessionDto = {
      order_id: orderId,
      target_table_id: targetTableId,
    };
    return this.http
      .post<ApiResponse<TableSession>>(`${this.apiUrl}/store/table-sessions/reassign`, dto)
      .pipe(
        map((res) => res.data),
        switchMap((session) => this.getFloorMap().pipe(
          map(() => session),
          // Reassignment is already committed; a refresh outage is not a
          // failed write. Backend SSE also updates other floor-map clients.
          catchError(() => of(session)),
        )),
        catchError(this.handleReassignmentError),
      );
  }

  /**
   * Hotfix «asignar mesa desde el detalle de la orden» — resumen de la
   * confirmación (qué pasa con el envío y el total, o por qué no se puede).
   */
  previewOrderTableAssignment(orderId: number): Observable<OrderTableAssignmentPreview> {
    return this.http
      .get<ApiResponse<OrderTableAssignmentPreview>>(
        `${this.apiUrl}/store/table-sessions/assign-order/${orderId}/preview`,
      )
      .pipe(map((res) => res.data), catchError(this.handleError));
  }

  /**
   * Pasa la orden a consumo en el local sobre la mesa elegida. El backend
   * re-evalúa el dinero bajo lock; `expected.shipping_cost` y
   * `expected.grand_total` son el envío y el total que se mostraron en la
   * confirmación (si alguno cambió, responde 409).
   */
  assignOrderToTable(
    orderId: number,
    targetTableId: number,
    expected?: { shipping_cost: number; grand_total: number },
  ): Observable<AssignOrderToTableResult> {
    const dto: AssignOrderToTableDto = {
      order_id: orderId,
      target_table_id: targetTableId,
      ...(expected
        ? {
            expected_shipping_cost: expected.shipping_cost,
            expected_grand_total: expected.grand_total,
          }
        : {}),
    };
    return this.http
      .post<ApiResponse<AssignOrderToTableResult>>(
        `${this.apiUrl}/store/table-sessions/assign-order`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        switchMap((result) => this.getFloorMap().pipe(
          map(() => result),
          // La asignación ya quedó guardada: un fallo al refrescar el plano
          // no es un fallo de escritura (el SSE actualiza a los demás).
          catchError(() => of(result)),
        )),
        catchError(this.handleError),
      );
  }

  private handleReassignmentError = (error: unknown): Observable<never> => {
    const parsed = parseApiError(error);
    let message: string;
    switch (parsed.errorCode) {
      case 'ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001':
        message = parsed.details?.reason === 'settled_payment'
          ? 'La orden ya tiene un pago registrado. Revisa o revierte el cobro antes de reasignarla.'
          : parsed.details?.reason === 'active_financial_split'
            ? 'La orden tiene cuentas divididas. Cancela el reparto antes de reasignarla.'
            : parsed.details?.reason === 'issued_invoice'
              ? 'La orden ya tiene una factura numerada. Revísala antes de reasignar la mesa.'
              : ERROR_MESSAGES['ORD_TABLE_REASSIGN_NOT_ELIGIBLE_001'];
        break;
      case 'TABLE_SESSION_NOT_FOUND':
        message = 'Esta orden no venía de una mesa. Comprueba el número de orden.';
        break;
      case 'TABLE_INVALID_STATUS':
        message = 'La mesa de destino está reservada o en limpieza. Elige una mesa disponible.';
        break;
      case 'TABLE_SESSION_ALREADY_OPEN':
        message = 'Esa mesa ya tiene una cuenta abierta. Elige otra mesa disponible.';
        break;
      case 'SYS_CONFLICT_001':
        message = 'La mesa cambió de estado. Refresca el plano y vuelve a intentarlo.';
        break;
      default:
        return this.handleError(error);
    }
    return throwError(() => withApiErrorReference(message, parsed.request_id));
  };

  /**
   * Assign (or clear) the customer of the table session's draft order.
   * Pass `null` to detach the customer (true anonymous — no "Cliente
   * General" sentinel). Mirrors `PATCH /store/table-sessions/:id/customer`.
   */
  assignCustomer(
    sessionId: number,
    customerId: number | null,
  ): Observable<TableSession & { loyalty_reward_released?: boolean }> {
    return this.http
      .patch<ApiResponse<TableSession & { loyalty_reward_released?: boolean }>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/customer`,
        { customer_id: customerId },
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  // ─── Staff payments (Restaurant Suite — C3) ─────────────────────────
  /**
   * List pending manual payments for the order backing a table session
   * (`GET /store/table-sessions/:id/payments/pending`). The mesero UI
   * renders this list under the "Pagos por confirmar" badge and offers
   * a one-click "Confirmar" per row.
   *
   * Returns an empty array when the session has no pending payments —
   * the section hides itself in that case.
   */
  listPendingPayments(sessionId: number): Observable<PaymentPendingView[]> {
    return this.http
      .get<ApiResponse<PaymentPendingView[]>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/payments/pending`,
      )
      .pipe(
        map((res) => res.data ?? []),
        catchError(this.handleError),
      );
  }

  /**
   * QUI-1351 — pagos pendientes y ya recibidos de la cuenta, con su comprobante
   * (`GET /store/table-sessions/:id/payments`).
   */
  listPayments(sessionId: number): Observable<PaymentPendingView[]> {
    return this.http
      .get<ApiResponse<PaymentPendingView[]>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/payments`,
      )
      .pipe(
        map((res) => res.data ?? []),
        catchError(this.handleError),
      );
  }

  /**
   * Staff-side confirmation of a pending table-session payment
   * (`POST /store/table-sessions/:id/payments/:paymentId/confirm`).
   *
   * Transitions a `state='pending'` payment row to `succeeded`, updates
   * `orders.total_paid` / `remaining_balance`, and broadcasts the
   * canonical events downstream. Manual methods only — gateway-issued
   * payments are finalized by the webhook, not by staff.
   *
   * QUI-1488: when the store waits for the bank, a transfer stays `pending`
   * (`awaiting_transfer`) and Pagos completes it.
   *
   * `tip_amount` is optional (the `payments` table doesn't carry a tip
   * column, but the C3 DTO accepts it for echo-back).
   *
   * The session REMAINS OPEN — staff can confirm multiple payments in
   * sequence until the order's grand_total is fully covered.
   *
   * `onMayHaveCharged`: falló, pero el pago pudo quedar confirmado. El error que
   * recibe la pantalla es solo un texto y no lo dice.
   */
  confirmPayment(
    sessionId: number,
    paymentId: number,
    payload: { tip_amount?: number } = {},
    onMayHaveCharged?: () => void,
  ): Observable<ConfirmTablePaymentResult> {
    const body: { tip_amount?: number } = {};
    if (payload.tip_amount != null && payload.tip_amount > 0) {
      body.tip_amount = payload.tip_amount;
    }
    const since = Date.now();
    return this.http
      .post<ApiResponse<ConfirmTablePaymentResult>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/payments/${paymentId}/confirm`,
        body,
      )
      .pipe(
        // El reintento de una confirmación propia cuya respuesta se perdió pudo ser la que
        // entró: `lost_since` deja saberlo por la fecha del pago. Un rechazo no confirmó nada.
        tap({
          error: (error: unknown) => {
            if (!mayHaveCharged(error)) return;
            if (!this.unknownConfirmations.has(paymentId)) this.unknownConfirmations.set(paymentId, since);
            onMayHaveCharged?.();
          },
        }),
        map((res) => {
          const lost_since = this.unknownConfirmations.get(paymentId);
          this.unknownConfirmations.delete(paymentId);
          return lost_since !== undefined && res.data?.payment_confirmation_applied === false
            ? { ...res.data, lost_since }
            : res.data;
        }),
        catchError(this.handleError),
      );
  }

  /** Pagos cuya confirmación falló en este equipo sin saberse si entró → cuándo se pidió. */
  private readonly unknownConfirmations = new Map<number, number>();

  // ─── Table checkout (POS payment against an open table) ──────────────

  /**
   * Settle the table's bill through the unified POS payment endpoint
   * (`POST /store/payments/pos`) using `table_session_id`. The backend
   * applies the payment to the table's existing draft order, re-derives
   * totals from the order items, closes the session, moves the table to
   * `cleaning`, and auto-fires any still-pending prepared items.
   *
   * `subtotal` and `total_amount` are required by the POS DTO even on the
   * table-close path (the backend re-derives the authoritative totals, but
   * the validator demands the two numbers), so we forward the order's
   * current `subtotal_amount` / `grand_total`.
   *
   * `onMayHaveCharged`: ver `confirmPayment`.
   */
  payTableSession(
    payload: PayTableSessionDto,
    onMayHaveCharged?: () => void,
  ): Observable<PayTableSessionResult> {
    // Cobro multimétodo: con 2+ tramos se envía `payments[]` tal cual y se
    // OMITEN las claves escalares de método (el backend prefiere
    // `payments[]`). Con uno, el body escalar es idéntico al actual.
    const hasMultiPayments =
      Array.isArray(payload.payments) && payload.payments.length >= 2;
    const body = {
      table_session_id: payload.table_session_id,
      ...(payload.seller_code ? { seller_code: payload.seller_code } : {}),
      subtotal: payload.subtotal,
      total_amount: payload.total_amount,
      ...(payload.expected_amount_due != null
        ? { expected_amount_due: payload.expected_amount_due }
        : {}),
      ...(hasMultiPayments
        ? { payments: payload.payments }
        : {
            store_payment_method_id: payload.store_payment_method_id,
            ...(payload.amount_received != null
              ? { amount_received: payload.amount_received }
              : {}),
            ...(payload.payment_reference
              ? { payment_reference: payload.payment_reference }
              : {}),
            // CP-POLLO-ARABE-727 F.1 Round 2 (M) — el mesero elige la cuenta en el
            // collector (table-payment-modal la emite en TablePaymentSubmit) y el
            // body del POST /store/payments/pos la descartaba: el cierre de mesa con
            // transferencia llegaba sin bank_account_id y se perseguía NULL.
            ...(payload.bank_account_id != null
              ? { bank_account_id: payload.bank_account_id }
              : {}),
          }),
      ...(payload.tip_amount != null
        ? {
            tip_amount: payload.tip_amount,
            ...(payload.tip_type != null ? { tip_type: payload.tip_type } : {}),
            ...(payload.tip_value != null
              ? { tip_value: payload.tip_value }
              : {}),
            ...(payload.tip_waiter_id != null
              ? { tip_waiter_id: payload.tip_waiter_id }
              : {}),
          }
        : {}),
    };
    return this.http
      .post<ApiResponse<PayTableSessionResult>>(
        `${this.apiUrl}/store/payments/pos`,
        body,
      )
      .pipe(
        tap({
          error: (error: unknown) => {
            if (mayHaveCharged(error)) onMayHaveCharged?.();
          },
        }),
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  // ─── Split order ───────────────────────────────────────────────────

  splitByItems(orderId: number, dto: SplitByItemsDto): Observable<SplitResult> {
    return this.http
      .post<ApiResponse<SplitResult>>(
        `${this.apiUrl}/store/orders/${orderId}/split-by-items`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  splitByAmount(
    orderId: number,
    dto: SplitByAmountDto,
  ): Observable<SplitResult> {
    return this.http
      .post<ApiResponse<SplitResult>>(
        `${this.apiUrl}/store/orders/${orderId}/split-by-amount`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError(this.handleError),
      );
  }

  getFinancialSplit(orderId: number): Observable<SplitResult | null> {
    return this.http.get<ApiResponse<SplitResult | null>>(
      `${this.apiUrl}/store/orders/${orderId}/split`,
    ).pipe(map((res) => res.data));
  }

  reconcileFinancialSplit(orderId: number): Observable<SplitResult> {
    return this.http.post<ApiResponse<SplitResult>>(
      `${this.apiUrl}/store/orders/${orderId}/split/reconcile`, {},
    ).pipe(map((res) => res.data));
  }

  previewFinancialSplit(orderId: number, dto: SplitPreviewDto): Observable<SplitResult> {
    return this.http.post<ApiResponse<SplitResult>>(
      `${this.apiUrl}/store/orders/${orderId}/split/preview`, dto,
    ).pipe(map((res) => res.data));
  }

  cancelFinancialSplit(orderId: number, sourceVersion: string): Observable<{ cancelled: true }> {
    return this.http.post<ApiResponse<{ cancelled: true }>>(
      `${this.apiUrl}/store/orders/${orderId}/split/cancel`, { source_version: sourceVersion },
    ).pipe(map((res) => res.data));
  }

  updateFinancialAccountCustomer(orderId: number, accountId: number, dto: SplitAccountCustomer): Observable<SplitResult> {
    return this.http.patch<ApiResponse<SplitResult>>(
      `${this.apiUrl}/store/orders/${orderId}/split/accounts/${accountId}/customer`, dto,
    ).pipe(map((res) => res.data));
  }

  payFinancialAccount(orderId: number, accountId: number, dto: SplitAccountPayDto): Observable<SplitAccountPaymentResult> {
    return this.http.post<ApiResponse<SplitAccountPaymentResult>>(
      `${this.apiUrl}/store/orders/${orderId}/split/accounts/${accountId}/pay`, dto,
    ).pipe(map((res) => res.data));
  }

  confirmFinancialAccountPayment(orderId: number, accountId: number, paymentId: number): Observable<SplitAccountPaymentResult> {
    return this.http.post<ApiResponse<SplitAccountPaymentResult>>(
      `${this.apiUrl}/store/orders/${orderId}/split/accounts/${accountId}/payments/${paymentId}/confirm`, {},
    ).pipe(map((res) => res.data));
  }

  invoiceFinancialAccount(accountId: number): Observable<{ id: number; status: string }> {
    return this.http.post<ApiResponse<{ id: number; status: string }>>(
      `${this.apiUrl}/store/invoicing/from-financial-account/${accountId}`, {},
    ).pipe(map((res) => res.data));
  }

  // ─── Helpers ───────────────────────────────────────────────────────

  static statusLabel(status: TableStatus): string {
    switch (status) {
      case 'available':
        return 'Disponible';
      case 'occupied':
        return 'Ocupada';
      case 'reserved':
        return 'Reservada';
      case 'cleaning':
        return 'Limpieza';
    }
  }

  static statusColorVar(status: TableStatus): string {
    // Design-system semantic color tokens (defined in styles.scss),
    // consumed by the floor-map component via [style.--cell-color].
    // available→success, occupied→error, reserved→warning, cleaning→muted gray.
    switch (status) {
      case 'available':
        return 'var(--color-success)';
      case 'occupied':
        return 'var(--color-error)';
      case 'reserved':
        return 'var(--color-warning)';
      case 'cleaning':
        return 'var(--color-text-muted)';
    }
  }

  static statusIcon(status: TableStatus): IconName {
    switch (status) {
      case 'available':
        return 'circle-check';
      case 'occupied':
        return 'utensils';
      case 'reserved':
        return 'calendar-clock';
      case 'cleaning':
        return 'sparkles';
    }
  }

  // ─── Error mapping ─────────────────────────────────────────────────

  /**
   * `TablesController` ya propaga el status HTTP real (QUI-571): un rechazo
   * por cuenta abierta llega como `409` y no como `200 { success:false }`,
   * así que el error viaja por el canal de error de RxJS y este handler es
   * la única traducción necesaria. Aquí vivía un `unwrapEnvelope` que leía
   * `success:false` de una respuesta 200 — quitarlo es parte del arreglo,
   * no una regresión.
   *
   * CP-POLLO-ARABE-727 C.2 — MIGRADO a `parseApiError`, no parcheado. El
   * orden anterior leía `error?.error?.message` ANTES de la rama 403: un 403
   * de cocina (guard → `AUTH_PERM_001`, `devMessage` 'Access denied', 13
   * chars < `MIN_PRESENTABLE_LENGTH=16`) pasaba tal cual al toast del
   * cocinero en inglés. `parseApiError` es la aduana única del repo:
   * descarta el devMessage no presentable y cae a
   * `ERROR_MESSAGES[AUTH_PERM_001] = 'No tiene permisos para realizar esta
   * accion.'` (error-messages.ts:107). El copy por status de abajo solo actúa
   * de red de seguridad cuando parseApiError no encontró nada mejor
   * (`DEFAULT_ERROR_MESSAGE`), para no degradar la UX de 404/409/422/5xx.
   */
  private handleError = (error: any): Observable<never> => {
    // eslint-disable-next-line no-console
    console.error('TablesService Error:', error);

    const parsed = parseApiError(error);
    // El seam de orden incluye un diagnóstico de estado en español. El parser
    // lo prioriza sobre ERROR_MESSAGES, pero aquí el mesero necesita el paso
    // siguiente (esperar a que cocina marque listo en el KDS).
    let message =
      parsed.errorCode === 'ORDER_ITEM_NOT_DELIVERABLE'
        ? ERROR_MESSAGES['ORDER_ITEM_NOT_DELIVERABLE']
        : parsed.userMessage;

    // Cobro multimétodo: el `errorCode` viene en superficie vía
    // `parseApiError`; sin entrada en `ERROR_MESSAGES` caería al mensaje
    // genérico, así que se traduce al copy en español.
    if (parsed.errorCode && MULTI_TENDER_ERROR_COPY[parsed.errorCode]) {
      message = MULTI_TENDER_ERROR_COPY[parsed.errorCode];
    }

    if (message === DEFAULT_ERROR_MESSAGE) {
      message = tablesStatusErrorCopy(error);
    }

    // CP-POLLO-ARABE-727 F.1 — A.8 parcial. El backend adjunta `request_id`
    // best-effort a todo cuerpo de error (`http-exception.filter.ts`) para
    // que soporte pueda correlacionar la petición. Este handler normaliza el
    // error a un string plano (contrato que ~15 llamadores verifican con
    // `typeof err === 'string'`), así que la referencia se hornea en el
    // propio mensaje aquí — no se puede recuperar más tarde leyendo el `err`
    // crudo como sí hace `readApiErrorRequestId` cuando el error sobrevive
    // como objeto. `withApiErrorReference` es un no-op si no hay
    // `request_id` (red, auth, proxy).
    return throwError(() => withApiErrorReference(message, parsed.request_id));
  };
}

/**
 * Copy por status de ÚLTIMO RECURSO para `TablesService.handleError`.
 *
 * Solo se invoca cuando `parseApiError` cayó al `DEFAULT_ERROR_MESSAGE` (sin
 * `error_code` en el catálogo y sin mensaje presentable del backend). No
 * sustituye la aduana de `parseApiError`: la complementa conservando el copy
 * amigable por status de la versión anterior del handler, para no degradar
 * 404/409/422/5xx a un genérico. NO re-lee `error.error.message` en crudo — ese
 * era el origen del bug "Access denied".
 */
function tablesStatusErrorCopy(error: any): string {
  if (error?.status === 401) return 'No autorizado';
  if (error?.status === 403) return 'No tienes permisos suficientes';
  if (error?.status === 404) return 'Mesa o sesión no encontrada';
  if (error?.status === 409) return 'Conflicto: estado incompatible';
  if (error?.status === 422) return 'Operación no permitida';
  if (typeof error?.status === 'number' && error.status >= 500) {
    return 'Error del servidor. Inténtalo más tarde';
  }
  return DEFAULT_ERROR_MESSAGE;
}
